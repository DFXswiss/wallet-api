// Spike measurement (docs/spark-spike.md, section 7): what the Breez SDK Spark does for an LNURL server during
// connect and syncWallet, in server mode on regtest.
//
// Counts every signer call, records the text of every signMessage and every host the process connects to, per phase.
//   npm i @breeztech/breez-sdk-spark@0.28.3 bip39
//   node lnurl-probe.mjs                         # the regtest preset as it is (no LNURL domain)
//   NO_DOMAIN=1 node lnurl-probe.mjs             # lnurlDomain set to undefined, as the sync service builds the SDK
//   LNURL_DOMAIN=<domain> node lnurl-probe.mjs   # the preset with an LNURL domain, as the mainnet preset has one
// Regtest only, a fresh random wallet per run, no API key. With LNURL_DOMAIN every sync sends one signed read for the
// fresh identity to that server.
import { createRequire } from 'module';
import net from 'net';
import bip39 from 'bip39';

const sdk = createRequire(import.meta.url)('@breeztech/breez-sdk-spark/nodejs');

const SPARK_METHODS = [
  'getIdentityPublicKey', 'getPublicKeyForLeaf', 'getStaticDepositPublicKey', 'signAuthenticationChallenge',
  'signMessage', 'signLeafRefundSpend', 'signFrost', 'prepareTransfer', 'prepareClaim', 'prepareLightningReceive',
  'prepareStaticDeposit', 'startStaticDepositRefund', 'signStaticDepositRefund', 'startWatchtowerExitRecovery',
  'signWatchtowerExitRecovery', 'signSparkInvoice', 'prepareTokenTransaction', 'prepareStaticDepositClaim',
];
const BREEZ_METHODS = [
  'derivePublicKey', 'signEcdsa', 'signEcdsaRecoverable', 'encryptEcies', 'decryptEcies', 'signHashSchnorr', 'hmacSha256',
];

let phase = 'connect';
const calls = {};
const signMessages = [];
const hosts = {};
const injectedClientCalls = [];
const count = (table, key) => {
  table[phase] ??= {};
  table[phase][key] = (table[phase][key] || 0) + 1;
};
const withoutIdentity = (text) => text.replace(/[0-9a-f]{60,}/g, '<identity>');

// Every TCP connection of the process (fetch included) goes through this method.
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0];
  count(hosts, typeof options === 'object' ? `${options.host ?? options.path}:${options.port ?? ''}` : String(options));
  return connect.apply(this, args);
};

function counted(name, handle, methods) {
  const signer = { isRemote: () => true, supportsAdaptorV2: () => false };
  for (const method of methods) {
    signer[method] = async (...args) => {
      count(calls, `${name}.${method}`);
      if (method === 'signMessage') {
        signMessages.push({ phase, text: withoutIdentity(Buffer.from(args[0]).toString('utf8')) });
      }
      return handle[method](...args);
    };
  }
  return signer;
}

const refused = (what) => async (url) => {
  injectedClientCalls.push({ phase, what, url: url === undefined ? undefined : withoutIdentity(String(url)) });
  throw new Error('refused');
};

const signers = sdk.defaultExternalSigners(bip39.generateMnemonic(), null, 'regtest', 0);
const config = sdk.defaultServerConfig('regtest');
const result = {
  presetLnurlDomain: { mainnet: sdk.defaultServerConfig('mainnet').lnurlDomain ?? null, regtest: config.lnurlDomain ?? null },
};
if (process.env.LNURL_DOMAIN) config.lnurlDomain = process.env.LNURL_DOMAIN;
if (process.env.NO_DOMAIN) config.lnurlDomain = undefined;
result.lnurlDomain = config.lnurlDomain ?? null;
config.useDefaultExternalInputParsers = false;
config.externalInputParsers = [];

// As the sync service builds it: its own chain service, and a fiat service and an LNURL client that refuse.
const chain = {
  tipHeight: async () => 100,
  recommendedFees: async () => ({ fastestFee: 5, halfHourFee: 4, hourFee: 3, economyFee: 2, minimumFee: 1 }),
};
for (const method of [
  'getAddressUtxos', 'getAddressTxos', 'getTransactionStatus', 'getTransactionHex', 'getOutspend', 'broadcastTransaction',
]) {
  chain[method] = refused(`chain.${method}`);
}
try {
  const builder = await sdk.SdkBuilder.newWithSigner(
    config,
    counted('breez', signers.breezSigner, BREEZ_METHODS),
    counted('spark', signers.sparkSigner, SPARK_METHODS),
  )
    .withChainService(chain)
    .withFiatService({ fetchFiatCurrencies: refused('fiat.currencies'), fetchFiatRates: refused('fiat.rates') })
    .withLnurlClient({ getRequest: refused('lnurl.get'), postRequest: refused('lnurl.post'), deleteRequest: refused('lnurl.delete') })
    .withDefaultStorage(`./lnurl-probe-data-${Date.now()}`);
  const wallet = await builder.build();
  await wallet.getInfo({ ensureSynced: false });
  for (const sync of ['sync1', 'sync2']) {
    phase = sync;
    await wallet.syncWallet({});
  }
  phase = 'disconnect';
  await wallet.disconnect();
  result.ok = true;
} catch (error) {
  result.ok = false;
  result.error = String((error && error.message) || error).slice(0, 300);
}
console.log(JSON.stringify({ ...result, calls, signMessages, hosts, injectedClientCalls }, null, 1));
process.exit(0);
