/**
 * Controlled HTTP client for plugins (host side).
 *
 * This module performs the actual network I/O on the HOST. It has no
 * dependency on QuickJS: the sandboxed runtime hands it validated request
 * descriptions and receives validated, JSON-serializable results (or
 * structured HttpError values).
 *
 * The plugin never receives Node's http/https/net/tls modules, sockets,
 * streams, or an unrestricted fetch — only the normalized HttpResponse
 * object defined here.
 *
 * Security properties:
 * - Only http: and https: URLs are allowed (file:, data:, javascript:,
 *   node:, ... are rejected before any I/O).
 * - Request TARGETS are checked against the engine network policy
 *   (src/network.ts) before every hop: by default loopback, private,
 *   link-local (including cloud metadata), and other reserved ranges are
 *   unreachable. Hosts opt in with `allowPrivateNetwork: true`.
 * - Every request has a bounded timeout (plugin value clamped to the
 *   engine maximum).
 * - Response size is bounded and enforced while streaming; oversized
 *   bodies are aborted and never passed to the plugin.
 * - Redirects are followed manually, re-validated against the same URL
 *   policy on every hop, and capped.
 * - Request headers are validated (name/value format, count, length).
 * - The engine sets a default User-Agent; it never injects host
 *   credentials or environment data.
 */
import http from "node:http";
import https from "node:https";
import type { IncomingMessage } from "node:http";
import type { LookupAddress } from "node:dns";
import type { Duplex } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

import {
  DEFAULT_NETWORK_POLICY,
  DnsCache,
  checkDeclaredDomain,
  hostFromUrl,
  resolveAndCheckTarget,
  systemResolver,
} from "./network.js";
import type { AddressResolver, NetworkPolicy, PinnedAddress } from "./network.js";

export type HttpMethod = "GET" | "POST";

export interface HttpRequestOptions {
  /**
   * Absolute http(s) URL. Required for `request(options)`; ignored (and
   * rejected if present) by `get(url, options)` / `getJson(url, options)`,
   * which take the URL as their first argument.
   */
  url?: string;
  /** HTTP method. Only GET and POST are supported in Phase 4. */
  method?: HttpMethod;
  /** Request headers (string -> string). Validated by the engine. */
  headers?: Record<string, string>;
  /** Request body (string only). For JSON, pass JSON.stringify(value). */
  body?: string;
  /** Request timeout in milliseconds, clamped to the engine maximum. */
  timeoutMs?: number;
  /** Maximum response size in bytes, clamped to the engine maximum. */
  maxResponseBytes?: number;
  /** Maximum number of redirects to follow, clamped to the engine maximum. */
  maxRedirects?: number;
}

/** Normalized, JSON-serializable HTTP response handed back to the plugin. */
export interface HttpResponse {
  status: number;
  statusText: string;
  /** Response headers (multi-value headers are joined with ", "). */
  headers: Record<string, string>;
  /** Final URL after any redirects. */
  url: string;
  /** Response body, decoded as UTF-8, within the size limit. */
  body: string;
}

export const HTTP_ERROR_CODES = [
  "HTTP_INVALID_URL",
  "HTTP_UNSUPPORTED_SCHEME",
  "HTTP_FORBIDDEN_TARGET",
  "HTTP_DOMAIN_NOT_ALLOWED",
  "HTTP_TIMEOUT",
  "HTTP_ABORTED",
  "HTTP_NETWORK_ERROR",
  "HTTP_RESPONSE_TOO_LARGE",
  "HTTP_TOO_MANY_REDIRECTS",
  /** The plugin already has the maximum number of requests in flight. */
  "HTTP_TOO_MANY_REQUESTS",
  "HTTP_INVALID_REQUEST",
  "HTTP_INTERNAL_ERROR",
  "HTTP_INVALID_JSON",
] as const;

export type HttpErrorCode = (typeof HTTP_ERROR_CODES)[number];

/** Structured HTTP error. Serializable; safe to hand to a plugin. */
export interface HttpErrorObject {
  code: HttpErrorCode;
  message: string;
}

/** Host-side structured HTTP error (never thrown into QuickJS directly). */
export class HttpError extends Error {
  readonly code: HttpErrorCode;

  constructor(code: HttpErrorCode, message: string) {
    super(message);
    this.name = "HttpError";
    this.code = code;
  }
}

/**
 * Engine-level HTTP safety limits. Plugin-supplied values are clamped to
 * these; plugins can never raise them.
 */
