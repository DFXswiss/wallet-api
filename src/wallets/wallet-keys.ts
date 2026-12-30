import { HDKey } from '@scure/bip32';
import * as btc from '@scure/btc-signer';
import { walletError } from '../common/wallet-error';
import type { BitcoinAddressType, BitcoinNetwork } from '../bitcoin/bitcoin-network';
import {
  DescriptorScriptType,
  WalletDescriptor,
  descriptorChecksum,
  normalizedDescriptor,
  parseWalletDescriptor,
  DESCRIPTOR_SCRIPT_TYPES,
} from '../bitcoin/chain/wallet-descriptor';
import { base58check } from '../encrypted-secret/plaintext-secret';

/**
 * Keys of the wallets of README section "Wallets": the parsing of an extended public key into the account descriptor
 * the sync service watches, and the addresses of the public key of a private-key wallet. The refusal of every private
 * key, seed, or private extended key in a request is the one detector of `src/encrypted-secret/plaintext-secret.ts`
 * (`PlaintextSecretGuard`). Pure computation: nothing here reaches anything but memory.
 */

/** A serialized BIP-32 key: version 4, depth 1, parent fingerprint 4, child number 4, chain code 32, key 33. */
const EXTENDED_KEY_BYTES = 78;

/**
 * Version bytes of the public extended keys accepted (SLIP-132): `xpub`, `ypub`, `zpub` on mainnet and `tpub`, `upub`,
 * `vpub` on the test networks. `ypub`/`upub` name BIP-49 (P2SH-P2WPKH) and `zpub`/`vpub` BIP-84 (P2WPKH); `xpub` and
 * `tpub` name no script type.
 */
const PUBLIC_VERSIONS: ReadonlyMap<number, { mainnet: boolean; scriptType?: DescriptorScriptType }> = new Map([
  [0x0488b21e, { mainnet: true }],
  [0x049d7cb2, { mainnet: true, scriptType: 'sh-wpkh' as const }],
  [0x04b24746, { mainnet: true, scriptType: 'wpkh' as const }],
  [0x043587cf, { mainnet: false }],
  [0x044a5262, { mainnet: false, scriptType: 'sh-wpkh' as const }],
  [0x045f1cf6, { mainnet: false, scriptType: 'wpkh' as const }],
]);

/** `xpub` and `tpub`, the only versions the stored descriptor uses. */
const STORED_VERSIONS = {
  main: { private: 0x0488ade4, public: 0x0488b21e },
  test: { private: 0x04358394, public: 0x043587cf },
};

/** The BIP-44 purpose of each script type, and back. */
const PURPOSES: Readonly<Record<DescriptorScriptType, number>> = Object.freeze({
  wpkh: 84,
  tr: 86,
  'sh-wpkh': 49,
  pkh: 44,
});

const WRAPPERS: Readonly<Record<DescriptorScriptType, [string, string]>> = Object.freeze({
  wpkh: ['wpkh(', ')'],
  tr: ['tr(', ')'],
  'sh-wpkh': ['sh(wpkh(', '))'],
  pkh: ['pkh(', ')'],
});

