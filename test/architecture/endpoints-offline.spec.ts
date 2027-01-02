import { createHash, generateKeyPairSync } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { HDKey } from '@scure/bip32';
import * as btc from '@scure/btc-signer';
import { Test } from '@nestjs/testing';
import { Client } from 'pg';
import { DataSource } from 'typeorm';
import { MAINNET_PARAMS, REGTEST_PARAMS, bitcoinNetwork, decodeWalletAddress } from '../../src/bitcoin/bitcoin-network';
import { descriptorAccountKey, parseWalletDescriptor } from '../../src/bitcoin/chain/wallet-descriptor';
import { FINAL_SEQUENCE, RBF_SEQUENCE, buildUnsignedPayment } from '../../src/bitcoin/psbt-builder';
import { WalletFamilies } from '../../src/config/wallet-families';
import { WalletFeature, WalletFeatures } from '../../src/config/wallet-features';
import { WalletLookups } from '../../src/config/wallet-lookups';
import { WalletNetworks } from '../../src/config/wallet-networks';
import { StoredContact, contactVersion } from '../../src/contacts/contacts.store';
import { p2wpkh, privateKey, publicKey } from '../bitcoin-fixtures';
import {
  CHANGE,
  DESTINATION,
  PREVIOUS_TRANSACTIONS,
  RECEIVE,
  signedHex,
  spendableUtxo,
} from '../bitcoin-service.fixtures';
import { decodeTransaction } from '../../simulators/evm/transaction';
import { TestKey } from '../evm/support/evm.fixtures';
import { decodeSparkAddress } from '../../src/addresses/spark-address';
import { VALID_SPARK_ADDRESS } from '../spark-address.fixtures';
import { BOLT11_INVOICE } from '../spark/bolt11.fixtures';
import { responseTimeLogger } from '../response-time-logger';
import { CORE, deviceAddress, deviceKey, signMessage } from '../wallets/device.fixtures';
import { signSparkMessage } from '../spark-identity-proof.fixtures';
import { allFamiliesOn } from '../wallet-families.fixtures';
import {
  cosign,
  cosigners,
  previousTransactionTo,
  ultraAccountKey,
  ultraAddress,
  ultraDescriptor,
} from '../ultra.fixtures';
import { allFeaturesOn } from '../wallet-features.fixtures';
import { allNetworksOn } from '../wallet-networks.fixtures';
import { BUY } from '../business-receipts/business-receipt.fixtures';
import { activation, offer } from '../open-crypto-pay/open-crypto-pay.fixtures';
import { fromHex, p2mrAddress } from '../../src/waystone/p2mr';
import { WaystoneRegtestService } from '../../src/waystone/waystone-regtest.service';
import { liveOutput } from '../../src/waystone/live/live-keys';
import { TRIPLE_KEY } from '../waystone/live/live.fixtures';
import { largestPayment, syntheticSpend } from '../waystone/vectors/wayscript.json';
import { KNOWN_ENDPOINT_VIOLATIONS } from './known-violations';
import { NetworkGuard } from './network-guard';
import { TestAuthenticator } from './test-authenticator';

/**
 * Architecture rule, docs/architecture-rule.md, rule 2: every endpoint of wallet-api reads and writes only the
 * database of wallet-api. No endpoint reaches an external service or another program while it answers a request:
 * no HTTP, no RPC, no websocket, no forwarding.
 *
 * This test starts the whole service (AppModule, the production request pipeline, a real Postgres database) with every
 * outbound connection, name lookup, datagram and child process blocked (network-guard.ts), except the database's
 * host:port and the test server's own port; other ports on localhost are blocked as well. Every upstream variable is
 * set to a host that is never reachable, every wallet family is switched on, and each endpoint gets a request that
 * passes its own checks, so the endpoint runs up to the point where today's code would go out. An attempt fails the
 * endpoint's case and names what it tried to reach, unless the case is one of today's violations in
 * known-violations.ts; a listed case that no longer goes out fails as well, so the list shrinks with every migration
 * step.
 *
 * Each case also names the status (and, for an error, the error code) its endpoint answers. A request that a guard, a
 * validation, a family switch or a missing row refuses early would prove nothing, so a different answer fails the
 * case. The passkey ceremonies run their success paths with a software authenticator (test-authenticator.ts).
 *
 * A second check keeps the list complete: every route the service registers must have a case below (`@All()` routes
 * as `ALL`), and every case must name a registered route. A new endpoint therefore cannot skip this test.
 *
 * Needs ARCHITECTURE_TEST_DATABASE_URL: a Postgres database that this test wipes and migrates. It is never
 * DATABASE_URL, so a local run cannot wipe a development database by accident.
 */

const ACCOUNT_ID = '00000000-0000-4000-8000-0000000000a1';
/** The test account's DFX Ultra account (stored before the cases run). */
const ULTRA_ID = '00000000-0000-4000-8000-0000000007a1';

// Spark rows the cases below act on, stored directly in the database before the cases run.
const SPARK_IDENTITY = (decodeSparkAddress(VALID_SPARK_ADDRESS) as { identityPublicKey: string }).identityPublicKey;
const SPARK_ANSWERED_REQUEST = '00000000-0000-4000-8000-0000000005a1';
const SPARK_REFUSED_REQUEST = '00000000-0000-4000-8000-0000000005a2';
const SPARK_RECEIVE = '00000000-0000-4000-8000-0000000005b1';
const SPARK_SEND = '00000000-0000-4000-8000-0000000005c1';
const SPARK_REFUSED_SEND = '00000000-0000-4000-8000-0000000005c2';
const SPARK_RENEWED_SEND = '00000000-0000-4000-8000-0000000005c3';
const SPARK_SWAP_SEND = '00000000-0000-4000-8000-0000000005c4';

/** A login proof (32 bytes, base64url) and its Argon2id parameters, as a device derives them, for the e-mail cases. */
const EMAIL_LOGIN_PROOF = 'AQ'.repeat(21) + 'A';
/** The public key of a confirmation key (Ed25519, 32 bytes, base64url). */
const EMAIL_CONFIRM_PUBLIC_KEY = 'Aw'.repeat(21) + 'A';
const EMAIL_LOGIN_KDF = {
  name: 'argon2id',
  version: 19,
  memoryKiB: 65536,
  iterations: 3,
  parallelism: 1,
  salt: 'A'.repeat(22),
};

/** The transaction the receipt case renders: the stored previous transaction of storeSyncedChain, paying RECEIVE. */
const RECEIPT_TXID = spendableUtxo(100_000, 'f').txid;

/** A triple key of the Waystone cases, and a verify body: its synthetic spend with the signature of all three schemes. */
const WAYSTONE_KEY = syntheticSpend.publicKey;
const WAYSTONE_SPEND = new WaystoneRegtestService().prepare(WAYSTONE_KEY).spend;
const WAYSTONE_VERIFY_BODY = {
  unsignedTx: WAYSTONE_SPEND.unsignedTx,
  prevouts: WAYSTONE_SPEND.prevouts,
  inputIndex: 0,
  witness: [syntheticSpend.signature, syntheticSpend.leaves[0].script, syntheticSpend.leaves[0].controlBlock],
};

/** The registration of a triple key on the live Waystone path. */
const waystoneRegistration = (publicKey: string) => ({
  rulesVersion: 3,
  keyType: 'secp256k1+secp521r1+shrincs',
  publicKey,
  address: liveOutput(fromHex(publicKey)).address,
});
const WAYSTONE_LIVE = waystoneRegistration(`${WAYSTONE_KEY.slice(0, -2)}00`);
/** The registration of the stable key of the shared mode, and the accounts that already have their welcome grant there. */
const WAYSTONE_STABLE = { ...waystoneRegistration(TRIPLE_KEY), stableAddress: true };
const WAYSTONE_GRANTED_ACCOUNTS = 100_000;

/** A regtest account key (tpub) for the descriptor case, from a fixed seed. */
const DESCRIPTOR_KEY = HDKey.fromMasterSeed(Buffer.alloc(32, 1), { private: 0x04358394, public: 0x043587cf }).derive(
  "m/84'/1'/0'",
).publicExtendedKey;

/** Another regtest account key (tpub) for the xpub wallet case, from another fixed seed. */
const WATCH_ONLY_KEY = HDKey.fromMasterSeed(Buffer.alloc(32, 2), { private: 0x04358394, public: 0x043587cf }).derive(
  "m/84'/1'/0'",
).publicExtendedKey;
/** A key of another origin path for `POST wallets/descriptor`. */
const OTHER_ORIGIN_KEY = HDKey.fromMasterSeed(Buffer.alloc(32, 3), { private: 0x04358394, public: 0x043587cf }).derive(
  "m/48'/1'/0'/2'",
).publicExtendedKey;

// What the success cases act on: rows of the account `keeper`, a passkey account of its own (storeKeeperRows), so they
// neither find nor change what the cases of the test account do.
const KEEPER_ADDRESS = p2wpkh(5, REGTEST_PARAMS);
const KEEPER_CONFIRMED_PREPARE = '00000000-0000-4000-8000-00000000f0a1';
const KEEPER_CANCELLED_PREPARE = '00000000-0000-4000-8000-00000000f0a2';
const KEEPER_LOOKUP = '00000000-0000-4000-8000-00000000f0b1';
const KEEPER_SPARK_SEND = '00000000-0000-4000-8000-00000000f0c1';
const KEEPER_ADDRESS_WALLET = '00000000-0000-4000-8000-00000000f0d1';
const KEEPER_DEVICE_WALLET = '00000000-0000-4000-8000-00000000f0d2';
const KEEPER_HISTORY_ID = `h-${'A'.repeat(22)}`;
/** Two broadcast payments, one for the cancel and one for the speed-up, and an unconfirmed incoming transaction. */
const KEEPER_SENT_CANCELLED = signedPayment('b', RBF_SEQUENCE);
const KEEPER_SENT_SPED_UP = signedPayment('c', RBF_SEQUENCE);
const KEEPER_INCOMING = spendableUtxo(100_000, '3', KEEPER_ADDRESS, false);
/** The key whose payment of eight inputs, the most one payment has, is signed in the vectors of the Waystone tests. */
const KEEPER_WAYSTONE = waystoneRegistration(largestPayment.publicKey);
const KEEPER_WATCHED_ADDRESS = p2wpkh(6, REGTEST_PARAMS);
/** The key OpenCryptoPay pays from, on BitcoinRegtest as on every `loc`, and its two outputs: one to spend, one spent. */
const KEEPER_PAY_KEY = 12;
const KEEPER_PAY_ADDRESS = p2wpkh(KEEPER_PAY_KEY, REGTEST_PARAMS);
const KEEPER_PAY_COINS = ['6', '7'].map((byte) => spendableUtxo(100_000, byte, KEEPER_PAY_ADDRESS));
/** OpenCryptoPay payments: one whose link was read, one with an address to pay to, one whose outcome never came. */
const KEEPER_OFFERED_PAYMENT = '00000000-0000-4000-8000-00000000f0e1';
const KEEPER_READY_PAYMENT = '00000000-0000-4000-8000-00000000f0e2';
const KEEPER_LOST_PAYMENT = '00000000-0000-4000-8000-00000000f0e3';
const KEEPER_CHANGED_CONTACT = '00000000-0000-4000-8000-00000000f0e1';
const KEEPER_DELETED_CONTACT = '00000000-0000-4000-8000-00000000f0e2';
/** Contacts a request changes or deletes with the version it read, and one such requests find changed meanwhile. */
const KEEPER_VERSION_CHANGED_CONTACT = '00000000-0000-4000-8000-00000000f0e3';
const KEEPER_VERSION_DELETED_CONTACT = '00000000-0000-4000-8000-00000000f0e4';
const KEEPER_VERSION_CONFLICT_CONTACT = '00000000-0000-4000-8000-00000000f0e5';
const KEEPER_CONTACTS = [
  KEEPER_CHANGED_CONTACT,
  KEEPER_DELETED_CONTACT,
  KEEPER_VERSION_CHANGED_CONTACT,
  KEEPER_VERSION_DELETED_CONTACT,
  KEEPER_VERSION_CONFLICT_CONTACT,
];

/** The version of one of these contacts as storeContacts stores it: its name and its ten addresses. */
const storedContactVersion = (id: string, name = 'Contact') =>
  contactVersion({
    name,
    addresses: Array.from({ length: 10 }, (_, position) => ({
      address: `bc1q${createHash('md5').update(`${id}${position}`).digest('hex')}`,
    })) as StoredContact['addresses'],
  });
/** The version a device read of the contact that was renamed since. */
const KEEPER_STALE_VERSION = storedContactVersion(KEEPER_VERSION_CONFLICT_CONTACT, 'Contact of before');

/** Ten addresses of a contact, as a request names them. */
const contactAddresses = (seed: number) =>
  Array.from({ length: 10 }, (_, index) => ({ address: p2wpkh(seed + index, MAINNET_PARAMS) }));

/** The ciphertext of an encrypted secret and its key slots, as a device makes them. */
const SECRET_PAYLOAD = { v: 1, alg: 'A256GCM', nonce: 'AAAAAAAAAAAAAAAA', ciphertext: 'Q'.repeat(64) };
const passkeySlot = (id: string, credentialId: string) => ({
  v: 1,
  id,
  kind: 'passkey-prf',
  credentialId,
  nonce: 'AAAAAAAAAAAAAAAA',
  wrappedKey: 'Q'.repeat(64),
});
const passphraseSlot = (id: string) => ({
  v: 1,
  id,
  kind: 'passphrase',
  kdf: EMAIL_LOGIN_KDF,
  nonce: 'AAAAAAAAAAAAAAAA',
  wrappedKey: 'Q'.repeat(64),
});

/** The key of the EVM address every account of the cases has, and a payment of it per session, each with its own nonce. */
const EVM_KEY = new TestKey(11);
const EVM_RECIPIENT = `0x${'c4'.repeat(20)}` as const;
/** Above every nonce of the payments `storeEvmHistory` stores for the address. */
const EVM_NONCE = 100_000;
const evmPaymentFixture = (id: string, nonce: number) => {
  const fields = {
    to: EVM_RECIPIENT,
    nonce,
    value: 1_000n,
    gasLimit: 21_000n,
    maxFee: 3_000_000_000n,
    priorityFee: 1_000_000_000n,
  };
  return { id, nonce, raw: EVM_KEY.sign('Base', fields) };
};
const EVM_PAYMENTS = {
  stepUp: evmPaymentFixture('00000000-0000-4000-8000-0000000e0001', EVM_NONCE),
  email: evmPaymentFixture('00000000-0000-4000-8000-0000000e0002', EVM_NONCE + 1),
};
type EvmPaymentFixture = 'none' | 'prepared' | 'broadcast';
/** The OpenCryptoPay payment the account of each of `EVM_PAYMENTS` pays on Base. */
const EVM_OPEN_CRYPTO_PAY_PAYMENTS = {
  stepUp: '00000000-0000-4000-8000-00000000f0e4',
  email: '00000000-0000-4000-8000-00000000f0e5',
};

const UPSTREAMS = {
  // The local pair of the LNURL host list (loc only): the lookup route accepts a link of it and writes the lookup; only
  // the sync service would connect to its second origin.
  LNURL_LOCAL_ORIGINS: 'http://localhost:3999=http://lnurl.example',
  ESPLORA_BASE_URLS: JSON.stringify({ Bitcoin: 'https://esplora.example', BitcoinTestnet4: 'https://esplora.example' }),
  ESPLORA_REGTEST_URL: 'http://regtest-esplora.example:3000',
  // No endpoint reads these any more (step 4 prices, step 8 EVM); set here so an endpoint that still read them would
  // show it.
  EVM_RPC_URLS: JSON.stringify({ '1': 'https://evm-rpc.example' }),
  // Read by the sync service only since step 4; set here so an endpoint that still read them would show it.
  WALLET_PRICE_URL: 'https://prices.example/api/v3/simple/price?ids=bitcoin&vs_currencies=chf',
  WALLET_PRICE_HOSTS: 'prices.example',
  WALLET_PRICE_PROXY_ORIGIN: 'http://10.206.0.30:8080',
  WALLET_PRICE_HISTORY_URL:
    'https://prices.example/api/v3/coins/bitcoin/market_chart?vs_currency={currency}&days={days}',
  // The sync service's public key, so linking a DFX account runs its whole logic (seal, store) offline.
  WALLET_DFX_CREDENTIAL_PUBLIC_KEY: generateKeyPairSync('x25519').publicKey.export({ format: 'jwk' }).x as string,
};

type Case = {
  /** The registered route, as Express names it: `METHOD /v1/...` with its parameters. */
  route: string;
  /** What this case calls, for the failure message. */
  label: string;
  method: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  /**
   * Session of the test account (`true`), of the account whose passkey the revoke cases revoke, a session of the
   * test account of its own that the sign-out case ends, of the account whose passkey signs the step-up of a password
   * change, of the e-mail account, or of the account of the success cases (`keeper`).
   */
  session?: boolean | 'revoker' | 'signOut' | 'stepUp' | 'email' | 'keeper';
  /** The body, or a function that builds it right before the request (a passkey ceremony needs a fresh challenge). */
  json?: unknown | (() => Promise<unknown>);
  text?: string;
  /** The status the endpoint answers when the request reached its logic. */
  status: number;
  /** The `code` of the error body, for a case whose endpoint answers with an error. */
  code?: string;
  /** A feature of `walletFeatures` switched off for this case only (the test switches every feature on). */
  featureOff?: WalletFeature;
  /** The live Waystone routes run in the shared mode for this case only (the test starts them in the isolated one). */
  waystoneShared?: boolean;
  /** OpenCryptoPay pays on the EVM networks for this case only (`payOnEvm`): on `loc` it never does. */
  openCryptoPayEvm?: boolean;
  /** Checks what the request stored, for a case whose answer alone does not show that it did its whole work. */
  stored?: () => Promise<void>;
};

type Context = {
  submitBody: () => unknown;
  registerBody: () => Promise<unknown>;
  authenticateBody: () => Promise<unknown>;
  revokeBody: (confirmLast: boolean) => Promise<unknown>;
  /** The step-up and one new passphrase slot `slotId` for the secret `secretId`. */
  passwordChangeBody: (secretId: string, slotId: string) => Promise<unknown>;
  sparkSessionBody: () => Promise<unknown>;
  /**
   * The body of a Spark send in fiat, after the sync service wrote the price again: a send is converted only with a
   * price of the last 120 seconds, and the cases before this one may take longer.
   */
  sparkFiatSendBody: () => Promise<unknown>;
  /** The body of combine (two PSBTs, each signed by one key) or submit (one PSBT with both signatures). */
  ultraBody: (route: 'combine' | 'submit') => Promise<unknown>;
  /**
   * The body of the Ultra prepare, after the payment the submit case queued was broadcast: no broadcaster runs here,
   * and a queued payment of the account refuses every further prepare (409 `PaymentUnresolved`).
   */
  ultraPrepareBody: () => Promise<unknown>;
  /**
   * Sends the request of the first case of another route, for a case that needs what that one stores, and gives
   * `body`. So every endpoint passes alone, in any order (scripts/response-times/measure.js runs one at a time).
   */
  after: (route: string, body?: unknown) => Promise<unknown>;
  /** The WebAuthn credential id of the passkey of the account `keeper`. */
  keeperCredential: string;
  /** Stores a secret (`POST path`) in the account of `session` for a case that needs one, and gives `body`. */
  withSecret: (
    session: 'keeper' | 'stepUp' | 'email',
    path: string,
    secret: unknown,
    body?: unknown,
  ) => Promise<unknown>;
  /**
   * Stores current fee estimates, as the sync service writes them, and gives `body`. Only the success cases, which run
   * last, use it: earlier cases need a database without fee estimates.
   */
  synced: (body?: unknown) => Promise<unknown>;
  /**
   * Stores the prices of every asset at the volume of Production, so that its price routes are measured at it: each
   * series of each asset full, `all` with one point a day since the first day CoinGecko has of Bitcoin. Gives no body.
   */
  pricesAtVolume: () => Promise<undefined>;
  /** The body of a device proof: a fresh challenge of the device wallet, signed with its key. */
  deviceProofBody: () => Promise<unknown>;
  /** The body of a payment of the device wallet, bound, synced and funded for this case. */
  devicePrepareBody: () => Promise<unknown>;
  /**
   * Leaves the keeper's row of ten accepted reloads with this many of them within the last 60 seconds, in the table of
   * the contract state or in that of the balances. It gives no body: the reload takes none.
   */
  reloadsWithin: (recent: number, table?: 'deuro_frankencoin_reload' | 'balance_reload') => Promise<undefined>;
  /** The same for the keeper's reload of an asset, which has ended, with 99 accepted reloads in the last 24 hours. */
  assetReloadsWithin: (recent: number) => Promise<undefined>;
  /**
   * The body of a Waystone submit: a payment of eight inputs, prepared for this case and signed. With `behind`, another
   * submit of that size is on its way first, whose last signature does not hold, so all its inputs are checked too.
   */
  waystoneSubmitBody: (behind?: boolean) => Promise<unknown>;
  /** The body of a stable Waystone registration, with WAYSTONE_GRANTED_ACCOUNTS paid accounts stored before it. */
  waystoneStableBody: () => Promise<unknown>;
  /** Checks that the stable registration created the welcome grant (the statement that also sends its `NOTIFY`). */
  waystoneGrantStored: () => Promise<void>;
  /**
   * Stores the tip and the fee estimates of mainnet, as the sync service writes them, and gives the body of a Bitcoin
   * step of an OpenCryptoPay payment of the keeper; for a submit its transaction is prepared and signed first. Only the
   * success cases, which run last, use it: an earlier case needs mainnet not synced.
   */
  openCryptoPayBody: (step: 'prepare' | 'submit' | 'recover/prepare' | 'recover/submit') => Promise<unknown>;
  /** Leaves the account of `session` with this one EVM payment, or with none, and gives `body`. */
  evmPayment: (session: keyof typeof EVM_PAYMENTS, state: EvmPaymentFixture, body?: unknown) => Promise<unknown>;
  /**
   * Leaves the account of `session` with its OpenCryptoPay payment on Base, activated as the sync service leaves it, and
   * gives the body of the step; for a submit its payment of the family is prepared for it first.
   */
  openCryptoPayEvmBody: (session: keyof typeof EVM_PAYMENTS, step: 'prepare' | 'submit') => Promise<unknown>;
  /** Checks that the submit queued the payment of `session` for the provider. */
  openCryptoPayEvmStored: (session: keyof typeof EVM_PAYMENTS) => Promise<void>;
};

