/**
 * PluginCoordinator — run a capability across MANY plugins and merge the
 * results.
 *
 * Why this exists: the runtime executes ONE capability on ONE plugin
 * (operations on a single plugin are serialized on purpose — see
 * `LoadedPluginHandle.queue`). A media application does the opposite of
 * that: for one title it wants every installed source plugin queried at
 * once, then a single merged, ranked, deduplicated list. That fan-out
 * policy is what this module owns.
 *
 * Design rules (mirroring the engine's existing ones):
 *
 * - **Isolation.** One plugin's failure never fails the aggregate. Every
 *   plugin gets its own structured outcome; the caller sees successes,
 *   failures, and timings side by side.
 * - **Bounded concurrency.** Plugins are executed with at most
 *   `concurrency` in flight, because each plugin has its own QuickJS
 *   instance and Wasm heap; unbounded fan-out across 200 installed
 *   plugins would be a self-inflicted DoS.
 * - **Determinism.** Outcomes are returned in the caller's plugin order
 *   regardless of completion order, and merged results are sorted by an
 *   explicit, documented ranking — so tests and UIs are stable.
 * - **Untrusted input.** Every successful plugin value still goes through
 *   `normalizeSourceResults`; the coordinator never trusts raw output.
 * - **Host-side only.** This module performs no I/O and executes no
 *   guest code itself — it delegates to the runtime.
 */
import type { HttpClient } from "./http.js";
import { normalizeSourceResults } from "./results.js";
import type { SourceResult, SourceResultFormat } from "./results.js";
import { parseM3u8 } from "./sdk.js";
import type {
  LoadedPlugin,
  PluginExecuteOptions,
  PluginExecutionResult,
  PluginRuntimeError,
} from "./types.js";

/**
 * The minimal runtime surface the coordinator needs. `PluginRuntime`
 * satisfies it structurally; tests can substitute a stub to observe
 * scheduling without starting QuickJS.
 */
export interface PluginExecutor {
  execute(
    plugin: LoadedPlugin,
    operation: string,
    args?: readonly unknown[],
    options?: PluginExecuteOptions,
  ): Promise<PluginExecutionResult>;
}

/** Outcome of running one capability on one plugin. */
export interface PluginRunOutcome {
  pluginId: string;
  ok: boolean;
  /** Present when `ok` — the guest's raw return value. */
  value?: unknown;
  /** Present when `!ok` — the structured runtime error. */
  error?: PluginRuntimeError;
  /** Measured wall-clock time for this plugin's operation. */
  executionTimeMs: number;
  /**
   * When this plugin's value passed through normalizeSourceResults:
   * how many results it contributed AFTER validation, and the
   * normalization error when it failed validation.
   */
  normalized?: {
    count: number;
    error?: { code: string; message: string };
  };
}

/** Aggregate statistics for one fan-out run. */
export interface FanOutStats {
  pluginsRun: number;
  pluginsSucceeded: number;
  pluginsFailed: number;
  /** Results contributed per plugin, in `outcomes` order. */
  resultsPerPlugin: number[];
  /** Results dropped because an identical canonical URL was already kept. */
  duplicatesRemoved: number;
  /** Number of results in the merged list. */
  totalResults: number;
}

export interface CollectSourcesResult {
  results: SourceResult[];
  outcomes: PluginRunOutcome[];
  stats: FanOutStats;
}

/** Progressive batch emitted by `collectSourcesStream` as each plugin finishes. */
export interface SourceBatchEvent {
  pluginId: string;
  outcome: PluginRunOutcome;
  /** Newly added (deduplicated) trusted results from this plugin. */
  results: SourceResult[];
  /** Duplicates dropped against earlier completed plugins. */
  duplicatesRemoved: number;
  /** Number of plugins completed so far (out of `totalPlugins`). */
  completed: number;
  totalPlugins: number;
}

