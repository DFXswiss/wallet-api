import { WalletErrors, walletError } from '../common/wallet-error';
import { LnurlHostList } from '../config/lnurl-hosts';
import { isBip21, parseBip21 } from '../destination/bip21';
import { LnurlLookupRow, LnurlLookupStore } from './lnurl-lookup.store';
import {
  LnurlTarget,
  LnurlTargetSwitches,
  dfxTargetEnabled,
  openCryptoPayTarget,
  readLnurlTarget,
} from './lnurl-target';

export const LNURL_LOOKUP_LIMITS = {
  /** Pending lookups per account; a scan makes one, a renewal one more. */
  maxPending: 5,
  /** Longest wait of `GET lookups/:id` for the sync service's answer. */
  maxWaitSeconds: 20,
  /** How often a waiting request reads the row again. */
  pollIntervalMs: 250,
} as const;

export type LnurlLookupRequest = { input: string; amountSats?: number; seenAmountSats?: number };

/**
 * The text a lookup reads. For a BIP-21 URI that is its `lightning` value, with or without an address next to it: the
 * client sends what was scanned, and `create` reads that value as it reads any other text (only a pay request of a
 * listed DFX host is stored). Every other text is read as it is. Undefined for a malformed URI and one without
 * `lightning`, which `create` refuses as unrecognized; `unsupported` for one with a `req-` parameter, which it refuses
 * as unsupported.
 */
function lookupText(input: string): string | 'unsupported' | undefined {
  const text = input.trim();
  if (!isBip21(text)) {
    return text;
  }
  const uri = parseBip21(text);
  if (uri?.unknownRequired) {
    return 'unsupported';
  }
  return uri?.lightning ?? undefined;
}

/**
 * The pay request of a listed DFX API host that `input` names, before anything is written. Throws the codes of the
 * destination check: 400 `DestinationUnrecognized` for text in no LNURL form, a broken LNURL and one longer than the
 * table holds (`lnurlTargetFits`), 400 `DestinationUnsupported` for an LNURL that is no pay request, and with the reason
 * `hostNotAllowed` for every target `LnurlHostList.listed` refuses.
 */
export function readDfxTarget(input: string, hosts: LnurlHostList): LnurlTarget {
  const text = lookupText(input);
  if (text === 'unsupported') {
    throw WalletErrors.destinationUnsupported();
  }
  const read = text === undefined ? undefined : readLnurlTarget(text);
  if (!read || ('refused' in read && read.refused === 'malformed')) {
    throw WalletErrors.destinationUnrecognized();
  }
  if ('refused' in read) {
    throw WalletErrors.destinationUnsupported();
  }
  if (!hosts.listed(read.target.url)) {
    throw WalletErrors.destinationHostNotAllowed();
  }
  return read.target;
}

function iso(date: Date | null): string | null {
  return date ? new Date(date).toISOString() : null;
}

/** A lookup as the routes answer it: the request, its status and, once resolved, the offer or the failure. */
export function lookupView(row: LnurlLookupRow) {
  return {
    id: row.id,
    kind: row.kind,
    target: row.target,
    address: row.address,
    amountSats: row.amountSats,
    seenAmountSats: row.seenAmountSats,
    status: row.status,
    errorCode: row.errorCode,
    offer: row.offer,
    requestedAt: iso(row.requestedAt),
    resolvedAt: iso(row.resolvedAt),
  };
}

/**
 * The LNURL lookups of scan to pay (docs/spark-scan-to-pay.md): the routes check what was scanned, write it, and answer
 * what the sync service wrote back. They reach nothing but the database (docs/architecture-rule.md); the host list is
 * the one the sync service asks before every request (src/config/lnurl-hosts.ts).
 */
export class LnurlLookupService {
  constructor(
    private readonly store: LnurlLookupStore,
    private readonly hosts: LnurlHostList,
    private readonly switches: LnurlTargetSwitches,
    private readonly now: () => number = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ) {}

  /**
   * Refuses a target whose switch is off, before anything is written and before a stored lookup is answered: 403
   * `WalletFeatureDisabled` for an OpenCryptoPay link (feature `openCryptoPay`), 403 `LookupDisabled` for every other
   * target (lookup `lnurl`).
   */
  private assertTargetEnabled(url: URL): void {
    if (!dfxTargetEnabled(url, this.switches)) {
      throw openCryptoPayTarget(url) ? WalletErrors.walletFeatureDisabled() : walletError(403, 'LookupDisabled');
    }
  }

