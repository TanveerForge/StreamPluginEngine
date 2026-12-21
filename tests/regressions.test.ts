/**
 * Regression tests for the performance & security fixes on perf/faster-engine.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { HttpClient, HttpError } from "../src/http.js";
import { PluginLoader } from "../src/loader.js";
import { classifyAddress } from "../src/network.js";
import { extractHtml, extractHtmlDom, parseHtml, parseHtmlDom, selectHtml, selectHtmlDom } from "../src/parsing.js";
import { PluginRegistry, REGISTRY_FEED_FORMAT, REGISTRY_FEED_VERSION, sha256Hex } from "../src/registry.js";
import { PluginRuntime } from "../src/runtime.js";
import { MemoryStoreBackend, PluginStore, STORE_LIMITS } from "../src/store.js";
import type { Plugin } from "../src/types.js";

async function makeTempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "spe-reg-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("loader: rejects symlink entry escaping plugin directory", async (t) => {
  const base = await makeTempDir(t);
  const outsideFile = path.join(base, "secret.js");
  const pluginDir = path.join(base, "plugin");
  await mkdir(pluginDir, { recursive: true });
  await writeFile(outsideFile, "export const plugin = { run: () => 'leaked' };");
  await writeFile(
    path.join(pluginDir, "manifest.json"),
    JSON.stringify({
      id: "sec.symlink",
      name: "Symlink",
      version: "1.0.0",
      entry: "link.js",
    }),
  );
  await symlink(outsideFile, path.join(pluginDir, "link.js"));

  const loaded = await new PluginLoader().loadPlugin(pluginDir);
  assert.equal(loaded.status, "failed");
  assert.ok(loaded.errors?.some((e) => e.includes("escapes the plugin directory")));
});

test("runtime: rejects symlink module import escaping plugin directory", async (t) => {
  const base = await makeTempDir(t);
  const outsideFile = path.join(base, "secret.js");
  const pluginDir = path.join(base, "plugin");
  await mkdir(pluginDir, { recursive: true });
  await writeFile(outsideFile, "export const secret = 'leaked';");
  await symlink(outsideFile, path.join(pluginDir, "helper.js"));
  const entryPath = path.join(pluginDir, "plugin.js");
  const manifest = {
    id: "sec.modlink",
    name: "ModLink",
    version: "1.0.0",
    entry: "plugin.js",
  };
  await writeFile(path.join(pluginDir, "manifest.json"), JSON.stringify(manifest));
  await writeFile(
    entryPath,
    `import { secret } from "./helper.js";\nexport const plugin = { read: () => secret };`,
  );
  const plugin: Plugin = {
    pluginPath: pluginDir,
    manifest,
    entryPath,
    status: "loaded",
  };

  const runtime = new PluginRuntime({ logger: () => {} });
  t.after(() => runtime.shutdown());
  const result = await runtime.loadPlugin(plugin);
  assert.equal(result.ok, false);
});

test("http: malformed redirect Location returns HTTP_INVALID_URL", async (t) => {
  const server = createServer((_req, res) => {
    res.writeHead(302, { Location: "http://[::invalid" });
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");

  const client = new HttpClient({ network: { allowPrivateNetwork: true } });
  await assert.rejects(
    () => client.request(`http://127.0.0.1:${addr.port}/redir`),
    (err: unknown) => err instanceof HttpError && err.code === "HTTP_INVALID_URL",
  );
});

test("http: getJson parses valid JSON and rejects invalid JSON directly in guest", async (t) => {
  const server = createServer((req, res) => {
    if (req.url === "/good") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, items: [1, 2, 3] }));
    } else {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{broken");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");

  const base = await makeTempDir(t);
  const pluginDir = path.join(base, "p");
  await mkdir(pluginDir, { recursive: true });
  const manifest = { id: "t.getjson", name: "GetJson", version: "1.0.0", entry: "plugin.js", apiVersion: 2 };
  const entryPath = path.join(pluginDir, "plugin.js");
  await writeFile(path.join(pluginDir, "manifest.json"), JSON.stringify(manifest));
  await writeFile(
    entryPath,
    `export const plugin = {
      async good(url, ctx) { return await ctx.http.getJson(url); },
      async bad(url, ctx) {
        try { await ctx.http.getJson(url); return { ok: true }; }
        catch (e) { return { ok: false, code: e.code }; }
      },
    };`,
  );
  const runtime = new PluginRuntime({
    logger: () => {},
    http: { network: { allowPrivateNetwork: true } },
  });
  t.after(() => runtime.shutdown());
  const load = await runtime.loadPlugin({ pluginPath: pluginDir, manifest, entryPath, status: "loaded" });
  assert.ok(load.ok);
  if (!load.ok) return;

  const good = await runtime.execute(load.plugin, "good", [`http://127.0.0.1:${addr.port}/good`]);
  assert.ok(good.success);
  assert.deepEqual(good.value, { ok: true, items: [1, 2, 3] });

  const bad = await runtime.execute(load.plugin, "bad", [`http://127.0.0.1:${addr.port}/bad`]);
  assert.ok(bad.success);
  assert.deepEqual(bad.value, { ok: false, code: "HTTP_INVALID_JSON" });
});

test("runtime: cached context.json is frozen across calls", async (t) => {
  const base = await makeTempDir(t);
  const pluginDir = path.join(base, "p");
  await mkdir(pluginDir, { recursive: true });
  const manifest = { id: "t.frozen", name: "Frozen", version: "1.0.0", entry: "plugin.js", apiVersion: 2 };
  const entryPath = path.join(pluginDir, "plugin.js");
  await writeFile(path.join(pluginDir, "manifest.json"), JSON.stringify(manifest));
  await writeFile(
    entryPath,
    `export const plugin = {
      mutate(ctx) {
        try { ctx.json.parse = () => "pwned"; } catch {}
        return ctx.json.parse('{"a":1}').a;
      },
      check(ctx) { return ctx.json.parse('{"b":2}').b; },
    };`,
  );
  const runtime = new PluginRuntime({ logger: () => {} });
  t.after(() => runtime.shutdown());
  const load = await runtime.loadPlugin({ pluginPath: pluginDir, manifest, entryPath, status: "loaded" });
  assert.ok(load.ok);
  if (!load.ok) return;

  const r1 = await runtime.execute(load.plugin, "mutate");
  const r2 = await runtime.execute(load.plugin, "check");
  assert.ok(r1.success && r2.success);
  assert.equal(r1.value, 1);
  assert.equal(r2.value, 2);
});

test("registry: rejects entry colliding with manifest.json and keeps overwrite rollback-safe", async (t) => {
  const base = await makeTempDir(t);
  const entryV1 = "export const plugin = { v: () => 1 };";
  const manifestV1 = JSON.stringify({
    id: "reg.coll",
    name: "Collision",
    version: "1.0.0",
    entry: "manifest.json",
  });
  const feedUrl = "https://feed.example/registry.json";
  const feed = {
    format: REGISTRY_FEED_FORMAT,
    version: REGISTRY_FEED_VERSION,
    plugins: [
      {
        id: "reg.coll",
        version: "1.0.0",
        url: "https://feed.example/p.js",
        manifestUrl: "https://feed.example/m.json",
        sha256: sha256Hex(entryV1),
      },
    ],
  };
  const files = new Map<string, string>([
    [feedUrl, JSON.stringify(feed)],
    ["https://feed.example/p.js", entryV1],
    ["https://feed.example/m.json", manifestV1],
  ]);
  const registry = new PluginRegistry({
    fetch: async (url) => {
      const body = files.get(url);
      if (body === undefined) throw new Error("404");
      return body;
    },
  });
  const loaded = await registry.load(feedUrl);
  assert.ok(loaded.ok);
  const res = await registry.install("reg.coll", base);
  assert.equal(res.ok, false);
  if (!res.ok) assert.equal(res.error.code, "REGISTRY_MANIFEST_MISMATCH");

  // Clean overwrite preserves working plugin on valid upgrade.
  const entryGoodV1 = "export const plugin = { v: () => 1 };";
  const entryGoodV2 = "export const plugin = { v: () => 2 };";
  const manifestGoodV1 = JSON.stringify({ id: "reg.ok", name: "Ok", version: "1.0.0", entry: "plugin.js" });
  const manifestGoodV2 = JSON.stringify({ id: "reg.ok", name: "Ok", version: "2.0.0", entry: "plugin.js" });
  const files2 = new Map<string, string>([
    [
      feedUrl,
      JSON.stringify({
        format: REGISTRY_FEED_FORMAT,
        version: REGISTRY_FEED_VERSION,
        plugins: [
          { id: "reg.ok", version: "1.0.0", url: "https://feed.example/1.js", manifestUrl: "https://feed.example/1.json", sha256: sha256Hex(entryGoodV1) },
        ],
      }),
    ],
    ["https://feed.example/1.js", entryGoodV1],
    ["https://feed.example/1.json", manifestGoodV1],
    ["https://feed.example/2.js", entryGoodV2],
    ["https://feed.example/2.json", manifestGoodV2],
  ]);
  const registry2 = new PluginRegistry({
    fetch: async (url) => {
      const body = files2.get(url);
      if (body === undefined) throw new Error("404");
      return body;
    },
  });
  assert.ok((await registry2.load(feedUrl)).ok);
  const first = await registry2.install("reg.ok", base);
  assert.ok(first.ok);
  files2.set(
    feedUrl,
    JSON.stringify({
      format: REGISTRY_FEED_FORMAT,
      version: REGISTRY_FEED_VERSION,
      plugins: [
        { id: "reg.ok", version: "2.0.0", url: "https://feed.example/2.js", manifestUrl: "https://feed.example/2.json", sha256: sha256Hex(entryGoodV2) },
      ],
    }),
  );
  assert.ok((await registry2.load(feedUrl)).ok);
  const second = await registry2.install("reg.ok", base, { overwrite: true });
  assert.ok(second.ok);
  assert.equal(await readFile(path.join(base, "reg.ok", "plugin.js"), "utf8"), entryGoodV2);
});

test("phase5: DOM fast path matches JSON tree path and handles relative selectors", () => {
  const html = `<div id="wrap"><a class="item" href="/1" data-k="v"> One </a><div><a class="item" href="/2">Two</a></div></div>`;
  const treeDoc = parseHtml(html);
  const domDoc = parseHtmlDom(html);

  const treeMatches = selectHtml(treeDoc, "a.item");
  const domMatches = selectHtmlDom(domDoc, "a.item");
  assert.equal(domMatches.length, treeMatches.length);
  for (let i = 0; i < treeMatches.length; i += 1) {
    assert.deepEqual(extractHtmlDom(domMatches[i]!), extractHtml(treeMatches[i]!));
  }

  // Relative child combinator must bypass selector cache cleanly.
  const wrapDom = selectHtmlDom(domDoc, "#wrap")[0]!;
  const direct = selectHtmlDom(wrapDom, "> a.item");
  assert.equal(direct.length, 1);
  assert.equal(extractHtmlDom(direct[0]!).href, "/1");
});

test("network: pre-built classifyAddress matches expected address classes", () => {
  assert.equal(classifyAddress("127.0.0.1"), "loopback");
  assert.equal(classifyAddress("10.0.0.5"), "private");
  assert.equal(classifyAddress("169.254.169.254"), "link-local");
  assert.equal(classifyAddress("224.0.0.1"), "multicast");
  assert.equal(classifyAddress("100.64.0.1"), "reserved");
  assert.equal(classifyAddress("93.184.216.34"), "public");
  assert.equal(classifyAddress("not-an-ip"), null);
});

test("store: incremental quota tracks exact UTF-8 byte length across unicode, updates, and deletes", async () => {
  const backend = new MemoryStoreBackend();
  const store = new PluginStore("t.bytes", backend);
  await store.load();
  assert.equal(store.set("emoji", "🚀🌍café").ok, true);
  assert.equal(store.set("emoji", "x").ok, true);
  assert.equal(store.delete("emoji"), true);
  // Fill right up to maxTotalBytes using 3000-byte values (under 4096 per value).
  const chunk = "a".repeat(3000);
  let count = 0;
  while (store.set(`k${count}`, chunk).ok) {
    count += 1;
  }
  const actual = Buffer.byteLength(JSON.stringify(store.storedValues()), "utf8");
  assert.ok(actual <= STORE_LIMITS.maxTotalBytes);
  assert.ok(actual + 3006 > STORE_LIMITS.maxTotalBytes);
});