export interface HttpLimits {
  /** Per-request timeout used when the plugin does not specify one (ms). */
  defaultTimeoutMs: number;
  /** Hard maximum per-request timeout (ms). */
  maxTimeoutMs: number;
  /** Max response size used when the plugin does not specify one (bytes). */
  defaultMaxResponseBytes: number;
  /** Hard maximum response size (bytes). */
  maxResponseBytesCap: number;
  /** Redirects followed when the plugin does not specify a limit. */
  defaultMaxRedirects: number;
  /** Hard maximum number of redirects. */
  maxRedirectsCap: number;
  /** Maximum URL length (characters). */
  maxUrlLength: number;
  /** Maximum number of request headers. */
  maxHeaders: number;
  /** Maximum header name length (characters). */
  maxHeaderNameLength: number;
  /** Maximum header value length (characters). */
  maxHeaderValueLength: number;
  /** Maximum request body size (bytes). */
  maxRequestBodyBytes: number;
}

export const DEFAULT_HTTP_LIMITS: HttpLimits = {
  defaultTimeoutMs: 10_000,
  maxTimeoutMs: 30_000,
  defaultMaxResponseBytes: 5 * 1024 * 1024, // 5 MiB
  maxResponseBytesCap: 10 * 1024 * 1024, // 10 MiB
  defaultMaxRedirects: 5,
  maxRedirectsCap: 10,
  maxUrlLength: 4096,
  maxHeaders: 64,
  maxHeaderNameLength: 64,
  maxHeaderValueLength: 8192,
  maxRequestBodyBytes: 1024 * 1024, // 1 MiB
};

/** Optional per-scope GET response cache + singleflight deduplication. */
export interface HttpCacheOptions {
  /** Enable GET response caching & singleflight dedup. Default false. */
  enabled?: boolean;
  /** Default TTL when response lacks `Cache-Control: max-age=...` (ms). Default 30_000. */
  defaultTtlMs?: number;
  /** Maximum cached entries across all scopes. Default 256. */
  maxEntries?: number;
}

export interface HttpClientOptions {
  /** Override individual engine limits (all optional). */
  limits?: Partial<HttpLimits>;
  /**
   * Engine network policy: which addresses plugins may reach. Defaults
   * to `DEFAULT_NETWORK_POLICY` (public internet only). Set
   * `allowPrivateNetwork: true` to permit loopback/private/link-local
   * targets — intended for local development and deterministic tests
   * that serve fixtures from a local server.
   */
  network?: Partial<NetworkPolicy>;
  /**
   * DNS resolver used to check hostnames against the network policy.
   * Injectable so tests stay offline and deterministic.
   */
  resolver?: AddressResolver;
  /**
   * TTL (ms) for the built-in DNS cache used when pinning validated IPs.
   * Default 60_000; set `0` to disable DNS caching.
   */
  dnsCacheTtlMs?: number;
  /**
   * Optional per-scope GET response cache + singleflight dedup.
   * Disabled by default so existing callers see every live request.
   */
  cache?: HttpCacheOptions;
}

interface EffectiveRequest {
  method: HttpMethod;
  headers: Record<string, string>;
  body: string | undefined;
  timeoutMs: number;
  maxResponseBytes: number;
  maxRedirects: number;
}

/**
 * Per-CALL request policy supplied by the caller (the runtime) on top of
 * the engine-wide limits/config.
 *
 * This is where a plugin's manifest-declared `domains` become an
 * enforced allowlist: when `allowedDomains` is non-empty, every hop of
 * the request must match one of the patterns or the request fails with
 * `HTTP_DOMAIN_NOT_ALLOWED` before any I/O (see src/network.ts for the
 * matching semantics). An empty list means "not restricted by this gate".
 *
 * A plugin never constructs this: it is derived host-side from the
 * validated manifest, so guest code cannot widen its own reach.
 */
export interface RequestPolicy {
  allowedDomains?: readonly string[];
  /** Optional isolation key (e.g. plugin ID) for GET response cache & singleflight. */
  cacheScope?: string;
  /** Optional host-side byte counter callback for execution tracing. */
  onBytes?: (bytes: number) => void;
}

