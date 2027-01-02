import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { walletError } from '../common/wallet-error';
import { WalletFamilies } from '../config/wallet-families';
import { WalletNetworks } from '../config/wallet-networks';
import { WalletFeatures } from '../config/wallet-features';
import { WalletLifetimes } from '../config/wallet-lifetimes';
import { MAX_REQUESTED_ADDRESSES_PER_ACCOUNT, MAX_WALLET_ADDRESSES } from '../bitcoin/bitcoin-limits';
import { BitcoinNetwork, bitcoinNetwork, decodeDestination } from '../bitcoin/bitcoin-network';
import { chainNetwork } from '../bitcoin/chain/chain-networks';
import { MAX_DESCRIPTOR_LENGTH } from '../bitcoin/chain/chain.service';
import { deviceAccountDescriptor, keyProofMessage } from '../bitcoin/chain/device-account';
import {
  DESCRIPTOR_SCRIPT_TYPES,
  DescriptorScriptType,
  accountKeyId,
  descriptorAccountKey,
  descriptorScriptType,
  parseWalletDescriptor,
} from '../bitcoin/chain/wallet-descriptor';
import { DerivedAddresses, RequestAddresses, deriveOnce } from '../bitcoin/chain/xpub-wallet';
import { verifySignedMessage } from '../bitcoin/signed-message';
import {
  ACCEPTED_SLOT_KINDS,
  ALL_SLOT_KINDS,
  MAX_SLOTS_PER_SECRET,
  parsePayload,
  parseSecretId,
  parseSlot,
  parseSlots,
} from '../encrypted-secret/encrypted-secret.format';
import {
  EncryptedSecretStore,
  SecretRefusal,
  StoredSecret,
  StoredSlot,
} from '../encrypted-secret/encrypted-secret.store';
import { MAX_WALLET_NAME_LENGTH } from '../migrations/1799170000000-WalletSettingsNames';
import {
  FixedAddress,
  ParsedExtendedKey,
  candidateAddresses,
  extendedKeyCandidates,
  parseAccountDescriptor,
  parseExtendedKey,
  publicKeyAddresses,
} from './wallet-keys';
import {
  ReceiveMissing,
  ReceiveAddress,
  ReceiveView,
  deriveLacking,
  readFailed,
  receiveAddress,
} from './receive-address';
import {
  WalletAddressRow,
  WalletDescriptorRow,
  WalletRefusal,
  WalletRow,
  WalletsStore,
  XpubWalletRow,
} from './wallets.store';

/** Watch-only wallets (`xpub` and `address`) one wallet account may hold, over all blockchains. */
export const MAX_WATCH_WALLETS_PER_ACCOUNT = 20;
/** Private-key wallets one wallet account may hold, over all blockchains. */
export const MAX_PRIVATE_KEY_WALLETS_PER_ACCOUNT = 20;
/** Longest `extendedKey` accepted (an origin and a key take about 130 characters). */
export const MAX_EXTENDED_KEY_LENGTH = 200;

/** Receive and change addresses of each candidate `POST wallets/xpub/candidates` requests and reads. */
export const CANDIDATE_ADDRESSES_PER_CHAIN = 10;

/** One script type of an extended public key and what the account sees of its first addresses. */
export type XpubCandidate = {
  scriptType: DescriptorScriptType;
  /** The account descriptor `POST wallets/xpub` (with this `scriptType`) and `POST wallets/descriptor` store. */
  descriptor: string;
  state: 'syncing' | 'used' | 'unused';
  /** The distinct transactions of its addresses the account sees. */
  txCount: number;
  /** Satoshis of its addresses the account sees. */
  balance: { confirmed: number; unconfirmed: number; total: number };
};

/** The id of the passkey wallet in the wallet list and the wallet routes. */
export const PASSKEY_WALLET_ID = 'passkey';

/** Every kind of the wallet list, in the order of README.md, "Wallets". */
export const WALLET_KINDS = ['passkey', 'seed', 'private-key', 'xpub', 'address'] as const;
export type WalletKind = (typeof WALLET_KINDS)[number];
/** The query parameters of `GET /v1/wallet/wallets` as they arrive, checked by `WalletsService.list`. */
export type WalletListQuery = { kind?: unknown; blockchain?: unknown };
/** The checked filter of the wallet list; an absent field is no filter. */
type WalletFilter = { kind?: WalletKind; blockchain?: string };
export type WalletSyncState = 'none' | 'syncing' | 'synced' | 'error';
/** Why a wallet, or some of its coins, cannot be spent with this service. */
export type ReadOnlyReason = 'WatchOnly' | 'ScriptTypeNotSpendable';

export type WalletView = {
  id: string;
  kind: WalletKind;
  createdAt: string;
  blockchains: string[];
  watchOnly: boolean;
  /** The script types `POST prepare` spends for this wallet: `wpkh` (P2WPKH) where the wallet has it. */
  spendableScriptTypes: string[];
  /**
   * Null when every address and descriptor of the wallet is of a spendable script type (`wpkh`); `WatchOnly` for a
   * watch-only wallet (no bound `xpub` wallet); `ScriptTypeNotSpendable` when it has addresses or descriptors of other types, whatever their coins.
   */
  readOnlyReason: ReadOnlyReason | null;
  syncState: WalletSyncState;
  /** The account descriptor of an `xpub` wallet (its addresses are derived by this service); null otherwise. */
  descriptor: string | null;
  /** The registered descriptors of the passkey wallet or an imported seed (scanned by the sync service). */
  descriptors: {
    descriptorId: string;
    blockchain: string;
    descriptor: string;
    scriptType: string;
    scannedAt: string | null;
  }[];
  /** The fixed addresses of a private-key, address, or `xpub` wallet (`chain` and `index` for an `xpub` wallet). */
  addresses: {
    blockchain: string;
    address: string;
    scriptType: string;
    descriptor: string | null;
    chain: number | null;
    index: number | null;
    syncing: boolean;
    /** Only in an `xpub` wallet: whether the account sees a transaction of the address, in the mempool or in a block. */
    used?: boolean;
  }[];
  /** Only an `xpub` wallet: its next receive address, or null with the reason in `receiveMissing`. */
  receive?: ReceiveAddress | null;
  receiveMissing?: ReceiveMissing | null;
  /** Only an `xpub` wallet that can be a device account: whether a proof of its key bound it to this account. */
  device?: { bound: boolean };
  /** The device's ciphertext of an imported seed or a private key (README, "Imported seeds"); null otherwise. */
  secret: Pick<StoredSecret, 'payload' | 'slots'> | null;
  /**
   * Feature `walletNames`: the name of an `xpub` or `address` wallet, null for none and for every other kind. Absent
   * while the feature is off.
   */
  name?: string | null;
};

