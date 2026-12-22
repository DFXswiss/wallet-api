/**
 * BOLT11-shaped strings for the destination checks: a human-readable part and data words with a valid bech32 checksum.
 * The words carry no real invoice (the checks look at the form only; the SDK reads the content in the sync service).
 */
const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const GENERATOR = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function polymod(values: number[]): number {
  let checksum = 1;
  for (const value of values) {
    const top = checksum >>> 25;
    checksum = ((checksum & 0x1ffffff) << 5) ^ value;
    GENERATOR.forEach((generator, i) => {
      if ((top >>> i) & 1) {
        checksum ^= generator;
      }
    });
  }
  return checksum;
}

function hrpExpand(hrp: string): number[] {
  const codes = [...hrp].map((char) => char.charCodeAt(0));
  return [...codes.map((code) => code >> 5), 0, ...codes.map((code) => code & 31)];
}

/** `hrp` + `1` + the words + a bech32 (constant 1) or bech32m checksum. */
export function bech32Encode(hrp: string, words: number[], constant = 1): string {
  const mod = polymod([...hrpExpand(hrp), ...words, 0, 0, 0, 0, 0, 0]) ^ constant;
  const checksum = Array.from({ length: 6 }, (_, index) => (mod >> (5 * (5 - index))) & 31);
  return `${hrp}1${[...words, ...checksum].map((word) => CHARSET[word]).join('')}`;
}

/** `hrp` + `1` + `dataWords` words + a bech32 (constant 1) or bech32m checksum. */
export function bech32String(hrp: string, dataWords: number, constant = 1): string {
  return bech32Encode(
    hrp,
    Array.from({ length: dataWords }, (_, index) => (index * 7 + 3) % 32),
    constant,
  );
}

/** A mainnet BOLT11 invoice of the shortest valid length (timestamp and signature, no tagged fields). */
export const BOLT11_INVOICE = bech32String('lnbc10u', 7 + 104);

/** `value` as `length` five-bit words, most significant first. */
export function numberWords(value: number, length: number): number[] {
  return Array.from({ length }, (_, index) => Math.floor(value / 32 ** (length - 1 - index)) % 32);
}

export type Bolt11Field = { tag: string; words: number[] };

/** A tagged field as it stands in an invoice: the tag, the length in two words, the data. */
export function fieldWords(field: Bolt11Field): number[] {
  return [CHARSET.indexOf(field.tag), ...numberWords(field.words.length, 2), ...field.words];
}

/** A 256-bit hash (64 hex digits) as the 52 words of a `p` or `h` field (four zero bits of padding). */
export function hashWords(hex: string): number[] {
  let bits = BigInt(`0x${hex}`) << 4n;
  const words: number[] = [];
  for (let index = 0; index < 52; index++) {
    words.unshift(Number(bits & 31n));
    bits >>= 5n;
  }
  return words;
}

/** The field `tag` (`p` payment hash, `h` description hash) carrying `hex`. */
export function hashField(tag: 'p' | 'h', hex: string): Bolt11Field {
  return { tag, words: hashWords(hex) };
}

/** The payment hash of the examples of the specification. */
export const SPEC_PAYMENT_HASH = '0001020304050607080900010203040506070809000102030405060708090102';
/** The description hash of the specification's `hashed` example: SHA-256 of its long description. */
export const SPEC_DESCRIPTION_HASH = '3925b6f67e2c340036ed12093dd44e0368df1b6ea26c53dbe4811f58fd5db8c1';

/** The expiry field `x` for `seconds`, in `length` words. */
export function expiryField(seconds: number, length = 4): Bolt11Field {
  return { tag: 'x', words: numberWords(seconds, length) };
}

/** When the invoices `bolt11Invoice` builds were made unless a test says otherwise: 2026-12-01T12:00:00Z. */
export const BOLT11_TIMESTAMP = Date.UTC(2026, 11, 1, 12, 0, 0) / 1000;

/**
 * An invoice with the form of a BOLT11 invoice: timestamp, tagged fields and a signature of zeros (nothing here
 * verifies one). `raw` adds words after the fields and `signatureWords` sets the length of the signature, for invoices
 * whose data is cut short or is no list of tagged fields.
 */
export function bolt11Invoice(
  options: { hrp?: string; timestamp?: number; fields?: Bolt11Field[]; raw?: number[]; signatureWords?: number } = {},
): string {
  return bech32Encode(options.hrp ?? 'lnbc10u', [
    ...numberWords(options.timestamp ?? BOLT11_TIMESTAMP, 7),
    ...(options.fields ?? []).flatMap(fieldWords),
    ...(options.raw ?? []),
    ...Array.from({ length: options.signatureWords ?? 104 }, () => 0),
  ]);
}