/** Why the request's AbortController was fired (null = still running). */
interface AbortState {
  reason: "timeout" | "too-large" | "external" | null;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
// Capture Node's built-in fetch at module load so we detect when a caller/test
// monkey-patches `globalThis.fetch` (routing through it automatically while
// keeping production traffic on the IP-pinned node:http/https agents).
const NATIVE_FETCH = globalThis.fetch;
// RFC 7230 "token" characters (no space, no comma).
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
/** Sensitive headers stripped automatically on cross-origin redirects. */
const CROSS_ORIGIN_STRIP_HEADERS = new Set([
  "authorization",
  "cookie",
  "proxy-authorization",
]);
/** Request body headers stripped when a 301/302/303 redirect converts POST to GET. */
const BODY_HEADERS = new Set([
  "content-length",
  "content-type",
  "content-encoding",
]);

interface CachedHttpResponse {
  response: HttpResponse;
  expiresAt: number;
}

/**
 * Host-side HTTP client used by the sandboxed runtime.
 *
 * `request()` performs one bounded HTTP exchange (including any redirect
 * hops) and returns a normalized response. All failures are thrown as
 * HttpError with a stable `code`; no host stack traces or objects are
 * part of the error.
 *
 * Uses pooled `node:http` / `node:https` agents with connection-level IP
 * pinning whenever `resolveAndCheckTarget` returns a validated IP —
 * eliminating duplicate DNS lookups and closing DNS-rebinding TOCTOU.
 */
export class HttpClient {
  /** The effective engine limits (documented defaults + overrides). */
  readonly limits: HttpLimits;
  /** The effective engine network policy (which targets are reachable). */
  readonly network: NetworkPolicy;
  /** DNS resolver used for hostname policy checks (injectable). */
  private readonly resolver: AddressResolver;
  /** Bounded DNS TTL cache feeding IP-pinned sockets. */
  private readonly dnsCache: DnsCache;
  private readonly cacheEnabled: boolean;
  private readonly cacheDefaultTtlMs: number;
  private readonly cacheMaxEntries: number;
  private readonly responseCache = new Map<string, CachedHttpResponse>();
  private readonly inflightGets = new Map<string, Promise<HttpResponse>>();
  private readonly httpAgent: http.Agent;
  private readonly httpsAgent: https.Agent;

