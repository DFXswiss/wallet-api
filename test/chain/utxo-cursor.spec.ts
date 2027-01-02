import { decodeUtxoCursor, encodeUtxoCursor } from '../../src/bitcoin/chain/utxo-cursor';

const PLACE = { value: 2_100_000_000_000_000, txid: 'a0'.repeat(32), vout: 2_147_483_647 };
const cursor = (place: unknown) => Buffer.from(JSON.stringify(place)).toString('base64url');

describe('the cursor of the unspent outputs', () => {
  it('names the place it was made of', () => {
    expect(decodeUtxoCursor(encodeUtxoCursor(PLACE))).toEqual(PLACE);
    expect(decodeUtxoCursor(encodeUtxoCursor({ ...PLACE, value: 0, vout: 0 }))).toEqual({
      ...PLACE,
      value: 0,
      vout: 0,
    });
  });

  const { value: v, txid: t, vout: o } = PLACE;
  it.each<[string, unknown]>([
    ['no text', 5],
    ['no JSON', 'x'],
    ['null', cursor(null)],
    ['an empty object', cursor({})],
    ['a value as text', cursor({ v: '5', t, o })],
    ['a value below 0', cursor({ v: -1, t, o })],
    ['a value no number holds exactly', cursor({ v: 2 ** 53, t, o })],
    ['a txid that is no text', cursor({ v, t: 5, o })],
    ['a txid of another length', cursor({ v, t: 'a0', o })],
    ['a txid in capitals', cursor({ v, t: t.toUpperCase(), o })],
    ['an output as text', cursor({ v, t, o: '0' })],
    ['an output below 0', cursor({ v, t, o: -1 })],
    ['an output above the column', cursor({ v, t, o: o + 1 })],
  ])('is none of %s', (_case, text) => {
    expect(decodeUtxoCursor(text)).toBeUndefined();
  });
});