  /**
   * Stores a lookup of a pay request on a public `lnurlp` route of a listed DFX API host (`LnurlHostList.listed`). A
   * Lightning address is never looked up: its route `/.well-known/lnurlp/<name>` is no public `lnurlp` route of the DFX
   * API, so on a DFX host it is refused with the reason `hostNotAllowed`, and on any other host as well. A third-party
   * server is no lookup (owner decision D2, reversed flow): the device fetches its invoice itself, and this service
   * fetches nothing of it. The codes of the destination check (`WalletErrors`) answer what cannot be looked up: 400
   * `DestinationUnrecognized` for text in no LNURL form, a broken LNURL, one longer than the table holds, a malformed
   * BIP-21 URI or one without `lightning`; 400 `DestinationUnsupported` for LNURL-withdraw, -auth, -channel and a BIP-21
   * URI with a `req-` parameter, and with the reason `hostNotAllowed` for every target `listed` refuses (a Lightning
   * address, another path of a DFX host, and a third-party server the destination check answers with `resolver`
   * `device`). 429 `LnurlLookupTooMany` while the account has its maximum of pending lookups. A BIP-21 URI is looked up
   * by its `lightning` value (`lookupText`). 403 for a target whose switch is off (`assertTargetEnabled`).
   */
  async create(accountId: string, request: LnurlLookupRequest) {
    const target = readDfxTarget(request.input, this.hosts);
    this.assertTargetEnabled(target.url);
    const row = await this.store.create(
      accountId,
      {
        kind: target.kind,
        target: target.url.toString(),
        address: target.address ?? null,
        amountSats: request.amountSats ?? null,
        seenAmountSats: request.seenAmountSats ?? null,
      },
      LNURL_LOOKUP_LIMITS.maxPending,
    );
    if (!row) {
      throw walletError(429, 'LnurlLookupTooMany');
    }
    return lookupView(row);
  }

  /**
   * Looks a resolved lookup up again (the invoice or the quote ran out before the payment was signed): a new lookup of
   * the same target and chosen amount, with the amount the user saw (the old invoice's, else the old amount the user
   * saw), so a merchant who changed the amount meanwhile ends the new lookup `amountChanged`, never a silent new amount.
   * The lookup of an OpenCryptoPay payment stays bound to that payment (`openCryptoPayId`) and to its payment of the
   * provider (`seenPaymentId`). One that names no payment, as an instance of the version before migration
   * 1799556360000-OpenCryptoPaySend writes it during a rollout, is renewed for the payment that names it.
   * A pending lookup is answered as it is. 404 `LnurlLookupNotFound`, 429 `LnurlLookupTooMany` as for a new lookup.
   */
  async renew(accountId: string, id: string) {
    const old = await this.store.lookup(accountId, id);
    if (!old) {
      throw walletError(404, 'LnurlLookupNotFound');
    }
    this.assertTargetEnabled(new URL(old.target));
    if (old.status === 'pending') {
      return lookupView(old);
    }
    // Only the lookup of an OpenCryptoPay payment has a `seenPaymentId`.
    const openCryptoPayId =
      old.openCryptoPayId ?? (old.seenPaymentId ? await this.store.paymentOfLookup(accountId, id) : undefined);
    const row = await this.store.create(
      accountId,
      {
        kind: old.kind,
        target: old.target,
        address: old.address,
        amountSats: old.amountSats,
        seenAmountSats: old.offer?.invoice?.amountSats ?? old.seenAmountSats,
        seenPaymentId: old.seenPaymentId,
        openCryptoPayId,
      },
      LNURL_LOOKUP_LIMITS.maxPending,
    );
    if (!row) {
      throw walletError(429, 'LnurlLookupTooMany');
    }
    return lookupView(row);
  }

  /**
   * The lookup of the account; with `waitSeconds` (at most `maxWaitSeconds`), waits on the database while it is pending,
   * until the time is up or the client has gone. 404 `LnurlLookupNotFound` for an unknown id or another account's.
   */
  async lookup(accountId: string, id: string, waitSeconds = 0, signal?: { aborted: boolean }) {
    const deadline = this.now() + Math.min(waitSeconds, LNURL_LOOKUP_LIMITS.maxWaitSeconds) * 1000;
    for (;;) {
      const row = await this.store.lookup(accountId, id);
      if (!row) {
        throw walletError(404, 'LnurlLookupNotFound');
      }
      this.assertTargetEnabled(new URL(row.target));
      if (row.status !== 'pending' || this.now() >= deadline || signal?.aborted) {
        return lookupView(row);
      }
      await this.sleep(LNURL_LOOKUP_LIMITS.pollIntervalMs);
    }
  }
}
