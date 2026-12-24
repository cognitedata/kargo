import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { batchEmitter, runSeededWatch } from './watch-utils';

type Obj = { name: string; value: number };

const keyOf = (o: Obj) => o.name;

describe('batchEmitter', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('delivers every distinct object in a synchronous burst as one batch', () => {
    const flush = vi.fn<(items: Obj[]) => void>();
    const emitter = batchEmitter(flush, keyOf);

    emitter.call({ name: 'a', value: 1 });
    emitter.call({ name: 'b', value: 2 });
    emitter.call({ name: 'c', value: 3 });

    expect(flush).not.toHaveBeenCalled();

    vi.runAllTimers();

    expect(flush).toHaveBeenCalledTimes(1);
    expect(flush.mock.calls[0][0]).toEqual([
      { name: 'a', value: 1 },
      { name: 'b', value: 2 },
      { name: 'c', value: 3 }
    ]);
  });

  test('collapses repeated updates to the same key to the latest value', () => {
    const flush = vi.fn<(items: Obj[]) => void>();
    const emitter = batchEmitter(flush, keyOf);

    emitter.call({ name: 'a', value: 1 });
    emitter.call({ name: 'b', value: 1 });
    emitter.call({ name: 'a', value: 2 });
    emitter.call({ name: 'a', value: 3 });

    vi.runAllTimers();

    expect(flush).toHaveBeenCalledTimes(1);
    expect(flush.mock.calls[0][0]).toEqual([
      { name: 'a', value: 3 },
      { name: 'b', value: 1 }
    ]);
  });

  test('resets pending state after each flush', () => {
    const flush = vi.fn<(items: Obj[]) => void>();
    const emitter = batchEmitter(flush, keyOf);

    emitter.call({ name: 'a', value: 1 });
    vi.runAllTimers();

    emitter.call({ name: 'b', value: 2 });
    vi.runAllTimers();

    expect(flush).toHaveBeenCalledTimes(2);
    expect(flush.mock.calls[0][0]).toEqual([{ name: 'a', value: 1 }]);
    expect(flush.mock.calls[1][0]).toEqual([{ name: 'b', value: 2 }]);
  });

  test('cancel drops the pending batch without flushing', () => {
    const flush = vi.fn<(items: Obj[]) => void>();
    const emitter = batchEmitter(flush, keyOf);

    emitter.call({ name: 'a', value: 1 });
    emitter.cancel();

    vi.runAllTimers();

    expect(flush).not.toHaveBeenCalled();
  });

  test('cancel clears accumulated items so a later call starts fresh', () => {
    const flush = vi.fn<(items: Obj[]) => void>();
    const emitter = batchEmitter(flush, keyOf);

    emitter.call({ name: 'a', value: 1 });
    emitter.cancel();

    emitter.call({ name: 'b', value: 2 });
    vi.runAllTimers();

    expect(flush).toHaveBeenCalledTimes(1);
    expect(flush.mock.calls[0][0]).toEqual([{ name: 'b', value: 2 }]);
  });
});

