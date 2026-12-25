import type { EvidenceCollector } from "../core/evidence.ts";
import { DiagnosticError } from "../core/runner.ts";

export type HttpRequestOptions = {
  method?: string;
  headers?: HeadersInit;
  body?: unknown;
  signal?: AbortSignal;
};

export type HttpClientOptions = {
  evidence?: EvidenceCollector;
  role?: string;
};

export type HttpClient = ((
  path: string,
  init?: HttpRequestOptions,
) => Promise<Response>) & {
  request(path: string, init?: HttpRequestOptions): Promise<Response>;
  get(path: string, init?: Omit<HttpRequestOptions, "method" | "body">): Promise<Response>;
  post(
    path: string,
    body?: unknown,
    init?: Omit<HttpRequestOptions, "method" | "body">,
  ): Promise<Response>;
  put(
    path: string,
    body?: unknown,
    init?: Omit<HttpRequestOptions, "method" | "body">,
  ): Promise<Response>;
  patch(
    path: string,
    body?: unknown,
    init?: Omit<HttpRequestOptions, "method" | "body">,
  ): Promise<Response>;
  delete(
    path: string,
    init?: Omit<HttpRequestOptions, "method" | "body">,
  ): Promise<Response>;
  json<T = unknown>(path: string, init?: HttpRequestOptions): Promise<T>;
};

function isBodyInitLike(value: unknown): value is BodyInit {
  return (
    typeof value === "string" ||
    value instanceof URLSearchParams ||
    value instanceof FormData ||
    value instanceof Blob ||
    value instanceof ArrayBuffer ||
    ArrayBuffer.isView(value) ||
    value instanceof ReadableStream
  );
}

export function http(
  origin: string,
  headers: HeadersInit,
  signal: AbortSignal,
  clientOptions?: HttpClientOptions,
): HttpClient {
  const base = new URL(origin);
  if (!["https:", "http:"].includes(base.protocol)) {
    throw Error("invalid scheme");
  }

  const request = async (
    path: string,
    init?: HttpRequestOptions,
  ): Promise<Response> => {
    const url = new URL(path, base);
    if (url.origin !== base.origin) throw Error("cross-origin request");

    const method = (init?.method ?? "GET").toUpperCase();
    const mergedHeaders = new Headers(headers);
    if (init?.headers) {
      for (const [k, v] of new Headers(init.headers).entries()) {
        mergedHeaders.set(k, v);
      }
    }

    let body: BodyInit | undefined;
    if (init?.body !== undefined && init.body !== null) {
      if (isBodyInitLike(init.body)) {
        body = init.body;
      } else {
        body = JSON.stringify(init.body);
        if (!mergedHeaders.has("content-type")) {
          mergedHeaders.set("content-type", "application/json");
        }
      }
    }

    const reqSignal = init?.signal
      ? AbortSignal.any([signal, init.signal])
      : signal;
    const started = Date.now();
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers: mergedHeaders,
        body,
        signal: reqSignal,
        redirect: "error",
      });
    } catch (err) {
      if (clientOptions?.evidence) {
        clientOptions.evidence.recordTrace({
          timestamp: new Date().toISOString(),
          role: clientOptions.role ?? "actor",
          method,
          path: `${url.pathname}${url.search}`,
          bizMsg: err instanceof Error ? err.message : String(err),
          durationMs: Math.max(0, Date.now() - started),
        });
      }
      throw err;
    }

    if (clientOptions?.evidence) {
      clientOptions.evidence.recordTrace({
        timestamp: new Date().toISOString(),
        role: clientOptions.role ?? "actor",
        method,
        path: `${url.pathname}${url.search}`,
        httpStatus: res.status,
        durationMs: Math.max(0, Date.now() - started),
      });
    }
    return res;
  };

  const client = ((path: string, init?: HttpRequestOptions) =>
    request(path, init)) as HttpClient;

  client.request = request;
  client.get = (path, init) => request(path, { ...init, method: "GET" });
  client.post = (path, body, init) =>
    request(path, { ...init, method: "POST", body });
  client.put = (path, body, init) =>
    request(path, { ...init, method: "PUT", body });
  client.patch = (path, body, init) =>
    request(path, { ...init, method: "PATCH", body });
  client.delete = (path, init) => request(path, { ...init, method: "DELETE" });
  client.json = async <T = unknown>(
    path: string,
    init?: HttpRequestOptions,
  ): Promise<T> => {
    const res = await request(path, init);
    if (!res.ok) {
      throw new DiagnosticError(
        `HTTP_${res.status}`,
        `${(init?.method ?? "GET").toUpperCase()} ${path} returned ${res.status}`,
      );
    }
    return (await res.json()) as T;
  };

  return client;
}