function cases(context: Context): Case[] {
  const bitcoin = '/v1/wallet/bitcoin/BitcoinRegtest';
  const bitcoinRoute = '/v1/wallet/bitcoin/:blockchain';
  const openCryptoPay = '/v1/wallet/open-crypto-pay/payments';
  const ultra = '/v1/wallet/ultra/BitcoinRegtest';
  const ultraRoute = '/v1/wallet/ultra/:blockchain';
  return [
    { route: 'GET /v1/wallet/health', label: 'health', status: 200, method: 'GET', path: '/v1/wallet/health' },
    { route: 'GET /v1/wallet/config', label: 'wallet families', status: 200, method: 'GET', path: '/v1/wallet/config' },
    { route: 'GET /v1/wallet/chains', label: 'chain list', status: 200, method: 'GET', path: '/v1/wallet/chains' },
    {
      route: 'GET /v1/wallet/lists/:id',
      label: 'blocklist',
      status: 200,
      method: 'GET',
      path: '/v1/wallet/lists/blocklist',
    },

    // Passkey ceremonies, success paths: a software authenticator answers fresh challenges (test-authenticator.ts).
    {
      route: 'POST /v1/wallet/register/begin',
      label: 'register begin',
      status: 200,
      method: 'POST',
      path: '/v1/wallet/register/begin',
      json: {},
    },
    {
      route: 'POST /v1/wallet/register/finish',
      label: 'register finish',
      status: 200,
      method: 'POST',
      path: '/v1/wallet/register/finish',
      json: () => context.registerBody(),
    },
    {
      route: 'POST /v1/wallet/authenticate/begin',
      label: 'authenticate begin',
      status: 200,
      method: 'POST',
      path: '/v1/wallet/authenticate/begin',
      json: {},
    },
    {
      route: 'POST /v1/wallet/authenticate/finish',
      label: 'authenticate finish',
      status: 200,
      method: 'POST',
      path: '/v1/wallet/authenticate/finish',
      json: () => context.authenticateBody(),
    },
    {
      route: 'POST /v1/wallet/revoke/begin',
      label: 'revoke begin',
      status: 200,
      method: 'POST',
      path: '/v1/wallet/revoke/begin',
      session: 'revoker',
      json: {},
    },
    {
      route: 'POST /v1/wallet/revoke/finish',
      label: 'revoke finish, last passkey without confirmation',
      status: 409,
      code: 'LastCredential',
      method: 'POST',
      path: '/v1/wallet/revoke/finish',
      session: 'revoker',
      json: () => context.revokeBody(false),
    },
    {
      route: 'POST /v1/wallet/revoke/finish',
      label: 'revoke finish',
      status: 200,
      method: 'POST',
      path: '/v1/wallet/revoke/finish',
      session: 'revoker',
      json: () => context.revokeBody(true),
    },
    {
      route: 'GET /v1/wallet/credentials',
      label: 'credential list',
      status: 200,
      method: 'GET',
      path: '/v1/wallet/credentials',
      session: true,
    },
    {
      route: 'POST /v1/wallet/logout',
      label: 'sign out',
      status: 204,
      method: 'POST',
      path: '/v1/wallet/logout',
      session: 'signOut',
    },
    {
      route: 'POST /v1/wallet/session/reload-secret',
      label: 'reload secret of the session',
      status: 200,
      method: 'POST',
      path: '/v1/wallet/session/reload-secret',
      session: true,
    },
    {
      route: 'POST /v1/wallet/session/activity',
      label: 'activity signal of the session',
      status: 204,
      method: 'POST',
      path: '/v1/wallet/session/activity',
      session: true,
    },

    // Settings of the account (feature walletSettings, switched on for this test): the database of this service only.
    {
      route: 'GET /v1/wallet/settings',
      label: 'settings of the account',
      status: 200,
      method: 'GET',
      path: '/v1/wallet/settings',
      session: true,
    },
    {
      route: 'POST /v1/wallet/settings',
      label: 'change the display currency',
      status: 200,
      method: 'POST',
      path: '/v1/wallet/settings',
      session: true,
      json: { currency: 'EUR' },
    },

    // The contact book of an account near its cap, among the books of many accounts (storeContacts).
    {
      route: 'GET /v1/wallet/contacts',
      label: 'contact book near its cap',
      status: 200,
      method: 'GET',
      path: '/v1/wallet/contacts',
      session: 'keeper',
    },
    {
      route: 'POST /v1/wallet/contacts',
      label: 'create a contact with ten addresses',
      status: 201,
      method: 'POST',
      path: '/v1/wallet/contacts',
      session: 'keeper',
      json: { name: 'Alice', addresses: contactAddresses(100) },
    },
    {
      route: 'POST /v1/wallet/contacts/:id',
      label: 'change the name and the ten addresses of a contact',
      status: 200,
      method: 'POST',
      path: `/v1/wallet/contacts/${KEEPER_CHANGED_CONTACT}`,
      session: 'keeper',
      json: { name: 'Bob', addresses: contactAddresses(120) },
    },
    // With the version it read: the contact is read and compared under the lock of the write, then written.
    {
      route: 'POST /v1/wallet/contacts/:id',
      label: 'change the name and the ten addresses of a contact from the version it has',
      status: 200,
      method: 'POST',
      path: `/v1/wallet/contacts/${KEEPER_VERSION_CHANGED_CONTACT}`,
      session: 'keeper',
      json: {
        name: 'Carol',
        addresses: contactAddresses(140),
        version: storedContactVersion(KEEPER_VERSION_CHANGED_CONTACT),
      },
    },
    {
      route: 'POST /v1/wallet/contacts/:id',
      label: 'refuse the change of a contact from a version it no longer has',
      status: 409,
      code: 'ContactChanged',
      method: 'POST',
      path: `/v1/wallet/contacts/${KEEPER_VERSION_CONFLICT_CONTACT}`,
      session: 'keeper',
      json: { name: 'Dave', addresses: contactAddresses(160), version: KEEPER_STALE_VERSION },
    },
    {
      route: 'POST /v1/wallet/contacts/:id/delete',
      label: 'delete a contact with ten addresses',
      status: 204,
      method: 'POST',
      path: `/v1/wallet/contacts/${KEEPER_DELETED_CONTACT}/delete`,
      session: 'keeper',
    },
    {
      route: 'POST /v1/wallet/contacts/:id/delete-unchanged',
      label: 'delete a contact with ten addresses from the version it has',
      status: 204,
      method: 'POST',
      path: `/v1/wallet/contacts/${KEEPER_VERSION_DELETED_CONTACT}/delete-unchanged`,
      session: 'keeper',
      json: { version: storedContactVersion(KEEPER_VERSION_DELETED_CONTACT) },
    },
    {
      route: 'POST /v1/wallet/contacts/:id/delete-unchanged',
      label: 'refuse the deletion of a contact from a version it no longer has',
      status: 409,
      code: 'ContactChanged',
      method: 'POST',
      path: `/v1/wallet/contacts/${KEEPER_VERSION_CONFLICT_CONTACT}/delete-unchanged`,
      session: 'keeper',
      json: { version: KEEPER_STALE_VERSION },
    },

    // The Waystone regtest experiment (feature waystoneRegtest, switched on for this test; ENVIRONMENT loc answers
    // BitcoinRegtest): computed in the process, no table, no other service.
    {
      route: 'POST /v1/wallet/waystone/regtest/prepare',
      label: 'P2MR output and synthetic spend of the Waystone regtest experiment',
      status: 200,
      method: 'POST',
      path: '/v1/wallet/waystone/regtest/prepare',
      session: true,
      json: { publicKey: WAYSTONE_KEY },
    },
    {
      route: 'POST /v1/wallet/waystone/regtest/verify',
      label: 'check of a P2MR witness of the Waystone regtest experiment',
      status: 200,
      method: 'POST',
      path: '/v1/wallet/waystone/regtest/verify',
      session: true,
      json: WAYSTONE_VERIFY_BODY,
    },
    {
      route: 'POST /v1/wallet/waystone/regtest/prepare',
      label: 'Waystone prepare while the waystoneRegtest feature is off',
      status: 403,
      code: 'WalletFeatureDisabled',
      method: 'POST',
      path: '/v1/wallet/waystone/regtest/prepare',
      session: true,
      json: { publicKey: WAYSTONE_KEY },
      featureOff: 'waystoneRegtest',
    },
    // The live regtest path: the database of this service only (the node state is stored before the cases run); only
    // the sync service talks to the node.
    {
      route: 'POST /v1/wallet/waystone/regtest/live/address',
      label: 'register the live address of the Waystone regtest path',
      status: 200,
      method: 'POST',
      path: '/v1/wallet/waystone/regtest/live/address',
      session: true,
      json: WAYSTONE_LIVE,
    },
    {
      route: 'POST /v1/wallet/waystone/regtest/live/faucet',
      label: 'queue a faucet request of the Waystone regtest path',
      status: 200,
      method: 'POST',
      path: '/v1/wallet/waystone/regtest/live/faucet',
      session: true,
      json: () => context.after('POST /v1/wallet/waystone/regtest/live/address', {}),
    },
    {
      route: 'GET /v1/wallet/waystone/regtest/live/account',
      label: 'live account of the Waystone regtest path',
      status: 200,
      method: 'GET',
      path: '/v1/wallet/waystone/regtest/live/account',
      session: true,
    },
    {
      route: 'POST /v1/wallet/waystone/regtest/live/prepare',
      label: 'prepare a payment of the Waystone regtest path',
      // No UTXO is stored for the address: the logic ran and found none.
      status: 422,
      code: 'WaystoneInsufficientFunds',
      method: 'POST',
      path: '/v1/wallet/waystone/regtest/live/prepare',
      session: true,
      json: () =>
        context.after('POST /v1/wallet/waystone/regtest/live/address', {
          rulesVersion: 3,
          destination: WAYSTONE_LIVE.address,
          amountSats: 1000,
        }),
    },
    {
      route: 'POST /v1/wallet/waystone/regtest/live/submit',
      label: 'submit a payment of the Waystone regtest path',
      status: 404,
      code: 'WaystonePrepareNotFound',
      method: 'POST',
      path: '/v1/wallet/waystone/regtest/live/submit',
      session: true,
      json: { prepareId: '00000000-0000-4000-8000-00000000ab01', signedTx: '02' },
    },

    {
      route: 'PUT /v1/wallet/addresses',
      label: 'store a bitcoin address',
      status: 200,
      method: 'PUT',
      path: '/v1/wallet/addresses',
      session: true,
      json: { chain: 'bitcoin', address: p2wpkh(1, MAINNET_PARAMS) },
    },
    {
      route: 'PUT /v1/wallet/addresses',
      label: 'store an EVM address, for the sync service to read',
      status: 200,
      method: 'PUT',
      path: '/v1/wallet/addresses',
      session: true,
      json: { chain: 'ethereum', address: `0x${'ab'.repeat(20)}` },
    },
    {
      route: 'PUT /v1/wallet/addresses',
      label: 'refuse a text that is no EVM address',
      status: 400,
      code: 'AddressInvalid',
      method: 'PUT',
      path: '/v1/wallet/addresses',
      session: true,
      json: { chain: 'ethereum', address: '0x12' },
    },
    {
      route: 'GET /v1/wallet/addresses',
      label: 'address list',
      status: 200,
      method: 'GET',
      path: '/v1/wallet/addresses',
      session: true,
    },
    {
      route: 'POST /v1/wallet/diagnostics',
      label: 'diagnostics',
      status: 201,
      method: 'POST',
      path: '/v1/wallet/diagnostics',
      json: { event: 'architecture-test' },
    },

    // Public Esplora paths from the database (step 3), BitcoinRegtest included.
    {
      route: 'GET /v1/wallet/esplora/:blockchain/*',
      label: 'Esplora paths from the database, Bitcoin',
      status: 503,
      code: 'ChainNotSynced',
      method: 'GET',
      path: '/v1/wallet/esplora/Bitcoin/blocks/tip/height',
    },
    {
      route: 'GET /v1/wallet/esplora/:blockchain/*',
      label: 'Esplora paths from the database, BitcoinRegtest',
      status: 503,
      code: 'ChainNotSynced',
      method: 'GET',
      path: '/v1/wallet/esplora/BitcoinRegtest/fee-estimates',
    },

    // Bitcoin wallet routes.
    {
      route: `POST ${bitcoinRoute}/account`,
      label: 'account view (balance, UTXOs, history)',
      status: 200,
      method: 'POST',
      path: `${bitcoin}/account`,
      session: true,
      json: { addresses: [RECEIVE, CHANGE] },
    },
    {
      route: `GET ${bitcoinRoute}/fees`,
      label: 'fee rates',
      status: 200,
      method: 'GET',
      path: `${bitcoin}/fees`,
      session: true,
    },
    {
      route: `POST ${bitcoinRoute}/descriptor`,
      label: 'register a descriptor',
      status: 201,
      method: 'POST',
      path: `${bitcoin}/descriptor`,
      session: true,
      json: { descriptor: `wpkh([00000000/84h/1h/0h]${DESCRIPTOR_KEY}/<0;1>/*)` },
    },
    {
      route: `POST ${bitcoinRoute}/prepare`,
      label: 'prepare a payment for a hardware wallet',
      // The feature switch reaches the Nest-wired service: with hardwareWallets on, the derivation logic ran and found
      // none for the passkey addresses (a lost WalletFeatures injection would answer 403 WalletFeatureDisabled).
      // Refused before anything is stored, so the next case still finds the coins. The feature customFeeRate is off
      // here: it checks an explicit fee rate against stored fee estimates, which this database has none of (the
      // Esplora and cancel cases below rely on that).
      status: 422,
      code: 'DerivationUnknown',
      featureOff: 'customFeeRate',
      method: 'POST',
      path: `${bitcoin}/prepare`,
      session: true,
      json: {
        addresses: [RECEIVE, CHANGE],
        changeAddress: CHANGE,
        destination: DESTINATION,
        amount: '40000',
        feeRateSatPerVb: 2,
        bip32Derivation: true,
      },
    },
    {
      route: `POST ${bitcoinRoute}/prepare`,
      label: 'prepare a payment',
      status: 201,
      // Without stored fee estimates, as above: the explicit fee rate goes through unchecked.
      featureOff: 'customFeeRate',
      method: 'POST',
      path: `${bitcoin}/prepare`,
      session: true,
      // Only RECEIVE: the stored signed payment of the submit case below spends from CHANGE, so this prepare does not
      // replace it (a prepare replaces the account's unsubmitted prepares of the addresses it names).
      json: {
        addresses: [RECEIVE],
        changeAddress: CHANGE,
        destination: DESTINATION,
        amount: '40000',
        feeRateSatPerVb: 2,
      },
    },
    {
      route: `POST ${bitcoinRoute}/prepare`,
      label: 'prepare a payment of a swap',
      // A swap is paid on a production network only: the check that its target is offered runs (storeSwapAssets) and
      // passes, then the prepare finds no synced tip of Bitcoin here. Every prepare uses the budget of its account
      // (PrepareLimiter, also one that ends in an error), and the cases of the default account use all of it in one
      // window: this one runs in the account of the step-up passkey, which prepares nothing else.
      status: 503,
      code: 'ChainSyncStale',
      featureOff: 'customFeeRate',
      method: 'POST',
      path: '/v1/wallet/bitcoin/Bitcoin/prepare',
      session: 'stepUp',
      json: {
        addresses: [p2wpkh(1, MAINNET_PARAMS)],
        changeAddress: p2wpkh(2, MAINNET_PARAMS),
        destination: p2wpkh(3, MAINNET_PARAMS),
        amount: '40000',
        feeRateSatPerVb: 2,
        swap: { orderUid: 'Q0000000000000201', targetAssetId: 'Spark:BTC', targetAmount: '0.00039' },
      },
    },
    {
      route: `POST ${bitcoinRoute}/submit`,
      label: 'submit a signed payment (send)',
      // Queued in the outbox; the broadcaster of the sync service does not run here, so submit answers `queued`. The
      // stored signed payment carries no passkey confirmation, so its feature is off for this case.
      status: 202,
      featureOff: 'transactionPasskeyConfirmation',
      method: 'POST',
      path: `${bitcoin}/submit`,
      session: true,
      json: context.submitBody(),
    },
    {
      route: `POST ${bitcoinRoute}/prepare/:prepareId/confirm/begin`,
      label: 'begin the passkey confirmation of a prepared payment',
      // A prepared payment this account never made: the feature switch and the session let it through, the logic ran
      // and found none.
      status: 404,
      code: 'PrepareNotFound',
      method: 'POST',
      path: `${bitcoin}/prepare/00000000-0000-4000-8000-00000000c0de/confirm/begin`,
      session: true,
    },
    {
      route: `POST ${bitcoinRoute}/prepare/:prepareId/cancel`,
      label: 'cancel a prepared payment',
      // A prepared payment this account never made: the logic ran and found none.
      status: 404,
      code: 'PrepareNotFound',
      method: 'POST',
      path: `${bitcoin}/prepare/00000000-0000-4000-8000-00000000c0de/cancel`,
      session: true,
    },
    {
      route: `POST ${bitcoinRoute}/outgoing/:txid/cancel`,
      label: 'cancel a sent payment with a replacement',
      // The feature switch let it through (a lost WalletFeatures injection would answer 403 WalletFeatureDisabled), and
      // the logic read the fee estimates from the database: this test stores none (prepare above takes an explicit
      // rate), so it answers from there.
      status: 503,
      code: 'FeeEstimatesStale',
      method: 'POST',
      path: `${bitcoin}/outgoing/${'c'.repeat(64)}/cancel`,
      session: true,
    },
    {
      route: `POST ${bitcoinRoute}/outgoing/:txid/speed-up`,
      label: 'speed up a sent payment with a replacement',
      // As cancel: the feature switch let it through, and the logic read the fee estimates from the database (none).
      status: 503,
      code: 'FeeEstimatesStale',
      method: 'POST',
      path: `${bitcoin}/outgoing/${'c'.repeat(64)}/speed-up`,
      session: true,
      json: { feeRateSatPerVb: 10 },
    },
    {
      route: `POST ${bitcoinRoute}/incoming/:txid/speed-up`,
      label: 'speed up an incoming transaction with a child',
      status: 503,
      code: 'FeeEstimatesStale',
      method: 'POST',
      path: `${bitcoin}/incoming/${'c'.repeat(64)}/speed-up`,
      session: true,
      json: { addresses: [RECEIVE], feeRateSatPerVb: 10 },
    },
    {
      route: `POST ${bitcoinRoute}/balance-history`,
      label: 'balance history',
      status: 200,
      method: 'POST',
      path: `${bitcoin}/balance-history`,
      session: true,
      json: { addresses: [RECEIVE, CHANGE], currency: 'chf', period: '1w' },
    },

    // DFX Ultra 2-of-3 account: the descriptor of the test keys, then a payment from the output stored for it,
    // signed by two of the keys in the test, combined and queued.
    {
      route: `POST ${ultraRoute}/descriptor`,
      label: 'register an Ultra descriptor',
      status: 201,
      method: 'POST',
      path: `${ultra}/descriptor`,
      session: true,
      json: { descriptor: ultraDescriptor() },
    },
    {
      route: `POST ${ultraRoute}/account`,
      label: 'Ultra account view',
      status: 200,
      method: 'POST',
      path: `${ultra}/account`,
      session: true,
      json: { id: ULTRA_ID },
    },
    {
      route: `POST ${ultraRoute}/prepare`,
      label: 'prepare an Ultra payment',
      status: 201,
      method: 'POST',
      path: `${ultra}/prepare`,
      session: true,
      json: () => context.ultraPrepareBody(),
    },
    {
      route: `POST ${ultraRoute}/combine`,
      label: 'combine Ultra signatures',
      status: 200,
      method: 'POST',
      path: `${ultra}/combine`,
      session: true,
      json: () => context.ultraBody('combine'),
    },
    {
      route: `POST ${ultraRoute}/submit`,
      label: 'submit an Ultra payment',
      // Queued in the outbox; the broadcaster of the sync service does not run here. The PSBT carries no passkey
      // confirmation, so its feature is off for this case, as on the submit of the Bitcoin routes.
      status: 202,
      featureOff: 'transactionPasskeyConfirmation',
      method: 'POST',
      path: `${ultra}/submit`,
      session: true,
      json: () => context.ultraBody('submit'),
    },
    // The same routes with the `ultra` feature switched off: refused before the session and the body.
    ...(['descriptor', 'account', 'prepare', 'combine', 'submit'] as const).map((name): Case => ({
      route: `POST ${ultraRoute}/${name}`,
      label: `${name} while the ultra feature is off`,
      status: 403,
      code: 'WalletFeatureDisabled',
      method: 'POST',
      path: `${ultra}/${name}`,
      session: true,
      json: {},
      featureOff: 'ultra',
    })),

    // Prices.
    {
      route: 'GET /v1/wallet/prices',
      label: 'prices',
      status: 200,
      method: 'GET',
      path: '/v1/wallet/prices',
    },
    {
      route: 'GET /v1/wallet/prices/btc/history',
      label: 'price history',
      status: 200,
      method: 'GET',
      path: '/v1/wallet/prices/btc/history?currency=chf&period=1w',
    },
    // The price and the price history of every asset (docs/asset-prices.md); they have no feature switch.
    {
      route: 'GET /v1/wallet/assets/:asset/price',
      label: 'price of an asset',
      status: 200,
      method: 'GET',
      path: '/v1/wallet/assets/BTC/price',
      json: () => context.pricesAtVolume(),
    },
    {
      route: 'GET /v1/wallet/assets/:asset/price/history',
      label: 'price history of an asset',
      status: 200,
      method: 'GET',
      // The longest series there is.
      path: '/v1/wallet/assets/BTC/price/history?currency=chf&period=all',
      json: () => context.pricesAtVolume(),
    },
    // Its reload is a request row. The keeper has one already, among those of 2,000 other accounts (storeAssetReloads):
    // the progress of its reload, one more request while its window has room for one, and one that finds it full. The
    // routes need no key, so a password account (e-mail login) asks and reads the same way: its first reload, and the
    // progress of an account that may not have asked yet.
    ...(
      [
        ['GET', 'the progress of a reload of an asset', 'keeper', 10, { status: 200 }],
        ['POST', 'the last reload of an asset of a minute', 'keeper', 9, { status: 202 }],
        ['POST', 'a reload of an asset over the limit', 'keeper', 10, { status: 429, code: 'AssetReloadRateLimited' }],
        ['GET', 'the progress of a reload of an asset of an e-mail account', 'email', 10, { status: 200 }],
        ['POST', 'a reload of an asset of an e-mail account', 'email', 10, { status: 202 }],
      ] as const
    ).map(([method, label, session, recent, answer]): Case => ({
      route: `${method} /v1/wallet/assets/:asset/price/reload`,
      label,
      method,
      path: `/v1/wallet/assets/BTC/price/reload${method === 'POST' ? '?currency=chf&period=all' : ''}`,
      session,
      json: () => context.assetReloadsWithin(recent),
      ...answer,
    })),
    // The value of sats (feature fiatValues, switched on for this test), and the route while it is off.
    {
      route: 'GET /v1/wallet/prices/btc/value',
      label: 'BTC value',
      status: 200,
      method: 'GET',
      path: '/v1/wallet/prices/btc/value?sats=150000&currency=chf',
    },
    {
      route: 'GET /v1/wallet/prices/btc/value',
      label: 'BTC value while the fiatValues feature is off',
      status: 403,
      code: 'WalletFeatureDisabled',
      method: 'GET',
      path: '/v1/wallet/prices/btc/value?sats=150000&currency=chf',
      featureOff: 'fiatValues',
    },

    // Lightning and LNURL (spark family).
    {
      route: 'GET /v1/wallet/lnurl',
      label: 'LNURL lookup',
      status: 403,
      code: 'LookupDisabled',
      method: 'GET',
      path: `/v1/wallet/lnurl?url=${encodeURIComponent('https://lnurl.example/lnurlp/alice')}`,
    },
    {
      route: 'GET /v1/wallet/lightning-address/:address',
      label: 'Lightning address lookup',
      status: 403,
      code: 'LookupDisabled',
      method: 'GET',
      path: '/v1/wallet/lightning-address/alice@lightning.example',
    },
    // The LNURL lookups of scan to pay (feature openCryptoPay and lookup lnurl switched on for this test): written to
    // and answered from lnurl_lookup; the sync service resolves them.
    {
      route: 'POST /v1/wallet/lnurl/lookups',
      label: 'LNURL lookup request',
      status: 201,
      method: 'POST',
      path: '/v1/wallet/lnurl/lookups',
      session: true,
      json: { input: 'http://localhost:3999/v1/lnurlp/pl_offline' },
    },
    {
      route: 'GET /v1/wallet/lnurl/lookups/:id',
      label: 'LNURL lookup answer of an unknown id',
      status: 404,
      code: 'LnurlLookupNotFound',
      method: 'GET',
      path: '/v1/wallet/lnurl/lookups/00000000-0000-4000-8000-00000000abcd?waitSeconds=0',
      session: true,
    },
    {
      route: 'POST /v1/wallet/lnurl/lookups/:id/renew',
      label: 'LNURL lookup renewal of an unknown id',
      status: 404,
      code: 'LnurlLookupNotFound',
      method: 'POST',
      path: '/v1/wallet/lnurl/lookups/00000000-0000-4000-8000-00000000abcd/renew',
      session: true,
    },

    // OpenCryptoPay payments (feature openCryptoPay): written to and answered from open_crypto_pay_payment; the sync
    // service reads the links and hands the transactions over.
    {
      route: 'POST /v1/wallet/open-crypto-pay/payments',
      label: 'OpenCryptoPay payment request',
      status: 201,
      method: 'POST',
      path: openCryptoPay,
      session: true,
      json: { input: 'http://localhost:3999/v1/lnurlp/pl_offline' },
    },
    {
      route: 'POST /v1/wallet/open-crypto-pay/payments',
      label: 'OpenCryptoPay payment request while the feature is off',
      status: 403,
      code: 'WalletFeatureDisabled',
      method: 'POST',
      path: openCryptoPay,
      json: { input: 'http://localhost:3999/v1/lnurlp/pl_offline' },
      featureOff: 'openCryptoPay',
    },
    {
      route: 'GET /v1/wallet/open-crypto-pay/payments/:id',
      label: 'OpenCryptoPay payment of an unknown id',
      status: 404,
      code: 'OpenCryptoPayNotFound',
      method: 'GET',
      path: `${openCryptoPay}/00000000-0000-4000-8000-00000000abcd?waitSeconds=0`,
      session: true,
    },
    ...(
      [
        ['renew', undefined],
        ['select', { methodId: 'Bitcoin:BTC' }],
        ['prepare', { addresses: [KEEPER_PAY_ADDRESS], changeAddress: KEEPER_PAY_ADDRESS, feeRateSatPerVb: 2 }],
        ['submit', { prepareId: '00000000-0000-4000-8000-00000000abcd', transactionHex: '00' }],
        ['recover/prepare', { changeAddress: KEEPER_PAY_ADDRESS, feeRateSatPerVb: 2 }],
        ['recover/submit', { prepareId: '00000000-0000-4000-8000-00000000abcd', transactionHex: '00' }],
        ['evm/prepare', { fee: 'normal' }],
        ['evm/submit', { prepareId: '00000000-0000-4000-8000-00000000abcd', transaction: '0x00' }],
      ] as const
    ).map(([action, json]): Case => ({
      route: `POST /v1/wallet/open-crypto-pay/payments/:id/${action}`,
      label: `OpenCryptoPay ${action} of an unknown id`,
      status: 404,
      code: 'OpenCryptoPayNotFound',
      method: 'POST',
      path: `${openCryptoPay}/00000000-0000-4000-8000-00000000abcd/${action}`,
      session: true,
      json,
    })),

    // Spark (spark family): the device's session, its sign requests, and the requests the sync service carries out.
    // The cases run in this order; the session ends last, so the sign requests are polled on a live session.
    {
      route: 'POST /v1/wallet/spark/identity-challenge',
      label: 'Spark identity challenge',
      status: 201,
      method: 'POST',
      path: '/v1/wallet/spark/identity-challenge',
      session: true,
      json: { identityPublicKey: SPARK_IDENTITY, purpose: 'session' },
    },
    {
      route: 'PUT /v1/wallet/spark/session',
      label: 'Spark session start',
      status: 200,
      method: 'PUT',
      path: '/v1/wallet/spark/session',
      session: true,
      json: () => context.sparkSessionBody(),
    },
    {
      route: 'GET /v1/wallet/spark/state',
      label: 'Spark state',
      status: 200,
      method: 'GET',
      path: '/v1/wallet/spark/state',
      session: true,
    },
    {
      route: 'GET /v1/wallet/spark/sign-requests',
      label: 'Spark sign requests',
      status: 200,
      method: 'GET',
      path: '/v1/wallet/spark/sign-requests',
      session: true,
    },
    {
      route: 'POST /v1/wallet/spark/sign-requests/:id/answer',
      label: 'Spark sign request answer',
      status: 204,
      method: 'POST',
      path: `/v1/wallet/spark/sign-requests/${SPARK_ANSWERED_REQUEST}/answer`,
      session: true,
      json: { answer: { signature: '00' } },
    },
    {
      route: 'POST /v1/wallet/spark/sign-requests/:id/refusal',
      label: 'Spark sign request refusal',
      status: 204,
      method: 'POST',
      path: `/v1/wallet/spark/sign-requests/${SPARK_REFUSED_REQUEST}/refusal`,
      session: true,
      json: { code: 'policy' },
    },
    {
      route: 'GET /v1/wallet/spark/payments',
      label: 'Spark payments',
      status: 200,
      method: 'GET',
      path: '/v1/wallet/spark/payments',
      session: true,
    },
    {
      route: 'POST /v1/wallet/spark/receive',
      label: 'Spark receive request',
      status: 201,
      method: 'POST',
      path: '/v1/wallet/spark/receive',
      session: true,
      json: { method: 'bolt11', amountSats: 1000 },
    },
    {
      route: 'GET /v1/wallet/spark/receive/:id',
      label: 'Spark receive status',
      status: 200,
      method: 'GET',
      path: `/v1/wallet/spark/receive/${SPARK_RECEIVE}`,
      session: true,
    },
    {
      route: 'POST /v1/wallet/spark/send',
      label: 'Spark send request',
      status: 201,
      method: 'POST',
      path: '/v1/wallet/spark/send',
      session: true,
      json: {
        destination: VALID_SPARK_ADDRESS,
        amountSats: 1000,
        swap: { orderUid: 'Q0000000000000202', targetAssetId: 'Bitcoin:BTC', targetAmount: '0.00000990' },
      },
    },
    {
      route: 'GET /v1/wallet/spark/send/:id',
      label: 'Spark send status',
      status: 200,
      method: 'GET',
      path: `/v1/wallet/spark/send/${SPARK_SEND}`,
      session: true,
    },
    // `HEAD` has a handler of its own (no query values, no wait); it reads the same prepared send.
    {
      route: 'HEAD /v1/wallet/spark/send/:id',
      label: 'Spark send status without a body',
      status: 200,
      method: 'HEAD',
      path: `/v1/wallet/spark/send/${SPARK_SEND}`,
      session: true,
    },
    {
      route: 'POST /v1/wallet/spark/send/:id/signature',
      label: 'Spark send signature',
      status: 201,
      // While transactionPasskeyConfirmation is on, a signature needs the passkey confirmation of the send (403
      // TransactionConfirmationRequired), so its feature is off for this case: the signature reaches the store.
      featureOff: 'transactionPasskeyConfirmation',
      method: 'POST',
      path: `/v1/wallet/spark/send/${SPARK_SEND}/signature`,
      session: true,
      json: { signature: { type: 'transfer', signed: {} } },
    },
    // A send of an LNURL lookup: the lookup is read from lnurl_lookup (here an unknown one).
    {
      route: 'POST /v1/wallet/spark/send',
      label: 'Spark send of an unknown LNURL lookup',
      status: 404,
      code: 'LnurlLookupNotFound',
      method: 'POST',
      path: '/v1/wallet/spark/send',
      session: true,
      json: { lookupId: '00000000-0000-4000-8000-00000000abcd' },
    },
    // A send with a request id and an amount in fiat: converted with the price the sync service wrote (price_quote).
    {
      route: 'POST /v1/wallet/spark/send',
      label: 'Spark send request in fiat with a request id',
      status: 201,
      method: 'POST',
      path: '/v1/wallet/spark/send',
      session: true,
      json: () => context.sparkFiatSendBody(),
    },
    {
      route: 'GET /v1/wallet/spark/sends',
      label: 'Spark send list',
      status: 200,
      method: 'GET',
      path: '/v1/wallet/spark/sends',
      session: true,
    },
    {
      route: 'POST /v1/wallet/spark/send/:id/renew',
      label: 'Spark send renewal',
      status: 201,
      method: 'POST',
      path: `/v1/wallet/spark/send/${SPARK_RENEWED_SEND}/renew`,
      session: true,
    },
    {
      route: 'POST /v1/wallet/spark/send/:id/confirm',
      label: 'Spark send confirmation',
      status: 201,
      // The confirmation of a leaf swap without a passkey: its feature is off for this case.
      featureOff: 'transactionPasskeyConfirmation',
      method: 'POST',
      path: `/v1/wallet/spark/send/${SPARK_SWAP_SEND}/confirm`,
      session: true,
    },
    {
      route: 'POST /v1/wallet/spark/send/:id/confirm',
      label: 'Spark send confirmation without the passkey confirmation',
      // The feature is on and no confirmation came: the logic read the prepared send and refused.
      status: 403,
      code: 'TransactionConfirmationRequired',
      method: 'POST',
      path: `/v1/wallet/spark/send/${SPARK_SWAP_SEND}/confirm`,
      session: true,
      json: {},
    },
    {
      route: 'POST /v1/wallet/spark/send/:id/confirm/begin',
      label: 'begin the passkey confirmation of a Spark send',
      // A send this account never made: the feature switch and the session let it through, the logic ran and found none.
      status: 404,
      code: 'SparkRequestNotFound',
      method: 'POST',
      path: '/v1/wallet/spark/send/00000000-0000-4000-8000-00000000c0de/confirm/begin',
      session: true,
    },
    {
      route: 'POST /v1/wallet/spark/send/:id/refusal',
      label: 'Spark send refusal',
      status: 201,
      method: 'POST',
      path: `/v1/wallet/spark/send/${SPARK_REFUSED_SEND}/refusal`,
      session: true,
      json: { code: 'user-declined' },
    },
    // The wallet's own Lightning address (feature lightningAddress, switched on for this test): the registered row of
    // the account's identity (storeSparkRows).
    {
      route: 'GET /v1/wallet/spark/lightning-address',
      label: 'Spark Lightning address',
      status: 200,
      method: 'GET',
      path: '/v1/wallet/spark/lightning-address',
      session: true,
    },
    {
      route: 'DELETE /v1/wallet/spark/session',
      label: 'Spark session end',
      status: 204,
      method: 'DELETE',
      path: '/v1/wallet/spark/session',
      session: true,
    },

    // Imported seeds (M-03 part B): the database of this service only.
    {
      route: 'GET /v1/wallet/imported-seeds',
      label: 'imported seeds',
      status: 200,
      method: 'GET',
      path: '/v1/wallet/imported-seeds',
      session: true,
    },
    {
      route: 'POST /v1/wallet/imported-seeds',
      label: 'store an imported seed',
      status: 400,
      code: 'CredentialNotOwned',
      method: 'POST',
      path: '/v1/wallet/imported-seeds',
      session: true,
      json: {
        id: '00000000-0000-4000-8000-00000000a001',
        payload: { v: 1, alg: 'A256GCM', nonce: 'AAAAAAAAAAAAAAAA', ciphertext: 'Q'.repeat(64) },
        slots: [
          {
            v: 1,
            id: '00000000-0000-4000-8000-00000000b001',
            kind: 'passkey-prf',
            credentialId: 'bm90LW1pbmU',
            nonce: 'AAAAAAAAAAAAAAAA',
            wrappedKey: 'Q'.repeat(64),
          },
        ],
      },
    },
    {
      route: 'POST /v1/wallet/imported-seeds/:id/slots',
      label: 'add a key slot',
      status: 404,
      code: 'ImportedSeedNotFound',
      method: 'POST',
      path: '/v1/wallet/imported-seeds/00000000-0000-4000-8000-00000000a001/slots',
      session: true,
      json: {
        v: 1,
        id: '00000000-0000-4000-8000-00000000b002',
        kind: 'passkey-prf',
        credentialId: 'bm90LW1pbmU',
        nonce: 'AAAAAAAAAAAAAAAA',
        wrappedKey: 'Q'.repeat(64),
      },
    },
    {
      route: 'POST /v1/wallet/imported-seeds/:id/delete',
      label: 'delete an imported seed',
      status: 404,
      code: 'ImportedSeedNotFound',
      method: 'POST',
      path: '/v1/wallet/imported-seeds/00000000-0000-4000-8000-00000000a001/delete',
      session: true,
    },
    {
      route: 'POST /v1/wallet/imported-seeds/:id/slots/:slotId/delete',
      label: 'delete a key slot',
      status: 404,
      code: 'ImportedSeedNotFound',
      method: 'POST',
      path: '/v1/wallet/imported-seeds/00000000-0000-4000-8000-00000000a001/slots/00000000-0000-4000-8000-00000000b001/delete',
      session: true,
    },

    // The DFX account link and the merged history (feature dfxHistory, switched on here): the database of this service only;
    // the sync service reads the DFX API.
    {
      route: 'GET /v1/wallet/dfx-link',
      label: 'DFX link state',
      status: 200,
      method: 'GET',
      path: '/v1/wallet/dfx-link',
      session: true,
    },
    {
      route: 'PUT /v1/wallet/dfx-link',
      label: 'link a DFX account',
      status: 200,
      method: 'PUT',
      path: '/v1/wallet/dfx-link',
      session: true,
      json: { credential: `dfxh_${'A'.repeat(43)}` },
    },
    // Fiat balances of the linked DFX account (feature fiatBalances, switched on for this test): from the database only.
    // The case links the account first, so it reads the whole answer with the synced balances (storeFiatRows).
    {
      route: 'GET /v1/wallet/fiat',
      label: 'fiat balances',
      status: 200,
      method: 'GET',
      path: '/v1/wallet/fiat',
      session: true,
      json: () => context.after('PUT /v1/wallet/dfx-link'),
    },
    // The same route with the `fiatBalances` feature switched off: refused before the session.
    {
      route: 'GET /v1/wallet/fiat',
      label: 'fiat balances while the fiatBalances feature is off',
      status: 403,
      code: 'WalletFeatureDisabled',
      method: 'GET',
      path: '/v1/wallet/fiat',
      session: true,
      featureOff: 'fiatBalances',
    },
    // The destination check of the send field (feature destinationCheck, switched on for this test): it decodes its
    // input and reads the family switches. A unified QR code runs the BIP-21 parser and the invoice decoder.
    {
      route: 'POST /v1/wallet/destination',
      label: 'destination check',
      status: 200,
      method: 'POST',
      path: '/v1/wallet/destination',
      session: true,
      json: { input: `bitcoin:${DESTINATION}?amount=0.001&lightning=${BOLT11_INVOICE}`, blockchain: 'BitcoinRegtest' },
    },
    // An LNURL and a Lightning address would need a lookup at a third-party server: refused, never looked up.
    {
      route: 'POST /v1/wallet/destination',
      label: 'destination check of a Lightning address',
      status: 400,
      code: 'DestinationUnsupported',
      method: 'POST',
      path: '/v1/wallet/destination',
      session: true,
      json: { input: 'alice@printer.local' },
    },
    // A token payment of ERC-681: its contract is looked up in the asset registry.
    {
      route: 'POST /v1/wallet/destination',
      label: 'destination check of an ERC-681 token payment',
      status: 200,
      method: 'POST',
      path: '/v1/wallet/destination',
      session: true,
      json: {
        input: `ethereum:0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48/transfer?address=0x${'a1'.repeat(20)}&uint256=1e6`,
      },
    },
    // The same route with the `destinationCheck` feature switched off (its value per environment is in
    // src/config/environments/<env>.ts): refused before the session.
    {
      route: 'POST /v1/wallet/destination',
      label: 'destination check while the destinationCheck feature is off',
      status: 403,
      code: 'WalletFeatureDisabled',
      method: 'POST',
      path: '/v1/wallet/destination',
      session: true,
      json: { input: 'alice@printer.local' },
      featureOff: 'destinationCheck',
    },
    {
      route: 'POST /v1/wallet/dfx-link/delete',
      label: 'unlink the DFX account',
      status: 204,
      method: 'POST',
      path: '/v1/wallet/dfx-link/delete',
      session: true,
    },
    {
      route: 'GET /v1/wallet/history',
      label: 'merged history',
      status: 200,
      method: 'GET',
      path: '/v1/wallet/history?limit=10',
      session: true,
    },
    {
      route: 'GET /v1/wallet/history/:id',
      label: 'history entry',
      status: 404,
      code: 'HistoryEntryNotFound',
      method: 'GET',
      path: '/v1/wallet/history/d-T1',
      session: true,
    },
    // The business receipts of the merged history (feature businessReceipts, switched on here): rendered in the process
    // from the rows of this service's database.
    {
      route: 'GET /v1/wallet/history/:id/receipt',
      label: 'PDF receipt of a history entry',
      status: 404,
      code: 'HistoryEntryNotFound',
      method: 'GET',
      path: '/v1/wallet/history/d-T1/receipt?currency=chf',
      session: true,
    },
    {
      route: 'GET /v1/wallet/history/export/cointracking',
      label: 'CoinTracking export',
      status: 200,
      method: 'GET',
      path: '/v1/wallet/history/export/cointracking',
      session: true,
    },

    // The wallet seed of a password account (feature passwordWallet, switched on for this test): the database of this
    // service only. The test account is inserted without seedProtection, so it is a prf account.
    {
      route: 'GET /v1/wallet/seed',
      label: 'wallet seed',
      status: 200,
      method: 'GET',
      path: '/v1/wallet/seed',
      session: true,
    },
    {
      route: 'POST /v1/wallet/seed',
      label: 'store the wallet seed',
      status: 409,
      code: 'SeedProtectionMismatch',
      method: 'POST',
      path: '/v1/wallet/seed',
      session: true,
      json: {
        id: '00000000-0000-4000-8000-00000000d001',
        payload: { v: 1, alg: 'A256GCM', nonce: 'AAAAAAAAAAAAAAAA', ciphertext: 'Q'.repeat(64) },
        slots: [
          {
            v: 1,
            id: '00000000-0000-4000-8000-00000000e001',
            kind: 'passphrase',
            kdf: {
              name: 'argon2id',
              version: 19,
              memoryKiB: 65536,
              iterations: 3,
              parallelism: 1,
              salt: 'A'.repeat(22),
            },
            nonce: 'AAAAAAAAAAAAAAAA',
            wrappedKey: 'Q'.repeat(64),
          },
        ],
      },
    },
    {
      // The account of a software passkey: the begin stores a step-up challenge for it.
      route: 'POST /v1/wallet/seed/password/begin',
      label: 'step-up of a password change',
      status: 200,
      method: 'POST',
      path: '/v1/wallet/seed/password/begin',
      session: 'stepUp',
      json: {},
    },
    {
      // A valid step-up assertion of that passkey: the change uses it up and reaches the replacement of the slots,
      // which the account (no secret with a passphrase slot) refuses.
      route: 'POST /v1/wallet/seed/password',
      label: 'change the wallet password',
      status: 409,
      code: 'PassphraseSlotsMismatch',
      method: 'POST',
      path: '/v1/wallet/seed/password',
      session: 'stepUp',
      json: () =>
        context.passwordChangeBody('00000000-0000-4000-8000-00000000d001', '00000000-0000-4000-8000-00000000e002'),
    },

    // The e-mail login (features emailPasswordLogin and passwordWallet, switched on for this test): the database of
    // this service only.
    {
      route: 'POST /v1/wallet/email/prelogin',
      label: 'parameters of the login proof',
      status: 200,
      method: 'POST',
      path: '/v1/wallet/email/prelogin',
      json: { email: 'architecture@example.com' },
    },
    {
      route: 'POST /v1/wallet/email/prelogin',
      label: 'parameters of the login proof while the emailPasswordLogin feature is off',
      status: 403,
      code: 'WalletFeatureDisabled',
      method: 'POST',
      path: '/v1/wallet/email/prelogin',
      json: { email: 'architecture@example.com' },
      featureOff: 'emailPasswordLogin',
    },
    {
      route: 'POST /v1/wallet/email/register',
      label: 'register an e-mail account',
      status: 200,
      method: 'POST',
      path: '/v1/wallet/email/register',
      json: {
        email: 'architecture@example.com',
        kdf: EMAIL_LOGIN_KDF,
        loginProof: EMAIL_LOGIN_PROOF,
        confirmPublicKey: EMAIL_CONFIRM_PUBLIC_KEY,
      },
    },
    {
      route: 'POST /v1/wallet/email/login',
      label: 'sign in with e-mail and password',
      status: 200,
      method: 'POST',
      path: '/v1/wallet/email/login',
      json: () =>
        context.after('POST /v1/wallet/email/register', {
          email: 'architecture@example.com',
          loginProof: EMAIL_LOGIN_PROOF,
        }),
    },
    {
      // The right current proof reaches the replacement of the slots, which the account (no stored seed yet) refuses.
      route: 'POST /v1/wallet/email/password',
      label: 'change the password of an e-mail account',
      status: 409,
      code: 'PassphraseSlotsMismatch',
      method: 'POST',
      path: '/v1/wallet/email/password',
      session: 'email',
      json: {
        loginProof: EMAIL_LOGIN_PROOF,
        kdf: EMAIL_LOGIN_KDF,
        newLoginProof: 'Ag'.repeat(21) + 'A',
        newConfirmPublicKey: EMAIL_CONFIRM_PUBLIC_KEY,
        slots: [
          {
            secretId: '00000000-0000-4000-8000-00000000d002',
            slot: {
              v: 1,
              id: '00000000-0000-4000-8000-00000000e003',
              kind: 'passphrase',
              kdf: EMAIL_LOGIN_KDF,
              nonce: 'AAAAAAAAAAAAAAAA',
              wrappedKey: 'Q'.repeat(64),
            },
          },
        ],
      },
    },

    // Wallets (feature walletManagement, switched on for this test): the database of this service only.
    {
      route: 'GET /v1/wallet/wallets',
      label: 'wallet list',
      status: 200,
      method: 'GET',
      path: '/v1/wallet/wallets',
      session: true,
    },
    {
      route: 'POST /v1/wallet/wallets/addresses',
      label: 'add an address wallet',
      status: 201,
      method: 'POST',
      path: '/v1/wallet/wallets/addresses',
      session: true,
      json: { blockchain: 'BitcoinRegtest', addresses: ['bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080'] },
    },
    {
      route: 'POST /v1/wallet/wallets/xpub',
      label: 'add an xpub wallet',
      status: 201,
      method: 'POST',
      path: '/v1/wallet/wallets/xpub',
      session: true,
      json: { blockchain: 'BitcoinRegtest', extendedKey: WATCH_ONLY_KEY, scriptType: 'wpkh' },
    },
    {
      route: 'POST /v1/wallet/wallets/xpub',
      label: 'add the same xpub wallet again: the existing one',
      status: 200,
      method: 'POST',
      path: '/v1/wallet/wallets/xpub',
      session: true,
      json: { blockchain: 'BitcoinRegtest', extendedKey: WATCH_ONLY_KEY, scriptType: 'wpkh' },
    },
    {
      route: 'POST /v1/wallet/wallets/descriptor',
      label: 'add a descriptor wallet',
      status: 201,
      method: 'POST',
      path: '/v1/wallet/wallets/descriptor',
      session: true,
      json: { blockchain: 'BitcoinRegtest', descriptor: `tr([01020304/48h/1h/0h/2h]${OTHER_ORIGIN_KEY}/0/*)` },
    },
    {
      route: 'POST /v1/wallet/wallets/descriptor',
      label: 'add the xpub wallet again as a descriptor: the existing one',
      status: 200,
      method: 'POST',
      path: '/v1/wallet/wallets/descriptor',
      session: true,
      json: () =>
        context.after('POST /v1/wallet/wallets/xpub', {
          blockchain: 'BitcoinRegtest',
          descriptor: `wpkh(${WATCH_ONLY_KEY}/<0;1>/*)`,
        }),
    },
    {
      route: 'POST /v1/wallet/wallets/xpub/candidates',
      label: 'the script-type candidates of an xpub',
      status: 200,
      method: 'POST',
      path: '/v1/wallet/wallets/xpub/candidates',
      session: true,
      json: { blockchain: 'BitcoinRegtest', extendedKey: WATCH_ONLY_KEY },
    },
    {
      route: 'GET /v1/wallet/wallets',
      label: 'wallet list filtered by kind and blockchain',
      status: 200,
      method: 'GET',
      path: '/v1/wallet/wallets?kind=xpub&blockchain=BitcoinRegtest',
      session: true,
    },
    {
      route: 'POST /v1/wallet/wallets/private-key',
      label: 'add a private-key wallet',
      status: 400,
      code: 'CredentialNotOwned',
      method: 'POST',
      path: '/v1/wallet/wallets/private-key',
      session: true,
      json: {
        id: '00000000-0000-4000-8000-00000000c001',
        payload: { v: 1, alg: 'A256GCM', nonce: 'AAAAAAAAAAAAAAAA', ciphertext: 'Q'.repeat(64) },
        slots: [
          {
            v: 1,
            id: '00000000-0000-4000-8000-00000000d001',
            kind: 'passkey-prf',
            credentialId: 'bm90LW1pbmU',
            nonce: 'AAAAAAAAAAAAAAAA',
            wrappedKey: 'Q'.repeat(64),
          },
        ],
        blockchain: 'BitcoinRegtest',
        publicKey: '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
      },
    },
    {
      route: 'POST /v1/wallet/wallets/:id/slots',
      label: 'add a key slot to a wallet',
      status: 404,
      code: 'WalletNotFound',
      method: 'POST',
      path: '/v1/wallet/wallets/00000000-0000-4000-8000-00000000c001/slots',
      session: true,
      json: {
        v: 1,
        id: '00000000-0000-4000-8000-00000000d002',
        kind: 'passkey-prf',
        credentialId: 'bm90LW1pbmU',
        nonce: 'AAAAAAAAAAAAAAAA',
        wrappedKey: 'Q'.repeat(64),
      },
    },
    {
      route: 'POST /v1/wallet/wallets/:id/slots/:slotId/delete',
      label: 'delete a key slot of a wallet',
      status: 404,
      code: 'WalletNotFound',
      method: 'POST',
      path: '/v1/wallet/wallets/00000000-0000-4000-8000-00000000c001/slots/00000000-0000-4000-8000-00000000d001/delete',
      session: true,
    },
    {
      route: 'POST /v1/wallet/wallets/:id/name',
      label: 'name a watch-only wallet (feature walletNames)',
      status: 404,
      code: 'WalletNotFound',
      method: 'POST',
      path: '/v1/wallet/wallets/00000000-0000-4000-8000-00000000c001/name',
      session: true,
      json: { name: 'Savings' },
    },
    {
      route: 'POST /v1/wallet/wallets/:id/delete',
      label: 'delete a wallet',
      status: 404,
      code: 'WalletNotFound',
      method: 'POST',
      path: '/v1/wallet/wallets/00000000-0000-4000-8000-00000000c001/delete',
      session: true,
    },

    // The EVM networks (evm family): from what storeEvmFees and storeEvmHistory store, for a passkey and for an e-mail
    // account.
    ...([true, 'email'] as const).flatMap((session): Case[] => [
      {
        route: 'GET /v1/wallet/evm/:network/account',
        label: `address and balances on an EVM network${session === 'email' ? ', e-mail account' : ''}`,
        status: 200,
        method: 'GET',
        path: '/v1/wallet/evm/Base/account',
        session,
      },
      {
        route: 'GET /v1/wallet/evm/:network/transactions',
        label: `history on an EVM network${session === 'email' ? ', e-mail account' : ''}`,
        status: 200,
        method: 'GET',
        path: '/v1/wallet/evm/Base/transactions?limit=100',
        session,
      },
    ]),
    {
      route: 'GET /v1/wallet/evm/:network/transactions',
      label: 'history of one asset on an EVM network',
      status: 200,
      method: 'GET',
      path: '/v1/wallet/evm/Base/transactions?limit=100&assetId=Base:USDC',
      session: true,
    },
    {
      route: 'GET /v1/wallet/evm/:network/fees',
      label: 'fees of an EVM network',
      status: 200,
      method: 'GET',
      path: '/v1/wallet/evm/Base/fees',
      session: true,
    },
    {
      route: 'GET /v1/wallet/evm/:network/fees',
      label: 'fees of an EVM network, e-mail account',
      status: 200,
      method: 'GET',
      path: '/v1/wallet/evm/BinanceSmartChain/fees',
      session: 'email',
    },

    // Sending on them, for a passkey and for an e-mail account: each case stores the payment it acts on, in the state the
    // sync service left it.
    ...(['stepUp', 'email'] as const).flatMap((session): Case[] => {
      const evm = '/v1/wallet/evm/Base';
      const route = '/v1/wallet/evm/:network';
      const id = EVM_PAYMENTS[session].id;
      const who = session === 'email' ? 'e-mail account' : 'passkey account';
      const stored = (state: EvmPaymentFixture, body?: unknown) => () => context.evmPayment(session, state, body);
      return [
        {
          route: `POST ${route}/prepare`,
          label: `prepare an EVM payment, ${who}`,
          status: 202,
          method: 'POST',
          path: `${evm}/prepare`,
          session,
          json: stored('none', { assetId: 'Base:USDC', recipient: EVM_RECIPIENT, amount: '1000', fee: 'normal' }),
        },
        {
          route: `GET ${route}/payments/:prepareId`,
          label: `state of an EVM payment, ${who}`,
          status: 200,
          method: 'GET',
          path: `${evm}/payments/${id}`,
          session,
          json: stored('broadcast'),
        },
        {
          route: `POST ${route}/prepare/:prepareId/cancel`,
          label: `release a prepared EVM payment, ${who}`,
          status: 204,
          method: 'POST',
          path: `${evm}/prepare/${id}/cancel`,
          session,
          json: stored('prepared'),
        },
        {
          route: `POST ${route}/prepare/:prepareId/confirm/begin`,
          label: `begin the confirmation of an EVM payment, ${who}`,
          status: 200,
          method: 'POST',
          path: `${evm}/prepare/${id}/confirm/begin`,
          session,
          json: stored('prepared'),
        },
        {
          route: `POST ${route}/submit`,
          label: `submit a signed EVM payment, ${who}`,
          // As for the submit of the Bitcoin routes: the signed transaction carries no confirmation.
          featureOff: 'transactionPasskeyConfirmation',
          status: 202,
          method: 'POST',
          path: `${evm}/submit`,
          session,
          json: stored('prepared', { prepareId: id, transaction: EVM_PAYMENTS[session].raw }),
        },
        {
          route: `POST ${route}/payments/:prepareId/speed-up`,
          label: `prepare the speed-up of a sent EVM payment, ${who}`,
          status: 202,
          method: 'POST',
          path: `${evm}/payments/${id}/speed-up`,
          session,
          json: stored('broadcast', { fee: 'fast' }),
        },
        {
          route: `POST ${route}/payments/:prepareId/cancel`,
          label: `prepare the cancellation of a sent EVM payment, ${who}`,
          status: 202,
          method: 'POST',
          path: `${evm}/payments/${id}/cancel`,
          session,
          json: stored('broadcast'),
        },
      ];
    }),

    // ENS (evm family).
    {
      route: 'GET /v1/wallet/ens/address',
      label: 'ENS name to address',
      status: 403,
      code: 'LookupDisabled',
      method: 'GET',
      path: '/v1/wallet/ens/address?name=wallet.eth',
    },
    {
      route: 'GET /v1/wallet/ens/name',
      label: 'ENS address to name',
      status: 403,
      code: 'LookupDisabled',
      method: 'GET',
      path: `/v1/wallet/ens/name?address=0x${'ab'.repeat(20)}`,
    },

    // The exchange of ZCHF, FPS and WFPS and the dEURO savings (feature dEUROFrankencoin with the family evm, both
    // switched on for this test), answered from the contract state the sync service stored; a reload is a request row.
    ...(
      [
        ['GET', 'exchange/quote?route=zchfToFps&amount=1000000000000000000000', 200],
        ['GET', 'savings/rates', 200],
        ['POST', 'reload', 202],
        ['GET', 'reload', 200],
      ] as const
    ).flatMap(([method, path, status]): Case[] => {
      const [name] = path.split('?');
      const request = {
        route: `${method} /v1/wallet/deuro-frankencoin/${name}`,
        method,
        path: `/v1/wallet/deuro-frankencoin/${path}`,
        session: true,
      } as const;
      return [
        { ...request, label: `dEURO and Frankencoin ${method} ${name}`, status },
        {
          ...request,
          label: `dEURO and Frankencoin ${method} ${name} while the dEUROFrankencoin feature is off`,
          status: 403,
          code: 'WalletFeatureDisabled',
          featureOff: 'dEUROFrankencoin',
        },
      ];
    }),
    // The keeper has a row already, among those of 2,000 other accounts (storeReloads): the progress of its reload, one
    // more request while its window has room for one, and one that finds the window full.
    ...(
      [
        ['GET', 'the progress of a reload', 10, { status: 200 }],
        ['POST', 'the last reload of a minute', 9, { status: 202 }],
        ['POST', 'a reload over the budget', 10, { status: 429, code: 'ContractReloadRateLimited' }],
      ] as const
    ).map(([method, label, recent, answer]): Case => ({
      route: `${method} /v1/wallet/deuro-frankencoin/reload`,
      label,
      method,
      path: '/v1/wallet/deuro-frankencoin/reload',
      session: 'keeper',
      json: () => context.reloadsWithin(recent),
      ...answer,
    })),

    // The reload of the balances (README.md, "Reload of the balances"): a request row of the account, no switch and no
    // family. The keeper has a row already, as above.
    ...(
      [
        ['GET', 'the progress of a reload of the balances', 4, { status: 200 }],
        ['POST', 'the last reload of the balances of a minute', 3, { status: 202 }],
        ['POST', 'a reload of the balances over the budget', 4, { status: 429, code: 'BalanceReloadRateLimited' }],
      ] as const
    ).map(([method, label, recent, answer]): Case => ({
      route: `${method} /v1/wallet/balances/reload`,
      label,
      method,
      path: '/v1/wallet/balances/reload',
      session: 'keeper',
      json: () => context.reloadsWithin(recent, 'balance_reload'),
      ...answer,
    })),

    // The central registry of networks and assets (feature assetList, switched on for this test).
    { route: 'GET /v1/wallet/assets', label: 'asset list', status: 200, method: 'GET', path: '/v1/wallet/assets' },

    // The assets of a swap through DFX (feature dfxSwap): from what the sync service stored of DFX's list.
    {
      route: 'GET /v1/wallet/swap/assets',
      label: 'swap assets',
      status: 200,
      method: 'GET',
      path: '/v1/wallet/swap/assets',
    },
    {
      route: 'GET /v1/wallet/swap/assets',
      label: 'swap assets while the swap is switched off',
      status: 403,
      code: 'WalletFeatureDisabled',
      method: 'GET',
      path: '/v1/wallet/swap/assets',
      featureOff: 'dfxSwap',
    },

    // PDF receipt of a chain transaction (wallet feature `chainReceipts`, switched on for this test): a confirmed transaction of
    // RECEIVE (storeReceiptTransaction), rendered in the process.
    {
      route: `GET ${bitcoinRoute}/transactions/:txid/receipt`,
      label: 'PDF receipt of a chain transaction',
      status: 200,
      method: 'GET',
      path: `${bitcoin}/transactions/${RECEIPT_TXID}/receipt?currency=chf&language=de`,
      session: true,
    },

    // The pre-computed portfolio (feature portfolioHistory, switched on for this test), answered from the stored series.
    {
      route: 'GET /v1/wallet/portfolio',
      label: 'portfolio',
      status: 200,
      method: 'GET',
      path: '/v1/wallet/portfolio?currency=chf',
      session: true,
    },
    {
      route: 'GET /v1/wallet/portfolio/history',
      label: 'portfolio history',
      status: 200,
      method: 'GET',
      path: '/v1/wallet/portfolio/history?currency=chf&period=1w',
      session: true,
    },
    // Live account events (feature liveUpdates): the stream reads only the notifications of its own database (one
    // LISTEN connection of the process) and the session row.
    {
      route: 'GET /v1/wallet/events',
      label: 'live account events',
      status: 200,
      method: 'GET',
      path: '/v1/wallet/events',
      session: true,
    },
    {
      route: 'GET /v1/wallet/events',
      label: 'live account events while the liveUpdates feature is off',
      status: 403,
      code: 'WalletFeatureDisabled',
      method: 'GET',
      path: '/v1/wallet/events',
      session: true,
      featureOff: 'liveUpdates',
    },

    // The API docs, served by the service itself from memory; `docs/` is the second route of the page `docs`.
    ...['docs', 'docs/', 'docs-json', 'docs-yaml', 'docs/swagger-ui-init.js', 'docs/docs/swagger-ui-init.js'].map(
      (name): Case => ({
        route: `GET /v1/wallet/${name}`,
        label: 'API docs',
        status: 200,
        method: 'GET',
        path: `/v1/wallet/${name}`,
      }),
    ),
    ...successCases(context),
  ];
}

