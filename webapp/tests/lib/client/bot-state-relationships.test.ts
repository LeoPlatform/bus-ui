import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BotState } from '$comps/features/bot/bot.state.svelte';
import { RELATIONSHIP_LANES } from '$lib/types';

type Page = { items: unknown[]; nextCursor: string | null };
type Route = (cursor: string | null, call: number) => Response | Page;

const bot = (id: string) => ({ id, name: id });

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

function laneKey(params: URLSearchParams) {
  return `${params.get('table')}:${params.get('segment')}/${params.get('totalSegments')}`;
}

function stubFetch(routes: Record<string, Route>) {
  const calls: string[] = [];
  const counts = new Map<string, number>();
  const fn = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost');
    const key = laneKey(url.searchParams);
    const cursor = url.searchParams.get('cursor');
    calls.push(`${key}${cursor ? `@${cursor}` : ''}`);
    const n = (counts.get(`${key}@${cursor}`) ?? 0) + 1;
    counts.set(`${key}@${cursor}`, n);
    const result = routes[key]?.(cursor, n);
    if (!result) return json({ error: 'no route' }, 404);
    return result instanceof Response ? result : json(result);
  });
  return { fn: fn as unknown as typeof fetch, calls };
}

const onePage = (items: unknown[]): Route => () => ({ items, nextCursor: null });

function fullRoutes(overrides: Record<string, Route> = {}): Record<string, Route> {
  return {
    'bots:0/4': onePage([bot('a')]),
    'bots:1/4': onePage([bot('b')]),
    'bots:2/4': onePage([bot('c')]),
    'bots:3/4': onePage([bot('d')]),
    'queues:0/1': onePage([{ event: 'q1', name: 'q1' }]),
    'systems:0/1': onePage([{ id: 's1', label: 's1' }]),
    ...overrides,
  };
}

describe('BotState.fetchBotSettings (paged)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function run(state: BotState, force = true) {
    const p = state.fetchBotSettings(force);
    await vi.runAllTimersAsync();
    await p;
  }

  it('requests all 6 lanes and follows nextCursor to the end', async () => {
    const { fn, calls } = stubFetch(
      fullRoutes({
        'bots:0/4': (cursor) =>
          cursor === null
            ? { items: [bot('a1')], nextCursor: 'c1' }
            : cursor === 'c1'
              ? { items: [bot('a2')], nextCursor: 'c2' }
              : { items: [bot('a3')], nextCursor: null },
      }),
    );
    const state = new BotState(fn);
    await run(state);

    expect(RELATIONSHIP_LANES).toHaveLength(6);
    const lanes = new Set(calls.map((c) => c.split('@')[0]));
    expect(lanes).toEqual(
      new Set(['bots:0/4', 'bots:1/4', 'bots:2/4', 'bots:3/4', 'queues:0/1', 'systems:0/1']),
    );
    expect(calls.filter((c) => c.startsWith('bots:0/4'))).toEqual([
      'bots:0/4',
      'bots:0/4@c1',
      'bots:0/4@c2',
    ]);
    expect(state.botSettings.map((b) => b.id)).toEqual(
      expect.arrayContaining(['a1', 'a2', 'a3']),
    );
  });

  it('sets botSettings to the deduped union of all bot lanes', async () => {
    const { fn } = stubFetch(
      fullRoutes({
        'bots:0/4': onePage([bot('a'), bot('dup')]),
        'bots:1/4': onePage([{ id: 'dup', name: 'newer' }]),
      }),
    );
    const state = new BotState(fn);
    await run(state);

    expect(state.botSettings.map((b) => b.id).sort()).toEqual(['a', 'c', 'd', 'dup']);
    expect(state.botSettings.find((b) => b.id === 'dup')?.name).toBe('newer');
  });

  it('retries a single 5xx page once and succeeds', async () => {
    const { fn } = stubFetch(
      fullRoutes({
        'bots:2/4': (_c, call) =>
          call === 1 ? json({ error: 'scan failed' }, 502) : { items: [bot('c')], nextCursor: null },
      }),
    );
    const state = new BotState(fn);
    await run(state);

    expect(state.botSettings.map((b) => b.id).sort()).toEqual(['a', 'b', 'c', 'd']);
    expect(state.loading).toBe(false);
  });

  it('keeps previous state and clears loading after a second 5xx', async () => {
    let failing = false;
    const { fn, calls } = stubFetch(
      fullRoutes({
        'bots:3/4': () => (failing ? json({ error: 'scan failed' }, 502) : { items: [bot('d')], nextCursor: null }),
      }),
    );
    const state = new BotState(fn, 0);
    await run(state);
    const before = state.botSettings.map((b) => b.id).sort();
    expect(before).toEqual(['a', 'b', 'c', 'd']);

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    failing = true;
    calls.length = 0;
    await run(state);

    expect(calls.filter((c) => c.startsWith('bots:3/4'))).toHaveLength(2);
    expect(state.botSettings.map((b) => b.id).sort()).toEqual(before);
    expect(state.loading).toBe(false);
    expect(errorSpy).toHaveBeenCalledWith('Failed to fetch bot settings:', 502);
  });

  it('does not retry a 4xx and aborts', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { fn, calls } = stubFetch(
      fullRoutes({ 'queues:0/1': () => json({ error: 'invalid cursor' }, 400) }),
    );
    const state = new BotState(fn);
    await run(state);

    expect(calls.filter((c) => c.startsWith('queues:0/1'))).toHaveLength(1);
    expect(state.botSettings).toEqual([]);
    expect(state.loading).toBe(false);
  });

  it('drops a bot that is absent from the pages of a later refresh', async () => {
    let phase = 1;
    const { fn } = stubFetch(
      fullRoutes({
        'bots:0/4': () => ({ items: phase === 1 ? [bot('a'), bot('gone')] : [bot('a')], nextCursor: null }),
      }),
    );
    const state = new BotState(fn, 0);
    await run(state);
    expect(state.botSettings.map((b) => b.id)).toContain('gone');

    phase = 2;
    await run(state);
    expect(state.botSettings.map((b) => b.id)).not.toContain('gone');
    expect(state.botSettings.map((b) => b.id)).toContain('a');
  });

  it('catalogRows includes bots, queues and systems', async () => {
    const { fn } = stubFetch(fullRoutes());
    const state = new BotState(fn);
    await run(state);

    const kinds = new Set(state.catalogRows.map((r) => r.kind));
    expect(kinds).toEqual(new Set(['bot', 'queue', 'system']));
  });
});
