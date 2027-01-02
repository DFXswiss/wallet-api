import { inspect } from 'node:util';
import * as btc from '@scure/btc-signer';
import {
  GRANT_AMOUNT_SATS,
  GRANT_FEE_SATS,
  GRANT_RESERVE_KEY_VARIABLE,
  GrantReserve,
  ReserveKeyInvalid,
} from '../../../src/sync/waystone/waystone-grant-reserve';
import { GRANT_COINBASE_MATURITY, spendableOutputs } from '../../../src/sync/waystone/waystone-shared-job';
import { liveOutput } from '../../../src/waystone/live/live-keys';
import { fromHex, toHex } from '../../../src/waystone/p2mr';
import { TRIPLE_KEY } from '../../waystone/live/live.fixtures';

// A test scalar only, never an operator key.
const KEY = '05'.repeat(32);
const RECIPIENT = toHex(liveOutput(fromHex(TRIPLE_KEY)).scriptPubKey);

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

  it('never spends one output twice in a grant', () => {
    const output = { txid: 'aa'.repeat(32), vout: 1, amountSats: 6_000 };
    expect(() => GrantReserve.fromHex(KEY).sign([output, { ...output }], RECIPIENT)).toThrow(
      'a reserve output comes twice in the inputs of the grant',
    );
  });

  it('chooses each mature output of the reserve once, largest first, whatever the scan repeats', () => {
    const script = GrantReserve.fromHex(KEY).scriptPubKey;
    const unspent = (byte: string, vout: number, amountSats: number, more: object = {}) => ({
      txid: byte.repeat(32),
      vout,
      scriptPubKey: script,
      amountSats,
      blockHash: 'fe'.repeat(32),
      height: 100,
      coinbase: false,
      ...more,
    });
    const scan = {
      hash: 'ff'.repeat(32),
      height: 101,
      unspents: [
        unspent('aa', 1, 5),
        unspent('aa', 1, 5),
        unspent('aa', 0, 5),
        unspent('bb', 0, 7),
        unspent('99', 0, 5),
        // Held by another grant, of another script, and a coinbase output one block too young.
        unspent('cc', 0, 9),
        unspent('dd', 0, 9, { scriptPubKey: RECIPIENT }),
        unspent('ee', 0, 9, { coinbase: true, height: 101 - GRANT_COINBASE_MATURITY + 2 }),
        unspent('ef', 0, 9, { coinbase: true, height: 101 - GRANT_COINBASE_MATURITY + 1 }),
      ],
    };
    const chosen = spendableOutputs(scan, script, new Set([`${'cc'.repeat(32)}:0`]));
    expect(chosen.map(({ txid, vout, amountSats }) => [txid.slice(0, 2), vout, amountSats])).toEqual([
      ['ef', 0, 9],
      ['bb', 0, 7],
      ['99', 0, 5],
      ['aa', 0, 5],
      ['aa', 1, 5],
    ]);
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

  it('locks nothing by time or height whenever it signs, and gives the same inputs another txid at another time', () => {
    const reserve = GrantReserve.fromHex(KEY);
    const inputs = [1, 2].map((vout) => ({ txid: 'aa'.repeat(32), vout, amountSats: 100_000 }));
    const times = [0, 1, 2 ** 31 - 1, 2 ** 31 + 2, Date.UTC(2027, 0, 1), Date.UTC(2027, 0, 1) + 1];
    const txids = times.map((time) => {
      const { hex } = reserve.sign(inputs, RECIPIENT, 1, time);
      const tx = btc.Transaction.fromRaw(fromHex(hex), { allowUnknownOutputs: true });
      expect([tx.version, tx.lockTime, tx.inputsLength]).toEqual([2, 0, 2]);
      for (const index of [0, 1]) {
        // The bit that turns the relative lock of BIP 68 off.
        expect(tx.getInput(index).sequence).toBeGreaterThanOrEqual(0x80000000);
        expect(tx.getInput(index).sequence).toBeLessThanOrEqual(0xffffffff);
      }
      return tx.id;
    });
    expect(new Set(txids).size).toBe(times.length);
  });

  it('reads the change of a signed grant back from its bytes, and none of another reserve', () => {
    const reserve = GrantReserve.fromHex(KEY);
    const { txid, hex } = reserve.sign([{ txid: 'aa'.repeat(32), vout: 1, amountSats: 99_999 }], RECIPIENT, 2);
    expect(reserve.changeOf(txid, hex)).toEqual([
      { txid, vout: 1, amountSats: 44_500 },
      { txid, vout: 2, amountSats: 44_499 },
    ]);
    expect(GrantReserve.fromHex('06'.repeat(32)).changeOf(txid, hex)).toEqual([]);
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
