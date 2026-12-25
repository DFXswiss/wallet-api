/** Login challenges as the Spark operators and the SSP issue them, built field by field for the tests. */

export type ChallengeFields = { timestamp?: number; nonce?: Buffer; publicKey?: Buffer; hmac?: Buffer };

/** A number as a protobuf varint in its shortest form. */
export function varint(value: number): Buffer {
  const out: number[] = [];
  let rest = BigInt(value);
  do {
    const group = Number(rest & 0x7fn);
    rest >>= 7n;
    out.push(rest > 0n ? group | 0x80 : group);
  } while (rest > 0n);
  return Buffer.from(out);
}

const now = () => Math.floor(Date.now() / 1000);

/** `spark_authn.Challenge` for `identity` (hex), as an operator issues it now: 77 bytes. */
export function operatorLoginChallenge(identity: string, fields: ChallengeFields = {}): Uint8Array {
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x08, 0x01, 0x10]),
      varint(fields.timestamp ?? now()),
      Buffer.from([0x1a, 0x20]),
      fields.nonce ?? Buffer.alloc(32, 0x11),
      Buffer.from([0x22, 0x21]),
      fields.publicKey ?? Buffer.from(identity, 'hex'),
    ]),
  );
}

/** `ssp_authn.ProtectedChallenge` for `identity` (hex), as the SSP issues it now: 118 bytes. */
export function sspLoginChallenge(identity: string, fields: ChallengeFields = {}): Uint8Array {
  const inner = Buffer.concat([
    Buffer.from([0x08, 0x01, 0x50]),
    varint(fields.timestamp ?? now()),
    Buffer.from([0xa2, 0x01, 0x20]),
    fields.nonce ?? Buffer.alloc(32, 0x22),
    Buffer.from([0xf2, 0x01, 0x21]),
    fields.publicKey ?? Buffer.from(identity, 'hex'),
  ]);
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x08, 0x01, 0x52]),
      varint(inner.length),
      inner,
      Buffer.from([0xa2, 0x01, 0x20]),
      fields.hmac ?? Buffer.alloc(32, 0x33),
    ]),
  );
}
