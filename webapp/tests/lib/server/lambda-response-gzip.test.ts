import { describe, expect, it, vi } from 'vitest';
import { gunzipSync } from 'node:zlib';
import { acceptsGzip, gzipResponse, GZIP_MIN_BYTES } from '../../../lambda-response-gzip.mjs';

const LAMBDA_SYNC_LIMIT = 6 * 1024 * 1024;

function event(acceptEncoding?: string, path = '/botmonAlphaStreams/api/workflow/relationships/page') {
  return {
    httpMethod: 'GET',
    path,
    headers: acceptEncoding === undefined ? {} : { 'Accept-Encoding': acceptEncoding },
    multiValueHeaders:
      acceptEncoding === undefined ? {} : { 'Accept-Encoding': [acceptEncoding] },
  };
}

function result(body: string, extraHeaders: Record<string, string[]> = {}) {
  return {
    statusCode: 200,
    headers: {},
    multiValueHeaders: <Record<string, string[] | undefined>>{
      'content-type': ['application/json'],
      'content-length': [String(Buffer.byteLength(body))],
      ...extraHeaders,
    },
    body,
    isBase64Encoded: false,
  };
}

function relationshipsBody(botCount: number) {
  const botData = Array.from({ length: botCount }, (_, i) => ({
    id: `stream-bot-${i}-dw-loader-supplier-${i % 900}`,
    name: `Stream Bot ${i} Loader For Supplier ${i % 900}`,
    lambdaName: `ProdStreamBus-${i}-LambdaFunction-ABCDEFGHIJKL`,
    owner: 'dsco',
    paused: i % 17 === 0,
    archived: false,
    time: '0 */5 * * * *',
    tags: { team: 'streams', env: 'prod' },
    checkpoints: {
      read: { [`queue:supplier-${i % 900}-orders`]: true, [`queue:supplier-${i % 900}-items`]: true },
      write: { [`queue:supplier-${i % 900}-orders-out`]: true },
    },
    triggers: [`queue:supplier-${i % 900}-orders`],
    description: `Loads supplier ${i % 900} data from the stream into the warehouse partition ${i}.`,
  }));
  return JSON.stringify({ botData, queueData: [], systemData: [] });
}

const silent = () => {};

describe('acceptsGzip', () => {
  it.each([
    ['gzip, deflate, br, zstd', true],
    ['br;q=1.0, gzip;q=0.8', true],
    ['*', true],
    ['deflate, br', false],
    ['gzip;q=0', false],
    ['identity', false],
  ])('%s -> %s', (header, expected) => {
    expect(acceptsGzip(event(header))).toBe(expected);
  });

  it('is false with no Accept-Encoding header', () => {
    expect(acceptsGzip(event())).toBe(false);
  });

  it('matches the header name case-insensitively', () => {
    expect(acceptsGzip({ headers: { 'accept-encoding': 'gzip' } })).toBe(true);
  });
});

describe('gzipResponse', () => {
  const big = 'x'.repeat(GZIP_MIN_BYTES);

  it('gzips a large text body as base64 and sets the encoding headers', () => {
    const out = gzipResponse(event('gzip, br'), result(big), silent);

    expect(out.isBase64Encoded).toBe(true);
    expect(gunzipSync(Buffer.from(out.body, 'base64')).toString('utf8')).toBe(big);
    expect(out.multiValueHeaders['content-encoding']).toEqual(['gzip']);
    expect(out.multiValueHeaders['content-length']).toBeUndefined();
    expect(out.multiValueHeaders['vary']).toEqual(['Accept-Encoding']);
    expect(out.multiValueHeaders['content-type']).toEqual(['application/json']);
  });

  it('keeps an existing Vary value and adds Accept-Encoding once', () => {
    const out = gzipResponse(event('gzip'), result(big, { vary: ['Origin'] }), silent);
    expect(out.multiValueHeaders['vary']).toEqual(['Origin, Accept-Encoding']);

    const again = gzipResponse(
      event('gzip'),
      result(big, { vary: ['Accept-Encoding'] }),
      silent,
    );
    expect(again.multiValueHeaders['vary']).toEqual(['Accept-Encoding']);
  });

  it('leaves bodies under the threshold untouched', () => {
    const small = 'x'.repeat(GZIP_MIN_BYTES - 1);
    const out = gzipResponse(event('gzip'), result(small), silent);
    expect(out.isBase64Encoded).toBe(false);
    expect(out.body).toBe(small);
  });

  it('leaves the body untouched when the client does not accept gzip', () => {
    const out = gzipResponse(event('br'), result(big), silent);
    expect(out.isBase64Encoded).toBe(false);
    expect(out.body).toBe(big);
  });

  it('does not re-encode a body the adapter already base64-encoded', () => {
    const binary = { ...result(Buffer.from(big).toString('base64')), isBase64Encoded: true };
    const out = gzipResponse(event('gzip'), binary, silent);
    expect(out.body).toBe(binary.body);
    expect(out.multiValueHeaders['content-encoding']).toBeUndefined();
  });

  it('does not double-encode a response that already has Content-Encoding', () => {
    const out = gzipResponse(event('gzip'), result(big, { 'content-encoding': ['br'] }), silent);
    expect(out.isBase64Encoded).toBe(false);
    expect(out.multiValueHeaders['content-encoding']).toEqual(['br']);
  });

  it.each([204, 304])('skips status %i', (statusCode) => {
    const out = gzipResponse(event('gzip'), { ...result(big), statusCode }, silent);
    expect(out.isBase64Encoded).toBe(false);
  });

  it('passes through a missing result', () => {
    expect(gzipResponse(event('gzip'), undefined, silent)).toBeUndefined();
  });

  it('logs the path and the before/after sizes', () => {
    const log = vi.fn();
    gzipResponse(event('gzip'), result(big), log);
    expect(log).toHaveBeenCalledWith(
      expect.stringMatching(/^\[gzip\] \/botmonAlphaStreams\/api\/workflow\/relationships\/page \d+ -> \d+ bytes \(base64\)$/),
    );
  });

  it('brings a prod-stream-sized relationships payload under the Lambda limit', () => {
    const body = relationshipsBody(12_500);
    expect(Buffer.byteLength(body)).toBeGreaterThan(LAMBDA_SYNC_LIMIT);

    const out = gzipResponse(event('gzip, deflate, br'), result(body), silent);

    expect(out.body.length).toBeLessThan(LAMBDA_SYNC_LIMIT / 4);
    expect(JSON.parse(gunzipSync(Buffer.from(out.body, 'base64')).toString('utf8'))).toEqual(
      JSON.parse(body),
    );
  });
});
