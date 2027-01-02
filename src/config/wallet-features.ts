import { WalletErrors } from '../common/wallet-error';
import type { WalletEnvironment } from './environment';
import { ENVIRONMENT_CONFIGS } from './environments';
import type { WalletFamily } from './wallet-families';

// The features of wallet-api that are deployed switched off until they are released, one boolean switch each:
// - `assetList`: `GET /v1/wallet/assets`, the central registry of networks and assets (README.md, "Assets").
// - `bitcoinCancel`: `POST /v1/wallet/bitcoin/:blockchain/outgoing/:txid/cancel`, the replacement that cancels an
//   unconfirmed outgoing payment of the account (README.md, "Cancel a payment"), and `cancellable` of its outgoing rows.
// - `bitcoinSpeedUp`: `POST /v1/wallet/bitcoin/:blockchain/outgoing/:txid/speed-up` (replace-by-fee of an unconfirmed
//   outgoing payment) and `POST /v1/wallet/bitcoin/:blockchain/incoming/:txid/speed-up` (child pays for parent of an
//   unconfirmed incoming transaction), README.md "Speed up a transaction", and `speedUp`, `replacementKind`,
//   `currentTxid` and `parentTxid` of the outgoing and history rows of `POST account`; while off, those rows answer as
//   before the feature and `POST submit` queues no speed-up (403 `WalletFeatureDisabled`).
// - `businessReceipts`: `GET /v1/wallet/history/:id/receipt` and `GET /v1/wallet/history/export/cointracking`, the PDF
//   receipt of an entry of the merged history and its CoinTracking export (README.md, "Business receipts"); they also
//   need `dfxHistory`.
// - `chainReceipts`: `GET /v1/wallet/bitcoin/:blockchain/transactions/:txid/receipt`, the PDF receipt of a chain
//   transaction of the wallet (README.md, "GET transactions/:txid/receipt").
// - `customFeeRate`: the bounds of a custom fee rate, `custom` of `GET /v1/wallet/bitcoin/:blockchain/fees`, and their
//   check of `feeRateSatPerVb` in `POST /v1/wallet/bitcoin/:blockchain/prepare` (422 `FeeRateOutOfRange`, and
//   `feeRateLimits` in its answer; README.md, "GET fees" and "POST prepare"); while off, both routes answer as before
//   the feature (BitcoinSendService.prepare, ChainService.fees).
// - `dEUROFrankencoin`: the native exchange of ZCHF, FPS and WFPS and the dEURO savings, both on Ethereum mainnet:
//   `GET /v1/wallet/deuro-frankencoin/exchange/quote`, `GET /v1/wallet/deuro-frankencoin/savings/rates`, and `POST` and
//   `GET /v1/wallet/deuro-frankencoin/reload` (README.md, "Exchange of ZCHF, FPS and WFPS", "dEURO savings" and "Reload
//   of the contract state"), the kind `deuroFrankencoin` of the live events, and the sync job of the contract state. It
//   takes effect only together with the wallet family `evm`: while the family is off, the switch changes nothing.
// - `destinationCheck`: `POST /v1/wallet/destination`, what the text of a QR code, a paste or a manual entry is and
//   which family pays it (README.md, "Destination").
// - `dfxHistory`: the DFX account link and the merged history of chain and DFX business transactions
//   (`/v1/wallet/dfx-link`, `/v1/wallet/history`; README.md, "DFX history"), and its sync jobs.
// - `dfxSwap`: the swap of one asset of the wallet into another through DFX. It belongs to no wallet family and does not
//   depend on `evm`. It is `GET /v1/wallet/swap/assets` with its sync job (`dfx.swap-assets`), the request field `swap`
//   of `POST /v1/wallet/bitcoin/:blockchain/prepare` and `POST /v1/wallet/spark/send` with its answers, and the `swap`
//   entries of the merged history (README.md, "Swap"); while off, the route and the field answer 403
//   `WalletFeatureDisabled` and everything else is as without the feature.
// - `emailPasswordLogin`: `POST /v1/wallet/email/prelogin`, `register`, `login` and `password`, a wallet account that
//   signs in with an e-mail address and a login proof the device derives from the password, instead of a passkey
//   (README.md, "E-mail login"). Its routes also need `passwordWallet`; while either is off they answer 403
//   `WalletFeatureDisabled` before any other work.
// - `fiatBalances`: `GET /v1/wallet/fiat`, the EUR and CHF balances of the linked DFX account, and the sync job that
//   reads them from the DFX API (`dfx.fiat-balances`; README.md, "Fiat balances"); with `dfxHistory` also whether the
//   merged history, its receipts, and its export contain their movements (README.md, "DFX history").
// - `fiatValues`: `GET /v1/wallet/prices/btc/value`, the value of an amount of sats in CHF, EUR, or USD, and `fiat` of
//   the answer of `POST /v1/wallet/bitcoin/:blockchain/prepare`, the values of its amount and fee, both from the stored
//   prices (README.md, "BTC value"); while off, the route answers 403 `WalletFeatureDisabled` and prepare reads no
//   price and answers without `fiat`.
// - `hardwareWallets`: the request fields `bip32Derivation` and `importId` of `POST
//   /v1/wallet/bitcoin/:blockchain/prepare`, BIP-32 derivation and the payment of a bound device account, and, while
//   `walletManagement` is on as well, `POST /v1/wallet/wallets/:id/device/challenge` and `.../device`, the proof that binds
//   one (README.md, "Hardware wallets"); while off, these routes and a prepare with either field answer 403
//   `WalletFeatureDisabled` before the service's other checks (BitcoinSendService.prepare).
// - `nextBlockFee`: `nextBlock` of `GET /v1/wallet/bitcoin/:blockchain/fees`, the rate that puts a payment near the top
//   of the projected next block (README.md, "GET fees"), and, while `customFeeRate` is on, the wider bound of a custom
//   fee rate (`max` 1000 sat/vB instead of 5 times `fast`); while off, both routes answer as before the feature
//   (ChainService.fees, BitcoinSendService.prepare). The sync service stores the mempool histogram it needs whatever
//   the switch says.
// - `lastPasskeyConfirmation`: `POST /v1/wallet/revoke/finish` refuses the last active passkey of an account without
//   `confirmLast: true` (409 `LastCredential`, measure M-05). It has no route of its own: while it is off, the
//   revocation behaves as without the feature.
// - `lightningAddress`: `GET /v1/wallet/spark/lightning-address`, the wallet's own Lightning address from its row in
//   `spark_lightning_address` (README.md, "Spark"; docs/lightning-address.md, section 7). It needs the `spark` family,
//   which the route checks first.
// - `liveUpdates`: `GET /v1/wallet/events`, a Server-Sent Events stream of the account's changes (`ready`, then
//   `changed` with the kinds `chain`, `history`, `fiat`, `portfolio`, `spark`, `deuroFrankencoin`, `swapAssets`,
//   `evmHead`, `contacts`, `assetReload`, `balanceReload`), fed by the database notifications of the triggers of the
//   migrations
//   `1799210000000-LiveAccountEvents`, `1799512000000-DfxSwap`, `1799541600000-EvmAccounts`,
//   `1799553700000-DeuroFrankencoinState`, `1799555000000-DeuroFrankencoinReload`, `1799557300000-EvmLiveHeads`,
//   `1799561200000-DeuroFrankencoinAccount`, `1799561300000-ContactLiveEvents`, `1799561500000-AssetReload`,
//   `1799561600000-BalanceReload`, `1799573400000-SparkLiveEvents` and `1799580060000-EvmPayments` through one `LISTEN`
//   connection of the process (README.md, "Live events"); while off, the route answers 403 `WalletFeatureDisabled` and
//   the process does not listen on the channel `wallet_account_changed`. Its triggers send their notifications whatever
//   the switch says; nobody receives them then.
// - `opaqueHistoryIds`: the id of every entry of the merged history is a random opaque id stored per account
//   (`wallet_history_id`) that does not reveal the txid; `GET /v1/wallet/history/:id` and its receipt take only that
//   id, and the rows and payments of the Bitcoin and Ultra account routes and the answers of both submit routes carry it
//   as `historyId` (README.md, "History ids"); while off, the ids are the old ones and no `historyId` is answered.
// - `openCryptoPay`: paying an OpenCryptoPay link of DFX (a payment link `pl_…` or payment `plp_…` of a listed DFX API
//   host, `openCryptoPayTarget` of src/lnurl/lnurl-target.ts) over Lightning or Bitcoin: `/v1/wallet/open-crypto-pay`
//   with its sync jobs (README.md, "OpenCryptoPay"), its lookup (`/v1/wallet/lnurl/lookups`) with the sync job that
//   resolves it, its answer of `POST /v1/wallet/destination`, and a new Spark send of its lookup (README.md,
//   "Features"). It is no part of a chain family and independent of the lookup `lnurl`, which keeps every other
//   LNURL-pay and Lightning address; the way a link is paid needs the family of that way (`spark` or `bitcoin`).
// - `passwordWallet`: the wallet seed of a passkey without PRF, stored as device-made ciphertext under a personal
//   password (`GET` and `POST /v1/wallet/seed`, `POST /v1/wallet/seed/password[/begin]`, `seedProtection` of
//   `POST /v1/wallet/register/finish`, and `passphrase` key slots of imported seeds and private-key wallets; README.md,
//   "Password wallet" and "Wallets").
// - `portfolioHistory`: `GET /v1/wallet/portfolio` and `GET /v1/wallet/portfolio/history`, the pre-computed total value
//   of the account and its history, and the sync job that computes them (README.md, "Portfolio").
// - `sessionReloadSecret`: `POST /v1/wallet/session/reload-secret`, the per-session secret the passkey wallet keeps
//   its page-reload entry under, handed out only while the session is live (README.md, "Reload secret"). The activity
//   signal `POST /v1/wallet/session/activity` belongs to no switch.
// - `transactionPasskeyConfirmation`: `POST /v1/wallet/bitcoin/:blockchain/prepare/:prepareId/confirm/begin`, the
//   passkey ceremony bound to one prepared payment, and the field `confirmation` that `POST submit` of the Bitcoin and
//   Ultra routes then require before they queue a signed payment (README.md, "Transaction confirmation"); the same for
//   an EVM payment, `POST /v1/wallet/evm/:network/prepare/:prepareId/confirm/begin` and the field `confirmation` of
//   `POST /v1/wallet/evm/:network/submit`; and for a Spark send `POST /v1/wallet/spark/send/:id/confirm/begin` and the
//   field `confirmation` that `POST /v1/wallet/spark/send/:id/confirm` then requires before the device signs anything
//   (README.md, "Spark sends"); while off, the begin routes answer 403 `WalletFeatureDisabled`, every submit and the
//   Spark confirmation ignore `confirmation`, and payments and the Spark send work as without the feature.
// - `ultra`: the DFX Ultra 2-of-3 multisig account, the routes `/v1/wallet/ultra/:blockchain/*` (README.md, "DFX
//   Ultra").
// - `walletManagement`: the `/v1/wallet/wallets` routes, the wallet list of the account, watch-only wallets from
//   addresses or extended public keys, and private-key wallets (README.md, "Wallets").
// - `walletNames`: the name of a watch-only wallet (`address` and `xpub`), stored here instead of on the device:
//   `POST /v1/wallet/wallets/:id/name`, `name` of every entry of the wallet list and of the create answers, and the
//   optional `name` of `POST /v1/wallet/wallets/addresses`, `POST /v1/wallet/wallets/xpub` and
//   `POST /v1/wallet/wallets/descriptor` (README.md, "Wallets"); the routes also need `walletManagement`. While off,
//   the route answers 403 `WalletFeatureDisabled`, the wallets carry no `name`, and a `name` of a create request is
//   ignored, as before the feature.
// - `walletSettings`: `GET` and `POST /v1/wallet/settings`, the settings of the account (its display currency, its
//   expert mode and its network mode), stored here instead of on the device (README.md, "Wallet settings").
// - `waystoneRegtest`: `POST /v1/wallet/waystone/regtest/prepare` and `POST /v1/wallet/waystone/regtest/verify`, a
//   regtest-only P2MR experiment with the rules of the waystone.info standard (README.md, "Waystone regtest experiment"): a
//   two-leaf P2MR output for a disposable key of the device with a synthetic spend that is never broadcast, and the
//   check of a P2MR script-path witness, computed in the process; and the live regtest path
//   (`/v1/wallet/waystone/regtest/live/*`, README.md "Live regtest path") with the sync job of the patched regtest
//   node, which runs only while its mode is named and the node variables are set: the isolated node of the harness only
//   on `dev` and `loc`, the shared test network on every environment. Without them the live routes answer 503
//   `WaystoneNodeUnavailable` and the sync service has no job for the node.
// - `waystoneWelcomeGrant`: the once-only welcome grant of 10000 sats on the shared Waystone test network (README.md,
//   "Welcome grant"): `stableAddress: true` of `POST /v1/wallet/waystone/regtest/live/address` creates the grant of an
//   account once, `welcomeGrant` of that answer and of `GET live/account` shows it, and the sync service signs it
//   from the operator reserve (`WAYSTONE_GRANT_RESERVE_KEY`) and hands it to the producer's queue. It has no route of
//   its own and acts only with `waystoneRegtest`, in the shared mode; while off, no grant is created, signed or handed to
//   the producer, and `welcomeGrant` is null. Exception: a grant handed to the producer
//   while it was on is still followed to its block, so its reserve outputs stay held (README.md, "Features"). The
//   stable address (`stableAddress`) and the confirmation of its payments belong to the shared mode, not to this switch.
//
// Every environment file sets every switch to `true` or `false`; a missing switch, another value, or an unknown key
// stops boot. While a feature is off, its routes answer 403 `WalletFeatureDisabled` before any other work
// (WalletFeatureGuard). `GET /v1/wallet/config` answers every switch under `features`, two of them as their effective
// state (`effectiveWalletFeatures`): `emailPasswordLogin` is `true` only while it and `passwordWallet` are on and the
// two secrets of the e-mail login are set, `dEUROFrankencoin` only while it and the wallet family `evm` are on.
export const WALLET_FEATURES = [
  'assetList',
  'bitcoinCancel',
  'bitcoinSpeedUp',
  'businessReceipts',
  'chainReceipts',
  'customFeeRate',
  'dEUROFrankencoin',
  'destinationCheck',
  'dfxHistory',
  'dfxSwap',
  'emailPasswordLogin',
  'fiatBalances',
  'fiatValues',
  'hardwareWallets',
  'lastPasskeyConfirmation',
  'lightningAddress',
  'liveUpdates',
  'nextBlockFee',
  'opaqueHistoryIds',
  'openCryptoPay',
  'passwordWallet',
  'portfolioHistory',
  'sessionReloadSecret',
  'transactionPasskeyConfirmation',
  'ultra',
  'walletManagement',
  'walletNames',
  'walletSettings',
  'waystoneRegtest',
  'waystoneWelcomeGrant',
] as const;