/**
 * The success of every endpoint whose cases above all end refused, so scripts/response-times/measure.js can measure it.
 * Four endpoints have none, because the service refuses them in every environment (403 `LookupDisabled`): `GET lnurl`,
 * `GET lightning-address/:address`, `GET ens/address` and `GET ens/name`.
 */
function successCases(context: Context): Case[] {
  const bitcoin = '/v1/wallet/bitcoin/BitcoinRegtest';
  const bitcoinRoute = '/v1/wallet/bitcoin/:blockchain';
  const seeds = '/v1/wallet/imported-seeds';
  const wallets = '/v1/wallet/wallets';
  const id = (tail: string) => `00000000-0000-4000-8000-00000001${tail}`;
  const ownSlot = (slotId: string) => passkeySlot(slotId, context.keeperCredential);
  const seed = (seedId: string, ...slots: unknown[]) => ({ id: seedId, payload: SECRET_PAYLOAD, slots });
  const keyWallet = (key: number, walletId: string, ...slots: unknown[]) => ({
    ...seed(walletId, ...slots),
    blockchain: 'BitcoinRegtest',
    publicKey: Buffer.from(publicKey(key)).toString('hex'),
  });
  return [
    {
      route: 'GET /v1/wallet/esplora/:blockchain/*',
      label: 'height of the synced chain',
      status: 200,
      method: 'GET',
      path: '/v1/wallet/esplora/BitcoinRegtest/blocks/tip/height',
      json: () => context.synced(),
    },
    {
      route: 'POST /v1/wallet/waystone/regtest/live/prepare',
      label: 'prepare a payment from a stored output',
      status: 200,
      method: 'POST',
      path: '/v1/wallet/waystone/regtest/live/prepare',
      session: 'keeper',
      json: () => context.synced({ rulesVersion: 3, destination: WAYSTONE_LIVE.address, amountSats: 1000 }),
    },
    {
      route: 'POST /v1/wallet/waystone/regtest/live/submit',
      label: 'submit a prepared payment',
      status: 200,
      method: 'POST',
      path: '/v1/wallet/waystone/regtest/live/submit',
      session: 'keeper',
      json: () => context.waystoneSubmitBody(),
    },
    {
      // The longest a submit waits for its signature check, and the last one of this endpoint, so the one its response
      // time is taken from.
      route: 'POST /v1/wallet/waystone/regtest/live/submit',
      label: 'submit behind another payment of the largest size, all the queue of the signature checks holds',
      status: 200,
      method: 'POST',
      path: '/v1/wallet/waystone/regtest/live/submit',
      session: 'keeper',
      json: () => context.waystoneSubmitBody(true),
    },
    // The registration as Staging and Production get it: shared mode, stable triple key, the welcome grant created and
    // announced in the same transaction. The case of the isolated mode above creates none. measure.js enters the last
    // record of a route, so this one is its value.
    {
      route: 'POST /v1/wallet/waystone/regtest/live/address',
      label: 'register the stable address of the shared mode with its welcome grant, among many accounts',
      status: 200,
      method: 'POST',
      path: '/v1/wallet/waystone/regtest/live/address',
      session: 'stepUp',
      waystoneShared: true,
      json: () => context.waystoneStableBody(),
      stored: () => context.waystoneGrantStored(),
    },
    {
      route: `POST ${bitcoinRoute}/prepare/:prepareId/confirm/begin`,
      label: 'begin the passkey confirmation of a stored prepared payment',
      status: 200,
      method: 'POST',
      path: `${bitcoin}/prepare/${KEEPER_CONFIRMED_PREPARE}/confirm/begin`,
      session: 'keeper',
    },
    {
      route: `POST ${bitcoinRoute}/prepare/:prepareId/cancel`,
      label: 'cancel a stored prepared payment',
      status: 204,
      method: 'POST',
      path: `${bitcoin}/prepare/${KEEPER_CANCELLED_PREPARE}/cancel`,
      session: 'keeper',
    },
    {
      route: `POST ${bitcoinRoute}/outgoing/:txid/cancel`,
      label: 'prepare the cancellation of a broadcast payment',
      status: 201,
      method: 'POST',
      path: `${bitcoin}/outgoing/${KEEPER_SENT_CANCELLED.txid}/cancel`,
      session: 'keeper',
      json: () => context.synced(),
    },
    {
      route: `POST ${bitcoinRoute}/outgoing/:txid/speed-up`,
      label: 'prepare the speed-up of a broadcast payment',
      status: 201,
      method: 'POST',
      path: `${bitcoin}/outgoing/${KEEPER_SENT_SPED_UP.txid}/speed-up`,
      session: 'keeper',
      json: () => context.synced({ feeRateSatPerVb: 10 }),
    },
    {
      route: `POST ${bitcoinRoute}/incoming/:txid/speed-up`,
      label: 'prepare the child of an unconfirmed incoming transaction',
      status: 201,
      method: 'POST',
      path: `${bitcoin}/incoming/${KEEPER_INCOMING.txid}/speed-up`,
      session: 'keeper',
      json: () => context.synced({ addresses: [KEEPER_ADDRESS], feeRateSatPerVb: 10 }),
    },
    {
      route: 'GET /v1/wallet/lnurl/lookups/:id',
      label: 'answer of a resolved lookup',
      status: 200,
      method: 'GET',
      path: `/v1/wallet/lnurl/lookups/${KEEPER_LOOKUP}?waitSeconds=0`,
      session: 'keeper',
    },
    {
      route: 'POST /v1/wallet/lnurl/lookups/:id/renew',
      label: 'renewal of a resolved lookup',
      status: 201,
      method: 'POST',
      path: `/v1/wallet/lnurl/lookups/${KEEPER_LOOKUP}/renew`,
      session: 'keeper',
    },
    {
      route: 'GET /v1/wallet/open-crypto-pay/payments/:id',
      label: 'an offered OpenCryptoPay payment',
      status: 200,
      method: 'GET',
      path: `/v1/wallet/open-crypto-pay/payments/${KEEPER_OFFERED_PAYMENT}?waitSeconds=0`,
      session: 'keeper',
    },
    {
      route: 'POST /v1/wallet/open-crypto-pay/payments/:id/renew',
      label: 'renewal of an offered OpenCryptoPay payment',
      status: 201,
      method: 'POST',
      path: `/v1/wallet/open-crypto-pay/payments/${KEEPER_OFFERED_PAYMENT}/renew`,
      session: 'keeper',
    },
    {
      route: 'POST /v1/wallet/open-crypto-pay/payments/:id/select',
      label: 'choice of a way of paying',
      status: 200,
      method: 'POST',
      path: `/v1/wallet/open-crypto-pay/payments/${KEEPER_OFFERED_PAYMENT}/select`,
      session: 'keeper',
      json: { methodId: 'Lightning:BTC' },
    },
    {
      route: 'POST /v1/wallet/open-crypto-pay/payments/:id/prepare',
      label: 'prepare the Bitcoin payment of an activated OpenCryptoPay payment',
      status: 201,
      method: 'POST',
      path: `/v1/wallet/open-crypto-pay/payments/${KEEPER_READY_PAYMENT}/prepare`,
      session: 'keeper',
      json: () => context.openCryptoPayBody('prepare'),
    },
    {
      route: 'POST /v1/wallet/open-crypto-pay/payments/:id/recover/prepare',
      label: 'prepare the recovery of an OpenCryptoPay payment without a known outcome',
      status: 201,
      method: 'POST',
      path: `/v1/wallet/open-crypto-pay/payments/${KEEPER_LOST_PAYMENT}/recover/prepare`,
      session: 'keeper',
      json: () => context.openCryptoPayBody('recover/prepare'),
    },
    {
      route: 'POST /v1/wallet/open-crypto-pay/payments/:id/recover/submit',
      label: 'submit the recovery of an OpenCryptoPay payment',
      status: 202,
      // As for the submit of the Bitcoin routes: the signed transaction carries no passkey confirmation.
      featureOff: 'transactionPasskeyConfirmation',
      method: 'POST',
      path: `/v1/wallet/open-crypto-pay/payments/${KEEPER_LOST_PAYMENT}/recover/submit`,
      session: 'keeper',
      json: () => context.openCryptoPayBody('recover/submit'),
    },
    {
      route: 'POST /v1/wallet/open-crypto-pay/payments/:id/submit',
      label: 'submit the Bitcoin payment of an OpenCryptoPay payment',
      status: 202,
      featureOff: 'transactionPasskeyConfirmation',
      method: 'POST',
      path: `/v1/wallet/open-crypto-pay/payments/${KEEPER_READY_PAYMENT}/submit`,
      session: 'keeper',
      json: () => context.openCryptoPayBody('submit'),
    },
    // On an EVM network: the payment of an account of the EVM cases, whose way the sync service activated. For a passkey
    // account (seed protection `prf`) and for the e-mail account, whose seed its password protects (CONTRIBUTING.md,
    // "A password account is a full DFX Web Wallet account").
    ...(['stepUp', 'email'] as const).flatMap((session): Case[] => {
      const payment = `/v1/wallet/open-crypto-pay/payments/${EVM_OPEN_CRYPTO_PAY_PAYMENTS[session]}`;
      const who = session === 'email' ? 'e-mail account' : 'passkey account';
      return [
        {
          route: 'POST /v1/wallet/open-crypto-pay/payments/:id/evm/prepare',
          label: `prepare the EVM payment of an activated OpenCryptoPay payment, ${who}`,
          status: 202,
          openCryptoPayEvm: true,
          method: 'POST',
          path: `${payment}/evm/prepare`,
          session,
          json: () => context.openCryptoPayEvmBody(session, 'prepare'),
        },
        {
          route: 'POST /v1/wallet/open-crypto-pay/payments/:id/evm/submit',
          label: `submit the EVM payment of an OpenCryptoPay payment, ${who}`,
          status: 202,
          openCryptoPayEvm: true,
          // As for the submit of the EVM routes: the signed transaction carries no confirmation.
          featureOff: 'transactionPasskeyConfirmation',
          method: 'POST',
          path: `${payment}/evm/submit`,
          session,
          json: () => context.openCryptoPayEvmBody(session, 'submit'),
          stored: () => context.openCryptoPayEvmStored(session),
        },
      ];
    }),
    {
      route: 'POST /v1/wallet/spark/send/:id/confirm/begin',
      label: 'begin the passkey confirmation of a stored prepared send',
      status: 200,
      method: 'POST',
      path: `/v1/wallet/spark/send/${KEEPER_SPARK_SEND}/confirm/begin`,
      session: 'keeper',
    },

    // Imported seeds and private-key wallets with a slot of the account's own passkey. Each case has a secret of its own.
    {
      route: `POST ${seeds}`,
      label: 'store an imported seed of the own passkey',
      status: 201,
      method: 'POST',
      path: seeds,
      session: 'keeper',
      json: seed(id('a001'), ownSlot(id('b001'))),
    },
    {
      route: `POST ${seeds}/:id/slots`,
      label: 'add a key slot to a stored seed',
      status: 201,
      method: 'POST',
      path: `${seeds}/${id('a002')}/slots`,
      session: 'keeper',
      json: () =>
        context.withSecret('keeper', seeds, seed(id('a002'), ownSlot(id('b002'))), passphraseSlot(id('b003'))),
    },
    {
      route: `POST ${seeds}/:id/delete`,
      label: 'delete a stored seed',
      status: 204,
      method: 'POST',
      path: `${seeds}/${id('a003')}/delete`,
      session: 'keeper',
      json: () => context.withSecret('keeper', seeds, seed(id('a003'), ownSlot(id('b004')))),
    },
    {
      route: `POST ${seeds}/:id/slots/:slotId/delete`,
      label: 'delete one of two key slots of a stored seed',
      status: 204,
      method: 'POST',
      path: `${seeds}/${id('a004')}/slots/${id('b006')}/delete`,
      session: 'keeper',
      json: () =>
        context.withSecret('keeper', seeds, seed(id('a004'), ownSlot(id('b005')), passphraseSlot(id('b006')))),
    },
    {
      route: `POST ${wallets}/private-key`,
      label: 'add a private-key wallet of the own passkey',
      status: 201,
      method: 'POST',
      path: `${wallets}/private-key`,
      session: 'keeper',
      json: keyWallet(21, id('c001'), ownSlot(id('d001'))),
    },
    {
      route: `POST ${wallets}/:id/slots`,
      label: 'add a key slot to a private-key wallet',
      status: 201,
      method: 'POST',
      path: `${wallets}/${id('c002')}/slots`,
      session: 'keeper',
      json: () =>
        context.withSecret(
          'keeper',
          `${wallets}/private-key`,
          keyWallet(22, id('c002'), ownSlot(id('d002'))),
          passphraseSlot(id('d003')),
        ),
    },
    {
      route: `POST ${wallets}/:id/slots/:slotId/delete`,
      label: 'delete one of two key slots of a private-key wallet',
      status: 204,
      method: 'POST',
      path: `${wallets}/${id('c003')}/slots/${id('d005')}/delete`,
      session: 'keeper',
      json: () =>
        context.withSecret(
          'keeper',
          `${wallets}/private-key`,
          keyWallet(23, id('c003'), ownSlot(id('d004')), passphraseSlot(id('d005'))),
        ),
    },
    {
      route: 'POST /v1/wallet/wallets/:id/device/challenge',
      label: 'a challenge for the key of a device account',
      status: 200,
      method: 'POST',
      path: `${wallets}/${KEEPER_DEVICE_WALLET}/device/challenge`,
      session: 'keeper',
    },
    {
      route: 'POST /v1/wallet/wallets/:id/device',
      label: 'bind a device account with a proof of its key',
      status: 200,
      method: 'POST',
      path: `${wallets}/${KEEPER_DEVICE_WALLET}/device`,
      session: 'keeper',
      json: () => context.deviceProofBody(),
    },
    {
      route: `POST ${bitcoinRoute}/prepare`,
      label: 'prepare a payment of a device account',
      status: 201,
      method: 'POST',
      path: `${bitcoin}/prepare`,
      session: 'keeper',
      json: () => context.devicePrepareBody(),
    },
    {
      route: `POST ${wallets}/:id/name`,
      label: 'name a stored address wallet',
      status: 200,
      method: 'POST',
      path: `${wallets}/${KEEPER_ADDRESS_WALLET}/name`,
      session: 'keeper',
      json: { name: 'Savings' },
    },
    {
      route: `POST ${wallets}/:id/delete`,
      label: 'delete a private-key wallet',
      status: 204,
      method: 'POST',
      path: `${wallets}/${id('c004')}/delete`,
      session: 'keeper',
      json: () =>
        context.withSecret('keeper', `${wallets}/private-key`, keyWallet(24, id('c004'), ownSlot(id('d006')))),
    },

    // Password changes of an account with one secret under its password, then the wallet seed of the e-mail account (a
    // second secret, so it comes after that account's password change).
    {
      route: 'POST /v1/wallet/seed/password',
      label: 'change the wallet password of a stored secret',
      status: 200,
      method: 'POST',
      path: '/v1/wallet/seed/password',
      session: 'stepUp',
      json: async () => {
        await context.withSecret('stepUp', seeds, seed(id('a005'), passphraseSlot(id('b007'))));
        return context.passwordChangeBody(id('a005'), id('b008'));
      },
    },
    {
      route: 'POST /v1/wallet/email/password',
      label: 'change the password of an e-mail account with a stored secret',
      status: 200,
      method: 'POST',
      path: '/v1/wallet/email/password',
      session: 'email',
      json: () =>
        context.withSecret('email', seeds, seed(id('a006'), passphraseSlot(id('b009'))), {
          loginProof: EMAIL_LOGIN_PROOF,
          kdf: EMAIL_LOGIN_KDF,
          newLoginProof: 'Ag'.repeat(21) + 'A',
          newConfirmPublicKey: EMAIL_CONFIRM_PUBLIC_KEY,
          slots: [{ secretId: id('a006'), slot: passphraseSlot(id('b010')) }],
        }),
    },
    {
      route: 'POST /v1/wallet/seed',
      label: 'store the wallet seed of a password account',
      status: 201,
      method: 'POST',
      path: '/v1/wallet/seed',
      session: 'email',
      json: seed(id('a007'), passphraseSlot(id('b011'))),
    },

    // The merged history of an account with many entries (storeHistory): its longest page, the whole export, and one
    // entry, named by its opaque id.
    {
      route: 'GET /v1/wallet/history',
      label: 'longest page of a long history',
      status: 200,
      method: 'GET',
      path: '/v1/wallet/history?limit=100',
      session: 'keeper',
    },
    {
      route: 'GET /v1/wallet/history/export/cointracking',
      label: 'CoinTracking export of a long history',
      status: 200,
      method: 'GET',
      path: '/v1/wallet/history/export/cointracking',
      session: 'keeper',
    },
    {
      route: 'GET /v1/wallet/history/:id',
      label: 'stored history entry',
      status: 200,
      method: 'GET',
      path: `/v1/wallet/history/${KEEPER_HISTORY_ID}`,
      session: 'keeper',
    },
    {
      route: 'GET /v1/wallet/history/:id/receipt',
      label: 'PDF receipt of a stored history entry',
      status: 200,
      method: 'GET',
      path: `/v1/wallet/history/${KEEPER_HISTORY_ID}/receipt?currency=chf`,
      session: 'keeper',
    },
  ];
}

