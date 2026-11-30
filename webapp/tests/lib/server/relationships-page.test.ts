import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import type { ScanCommandInput } from '@aws-sdk/lib-dynamodb';

vi.mock('$env/dynamic/private', () => ({
  env: {
    LEO_CRON_TABLE: 'TestBus-LeoCron',
    LEO_EVENT_TABLE: 'TestBus-LeoEvent',
    LEO_STATS_TABLE: 'TestBus-LeoStats',
    LEO_SYSTEM_TABLE: 'TestBus-LeoSystem'
  }
}));

vi.mock('$app/environment', () => ({ dev: false }));

vi.mock('$lib/server/aws_utils', async () => {
  const { DynamoDBClient } = await import('@aws-sdk/client-dynamodb');
  return { createDynamoClient: () => new DynamoDBClient({ region: 'us-east-1' }) };
});

vi.mock('$lib/server/utils', () => ({
  getSession: async () => ({ aws_credentials: {} }),
  getLeoCronTable: () => 'TestBus-LeoCron'
}));

const { DynamoDBDocumentClient, ScanCommand } = await import('@aws-sdk/lib-dynamodb');
const { GET } = await import('../../../src/routes/api/workflow/relationships/page/+server');
const { encodeCursor } = await import('$lib/server/relationship-cursor');

let send: MockInstance;

const inputOf = (n: number) => (send.mock.calls[n][0] as { input: ScanCommandInput }).input;

function call(query: Record<string, string>) {
  const url = new URL('http://localhost/api/workflow/relationships/page');
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  return GET({ locals: {}, url } as unknown as Parameters<typeof GET>[0]);
}

const base = { table: 'bots', segment: '0', totalSegments: '4' };

beforeEach(() => {
  send = vi.spyOn(DynamoDBDocumentClient.prototype, 'send') as unknown as MockInstance;
  send.mockResolvedValue({ Items: [] });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('GET /api/workflow/relationships/page — scan request', () => {
  it('sends exactly one ScanCommand with segment, total segments and no start key', async () => {
    await call(base);
    expect(send).toHaveBeenCalledTimes(1);
    const cmd = send.mock.calls[0][0] as InstanceType<typeof ScanCommand>;
    expect(cmd).toBeInstanceOf(ScanCommand);
    expect(cmd.input.Segment).toBe(0);
    expect(cmd.input.TotalSegments).toBe(4);
    expect(cmd.input.ExclusiveStartKey).toBeUndefined();
    expect(cmd.input.Limit).toBeUndefined();
  });

  it.each([
    ['bots', 'TestBus-LeoCron', 'id, #n, lambdaName, tags, archived, #h, checkpoints, paused, errorCount, #s, isAlarmed, alarms, rogue, alarmed, latest_write', { '#n': 'name', '#h': 'health', '#s': 'status' }, { id: 'b1' }],
    ['queues', 'TestBus-LeoEvent', 'event, #n, archived, #o', { '#n': 'name', '#o': 'other' }, { event: 'q1' }],
    ['systems', 'TestBus-LeoSystem', 'id, #l, archived', { '#l': 'label' }, { id: 's1' }]
  ])('targets the right table and projection for %s', async (table, tableName, projection, names, key) => {
    await call({ table, segment: '0', totalSegments: '1', cursor: encodeCursor(key) });
    expect(send).toHaveBeenCalledTimes(1);
    const input = inputOf(0);
    expect(input.TableName).toBe(tableName);
    expect(input.ProjectionExpression).toBe(projection);
    expect(input.ExpressionAttributeNames).toEqual(names);
    expect(input.ExclusiveStartKey).toEqual(key);
    expect(input.TotalSegments).toBe(1);
  });

  it('passes the decoded cursor as ExclusiveStartKey', async () => {
    await call({ ...base, segment: '2', cursor: encodeCursor({ id: 'bot-9' }) });
    const input = inputOf(0);
    expect(input.ExclusiveStartKey).toEqual({ id: 'bot-9' });
    expect(input.Segment).toBe(2);
  });
});

describe('GET /api/workflow/relationships/page — response', () => {
  it('returns a cursor that decodes back to LastEvaluatedKey', async () => {
    send.mockResolvedValue({ Items: [{ id: 'a' }], LastEvaluatedKey: { id: 'a' } });
    const body = await (await call(base)).json();
    expect(body.items).toEqual([{ id: 'a' }]);
    expect(body.nextCursor).toBe(encodeCursor({ id: 'a' }));

    await call({ ...base, cursor: body.nextCursor });
    expect(inputOf(1).ExclusiveStartKey).toEqual({ id: 'a' });
  });

  it('returns a null cursor when LastEvaluatedKey is absent', async () => {
    send.mockResolvedValue({ Items: [{ id: 'a' }] });
    const body = await (await call(base)).json();
    expect(body.nextCursor).toBeNull();
  });

  it('returns an empty item list when the page has no Items', async () => {
    send.mockResolvedValue({});
    const body = await (await call(base)).json();
    expect(body).toEqual({ items: [], nextCursor: null });
  });

  it('replaces bot checkpoint values with true', async () => {
    send.mockResolvedValue({
      Items: [{
        id: 'a',
        checkpoints: {
          read: { 'queue:q1': { checkpoint: 'z/1' } },
          write: { 'queue:q2': { checkpoint: 'z/2' }, 'system:s': { checkpoint: 'z/3' } }
        }
      }]
    });
    const body = await (await call(base)).json();
    expect(body.items[0].checkpoints).toEqual({
      read: { 'queue:q1': true },
      write: { 'queue:q2': true, 'system:s': true }
    });
  });

  it('leaves queue items untouched', async () => {
    const item = { event: 'q1', checkpoints: { read: { x: { checkpoint: 'z' } } } };
    send.mockResolvedValue({ Items: [item] });
    const body = await (await call({ table: 'queues', segment: '0', totalSegments: '1' })).json();
    expect(body.items).toEqual([item]);
  });

  it('logs one line per request', async () => {
    send.mockResolvedValue({ Items: [{ id: 'a' }, { id: 'b' }], LastEvaluatedKey: { id: 'b' } });
    await call({ ...base, segment: '1' });
    expect(console.log).toHaveBeenCalledWith('[relationships-page] table=bots seg=1/4 items=2 more=true');
  });
});

describe('GET /api/workflow/relationships/page — rejected cursors', () => {
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v), 'utf8').toString('base64url');

  it.each([
    ['wrong key', b64({ event: 'x' })],
    ['extra key', b64({ id: 'x', extra: 'y' })],
    ['non-string value', b64({ id: 7 })],
    ['bad base64', '!!!'],
    ['bad JSON', Buffer.from('{nope', 'utf8').toString('base64url')]
  ])('400 for %s', async (_name, cursor) => {
    const res = await call({ ...base, cursor });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid cursor' });
    expect(send).not.toHaveBeenCalled();
  });
});

