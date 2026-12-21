/**
 * Full cross-language conformance suite driven by `conformance/*.json`.
 * Any alternative implementation (e.g. StormStream Dart) can run these
 * exact same vectors to verify contract parity.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

import {
  adaptNuvioStreams,
  adaptStremioManifest,
  adaptVegaStreams,
  stremioStreamsToSourceResults,
} from "../src/compat.js";
import { validateManifest } from "../src/manifest.js";
import {
  classifyAddress,
  domainPatternMatches,
  isAddressAllowed,
} from "../src/network.js";
import { compareVersions, validateRegistryFeed } from "../src/registry.js";
import { normalizeSourceResults } from "../src/results.js";
import {
  aesCbcDecrypt,
  aesCbcEncrypt,
  aesCtrCrypt,
  base64Decode,
  base64Encode,
  buildUrl,
  bytesToUtf8,
  hexDecode,
  hexEncode,
  hmacSha256Hex,
  parseM3u8,
  parseMpd,
  parseQueryString,
  parseSetCookie,
  parseSubtitles,
  pbkdf2Sha256,
  resolveUrl,
  sha256HexPure,
  srtToVtt,
  utf8ToBytes,
} from "../src/sdk.js";
import { isValidStoreKey, resolveVisibleSettings, sanitizeStoreValue } from "../src/store.js";
import type { PluginSetting } from "../src/types.js";

test("conformance: manifest.json vectors pass", async () => {
  const vectors = JSON.parse(
    await readFile("conformance/manifest.json", "utf8"),
  ) as Array<{ name: string; input: unknown; ok: boolean }>;
  for (const v of vectors) {
    assert.equal(validateManifest(v.input).ok, v.ok, v.name);
  }
});

test("conformance: domains.json vectors pass", async () => {
  const vectors = JSON.parse(
    await readFile("conformance/domains.json", "utf8"),
  ) as Array<{ host: string; pattern: string; match: boolean }>;
  for (const v of vectors) {
    assert.equal(domainPatternMatches(v.host, v.pattern), v.match, `${v.host} vs ${v.pattern}`);
  }
});

test("conformance: results.json vectors pass", async () => {
  const vectors = JSON.parse(
    await readFile("conformance/results.json", "utf8"),
  ) as Array<{
    name: string;
    input: unknown;
    ok: boolean;
    expectedCount?: number;
    errorCode?: string;
  }>;
  for (const v of vectors) {
    const out = normalizeSourceResults(v.input);
    assert.equal(out.ok, v.ok, v.name);
    if (out.ok && v.expectedCount !== undefined) {
      assert.equal(out.results.length, v.expectedCount, v.name);
    }
    if (!out.ok && v.errorCode !== undefined) {
      assert.equal(out.error.code, v.errorCode, v.name);
    }
  }
});

test("conformance: network.json vectors pass", async () => {
  const vectors = JSON.parse(
    await readFile("conformance/network.json", "utf8"),
  ) as Array<{ address: string; class: string | null; allowed: boolean }>;
  for (const v of vectors) {
    assert.equal(classifyAddress(v.address), v.class, `class(${v.address})`);
    assert.equal(isAddressAllowed(v.address), v.allowed, `allowed(${v.address})`);
  }
});

test("conformance: store.json vectors pass", async () => {
  const data = JSON.parse(await readFile("conformance/store.json", "utf8")) as {
    keys: Array<{ key: string; valid: boolean }>;
    values: Array<{
      name: string;
      value?: unknown;
      valueJson?: string;
      depth?: number;
      repeatChar?: string;
      repeatCount?: number;
      ok: boolean;
      errorCode?: string;
    }>;
  };
  for (const k of data.keys) {
    assert.equal(isValidStoreKey(k.key), k.valid, `key(${k.key})`);
  }
  for (const v of data.values) {
    let candidate: unknown = v.value;
    if (v.valueJson !== undefined) {
      candidate = JSON.parse(v.valueJson) as unknown;
    } else if (v.depth !== undefined) {
      let nested: unknown = "leaf";
      for (let i = 0; i < v.depth; i += 1) nested = { child: nested };
      candidate = nested;
    } else if (v.repeatChar !== undefined && v.repeatCount !== undefined) {
      candidate = v.repeatChar.repeat(v.repeatCount);
    }
    const res = sanitizeStoreValue(candidate);
    assert.equal(res.ok, v.ok, v.name);
    if (!res.ok && v.errorCode !== undefined) {
      assert.equal(res.error.code, v.errorCode, v.name);
    }
  }
});

test("conformance: registry.json vectors pass", async () => {
  const data = JSON.parse(await readFile("conformance/registry.json", "utf8")) as {
    semver: Array<{ a: string; b: string; expected: number }>;
    feeds: Array<{ name: string; input: unknown; ok: boolean }>;
  };
  for (const s of data.semver) {
    assert.equal(compareVersions(s.a, s.b), s.expected, `compareVersions(${s.a}, ${s.b})`);
  }
  for (const f of data.feeds) {
    assert.equal(validateRegistryFeed(f.input).ok, f.ok, f.name);
  }
});

test("conformance: sdk.json vectors pass", async () => {
  const data = JSON.parse(await readFile("conformance/sdk.json", "utf8")) as {
    base64: Array<{ text: string; encoded: string }>;
    sha256: Array<{ text: string; hex: string }>;
    hmacSha256: Array<{ key: string; message: string; hex: string }>;
    query: Array<{ input: string; expected: Record<string, string> }>;
    buildUrl: Array<{ base: string; params: Record<string, string>; expected: string }>;
    m3u8: Array<{
      name: string;
      baseUrl: string;
      playlist: string;
      kind: "master" | "media";
      isLive?: boolean;
      segmentCount?: number;
      variantCount?: number;
      firstUrl: string;
    }>;
    aesCbc: Array<{
      name: string;
      keyHex: string;
      ivHex: string;
      plaintext: string;
      ciphertextHex: string;
    }>;
    aesCtr: Array<{
      name: string;
      keyHex: string;
      counterHex: string;
      plaintext: string;
      ciphertextHex: string;
    }>;
    pbkdf2Sha256: Array<{
      password: string;
      salt: string;
      iterations: number;
      keyLenBytes: number;
      hex: string;
    }>;
    resolveUrl: Array<{ ref: string; base: string; expected: string }>;
    parseSetCookie: Array<{ header: string[]; expected: Record<string, string> }>;
    mpd: Array<{
      name: string;
      baseUrl: string;
      xml: string;
      isLive: boolean;
      durationSeconds: number;
      videoCount: number;
      audioCount: number;
      subtitleCount: number;
      firstSubtitleUrl: string;
    }>;
    subtitles: Array<{
      name: string;
      srt: string;
      cueCount: number;
      firstStartMs: number;
      firstEndMs: number;
      vttContains: string;
    }>;
  };
  for (const b of data.base64) {
    assert.equal(base64Encode(b.text), b.encoded);
    assert.equal(base64Decode(b.encoded), b.text);
  }
  for (const h of data.sha256) {
    assert.equal(sha256HexPure(h.text), h.hex);
  }
  for (const hm of data.hmacSha256) {
    assert.equal(hmacSha256Hex(hm.key, hm.message), hm.hex);
  }
  for (const q of data.query) {
    assert.deepEqual(parseQueryString(q.input), q.expected);
  }
  for (const u of data.buildUrl) {
    assert.equal(buildUrl(u.base, u.params), u.expected);
  }
  for (const m of data.m3u8) {
    const parsed = parseM3u8(m.playlist, m.baseUrl);
    assert.equal(parsed.kind, m.kind, m.name);
    if (parsed.kind === "media") {
      assert.equal(parsed.isLive, m.isLive, m.name);
      assert.equal(parsed.segments.length, m.segmentCount, m.name);
      assert.equal(parsed.segments[0]?.url, m.firstUrl, m.name);
    } else {
      assert.equal(parsed.variants.length, m.variantCount, m.name);
      assert.equal(parsed.variants[0]?.url, m.firstUrl, m.name);
    }
  }
  for (const c of data.aesCbc) {
    const key = hexDecode(c.keyHex);
    const iv = hexDecode(c.ivHex);
    const ct = aesCbcEncrypt(key, iv, utf8ToBytes(c.plaintext));
    assert.equal(hexEncode(ct), c.ciphertextHex, c.name);
    assert.equal(bytesToUtf8(aesCbcDecrypt(key, iv, ct)), c.plaintext, c.name);
  }
  for (const c of data.aesCtr) {
    const key = hexDecode(c.keyHex);
    const ctr = hexDecode(c.counterHex);
    const ct = aesCtrCrypt(key, ctr, utf8ToBytes(c.plaintext));
    assert.equal(hexEncode(ct), c.ciphertextHex, c.name);
    assert.equal(bytesToUtf8(aesCtrCrypt(key, ctr, ct)), c.plaintext, c.name);
  }
  for (const p of data.pbkdf2Sha256) {
    assert.equal(pbkdf2Sha256(p.password, p.salt, p.iterations, p.keyLenBytes), p.hex);
  }
  for (const r of data.resolveUrl) {
    assert.equal(resolveUrl(r.ref, r.base), r.expected);
  }
  for (const ck of data.parseSetCookie) {
    assert.deepEqual(parseSetCookie(ck.header), ck.expected);
  }
  for (const m of data.mpd) {
    const parsed = parseMpd(m.xml, m.baseUrl);
    assert.equal(parsed.isLive, m.isLive, m.name);
    assert.equal(parsed.durationSeconds, m.durationSeconds, m.name);
    assert.equal(parsed.video.length, m.videoCount, m.name);
    assert.equal(parsed.audio.length, m.audioCount, m.name);
    assert.equal(parsed.subtitles.length, m.subtitleCount, m.name);
    assert.equal(parsed.subtitles[0]?.baseUrl, m.firstSubtitleUrl, m.name);
  }
  for (const sub of data.subtitles) {
    const cues = parseSubtitles(sub.srt);
    assert.equal(cues.length, sub.cueCount, sub.name);
    assert.equal(cues[0]?.startMs, sub.firstStartMs, sub.name);
    assert.equal(cues[0]?.endMs, sub.firstEndMs, sub.name);
    const vtt = srtToVtt(sub.srt);
    assert.ok(vtt.startsWith("WEBVTT"), sub.name);
    assert.ok(vtt.includes(sub.vttContains), sub.name);
  }
});

test("conformance: compat.json vectors pass", async () => {
  const data = JSON.parse(await readFile("conformance/compat.json", "utf8")) as {
    stremioManifest: Array<{
      name: string;
      baseUrl: string;
      input: unknown;
      ok: boolean;
      expectedDomain?: string;
    }>;
    stremioStreams: Array<{
      name: string;
      input: unknown;
      ok: boolean;
      expectedCount?: number;
      firstFormat?: string;
    }>;
    vegaStreams: Array<{
      name: string;
      input: unknown;
      ok: boolean;
      expectedCount?: number;
      firstFormat?: string;
    }>;
    nuvioStreams: Array<{
      name: string;
      input: unknown;
      ok: boolean;
      expectedCount?: number;
      firstQuality?: string;
    }>;
  };
  for (const m of data.stremioManifest) {
    const res = adaptStremioManifest(m.input, m.baseUrl);
    assert.equal(res.ok, m.ok, m.name);
    if (res.ok && m.expectedDomain) {
      assert.deepEqual(res.manifest.domains, [m.expectedDomain], m.name);
    }
  }
  for (const s of data.stremioStreams) {
    const res = stremioStreamsToSourceResults(s.input);
    assert.equal(res.ok, s.ok, s.name);
    if (res.ok && s.expectedCount !== undefined) {
      assert.equal(res.results.length, s.expectedCount, s.name);
    }
    if (res.ok && s.firstFormat) {
      assert.equal(res.results[0]?.format, s.firstFormat, s.name);
    }
  }
  for (const v of data.vegaStreams) {
    const res = adaptVegaStreams(v.input);
    assert.equal(res.ok, v.ok, v.name);
    if (res.ok && v.expectedCount !== undefined) {
      assert.equal(res.results.length, v.expectedCount, v.name);
    }
    if (res.ok && v.firstFormat) {
      assert.equal(res.results[0]?.format, v.firstFormat, v.name);
    }
  }
  for (const n of data.nuvioStreams) {
    const res = adaptNuvioStreams(n.input);
    assert.equal(res.ok, n.ok, n.name);
    if (res.ok && n.expectedCount !== undefined) {
      assert.equal(res.results.length, n.expectedCount, n.name);
    }
    if (res.ok && n.firstQuality) {
      assert.equal(res.results[0]?.quality, n.firstQuality, n.name);
    }
  }
});

test("conformance: settings.json vectors pass", async () => {
  const data = JSON.parse(await readFile("conformance/settings.json", "utf8")) as {
    manifests: Array<{ name: string; settings: unknown[]; ok: boolean }>;
    visibility: Array<{
      name: string;
      settings: PluginSetting[];
      values: Record<string, unknown>;
      expectedKeys: string[];
    }>;
  };
  for (const m of data.manifests) {
    const res = validateManifest({
      id: "conformance.settings",
      name: "Settings Test",
      version: "1.0.0",
      entry: "plugin.js",
      apiVersion: 2,
      settings: m.settings,
    });
    assert.equal(res.ok, m.ok, m.name);
  }
  for (const v of data.visibility) {
    const visible = resolveVisibleSettings(v.settings, v.values).map((s) => s.key);
    assert.deepEqual(visible, v.expectedKeys, v.name);
  }
});
