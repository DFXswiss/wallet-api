import { bech32Residue, bech32Words } from '../addresses/spark-address';

/**
 * Reads the text of a QR code or a paste as an LNURL-pay target (docs/spark-scan-to-pay.md): an LNURL in bech32
 * (LUD-01), an `lnurlp://` URI (LUD-17), a Lightning address (LUD-16), an HTTPS link that carries an LNURL in its
 * `lightning` parameter (the LUD-01 fallback, as the DFX payment page `https://app.dfx.swiss/pl?lightning=LNURL1…`),
 * or a DFX API payment-link URL (`/v1/lnurlp/<id>`, `/v1/plp`, `/v1/paymentLink/payment`). Pure: it reaches nothing.
 */
export type LnurlTarget = {
  kind: 'lnurlPay' | 'lightningAddress';
  /** The URL of the pay request, as the link names it. */
  url: URL;
  /** For a Lightning address: the address in lower case. */
  address?: string;
};

/**
 * `target` for an LNURL-pay target; `notPay` for an LNURL the wallet recognises but never pays: LNURL-withdraw
 * (vouchers, refused as `DestinationUnsupported` by the owner's decision), LNURL-auth and LNURL-channel; `malformed`
 * for text in an LNURL form whose content is broken (checksum, no URL). Undefined for text in no LNURL form.
 */
export type LnurlRead = { target: LnurlTarget } | { refused: 'notPay' | 'malformed' } | undefined;

const LNURL_HRP = 'lnurl';
const BECH32_RESIDUE = 1;
const CHECKSUM_WORDS = 6;
const BECH32_LNURL = /^lnurl1[02-9ac-hj-np-z]+$/;
const NOT_PAY_SCHEMES = /^(?:lnurlw|lnurlc|keyauth):\/\//i;
const PAY_SCHEME = /^lnurlp:\/\//i;
const LIGHTNING_ADDRESS = /^([a-z0-9._+-]+)@([a-z0-9-]+(?:\.[a-z0-9-]+)+)$/;
/** The `tag` query values of LNURLs that are no pay request (LUD-04 login, LUD-08 fast withdraw, LUD-07 channel). */
const NOT_PAY_TAGS = new Set(['withdrawRequest', 'login', 'channelRequest']);
const DFX_PAY_PATH = /^\/v1\/(?:lnurlp\/[A-Za-z0-9_-]+|plp|paymentLink\/payment)$/;
/** The pay requests of {@link DFX_PAY_PATH} that are an OpenCryptoPay link; the same in JavaScript and in Postgres. */
const OPEN_CRYPTO_PAY_ROUTES = '/v1/(?:lnurlp/plp?_[A-Za-z0-9_-]+|plp|paymentLink/payment)';
const OPEN_CRYPTO_PAY_PATH = new RegExp(`^${OPEN_CRYPTO_PAY_ROUTES}$`);
/** {@link openCryptoPayTarget} for a target as stored (`URL.toString()`), as a pattern for SQL. */
export const OPEN_CRYPTO_PAY_TARGET_PATTERN = `^https?://[^/?#]+${OPEN_CRYPTO_PAY_ROUTES}(?:[?#]|$)`;
/** The callback of a DFX pay request, `/v1/lnurlp/cb/<id>` (createPayRequest of the DFX API's payment links). */
const DFX_CALLBACK_PATH = /^\/v1\/lnurlp\/cb\/[A-Za-z0-9_-]+$/;
/** Where a DFX payment link takes a signed transaction, `/v1/lnurlp/tx/<id>`, beside its callback. */
const DFX_TRANSACTION_PATH = /^\/v1\/lnurlp\/tx\/[A-Za-z0-9_-]+$/;
/** The id of a DFX pay request URL `…/lnurlp/<id>` or its callback `…/lnurlp/cb/<id>` (a link `pl_…`, a payment `plp_…`). */
const LNURLP_ID = /\/lnurlp\/(?:cb\/)?([A-Za-z0-9_-]+)$/;

/** The URL in an LNURL (bech32 of any length, all lower or all upper case); undefined when it is broken. */
export function decodeLnurl(text: string): URL | undefined {
  const lower = text.toLowerCase();
  if ((text !== lower && text !== text.toUpperCase()) || !BECH32_LNURL.test(lower)) {
    return undefined;
  }
  const words = bech32Words(lower.slice(LNURL_HRP.length + 1)) as number[];
  if (words.length <= CHECKSUM_WORDS || bech32Residue(LNURL_HRP, words) !== BECH32_RESIDUE) {
    return undefined;
  }
  const bytes: number[] = [];
  let accumulator = 0;
  let bits = 0;
  for (const word of words.slice(0, -CHECKSUM_WORDS)) {
    accumulator = (accumulator << 5) | word;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((accumulator >> bits) & 0xff);
    }
  }
  // BIP-173: at most four bits of padding, all zero.
  if (bits > 4 || (accumulator & ((1 << bits) - 1)) !== 0) {
    return undefined;
  }
  return parseHttpUrl(new TextDecoder('utf-8', { fatal: false }).decode(Uint8Array.from(bytes)));
}

function parseHttpUrl(text: string): URL | undefined {
  try {
    const url = new URL(text);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url : undefined;
  } catch {
    return undefined;
  }
}

/** An LNURL's URL as a target, or `notPay` when its `tag` names another kind of LNURL. */
function urlTarget(url: URL): LnurlRead {
  const tag = url.searchParams.get('tag');
  if (tag !== null && NOT_PAY_TAGS.has(tag)) {
    return { refused: 'notPay' };
  }
  return { target: { kind: 'lnurlPay', url } };
}

