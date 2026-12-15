import { createHash } from 'node:crypto';

/**
 * The name of a wallet's own Lightning address and the one LNURL message the device signs for it
 * (docs/lightning-address.md, sections 4 and 5). Version 1 of the derivation is frozen: the device derives the same name
 * from its own identity key and checks the bytes it signs against it (DFXswiss/packages, step L3, with the same test
 * vectors as test/sync/spark/lightning-address-name.spec.ts).
 */

/** The label of version 1 of the derivation. */
export const LIGHTNING_ADDRESS_NAME_LABEL = 'dfx-lightning-address:v1';

/** A derived name: 16 lower-case hex characters, the pattern of the edge (section 9) and of `spark_lightning_address`. */
export const LIGHTNING_ADDRESS_NAME_PATTERN = /^[0-9a-f]{16}$/;

/** A compressed secp256k1 public key in lower-case hex: the Spark identity. */
const IDENTITY_PATTERN = /^0[23][0-9a-f]{64}$/;

/** The register message of the LNURL server's signed API, version 2 (`breez-lnurl/lnurl-models`, `signed_message`). */
export const LNURL_MESSAGE_PREFIX = 'breez-lnurl:';
export const LNURL_REGISTER_VERSION = 'breez-lnurl:v2';
export const LNURL_REGISTER_ACTION = 'register';

/** A signed LNURL message is valid within this many seconds of the server's clock, in either direction. */
export const LNURL_MESSAGE_VALIDITY_SECONDS = 600;

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * The name of the identity's Lightning address on `domain`: the first 16 characters of the lower-case hex SHA-256 of
 * `dfx-lightning-address:v1`, the domain in lower case and the identity public key (66 lower-case hex characters),
 * joined by LF. Throws for an identity that is no compressed public key.
 */
export function lightningAddressName(domain: string, identityPublicKey: string): string {
  const identity = identityPublicKey.toLowerCase();
  if (!IDENTITY_PATTERN.test(identity)) {
    throw new Error('identity public key must be a compressed secp256k1 key in hex');
  }
  return sha256Hex(`${LIGHTNING_ADDRESS_NAME_LABEL}\n${domain.toLowerCase()}\n${identity}`).slice(0, 16);
}

/** The fixed description of an address, `Pay to <name>@<domain>`; the register message carries its SHA-256. */
export function lightningAddressDescription(name: string, domain: string): string {
  return `Pay to ${name}@${domain}`;
}

/** The address the LNURL server answers for a registered name. */
export function lightningAddress(name: string, domain: string): string {
  return `${name}@${domain}`;
}

/** The text of the register message of `name` on `domain` at `timestamp` (seconds since the epoch). */
export function lightningAddressRegisterMessage(name: string, domain: string, timestamp: number): string {
  return [
    LNURL_REGISTER_VERSION,
    LNURL_REGISTER_ACTION,
    domain,
    name,
    sha256Hex(lightningAddressDescription(name, domain)),
    String(timestamp),
  ].join('\n');
}

/** True when `bytes` start with the LNURL server's message prefix `breez-lnurl:`. */
export function isLnurlMessage(bytes: Buffer): boolean {
  return bytes.subarray(0, LNURL_MESSAGE_PREFIX.length).toString('latin1') === LNURL_MESSAGE_PREFIX;
}

/**
 * Whether `bytes` are exactly the register message of `name` on `domain`, the checks of section 4: valid UTF-8 without
 * a BOM; exactly six fields joined by LF, without a final line end; `breez-lnurl:v2` and `register`; the domain; the
 * name; the SHA-256 hex of `Pay to <name>@<domain>`; and a timestamp of digits only within 600 seconds of `nowMs`.
 */
export function isLightningAddressRegisterMessage(
  bytes: Buffer,
  expected: { domain: string; name: string },
  nowMs: number,
): boolean {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return false;
  }
  const fields = text.split('\n');
  if (fields.length !== 6) {
    return false;
  }
  const [version, action, domain, name, descriptionHash, timestamp] = fields;
  if (
    version !== LNURL_REGISTER_VERSION ||
    action !== LNURL_REGISTER_ACTION ||
    domain !== expected.domain ||
    name !== expected.name ||
    descriptionHash !== sha256Hex(lightningAddressDescription(expected.name, expected.domain)) ||
    !/^[0-9]{1,15}$/.test(timestamp)
  ) {
    return false;
  }
  return Math.abs(Number(timestamp) - Math.floor(nowMs / 1000)) <= LNURL_MESSAGE_VALIDITY_SECONDS;
}