export type WalletFeature = (typeof WALLET_FEATURES)[number];

/**
 * What `features` of `GET /v1/wallet/config` answers besides the switches: features this service has in every
 * environment. They are signals, no switches: a constant of the code that no environment file and no variable changes,
 * so a client can tell this service from an older one that lacks the routes (an absent key counts as off).
 * - `contacts`: `/v1/wallet/contacts`, the contact book of the account (README.md, "Contacts").
 * - `contactEvents`: every change of the contact book is sent as the kind `contacts` of `GET /v1/wallet/events` (the
 *   migration `1799561300000-ContactLiveEvents`; README.md, "Live events"). A client that reads it as off has to read
 *   the contact book again by itself. The stream itself follows the switch `liveUpdates`.
 * - `sparkRefresh`: `POST /v1/wallet/spark/refresh`, `refresh` and `wallet.incoming` of the Spark state, and the live
 *   event kind `spark` (README.md, "Spark"). The route itself needs the wallet family `spark`.
 */
export const WALLET_FEATURE_SIGNALS = Object.freeze({
  contacts: true,
  contactEvents: true,
  sparkRefresh: true,
} as const);

export type WalletFeatureSwitches = Readonly<Record<WalletFeature, boolean>>;

export function isWalletFeature(value: unknown): value is WalletFeature {
  return typeof value === 'string' && (WALLET_FEATURES as readonly string[]).includes(value);
}