/** Configurable weighted ranking policy (surpasses hardcoded Nuvio formulas). */
export interface RankingPolicy {
  preferLanguages?: readonly string[];
  preferSubtitleLanguages?: readonly string[];
  preferFormats?: readonly SourceResultFormat[];
  preferDownload?: boolean;
  /** Penalty applied to live streams when non-live VOD is preferred. Default 0. */
  livePenalty?: number;
  /** Per-source or per-plugin reliability multiplier/bonus (e.g. 0..1 → 0..25 pts). */
  reliabilityWeights?: Readonly<Record<string, number>>;
}

export interface CollectSourcesStreamOptions {
  signal?: AbortSignal;
  /** Cancel remaining stragglers after this many milliseconds (soft deadline). */
  softTimeoutMs?: number;
  /** When set, reorder plugins by reliability/latency before starting. */
  reliability?: PluginReliabilityTracker;
  /** Optional policy used when callers re-rank merged results. */
  rankingPolicy?: RankingPolicy;
}

export interface ProbeResult {
  url: string;
  ok: boolean;
  status?: number;
  contentType?: string;
  variantCount?: number;
  isLive?: boolean;
  latencyMs: number;
  error?: string;
}

export interface PluginCoordinatorOptions {
  /** Max plugins executing at once. Default 4. */
  concurrency?: number;
  /** Capability name used by `collectSources`. Default "sources". */
  sourcesCapability?: string;
  /** Optional shared reliability tracker updated on every run. */
  reliability?: PluginReliabilityTracker;
}

const HDR_BONUS: Readonly<Record<string, number>> = {
  "dolby-vision": 18,
  "hdr10+": 14,
  hdr10: 12,
  hlg: 8,
  sdr: 0,
};

const CODEC_BONUS: Readonly<Record<string, number>> = {
  av1: 8,
  hevc: 6,
  h265: 6,
  vp9: 4,
  h264: 2,
  avc: 2,
};

/** Compute a deterministic weighted score for ranking `SourceResult` items. */
export function scoreSource(
  result: SourceResult,
  policy: RankingPolicy = {},
): number {
  let score = qualityScore(result.quality) * 2;
  if (result.bitrate !== undefined && result.bitrate > 0) {
    // Logarithmic reward up to +20 pts around 20 Mbps.
    score += Math.min(20, Math.log10(Math.max(100_000, result.bitrate) / 100_000) * 8.5);
  }
  if (result.hdr !== undefined) {
    score += HDR_BONUS[result.hdr] ?? 0;
  }
  if (result.codec !== undefined) {
    score += CODEC_BONUS[result.codec.toLowerCase()] ?? 0;
  }
  if (policy.preferLanguages && policy.preferLanguages.length > 0) {
    const prefs = policy.preferLanguages.map((l) => l.toLowerCase());
    const langs = [
      ...(result.language ? [result.language.toLowerCase()] : []),
      ...(result.audioLanguages ?? []).map((l) => l.toLowerCase()),
    ];
    for (let i = 0; i < prefs.length; i += 1) {
      if (langs.includes(prefs[i]!)) {
        score += Math.max(4, 16 - i * 4);
        break;
      }
    }
  }
  if (
    policy.preferSubtitleLanguages &&
    policy.preferSubtitleLanguages.length > 0 &&
    result.subtitles &&
    result.subtitles.length > 0
  ) {
    const prefs = policy.preferSubtitleLanguages.map((l) => l.toLowerCase());
    const subLangs = result.subtitles
      .map((s) => s.language?.toLowerCase())
      .filter((s): s is string => s !== undefined);
    for (let i = 0; i < prefs.length; i += 1) {
      if (subLangs.includes(prefs[i]!)) {
        score += Math.max(2, 8 - i * 2);
        break;
      }
    }
  }
  if (policy.preferFormats && policy.preferFormats.length > 0 && result.format) {
    const idx = policy.preferFormats.indexOf(result.format);
    if (idx !== -1) {
      score += Math.max(2, 12 - idx * 3);
    }
  }
  if (policy.preferDownload !== undefined && result.isDownload !== undefined) {
    score += result.isDownload === policy.preferDownload ? 10 : -5;
  }
  if (policy.livePenalty && result.isLive === true) {
    score -= policy.livePenalty;
  }
  if (policy.reliabilityWeights && result.source) {
    const w = policy.reliabilityWeights[result.source];
    if (w !== undefined && Number.isFinite(w)) {
      score += Math.max(-25, Math.min(25, w * 25));
    }
  }
  return score;
}