  constructor(options: HttpClientOptions = {}) {
    this.limits = { ...DEFAULT_HTTP_LIMITS, ...options.limits };
    this.network = { ...DEFAULT_NETWORK_POLICY, ...options.network };
    this.resolver = options.resolver ?? systemResolver;
    this.dnsCache = new DnsCache({ ttlMs: options.dnsCacheTtlMs });
    this.cacheEnabled = options.cache?.enabled === true;
    this.cacheDefaultTtlMs = Math.max(0, Math.floor(options.cache?.defaultTtlMs ?? 30_000));
    this.cacheMaxEntries = Math.max(1, Math.floor(options.cache?.maxEntries ?? 256));
    this.httpAgent = new http.Agent({ keepAlive: true, maxSockets: 64, maxFreeSockets: 16 });
    this.httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 64, maxFreeSockets: 16 });
  }

  /** Close idle keep-alive sockets and clear caches. */
  destroy(): void {
    this.httpAgent.destroy();
    this.httpsAgent.destroy();
    this.dnsCache.clear();
    this.responseCache.clear();
    this.inflightGets.clear();
  }

  /**
   * Perform an HTTP request.
   *
   * @param url Absolute http(s) URL.
   * @param options Controlled request options (all optional).
   * @param externalSignal Optional engine-side cancellation (e.g. the
   *   plugin's operation ending). Aborts map to HTTP_ABORTED.
   * @param policy Optional per-call policy derived from the plugin's
   *   manifest (declared-domain allowlist, cache scope, trace hook).
   */
  async request(
    url: string,
    options: HttpRequestOptions = {},
    externalSignal?: AbortSignal,
    policy?: RequestPolicy,
  ): Promise<HttpResponse> {
    const effective = this.resolveOptions(options);
    const startUrl = validateUrl(url, this.limits.maxUrlLength);

    // Optional scoped GET response cache + singleflight deduplication.
    const cacheKey =
      this.cacheEnabled && effective.method === "GET" && policy?.cacheScope
        ? `${policy.cacheScope}\0${startUrl.toString()}\0${JSON.stringify(effective.headers)}`
        : null;
    if (cacheKey !== null && !externalSignal?.aborted) {
      const now = Date.now();
      const cached = this.responseCache.get(cacheKey);
      if (cached && cached.expiresAt > now) {
        this.responseCache.delete(cacheKey);
        this.responseCache.set(cacheKey, cached);
        policy?.onBytes?.(Buffer.byteLength(cached.response.body, "utf8"));
        return cloneHttpResponse(cached.response);
      }
      if (cached) {
        this.responseCache.delete(cacheKey);
      }
      const existing = this.inflightGets.get(cacheKey);
      if (existing) {
        const shared = await existing;
        policy?.onBytes?.(Buffer.byteLength(shared.body, "utf8"));
        return cloneHttpResponse(shared);
      }
      const task = this.executeRequest(startUrl, effective, externalSignal, policy);
      this.inflightGets.set(cacheKey, task);
      try {
        const res = await task;
        if (res.status === 200 && isCacheableResponse(res.headers)) {
          const ttl = parseCacheTtlMs(res.headers["cache-control"], this.cacheDefaultTtlMs);
          if (ttl > 0) {
            if (this.responseCache.size >= this.cacheMaxEntries) {
              const oldest = this.responseCache.keys().next().value;
              if (oldest !== undefined) this.responseCache.delete(oldest);
            }
            this.responseCache.set(cacheKey, {
              response: cloneHttpResponse(res),
              expiresAt: Date.now() + ttl,
            });
          }
        }
        return res;
      } finally {
        this.inflightGets.delete(cacheKey);
      }
    }

    return this.executeRequest(startUrl, effective, externalSignal, policy);
  }

  private async executeRequest(
    startUrl: URL,
    effective: EffectiveRequest,
    externalSignal?: AbortSignal,
    policy?: RequestPolicy,
  ): Promise<HttpResponse> {
    const controller = new AbortController();
    const state: AbortState = { reason: null };

    const deadlineAt = Date.now() + effective.timeoutMs;
    const timer = setTimeout(() => {
      state.reason = "timeout";
      controller.abort();
    }, effective.timeoutMs);
    const onExternalAbort = () => {
      state.reason = "external";
      controller.abort();
    };
    if (externalSignal) {
      if (externalSignal.aborted) {
        onExternalAbort();
      } else {
        externalSignal.addEventListener("abort", onExternalAbort, {
          once: true,
        });
      }
    }

    let method: HttpMethod = effective.method;
    let body: string | undefined = effective.body;
    let headers: Record<string, string> = effective.headers;
    let currentUrl: URL = startUrl;
    let redirects = 0;

    try {
      for (;;) {
        const remaining = deadlineAt - Date.now();
        if (remaining <= 0) {
          throw new HttpError(
            "HTTP_TIMEOUT",
            `HTTP request timed out after ${effective.timeoutMs} ms`,
          );
        }

        // Declared-domain gate: checked BEFORE DNS/any I/O, and re-checked on
        // every hop so a redirect cannot leave the declared surface.
        const allowedDomains = policy?.allowedDomains ?? [];
        if (allowedDomains.length > 0) {
          const domainDecision = checkDeclaredDomain(currentUrl, allowedDomains);
          if (!domainDecision.allowed) {
            throw new HttpError(domainDecision.code, domainDecision.message);
          }
        }

        // Network policy gate + DNS TTL cache + IP pinning.
        const cachedResolver: AddressResolver = (hostname) =>
          this.dnsCache.resolve(hostname, this.resolver);
        const decision = await resolveAndCheckTarget(
          currentUrl,
          this.network,
          cachedResolver,
        );
        if (!decision.allowed) {
          throw new HttpError(decision.code, decision.message);
        }

        // Use native IP-pinned node:http/https sockets in production (eliminates
        // duplicate DNS lookup + closes DNS-rebinding TOCTOU). When a test or
        // host has overridden globalThis.fetch, honor that transport while
        // keeping every engine policy gate identical.
        if (globalThis.fetch !== NATIVE_FETCH) {
          let fetchRes: Response;
          try {
            fetchRes = await fetch(currentUrl, {
              method,
              headers,
              body: method === "POST" ? body : undefined,
              redirect: "manual",
              signal: controller.signal,
            });
          } catch (error) {
            throw this.mapFetchError(error, effective.timeoutMs, state.reason);
          }
          if (REDIRECT_STATUSES.has(fetchRes.status)) {
            const location = fetchRes.headers.get("location");
            const redirHeaders = collectFetchHeaders(fetchRes.headers);
            await discardFetchBody(fetchRes);
            if (location === null) {
              return {
                status: fetchRes.status,
                statusText: fetchRes.statusText,
                headers: redirHeaders,
                url: currentUrl.toString(),
                body: "",
              };
            }
            redirects += 1;
            if (redirects > effective.maxRedirects) {
              throw new HttpError(
                "HTTP_TOO_MANY_REDIRECTS",
                `HTTP request exceeded the maximum of ${effective.maxRedirects} redirects`,
              );
            }
            if (fetchRes.status === 301 || fetchRes.status === 302 || fetchRes.status === 303) {
              if (method === "POST") {
                headers = stripBodyHeaders(headers);
              }
              method = "GET";
              body = undefined;
            }
            let nextRaw: string;
            try {
              nextRaw = new URL(location, currentUrl).toString();
            } catch {
              throw new HttpError(
                "HTTP_INVALID_URL",
                `Redirect Location is not a valid URL: '${truncate(location)}'`,
              );
            }
            const nextUrl = validateUrl(nextRaw, this.limits.maxUrlLength);
            if (nextUrl.origin !== currentUrl.origin) {
              headers = stripSensitiveHeaders(headers);
            }
            currentUrl = nextUrl;
            continue;
          }
          const fetchOut = await readBoundedFetchResponse(
            fetchRes,
            currentUrl,
            effective,
            controller,
            state,
          );
          policy?.onBytes?.(Buffer.byteLength(fetchOut.body, "utf8"));
          return fetchOut;
        }

        let res: IncomingMessage;
        try {
          res = await this.sendNodeRequest(
            currentUrl,
            method,
            headers,
            body,
            controller.signal,
            decision.pinned,
          );
        } catch (error) {
          throw this.mapFetchError(error, effective.timeoutMs, state.reason);
        }

        const status = res.statusCode ?? 0;
        const statusText = res.statusMessage ?? "";
        const responseHeaders = collectNodeHeaders(res.headers);

        if (REDIRECT_STATUSES.has(status)) {
          const location = responseHeaders.location;
          res.resume();
          if (location === undefined) {
            return {
              status,
              statusText,
              headers: responseHeaders,
              url: currentUrl.toString(),
              body: "",
            };
          }
          redirects += 1;
          if (redirects > effective.maxRedirects) {
            throw new HttpError(
              "HTTP_TOO_MANY_REDIRECTS",
              `HTTP request exceeded the maximum of ${effective.maxRedirects} redirects`,
            );
          }
          if (status === 301 || status === 302 || status === 303) {
            if (method === "POST") {
              headers = stripBodyHeaders(headers);
            }
            method = "GET";
            body = undefined;
          }
          let nextRaw: string;
          try {
            nextRaw = new URL(location, currentUrl).toString();
          } catch {
            throw new HttpError(
              "HTTP_INVALID_URL",
              `Redirect Location is not a valid URL: '${truncate(location)}'`,
            );
          }
          const nextUrl = validateUrl(nextRaw, this.limits.maxUrlLength);
          if (nextUrl.origin !== currentUrl.origin) {
            headers = stripSensitiveHeaders(headers);
          }
          currentUrl = nextUrl;
          continue;
        }

        const out = await readBoundedNodeResponse(
          res,
          status,
          statusText,
          responseHeaders,
          currentUrl,
          effective,
          controller,
          state,
        );
        policy?.onBytes?.(Buffer.byteLength(out.body, "utf8"));
        return out;
      }
    } finally {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
    }
  }

  private sendNodeRequest(
    url: URL,
    method: HttpMethod,
    headers: Record<string, string>,
    body: string | undefined,
    signal: AbortSignal,
    pinned?: PinnedAddress,
  ): Promise<IncomingMessage> {
    return new Promise<IncomingMessage>((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason ?? new Error("aborted"));
        return;
      }
      const isHttps = url.protocol === "https:";
      const reqHeaders: Record<string, string> = { ...headers };
      if (!hasHeaderCaseInsensitive(reqHeaders, "accept-encoding")) {
        reqHeaders["accept-encoding"] = "gzip, deflate, br";
      }
      const bodyBuf =
        method === "POST" && body !== undefined
          ? Buffer.from(body, "utf8")
          : undefined;
      if (bodyBuf !== undefined && !hasHeaderCaseInsensitive(reqHeaders, "content-length")) {
        reqHeaders["content-length"] = String(bodyBuf.byteLength);
      }

      const transport = isHttps ? https : http;
      const reqOptions: https.RequestOptions = {
        protocol: url.protocol,
        hostname: hostFromUrl(url),
        port: url.port || (isHttps ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method,
        headers: reqHeaders,
        agent: isHttps ? this.httpsAgent : this.httpAgent,
        signal,
      };
      if (isHttps) {
        reqOptions.servername = hostFromUrl(url);
      }
      if (pinned !== undefined) {
        reqOptions.lookup = makePinnedLookup(pinned);
      }

      const req = transport.request(reqOptions, resolve);
      req.once("error", reject);
      if (bodyBuf !== undefined) {
        req.end(bodyBuf);
      } else {
        req.end();
      }
    });
  }

  // ------------------------------------------------------------------

  private resolveOptions(options: HttpRequestOptions): EffectiveRequest {
    const { limits } = this;

    const method = options.method ?? "GET";
    if (method !== "GET" && method !== "POST") {
      throw new HttpError(
        "HTTP_INVALID_REQUEST",
        `Unsupported HTTP method '${String(method)}'; only GET and POST are supported`,
      );
    }

    let headers: Record<string, string> = {};
    if (options.headers !== undefined) {
      if (typeof options.headers !== "object" || options.headers === null || Array.isArray(options.headers)) {
        throw new HttpError("HTTP_INVALID_REQUEST", "Request headers must be an object of string values");
      }
      headers = validateHeaders(options.headers, limits);
    }
    // Engine-controlled default; a plugin-provided user-agent (any case) wins.
    const hasUserAgent = Object.keys(headers).some((k) => k.toLowerCase() === "user-agent");
    if (!hasUserAgent) {
      headers = { ...headers, "user-agent": "StreamPluginEngine/0.5.0 (plugin-http)" };
    }

    let body: string | undefined;
    if (options.body !== undefined) {
      if (typeof options.body !== "string") {
        throw new HttpError(
          "HTTP_INVALID_REQUEST",
          "Request body must be a string (use JSON.stringify for JSON payloads)",
        );
      }
      if (Buffer.byteLength(options.body, "utf8") > limits.maxRequestBodyBytes) {
        throw new HttpError(
          "HTTP_INVALID_REQUEST",
          `Request body exceeds the maximum of ${limits.maxRequestBodyBytes} bytes`,
        );
      }
      body = options.body;
    }

    return {
      method,
      headers,
      body,
      timeoutMs: clampPositive(options.timeoutMs, limits.defaultTimeoutMs, limits.maxTimeoutMs, "timeoutMs"),
      maxResponseBytes: clampPositive(
        options.maxResponseBytes,
        limits.defaultMaxResponseBytes,
        limits.maxResponseBytesCap,
        "maxResponseBytes",
      ),
      maxRedirects: clampNonNegative(options.maxRedirects, limits.defaultMaxRedirects, limits.maxRedirectsCap, "maxRedirects"),
    };
  }

  private mapFetchError(
    error: unknown,
    timeoutMs: number,
    abortReason: "timeout" | "too-large" | "external" | null,
  ): HttpError {
    if (abortReason === "timeout") {
      return new HttpError("HTTP_TIMEOUT", `HTTP request timed out after ${timeoutMs} ms`);
    }
    if (abortReason === "external") {
      return new HttpError("HTTP_ABORTED", "HTTP request was aborted by the engine");
    }
    // fetch wraps network failures in TypeError("fetch failed"); the
    // useful detail (if any) is on `cause`. We surface only a short,
    // non-sensitive code (e.g. ECONNREFUSED) — never host paths/stacks.
    const cause = (error as { code?: unknown; cause?: { code?: unknown } } | null);
    const directCode = cause && typeof cause.code === "string" ? cause.code : undefined;
    const nestedCode =
      cause?.cause && typeof cause.cause.code === "string" ? cause.cause.code : undefined;
    const code = directCode ?? nestedCode;
    return new HttpError(
      "HTTP_NETWORK_ERROR",
      code ? `Network request failed (${code})` : "Network request failed",
    );
  }
}

