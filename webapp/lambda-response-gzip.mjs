import { gzipSync } from "node:zlib";

// Lambda rejects a synchronous response over 6 MB (the encoded body, so base64
// counts), and API Gateway turns that into a 502. Compressing here is the only
// place it can happen: the svelte-kit-sst adapter base64-encodes a body only for
// binary content types, so a route that returned gzip bytes as application/json
// would be mangled by its response.text().
export const GZIP_MIN_BYTES = 64 * 1024;

function headerValues(event, name) {
    const values = [];
    for (const source of [event?.headers, event?.multiValueHeaders]) {
        if (!source) continue;
        for (const [key, value] of Object.entries(source)) {
            if (key.toLowerCase() !== name) continue;
            if (Array.isArray(value)) values.push(...value);
            else if (value != null) values.push(String(value));
        }
    }
    return values;
}

export function acceptsGzip(event) {
    return headerValues(event, "accept-encoding").some((header) =>
        header.split(",").some((part) => {
            const [coding, ...params] = part.trim().toLowerCase().split(";");
            if (coding.trim() !== "gzip" && coding.trim() !== "*") return false;
            const q = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
            return q === undefined || Number(q.slice(2)) > 0;
        }),
    );
}

function hasResponseHeader(result, name) {
    return [result.headers, result.multiValueHeaders].some(
        (source) => source && Object.keys(source).some((key) => key.toLowerCase() === name),
    );
}

function deleteResponseHeader(result, name) {
    for (const source of [result.headers, result.multiValueHeaders]) {
        if (!source) continue;
        for (const key of Object.keys(source)) {
            if (key.toLowerCase() === name) delete source[key];
        }
    }
}

function appendVary(result) {
    const existing = [result.headers, result.multiValueHeaders]
        .flatMap((source) =>
            Object.entries(source ?? {})
                .filter(([key]) => key.toLowerCase() === "vary")
                .flatMap(([, value]) => (Array.isArray(value) ? value : [value])),
        )
        .join(", ");
    deleteResponseHeader(result, "vary");
    const tokens = existing
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean);
    if (!tokens.some((t) => t.toLowerCase() === "accept-encoding" || t === "*")) {
        tokens.push("Accept-Encoding");
    }
    result.multiValueHeaders = result.multiValueHeaders ?? {};
    result.multiValueHeaders["vary"] = [tokens.join(", ")];
}

export function gzipResponse(event, result, log = console.log) {
    if (
        !result ||
        typeof result.body !== "string" ||
        result.isBase64Encoded ||
        result.statusCode === 204 ||
        result.statusCode === 304 ||
        hasResponseHeader(result, "content-encoding") ||
        !acceptsGzip(event)
    ) {
        return result;
    }

    const raw = Buffer.from(result.body, "utf8");
    if (raw.length < GZIP_MIN_BYTES) {
        return result;
    }

    const body = gzipSync(raw).toString("base64");
    deleteResponseHeader(result, "content-length");
    result.multiValueHeaders = result.multiValueHeaders ?? {};
    result.multiValueHeaders["content-encoding"] = ["gzip"];
    appendVary(result);
    result.body = body;
    result.isBase64Encoded = true;

    log(`[gzip] ${event?.path ?? ""} ${raw.length} -> ${body.length} bytes (base64)`);
    return result;
}
