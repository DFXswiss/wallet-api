import { Injectable } from '@nestjs/common';
import { walletError } from '../common/wallet-error';
import { checksumAddress } from '../evm/evm-address';
import { AccountStateStore, StoredAccountState, StoredPosition, StoredShares } from './account-state.store';
import { maxOf } from './calldata';
import { ContractStateStore, StateBlock, StoredRate } from './contract-state.store';
import {
  AccountResponseDto,
  ContractStateDto,
  ExchangeQuoteResponseDto,
  ReloadResponseDto,
  SavingsPositionDto,
  SavingsRateDto,
  SavingsRatesResponseDto,
  SharesDto,
} from './deuro-frankencoin.dto';
import { EXCHANGE_ROUTES, ExchangeRoute, SLIPPAGE_BPS, largestAmount, quoteExchange } from './exchange-quote';
import { redemptionOf } from './holding-time';
import { Reload, ReloadStore } from './reload.store';
import { EXCHANGE_RISKS } from './risks';
import { SAVINGS_ACTIONS, SavingsVersion, judgedAt, pendingRateChange, takesDeposits } from './savings';
import { STATE_MAX_AGE_MS } from './state-age';

const MAX_AMOUNT = maxOf('uint256');
/** The former contract first, as in the rates. */
const SAVINGS_VERSIONS: readonly SavingsVersion[] = ['v2', 'v3'];

function parseRoute(route: unknown): ExchangeRoute {
  if (!(EXCHANGE_ROUTES as readonly unknown[]).includes(route)) {
    throw walletError(400, 'ExchangeRouteInvalid');
  }
  return route as ExchangeRoute;
}

/** An integer from 0 on without a sign or leading zeros, at most what the contracts take. */
function parseAmount(amount: unknown): bigint {
  if (typeof amount !== 'string' || !/^(0|[1-9][0-9]{0,77})$/.test(amount) || BigInt(amount) > MAX_AMOUNT) {
    throw walletError(400, 'ExchangeAmountInvalid');
  }
  return BigInt(amount);
}

function parseSlippage(slippageBps: unknown): number {
  if (slippageBps === undefined) {
    return SLIPPAGE_BPS.default;
  }
  const value = typeof slippageBps === 'string' && /^[1-9][0-9]{0,2}$/.test(slippageBps) ? Number(slippageBps) : 0;
  if (value < SLIPPAGE_BPS.min || value > SLIPPAGE_BPS.max) {
    throw walletError(400, 'ExchangeSlippageInvalid');
  }
  return value;
}

function stateAt(block: StateBlock, now: number): ContractStateDto {
  const ageMs = Math.max(0, now - block.time.getTime());
  return {
    block: block.height,
    readAt: block.time.toISOString(),
    ageSeconds: Math.floor(ageMs / 1000),
    stale: ageMs > STATE_MAX_AGE_MS,
  };
}

const isoOf = (seconds: number): string => new Date(seconds * 1000).toISOString();

function rateAt({ version, rate, block }: StoredRate, now: number): SavingsRateDto {
  const at = judgedAt(rate, now);
  const pending = pendingRateChange(rate, at);
  return {
    version,
    ratePpm: rate.currentRatePpm,
    pendingRateChange: pending && { ...pending, from: isoOf(pending.from) },
    takesDeposits: takesDeposits(version, rate, at),
    actions: SAVINGS_ACTIONS[version],
    state: stateAt(block, now),
  };
}

/** Of a contract without a stored position the address holds nothing. */
const positionOf = (position?: StoredPosition): Omit<SavingsPositionDto, 'version' | 'rate'> => ({
  saved: (position?.saved ?? 0n).toString(),
  interest: (position?.accrued ?? 0n).toString(),
  claimableInterest: (position?.claimable ?? 0n).toString(),
  nonCompounding: position?.nonCompounding ?? false,
});

/**
 * The shares and whether the FPS can be redeemed, which only the contract knows: it averages the time of holding over
 * everything that came in and went out, and says of an address without FPS that it can redeem. So its answer counts only
 * when it was asked at the block of the balance or later; until then the redemption is not known, and nothing is computed
 * in its place. Nor is it while the block of the state is no longer on the chain, whose height is then 0. Without any FPS
 * there is nothing to redeem, once the last read has said so.
 */
