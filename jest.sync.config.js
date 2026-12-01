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
    '<rootDir>/test/chain/**/*.spec.ts',
    '<rootDir>/test/chain/**/*.db-spec.ts',
    '<rootDir>/test/price-history.spec.ts',
    '<rootDir>/test/price-history-http.spec.ts',
  ],
  moduleFileExtensions: ['ts', 'js', 'json'],
  clearMocks: true,
  collectCoverage: true,
  collectCoverageFrom: [
    'src/sync/**/*.ts',
    'src/database/**/*.ts',
    'src/bitcoin/chain/**/*.ts',
    'src/prices/**/*.ts',
    'src/migrations/1797000000000-SyncJobState.ts',
    'src/migrations/1797000100000-BitcoinSync.ts',
    'src/migrations/1798000000000-PriceSync.ts',
  ],
  // The regtest integration test runs on its own: `npm run test:sync:regtest`.
  testPathIgnorePatterns: ['/node_modules/', '<rootDir>/test/sync/regtest/'],
  coverageReporters: ['text', 'text-summary'],
  coverageThreshold: { global: { branches: 100, functions: 100, lines: 100, statements: 100 } },
};