function makePinnedLookup(pinned: PinnedAddress): http.RequestOptions["lookup"] {
  return ((
    _hostname: string,
    options: { all?: boolean } | number | ((err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void),
    callback?: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void,
  ) => {
    const cb = typeof options === "function" ? options : callback;
    if (!cb) return;
    if (typeof options === "object" && options !== null && options.all) {
      cb(null, [{ address: pinned.address, family: pinned.family }]);
    } else {
      cb(null, pinned.address, pinned.family);
    }
  }) as http.RequestOptions["lookup"];
}

function hasHeaderCaseInsensitive(headers: Record<string, string>, lowerName: string): boolean {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lowerName) return true;
  }
  return false;
}

function stripSensitiveHeaders(headers: Record<string, string>): Record<string, string> {
  return stripHeaders(headers, CROSS_ORIGIN_STRIP_HEADERS);
}

function stripBodyHeaders(headers: Record<string, string>): Record<string, string> {
  return stripHeaders(headers, BODY_HEADERS);
}

function stripHeaders(
  headers: Record<string, string>,
  names: ReadonlySet<string>,
): Record<string, string> {
  let changed = false;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (names.has(k.toLowerCase())) {
      changed = true;
      continue;
    }
    out[k] = v;
  }
  return changed ? out : headers;
}

