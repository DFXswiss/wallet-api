import * as btc from '@scure/btc-signer';
import { BitcoinNetwork, REGTEST_PARAMS, bitcoinNetwork, decodeWalletAddress } from '../src/bitcoin/bitcoin-network';
import { FINAL_SEQUENCE, serializeWithoutWitness, txidFromSerialization } from '../src/bitcoin/psbt-builder';
import { BitcoinPrepareRequestDto } from '../src/bitcoin/bitcoin-prepare.dto';
import { BitcoinService } from '../src/bitcoin/bitcoin.service';
import { OutboundRequest } from '../src/outbound/http-transport';
import { ProxyService } from '../src/proxy/proxy.service';
import { isolatedConfig, p2wpkh, privateKey, txid } from './bitcoin-fixtures';
import { allFamiliesOn } from './wallet-families.fixtures';

export const REGTEST_URL = 'http://regtest-esplora.example:3000';
export const ACCOUNT = '00000000-0000-4000-8000-000000000001';
export const OTHER_ACCOUNT = '00000000-0000-4000-8000-000000000002';

export const RECEIVE = p2wpkh(1, REGTEST_PARAMS);
export const CHANGE = p2wpkh(2, REGTEST_PARAMS);
export const DESTINATION = p2wpkh(3, REGTEST_PARAMS);
export const FOREIGN = p2wpkh(9, REGTEST_PARAMS);

export const confirmedAt = (height: number) => ({ confirmed: true, block_height: height, block_time: 1_700_000_000 });

export type Setup = {
  environment?: string;
  routes?: Record<string, unknown>;
};

/**
 * A BitcoinService (account and fees, still from Esplora until step 3) with a fake Esplora transport. The
 * configuration comes only from the values below (never from process.env), so the test runner's environment cannot
 * change the result. Sending has its own fixtures: test/send/send.fixtures.ts.
 */
export function setup(options: Setup = {}) {
  const routes: Record<string, unknown> = { 'fee-estimates': {}, 'blocks/tip/height': 105, ...options.routes };
  const transport = {
    request: jest.fn(async (request: OutboundRequest) => {
      const path = new URL(request.url).pathname.slice(1);
      const previous = /^tx\/([0-9a-f]{64})\/hex$/.exec(path);
      if (previous && !Object.hasOwn(routes, path) && PREVIOUS_TRANSACTIONS.has(previous[1])) {
        const hex = PREVIOUS_TRANSACTIONS.get(previous[1]) as string;
        return { status: 200, headers: { 'content-type': 'text/plain' }, body: Buffer.from(hex) };
      }
      if (!Object.hasOwn(routes, path)) {
        return { status: 404, headers: {}, body: Buffer.from('not found') };
      }
      if (typeof routes[path] === 'string') {
        return { status: 200, headers: { 'content-type': 'text/plain' }, body: Buffer.from(routes[path] as string) };
      }
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify(routes[path])),
      };
    }),
  };
  const config = isolatedConfig({
    ENVIRONMENT: options.environment ?? 'stg',
    ESPLORA_REGTEST_URL: REGTEST_URL,
    ESPLORA_BASE_URLS: JSON.stringify({
      Bitcoin: 'https://esplora.example.com',
      BitcoinTestnet4: 'https://testnet4-esplora.example.com',
    }),
  });
  const proxy = new ProxyService(config, transport as any, allFamiliesOn());
  const service = new BitcoinService(config, proxy);
  return { service, transport, routes };
}

export function utxoRoute(value: number, byte: string, confirmed = true, vout = 0) {
  return { txid: txid(byte), vout, value, status: confirmed ? confirmedAt(100) : { confirmed: false } };
}

/** Previous transactions by txid (hex), answered by the fake Esplora of {@link setup} at `tx/:txid/hex`. */
export const PREVIOUS_TRANSACTIONS = new Map<string, string>();

/**
 * A real legacy transaction whose output `vout` pays `value` to `address` (outputs before it pay 1,000 sats to
 * {@link FOREIGN}). Its input spends the made-up outpoint `txid(byte):0`, so each `byte` gives another txid.
 */
export function previousTransaction(value: number, byte: string, address: string, vout = 0): Buffer {
  const network = bitcoinNetwork('BitcoinRegtest') as BitcoinNetwork;
  const script = (target: string) => decodeWalletAddress(network, target).script;
  const outputs = [
    ...Array.from({ length: vout }, () => ({ value: 1_000, script: script(FOREIGN) })),
    { value, script: script(address) },
  ];
  return serializeWithoutWitness([{ txid: txid(byte), vout: 0 }], outputs, FINAL_SEQUENCE);
}

/**
 * An Esplora UTXO of `address` with a real txid: the previous transaction is registered in
 * {@link PREVIOUS_TRANSACTIONS}, so prepare can put it into the PSBT.
 */
export function spendableUtxo(value: number, byte: string, address = RECEIVE, confirmed = true, vout = 0) {
  const raw = previousTransaction(value, byte, address, vout);
  const id = txidFromSerialization(raw);
  PREVIOUS_TRANSACTIONS.set(id, raw.toString('hex'));
  return { txid: id, vout, value, status: confirmed ? confirmedAt(100) : { confirmed: false } };
}

/** The txid of the 100,000-sat UTXO of {@link RECEIVE} in {@link fundedRoutes}. */
export const FUNDED_TXID = spendableUtxo(100_000, 'a').txid;

export function fundedRoutes(extra: Record<string, unknown> = {}) {
  return {
    [`address/${RECEIVE}/utxo`]: [spendableUtxo(100_000, 'a')],
    [`address/${CHANGE}/utxo`]: [],
    ...extra,
  };
}

export function prepareDto(overrides: Partial<BitcoinPrepareRequestDto> = {}): BitcoinPrepareRequestDto {
  return {
    addresses: [RECEIVE, CHANGE],
    changeAddress: CHANGE,
    destination: DESTINATION,
    amount: '40000',
    feeRateSatPerVb: 2,
    ...overrides,
  };
}

/** What the device does: sign each input with the key of the address the response names. */
export function deviceSign(psbt: string, inputAddresses: string[], finalize = true): btc.Transaction {
  const keys: Record<string, Uint8Array> = { [RECEIVE]: privateKey(1), [CHANGE]: privateKey(2) };
  const tx = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(psbt, 'base64')));
  inputAddresses.forEach((address, index) => tx.signIdx(keys[address], index));
  if (finalize) {
    tx.finalize();
  }
  return tx;
}

export function signedHex(prepared: { psbt: string; inputs: { address: string }[] }): string {
  const tx = deviceSign(
    prepared.psbt,
    prepared.inputs.map((input) => input.address),
  );
  return Buffer.from(tx.extract()).toString('hex');
}
