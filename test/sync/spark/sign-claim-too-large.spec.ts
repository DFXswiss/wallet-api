import { SignBridge, SignJob, SignRefusal, SignRefusedError, proxySigners } from '../../../src/sync/spark/sign-bridge';
import { requestLeaf } from './sign-context.fixtures';

/**
 * A claim whose answer wallet-api did not store because it was too large (413 `SparkAnswerTooLarge`): the device
 * refuses its sign request with `answer-too-large` instead of sending the answer again. The same transfer has the same
 * leaves and gives the same answer, so the proxy does not put that claim to the device again at the next sync: it
 * refuses it itself, without a sign request, with the same code.
 */

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const IDENTITY = `02${'ab'.repeat(32)}`;
const CLAIM: SignJob = { job: 'claim', jobRef: null };
const transfer = (index: number) => `01a26576-a3f9-7f03-8dc2-${String(index).padStart(12, '0')}`;
const claimOf = (transferId: string) => ({ transferId, leaves: [requestLeaf(`leaf-${transferId}`)] });

function setup(refuse: (request: { transferId: string }) => string | undefined) {
  const refusals: SignRefusal[] = [];
  const bridge = {
    call: jest.fn(async (_account: string, _job: SignJob, _signer: string, _method: string, args: unknown[]) => {
      const code = refuse(args[0] as { transferId: string });
      if (code) {
        throw new SignRefusedError(code);
      }
      return { operatorPackages: [] };
    }),
  };
  const signers = proxySigners(
    bridge as unknown as SignBridge,
    ACCOUNT,
    IDENTITY,
    () => CLAIM,
    (refusal) => refusals.push(refusal),
  );
  const claim = (transferId: string) =>
    (signers.spark.prepareClaim as (request: unknown) => Promise<unknown>)(claimOf(transferId)).then(
      () => 'forwarded',
      (error: unknown) => (error instanceof SignRefusedError ? error.code : `threw ${String(error)}`),
    );
  return { bridge, claim, refusals };
}

describe('a claim whose answer was too large', () => {
  it('is not put to the device again: the next claim of the transfer is refused without a sign request', async () => {
    const tooLarge = transfer(1);
    const { bridge, claim, refusals } = setup(({ transferId }) =>
      transferId === tooLarge ? 'answer-too-large' : undefined,
    );
    expect(await claim(tooLarge)).toBe('answer-too-large');
    expect(bridge.call).toHaveBeenCalledTimes(1);
    // The next syncs: the same transfer is refused here, with the code the wallet state reports.
    for (let sync = 0; sync < 3; sync++) {
      expect(await claim(tooLarge)).toBe('answer-too-large');
    }
    expect(bridge.call).toHaveBeenCalledTimes(1);
    expect(refusals).toEqual(Array.from({ length: 4 }, () => ({ method: 'prepareClaim', code: 'answer-too-large' })));
    // Another transfer is claimed as before.
    expect(await claim(transfer(2))).toBe('forwarded');
    expect(bridge.call).toHaveBeenCalledTimes(2);
  });

  it('remembers no transfer for any other refusal: such a claim is put to the device again', async () => {
    const { bridge, claim } = setup(() => 'policy');
    expect(await claim(transfer(1))).toBe('policy');
    expect(await claim(transfer(1))).toBe('policy');
    expect(bridge.call).toHaveBeenCalledTimes(2);
  });

  it('remembers the newest 64 such transfers of the wallet, and forgets the oldest first', async () => {
    const { bridge, claim } = setup(() => 'answer-too-large');
    for (let index = 0; index <= 64; index++) {
      expect(await claim(transfer(index))).toBe('answer-too-large');
    }
    expect(bridge.call).toHaveBeenCalledTimes(65);
    // The 64 newest are refused here; the oldest was forgotten and goes to the device once more.
    for (let index = 1; index <= 64; index++) {
      expect(await claim(transfer(index))).toBe('answer-too-large');
    }
    expect(bridge.call).toHaveBeenCalledTimes(65);
    expect(await claim(transfer(0))).toBe('answer-too-large');
    expect(bridge.call).toHaveBeenCalledTimes(66);
  });

  it('keeps the memory per wallet instance: another wallet claims the same transfer id as before', async () => {
    const first = setup(() => 'answer-too-large');
    expect(await first.claim(transfer(1))).toBe('answer-too-large');
    const second = setup(() => undefined);
    expect(await second.claim(transfer(1))).toBe('forwarded');
  });
});