/** Deterministic weighted ranking of trusted `SourceResult[]` (returns a new array). */
export function rankSources(
  results: readonly SourceResult[],
  policy: RankingPolicy = {},
): SourceResult[] {
  return [...results].sort((a, b) => {
    const byScore = scoreSource(b, policy) - scoreSource(a, policy);
    if (byScore !== 0) return byScore;
    if (a.title !== b.title) return a.title < b.title ? -1 : 1;
    if (a.url !== b.url) return a.url < b.url ? -1 : 1;
    return 0;
  });
}

/** EWMA reliability & latency tracker per plugin ID. */
export class PluginReliabilityTracker {
  private readonly stats = new Map<
    string,
    { successRate: number; latencyMs: number; samples: number }
  >();

  record(pluginId: string, ok: boolean, latencyMs: number): void {
    const alpha = 0.25;
    const prev = this.stats.get(pluginId);
    if (!prev) {
      this.stats.set(pluginId, {
        successRate: ok ? 1 : 0,
        latencyMs: Math.max(0, latencyMs),
        samples: 1,
      });
      return;
    }
    prev.successRate = prev.successRate * (1 - alpha) + (ok ? 1 : 0) * alpha;
    prev.latencyMs = prev.latencyMs * (1 - alpha) + Math.max(0, latencyMs) * alpha;
    prev.samples += 1;
  }

  /** Normalized reliability score in [0, 1] (0.5 prior for unseen plugins). */
  score(pluginId: string): number {
    const s = this.stats.get(pluginId);
    if (!s) return 0.5;
    const latencyFactor = 1 / (1 + s.latencyMs / 1500);
    return s.successRate * 0.75 + latencyFactor * 0.25;
  }

  weights(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const id of this.stats.keys()) {
      out[id] = this.score(id);
    }
    return out;
  }

  /** Order plugins so fastest, most reliable plugins start first. */
  order<T extends { pluginId: string }>(plugins: readonly T[]): T[] {
    return [...plugins].sort((a, b) => this.score(b.pluginId) - this.score(a.pluginId));
  }
}

/**
 * Health tracker for manifest-declared mirrors (strictly constrained to
 * hosts already declared in `manifest.mirrors[]`).
 */
export class MirrorHealthTracker {
  private readonly entries = new Map<
    string,
    Map<string, { successRate: number; latencyMs: number; failures: number }>
  >();

  record(pluginId: string, mirror: string, ok: boolean, latencyMs: number): void {
    let byMirror = this.entries.get(pluginId);
    if (!byMirror) {
      byMirror = new Map();
      this.entries.set(pluginId, byMirror);
    }
    const prev = byMirror.get(mirror);
    const alpha = 0.3;
    if (!prev) {
      byMirror.set(mirror, {
        successRate: ok ? 1 : 0,
        latencyMs: Math.max(0, latencyMs),
        failures: ok ? 0 : 1,
      });
      return;
    }
    prev.successRate = prev.successRate * (1 - alpha) + (ok ? 1 : 0) * alpha;
    prev.latencyMs = prev.latencyMs * (1 - alpha) + Math.max(0, latencyMs) * alpha;
    prev.failures = ok ? 0 : prev.failures + 1;
  }

  /** Return `declaredMirrors` ordered healthiest-first (never adds undeclared hosts). */
  orderedMirrors(
    pluginId: string,
    declaredMirrors: readonly string[],
  ): string[] {
    const byMirror = this.entries.get(pluginId);
    if (!byMirror) return [...declaredMirrors];
    const score = (mirror: string): number => {
      const m = byMirror.get(mirror);
      if (!m) return 0.5;
      return m.successRate * 0.8 + (1 / (1 + m.latencyMs / 1000)) * 0.2;
    };
    return [...declaredMirrors].sort((a, b) => score(b) - score(a));
  }
}

/**
 * Opt-in bounded SSRF-safe probe of the top N stream candidates using an
 * existing `HttpClient`. Never runs automatically during `collectSources`.
 */
