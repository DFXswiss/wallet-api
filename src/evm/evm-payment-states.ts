// The states of a payment of an EVM network with all its versions, and every transition between them: the table in
// docs/evm-foundation.md, section 9, "States and transitions". Nothing else decides one: the broadcaster, the stores of
// both services, the roll-back of a reorg and the answers of the routes ask here. Pure functions.

export const EVM_PAYMENT_KINDS = ['payment', 'speedUp', 'cancel'] as const;
export type EvmPaymentKind = (typeof EVM_PAYMENT_KINDS)[number];

/** The states of a signed version (`evm_outgoing_transaction.status`). */
export const EVM_OUTGOING_STATES = ['queued', 'broadcast', 'confirmed', 'rejected', 'reverted', 'replaced'] as const;
export type EvmOutgoingState = (typeof EVM_OUTGOING_STATES)[number];

const LIVE: readonly EvmOutgoingState[] = ['queued', 'broadcast'];
const ENDED_IN_BLOCK: readonly EvmOutgoingState[] = ['confirmed', 'reverted'];
const list = (states: readonly EvmOutgoingState[]) => states.map((state) => `'${state}'`).join(', ');

/** The same sets for the statements that have to decide in the database. */
export const LIVE_STATES_SQL = list(LIVE);
export const ENDED_IN_BLOCK_SQL = list(ENDED_IN_BLOCK);

/** A payment and everything that replaces it. */
export const MAX_EVM_VERSIONS = 25;

/** A version of a payment that was signed and not rejected, as the answers need it. */
export type EvmVersion = {
  version: number;
  kind: EvmPaymentKind;
  status: EvmOutgoingState;
  /** The block it is in. */
  height: number | null;
};

/** A version as the sync service follows it. */
export type EvmFollowedVersion = Omit<EvmVersion, 'kind'> & {
  id: string;
  /** A node has it, or can have it. */
  sent: boolean;
  /** The block that decided its end, which for a replaced version is the one of another transaction. */
  endedHeight: number | null;
};

export type EvmPaymentEvent =
  /** A node took it, or can have it. */
  | { type: 'sent'; id: string }
  /** The network refused it, and no node can have it. */
  | { type: 'refused'; id: string }
  /** It is in this block. */
  | { type: 'mined'; id: string; height: number }
  /** Its block has the confirmed depth. */
  | { type: 'ended'; id: string; height: number; status: 'confirmed' | 'reverted' }
  /** A transaction that is none of these versions used the nonce, at this block of confirmed depth. */
  | { type: 'overtaken'; height: number }
  /** Every block above this height is gone. */
  | { type: 'reorganised'; forkHeight: number };

const isLive = ({ status }: Pick<EvmVersion, 'status'>): boolean => LIVE.includes(status);
const hasEndedInBlock = ({ status }: Pick<EvmVersion, 'status'>): boolean => ENDED_IN_BLOCK.includes(status);
const isInBlock = (version: Pick<EvmVersion, 'status' | 'height'>): boolean =>
  version.height !== null || hasEndedInBlock(version);

/**
 * What the answer of a node to an attempt means. A refusal is one only at the very first attempt: after an attempt
 * without an answer a node can have the transaction, and a used nonce can be this very one in a block.
 */
export function sendEvent(
  id: string,
  attemptsBefore: number,
  answer: 'accepted' | 'known' | { refused: string },
): Extract<EvmPaymentEvent, { type: 'sent' | 'refused' }> {
  const isRefused = typeof answer === 'object' && attemptsBefore === 0 && answer.refused !== 'nonceTooLow';
  return { type: isRefused ? 'refused' : 'sent', id };
}

/**
 * The versions of one nonce after an event, in the same order; one that did not change is the same object. `versions`
 * are all that were not rejected.
 */
