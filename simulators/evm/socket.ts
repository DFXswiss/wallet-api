import { createHash } from 'node:crypto';
import { IncomingMessage } from 'node:http';

/** Fixed by RFC 6455, section 1.3. */
const ACCEPT_SUFFIX = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const TEXT = 0x1;
const CLOSE = 0x8;
const FINAL = 0x80;

/** A frame of up to 65,535 bytes; nothing the simulator sends is near that. */
const frame = (opcode: number, payload: Buffer): Buffer => {
  const head =
    payload.length < 126
      ? Buffer.from([FINAL | opcode, payload.length])
      : Buffer.from([FINAL | opcode, 126, payload.length >> 8, payload.length & 0xff]);
  return Buffer.concat([head, payload]);
};

/** A request a client sent, and the connection to answer it on. */
type OnRequest = (request: { id: unknown; method: string; params: any[] }, socket: ServerSocket) => void;

/**
 * The server side of one WebSocket, as much of RFC 6455 as a subscription needs: whole text frames of JSON and the
 * closing. Anything else ends it. Written here because Node.js has only the client side, and the simulator has no
 * dependency of its own.
 */
export class ServerSocket {
  private unread: Buffer;
  private readonly socket: IncomingMessage['socket'];

  constructor(
    request: IncomingMessage,
    first: Buffer,
    private readonly onRequest: OnRequest,
    onEnd: () => void,
  ) {
    this.socket = request.socket;
    this.unread = first;
    const accept = createHash('sha1')
      .update(`${request.headers['sec-websocket-key']}${ACCEPT_SUFFIX}`)
      .digest('base64');
    this.socket.write(
      ['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade'].join('\r\n') +
        `\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    this.socket.on('data', (chunk) => {
      this.unread = Buffer.concat([this.unread, chunk as Buffer]);
      this.read();
    });
    // A connection that breaks is closed too; the error itself says nothing more.
    this.socket.on('error', () => undefined);
    this.socket.on('close', onEnd);
    this.read();
  }

  send(message: unknown): void {
    this.socket.write(frame(TEXT, Buffer.from(JSON.stringify(message))));
  }

  /** Breaks the connection, as a node that goes down does. */
  destroy(): void {
    this.socket.destroy();
  }

  /** Every frame of a client is masked with four bytes (RFC 6455, section 5.3). */
  private read(): void {
    while (this.unread.length >= 2) {
      const short = this.unread[1] & 0x7f;
      const start = short === 126 ? 4 : 2;
      if (short > 126) {
        this.destroy();
        return;
      }
      if (this.unread.length < start) {
        return;
      }
      const length = short === 126 ? this.unread.readUInt16BE(2) : short;
      const end = start + 4 + length;
      if (this.unread.length < end) {
        return;
      }
      const opcode = this.unread[0];
      const mask = this.unread.subarray(start, start + 4);
      const payload = Buffer.from(this.unread.subarray(start + 4, end).map((byte, at) => byte ^ mask[at % 4]));
      this.unread = this.unread.subarray(end);
      if (opcode === (FINAL | CLOSE)) {
        this.socket.end(frame(CLOSE, payload));
        return;
      }
      try {
        if (opcode !== (FINAL | TEXT)) {
          throw new Error('not a whole text frame');
        }
        this.onRequest(JSON.parse(payload.toString('utf8')), this);
      } catch {
        this.destroy();
        return;
      }
    }
  }
}
