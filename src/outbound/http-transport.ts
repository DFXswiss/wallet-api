export type OutboundRequest = {
  url: string;
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  timeoutMs?: number;
  maxBytes?: number;
  pinAddresses?: string[];
};

export type OutboundResponse = {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
};

export const HTTP_TRANSPORT = Symbol('HTTP_TRANSPORT');

// Kept equal to the "version" in package.json; test/fetch-http-transport.spec.ts checks that. It is a constant because
// importing package.json from src would move the build output root.
export const WALLET_API_VERSION = '1.0.0';

// Some upstreams (CoinGecko, for one) answer 403 to a request without a descriptive User-Agent.
export const OUTBOUND_USER_AGENT = `DFX-wallet-api/${WALLET_API_VERSION} (+https://dfx.swiss)`;

// Returns a copy of the headers with the default User-Agent added, unless the caller already set one (any casing).
export function withDefaultUserAgent(headers: Record<string, string> = {}): Record<string, string> {
  const result = { ...headers };
  if (!Object.keys(result).some((key) => key.toLowerCase() === 'user-agent')) {
    result['user-agent'] = OUTBOUND_USER_AGENT;
  }
  return result;
}

export interface HttpTransport {
  request(request: OutboundRequest): Promise<OutboundResponse>;
}
