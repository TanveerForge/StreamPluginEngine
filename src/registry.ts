/**
 * Plugin registry — distribution, the way every provider ecosystem does
 * it: a single URL the user adds, which yields a list of installable
 * plugins. Ours adds the piece the others leave out: **integrity**.
 *
 * How this compares (same job, different guarantees):
 *
 * | | catalog | install | integrity check |
 * | --- | --- | --- | --- |
 * | typical provider repos | JSON list of files | fetch + write | none — whatever the URL served is what runs |
 * | ours | validated feed | fetch → verify → **atomic** install | **sha256 required**, manifest id/version must match the feed |
 *
 * Design rules:
 *
 * - **The feed is untrusted input.** It is parsed and validated like a
 *   manifest: unknown fields, wrong types, and bad URLs are reported,
 *   never repaired.
 * - **Nothing is written until the code has been verified.** The entry
 *   file's bytes must hash to the feed's `sha256`, or the install fails
 *   before touching the filesystem.
 * - **Installs are atomic.** Files are written to a temporary directory
 *   and renamed into place, so an interrupted install can never leave a
 *   half-written plugin that the loader would then execute.
 * - **Host-side only.** This module never runs plugin code, and it does
 *   no I/O of its own beyond the fetch function the host supplies.
 */
import { createHash } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { normalizeDomainPattern } from "./network.js";
import { HttpClient } from "./http.js";
import { validateManifest } from "./manifest.js";
import type { NetworkPolicy, AddressResolver } from "./network.js";
import type { HttpLimits } from "./http.js";
import type { PluginManifest } from "./types.js";

/** Marker that identifies our feed format (and rejects other JSON). */
export const REGISTRY_FEED_FORMAT = "stream-plugin-engine-registry";

/** Feed schema revision this engine understands. */
export const REGISTRY_FEED_VERSION = 1;

/** Marker for multi-repository collections (lists several registry feed URLs). */
export const REGISTRY_COLLECTION_FORMAT = "stream-plugin-engine-collection";

/** Collection schema revision this engine understands. */
export const REGISTRY_COLLECTION_VERSION = 1;

/** Max repositories allowed in one collection (bounds fan-out). */
const MAX_COLLECTION_REPOS = 64;

export interface RegistryCollection {
  format: string;
  version: number;
  name?: string;
  repositories: string[];
}

export interface CollectionLoadResult {
  ok: true;
  collection: RegistryCollection;
  loadedFeeds: Array<{ url: string; feed: RegistryFeed }>;
  failedFeeds: Array<{ url: string; error: RegistryError }>;
  plugins: RegistryPluginEntry[];
}

export type CollectionValidation =
  | { ok: true; collection: RegistryCollection }
  | { ok: false; errors: string[] };

/** Validate a multi-repository collection manifest. */
export function validateRegistryCollection(input: unknown): CollectionValidation {
  if (!isPlainObject(input)) {
    return { ok: false, errors: ["Registry collection: expected a JSON object"] };
  }
  const errors: string[] = [];
  const { format, version, name, repositories } = input;
  if (format !== REGISTRY_COLLECTION_FORMAT) {
    errors.push(
      `Registry collection: 'format' must be '${REGISTRY_COLLECTION_FORMAT}'`,
    );
  }
  if (version !== REGISTRY_COLLECTION_VERSION) {
    errors.push(
      `Registry collection: 'version' must be ${REGISTRY_COLLECTION_VERSION}`,
    );
  }
  if (name !== undefined && typeof name !== "string") {
    errors.push("Registry collection: 'name' must be a string");
  }
  if (!Array.isArray(repositories) || repositories.length === 0) {
    errors.push("Registry collection: 'repositories' must be a non-empty array of URLs");
  } else {
    if (repositories.length > MAX_COLLECTION_REPOS) {
      errors.push(
        `Registry collection: 'repositories' must list at most ${MAX_COLLECTION_REPOS} entries`,
      );
    }
    repositories.forEach((url, i) => {
      if (typeof url !== "string" || !isHttpUrl(url)) {
        errors.push(`Registry collection: 'repositories[${i}]' must be an absolute http(s) URL`);
      }
    });
  }
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    collection: {
      format: REGISTRY_COLLECTION_FORMAT,
      version: REGISTRY_COLLECTION_VERSION,
      ...(typeof name === "string" ? { name } : {}),
      repositories: [...new Set(repositories as string[])],
    },
  };
}

