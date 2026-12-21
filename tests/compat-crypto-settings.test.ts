/**
 * Targeted tests for Turn 9 upgrades closing SkyStream & Vega parity gaps:
 *  - Pure-JS crypto/bytes/URL/cookie helpers + Cheerio-like `$` facade
 *  - Opt-in OpenSSL `context.crypto` (default OFF so sandbox surface unchanged)
 *  - Zero-I/O Stremio, Vega, and Nuvio adapters
 *  - Ranged & conditional `settings` + runtime bounds enforcement
 *  - Multi-repository collections + rollback-safe `updateAll`
 *  - CLI `init --template multi`, `pack --auto-files`, and `repo build`
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

import {
  adaptNuvioStreams,
  adaptStremioManifest,
  adaptVegaSettings,
  adaptVegaStreams,
  isStremioManifest,
  stremioMetasToSourceResults,
  stremioStreamsToSourceResults,
} from "../src/compat.js";
import {
  CryptoError,
  HOST_CRYPTO_LIMITS,
  nativeAesCbcDecryptHex,
  nativeAesCbcEncryptHex,
  nativeAesCtrCryptHex,
  nativeBase64Decode,
  nativeBase64Encode,
  nativeConstantTimeEqual,
  nativeHmacSha256Hex,
  nativePbkdf2Sha256Hex,
  nativeSha256Hex,
} from "../src/crypto-host.js";
import { PluginLoader } from "../src/loader.js";
import { validateManifest } from "../src/manifest.js";
import {
  createRegistryEntry,
  PluginRegistry,
  REGISTRY_COLLECTION_FORMAT,
  REGISTRY_COLLECTION_VERSION,
  REGISTRY_FEED_FORMAT,
  REGISTRY_FEED_VERSION,
  validateRegistryCollection,
} from "../src/registry.js";
import { PluginRuntime } from "../src/runtime.js";
import {
  aesCbcDecrypt,
  aesCbcEncrypt,
  aesCtrCrypt,
  bytesToUtf8,
  constantTimeEqual,
  createHtmlHelper,
  hexDecode,
  hexEncode,
  parseSetCookie,
  pbkdf2Sha256,
  resolveUrl,
  utf8ToBytes,
} from "../src/sdk.js";
import { checkSettingBounds, resolveVisibleSettings } from "../src/store.js";

const execFileAsync = promisify(execFile);

async function makeTempPlugin(
  files: Record<string, string>,
): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "spe-beat-"));
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(dir, rel);
    await writeFile(target, content, "utf8");
  }
  return {
    dir,
    cleanup: async () => {
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test("pure-JS AES-CBC/CTR, PBKDF2, hex, constantTimeEqual, URL & cookies", () => {
  const key16 = hexDecode("000102030405060708090a0b0c0d0e0f");
  const key32 = hexDecode("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f");
  const iv = hexDecode("101112131415161718191a1b1c1d1e1f");
  const pt = "Hello StreamPluginEngine! 🌍";

  // Pure-JS matches native OpenSSL byte-for-byte
  const ct128 = aesCbcEncrypt(key16, iv, utf8ToBytes(pt));
  assert.equal(hexEncode(ct128), nativeAesCbcEncryptHex(hexEncode(key16), hexEncode(iv), pt));
  assert.equal(bytesToUtf8(aesCbcDecrypt(key16, iv, ct128)), pt);
  assert.equal(nativeAesCbcDecryptHex(hexEncode(key16), hexEncode(iv), hexEncode(ct128)), pt);

  const ct256 = aesCbcEncrypt(key32, iv, utf8ToBytes(pt));
  assert.equal(hexEncode(ct256), nativeAesCbcEncryptHex(hexEncode(key32), hexEncode(iv), pt));
  assert.equal(bytesToUtf8(aesCbcDecrypt(key32, iv, ct256)), pt);

  const ctr = aesCtrCrypt(key16, iv, utf8ToBytes(pt));
  assert.equal(
    hexEncode(ctr),
    nativeAesCtrCryptHex(hexEncode(key16), hexEncode(iv), hexEncode(utf8ToBytes(pt))),
  );
  assert.equal(bytesToUtf8(aesCtrCrypt(key16, iv, ctr)), pt);

  // Tampered PKCS#7 padding throws
  const bad = new Uint8Array(ct128);
  bad[bad.length - 1] = bad[bad.length - 1]! ^ 0xff;
  assert.throws(() => aesCbcDecrypt(key16, iv, bad), /padding/i);

  // PBKDF2 parity
  assert.equal(
    pbkdf2Sha256("password", "salt", 1000, 32),
    nativePbkdf2Sha256Hex("password", "salt", 1000, 32),
  );
  assert.throws(() => pbkdf2Sha256("pw", "salt", 100_001, 32));

  // constantTimeEqual, hexDecode validation, resolveUrl, parseSetCookie
  assert.equal(constantTimeEqual("abc", "abc"), true);
  assert.equal(constantTimeEqual("abc", "abd"), false);
  assert.equal(constantTimeEqual("abc", "ab"), false);
  assert.throws(() => hexDecode("zz"));
  assert.equal(resolveUrl("sub/stream.m3u8", "https://cdn.example/vod/index.m3u8"), "https://cdn.example/vod/sub/stream.m3u8");
  assert.deepEqual(
    parseSetCookie(["a=1; HttpOnly", "__proto__=evil", "b=2=3; Path=/"]),
    { a: "1", b: "2=3" },
  );
});

test("native crypto host enforces key/IV/iteration/size caps", () => {
  assert.throws(
    () => nativeAesCbcEncryptHex("0011", "00".repeat(16), "hi"),
    (err: unknown) => err instanceof CryptoError && err.code === "CRYPTO_INVALID_INPUT",
  );
  assert.throws(
    () => nativeAesCbcEncryptHex("00".repeat(16), "0011", "hi"),
    (err: unknown) => err instanceof CryptoError && err.code === "CRYPTO_INVALID_INPUT",
  );
  assert.throws(
    () => nativePbkdf2Sha256Hex("pw", "salt", HOST_CRYPTO_LIMITS.maxPbkdf2Iterations + 1, 32),
    (err: unknown) => err instanceof CryptoError && err.code === "CRYPTO_INVALID_INPUT",
  );
  assert.throws(
    () => nativeSha256Hex("x".repeat(HOST_CRYPTO_LIMITS.maxInputBytes + 1)),
    (err: unknown) => err instanceof CryptoError && err.code === "CRYPTO_INPUT_TOO_LARGE",
  );
  assert.equal(
    nativeHmacSha256Hex("key", "The quick brown fox jumps over the lazy dog"),
    "f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8",
  );
  assert.equal(nativeSha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(nativeBase64Decode(nativeBase64Encode("hello 🌍")), "hello 🌍");
  assert.equal(nativeConstantTimeEqual("secret", "secret"), true);
  assert.equal(nativeConstantTimeEqual("secret", "secreX"), false);
});

test("opt-in enableNativeCrypto exposes context.crypto while default leaves it absent", async () => {
  const { dir, cleanup } = await makeTempPlugin({
    "manifest.json": JSON.stringify({
      id: "crypto.test",
      name: "Crypto Test",
      version: "1.0.0",
      entry: "plugin.js",
      apiVersion: 2,
      settings: [
        { key: "limit", type: "number", default: 10, min: 1, max: 20 },
      ],
    }),
    "plugin.js": `
      export const plugin = {
        async probe(context) {
          if (!context.crypto) return { hasCrypto: false };
          const key = "000102030405060708090a0b0c0d0e0f";
          const iv = "101112131415161718191a1b1c1d1e1f";
          const ct = context.crypto.aesCbcEncrypt(key, iv, "Hello StreamPluginEngine! 🌍");
          const pt = context.crypto.aesCbcDecrypt(key, iv, ct);
          const dk = context.crypto.pbkdf2Sha256("password", "salt", 1000, 32);
          let badKeyCode = null;
          try {
            await context.crypto.aesCbcEncrypt("bad", iv, "hi");
          } catch (e) {
            badKeyCode = e && e.code;
          }
          return {
            hasCrypto: true,
            ct,
            pt,
            dk,
            eq: context.crypto.constantTimeEqual(pt, "Hello StreamPluginEngine! 🌍"),
            badKeyCode,
          };
        },
        async setLimit(val, context) {
          return context.store.set("limit", val);
        },
      };
    `,
  });

  try {
    const plugin = await new PluginLoader().loadPlugin(dir);
    assert.equal(plugin.status, "loaded");

    // Default runtime MUST NOT attach context.crypto
    const defaultRuntime = new PluginRuntime();
    const defaultLoad = await defaultRuntime.loadPlugin(plugin);
    assert.equal(defaultLoad.ok, true);
    if (!defaultLoad.ok) return;
    const defaultRes = await defaultRuntime.execute(defaultLoad.plugin, "probe");
    assert.equal(defaultRes.success, true);
    assert.deepEqual(defaultRes.success && defaultRes.value, { hasCrypto: false });

    // Runtime store enforces numeric min/max bounds
    const badStore = await defaultRuntime.execute(defaultLoad.plugin, "setLimit", [99]);
    assert.equal(badStore.success, false);
    assert.match(!badStore.success ? badStore.error.message : "", /<= 20/);
    const okStore = await defaultRuntime.execute(defaultLoad.plugin, "setLimit", [15]);
    assert.equal(okStore.success, true);
    await defaultRuntime.dispose(defaultLoad.plugin);

    // Opt-in runtime exposes OpenSSL-accelerated context.crypto
    const cryptoRuntime = new PluginRuntime({ enableNativeCrypto: true });
    const cryptoLoad = await cryptoRuntime.loadPlugin(plugin);
    assert.equal(cryptoLoad.ok, true);
    if (!cryptoLoad.ok) return;
    const res = await cryptoRuntime.execute(cryptoLoad.plugin, "probe");
    assert.equal(res.success, true);
    assert.deepEqual(res.success && res.value, {
      hasCrypto: true,
      ct: "e81b42c72608b75d29a250dff416d6e0f26dcc8c85e5bac7aa595de535c04baa",
      pt: "Hello StreamPluginEngine! 🌍",
      dk: "632c2812e46d4604102ba7618e9d6d7d2f8128f6266b4a03264d2a0460b7dcb3",
      eq: true,
      badKeyCode: "CRYPTO_INVALID_INPUT",
    });
    await cryptoRuntime.dispose(cryptoLoad.plugin);
  } finally {
    await cleanup();
  }
});

test("createHtmlHelper provides Cheerio-like ergonomics over v2 integer handles", async () => {
  const { dir, cleanup } = await makeTempPlugin({
    "manifest.json": JSON.stringify({
      id: "html.helper",
      name: "HTML Helper",
      version: "1.0.0",
      entry: "plugin.js",
      apiVersion: 2,
    }),
    "plugin.js": `
      export const plugin = {
        run(context) {
          const doc = context.html.parse('<div class="card" data-id="7"><a href="https://example.com/a">One</a><a href="https://example.com/b">Two</a></div>');
          const links = context.html.select(doc, "a");
          return context.html.extractMany(links, ["text", "href"]);
        },
      };
    `,
  });

  try {
    const runtime = new PluginRuntime();
    const plugin = await new PluginLoader().loadPlugin(dir);
    const load = await runtime.loadPlugin(plugin);
    assert.equal(load.ok, true);
    if (!load.ok) return;
    const res = await runtime.execute(load.plugin, "run");
    assert.equal(res.success, true);
    assert.deepEqual(res.success && res.value, [
      { text: "One", href: "https://example.com/a" },
      { text: "Two", href: "https://example.com/b" },
    ]);
    await runtime.dispose(load.plugin);
  } finally {
    await cleanup();
  }

  // Unit check of createHtmlHelper wrapping a HandleHtmlLike implementation
  const nodes: Array<{ text: string; attrs: Record<string, string> }> = [
    { text: "root", attrs: {} },
    { text: "One", attrs: { href: "https://example.com/1", "data-id": "42" } },
    { text: "Two", attrs: { href: "https://example.com/2", "data-id": "99" } },
  ];
  const $ = createHtmlHelper(
    {
      parse: () => 0,
      select: (_h, sel) => (sel === "a" ? [1, 2] : []),
      text: (h) => nodes[h]?.text ?? "",
      attr: (h, name) => nodes[h]?.attrs[name] ?? null,
      extract: (h) => ({
        tagName: "a",
        text: nodes[h]?.text ?? "",
        innerHTML: nodes[h]?.text ?? "",
        outerHTML: `<a>${nodes[h]?.text ?? ""}</a>`,
        attributes: nodes[h]?.attrs ?? {},
        data: { id: nodes[h]?.attrs["data-id"] ?? "" },
      }),
    },
    "<a>One</a><a>Two</a>",
  );
  assert.equal($("a").length, 2);
  assert.equal($("a").first().text(), "One");
  assert.equal($("a").eq(-1).attr("href"), "https://example.com/2");
  assert.equal($("a").first().data("id"), "42");
  assert.deepEqual(
    $("a").map((el) => el.text()),
    ["One", "Two"],
  );
});

test("compat adapters handle Stremio, Vega, and Nuvio cleanly", () => {
  assert.equal(isStremioManifest({ id: "a", name: "A", version: "1.0.0", resources: ["stream"], types: ["movie"] }), true);
  assert.equal(isStremioManifest({ id: "a" }), false);

  const stremioManifest = adaptStremioManifest(
    {
      id: "com.demo.addon",
      name: "Demo Addon",
      version: "2.1.0",
      description: "Test",
      resources: ["stream", "meta"],
      types: ["movie", "series"],
    },
    "https://demo.addon.example/manifest.json",
  );
  assert.equal(stremioManifest.ok, true);
  assert.deepEqual(stremioManifest.ok && stremioManifest.manifest.domains, ["demo.addon.example"]);

  const metas = stremioMetasToSourceResults(
    {
      metas: [
        { id: "tt1234", type: "movie", name: "Example Film", poster: "https://img.example/p.jpg" },
      ],
    },
    "https://demo.addon.example",
  );
  assert.equal(metas.ok, true);
  assert.equal(metas.ok && metas.results[0]?.title, "Example Film");

  const stremioStreams = stremioStreamsToSourceResults({
    streams: [{ name: "4K", url: "https://cdn.example/video.m3u8" }],
  });
  assert.equal(stremioStreams.ok, true);
  assert.equal(stremioStreams.ok && stremioStreams.results[0]?.format, "m3u8");

  const vegaSettings = adaptVegaSettings([
    { key: "enabled", type: "toggle", title: "Enable", defaultValue: true },
    { key: "concurrency", type: "slider", min: 1, max: 8, step: 1, default: 4 },
    { key: "server", type: "dropdown", options: [{ value: "a" }, { value: "b" }], default: "a" },
  ]);
  assert.equal(vegaSettings.length, 3);
  assert.equal(vegaSettings[0]?.type, "boolean");
  assert.equal(vegaSettings[1]?.min, 1);
  assert.deepEqual(vegaSettings[2]?.options, ["a", "b"]);

  const vegaStreams = adaptVegaStreams([
    { server: "S1", link: "https://cdn.example/s.mp4", type: "mp4", quality: "720p" },
  ]);
  assert.equal(vegaStreams.ok, true);
  assert.equal(vegaStreams.ok && vegaStreams.results[0]?.quality, "720p");

  const nuvioStreams = adaptNuvioStreams([
    { name: "N1", title: "N1 1080p", url: "https://cdn.example/n.m3u8", isLive: true },
  ]);
  assert.equal(nuvioStreams.ok, true);
  assert.equal(nuvioStreams.ok && nuvioStreams.results[0]?.isLive, true);
});

test("settings bounds & conditional visibility helpers work end-to-end", () => {
  const manifestRes = validateManifest({
    id: "settings.full",
    name: "Full Settings",
    version: "1.0.0",
    entry: "plugin.js",
    apiVersion: 2,
    settings: [
      { key: "customDns", type: "boolean", default: false, group: "Network" },
      { key: "timeoutSec", type: "number", default: 10, min: 1, max: 60, step: 5, placeholder: "10", visibleWhen: { key: "customDns", equals: true } },
    ],
  });
  assert.equal(manifestRes.ok, true);
  const numSetting = manifestRes.ok ? manifestRes.manifest.settings![1]! : undefined;
  assert.equal(checkSettingBounds(numSetting, 10), null);
  assert.match(checkSettingBounds(numSetting, 0) ?? "", />= 1/);
  assert.match(checkSettingBounds(numSetting, 61) ?? "", /<= 60/);

  assert.deepEqual(
    resolveVisibleSettings(manifestRes.ok ? manifestRes.manifest.settings : [], {}).map((s) => s.key),
    ["customDns"],
  );
  assert.deepEqual(
    resolveVisibleSettings(manifestRes.ok ? manifestRes.manifest.settings : [], { customDns: true }).map((s) => s.key),
    ["customDns", "timeoutSec"],
  );
});

test("PluginRegistry loadCollection merges repos, isolates errors & updateAll upgrades", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "spe-coll-"));
  try {
    const manifestV1 = JSON.stringify({
      id: "demo.alpha",
      name: "Alpha",
      version: "1.0.0",
      entry: "plugin.js",
      apiVersion: 2,
    });
    const manifestV2 = JSON.stringify({
      id: "demo.alpha",
      name: "Alpha",
      version: "2.0.0",
      entry: "plugin.js",
      apiVersion: 2,
    });
    const codeV1 = `export const plugin = { sources() { return []; } };\n`;
    const codeV2 = `export const plugin = { sources() { return []; } }; // v2\n`;

    const feedA = {
      format: REGISTRY_FEED_FORMAT,
      version: REGISTRY_FEED_VERSION,
      plugins: [
        createRegistryEntry({
          manifest: JSON.parse(manifestV1),
          entrySource: codeV1,
          manifestSource: manifestV1,
          baseUrl: "https://repo-a.example/alpha",
        }),
      ],
    };
    const feedB = {
      format: REGISTRY_FEED_FORMAT,
      version: REGISTRY_FEED_VERSION,
      plugins: [
        createRegistryEntry({
          manifest: JSON.parse(manifestV2),
          entrySource: codeV2,
          manifestSource: manifestV2,
          baseUrl: "https://repo-b.example/alpha",
        }),
      ],
    };
    const collection = {
      format: REGISTRY_COLLECTION_FORMAT,
      version: REGISTRY_COLLECTION_VERSION,
      name: "Main Collection",
      repositories: [
        "https://repo-a.example/registry.json",
        "https://repo-b.example/registry.json",
        "https://repo-down.example/registry.json",
      ],
    };
    assert.equal(validateRegistryCollection(collection).ok, true);
    assert.equal(validateRegistryCollection({ format: "wrong", version: 1, repositories: [] }).ok, false);

    const files = new Map<string, string>([
      ["https://hub.example/collection.json", JSON.stringify(collection)],
      ["https://repo-a.example/registry.json", JSON.stringify(feedA)],
      ["https://repo-b.example/registry.json", JSON.stringify(feedB)],
      ["https://repo-b.example/alpha/manifest.json", manifestV2],
      ["https://repo-b.example/alpha/plugin.js", codeV2],
    ]);

    const reg = new PluginRegistry({
      fetch: async (url) => {
        const hit = files.get(url);
        if (hit === undefined) throw new Error(`404 ${url}`);
        return hit;
      },
    });
    const loaded = await reg.loadCollection("https://hub.example/collection.json");
    assert.equal(loaded.ok, true);
    if (!loaded.ok) return;
    assert.equal(loaded.loadedFeeds.length, 2);
    assert.equal(loaded.failedFeeds.length, 1);
    assert.equal(loaded.plugins.length, 1);
    assert.equal(loaded.plugins[0]?.version, "2.0.0");

    const updates = await reg.updateAll([{ id: "demo.alpha", version: "1.0.0" }], dir);
    assert.equal(updates.length, 1);
    assert.equal(updates[0]?.ok, true);
    assert.equal(updates[0]?.to, "2.0.0");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("CLI supports init --template multi, pack --auto-files, and repo build", async () => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), "spe-cli-beat-"));
  const cli = path.resolve("dist/src/cli.js");
  const pluginsRoot = path.join(workDir, "plugins");
  const multiDir = path.join(pluginsRoot, "mod.multi");
  const singleDir = path.join(pluginsRoot, "mod.single");
  const feedOut = path.join(workDir, "registry.json");

  try {
    // Build dist first only if needed (npm test compiles before running tests)
    await execFileAsync(process.execPath, [cli, "init", "mod.multi", "--dir", multiDir, "--template", "multi"]);
    await execFileAsync(process.execPath, [cli, "init", "mod.single", "--dir", singleDir]);

    // Multi-file template runs offline inside QuickJS via relative module imports
    const { stdout: testOut } = await execFileAsync(process.execPath, [cli, "test", multiDir]);
    assert.match(testOut, /PASS/i);

    // pack --auto-files discovers search.js, details.js, episodes.js, sources.js
    const { stdout: packJson } = await execFileAsync(process.execPath, [
      cli,
      "pack",
      multiDir,
      "--base-url",
      "https://cdn.example/mod.multi",
      "--auto-files",
    ]);
    const packed = JSON.parse(packJson) as { plugins: Array<{ files?: Array<{ path: string }> }> };
    const paths = (packed.plugins[0]?.files ?? []).map((f) => f.path).sort();
    assert.deepEqual(paths, ["details.js", "episodes.js", "search.js", "sources.js"]);

    // repo build emits multi-plugin registry feed with sha256 + files[]
    await execFileAsync(process.execPath, [
      cli,
      "repo",
      "build",
      pluginsRoot,
      "--base-url",
      "https://cdn.example/plugins",
      "--out",
      feedOut,
    ]);
    const repoFeed = JSON.parse(await readFile(feedOut, "utf8")) as {
      format: string;
      plugins: Array<{ id: string; sha256: string; manifestSha256?: string }>;
    };
    assert.equal(repoFeed.format, REGISTRY_FEED_FORMAT);
    assert.equal(repoFeed.plugins.length, 2);
    assert.ok(repoFeed.plugins.every((p) => p.sha256.length === 64 && (p.manifestSha256?.length ?? 0) === 64));
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});
