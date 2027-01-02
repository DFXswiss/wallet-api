import { setTimeout as pause } from 'node:timers/promises';
import type { SyncDatabase } from '../database';
import type { SyncJob } from '../job-runner';
import type { SyncLogger } from '../logger';
import { BlockFacts, ChainSpends, KEEP_BLOCKS, SpentSince, anchorOf, heirsOf, sharedBlock } from './waystone-chain';
import {
  GRANT_AMOUNT_SATS,
  GRANT_FEE_SATS,
  GRANT_MAX_INPUTS,
  GrantReserve,
  ReserveOutput,
} from './waystone-grant-reserve';
import { PendingGrant, WaystoneGrantStore } from './waystone-grant-store';
import { WAYSTONE_INTERVAL_MS, WAYSTONE_RUN_LIMIT_MS, nodeMismatch } from './waystone-job';
import {
  NodeAnswerTooLargeError,
  NodeLateError,
  NodeResultError,
  NodeRpcError,
  NodeScan,
  NodeTip,
  NodeUnreachableError,
  NodeUnspent,
  RunOverError,
  ScanBusyError,
  WaystoneNodeClient,
  tipOf,
} from './waystone-node-client';
import { SHARED_SUBMIT_BATCH, SharedPayment, StoredBlock, WaystoneSharedStore } from './waystone-shared-store';
import { boundedStatements } from './waystone-statements';
import { WaystoneSyncStore, WaystoneUtxo } from './waystone-store';
import {
  SubmitBusyError,
  SubmitRefusedError,
  SubmitUnclearError,
  SubmitUnreachableError,
  WaystoneSubmitClient,
} from './waystone-submit-client';
import { RETRY_MAX_MS, RETRY_MIN_MS, WaystoneRun, WaystoneWake } from './waystone-wake';

export const WAYSTONE_SHARED_JOB = 'waystone.shared';
/** Blocks one run reads at most (bounded catch-up); the rest follows in the next runs. */
export const MAX_BLOCKS_PER_RUN = 50;
/** The reason of a faucet request in the shared mode. */
export const NO_SHARED_FAUCET = 'the shared network has no faucet';
/** Grants one run signs at most. */
export const GRANT_SIGN_BATCH = 5;
/**
 * Grants the reserve signs per hour at most, whatever else happens (a bound on how fast it can be drained): at most
 * 14,400 a day, 158,400,000 sats with their fees (docs/sync-service.md, "Welcome grant", "Capacity").
 */
export const GRANTS_PER_HOUR = 600;
/**
 * Grants signed within the hour that wait for their block at most, so their place in one block and in the producer's
 * queue, which its payments and those of the other environments share, stays small. It is no limit of all waiting
 * grants: one that no block took within the hour stays queued and may still be mined beside newer ones, but does not
 * count any more, so one that is stuck never stops the others for good.
 */
export const GRANTS_OPEN = 10;
/**
 * The outputs the reserve is kept in at least: one for every open grant, because an output (or its change) pays the
 * next grant only once the block of the last one is read. While it has fewer, the change of a grant is split.
 */
export const RESERVE_OUTPUTS = GRANTS_OPEN;
/** Why the job fails when it could neither read the reserve nor pay the next grant from the change it knows. */
export const RESERVE_NOT_READ =
  'the grant reserve has more outputs than one answer takes, and the known change of its grants does not cover the next one: grants stay pending';
/** In the reason of a refusal: the consensus found an input of the transaction missing or spent, before all else of it. */
const INPUT_GONE = 'bad-txns-inputs-missingorspent';
/**
 * The parts of the run's time after which it begins no further block, no further call to the queue, and after which the
 * scans and the proof of their outputs end: the rest is for the writes and the commit.
 */
export const SCAN_SHARE = 1 / 2;
export const QUEUE_SHARE = 3 / 4;
export const UTXO_SHARE = 9 / 10;
/** Live scripts one `scantxoutset` asks for at most: a request of under a megabyte and an answer of a few. */
export const SCAN_CHUNK = 10_000;
/** How often a run asks for a scan while the node is busy with the one of another caller, and the pause in between. */
export const SCAN_ATTEMPTS = 5;
export const SCAN_PAUSE_MS = 1_000;
/**
 * The time after the end of a full run from which the next run is full again; the runs an event starts before it do only
 * the short work: first submissions, the signing of grants and the outputs of new addresses. A little below the interval,
 * so every run of the interval is full, also when its timer fires early; and by time, so steady events never keep the
 * full run away. No work waits for it: it is the safety net beside the events.
 */
export const FULL_PAUSE_MS = WAYSTONE_INTERVAL_MS - 1_000;
/** The part of the pause before a retry after which the run is full again, so the retry is one also when it fires early. */
const RETRY_SHARE = 9 / 10;
/** The coinbase maturity, a copy of the parameter of the Waystone standard (https://waystone.info/standard/). */
export const GRANT_COINBASE_MATURITY = 100;

/**
 * The outputs of a scan a grant may spend, largest first and each once: those of the reserve `script` that no other grant
 * holds (`locked`), a coinbase output with at least `GRANT_COINBASE_MATURITY` confirmations, any other one once it is in a
 * block.
 */
export function spendableOutputs(scan: NodeScan, script: string, locked: ReadonlySet<string>): NodeUnspent[] {
  const outputs = new Map<string, NodeUnspent>();
  for (const unspent of scan.unspents) {
    const outpoint = `${unspent.txid}:${unspent.vout}`;
    const mature = !unspent.coinbase || scan.height - unspent.height + 1 >= GRANT_COINBASE_MATURITY;
    if (unspent.scriptPubKey === script && mature && !locked.has(outpoint)) {
      outputs.set(outpoint, unspent);
    }
  }
  return [...outputs.values()].sort(largestFirst);
}

/** The order in which a grant takes the outputs of the reserve. */
function largestFirst(a: ReserveOutput, b: ReserveOutput): number {
  return b.amountSats - a.amountSats || a.txid.localeCompare(b.txid) || a.vout - b.vout;
}

/** A row the queue answers for: a payment of an account or a welcome grant. */
type Submittable = {
  kind: 'payment' | 'grant';
  row: SharedPayment;
  submitted(tip: StoredBlock): Promise<void>;
  /** Takes the refusal; answers whether that settled the row, or it stays queued. */
  rejected(reason: string, scanned: StoredBlock): Promise<boolean>;
  checked(): Promise<void>;
};

/** A queued grant and its transaction, which no chain can hold together with the transactions `heirs` (`heirsOf`). */
type Excluded = PendingGrant & { txid: string; heirs: ReadonlySet<string> };

/** A queued row found in a block: a payment or a grant. */
type QueuedRow = { kind: 'payment' | 'grant'; id: string };

/**
 * What a run got from the queue: the rows it answered for with the scan caught up, whether these were all it was asked,
 * and the rows of earlier runs it refused without a block; why the outputs were left out (null when they were not), and
 * the block the stored ones were read at; and whether grants wait because the reserve could not be read.
 */
type Answers = {
  answered: string[];
  all: boolean;
  refused: string[];
  utxosLeftOut: string | null;
  utxosAt: string | null;
  reserveNotRead: boolean;
};

/**
 * What the shared job remembers of the stored rows between two runs. A run that was rolled back or skipped leaves
 * nothing in it, and a run begins with a look whether it is still true of what is stored (`tip`).
 */
