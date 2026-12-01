import { readFile } from 'node:fs/promises';
import type { CoreRpcEndpoint } from './bitcoin-config';

/**
 * The only methods the sync service calls at Bitcoin Core; the node's `rpcwhitelist` for its RPC user is exactly
 * this list (docs/sync-migration-plan.md, 2.2). `sendrawtransaction` follows with the broadcaster (step 6).
 */
export const CORE_RPC_METHODS = ['getblockchaininfo', 'estimatesmartfee', 'sendrawtransaction'] as const;

export type CoreRpcMethod = (typeof CORE_RPC_METHODS)[number];

export type BlockchainInfo = {
  chain: string;
  blocks: number;
  headers: number;
  bestblockhash: string;
  initialblockdownload: boolean;
};

export type SmartFee = { feerate?: number; errors?: string[]; blocks: number };

export class CoreRpcError extends Error {
  constructor(
    message: string,
    readonly code?: number,
  ) {
    super(message);
    this.name = 'CoreRpcError';
  }
}

type Fetch = (url: string, init: RequestInit) => Promise<Pick<Response, 'status' | 'text'>>;

/**
 * JSON-RPC client of Bitcoin Core. The credentials come from the configuration (user and password) or from the
 * node's cookie file, read on every call since the node writes a new one on restart. Errors never carry the URL or
 * the credentials.
 */
export class CoreRpcClient {
  private nextId = 1;

  constructor(
    private readonly endpoint: CoreRpcEndpoint,
    private readonly timeoutMs = 15_000,
    private readonly fetchImpl: Fetch = (url, init) => fetch(url, init),
    private readonly read: (file: string) => Promise<string> = (file) => readFile(file, 'utf8'),
  ) {}

  private async authorization(): Promise<string> {
    const auth = this.endpoint.auth;
    let credentials: string;
    if (auth.kind === 'password') {
      credentials = `${auth.user}:${auth.password}`;
    } else {
      try {
        credentials = (await this.read(auth.file)).trim();
      } catch {
        throw new CoreRpcError('Bitcoin Core cookie file not readable');
      }
    }
    return `Basic ${Buffer.from(credentials).toString('base64')}`;
  }

  async call<T>(method: CoreRpcMethod, params: readonly unknown[] = []): Promise<T> {
    const id = this.nextId++;
    let response: Pick<Response, 'status' | 'text'>;
    try {
      response = await this.fetchImpl(`${this.endpoint.url}/`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: await this.authorization() },
        body: JSON.stringify({ jsonrpc: '1.0', id, method, params }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      if (error instanceof CoreRpcError) {
        throw error;
      }
      throw new CoreRpcError(`Bitcoin Core ${method} failed: ${(error as Error).name}`);
    }
    if (response.status === 401 || response.status === 403) {
      throw new CoreRpcError(`Bitcoin Core refused ${method} (HTTP ${response.status})`);
    }
    let body: { result?: T; error?: { code?: number; message?: string } | null };
    try {
      body = JSON.parse(await response.text());
    } catch {
      throw new CoreRpcError(`Bitcoin Core ${method} answered HTTP ${response.status} without JSON`);
    }
    if (body.error) {
      throw new CoreRpcError(`Bitcoin Core ${method}: ${body.error.message ?? 'error'}`, body.error.code);
    }
    if (response.status !== 200 || body.result === undefined) {
      throw new CoreRpcError(`Bitcoin Core ${method} answered HTTP ${response.status} without a result`);
    }
    return body.result;
  }

  getBlockchainInfo(): Promise<BlockchainInfo> {
    return this.call<BlockchainInfo>('getblockchaininfo');
  }

  estimateSmartFee(target: number): Promise<SmartFee> {
    return this.call<SmartFee>('estimatesmartfee', [target]);
  }
}
