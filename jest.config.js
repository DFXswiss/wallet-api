module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/test'],
  testMatch: ['**/*.spec.ts'],
  // The architecture checks run on their own until step 9 of docs/sync-migration-plan.md: `npm run check:architecture`,
  // see jest.architecture.config.js.
  testPathIgnorePatterns: ['/node_modules/', '<rootDir>/test/architecture/'],
  moduleFileExtensions: ['ts', 'js', 'json'],
  clearMocks: true,
};