export async function probeTopSources(
  results: readonly SourceResult[],
  httpClient: HttpClient,
  options: { maxCandidates?: number; timeoutMs?: number; concurrency?: number } = {},
): Promise<ProbeResult[]> {
  const limit = Math.min(results.length, Math.max(1, options.maxCandidates ?? 3));
  const timeoutMs = Math.max(250, options.timeoutMs ?? 4_000);
  const concurrency = Math.max(1, options.concurrency ?? 3);
  const targets = results.slice(0, limit);
  const out = new Array<ProbeResult>(targets.length);
  let next = 0;

  const worker = async (): Promise<void> => {
    for (;;) {
      const idx = next;
      next += 1;
      if (idx >= targets.length) return;
      const item = targets[idx]!;
      const started = performance.now();
      try {
        const isHls = item.format === "m3u8" || /\.m3u8(\?|$)/i.test(item.url);
        const res = await httpClient.request(item.url, {
          method: "GET",
          timeoutMs,
          headers: isHls ? item.headers : { ...item.headers, range: "bytes=0-1023" },
          maxResponseBytes: isHls ? 256 * 1024 : 4 * 1024,
        });
        const contentType = res.headers["content-type"];
        const ok = res.status >= 200 && res.status < 400;
        let variantCount: number | undefined;
        let isLive: boolean | undefined;
        if (ok && (isHls || res.body.startsWith("#EXTM3U"))) {
          const parsed = parseM3u8(res.body, res.url);
          if (parsed.kind === "master") {
            variantCount = parsed.variants.length;
          } else {
            isLive = parsed.isLive;
          }
        }
        out[idx] = {
          url: item.url,
          ok,
          status: res.status,
          ...(contentType !== undefined ? { contentType } : {}),
          ...(variantCount !== undefined ? { variantCount } : {}),
          ...(isLive !== undefined ? { isLive } : {}),
          latencyMs: performance.now() - started,
        };
      } catch (error) {
        out[idx] = {
          url: item.url,
          ok: false,
          latencyMs: performance.now() - started,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(concurrency, Math.max(1, targets.length)) }, () =>
      worker(),
    ),
  );
  return out;
}

/**
 * Ranking weight per quality label. Higher wins. Unknown/absent labels
 * rank lowest but keep their relative order (stable sort).
 */
const QUALITY_RANK: Readonly<Record<string, number>> = {
  "4k": 100,
  "2160p": 98,
  uhd: 96,
  "1440p": 90,
  "1080p": 80,
  fhd: 78,
  "720p": 60,
  hd: 58,
  "576p": 50,
  "480p": 40,
  sd: 38,
  "360p": 30,
  cam: 5,
  ts: 4,
};

/** Score a free-form quality label (0 when unknown). */
export function qualityScore(quality: string | undefined): number {
  if (quality === undefined) return 0;
  const key = quality.trim().toLowerCase();
  if (key.length === 0) return 0;
  const exact = QUALITY_RANK[key];
  if (exact !== undefined) return exact;
  // Numeric forms: "1080", "1080p60", "2160P" → parse the leading number.
  const match = /^(\d{3,4})/.exec(key);
  if (match?.[1] !== undefined) {
    const height = Number(match[1]);
    if (Number.isFinite(height)) return Math.min(99, Math.max(1, height / 24));
  }
  return 0;
}

export class PluginCoordinator {
  private readonly executor: PluginExecutor;
  private readonly concurrency: number;
  private readonly sourcesCapability: string;
  private readonly reliability: PluginReliabilityTracker | undefined;

  constructor(executor: PluginExecutor, options: PluginCoordinatorOptions = {}) {
    this.executor = executor;
    this.concurrency = Math.max(
      1,
      Math.floor(options.concurrency ?? DEFAULT_CONCURRENCY),
    );
    this.sourcesCapability = options.sourcesCapability ?? "sources";
    this.reliability = options.reliability;
  }

  /**
   * Run `capability` on every plugin, at most `concurrency` at a time.
   *
   * Outcomes are returned in the SAME ORDER as `plugins`, so callers can
   * zip them with their own metadata. Aborting `signal` stops new plugins
   * from starting AND forwards cancellation to in-flight operations.
   */
  async runAll(
    plugins: readonly LoadedPlugin[],
    capability: string,
    args: readonly unknown[] = [],
    signal?: AbortSignal,
  ): Promise<PluginRunOutcome[]> {
    const outcomes: PluginRunOutcome[] = new Array<PluginRunOutcome>(
      plugins.length,
    );
    let next = 0;

    const worker = async (): Promise<void> => {
      for (;;) {
        const index = next;
        next += 1;
        if (index >= plugins.length) return;
        if (signal?.aborted === true) {
          const plugin = plugins[index];
          outcomes[index] = {
            pluginId: plugin?.pluginId ?? "(unknown)",
            ok: false,
            error: {
              type: "PLUGIN_RUNTIME_ERROR",
              message: "Cancelled before this plugin started",
            },
            executionTimeMs: 0,
          };
          continue;
        }
        const plugin = plugins[index];
        if (plugin === undefined) continue;
        outcomes[index] = await this.runOne(plugin, capability, args, signal);
      }
    };

    const workers: Promise<void>[] = [];
    const width = Math.min(this.concurrency, Math.max(1, plugins.length));
    for (let i = 0; i < width; i += 1) {
      workers.push(worker());
    }
    await Promise.all(workers);
    return outcomes;
  }

  /** Run one capability on one plugin, never throwing. */
  private async runOne(
    plugin: LoadedPlugin,
    capability: string,
    args: readonly unknown[],
    signal?: AbortSignal,
    reliability: PluginReliabilityTracker | undefined = this.reliability,
  ): Promise<PluginRunOutcome> {
    try {
      const result = await this.executor.execute(
        plugin,
        capability,
        args,
        signal ? { signal } : undefined,
      );
      reliability?.record(
        plugin.pluginId,
        result.success,
        result.executionTimeMs,
      );
      if (result.success) {
        return {
          pluginId: plugin.pluginId,
          ok: true,
          value: result.value,
          executionTimeMs: result.executionTimeMs,
        };
      }
      return {
        pluginId: plugin.pluginId,
        ok: false,
        error: result.error,
        executionTimeMs: result.executionTimeMs,
      };
    } catch {
      reliability?.record(plugin.pluginId, false, 0);
      return {
        pluginId: plugin.pluginId,
        ok: false,
        error: {
          type: "PLUGIN_RUNTIME_ERROR",
          message: "Plugin execution failed",
        },
        executionTimeMs: 0,
      };
    }
  }

  /**
   * Progressive streaming fan-out: yields each plugin's normalized,
   * deduplicated batch the MOMENT it finishes instead of blocking on the
   * slowest plugin. Supports `softTimeoutMs` to abort remaining stragglers.
   */
  async *collectSourcesStream(
    plugins: readonly LoadedPlugin[],
    args: readonly unknown[] = [],
    options: CollectSourcesStreamOptions = {},
  ): AsyncGenerator<SourceBatchEvent> {
    const tracker = options.reliability ?? this.reliability;
    const ordered = tracker ? tracker.order(plugins) : [...plugins];
    const totalPlugins = ordered.length;
    if (totalPlugins === 0) return;

    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    if (options.signal) {
      if (options.signal.aborted) {
        controller.abort();
      } else {
        options.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }
    const softTimer =
      options.softTimeoutMs !== undefined && options.softTimeoutMs > 0
        ? setTimeout(() => controller.abort(), options.softTimeoutMs)
        : undefined;

    const queue: SourceBatchEvent[] = [];
    const seenUrls = new Set<string>();
    let completed = 0;
    let done = false;
    let wake: (() => void) | null = null;
    const notify = (): void => {
      if (wake !== null) {
        const fn = wake;
        wake = null;
        fn();
      }
    };

    let next = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        const index = next;
        next += 1;
        if (index >= totalPlugins) return;
        const plugin = ordered[index]!;
        let outcome: PluginRunOutcome;
        if (controller.signal.aborted) {
          outcome = {
            pluginId: plugin.pluginId,
            ok: false,
            error: {
              type: "PLUGIN_RUNTIME_ERROR",
              message: "Cancelled before this plugin started",
            },
            executionTimeMs: 0,
          };
        } else {
          outcome = await this.runOne(
            plugin,
            this.sourcesCapability,
            args,
            controller.signal,
            tracker,
          );
        }
        const batchResults: SourceResult[] = [];
        let duplicatesRemoved = 0;
        if (outcome.ok) {
          const normalized = normalizeSourceResults(outcome.value);
          if (!normalized.ok) {
            outcome.normalized = {
              count: 0,
              error: {
                code: normalized.error.code,
                message: normalized.error.message,
              },
            };
          } else {
            for (const item of normalized.results) {
              if (seenUrls.has(item.url)) {
                duplicatesRemoved += 1;
                continue;
              }
              seenUrls.add(item.url);
              batchResults.push(item);
            }
            outcome.normalized = { count: batchResults.length };
          }
        }
        completed += 1;
        queue.push({
          pluginId: plugin.pluginId,
          outcome,
          results: options.rankingPolicy
            ? rankSources(batchResults, options.rankingPolicy)
            : batchResults,
          duplicatesRemoved,
          completed,
          totalPlugins,
        });
        notify();
      }
    };

    const workersPromise = Promise.all(
      Array.from({ length: Math.min(this.concurrency, totalPlugins) }, () =>
        worker(),
      ),
    ).finally(() => {
      done = true;
      notify();
    });

    try {
      while (!done || queue.length > 0) {
        if (queue.length === 0) {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          continue;
        }
        const batch = queue.shift()!;
        yield batch;
      }
      await workersPromise;
    } finally {
      if (softTimer !== undefined) clearTimeout(softTimer);
      options.signal?.removeEventListener("abort", onExternalAbort);
      controller.abort();
    }
  }

  /**
   * Query every plugin's source capability, normalize each contribution,
   * then merge, deduplicate (by canonical URL, first kept) and rank by
   * quality (highest first, then title, then URL — fully deterministic).
   */
  async collectSources(
    plugins: readonly LoadedPlugin[],
    args: readonly unknown[] = [],
    signal?: AbortSignal,
  ): Promise<CollectSourcesResult> {
    const outcomes = await this.runAll(
      plugins,
      this.sourcesCapability,
      args,
      signal,
    );

    const merged: SourceResult[] = [];
    const seenUrls = new Set<string>();
    const resultsPerPlugin: number[] = [];
    let duplicatesRemoved = 0;

    for (const outcome of outcomes) {
      if (!outcome.ok) {
        resultsPerPlugin.push(0);
        continue;
      }
      const normalized = normalizeSourceResults(outcome.value);
      if (!normalized.ok) {
        outcome.normalized = {
          count: 0,
          error: {
            code: normalized.error.code,
            message: normalized.error.message,
          },
        };
        resultsPerPlugin.push(0);
        continue;
      }
      let kept = 0;
      for (const result of normalized.results) {
        if (seenUrls.has(result.url)) {
          duplicatesRemoved += 1;
          continue;
        }
        seenUrls.add(result.url);
        merged.push(result);
        kept += 1;
      }
      outcome.normalized = { count: kept };
      resultsPerPlugin.push(kept);
    }

    merged.sort((a, b) => {
      const byQuality = qualityScore(b.quality) - qualityScore(a.quality);
      if (byQuality !== 0) return byQuality;
      if (a.title !== b.title) return a.title < b.title ? -1 : 1;
      if (a.url !== b.url) return a.url < b.url ? -1 : 1;
      return 0;
    });

    const pluginsSucceeded = outcomes.filter((outcome) => outcome.ok).length;
    return {
      results: merged,
      outcomes,
      stats: {
        pluginsRun: outcomes.length,
        pluginsSucceeded,
        pluginsFailed: outcomes.length - pluginsSucceeded,
        resultsPerPlugin,
        duplicatesRemoved,
        totalResults: merged.length,
      },
    };
  }
}

const DEFAULT_CONCURRENCY = 4;