describe('GET /api/workflow/relationships/page — rejected parameters', () => {
  it.each([
    ['missing table', { segment: '0', totalSegments: '1' }],
    ['unknown table', { table: 'cron', segment: '0', totalSegments: '1' }],
    ['missing segment', { table: 'bots', totalSegments: '1' }],
    ['missing totalSegments', { table: 'bots', segment: '0' }],
    ['non-integer segment', { table: 'bots', segment: 'a', totalSegments: '4' }],
    ['decimal segment', { table: 'bots', segment: '1.5', totalSegments: '4' }],
    ['negative segment', { table: 'bots', segment: '-1', totalSegments: '4' }],
    ['non-integer totalSegments', { table: 'bots', segment: '0', totalSegments: 'x' }],
    ['hex totalSegments', { table: 'bots', segment: '0', totalSegments: '0x4' }],
    ['zero totalSegments', { table: 'bots', segment: '0', totalSegments: '0' }],
    ['totalSegments above 16', { table: 'bots', segment: '0', totalSegments: '17' }],
    ['segment equal to totalSegments', { table: 'bots', segment: '4', totalSegments: '4' }],
    ['segment above totalSegments', { table: 'bots', segment: '9', totalSegments: '4' }]
  ])('400 for %s', async (_name, query) => {
    const res = await call(query as Record<string, string>);
    expect(res.status).toBe(400);
    expect(typeof (await res.json()).error).toBe('string');
    expect(send).not.toHaveBeenCalled();
  });

  it('accepts totalSegments of 16 and segment 15', async () => {
    const res = await call({ table: 'bots', segment: '15', totalSegments: '16' });
    expect(res.status).toBe(200);
  });
});

describe('GET /api/workflow/relationships/page — DynamoDB failure', () => {
  it('returns 502 with an error and logs it, never an empty list', async () => {
    send.mockRejectedValue(new Error('throttled'));
    const res = await call(base);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'scan failed' });
    expect(console.error).toHaveBeenCalled();
  });
});
