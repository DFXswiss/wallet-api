import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { walletError } from '../common/wallet-error';
import { BitcoinPreparedPayment } from '../entities/bitcoin-prepared-payment.entity';
import { MAX_LIVE_PREPARES, PREPARE_RETENTION_MS, PREPARE_SWEEP_INTERVAL_MS } from './bitcoin-limits';

const BITCOIN_PREPARE_ADVISORY_LOCK = 481201003;

export type NewPreparedPayment = Pick<
  BitcoinPreparedPayment,
  'walletAccountId' | 'blockchain' | 'txid' | 'psbt' | 'inputs' | 'outputs' | 'amount' | 'fee' | 'feeRate' | 'expiresAt'
>;

@Injectable()
export class BitcoinPaymentStore implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BitcoinPaymentStore.name);
  private sweepTimer?: NodeJS.Timeout;

  constructor(
    @InjectRepository(BitcoinPreparedPayment)
    private readonly payments: Repository<BitcoinPreparedPayment>,
    private readonly dataSource: DataSource,
  ) {}

  /**
   * Starts the background sweep: every {@link PREPARE_SWEEP_INTERVAL_MS} it deletes rows that expired more than
   * {@link PREPARE_RETENTION_MS} ago, so the retention holds also while nobody calls prepare or submit.
   */
  onModuleInit(): void {
    this.sweepTimer = setInterval(() => {
      this.sweepExpired(new Date()).catch(() => this.logger.warn('Sweeping expired prepared payments failed'));
    }, PREPARE_SWEEP_INTERVAL_MS);
    this.sweepTimer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
  }

  /**
   * Stores a prepared payment. Under a per-account advisory lock it deletes rows that expired more than
   * {@link PREPARE_RETENTION_MS} ago and refuses with 429 `PrepareRateLimited` once the account has
   * {@link MAX_LIVE_PREPARES} unexpired, unsubmitted rows.
   */
  async create(payment: NewPreparedPayment, now: Date): Promise<BitcoinPreparedPayment> {
    return this.dataSource.transaction(async (manager) => {
      await manager.query('SELECT pg_advisory_xact_lock($1::integer, hashtext($2))', [
        BITCOIN_PREPARE_ADVISORY_LOCK,
        payment.walletAccountId,
      ]);
      const payments = manager.withRepository(this.payments);
      await this.deleteExpired(payments, now);
      if ((await this.liveCount(payments, payment.walletAccountId, now)) >= MAX_LIVE_PREPARES) {
        throw walletError(429, 'PrepareRateLimited');
      }
      return payments.save(payments.create({ ...payment, submittedAt: null }));
    });
  }

  /** Unexpired, unsubmitted prepared payments of the account, read without a lock (for an early refusal). */
  async countLive(walletAccountId: string, now: Date): Promise<number> {
    return this.liveCount(this.payments, walletAccountId, now);
  }

  private liveCount(payments: Repository<BitcoinPreparedPayment>, walletAccountId: string, now: Date) {
    return payments
      .createQueryBuilder('payment')
      .where('payment.walletAccountId = :walletAccountId', { walletAccountId })
      .andWhere('payment.submittedAt IS NULL')
      .andWhere('payment.expiresAt > :now', { now })
      .getCount();
  }

  /** Deletes every row (of any account) that expired more than {@link PREPARE_RETENTION_MS} before `now`. */
  async sweepExpired(now: Date): Promise<void> {
    await this.deleteExpired(this.payments, now);
  }

  async find(id: string, walletAccountId: string, blockchain: string): Promise<BitcoinPreparedPayment | null> {
    return this.payments.findOneBy({ id, walletAccountId, blockchain });
  }

  /** Marks the account's own prepared payment as submitted; another account's id changes nothing. */
  async markSubmitted(id: string, walletAccountId: string, now: Date): Promise<void> {
    await this.payments
      .createQueryBuilder()
      .update(BitcoinPreparedPayment)
      .set({ submittedAt: now })
      .where('id = :id AND wallet_account_id = :walletAccountId AND submitted_at IS NULL', { id, walletAccountId })
      .execute();
  }

  // One DELETE on the "IDX_bitcoin_prepared_payment_expires" index; it touches only rows past retention.
  private async deleteExpired(payments: Repository<BitcoinPreparedPayment>, now: Date): Promise<void> {
    await payments
      .createQueryBuilder()
      .delete()
      .from(BitcoinPreparedPayment)
      .where('expires_at <= :cutoff', { cutoff: new Date(now.getTime() - PREPARE_RETENTION_MS) })
      .execute();
  }
}
