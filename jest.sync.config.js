// The tests of the sync service with 100 % coverage of its modules: `npm run test:sync`. The `*.db-spec.ts` tests need
// a Postgres database that they wipe, named by SYNC_TEST_DATABASE_URL (docs/sync-service.md). `npm test` runs the
// `*.spec.ts` tests of test/sync as well, without the database.
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/test/sync'],
  testMatch: ['**/*.spec.ts', '**/*.db-spec.ts'],
  moduleFileExtensions: ['ts', 'js', 'json'],
  clearMocks: true,
  collectCoverage: true,
  collectCoverageFrom: [
    'src/sync/**/*.ts',
    'src/database/**/*.ts',
    'src/migrations/1797000000000-SyncJobState.ts',
    'src/migrations/1797000100000-BitcoinSync.ts',
  ],
  // The regtest integration test runs on its own: `npm run test:sync:regtest`.
  testPathIgnorePatterns: ['/node_modules/', '<rootDir>/test/sync/regtest/'],
  coverageReporters: ['text', 'text-summary'],
  coverageThreshold: { global: { branches: 100, functions: 100, lines: 100, statements: 100 } },
};
