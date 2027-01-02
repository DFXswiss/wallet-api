import type { UtxoKey } from './chain.store';

const TXID = /^[0-9a-f]{64}$/;
/** The largest value of the column `btc_utxo.vout`. */
const MAX_VOUT = 2_147_483_647;

/** The opaque cursor of the next page of unspent outputs: the place of the last output of a page, base64url JSON. */
export function encodeUtxoCursor({ value, txid, vout }: UtxoKey): string {
  return Buffer.from(JSON.stringify({ v: value, t: txid, o: vout })).toString('base64url');
}

/** The place a cursor names, or undefined for anything {@link encodeUtxoCursor} does not answer. */
export function decodeUtxoCursor(cursor: unknown): UtxoKey | undefined {
  if (typeof cursor !== 'string') {
    return undefined;
  }
  let place: { v?: unknown; t?: unknown; o?: unknown } | null;
  try {
    place = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    return undefined;
  }
  const { v: value, t: txid, o: vout } = place ?? {};
  const valid =
    Number.isSafeInteger(value) &&
    (value as number) >= 0 &&
    typeof txid === 'string' &&
    TXID.test(txid) &&
    Number.isInteger(vout) &&
    (vout as number) >= 0 &&
    (vout as number) <= MAX_VOUT;
  return valid ? { value: value as number, txid: txid as string, vout: vout as number } : undefined;
}
