import type { Hex } from '../../../src/evm/evm-hex';
import { EVM_NETWORKS } from '../../../src/evm/evm-networks';
import { EvmUnfinished } from '../../../src/sync/evm/evm-hops';
import {
  EvmPaymentProof,
  EvmSignedVersion,
  EvmUndecided,
  PAGES_PER_ATTEMPT,
} from '../../../src/sync/evm/evm-payment-proof';
import type { EvmNonceRead, EvmProvider, EvmReceipt } from '../../../src/sync/evm/evm-provider';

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

/** A chain on which the address used the nonce 4 in the block `usedAt`, with who the pages of that block say it was. */
function chain(usedAt: number, pages: (Hex | null)[], receipts: Partial<Record<string, Partial<EvmReceipt>>> = {}) {
  const asked: number[] = [];
  /** Every page that was read, as the block and where in it. */
  const read: [number, number][] = [];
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
    nonceUser: async (height: number, address: Hex, nonce: number, skip: number): Promise<EvmNonceRead | null> => {
      expect([address, nonce]).toEqual([FROM, 4]);
      read.push([height, skip]);
      const user = height === usedAt ? pages[skip] : null;
      return { hash: blockHash(height), user, next: user === null && skip + 1 < pages.length ? skip + 1 : null };
    },
  };
  const proof = new EvmPaymentProof(EVM_NETWORKS.Base, provider as unknown as EvmProvider);
  const user = (head = HEAD) => proof.userOfNonce(head, head.height - HEAD.height + TOP, OURS[0], async () => OURS);
  return { asked, read, provider, user };
}

describe('who used the nonce of a payment', () => {
  const proven = (hash: Hex, height: number, head = HEAD) => ({
    hash,
    block: { height, hash: blockHash(height), provenBelow: head.hash },
  });

  it('is nobody while it is not used at the confirmed depth', async () => {
    const { user, asked } = chain(TOP + 1, [WINNER]);
    expect(await user()).toEqual({ by: 'unused' });
    expect(asked).toEqual([TOP]);
  });

  it.each([TOP, TOP - 1, TOP - 6, 90, 1, 0])('is the transaction with that nonce in its block %i', async (usedAt) => {
    const { user, asked, read } = chain(usedAt, [WINNER]);
    expect(await user()).toEqual({ by: 'other', transaction: proven(WINNER, usedAt) });
    expect(read).toEqual([[usedAt, 0]]);
    // The way down and back is short, however old the block is.
    expect(asked.length).toBeLessThanOrEqual(16);
  });

  it('is found on the last page of its block, which each attempt goes on reading, also below a later head', async () => {
    const pages = Array<Hex | null>(2 * PAGES_PER_ATTEMPT + 1).fill(null);
    pages[2 * PAGES_PER_ATTEMPT] = WINNER;
    const { user, asked, read } = chain(150, pages);
    await expect(user()).rejects.toThrow(EvmUnfinished);
    const looks = asked.length;
    await expect(user()).rejects.toThrow(EvmUnfinished);
    const later = { height: 230, hash: blockHash(230), time: new Date(0) };
    expect(await user(later)).toEqual({ by: 'other', transaction: proven(WINNER, 150, later) });
    // No page is read twice, and the block is not looked for again.
    expect(read).toEqual(pages.map((_page, at) => [150, at]));
    expect(asked).toHaveLength(looks);
  });

  it('is a version of the payment by its receipt, or by its block while the receipt is missing', async () => {
    const receipt = { height: 190, blockHash: blockHash(190) };
    const byReceipt = chain(TOP, [], { [OURS[1].hash]: receipt });
    expect(await byReceipt.user()).toEqual({
      by: 'ours',
      version: OURS[1],
      transaction: proven(OURS[1].hash, 190),
    });
    const byBlock = chain(150, [OURS[1].hash]);
    expect(await byBlock.user()).toEqual({ by: 'ours', version: OURS[1], transaction: proven(OURS[1].hash, 150) });
  });

  it('is not said while a receipt is of a block the head has not reached', async () => {
    const receipt = { height: HEAD.height + 1, blockHash: blockHash(HEAD.height + 1) };
    const { user } = chain(TOP, [WINNER], { [OURS[0].hash]: receipt });
    expect(await user()).toEqual({ by: 'ahead', height: HEAD.height + 1 });
  });

  it('is not decided by a block without that transaction, by another block or by a receipt of a fork', async () => {
    await expect(chain(TOP, [null]).user()).rejects.toThrow(EvmUndecided);
    const gone = chain(TOP, [WINNER]);
    gone.provider.nonceUser = async () => null;
    await expect(gone.user()).rejects.toThrow('the provider has another block');
    const fork = chain(TOP, [WINNER]);
    fork.provider.nonceUser = async (height) => ({ hash: blockHash(height, 'b'), user: WINNER, next: null });
    await expect(fork.user()).rejects.toThrow('the provider has another block');
    const receipt = { height: 150, blockHash: blockHash(150, 'b') };
    await expect(chain(TOP, [WINNER], { [OURS[0].hash]: receipt }).user()).rejects.toThrow('on another chain');
  });
});