describe('architecture rule: every wallet-api endpoint answers from its own database only', () => {
  const databaseUrl = process.env.ARCHITECTURE_TEST_DATABASE_URL;
  const guard = new NetworkGuard(databaseUrl ? [databaseEndpoint(databaseUrl)] : []);
  let app: INestApplication;
  let baseUrl: string;
  let token: string;
  let revokerToken: string;
  let signOutToken: string;
  let stepUpToken: string;
  /** The session of an e-mail account of its own (the password change case). */
  let emailToken: string;
  let keeperToken: string;
  /** The submit a case sent ahead of its own (`waystoneSubmitBody`). */
  let waystoneAhead: Promise<unknown> | undefined;
  let submitBody: unknown;
  // Four software passkeys: one signs the authenticate case, one belongs to the account the revoke cases revoke, one
  // signs the step-up of the password change (the revoke cases revoke the second one), and one is the account's of the
  // success cases.
  const signer = new TestAuthenticator('localhost', 'http://localhost:3000');
  const revoked = new TestAuthenticator('localhost', 'http://localhost:3000');
  const stepper = new TestAuthenticator('localhost', 'http://localhost:3000');
  const keeper = new TestAuthenticator('localhost', 'http://localhost:3000');
  /** What the broadcaster writes once the node took the OpenCryptoPay payments and recoveries earlier cases queued. */
  const broadcastOpenCryptoPay = () =>
    app.get(DataSource).query(
      `UPDATE btc_outgoing_transaction SET status = 'broadcast'
       WHERE open_crypto_pay_id IS NOT NULL AND status = 'queued' AND handover_until IS NULL`,
    );
  const context = (): Context => ({
    submitBody: () => submitBody,
    registerBody: async () => {
      const begin = await post('/v1/wallet/register/begin', {});
      return {
        challengeId: begin.challengeId,
        response: new TestAuthenticator('localhost', 'http://localhost:3000').register(begin.challenge),
      };
    },
    authenticateBody: async () => {
      const begin = await post('/v1/wallet/authenticate/begin', {});
      return { challengeId: begin.challengeId, response: signer.authenticate(begin.challenge) };
    },
    // The revoker account holds one passkey only: it is revoked with `confirmLast: true`, without it the answer is 409.
    revokeBody: async (confirmLast: boolean) => {
      const begin = await post('/v1/wallet/revoke/begin', {}, revokerToken);
      return { challengeId: begin.challengeId, response: revoked.authenticate(begin.challenge), confirmLast };
    },
    // A fresh step-up of the passkey of the account, and one new passphrase slot.
    passwordChangeBody: async (secretId, slotId) => {
      const begin = await post('/v1/wallet/seed/password/begin', {}, stepUpToken);
      return {
        challengeId: begin.challengeId,
        response: stepper.authenticate(begin.challenge),
        slots: [{ secretId, slot: passphraseSlot(slotId) }],
      };
    },
    // The stored Spark address is the key of the secret 1 (VALID_SPARK_ADDRESS); the device proves it holds it.
    sparkSessionBody: async () => {
      const issued = await post(
        '/v1/wallet/spark/identity-challenge',
        { identityPublicKey: SPARK_IDENTITY, purpose: 'session' },
        token,
        201,
      );
      return {
        identityPublicKey: SPARK_IDENTITY,
        challenge: issued.challenge,
        signature: signSparkMessage(1n, issued.message),
      };
    },
    // What the price job of the sync service writes every 30 seconds.
    sparkFiatSendBody: async () => {
      await app.get(DataSource).query(`UPDATE "price_quote" SET "source_time" = now(), "synced_at" = now()`);
      return {
        destination: VALID_SPARK_ADDRESS,
        amountFiat: { amount: '10.50', currency: 'chf' },
        clientRequestId: '00000000-0000-4000-8000-0000000005d1',
      };
    },
    after: async (route, body) => {
      const first = cases(context()).find((entry) => entry.route === route) as Case;
      const json = typeof first.json === 'function' ? await (first.json as () => Promise<unknown>)() : first.json;
      await call(first, json);
      return body;
    },
    // A payment prepared for this case; two of the test keys sign it, as two devices would.
    ultraBody: async (route) => {
      await context().after('POST /v1/wallet/ultra/:blockchain/prepare');
      const [prepared] = await app.get(DataSource).query(
        `SELECT "id", "psbt" FROM "bitcoin_prepared_payment" WHERE "multisig_descriptor_id" = $1
           ORDER BY "created_at" DESC LIMIT 1`,
        [ULTRA_ID],
      );
      const [a, b] = cosigners();
      return route === 'combine'
        ? { preparedId: prepared.id, psbts: [cosign(prepared.psbt, a), cosign(prepared.psbt, b)] }
        : { preparedId: prepared.id, psbt: cosign(cosign(prepared.psbt, a), b) };
    },
    // What the broadcaster of the sync service writes once the node took the queued payment.
    ultraPrepareBody: async () => {
      await app
        .get(DataSource)
        .query(
          `UPDATE "btc_outgoing_transaction" SET "status" = 'broadcast' WHERE "wallet_account_id" = $1 AND "status" = 'queued'`,
          [ACCOUNT_ID],
        );
      return { id: ULTRA_ID, destination: DESTINATION, amount: '40000', feeRate: 2 };
    },
    keeperCredential: keeper.credentialId,
    withSecret: async (session, path, secret, body) => {
      await post(path, secret, sessionToken(session), 201);
      return body;
    },
    synced: async (body) => {
      const dataSource = app.get(DataSource);
      await dataSource.query(
        `INSERT INTO btc_fee_estimate (blockchain, estimates, synced_at)
         VALUES ('BitcoinRegtest', '{"1": 8, "6": 5, "144": 1}', now())
         ON CONFLICT (blockchain) DO UPDATE SET synced_at = now()`,
      );
      return body;
    },
    pricesAtVolume: async () => {
      const dataSource = app.get(DataSource);
      const keys = `(SELECT DISTINCT "price_asset" AS "asset" FROM "price_source" WHERE "price_asset" IS NOT NULL) AS k
         CROSS JOIN unnest(ARRAY['chf', 'eur', 'usd']) AS c("currency")`;
      await dataSource.query(
        `INSERT INTO "price_quote" ("asset", "currency", "price", "source_time", "synced_at")
         SELECT k."asset", c."currency", 72000, now(), now() FROM ${keys}
         ON CONFLICT ("asset", "currency") DO UPDATE SET "source_time" = now(), "synced_at" = now()`,
      );
      await dataSource.query(
        `INSERT INTO "price_point" ("asset", "currency", "resolution", "time", "price", "synced_at")
         SELECT k."asset", c."currency", r."resolution", t."time", 72000, now() FROM ${keys}
         CROSS JOIN (VALUES
           ('1d', interval '5 minutes', now() - interval '1 day'),
           ('1w', interval '1 hour', now() - interval '7 days'),
           ('1m', interval '1 hour', now() - interval '30 days'),
           ('1y', interval '1 day', now() - interval '365 days'),
           ('all', interval '1 day', '2013-04-28T00:00:00Z'::timestamptz)
         ) AS r("resolution", "step", "from")
         CROSS JOIN LATERAL generate_series(r."from", now(), r."step") AS t("time")
         ON CONFLICT DO NOTHING`,
      );
      await dataSource.query('ANALYZE "price_quote", "price_point"');
      return undefined;
    },
    deviceProofBody: async () => {
      const path = `/v1/wallet/wallets/${KEEPER_DEVICE_WALLET}/device/challenge`;
      const { challengeId, message } = await post(path, {}, keeperToken);
      return { challengeId, signature: signMessage(deviceKey(0, 0).privateKey, message) };
    },
    devicePrepareBody: async () => {
      // The account has no other payment on its way: the node took the OpenCryptoPay payments the earlier cases queued,
      // also the one handed to the provider, which holds the account for an hour after its hand-over.
      await app
        .get(DataSource)
        .query(
          `UPDATE btc_outgoing_transaction SET status = 'broadcast' WHERE open_crypto_pay_id IS NOT NULL AND status = 'queued'`,
        );
      const proof = await context().deviceProofBody();
      await post(`/v1/wallet/wallets/${KEEPER_DEVICE_WALLET}/device`, proof, keeperToken);
      const dataSource = app.get(DataSource);
      const network = bitcoinNetwork('BitcoinRegtest') as NonNullable<ReturnType<typeof bitcoinNetwork>>;
      // What the sync service writes: a confirmed coin at a change address, then the rows of every address of the wallet.
      const address = deviceAddress(1, 0);
      const { txid } = spendableUtxo(100_000, '7', address);
      const raw = PREVIOUS_TRANSACTIONS.get(txid) as string;
      await dataSource.query(
        `INSERT INTO btc_transaction (blockchain, txid, raw_hex, block_height, vsize, status, synced_at)
         VALUES ('BitcoinRegtest', $1, $2, 100, $3, 'confirmed', now()) ON CONFLICT DO NOTHING`,
        [txid, raw, raw.length / 2],
      );
      await dataSource.query(
        `INSERT INTO btc_utxo (blockchain, txid, vout, address, value, script, block_height, synced_at)
         VALUES ('BitcoinRegtest', $1, 0, $2, 100000, $3, 100, now()) ON CONFLICT DO NOTHING`,
        [txid, address, Buffer.from(decodeWalletAddress(network, address).script).toString('hex')],
      );
      await dataSource.query(
        `UPDATE btc_utxo u SET key_id = w.key_id FROM btc_watched_address w
         WHERE w.blockchain = u.blockchain AND w.address = u.address AND w.address = $1`,
        [address],
      );
      await dataSource.query(
        `UPDATE btc_watched_address SET status = 'synced', synced_at = now(), synced_tip_height = 200,
           rows_synced_at = now(), rows_key_id = key_id, rows_tx_count = 0
         WHERE address IN (SELECT address FROM account_wallet_address WHERE wallet_id = $1)`,
        [KEEPER_DEVICE_WALLET],
      );
      return context().synced({
        importId: KEEPER_DEVICE_WALLET,
        bip32Derivation: true,
        destination: DESTINATION,
        amount: '40000',
        feeRateSatPerVb: 2,
      });
    },
    reloadsWithin: async (recent, table = 'deuro_frankencoin_reload') => {
      await app.get(DataSource).query(
        `UPDATE "${table}" SET "accepted_at" =
           ARRAY(SELECT now() - CASE WHEN n > $2::int THEN interval '2 minutes' ELSE interval '1 second' END
                 FROM generate_series(10, 1, -1) n)
         WHERE "wallet_account_id" = (SELECT "wallet_account_id" FROM "passkey_credential" WHERE "credential_id" = $1)`,
        [keeper.credentialId, recent],
      );
      return undefined;
    },
    assetReloadsWithin: async (recent) => {
      await app.get(DataSource).query(
        `UPDATE "asset_reload" SET "done_at" = now(), "result" = 'unchanged', "reason" = NULL, "accepted_at" =
           ARRAY(SELECT now() - CASE WHEN n > $2::int THEN interval '2 minutes' ELSE interval '1 second' END
                 FROM generate_series(99, 1, -1) n)
         WHERE "wallet_account_id" = (SELECT "wallet_account_id" FROM "passkey_credential" WHERE "credential_id" = $1)`,
        [keeper.credentialId, recent],
      );
      return undefined;
    },
    // The service checks every signature, so the outputs are those of a payment the vectors hold signed.
    waystoneSubmitBody: async (behind) => {
      const dataSource = app.get(DataSource);
      // The payment of an earlier case spent these outputs; this one is prepared from the same ones.
      await dataSource.query('DELETE FROM waystone_payment WHERE txid = $1', [largestPayment.txid]);
      await dataSource.query('DELETE FROM waystone_prepare WHERE unsigned_tx = $1', [largestPayment.unsignedTx]);
      await dataSource.query('DELETE FROM waystone_utxo WHERE script_pubkey = $1', [largestPayment.scriptPubKey]);
      for (const { txid, vout, amountSats } of largestPayment.utxos) {
        await dataSource.query(
          `INSERT INTO waystone_utxo (txid, vout, script_pubkey, amount_sats, height, coinbase, rules_version)
           VALUES ($1, $2, $3, $4, 50, false, 3)`,
          [txid, vout, largestPayment.scriptPubKey, amountSats],
        );
      }
      const body = await context().synced({
        rulesVersion: 3,
        destination: p2mrAddress(fromHex(largestPayment.destinationScriptPubKey).slice(2), 'bcrt'),
        amountSats: largestPayment.amountSats,
      });
      const prepared = await post('/v1/wallet/waystone/regtest/live/prepare', body, keeperToken);
      expect(prepared.unsignedTx).toBe(largestPayment.unsignedTx);
      if (behind) {
        // From the end: lock time (4 bytes), control block (1 + 1), leaf script (1 + 150), hash type (1), then the last
        // byte of the last SHRINCS signature.
        const forged = Buffer.from(largestPayment.signedTx, 'hex');
        forged[forged.length - 159] ^= 1;
        waystoneAhead = post(
          '/v1/wallet/waystone/regtest/live/submit',
          { prepareId: prepared.prepareId, signedTx: forged.toString('hex') },
          keeperToken,
          400,
        );
      }
      return { prepareId: prepared.prepareId, signedTx: largestPayment.signedTx };
    },
    waystoneStableBody: async () => {
      await storeGrantedWaystoneAccounts(app.get(DataSource));
      return WAYSTONE_STABLE;
    },
    waystoneGrantStored: async () => {
      const dataSource = app.get(DataSource);
      const script = Buffer.from(liveOutput(fromHex(TRIPLE_KEY)).scriptPubKey).toString('hex');
      const grants = await dataSource.query(`SELECT status FROM waystone_grant WHERE script_pubkey = $1`, [script]);
      expect(grants).toEqual([{ status: 'pending' }]);
    },
    openCryptoPayBody: async (step) => {
      await context().synced();
      await broadcastOpenCryptoPay();
      const recovers = step.startsWith('recover/');
      const body = {
        ...(recovers ? {} : { addresses: [KEEPER_PAY_ADDRESS] }),
        changeAddress: KEEPER_PAY_ADDRESS,
        feeRateSatPerVb: 2,
      };
      if (step.endsWith('prepare')) {
        return body;
      }
      const path = recovers ? `${KEEPER_LOST_PAYMENT}/recover/prepare` : `${KEEPER_READY_PAYMENT}/prepare`;
      const prepared = await post(`/v1/wallet/open-crypto-pay/payments/${path}`, body, keeperToken, 201);
      return { prepareId: prepared.prepareId, transactionHex: signedByKeeper(prepared.psbt) };
    },
    evmPayment: async (session, state, body) => {
      const [, payload] = sessionToken(session).split('.');
      const { sub } = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { sub: string };
      await storeEvmPayment(app.get(DataSource), sub, EVM_PAYMENTS[session], state);
      return body;
    },
    openCryptoPayEvmBody: async (session, step) => {
      const [, payload] = sessionToken(session).split('.');
      const { sub } = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { sub: string };
      const { id, raw } = EVM_PAYMENTS[session];
      const dataSource = app.get(DataSource);
      await storeEvmPayment(dataSource, sub, EVM_PAYMENTS[session], step === 'prepare' ? 'none' : 'prepared');
      await storeOpenCryptoPayEvmPayment(dataSource, sub, session, step === 'prepare' ? null : id);
      return step === 'prepare' ? { fee: 'normal' } : { prepareId: id, transaction: raw };
    },
    openCryptoPayEvmStored: async (session) => {
      // Queued for the provider: the broadcaster takes no row with `handover_until`.
      const rows = await app.get(DataSource).query(
        `SELECT status, handover_until IS NOT NULL AS "handover", open_crypto_pay_id AS "payment"
           FROM evm_outgoing_transaction WHERE prepare_id = $1`,
        [EVM_PAYMENTS[session].id],
      );
      expect(rows).toEqual([{ status: 'queued', handover: true, payment: EVM_OPEN_CRYPTO_PAY_PAYMENTS[session] }]);
    },
  });

  beforeAll(async () => {
    if (!databaseUrl) {
      throw new Error('ARCHITECTURE_TEST_DATABASE_URL must name a Postgres database that this test may wipe');
    }
    Object.assign(process.env, UPSTREAMS, {
      ENVIRONMENT: 'loc',
      DATABASE_URL: databaseUrl,
      WALLET_SESSION_SECRET: process.env.WALLET_SESSION_SECRET ?? 'architecture-test-session-secret-32-chars',
      PASSKEY_RP_ID: 'localhost',
      PASSKEY_ORIGIN: 'http://localhost:3000',
      // The two secrets of the e-mail login, so its routes run their whole logic.
      WALLET_EMAIL_LOOKUP_SECRET: 'architecture-test-email-lookup-secret-32',
      WALLET_EMAIL_VERIFIER_SECRET: 'architecture-test-email-verifier-secret',
      // The node of the live Waystone path: only the sync service would reach it; wallet-api must not.
      WAYSTONE_REGTEST_NODE_RPC_PORT: '18443',
      WAYSTONE_REGTEST_NODE_COOKIE_PATH: '/nonexistent/.cookie',
    });
    guard.install();

    const migrations = (await import('../../src/data-source')).default;
    await migrations.initialize();
    await migrations.dropDatabase();
    await migrations.runMigrations();
    await migrations.destroy();

    // Imported only now: the configuration module reads the variables above when the module is loaded.
    const { AppModule } = await import('../../src/app.module');
    const { configureWalletApp } = await import('../../src/app-setup');
    const { SessionService } = await import('../../src/auth/session.service');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(WalletFamilies)
      .useValue(allFamiliesOn())
      .overrideProvider(WalletFeatures)
      .useValue(allFeaturesOn())
      .overrideProvider(WalletLookups)
      .useValue(new WalletLookups({ lnurl: true, ens: false }))
      .overrideProvider(WalletNetworks)
      .useValue(allNetworksOn())
      .compile();
    app = moduleRef.createNestApplication({ bodyParser: false, logger: responseTimeLogger() });
    configureWalletApp(app, 'loc', process.env.PASSKEY_ORIGIN);
    await app.listen(0, '127.0.0.1');
    baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
    // The test talks to the service over HTTP; its own port is the only other one allowed.
    guard.allow({ host: '127.0.0.1', port: new URL(baseUrl).port });

    const dataSource = app.get(DataSource);
    await dataSource.query('INSERT INTO wallet_account (id) VALUES ($1)', [ACCOUNT_ID]);
    // The node state as the sync service writes it, so the live Waystone routes reach their logic.
    await dataSource.query(`INSERT INTO waystone_node_state (id, status, height, rules_version, rules_checked_at)
       VALUES (1, 'ok', 100, 3, now())`);
    // Prices as the sync service writes them, so the price routes and balance-history get past the price read.
    await dataSource.query(`INSERT INTO price_quote VALUES ('btc', 'chf', 72000, now(), now())`);
    await dataSource.query(
      `INSERT INTO price_point VALUES ('btc', 'chf', '1w', now() - interval '1 day', 72000, now())`,
    );
    // The contract state of dEUROFrankencoin as the sync service writes it: about that of Ethereum mainnet.
    await dataSource.query(
      `INSERT INTO frankencoin_state (id, equity, total_supply, price, height, block_time)
       VALUES (1, 3749470758246899516121859, 8495386643587633223381, 1324061251906770474102, 26744281, now())`,
    );
    await dataSource.query(
      `INSERT INTO deuro_savings_state (version, current_rate_ppm, next_rate_ppm, next_change, apply_change_fails,
         current_ticks, deuro_equity, height, block_time)
       VALUES ('v2', 100000, 0, 1786415591, true, 5617419600000, 82144488975368048719314, 26744281, now()),
              ('v3', 70000, 70000, 1700000000, false, 2069651160000, 82144488975368048719314, 26744281, now())`,
    );
    token = await app.get(SessionService).issue(ACCOUNT_ID, dataSource.manager);
    signOutToken = await app.get(SessionService).issue(ACCOUNT_ID, dataSource.manager);
    await storeSyncedChain(dataSource);
    await storeEvmFees(dataSource);
    await storeUltraAccount(dataSource);
    submitBody = await storeSignedPayment(dataSource);
    await storeSparkRows(dataSource);
    await storeFiatRows(dataSource);
    await storeSwapAssets(dataSource);
    await storeReceiptTransaction(dataSource);
    await registerPasskey(signer);
    revokerToken = await registerPasskey(revoked);
    stepUpToken = await registerPasskey(stepper);
    emailToken = (
      await post('/v1/wallet/email/register', {
        email: 'password-change@example.com',
        kdf: EMAIL_LOGIN_KDF,
        loginProof: EMAIL_LOGIN_PROOF,
        confirmPublicKey: EMAIL_CONFIRM_PUBLIC_KEY,
      })
    ).token;
    await storeEvmHistory(dataSource);
    keeperToken = await registerPasskey(keeper);
    await storeKeeperRows(dataSource, keeper.credentialId);
    await post('/v1/wallet/waystone/regtest/live/address', KEEPER_WAYSTONE, keeperToken);
    guard.take();
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    guard.uninstall();
  });

  it('has a case for every registered route and no case for a route that does not exist', () => {
    const registered = registeredRoutes(app);
    const covered = new Set(cases(context()).map((entry) => entry.route));
    expect({
      routesWithoutCase: registered.filter((route) => !covered.has(route)),
      casesWithoutRoute: [...covered].filter((route) => !registered.includes(route)),
    }).toEqual({ routesWithoutCase: [], casesWithoutRoute: [] });
  });

  // One test per case, so the report lists every endpoint that still reaches out. The sync service does not run here, so
  // a submitted payment is answered `queued`.
  const names = cases(context()).map((entry) => `${entry.route} (${entry.label})`);
  it.each(names)(
    '%s reaches nothing outside the database',
    async (name) => {
      const entry = cases(context()).find((item) => `${item.route} (${item.label})` === name) as Case;
      await refreshStoredState(app.get(DataSource));
      const json = typeof entry.json === 'function' ? await (entry.json as () => Promise<unknown>)() : entry.json;
      guard.take();
      const features = app.get(WalletFeatures);
      const off = entry.featureOff;
      const switchedOff = off
        ? jest.spyOn(features, 'isEnabled').mockImplementation((feature) => feature !== off)
        : undefined;
      const backToIsolated = entry.waystoneShared ? await runWaystoneShared(app) : undefined;
      const backToSimulated = entry.openCryptoPayEvm ? await payOnEvm(app) : undefined;
      let answer: { status: number; code?: string };
      try {
        answer = await call(entry, json);
      } finally {
        switchedOff?.mockRestore();
        backToIsolated?.();
        backToSimulated?.();
      }
      if (waystoneAhead) {
        expect(await waystoneAhead).toMatchObject({ code: 'WaystoneWitnessInvalid' });
        waystoneAhead = undefined;
      }
      const { status, code } = answer;
      // Work the request started without awaiting it counts as well.
      await new Promise((resolve) => setTimeout(resolve, 50));
      const attempts = guard.take();
      const known = Object.hasOwn(KNOWN_ENDPOINT_VIOLATIONS, name);
      if (attempts.length > 0 && !known) {
        const targets = [...new Set(attempts.map((attempt) => `${attempt.kind} ${attempt.target}`))].join(', ');
        throw new Error(
          `${entry.method} ${entry.path} answered ${status} after trying to reach ${targets}. ` +
            'An endpoint of wallet-api reads and writes only its own database (docs/architecture-rule.md).',
        );
      }
      if (attempts.length === 0 && known) {
        throw new Error(
          `${name} no longer reaches outside the database. Remove it from KNOWN_ENDPOINT_VIOLATIONS ` +
            '(test/architecture/known-violations.ts).',
        );
      }
      // The request must have reached the endpoint's logic: a refusal by a guard or a validation proves nothing.
      expect({ status, code }).toEqual({ status: entry.status, code: entry.code });
      await entry.stored?.();
    },
    // Long enough for a case that first stores the rows of many accounts.
    120_000,
  );

  // The name is that of a case, so scripts/response-times/measure.js sends these requests too, after the single ones: the
  // value of the endpoint is that of the last answer of many requests that arrive together.
  it('POST /v1/wallet/deuro-frankencoin/reload (reloads of 60 accounts at once) reaches nothing outside the database', async () => {
    const dataSource = app.get(DataSource);
    // Of the 2,000 other accounts of storeReloads: every third one has used its budget, the others have room for one more.
    const [accounts]: [{ id: string }[]] = await dataSource.query(
      `UPDATE "deuro_frankencoin_reload" r SET "accepted_at" =
         ARRAY(SELECT now() - CASE WHEN a.n % 3 > 0 AND i = 1 THEN interval '2 minutes' ELSE interval '1 second' END
               FROM generate_series(1, 10) i)
       FROM (SELECT n, md5('account' || n)::uuid AS id FROM generate_series(1, 60) n) a
       WHERE r."wallet_account_id" = a.id RETURNING a.id`,
    );
    const { SessionService } = await import('../../src/auth/session.service');
    const sessions = await Promise.all(accounts.map(({ id }) => app.get(SessionService).issue(id, dataSource.manager)));
    guard.take();
    const answers = await Promise.all(
      sessions.map((session) =>
        fetch(`${baseUrl}/v1/wallet/deuro-frankencoin/reload`, {
          method: 'POST',
          headers: { authorization: `Bearer ${session}` },
        }),
      ),
    );
    const statuses = answers.map(({ status }) => status);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(guard.take()).toEqual([]);
    expect([202, 429].map((status) => statuses.filter((value) => value === status).length)).toEqual([40, 20]);
  });

  // The same name again, so these are the last requests of the endpoint that are measured.
  it('POST /v1/wallet/deuro-frankencoin/reload (30 of a locked account, then 30 accounts) reaches nothing outside the database', async () => {
    const dataSource = app.get(DataSource);
    // Other accounts of storeReloads than above, each with room for one more; the first one is locked.
    const [accounts]: [{ id: string }[]] = await dataSource.query(
      `UPDATE "deuro_frankencoin_reload" r SET "accepted_at" = '{}'
       FROM (SELECT md5('account' || n)::uuid AS id FROM generate_series(61, 91) n) a
       WHERE r."wallet_account_id" = a.id RETURNING a.id`,
    );
    const { SessionService } = await import('../../src/auth/session.service');
    const [locked, ...others] = await Promise.all(
      accounts.map(({ id }) => app.get(SessionService).issue(id, dataSource.manager)),
    );
    const ask = async (session: string) => {
      const headers = { authorization: `Bearer ${session}` };
      const url = `${baseUrl}/v1/wallet/deuro-frankencoin/reload`;
      return (await fetch(url, { method: 'POST', headers })).status;
    };
    // A connection of its own, as that of the sync service, whose end of the reload has not committed.
    const sync = new Client({ connectionString: databaseUrl });
    await sync.connect();
    try {
      await sync.query('BEGIN');
      await sync.query(
        'UPDATE "deuro_frankencoin_reload" SET "done_at" = clock_timestamp() WHERE "wallet_account_id" = $1',
        [accounts[0].id],
      );
      guard.take();
      const statuses = await Promise.all([...Array<string>(30).fill(locked), ...others].map(ask));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(guard.take()).toEqual([]);
      expect(statuses).toEqual([...Array<number>(30).fill(503), ...Array<number>(30).fill(202)]);
    } finally {
      await sync.end();
    }
  });

  // The name is that of a case, so scripts/response-times/measure.js sends these requests too, after the single ones: the
  // value of the endpoint is that of the last answer of many requests that arrive together.
  it('POST /v1/wallet/assets/:asset/price/reload (reloads of 60 accounts at once) reaches nothing outside the database', async () => {
    const dataSource = app.get(DataSource);
    // Of the 2,000 other accounts of storeAssetReloads, whose reload has ended now: every third one has used its budget
    // of the minute, the others have room for one more.
    const [accounts]: [{ id: string }[]] = await dataSource.query(
      `UPDATE "asset_reload" r SET "done_at" = clock_timestamp(), "result" = 'unchanged', "accepted_at" =
         ARRAY(SELECT now() - CASE WHEN a.n % 3 > 0 AND i = 1 THEN interval '2 minutes' ELSE interval '1 second' END
               FROM generate_series(1, 10) i)
       FROM (SELECT n, md5('account' || n)::uuid AS id FROM generate_series(1, 60) n) a
       WHERE r."wallet_account_id" = a.id RETURNING a.id`,
    );
    const { SessionService } = await import('../../src/auth/session.service');
    const sessions = await Promise.all(accounts.map(({ id }) => app.get(SessionService).issue(id, dataSource.manager)));
    guard.take();
    const answers = await Promise.all(
      sessions.map((session) =>
        fetch(`${baseUrl}/v1/wallet/assets/BTC/price/reload?currency=chf&period=all`, {
          method: 'POST',
          headers: { authorization: `Bearer ${session}` },
        }),
      ),
    );
    const statuses = answers.map(({ status }) => status);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(guard.take()).toEqual([]);
    expect([202, 429].map((status) => statuses.filter((value) => value === status).length)).toEqual([40, 20]);
    // Each accepted request has a time of its own, which names it.
    const [{ times, rows }] = await dataSource.query(
      `SELECT count(DISTINCT "requested_at")::int AS "times", count(*)::int AS "rows" FROM "asset_reload"`,
    );
    expect(times).toBe(rows);
  });

  // The same name again, so these are the last requests of the endpoint that are measured.
  it('POST /v1/wallet/assets/:asset/price/reload (30 of a locked account, then 30 accounts) reaches nothing outside the database', async () => {
    const dataSource = app.get(DataSource);
    // Other accounts of storeAssetReloads than above, whose reload runs; the row of the first one is locked.
    const [accounts]: [{ id: string }[]] = await dataSource.query(
      `UPDATE "asset_reload" r SET "accepted_at" = '{}'
       FROM (SELECT md5('account' || n)::uuid AS id FROM generate_series(61, 91) n) a
       WHERE r."wallet_account_id" = a.id RETURNING a.id`,
    );
    const { SessionService } = await import('../../src/auth/session.service');
    const [locked, ...others] = await Promise.all(
      accounts.map(({ id }) => app.get(SessionService).issue(id, dataSource.manager)),
    );
    // Another series than the one that runs, so each request is a new one and not one that joins.
    const ask = async (session: string) => {
      const headers = { authorization: `Bearer ${session}` };
      const url = `${baseUrl}/v1/wallet/assets/BTC/price/reload?currency=eur&period=1d`;
      return (await fetch(url, { method: 'POST', headers })).status;
    };
    // A connection of its own, as that of the sync service, whose end of the reload has not committed.
    const sync = new Client({ connectionString: databaseUrl });
    await sync.connect();
    try {
      await sync.query('BEGIN');
      await sync.query(
        `UPDATE "asset_reload" SET "done_at" = clock_timestamp(), "result" = 'unchanged'
         WHERE "wallet_account_id" = $1`,
        [accounts[0].id],
      );
      guard.take();
      const statuses = await Promise.all([...Array<string>(30).fill(locked), ...others].map(ask));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(guard.take()).toEqual([]);
      expect(statuses).toEqual([...Array<number>(30).fill(503), ...Array<number>(30).fill(202)]);
    } finally {
      await sync.end();
    }
  });

  it('lists only known violations of existing cases', () => {
    const names = new Set(cases(context()).map((entry) => `${entry.route} (${entry.label})`));
    expect(Object.keys(KNOWN_ENDPOINT_VIOLATIONS).filter((name) => !names.has(name))).toEqual([]);
  });

  function sessionToken(session: Exclude<Case['session'], false | undefined>): string {
    const tokens = {
      revoker: revokerToken,
      signOut: signOutToken,
      stepUp: stepUpToken,
      email: emailToken,
      keeper: keeperToken,
    };
    return session === true ? token : tokens[session];
  }

  async function call(entry: Case, json: unknown): Promise<{ status: number; code?: string }> {
    const headers: Record<string, string> = {};
    let body: string | undefined;
    if (entry.session) {
      headers.authorization = `Bearer ${sessionToken(entry.session)}`;
    }
    if (json !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(json);
    } else if (entry.text !== undefined) {
      headers['content-type'] = 'text/plain';
      body = entry.text;
    }
    const controller = new AbortController();
    const response = await fetch(`${baseUrl}${entry.path}`, {
      method: entry.method,
      headers,
      body,
      signal: controller.signal,
    });
    let text: string;
    if (response.headers.get('content-type')?.startsWith('text/event-stream') && response.body) {
      // A stream of the live events never ends by itself: its first event is its answer.
      const first = await response.body.getReader().read();
      text = new TextDecoder().decode(first.value);
      controller.abort();
    } else {
      text = await response.text();
    }
    let code: string | undefined;
    if (response.status >= 400) {
      try {
        code = (JSON.parse(text) as { code?: string }).code;
      } catch {
        code = undefined;
      }
    }
    return { status: response.status, code };
  }

  async function post(path: string, json: unknown, session?: string, status = 200): Promise<any> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (session) {
      headers.authorization = `Bearer ${session}`;
    }
    const response = await fetch(`${baseUrl}${path}`, { method: 'POST', headers, body: JSON.stringify(json) });
    const body = await response.json();
    if (response.status !== status) {
      throw new Error(`${path} answered ${response.status}: ${JSON.stringify(body)}`);
    }
    return body;
  }

  /** Registers a passkey through the service itself and returns the session of its new account. */
  async function registerPasskey(authenticator: TestAuthenticator): Promise<string> {
    const begin = await post('/v1/wallet/register/begin', {});
    const finish = await post('/v1/wallet/register/finish', {
      challengeId: begin.challengeId,
      response: authenticator.register(begin.challenge),
    });
    return finish.token;
  }
});

