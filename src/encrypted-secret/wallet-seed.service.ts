import { Injectable } from '@nestjs/common';
import { ClientKeys } from '../common/client-key.service';
import { walletError } from '../common/wallet-error';
import { SeedProtection } from '../entities/wallet-account.entity';
import { AuthenticateBeginResult, PasskeyService } from '../passkey/passkey.service';
import {
  ALL_SLOT_KINDS,
  ParsedSlot,
  parsePayload,
  parseSecretId,
  parseSlot,
  parseSlots,
} from './encrypted-secret.format';
import { EncryptedSecretStore, SecretRefusal, StoredSecret, StoredSlot } from './encrypted-secret.store';
import { MAX_PRIVATE_KEY_WALLETS_PER_ACCOUNT } from '../wallets/wallets.service';
import { MAX_IMPORTED_SEEDS_PER_ACCOUNT } from './imported-seed.service';

const PURPOSE = 'wallet-seed';

/**
 * The answer of each refusal of the store on the wallet-seed routes; also of the password change of an e-mail account
 * (`EmailLoginService`), which follows the same rules.
 */
export function refused(refusal: SecretRefusal): never {
  switch (refusal) {
    case 'protection-mismatch':
      throw walletError(409, 'SeedProtectionMismatch');
    case 'too-many':
      throw walletError(409, 'WalletSeedExists');
    case 'id-taken':
      throw walletError(409, 'EncryptedSecretIdTaken');
    default:
      // 'passphrase-mismatch': the password change does not name exactly the secrets with a passphrase slot.
      throw walletError(409, 'PassphraseSlotsMismatch');
  }
}

/** The one `passphrase` slot a wallet seed has; 400 `EncryptedSecretInvalid` for any other slot. */
function passphraseSlot(slot: ParsedSlot): ParsedSlot {
  if (slot.kind !== 'passphrase') {
    throw walletError(400, 'EncryptedSecretInvalid');
  }
  return slot;
}

/**
 * The wallet seed, every import, and every private-key wallet of an account (README, "Wallets"): the most secrets with
 * a passphrase slot.
 */
export const MAX_PASSWORD_CHANGE_SLOTS = MAX_IMPORTED_SEEDS_PER_ACCOUNT + MAX_PRIVATE_KEY_WALLETS_PER_ACCOUNT + 1;

/**
 * `slots` of a password change: 1 to {@link MAX_PASSWORD_CHANGE_SLOTS} entries `{ secretId, slot }` with distinct
 * secret ids and distinct slot ids, each slot a `passphrase` slot; 400 `EncryptedSecretInvalid` (or 400
 * `KdfParametersTooWeak`) otherwise. Also the `slots` of the password change of an e-mail account.
 */
export function parsePasswordChange(raw: unknown): { secretId: string; slot: ParsedSlot }[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_PASSWORD_CHANGE_SLOTS) {
    throw walletError(400, 'EncryptedSecretInvalid');
  }
  const entries = raw.map((entry: unknown) => {
    const { secretId, slot } = (entry ?? {}) as { secretId?: unknown; slot?: unknown };
    return { secretId: parseSecretId(secretId), slot: passphraseSlot(parseSlot(slot, ALL_SLOT_KINDS)) };
  });
  if (
    new Set(entries.map((entry) => entry.secretId)).size !== entries.length ||
    new Set(entries.map((entry) => entry.slot.id)).size !== entries.length
  ) {
    throw walletError(400, 'EncryptedSecretInvalid');
  }
  return entries;
}

export type WalletSeedState = { seedProtection: SeedProtection; walletSeed: StoredSecret | null };

/**
 * The account's own seed of a passkey without PRF (README, section "Password wallet"; feature `passwordWallet`). The
 * device draws the seed, encrypts it with AES-256-GCM under a random data key, and wraps that key under a key it derives
 * from the user's password with Argon2id (`passphrase` slot). This service stores the ciphertext, the wrapped key, and
 * the public Argon2id parameters, and answers them only to a session of the same account. It never receives the
 * password, the derived key, the data key, or the seed, and contains no code that could open what it stores.
 *
 * One wallet seed per account, and only for an account registered with seed protection `password`. Its payload is
 * never replaced: a password change replaces the passphrase slots only (the same data keys, wrapped anew), of the wallet
 * seed and of every import and private-key wallet that has one, in one request, so no secret stays under the old
 * password. This service
 * cannot check that a new slot wraps the same data key, and a wrong one would leave the seed unopenable, so a password
 * change needs a fresh step-up assertion of a passkey of the account in the same session, not only the session token.
 */
@Injectable()
export class WalletSeedService {
  constructor(
    private readonly store: EncryptedSecretStore,
    private readonly passkeys: PasskeyService,
  ) {}

  async get(walletAccountId: string): Promise<WalletSeedState> {
    const seedProtection = await this.store.seedProtection(walletAccountId);
    if (!seedProtection) {
      // The session's account is gone.
      throw walletError(401, 'SessionInvalid');
    }
    const [walletSeed] = seedProtection === 'password' ? await this.store.list(walletAccountId, PURPOSE) : [];
    return { seedProtection, walletSeed: walletSeed ?? null };
  }

  async create(
    walletAccountId: string,
    body: { id?: unknown; payload?: unknown; slots?: unknown },
  ): Promise<StoredSecret> {
    const id = parseSecretId(body.id);
    const payload = parsePayload(body.payload);
    const slots = parseSlots(body.slots, ALL_SLOT_KINDS);
    if (slots.length !== 1) {
      throw walletError(400, 'EncryptedSecretInvalid');
    }
    const stored = await this.store.create(walletAccountId, PURPOSE, id, payload, [passphraseSlot(slots[0])], 1);
    return typeof stored === 'string' ? refused(stored) : stored;
  }

  /** The step-up challenge of a password change, bound to the account and the session (`PasskeyService`). */
  beginPasswordChange(
    walletAccountId: string,
    sessionKey: string,
    client: ClientKeys | null,
    origin?: string,
  ): Promise<AuthenticateBeginResult> {
    return this.passkeys.beginStepUp(walletAccountId, sessionKey, client, origin);
  }

  /**
   * `{ slots: [{ secretId, slot }], challengeId, response }`: one new passphrase slot for every secret of the account
   * that has one (the wallet seed, the imports, and the private-key wallets). The slots are checked first, so a
   * malformed one never uses up the
   * assertion; then the step-up assertion is checked and used; then all slots are replaced in one transaction, or none
   * when the request does not name exactly those secrets (409 `PassphraseSlotsMismatch`).
   */
  async changePassword(
    walletAccountId: string,
    sessionKey: string,
    body: unknown,
  ): Promise<{ slots: { secretId: string; slot: StoredSlot }[] }> {
    const entries = parsePasswordChange((body as { slots?: unknown } | null | undefined)?.slots);
    await this.passkeys.verifyStepUp(walletAccountId, sessionKey, body);
    const stored = await this.store.replacePassphraseSlots(walletAccountId, entries);
    return typeof stored === 'string' ? refused(stored) : { slots: stored };
  }
}