/** `[fingerprint/purpose'/coin'/account']KEY`, the origin optional; hardened steps written `'`, `h`, or `H`. */
const EXTENDED_KEY_PATTERN =
  /^(?:\[([0-9a-fA-F]{8})\/([0-9]+)['hH]\/([0-9]+)['hH]\/([0-9]+)['hH]\])?([1-9A-HJ-NP-Za-km-z]{100,120})$/;

const HARDENED = 0x80000000;

function keyInvalid(): never {
  throw walletError(400, 'ExtendedKeyInvalid');
}

export type ParsedExtendedKey = {
  /** The stored form of the account descriptor (README, `POST descriptor`), with its checksum. */
  descriptor: string;
  parsed: WalletDescriptor;
};

/**
 * Parses an extended public key of an account (depth 3) into the account descriptor of its script type
 * (`wpkh`, `tr`, `sh-wpkh`, `pkh`) for receive and change. The script type comes from the purpose of the origin when
 * there is one, else from the SLIP-132 version (`ypub`/`upub`: `sh-wpkh`, `zpub`/`vpub`: `wpkh`), else from
 * `scriptType`, else it is `pkh` (an `xpub` or `tpub` without origin, BIP-44). Every source given must agree. Without
 * origin the descriptor gets the fingerprint `00000000` and the account number of the key's child number, which must
 * be hardened. The key must be of the network (mainnet keys on `Bitcoin` only). 400 `ExtendedKeyInvalid` otherwise.
 */
export function parseExtendedKey(network: BitcoinNetwork, raw: string, scriptType?: string): ParsedExtendedKey {
  if (scriptType !== undefined && !DESCRIPTOR_SCRIPT_TYPES.includes(scriptType as DescriptorScriptType)) {
    keyInvalid();
  }
  const match = EXTENDED_KEY_PATTERN.exec(raw.trim());
  const bytes = match ? base58check(match[5]) : undefined;
  const version = bytes?.length === EXTENDED_KEY_BYTES ? PUBLIC_VERSIONS.get(bytes.readUInt32BE(0)) : undefined;
  const mainnet = network.params.bech32 === 'bc';
  if (!match || !bytes || !version || version.mainnet !== mainnet || bytes[4] !== 3) {
    keyInvalid();
  }
  const fromOrigin =
    match[2] === undefined ? undefined : DESCRIPTOR_SCRIPT_TYPES.find((t) => PURPOSES[t] === +match[2]);
  if (match[2] !== undefined && !fromOrigin) {
    keyInvalid();
  }
  const sources = [fromOrigin, version.scriptType, scriptType as DescriptorScriptType | undefined].filter(
    (source): source is DescriptorScriptType => source !== undefined,
  );
  if (new Set(sources).size > 1) {
    keyInvalid();
  }
  const type = sources[0] ?? 'pkh';
  let key: HDKey;
  try {
    key = new HDKey({
      versions: mainnet ? STORED_VERSIONS.main : STORED_VERSIONS.test,
      depth: 3,
      parentFingerprint: bytes.readUInt32BE(5),
      index: bytes.readUInt32BE(9),
      chainCode: bytes.subarray(13, 45),
      publicKey: bytes.subarray(45, 78),
    });
  } catch {
    keyInvalid();
  }
  if (match[2] === undefined && key.index < HARDENED) {
    keyInvalid();
  }
  const fingerprint = match[1] ?? '00000000';
  const coin = match[3] ?? (mainnet ? '0' : '1');
  const account = match[4] ?? String(key.index - HARDENED);
  const [open, close] = WRAPPERS[type];
  const text = `${open}[${fingerprint}/${PURPOSES[type]}h/${coin}h/${account}h]${key.publicExtendedKey}/<0;1>/*${close}`;
  try {
    return { descriptor: normalizedDescriptor(text), parsed: parseWalletDescriptor(text, network, [type]) };
  } catch {
    keyInvalid();
  }
}

/**
 * The script types an extended public key admits (`POST wallets/xpub/candidates`), each with its account descriptor
 * as `parseExtendedKey` stores it: the one the origin's purpose or the SLIP-132 version fixes, else all four (`wpkh`,
 * `tr`, `sh-wpkh`, `pkh`, in that order) for an `xpub` or `tpub` without origin. 400 `ExtendedKeyInvalid` as
 * `parseExtendedKey`.
 */
export function extendedKeyCandidates(network: BitcoinNetwork, raw: string): ParsedExtendedKey[] {
  // Throws for a key no script type takes: the refusal of `parseExtendedKey` itself.
  const own = parseExtendedKey(network, raw);
  return DESCRIPTOR_SCRIPT_TYPES.flatMap((type) => {
    if (type === own.parsed.scriptType) {
      return [own];
    }
    try {
      return [parseExtendedKey(network, raw, type)];
    } catch {
      // The origin or the version names another script type.
      return [];
    }
  });
}

/**
 * The address of a compressed public key in one script type: P2WPKH, P2TR key path with the BIP-86 tweak, P2SH-P2WPKH,
 * or P2PKH.
 */
function keyAddress(type: DescriptorScriptType, key: Uint8Array, params: BitcoinNetwork['params']): string {
  const payments = {
    wpkh: () => btc.p2wpkh(key, params),
    tr: () => btc.p2tr(key.subarray(1), undefined, params),
    'sh-wpkh': () => btc.p2sh(btc.p2wpkh(key, params), params),
    pkh: () => btc.p2pkh(key, params),
  };
  return payments[type]().address as string;
}

/**
 * The first `count` receive and then the first `count` change addresses of each candidate of `extendedKeyCandidates`,
 * the ones `deriveAddress` gives. The candidates are one account key in several script types, so the key of each index
 * is derived once for all of them: the derivation is a point multiplication, nearly the whole cost of an address.
 */
export function candidateAddresses(candidates: readonly ParsedExtendedKey[], count: number): string[][] {
  const [{ parsed: account }] = candidates;
  const keys = [0, 1].flatMap((chain) => {
    const chainKey = account.key.deriveChild(chain);
    return Array.from({ length: count }, (_v, index) => chainKey.deriveChild(index).publicKey as Uint8Array);
  });
  return candidates.map(({ parsed }) => keys.map((key) => keyAddress(parsed.scriptType, key, parsed.network.params)));
}

function descriptorInvalid(): never {
  throw walletError(400, 'DescriptorInvalid');
}

function kindNotSupported(): never {
  throw walletError(400, 'DescriptorKindNotSupported');
}

/** `sh(wpkh(KEY))` first, then `wpkh(KEY)`, `tr(KEY)`, `pkh(KEY)`: groups 1 the function, 2 the key expression. */
const SINGLE_KEY_PATTERN = /^(?:(sh\(wpkh)\((.*)\)\)|(wpkh|tr|pkh)\((.*)\))$/;

/** Any descriptor function, for the refusal of the kinds this service does not watch (multisig, `wsh`, `combo`, ...). */
const FUNCTION_PATTERN = /^[a-z_]+\(.*\)$/;

/** Another descriptor function as the argument (`wpkh(multi(...))`, `sh(wsh(...))`, miniscript `v:pk(...)`). */
const NESTED_PATTERN = /^[a-z_:]+\(/;

const CLOSING: Readonly<Record<string, string>> = Object.freeze({ ')': '(', ']': '[', '}': '{', '>': '<' });

/** Whether every `(`, `[`, `{`, and `<` of `text` is closed by its own bracket, in order, and nothing else is closed. */
function bracketsBalanced(text: string): boolean {
  const open: string[] = [];
  for (const char of text) {
    if ('([{<'.includes(char)) {
      open.push(char);
    } else if (char in CLOSING && open.pop() !== CLOSING[char]) {
      return false;
    }
  }
  return open.length === 0;
}

/** A key expression: optional `[fingerprint/steps]`, the key, and its derivation steps. */
const KEY_EXPRESSION_PATTERN =
  /^(?:\[([0-9a-fA-F]{8})((?:\/[0-9]+['hH]?)*)\])?([1-9A-HJ-NP-Za-km-z]{100,120})((?:\/[^/]+)*)$/;

/** A fixed public key (hex, also x-only) in place of an extended key: a single address, no account. */
const FIXED_KEY_PATTERN = /^(?:\[[^\]]*\])?(?:0[23][0-9a-fA-F]{64}|04[0-9a-fA-F]{128}|[0-9a-fA-F]{64})$/;

/** The derivation steps after the key that cover receive and change: `<0;1>/*`, or one chain (`0/*`, `1/*`). */
const ACCOUNT_RANGES: ReadonlySet<string> = new Set(['/<0;1>/*', '/0/*', '/1/*']);

/** Derivation steps of a valid form that this service does not watch: other chains, deeper paths, hardened `*`. */
const OTHER_RANGE_PATTERN = /^(?:\/(?:[0-9]+['hH]?|<[0-9]+(?:;[0-9]+)+>))*(?:\/\*['hH]?)?$/;

/**
 * Parses an output descriptor of one account (`POST wallets/descriptor`) into the stored form of an `xpub` wallet:
 * `wpkh(KEY)`, `tr(KEY)`, `sh(wpkh(KEY))`, or `pkh(KEY)`, where KEY is `[fingerprint/path]xpub.../<0;1>/*` (or `/0/*`,
 * `/1/*`, both stored as `<0;1>`, so receive and change are watched), the origin optional and of any path; an `xpub` on
 * `Bitcoin`, a `tpub` on the test networks, at the depth its origin names (depth 3 without origin). An optional
 * `#checksum` must be right. A descriptor that `POST wallets/xpub` could store as well (no origin, or the account path
 * `purpose'/coin'/account'` of its script type and network) is stored exactly as that route stores it, so both routes
 * find the same wallet. 400 `DescriptorChecksumInvalid` for a wrong checksum, 400 `DescriptorKindNotSupported` for
 * another kind (multisig, `wsh`, `sh` of anything but `wpkh`, `combo`, `raw`, `addr`, miniscript, a script tree, a
 * fixed key, a hardened wildcard, another range), 400 `DescriptorInvalid` for everything else.
 */
export function parseAccountDescriptor(network: BitcoinNetwork, raw: string): ParsedExtendedKey {
  const [body, checksum, ...rest] = raw.trim().split('#');
  if (rest.length > 0) {
    descriptorInvalid();
  }
  if (checksum !== undefined) {
    const expected = descriptorChecksum(body);
    if (expected === undefined) {
      descriptorInvalid();
    }
    if (checksum !== expected) {
      throw walletError(400, 'DescriptorChecksumInvalid');
    }
  }
  // Unbalanced brackets are no descriptor at all, before any kind is told (the patterns below are greedy).
  if (!bracketsBalanced(body)) {
    descriptorInvalid();
  }
  const single = SINGLE_KEY_PATTERN.exec(body);
  if (!single) {
    return FUNCTION_PATTERN.test(body) ? kindNotSupported() : descriptorInvalid();
  }
  const type: DescriptorScriptType =
    single[1] !== undefined ? 'sh-wpkh' : (single[3] as Exclude<DescriptorScriptType, 'sh-wpkh'>);
  const expression = single[2] ?? single[4];
  if (NESTED_PATTERN.test(expression) || /[,{}]/.test(expression) || FIXED_KEY_PATTERN.test(expression)) {
    // Another function inside, more than one key, a script tree, or a single fixed key.
    kindNotSupported();
  }
  const match = KEY_EXPRESSION_PATTERN.exec(expression);
  if (!match) {
    descriptorInvalid();
  }
  const [, fingerprint, originPath, extendedKey, range] = match;
  if (!ACCOUNT_RANGES.has(range)) {
    return OTHER_RANGE_PATTERN.test(range) ? kindNotSupported() : descriptorInvalid();
  }
  const mainnet = network.params.bech32 === 'bc';
  const steps = originPath === undefined ? undefined : originPath.split('/').slice(1);
  const standard =
    steps === undefined ||
    (steps.length === 3 &&
      steps.every((step) => /['hH]$/.test(step)) &&
      parseInt(steps[0], 10) === PURPOSES[type] &&
      parseInt(steps[1], 10) === (mainnet ? 0 : 1));
  if (standard) {
    // The form `POST wallets/xpub` stores; only an `xpub` or `tpub` (a descriptor names no SLIP-132 version).
    const key = steps === undefined ? extendedKey : `[${fingerprint}${originPath}]${extendedKey}`;
    try {
      if (PUBLIC_VERSIONS.get(base58check(extendedKey)?.readUInt32BE(0) ?? 0)?.scriptType !== undefined) {
        descriptorInvalid();
      }
      return parseExtendedKey(network, key, type);
    } catch {
      descriptorInvalid();
    }
  }
  // Any other origin path: the key at the depth the origin names (`parseWalletDescriptor` with `anyOrigin`).
  const [open, close] = WRAPPERS[type];
  const text = `${open}[${fingerprint}${originPath}]${extendedKey}/<0;1>/*${close}`;
  try {
    return {
      descriptor: normalizedDescriptor(text),
      parsed: parseWalletDescriptor(text, network, [type], { anyOrigin: true }),
    };
  } catch {
    descriptorInvalid();
  }
}

/** One fixed address of a wallet with its script type and, for a private-key wallet, its single-key descriptor. */
export type FixedAddress = {
  address: string;
  scriptType: DescriptorScriptType | Extract<BitcoinAddressType, 'sh' | 'wsh'>;
  descriptor: string | null;
};

const COMPRESSED_KEY_PATTERN = /^0[23][0-9a-f]{64}$/;
const UNCOMPRESSED_KEY_PATTERN = /^04[0-9a-f]{128}$/;

function withChecksum(body: string): string {
  return `${body}#${descriptorChecksum(body)}`;
}

/**
 * The addresses of the public key of a private-key wallet, one per script type, with their single-key descriptors: a
 * compressed key (33 bytes, hex, lower case) gives P2WPKH (`wpkh(K)`), P2TR key path with the BIP-86 tweak (`tr(X)`,
 * X the x coordinate), P2SH-P2WPKH (`sh(wpkh(K))`), and P2PKH (`pkh(K)`); an uncompressed key (65 bytes) only P2PKH,
 * the one type that takes it. 400 `PublicKeyInvalid` for anything else, also a point not on the curve.
 */
export function publicKeyAddresses(network: BitcoinNetwork, raw: string): FixedAddress[] {
  const params = network.params;
  try {
    if (COMPRESSED_KEY_PATTERN.test(raw)) {
      const key = Buffer.from(raw, 'hex');
      return DESCRIPTOR_SCRIPT_TYPES.map((type) => {
        const [open, close] = WRAPPERS[type];
        return {
          address: keyAddress(type, key, params),
          scriptType: type,
          descriptor: withChecksum(`${open}${type === 'tr' ? raw.slice(2) : raw}${close}`),
        };
      });
    }
    if (UNCOMPRESSED_KEY_PATTERN.test(raw)) {
      const key = Buffer.from(raw, 'hex');
      return [
        {
          address: btc.p2pkh(key, params).address as string,
          scriptType: 'pkh',
          descriptor: withChecksum(`pkh(${raw})`),
        },
      ];
    }
  } catch {
    // A point that is not on the curve.
  }
  throw walletError(400, 'PublicKeyInvalid');
}