function isCacheableResponse(headers: Record<string, string>): boolean {
  if (Object.hasOwn(headers, "set-cookie")) return false;
  const vary = headers.vary;
  if (vary !== undefined && vary.split(",").some((v) => v.trim() === "*")) {
    return false;
  }
  return true;
}

function cloneHttpResponse(res: HttpResponse): HttpResponse {
  return {
    status: res.status,
    statusText: res.statusText,
    headers: { ...res.headers },
    url: res.url,
    body: res.body,
  };
}

function parseCacheTtlMs(cacheControl: string | undefined, defaultTtlMs: number): number {
  if (!cacheControl) return defaultTtlMs;
  const lower = cacheControl.toLowerCase();
  if (lower.includes("no-store") || lower.includes("private")) return 0;
  const match = /(?:^|,)\s*max-age\s*=\s*(\d+)/.exec(lower);
  if (match?.[1] !== undefined) {
    const seconds = Number(match[1]);
    return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
  }
  return lower.includes("no-cache") ? 0 : defaultTtlMs;
}

function validateUrl(raw: unknown, maxUrlLength: number): URL {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new HttpError("HTTP_INVALID_URL", "URL must be a non-empty string");
  }
  if (raw.length > maxUrlLength) {
    throw new HttpError("HTTP_INVALID_URL", `URL exceeds the maximum of ${maxUrlLength} characters`);
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new HttpError("HTTP_INVALID_URL", `Invalid or relative URL: '${truncate(raw)}'`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new HttpError(
      "HTTP_UNSUPPORTED_SCHEME",
      `Unsupported URL scheme '${parsed.protocol}'; only http: and https: are allowed`,
    );
  }
  return parsed;
}