export const REGISTRY_ERROR_CODES = [
  /** The feed JSON is malformed or fails validation. */
  "REGISTRY_INVALID_FEED",
  /** The feed could not be fetched (network/HTTP problem). */
  "REGISTRY_FETCH_FAILED",
  /** No entry with the requested ID (or version). */
  "REGISTRY_PLUGIN_NOT_FOUND",
  /** Fetched bytes do not match the feed's sha256. */
  "REGISTRY_HASH_MISMATCH",
  /** The fetched manifest is invalid, or disagrees with the feed. */
  "REGISTRY_MANIFEST_MISMATCH",
  /** The filesystem refused the install. */
  "REGISTRY_INSTALL_FAILED",
] as const;

export type RegistryErrorCode = (typeof REGISTRY_ERROR_CODES)[number];

export interface RegistryError {
  code: RegistryErrorCode;
  message: string;
}

/** One additional verified module/asset inside a multi-file plugin bundle. */
export interface RegistryBundleFile {
  /** Path relative to the plugin directory (forward slashes, no traversal). */
  path: string;
  /** Download URL for this file. */
  url: string;
  /** Lowercase hex sha256 of this file's UTF-8 bytes. */
  sha256: string;
}

/** One installable plugin, as declared by a feed. */
export interface RegistryPluginEntry {
  /** Manifest id this entry provides. */
  id: string;
  /** Human-readable name (defaults to the id). */
  name?: string;
  /** Semantic version of the plugin being offered. */
  version: string;
  /** Entry file URL. */
  url: string;
  /** Manifest URL. */
  manifestUrl: string;
  /**
   * Lowercase hex sha256 of the entry file's bytes. REQUIRED: an entry
   * without a hash is rejected, because "install whatever this URL
   * serves" is exactly the behaviour that makes plugin repositories a
   * supply-chain hazard.
   */
  sha256: string;
  /**
   * Optional lowercase hex sha256 of the manifest bytes. Recommended so
   * a tampered manifest cannot widen `domains`, `mirrors`, or `providers`.
   */
  manifestSha256?: string;
  /** Optional plugin API version this build targets. */
  apiVersion?: number;
  description?: string;
  author?: string;
  /** Free-form tags (e.g. `movies`, `anime`) for catalog UIs. */
  tags?: readonly string[];
  /** Optional additional verified files (e.g. shared guest helper modules). */
  files?: readonly RegistryBundleFile[];
}

/** Verified mirror-domain delta update (heal dead domains without republishing JS). */
export interface MirrorDelta {
  pluginId: string;
  mirrors: string[];
  updatedAt?: string;
}

export interface RegistryFeed {
  format: string;
  version: number;
  /** Optional registry name. */
  name?: string;
  description?: string;
  plugins: RegistryPluginEntry[];
}

export type RegistryFeedValidation =
  | { ok: true; feed: RegistryFeed }
  | { ok: false; errors: string[] };

/** Reads a URL and returns its UTF-8 body. Injected so tests stay offline. */
export type RegistryFetch = (url: string) => Promise<string>;

export interface PluginRegistryOptions {
  /**
   * How to read feed/plugin URLs. Defaults to the engine's own
   * `HttpClient`, so the host's network policy, size caps and timeouts
   * apply to registry traffic too.
   */
  fetch?: RegistryFetch;
  /** Receives install/catalog diagnostics. */
  logger?: (message: string) => void;
  /** Options for the default HttpClient-backed fetcher. */
  http?: {
    limits?: Partial<HttpLimits>;
    network?: Partial<NetworkPolicy>;
    resolver?: AddressResolver;
  };
}

export interface InstalledPlugin {
  id: string;
  version: string;
  /** Absolute path of the installed plugin directory. */
  path: string;
  /** Entry file path relative to `path` (from the manifest). */
  entry: string;
  /** sha256 actually verified during this install. */
  sha256: string;
}

/** An available newer version for an installed plugin. */
export interface RegistryUpdate {
  id: string;
  /** Version the caller reported as installed. */
  installedVersion: string;
  /** Version the feed offers. */
  availableVersion: string;
  entry: RegistryPluginEntry;
}

const HEX64 = /^[0-9a-f]{64}$/;
const REGISTRY_ID_PATTERN = /^[a-z0-9][a-z0-9-]*(?:\.[a-z0-9][a-z0-9-]*)*$/;
const SEMVER_CORE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Compares two semantic versions.
 *
 * Pre-release ordering is implemented the way the spec defines it
 * (numeric identifiers compare numerically and rank BELOW the release,
 * alphanumeric ones lexically), because `1.0.0-beta` must not look newer
 * than `1.0.0`. Unparseable versions compare as equal, so a malformed
 * version can never trigger a spurious "update available".
 */
