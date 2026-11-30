export type HeaderMap = Record<string, string | string[] | null | undefined>;

export interface ProxyEvent {
  path?: string;
  headers?: HeaderMap | null;
  multiValueHeaders?: HeaderMap | null;
}

export interface ProxyResult {
  statusCode?: number;
  headers?: HeaderMap;
  multiValueHeaders?: HeaderMap;
  body?: unknown;
  isBase64Encoded?: boolean;
}

export declare const GZIP_MIN_BYTES: number;

export declare function acceptsGzip(event: ProxyEvent | undefined): boolean;

export declare function gzipResponse<R extends ProxyResult | undefined>(
  event: ProxyEvent | undefined,
  result: R,
  log?: (message: string) => void,
): R;
