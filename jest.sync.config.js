// The tests of the sync service and of the routes that read its tables, with 100 % coverage of these modules:
// `npm run test:sync`. The `*.db-spec.ts` tests need a Postgres database that they wipe, named by
// SYNC_TEST_DATABASE_URL (docs/sync-service.md). `npm test` runs the `*.spec.ts` tests as well, without the database.
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/test'],
  testMatch: [
    '<rootDir>/test/sync/**/*.spec.ts',
    '<rootDir>/test/sync/**/*.db-spec.ts',
    '<rootDir>/test/price-history.spec.ts',
    '<rootDir>/test/price-history-http.spec.ts',
    '<rootDir>/test/wallet-lookups.spec.ts',
  ],
  moduleFileExtensions: ['ts', 'js', 'json'],
  clearMocks: true,
  collectCoverage: true,
  collectCoverageFrom: [
    'src/sync/**/*.ts',
    'src/database/**/*.ts',
    'src/prices/**/*.ts',
    // The lookups that wait for their sync (step 7).
    'src/config/wallet-lookups.ts',
    'src/lnurl/lnurl.service.ts',
    'src/ens/ens.service.ts',
    'src/migrations/1797000000000-SyncJobState.ts',
    'src/migrations/1798000000000-PriceSync.ts',
  ],
  coverageReporters: ['text', 'text-summary'],
  coverageThreshold: { global: { branches: 100, functions: 100, lines: 100, statements: 100 } },
};
