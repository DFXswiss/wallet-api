import { AddressInfo, Server, Socket, createServer } from 'node:net';

type Answer = (socket: Socket) => void;

/**
 * A server on 127.0.0.1 that answers the first bytes of every connection with whatever `answer` does to the socket, for
 * the answers an HTTP server never gives: cut off, reset, or without an end.
 */
export class RawServer {
  private readonly server: Server;
  private readonly sockets = new Set<Socket>();
  /** The connections that asked something. */
  asked = 0;

  constructor(public answer: Answer) {
    this.server = createServer((socket) => {
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
      socket.on('error', () => undefined);
      socket.once('data', () => {
        this.asked++;
        this.answer(socket);
      });
    });
  }

  /** The connections that are open. */
  get open(): number {
    return this.sockets.size;
  }

  async listen(): Promise<number> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    return (this.server.address() as AddressInfo).port;
  }

  async close(): Promise<void> {
    this.sockets.forEach((socket) => socket.destroy());
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

const HEAD = 'HTTP/1.1 200 OK\r\ncontent-type: application/json\r\nconnection: close\r\n';

/** A complete answer; its connection serves no other call. */
export function answerJson(socket: Socket, value: unknown): void {
  const body = JSON.stringify(value);
  socket.end(`${HEAD}content-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
}

/** Answers that end before their last byte. */
export const CUT_OFF: [name: string, answer: Answer][] = [
  ['closed before the headers', (socket) => socket.end()],
  ['reset before the headers', (socket) => socket.resetAndDestroy()],
  ['closed after the headers', (socket) => socket.end(`${HEAD}content-length: 20\r\n\r\n`)],
  ['closed in the middle of the body', (socket) => socket.end(`${HEAD}content-length: 20\r\n\r\n{"result"`)],
  ['closed in the middle of a chunk', (socket) => socket.end(`${HEAD}transfer-encoding: chunked\r\n\r\n14\r\n{"re`)],
  [
    'reset in the middle of the body',
    (socket) => socket.write(`${HEAD}content-length: 20\r\n\r\n{"result"`, () => socket.resetAndDestroy()),
  ],
];

/** Sends the headers and then a byte every few milliseconds, without an end. */
export const trickle: Answer = (socket) => {
  socket.write(`${HEAD}content-length: 1000000\r\n\r\n`);
  const timer = setInterval(() => socket.write(' '), 5).unref();
  socket.on('close', () => clearInterval(timer));
};

/** Sends the headers and holds the body back. */
export const headersOnly: Answer = (socket) => {
  socket.write(`${HEAD}content-length: 20\r\n\r\n`);
};
