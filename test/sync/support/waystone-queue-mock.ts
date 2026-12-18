import { createHash } from 'node:crypto';
import { AddressInfo } from 'node:net';
import { Server, createServer } from 'node:http';

/** The token the mock accepts. */
export const MOCK_TOKEN = 'mock-submit-token';

type Entry = {
  txid: string;
  hex: string;
  status: 'queued' | 'mined' | 'rejected';
  reason: string | null;
  blockhash?: string;
  height?: number;
};

/**
 * The private submission queue of the shared Waystone network's block producer, for tests: `POST /v1/submit` with
 * `{ hex }` (idempotent by txid) and `GET /v1/submit/<txid>`, with the bearer token `MOCK_TOKEN`, on 127.0.0.1. The
 * txid of a hex is `txids.get(hex)`, else `WaystoneQueueMock.txid(hex)`. `reject` names hexes the queue rejects with a reason;
 * `forget()` drops every entry (a restarted queue); `answer` replaces the whole answer of the next requests.
 */
export class WaystoneQueueMock {
  private readonly server: Server;
  readonly requests: { method: string; path: string; body: string }[] = [];
  readonly entries = new Map<string, Entry>();
  readonly txids = new Map<string, string>();
  readonly reject = new Map<string, string>();
  answer:
    | ((method: string, path: string) => { status: number; body: string; headers?: Record<string, string> } | undefined)
    | undefined;

  /** A stand-in txid of a hex (64 lower-case hex digits). */
  static txid(hex: string): string {
    return createHash('sha256').update(hex).digest('hex');
  }

  constructor() {
    this.server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk) => (body += chunk));
      request.on('end', () => {
        const method = request.method as string;
        const path = request.url as string;
        if (request.headers.authorization !== `Bearer ${MOCK_TOKEN}`) {
          response.writeHead(401).end();
          return;
        }
        this.requests.push({ method, path, body });
        const replaced = this.answer?.(method, path);
        if (replaced) {
          response
            .writeHead(replaced.status, { 'content-type': 'application/json', ...replaced.headers })
            .end(replaced.body);
          return;
        }
        if (method === 'POST' && path === '/v1/submit') {
          const { hex } = JSON.parse(body) as { hex: string };
          const txid = this.txidOf(hex);
          if (!this.entries.has(txid)) {
            const reason = this.reject.get(hex) ?? null;
            this.entries.set(txid, { txid, hex, status: reason ? 'rejected' : 'queued', reason });
          }
          response.writeHead(202, { 'content-type': 'application/json' }).end(JSON.stringify(this.view(txid)));
          return;
        }
        const match = /^\/v1\/submit\/([0-9a-f]{64})$/.exec(path);
        if (method === 'GET' && match && this.entries.has(match[1])) {
          response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(this.view(match[1])));
          return;
        }
        response.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"unknown"}');
      });
    });
  }

  txidOf(hex: string): string {
    return this.txids.get(hex) ?? WaystoneQueueMock.txid(hex);
  }

  submitted(): string[] {
    return this.requests.filter((request) => request.method === 'POST').map((request) => JSON.parse(request.body).hex);
  }

  forget(): void {
    this.entries.clear();
  }

  private view(txid: string) {
    const entry = this.entries.get(txid) as Entry;
    return {
      txid,
      wtxid: txid,
      status: entry.status,
      blockhash: entry.blockhash ?? null,
      height: entry.height ?? null,
      reason: entry.reason,
    };
  }

  async listen(): Promise<number> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    return (this.server.address() as AddressInfo).port;
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}