function validateHeaders(
  headers: Record<string, string>,
  limits: HttpLimits,
): Record<string, string> {
  const result: Record<string, string> = {};
  const seenLower = new Set<string>();
  let count = 0;
  for (const [name, value] of Object.entries(headers)) {
    count += 1;
    if (count > limits.maxHeaders) {
      throw new HttpError(
        "HTTP_INVALID_REQUEST",
        `Too many request headers (maximum ${limits.maxHeaders})`,
      );
    }
    if (name.length === 0 || name.length > limits.maxHeaderNameLength || !HEADER_NAME_RE.test(name)) {
      throw new HttpError(
        "HTTP_INVALID_REQUEST",
        `Invalid header name '${truncate(name)}'`,
      );
    }
    // Reject rather than silently drop: `result["__proto__"] = value` on a
    // plain object goes through the prototype setter and would not create
    // the intended own property.
    if (name === "__proto__") {
      throw new HttpError(
        "HTTP_INVALID_REQUEST",
        "Header name '__proto__' is not allowed",
      );
    }
    if (typeof value !== "string") {
      throw new HttpError("HTTP_INVALID_REQUEST", `Header '${name}' must have a string value`);
    }
    if (value.length > limits.maxHeaderValueLength) {
      throw new HttpError(
        "HTTP_INVALID_REQUEST",
        `Header '${name}' exceeds the maximum of ${limits.maxHeaderValueLength} characters`,
      );
    }
    if (value.includes("\r") || value.includes("\n") || value.includes("\0")) {
      throw new HttpError("HTTP_INVALID_REQUEST", `Header '${name}' contains illegal characters`);
    }
    // First occurrence wins for duplicate (case-insensitive) names.
    const lower = name.toLowerCase();
    if (!seenLower.has(lower)) {
      seenLower.add(lower);
      result[name] = value;
    }
  }
  return result;
}

function clampPositive(
  value: number | undefined,
  fallback: number,
  cap: number,
  field: string,
): number {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new HttpError("HTTP_INVALID_REQUEST", `Option '${field}' must be a positive number`);
  }
  return Math.min(Math.floor(value), cap);
}

function clampNonNegative(
  value: number | undefined,
  fallback: number,
  cap: number,
  field: string,
): number {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new HttpError("HTTP_INVALID_REQUEST", `Option '${field}' must be a non-negative number`);
  }
  return Math.min(Math.floor(value), cap);
}

function collectNodeHeaders(headers: http.IncomingHttpHeaders): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, raw] of Object.entries(headers)) {
    if (key === "__proto__" || raw === undefined) continue;
    const value = Array.isArray(raw) ? raw.join(", ") : raw;
    result[key] = Object.hasOwn(result, key) ? `${result[key]}, ${value}` : value;
  }
  return result;
}