/**
 * Lets OpenCryptoPay pay on the EVM networks and gives the way back. It does so only where these networks are the chains
 * the provider names (`openCryptoPayEvmNetworks`: `prd`), never on `loc`, where this test runs. So for one case its
 * service sees that environment, and the request does the whole work of its endpoint on the rows of this test; the EVM
 * part itself and everything else stay `loc`.
 */
async function payOnEvm(app: INestApplication): Promise<() => void> {
  const { OpenCryptoPayService } = await import('../../src/open-crypto-pay/open-crypto-pay.service');
  const { evm } = app.get(OpenCryptoPayService) as unknown as { evm: { environment: string } };
  const { environment } = evm;
  evm.environment = 'prd';
  return () => {
    evm.environment = environment;
  };
}

/**
 * Stores the OpenCryptoPay payment of the EVM cases as the sync service leaves it: its link read, the coin of Base chosen
 * and activated with the recipient and the amount of `EVM_PAYMENTS`. With `prepareId` that prepared payment is the one
 * of this payment, as `evm/prepare` stores it.
 */
async function storeOpenCryptoPayEvmPayment(
  dataSource: DataSource,
  account: string,
  session: keyof typeof EVM_OPEN_CRYPTO_PAY_PAYMENTS,
  prepareId: string | null,
): Promise<void> {
  const payment = EVM_OPEN_CRYPTO_PAY_PAYMENTS[session];
  const expiresAt = new Date(Date.now() + 60 * 60_000).toISOString();
  const method = {
    id: 'Base:ETH',
    amount: '1000',
    minFeeRate: 0,
    available: true,
    evm: { network: 'Base' as const, symbol: 'ETH', decimals: 18, contract: null },
  };
  const paid = {
    evm: { network: 'Base', chainId: 8453, assetId: 'Base:ETH', contract: null },
    address: EVM_RECIPIENT,
    amount: '1000',
    expiresAt,
  };
  // The outbox row of an earlier case goes with its prepared payment; this one only loses its payment.
  await dataSource.query(`DELETE FROM open_crypto_pay_payment WHERE id = $1`, [payment]);
  await dataSource.query(
    `INSERT INTO open_crypto_pay_payment (id, wallet_account_id, link, offer_status, offer, resolved_at, selected_method,
       selected_at, activation_method, activated_at, activation)
     VALUES ($1, $2, 'http://localhost:3999/v1/lnurlp/pl_evm', 'offered', $3, now(), 'Base:ETH', now(), 'Base:ETH', now(),
       $4)`,
    [
      payment,
      account,
      JSON.stringify(offer({ paymentId: 'plp_evm', expiresAt, methods: [method] })),
      JSON.stringify(paid),
    ],
  );
  if (prepareId !== null) {
    await dataSource.query(
      `UPDATE evm_prepared_payment SET open_crypto_pay_id = $2, handover_until = now() + interval '30 minutes'
       WHERE id = $1`,
      [prepareId, payment],
    );
  }
}