export function afterEvent(
  versions: readonly EvmFollowedVersion[],
  event: EvmPaymentEvent,
): readonly EvmFollowedVersion[] {
  const only = (id: string, change: (version: EvmFollowedVersion) => EvmFollowedVersion) =>
    versions.map((version) => (version.id === id ? change(version) : version));
  switch (event.type) {
    case 'sent':
      // A block found meanwhile stays, and so does an end.
      return only(event.id, (version) =>
        version.status === 'queued' ? { ...version, status: 'broadcast', sent: true } : version,
      );
    case 'refused':
      return only(event.id, (version) => (version.status === 'queued' ? { ...version, status: 'rejected' } : version));
    case 'mined':
      // One that was given up as replaced too: a block of ours always wins.
      return versions.some(hasEndedInBlock)
        ? versions
        : only(event.id, (version) =>
            version.height === event.height
              ? version
              : { ...version, status: 'broadcast', sent: true, height: event.height, endedHeight: null },
          );
    case 'ended':
      return versions.some((version) => version.id !== event.id && hasEndedInBlock(version))
        ? versions
        : versions.map((version) =>
            version.id === event.id
              ? { ...version, status: event.status, sent: true, height: event.height, endedHeight: event.height }
              : { ...version, status: 'replaced', height: null, endedHeight: event.height },
          );
    case 'overtaken':
      return versions.some(isInBlock)
        ? versions
        : versions.map((version) =>
            isLive(version) ? { ...version, status: 'replaced', endedHeight: event.height } : version,
          );
    case 'reorganised': {
      const isGone = (height: number | null) => height !== null && height > event.forkHeight;
      return versions.map((version) =>
        isGone(version.height) || isGone(version.endedHeight)
          ? { ...version, status: version.sent ? 'broadcast' : 'queued', height: null, endedHeight: null }
          : version,
      );
    }
  }
}

/**
 * What the broadcaster may do with a version. `send`: hand it to a node, also once more; only the newest version, and
 * only while none is in a block. `follow`: only look for it. `settle`: another version has ended in a block while this
 * one was queued, so it ends with that one.
 */
export function nextStep(versions: readonly EvmFollowedVersion[], id: string): 'send' | 'follow' | 'settle' {
  const version = versions.find((one) => one.id === id);
  if (version !== undefined && !hasEndedInBlock(version) && versions.some(hasEndedInBlock)) {
    return 'settle';
  }
  const isNewest = version !== undefined && versions.every((one) => one.version <= version.version);
  return isNewest && isLive(version) && !versions.some(isInBlock) ? 'send' : 'follow';
}

/** The versions once the end of one of them is carried over to all: `settle` of {@link nextStep}. */
export function settled(versions: readonly EvmFollowedVersion[]): readonly EvmFollowedVersion[] {
  const ended = versions.find(hasEndedInBlock);
  return ended === undefined
    ? versions
    : afterEvent(versions, {
        type: 'ended',
        id: ended.id,
        height: ended.height,
        status: ended.status as 'confirmed' | 'reverted',
      });
}

/**
 * What is known of the whole payment: the one answer to "did anything leave the wallet?". `none`: no version that
 * counts, so nothing did. `open`: one can still be mined. `inBlock`: the winner is in a block that can still be
 * reorganised, so its result is not final. `ended`: the winner has the confirmed depth. `overtaken`: another transaction
 * used the nonce. `isCancel`: the winner is the cancellation, not the payment or a speed-up of it.
 */
export type EvmOutcome =
  | { state: 'none' }
  | { state: 'open' }
  | { state: 'overtaken' }
  | { state: 'inBlock'; isCancel: boolean }
  | { state: 'ended'; isCancel: boolean; result: 'confirmed' | 'reverted' };

export function outcomeOf(versions: readonly Pick<EvmVersion, 'kind' | 'status' | 'height'>[]): EvmOutcome {
  const winner = versions.find(hasEndedInBlock) ?? versions.find(isInBlock);
  if (winner !== undefined) {
    const isCancel = winner.kind === 'cancel';
    return hasEndedInBlock(winner)
      ? { state: 'ended', isCancel, result: winner.status as 'confirmed' | 'reverted' }
      : { state: 'inBlock', isCancel };
  }
  return { state: versions.length === 0 ? 'none' : versions.some(isLive) ? 'open' : 'overtaken' };
}