export function compareVersions(a: string, b: string): number {
  const parsedA = SEMVER_CORE.exec(a);
  const parsedB = SEMVER_CORE.exec(b);
  if (!parsedA || !parsedB) return 0;
  for (let i = 1; i <= 3; i += 1) {
    const left = Number(parsedA[i]);
    const right = Number(parsedB[i]);
    if (left !== right) return left < right ? -1 : 1;
  }
  const preA = parsedA[4];
  const preB = parsedB[4];
  if (preA === preB) return 0;
  if (preA === undefined) return 1; // release > pre-release
  if (preB === undefined) return -1;
  const partsA = preA.split(".");
  const partsB = preB.split(".");
  for (let i = 0; i < Math.max(partsA.length, partsB.length); i += 1) {
    const left = partsA[i];
    const right = partsB[i];
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    const numericLeft = /^\d+$/.test(left);
    const numericRight = /^\d+$/.test(right);
    if (numericLeft && numericRight) {
      const difference = Number(left) - Number(right);
      if (difference !== 0) return difference < 0 ? -1 : 1;
    } else if (numericLeft !== numericRight) {
      // Numeric identifiers have lower precedence than alphanumeric ones.
      return numericLeft ? -1 : 1;
    } else if (left !== right) {
      return left < right ? -1 : 1;
    }
  }
  return 0;
}

/**
 * Validates a parsed feed. Collects every problem, like manifest
 * validation does, so one call reports the whole picture.
 */
export function validateRegistryFeed(input: unknown): RegistryFeedValidation {
  if (!isPlainObject(input)) {
    return { ok: false, errors: ["Registry feed: expected a JSON object"] };
  }
  const errors: string[] = [];
  const { format, version, name, description, plugins } = input;

  if (format !== REGISTRY_FEED_FORMAT) {
    errors.push(
      `Registry feed: 'format' must be '${REGISTRY_FEED_FORMAT}'`,
    );
  }
  if (version !== REGISTRY_FEED_VERSION) {
    errors.push(
      `Registry feed: 'version' must be ${REGISTRY_FEED_VERSION} (got ${JSON.stringify(version)})`,
    );
  }
  if (name !== undefined && typeof name !== "string") {
    errors.push("Registry feed: 'name' must be a string");
  }
  if (description !== undefined && typeof description !== "string") {
    errors.push("Registry feed: 'description' must be a string");
  }

  if (!Array.isArray(plugins)) {
    errors.push("Registry feed: 'plugins' must be an array");
    return { ok: false, errors };
  }
  if (plugins.length === 0) {
    errors.push("Registry feed: 'plugins' must not be empty");
  }

  const seen = new Map<string, number>();
  plugins.forEach((plugin, index) => {
    const where = `Registry feed: 'plugins[${index}]'`;
    if (!isPlainObject(plugin)) {
      errors.push(`${where} must be an object`);
      return;
    }
    for (const field of Object.keys(plugin)) {
      if (
        ![
          "id",
          "name",
          "version",
          "url",
          "manifestUrl",
          "sha256",
          "manifestSha256",
          "apiVersion",
          "description",
          "author",
          "tags",
          "files",
        ].includes(field)
      ) {
        errors.push(`${where} has an unknown field '${field}'`);
      }
    }
    const {
      id,
      name: entryName,
      version: entryVersion,
      url,
      manifestUrl,
      sha256,
      manifestSha256,
      apiVersion,
      description: entryDescription,
      author,
      tags,
      files,
    } = plugin;

    if (typeof id !== "string" || id.length === 0) {
      errors.push(`${where}.id must be a non-empty string`);
    } else if (!REGISTRY_ID_PATTERN.test(id)) {
      errors.push(
        `${where}.id must be lowercase letters, digits, and hyphens separated by dots`,
      );
    } else {
      const previous = seen.get(id);
      if (previous !== undefined) {
        errors.push(`${where}.id '${id}' duplicates plugins[${previous}]`);
      } else {
        seen.set(id, index);
      }
    }
    if (entryName !== undefined && typeof entryName !== "string") {
      errors.push(`${where}.name must be a string`);
    }
    if (typeof entryVersion !== "string" || !SEMVER_CORE.test(entryVersion)) {
      errors.push(`${where}.version must be a semantic version (e.g. '1.0.0')`);
    }
    if (typeof url !== "string" || !isHttpUrl(url)) {
      errors.push(`${where}.url must be an absolute http(s) URL`);
    }
    if (typeof manifestUrl !== "string" || !isHttpUrl(manifestUrl)) {
      errors.push(`${where}.manifestUrl must be an absolute http(s) URL`);
    }
    if (typeof sha256 !== "string" || !HEX64.test(sha256)) {
      errors.push(
        `${where}.sha256 must be a lowercase hex sha256 of the entry file (integrity is required)`,
      );
    }
    if (
      manifestSha256 !== undefined &&
      (typeof manifestSha256 !== "string" || !HEX64.test(manifestSha256))
    ) {
      errors.push(
        `${where}.manifestSha256 must be a lowercase hex sha256 of manifest.json`,
      );
    }
    if (
      apiVersion !== undefined &&
      (typeof apiVersion !== "number" || !Number.isInteger(apiVersion) || apiVersion < 1)
    ) {
      errors.push(`${where}.apiVersion must be a positive integer`);
    }
    if (entryDescription !== undefined && typeof entryDescription !== "string") {
      errors.push(`${where}.description must be a string`);
    }
    if (author !== undefined && typeof author !== "string") {
      errors.push(`${where}.author must be a string`);
    }
    if (files !== undefined) {
      if (!Array.isArray(files)) {
        errors.push(`${where}.files must be an array of objects`);
      } else {
        const seenFiles = new Set<string>();
        files.forEach((f, fi) => {
          const fw = `${where}.files[${fi}]`;
          if (!isPlainObject(f)) {
            errors.push(`${fw} must be an object`);
            return;
          }
          const { path: fpath, url: furl, sha256: fsha } = f;
          if (
            typeof fpath !== "string" ||
            fpath.length === 0 ||
            fpath.includes("\\") ||
            fpath.startsWith("/") ||
            fpath.split("/").some((s) => s === "..")
          ) {
            errors.push(`${fw}.path must be a safe relative forward-slash path`);
          } else {
            const norm = path.posix.normalize(fpath);
            if (norm === "." || norm.toLowerCase() === "manifest.json") {
              errors.push(`${fw}.path must not collide with '.' or 'manifest.json'`);
            } else if (seenFiles.has(norm)) {
              errors.push(`${fw}.path '${norm}' is duplicated`);
            } else {
              seenFiles.add(norm);
            }
          }
          if (typeof furl !== "string" || !isHttpUrl(furl)) {
            errors.push(`${fw}.url must be an absolute http(s) URL`);
          }
          if (typeof fsha !== "string" || !HEX64.test(fsha)) {
            errors.push(`${fw}.sha256 must be a lowercase hex sha256`);
          }
        });
      }
    }
    if (tags !== undefined) {
      if (
        !Array.isArray(tags) ||
        tags.some((tag) => typeof tag !== "string" || tag.length === 0)
      ) {
        errors.push(`${where}.tags must be an array of non-empty strings`);
      }
    }
  });

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return {
    ok: true,
    feed: {
      format: REGISTRY_FEED_FORMAT,
      version: REGISTRY_FEED_VERSION,
      ...(typeof name === "string" ? { name } : {}),
      ...(typeof description === "string" ? { description } : {}),
      plugins: plugins as RegistryPluginEntry[],
    },
  };
}

function isHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/** sha256 of a UTF-8 string, lowercase hex. */
export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Helper for build/publish tooling (`spe pack`): produce a complete,
 * integrity-stamped registry entry with both `sha256` and `manifestSha256`.
 */
export function createRegistryEntry(input: {
  manifest: PluginManifest;
  entrySource: string;
  manifestSource: string;
  baseUrl: string;
  tags?: readonly string[];
  files?: readonly { path: string; content: string }[];
}): RegistryPluginEntry {
  const base = input.baseUrl.endsWith("/") ? input.baseUrl : `${input.baseUrl}/`;
  const entry: RegistryPluginEntry = {
    id: input.manifest.id,
    name: input.manifest.name,
    version: input.manifest.version,
    url: `${base}${input.manifest.entry}`,
    manifestUrl: `${base}manifest.json`,
    sha256: sha256Hex(input.entrySource),
    manifestSha256: sha256Hex(input.manifestSource),
    apiVersion: input.manifest.apiVersion ?? 1,
  };
  if (input.manifest.description) entry.description = input.manifest.description;
  if (input.manifest.author) entry.author = input.manifest.author;
  if (input.tags && input.tags.length > 0) entry.tags = [...input.tags];
  if (input.files && input.files.length > 0) {
    entry.files = input.files.map((file) => {
      const normalized = path.posix.normalize(file.path.replaceAll("\\", "/"));
      return {
        path: normalized,
        url: `${base}${normalized}`,
        sha256: sha256Hex(file.content),
      };
    });
  }
  return entry;
}

/**
 * A plugin catalog. Construct with host options, `load()` a feed URL,
 * then `install()` entries into a plugins directory.
 *
 * ```js
 * const registry = new PluginRegistry();
 * const loaded = await registry.load("https://example.test/registry.json");
 * if (loaded.ok) {
 *   await registry.install("acme.sources", "./plugins");
 * }
 * ```
 */