/** The challenge of a proof as `POST wallets/:id/device/challenge` answers it. */
export type DeviceChallenge = { challengeId: string; message: string; expiresAt: string };

/** Any control character (Unicode category Cc): refused in a wallet name. */
const CONTROL_CHARACTER = /\p{Cc}/u;

/**
 * A wallet name of a request (feature `walletNames`): null stays null (no name); a string is trimmed and must then
 * have 1 to 64 characters (code points, as the column counts them) and no control character. Anything else answers 400
 * `WalletNameInvalid`.
 */
export function parseWalletName(value: unknown): string | null {
  if (value === null) {
    return null;
  }
  if (typeof value !== 'string') {
    throw walletError(400, 'WalletNameInvalid');
  }
  const name = value.trim();
  const length = [...name].length;
  if (length < 1 || length > MAX_WALLET_NAME_LENGTH || CONTROL_CHARACTER.test(name)) {
    throw walletError(400, 'WalletNameInvalid');
  }
  return name;
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** The one script type `POST prepare` spends (the device signs P2WPKH inputs only). */
const SPENDABLE = 'wpkh';

const SECRET_ANSWERS: Readonly<Record<SecretRefusal, [number, string]>> = Object.freeze({
  'id-taken': [409, 'EncryptedSecretIdTaken'],
  'too-many': [409, 'TooManyWallets'],
  'credential-not-owned': [400, 'CredentialNotOwned'],
  'slot-exists': [409, 'SlotExists'],
  'too-many-slots': [409, 'TooManySlots'],
  'slot-not-found': [404, 'SlotNotFound'],
  'last-slot': [409, 'LastSlot'],
  'payment-pending': [409, 'WalletPaymentPending'],
  // Also another account's id, so the answer tells nothing about other accounts.
  'not-found': [404, 'WalletNotFound'],
  // Refusals of the password wallet's writes (a `wallet-seed`, a password change), which the wallet routes never make.
  'protection-mismatch': [409, 'SeedProtectionMismatch'],
  'passphrase-mismatch': [409, 'PassphraseSlotsMismatch'],
});

const WALLET_ANSWERS: Readonly<Record<WalletRefusal, [number, string]>> = Object.freeze({
  'too-many': [409, 'TooManyWallets'],
  'too-many-addresses': [409, 'TooManyAddresses'],
  'address-in-wallet': [409, 'AddressInOtherWallet'],
  'registered-in-account': [409, 'DescriptorRegisteredInAccount'],
});

/** The answer of each refusal of the stores. */
const ANSWERS: Readonly<Record<SecretRefusal | WalletRefusal, [number, string]>> = Object.freeze({
  ...SECRET_ANSWERS,
  ...WALLET_ANSWERS,
});

function refused(refusal: SecretRefusal | WalletRefusal): never {
  const [status, code] = ANSWERS[refusal];
  throw walletError(status, code);
}

/** Whether `result` is a refusal of a store rather than the id of a stored wallet (ids are UUIDs). */
function isRefusal(result: string): result is SecretRefusal | WalletRefusal {
  return Object.hasOwn(ANSWERS, result);
}

/** A wallet id of the path: a lower-case UUID, else no wallet of the account (404 `WalletNotFound`). */
function pathId(raw: string, code: 'WalletNotFound' | 'SlotNotFound' = 'WalletNotFound'): string {
  try {
    return parseSecretId(raw);
  } catch {
    throw walletError(404, code);
  }
}

/** The wallet `id` of a list; 404 `WalletNotFound` when it is not there any more. */
function found({ items }: { items: WalletView[] }, id: string): WalletView {
  const item = items.find((entry) => entry.id === id);
  if (!item) {
    throw walletError(404, 'WalletNotFound');
  }
  return item;
}

/** The script type of a decoded address: the address types of `bitcoin-network`. */
function addressScriptType(type: string): FixedAddress['scriptType'] {
  return type as FixedAddress['scriptType'];
}

/**
 * The receive address of an `xpub` wallet from its addresses and what the account sees of one another wallet of it holds
 * (`receiveAddress`). `derived` holds what the request derived for the wallet, of both chains every address its top-up
 * found missing; without a top-up (`toppedUp` false) what an earlier one stored (`readHeld`), and the rest is derived here,
 * as far as its bound allows (`deriveLacking`). Then `waiting` says that the wallet lacks addresses a top-up will add or
 * look at; beyond the bound no address is named, because a used one may follow. The same holds for a wallet whose top-up ended at
 * the bound of the request (`cut`).
 */
function receiveOf(
  row: WalletRow,
  addresses: readonly WalletAddressRow[],
  elsewhere: (address: string) => WalletAddressRow | undefined,
  stopped: boolean,
  derived: DerivedAddresses,
  toppedUp: boolean,
  cut: boolean,
): ReceiveView & { scanEnded: boolean; keyId: string; waiting: boolean } {
  // The descriptor was checked when the wallet was stored, on its blockchain.
  const network = bitcoinNetwork(row.blockchain) as BitcoinNetwork;
  const descriptor = parseWalletDescriptor(row.descriptor as string, network, DESCRIPTOR_SCRIPT_TYPES, {
    anyOrigin: true,
  });
  const keyId = accountKeyId(descriptor.scriptType, descriptorAccountKey(descriptor));
  const ofChain = (chain: 0 | 1) =>
    new Map(addresses.filter((entry) => entry.chain === chain).map((entry) => [entry.index as number, entry]));
  const own = ofChain(0);
  const lacking = cut
    ? 'too-many'
    : toppedUp
      ? 'held'
      : deriveLacking(descriptor, [own, ofChain(1)], elsewhere, derived);
  if (lacking === 'too-many') {
    const failed = addresses.some((entry) => readFailed(entry, row.bound));
    return {
      receive: null,
      receiveMissing: failed ? 'sync-error' : stopped ? 'address-cap' : 'scanning',
      scanEnded: false,
      keyId,
      waiting: true,
    };
  }
  const view = receiveAddress({
    descriptor,
    own,
    change: [
      ...addresses.filter((entry) => entry.chain === 1),
      ...[...derived.values()].flatMap((entry) => (entry.chain === 1 && elsewhere(entry.address)) || []),
    ],
    elsewhere,
    stopped,
    scanned: row.scannedAt !== null,
    bound: row.bound,
    derived,
  });
  return { ...view, keyId, waiting: lacking === 'waiting' };
}

function syncStateOf(descriptors: WalletDescriptorRow[], addresses: WalletAddressRow[]): WalletSyncState {
  if (descriptors.length === 0 && addresses.length === 0) {
    return 'none';
  }
  if (
    descriptors.some((row) => row.errors > 0) ||
    addresses.some((row) => (row.visible || row.refused) && row.status === 'error')
  ) {
    return 'error';
  }
  if (
    descriptors.some((row) => row.scannedAt === null || row.unsynced > 0) ||
    addresses.some((row) => !row.visible || row.status !== 'synced')
  ) {
    return 'syncing';
  }
  return 'synced';
}

/**
 * The wallets of a wallet account (README, section "Wallets"): the list with kind, networks, and sync state, the
 * watch-only wallets from addresses or an extended public key, the private-key wallets (a device-made ciphertext of
 * the key, with only the public key in plaintext), their key slots, and the removal of a wallet. Every answer comes
 * from the database of this service; the sync service watches the addresses. No private key, seed, or password ever
 * reaches it in plaintext (`PlaintextSecretGuard` refuses one in every field before this service runs).
 */
@Injectable()
export class WalletsService {
  constructor(
    private readonly config: ConfigService,
    private readonly families: WalletFamilies,
    private readonly store: WalletsStore,
    private readonly secrets: EncryptedSecretStore,
    private readonly features: WalletFeatures,
    // Required: the network policy decides what the wallet list answers (README.md, "Wallet networks").
    private readonly networks: WalletNetworks,
    private readonly lifetimes: WalletLifetimes,
  ) {}

  /**
   * The slot kinds of a private-key wallet or an imported seed on these routes, as on the imported-seed routes:
   * `passphrase` only while the feature `passwordWallet` is on, so a user whose passkey has no PRF can import a private
   * key under the personal password as well.
   */
  private kinds(): ReadonlySet<string> {
    return this.features.isEnabled('passwordWallet') ? ALL_SLOT_KINDS : ACCEPTED_SLOT_KINDS;
  }

  /** The Bitcoin network of a request: 403 `WalletFamilyDisabled` while the family is off, 404 for an unknown id. */
  private network(blockchain: string): BitcoinNetwork {
    this.families.assertEnabled('bitcoin');
    return chainNetwork(this.config.get<string>('ENVIRONMENT'), blockchain);
  }

  /**
   * The filter of the wallet list from the query (`kind`, `blockchain`), each optional. An absent or empty value is no
   * filter. `kind` is one of `WALLET_KINDS`, else 400 `WalletFilterInvalid`; `blockchain` is a network of this
   * environment as on the create routes (403 `WalletFamilyDisabled` while the family is off, 404 `EsploraNotConfigured`
   * for an unknown one). A repeated parameter (a list) answers 400 `WalletFilterInvalid`.
   */
  private filter({ kind, blockchain }: WalletListQuery): WalletFilter {
    const text = (value: unknown): string | undefined => {
      if (value === undefined || value === '') {
        return undefined;
      }
      if (typeof value !== 'string') {
        throw walletError(400, 'WalletFilterInvalid');
      }
      return value;
    };
    const filter: WalletFilter = {};
    const wantedKind = text(kind);
    if (wantedKind !== undefined) {
      if (!(WALLET_KINDS as readonly string[]).includes(wantedKind)) {
        throw walletError(400, 'WalletFilterInvalid');
      }
      filter.kind = wantedKind as WalletKind;
    }
    const wantedBlockchain = text(blockchain);
    if (wantedBlockchain !== undefined) {
      filter.blockchain = this.network(wantedBlockchain).blockchain;
    }
    return filter;
  }

  /**
   * Every wallet of the account: the passkey wallet first, then the others, oldest first; with a filter only the
   * wallets of that `kind` and those whose `blockchains` hold that `blockchain` (a wallet without a descriptor or an
   * address yet, such as a new passkey wallet, holds none). The `xpub` wallets are topped up to their gap limit first
   * (`WalletsStore.topUpXpubWallets`), whatever the filter; one the account's cap of requested addresses stops is
   * answered with `syncState` `error`.
   */
  async list(walletAccountId: string, query: WalletListQuery = {}): Promise<{ items: WalletView[] }> {
    // Checked before the top-up, so a wrong filter writes nothing.
    const filter = this.filter(query);
    const { items } = await this.all(walletAccountId);
    return {
      items: items.filter(
        (item) =>
          (filter.kind === undefined || item.kind === filter.kind) &&
          (filter.blockchain === undefined || item.blockchains.includes(filter.blockchain)),
      ),
    };
  }

  /**
   * Every wallet of the account, unfiltered by the query (`list`), without what it holds on a network that is not
   * effective (README.md, "Wallet networks"): the descriptors and addresses of such a network, and the blockchain and
   * account descriptor of a watch-only wallet on it, are left out before the view is built, so its sync state, its
   * read-only reason and its spendable script types come from what is shown. The wallet itself, its kind and its
   * ciphertext stay, so a device can still open its key and a password change still finds its slots; its rows stay
   * stored and are listed again once the network is effective. `derived` holds what the request derived before.
   *
   * No receive address is answered before it is stored which key derives it, because the account the key is bound to owns
   * it by that row alone. The top-up stores it for the addresses of the gap; a transaction committed between the top-up
   * and the reads can move the receive address behind them, to one no wallet holds: then both run once more (`again`),
   * and what is still not a row of the wallet is stored on its own (`WalletsStore.storeDerived`).
   *
   * With `proven`, the bound `xpub` wallet whose proof is answered, the top-up is left to the job `.gaps`, which the
   * proof woke: it derives every address other wallets of the account hold, whose number only the cap of the account
   * bounds. Of the wallets of `account_wallet` only this one is listed then, from what is stored. While it lacks an
   * address it is `syncing`, and the account gets an event with every address the job adds.
   */
  private async all(
    walletAccountId: string,
    derived = new RequestAddresses(),
    again = true,
    proven?: string,
  ): Promise<{ items: WalletView[] }> {
    const toppedUp = proven === undefined;
    // No cap stops a bound wallet.
    const stopped = toppedUp
      ? await this.store.topUpXpubWallets(walletAccountId, MAX_REQUESTED_ADDRESSES_PER_ACCOUNT, derived)
      : new Set<string>();
    const [createdAt, allRows, allDescriptors, allAddresses, seeds, keys] = await Promise.all([
      this.store.accountCreatedAt(walletAccountId),
      this.store.wallets(walletAccountId),
      this.store.descriptors(walletAccountId),
      this.store.addresses(walletAccountId),
      this.secrets.list(walletAccountId, 'imported-seed'),
      this.secrets.list(walletAccountId, 'private-key'),
    ]);
    const rows = toppedUp ? allRows : allRows.filter((row) => row.id === proven);
    const shown = (blockchain: string) => this.networks.answers(blockchain);
    const descriptors = allDescriptors.filter((row) => shown(row.blockchain));
    const addresses = allAddresses.filter((row) => shown(row.blockchain));
    const byWallet = new Map<string | null, WalletAddressRow[]>();
    // An address is in one wallet of the account per blockchain (`UQ_account_wallet_address_account`).
    const byAddress = new Map<string, WalletAddressRow>();
    addresses.forEach((row) => {
      byAddress.set(`${row.blockchain}/${row.address}`, row);
      const own = byWallet.get(row.wallet);
      if (own) {
        own.push(row);
      } else {
        byWallet.set(row.wallet, [row]);
      }
    });
    const ofWallet = (id: string | null) => byWallet.get(id) ?? [];
    const keySecrets = new Map(keys.map((secret) => [secret.id, secret]));
    const names = this.features.isEnabled('walletNames');
    const receives = new Map<string, ReceiveView>();
    // The addresses of an `xpub` wallet's key that another wallet of the account holds: not of its list, but of its state.
    const heldElsewhere = new Map<string, WalletAddressRow[]>();
    const scanned: string[] = [];
    const waitingWallets = new Set<string>();
    const unstored: { blockchain: string; keyId: string; address: string; held: boolean }[] = [];
    for (const row of rows.filter((entry) => entry.kind === 'xpub')) {
      if (!shown(row.blockchain)) {
        // The list shows none of its addresses.
        receives.set(row.id, { receive: null, receiveMissing: 'sync-error' });
        continue;
      }
      const known = (address: string) => byAddress.get(`${row.blockchain}/${address}`);
      const { receive, receiveMissing, scanEnded, keyId, waiting } = receiveOf(
        row,
        ofWallet(row.id),
        known,
        stopped.has(row.id),
        derived.of(row.id),
        toppedUp,
        derived.cut.has(row.id),
      );
      receives.set(row.id, { receive, receiveMissing });
      if (waiting) {
        waitingWallets.add(row.id);
      }
      heldElsewhere.set(
        row.id,
        [...derived.of(row.id).values()].flatMap(({ address }) => known(address) ?? []),
      );
      if (scanEnded) {
        scanned.push(row.id);
      }
      const holder = receive ? known(receive.address)?.wallet : undefined;
      if (receive && holder !== row.id) {
        unstored.push({ blockchain: row.blockchain, keyId, address: receive.address, held: holder !== undefined });
      }
    }
    if (again && unstored.some((entry) => !entry.held)) {
      return this.all(walletAccountId, derived, false);
    }
    for (const { blockchain, keyId, address } of unstored) {
      await this.store.storeDerived(blockchain, { keyId, addresses: [address] });
    }
    if (scanned.length > 0) {
      await this.store.markScanned(walletAccountId, scanned);
    }
    const view = (
      id: string | null,
      kind: WalletKind,
      created: Date | string,
      secret: StoredSecret | undefined,
      row?: WalletRow,
    ): WalletView => {
      const rowShown = row !== undefined && shown(row.blockchain);
      const ownDescriptors = descriptors.filter((row) => row.wallet === id);
      const ownAddresses = ofWallet(id);
      const xpub = kind === 'xpub' ? (row as WalletRow) : undefined;
      // What an `xpub` wallet can do follows from its key, whichever wallet of the account holds its addresses.
      const scriptTypes = xpub
        ? [descriptorScriptType(xpub.descriptor as string) as string].filter(() => rowShown)
        : [
            ...ownDescriptors.map((row) => descriptorScriptType(row.descriptor) as string),
            ...ownAddresses.map((row) => row.scriptType as string),
          ];
      const watchOnly = kind === 'address' || (xpub !== undefined && !xpub.bound);
      const device =
        xpub && rowShown && deviceAccountDescriptor(xpub.blockchain, xpub.descriptor as string)
          ? { device: { bound: xpub.bound } }
          : {};
      const spendable = !watchOnly && (kind === 'passkey' || scriptTypes.includes(SPENDABLE)) ? [SPENDABLE] : [];
      const syncState = syncStateOf(ownDescriptors, [...ownAddresses, ...((xpub && heldElsewhere.get(xpub.id)) ?? [])]);
      return {
        id: id ?? PASSKEY_WALLET_ID,
        kind,
        createdAt: new Date(created).toISOString(),
        blockchains: [
          ...new Set([
            ...(rowShown ? [row.blockchain] : []),
            ...ownDescriptors.map((row) => row.blockchain),
            ...ownAddresses.map((row) => row.blockchain),
          ]),
        ].sort(),
        watchOnly,
        spendableScriptTypes: spendable,
        readOnlyReason: watchOnly
          ? 'WatchOnly'
          : scriptTypes.some((type) => type !== SPENDABLE)
            ? 'ScriptTypeNotSpendable'
            : null,
        // An xpub wallet the account's cap stops from deriving its gap misses coins: never `synced`.
        syncState:
          id !== null && stopped.has(id) && (row === undefined || rowShown)
            ? 'error'
            : id !== null && waitingWallets.has(id) && syncState !== 'error'
              ? 'syncing'
              : syncState,
        descriptor: rowShown ? (row.descriptor ?? null) : null,
        descriptors: ownDescriptors.map((row) => ({
          descriptorId: row.id,
          blockchain: row.blockchain,
          descriptor: row.descriptor,
          scriptType: descriptorScriptType(row.descriptor) as string,
          scannedAt: row.scannedAt ? row.scannedAt.toISOString() : null,
        })),
        addresses: ownAddresses.map((row) => ({
          blockchain: row.blockchain,
          address: row.address,
          scriptType: row.scriptType,
          descriptor: row.descriptor,
          chain: row.chain,
          index: row.index,
          syncing: !row.visible || row.status !== 'synced',
          ...(xpub ? { used: row.used } : {}),
        })),
        ...(xpub ? receives.get(xpub.id) : {}),
        ...device,
        secret: secret ? { payload: secret.payload, slots: secret.slots } : null,
        // Only a watch-only wallet has a row with a name; the passkey wallet, a seed, and a private key have none.
        ...(names ? { name: row?.name ?? null } : {}),
      };
    };
    const others = [
      ...seeds.map((secret) => view(secret.id, 'seed', secret.createdAt, secret)),
      ...rows.map((row) => view(row.id, row.kind, row.createdAt, keySecrets.get(row.id), row)),
    ].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    return { items: [view(null, 'passkey', createdAt, undefined), ...others] };
  }

  /**
   * The name of a create request (feature `walletNames`): while the feature is on, absent or null is no name and a
   * string is checked (`parseWalletName`); while it is off the field is ignored, as every unknown field was before the
   * feature.
   */
  private createName(value: unknown): string | null {
    if (!this.features.isEnabled('walletNames') || value === undefined) {
      return null;
    }
    return parseWalletName(value);
  }

  /**
   * The view of one wallet of the account, right after it was stored, as the list shows it. 404 `WalletNotFound` when
   * another request removed it after that.
   */
  private async one(walletAccountId: string, id: string, derived?: RequestAddresses): Promise<WalletView> {
    return found(await this.all(walletAccountId, derived), id);
  }

  /**
   * The view of the `xpub` wallet a proof just bound: the one of the list, but for what the job `.gaps` still adds. 404
   * `WalletNotFound` when another request removed the wallet, and its binding with it, after the proof was stored.
   */
  private async proven(walletAccountId: string, id: string, derived: RequestAddresses): Promise<WalletView> {
    await this.store.readHeld(id, derived);
    return found(await this.all(walletAccountId, derived, false, id), id);
  }

  /**
   * Adds an address wallet: 1 to 50 addresses of any standard type (P2PKH, P2SH, P2WPKH, P2WSH, P2TR) of the
   * blockchain, duplicates merged. 400 `AddressInvalid`, 409 `TooManyWallets`, 409 `AddressInOtherWallet`, 409
   * `TooManyAddresses`; with the feature `walletNames`, 400 `WalletNameInvalid` for a `name` it refuses.
   */
  async createAddressWallet(walletAccountId: string, body: { blockchain: string; addresses: unknown; name?: unknown }) {
    const network = this.network(body.blockchain);
    const name = this.createName(body.name);
    const raw = body.addresses;
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_WALLET_ADDRESSES) {
      throw walletError(400, 'AddressInvalid');
    }
    const decoded = new Map<string, FixedAddress>();
    for (const entry of raw) {
      let address: { address: string; type: string };
      try {
        address = decodeDestination(network, entry);
      } catch {
        throw walletError(400, 'AddressInvalid');
      }
      decoded.set(address.address, {
        address: address.address,
        scriptType: addressScriptType(address.type),
        descriptor: null,
      });
    }
    const id = await this.store.createAddressWallet(
      walletAccountId,
      network.blockchain,
      [...decoded.values()],
      MAX_WATCH_WALLETS_PER_ACCOUNT,
      MAX_REQUESTED_ADDRESSES_PER_ACCOUNT,
      name,
    );
    return isRefusal(id) ? refused(id) : this.one(walletAccountId, id);
  }

  /**
   * Adds an `xpub` wallet from an account's extended public key (`parseExtendedKey`), with at least the first 20
   * addresses of each chain (more when the account already sees a used address of the key, `topUpXpubWallet`; the job `.gaps`
   * adds what one request does not derive of them, and the wallet is `syncing` until then); `created` true. For a key that is an `xpub` wallet of the account on the blockchain with the same account descriptor already,
   * it answers that wallet with `created` false and adds no wallet (the answer is read like the list, which tops up the
   * account's `xpub` wallets). 400 `ExtendedKeyInvalid`, 409 `TooManyWallets`, 409
   * `DescriptorRegisteredInAccount` (the passkey wallet, an imported seed, or an `xpub` wallet with another descriptor),
   * 409 `TooManyAddresses`. With the feature `walletNames`, a `name` is stored with a new wallet (400
   * `WalletNameInvalid` for one it refuses); the existing wallet keeps its name.
   */
  async createXpubWallet(
    walletAccountId: string,
    body: { blockchain: string; extendedKey: string; scriptType?: string; name?: unknown },
  ): Promise<{ wallet: WalletView; created: boolean }> {
    const network = this.network(body.blockchain);
    const name = this.createName(body.name);
    if (body.extendedKey.length > MAX_EXTENDED_KEY_LENGTH) {
      throw walletError(400, 'ExtendedKeyInvalid');
    }
    return this.storeXpubWallet(
      walletAccountId,
      network,
      parseExtendedKey(network, body.extendedKey, body.scriptType),
      name,
    );
  }

  /**
   * Adds an `xpub` wallet from an output descriptor of one account (`parseAccountDescriptor`: `wpkh`, `tr`,
   * `sh(wpkh)`, `pkh` of one extended public key with `<0;1>/*`, `/0/*`, or `/1/*`, any origin), stored and answered
   * exactly as `createXpubWallet`: the same wallet for the same account descriptor (`created` false), the same limits,
   * the same top-up. 400 `DescriptorInvalid`, 400 `DescriptorChecksumInvalid`, 400 `DescriptorKindNotSupported`, and
   * the 409s of `createXpubWallet`; a `name` as for `createXpubWallet` (feature `walletNames`).
   */
  async createDescriptorWallet(
    walletAccountId: string,
    body: { blockchain: string; descriptor: string; name?: unknown },
  ): Promise<{ wallet: WalletView; created: boolean }> {
    const network = this.network(body.blockchain);
    const name = this.createName(body.name);
    if (body.descriptor.length > MAX_DESCRIPTOR_LENGTH) {
      throw walletError(400, 'DescriptorInvalid');
    }
    return this.storeXpubWallet(walletAccountId, network, parseAccountDescriptor(network, body.descriptor), name);
  }

  /**
   * Which script type of an extended public key is in use (`POST wallets/xpub/candidates`): for each script type the
   * key admits (`extendedKeyCandidates`), its first {@link CANDIDATE_ADDRESSES_PER_CHAIN} receive and change addresses
   * are requested for the account like the given addresses of `POST account` and answered from one snapshot: `syncing`
   * while one of them is not synced since the account asked for it (one refused for its long history never is), else
   * `used` when one has a transaction or was refused for its long history, else `unused`; `complete` once no candidate
   * is `syncing`. Stores no wallet. 400 `ExtendedKeyInvalid`, 409
   * `TooManyAddresses`. The caller took one read of the budget before; `chargeWrite` takes a write on top only for a
   * call that adds a request of the account (`WalletsStore.addsRequests`), before anything is requested, so polling
   * about addresses the account requested already (while `complete` is false) never uses up the wallet writes.
   */
  async xpubCandidates(
    walletAccountId: string,
    body: { blockchain: string; extendedKey: string },
    chargeWrite: () => void,
  ): Promise<{ candidates: XpubCandidate[]; complete: boolean }> {
    const network = this.network(body.blockchain);
    if (body.extendedKey.length > MAX_EXTENDED_KEY_LENGTH) {
      throw walletError(400, 'ExtendedKeyInvalid');
    }
    const candidates = extendedKeyCandidates(network, body.extendedKey);
    const groups = candidateAddresses(candidates, CANDIDATE_ADDRESSES_PER_CHAIN);
    if (await this.store.addsRequests(walletAccountId, network.blockchain, groups.flat())) {
      chargeWrite();
    }
    const states = await this.store.candidateStates(
      walletAccountId,
      network.blockchain,
      groups,
      MAX_REQUESTED_ADDRESSES_PER_ACCOUNT,
      // Only a `wpkh` key can be bound to an account (`deviceAccountDescriptor`).
      candidates.flatMap(({ parsed }, n) =>
        parsed.scriptType === 'wpkh'
          ? [{ keyId: accountKeyId('wpkh', descriptorAccountKey(parsed)), addresses: groups[n] }]
          : [],
      ),
    );
    if (states === 'too-many-addresses') {
      refused(states);
    }
    const answer = candidates.map(({ descriptor, parsed }, n): XpubCandidate => {
      const { syncing, refused, txCount, confirmed, unconfirmed } = states[n];
      return {
        scriptType: parsed.scriptType,
        descriptor,
        // An address refused for its long history is used and never synced again: terminal, whatever txCount says.
        state: syncing ? 'syncing' : refused || txCount > 0 ? 'used' : 'unused',
        txCount,
        balance: { confirmed, unconfirmed, total: confirmed + unconfirmed },
      };
    });
    return { candidates: answer, complete: answer.every((candidate) => candidate.state !== 'syncing') };
  }

  /**
   * Stores the `xpub` wallet of a parsed account descriptor (`createXpubWallet`, `createDescriptorWallet`); `name` is
   * stored only with a new wallet, the existing wallet keeps its name.
   */
  private async storeXpubWallet(
    walletAccountId: string,
    network: BitcoinNetwork,
    { descriptor, parsed }: ParsedExtendedKey,
    name: string | null,
  ): Promise<{ wallet: WalletView; created: boolean }> {
    const derived = new RequestAddresses();
    const stored = await this.store.createXpubWallet(
      walletAccountId,
      network.blockchain,
      descriptor,
      descriptorAccountKey(parsed),
      MAX_WATCH_WALLETS_PER_ACCOUNT,
      MAX_REQUESTED_ADDRESSES_PER_ACCOUNT,
      name,
      derived,
    );
    if (typeof stored === 'string') {
      refused(stored);
    }
    return { wallet: await this.one(walletAccountId, stored.id, derived), created: stored.created };
  }

  /**
   * Adds a private-key wallet: the device-made ciphertext of the key (the format of the imported seeds, purpose
   * `private-key`) and the public key, from which this service derives the addresses it watches. The checks of the
   * imported seeds apply to `id`, `payload`, and `slots`; 400 `PublicKeyInvalid`, 409 `TooManyWallets`, 409
   * `AddressInOtherWallet`, 409 `TooManyAddresses`.
   */
  async createPrivateKeyWallet(
    walletAccountId: string,
    body: { id?: unknown; payload?: unknown; slots?: unknown; blockchain: string; publicKey: string },
  ) {
    const network = this.network(body.blockchain);
    const id = parseSecretId(body.id);
    const payload = parsePayload(body.payload);
    const slots = parseSlots(body.slots, this.kinds());
    const addresses = publicKeyAddresses(network, body.publicKey.toLowerCase());
    const stored = await this.secrets.create(
      walletAccountId,
      'private-key',
      id,
      payload,
      slots,
      MAX_PRIVATE_KEY_WALLETS_PER_ACCOUNT,
      (manager) =>
        this.store.insertPrivateKeyWallet(
          manager,
          walletAccountId,
          id,
          network.blockchain,
          addresses,
          MAX_REQUESTED_ADDRESSES_PER_ACCOUNT,
        ),
    );
    return typeof stored === 'string' ? refused(stored) : this.one(walletAccountId, id);
  }

  /** The purpose of the encrypted secret of a wallet: a private-key wallet's, else that of an imported seed. */
  private async purposeOf(walletAccountId: string, id: string): Promise<'private-key' | 'imported-seed'> {
    return (await this.store.kind(walletAccountId, id)) === 'private-key' ? 'private-key' : 'imported-seed';
  }

  /** Adds a key slot to an imported seed or a private-key wallet of the account (as for the imported seeds). */
  async addSlot(walletAccountId: string, rawId: string, body: unknown): Promise<StoredSlot> {
    const id = pathId(rawId);
    const slot = parseSlot(body, this.kinds());
    const purpose = await this.purposeOf(walletAccountId, id);
    const stored = await this.secrets.addSlot(walletAccountId, purpose, id, slot, MAX_SLOTS_PER_SECRET);
    return typeof stored === 'string' ? refused(stored) : stored;
  }

  /** Deletes a key slot of an imported seed or a private-key wallet; the last one stays (409 `LastSlot`). */
  async removeSlot(walletAccountId: string, rawId: string, rawSlotId: string): Promise<void> {
    const id = pathId(rawId);
    const slotId = pathId(rawSlotId, 'SlotNotFound');
    const purpose = await this.purposeOf(walletAccountId, id);
    const removed = await this.secrets.removeSlot(walletAccountId, purpose, id, slotId);
    if (removed !== true) {
      refused(removed);
    }
  }

  /**
   * Sets or clears (null) the name of a watch-only wallet (`xpub` or `address`) of the account (feature `walletNames`)
   * and answers the wallet as the list shows it. The name is checked first (400 `WalletNameInvalid`). Only these kinds
   * carry a name here: the passkey wallet, a seed, and a private-key wallet of the account answer 409
   * `WalletNameNotSupported` (the name of a seed or a private key stays inside its ciphertext). Never data of another
   * account: another account's id answers 404 `WalletNotFound` like an unknown one.
   */
  async rename(walletAccountId: string, rawId: string, body: { name: unknown }): Promise<WalletView> {
    const name = parseWalletName(body.name);
    if (rawId === PASSKEY_WALLET_ID) {
      throw walletError(409, 'WalletNameNotSupported');
    }
    const id = pathId(rawId);
    if (await this.store.rename(walletAccountId, id, name)) {
      return this.one(walletAccountId, id);
    }
    const seeds = await this.secrets.list(walletAccountId, 'imported-seed');
    if ((await this.store.kind(walletAccountId, id)) === 'private-key' || seeds.some((seed) => seed.id === id)) {
      throw walletError(409, 'WalletNameNotSupported');
    }
    throw walletError(404, 'WalletNotFound');
  }

  /**
   * The `xpub` wallet of the path that can be a device account, with its parsed descriptor. 404 `WalletNotFound` for an
   * id the account does not hold, 409 `WalletNotDeviceAccount` for a wallet of another kind and for an account key that
   * can be none (`deviceAccountDescriptor`), 403 `WalletFamilyDisabled` or `WalletNetworkDisabled` while its network is
   * off.
   */
  private async deviceWallet(walletAccountId: string, rawId: string) {
    if (rawId === PASSKEY_WALLET_ID) {
      throw walletError(409, 'WalletNotDeviceAccount');
    }
    const id = pathId(rawId);
    const wallet: XpubWalletRow | undefined = await this.store.xpubWallet(walletAccountId, id);
    if (!wallet) {
      const seeds = await this.secrets.list(walletAccountId, 'imported-seed');
      const held = (await this.store.kind(walletAccountId, id)) !== undefined || seeds.some((seed) => seed.id === id);
      throw held ? walletError(409, 'WalletNotDeviceAccount') : walletError(404, 'WalletNotFound');
    }
    this.network(wallet.blockchain);
    this.networks.assertNotSwitchedOff(wallet.blockchain, 'bitcoin');
    const descriptor = deviceAccountDescriptor(wallet.blockchain, wallet.descriptor);
    if (!descriptor) {
      throw walletError(409, 'WalletNotDeviceAccount');
    }
    return { wallet, descriptor };
  }

  /**
   * The challenge a hardware wallet signs to bind an `xpub` wallet to the account (README, "Hardware wallets"):
   * single-use, for this wallet alone, and removed with it. 429 `ProofRateLimited` with `retryAfter` while the account
   * holds five open ones.
   */
  async deviceChallenge(walletAccountId: string, rawId: string): Promise<DeviceChallenge> {
    const { wallet } = await this.deviceWallet(walletAccountId, rawId);
    const challenge = await this.store.createProofChallenge(
      walletAccountId,
      wallet.id,
      this.lifetimes.seconds('keyProofChallengeSeconds'),
    );
    if (challenge === 'not-found') {
      throw walletError(404, 'WalletNotFound');
    }
    if ('retryAfter' in challenge) {
      throw walletError(429, 'ProofRateLimited', { retryAfter: challenge.retryAfter });
    }
    return {
      challengeId: challenge.id,
      message: keyProofMessage(wallet.descriptor, challenge.nonce),
      expiresAt: challenge.expiresAt.toISOString(),
    };
  }

  /**
   * Binds an `xpub` wallet to the account with a proof of its key: a Bitcoin signed message over the challenge by the
   * key of its first receive address. A key another wallet account had bound moves to this one. Answers the wallet as the
   * list shows it. The request stores the binding, from which the key is this account's, and leaves the work that grows
   * with the addresses to the sync service in the same transaction: the missing addresses of the wallet to the job
   * `.gaps`, the end of the payments others had prepared from the key to the job `.releases`. 400 `ProofInvalid` for a
   * wrong, expired or used proof; a wrong signature leaves the challenge usable.
   */
  async bindDevice(
    walletAccountId: string,
    rawId: string,
    body: { challengeId: string; signature: string },
  ): Promise<WalletView> {
    const { wallet, descriptor } = await this.deviceWallet(walletAccountId, rawId);
    const challengeId = body.challengeId.toLowerCase();
    const nonce = UUID.test(challengeId)
      ? await this.store.proofNonce(walletAccountId, wallet.id, challengeId)
      : undefined;
    const derived = new RequestAddresses();
    const { publicKey } = deriveOnce(derived.of(wallet.id), descriptor, 0, 0);
    if (
      nonce === undefined ||
      !verifySignedMessage(publicKey, keyProofMessage(wallet.descriptor, nonce), body.signature)
    ) {
      throw walletError(400, 'ProofInvalid');
    }
    const bound = await this.store.bindDevice(walletAccountId, wallet, challengeId);
    if (bound !== true) {
      throw bound === 'not-found' ? walletError(404, 'WalletNotFound') : walletError(400, 'ProofInvalid');
    }
    return this.proven(walletAccountId, wallet.id, derived);
  }

  /**
   * Removes a wallet of the account with its rows: a watch-only wallet with its addresses and descriptor, a bound `xpub`
   * wallet also with its binding, its open challenges and the ownership of its addresses (refused with 409
   * `WalletPaymentPending` while a payment of it is prepared and can still be submitted, or is queued; the end of the
   * payments others had prepared from its addresses is left to the job `.releases`), a private-key
   * wallet or an imported seed with its ciphertext, slots, addresses, and descriptors (refused with 409
   * `WalletPaymentPending` while a payment of it is live, as for the imported seeds). Never data of another account:
   * another account's id answers 404 `WalletNotFound` like an unknown one. The passkey wallet is not removed (409
   * `PasskeyWalletNotRemovable`). An address only the removed wallet held comes to the `xpub` wallet of the account that
   * derives it, and one the account's cap had stopped may have room again: the removal marks them in its transaction (the
   * trigger `wallet_view_address_removed`), and the job `.gaps` of the sync service extends them with an event of its own.
   */
  async remove(walletAccountId: string, rawId: string): Promise<void> {
    if (rawId === PASSKEY_WALLET_ID) {
      throw walletError(409, 'PasskeyWalletNotRemovable');
    }
    const id = pathId(rawId);
    const kind = await this.store.kind(walletAccountId, id);
    if (kind === 'xpub' || kind === 'address') {
      // A parallel delete that came first leaves nothing to delete; the answer is the same.
      if ((await this.store.removeWatchWallet(walletAccountId, id)) === 'payment-pending') {
        refused('payment-pending');
      }
    } else {
      const removed = await this.secrets.remove(
        walletAccountId,
        kind === 'private-key' ? 'private-key' : 'imported-seed',
        id,
      );
      if (removed !== true) {
        refused(removed);
      }
    }
  }
}