/**
 * Puts the live Waystone routes into the shared mode, as a controller started with `WAYSTONE_REGTEST_MODE=shared` has it;
 * gives the way back to the isolated mode. Imported only here: the configuration must not be loaded before `beforeAll`.
 */
async function runWaystoneShared(app: INestApplication): Promise<() => void> {
  const { ConfigService } = await import('@nestjs/config');
  const { WaystoneLiveController } = await import('../../src/waystone/live/live.controller');
  const { WaystoneLiveService } = await import('../../src/waystone/live/live.service');
  const { WaystoneRegtestLimiter } = await import('../../src/waystone/waystone-regtest.limiter');
  const config = app.get(ConfigService);
  const sharedConfig = {
    get: (name: string) => (name === 'WAYSTONE_REGTEST_MODE' ? 'shared' : config.get(name)),
  } as unknown as typeof config;
  const controller = app.get(WaystoneLiveController);
  const isolated = { ...controller };
  Object.assign(
    controller,
    new WaystoneLiveController(
      app.get(WaystoneLiveService),
      app.get(WaystoneRegtestLimiter),
      sharedConfig,
      app.get(WalletFeatures),
    ),
  );
  return () => {
    Object.assign(controller, isolated);
  };
}

/**
 * Stores WAYSTONE_GRANTED_ACCOUNTS accounts as the shared Waystone mode leaves them: a stable triple address, a confirmed
 * welcome grant and its output. So a registration is measured against tables of the size many customers make.
 */
