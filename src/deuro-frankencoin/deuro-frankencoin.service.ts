import { Injectable } from '@nestjs/common';
import { walletError } from '../common/wallet-error';
import { maxOf } from './calldata';
import { ContractStateStore, StateBlock } from './contract-state.store';
import {
  ContractStateDto,
  ExchangeQuoteResponseDto,
  ReloadResponseDto,
  SavingsRatesResponseDto,
} from './deuro-frankencoin.dto';
import { EXCHANGE_ROUTES, ExchangeRoute, SLIPPAGE_BPS, largestAmount, quoteExchange } from './exchange-quote';
import { Reload, ReloadStore } from './reload.store';
import { EXCHANGE_RISKS } from './risks';
import { SAVINGS_ACTIONS, judgedAt, pendingRateChange, takesDeposits } from './savings';
import { STATE_MAX_AGE_MS } from './state-age';

const MAX_AMOUNT = maxOf('uint256');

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

const notSynced = () => walletError(503, 'ContractStateNotSynced');

const progressOf = (reload: Reload | null): ReloadResponseDto => ({
  requestedAt: reload?.requestedAt.toISOString() ?? null,
  doneAt: reload?.doneAt?.toISOString() ?? null,
});

/**
 * The answers of the feature `dEUROFrankencoin` that belong to no account (README.md, "Exchange of ZCHF, FPS and WFPS"
 * and "dEURO savings"), computed from the contract state the sync service stored, and the reloads of that state an
 * account asks for ("Reload of the contract state").
 */
@Injectable()
export class DeuroFrankencoinService {
  constructor(
    private readonly store: ContractStateStore,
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
    const rates = stored.map(({ version, rate, block }) => {
      const at = judgedAt(rate, now);
      const pending = pendingRateChange(rate, at);
      return {
        version,
        ratePpm: rate.currentRatePpm,
        pendingRateChange: pending && { ...pending, from: new Date(pending.from * 1000).toISOString() },
        takesDeposits: takesDeposits(version, rate, at),
        actions: SAVINGS_ACTIONS[version],
        state: stateAt(block, now),
      };
    });
    return { rates };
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
