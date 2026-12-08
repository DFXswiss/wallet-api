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

const PURPOSE = 'wallet-seed';

/** The answer of each refusal of the store on the wallet-seed routes. */
function refused(refusal: SecretRefusal): never {
  switch (refusal) {
    case 'protection-mismatch':
      throw walletError(409, 'SeedProtectionMismatch');
    case 'too-many':
      throw walletError(409, 'WalletSeedExists');
    case 'id-taken':
      throw walletError(409, 'EncryptedSecretIdTaken');
    default:
      // 'not-found': the account has no wallet seed.
      throw walletError(404, 'WalletSeedNotFound');
  }
}

/** The one `passphrase` slot a wallet seed has; 400 `EncryptedSecretInvalid` for any other slot. */
function passphraseSlot(slot: ParsedSlot): ParsedSlot {
  if (slot.kind !== 'passphrase') {
    throw walletError(400, 'EncryptedSecretInvalid');
  }
  return slot;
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
 * never replaced: a password change replaces the passphrase slot only (the same data key, wrapped anew). This service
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
   * `{ slot, challengeId, response }`: the new passphrase slot is checked first, so a malformed one never uses up the
   * assertion; then the step-up assertion is checked and used; then the slot replaces the old one.
   */
  async changePassword(walletAccountId: string, sessionKey: string, body: unknown): Promise<StoredSlot> {
    const slot = passphraseSlot(parseSlot((body as { slot?: unknown } | null | undefined)?.slot, ALL_SLOT_KINDS));
    await this.passkeys.verifyStepUp(walletAccountId, sessionKey, body);
    const stored = await this.store.replacePassphraseSlot(walletAccountId, PURPOSE, slot);
    return typeof stored === 'string' ? refused(stored) : stored;
  }
}
