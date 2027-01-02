import { EventEmitter } from 'node:events';
import type { Response } from 'express';
import { STREAM_OPENED } from '../../src/common/request-time';
import {
  LIVE_STREAM_HEADERS,
  LIVE_STREAM_MAX_BUFFER,
  LiveStream,
  assetsEvent,
} from '../../src/live-events/live-events.stream';
import { settle } from './live-events.fixtures';

class FakeResponse extends EventEmitter {
  written: string[] = [];
  writableLength = 0;
  ended = 0;
  destroyed = false;
  writableEnded = false;
  head: [number, Record<string, string>] | undefined;
  flushed = false;
  socket: { setNoDelay: jest.Mock; destroyed?: boolean } | null = { setNoDelay: jest.fn() };

  writeHead(status: number, headers: Record<string, string>) {
    this.head = [status, headers];
  }
  flushHeaders() {
    this.flushed = true;
  }
  write(text: string) {
    this.written.push(text);
    return true;
  }
  end() {
    this.ended += 1;
  }
}

const TIMING = { heartbeatMs: 1_000, maxAgeMs: 10_000 };

function stream(sessionLive: () => Promise<boolean>, response = new FakeResponse()) {
  const subject = new LiveStream(response as unknown as Response, sessionLive, TIMING);
  const closed = jest.fn();
  subject.onClose(closed);
  return { subject, response, closed };
}

describe('a live events stream', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('writes the headers, flushes them, and sends ready first', () => {
    const { subject, response } = stream(async () => true);
    const writtenWhenOpened: number[] = [];
    response.on(STREAM_OPENED, () => writtenWhenOpened.push(response.written.length));
    subject.start();
    expect(writtenWhenOpened).toEqual([1]);
    expect(response.head).toEqual([200, LIVE_STREAM_HEADERS]);
    expect(response.flushed).toBe(true);
    expect(response.socket?.setNoDelay).toHaveBeenCalledWith(true);
    expect(response.written).toEqual(['event: ready\ndata: {}\n\n']);
    subject.changed(['chain', 'fiat']);
    expect(response.written[1]).toBe('event: changed\ndata: {"kinds":["chain","fiat"]}\n\n');
    subject.assets(assetsEvent({ price: ['ETH'], history: [] }));
    expect(response.written[2]).toBe('event: assets\ndata: {"price":["ETH"],"history":[]}\n\n');
    subject.close();
  });

  it.each([
    ['the response is destroyed', (response: FakeResponse) => (response.destroyed = true)],
    ['the response has ended', (response: FakeResponse) => (response.writableEnded = true)],
    ['the socket is destroyed', (response: FakeResponse) => (response.socket!.destroyed = true)],
  ])('ends at once without writing when %s before start', async (_case, gone) => {
    const sessionLive = jest.fn(async () => true);
    const response = new FakeResponse();
    gone(response);
    const { subject, closed } = stream(sessionLive, response);
    subject.start();
    expect(subject.isClosed).toBe(true);
    expect(closed).toHaveBeenCalledTimes(1);
    expect(response.head).toBeUndefined();
    expect(response.written).toEqual([]);
    expect(response.listenerCount('close')).toBe(0);
    await jest.advanceTimersByTimeAsync(TIMING.maxAgeMs);
    expect(sessionLive).not.toHaveBeenCalled();
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('beats every interval and checks the session once at a time', async () => {
    let answer!: (live: boolean) => void;
    const sessionLive = jest.fn(() => new Promise<boolean>((resolve) => (answer = resolve)));
    const { subject, response, closed } = stream(sessionLive);
    subject.start();
    await jest.advanceTimersByTimeAsync(TIMING.heartbeatMs);
    expect(response.written[1]).toBe(': hb\n\n');
    expect(sessionLive).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(TIMING.heartbeatMs);
    expect(response.written.filter((text) => text === ': hb\n\n')).toHaveLength(2);
    expect(sessionLive).toHaveBeenCalledTimes(1);
    answer(true);
    await settle();
    await jest.advanceTimersByTimeAsync(TIMING.heartbeatMs);
    expect(sessionLive).toHaveBeenCalledTimes(2);
    answer(false);
    await settle();
    expect(closed).toHaveBeenCalledTimes(1);
    expect(subject.isClosed).toBe(true);
    expect(response.ended).toBe(1);
  });

  it('ends when the session check fails', async () => {
    const { subject, closed } = stream(async () => {
      throw new Error('database down');
    });
    subject.start();
    await jest.advanceTimersByTimeAsync(TIMING.heartbeatMs);
    await settle();
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('ends after its maximum age, and when the client goes away, once', async () => {
    const { subject, response, closed } = stream(async () => true);
    subject.start();
    await jest.advanceTimersByTimeAsync(TIMING.maxAgeMs);
    expect(closed).toHaveBeenCalledTimes(1);
    response.emit('close');
    subject.close();
    expect(closed).toHaveBeenCalledTimes(1);
    expect(response.ended).toBe(1);
    const written = response.written.length;
    subject.ready();
    await jest.advanceTimersByTimeAsync(TIMING.heartbeatMs * 3);
    expect(response.written).toHaveLength(written);
  });

  it('ends when its reader stops reading, also at a heartbeat, and then checks no session', async () => {
    const response = new FakeResponse();
    response.socket = null;
    const { subject, closed } = stream(async () => true, response);
    subject.start();
    response.writableLength = LIVE_STREAM_MAX_BUFFER + 1;
    subject.changed(['chain']);
    expect(closed).toHaveBeenCalledTimes(1);
    expect(response.written).toEqual(['event: ready\ndata: {}\n\n']);

    const slow = new FakeResponse();
    const sessionLive = jest.fn(async () => true);
    const second = stream(sessionLive, slow);
    second.subject.start();
    slow.writableLength = LIVE_STREAM_MAX_BUFFER + 1;
    await jest.advanceTimersByTimeAsync(TIMING.heartbeatMs);
    expect(second.closed).toHaveBeenCalledTimes(1);
    expect(sessionLive).not.toHaveBeenCalled();
  });
});
