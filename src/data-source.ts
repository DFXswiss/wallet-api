import 'reflect-metadata';
import 'dotenv/config';
import { BitcoinPreparedPayment } from './entities/bitcoin-prepared-payment.entity';
import { PasskeyAddress } from './entities/passkey-address.entity';
import { PasskeyChallenge } from './entities/passkey-challenge.entity';
import { PasskeyCredential } from './entities/passkey-credential.entity';
import { PasskeyDiagnostic } from './entities/passkey-diagnostic.entity';
import { WalletAccount } from './entities/wallet-account.entity';
import { WalletMigrationSource } from './database/migration-source';
import { WALLET_MIGRATIONS } from './database/migrations';

if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL is required');
}

// The start of wallet-api (docker/entrypoint.sh) and the migration CLI run the migrations with this data source: one
// runner of a database at a time (`WalletMigrationSource`).
export default new WalletMigrationSource({
  type: 'postgres',
  url: process.env.DATABASE_URL,
  entities: [
    WalletAccount,
    PasskeyCredential,
    PasskeyChallenge,
    PasskeyAddress,
    PasskeyDiagnostic,
    BitcoinPreparedPayment,
  ],
  migrations: WALLET_MIGRATIONS,
  synchronize: false,
});
