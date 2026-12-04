import { Column, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn } from 'typeorm';
import { WalletAccount } from './wallet-account.entity';

export type PasskeyChallengePurpose = 'register' | 'authenticate' | 'revoke';

@Entity('passkey_challenge')
@Index('IDX_passkey_challenge_client_key', ['clientKey', 'expiresAt'])
@Index('IDX_passkey_challenge_client_network_key', ['clientNetworkKey', 'expiresAt'])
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

  /** HMAC of the client bucket that began a register or authenticate ceremony; null for revocations. */
  @Column({ name: 'client_key', type: 'text', nullable: true })
  clientKey: string | null;

  /** HMAC of the network (IPv4 /24, IPv6 /48) of the client of a register or authenticate ceremony; else null. */
  @Column({ name: 'client_network_key', type: 'text', nullable: true })
  clientNetworkKey: string | null;

  /** SHA-256 of the session token that began a revocation; null for register and authenticate ceremonies. */
  @Column({ name: 'session_key', type: 'text', nullable: true })
  sessionKey: string | null;
}
