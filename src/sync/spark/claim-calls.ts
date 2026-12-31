import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import type { ClaimOperators } from './claim-leaves';

/**
 * The end of a claim this service makes. The operators' event stream names a transfer when it can be claimed and says
 * nothing when it was, and the SDK's own event comes more than a second later, after further calls. But the call that
 * claims it is made in this process: the coordinator answers `claim_transfer` once the transfer is claimed. Node
 * publishes every request of its `fetch` on `diagnostics_channel`, so that answer is seen without touching the SDK or
 * its calls. Only the address and the operator session of the request are read, never its content.
 */

/** The call that ends a claim. */
export const CLAIM_TRANSFER_PATH = '/spark.SparkService/claim_transfer';

/** A claim call of the wallet `identityPublicKey`; `ended` resolves once it was answered or broke off, never rejects. */
export type ClaimCall = { identityPublicKey: string; ended: Promise<void> };

/** Hands over every claim call of this process from now on; the answer ends that. */
export type FollowClaimCalls = (onCall: (call: ClaimCall) => void) => () => void;

/** Whose operator session a token is, or undefined when it is nobody's. */
export type SessionOwner = (token: string) => Promise<string | undefined>;

/** A request as undici publishes it: `headers` are names and values in turns. */
type PublishedRequest = { origin?: unknown; path?: unknown; headers?: unknown };

const CREATED = 'undici:request:create';
/** An answer has begun, or none came. The SDK stops reading after the message, which is published as an error too. */
const ENDED = ['undici:request:headers', 'undici:request:error'];

/** The operator session a request carries. */
function sessionOf({ headers }: PublishedRequest): string | undefined {
  const parts: unknown[] = Array.isArray(headers) ? headers : [];
  const at = parts.findIndex((part, index) => index % 2 === 0 && String(part).toLowerCase() === 'authorization');
  return at < 0 ? undefined : String(parts[at + 1]);
}

export function followClaimCalls(operators: ClaimOperators, owner: SessionOwner): FollowClaimCalls {
  const { origin } = new URL(operators.coordinator.address);
  return (onCall) => {
    const open = new Map<unknown, () => void>();
    const created = (message: unknown) => {
      const { request } = message as { request: PublishedRequest };
      const token = String(request.path).endsWith(CLAIM_TRANSFER_PATH) ? sessionOf(request) : undefined;
      if (token === undefined || String(request.origin) !== origin) {
        return;
      }
      const ended = new Promise<void>((resolve) => open.set(request, resolve));
      // Read while the call runs, so nothing waits for it when the call ends. Without an answer the end of the claim is
      // told by the event of the SDK or by the end of the sync that made the call.
      void owner(token).then(
        (identityPublicKey) => identityPublicKey && onCall({ identityPublicKey, ended }),
        () => undefined,
      );
    };
    const answered = (message: unknown) => {
      const { request } = message as { request: PublishedRequest };
      open.get(request)?.();
      open.delete(request);
    };
    subscribe(CREATED, created);
    ENDED.forEach((name) => subscribe(name, answered));
    return () => {
      unsubscribe(CREATED, created);
      ENDED.forEach((name) => unsubscribe(name, answered));
    };
  };
}
