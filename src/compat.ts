/**
 * Multi-ecosystem compatibility adapters (host-side, zero I/O, zero deps).
 *
 * Lets a single host app built on StreamPluginEngine consume native
 * plugins alongside:
 *   - Stremio add-on manifests, catalogs (`metas[]`), and `streams[]`
 *   - Vega provider `streams[]` and `settings` definitions
 *   - Nuvio `streams[]` outputs
 *
 * Every adapter feeds untrusted external output straight through
 * `normalizeSourceResults()` / `validateManifest()`, so SSRF domain
 * locks, playback-header denylists, URL scheme checks, and metadata
 * bounds apply identically across ecosystems.
 */
import { validateManifest } from "./manifest.js";
import { normalizeSourceResults } from "./results.js";
import type {
  SourceResultFormat,
  SourceResultType,
  SourceResultValidationResult,
} from "./results.js";
import type { ManifestValidationResult, PluginSetting } from "./types.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isHttpUrlString(value: unknown): value is string {
  return typeof value === "string" && /^https?:\/\//i.test(value.trim());
}

function slugId(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/^[.-]+|[.-]+$/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 80) : "external.addon";
}

function inferFormat(url: string, explicit?: string): SourceResultFormat | undefined {
  const hint = (explicit ?? "").trim().toLowerCase();
  if (
    hint === "mp4" ||
    hint === "m3u8" ||
    hint === "mpd" ||
    hint === "mkv" ||
    hint === "webm" ||
    hint === "ts" ||
    hint === "hls" ||
    hint === "dash"
  ) {
    if (hint === "hls") return "m3u8";
    if (hint === "dash") return "mpd";
    return hint;
  }
  const clean = url.split("?")[0]?.split("#")[0]?.toLowerCase() ?? "";
  if (clean.endsWith(".m3u8")) return "m3u8";
  if (clean.endsWith(".mpd")) return "mpd";
  if (clean.endsWith(".mp4")) return "mp4";
  if (clean.endsWith(".mkv")) return "mkv";
  if (clean.endsWith(".webm")) return "webm";
  if (clean.endsWith(".ts")) return "ts";
  return undefined;
}

function extractQuality(text?: string): string | undefined {
  if (!text) return undefined;
  const match = /\b(4k|2160p|1440p|1080p|720p|480p|360p|uhd|fhd|hd)\b/i.exec(text);
  return match?.[1];
}

function safeSubtitles(raw: unknown): Array<Record<string, unknown>> | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: Array<Record<string, unknown>> = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.url !== "string") continue;
    const entry: Record<string, unknown> = { url: item.url };
    if (typeof item.lang === "string") entry.language = item.lang;
    else if (typeof item.language === "string") entry.language = item.language;
    if (typeof item.name === "string") entry.name = item.name;
    if (typeof item.format === "string") entry.format = item.format;
    if (isRecord(item.headers)) entry.headers = item.headers;
    out.push(entry);
  }
  return out.length > 0 ? out : undefined;
}

// ---------------------------------------------------------------------------
// Stremio add-on adapters
// ---------------------------------------------------------------------------

/** Returns true when `input` looks like a Stremio add-on manifest object. */
export function isStremioManifest(input: unknown): boolean {
  if (!isRecord(input)) return false;
  return (
    typeof input.id === "string" &&
    typeof input.version === "string" &&
    typeof input.name === "string" &&
    Array.isArray(input.resources) &&
    Array.isArray(input.types)
  );
}

/**
 * Convert a Stremio add-on manifest into a validated StreamPluginEngine
 * `PluginManifest`, pinning `domains` to the add-on's base URL host so
 * runtime requests stay strictly inside that add-on origin.
 */
export function adaptStremioManifest(
  raw: unknown,
  addOnBaseUrl: string,
): ManifestValidationResult {
  if (!isStremioManifest(raw)) {
    return {
      ok: false,
      errors: ["Stremio manifest: missing required id, name, version, resources, or types"],
    };
  }
  let host: string;
  try {
    const parsed = new URL(addOnBaseUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { ok: false, errors: ["Stremio add-on baseUrl must be http(s)"] };
    }
    host = parsed.hostname;
  } catch {
    return { ok: false, errors: ["Stremio add-on baseUrl is not a valid URL"] };
  }
  const input = raw as Record<string, unknown>;
  const versionRaw = String(input.version);
  const semver = /^\d+\.\d+\.\d+/.test(versionRaw) ? versionRaw : "1.0.0";
  const candidate: Record<string, unknown> = {
    id: `stremio.${slugId(String(input.id))}`,
    name: String(input.name),
    version: semver,
    entry: "plugin.js",
    apiVersion: 2,
    domains: [host],
  };
  if (typeof input.description === "string") {
    candidate.description = input.description;
  }
  return validateManifest(candidate);
}

/**
 * Convert a Stremio `/stream/...` response (`{ streams: [...] }`) into
 * trusted, normalized `SourceResult[]`.
 */