export class PluginRegistry {
  private readonly fetcher: RegistryFetch;
  private readonly ownedClient: HttpClient | null;
  private readonly logger: (message: string) => void;
  private feed: RegistryFeed | null = null;
  /** Feed URL the current catalog came from (for diagnostics). */
  private feedUrl: string | null = null;

  constructor(options: PluginRegistryOptions = {}) {
    this.logger = options.logger ?? (() => {});
    if (options.fetch) {
      this.fetcher = options.fetch;
      this.ownedClient = null;
    } else {
      const client = new HttpClient({
        limits: options.http?.limits,
        network: options.http?.network,
        resolver: options.http?.resolver,
      });
      this.ownedClient = client;
      this.fetcher = async (url: string) => {
        const response = await client.request(url);
        if (response.status < 200 || response.status >= 300) {
          throw new Error(`HTTP ${response.status} ${response.statusText}`);
        }
        return response.body;
      };
    }
  }

  /** Close idle keep-alive sockets owned by the default internal HttpClient. */
  destroy(): void {
    this.ownedClient?.destroy();
  }

  /** The loaded catalog, or null before a successful `load()`. */
  get catalog(): RegistryFeed | null {
    return this.feed;
  }

  /** The URL the loaded catalog came from. */
  get sourceUrl(): string | null {
    return this.feedUrl;
  }

  /**
   * Fetches and validates a feed. The previous catalog is replaced ONLY
   * on success, so a transient failure cannot leave the registry
   * half-updated.
   */
  async load(
    feedUrl: string,
  ): Promise<
    | { ok: true; feed: RegistryFeed; plugins: RegistryPluginEntry[] }
    | { ok: false; error: RegistryError }
  > {
    let text: string;
    try {
      text = await this.fetcher(feedUrl);
    } catch (error) {
      return {
        ok: false,
        error: {
          code: "REGISTRY_FETCH_FAILED",
          message: `Could not fetch registry feed '${feedUrl}': ${
            error instanceof Error ? error.message : String(error)
          }`,
        },
      };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return {
        ok: false,
        error: {
          code: "REGISTRY_INVALID_FEED",
          message: `Registry feed '${feedUrl}' is not valid JSON`,
        },
      };
    }

    const validation = validateRegistryFeed(parsed);
    if (!validation.ok) {
      return {
        ok: false,
        error: {
          code: "REGISTRY_INVALID_FEED",
          message: validation.errors.join("; "),
        },
      };
    }

    this.feed = validation.feed;
    this.feedUrl = feedUrl;
    return {
      ok: true,
      feed: validation.feed,
      plugins: validation.feed.plugins,
    };
  }

  /** The loaded catalog's entries (empty before a successful load). */
  list(): RegistryPluginEntry[] {
    return this.feed ? [...this.feed.plugins] : [];
  }

  /** Finds one entry by id (optionally requiring an exact version). */
  resolve(id: string, version?: string): RegistryPluginEntry | undefined {
    return this.feed?.plugins.find(
      (entry) => entry.id === id && (version === undefined || entry.version === version),
    );
  }