/** Examples of the BOLT11 specification (lightning/bolts, 11-payment-encoding.md, "Examples"). */
export const BOLT11_SPEC = {
  /** No amount, made at 1496314658, no expiry field. */
  donation:
    'lnbc1pvjluezsp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygspp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdpl2pkx2ctnv5sxxmmwwd5kgetjypeh2ursdae8g6twvus8g6rfwvs8qun0dfjkxaq9qrsgq357wnc5r2ueh7ck6q93dj32dlqnls087fxdwk8qakdyafkq3yap9us6v52vjjsrvywa6rt52cm9r9zqt8r2t7mlcwspyetp5h2tztugp9lfyql',
  /** 2500 micro-bitcoin, expiry 60 seconds. */
  coffee:
    'lnbc2500u1pvjluezsp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygspp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpu9qrsgquk0rl77nj30yxdy8j9vdx85fkpmdla2087ne0xh8nhedh8w27kyke0lp53ut353s06fv3qfegext0eh0ymjpf39tuven09sam30g4vgpfna3rh',
  /** 20 milli-bitcoin with a hashed description. */
  hashed:
    'lnbc20m1pvjluezsp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygspp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqhp58yjmdan79s6qqdhdzgynm4zwqd5d7xmw5fk98klysy043l2ahrqs9qrsgq7ea976txfraylvgzuxs8kgcw23ezlrszfnh8r6qtfpr6cxga50aj6txm9rxrydzd06dfeawfk6swupvz4erwnyutnjq7x39ymw6j38gp7ynn44',
  /** The same on testnet, with a fallback address. */
  testnet:
    'lntb20m1pvjluezsp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygshp58yjmdan79s6qqdhdzgynm4zwqd5d7xmw5fk98klysy043l2ahrqspp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqfpp3x9et2e20v6pu37c5d9vax37wxq72un989qrsgqdj545axuxtnfemtpwkc45hx9d2ft7x04mt8q7y6t0k2dge9e7h8kpy9p34ytyslj3yu569aalz2xdk8xkd7ltxqld94u8h2esmsmacgpghe9k8',
  /** 9678785340 pico-bitcoin (967878534 millisatoshi), made at 1572468703, expiry one week. */
  pico: 'lnbc9678785340p1pwmna7lpp5gc3xfm08u9qy06djf8dfflhugl6p7lgza6dsjxq454gxhj9t7a0sd8dgfkx7cmtwd68yetpd5s9xar0wfjn5gpc8qhrsdfq24f5ggrxdaezqsnvda3kkum5wfjkzmfqf3jkgem9wgsyuctwdus9xgrcyqcjcgpzgfskx6eqf9hzqnteypzxz7fzypfhg6trddjhygrcyqezcgpzfysywmm5ypxxjemgw3hxjmn8yptk7untd9hxwg3q2d6xjcmtv4ezq7pqxgsxzmnyyqcjqmt0wfjjq6t5v4khxsp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygsxqyjw5qcqp2rzjq0gxwkzc8w6323m55m4jyxcjwmy7stt9hwkwe2qxmy8zpsgg7jcuwz87fcqqeuqqqyqqqqlgqqqqn3qq9q9qrsgqrvgkpnmps664wgkp43l22qsgdw4ve24aca4nymnxddlnp8vh9v2sdxlu5ywdxefsfvm0fq3sesf08uf6q9a2ke0hc9j6z6wlxg5z5kqpu2v9wz',
  /** 25 milli-bitcoin, with fields a reader must ignore. */
  ignoredFields:
    'lnbc25m1pvjluezpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5vdhkven9v5sxyetpdeessp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygs9q5sqqqqqqqqqqqqqqqqsgq2qrqqqfppnqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqcsenjd934c02h7v9deyju0t43ye2y38nd2h2wr0ykzlqs7v873jkvvg36kfwwmp9lftrn8a3gp4ax52zpvyc7quffgjjj7avx7we9zcp3dce9d',
} as const;

/** Invalid invoices of the specification ("Examples of Invalid Invoices") that fail at the form this service reads. */
export const BOLT11_SPEC_INVALID = {
  checksum:
    'lnbc2500u1pvjluezpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdpquwpc4curk03c9wlrswe78q4eyqc7d8d0xqzpuyk0sg5g70me25alkluzd2x62aysf2pyy8edtjeevuv4p2d5p76r4zkmneet7uvyakky2zr4cusd45tftc9c5fh0nnqpnl2jfll544esqchsrnt',
  noSeparator:
    'pvjluezpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdpquwpc4curk03c9wlrswe78q4eyqc7d8d0xqzpuyk0sg5g70me25alkluzd2x62aysf2pyy8edtjeevuv4p2d5p76r4zkmneet7uvyakky2zr4cusd45tftc9c5fh0nnqpnl2jfll544esqchsrny',
  mixedCase:
    'LNBC2500u1pvjluezpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdpquwpc4curk03c9wlrswe78q4eyqc7d8d0xqzpuyk0sg5g70me25alkluzd2x62aysf2pyy8edtjeevuv4p2d5p76r4zkmneet7uvyakky2zr4cusd45tftc9c5fh0nnqpnl2jfll544esqchsrny',
  tooShort:
    'lnbc1pvjluezpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdpl2pkx2ctnv5sxxmmwwd5kgetjypeh2ursdae8g6na6hlh',
  multiplier:
    'lnbc2500x1pvjluezpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpusp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygs9qrsgqrrzc4cvfue4zp3hggxp47ag7xnrlr8vgcmkjxk3j5jqethnumgkpqp23z9jclu3v0a7e0aruz366e9wqdykw6dxhdzcjjhldxq0w6wgqcnu43j',
  subMillisatoshi:
    'lnbc2500000001p1pvjluezpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpusp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygs9qrsgq0lzc236j96a95uv0m3umg28gclm5lqxtqqwk32uuk4k6673k6n5kfvx3d2h8s295fad45fdhmusm8sjudfhlf6dcsxmfvkeywmjdkxcp99202x',
} as const;

/**
 * An invoice the specification calls invalid for its content (no payment secret): the form is whole, so this service
 * reads it, and the SDK in the sync service refuses it when it prepares the payment.
 */
export const BOLT11_SPEC_NO_SECRET =
  'lnbc20m1pvjluezpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqhp58yjmdan79s6qqdhdzgynm4zwqd5d7xmw5fk98klysy043l2ahrqs9qrsgq7ea976txfraylvgzuxs8kgcw23ezlrszfnh8r6qtfpr6cxga50aj6txm9rxrydzd06dfeawfk6swupvz4erwnyutnjq7x39ymw6j38gp49qdkj';
