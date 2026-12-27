// The contract test of the Spark sign contexts against the real device code: `npm run test:spark-contract`. It needs
// a checkout of the packages repository with its dependencies installed (`npm ci` there), named by
// SPARK_DEVICE_PACKAGES, which no runner of this repository has, so it is not part of `npm test` and no required
// check; it runs by hand (docs/sync-service.md, "Contract test of the sign contexts"). The device code is loaded from
// that checkout's sources and transpiled the way its own tests do (its `dist` is ECMAScript modules, which Jest does
// not load here), with `@dfx.swiss/core` and `@dfx.swiss/waystone` mapped to their sources.
//
// Every file is only transpiled here (`isolatedModules`): ts-jest keeps one compiler per run, and this repository's
// settings would type-check the device's sources, which the packages repository type-checks itself. The contract
// test itself is type-checked by `npx tsc --noEmit -p tsconfig.json`.
const path = require('path');

const root = process.env.SPARK_DEVICE_PACKAGES ? path.resolve(process.env.SPARK_DEVICE_PACKAGES) : undefined;

module.exports = {
  transform: { '^.+\\.ts$': ['ts-jest', { isolatedModules: true, diagnostics: false }] },
  testEnvironment: 'node',
  roots: ['<rootDir>/test/contract'],
  testMatch: ['**/*.contract-spec.ts'],
  moduleFileExtensions: ['ts', 'js', 'json'],
  clearMocks: true,
  ...(root
    ? { moduleNameMapper: { '^@dfx.swiss/(core|waystone)$': path.join(root, 'packages/$1/src/index.ts') } }
    : {}),
};