function sharesOf(
  { fps, wfps, readAt, areCurrent, isRedemptionKnown }: StoredShares,
  state: StoredAccountState,
  now: number,
): SharesDto {
  const amounts = {
    fps: fps?.toString() ?? null,
    wfps: wfps?.toString() ?? null,
    balancesReadAt: readAt?.toISOString() ?? null,
    balancesCurrent: areCurrent,
  };
  if (!isRedemptionKnown) {
    return { ...amounts, redeemable: null, redeemableFrom: null };
  }
  const { redeemable, redeemableFrom } = redemptionOf({
    balance: fps,
    canRedeem: state.canRedeem,
    holdingDuration: state.holdingDuration,
    readAt: Math.floor(state.block.time.getTime() / 1000),
  });
  // A time that has passed since the state says nothing any more: only the contract unlocks the FPS, at the next read.
  const isToCome = redeemableFrom !== null && redeemableFrom * 1000 > now;
  return { ...amounts, redeemable, redeemableFrom: isToCome ? isoOf(redeemableFrom) : null };
}

const notSynced = () => walletError(503, 'ContractStateNotSynced');

const progressOf = (reload: Reload | null): ReloadResponseDto => ({
  requestedAt: reload?.requestedAt.toISOString() ?? null,
  doneAt: reload?.doneAt?.toISOString() ?? null,
});

/**
 * The answers of the feature `dEUROFrankencoin` from what the sync service stored: those that belong to no account
 * (README.md, "Exchange of ZCHF, FPS and WFPS" and "dEURO savings"), what an account holds itself ("dEURO savings, FPS
 * and WFPS of the account"), and the reloads of that state an account asks for ("Reload of the contract state").
 */
@Injectable()
export class DeuroFrankencoinService {
  constructor(
    private readonly store: ContractStateStore,
    private readonly accounts: AccountStateStore,
    private readonly reloads: ReloadStore,
  ) {}

  async quote(route: unknown, amount: unknown, slippageBps: unknown): Promise<ExchangeQuoteResponseDto> {
    const request = { route: parseRoute(route), amount: parseAmount(amount), slippageBps: parseSlippage(slippageBps) };
    const stored = await this.store.equity();
    if (stored === null) {
      throw notSynced();
    }
    const state = stateAt(stored.block, Date.now());
    if (state.stale) {
      // The minimum protects the user only as long as it follows from the price of now.
      throw walletError(503, 'ContractStateStale');
    }
    const { quote, refusal } = quoteExchange(request.route, request.amount, stored.state, request.slippageBps);
    return {
      ...request,
      amount: request.amount.toString(),
      quote: quote && {
        expected: quote.expected.toString(),
        minimum: quote.minimum.toString(),
        fee: quote.fee.toString(),
        spotPrice: quote.spotPrice?.toString() ?? null,
        priceEffectPpm: quote.priceEffectPpm.toString(),
      },
      refusal,
      limits: {
        maxAmount: largestAmount(request.route, stored.state)?.toString() ?? null,
        slippageBps: { ...SLIPPAGE_BPS },
      },
      risks: EXCHANGE_RISKS[request.route],
      state,
    };
  }

  async savingsRates(): Promise<SavingsRatesResponseDto> {
    const stored = await this.store.savingsRates();
    if (stored.length === 0) {
      throw notSynced();
    }
    const now = Date.now();
    return { rates: stored.map((rate) => rateAt(rate, now)) };
  }

  async account(accountId: string): Promise<AccountResponseDto> {
    const stored = await this.accounts.account(accountId);
    if (!stored?.state) {
      return { address: stored && checksumAddress(stored.address), savings: null, shares: null, state: null };
    }
    const { address, state, shares } = stored;
    const rates = await this.store.savingsRates();
    const now = Date.now();
    const savingsOf = (version: SavingsVersion): SavingsPositionDto => {
      const rate = rates.find((candidate) => candidate.version === version);
      return { version, ...positionOf(state.savings[version]), rate: rate ? rateAt(rate, now) : null };
    };
    return {
      address: checksumAddress(address),
      // What the contracts held at a block that is gone is not known of the chain of now.
      savings: state.isOnChain ? SAVINGS_VERSIONS.map(savingsOf) : null,
      shares: sharesOf(shares, state, now),
      state: { ...stateAt(state.block, now), block: state.isOnChain ? state.block.height : null },
    };
  }

  async requestReload(accountId: string): Promise<ReloadResponseDto> {
    const reload = await this.reloads.request(accountId);
    if (reload === null) {
      throw walletError(429, 'ContractReloadRateLimited');
    }
    return progressOf(reload);
  }

  async reload(accountId: string): Promise<ReloadResponseDto> {
    return progressOf(await this.reloads.newest(accountId));
  }
}
