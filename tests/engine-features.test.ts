/**
 * End-to-end tests covering the competitive upgrades across HTML v2 batch
 * helpers, store cache & nested-fn guard, execution trace & abort,
 * PluginPool LRU, pinned/cached HTTP + gzip bomb protection, streaming
 * coordinator + ranking + mirror health + probe, verified multi-file
 * registry + mirror deltas, pure-JS SDK, conformance vectors, and `spe` CLI.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHmac, createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";

import {
  MirrorHealthTracker,
  PluginCoordinator,
  PluginReliabilityTracker,
  probeTopSources,
  rankSources,
} from "../src/coordinator.js";
import { HttpClient, HttpError } from "../src/http.js";
import { validateManifest } from "../src/manifest.js";
import { DnsCache, domainPatternMatches } from "../src/network.js";
import {
  PluginRegistry,
  REGISTRY_FEED_FORMAT,
  REGISTRY_FEED_VERSION,
  createRegistryEntry,
  sha256Hex,
} from "../src/registry.js";
import { normalizeSourceResults } from "../src/results.js";
import { PluginPool, PluginRuntime } from "../src/runtime.js";
import {
  base64Decode,
  base64Encode,
  buildUrl,
  hmacSha256Hex,
  parseM3u8,
  parseQueryString,
  sha256HexPure,
} from "../src/sdk.js";
import type { LoadedPlugin, Plugin } from "../src/types.js";

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve("dist/src/cli.js");

async function makeTempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "spe-upg-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function writeTempPlugin(
  base: string,
  id: string,
  source: string,
  extraManifest: Record<string, unknown> = {},
): Promise<Plugin> {
  const dir = path.join(base, id);
  await mkdir(dir, { recursive: true });
  const manifest = {
    id,
    name: id,
    version: "1.0.0",
    entry: "plugin.js",
    apiVersion: 2,
    ...extraManifest,
  };
  await writeFile(path.join(dir, "manifest.json"), JSON.stringify(manifest));
  const entryPath = path.join(dir, "plugin.js");
  await writeFile(entryPath, source);
  return { pluginPath: dir, manifest, entryPath, status: "loaded" };
}

// ---------------------------------------------------------------------------
// 1. Conformance vectors
// ---------------------------------------------------------------------------

test("conformance: manifest, domain, and result vectors pass", async () => {
  const manifestVec = JSON.parse(
    await readFile("conformance/manifest.json", "utf8"),
  ) as Array<{ name: string; input: unknown; ok: boolean }>;
  for (const v of manifestVec) {
    assert.equal(validateManifest(v.input).ok, v.ok, v.name);
  }

  const domainVec = JSON.parse(
    await readFile("conformance/domains.json", "utf8"),
  ) as Array<{ host: string; pattern: string; match: boolean }>;
  for (const v of domainVec) {
    assert.equal(domainPatternMatches(v.host, v.pattern), v.match, `${v.host} vs ${v.pattern}`);
  }

  const resultVec = JSON.parse(
    await readFile("conformance/results.json", "utf8"),
  ) as Array<{
    name: string;
    input: unknown;
    ok: boolean;
    expectedCount?: number;
    errorCode?: string;
  }>;
  for (const v of resultVec) {
    const out = normalizeSourceResults(v.input);
    assert.equal(out.ok, v.ok, v.name);
    if (out.ok && v.expectedCount !== undefined) {
      assert.equal(out.results.length, v.expectedCount, v.name);
      const first = out.results[0];
      if (first && v.name.includes("case-insensitive")) {
        assert.deepEqual(first.headers, { Referer: "https://site.example/" });
        assert.equal(first.hdr, "dolby-vision");
        assert.equal(first.isDownload, false);
        assert.equal(first.bitrate, 12000000);
        assert.deepEqual(first.audioLanguages, ["en", "ja"]);
        assert.deepEqual(first.skipTimings, [{ start: 10, end: 95, type: "intro" }]);
      }
    }
    if (!out.ok && v.errorCode !== undefined) {
      assert.equal(out.error.code, v.errorCode, v.name);
    }
  }
});

// ---------------------------------------------------------------------------
// 2. HTML v2 fast helpers (selectOne, extractMany, text, attr)
// ---------------------------------------------------------------------------

test("html v2: selectOne, extractMany projection, text, and attr work end to end", async (t) => {
  const base = await makeTempDir(t);
  const plugin = await writeTempPlugin(
    base,
    "html.fast",
    `export const plugin = {
      run(html, ctx) {
        const doc = ctx.html.parse(html);
        const first = ctx.html.selectOne(doc, "a.item");
        const missing = ctx.html.selectOne(doc, "a.nope");
        const all = ctx.html.select(doc, "a.item");
        const projected = ctx.html.extractMany(all, ["text", "href"]);
        return {
          hasFirst: typeof first === "number",
          missing,
          firstText: ctx.html.text(first),
          firstHref: ctx.html.attr(first, "HREF"),
          projected,
        };
      },
    };`,
  );
  const runtime = new PluginRuntime({ logger: () => {} });
  t.after(() => runtime.shutdown());
  const load = await runtime.loadPlugin(plugin);
  assert.ok(load.ok);
  if (!load.ok) return;

  const html = `<div><a class="item" href="/a"> Alpha </a><a class="item" href="/b">Beta</a></div>`;
  const res = await runtime.execute(load.plugin, "run", [html], { trace: true });
  assert.ok(res.success);
  assert.deepEqual(res.value, {
    hasFirst: true,
    missing: null,
    firstText: "Alpha",
    firstHref: "/a",
    projected: [
      { text: "Alpha", href: "/a" },
      { text: "Beta", href: "/b" },
    ],
  });
  assert.ok(res.trace && res.trace.htmlParses === 1 && res.trace.htmlSelects === 3);
});

// ---------------------------------------------------------------------------
// 3. Store nested function guard + per-call read cache isolation
// ---------------------------------------------------------------------------

test("store: rejects nested functions and keeps read cache isolated from mutations", async (t) => {
  const base = await makeTempDir(t);
  const plugin = await writeTempPlugin(
    base,
    "store.guard",
    `export const plugin = {
      async run(ctx) {
        let nestedErr = null;
        try { await ctx.store.set("bad", { a: { fn: () => 1 } }); }
        catch (e) { nestedErr = e.code; }
        let arrErr = null;
        try { await ctx.store.set("bad2", [() => 1]); }
        catch (e) { arrErr = e.code; }

        ctx.store.set("obj", { x: 1 });
        const o1 = ctx.store.get("obj");
        o1.x = 999;
        const o2 = ctx.store.get("obj");

        ctx.store.set("num", 42);
        const before = ctx.store.get("num");
        ctx.store.set("num", 7);
        const after = ctx.store.get("num");
        ctx.store.delete("num");
        const fallback = ctx.store.get("num", -1);
        return { nestedErr, arrErr, o2x: o2.x, before, after, fallback };
      },
    };`,
  );
  const runtime = new PluginRuntime({ logger: () => {} });
  t.after(() => runtime.shutdown());
  const load = await runtime.loadPlugin(plugin);
  assert.ok(load.ok);
  if (!load.ok) return;
  const res = await runtime.execute(load.plugin, "run");
  assert.ok(res.success);
  assert.deepEqual(res.value, {
    nestedErr: "STORE_INVALID_VALUE",
    arrErr: "STORE_INVALID_VALUE",
    o2x: 1,
    before: 42,
    after: 7,
    fallback: -1,
  });
});

// ---------------------------------------------------------------------------
// 4. In-flight AbortSignal & PluginPool LRU eviction
// ---------------------------------------------------------------------------

test("runtime: execute AbortSignal cancels slow in-flight HTTP call quickly", async (t) => {
  const server = createServer((_req, _res) => {
    // Intentionally hang until aborted.
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");

  const base = await makeTempDir(t);
  const plugin = await writeTempPlugin(
    base,
    "abort.me",
    `export const plugin = {
      async slow(url, ctx) { return await ctx.http.get(url, { timeoutMs: 10000 }); },
    };`,
  );
  const runtime = new PluginRuntime({
    logger: () => {},
    timeoutMs: 10_000,
    http: { network: { allowPrivateNetwork: true } },
  });
  t.after(() => runtime.shutdown());
  const load = await runtime.loadPlugin(plugin);
  assert.ok(load.ok);
  if (!load.ok) return;

  const ac = new AbortController();
  setTimeout(() => ac.abort(), 80);
  const started = performance.now();
  const res = await runtime.execute(
    load.plugin,
    "slow",
    [`http://127.0.0.1:${addr.port}/hang`],
    { signal: ac.signal },
  );
  assert.equal(res.success, false);
  assert.ok(performance.now() - started < 2000, "abort should cancel promptly");
});

test("pool: lazy-loads and evicts oldest idle plugin over maxLoadedPlugins", async (t) => {
  const base = await makeTempDir(t);
  const p1 = await writeTempPlugin(base, "pool.a", `export const plugin = { ping: () => "a" };`);
  const p2 = await writeTempPlugin(base, "pool.b", `export const plugin = { ping: () => "b" };`);
  const p3 = await writeTempPlugin(base, "pool.c", `export const plugin = { ping: () => "c" };`);
  const runtime = new PluginRuntime({ logger: () => {} });
  t.after(() => runtime.shutdown());
  const pool = new PluginPool(runtime, { maxLoadedPlugins: 2 });

  assert.equal((await pool.execute(p1, "ping")).success, true);
  assert.equal((await pool.execute(p2, "ping")).success, true);
  assert.equal(pool.loadedCount, 2);
  // Touch p1 so p2 becomes oldest.
  assert.equal((await pool.execute(p1, "ping")).success, true);
  assert.equal((await pool.execute(p3, "ping")).success, true);
  assert.equal(pool.loadedCount, 2);
  assert.equal(pool.has("pool.a"), true);
  assert.equal(pool.has("pool.b"), false);
  assert.equal(pool.has("pool.c"), true);
});

// ---------------------------------------------------------------------------
// 5. DnsCache, cross-origin redirect header strip, gzip cap, scoped cache
// ---------------------------------------------------------------------------

test("network: DnsCache caches resolutions within TTL and expires cleanly", async () => {
  let lookups = 0;
  const cache = new DnsCache({ ttlMs: 40 });
  const resolver = async () => {
    lookups += 1;
    return ["93.184.216.34"];
  };
  await cache.resolve("example.com", resolver);
  await cache.resolve("EXAMPLE.COM", resolver);
  assert.equal(lookups, 1);
  await new Promise((r) => setTimeout(r, 60));
  await cache.resolve("example.com", resolver);
  assert.equal(lookups, 2);
});

test("http: strips auth/cookie on cross-origin redirect, enforces gzip cap, scopes cache", async (t) => {
  let seenAuthOnTarget: string | undefined;
  let seenCookieOnTarget: string | undefined;
  let hits = 0;

  const targetServer = createServer((req, res) => {
    if (req.url === "/echo") {
      seenAuthOnTarget = req.headers.authorization;
      seenCookieOnTarget = req.headers.cookie;
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
    } else if (req.url === "/bomb") {
      const zipped = gzipSync(Buffer.alloc(200_000, "A"));
      res.writeHead(200, { "content-encoding": "gzip", "content-type": "text/plain" });
      res.end(zipped);
    } else if (req.url === "/cached") {
      hits += 1;
      res.writeHead(200, {
        "content-type": "text/plain",
        "cache-control": "max-age=60",
      });
      res.end(`hit-${hits}`);
    }
  });
  await new Promise<void>((resolve) => targetServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => targetServer.close(() => resolve())));
  const targetAddr = targetServer.address();
  assert.ok(targetAddr && typeof targetAddr === "object");

  const redirServer = createServer((_req, res) => {
    res.writeHead(302, { Location: `http://127.0.0.1:${targetAddr.port}/echo` });
    res.end();
  });
  await new Promise<void>((resolve) => redirServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => redirServer.close(() => resolve())));
  const redirAddr = redirServer.address();
  assert.ok(redirAddr && typeof redirAddr === "object");

  const client = new HttpClient({
    network: { allowPrivateNetwork: true },
    cache: { enabled: true, defaultTtlMs: 30_000 },
  });
  t.after(() => client.destroy());

  // Cross-origin redirect strips Authorization & Cookie.
  const redirRes = await client.request(`http://127.0.0.1:${redirAddr.port}/go`, {
    headers: { Authorization: "Bearer secret", Cookie: "sid=123", "X-Keep": "yes" },
  });
  assert.equal(redirRes.body, "ok");
  assert.equal(seenAuthOnTarget, undefined);
  assert.equal(seenCookieOnTarget, undefined);

  // Decompressed gzip bomb triggers HTTP_RESPONSE_TOO_LARGE even though wire size < 1 KB.
  await assert.rejects(
    () =>
      client.request(`http://127.0.0.1:${targetAddr.port}/bomb`, {
        maxResponseBytes: 4096,
      }),
    (err: unknown) => err instanceof HttpError && err.code === "HTTP_RESPONSE_TOO_LARGE",
  );

  // Scoped cache isolates plugin A from plugin B.
  const a1 = await client.request(`http://127.0.0.1:${targetAddr.port}/cached`, {}, undefined, { cacheScope: "plugin.a" });
  const a2 = await client.request(`http://127.0.0.1:${targetAddr.port}/cached`, {}, undefined, { cacheScope: "plugin.a" });
  const b1 = await client.request(`http://127.0.0.1:${targetAddr.port}/cached`, {}, undefined, { cacheScope: "plugin.b" });
  assert.equal(a1.body, "hit-1");
  assert.equal(a2.body, "hit-1");
  assert.equal(b1.body, "hit-2");
});

// ---------------------------------------------------------------------------
// 6. Streaming coordinator, ranking, reliability, mirror health, probe
// ---------------------------------------------------------------------------

test("coordinator: collectSourcesStream yields fast plugin before slow and honors softTimeoutMs", async () => {
  const makeLoaded = (id: string): LoadedPlugin => ({
    pluginId: id,
    manifest: { id, name: id, version: "1.0.0", entry: "plugin.js" },
    capabilities: ["sources"],
    permissions: { http: true, json: true, html: true, store: true },
    allowedDomains: [],
  });
  const reliability = new PluginReliabilityTracker();
  const coordinator = new PluginCoordinator(
    {
      async execute(plugin, _op, _args, opts) {
        if (plugin.pluginId === "slow") {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 2_000);
            opts?.signal?.addEventListener("abort", () => {
              clearTimeout(timer);
              resolve();
            }, { once: true });
          });
          if (opts?.signal?.aborted) {
            return {
              success: false,
              error: { type: "PLUGIN_RUNTIME_ERROR", message: "aborted" },
              executionTimeMs: 50,
            };
          }
        }
        return {
          success: true,
          value: [
            {
              id: plugin.pluginId,
              title: plugin.pluginId,
              type: "source",
              url: `https://cdn.example/${plugin.pluginId}.m3u8`,
              format: "m3u8",
            },
          ],
          executionTimeMs: 5,
        };
      },
    },
    { concurrency: 2, reliability },
  );

  const started = performance.now();
  const seen: string[] = [];
  for await (const batch of coordinator.collectSourcesStream(
    [makeLoaded("slow"), makeLoaded("fast")],
    [],
    { softTimeoutMs: 80 },
  )) {
    seen.push(batch.pluginId);
  }
  assert.equal(seen[0], "fast");
  assert.ok(seen.includes("slow"));
  assert.ok(performance.now() - started < 1000, "softTimeoutMs should stop straggler");
  assert.ok(reliability.score("fast") > reliability.score("slow"));
});

test("coordinator: rankSources, MirrorHealthTracker, and probeTopSources work together", async (t) => {
  const ranked = rankSources(
    [
      { id: "1", title: "720p", type: "source", url: "https://a/1", quality: "720p", format: "mp4", metadata: {} },
      { id: "2", title: "1080p DV", type: "source", url: "https://a/2", quality: "1080p", format: "m3u8", hdr: "dolby-vision", codec: "hevc", language: "en", bitrate: 8_000_000, metadata: {} },
    ],
    { preferLanguages: ["en"], preferFormats: ["m3u8"] },
  );
  assert.equal(ranked[0]!.id, "2");

  const mirrors = new MirrorHealthTracker();
  mirrors.record("p", "m1.example", false, 500);
  mirrors.record("p", "m2.example", true, 50);
  assert.deepEqual(mirrors.orderedMirrors("p", ["m1.example", "m2.example"]), [
    "m2.example",
    "m1.example",
  ]);

  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
    res.end(
      "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080\nhigh.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=1280x720\nlow.m3u8\n",
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");

  const client = new HttpClient({ network: { allowPrivateNetwork: true } });
  t.after(() => client.destroy());
  const probed = await probeTopSources(
    [{ id: "hls", title: "HLS", type: "source", url: `http://127.0.0.1:${addr.port}/m.m3u8`, format: "m3u8", metadata: {} }],
    client,
  );
  assert.equal(probed[0]!.ok, true);
  assert.equal(probed[0]!.variantCount, 2);
});

// ---------------------------------------------------------------------------
// 7. Registry: manifestSha256, apiVersion check, multi-file bundle, mirror delta
// ---------------------------------------------------------------------------

test("registry: enforces manifestSha256, apiVersion, installs multi-file bundles, fetches mirror deltas", async (t) => {
  const base = await makeTempDir(t);
  const entrySrc = `import { helper } from "./lib/helper.js"; export const plugin = { run: () => helper() };`;
  const helperSrc = `export function helper() { return "ok-bundle"; }`;
  const manifestObj = {
    id: "bundle.demo",
    name: "Bundle Demo",
    version: "1.0.0",
    entry: "plugin.js",
    apiVersion: 2,
  };
  const manifestSrc = JSON.stringify(manifestObj);
  const entry = {
    ...createRegistryEntry({
      manifest: manifestObj,
      entrySource: entrySrc,
      manifestSource: manifestSrc,
      baseUrl: "https://cdn.example/bundle",
    }),
    files: [
      {
        path: "lib/helper.js",
        url: "https://cdn.example/bundle/lib/helper.js",
        sha256: sha256Hex(helperSrc),
      },
    ],
  };
  const deltaJson = JSON.stringify([
    { pluginId: "bundle.demo", mirrors: ["m1.example.com", "m2.example.com"] },
  ]);
  const files = new Map<string, string>([
    ["https://cdn.example/registry.json", JSON.stringify({ format: REGISTRY_FEED_FORMAT, version: REGISTRY_FEED_VERSION, plugins: [entry] })],
    [entry.url, entrySrc],
    [entry.manifestUrl, manifestSrc],
    ["https://cdn.example/bundle/lib/helper.js", helperSrc],
    ["https://cdn.example/mirrors.json", deltaJson],
  ]);

  const registry = new PluginRegistry({
    fetch: async (url) => {
      const body = files.get(url);
      if (body === undefined) throw new Error("404");
      return body;
    },
  });
  assert.ok((await registry.load("https://cdn.example/registry.json")).ok);
  const inst = await registry.install("bundle.demo", base);
  assert.ok(inst.ok);
  assert.equal(await readFile(path.join(base, "bundle.demo", "lib/helper.js"), "utf8"), helperSrc);

  // Tampered manifest fails manifestSha256 check.
  files.set(entry.manifestUrl, JSON.stringify({ ...manifestObj, domains: ["evil.example"] }));
  const badManifest = await registry.install("bundle.demo", base, { overwrite: true });
  assert.equal(badManifest.ok, false);
  if (!badManifest.ok) assert.equal(badManifest.error.code, "REGISTRY_HASH_MISMATCH");

  // Mirror delta verification.
  const deltaRes = await registry.fetchMirrorDelta(
    "https://cdn.example/mirrors.json",
    sha256Hex(deltaJson),
  );
  assert.ok(deltaRes.ok);
  if (deltaRes.ok) assert.deepEqual(deltaRes.deltas[0]!.mirrors, ["m1.example.com", "m2.example.com"]);
});

// ---------------------------------------------------------------------------
// 8. Pure-JS SDK
// ---------------------------------------------------------------------------

test("sdk: pure-JS base64, SHA-256, HMAC-SHA-256, URL helpers, and M3U8 parser match Node", () => {
  const sample = "hello 🌍 StreamPluginEngine!";
  assert.equal(base64Decode(base64Encode(sample)), sample);

  const expectedSha = createHash("sha256").update(sample, "utf8").digest("hex");
  assert.equal(sha256HexPure(sample), expectedSha);

  const expectedHmac = createHmac("sha256", "super-secret").update(sample, "utf8").digest("hex");
  assert.equal(hmacSha256Hex("super-secret", sample), expectedHmac);

  assert.deepEqual(parseQueryString("?a=1&b=two+words"), { a: "1", b: "two words" });
  assert.equal(buildUrl("https://ex.test/p?a=1#h", { b: "two words" }), "https://ex.test/p?a=1&b=two%20words#h");

  const master = parseM3u8(
    `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="audio/en.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,CODECS="avc1.640028"
v1080/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720
v720/index.m3u8`,
    "https://cdn.example/video/master.m3u8",
  );
  assert.equal(master.kind, "master");
  if (master.kind === "master") {
    assert.equal(master.variants[0]!.height, 1080);
    assert.equal(master.variants[0]!.url, "https://cdn.example/video/v1080/index.m3u8");
    assert.equal(master.audioTracks[0]!.language, "en");
  }

  const media = parseM3u8(
    `#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:5.5,seg1\nseg1.ts\n#EXT-X-ENDLIST`,
    "https://cdn.example/v/index.m3u8",
  );
  assert.equal(media.kind, "media");
  if (media.kind === "media") {
    assert.equal(media.isLive, false);
    assert.equal(media.totalDuration, 5.5);
    assert.equal(media.segments[0]!.url, "https://cdn.example/v/seg1.ts");
  }
});

// ---------------------------------------------------------------------------
// 9. CLI (`spe init`, `test`, `pack`, `run --trace`)
// ---------------------------------------------------------------------------

test("cli: init, test, pack, and run --trace work end to end", async (t) => {
  const base = await makeTempDir(t);
  const pluginDir = path.join(base, "demo.cli");

  await execFileAsync(process.execPath, [CLI_PATH, "init", "demo.cli", "--dir", pluginDir]);
  const testOut = await execFileAsync(process.execPath, [CLI_PATH, "test", pluginDir]);
  assert.match(testOut.stdout, /1\/1 fixture checks passed/);

  const packOut = await execFileAsync(process.execPath, [
    CLI_PATH,
    "pack",
    pluginDir,
    "--base-url",
    "https://plugins.example/demo.cli",
    "--tags",
    "movies,hls",
  ]);
  const feed = JSON.parse(packOut.stdout) as {
    plugins: Array<{ sha256: string; manifestSha256: string; tags: string[] }>;
  };
  assert.match(feed.plugins[0]!.sha256, /^[0-9a-f]{64}$/);
  assert.match(feed.plugins[0]!.manifestSha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(feed.plugins[0]!.tags, ["movies", "hls"]);

  const runOut = await execFileAsync(process.execPath, [
    CLI_PATH,
    "run",
    "demo.cli",
    "sources",
    "--plugins-dir",
    base,
    "--trace",
  ]);
  assert.match(runOut.stdout, /Trace/);
  assert.match(runOut.stdout, /html: 1 parses, 1 selects, 1 extracts/);
});
