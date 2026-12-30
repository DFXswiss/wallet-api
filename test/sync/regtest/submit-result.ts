import { BitcoinSendService, SubmitResult } from '../../../src/bitcoin/bitcoin-send.service';
import { BitcoinSubmitRequestDto } from '../../../src/bitcoin/bitcoin-submit.dto';
import { pause, testEnded, throwIfEnded } from '../../support/poll';

/**
 * Submits a signed payment and follows it to the broadcaster's result: submit answers as soon as the payment is queued,
 * so while it is `queued` the stored outcome is asked for by the prepare id alone. Answers the first other status, or
 * throws the wallet error of a payment that ended (422 `BroadcastRejected`, 502 `BroadcastFailed`); `alreadySubmitted`
 * is the one of the submit itself. No deadline of its own (A38), and it ends with the test (test/support/poll.ts).
 */
export async function submitToResult(
  service: BitcoinSendService,
  walletAccountId: string,
  blockchain: string,
  dto: BitcoinSubmitRequestDto,
): Promise<SubmitResult> {
  const signal = testEnded();
  const submitted = await service.submit(walletAccountId, blockchain, dto);
  let result = submitted;
  while (result.body.status === 'queued') {
    throwIfEnded(signal);
    await pause(100);
    throwIfEnded(signal);
    result = await service.submit(walletAccountId, blockchain, { prepareId: dto.prepareId });
  }
  // Also after a success: a test that is over never goes on with it.
  throwIfEnded(signal);
  return { ...result, body: { ...result.body, alreadySubmitted: submitted.body.alreadySubmitted } };
}