  /**
   * Downloads, VERIFIES and installs one plugin.
   *
   * Order matters and is the point of this method: fetch both files →
   * verify the entry hash and the manifest → only then write. A failure
   * at any earlier step leaves the filesystem untouched.
   */
  async install(
    id: string,
    targetDir: string,
    options: { version?: string; overwrite?: boolean } = {},
  ): Promise<{ ok: true; installed: InstalledPlugin } | { ok: false; error: RegistryError }> {
    const entry = this.resolve(id, options.version);
    if (!entry) {
      return {
        ok: false,
        error: {
          code: "REGISTRY_PLUGIN_NOT_FOUND",
          message: this.feed
            ? `No plugin '${id}'${
                options.version ? ` at version ${options.version}` : ""
              } in the loaded registry feed`
            : "No registry feed is loaded — call load() first",
        },
      };
    }

    // --- fetch (concurrent) --------------------------------------------
    let entrySource: string;
    let manifestSource: string;
    let extraContents: Array<{ file: RegistryBundleFile; content: string }> = [];
    try {
      const [fetchedEntry, fetchedManifest, ...fetchedExtras] = await Promise.all([
        this.fetcher(entry.url),
        this.fetcher(entry.manifestUrl),
        ...(entry.files ?? []).map((f) => this.fetcher(f.url)),
      ]);
      entrySource = fetchedEntry;
      manifestSource = fetchedManifest;
      if (entry.files && entry.files.length > 0) {
        extraContents = entry.files.map((file, i) => ({
          file,
          content: fetchedExtras[i]!,
        }));
      }
    } catch (error) {
      return {
        ok: false,
        error: {
          code: "REGISTRY_FETCH_FAILED",
          message: `Could not download '${id}': ${
            error instanceof Error ? error.message : String(error)
          }`,
        },
      };
    }

    // --- verify --------------------------------------------------------
    const actualHash = sha256Hex(entrySource);
    if (actualHash !== entry.sha256) {
      return {
        ok: false,
        error: {
          code: "REGISTRY_HASH_MISMATCH",
          message: `Refusing to install '${id}': sha256 of the downloaded entry is ${actualHash}, but the feed declares ${entry.sha256}`,
        },
      };
    }
    if (entry.manifestSha256 !== undefined) {
      const actualManifestHash = sha256Hex(manifestSource);
      if (actualManifestHash !== entry.manifestSha256) {
        return {
          ok: false,
          error: {
            code: "REGISTRY_HASH_MISMATCH",
            message: `Refusing to install '${id}': sha256 of manifest.json is ${actualManifestHash}, but the feed declares ${entry.manifestSha256}`,
          },
        };
      }
    }
    for (const extra of extraContents) {
      const actualExtraHash = sha256Hex(extra.content);
      if (actualExtraHash !== extra.file.sha256) {
        return {
          ok: false,
          error: {
            code: "REGISTRY_HASH_MISMATCH",
            message: `Refusing to install '${id}': sha256 of '${extra.file.path}' is ${actualExtraHash}, but the feed declares ${extra.file.sha256}`,
          },
        };
      }
    }

    let manifestInput: unknown;
    try {
      manifestInput = JSON.parse(manifestSource);
    } catch {
      return {
        ok: false,
        error: {
          code: "REGISTRY_MANIFEST_MISMATCH",
          message: `Manifest for '${id}' is not valid JSON`,
        },
      };
    }
    const manifestResult = validateManifest(manifestInput);
    if (!manifestResult.ok) {
      return {
        ok: false,
        error: {
          code: "REGISTRY_MANIFEST_MISMATCH",
          message: `Manifest for '${id}' is invalid: ${manifestResult.errors.join("; ")}`,
        },
      };
    }
    const manifest: PluginManifest = manifestResult.manifest;
    if (manifest.id !== entry.id || manifest.version !== entry.version) {
      return {
        ok: false,
        error: {
          code: "REGISTRY_MANIFEST_MISMATCH",
          message: `Manifest for '${id}' declares '${manifest.id}' ${manifest.version}, but the feed offers '${entry.id}' ${entry.version}`,
        },
      };
    }
    if (
      entry.apiVersion !== undefined &&
      (manifest.apiVersion ?? 1) !== entry.apiVersion
    ) {
      return {
        ok: false,
        error: {
          code: "REGISTRY_MANIFEST_MISMATCH",
          message: `Manifest for '${id}' declares apiVersion ${manifest.apiVersion ?? 1}, but the feed offers ${entry.apiVersion}`,
        },
      };
    }

    // --- write (atomically, rollback-safe on overwrite) ----------------
    const destination = path.join(targetDir, manifest.id);
    const staging = path.join(
      targetDir,
      `.install-${manifest.id}-${process.pid}-${Date.now()}`,
    );
    const stagingManifest = path.resolve(staging, "manifest.json");
    const stagingEntry = path.resolve(staging, manifest.entry);
    const entryRel = path.relative(staging, stagingEntry);
    if (
      entryRel === "" ||
      entryRel.startsWith("..") ||
      path.isAbsolute(entryRel) ||
      entryRel.toLowerCase() === "manifest.json"
    ) {
      return {
        ok: false,
        error: {
          code: "REGISTRY_MANIFEST_MISMATCH",
          message: `Manifest for '${id}' declares unsafe or colliding entry '${manifest.entry}'`,
        },
      };
    }
    const extraTargets: Array<{ target: string; content: string }> = [];
    for (const extra of extraContents) {
      const target = path.resolve(staging, extra.file.path);
      const rel = path.relative(staging, target);
      if (
        rel === "" ||
        rel.startsWith("..") ||
        path.isAbsolute(rel) ||
        rel.toLowerCase() === "manifest.json" ||
        rel.toLowerCase() === entryRel.toLowerCase()
      ) {
        return {
          ok: false,
          error: {
            code: "REGISTRY_MANIFEST_MISMATCH",
            message: `Bundle file '${extra.file.path}' is unsafe or collides with manifest/entry`,
          },
        };
      }
      extraTargets.push({ target, content: extra.content });
    }

    let backup: string | null = null;
    try {
      await mkdir(targetDir, { recursive: true });
      await mkdir(path.dirname(stagingEntry), {
        recursive: true,
      });
      await writeFile(stagingManifest, manifestSource, "utf8");
      await writeFile(stagingEntry, entrySource, "utf8");
      for (const extra of extraTargets) {
        await mkdir(path.dirname(extra.target), { recursive: true });
        await writeFile(extra.target, extra.content, "utf8");
      }

      if (options.overwrite) {
        // Move the previous install aside instead of deleting it before
        // rename() succeeds, so a failed overwrite can roll back.
        const candidateBackup = path.join(
          targetDir,
          `.backup-${manifest.id}-${process.pid}-${Date.now()}`,
        );
        try {
          await rename(destination, candidateBackup);
          backup = candidateBackup;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
            throw err;
          }
        }
      }
      try {
        await rename(staging, destination);
      } catch (err) {
        if (backup !== null) {
          await rename(backup, destination).catch(() => {});
          backup = null;
        }
        throw err;
      }
      if (backup !== null) {
        await rm(backup, { recursive: true, force: true }).catch(() => {});
        backup = null;
      }
    } catch (error) {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
      return {
        ok: false,
        error: {
          code: "REGISTRY_INSTALL_FAILED",
          message: `Could not install '${id}' into '${targetDir}': ${
            error instanceof Error ? error.message : String(error)
          }${options.overwrite ? "" : " (pass { overwrite: true } to replace an existing install)"}`,
        },
      };
    }