export function stremioStreamsToSourceResults(
  raw: unknown,
  defaults: { source?: string; idPrefix?: string } = {},
): SourceResultValidationResult {
  const list = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw.streams)
      ? raw.streams
      : null;
  if (list === null) {
    return {
      ok: false,
      error: {
        code: "RESULT_INVALID_INPUT",
        message: "Expected a Stremio streams array or { streams: [...] } object",
      },
    };
  }

  const prefix = defaults.idPrefix ?? "stremio";
  const mapped: Array<Record<string, unknown>> = [];
  for (let i = 0; i < list.length; i += 1) {
    const s = list[i];
    if (!isRecord(s) || !isHttpUrlString(s.url)) continue;
    const label =
      typeof s.title === "string"
        ? s.title
        : typeof s.description === "string"
          ? s.description
          : typeof s.name === "string"
            ? s.name
            : `Stream ${i + 1}`;
    const nameStr = typeof s.name === "string" ? s.name : undefined;
    const hints = isRecord(s.behaviorHints) ? s.behaviorHints : undefined;
    const proxyHeaders =
      hints && isRecord(hints.proxyHeaders) && isRecord(hints.proxyHeaders.request)
        ? hints.proxyHeaders.request
        : undefined;
    const item: Record<string, unknown> = {
      id: `${prefix}-${i}`,
      title: label.split("\n")[0]?.trim() || `Stream ${i + 1}`,
      type: "source" as SourceResultType,
      url: s.url,
    };
    const source = defaults.source ?? nameStr;
    if (source) item.source = source;
    const quality = extractQuality(`${nameStr ?? ""} ${label}`);
    if (quality) item.quality = quality;
    const format = inferFormat(s.url);
    if (format) item.format = format;
    if (proxyHeaders) item.headers = proxyHeaders;
    const subs = safeSubtitles(s.subtitles);
    if (subs) item.subtitles = subs;
    if (hints && typeof hints.videoSize === "number" && Number.isFinite(hints.videoSize) && hints.videoSize >= 0) {
      item.sizeBytes = Math.floor(hints.videoSize);
    }
    mapped.push(item);
  }
  return normalizeSourceResults(mapped);
}

/**
 * Convert Stremio catalog/meta responses (`{ metas: [...] }` or `{ meta }`)
 * into trusted `SourceResult[]`.
 */
export function stremioMetasToSourceResults(
  raw: unknown,
  addOnBaseUrl: string,
): SourceResultValidationResult {
  const list = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw.metas)
      ? raw.metas
      : isRecord(raw) && isRecord(raw.meta)
        ? [raw.meta]
        : null;
  if (list === null) {
    return {
      ok: false,
      error: {
        code: "RESULT_INVALID_INPUT",
        message: "Expected a Stremio metas array, { metas }, or { meta } object",
      },
    };
  }
  const base = addOnBaseUrl.endsWith("/") ? addOnBaseUrl : `${addOnBaseUrl}/`;
  const mapped: Array<Record<string, unknown>> = [];
  for (const m of list) {
    if (!isRecord(m) || typeof m.id !== "string" || typeof m.name !== "string") continue;
    const rawType = typeof m.type === "string" ? m.type : "movie";
    const type: SourceResultType =
      rawType === "series" ? "series" : rawType === "movie" ? "movie" : "search";
    const item: Record<string, unknown> = {
      id: m.id,
      title: m.name,
      type,
      url: `${base}meta/${encodeURIComponent(rawType)}/${encodeURIComponent(m.id)}.json`,
    };
    if (typeof m.poster === "string") item.thumbnail = m.poster;
    const meta: Record<string, string | number | boolean> = {};
    if (typeof m.releaseInfo === "string") meta.releaseInfo = m.releaseInfo.slice(0, 100);
    if (typeof m.imdbRating === "string" || typeof m.imdbRating === "number") {
      const n = Number(m.imdbRating);
      if (Number.isFinite(n)) meta.rating = n;
    }
    if (Object.keys(meta).length > 0) item.metadata = meta;
    mapped.push(item);
  }
  return normalizeSourceResults(mapped);
}

// ---------------------------------------------------------------------------
// Vega provider adapters
// ---------------------------------------------------------------------------

/**
 * Normalize Vega `getStream()` output (`{ server, link, type, quality, headers, subtitles }[]`)
 * through `normalizeSourceResults()`.
 */
export function adaptVegaStreams(
  raw: unknown,
  defaults: { source?: string; idPrefix?: string } = {},
): SourceResultValidationResult {
  if (!Array.isArray(raw)) {
    return {
      ok: false,
      error: {
        code: "RESULT_INVALID_INPUT",
        message: "Expected a Vega streams array",
      },
    };
  }
  const prefix = defaults.idPrefix ?? "vega";
  const mapped: Array<Record<string, unknown>> = [];
  for (let i = 0; i < raw.length; i += 1) {
    const s = raw[i];
    if (!isRecord(s) || !isHttpUrlString(s.link)) continue;
    const server = typeof s.server === "string" ? s.server : `Server ${i + 1}`;
    const item: Record<string, unknown> = {
      id: `${prefix}-${i}`,
      title: server,
      type: "source" as SourceResultType,
      url: s.link,
    };
    if (defaults.source ?? server) item.source = defaults.source ?? server;
    if (typeof s.quality === "string") item.quality = s.quality;
    const format = inferFormat(s.link, typeof s.type === "string" ? s.type : undefined);
    if (format) item.format = format;
    if (isRecord(s.headers)) item.headers = s.headers;
    const subs = safeSubtitles(s.subtitles);
    if (subs) item.subtitles = subs;
    mapped.push(item);
  }
  return normalizeSourceResults(mapped);
}

