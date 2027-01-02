import * as btc from '@scure/btc-signer';
import { BitcoinNetwork, REGTEST_PARAMS, bitcoinNetwork, decodeWalletAddress } from '../src/bitcoin/bitcoin-network';
import { FINAL_SEQUENCE, serializeWithoutWitness, txidFromSerialization } from '../src/bitcoin/psbt-builder';
import { BitcoinPrepareRequestDto } from '../src/bitcoin/bitcoin-prepare.dto';
import { p2wpkh, privateKey, txid } from './bitcoin-fixtures';

export const REGTEST_URL = 'http://regtest-esplora.example:3000';
export const ACCOUNT = '00000000-0000-4000-8000-000000000001';
export const OTHER_ACCOUNT = '00000000-0000-4000-8000-000000000002';

export const RECEIVE = p2wpkh(1, REGTEST_PARAMS);
export const CHANGE = p2wpkh(2, REGTEST_PARAMS);
export const DESTINATION = p2wpkh(3, REGTEST_PARAMS);
export const FOREIGN = p2wpkh(9, REGTEST_PARAMS);

const confirmedAt = (height: number) => ({ confirmed: true, block_height: height, block_time: 1_700_000_000 });

/** Previous transactions by txid (hex), as the sync service stores them for the PSBT's `nonWitnessUtxo`. */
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
  const keys: Record<string, Uint8Array> = {
    [RECEIVE]: privateKey(1),
    [CHANGE]: privateKey(2),
    [DESTINATION]: privateKey(3),
  };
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
