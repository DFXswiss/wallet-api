// The integration test of the Bitcoin sync against regtest: `npm run test:sync:regtest`. It needs the regtest chain of
// docker-compose.yml (`npm run regtest:up`) and a Postgres database that it wipes, named by SYNC_TEST_DATABASE_URL
// (docs/sync-service.md).
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/test/sync/regtest'],
  testMatch: ['**/*.regtest-spec.ts'],
  moduleFileExtensions: ['ts', 'js', 'json'],
};
