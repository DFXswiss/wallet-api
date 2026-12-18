import { AddressInfo } from 'node:net';
import { Server, createServer } from 'node:http';
import { p2mrScriptOfAddress } from '../../../src/waystone/live/live-keys';

type Handler = (params: unknown[]) => unknown;

/** The cookie the mock accepts (Basic auth of `__cookie__:<secret>`, as bitcoind writes it). */
export const MOCK_COOKIE = '__cookie__:mock-secret';

/** An error a handler throws to make the mock answer a JSON-RPC error, as bitcoind does with HTTP 500. */
export class MockRpcError extends Error {}

/**
 * A patched Waystone regtest node for tests: JSON-RPC 1.0 over HTTP on 127.0.0.1, with the cookie of `MOCK_COOKIE`.
 * Methods answer from `handlers` (a thrown `MockRpcError` is a JSON-RPC error, any other error HTTP 500 without a
 * body); `calls` records every call. By default it keeps a tiny chain: blocks mined by `generatetoaddress` and
 * `generateblock` raise the height, and `scantxoutset` answers `unspents`.
 */
export class WaystoneNodeMock {
  private readonly server: Server;
  readonly calls: { method: string; params: unknown[] }[] = [];
  height = 100;
  chain = 'regtest';
  patched: unknown = true;
  unspents: { txid: string; vout: number; scriptPubKey: string; amount: number; height: number; coinbase?: boolean }[] =
    [];
  /** Raw transactions `generateblock` refuses, with the node's reason. */
  readonly rejects = new Map<string, string>();
  /** The txid of each raw transaction `generateblock` may get (the mock does not compute txids). */
  readonly txids = new Map<string, string>();
  /** The transactions besides the coinbase of each block `generateblock` mined, by block hash. */
  readonly blocks = new Map<string, string[]>();
  /** The subsidy of a coinbase in BTC (0 once regtest halved it away). */
  subsidy = 50;
  /** The address the coinbase of each block `generatetoaddress` mined pays. */
  readonly coinbaseTo = new Map<string, string>();
  handlers: Record<string, Handler> = {
    getblockchaininfo: () => ({ chain: this.chain, blocks: this.height, waystone_experimental: this.patched }),
    getblockcount: () => this.height,
    getblockhash: ([height]) => this.blockHash(height as number),
    getblock: ([hash]) => ({
      hash,
      height: Number(String(hash).slice(-8)),
      tx: [
        // A coinbase pays the subsidy to the address it was mined to, and the witness commitment (0 sats).
        {
          txid: `coinbase-of-${String(hash)}`,
          vout: [
            { value: this.subsidy, scriptPubKey: { hex: this.scriptOf(this.coinbaseTo.get(String(hash))) } },
            { value: 0, scriptPubKey: { hex: '6a24aa21a9ed' } },
          ],
        },
        ...(this.blocks.get(String(hash)) ?? []).map((txid) => ({
          txid,
          vout: [{ value: 0.0001, scriptPubKey: { hex: '51' } }],
        })),
      ],
    }),
    generatetoaddress: ([blocks, address]) =>
      Array.from({ length: blocks as number }, () => {
        const hash = this.blockHash(++this.height);
        this.coinbaseTo.set(hash, address as string);
        return hash;
      }),
    generateblock: ([, transactions]) => {
      const raw = (transactions as string[])[0];
      const reason = this.rejects.get(raw);
      if (reason) {
        throw new MockRpcError(reason);
      }
      return { hash: this.mine(raw) };
    },
    scantxoutset: () => ({ success: true, unspents: this.unspents }),
  };

  /** The scriptPubKey of a P2MR address as hex; empty for anything else (a block of `generateblock`, for example). */
  scriptOf(address: string | undefined): string {
    const script = address === undefined ? undefined : p2mrScriptOfAddress(address);
    return script ? Buffer.from(script).toString('hex') : '';
  }

  /** Mines one block with the raw transaction and answers its hash. */
  mine(raw: string): string {
    const hash = this.blockHash(++this.height);
    this.blocks.set(hash, [this.txids.get(raw) ?? `txid-of-${raw}`]);
    return hash;
  }

  constructor() {
    this.server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk) => (body += chunk));
      request.on('end', () => {
        if (request.headers.authorization !== `Basic ${Buffer.from(MOCK_COOKIE).toString('base64')}`) {
          response.writeHead(401).end();
          return;
        }
        const { id, method, params } = JSON.parse(body) as { id: number; method: string; params: unknown[] };
        this.calls.push({ method, params });
        const handler = this.handlers[method];
        try {
          if (!handler) {
            throw new MockRpcError('Method not found');
          }
          const result = handler(params);
          response
            .writeHead(200, { 'content-type': 'application/json' })
            .end(JSON.stringify({ result, error: null, id }));
        } catch (error) {
          if (error instanceof MockRpcError) {
            response
              .writeHead(500, { 'content-type': 'application/json' })
              .end(JSON.stringify({ result: null, error: { code: -1, message: error.message }, id }));
          } else {
            response.writeHead(500).end();
          }
        }
      });
    });
  }

  /** A block hash that ends in its height (8 digits), so `getblock` can answer the height. */
  blockHash(height: number): string {
    return `${'0'.repeat(56)}${String(height).padStart(8, '0')}`;
  }

  methods(): string[] {
    return this.calls.map((call) => call.method);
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
