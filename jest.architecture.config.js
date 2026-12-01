// The checks of the architecture rule (docs/architecture-rule.md): `npm run check:architecture`. The endpoint test
// needs a Postgres database, see test/architecture/endpoints-offline.spec.ts.
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/test/architecture'],
  testMatch: ['**/*.spec.ts'],
  moduleFileExtensions: ['ts', 'js', 'json'],
  clearMocks: true,
};