/** Why a payment cannot be sped up or cancelled anymore, each with a sentence that says what became of it. */
export type EvmOutcomeCode =
  | 'PaymentInBlock'
  | 'CancellationInBlock'
  | 'PaymentAlreadyConfirmed'
  | 'PaymentConfirmed'
  | 'PaymentReverted'
  | 'PaymentCancelled'
  | 'SpeedUpNotPossible'
  | 'PaymentNotCancellable';

function outcomeCode(outcome: Exclude<EvmOutcome, { state: 'none' | 'open' }>, isCancelling: boolean): EvmOutcomeCode {
  switch (outcome.state) {
    case 'overtaken':
      return isCancelling ? 'PaymentNotCancellable' : 'SpeedUpNotPossible';
    case 'inBlock':
      return outcome.isCancel ? 'CancellationInBlock' : 'PaymentInBlock';
    case 'ended':
      if (outcome.isCancel) {
        return 'PaymentCancelled';
      }
      if (outcome.result === 'reverted') {
        return 'PaymentReverted';
      }
      return isCancelling ? 'PaymentConfirmed' : 'PaymentAlreadyConfirmed';
  }
}

/**
 * What a submit or a begun confirmation answers for a version of this kind that was not sent: refused by the network,
 * expired, released, or not accepted here. It follows the whole payment. `nothingSent`: the plain answer, whose sentence
 * says that nothing left the wallet, which only `none` proves. `inProgress`: another version can still be mined.
 * `overtaken`: another transaction took the place of the payment itself. Else the code of what became of it.
 */
export function unsentAnswer(
  kind: EvmPaymentKind,
  versions: readonly EvmVersion[],
): 'nothingSent' | 'inProgress' | 'overtaken' | EvmOutcomeCode {
  const outcome = outcomeOf(versions);
  switch (outcome.state) {
    case 'none':
      return 'nothingSent';
    case 'open':
      return 'inProgress';
    case 'overtaken':
      return kind === 'payment' ? 'overtaken' : outcomeCode(outcome, kind === 'cancel');
    default:
      return outcomeCode(outcome, kind === 'cancel');
  }
}

/** Every `reason` of {@link possibleOf}. */
export type EvmImpossible = EvmOutcomeCode | 'PaymentNotBroadcast' | 'CancelPending';

/** `EvmPossible` of the answer, with the codes it can name. */
type Possible = { possible: true } | { possible: false; reason: EvmImpossible };

const refused = (reason: EvmImpossible) => ({ possible: false, reason }) as const;

/**
 * Whether the payment of these versions can be sped up and cancelled (docs/evm-foundation.md, section 10). `isRejected`:
 * the one version it had was refused by the network.
 */
export function possibleOf(
  versions: readonly EvmVersion[],
  isRejected: boolean,
): { speedUp: Possible; cancel: Possible } {
  const outcome = outcomeOf(versions);
  if (outcome.state === 'inBlock' || outcome.state === 'ended') {
    return { speedUp: refused(outcomeCode(outcome, false)), cancel: refused(outcomeCode(outcome, true)) };
  }
  if (outcome.state === 'none' && !isRejected) {
    return { speedUp: refused('PaymentNotBroadcast'), cancel: refused('PaymentNotBroadcast') };
  }
  // A gap between the versions: the device could not check what a replacement replaces.
  const isBroken = versions.some(({ version }, at) => version !== at);
  if (outcome.state !== 'open' || isBroken || versions.length >= MAX_EVM_VERSIONS) {
    return { speedUp: refused('SpeedUpNotPossible'), cancel: refused('PaymentNotCancellable') };
  }
  const newest = versions[versions.length - 1];
  if (newest.status === 'queued') {
    return { speedUp: refused('PaymentNotBroadcast'), cancel: refused('PaymentNotBroadcast') };
  }
  return {
    speedUp: newest.kind === 'cancel' ? refused('CancelPending') : { possible: true },
    cancel: { possible: true },
  };
}
