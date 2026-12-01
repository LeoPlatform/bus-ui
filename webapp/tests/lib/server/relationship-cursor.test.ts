import { describe, it, expect } from 'vitest';

const { encodeCursor, decodeCursor } = await import('$lib/server/relationship-cursor');

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');

describe('relationship cursor', () => {
  it('round-trips a key for each table', () => {
    expect(decodeCursor('bots', encodeCursor({ id: 'bot-1' }))).toEqual({ id: 'bot-1' });
    expect(decodeCursor('queues', encodeCursor({ event: 'q.one' }))).toEqual({ event: 'q.one' });
    expect(decodeCursor('systems', encodeCursor({ id: 'sys-1' }))).toEqual({ id: 'sys-1' });
  });

  it('produces url-safe output', () => {
    expect(encodeCursor({ id: 'a/b+c?d' })).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it('rejects a key that is not the table key attribute', () => {
    expect(decodeCursor('queues', b64({ id: 'x' }))).toBeNull();
    expect(decodeCursor('bots', b64({ event: 'x' }))).toBeNull();
  });

  it('rejects extra keys', () => {
    expect(decodeCursor('bots', b64({ id: 'x', other: 'y' }))).toBeNull();
  });

  it('rejects non-string values', () => {
    expect(decodeCursor('bots', b64({ id: 5 }))).toBeNull();
    expect(decodeCursor('bots', b64({ id: { S: 'x' } }))).toBeNull();
  });

  it('rejects non-object payloads', () => {
    expect(decodeCursor('bots', b64('x'))).toBeNull();
    expect(decodeCursor('bots', b64(['id']))).toBeNull();
    expect(decodeCursor('bots', b64(null))).toBeNull();
  });

  it('rejects bad base64 and bad JSON', () => {
    expect(decodeCursor('bots', '!!!not base64!!!')).toBeNull();
    expect(decodeCursor('bots', Buffer.from('{not json', 'utf8').toString('base64url'))).toBeNull();
  });
});
