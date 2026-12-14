import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { SessionGuard } from '../../src/auth/session.guard';
import { BitcoinFamilyGuard } from '../../src/bitcoin/bitcoin-family.guard';
import { BitcoinReceiptController } from '../../src/bitcoin/receipt/bitcoin-receipt.controller';
import { BitcoinReceiptModule } from '../../src/bitcoin/receipt/bitcoin-receipt.module';
import { BitcoinReceiptService } from '../../src/bitcoin/receipt/bitcoin-receipt.service';
import { BitcoinReceiptStore } from '../../src/bitcoin/receipt/bitcoin-receipt.store';
import { ReceiptLimiter } from '../../src/bitcoin/receipt/receipt-limiter';
import { ENVIRONMENT_CONFIGS } from '../../src/config/environments';
import { WalletFeatureGuard } from '../../src/config/wallet-feature.guard';
import { WalletFeatures } from '../../src/config/wallet-features';
import { WalletAccount } from '../../src/entities/wallet-account.entity';
import { isolatedConfig } from '../bitcoin-fixtures';

// The application's ConfigService, without process.env (the test runner may set ENVIRONMENT), and a DataSource that
// the session lookup of AuthModule injects; this test never reaches the database.
@Global()
@Module({
  providers: [
    { provide: ConfigService, useValue: isolatedConfig({ ENVIRONMENT: 'stg' }) },
    { provide: DataSource, useValue: {} },
  ],
  exports: [ConfigService, DataSource],
})
class IsolatedConfigModule {}

describe('the module of the chain receipts', () => {
  it('wires the route with its guards, the feature switch of the environment, the service, and the store', async () => {
    const store = { read: jest.fn() };
    const moduleRef = await Test.createTestingModule({ imports: [IsolatedConfigModule, BitcoinReceiptModule] })
      .overrideProvider(getRepositoryToken(WalletAccount))
      .useValue({})
      .overrideProvider(BitcoinReceiptStore)
      .useValue(store)
      .compile();

    expect(moduleRef.get(BitcoinReceiptController)).toBeInstanceOf(BitcoinReceiptController);
    expect(moduleRef.get(BitcoinReceiptService)).toBeInstanceOf(BitcoinReceiptService);
    expect(moduleRef.get(ReceiptLimiter)).toBeInstanceOf(ReceiptLimiter);
    expect(moduleRef.get(BitcoinReceiptStore)).toBe(store);
    expect(moduleRef.get(BitcoinFamilyGuard)).toBeInstanceOf(BitcoinFamilyGuard);
    expect(moduleRef.get(WalletFeatureGuard)).toBeInstanceOf(WalletFeatureGuard);
    expect(moduleRef.get(SessionGuard)).toBeInstanceOf(SessionGuard);
    // The switch comes from the environment file (compared with the file, not with a shipped value).
    expect(moduleRef.get(WalletFeatures).isEnabled('chainReceipts')).toBe(
      ENVIRONMENT_CONFIGS.stg.walletFeatures.chainReceipts,
    );
    await moduleRef.close();
  });
});
