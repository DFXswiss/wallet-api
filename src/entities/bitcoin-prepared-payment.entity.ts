import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn } from 'typeorm';
import { WalletAccount } from './wallet-account.entity';

export type BitcoinPreparedInput = {
  txid: string;
  vout: number;
  value: number;
  address: string;
};

export type BitcoinPreparedOutputKind = 'destination' | 'change';

export type BitcoinPreparedOutput = {
  address: string;
  value: number;
  kind: BitcoinPreparedOutputKind;
};

/**
 * What ended an unsubmitted prepared payment: `released` (its account gave it up: `prepare/:prepareId/cancel`, a submit
 * without a signed transaction, the delete of its imported wallet), `superseded` (a newer prepare of the account), or
 * `inputsSpent` and `feeTooLow`: it was refused for that with 410, which tells its customer to start a new payment.
 */
export type PrepareEndReason = 'released' | 'superseded' | 'inputsSpent' | 'feeTooLow';

/**
 * An unsigned Bitcoin payment returned by `prepare`. `submit` accepts only a signed transaction whose txid equals
 * `txid`. For the P2WPKH inputs this service builds, the txid does not cover the witness, so the signed transaction
 * has the same txid as the unsigned one if and only if it spends the same inputs to the same outputs.
 */
@Entity('bitcoin_prepared_payment')
@Index('IDX_bitcoin_prepared_payment_wallet_account', ['walletAccountId'])
@Index('IDX_bitcoin_prepared_payment_expires', ['expiresAt'])
@Index('IDX_bitcoin_prepared_payment_txid', ['blockchain', 'txid', 'submittedAt', 'walletAccountId', 'id'])
// Partial (`WHERE submitted_at IS NULL`), created by migration `1798750000000-PreparedPaymentUnsubmittedIndex`; named
// here so a generated migration keeps it.
@Index('IDX_bitcoin_prepared_payment_unsubmitted_expires', { synchronize: false })
// Partial likewise, on (wallet_account_id, expires_at), created by migration `1799562480000-PreparedPaymentNoTimeLimit`.
@Index('IDX_bitcoin_prepared_payment_unsubmitted_account', { synchronize: false })
export class BitcoinPreparedPayment {
  /** The ids of an account's prepared payments of one transaction share their first 80 bits (`prepare-kin.ts`). */
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'wallet_account_id', type: 'uuid' })
  walletAccountId: string;

  @ManyToOne(() => WalletAccount, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'wallet_account_id' })
  walletAccount: WalletAccount;

  @Column({ name: 'blockchain', type: 'text' })
  blockchain: string;

  @Column({ name: 'txid', type: 'text' })
  txid: string;

  @Column({ name: 'psbt', type: 'text' })
  psbt: string;

  @Column({ name: 'inputs', type: 'jsonb' })
  inputs: BitcoinPreparedInput[];

  @Column({ name: 'outputs', type: 'jsonb' })
  outputs: BitcoinPreparedOutput[];

  /** Sats. Postgres `bigint` is returned as a string by the driver. */
  @Column({ name: 'amount', type: 'bigint' })
  amount: string;

  /** Sats. Postgres `bigint` is returned as a string by the driver. */
  @Column({ name: 'fee', type: 'bigint' })
  fee: string;

  /** sat/vB in steps of 0.1 (migration `1799170000000-FractionalFeeRate`). */
  @Column({ name: 'fee_rate', type: 'double precision' })
  feeRate: number;

  /**
   * The end marker: `PREPARE_EXPIRES_AT` while the payment is live, else the time it ended, or the last time the sweep
   * looked at it and kept it (`SpendTransaction.sweepEnded`). No time limit, but for a payment the provider of
   * OpenCryptoPay broadcasts: from the start the time until which it may be handed over.
   */
  @Column({ name: 'expires_at', type: 'timestamptz' })
  expiresAt: Date;

  /** Why an unsubmitted payment ended; null while it is live, or when no cause was recorded. */
  @Column({ name: 'end_reason', type: 'text', nullable: true })
  endReason: PrepareEndReason | null;

  /**
   * When `submit` queued it. Also set, without an outbox row, for an ended payment whose own transaction, or a speed-up
   * or cancellation of it, is in a block all the same, or was refused after the node had taken it through another
   * prepared payment (`SpendTransaction.sweepEnded`): it is answered as such.
   */
  @Column({ name: 'submitted_at', type: 'timestamptz', nullable: true })
  submittedAt: Date | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}
