/**
 * Full cross-language conformance suite driven by `conformance/*.json`.
 * Any alternative implementation (e.g. StormStream Dart) can run these
 * exact same vectors to verify contract parity.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

import { validateManifest } from "../src/manifest.js";
import {
  classifyAddress,
  domainPatternMatches,
  isAddressAllowed,
} from "../src/network.js";
import { compareVersions, validateRegistryFeed } from "../src/registry.js";
import { normalizeSourceResults } from "../src/results.js";
import {
  base64Decode,
  base64Encode,
  buildUrl,
  hmacSha256Hex,
  parseM3u8,
  parseQueryString,
  sha256HexPure,
} from "../src/sdk.js";
import { isValidStoreKey, sanitizeStoreValue } from "../src/store.js";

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
});
