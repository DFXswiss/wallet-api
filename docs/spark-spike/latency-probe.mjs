// Spike measurement (docs/spark-spike.md, section 4): Breez SDK Spark with signer proxies on regtest.
//
// Every signer call travels as JSON, as it would through a database row, and waits DELAY_MS before the real
// signer answers (the device round trip). Usage:
//   npm i @breeztech/breez-sdk-spark@0.27.2 bip39
//   DELAY_MS=2000 [SERVER=1] node latency-probe.mjs
// Regtest only, a fresh random wallet per run, no API key.
import { createRequire } from 'module';
import bip39 from 'bip39';

const sdk = createRequire(import.meta.url)('@breeztech/breez-sdk-spark/nodejs');
const DELAY = Number(process.env.DELAY_MS || 0);
const SERVER = Boolean(process.env.SERVER);

const SPARK_METHODS = [
  'getIdentityPublicKey',
  'getPublicKeyForLeaf',
  'getStaticDepositPublicKey',
  'signAuthenticationChallenge',
  'signMessage',
  'signLeafRefundSpend',
  'signFrost',
  'prepareTransfer',
  'prepareClaim',
  'prepareLightningReceive',
  'prepareStaticDeposit',
  'startStaticDepositRefund',
  'signStaticDepositRefund',
  'startWatchtowerExitRecovery',
  'signWatchtowerExitRecovery',
  'signSparkInvoice',
  'prepareTokenTransaction',
  'prepareStaticDepositClaim',
];
const BREEZ_METHODS = [
  'derivePublicKey',
  'signEcdsa',
  'signEcdsaRecoverable',
  'encryptEcies',
  'decryptEcies',
  'signHashSchnorr',
  'hmacSha256',
];

const encode = (value) =>
  JSON.stringify(value, (_key, x) =>
    typeof x === 'bigint'
      ? { $big: x.toString() }
      : x instanceof Uint8Array
        ? { $u8: Buffer.from(x).toString('hex') }
        : x,
  );
const decode = (text) =>
  text === undefined
    ? undefined
    : JSON.parse(text, (_key, x) =>
        x && x.$big !== undefined
          ? BigInt(x.$big)
          : x && x.$u8 !== undefined
            ? new Uint8Array(Buffer.from(x.$u8, 'hex'))
            : x,
      );
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const calls = [];
function proxy(name, handle, methods) {
  const signer = { isRemote: () => true };
  for (const method of methods) {
    signer[method] = async (...args) => {
      const started = Date.now();
      const request = decode(encode(args));
      await sleep(DELAY);
      const answer = decode(encode(await handle[method](...request)));
      calls.push({
        call: `${name}.${method}`,
        ms: Date.now() - started,
        path: name === 'breez' ? args[args.length - 1] : undefined,
      });
      return answer;
    };
  }
  return signer;
}

const signers = sdk.defaultExternalSigners(bip39.generateMnemonic(), null, 'regtest', 0);
const config = SERVER ? sdk.defaultServerConfig('regtest') : sdk.defaultConfig('regtest');
const result = { delayMs: DELAY, config: SERVER ? 'defaultServerConfig' : 'defaultConfig' };
try {
  let started = Date.now();
  const wallet = await sdk.connectWithSigner(
    config,
    proxy('breez', signers.breezSigner, BREEZ_METHODS),
    proxy('spark', signers.sparkSigner, SPARK_METHODS),
    `./probe-data-${Date.now()}`,
  );
  if (SERVER) await wallet.syncWallet({});
  await wallet.getInfo({ ensureSynced: !SERVER });
  result.connectAndSyncMs = Date.now() - started;
  started = Date.now();
  await wallet.receivePayment({ paymentMethod: { type: 'bolt11Invoice', description: 'probe', amountSats: 1000 } });
  result.bolt11ReceiveMs = Date.now() - started;
  await wallet.disconnect();
  result.ok = true;
} catch (error) {
  result.ok = false;
  result.error = String((error && error.message) || error).slice(0, 300);
}
result.calls = calls;
console.log(JSON.stringify(result));
process.exit(0);
