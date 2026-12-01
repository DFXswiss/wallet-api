import { WalletSchema1740000000000 } from '../migrations/1740000000000-WalletSchema';
import { BitcoinPreparedPayment1795824000000 } from '../migrations/1795824000000-BitcoinPreparedPayment';
import { PasskeyChallengeClientKey1796000000000 } from '../migrations/1796000000000-PasskeyChallengeClientKey';
import { SyncJobState1797000000000 } from '../migrations/1797000000000-SyncJobState';
import { SparkWallet1797000200000 } from '../migrations/1797000200000-SparkWallet';

/** Every migration, in order. The data source of the migration CLI and the tests use this list. */
export const WALLET_MIGRATIONS = [
  WalletSchema1740000000000,
  BitcoinPreparedPayment1795824000000,
  PasskeyChallengeClientKey1796000000000,
  SyncJobState1797000000000,
  SparkWallet1797000200000,
];
