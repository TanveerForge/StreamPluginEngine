/**
 * Regression tests for the remaining audit fixes:
 * - HTTP: POST->GET redirect strips body headers; cache skips Set-Cookie & Vary: *
 * - Coordinator: collectSourcesStream records into options.reliability tracker
 * - Registry: createRegistryEntry accepts files[]; destroy() closes owned client
 * - CLI (`spe`): --help/--version, invalid --port, pack --files, test --trace &
 *   expectError, validate summary, dev multi-file serving & symlink protection
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";

import {
  PluginCoordinator,
  PluginReliabilityTracker,
} from "../src/coordinator.js";
import { HttpClient } from "../src/http.js";
import { PluginRegistry, createRegistryEntry } from "../src/registry.js";
import type { LoadedPlugin } from "../src/types.js";

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve("dist/src/cli.js");

async function makeTempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "spe-rem-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("http: POST->GET 302 redirect strips content-length/type/encoding headers", async (t) => {
  let seenHeaders: Record<string, string | string[] | undefined> = {};
  let seenMethod = "";

  const server = createServer((req, res) => {
    if (req.url === "/post") {
      req.resume();
      res.writeHead(302, { Location: "/landing" });
      res.end();
      return;
    }
    seenMethod = req.method ?? "";
    seenHeaders = req.headers;
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("landed");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");

  const client = new HttpClient({ network: { allowPrivateNetwork: true } });
  t.after(() => client.destroy());

  const res = await client.request(`http://127.0.0.1:${addr.port}/post`, {
    method: "POST",
    body: JSON.stringify({ hello: "world" }),
    headers: {
      "Content-Type": "application/json",
      "Content-Encoding": "identity",
      "X-Keep": "ok",
    },
  });
  assert.equal(res.body, "landed");
  assert.equal(seenMethod, "GET");
  assert.equal(seenHeaders["content-length"], undefined);
  assert.equal(seenHeaders["content-type"], undefined);
  assert.equal(seenHeaders["content-encoding"], undefined);
  assert.equal(seenHeaders["x-keep"], "ok");
});

test("http: GET cache skips responses with Set-Cookie or Vary: *", async (t) => {
  let cookieHits = 0;
  let varyHits = 0;

  const server = createServer((req, res) => {
    if (req.url === "/cookie") {
      cookieHits += 1;
      res.writeHead(200, {
        "content-type": "text/plain",
        "cache-control": "max-age=60",
        "set-cookie": `sid=${cookieHits}; HttpOnly`,
      });
      res.end(`c-${cookieHits}`);
      return;
    }
    varyHits += 1;
    res.writeHead(200, {
      "content-type": "text/plain",
      "cache-control": "max-age=60",
      vary: "Accept-Encoding, *",
    });
    res.end(`v-${varyHits}`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");

  const client = new HttpClient({
    network: { allowPrivateNetwork: true },
    cache: { enabled: true, defaultTtlMs: 30_000 },
  });
  t.after(() => client.destroy());

  const c1 = await client.request(`http://127.0.0.1:${addr.port}/cookie`, {}, undefined, { cacheScope: "p" });
  const c2 = await client.request(`http://127.0.0.1:${addr.port}/cookie`, {}, undefined, { cacheScope: "p" });
  assert.equal(c1.body, "c-1");
  assert.equal(c2.body, "c-2");

  const v1 = await client.request(`http://127.0.0.1:${addr.port}/vary`, {}, undefined, { cacheScope: "p" });
  const v2 = await client.request(`http://127.0.0.1:${addr.port}/vary`, {}, undefined, { cacheScope: "p" });
  assert.equal(v1.body, "v-1");
  assert.equal(v2.body, "v-2");
});

test("coordinator: collectSourcesStream updates options.reliability instead of default tracker", async () => {
  const defaultTracker = new PluginReliabilityTracker();
  const customTracker = new PluginReliabilityTracker();
  const plugin: LoadedPlugin = {
    pluginId: "custom.p",
    manifest: { id: "custom.p", name: "Custom", version: "1.0.0", entry: "plugin.js" },
    capabilities: ["sources"],
    permissions: { http: true, json: true, html: true, store: true },
    allowedDomains: [],
  };
  const coordinator = new PluginCoordinator(
    {
      async execute() {
        return {
          success: true,
          value: [
            { id: "1", title: "One", type: "source", url: "https://cdn.example/1.m3u8" },
          ],
          executionTimeMs: 12,
        };
      },
    },
    { reliability: defaultTracker },
  );

  let seen = 0;
  for await (const batch of coordinator.collectSourcesStream([plugin], [], {
    reliability: customTracker,
  })) {
    seen += 1;
    assert.equal(batch.pluginId, "custom.p");
  }
  assert.equal(seen, 1);
  assert.equal(Object.keys(defaultTracker.weights()).length, 0);
  assert.ok(customTracker.score("custom.p") > 0.5);
});

test("registry: createRegistryEntry stamps files[] and destroy() is idempotent", () => {
  const entry = createRegistryEntry({
    manifest: {
      id: "multi.pkg",
      name: "Multi",
      version: "1.0.0",
      entry: "plugin.js",
      apiVersion: 2,
    },
    entrySource: "export const plugin = {};",
    manifestSource: "{}",
    baseUrl: "https://cdn.example/multi",
    files: [{ path: "./lib/util.js", content: "export const x = 1;" }],
  });
  assert.equal(entry.files?.length, 1);
  assert.equal(entry.files?.[0]?.path, "lib/util.js");
  assert.equal(entry.files?.[0]?.url, "https://cdn.example/multi/lib/util.js");
  assert.match(entry.files?.[0]?.sha256 ?? "", /^[0-9a-f]{64}$/);

  const reg = new PluginRegistry();
  reg.destroy();
  reg.destroy();
});

test("cli: --help, --version, invalid --port, validate summary, pack --files, test --trace & expectError", async (t) => {
  const help = await execFileAsync(process.execPath, [CLI_PATH, "--help"]);
  assert.match(help.stdout, /spe init/);
  assert.match(help.stdout, /spe pack/);
  assert.match(help.stdout, /--files/);

  const ver = await execFileAsync(process.execPath, [CLI_PATH, "--version"]);
  assert.match(ver.stdout, /^spe 0\.5\.0 \(apiVersion 2\)/);

  const badPort = await execFileAsync(process.execPath, [CLI_PATH, "dev", ".", "--port", "abc"]).then(
    () => ({ code: 0, stderr: "" }),
    (err: { code?: number; stderr?: string }) => ({ code: err.code ?? 1, stderr: err.stderr ?? "" }),
  );
  assert.equal(badPort.code, 1);
  assert.match(badPort.stderr, /Invalid port 'abc'/);

  const base = await makeTempDir(t);
  const pluginDir = path.join(base, "multi.cli");
  await mkdir(path.join(pluginDir, "lib"), { recursive: true });
  await writeFile(
    path.join(pluginDir, "manifest.json"),
    JSON.stringify({
      id: "multi.cli",
      name: "Multi CLI",
      version: "1.0.0",
      entry: "plugin.js",
      apiVersion: 2,
      domains: ["example.com"],
      mirrors: ["m.example.com"],
      providers: [{ id: "p1", name: "Provider 1", baseUrl: "p1.example.com" }],
      settings: [{ key: "quality", type: "select", options: ["1080p", "720p"], default: "1080p" }],
    }),
  );
  await writeFile(path.join(pluginDir, "lib", "helper.js"), `export const label = "ok";\n`);
  await writeFile(
    path.join(pluginDir, "plugin.js"),
    `import { label } from "./lib/helper.js";
export const plugin = {
  check() { return label; },
  boom() { throw new Error("nope"); },
};`,
  );
  await writeFile(
    path.join(pluginDir, "fixture.json"),
    JSON.stringify([
      { name: "ok helper", operation: "check", expect: "ok" },
      { name: "expected boom", operation: "boom", expectError: "PLUGIN_RUNTIME_ERROR" },
    ]),
  );

  const valOut = await execFileAsync(process.execPath, [CLI_PATH, "validate", pluginDir]);
  assert.match(valOut.stdout, /Mirrors \(enforced\): m\.example\.com/);
  assert.match(valOut.stdout, /Providers: p1/);
  assert.match(valOut.stdout, /Settings: 1 declared/);

  const packOut = await execFileAsync(process.execPath, [
    CLI_PATH,
    "pack",
    pluginDir,
    "--base-url",
    "https://cdn.example/multi.cli",
    "--files",
    "lib/helper.js",
  ]);
  const feed = JSON.parse(packOut.stdout) as {
    plugins: Array<{ files?: Array<{ path: string; sha256: string }> }>;
  };
  assert.equal(feed.plugins[0]?.files?.[0]?.path, "lib/helper.js");
  assert.match(feed.plugins[0]?.files?.[0]?.sha256 ?? "", /^[0-9a-f]{64}$/);

  const testOut = await execFileAsync(process.execPath, [
    CLI_PATH,
    "test",
    pluginDir,
    "--trace",
  ]);
  assert.match(testOut.stdout, /PASS ok helper.*\[http:0 html:0\/0\/0\]/);
  assert.match(testOut.stdout, /PASS expected boom \(expected PLUGIN_RUNTIME_ERROR/);
  assert.match(testOut.stdout, /2\/2 fixture checks passed/);
});

test("cli: dev serves multi-file modules, rejects symlink escape and malformed URI", async (t) => {
  const base = await makeTempDir(t);
  const pluginDir = path.join(base, "dev.cli");
  const secretPath = path.join(base, "secret.txt");
  await mkdir(path.join(pluginDir, "lib"), { recursive: true });
  await writeFile(secretPath, "TOP_SECRET");
  await writeFile(
    path.join(pluginDir, "manifest.json"),
    JSON.stringify({
      id: "dev.cli",
      name: "Dev CLI",
      version: "1.0.0",
      entry: "plugin.js",
      apiVersion: 2,
    }),
  );
  await writeFile(path.join(pluginDir, "plugin.js"), `export const plugin = { ok: () => true };`);
  await writeFile(path.join(pluginDir, "lib", "mod.js"), `export const n = 1;`);
  await symlink(secretPath, path.join(pluginDir, "escape.txt"));

  const { spawn } = await import("node:child_process");
  const port = 34567 + Math.floor(Math.random() * 1000);
  const child = spawn(
    process.execPath,
    [CLI_PATH, "dev", pluginDir, "--port", String(port), "--files", "lib/mod.js"],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  t.after(() => {
    child.kill("SIGTERM");
  });

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("dev server timeout")), 5000);
    child.stdout.on("data", (chunk: Buffer) => {
      if (chunk.toString("utf8").includes("Dev registry serving")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`dev exited early with ${code}`));
    });
  });

  const reg = await fetch(`http://127.0.0.1:${port}/registry.json`);
  assert.equal(reg.status, 200);
  const feed = (await reg.json()) as { plugins: Array<{ files?: Array<{ path: string }> }> };
  assert.equal(feed.plugins[0]?.files?.[0]?.path, "lib/mod.js");

  const mod = await fetch(`http://127.0.0.1:${port}/lib/mod.js`);
  assert.equal(mod.status, 200);
  assert.equal(await mod.text(), "export const n = 1;");

  const escape = await fetch(`http://127.0.0.1:${port}/escape.txt`);
  assert.equal(escape.status, 403);

  const badUri = await fetch(`http://127.0.0.1:${port}/%E0%A4%A`);
  assert.equal(badUri.status, 400);
});
