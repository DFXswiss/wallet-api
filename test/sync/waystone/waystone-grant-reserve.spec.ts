import { inspect } from 'node:util';
import * as btc from '@scure/btc-signer';
import {
  GRANT_AMOUNT_SATS,
  GRANT_FEE_SATS,
  GRANT_RESERVE_KEY_VARIABLE,
  GrantReserve,
  ReserveKeyInvalid,
} from '../../../src/sync/waystone/waystone-grant-reserve';
import { liveOutput } from '../../../src/waystone/live/live-keys';
import { fromHex, toHex } from '../../../src/waystone/p2mr';

// A test scalar only, never an operator key.
const KEY = '05'.repeat(32);
const RECIPIENT = toHex(liveOutput('secp521r1', fromHex(`01${'23'.repeat(65)}`)).scriptPubKey);

describe('the operator reserve of the welcome grant (WAYSTONE_GRANT_RESERVE_KEY)', () => {
  it('derives the native P2WPKH address of the regtest chain from the compressed public key, no seed', () => {
    const reserve = GrantReserve.fromHex(`  ${KEY}\n`);
    expect(reserve.address).toMatch(/^bcrt1q[0-9a-z]{38}$/);
    expect(reserve.scriptPubKey).toMatch(/^0014[0-9a-f]{40}$/);
    expect(GrantReserve.fromHex(KEY).address).toBe(reserve.address);
    expect(GrantReserve.fromHex('06'.repeat(32)).address).not.toBe(reserve.address);
  });

  it('prints, logs and serializes only its address, never the key', () => {
    const reserve = GrantReserve.fromHex(KEY);
    for (const text of [String(reserve), JSON.stringify(reserve), inspect(reserve), `${reserve}`]) {
      expect(text).toContain(reserve.address);
      expect(text).not.toContain(KEY);
    }
    expect(JSON.parse(JSON.stringify({ reserve }))).toEqual({ reserve: { address: reserve.address } });
    expect(Object.keys(reserve)).toEqual(['address', 'scriptPubKey']);
  });

  it.each([
    ['upper-case hex', 'AB'.repeat(32), 'must be 64 lower-case hex digits'],
    ['a short value', 'ab'.repeat(31), 'must be 64 lower-case hex digits'],
    ['zero', '00'.repeat(32), 'is not a secp256k1 private key'],
    [
      'the curve order',
      'fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141',
      'is not a secp256k1 private key',
    ],
  ])('refuses %s and names only the variable', (_case, value, reason) => {
    let error: unknown;
    try {
      GrantReserve.fromHex(value);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ReserveKeyInvalid);
    expect((error as Error).message).toBe(`${GRANT_RESERVE_KEY_VARIABLE} ${reason}`);
    expect((error as Error).message).not.toContain(value);
  });

  it('signs exactly 10000 sats to the recipient, the fee and the change to the reserve, with a valid signature', () => {
    const reserve = GrantReserve.fromHex(KEY);
    const signed = reserve.sign([{ txid: 'aa'.repeat(32), vout: 1, amountSats: 100_000 }], RECIPIENT);
    const tx = btc.Transaction.fromRaw(fromHex(signed.hex), { allowUnknownOutputs: true });
    expect(tx.id).toBe(signed.txid);
    expect([signed.feeSats, signed.changeSats]).toEqual([GRANT_FEE_SATS, 100_000 - GRANT_AMOUNT_SATS - GRANT_FEE_SATS]);
    expect(tx.getOutput(0)).toMatchObject({ amount: BigInt(GRANT_AMOUNT_SATS) });
    expect(toHex(tx.getOutput(0).script as Uint8Array)).toBe(RECIPIENT);
    expect(toHex(tx.getOutput(1).script as Uint8Array)).toBe(reserve.scriptPubKey);
    // A deterministic signature: the same inputs give the same transaction.
    expect(reserve.sign([{ txid: 'aa'.repeat(32), vout: 1, amountSats: 100_000 }], RECIPIENT).hex).toBe(signed.hex);
  });

  it.each([
    // 88,999 sats of change in four parts; the first takes the remainder.
    ['equal parts', 99_999, 4, [22_252, 22_249, 22_249, 22_249]],
    // 45,000 sats pay four more grants of 11,000 at most, however many outputs are asked for.
    ['no part too small for a grant', 56_000, 10, [11_250, 11_250, 11_250, 11_250]],
    ['one output below two grants', 32_999, 10, [21_999]],
    ['one output below one grant', 12_000, 10, [1_000]],
    ['no output below the minimum change', 11_545, 10, []],
  ])('splits the change of a grant: %s', (_case, amountSats, changeOutputs, expected) => {
    const reserve = GrantReserve.fromHex(KEY);
    const signed = reserve.sign([{ txid: 'aa'.repeat(32), vout: 1, amountSats }], RECIPIENT, changeOutputs);
    const tx = btc.Transaction.fromRaw(fromHex(signed.hex), { allowUnknownOutputs: true });
    const outputs = Array.from({ length: tx.outputsLength }, (_, index) => tx.getOutput(index));
    expect(toHex(outputs[0].script as Uint8Array)).toBe(RECIPIENT);
    expect(outputs.map((output) => Number(output.amount))).toEqual([GRANT_AMOUNT_SATS, ...expected]);
    expect(outputs.slice(1).every((output) => toHex(output.script as Uint8Array) === reserve.scriptPubKey)).toBe(true);
    const change = expected.reduce((sum, value) => sum + value, 0);
    expect([signed.changeSats, signed.feeSats]).toEqual([change, amountSats - GRANT_AMOUNT_SATS - change]);
  });
});
