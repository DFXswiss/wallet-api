import { Injectable } from '@nestjs/common';
import { walletError } from '../common/wallet-error';
import { WalletFeatures } from '../config/wallet-features';
import {
  ACCEPTED_SLOT_KINDS,
  ALL_SLOT_KINDS,
  MAX_SLOTS_PER_SECRET,
  parsePayload,
  parseSecretId,
  parseSlot,
  parseSlots,
} from './encrypted-secret.format';
import { EncryptedSecretStore, SecretRefusal, StoredSecret, StoredSlot } from './encrypted-secret.store';

/** Imported seeds one wallet account may store (E-31). */
export const MAX_IMPORTED_SEEDS_PER_ACCOUNT = 20;

const PURPOSE = 'imported-seed';

/** The answer of each refusal of the store. */
function refused(refusal: SecretRefusal): never {
  switch (refusal) {
    case 'id-taken':
      throw walletError(409, 'EncryptedSecretIdTaken');
    case 'too-many':
      throw walletError(409, 'TooManyImportedSeeds');
    case 'credential-not-owned':
      throw walletError(400, 'CredentialNotOwned');
    case 'slot-exists':
      throw walletError(409, 'SlotExists');
    case 'too-many-slots':
      throw walletError(409, 'TooManySlots');
    case 'slot-not-found':
      throw walletError(404, 'SlotNotFound');
    case 'last-slot':
      throw walletError(409, 'LastSlot');
    case 'payment-pending':
      throw walletError(409, 'ImportedSeedPaymentPending');
    default:
      // 'not-found': also another account's id, so the answer tells nothing about other accounts.
      throw walletError(404, 'ImportedSeedNotFound');
  }
}

/** An id of the path; one that is no lower-case UUID can name no stored row. */
function pathId(raw: string, code: 'ImportedSeedNotFound' | 'SlotNotFound'): string {
  try {
    return parseSecretId(raw);
  } catch {
    throw walletError(404, code);
  }
}

/**
 * Imported seeds (M-03 part B, E-03, owner approval of 2026-12-07): BIP39 seeds the user added to the passkey wallet
 * as further wallets. The device encrypts each one (words, optional BIP39 passphrase, name) under a random data key and
 * wraps that key with a key derived from the PRF output of a passkey; this service stores the ciphertext and the
 * wrapped keys in its own database and answers them to the account's sessions. It never sees a word, a passphrase, a
 * name, a PRF output, or a key, and contains no code that could open what it stores. While the feature `passwordWallet`
 * is on, a key slot may also be a `passphrase` slot (the data key wrapped under a key the device derives from the
 * user's password with Argon2id), so a user whose passkey has no PRF can import as well.
 */
@Injectable()
export class ImportedSeedService {
  constructor(
    private readonly store: EncryptedSecretStore,
    private readonly features: WalletFeatures,
  ) {}

  /** The slot kinds the routes accept: `passphrase` only while the feature `passwordWallet` is on. */
  private kinds(): ReadonlySet<string> {
    return this.features.isEnabled('passwordWallet') ? ALL_SLOT_KINDS : ACCEPTED_SLOT_KINDS;
  }

  list(walletAccountId: string): Promise<{ items: StoredSecret[] }> {
    return this.store.list(walletAccountId, PURPOSE).then((items) => ({ items }));
  }

  async create(walletAccountId: string, body: { id?: unknown; payload?: unknown; slots?: unknown }) {
    const id = parseSecretId(body.id);
    const payload = parsePayload(body.payload);
    const slots = parseSlots(body.slots, this.kinds());
    const stored = await this.store.create(
      walletAccountId,
      PURPOSE,
      id,
      payload,
      slots,
      MAX_IMPORTED_SEEDS_PER_ACCOUNT,
    );
    return typeof stored === 'string' ? refused(stored) : stored;
  }

  async addSlot(walletAccountId: string, rawId: string, body: unknown): Promise<StoredSlot> {
    const id = pathId(rawId, 'ImportedSeedNotFound');
    const slot = parseSlot(body, this.kinds());
    const stored = await this.store.addSlot(walletAccountId, PURPOSE, id, slot, MAX_SLOTS_PER_SECRET);
    return typeof stored === 'string' ? refused(stored) : stored;
  }

  async remove(walletAccountId: string, rawId: string): Promise<void> {
    const id = pathId(rawId, 'ImportedSeedNotFound');
    const removed = await this.store.remove(walletAccountId, PURPOSE, id);
    if (removed !== true) {
      refused(removed);
    }
  }

  async removeSlot(walletAccountId: string, rawId: string, rawSlotId: string): Promise<void> {
    const id = pathId(rawId, 'ImportedSeedNotFound');
    const slotId = pathId(rawSlotId, 'SlotNotFound');
    const removed = await this.store.removeSlot(walletAccountId, PURPOSE, id, slotId);
    if (removed !== true) {
      refused(removed);
    }
  }
}
