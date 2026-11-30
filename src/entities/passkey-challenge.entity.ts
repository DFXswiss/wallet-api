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

  /** HMAC of the /48 network of an IPv6 client of a register or authenticate ceremony; null for IPv4 and revocations. */
  @Column({ name: 'client_network_key', type: 'text', nullable: true })
  clientNetworkKey: string | null;
}