async function storeGrantedWaystoneAccounts(dataSource: DataSource): Promise<void> {
  const accounts = `(SELECT n, md5('waystone' || n)::uuid AS id, '5220' || lpad(to_hex(n), 64, '0') AS script,
      lpad(to_hex(n), 64, '0') AS txid FROM generate_series(1, ${WAYSTONE_GRANTED_ACCOUNTS}) n) a`;
  await dataSource.query(`INSERT INTO wallet_account (id) SELECT id FROM ${accounts}`);
  await dataSource.query(
    `INSERT INTO waystone_live_address (wallet_account_id, key_type, public_key, address, script_pubkey, leaf_script,
       control_block, key_version, stable, rules_version)
     SELECT id, $1, '43' || lpad(to_hex(n), 292, '0'), 'address-' || n, script, '4c9343' || lpad(to_hex(n), 292, '0') || 'ac',
       'c3', 67, true, 3 FROM ${accounts}`,
    [WAYSTONE_STABLE.keyType],
  );
  await dataSource.query(
    `INSERT INTO waystone_grant (id, wallet_account_id, address, script_pubkey, status, txid, signed_tx, fee_sats,
       block_hash, height, signed_at, rules_version)
     SELECT id, id, 'address-' || n, script, 'confirmed', txid, repeat('00', 250), 1000, repeat('0', 64), 50, now(), 3
       FROM ${accounts}`,
  );
  await dataSource.query(
    `INSERT INTO waystone_incoming (txid, vout, script_pubkey, amount_sats, block_hash, height, rules_version)
     SELECT txid, 0, script, 10000, repeat('0', 64), 50, 3 FROM ${accounts}`,
  );
  await dataSource.query(
    `INSERT INTO waystone_utxo (txid, vout, script_pubkey, amount_sats, height, coinbase, rules_version)
     SELECT txid, 0, script, 10000, 50, false, 3 FROM ${accounts}`,
  );
  await dataSource.query(
    'ANALYZE wallet_account, waystone_live_address, waystone_grant, waystone_incoming, waystone_utxo',
  );
}

/** The database's host and port from its URL (default port 5432), or its unix socket. */
function databaseEndpoint(url: string): { host?: string; port?: number | string; path?: string } {
  const parsed = new URL(url);
  const port = parsed.port || '5432';
  const socketDirectory = parsed.searchParams.get('host');
  if (socketDirectory?.startsWith('/')) {
    return { path: `${socketDirectory}/.s.PGSQL.${port}` };
  }
  return { host: parsed.hostname, port };
}

export function registeredRoutes(app: INestApplication): string[] {
  const router = (app.getHttpAdapter().getInstance() as { _router: { stack: any[] } })._router;
  const routes = new Set<string>();
  for (const layer of router.stack) {
    if (!layer.route) {
      continue;
    }
    for (const method of Object.keys(layer.route.methods)) {
      // Express 4 marks an `@All()` route with `_all`; it needs a case like every other route.
      routes.add(`${method === '_all' ? 'ALL' : method.toUpperCase()} ${layer.route.path}`);
    }
  }
  return [...routes].sort();
}

/**
 * Stores what the Spark cases act on: the account's Spark address, a live session, two pending sign requests, a
 * receive request, a send whose package the sync service has prepared, and the registered Lightning address of the
 * identity.
 */
async function storeSparkRows(dataSource: DataSource): Promise<void> {
  await dataSource.query(`INSERT INTO passkey_address (wallet_account_id, chain, address) VALUES ($1, 'spark', $2)`, [
    ACCOUNT_ID,
    VALID_SPARK_ADDRESS,
  ]);
  await dataSource.query(`INSERT INTO spark_session (wallet_account_id, identity_public_key) VALUES ($1, $2)`, [
    ACCOUNT_ID,
    SPARK_IDENTITY,
  ]);
  for (const id of [SPARK_ANSWERED_REQUEST, SPARK_REFUSED_REQUEST]) {
    await dataSource.query(
      `INSERT INTO spark_sign_request (id, wallet_account_id, job, signer, method, request, expires_at)
       VALUES ($1, $2, 'claim', 'spark', 'prepareClaim', '{}', now() + interval '1 hour')`,
      [id, ACCOUNT_ID],
    );
  }
  await dataSource.query(
    `INSERT INTO spark_receive_request (id, wallet_account_id, method, amount_sats) VALUES ($1, $2, 'bolt11', 1000)`,
    [SPARK_RECEIVE, ACCOUNT_ID],
  );
  for (const id of [SPARK_SEND, SPARK_REFUSED_SEND, SPARK_RENEWED_SEND]) {
    await dataSource.query(
      `INSERT INTO spark_send_request (id, wallet_account_id, destination, amount_sats, status, package, prepared_at, expires_at)
       VALUES ($1, $2, $3, 1000, 'prepared', '{}', now(), now() + interval '1 hour')`,
      [id, ACCOUNT_ID, VALID_SPARK_ADDRESS],
    );
  }
  await dataSource.query(
    `INSERT INTO spark_lightning_address (wallet_account_id, identity_public_key, domain, name, status, registered_at)
     VALUES ($1, $2, 'example.com', '0123456789abcdef', 'registered', now())`,
    [ACCOUNT_ID, SPARK_IDENTITY],
  );

  // A send that waits for the confirmation of its leaf swap: prepared without a package.
  await dataSource.query(
    `INSERT INTO spark_send_request
       (id, wallet_account_id, destination, amount_sats, status, amount_sat, fee_sat, swap_sats, prepared_at, expires_at)
     VALUES ($1, $2, $3, 1000, 'prepared', 1000, 0, 1024, now(), now() + interval '1 hour')`,
    [SPARK_SWAP_SEND, ACCOUNT_ID, VALID_SPARK_ADDRESS],
  );
}

/** A list of DFX's assets read just now: the coins of the networks of a swap, and more tokens than DFX lists there. */
async function storeSwapAssets(dataSource: DataSource): Promise<void> {
  await dataSource.query(
    `INSERT INTO dfx_swap_asset (dfx_asset_id, blockchain, name, contract_address, buyable, sellable)
     SELECT n, network, symbol, NULL, true, true
     FROM (VALUES (1, 'Bitcoin', 'BTC'), (2, 'Lightning', 'BTC'), (3, 'Spark', 'BTC'), (4, 'Ethereum', 'ETH'))
       AS coin (n, network, symbol)
     UNION ALL
     SELECT n, 'Ethereum', 'T' || n, '0x' || lpad(to_hex(n), 40, '0'), true, true FROM generate_series(5, 1000) AS n`,
  );
  await dataSource.query(`INSERT INTO dfx_swap_asset_state (read_at) VALUES (now())`);
}

/**
 * Synced EUR and CHF balances of the test account's DFX link. The link is stored `refused` (no credential), so the case
 * `PUT /v1/wallet/dfx-link` links it again; the fiat case sends that request first and reads its whole answer.
 */
async function storeFiatRows(dataSource: DataSource): Promise<void> {
  await dataSource.query(`INSERT INTO dfx_link (wallet_account_id, state) VALUES ($1, 'refused')`, [ACCOUNT_ID]);
  await dataSource.query(
    `INSERT INTO fiat_sync_state (wallet_account_id, synced_at, attempted_at) VALUES ($1, now(), now())`,
    [ACCOUNT_ID],
  );
  await dataSource.query(
    `INSERT INTO fiat_balance (wallet_account_id, currency, available, reserved, pending, source_updated_at, synced_at)
     VALUES ($1, 'EUR', 100, 20, 5, now(), now()), ($1, 'CHF', 0, 0, 0, now(), now())`,
    [ACCOUNT_ID],
  );
}

/**
 * Stores what the sync service would have synced for the test account on BitcoinRegtest: a current tip, both wallet
 * addresses synced, one confirmed 100,000-sat output of RECEIVE and its previous transaction. The prepare case thereby
 * runs its whole path (coin selection, PSBT, stored prepared payment) instead of stopping at 503 `ChainSyncStale`.
 */
async function storeSyncedChain(dataSource: DataSource): Promise<void> {
  const network = bitcoinNetwork('BitcoinRegtest');
  if (!network) {
    throw new Error('BitcoinRegtest is not a known network');
  }
  const utxo = spendableUtxo(100_000, 'f');
  await dataSource.query(
    `INSERT INTO btc_chain_tip (blockchain, height, hash, node_height, synced_at)
     VALUES ('BitcoinRegtest', 200, $1, 200, now())`,
    ['00'.repeat(32)],
  );
  await dataSource.query(
    `INSERT INTO btc_watched_address (blockchain, address, wallet_account_id, status, synced_at, synced_tip_height)
     SELECT 'BitcoinRegtest', address, $1, 'synced', now(), 200 FROM unnest($2::text[]) AS address`,
    [ACCOUNT_ID, [RECEIVE, CHANGE]],
  );
  // The account asked for them before their last sync (an address the sync service has not synced since the
  // account's first request is answered as not synced yet).
  await dataSource.query(
    `INSERT INTO btc_address_request (blockchain, wallet_account_id, address, first_requested_at)
     SELECT 'BitcoinRegtest', $1, address, now() - interval '1 hour' FROM unnest($2::text[]) AS address`,
    [ACCOUNT_ID, [RECEIVE, CHANGE]],
  );
  const raw = PREVIOUS_TRANSACTIONS.get(utxo.txid) as string;
  await dataSource.query(
    `INSERT INTO btc_transaction (blockchain, txid, raw_hex, block_height, vsize, status, synced_at)
     VALUES ('BitcoinRegtest', $1, $2, 100, $3, 'confirmed', now())`,
    [utxo.txid, raw, raw.length / 2],
  );
  await dataSource.query(
    `INSERT INTO btc_utxo (blockchain, txid, vout, address, value, script, block_height, synced_at)
     VALUES ('BitcoinRegtest', $1, $2, $3, $4, $5, 100, now())`,
    [
      utxo.txid,
      utxo.vout,
      RECEIVE,
      utxo.value,
      Buffer.from(decodeWalletAddress(network, RECEIVE).script).toString('hex'),
    ],
  );
}

/** The fees of every EVM network, as the head job of the sync service stores them: one row per network. */
async function storeEvmFees(dataSource: DataSource): Promise<void> {
  await dataSource.query(
    `INSERT INTO evm_fee (network_id, base_fee, priority_slow, priority_normal, priority_fast, transfer_l1_fee, synced_at)
     SELECT id, 1000000000, 100000000, 200000000, 400000000, 0, now() FROM wallet_network WHERE family = 'evm'`,
  );
}

/**
 * What the sync service stores for an address on Base: every balance of the registry, and a history that fills the
 * largest page. Every account so far has this address, the passkey and the e-mail account of the cases among them; the
 * test account and the e-mail account also have more signed payments than the account route answers.
 */
async function storeEvmHistory(dataSource: DataSource): Promise<void> {
  const { address } = EVM_KEY;
  await dataSource.query(
    `INSERT INTO evm_account_address (wallet_account_id, address) SELECT id, $1 FROM wallet_account`,
    [address],
  );
  await dataSource.query(
    `INSERT INTO evm_chain_head (network_id, chain_id, height, hash, block_time, synced_at)
     VALUES ('Base', 900008453, 1000, '0x' || repeat('0', 64), now(), now())`,
  );
  await dataSource.query(
    `INSERT INTO evm_address (network_id, address, nonce, synced_height, synced_at, history_done_at)
     VALUES ('Base', $1, $2, 1000, now(), now())`,
    [address, EVM_NONCE],
  );
  await dataSource.query(
    `INSERT INTO evm_balance (network_id, address, asset_id, amount, height)
     SELECT 'Base', $1, id, 1000000000000000000, 1000 FROM wallet_asset WHERE network_id = 'Base'`,
    [address],
  );
  const hash = `'0x' || lpad(to_hex(n), 64, '0')`;
  await dataSource.query(
    `INSERT INTO evm_transaction (network_id, hash, height, block_time, "from", success, fee, l1_fee)
     SELECT 'Base', ${hash}, n, now() - (1000 - n) * interval '1 minute', $1, true, 21000, 10
     FROM generate_series(1, 300) n`,
    [address],
  );
  await dataSource.query(
    `INSERT INTO evm_transfer (network_id, address, id, hash, asset_id, kind, amount, counterparty, height, block_time)
     SELECT 'Base', $1, ${hash} || ':log:0', ${hash}, 'Base:USDC', 'token', -5, '0x' || repeat('c', 40), n,
       now() - (1000 - n) * interval '1 minute'
     FROM generate_series(1, 300) n`,
    [address],
  );
  await dataSource.query(
    `WITH prepared AS (
       INSERT INTO evm_prepared_payment (${EVM_PREPARED_COLUMNS})
       SELECT gen_random_uuid(), a.id, ${evmPreparedValues('$1', 'a.at * 60 + n', '$2')}
       FROM (SELECT id, row_number() OVER (ORDER BY id) - 1 AS at FROM wallet_account
             WHERE id = $3 OR id IN (SELECT wallet_account_id FROM email_login)) a, generate_series(0, 59) n
       RETURNING *
     )
     INSERT INTO evm_outgoing_transaction (${EVM_OUTGOING_COLUMNS}, height, ended_at, next_attempt_at)
     SELECT id, wallet_account_id, network_id, "from", nonce, version, action, result, call_to, call_value,
       '0x' || encode(sha256(id::text::bytea), 'hex'), '0x02', 63000000000000, 'confirmed', 900, now(), NULL FROM prepared`,
    [address, EVM_RECIPIENT, ACCOUNT_ID],
  );
}

const EVM_PREPARED_COLUMNS = `id, wallet_account_id, network_id, "from", kind, nonce, version, action, params, type, max_fee,
  priority_fee, expires_at, submitted_at, state, result, call_to, call_value, call_data, gas_limit, l1_fee, signing_hash`;
const EVM_OUTGOING_COLUMNS = `prepare_id, wallet_account_id, network_id, "from", nonce, version, action, result, call_to,
  call_value, hash, raw, fee_ceiling, status`;

/** A payment of 1,000 wei whose estimate is done, as `EVM_PAYMENTS` has it; `submitted` is SQL as well. */
function evmPreparedValues(from: string, nonce: string, to: string, submitted = 'now()', signingHash?: string): string {
  const action = `jsonb_build_object('assetId', 'Base:ETH', 'recipient', ${to}::text, 'amount', '1000')`;
  return `'Base', ${from}, 'payment', ${nonce}, 0, 'transfer', ${action}, 'eip1559', 3000000000, 1000000000,
    now() + interval '10 minutes', ${submitted}, 'prepared', ${action}, ${to}, 1000, '0x', 21000, 0,
    ${signingHash ?? `'0x' || repeat('0', 64)`}`;
}

/** Leaves the account with this one EVM payment in this state, as the sync service left it, or with none. */
async function storeEvmPayment(
  dataSource: DataSource,
  accountId: string,
  { id, nonce, raw }: (typeof EVM_PAYMENTS)['email'],
  state: EvmPaymentFixture,
): Promise<void> {
  await dataSource.query(`DELETE FROM evm_prepared_payment WHERE wallet_account_id = $1`, [accountId]);
  if (state === 'none') {
    return;
  }
  const submitted = state === 'broadcast' ? 'now()' : 'NULL';
  await dataSource.query(
    `INSERT INTO evm_prepared_payment (${EVM_PREPARED_COLUMNS})
     VALUES ($1, $2, ${evmPreparedValues('$3', '$4', '$5', submitted)})`,
    [id, accountId, EVM_KEY.address, nonce, EVM_RECIPIENT],
  );
  if (state === 'broadcast') {
    await dataSource.query(
      `INSERT INTO evm_outgoing_transaction (${EVM_OUTGOING_COLUMNS})
       SELECT id, wallet_account_id, network_id, "from", nonce, version, action, result, call_to, call_value, $2, $3,
         63000000000000, 'broadcast' FROM evm_prepared_payment WHERE id = $1`,
      [id, decodeTransaction(raw).hash, raw],
    );
  }
}

/**
 * Renews, before each case, what the service refuses once it is too old: the chain tip, the state of the Waystone node
 * and the head and fees of the EVM networks (one minute), which the sync service confirms all the time, and the last use
 * of the sessions (15 minutes, asked by `GET /v1/wallet/seed`), which the app signals. So no case fails because the
 * cases before it ran slowly. It stores no new row: a case that needs a missing one still finds none.
 */
async function refreshStoredState(dataSource: DataSource): Promise<void> {
  await dataSource.query(`UPDATE btc_chain_tip SET synced_at = now()`);
  await dataSource.query(`UPDATE waystone_node_state SET checked_at = now(), rules_checked_at = now()`);
  await dataSource.query(`UPDATE evm_chain_head SET synced_at = now()`);
  await dataSource.query(`UPDATE evm_fee SET synced_at = now()`);
  await dataSource.query(`UPDATE wallet_session SET last_used_at = now()`);
}

/**
 * Stores what the sync service would have synced for the test account's DFX Ultra account on BitcoinRegtest: its
 * descriptor scanned, its first receive and change address synced, one confirmed 100,000-sat output of the receive
 * address and its previous transaction. The Ultra prepare case thereby runs its whole path.
 */
