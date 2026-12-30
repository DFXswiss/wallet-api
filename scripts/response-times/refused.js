'use strict';

/*
 * The endpoints that refuse every request on purpose, each with its reason. Their answer to a caller is the refusal,
 * so update.js takes the time of their 403 as their value. The maximum of the endpoint holds for it as for every value.
 *
 * Only the owner adds an entry: a refused request of any other endpoint did not do the work of its endpoint and never
 * counts. An entry goes as soon as its endpoint answers a request: update.js stops at such a record, and
 * test/response-times.spec.ts fails, for the ENS entries already when the service accepts ENS switched on.
 */

const REFUSAL = 403;

const REFUSED = {
  'GET /v1/wallet/ens/address':
    'ENS lookups stay off until the sync service resolves them (src/config/wallet-lookups.ts)',
  'GET /v1/wallet/ens/name': 'ENS lookups stay off until the sync service resolves them (src/config/wallet-lookups.ts)',
  'GET /v1/wallet/lightning-address/{address}':
    'replaced by POST /v1/wallet/lnurl/lookups, because no request may reach another service (src/lnurl/lnurl.service.ts)',
  'GET /v1/wallet/lnurl':
    'replaced by POST /v1/wallet/lnurl/lookups, because no request may reach another service (src/lnurl/lnurl.service.ts)',
};

module.exports = { REFUSAL, REFUSED };
