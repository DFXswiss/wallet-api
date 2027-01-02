import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * The prepared payment a transaction confirmation is bound to (feature `transactionPasskeyConfirmation`, README.md,
 * "Transaction confirmation"): its blockchain, its `prepareId` and the txid of its unsigned transaction. The txid commits
 * to every input and every output (destination, amount, change, fee), so a confirmation of this payment confirms
 * exactly what the device signs and nothing else.
 */
export type BitcoinConfirmationTarget = { blockchain: string; prepareId: string; txid: string };

/**
 * A prepared Spark send a transaction confirmation is bound to (README.md, "Transaction confirmation", "Spark sends"):
 * its id, the request id of the device (null without one), the destination as stored, the amount and fee of the
 * prepared send, and the sats of its leaf swap (null without one). A Spark send has no transaction id the device signs
 * as a whole, so the confirmation names what the user is shown and the device signs: a confirmation of this send
 * confirms exactly these values and nothing else, and a send prepared anew with another fee needs a new one.
 */
export type SparkConfirmationTarget = {
  kind: 'spark-send';
  sendId: string;
  clientRequestId: string | null;
  destination: string;
  amountSat: number;
  feeSat: number;
  swapSats: number | null;
};

/**
 * A prepared payment of an EVM network (docs/evm-foundation.md, section 9, "Confirmation"). `signingHash` is the hash
 * the device signs: it covers the whole transaction, while the hash of the transaction would also cover the signature.
 */
export type EvmConfirmationTarget = { kind: 'evm-payment'; network: string; prepareId: string; signingHash: string };

export type ConfirmationTarget = BitcoinConfirmationTarget | SparkConfirmationTarget | EvmConfirmationTarget;

/** The domain of the digest, so a confirmation challenge can never be read as the challenge of another ceremony. */
export const CONFIRMATION_DOMAIN = 'dfx-wallet-transaction-confirmation:v1';
const NONCE_BYTES = 32;
const DIGEST_BYTES = 32;

/** The domain of the digest of a Spark send, so it can never be read as the digest of a Bitcoin payment. */
export const SPARK_CONFIRMATION_DOMAIN = 'dfx-wallet-spark-send-confirmation:v1';

/** The domain of the digest of an EVM payment. */
export const EVM_CONFIRMATION_DOMAIN = 'dfx-wallet-evm-confirmation:v1';

function isSparkTarget(target: ConfirmationTarget): target is SparkConfirmationTarget {
  return (target as { kind?: unknown }).kind === 'spark-send';
}

function isEvmTarget(target: ConfirmationTarget): target is EvmConfirmationTarget {
  return (target as { kind?: unknown }).kind === 'evm-payment';
}

/** How long the begin of a confirmation of an EVM payment waits for the lock of the challenges. */
export const EVM_CHALLENGE_LOCK_TIMEOUT_MS = 100;

/** The wait for the lock of the challenges a begin for this target has of its own; undefined for the one of all begins. */
export function challengeLockTimeoutOf(target: ConfirmationTarget): number | undefined {
  return isEvmTarget(target) ? EVM_CHALLENGE_LOCK_TIMEOUT_MS : undefined;
}

/**
 * SHA-256 of the domain and the target, one field per line. For a Spark send: the domain
 * `dfx-wallet-spark-send-confirmation:v1`, the lower-case send id, the lower-case request id (empty without one), the
 * destination as stored, the amount, the fee and the swap sats (empty without a swap), whole numbers in decimal. For an
 * EVM payment: the domain `dfx-wallet-evm-confirmation:v1`, the network id, the lower-case `prepareId` and the
 * lower-case signing hash with `0x`.
 */
export function confirmationDigest(target: ConfirmationTarget): Buffer {
  if (isSparkTarget(target)) {
    return createHash('sha256')
      .update(
        [
          SPARK_CONFIRMATION_DOMAIN,
          target.sendId.toLowerCase(),
          (target.clientRequestId ?? '').toLowerCase(),
          target.destination,
          String(target.amountSat),
          String(target.feeSat),
          target.swapSats === null ? '' : String(target.swapSats),
        ].join('\n'),
      )
      .digest();
  }
  if (isEvmTarget(target)) {
    const { network, prepareId, signingHash } = target;
    return createHash('sha256')
      .update([EVM_CONFIRMATION_DOMAIN, network, prepareId.toLowerCase(), signingHash.toLowerCase()].join('\n'))
      .digest();
  }
  return createHash('sha256')
    .update(
      [CONFIRMATION_DOMAIN, target.blockchain, target.prepareId.toLowerCase(), target.txid.toLowerCase()].join('\n'),
    )
    .digest();
}

/**
 * The WebAuthn challenge of a confirmation: 32 random bytes, then the digest of the target. The passkey signs the
 * client data that holds this challenge, so the assertion itself commits to the prepared payment; the random part keeps
 * every challenge single and unpredictable.
 */
export function confirmationChallenge(
  target: ConfirmationTarget,
  nonce: Buffer = randomBytes(NONCE_BYTES),
): Uint8Array<ArrayBuffer> {
  if (nonce.length !== NONCE_BYTES) {
    throw new Error(`A confirmation nonce has ${NONCE_BYTES} bytes`);
  }
  const bytes = new Uint8Array(new ArrayBuffer(NONCE_BYTES + DIGEST_BYTES));
  bytes.set(nonce, 0);
  bytes.set(confirmationDigest(target), NONCE_BYTES);
  return bytes;
}

/** True when the stored challenge (base64url) is a confirmation challenge of exactly this target. */
export function challengeConfirms(storedChallenge: string, target: ConfirmationTarget): boolean {
  const bytes = Buffer.from(storedChallenge, 'base64url');
  if (bytes.length !== NONCE_BYTES + DIGEST_BYTES) {
    return false;
  }
  return timingSafeEqual(bytes.subarray(NONCE_BYTES), confirmationDigest(target));
}
