module.exports = {
  testEnvironment: 'node',
  roots: ['<rootDir>/test'],
  testMatch: ['**/*.spec.ts'],
  // The architecture checks run on their own until step 9 of docs/sync-migration-plan.md: `npm run check:architecture`,
  // see jest.architecture.config.js.
  testPathIgnorePatterns: ['/node_modules/', '<rootDir>/test/architecture/'],
  moduleFileExtensions: ['ts', 'js', 'json'],
  // Every file is only transpiled here: each worker of Jest would check the types of the code again. `npm run lint`
  // checks them once, of every file (test/type-check.spec.ts).
  transform: { '^.+\\.ts$': ['ts-jest', { isolatedModules: true }] },
  // One worker per core; Jest itself would leave one core of the CI runner unused.
  maxWorkers: '100%',
  clearMocks: true,
};