type Kept = {
  /** The highest stored block after the last committed run; another one means that somebody else stored blocks. */
  tip: string | null;
  /** Whether a block came since the queue last answered for every payment and grant it has. */
  askAll: boolean;
  /**
   * The rows the queue answered for since that block, over several runs: a 429 ends a run, and the next one goes on with
   * the rest instead of asking for all of them again.
   */
  asked: Set<string>;
  /**
   * The rows the queue had before and still owes an answer, the longest waiting first: a run meant to ask for them and got
   * none (the queue away, a 429, no clear answer), or got a refusal it could not take yet. The retry asks for them whether
   * it is full or short. A row never submitted is no such one: every run hands these over.
   */
  owed: Set<string>;
  /** The node's tip at which the reserve was too small for the next grant, until a block, a refused grant or a full run. */
  lowTip: string | null;
};

/** The outputs of a scan as they are stored. */
const utxosOf = ({ unspents }: NodeScan): WaystoneUtxo[] =>
  unspents.map(({ txid, vout, scriptPubKey, amountSats, height, coinbase }) => ({
    txid,
    vout,
    scriptPubKey,
    amountSats,
    height,
    coinbase,
  }));

/** A run that ended early, with the reason the node state records. */
class NodeGone extends Error {}

/** A scan the node was too busy or too slow for: the step that needs it is left out, the rest of the run goes on. */
class ScanLeftOut extends Error {}

/** The outputs of the live scripts at one tip, and the scripts the scan left out: their own outputs do not fit an answer. */
type LiveScan = NodeScan & { left: string[] };

/** The scripts a scan read: all it was asked for but the ones it left out. */
function readOf(scripts: readonly string[], { left }: LiveScan): string[] {
  const out = new Set(left);
  return scripts.filter((script) => !out.has(script));
}

/** A scan whose answer is larger than the client takes (`SCAN_ANSWER_LIMIT_BYTES`): it says nothing about the node. */
class ScanTooLarge extends ScanLeftOut {}

/** The bounds of a run; tests pass their own. `clock` is a monotonic time in milliseconds. */
export type SharedJobBounds = {
  limitMs?: number;
  clock?: () => number;
  scanChunk?: number;
  scanPauseMs?: number;
  fullPauseMs?: number;
};

/**
 * The job of the shared Waystone test network (live-config.ts, mode `shared`; docs/sync-service.md, "Waystone regtest
 * node"). It never mines and never relays through the node's mempool: the node is only read (`getblockchaininfo`,
 * `getblockhash`, `getblock`, `scantxoutset`), and signed payments and welcome grants go to the private submission queue
 * of the network's block producer. Every height it uses is the one the header of that block has and fits the scanned
 * blocks (`BlockFacts`); a contradiction is an error answer of the node, before anything is rolled back, signed or
 * stored. Each run:
 *
 * 1. checks the node (`nodeMismatch`: `chain` `regtest`, the rules version and the genesis block of this rules
 *    generation, else unavailable and nothing else);
 * 2. takes the advisory lock of the shared mode in its one database transaction (a second process skips the run);
 * 3. fails queued faucet requests (there is no faucet);
 * 4. follows the best chain: when the highest scanned block is no longer the node's block of its height, it walks
 *    back to the highest scanned block that still is, removes the blocks above it (with the incoming outputs recorded
 *    in them) and queues the payments and grants confirmed in them again; then it reads at most `MAX_BLOCKS_PER_RUN`
 *    new blocks, each checked against its parent, confirms every queued payment and grant whose txid is in one of
 *    them (also one refused before on another chain, and a grant by an earlier transaction of it) and records every output to a live address (`waystone_incoming`).
 *    Nothing else confirms, not the queue's `mined`;
 * 5. hands queued payments and grants to the queue: a first submission, or the identical hex again when the queue
 *    does not know it (any more): of each kind at most 10 never submitted and 10 submitted ones per run, in turns, each
 *    least recently answered first (a row stuck in one answer goes to the back, and neither sort takes the slots of the
 *    other), and after a new block every one the queue has, once each; after
 *    a 429 of the queue (`queue-full`, `rate-limited`) no call before its `Retry-After` has passed, then the ones it did
 *    not answer for yet. A payment the queue rejected (final: the node refused it alone with a consensus reason) or whose
 *    submission it refused (400 or 413) becomes `rejected` with its reason, a grant `failed` (never signed again), but
 *    only once the scan has caught up with the node, so a transaction that is in a block not yet read is never rejected.
 *    A grant refused because an input is missing or spent (`INPUT_GONE`) never fails for it: somebody with the key of the
 *    reserve spent the output, the chain changed, or a block holds the grant already. It stays queued with its transaction,
 *    which its block confirms, and the refusal is logged. Only when a block holds another transaction that spends one of its
 *    inputs is it signed anew, from what that one paid back to the reserve (`refusedForInputs`);
 * 6. with the operator reserve (`reserve`, only while the welcome grant is on) and once the scan has caught up, signs
 *    pending grants (README.md, "Welcome grant"): at most `GRANT_SIGN_BATCH` per run, `GRANTS_PER_HOUR` per hour and
 *    `GRANTS_OPEN` that wait for their block, each from mature reserve outputs no other grant holds (the change is split
 *    until the reserve has `RESERVE_OUTPUTS`); a reserve too small leaves them pending (logged). A reserve with more
 *    outputs than one answer of the node takes is asked for again once per full run at most; meanwhile the grants are
 *    signed from the change of the confirmed ones, which the stored rows name (`WaystoneGrantStore.ownChange`) and the
 *    blocks since then prove unspent (`ChainSpends`), also by transactions that are no grant, and when
 *    that is not enough they stay pending and the full runs fail after their commit, at the pace of any other full run
 *    (`RESERVE_NOT_READ`). The signing comes after the answers of the queue, so what a refused grant frees is used in the
 *    same run. A grant signed in a run is handed out only by a later run, after its bytes and its reserve inputs were
 *    committed: a rollback can never leave two transactions of one grant with the producer;
 * 7. makes the stored UTXOs of the live addresses those of `scantxoutset` (the node's best chain, so a reorg rebuilds
 *    them), `SCAN_CHUNK` scripts per call and all calls at one tip, writes only what changed (`storeUtxos`), and writes
 *    the height the node scanned them at with them, not the one the run started with: the chain may have
 *    become shorter meanwhile. When the node scanned them at another block than the highest one of step 4, the tip changed
 *    under the run (or blocks are left to read): the next run starts right after this one, whatever the tip is by then.
 *    The scan of the reserve in step 6 is compared in the same way, and signs nothing at another block.
 *
 * The node runs one scan at a time, for all of its callers together. While it is busy the run asks again, at most
 * `SCAN_ATTEMPTS` times; then, and when a scan or the proof of its outputs is late, the step that needs it is left out:
 * pending grants stay pending and are tried again after a backoff, the stored UTXOs and their height stay as they are,
 * everything else of the run is kept, and the node stays available. What was proven is kept, so a proof that is too long
 * for one run goes on in the next full one. A run without its UTXOs fails after its commit, so the state of the job shows
 * UTXOs that stay old. How the scan of the live addresses ended is recorded in the same transaction (`recordUtxoScan`),
 * so wallet-api marks a balance that may be old as such, and the addresses a scan read are recorded with their outputs
 * (`recordScannedScripts`). Only a full run counts as a success of the job.
 *
 * An unreachable node or an error answer ends the run with the node unavailable and rolls its transaction back; the
 * next run does the same work again (a submission again is the identical hex, which the queue takes once, and a grant
 * mined after a rolled-back submission is confirmed by the scan: it stays queued, and the block of its signing
 * (`attempt_height`, `attempt_hash`) starts the scan low enough also after a restart, on whatever chain; a grant signed
 * in a rolled-back run was never handed out and is signed again). What the run learned of the stored rows is forgotten
 * with it (`Kept`, `BlockFacts`), so the next run never leaves work out for a state that is not stored. An unreachable
 * queue leaves the payments and grants
 * queued and is logged; the node stays available.
 *
 * A run takes at most `limitMs` in all, however slowly the node, the queue and the database answer: with half of it used
 * the scan begins no further block (what it read is kept, the rest follows in the next run), with three quarters used
 * no further call goes to the queue (the rows stay queued), with nine tenths used a scan ends, and with all of it used
 * the run rolls back and fails. The node answered at the start of such a run, so it stays available: a long run is the
 * job's trouble, which its state shows, and no reason for the routes to refuse everyone. Each statement of the run is
 * bounded besides (`boundedStatements`); one that takes longer fails the run.
 *
 * `grantsEnabled` is the switch `waystoneWelcomeGrant`. While it is off the job signs no grant and hands none to the
 * producer (steps 5 and 6 leave the grants out). It still follows a grant whose transaction an earlier run handed out
 * to its block (step 4: confirmation and reorg), so the reserve outputs of a transaction that may still be mined stay
 * held and its status stays true (README.md, "Welcome grant", the declared exception of the switch).
 *
 * `wake` starts a run on every event: work stored by wallet-api and a new tip of the node (docs/sync-service.md,
 * "Events of the Waystone jobs"). A run that leaves work which waits for nothing (a grant it signed, blocks beyond its
 * bound, more new payments than its slots) starts the next one itself, one that has to wait (the `Retry-After` of the
 * queue, the hour of the two bounds of the grants) plans the next for the end of the wait, and one that did not get through or found
 * no queue is tried again after a backoff.
 *
 * A run that an event starts less than `FULL_PAUSE_MS` after the last full one is short: steps 1 and 2, the first
 * submission of payments and grants, the submitted ones the queue still owes an answer (`Kept.owed`), the signing, which needs the scan at the node's tip, and step 7 for exactly the live
 * addresses whose registration was announced. It reads no block, leaves the outputs of every other address as they are,
 * and plans the next full run for the end of that pause. It becomes a full run when the node has a block no full run has
 * met yet, so a new block costs at most one more; when the listener was away, because nobody knows which addresses came
 * then; and when the stored outputs are not those of the highest scanned block, to which the ones of a new address could
 * not be added.
 *
 * Every run that leaves work starts the next one itself, so the pause is only the safety net: after a run that ends below
 * the tip, for whatever reason, or that saw the tip move, the next one is full at once; after one that failed or had to
 * leave out the outputs, once the backoff has passed. The outputs of the reserve are asked for only when the limits allow
 * a grant to be signed, and not again at a tip at which the reserve was too small, unless a refused grant freed some.
 */
