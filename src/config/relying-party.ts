import { WalletEnvironment, isKnownEnvironment } from './environment';

export type RelyingParty = {
  rpId: string;
  origin: string;
};

const PRODUCTION_RP_ID = 'app.dfx.swiss';
const PRODUCTION_ORIGIN = 'https://app.dfx.swiss';
const STAGING_RP_ID = 'stg-app.dfx.swiss';
const STAGING_ORIGIN = 'https://stg-app.dfx.swiss';
const DEVELOPMENT_RP_ID = 'dev-app.dfx.swiss';
const DEVELOPMENT_ORIGIN = 'https://dev-app.dfx.swiss';

function isHostOrUnder(rpId: string, host: string): boolean {
  return rpId === host || rpId.endsWith(`.${host}`);
}

function evaluateOrigin(rpId: string, origin: string, environment: WalletEnvironment): boolean {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) {
    return false;
  }
  if (parsed.protocol !== 'https:' && !(environment === 'loc' && parsed.protocol === 'http:')) {
    return false;
  }
  if (parsed.origin !== origin) {
    return false;
  }
  return parsed.hostname === rpId;
}

export function evaluateRelyingParty(
  environmentInput: string | undefined,
  rpIdInput: string | undefined,
  originInput: string | undefined,
): { configured: false; rpId?: undefined; origin?: undefined } | { configured: true; rpId: string; origin: string } {
  if (!isKnownEnvironment(environmentInput)) {
    return { configured: false };
  }
  const environment = environmentInput;
  if (!rpIdInput || !originInput) {
    return { configured: false };
  }
  if (rpIdInput.endsWith('.') || rpIdInput !== rpIdInput.toLowerCase()) {
    return { configured: false };
  }

  if (environment === 'prd') {
    return rpIdInput === PRODUCTION_RP_ID && originInput === PRODUCTION_ORIGIN
      ? { configured: true, rpId: rpIdInput, origin: originInput }
      : { configured: false };
  }

  if (environment === 'stg') {
    return rpIdInput === STAGING_RP_ID && originInput === STAGING_ORIGIN
      ? { configured: true, rpId: rpIdInput, origin: originInput }
      : { configured: false };
  }

  if (environment === 'dev' && rpIdInput === DEVELOPMENT_RP_ID) {
    return originInput === DEVELOPMENT_ORIGIN
      ? { configured: true, rpId: rpIdInput, origin: originInput }
      : { configured: false };
  }

  // An app.dfx.swiss credential works from any *.app.dfx.swiss page, so dev and loc reject the production RP id,
  // its descendants, and its parent domains. The stg and dev hosts are siblings of app.dfx.swiss, not hosts under it;
  // dev and loc reject the stg RP id and loc rejects the dev RP id, each with its descendants. dev accepts only the
  // exact dev RP id (handled above) and rejects hosts under it.
  if (
    isHostOrUnder(rpIdInput, PRODUCTION_RP_ID) ||
    PRODUCTION_RP_ID.endsWith(`.${rpIdInput}`) ||
    isHostOrUnder(rpIdInput, STAGING_RP_ID) ||
    isHostOrUnder(rpIdInput, DEVELOPMENT_RP_ID)
  ) {
    return { configured: false };
  }

  return evaluateOrigin(rpIdInput, originInput, environment)
    ? { configured: true, rpId: rpIdInput, origin: originInput }
    : { configured: false };
}

const LOCAL_RP_ID = 'localhost';

export type LocalRelyingPartyStatus =
  { state: 'absent' } | { state: 'invalid' } | { state: 'configured'; relyingParty: RelyingParty };

/**
 * The optional second relying party `PASSKEY_LOCAL_ORIGIN`: an app run on a developer's machine at
 * `http://localhost:<port>` against the hosted STG or DEV wallet-api. Its RP ID is `localhost`, so its passkeys and
 * the wallets derived from them are its own; it never reaches a passkey of the environment's app host.
 *
 * Only `stg` and `dev` accept it. A value on `prd` or `loc`, or a value that is not exactly `http://localhost` with an
 * optional port, is `invalid`: the service then treats the whole passkey configuration as unconfigured (503), so a
 * wrong setting is visible at once instead of being dropped.
 */
export function evaluateLocalRelyingParty(
  environmentInput: string | undefined,
  originInput: string | undefined,
): LocalRelyingPartyStatus {
  if (originInput === undefined || originInput === '') {
    return { state: 'absent' };
  }
  if (environmentInput !== 'stg' && environmentInput !== 'dev') {
    return { state: 'invalid' };
  }
  let parsed: URL;
  try {
    parsed = new URL(originInput);
  } catch {
    return { state: 'invalid' };
  }
  if (
    parsed.protocol !== 'http:' ||
    parsed.hostname !== LOCAL_RP_ID ||
    parsed.username ||
    parsed.password ||
    parsed.origin !== originInput
  ) {
    return { state: 'invalid' };
  }
  return { state: 'configured', relyingParty: { rpId: LOCAL_RP_ID, origin: originInput } };
}
