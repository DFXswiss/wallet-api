import { ISOLATED_REGTEST_ENVIRONMENTS } from '../../bitcoin/chain/chain-networks';

/**
 * The settings of the live Waystone regtest path (README.md, "Live regtest path"), read from the variables of the
 * process by wallet-api and by the sync service alike. Only the sync service talks to the node (and, in the shared
 * mode, to the submission queue of the block producer); wallet-api only needs to know whether the path is on. The node
 * and the queue are always on 127.0.0.1: there is no variable for a host or a URL.
 *
 * Two modes (`WAYSTONE_REGTEST_MODE`):
 *
 * - `isolated` (also when unset or empty, but only on `loc`): the patched regtest node of the harness, which the sync
 *   service mines itself (faucet, `generateblock`). Only on `dev`, where it must be named explicitly, and `loc`
 *   (`ISOLATED_REGTEST_ENVIRONMENTS`).
 * - `shared`: the shared Waystone test network (waystone.info), reached through the loopback end of a private tunnel.
 *   The sync service reads the node only, never mines, has no faucet, hands signed payments to the producer's private
 *   submission queue and confirms them only by their inclusion in a block of the node's best chain. On every
 *   environment (`SHARED_ENVIRONMENTS`), and always named explicitly. The login of the node, the token of the queue and
 *   the key of the grant reserve belong to one environment each.
 */

/** The only host of the node and of the submission queue. */
export const WAYSTONE_NODE_HOST = '127.0.0.1';

/** The environments where the shared mode may run: every one there is; anything else is refused. */
export const SHARED_ENVIRONMENTS: readonly string[] = ['prd', 'stg', 'dev', 'loc'];

/** The one explorer URL of the shared mode. */
export const SHARED_EXPLORER_URL = 'https://waystone.info/';

/**
 * The database channel that wakes the Waystone job of the sync service. wallet-api notifies it in the transaction that
 * stores work for the job, once for each new row (`workPayload`).
 */
export const WAYSTONE_WORK_CHANNEL = 'waystone_work';

/** The kinds of that work: a new live address, named by its script, and the rows named by their id. */
export const WAYSTONE_WORK_KINDS = ['address', 'grant', 'faucet request', 'payment'] as const;

export type WaystoneWorkKind = (typeof WAYSTONE_WORK_KINDS)[number];

/** The payload that names one piece of work: `<kind>:<id>`, nothing of the account. */
export function workPayload(kind: WaystoneWorkKind, id: string): string {
  return `${kind}:${id}`;
}

const ROW_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** The form of the id of each kind: an address by its script, `OP_2 <32 bytes>` in lower-case hex, a row by its uuid. */
const WORK_ID: Readonly<Record<WaystoneWorkKind, RegExp>> = {
  address: /^5220[0-9a-f]{64}$/,
  grant: ROW_ID,
  'faucet request': ROW_ID,
  payment: ROW_ID,
};

/** The work a payload names, or undefined when it names none: an unknown kind, or an id that has not the form of its kind. */
export function workOf(payload: string): { kind: WaystoneWorkKind; id: string } | undefined {
  const [, name, id] = /^([^:]+):([^:]+)$/.exec(payload) ?? [];
  const kind = WAYSTONE_WORK_KINDS.find((known) => known === name);
  return kind && WORK_ID[kind].test(id) ? { kind, id } : undefined;
}

/**
 * The row of `sync_job_state` in which the sync service records how its last scan of all live addresses ended: the time
 * of the last one that got through, and the reason while the last one was missed. wallet-api answers from it whether the
 * balance of an account is current. It is no job of its own.
 */
export const WAYSTONE_UTXO_STATE = 'waystone.utxos';

/** The one form of an explorer URL that is answered in the isolated mode: a port on 127.0.0.1, nothing else. */
const ISOLATED_EXPLORER_URL = /^http:\/\/127\.0\.0\.1:[0-9]{2,5}\/$/;

export type WaystoneMode = 'isolated' | 'shared';

export type WaystoneEndpoint = { port: number; path: string };

