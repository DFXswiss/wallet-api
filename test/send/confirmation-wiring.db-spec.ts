import { Test, TestingModule } from '@nestjs/testing';
import { BitcoinSendService } from '../../src/bitcoin/bitcoin-send.service';
import { PASSWORD_CONFIRMATIONS, TransactionConfirmations } from '../../src/bitcoin/transaction-confirmations';
import { UltraService } from '../../src/bitcoin/ultra/ultra.service';
import { WalletFeatures } from '../../src/config/wallet-features';
import { PasskeyService } from '../../src/passkey/passkey.service';
import { SparkService } from '../../src/spark/spark.service';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';

/**
 * Feature transactionPasskeyConfirmation, the wiring of the real application (AppModule, nothing overridden): Nest
 * injects the module's one TransactionConfirmations into BitcoinSendService (which the Ultra submit uses too), the
 * check reads the module's passkeys and switches, and the Spark send reads the same switches for its refusal. A
 * BitcoinSendService without the check has every signed submit refused while the switch is on, so a lost injection
 * would refuse every payment; the HTTP tests build the send service themselves and would not notice it. No provider of
 * PASSWORD_CONFIRMATIONS exists on this branch: the e-mail login (#183) adds it. Needs SYNC_TEST_DATABASE_URL.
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
    // The Spark send refuses by the same switches.
    expect(field(moduleRef.get(SparkService, { strict: false }), 'features')).toBe(features);
  });

  it('has no provider of PASSWORD_CONFIRMATIONS on this branch', () => {
    expect(() => moduleRef.get(PASSWORD_CONFIRMATIONS, { strict: false })).toThrow();
    expect(field(moduleRef.get(TransactionConfirmations, { strict: false }), 'passwords')).toBeUndefined();
  });
});