function bech32Target(text: string): LnurlRead {
  const url = decodeLnurl(text);
  return url ? urlTarget(url) : { refused: 'malformed' };
}

/**
 * The longest target (the URL of the pay request as stored, `URL.toString()`, percent-encoded) and the longest Lightning
 * address a lookup holds: the limit of the columns `target` and `address` of the table `lnurl_lookup`
 * (`LNURL_LOOKUP_MAX_TARGET` of its migration).
 */
export const LNURL_TARGET_MAX_LENGTH = 2048;

/** True when the target fits a lookup: its normalised URL and its address are no longer than the table holds. */
export function lnurlTargetFits(target: LnurlTarget): boolean {
  return (
    target.url.toString().length <= LNURL_TARGET_MAX_LENGTH &&
    (target.address === undefined || target.address.length <= LNURL_TARGET_MAX_LENGTH)
  );
}

/**
 * Reads `raw` (surrounding white space and a `lightning:` prefix are dropped). A target whose normalised form is longer
 * than a lookup holds ({@link lnurlTargetFits}) is `malformed`: it is refused before anything is stored.
 */
export function readLnurlTarget(raw: string): LnurlRead {
  const read = readLnurlText(raw);
  return read && 'target' in read && !lnurlTargetFits(read.target) ? { refused: 'malformed' } : read;
}

function readLnurlText(raw: string): LnurlRead {
  const text = raw.trim().replace(/^lightning:/i, '');
  if (BECH32_LNURL.test(text.toLowerCase())) {
    return bech32Target(text);
  }
  if (NOT_PAY_SCHEMES.test(text)) {
    return { refused: 'notPay' };
  }
  if (PAY_SCHEME.test(text)) {
    const url = parseHttpUrl(text.replace(PAY_SCHEME, 'https://'));
    return url ? urlTarget(url) : { refused: 'malformed' };
  }
  const address = LIGHTNING_ADDRESS.exec(text.toLowerCase());
  if (address) {
    // A domain the URL parser refuses (its last label a number, as `a@b.7` or `x@y.0x1`) names no server: such an
    // address is malformed, never an uncaught error.
    const url = parseHttpUrl(`https://${address[2]}/.well-known/lnurlp/${address[1]}`);
    return url ? { target: { kind: 'lightningAddress', url, address: address[0] } } : { refused: 'malformed' };
  }
  const url = /^https?:\/\//i.test(text) ? parseHttpUrl(text) : undefined;
  if (!url) {
    return undefined;
  }
  const embedded = url.searchParams.get('lightning');
  if (embedded !== null) {
    return BECH32_LNURL.test(embedded.toLowerCase()) ? bech32Target(embedded) : { refused: 'malformed' };
  }
  return DFX_PAY_PATH.test(url.pathname) ? urlTarget(url) : undefined;
}

/**
 * True for a path of the public `lnurlp` routes of the DFX API, the only paths the sync service requests on a listed DFX
 * host (src/config/lnurl-hosts.ts): a pay request (`/v1/lnurlp/<id>`, `/v1/plp`, `/v1/paymentLink/payment`, the forms a
 * DFX payment link names) and its callback (`/v1/lnurlp/cb/<id>`). Any other path of the same host, an API route with a
 * login included, is never requested.
 */
export function dfxLnurlpPath(pathname: string): boolean {
  return DFX_PAY_PATH.test(pathname) || dfxCallbackPath(pathname);
}

/**
 * True only for the callback route of a DFX pay request, `/v1/lnurlp/cb/<id>`: the one path the DFX API builds a
 * callback on (`${Config.url()}/lnurlp/cb/${id}`), and the only one the resolver follows as a callback. A pay request
 * path (`/v1/lnurlp/<id>`, `/v1/plp`, `/v1/paymentLink/payment`) is no callback.
 */
export function dfxCallbackPath(pathname: string): boolean {
  return DFX_CALLBACK_PATH.test(pathname);
}

/**
 * True only for the route that takes the signed transaction of an OpenCryptoPay payment, `/v1/lnurlp/tx/<id>`. The sync
 * service requests it for a transaction the user confirmed (`LnurlHostList.handover`); it is no target of a link.
 */
export function dfxTransactionPath(pathname: string): boolean {
  return DFX_TRANSACTION_PATH.test(pathname);
}

/** The id of a DFX pay request URL `…/lnurlp/<id>` or `…/lnurlp/cb/<id>`; undefined for every other URL. */
export function lnurlpId(url: URL): string | undefined {
  return LNURLP_ID.exec(url.pathname)?.[1];
}

/**
 * True for a pay request URL of a listed DFX API host that is an OpenCryptoPay link: `/v1/lnurlp/<id>` with the id of a
 * payment link (`pl_…`) or of a payment (`plp_…`), `/v1/plp` and `/v1/paymentLink/payment`. The DFX API answers these,
 * and only these, with a quote and transfer amounts; every other id is a plain LNURL-pay (a Lightning deposit). Decided
 * from the URL alone, so the switch of a target is known before anything is stored or requested. The caller has checked
 * the host: the same path of a third-party server is no OpenCryptoPay link.
 */
export function openCryptoPayTarget(url: URL): boolean {
  return OPEN_CRYPTO_PAY_PATH.test(url.pathname);
}

/** Which targets are paid: OpenCryptoPay links (feature `openCryptoPay`), and all others (lookup `lnurl`). */
export type LnurlTargetSwitches = Readonly<{ lnurl: boolean; openCryptoPay: boolean }>;

/** Whether the switch of a target of a listed DFX API host is on. */
export function dfxTargetEnabled(url: URL, switches: LnurlTargetSwitches): boolean {
  return openCryptoPayTarget(url) ? switches.openCryptoPay : switches.lnurl;
}