export type WaystoneLiveConfig = {
  /**
   * The mode, or null when `WAYSTONE_REGTEST_MODE` has another value or is unset outside `loc` (the live path is off).
   */
  mode: WaystoneMode | null;
  /** Whether `WAYSTONE_REGTEST_MODE` is unset or empty (the caller names it in its log). */
  modeUnset: boolean;
  /** The node's RPC port and cookie (or login) file, or null when either is missing or malformed. */
  node: { port: number; cookiePath: string } | null;
  /** Shared mode only: the port of the submission queue and its token file, or null. */
  submit: { port: number; tokenPath: string } | null;
  /** The explorer URL when it has the one form of the mode, else null. */
  explorerUrl: string | null;
  /** Whether `WAYSTONE_REGTEST_EXPLORER_URL` was set but ignored (the caller logs it). */
  explorerIgnored: boolean;
};

/**
 * The mode of `WAYSTONE_REGTEST_MODE`. Unset or empty means `isolated` only on `loc` (the harnesses); on every other
 * environment the mode must be named, so the switch `waystoneRegtest` alone never connects a node there.
 */
function readMode(raw: string, environment: string | undefined): WaystoneMode | null {
  if (raw === 'isolated' || (raw === '' && environment === 'loc')) {
    return 'isolated';
  }
  return raw === 'shared' ? 'shared' : null;
}

/** A port and a file of two variables, or null when either is missing or malformed. */
function readEndpoint(get: (name: string) => string | undefined, portName: string, pathName: string) {
  const rawPort = get(portName)?.trim() ?? '';
  const path = get(pathName)?.trim() ?? '';
  const port = /^[0-9]{1,5}$/.test(rawPort) ? Number(rawPort) : 0;
  return port >= 1 && port <= 65535 && path !== '' ? { port, path } : null;
}

export function readWaystoneLiveConfig(get: (name: string) => string | undefined): WaystoneLiveConfig {
  const rawMode = get('WAYSTONE_REGTEST_MODE')?.trim() ?? '';
  const mode = readMode(rawMode, get('ENVIRONMENT'));
  const shared = mode === 'shared';
  const node = shared
    ? readEndpoint(get, 'WAYSTONE_SHARED_NODE_RPC_PORT', 'WAYSTONE_SHARED_NODE_COOKIE_PATH')
    : readEndpoint(get, 'WAYSTONE_REGTEST_NODE_RPC_PORT', 'WAYSTONE_REGTEST_NODE_COOKIE_PATH');
  const submit = shared ? readEndpoint(get, 'WAYSTONE_SHARED_SUBMIT_PORT', 'WAYSTONE_SHARED_SUBMIT_TOKEN_PATH') : null;
  const rawExplorer = get('WAYSTONE_REGTEST_EXPLORER_URL')?.trim() ?? '';
  const fits = shared ? rawExplorer === SHARED_EXPLORER_URL : ISOLATED_EXPLORER_URL.test(rawExplorer);
  const explorerUrl = mode !== null && fits ? rawExplorer : null;
  return {
    mode,
    modeUnset: rawMode === '',
    node: mode !== null && node ? { port: node.port, cookiePath: node.path } : null,
    submit: submit ? { port: submit.port, tokenPath: submit.path } : null,
    explorerUrl,
    explorerIgnored: rawExplorer !== '' && explorerUrl === null,
  };
}

/**
 * Whether wallet-api runs the live path: the isolated mode needs its two node variables and an environment of
 * `ISOLATED_REGTEST_ENVIRONMENTS`; the shared mode needs only its mode and an environment of `SHARED_ENVIRONMENTS`,
 * because wallet-api never talks to the node or the queue (the sync service's state of the node decides whether a route
 * may go on).
 */
export function liveAvailable(live: WaystoneLiveConfig, environment: string | undefined): boolean {
  if (live.mode === 'shared') {
    return SHARED_ENVIRONMENTS.includes(environment as string);
  }
  return (
    live.mode === 'isolated' && ISOLATED_REGTEST_ENVIRONMENTS.includes(environment as string) && live.node !== null
  );
}
