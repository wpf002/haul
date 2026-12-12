import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchApi } from './api';

const text = (status: number) => new Response('Internal Server Error', { status, headers: { 'content-type': 'text/plain' } });
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const noWait = async () => {};

afterEach(() => vi.unstubAllGlobals());

describe('fetchApi', () => {
  it('retries a fast non-JSON 5xx from the proxy while the api wakes', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(text(500)).mockResolvedValueOnce(text(502)).mockResolvedValueOnce(json(200, { ok: true }));
    vi.stubGlobal('fetch', fetch);
    const waits: number[] = [];
    const res = await fetchApi('/api/pantry', { method: 'GET' }, { wait: async (ms) => void waits.push(ms) });
    expect(res.status).toBe(200);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(waits).toEqual([1000, 2000]);
  });

  it('sends a POST body again on retry', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(text(500)).mockResolvedValueOnce(json(200, {}));
    vi.stubGlobal('fetch', fetch);
    await fetchApi('/api/compare', { method: 'POST', body: '{"a":1}' }, { wait: noWait });
    expect(fetch.mock.calls[1]?.[1]).toMatchObject({ method: 'POST', body: '{"a":1}' });
  });

  it('gives up after three retries', async () => {
    const fetch = vi.fn().mockResolvedValue(text(500));
    vi.stubGlobal('fetch', fetch);
    const res = await fetchApi('/api/pantry', {}, { wait: noWait });
    expect(res.status).toBe(500);
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it('does not retry JSON errors from the api', async () => {
    const fetch = vi.fn().mockResolvedValue(json(500, { error: 'boom' }));
    vi.stubGlobal('fetch', fetch);
    await fetchApi('/api/pantry', {}, { wait: noWait });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('does not retry 4xx', async () => {
    const fetch = vi.fn().mockResolvedValue(text(404));
    vi.stubGlobal('fetch', fetch);
    await fetchApi('/api/nope', {}, { wait: noWait });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('does not retry a slow failure the api may have handled', async () => {
    const fetch = vi.fn().mockResolvedValue(text(500));
    vi.stubGlobal('fetch', fetch);
    let t = 0;
    const now = () => (t += 15_000);
    await fetchApi('/api/recipes/import', { method: 'POST', body: '{}' }, { wait: noWait, now });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
