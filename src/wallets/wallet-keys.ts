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
      const xOnly = raw.slice(2);
      return [
        {
          address: btc.p2wpkh(key, params).address as string,
          scriptType: 'wpkh',
          descriptor: withChecksum(`wpkh(${raw})`),
        },
        {
          address: btc.p2tr(key.subarray(1), undefined, params).address as string,
          scriptType: 'tr',
          descriptor: withChecksum(`tr(${xOnly})`),
        },
        {
          address: btc.p2sh(btc.p2wpkh(key, params), params).address as string,
          scriptType: 'sh-wpkh',
          descriptor: withChecksum(`sh(wpkh(${raw}))`),
        },
        {
          address: btc.p2pkh(key, params).address as string,
          scriptType: 'pkh',
          descriptor: withChecksum(`pkh(${raw})`),
        },
      ];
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
