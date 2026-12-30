import { Test, TestingModule } from '@nestjs/testing';
import { CONFIRM_BEGIN_REQUESTS_PER_WINDOW } from '../../src/bitcoin/bitcoin-limits';
import { BitcoinSendService } from '../../src/bitcoin/bitcoin-send.service';
import { PASSWORD_CONFIRMATIONS, TransactionConfirmations } from '../../src/bitcoin/transaction-confirmations';
import { UltraService } from '../../src/bitcoin/ultra/ultra.service';
import { WalletFeatures } from '../../src/config/wallet-features';
import { EmailConfirmations } from '../../src/email-login/email-confirmation';
import { TransactionConfirmationController } from '../../src/bitcoin/transaction-confirmation.controller';
import { ConfirmationBeginLimiter } from '../../src/bitcoin/confirmation-begin-limiter';
import { PasskeyService } from '../../src/passkey/passkey.service';
import { SparkConfirmationController } from '../../src/spark/spark-confirmation.controller';
import { SparkService } from '../../src/spark/spark.service';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';

/**
 * Feature transactionPasskeyConfirmation, the wiring of the real application (AppModule, nothing overridden): Nest
 * injects the module's one TransactionConfirmations into BitcoinSendService (which the Ultra submit uses too), the
 * check reads the module's passkeys and switches, and the Spark send confirms through the same check. A
 * BitcoinSendService without the check has every signed submit refused while the switch is on, so a lost injection
 * would refuse every payment; the HTTP tests build the send service themselves and would not notice it. The e-mail
 * login's EmailConfirmations is the check's PASSWORD_CONFIRMATIONS provider (README.md, "Transaction confirmation",
 * "E-mail accounts"). Needs SYNC_TEST_DATABASE_URL.
 */
describe('the wiring of the transaction confirmation in AppModule (Postgres)', () => {
  let moduleRef: TestingModule;

  beforeAll(async () => {
    await (await freshSchema()).destroy();
    Object.assign(process.env, {
      ENVIRONMENT: 'loc',
      DATABASE_URL: testDatabaseUrl(),
      WALLET_SESSION_SECRET: 'confirmation-wiring-test-session-secret-32',
      PASSKEY_RP_ID: 'localhost',
      PASSKEY_ORIGIN: 'http://localhost:3000',
    });
    const { AppModule } = await import('../../src/app.module');
    moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  }, 60_000);

  afterAll(async () => {
    await moduleRef?.close();
  });

  const field = (instance: unknown, name: string): unknown => (instance as Record<string, unknown>)[name];

  it('hands the module check to the Bitcoin, Ultra and Spark sends', () => {
    const check = moduleRef.get(TransactionConfirmations, { strict: false });
    const features = moduleRef.get(WalletFeatures, { strict: false });
    const send = moduleRef.get(BitcoinSendService, { strict: false });
    expect(check).toBeInstanceOf(TransactionConfirmations);
    expect(field(send, 'confirmationCheck')).toBe(check);
    expect(field(send, 'features')).toBe(features);
    expect(field(check, 'features')).toBe(features);
    expect(field(check, 'passkeys')).toBe(moduleRef.get(PasskeyService, { strict: false }));
    // The Ultra submit checks through the same send service.
    expect(field(moduleRef.get(UltraService, { strict: false }), 'sendService')).toBe(send);
    // The Spark send confirms through the same check and switches.
    const spark = moduleRef.get(SparkService, { strict: false });
    expect(field(spark, 'features')).toBe(features);
    expect(field(spark, 'confirmations')).toBe(check);
  });

  it('gives the Bitcoin and the Spark begins one budget per account and the same client keys', () => {
    const bitcoin = moduleRef.get(TransactionConfirmationController, { strict: false });
    const spark = moduleRef.get(SparkConfirmationController, { strict: false });
    expect(field(bitcoin, 'begins')).toBeInstanceOf(ConfirmationBeginLimiter);
    expect(field(spark, 'begins')).toBe(field(bitcoin, 'begins'));
    expect(field(spark, 'clients')).toBe(field(bitcoin, 'clients'));
    // One budget: a begin of a Spark send uses up the budget of the account's Bitcoin begins, and the reverse.
    const begins = field(spark, 'begins') as ConfirmationBeginLimiter;
    const account = 'confirmation-wiring-budget';
    let taken = 0;
    try {
      for (;;) {
        (taken % 2 === 0 ? begins : (field(bitcoin, 'begins') as ConfirmationBeginLimiter)).take(account);
        taken += 1;
      }
    } catch (error) {
      expect(error).toMatchObject({ response: { code: 'PrepareRateLimited' } });
    }
    expect(taken).toBe(CONFIRM_BEGIN_REQUESTS_PER_WINDOW);
  });

  it('hands the e-mail login provider to the check under PASSWORD_CONFIRMATIONS', () => {
    const emails = moduleRef.get(EmailConfirmations, { strict: false });
    expect(emails).toBeInstanceOf(EmailConfirmations);
    expect(moduleRef.get(PASSWORD_CONFIRMATIONS, { strict: false })).toBe(emails);
    expect(field(moduleRef.get(TransactionConfirmations, { strict: false }), 'passwords')).toBe(emails);
  });
});