/**
 * Convert Vega `settings.ts`-style descriptors into `PluginSetting[]`
 * (filtering invalid entries cleanly without throwing).
 */
export function adaptVegaSettings(raw: unknown): PluginSetting[] {
  if (!Array.isArray(raw)) return [];
  const out: PluginSetting[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.key !== "string") continue;
    const rawType = typeof item.type === "string" ? item.type.toLowerCase() : "string";
    const type: PluginSetting["type"] =
      rawType === "toggle" || rawType === "switch" || rawType === "boolean"
        ? "boolean"
        : rawType === "number" || rawType === "slider"
          ? "number"
          : rawType === "select" || rawType === "dropdown"
            ? "select"
            : rawType === "mirror"
              ? "mirror"
              : "string";
    const setting: PluginSetting = { key: item.key, type };
    if (typeof item.label === "string") setting.label = item.label;
    else if (typeof item.title === "string") setting.label = item.title;
    if (typeof item.description === "string") setting.description = item.description;
    if (typeof item.group === "string") setting.group = item.group;
    if (typeof item.placeholder === "string") setting.placeholder = item.placeholder;
    if (
      typeof item.default === "string" ||
      typeof item.default === "number" ||
      typeof item.default === "boolean"
    ) {
      setting.default = item.default;
    } else if (
      typeof item.defaultValue === "string" ||
      typeof item.defaultValue === "number" ||
      typeof item.defaultValue === "boolean"
    ) {
      setting.default = item.defaultValue;
    }
    if (type === "select" && Array.isArray(item.options)) {
      const opts = item.options
        .map((o) =>
          typeof o === "string"
            ? o
            : isRecord(o) && typeof o.value === "string"
              ? o.value
              : null,
        )
        .filter((o): o is string => o !== null && o.length > 0);
      if (opts.length >= 2) setting.options = opts.slice(0, 16);
    }
    if (type === "number") {
      if (typeof item.min === "number" && Number.isFinite(item.min)) setting.min = item.min;
      if (typeof item.max === "number" && Number.isFinite(item.max)) setting.max = item.max;
      if (typeof item.step === "number" && Number.isFinite(item.step) && item.step > 0) {
        setting.step = item.step;
      }
    }
    out.push(setting);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Nuvio stream adapter
// ---------------------------------------------------------------------------

/**
 * Normalize Nuvio `getStreams()` output into trusted `SourceResult[]`.
 */
export function adaptNuvioStreams(
  raw: unknown,
  defaults: { source?: string; idPrefix?: string } = {},
): SourceResultValidationResult {
  if (!Array.isArray(raw)) {
    return {
      ok: false,
      error: {
        code: "RESULT_INVALID_INPUT",
        message: "Expected a Nuvio streams array",
      },
    };
  }
  const prefix = defaults.idPrefix ?? "nuvio";
  const mapped: Array<Record<string, unknown>> = [];
  for (let i = 0; i < raw.length; i += 1) {
    const s = raw[i];
    if (!isRecord(s) || !isHttpUrlString(s.url)) continue;
    const title =
      typeof s.title === "string"
        ? s.title
        : typeof s.name === "string"
          ? s.name
          : `Stream ${i + 1}`;
    const item: Record<string, unknown> = {
      id: `${prefix}-${i}`,
      title,
      type: "source" as SourceResultType,
      url: s.url,
    };
    const src =
      defaults.source ?? (typeof s.name === "string" ? s.name : undefined);
    if (src) item.source = src;
    const q =
      typeof s.quality === "string"
        ? s.quality
        : extractQuality(`${typeof s.name === "string" ? s.name : ""} ${title}`);
    if (q) item.quality = q;
    const format = inferFormat(s.url, typeof s.format === "string" ? s.format : undefined);
    if (format) item.format = format;
    if (isRecord(s.headers)) item.headers = s.headers;
    const subs = safeSubtitles(s.subtitles);
    if (subs) item.subtitles = subs;
    if (typeof s.isLive === "boolean") item.isLive = s.isLive;
    if (typeof s.isDownload === "boolean") item.isDownload = s.isDownload;
    if (typeof s.bitrate === "number" && Number.isFinite(s.bitrate)) {
      item.bitrate = s.bitrate;
    }
    if (typeof s.codec === "string") item.codec = s.codec;
    mapped.push(item);
  }
  return normalizeSourceResults(mapped);
}
