// Spike measurement (docs/spark-spike.md, sections 4 and 6.1): a Spark transfer and its claim over delayed signer
// proxies, with the send signed as a client-signed package.
//
//   npm i @breeztech/breez-sdk-spark@0.28.3 bip39   # the sync service's pin
//   node transfer-probe.mjs address A      # prints the regtest Spark address of wallet A (creates it on first use)
//   node transfer-probe.mjs address B
//   # a person funds A's address with the Lightspark regtest faucet (it refuses automated use): at least 1000 sats,
//   # the amount the run sends
//   DELAY_MS=2000 node transfer-probe.mjs run   # in the same directory; waits up to about five minutes for the funding
// With SDK 0.28.3 an unfunded run ends with "insufficient funds" after that wait; the transfer itself is not measured
// yet (docs/spark-spike.md, sections 7 and 8).
// Regtest only; the two mnemonics are written next to the script (play money) and must never be used elsewhere.
import { createRequire } from 'module';
import fs from 'fs';
import bip39 from 'bip39';

const sdk = createRequire(import.meta.url)('@breeztech/breez-sdk-spark/nodejs');
const DELAY = Number(process.env.DELAY_MS || 0);

const SPARK_METHODS = [
  'getIdentityPublicKey', 'getPublicKeyForLeaf', 'getStaticDepositPublicKey', 'signAuthenticationChallenge',
  'signMessage', 'signLeafRefundSpend', 'signFrost', 'prepareTransfer', 'prepareClaim', 'prepareLightningReceive',
  'prepareStaticDeposit', 'startStaticDepositRefund', 'signStaticDepositRefund', 'startWatchtowerExitRecovery',
  'signWatchtowerExitRecovery', 'signSparkInvoice', 'prepareTokenTransaction', 'prepareStaticDepositClaim',
];
const BREEZ_METHODS = [
  'derivePublicKey', 'signEcdsa', 'signEcdsaRecoverable', 'encryptEcies', 'decryptEcies', 'signHashSchnorr', 'hmacSha256',
];

const encode = (value) =>
  JSON.stringify(value, (_key, x) =>
    typeof x === 'bigint' ? { $big: x.toString() } : x instanceof Uint8Array ? { $u8: Buffer.from(x).toString('hex') } : x,
  );
const decode = (text) =>
  text === undefined
    ? undefined
    : JSON.parse(text, (_key, x) =>
        x && x.$big !== undefined ? BigInt(x.$big) : x && x.$u8 !== undefined ? new Uint8Array(Buffer.from(x.$u8, 'hex')) : x,
      );
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const calls = [];
function proxy(who, name, handle, methods) {
  const signer = { isRemote: () => true };
  for (const method of methods) {
    signer[method] = async (...args) => {
      const started = Date.now();
      const request = decode(encode(args));
      await sleep(DELAY);
      const answer = decode(encode(await handle[method](...request)));
      calls.push({ who, call: `${name}.${method}`, ms: Date.now() - started });
      return answer;
    };
  }
  return signer;
}

function mnemonic(who) {
  const file = new URL(`./regtest-mnemonic-${who}.txt`, import.meta.url);
  if (!fs.existsSync(file)) fs.writeFileSync(file, bip39.generateMnemonic());
  return fs.readFileSync(file, 'utf8').trim();
}

async function open(who, delayed = true) {
  const signers = sdk.defaultExternalSigners(mnemonic(who), null, 'regtest', 0);
  const breez = delayed ? proxy(who, 'breez', signers.breezSigner, BREEZ_METHODS) : signers.breezSigner;
  const spark = delayed ? proxy(who, 'spark', signers.sparkSigner, SPARK_METHODS) : signers.sparkSigner;
  const wallet = await sdk.connectWithSigner(sdk.defaultServerConfig('regtest'), breez, spark, `./probe-${who}-${DELAY}`);
  return { wallet, signers };
}

async function claimUntilFunded(wallet) {
  for (let attempt = 0; attempt < 40; attempt++) {
    await wallet.syncWallet({});
    const balance = BigInt((await wallet.getInfo({ ensureSynced: false })).balanceSats);
    if (balance > 0n) return balance;
    await sleep(3000);
  }
  return 0n;
}

if (process.argv[2] === 'address') {
  const { wallet } = await open(process.argv[3], false);
  const { paymentRequest } = await wallet.receivePayment({ paymentMethod: { type: 'sparkAddress' } });
  console.log(paymentRequest);
  await wallet.disconnect();
  process.exit(0);
}

const result = { delayMs: DELAY };
try {
  const b = await open('B', false);
  const addressB = (await b.wallet.receivePayment({ paymentMethod: { type: 'sparkAddress' } })).paymentRequest;
  await b.wallet.disconnect();

  let started = Date.now();
  const a = await open('A');
  result.aBalance = String(await claimUntilFunded(a.wallet));
  result.aOpenAndClaimMs = Date.now() - started;

  started = Date.now();
  const prepareResponse = await a.wallet.prepareSendPayment({
    paymentRequest: { type: 'input', input: addressB },
    amount: 1000n,
  });
  const unsigned = await a.wallet.buildUnsignedTransferPackage({ prepareResponse });
  result.buildMs = Date.now() - started;
  result.package = {
    type: unsigned.type,
    amountSat: unsigned.amountSat,
    feeSat: unsigned.feeSat,
    target: unsigned.target,
    receiverPublicKey: Buffer.from(unsigned.prepareTransfer.receiverPublicKey).toString('hex'),
    leaves: unsigned.prepareTransfer.leaves.length,
  };

  // The device reads the package row, signs it locally and writes the answer row.
  const row = decode(encode(unsigned));
  await sleep(DELAY);
  const signed = decode(encode(await a.signers.sparkSigner.prepareTransfer(row.prepareTransfer)));

  const before = calls.length;
  started = Date.now();
  const published = await a.wallet.publishSignedTransferPackage({
    signedPackage: { unsigned, signature: { type: 'transfer', signed } },
  });
  result.publishMs = Date.now() - started;
  result.published = published.type;
  result.liveSignerCallsDuringPublish = calls.slice(before).map((entry) => entry.call);
  await a.wallet.disconnect();

  started = Date.now();
  const bAgain = await open('B');
  result.bBalance = String(await claimUntilFunded(bAgain.wallet));
  result.bOpenAndClaimMs = Date.now() - started;
  await bAgain.wallet.disconnect();
  result.ok = true;
} catch (error) {
  result.ok = false;
  result.error = String((error && error.message) || error).slice(0, 300);
}
result.calls = calls;
console.log(JSON.stringify(result));
process.exit(0);