async function storeUltraAccount(dataSource: DataSource): Promise<void> {
  await dataSource.query(
    `INSERT INTO btc_wallet_descriptor (id, blockchain, wallet_account_id, descriptor, account_key, scanned_at)
     VALUES ($1, 'BitcoinRegtest', $2, $3, $4, now())`,
    [ULTRA_ID, ACCOUNT_ID, ultraDescriptor(), ultraAccountKey(ultraDescriptor())],
  );
  for (const chain of [0, 1] as const) {
    await dataSource.query(
      `INSERT INTO btc_watched_address (blockchain, address, wallet_account_id, descriptor_id, chain, derivation_index,
         status, synced_at, synced_tip_height)
       VALUES ('BitcoinRegtest', $1, $2, $3, $4, 0, 'synced', now(), 200)`,
      [ultraAddress(chain, 0).address, ACCOUNT_ID, ULTRA_ID, chain],
    );
  }
  const receive = ultraAddress(0, 0);
  const previous = previousTransactionTo(receive.script, 100_000, 0x55);
  await dataSource.query(
    `INSERT INTO btc_transaction (blockchain, txid, raw_hex, block_height, vsize, status, synced_at)
     VALUES ('BitcoinRegtest', $1, $2, 100, $3, 'confirmed', now())`,
    [previous.txid, previous.hex, previous.hex.length / 2],
  );
  await dataSource.query(
    `INSERT INTO btc_utxo (blockchain, txid, vout, address, value, script, block_height, synced_at)
     VALUES ('BitcoinRegtest', $1, 0, $2, 100000, $3, 100, now())`,
    [previous.txid, receive.address, receive.script.toString('hex')],
  );
}

type SignedPayment = {
  txid: string;
  storedPsbt: string;
  inputs: { txid: string; vout: number; value: number; address: string }[];
  outputs: { address: string; value: number; kind: 'destination' | 'change' }[];
  transactionHex: string;
};

/** A payment of 40,000 sat from a made-up 100,000-sat output of CHANGE (one per `byte`), signed with its key. */
function signedPayment(byte: string, sequence: number): SignedPayment {
  const network = bitcoinNetwork('BitcoinRegtest');
  if (!network) {
    throw new Error('BitcoinRegtest is not a known network');
  }
  const utxo = spendableUtxo(100_000, byte, CHANGE);
  const script = (address: string) => decodeWalletAddress(network, address).script;
  const unsigned = buildUnsignedPayment(
    [
      {
        txid: utxo.txid,
        vout: utxo.vout,
        value: utxo.value,
        script: script(CHANGE),
        previousTransaction: Buffer.from(PREVIOUS_TRANSACTIONS.get(utxo.txid) as string, 'hex'),
      },
    ],
    [
      { value: 40_000, script: script(DESTINATION) },
      { value: 59_000, script: script(CHANGE) },
    ],
    sequence,
  );
  const inputs = [{ txid: utxo.txid, vout: utxo.vout, value: utxo.value, address: CHANGE }];
  return {
    txid: unsigned.txid,
    storedPsbt: unsigned.storedPsbt,
    inputs,
    outputs: [
      { address: DESTINATION, value: 40_000, kind: 'destination' },
      { address: CHANGE, value: 59_000, kind: 'change' },
    ],
    transactionHex: signedHex({ psbt: unsigned.psbt, inputs }),
  };
}

/** Stores a payment as prepared, with a given id or a new one; gives its id. */
async function storePrepared(
  dataSource: DataSource,
  accountId: string,
  payment: SignedPayment,
  id?: string,
): Promise<string> {
  const [row] = await dataSource.query(
    `INSERT INTO bitcoin_prepared_payment
       (id, wallet_account_id, blockchain, txid, psbt, inputs, outputs, amount, fee, fee_rate, expires_at)
     VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, 'BitcoinRegtest', $3, $4, $5, $6, 40000, 1000, 2,
       now() + interval '1 hour')
     RETURNING id`,
    [
      id ?? null,
      accountId,
      payment.txid,
      payment.storedPsbt,
      JSON.stringify(payment.inputs),
      JSON.stringify(payment.outputs),
    ],
  );
  return row.id;
}

/**
 * Stores a prepared payment directly in the database and returns the submit body of its signed transaction, so the
 * submit case reaches the point where the payment is sent. It is at CHANGE, an address the prepare case does not name,
 * so that prepare does not replace this payment.
 */
async function storeSignedPayment(dataSource: DataSource): Promise<unknown> {
  const payment = signedPayment('e', FINAL_SEQUENCE);
  const prepareId = await storePrepared(dataSource, ACCOUNT_ID, payment);
  return { prepareId, transactionHex: payment.transactionHex };
}

/** Stores what the success cases act on, in the account of the passkey `credentialId`. */
async function storeKeeperRows(dataSource: DataSource, credentialId: string): Promise<void> {
  const [{ id: account }] = await dataSource.query(
    `SELECT wallet_account_id AS id FROM passkey_credential WHERE credential_id = $1`,
    [credentialId],
  );
  // Two payments that wait for their signature, and two that the broadcaster sent.
  await storePrepared(dataSource, account, signedPayment('1', FINAL_SEQUENCE), KEEPER_CONFIRMED_PREPARE);
  await storePrepared(dataSource, account, signedPayment('2', FINAL_SEQUENCE), KEEPER_CANCELLED_PREPARE);
  for (const payment of [KEEPER_SENT_CANCELLED, KEEPER_SENT_SPED_UP]) {
    const prepareId = await storePrepared(dataSource, account, payment);
    await dataSource.query(`UPDATE bitcoin_prepared_payment SET submitted_at = now() WHERE id = $1`, [prepareId]);
    await dataSource.query(
      `INSERT INTO btc_outgoing_transaction
         (blockchain, txid, prepare_id, wallet_account_id, raw_hex, inputs, amount, fee, destination, status, attempts)
       VALUES ('BitcoinRegtest', $1, $2, $3, $4, $5, 40000, 1000, $6, 'broadcast', 1)`,
      [payment.txid, prepareId, account, payment.transactionHex, JSON.stringify(payment.inputs), DESTINATION],
    );
    const raw = PREVIOUS_TRANSACTIONS.get(payment.inputs[0].txid) as string;
    await dataSource.query(
      `INSERT INTO btc_transaction (blockchain, txid, raw_hex, block_height, vsize, status, synced_at)
       VALUES ('BitcoinRegtest', $1, $2, 100, $3, 'confirmed', now())`,
      [payment.inputs[0].txid, raw, raw.length / 2],
    );
  }
  // An unconfirmed transaction that pays the account 100,000 sat at 1 sat/vB, from confirmed coins.
  const network = bitcoinNetwork('BitcoinRegtest') as NonNullable<ReturnType<typeof bitcoinNetwork>>;
  await dataSource.query(
    `INSERT INTO btc_watched_address (blockchain, address, wallet_account_id, status, synced_at, synced_tip_height)
     VALUES ('BitcoinRegtest', $1, $2, 'synced', now(), 200)`,
    [KEEPER_ADDRESS, account],
  );
  await dataSource.query(
    `INSERT INTO btc_address_request (blockchain, wallet_account_id, address, first_requested_at)
     VALUES ('BitcoinRegtest', $1, $2, now() - interval '1 hour')`,
    [account, KEEPER_ADDRESS],
  );
  const incoming = PREVIOUS_TRANSACTIONS.get(KEEPER_INCOMING.txid) as string;
  await dataSource.query(
    `INSERT INTO btc_transaction (blockchain, txid, raw_hex, fee, vsize, status, unconfirmed_parents, synced_at)
     VALUES ('BitcoinRegtest', $1, $2, $3, $4, 'mempool', false, now())`,
    [KEEPER_INCOMING.txid, incoming, incoming.length / 2, incoming.length / 2],
  );
  await dataSource.query(
    `INSERT INTO btc_utxo (blockchain, txid, vout, address, value, script, synced_at)
     VALUES ('BitcoinRegtest', $1, 0, $2, 100000, $3, now())`,
    [
      KEEPER_INCOMING.txid,
      KEEPER_ADDRESS,
      Buffer.from(decodeWalletAddress(network, KEEPER_ADDRESS).script).toString('hex'),
    ],
  );
  // An output of the live Waystone address for the prepare; the submit stores the outputs its payment spends.
  await dataSource.query(
    `INSERT INTO waystone_utxo (txid, vout, script_pubkey, amount_sats, height, coinbase, rules_version)
     VALUES ($1, 0, $2, 50000, 50, false, 3)`,
    ['5a'.repeat(32), largestPayment.scriptPubKey],
  );
  await dataSource.query(
    `INSERT INTO lnurl_lookup (id, wallet_account_id, kind, target, status, error_code, resolved_at)
     VALUES ($1, $2, 'lnurlPay', 'http://localhost:3999/v1/lnurlp/pl_offline', 'failed', 'Unreachable', now())`,
    [KEEPER_LOOKUP, account],
  );
  await storeOpenCryptoPayPayments(dataSource, account);
  await dataSource.query(
    `INSERT INTO spark_send_request
       (id, wallet_account_id, destination, amount_sats, status, amount_sat, fee_sat, package, prepared_at, expires_at)
     VALUES ($1, $2, $3, 1000, 'prepared', 1000, 0, '{}', now(), now() + interval '1 hour')`,
    [KEEPER_SPARK_SEND, account, VALID_SPARK_ADDRESS],
  );
  await dataSource.query(
    `INSERT INTO account_wallet (id, wallet_account_id, kind, blockchain) VALUES ($1, $2, 'address', 'BitcoinRegtest')`,
    [KEEPER_ADDRESS_WALLET, account],
  );
  await dataSource.query(
    `INSERT INTO account_wallet_address (wallet_id, wallet_account_id, blockchain, address, script_type)
     VALUES ($1, $2, 'BitcoinRegtest', $3, 'wpkh')`,
    [KEEPER_ADDRESS_WALLET, account, KEEPER_WATCHED_ADDRESS],
  );
  // The device account of a hardware wallet, not bound yet.
  await dataSource.query(
    `INSERT INTO account_wallet (id, wallet_account_id, kind, blockchain, descriptor, account_key)
     VALUES ($1, $2, 'xpub', 'BitcoinRegtest', $3, $4)`,
    [
      KEEPER_DEVICE_WALLET,
      account,
      `${CORE.descriptor}#${CORE.checksum}`,
      descriptorAccountKey(parseWalletDescriptor(CORE.descriptor, network, ['wpkh'])),
    ],
  );
  await storeContacts(dataSource, account);
  await storeReloads(dataSource, account);
  await storeAssetReloads(dataSource, account);
  await storeHistory(dataSource, account);
}

/** A reload of Bitcoin for `account` and for each of the 2,000 other accounts of storeContacts; `account`'s has ended. */
async function storeAssetReloads(dataSource: DataSource, account: string): Promise<void> {
  await dataSource.query(
    `INSERT INTO asset_reload (wallet_account_id, asset, part, currency, period, requested_at)
     SELECT a.id, 'BTC', 'price', 'chf', 'all', now() FROM (
       SELECT $1::uuid AS id UNION ALL SELECT md5('account' || n)::uuid FROM generate_series(1, 2000) n
     ) a`,
    [account],
  );
  await dataSource.query(
    `UPDATE asset_reload SET done_at = clock_timestamp(), result = 'unchanged' WHERE wallet_account_id = $1`,
    [account],
  );
  await dataSource.query('ANALYZE asset_reload');
}

/**
 * A reload of the contract state for `account` and for each of the 2,000 other accounts of storeContacts, every row with
 * a full window of ten accepted requests: half of the reloads have ended, that of `account` among them.
 */
async function storeReloads(dataSource: DataSource, account: string): Promise<void> {
  // The reloads of the balances are rows of the same form in a table of their own.
  for (const table of ['deuro_frankencoin_reload', 'balance_reload']) {
    await dataSource.query(
      `INSERT INTO ${table} (wallet_account_id, requested_at)
       SELECT $1::uuid, now() UNION ALL SELECT md5('account' || n)::uuid, now() FROM generate_series(1, 2000) n`,
      [account],
    );
    await dataSource.query(
      `UPDATE ${table} SET accepted_at = ARRAY(SELECT now() FROM generate_series(1, 10)),
         done_at = CASE WHEN wallet_account_id = $1 OR wallet_account_id < '80000000-0000-0000-0000-000000000000'
           THEN clock_timestamp() END`,
      [account],
    );
    await dataSource.query(`ANALYZE ${table}`);
  }
}

/** The row of the completed buy BUY, as the sync service matches it, or of its `n`-th copy, each 8 hours older. */
function historyRow(n: number): Record<string, unknown> {
  const { id, kind, state, time, legs, fiatLegs, chainTxIds, dfxReference, ...detail } = JSON.parse(
    JSON.stringify(BUY)
      .replaceAll(BUY.chainTxIds[0].txId, (n + 1).toString(16).padStart(64, '0'))
      .replaceAll('B1', `B${n + 1}`),
    (_, value) =>
      typeof value === 'string' && /^\d{4}-\d\d-\d\dT/.test(value)
        ? new Date(Date.parse(value) - n * 8 * 3_600_000).toISOString()
        : value,
  ) as typeof BUY;
  return { id, kind, state, time, entry: { id, kind, state, time, legs, fiatLegs, chainTxIds, dfxReference }, detail };
}

/**
 * A history of 1,000 completed buys for `account`, the first one with a known opaque id, 50 entries for each of the
 * 2,000 other accounts of storeContacts, and the stored prices the export reads: BTC and CHF in EUR, a current price
 * every 30 seconds for 60 days and a daily point for three years.
 */
async function storeHistory(dataSource: DataSource, account: string): Promise<void> {
  await dataSource.query(
    `INSERT INTO wallet_history_entry (wallet_account_id, id, kind, state, time, entry, detail)
     SELECT $1::uuid, r.* FROM jsonb_to_recordset($2::jsonb)
       AS r(id text, kind text, state text, time timestamptz, entry jsonb, detail jsonb)`,
    [account, JSON.stringify(Array.from({ length: 1000 }, (_, n) => historyRow(n)))],
  );
  // The history with the swaps of the wallet, which every reader takes while dfxSwap is on.
  await dataSource.query(
    `INSERT INTO wallet_history_swap_entry SELECT * FROM wallet_history_entry WHERE wallet_account_id = $1`,
    [account],
  );
  await dataSource.query(`INSERT INTO wallet_history_id (wallet_account_id, entry_key, id) VALUES ($1, $2, $3)`, [
    account,
    BUY.id,
    KEEPER_HISTORY_ID,
  ]);
  await dataSource.query(
    `INSERT INTO wallet_history_entry (wallet_account_id, id, kind, state, time, entry, detail)
     SELECT md5('account' || n)::uuid, e.id, e.kind, e.state, e.time, e.entry, e.detail
     FROM generate_series(1, 2000) n,
       (SELECT * FROM wallet_history_entry WHERE wallet_account_id = $1 ORDER BY time DESC LIMIT 50) e`,
    [account],
  );
  await dataSource.query(
    `INSERT INTO price_tick (asset, currency, time, price, synced_at)
     SELECT asset, 'eur', $1::timestamptz - n * interval '30 seconds', price, now()
     FROM (VALUES ('btc', 77000), ('chf', 1.07)) AS p(asset, price), generate_series(0, 172799) n`,
    [BUY.times.completed],
  );
  await dataSource.query(
    `INSERT INTO price_point (asset, currency, resolution, time, price, synced_at)
     SELECT asset, 'eur', 'all', $1::timestamptz - n * interval '1 day', price, now()
     FROM (VALUES ('btc', 77000), ('chf', 1.07)) AS p(asset, price), generate_series(0, 1094) n`,
    [BUY.times.completed],
  );
  await dataSource.query('ANALYZE wallet_history_entry, wallet_history_id, price_tick, price_point');
}

/** The PSBT signed with the keeper's key, final, as the hex of its transaction. */
function signedByKeeper(psbt: string): string {
  const tx = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(psbt, 'base64')));
  tx.sign(privateKey(KEEPER_PAY_KEY));
  tx.finalize();
  return Buffer.from(tx.extract()).toString('hex');
}

/**
 * Stores the keeper's OpenCryptoPay payments as the sync service leaves them, each of a link of its own, with the
 * keeper's paying address and outputs; the last payment was handed to the provider two hours ago, without an answer.
 */
async function storeOpenCryptoPayPayments(dataSource: DataSource, account: string): Promise<void> {
  const expiresAt = new Date(Date.now() + 60 * 60_000).toISOString();
  const { address, amountSats } = activation({ address: p2wpkh(4, REGTEST_PARAMS) });
  for (const id of [KEEPER_OFFERED_PAYMENT, KEEPER_READY_PAYMENT, KEEPER_LOST_PAYMENT]) {
    await dataSource.query(
      `INSERT INTO open_crypto_pay_payment (id, wallet_account_id, link, offer_status, offer, resolved_at)
       VALUES ($1, $2, $3, 'offered', $4, now())`,
      [
        id,
        account,
        `http://localhost:3999/v1/lnurlp/pl_${id.slice(-4)}`,
        JSON.stringify(offer({ paymentId: `plp_${id.slice(-4)}`, expiresAt })),
      ],
    );
  }
  await dataSource.query(
    `UPDATE open_crypto_pay_payment SET selected_method = 'Bitcoin:BTC', selected_at = now(),
       activation_method = 'Bitcoin:BTC', activated_at = now(), activation = $2 WHERE id = ANY($1::uuid[])`,
    [[KEEPER_READY_PAYMENT, KEEPER_LOST_PAYMENT], JSON.stringify(activation({ address, expiresAt }))],
  );
  await dataSource.query(
    `INSERT INTO btc_watched_address (blockchain, address, wallet_account_id, status, synced_at, synced_tip_height)
     VALUES ('BitcoinRegtest', $1, $2, 'synced', now(), 200)`,
    [KEEPER_PAY_ADDRESS, account],
  );
  await dataSource.query(
    `INSERT INTO btc_address_request (blockchain, wallet_account_id, address, first_requested_at)
     VALUES ('BitcoinRegtest', $1, $2, now() - interval '1 hour')`,
    [account, KEEPER_PAY_ADDRESS],
  );
  const network = bitcoinNetwork('BitcoinRegtest') as NonNullable<ReturnType<typeof bitcoinNetwork>>;
  const script = (address: string) => decodeWalletAddress(network, address).script;
  for (const { txid, vout, value } of KEEPER_PAY_COINS) {
    const raw = PREVIOUS_TRANSACTIONS.get(txid) as string;
    await dataSource.query(
      `INSERT INTO btc_transaction (blockchain, txid, raw_hex, block_height, vsize, status, synced_at)
       VALUES ('BitcoinRegtest', $1, $2, 100, $3, 'confirmed', now())`,
      [txid, raw, raw.length / 2],
    );
    await dataSource.query(
      `INSERT INTO btc_utxo (blockchain, txid, vout, address, value, script, block_height, synced_at)
       VALUES ('BitcoinRegtest', $1, $2, $3, $4, $5, 100, now())`,
      [txid, vout, KEEPER_PAY_ADDRESS, value, Buffer.from(script(KEEPER_PAY_ADDRESS)).toString('hex')],
    );
  }
  const coin = KEEPER_PAY_COINS[1];
  const lost = buildUnsignedPayment(
    [
      {
        txid: coin.txid,
        vout: coin.vout,
        value: coin.value,
        script: script(KEEPER_PAY_ADDRESS),
        previousTransaction: Buffer.from(PREVIOUS_TRANSACTIONS.get(coin.txid) as string, 'hex'),
      },
    ],
    [
      { value: amountSats, script: script(address) },
      { value: coin.value - amountSats - 300, script: script(KEEPER_PAY_ADDRESS) },
    ],
    RBF_SEQUENCE,
  );
  await dataSource.query(
    `INSERT INTO btc_outgoing_transaction (blockchain, txid, wallet_account_id, raw_hex, inputs, amount, fee, destination,
       attempts, open_crypto_pay_id, handover_until, handover_sent_at, created_at)
     VALUES ('BitcoinRegtest', $1, $2, $3, $4, $5, 300, $6, 1, $7, now() - interval '1 hour', now() - interval '2 hours',
       now() - interval '2 hours')`,
    [
      lost.txid,
      account,
      signedByKeeper(lost.psbt),
      JSON.stringify([{ txid: coin.txid, vout: coin.vout, value: coin.value, address: KEEPER_PAY_ADDRESS }]),
      amountSats,
      address,
      KEEPER_LOST_PAYMENT,
    ],
  );
}

/**
 * The contact book of `account` with 495 contacts of ten addresses each, near its cap of 500, and 2,000 other accounts
 * with ten contacts of three addresses each. The stored addresses are never read as addresses, so any text does
 * (storedContactVersion computes the version of one of KEEPER_CONTACTS from the same texts).
 */
async function storeContacts(dataSource: DataSource, account: string): Promise<void> {
  await dataSource.query(
    `INSERT INTO wallet_account (id) SELECT md5('account' || n)::uuid FROM generate_series(1, 2000) n`,
  );
  await dataSource.query(
    `INSERT INTO wallet_contact (wallet_account_id, id, name)
     SELECT $1::uuid, md5('contact' || c)::uuid, 'Contact ' || c FROM generate_series(1, 490) c
     UNION ALL SELECT $1::uuid, id, 'Contact' FROM unnest($2::uuid[]) id
     UNION ALL SELECT md5('account' || n)::uuid, md5('contact' || c)::uuid, 'Contact ' || c
     FROM generate_series(1, 2000) n, generate_series(1, 10) c`,
    [account, KEEPER_CONTACTS],
  );
  await dataSource.query(
    `INSERT INTO wallet_contact_address (wallet_account_id, contact_id, position, id, kind, family, network, address)
     SELECT c.wallet_account_id, c.id, p, gen_random_uuid(), 'bitcoinAddress', 'bitcoin', 'Bitcoin',
       'bc1q' || md5(c.id::text || p)
     FROM wallet_contact c, generate_series(0, CASE WHEN c.wallet_account_id = $1 THEN 9 ELSE 2 END) p`,
    [account],
  );
  await dataSource.query('ANALYZE wallet_contact, wallet_contact_address');
}

/** The wallet's row of RECEIPT_TXID: RECEIVE (requested by the test account and synced since) received in it. */
async function storeReceiptTransaction(dataSource: DataSource): Promise<void> {
  await dataSource.query(
    `INSERT INTO btc_address_transaction (blockchain, address, txid, received, sent, block_height)
     VALUES ('BitcoinRegtest', $1, $2, 100000, 0, 100)`,
    [RECEIVE, RECEIPT_TXID],
  );
}

describe('the route list of the endpoint test', () => {
  it('names an @All() route ALL, so it needs a case like every other route', () => {
    const layers = [
      { route: { path: '/v1/wallet/any', methods: { _all: true } } },
      { route: { path: '/v1/wallet/health', methods: { get: true } } },
      { name: 'jsonParser' },
    ];
    const app = { getHttpAdapter: () => ({ getInstance: () => ({ _router: { stack: layers } }) }) };
    expect(registeredRoutes(app as unknown as INestApplication)).toEqual([
      'ALL /v1/wallet/any',
      'GET /v1/wallet/health',
    ]);
  });
});
