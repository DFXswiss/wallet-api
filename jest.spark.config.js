// The tests of the Spark endpoints with 100 % coverage of their modules: `npm run test:spark`. The `*.db-spec.ts`
// tests need a Postgres database that they wipe, named by SYNC_TEST_DATABASE_URL (as `npm run test:sync`). `npm test`
// runs the `*.spec.ts` tests of test/spark as well, without the database. The heavy run `spark coverage` of
// test/heavy-runs.json starts this whole suite and judges the 100 %; `spark routes` starts its database tests without
// coverage.
//
// ts-jest loads every file its tsconfig names, except the tests of testMatch, into one type checker for the whole run.
// tsconfig.json names every test of the repository, and those of the other runs do not fit into the heap of a VM with
// 2 GiB. tsconfig.spark.json names src/ and test/spark; what a test imports from elsewhere is still loaded and checked.
module.exports = {
  transform: { '^.+\\.ts$': ['ts-jest', { tsconfig: '<rootDir>/tsconfig.spark.json' }] },
  testEnvironment: 'node',
  // src/spark and the migrations are roots as well, so the coverage report names every file of collectCoverageFrom,
  // also one no test loads (Jest finds unloaded files only below its roots); the tests are only those of test/spark.
  roots: ['<rootDir>/test/spark', '<rootDir>/src/spark', '<rootDir>/src/migrations'],
  testMatch: ['<rootDir>/test/spark/**/*.spec.ts', '<rootDir>/test/spark/**/*.db-spec.ts'],
  moduleFileExtensions: ['ts', 'js', 'json'],
  clearMocks: true,
  collectCoverage: true,
  collectCoverageFrom: [
    'src/spark/**/*.ts',
    'src/migrations/1798200000000-SparkWallet.ts',
    'src/migrations/1798360000000-SparkIdentityProof.ts',
    'src/migrations/1799240000000-SparkLightningAddress.ts',
    'src/migrations/1799380000000-SparkSendRenew.ts',
    'src/migrations/1799390000000-SparkSendSignContext.ts',
    'src/migrations/1799410000000-SparkSendLookup.ts',
    'src/migrations/1799420000000-SparkReceiveFiat.ts',
    'src/migrations/1799430000000-SparkSwapPackage.ts',
    'src/migrations/1799440000000-SparkSendConfirmation.ts',
    'src/migrations/1799450000000-SparkLeafKey.ts',
    'src/migrations/1799512000000-SparkLiveEvents.ts',
    'src/migrations/1799573280000-SparkSendWait.ts',
  ],
  coverageReporters: ['text', 'text-summary'],
  coverageThreshold: { global: { branches: 100, functions: 100, lines: 100, statements: 100 } },
};