async function readBoundedNodeResponse(
  res: IncomingMessage,
  status: number,
  statusText: string,
  headers: Record<string, string>,
  finalUrl: URL,
  effective: EffectiveRequest,
  controller: AbortController,
  state: AbortState,
): Promise<HttpResponse> {
  const maxResponseBytes = effective.maxResponseBytes;

  // Fast path: declared Content-Length above the limit fails immediately.
  const declared = Number(headers["content-length"]);
  if (Number.isFinite(declared) && declared > maxResponseBytes) {
    res.destroy();
    throw new HttpError(
      "HTTP_RESPONSE_TOO_LARGE",
      `HTTP response exceeds the maximum of ${maxResponseBytes} bytes`,
    );
  }

  const encoding = (headers["content-encoding"] ?? "").split(",")[0]?.trim().toLowerCase();
  let stream: Duplex | IncomingMessage = res;
  let decompressor: Duplex | null = null;
  if (encoding === "gzip" || encoding === "x-gzip") {
    decompressor = createGunzip();
  } else if (encoding === "deflate") {
    decompressor = createInflate();
  } else if (encoding === "br") {
    decompressor = createBrotliDecompress();
  }
  if (decompressor !== null) {
    res.on("error", (err) => decompressor?.destroy(err));
    stream = res.pipe(decompressor);
  }

  const chunks: Buffer[] = [];
  let total = 0;
  let overflow = false;
  let readError: unknown = null;

  const onAbort = () => {
    decompressor?.destroy();
    res.destroy();
  };
  if (controller.signal.aborted) {
    onAbort();
  } else {
    controller.signal.addEventListener("abort", onAbort, { once: true });
  }

  try {
    for await (const chunk of stream) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      total += buf.byteLength;
      if (total > maxResponseBytes) {
        overflow = true;
        state.reason = "too-large";
        controller.abort();
        decompressor?.destroy();
        res.destroy();
        break;
      }
      chunks.push(buf);
    }
  } catch (error) {
    readError = error;
  } finally {
    controller.signal.removeEventListener("abort", onAbort);
  }

  if (overflow || state.reason === "too-large") {
    throw new HttpError(
      "HTTP_RESPONSE_TOO_LARGE",
      `HTTP response exceeds the maximum of ${maxResponseBytes} bytes`,
    );
  }
  if (state.reason === "timeout") {
    throw new HttpError("HTTP_TIMEOUT", `HTTP request timed out after ${effective.timeoutMs} ms`);
  }
  if (state.reason === "external") {
    throw new HttpError("HTTP_ABORTED", "HTTP request was aborted by the engine");
  }
  if (readError !== null) {
    const errObj = readError as { code?: unknown; cause?: { code?: unknown } } | null;
    const code =
      (errObj && typeof errObj.code === "string" ? errObj.code : undefined) ??
      (errObj?.cause && typeof errObj.cause.code === "string" ? errObj.cause.code : undefined);
    throw new HttpError(
      "HTTP_NETWORK_ERROR",
      code
        ? `Network request failed while reading the response (${code})`
        : "Network request failed while reading the response",
    );
  }

  return {
    status,
    statusText,
    headers,
    url: finalUrl.toString(),
    body: Buffer.concat(chunks, total).toString("utf8"),
  };
}

function collectFetchHeaders(headers: Headers): Record<string, string> {
  const result: Record<string, string> = {};
  headers.forEach((value, key) => {
    if (key === "__proto__") return;
    result[key] = Object.hasOwn(result, key) ? `${result[key]}, ${value}` : value;
  });
  return result;
}

async function discardFetchBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Already closed/aborted.
  }
}

async function readBoundedFetchResponse(
  response: Response,
  finalUrl: URL,
  effective: EffectiveRequest,
  controller: AbortController,
  state: AbortState,
): Promise<HttpResponse> {
  const maxResponseBytes = effective.maxResponseBytes;
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxResponseBytes) {
    await discardFetchBody(response);
    throw new HttpError(
      "HTTP_RESPONSE_TOO_LARGE",
      `HTTP response exceeds the maximum of ${maxResponseBytes} bytes`,
    );
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  let overflow = false;
  let readError: unknown = null;
  if (response.body !== null) {
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxResponseBytes) {
          overflow = true;
          state.reason = "too-large";
          controller.abort();
          break;
        }
        chunks.push(value);
      }
    } catch (error) {
      readError = error;
    }
  }
  if (overflow || state.reason === "too-large") {
    throw new HttpError(
      "HTTP_RESPONSE_TOO_LARGE",
      `HTTP response exceeds the maximum of ${maxResponseBytes} bytes`,
    );
  }
  if (state.reason === "timeout") {
    throw new HttpError("HTTP_TIMEOUT", `HTTP request timed out after ${effective.timeoutMs} ms`);
  }
  if (state.reason === "external") {
    throw new HttpError("HTTP_ABORTED", "HTTP request was aborted by the engine");
  }
  if (readError !== null) {
    const cause = (readError as { cause?: { code?: unknown } } | null)?.cause;
    const code = cause && typeof cause.code === "string" ? cause.code : undefined;
    throw new HttpError(
      "HTTP_NETWORK_ERROR",
      code
        ? `Network request failed while reading the response (${code})`
        : "Network request failed while reading the response",
    );
  }
  return {
    status: response.status,
    statusText: response.statusText,
    headers: collectFetchHeaders(response.headers),
    url: finalUrl.toString(),
    body: Buffer.concat(chunks, total).toString("utf8"),
  };
}

function truncate(value: string, max = 120): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}
