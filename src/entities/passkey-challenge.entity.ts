import { Column, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn } from 'typeorm';
import { WalletAccount } from './wallet-account.entity';

/**
 * `revoke`, `step-up`, `confirm`, `password-confirm` and `address-proof` belong to one session of one account: `revoke`
 * before a passkey is revoked, `step-up` before a change that could cost the user the wallet seed (the password change,
 * README "Password wallet"), `confirm` before one prepared payment is queued (feature `transactionPasskeyConfirmation`,
 * README "Transaction confirmation"; its challenge carries the digest of the payment,
 * `src/passkey/transaction-confirmation.ts`), `password-confirm` the same for an e-mail account, answered with its
 * confirmation key instead of a passkey (the provider of the e-mail login), and `address-proof` before a statement about
 * an address, answered with the key of the address (README "DFX sign-in statement").
 */
export type PasskeyChallengePurpose =
  'register' | 'authenticate' | 'revoke' | 'step-up' | 'confirm' | 'password-confirm' | 'address-proof';

@Entity('passkey_challenge')
@Index('IDX_passkey_challenge_client_key', ['clientKey', 'expiresAt'])
@Index('IDX_passkey_challenge_client_network_key', ['clientNetworkKey', 'expiresAt'])
// An expression index of the migration (purpose, COALESCE(client_network_key, client_key), expires_at); TypeORM
// cannot declare its columns, so it only names it here and leaves it to the migration.
@Index('IDX_passkey_challenge_pool', { synchronize: false })
export class PasskeyChallenge {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'wallet_account_id', type: 'uuid', nullable: true })
  walletAccountId: string | null;

  @ManyToOne(() => WalletAccount, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn({ name: 'wallet_account_id' })
  walletAccount: WalletAccount | null;

  @Column({ name: 'challenge', type: 'text', unique: true })
  challenge: string;

  @Column({ name: 'purpose', type: 'text' })
  purpose: PasskeyChallengePurpose;

  @Column({ name: 'expires_at', type: 'timestamptz' })
  expiresAt: Date;

  @Column({ name: 'used_at', type: 'timestamptz', nullable: true })
  usedAt: Date | null;

  /** HMAC of the client bucket that began the challenge; null when no public client address was known. */
  @Column({ name: 'client_key', type: 'text', nullable: true })
  clientKey: string | null;

  /** HMAC of the network (IPv4 /24, IPv6 /48) of the client that began the challenge; else null. */
  @Column({ name: 'client_network_key', type: 'text', nullable: true })
  clientNetworkKey: string | null;

  /**
   * SHA-256 of the session token that began a revocation, step-up or confirmation; null for register and authenticate
   * ceremonies.
   */
  @Column({ name: 'session_key', type: 'text', nullable: true })
  sessionKey: string | null;
}
