'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { REFUSED } = require('./refused');
const { listEndpoints } = require('./routes');
const { ROOT, renew } = require('./update');

const TIME = '2026-01-31T08:58:08.537Z';
const FOUR = [
  'GET /v1/wallet/ens/address',
  'GET /v1/wallet/ens/name',
  'GET /v1/wallet/lightning-address/{address}',
  'GET /v1/wallet/lnurl',
];
const endpoints = listEndpoints(ROOT);
const record = (endpoint, status, end = '') => ({ measuredAt: TIME, ms: 1.5, status, endpoint, end });
const renewed = (records) =>
  [...renew(new Map(), endpoints, records).rows].filter(([, row]) => row.measuredAt).map(([endpoint]) => endpoint);

test('the list holds exactly the four endpoints the owner named, each with a reason', () => {
  assert.deepEqual(Object.keys(REFUSED).sort(), FOUR);
  for (const [endpoint, reason] of Object.entries(REFUSED)) {
    assert.ok(endpoints.includes(endpoint), `${endpoint} is no endpoint of this service: remove its entry`);
    assert.ok(reason.trim().length > 20, `${endpoint} has no reason`);
  }
});

test('of all endpoints of the service only these four are measured by their 403', () => {
  assert.deepEqual(renewed(endpoints.map((endpoint) => record(endpoint, 403))).sort(), FOUR);
});

test('no other refusal or failure counts for them, and no 403 whose connection closed early', () => {
  for (const endpoint of FOUR) {
    assert.deepEqual(renewed([400, 401, 404, 429, 500, 503].map((status) => record(endpoint, status))), []);
    assert.deepEqual(renewed([record(endpoint, 403, 'aborted')]), []);
  }
});

test('an entry stops the script as soon as its endpoint answers a request', () => {
  for (const endpoint of FOUR) {
    for (const status of [200, 204, 302]) {
      assert.throws(
        () => renew(new Map(), endpoints, [record(endpoint, 403), record(endpoint, status)]),
        (error) => error.message.startsWith(`${endpoint} answered ${status}`) && /refused\.js/.test(error.message),
      );
    }
  }
});
