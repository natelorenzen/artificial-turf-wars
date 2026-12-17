import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { callModel } from './client';

const schema = z.object({ answer: z.string() });

/** A fetch that never answers on its own, only rejects when its signal aborts. */
function hangingFetch() {
  return vi.fn((_url: string, init: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    }),
  );
}

function answeringFetch(content: string) {
  return vi.fn(async () =>
    new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }], usage: {} }), {
      status: 200,
    }),
  );
}

describe('callModel deadline', () => {
  beforeEach(() => {
    process.env.OPENROUTER_API_KEY = 'test-key';
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('gives up at the deadline mid-request, records it as ours, and does not retry', async () => {
    const fetchMock = hangingFetch();
    vi.stubGlobal('fetch', fetchMock);

    const started = Date.now();
    const result = await callModel({
      openrouterId: 'x/y',
      systemPrompt: 's',
      userPrompt: 'u',
      schema,
      deadline: Date.now() + 50,
    });

    expect(Date.now() - started).toBeLessThan(1000);
    expect(result.ok).toBe(false);
    expect(result.timedOut).toBe(true);
    expect(result.providerFailure).toBe(false);
    expect(result.validationError).toMatch(/deadline/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('makes no request at all once the deadline has already passed', async () => {
    const fetchMock = hangingFetch();
    vi.stubGlobal('fetch', fetchMock);

    const result = await callModel({
      openrouterId: 'x/y',
      systemPrompt: 's',
      userPrompt: 'u',
      schema,
      deadline: Date.now() - 1,
    });

    expect(result.timedOut).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('changes nothing for an answer that lands in time', async () => {
    vi.stubGlobal('fetch', answeringFetch('{"answer":"yes"}'));

    const result = await callModel({
      openrouterId: 'x/y',
      systemPrompt: 's',
      userPrompt: 'u',
      schema,
      deadline: Date.now() + 10_000,
    });

    expect(result.ok).toBe(true);
    expect(result.parsed).toEqual({ answer: 'yes' });
    expect(result.timedOut).toBeUndefined();
  });
});
