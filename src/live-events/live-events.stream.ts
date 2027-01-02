import type { Response } from 'express';
import { STREAM_OPENED } from '../common/request-time';
import type { LiveAssetChanges, LiveEventKind } from './live-events.channel';

/** What the hub hands an open stream. */
export type LiveSink = {
  ready(): void;
  changed(kinds: readonly LiveEventKind[]): void;
  /** Takes the text of `assetsEvent`: every stream gets the same one, so the hub builds it once. */
  assets(event: string): void;
  close(): void;
};

/** The event `assets` as it goes over the wire. */
export const assetsEvent = (changes: LiveAssetChanges): string => `event: assets\ndata: ${JSON.stringify(changes)}\n\n`;

export type LiveStreamTiming = {
  /** An SSE comment `: hb` this often; each beat also checks the session. */
  heartbeatMs: number;
  /** The longest a stream stays open; the client opens a new one. */
  maxAgeMs: number;
};

export const LIVE_STREAM_TIMING: LiveStreamTiming = { heartbeatMs: 15_000, maxAgeMs: 30 * 60_000 };

/** Unsent bytes of a stream beyond which its reader counts as gone and the stream ends. */
export const LIVE_STREAM_MAX_BUFFER = 64 * 1024;

/**
 * The headers of the stream: no cache and no transformation (a proxy must neither store nor compress it), and no
 * buffering in nginx (`X-Accel-Buffering`), so every event leaves at once.
 */
export const LIVE_STREAM_HEADERS: Readonly<Record<string, string>> = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
};

/**
 * One open `GET /v1/wallet/events`: sends `ready` first, `changed` with the kinds and the event `assets` the hub hands
 * it, and a heartbeat; ends after `maxAgeMs`, when the session is no longer live (checked with every heartbeat), when the
 * hub closes it, when its reader stops reading, or when the client goes away.
 */
export class LiveStream implements LiveSink {
  private closed = false;
  private checking = false;
  private readonly timers: NodeJS.Timeout[] = [];
  private readonly closeHandlers: (() => void)[] = [];

  constructor(
    private readonly response: Response,
    private readonly sessionLive: () => Promise<boolean>,
    private readonly timing: LiveStreamTiming,
  ) {}

  get isClosed(): boolean {
    return this.closed;
  }

  /**
   * Writes the headers and `ready` at once, and starts the heartbeat and the end of life. A client that went away while
   * the request was checked (its `close` fired before this listener existed) ends the stream at once, so it holds no
   * place of the account's or the process's limit and checks no session.
   */
  start(): void {
    if (this.response.destroyed || this.response.writableEnded || this.response.socket?.destroyed) {
      this.close();
      return;
    }
    this.response.on('close', () => this.close());
    this.response.socket?.setNoDelay(true);
    this.response.writeHead(200, LIVE_STREAM_HEADERS);
    this.response.flushHeaders();
    this.ready();
    this.response.emit(STREAM_OPENED);
    this.timers.push(setInterval(() => this.beat(), this.timing.heartbeatMs));
    this.timers.push(setTimeout(() => this.close(), this.timing.maxAgeMs));
  }

  onClose(handler: () => void): void {
    this.closeHandlers.push(handler);
  }

  ready(): void {
    this.write('event: ready\ndata: {}\n\n');
  }

  changed(kinds: readonly LiveEventKind[]): void {
    this.write(`event: changed\ndata: ${JSON.stringify({ kinds })}\n\n`);
  }

  assets(event: string): void {
    this.write(event);
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.timers.forEach((timer) => clearTimeout(timer));
    this.response.end();
    this.closeHandlers.forEach((handler) => handler());
  }

  private beat(): void {
    this.write(': hb\n\n');
    if (this.closed || this.checking) {
      return;
    }
    this.checking = true;
    this.sessionLive()
      .catch(() => false)
      .then((live) => {
        this.checking = false;
        if (!live) {
          this.close();
        }
      });
  }

  private write(text: string): void {
    if (this.closed) {
      return;
    }
    if (this.response.writableLength > LIVE_STREAM_MAX_BUFFER) {
      this.close();
      return;
    }
    this.response.write(text);
  }
}
