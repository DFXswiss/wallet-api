import type { Hex } from '../../../src/evm/evm-hex';
import { EVM_NETWORKS } from '../../../src/evm/evm-networks';
import { EvmPaymentProof, EvmSignedVersion, EvmUndecided } from '../../../src/sync/evm/evm-payment-proof';
import type { EvmProvider, EvmReceipt } from '../../../src/sync/evm/evm-provider';

const blockHash = (height: number, chain = 'a'): Hex => `0x${chain}${height.toString(16).padStart(63, '0')}`;
const heightOf = (hash: Hex) => parseInt(hash.slice(3), 16);
const HEAD = { height: 200, hash: blockHash(200), time: new Date(0) };
/** The block of confirmed depth the nonce is asked at. */
const TOP = 171;
const FROM: Hex = `0x${'a1'.repeat(20)}`;
const TO: Hex = `0x${'b2'.repeat(20)}`;
const version = (id: string): EvmSignedVersion => ({
  id,
  hash: `0x${id.repeat(64)}`,
  from: FROM,
  nonce: '4',
  callTo: TO,
});
const OURS = [version('1'), version('2')];
const WINNER: Hex = `0x${'9'.repeat(64)}`;

/** A chain on which the address used the nonce 4 in the block `usedAt`, with these transactions in that block. */
function chain(usedAt: number, transactions: object[], receipts: Partial<Record<string, Partial<EvmReceipt>>> = {}) {
  const asked: number[] = [];
  const provider = {
    header: async (height: number) => ({ hash: blockHash(height), parentHash: blockHash(height - 1) }),
    nonce: async (_address: Hex, hash: Hex) => {
      asked.push(heightOf(hash));
      return heightOf(hash) >= usedAt ? 5 : 4;
    },
    receipt: async (hash: Hex) => {
      const receipt = receipts[hash];
      return receipt === undefined ? null : { hash, from: FROM, to: TO, ...receipt };
    },
    blockTransactions: async (height: number) => ({
      hash: blockHash(height),
      transactions: height === usedAt ? transactions : [],
    }),
  };
  const proof = new EvmPaymentProof(EVM_NETWORKS.Base, provider as unknown as EvmProvider);
  return { asked, provider, user: () => proof.userOfNonce(HEAD, TOP, OURS[0], async () => OURS) };
}

describe('who used the nonce of a payment', () => {
  const winner = { hash: WINNER, from: FROM, nonce: 4 };
  const proven = (hash: Hex, height: number) => ({
    hash,
    block: { height, hash: blockHash(height), provenBelow: HEAD.hash },
  });

  it('is nobody while it is not used at the confirmed depth', async () => {
    const { user, asked } = chain(TOP + 1, [winner]);
    expect(await user()).toEqual({ by: 'unused' });
    expect(asked).toEqual([TOP]);
  });

  it.each([TOP, TOP - 1, TOP - 6, 90, 1, 0])('is the transaction with that nonce in its block %i', async (usedAt) => {
    const { user, asked } = chain(usedAt, [{ ...winner, hash: WINNER.replace('9', '8'), nonce: 3 }, winner]);
    expect(await user()).toEqual({ by: 'other', transaction: proven(WINNER, usedAt) });
    // The way down and back is short, however old the block is.
    expect(asked.length).toBeLessThanOrEqual(16);
  });

  it('is the transaction that carries the authorization of an address that sent none itself', async () => {
    const { user } = chain(TOP, [{ hash: WINNER, from: TO, nonce: 77, authorities: [FROM] }]);
    expect(await user()).toEqual({ by: 'other', transaction: proven(WINNER, TOP) });
  });

  it('is a version of the payment by its receipt, or by its block while the receipt is missing', async () => {
    const receipt = { height: 190, blockHash: blockHash(190) };
    const byReceipt = chain(TOP, [], { [OURS[1].hash]: receipt });
    expect(await byReceipt.user()).toEqual({
      by: 'ours',
      version: OURS[1],
      transaction: proven(OURS[1].hash, 190),
    });
    const byBlock = chain(150, [{ ...winner, hash: OURS[1].hash }]);
    expect(await byBlock.user()).toEqual({ by: 'ours', version: OURS[1], transaction: proven(OURS[1].hash, 150) });
  });

  it('is not said while a receipt is of a block the head has not reached', async () => {
    const receipt = { height: HEAD.height + 1, blockHash: blockHash(HEAD.height + 1) };
    expect(await chain(TOP, [winner], { [OURS[0].hash]: receipt }).user()).toEqual({ by: 'ahead' });
  });

  it('is not decided by a block without that transaction, by another block or by a receipt of a fork', async () => {
    await expect(chain(TOP, [{ ...winner, from: TO }]).user()).rejects.toThrow(EvmUndecided);
    const gone = chain(TOP, [winner]);
    gone.provider.blockTransactions = async () => null;
    await expect(gone.user()).rejects.toThrow('the provider has another block');
    const fork = chain(TOP, [winner]);
    fork.provider.blockTransactions = async (height) => ({ hash: blockHash(height, 'b'), transactions: [winner] });
    await expect(fork.user()).rejects.toThrow('the provider has another block');
    const receipt = { height: 150, blockHash: blockHash(150, 'b') };
    await expect(chain(TOP, [winner], { [OURS[0].hash]: receipt }).user()).rejects.toThrow('on another chain');
  });
});