    this.logger(
      `installed ${manifest.id} ${manifest.version} (sha256 ${actualHash.slice(0, 12)}…)`,
    );
    return {
      ok: true,
      installed: {
        id: manifest.id,
        version: manifest.version,
        path: destination,
        entry: manifest.entry,
        sha256: actualHash,
      },
    };
  }

  /**
   * Fetch and verify a signed/hashed mirror-domain delta JSON so dead
   * domains can rotate rapidly without republishing plugin JS.
   */
  async fetchMirrorDelta(
    url: string,
    expectedSha256: string,
  ): Promise<
    { ok: true; deltas: MirrorDelta[] } | { ok: false; error: RegistryError }
  > {
    if (!HEX64.test(expectedSha256)) {
      return {
        ok: false,
        error: {
          code: "REGISTRY_INVALID_FEED",
          message: "expectedSha256 must be a lowercase 64-character hex sha256",
        },
      };
    }
    let body: string;
    try {
      body = await this.fetcher(url);
    } catch (error) {
      return {
        ok: false,
        error: {
          code: "REGISTRY_FETCH_FAILED",
          message: `Could not fetch mirror delta '${url}': ${
            error instanceof Error ? error.message : String(error)
          }`,
        },
      };
    }
    const actual = sha256Hex(body);
    if (actual !== expectedSha256) {
      return {
        ok: false,
        error: {
          code: "REGISTRY_HASH_MISMATCH",
          message: `Mirror delta sha256 mismatch: expected ${expectedSha256}, got ${actual}`,
        },
      };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      return {
        ok: false,
        error: {
          code: "REGISTRY_INVALID_FEED",
          message: "Mirror delta payload is not valid JSON",
        },
      };
    }
    if (!Array.isArray(parsed)) {
      return {
        ok: false,
        error: {
          code: "REGISTRY_INVALID_FEED",
          message: "Mirror delta payload must be a JSON array",
        },
      };
    }
    const deltas: MirrorDelta[] = [];
    for (const item of parsed) {
      if (
        !isPlainObject(item) ||
        typeof item.pluginId !== "string" ||
        !REGISTRY_ID_PATTERN.test(item.pluginId) ||
        !Array.isArray(item.mirrors) ||
        item.mirrors.some(
          (m) => typeof m !== "string" || normalizeDomainPattern(m) === null,
        )
      ) {
        return {
          ok: false,
          error: {
            code: "REGISTRY_INVALID_FEED",
            message: "Mirror delta entry must contain valid pluginId and domain mirrors[]",
          },
        };
      }
      deltas.push({
        pluginId: item.pluginId,
        mirrors: item.mirrors as string[],
        ...(typeof item.updatedAt === "string" ? { updatedAt: item.updatedAt } : {}),
      });
    }
    return { ok: true, deltas };
  }

  /**
   * Compares installed versions against the loaded feed. Returns only
   * entries that are strictly newer, so a caller can offer "update
   * available" without re-implementing version comparison.
   */
  checkUpdates(
    installed: readonly { id: string; version: string }[],
  ): RegistryUpdate[] {
    if (!this.feed) return [];
    const updates: RegistryUpdate[] = [];
    for (const current of installed) {
      const entry = this.resolve(current.id);
      if (!entry) continue;
      if (compareVersions(entry.version, current.version) > 0) {
        updates.push({
          id: current.id,
          installedVersion: current.version,
          availableVersion: entry.version,
          entry,
        });
      }
    }
    return updates;
  }

  /**
   * Load a multi-repository collection (`stream-plugin-engine-collection`),
   * fetching every listed feed in parallel with per-feed error isolation.
   * Deduplicates plugins by keeping the highest semver version per ID, and
   * stores the merged catalog so `install()` / `checkUpdates()` /
   * `updateAll()` work seamlessly across all repositories.
   */
  async loadCollection(
    collectionUrl: string,
  ): Promise<CollectionLoadResult | { ok: false; error: RegistryError }> {
    let text: string;
    try {
      text = await this.fetcher(collectionUrl);
    } catch (error) {
      return {
        ok: false,
        error: {
          code: "REGISTRY_FETCH_FAILED",
          message: `Could not fetch collection '${collectionUrl}': ${
            error instanceof Error ? error.message : String(error)
          }`,
        },
      };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return {
        ok: false,
        error: {
          code: "REGISTRY_INVALID_FEED",
          message: `Registry collection '${collectionUrl}' is not valid JSON`,
        },
      };
    }
    const check = validateRegistryCollection(parsed);
    if (!check.ok) {
      return {
        ok: false,
        error: {
          code: "REGISTRY_INVALID_FEED",
          message: check.errors.join("; "),
        },
      };
    }

    const loadedFeeds: Array<{ url: string; feed: RegistryFeed }> = [];
    const failedFeeds: Array<{ url: string; error: RegistryError }> = [];
    const bestById = new Map<string, RegistryPluginEntry>();

    await Promise.all(
      check.collection.repositories.map(async (repoUrl) => {
        let body: string;
        try {
          body = await this.fetcher(repoUrl);
        } catch (err) {
          failedFeeds.push({
            url: repoUrl,
            error: {
              code: "REGISTRY_FETCH_FAILED",
              message: err instanceof Error ? err.message : String(err),
            },
          });
          return;
        }
        let repoJson: unknown;
        try {
          repoJson = JSON.parse(body);
        } catch {
          failedFeeds.push({
            url: repoUrl,
            error: {
              code: "REGISTRY_INVALID_FEED",
              message: `Feed '${repoUrl}' is not valid JSON`,
            },
          });
          return;
        }
        const validated = validateRegistryFeed(repoJson);
        if (!validated.ok) {
          failedFeeds.push({
            url: repoUrl,
            error: {
              code: "REGISTRY_INVALID_FEED",
              message: validated.errors.join("; "),
            },
          });
          return;
        }
        loadedFeeds.push({ url: repoUrl, feed: validated.feed });
        for (const entry of validated.feed.plugins) {
          const existing = bestById.get(entry.id);
          if (!existing || compareVersions(entry.version, existing.version) > 0) {
            bestById.set(entry.id, entry);
          }
        }
      }),
    );

    const mergedPlugins = [...bestById.values()];
    if (mergedPlugins.length > 0) {
      this.feed = {
        format: REGISTRY_FEED_FORMAT,
        version: REGISTRY_FEED_VERSION,
        ...(check.collection.name ? { name: check.collection.name } : {}),
        plugins: mergedPlugins,
      };
      this.feedUrl = collectionUrl;
    }

    return {
      ok: true,
      collection: check.collection,
      loadedFeeds,
      failedFeeds,
      plugins: mergedPlugins,
    };
  }

  /**
   * Rollback-safe batch update for every strictly newer plugin in the
   * currently loaded feed or collection. Verifies sha256, manifestSha256,
   * and apiVersion for each update before overwriting.
   */
  async updateAll(
    installed: readonly { id: string; version: string }[],
    targetDir: string,
  ): Promise<
    Array<
      | { id: string; ok: true; from: string; to: string; installed: InstalledPlugin }
      | { id: string; ok: false; from: string; to: string; error: RegistryError }
    >
  > {
    const pending = this.checkUpdates(installed);
    const results: Array<
      | { id: string; ok: true; from: string; to: string; installed: InstalledPlugin }
      | { id: string; ok: false; from: string; to: string; error: RegistryError }
    > = [];
    for (const upd of pending) {
      const res = await this.install(upd.id, targetDir, { overwrite: true });
      if (res.ok) {
        results.push({
          id: upd.id,
          ok: true,
          from: upd.installedVersion,
          to: upd.availableVersion,
          installed: res.installed,
        });
      } else {
        results.push({
          id: upd.id,
          ok: false,
          from: upd.installedVersion,
          to: upd.availableVersion,
          error: res.error,
        });
      }
    }
    return results;
  }
}
