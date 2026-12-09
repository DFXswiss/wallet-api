import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

export const SEED_PROTECTIONS = ['prf', 'password'] as const;

export type SeedProtection = (typeof SEED_PROTECTIONS)[number];

@Entity('wallet_account')
export class WalletAccount {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;

  @Column({ name: 'session_valid_after', type: 'timestamptz', nullable: true })
  sessionValidAfter: Date | null;

  /**
   * How the device unlocks the account's own seed, chosen once at registration: `prf` derives it from the passkey's PRF
   * output; `password` stores it as device-made ciphertext under a personal password (README, "Password wallet").
   */
  @Column({ name: 'seed_protection', type: 'text', default: 'prf' })
  seedProtection: SeedProtection;
}
