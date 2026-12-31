/** The part of a WebSocket the client of the EVM provider uses. */
export type EvmSocket = {
  send(text: string): void;
  close(): void;
  addEventListener(event: 'open' | 'error' | 'close', listener: () => void): void;
  addEventListener(event: 'message', listener: (message: { data: unknown }) => void): void;
};

export type EvmSocketFactory = (url: string, headers: Readonly<Record<string, string>>) => EvmSocket;

/**
 * The WebSocket of Node.js, which follows no redirect. Beside the protocols of the standard it takes request headers, so
 * the key stays out of the URL here as well; the type of the standard does not know them.
 */
export const openEvmSocket: EvmSocketFactory = (url, headers) => new WebSocket(url, { headers } as unknown as string[]);
