// The tests of the Spark endpoints with 100 % coverage of their modules: `npm run test:spark`. The `*.db-spec.ts`
// tests need a Postgres database that they wipe, named by SYNC_TEST_DATABASE_URL (as `npm run test:sync`). `npm test`
// runs the `*.spec.ts` tests of test/spark as well, without the database.
module.exports = {
  preset: 'ts-jest',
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
    'src/migrations/1799280000000-SparkSendRenew.ts',
    'src/migrations/1799290000000-SparkSendSignContext.ts',
    'src/migrations/1799310000000-SparkSendLookup.ts',
    'src/migrations/1799320000000-SparkReceiveFiat.ts',
    'src/migrations/1799330000000-SparkSwapPackage.ts',
    'src/migrations/1799340000000-SparkSendConfirmation.ts',
  ],
  coverageReporters: ['text', 'text-summary'],
  coverageThreshold: { global: { branches: 100, functions: 100, lines: 100, statements: 100 } },
};
