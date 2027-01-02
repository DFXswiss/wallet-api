import type { ClientRequest, IncomingMessage } from 'node:http';

/** The other side sent more than the call takes. */
export class AnswerTooLargeError extends Error {}

/**
 * Reads the answer of `call` as text and hands it to `done`, or its failure to `failed`. An answer of more than
 * `maxBytes` ends the call at the chunk that goes over it, so what the other side sends never fills the memory of the
 * sync service; one that breaks off in the middle fails as well.
 */
export function readAnswer(
  call: ClientRequest,
  response: IncomingMessage,
  maxBytes: number,
  done: (body: string) => void,
  failed: (error: Error) => void,
): void {
  const chunks: Buffer[] = [];
  let bytes = 0;
  response.on('data', (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes > maxBytes) {
      failed(new AnswerTooLargeError(`the answer is larger than ${maxBytes} bytes`));
      call.destroy();
      return;
    }
    chunks.push(chunk);
  });
  response.on('end', () => done(Buffer.concat(chunks).toString('utf8')));
  response.on('error', failed);
}