export function waystoneSharedJob(
  db: SyncDatabase,
  nodeClient: WaystoneNodeClient,
  queueClient: WaystoneSubmitClient,
  log: SyncLogger,
  now: () => number = Date.now,
  reserve: GrantReserve | null = null,
  grantsEnabled = reserve !== null,
  {
    limitMs = WAYSTONE_RUN_LIMIT_MS,
    clock = () => performance.now(),
    scanChunk = SCAN_CHUNK,
    scanPauseMs = SCAN_PAUSE_MS,
    fullPauseMs = FULL_PAUSE_MS,
  }: SharedJobBounds = {},
  wake = new WaystoneWake(),
): SyncJob {
  /** The start of the current run (`clock`); the runs of a job never overlap. */
  let startedAt = 0;
  /** What is left of a share of the run's time, in milliseconds. */
  const left = (share: number) => startedAt + limitMs * share - clock();
  const node = nodeClient.within(() => left(1));
  const scanner = nodeClient.within(() => left(UTXO_SHARE));
  const queue = queueClient.within(() => left(QUEUE_SHARE));
  const state = new WaystoneSyncStore(db);
  const facts = new BlockFacts(scanner);
  const spends = new ChainSpends(scanner, facts);
  /** Whether a walk for spent outputs may ask for another block: the scans and the writes come after it. */
  const walksOn = () => left(QUEUE_SHARE) > 0;
  /** No call to the queue before this time (ms): the `Retry-After` of its last 429, which holds whatever becomes of the run. */
  let queueNotBefore = 0;
  /** What the job knows of the stored rows. A run works on a copy, which `once` keeps only with the commit. */
  let memory: Kept = { tip: null, askAll: true, asked: new Set(), owed: new Set(), lowTip: null };
  /**
   * What the last finished run learned to be refused without a block since the queue answered last. The producer mines a
   * block when it refuses a transaction, so the next run finds that block, or the refusal is one nothing announced.
   */
  let refused: readonly string[] = [];
  /** Whether the current run does everything, or only the short work of an event. */
  let full = true;
  /** Whether the current run did nothing because another run holds the lock. */
  let skipped = false;
  /** Whether grants wait after the current run because the reserve could not be read. */
  let reserveNotRead = false;
  /** The scripts (live ones and the reserve) whose own outputs were more than one answer takes at their last scan. */
  const oversized = new Set<string>();
  /** The refused grants of the current run whose transaction the scanned chain excludes, with what may pay them instead. */
  let excluded: Excluded[] = [];
  /** When the next run is full (`clock`), and the pause before it after a full run that failed. */
  let fullAt = -Infinity;
  let failedPauseMs = RETRY_MIN_MS;
  /** The run left work that waits for nothing and needs a full run, so the next one is full. */
  let unfinished = false;
  /**
   * The node's tip the last full run met, also one that was rolled back: this is the pace and no fact about the stored
   * rows. Such a run has its next full one after the backoff; the short runs before that still hand payments over.
   */
  let fullTip: string | null = null;
  /** The block the stored outputs of all live addresses were read at; null when the last full run left them out. */
  let utxosAt: string | null = null;
  /** A block came: the queue is asked for everything it has, each row once. */
  const askForAll = () => {
    memory.askAll = true;
    memory.asked.clear();
  };
  /** Names the blocks of a finished scan in the order of the chain (none is no news). */
  const newBlocks = (run: WaystoneRun, hashes: readonly string[]) => {
    run.found('block', hashes);
    if (hashes.length > 0) {
      askForAll();
    }
  };

  /** The one write after a run that kept nothing, in a bounded transaction of its own. */
  const record = (status: 'ok' | 'unavailable', reason: string | null) =>
    db.transaction((tx) => state.writeNodeState(status, null, reason, boundedStatements(tx)));

  const unavailable = async (reason: string) => {
    log.warn('waystone shared node unavailable', { reason });
    await record('unavailable', reason);
  };

  /** The next run follows at once and is full. */
  const goOn = (run: WaystoneRun) => {
    unfinished = true;
    run.again();
  };

  /** The unspent outputs of the scripts, or `ScanLeftOut` when the node stays busy, is late or answers too much. */
  const scan = async (scripts: readonly string[]): Promise<NodeScan> => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await scanner.scanScripts(scripts);
      } catch (error) {
        const busy = error instanceof ScanBusyError;
        if (busy && attempt < SCAN_ATTEMPTS && left(UTXO_SHARE) > scanPauseMs) {
          await pause(scanPauseMs);
        } else if (busy || error instanceof NodeLateError || error instanceof RunOverError) {
          throw new ScanLeftOut((error as Error).message);
        } else if (error instanceof NodeAnswerTooLargeError) {
          throw new ScanTooLarge(error.message);
        } else {
          throw error;
        }
      }
    }
  };

  /** What a scan of scripts read, and the scripts whose own outputs are more than one answer takes. */
  type PartScan = { parts: NodeScan[]; left: string[] };

  /**
   * The scan of scripts whose answer may be larger than the client takes: it asks again for each half, down to a single
   * script. A script whose own outputs do not fit is left out and named; it says nothing about the others.
   */
  const scanHalved = async (scripts: readonly string[]): Promise<PartScan> => {
    try {
      const part = await scan(scripts);
      scripts.forEach((script) => oversized.delete(script));
      return { parts: [part], left: [] };
    } catch (error) {
      if (!(error instanceof ScanTooLarge)) {
        throw error;
      }
      if (scripts.length === 1) {
        oversized.add(scripts[0]);
        return { parts: [], left: [...scripts] };
      }
      const half = Math.ceil(scripts.length / 2);
      const first = await scanHalved(scripts.slice(0, half));
      const second = await scanHalved(scripts.slice(half));
      return { parts: [...first.parts, ...second.parts], left: [...first.left, ...second.left] };
    }
  };

  /**
   * The scan of all scripts in calls of `scanChunk`, and the scripts it had to leave out (`scanHalved`). Only answers of
   * one tip are one scan, so it begins again when it moves. A script left out before is asked alone, so it costs one
   * call and never the halving of a whole chunk again.
   */
  const scanAll = async (scripts: readonly string[]): Promise<LiveScan> => {
    const alone = scripts.filter((script) => oversized.has(script));
    const others = scripts.filter((script) => !oversized.has(script));
    for (let attempt = 1; attempt <= SCAN_ATTEMPTS; attempt++) {
      const parts: NodeScan[] = [];
      const left: string[] = [];
      const atOneTip = () => parts.every((part) => part.hash === parts[0].hash);
      const take = (read: PartScan) => {
        parts.push(...read.parts);
        left.push(...read.left);
      };
      for (let first = 0; first < others.length && atOneTip(); first += scanChunk) {
        take(await scanHalved(others.slice(first, first + scanChunk)));
      }
      for (let n = 0; n < alone.length && atOneTip(); n++) {
        take(await scanHalved([alone[n]]));
      }
      if (parts.length === 0) {
        // Nothing was read: the tip is the node's own.
        return { ...tipOf(await scanner.getBlockchainInfo()), unspents: [], left };
      }
      if (atOneTip()) {
        const [{ hash, height }] = parts;
        return { hash, height, unspents: parts.flatMap((part) => part.unspents), left };
      }
    }
    throw new ScanLeftOut('the tip of the node moves between the scans of one run');
  };

  /** Says which addresses a scan left out; their stored outputs stay, and wallet-api marks their balances as old. */
  const warnLeft = (left: readonly string[]) => {
    if (left.length > 0) {
      log.warn('waystone shared scan left addresses out: their outputs are more than one answer takes', {
        addresses: left.length,
      });
    }
  };

  /** A proof about a scan, in the time of the scans: when that is used up, the step is left out. */
  const inScanTime = async <T>(proof: () => Promise<T>): Promise<T> => {
    try {
      return await proof();
    } catch (error) {
      throw error instanceof RunOverError ? new ScanLeftOut(error.message) : error;
    }
  };

  /** Does a step that needs a scan; answers the reason when it was left out, else null. */
  const unlessLeftOut = async (step: string, action: () => Promise<void>): Promise<string | null> => {
    try {
      await action();
      return null;
    } catch (error) {
      if (!(error instanceof ScanLeftOut)) {
        throw error;
      }
      log.warn('waystone shared scan left out: the node is busy or slow', { step, reason: error.message });
      return error.message;
    }
  };

  /**
   * Where the first scan starts: right after the lowest block the best chain shares with the one of a queued attempt
   * (`after`, which the first block must name as its parent), else at the node's tip.
   */
  const scanStart = async (
    store: WaystoneSharedStore,
    grants: WaystoneGrantStore,
    nodeTip: number,
  ): Promise<{ first: number; after?: NodeTip }> => {
    let start: { first: number; after?: NodeTip } = { first: nodeTip };
    for (const attempt of [...(await store.attempts()), ...(await grants.attempts())]) {
      const after = await sharedBlock(node, anchorOf(attempt), nodeTip);
      const first = (after?.height ?? 0) + 1;
      start = first <= start.first ? { first, after } : start;
    }
    return start;
  };

  /** Removes the scanned blocks above `height` and queues their payments and grants again. */
  const rollback = async (
    run: WaystoneRun,
    store: WaystoneSharedStore,
    grants: WaystoneGrantStore,
    height: number,
  ): Promise<string[]> => {
    const payments = await store.rollbackAbove(height);
    const requeued = await grants.rollbackAbove(height);
    run.opened('payment', payments);
    run.opened('grant', requeued);
    return [...payments, ...requeued];
  };

  /**
   * Proves that the best chain has `block` and leaves the scanned one right above it: it is the tip, or the next block
   * names it as the one before. Without a block the tip itself must be on the best chain. Else nothing is rolled back.
   */
  const proveFork = async (block: StoredBlock | undefined, tip: NodeTip) => {
    let fits: boolean;
    if (block && block.height < tip.height) {
      const height = block.height + 1;
      const above = await node.getBlock(await node.getBlockHash(height), height);
      facts.block(above);
      fits = above.previousblockhash === block.hash;
    } else {
      fits = (block ? block.hash : await node.getBlockHash(tip.height)) === tip.hash;
    }
    if (!fits) {
      throw new NodeResultError('the node names blocks that are not one chain above the scanned ones');
    }
  };

  /**
   * The highest scanned block the node still has at its height, after removing the ones above it; when none is left,
   * everything scanned is removed and the scan starts again `KEEP_BLOCKS` below the lowest scanned block.
   */
  const followBestChain = async (
    run: WaystoneRun,
    store: WaystoneSharedStore,
    grants: WaystoneGrantStore,
    tip: NodeTip,
  ): Promise<{ parent: StoredBlock } | { restart: number }> => {
    const nodeTip = tip.height;
    const stored = await store.blocks();
    for (const block of stored) {
      if (block.height <= nodeTip && (await node.getBlockHash(block.height)) === block.hash) {
        await proveFork(block, tip);
        const requeued = await rollback(run, store, grants, block.height);
        if (requeued.length > 0) {
          log.warn('waystone shared reorg: payments queued again', { height: block.height, payments: requeued });
        }
        return { parent: block };
      }
    }
    await proveFork(undefined, tip);
    const requeued = await rollback(run, store, grants, -1);
    log.warn('waystone shared reorg below every scanned block: scanning again', { payments: requeued });
    const lowest = (stored.at(-1) as StoredBlock).height;
    return { restart: Math.max(0, Math.min(lowest, nodeTip) - KEEP_BLOCKS) };
  };

  /** Reads the new blocks of the best chain; answers the block up to which the chain is scanned. */
  const scanChain = async (
    run: WaystoneRun,
    store: WaystoneSharedStore,
    grants: WaystoneGrantStore,
    tip: NodeTip,
    scripts: readonly string[],
  ): Promise<StoredBlock> => {
    const nodeTip = tip.height;
    let parent = await store.tip();
    let first: number;
    /** The block the first one must be on where no scanned one tells it. */
    let after: NodeTip | undefined;
    const hashes: string[] = [];
    if (parent && (parent.height > nodeTip || (await node.getBlockHash(parent.height)) !== parent.hash)) {
      const followed = await followBestChain(run, store, grants, tip);
      parent = 'parent' in followed ? followed.parent : undefined;
      first = 'parent' in followed ? followed.parent.height + 1 : followed.restart;
      if (parent) {
        // The news of a reorg is the chain as it is now, also when it only became shorter.
        hashes.push(parent.hash);
      }
    } else if (parent) {
      first = parent.height + 1;
    } else {
      ({ first, after } = await scanStart(store, grants, nodeTip));
    }
    const last = Math.min(nodeTip, first + MAX_BLOCKS_PER_RUN - 1);
    const queued = new Map<string, QueuedRow>();
    for (const [txid, id] of await store.queuedTxids()) {
      queued.set(txid, { kind: 'payment', id });
      run.open('payment', [id]);
    }
    for (const [txid, id] of await grants.queuedTxids()) {
      queued.set(txid, { kind: 'grant', id });
      run.open('grant', [id]);
    }
    const live = new Set(scripts);
    let scanned = first - 1;
    for (let height = first; height <= last; height++) {
      // Without a block to go on from the first one is always read, so every run gets on.
      if (parent && left(SCAN_SHARE) <= 0) {
        log.warn('waystone shared scan stopped early: the node is slow', { scanned, tip: nodeTip });
        break;
      }
      const hash = await node.getBlockHash(height);
      const block = await node.getBlock(hash, height);
      if (parent && block.previousblockhash !== parent.hash) {
        // The chain moved while it was read: the next run follows it from the stored blocks.
        log.warn('waystone shared chain moved during the scan', { height });
        break;
      }
      if (after && height === first && block.previousblockhash !== after.hash) {
        // The chain moved since the start of the scan was looked up: a payment below it would never be read.
        throw new NodeResultError('the chain of the node changed before its first block was read');
      }
      facts.block(block);
      if (reserve) {
        spends.take(block);
      }
      run.link([block]);
      await store.addBlock(height, hash);
      // Before the queued rows of the block are confirmed: what is not queued may have been refused on another chain.
      const others = block.tx.slice(1).flatMap((tx) => (queued.has(tx.txid) ? [] : [tx.txid]));
      if (others.length > 0) {
        const confirmed = [
          ...(await store.confirmedAfterAll(others, { height, hash })),
          ...(await grants.confirmedAfterAll(others, { height, hash })),
          ...(await grants.confirmedByEarlier(others, { height, hash })),
        ];
        if (confirmed.length > 0) {
          log.warn('waystone shared chain holds refused payments after all: confirmed', {
            height,
            payments: confirmed,
          });
        }
      }
      for (const tx of block.tx) {
        const row = queued.get(tx.txid);
        if (row !== undefined) {
          await (row.kind === 'payment'
            ? store.confirmed(row.id, hash, height)
            : grants.confirmed(row.id, hash, height));
          queued.delete(tx.txid);
        }
        for (const [vout, output] of tx.vout.entries()) {
          if (live.has(output.script)) {
            await store.addIncoming({
              txid: tx.txid,
              vout,
              scriptPubKey: output.script,
              amountSats: output.valueSats,
              blockHash: hash,
              height,
            });
          }
        }
      }
      parent = { height, hash };
      scanned = height;
      hashes.push(hash);
    }
    await store.pruneBelow(scanned - KEEP_BLOCKS + 1);
    newBlocks(run, hashes);
    if (scanned < nodeTip) {
      // The event of the tip announces every block below it, which only the runs that read up to it can prove.
      run.behind(tip.hash);
    }
    // Without a stored block to go on from, the first one is at or below the tip and is read without a parent check.
    return parent as StoredBlock;
  };

  /** Whether the node scanned at another block than `block`: the next run starts at once and judges that block. */
  const tipMoved = (run: WaystoneRun, block: StoredBlock, scan: { hash: string }): boolean => {
    const moved = scan.hash !== block.hash;
    if (moved) {
      run.late([scan.hash]);
      goOn(run);
    }
    return moved;
  };

  /**
   * The outputs of the reserve, or undefined when they are more than one answer takes. Anyone can cause that by paying
   * small amounts to its address, so it is no reason for a retry: the node, which runs one scan at a time for everyone, is
   * asked again only by the next full run.
   */
  const scanReserve = async (signer: GrantReserve): Promise<NodeScan | undefined> => {
    if (!full && oversized.has(signer.scriptPubKey)) {
      return undefined;
    }
    const { parts } = await scanHalved([signer.scriptPubKey]);
    return parts[0];
  };

  /**
   * The change of the grants that is unspent on the chain of `tip`: every block from the one that created it up to `tip`
   * was read, and no transaction in them spends it. What is older than `KEEP_BLOCKS`, and what the walk did not come down
   * to, is not proven and left out; `whole` tells whether there is some of the latter, for which the next run goes on.
   */
  const provenChange = async (grants: WaystoneGrantStore, signer: GrantReserve, tip: StoredBlock) => {
    const change = (await grants.ownChange(signer)).filter((output) => output.height > tip.height - KEEP_BLOCKS);
    const first = Math.min(tip.height + 1, ...change.map((output) => output.height));
    const outpoint = (output: ReserveOutput) => `${output.txid}:${output.vout}`;
    const way = await inScanTime(() => spends.since(tip, first, change.map(outpoint), walksOn));
    const unspent = change.filter((output) => output.height >= way.lowest && !way.spent.has(outpoint(output)));
    return { unspent, whole: way.whole };
  };

  /**
   * Signs pending grants from the reserve: mature outputs not held by a queued or confirmed grant (`spendableOutputs`), at
   * most `GRANT_MAX_INPUTS` per grant. While the reserve has fewer mature outputs than `RESERVE_OUTPUTS`, held ones
   * included, the change of the next grant makes up for the missing ones. When the reserve has more outputs than one
   * answer takes, they are those of `provenChange`, which are proven at `tip`, the node's tip at the start of the run. The
   * node is not asked for its tip again. When a reorg comes after that, the next run follows it: it queues the grants whose
   * blocks are gone again.
   *
   * Before the pending grants come the queued ones the chain excludes (`refusedForInputs`), each only from the outputs of
   * its `heirs`. Without enough of them it stays as it is, and the next full run looks again.
   */
  const signGrants = async (
    run: WaystoneRun,
    grants: WaystoneGrantStore,
    signer: GrantReserve,
    tip: StoredBlock,
    chain: ReadonlyMap<number, string>,
    answers: Answers,
  ) => {
    await grants.failOrphans();
    const hourly = GRANTS_PER_HOUR - (await grants.signedWithin(3600));
    if (hourly <= 0) {
      log.warn('waystone grant hourly budget used: grants stay pending', { perHour: GRANTS_PER_HOUR });
    }
    const open = GRANTS_OPEN - (await grants.openWithin(3600));
    // A queued grant that is signed anew takes no further place among the open ones, and it is older than the pending ones.
    const batch = Math.max(0, Math.min(GRANT_SIGN_BATCH, hourly));
    const anew = excluded.slice(0, batch);
    let pending: PendingGrant[] = [];
    if (hourly <= 0 || open <= 0) {
      // A block or a refusal that frees one of the `GRANTS_OPEN` has its own run; the end of the hour frees one as well.
      if ((await grants.pending(1)).length > 0) {
        run.after(
          hourly <= 0 ? await grants.budgetFreeIn(GRANTS_PER_HOUR, 3600) : await grants.openFreeIn(GRANTS_OPEN, 3600),
        );
      }
    } else if (batch > anew.length) {
      pending = await grants.pending(Math.min(batch - anew.length, open));
      run.open(
        'grant',
        pending.map((grant) => grant.id),
      );
    }
    if (anew.length + pending.length === 0) {
      return;
    }
    const reserveScan = await scanReserve(signer);
    /** The spendable outputs of the scan, each to be looked up in its block before it is spent. */
    let scanned: NodeUnspent[] = [];
    let spendable: ReserveOutput[];
    let mature: number;
    /** Whether all known change was looked at; a scan always names all outputs. */
    let whole = true;
    if (reserveScan) {
      await inScanTime(() => facts.tip(reserveScan));
      if (tipMoved(run, tip, reserveScan)) {
        return;
      }
      mature = spendableOutputs(reserveScan, signer.scriptPubKey, new Set()).length;
      scanned = spendableOutputs(reserveScan, signer.scriptPubKey, await grants.lockedOutpoints());
      spendable = [...scanned];
    } else {
      const change = await provenChange(grants, signer, tip);
      whole = change.whole;
      mature = change.unspent.length;
      spendable = change.unspent.filter((output) => !output.held).sort(largestFirst);
      log.warn('waystone grant reserve not read: its outputs are more than one answer takes', {
        reserve: signer.address,
        knownOutputs: spendable.length,
        pending: pending.length,
      });
    }
    let missing = Math.max(0, RESERVE_OUTPUTS - mature);
    const need = GRANT_AMOUNT_SATS + GRANT_FEE_SATS;
    /** The outputs for the next grant, of these transactions only where they are named; undefined when they are too little. */
    const choose = (from?: ReadonlySet<string>): ReserveOutput[] | undefined => {
      const chosen: ReserveOutput[] = [];
      let total = 0;
      for (const output of spendable) {
        if (total < need && chosen.length < GRANT_MAX_INPUTS && (!from || from.has(output.txid))) {
          chosen.push(output);
          total += output.amountSats;
        }
      }
      if (total < need) {
        return undefined;
      }
      spendable = spendable.filter((output) => !chosen.includes(output));
      return chosen;
    };
    const sign = async (script: string, chosen: ReserveOutput[]) => {
      if (reserveScan) {
        // Only what is spent is looked up in its block: the reserve may have an output in every block.
        const spent = scanned.filter((output) => chosen.includes(output));
        await inScanTime(() => facts.coins(spent, reserveScan, chain));
      }
      const signed = signer.sign(chosen, script, missing + 1, now());
      missing = 0;
      // Only a later run hands it out.
      run.again();
      return signed;
    };
    for (const { id, script_pubkey, txid, heirs } of anew) {
      const chosen = choose(heirs);
      if (chosen) {
        const signed = await sign(script_pubkey, chosen);
        await grants.replaced(id, signed, chosen);
        // The queue answered for the transaction the grant had before, and not for this one.
        memory.asked.delete(id);
        answers.answered = answers.answered.filter((answered) => answered !== id);
        log.info('waystone grant signed anew', { grant: id, txid: signed.txid, earlier: txid });
      }
    }
    for (const grant of pending) {
      const chosen = choose();
      if (!chosen && !whole) {
        // The blocks this run read are kept, so the next try gets further down.
        throw new ScanLeftOut('the blocks since the known change of the grants are not all read yet');
      }
      if (!chosen) {
        log.warn('waystone grant reserve low: grants stay pending', {
          reserve: signer.address,
          spendableSats: spendable.reduce((sum, output) => sum + output.amountSats, 0),
          pending: pending.length,
        });
        memory.lowTip = tip.hash;
        answers.reserveNotRead = !reserveScan;
        return;
      }
      const signed = await sign(grant.script_pubkey, chosen);
      // The row is locked for the run, so it cannot have changed; if it did, nothing of the run is kept.
      if (!(await grants.signed(grant.id, grant.script_pubkey, signed, chosen, tip))) {
        throw new Error('a pending grant changed while it was signed');
      }
      log.info('waystone grant signed', { grant: grant.id, txid: signed.txid });
    }
  };

  /**
   * A grant refused because an input of it is missing or spent. That alone proves nothing: the producer says the same of a
   * transaction a block holds already, when it was handed over again because the queue had forgotten it. So the grant always
   * stays queued with its transaction, whatever its age and whatever the chain did, and the block that holds it confirms it.
   *
   * At most one transaction of a grant can ever be in the chain. It gets a second one only when a scanned block holds
   * another transaction F that spends an input of the first, and only from outputs of F or of its descendants
   * (`heirsOf`). A chain that holds the second then holds F, and no chain holds both F and the first, because they spend
   * the same output. No reorg and no answer of the producer changes that. Every input must be such an output, not just one:
   * the same then holds for a third transaction and both before it, because F of the third spends an input of the second and
   * so descends from F of the second.
   *
   * The start of the walk is the last block the chain shares with the one of the first signing: no output was spent there.
   */
  const refusedForInputs = async (
    grants: WaystoneGrantStore,
    grant: SharedPayment,
    reason: string,
    scanned: StoredBlock,
  ): Promise<void> => {
    const signed = await grants.signedFrom(grant.id);
    let way: SpentSince;
    try {
      way = await inScanTime(async () => {
        const shared = await sharedBlock(scanner, anchorOf(signed), scanned.height);
        const first = shared ? shared.height + 1 : Math.max(0, scanned.height - KEEP_BLOCKS + 1);
        return spends.since(scanned, first, signed.outpoints, walksOn);
      });
    } catch (error) {
      if (!(error instanceof ScanLeftOut)) {
        throw error;
      }
      memory.owed.add(grant.id);
      return;
    }
    const fields = { grant: grant.id, txid: grant.txid, reason };
    const heirs = heirsOf(way.transactions, signed.outpoints, grant.txid);
    if (heirs.size > 0 && signed.renewable) {
      log.warn(
        'waystone grant refused, a block spends its reserve output: stays queued until it is signed anew',
        fields,
      );
      excluded.push({ id: grant.id, script_pubkey: signed.script, txid: grant.txid, heirs });
      memory.lowTip = null;
    } else if (heirs.size > 0 || way.whole) {
      log.warn('waystone grant refused for its reserve outputs: stays queued', fields);
    } else {
      // The next run goes on with the blocks below.
      memory.owed.add(grant.id);
    }
  };

  /** Hands one row to the queue or looks it up; `news` takes the refusals of rows an earlier run handed over. */
  const submit = async (news: string[], item: Submittable, scanned: StoredBlock, caughtUp: boolean) => {
    const payment = item.row;
    const rejected = async (reason: string) => {
      if (!caughtUp) {
        // A block not read yet may hold it, so the refusal is asked for again once the scan has caught up.
        memory.owed.add(payment.id);
        return;
      }
      const settled = await item.rejected(reason, scanned);
      // While the queue is asked after a block, that block told of what the queue refused.
      if (settled && payment.submitted_at !== null && !memory.askAll) {
        news.push(payment.id);
      }
    };
    if (payment.submitted_at !== null) {
      const known = await queue.status(payment.txid);
      if (known?.status === 'rejected') {
        await rejected(known.reason as string);
        return;
      }
      if (known !== null) {
        // Queued or mined: only a block of the node confirms it. A `mined` the scan cannot see: the queue's block left
        // the best chain (a reorg); the queue does not mine a finished txid again, so the operator must act.
        if (known.status === 'mined' && caughtUp && known.height !== null && known.height <= scanned.height) {
          log.warn('waystone queue reports a payment mined in a block outside the best chain', {
            txid: payment.txid,
            blockhash: known.blockhash,
            height: known.height,
          });
        }
        return;
      }
    }
    // A first submission, or the queue does not know it (any more): the identical hex again.
    let answer;
    try {
      answer = await queue.submit(payment.txid, payment.signed_tx);
    } catch (error) {
      if (!(error instanceof SubmitRefusedError)) {
        throw error;
      }
      // The queue refuses this transaction itself; it was never taken, so it is in no block of the queue's producer.
      await rejected(error.message);
      return;
    }
    await item.submitted(scanned);
    if (answer.status === 'rejected') {
      await rejected(answer.reason as string);
    }
  };

  /**
   * The queued payments, then (while the grant is on) the queued grants, each with the writes of its table: those of the
   * run's slots (in a short run only those the queue never got), up to `SHARED_SUBMIT_BATCH` of those it still owes an
   * answer, and after a new block all the queue has and did not answer for since, because the producer mines a block when
   * it refuses one.
   */
  const submittables = async (
    run: WaystoneRun,
    store: WaystoneSharedStore,
    grants: WaystoneGrantStore,
  ): Promise<Submittable[]> => {
    const owed = [...memory.owed].slice(0, SHARED_SUBMIT_BATCH);
    const items = await queuedRows(store, grants, owed);
    // Also what came since the run began: it may be refused before another run sees it.
    items.forEach((item) => run.open(item.kind, [item.row.id]));
    const queued = new Set(items.map((item) => item.row.id));
    // A block or a refusal has closed the others.
    owed.filter((id) => !queued.has(id)).forEach((id) => memory.owed.delete(id));
    const { askAll, asked } = memory;
    return items.filter(({ row }) =>
      askAll ? !asked.has(row.id) : full || row.submitted_at === null || owed.includes(row.id),
    );
  };

  /** Keeps those of the rows the queue had before for the next run, whatever run that is. */
  const owe = (items: readonly Submittable[]) =>
    items.filter(({ row }) => row.submitted_at !== null).forEach(({ row }) => memory.owed.add(row.id));

  const queuedRows = async (
    store: WaystoneSharedStore,
    grants: WaystoneGrantStore,
    owed: readonly string[],
  ): Promise<Submittable[]> => [
    ...(await store.queuedPayments(memory.askAll, owed)).map((row) => ({
      kind: 'payment' as const,
      row,
      submitted: (tip: StoredBlock) => store.submitted(row.id, tip),
      rejected: async (reason: string) => {
        await store.rejected(row.id, reason);
        return true;
      },
      checked: () => store.queueChecked(row.id),
    })),
    ...(grantsEnabled ? await grants.queued(memory.askAll, owed) : []).map((row) => ({
      kind: 'grant' as const,
      row,
      submitted: (tip: StoredBlock) => grants.submitted(row.id, tip),
      rejected: async (reason: string, scanned: StoredBlock) => {
        if (reason.includes(INPUT_GONE)) {
          await refusedForInputs(grants, row, reason, scanned);
          return false;
        }
        log.warn('waystone grant refused by the block producer: failed, never paid again', {
          grant: row.id,
          txid: row.txid,
          reason,
        });
        await grants.failed(row.id, reason);
        // Its reserve outputs are free again, so the reserve may be large enough at this tip.
        memory.lowTip = null;
        return true;
      },
      checked: () => grants.queueChecked(row.id),
    })),
  ];

  /**
   * Stores the outputs of the live addresses and the height they were scanned at (without an address: the node's tip);
   * answers the block of that scan.
   */
  const scanUtxos = async (
    run: WaystoneRun,
    store: WaystoneSharedStore,
    block: StoredBlock,
    chain: ReadonlyMap<number, string>,
    scripts: readonly string[],
  ): Promise<string> => {
    const found: LiveScan =
      scripts.length === 0
        ? { ...tipOf(await node.getBlockchainInfo()), unspents: [], left: [] }
        : await scanAll(scripts);
    await inScanTime(() => facts.tip(found));
    const moved = tipMoved(run, block, found);
    await inScanTime(() => facts.coins(found.unspents, found, moved ? undefined : chain));
    // What wallet-api needs for a current balance: these addresses were read, and the scan of all of them got through.
    // Both are written with the outputs or not at all; the outputs and their height stay the last writes of the run.
    // An address that was left out loses its proof instead: its balance alone is old, and the others are current.
    const read = readOf(scripts, found);
    warnLeft(found.left);
    await store.scanned(read, true);
    await store.unscanned(found.left);
    await store.utxosScanned(null);
    if (found.left.length === 0) {
      await store.replaceUtxos(utxosOf(found));
    } else {
      await store.forgetUtxos();
      await store.replaceUtxos(utxosOf(found), read);
    }
    await store.nodeUsable(found.height);
    return found.hash;
  };

  /**
   * Stores the outputs of the addresses registered since the last run beside the others, which were read at the same
   * `block`, so the height stays. Any other block is for the full run that follows at once.
   */
  const scanNewAddresses = async (
    run: WaystoneRun,
    store: WaystoneSharedStore,
    block: StoredBlock,
    chain: ReadonlyMap<number, string>,
    announced: readonly string[],
  ) => {
    const scripts = await store.liveAmong(announced);
    if (scripts.length > 0) {
      const found = await scanAll(scripts);
      await inScanTime(() => facts.tip(found));
      if (tipMoved(run, block, found)) {
        return;
      }
      await inScanTime(() => facts.coins(found.unspents, found, chain));
      const read = readOf(scripts, found);
      warnLeft(found.left);
      await store.scanned(read, false);
      // A full run may have read such an address before its event came.
      await store.unscanned(found.left);
      await store.replaceUtxos(utxosOf(found), read);
    }
    run.took('address', announced);
  };

  /** One run in the locked transaction; null when another run holds the lock. */
  const work = async (
    run: WaystoneRun,
    store: WaystoneSharedStore,
    grants: WaystoneGrantStore,
    nodeTip: NodeTip,
  ): Promise<Answers | null> => {
    const answers: Answers = {
      answered: [],
      all: false,
      refused: [],
      utxosLeftOut: null,
      utxosAt,
      reserveNotRead: false,
    };
    excluded = [];
    try {
      if (!(await store.tryLock())) {
        return null;
      }
      const stored = await store.blocks();
      if (stored.length > 0 && stored[0].hash !== memory.tip) {
        // Blocks this job does not know of: another process stored them, or the answer to a commit was lost.
        askForAll();
      }
      // A block no full run has met: read it now, it may confirm what the next ones wait for.
      full ||= stored.length === 0 || (nodeTip.hash !== fullTip && nodeTip.hash !== stored[0].hash);
      // New addresses: nobody named them while the listener was away, or there are no outputs of this block beside which
      // theirs could be stored.
      const registered = run.announced('address');
      full ||= registered === null || (registered.length > 0 && utxosAt !== stored[0].hash);
      let scripts: readonly string[] = [];
      if (full) {
        fullTip = nodeTip.hash;
        memory.lowTip = null;
        scripts = await store.liveScripts();
        run.open('address', scripts);
        await store.failQueuedFaucetRequests(NO_SHARED_FAUCET);
      } else {
        run.skip(['address', 'block']);
      }
      run.open('payment', (await store.queuedTxids()).values());
      run.open('grant', await grants.openIds());
      // Before any block is rolled back: a known block at a lower height is no shorter chain.
      facts.learn(stored);
      await facts.tip(nodeTip);
      const scanned = full ? await scanChain(run, store, grants, nodeTip, scripts) : stored[0];
      memory.tip = scanned.hash;
      const chain = new Map((full ? await store.blocks() : stored).map((block) => [block.height, block.hash]));
      const caughtUp = scanned.hash === nodeTip.hash;
      if (full && !caughtUp) {
        // Blocks are left, or another block came to the height of the tip the run started with. Whatever becomes of the
        // scans below, the next run goes on.
        goOn(run);
      }
      if (!memory.askAll && (full || caughtUp)) {
        // No block came with what the run before learned to be refused.
        run.found('rejection', refused);
      } else if (!memory.askAll) {
        answers.refused.push(...refused);
      }
      // What goes to the producer is chosen before anything is signed: a grant signed in this run waits for the next
      // run, so only a transaction whose bytes an earlier run committed is ever handed out (the store's query says the
      // same). When this run rolls back after a submission, the grant stays queued with the identical bytes.
      const items = await submittables(run, store, grants);
      if (now() < queueNotBefore) {
        log.info('waystone submission queue asked to wait: payments stay queued', {
          until: new Date(queueNotBefore).toISOString(),
        });
        if (items.length > 0) {
          run.after(queueNotBefore - now());
        }
        owe(items);
      } else {
        let unclear = false;
        let answered = 0;
        try {
          for (const item of items) {
            let clear = true;
            memory.owed.delete(item.row.id);
            try {
              await submit(answers.refused, item, scanned, caughtUp);
            } catch (error) {
              if (!(error instanceof SubmitUnclearError)) {
                throw error;
              }
              clear = false;
              unclear = true;
              owe([item]);
              log.warn('waystone submission queue gave no clear answer: stays queued', {
                [item.kind]: item.row.id,
                reason: error.message,
              });
            }
            // Answered: to the back of the slots, so a row stuck in one answer never holds back newer ones.
            await item.checked();
            answered++;
            if (caughtUp && clear && !memory.owed.has(item.row.id)) {
              answers.answered.push(item.row.id);
            }
          }
          if (unclear) {
            run.retry();
          }
          answers.all = memory.askAll && caughtUp && !unclear;
          // As many first submissions as one kind has slots, all answered: more of them may wait. After an unclear answer
          // the next run comes after the backoff, with the ones not asked for yet first. The same for the rows it owes.
          const first = items.filter((item) => item.row.submitted_at === null).length;
          if (caughtUp && !unclear && (first >= SHARED_SUBMIT_BATCH || memory.owed.size > 0)) {
            run.again();
          }
        } catch (error) {
          // No answer for this one, and the rest was not asked for.
          owe(items.slice(answered));
          if (error instanceof SubmitBusyError) {
            queueNotBefore = now() + error.retryAfterSeconds * 1000;
            run.after(error.retryAfterSeconds * 1000);
            log.warn('waystone submission queue busy: payments stay queued', {
              reason: error.message,
              retryAfterSeconds: error.retryAfterSeconds,
            });
          } else if (error instanceof SubmitUnreachableError) {
            run.retry();
            log.warn('waystone submission queue unavailable: payments stay queued', { reason: error.message });
          } else {
            throw error;
          }
        }
      }
      // Only after the answers of the queue: a grant it refused frees its place among `GRANTS_OPEN` and its reserve
      // outputs, and nothing else would start a run for the grant that waits for them.
      if (grantsEnabled && reserve && caughtUp && memory.lowTip !== scanned.hash) {
        const waits = await unlessLeftOut('grants', () => signGrants(run, grants, reserve, scanned, chain, answers));
        if (waits !== null) {
          // The retry learns only from a new answer of the queue which grants the chain excludes.
          excluded.forEach(({ id }) => memory.owed.add(id));
          run.retry();
        }
      }
      if (full) {
        answers.utxosAt = null;
        answers.utxosLeftOut = await unlessLeftOut('utxos', async () => {
          answers.utxosAt = await scanUtxos(run, store, scanned, chain, scripts);
        });
        if (answers.utxosLeftOut !== null) {
          // Committed with the payments this run confirmed: a balance that still counts what they spent is marked old.
          await store.utxosScanned(answers.utxosLeftOut);
        }
      } else if (registered?.length) {
        const waits = await unlessLeftOut('addresses', () => scanNewAddresses(run, store, scanned, chain, registered));
        if (waits !== null) {
          run.retry();
        }
      }
      if (!full || answers.utxosLeftOut !== null) {
        await store.nodeUsable(null);
      }
      if (answers.utxosLeftOut !== null) {
        run.retry();
      }
      return answers;
    } catch (error) {
      if (error instanceof RunOverError) {
        throw error;
      }
      if (error instanceof NodeUnreachableError || error instanceof NodeRpcError) {
        throw new NodeGone(error.message);
      }
      throw error;
    }
  };

  /**
   * One run of the job; answers whether it got through. What a committed run left out is added to `failures`: what it did
   * is stored, so its next run must not wait for it.
   */
  const once = async (run: WaystoneRun, failures: Error[]): Promise<boolean> => {
    startedAt = clock();
    let mismatch: string | null;
    let nodeTip: NodeTip;
    try {
      const info = await node.getBlockchainInfo();
      mismatch = await nodeMismatch(node, info);
      nodeTip = mismatch === null ? tipOf(info) : undefined;
    } catch (error) {
      if (error instanceof NodeUnreachableError || error instanceof NodeRpcError) {
        await unavailable(error.message);
        return false;
      }
      throw error;
    }
    if (mismatch) {
      await unavailable(mismatch);
      return false;
    }
    let ended: Answers | null;
    const before = memory;
    memory = { ...before, asked: new Set(before.asked), owed: new Set(before.owed) };
    /**
     * Back to what the last committed run knew. That the reserve is too small is not kept either: the lock was with
     * another process, which may have freed some of it, or the commit came through and only its answer was lost.
     */
    const discard = () => {
      memory = { ...before, lowTip: null };
    };
    try {
      ended = await db.transaction((tx) => {
        const bounded = boundedStatements(tx, () => left(1));
        return work(run, new WaystoneSharedStore(bounded), new WaystoneGrantStore(bounded), nodeTip);
      });
    } catch (error) {
      // Nothing of the run is stored, so nothing it learned is kept either.
      facts.forget();
      spends.forget();
      discard();
      if (error instanceof NodeGone) {
        await unavailable(error.message);
        return false;
      }
      if (error instanceof RunOverError) {
        // The node answered in this run; the height stays that of the last run that was kept.
        await record('ok', null);
      }
      throw error;
    }
    if (ended === null) {
      discard();
      log.info('waystone shared run skipped: another run holds the lock');
      skipped = true;
      return false;
    }
    // Only now is what the queue answered stored: a run that rolled back asks for its rows again.
    ({ refused, utxosAt, reserveNotRead } = ended);
    if (ended.all) {
      memory.askAll = false;
      memory.asked.clear();
    } else if (memory.askAll) {
      ended.answered.forEach((id) => memory.asked.add(id));
    }
    if (ended.utxosLeftOut !== null) {
      failures.push(new Error(`the UTXOs of the live addresses were not read: ${ended.utxosLeftOut}`));
    }
    return true;
  };

  /** A run with its pace: when it is full, and when the next one is. */
  const paced = async (run: WaystoneRun, failures: Error[]): Promise<boolean> => {
    full = !wake.paced || clock() >= fullAt;
    unfinished = false;
    let done = false;
    try {
      done = await once(run, failures);
      if (done && !full) {
        // What the short run did not look at waits for the full one, and that not for the interval.
        run.after(Math.max(1, fullAt - clock()));
      }
      return done;
    } finally {
      if (full) {
        // A run without its outputs did not do all of it: the next full one comes as after a run that failed.
        const whole = done && failures.length === 0;
        const pauseMs = whole ? fullPauseMs : Math.min(fullPauseMs, failedPauseMs * RETRY_SHARE);
        failedPauseMs = whole ? RETRY_MIN_MS : Math.min(failedPauseMs * 2, RETRY_MAX_MS);
        fullAt = clock() + pauseMs;
      }
      if (unfinished && done) {
        fullAt = clock();
      }
    }
  };

  return {
    name: WAYSTONE_SHARED_JOB,
    intervalMs: WAYSTONE_INTERVAL_MS,
    run: async () => {
      const failures: Error[] = [];
      skipped = false;
      reserveNotRead = false;
      await wake.run((run) => paced(run, failures));
      // Only after the wake: the run is committed, and its next run comes whatever it left out.
      if (failures.length > 0) {
        throw failures[0];
      }
      // Said by the full runs alone, like every state of the job, and no reason for an earlier next run: it did all the
      // rest of its work, and only a smaller reserve or another block changes this.
      if (full && reserveNotRead) {
        throw new Error(RESERVE_NOT_READ);
      }
      // Only a full run is a success of the job: the runs of the grants in between never hide that the full ones fail.
      // Nor does a run that did nothing because another process holds the lock: it read no block and no address, so the
      // last success and the last error of the job stay those of the last run that worked.
      return { partial: !full || skipped };
    },
  };
}
