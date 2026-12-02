/**
 * The only paths the unauthenticated `GET /v1/wallet/esplora/:blockchain/*` answers (from the database), compared
 * exactly. The app and @dfx.swiss/wallet read every address, UTXO, transaction, and fee through the session routes
 * `/v1/wallet/bitcoin/:blockchain/*`; the public route (`WalletApi.esplora` of @dfx.swiss/core) is documented with
 * `blocks/tip/height`. These paths say nothing about a wallet and have a small answer of fixed size.
 */
export const PUBLIC_ESPLORA_PATHS: ReadonlySet<string> = new Set([
  'blocks/tip/height',
  'blocks/tip/hash',
  'fee-estimates',
]);

export function isPublicEsploraPath(path: string): boolean {
  return PUBLIC_ESPLORA_PATHS.has(path);
}

export function isValidEsploraPath(path: string): boolean {
  if (!path || path.startsWith('/')) {
    return false;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return false;
  }
  if (path.includes('..') || decoded.includes('..')) {
    return false;
  }
  if (
    /^[a-z][a-z0-9+.-]*:/i.test(path) ||
    /^[a-z][a-z0-9+.-]*:/i.test(decoded) ||
    path.startsWith('//') ||
    decoded.startsWith('//')
  ) {
    return false;
  }
  try {
    const base = new URL('https://wallet.invalid/');
    const joined = new URL(path, base);
    return joined.origin === base.origin;
  } catch {
    return false;
  }
}

export function isValidEsploraQuery(query: string): boolean {
  if (!query) {
    return true;
  }
  if (!query.startsWith('?')) {
    return false;
  }
  const suffix = query.slice(1);
  if (!suffix || suffix.includes('..') || suffix.includes('\\')) {
    return false;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(suffix);
  } catch {
    return false;
  }
  return !decoded.includes('..') && !decoded.includes('\\') && !/^[a-z][a-z0-9+.-]*:/i.test(decoded);
}