// Checks one switch record: exactly the known features, each true or false. Anything else stops boot, so a missing or
// mistyped value never falls back to a default.
export function parseWalletFeatureSwitches(value: unknown, source: string): WalletFeatureSwitches {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${source}: walletFeatures must be an object`);
  }
  const record = value as Record<string, unknown>;
  const unknownKeys = Object.keys(record).filter((key) => !isWalletFeature(key));
  if (unknownKeys.length > 0) {
    throw new Error(`${source}: unknown wallet features ${unknownKeys.join(', ')}`);
  }
  const switches = {} as Record<WalletFeature, boolean>;
  for (const feature of WALLET_FEATURES) {
    const flag = Object.hasOwn(record, feature) ? record[feature] : undefined;
    if (flag !== true && flag !== false) {
      throw new Error(`${source}: walletFeatures.${feature} must be true or false`);
    }
    switches[feature] = flag;
  }
  return Object.freeze(switches);
}

// The switches of one environment, checked.
export function readWalletFeatures(environment: WalletEnvironment): WalletFeatureSwitches {
  const config = Object.hasOwn(ENVIRONMENT_CONFIGS, environment) ? ENVIRONMENT_CONFIGS[environment] : undefined;
  if (!config) {
    throw new Error(`No environment configuration for ${environment}`);
  }
  return parseWalletFeatureSwitches(config.walletFeatures, `src/config/environments/${environment}.ts`);
}

/**
 * `features` of GET /v1/wallet/config: every switch as it is, except `emailPasswordLogin` and `dEUROFrankencoin`, which
 * are reported as their effective state, so a client that reads only this answer (the app; a wallet feature has no
 * switch of its own there, absent counts as off) never offers what the service refuses. Other features that need a
 * further switch (`walletNames`, `businessReceipts`) are reported as their own switch. `emailPasswordLogin` is true only
 * while its routes work: its switch and `passwordWallet` are on and the two secrets of the e-mail login are set
 * (`emailLoginConfigured`); otherwise they answer 403 `WalletFeatureDisabled` or 503 `EmailLoginNotConfigured`.
 * `dEUROFrankencoin` is true only while its switch and the wallet family `evm` are on. The constant signals
 * (`WALLET_FEATURE_SIGNALS`) stand beside the switches.
 */
export function effectiveWalletFeatures(
  switches: Record<WalletFeature, boolean>,
  emailLoginConfigured: boolean,
  families: Readonly<Record<WalletFamily, boolean>>,
): Record<WalletFeature, boolean> & typeof WALLET_FEATURE_SIGNALS {
  return {
    ...switches,
    ...WALLET_FEATURE_SIGNALS,
    dEUROFrankencoin: switches.dEUROFrankencoin && families.evm,
    emailPasswordLogin: switches.emailPasswordLogin && switches.passwordWallet && emailLoginConfigured,
  };
}

// The feature switches of the running process, read once when the application starts (WalletConfigModule).
export class WalletFeatures {
  private readonly switches: WalletFeatureSwitches;

  constructor(switches: WalletFeatureSwitches) {
    this.switches = parseWalletFeatureSwitches(switches, 'WalletFeatures');
  }

  isEnabled(feature: WalletFeature): boolean {
    return this.switches[feature] === true;
  }

  // Refuses a request of a feature that is off with 403 `WalletFeatureDisabled`.
  assertEnabled(feature: WalletFeature): void {
    if (!this.isEnabled(feature)) {
      throw WalletErrors.walletFeatureDisabled();
    }
  }

  // `features` of GET /v1/wallet/config: every feature with its switch, never a missing key.
  toResponse(): Record<WalletFeature, boolean> {
    const features = {} as Record<WalletFeature, boolean>;
    for (const feature of WALLET_FEATURES) {
      features[feature] = this.switches[feature];
    }
    return features;
  }
}