describe('runSeededWatch', () => {
  const encoder = new TextEncoder();

  // sseResponse builds a response whose body emits the given objects as SSE
  // watch events and then closes cleanly.
  const sseResponse = (...objects: Array<{ type: string; object: Obj }>) =>
    new Response(
      new ReadableStream({
        start(controller) {
          for (const o of objects) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(o)}\n\n`));
          }
          controller.close();
        }
      })
    );

  const added = (name: string) => ({ type: 'ADDED', object: { name, value: 1 } });

  let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;

  beforeEach(() => {
    // readSSEStream reads the auth token and the base path from browser globals.
    vi.stubGlobal('localStorage', { getItem: () => null });
    vi.stubGlobal('window', {});
    fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const run = (
    abort: AbortController,
    overrides: Partial<Parameters<typeof runSeededWatch<Obj>>[0]> = {}
  ) => {
    const events: string[] = [];
    const relist = vi.fn<() => Promise<string | undefined>>().mockResolvedValue('rv-relisted');
    const buildUrl = vi.fn((rv: string) => `/watch?resourceVersion=${rv}`);
    const done = runSeededWatch<Obj>({
      signal: abort.signal,
      buildUrl,
      seedResourceVersion: () => 'rv-seed',
      relist,
      onEvent: (_type, o) => events.push(o.name),
      retryDelayMs: () => 0,
      ...overrides
    });
    return { events, relist, buildUrl, done };
  };

  test('reconnects after the stream is closed cleanly, relisting first', async () => {
    const abort = new AbortController();
    fetchMock.mockResolvedValueOnce(sseResponse(added('a'))).mockImplementationOnce(async () => {
      abort.abort();
      return sseResponse(added('b'));
    });

    const { events, relist, buildUrl, done } = run(abort);
    await done;

    expect(events).toEqual(['a', 'b']);
    expect(relist).toHaveBeenCalledTimes(1);
    expect(buildUrl.mock.calls.map(([rv]) => rv)).toEqual(['rv-seed', 'rv-relisted']);
  });

  test('reconnects after a network failure', async () => {
    const abort = new AbortController();
    fetchMock
      .mockRejectedValueOnce(new TypeError('network error'))
      .mockImplementationOnce(async () => {
        abort.abort();
        return sseResponse(added('a'));
      });

    const { events, relist, done } = run(abort);
    await done;

    expect(events).toEqual(['a']);
    expect(relist).toHaveBeenCalledTimes(1);
  });

  test('reconnects after a non-OK response', async () => {
    const abort = new AbortController();
    fetchMock
      .mockResolvedValueOnce(new Response('bad gateway', { status: 502 }))
      .mockImplementationOnce(async () => {
        abort.abort();
        return sseResponse(added('a'));
      });

    const { events, done } = run(abort);
    await done;

    expect(events).toEqual(['a']);
  });

  test('backs off further on consecutive short-lived streams', async () => {
    const abort = new AbortController();
    fetchMock
      .mockResolvedValueOnce(sseResponse())
      .mockResolvedValueOnce(sseResponse())
      .mockResolvedValueOnce(sseResponse())
      .mockImplementationOnce(async () => {
        abort.abort();
        return sseResponse();
      });
    const retryDelayMs = vi.fn(() => 0);

    await run(abort, { retryDelayMs }).done;

    expect(retryDelayMs.mock.calls.map(([attempt]) => attempt)).toEqual([1, 2, 3]);
  });

  test('resets the backoff after a stream that stayed up long enough', async () => {
    const abort = new AbortController();
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    fetchMock
      .mockResolvedValueOnce(sseResponse())
      .mockResolvedValueOnce(sseResponse())
      .mockImplementationOnce(async () => {
        now += 60_000;
        return sseResponse();
      })
      .mockImplementationOnce(async () => {
        abort.abort();
        return sseResponse();
      });
    const retryDelayMs = vi.fn(() => 0);

    await run(abort, { retryDelayMs }).done;

    expect(retryDelayMs.mock.calls.map(([attempt]) => attempt)).toEqual([1, 2, 1]);
  });

  test('relists and reopens immediately when the resourceVersion has expired', async () => {
    const abort = new AbortController();
    const expiredResponse = new Response(
      `event: error\ndata: ${JSON.stringify({ code: 'out_of_range', message: 'too old' })}\n\n`
    );
    fetchMock.mockResolvedValueOnce(expiredResponse).mockImplementationOnce(async () => {
      abort.abort();
      return sseResponse(added('a'));
    });
    const retryDelayMs = vi.fn(() => 0);

    const { events, relist, done } = run(abort, { retryDelayMs });
    await done;

    expect(events).toEqual(['a']);
    expect(relist).toHaveBeenCalledTimes(1);
    expect(retryDelayMs).not.toHaveBeenCalled();
  });

  test('keeps going when relist throws', async () => {
    const abort = new AbortController();
    fetchMock.mockResolvedValueOnce(sseResponse()).mockImplementationOnce(async () => {
      abort.abort();
      return sseResponse(added('a'));
    });
    const relist = vi.fn<() => Promise<string | undefined>>().mockRejectedValue(new Error('boom'));

    const { events, done } = run(abort, { relist });
    await done;

    expect(events).toEqual(['a']);
  });

  test('stops promptly when aborted while waiting to reconnect', async () => {
    const abort = new AbortController();
    fetchMock.mockResolvedValueOnce(sseResponse());

    const { done, relist } = run(abort, { retryDelayMs: () => 60_000 });
    setTimeout(() => abort.abort(), 10);
    await done;

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(relist).not.toHaveBeenCalled();
  });
});
