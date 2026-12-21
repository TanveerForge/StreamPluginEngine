/**
 * Tests for the v0.5.x next milestone:
 *  - Pure-JS DASH `.mpd` parser (`parseMpd`)
 *  - Pure-JS SRT/WebVTT subtitle parser & converter (`parseSubtitles`, `srtToVtt`)
 *  - Atomic, bounded `FileStoreBackend` (persistence, corruption recovery, traversal rejection)
 *  - CLI `run --store-dir`, `collection build`, and `verify` (registry + collection)
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

import { parseMpd, parseSubtitles, srtToVtt } from "../src/sdk.js";
import { FileStoreBackend } from "../src/store-file.js";

const execFileAsync = promisify(execFile);

test("parseMpd parses live/static DASH manifests and resolves relative BaseURLs", () => {
  const xml = `<?xml version="1.0"?>
    <MPD type="dynamic" minBufferTime="PT4S">
      <BaseURL>https://live.example.com/ch1/</BaseURL>
      <Period>
        <AdaptationSet mimeType="video/mp4" frameRate="30">
          <Representation id="hd" bandwidth="4500000" width="1280" height="720" codecs="avc1.4d401f"/>
        </AdaptationSet>
        <AdaptationSet contentType="audio" lang="es" mimeType="audio/mp4">
          <Representation id="a-es" bandwidth="96000" codecs="mp4a.40.2">
            <BaseURL>audio/es.m4a</BaseURL>
          </Representation>
        </AdaptationSet>
        <AdaptationSet contentType="text" lang="en" mimeType="application/ttml+xml">
          <Representation id="sub-en" bandwidth="1000">
            <BaseURL>../subs/en.ttml</BaseURL>
          </Representation>
        </AdaptationSet>
      </Period>
    </MPD>`;
  const parsed = parseMpd(xml);
  assert.equal(parsed.kind, "mpd");
  assert.equal(parsed.isLive, true);
  assert.equal(parsed.minBufferTimeSeconds, 4);
  assert.equal(parsed.video.length, 1);
  assert.equal(parsed.video[0]?.width, 1280);
  assert.equal(parsed.video[0]?.frameRate, "30");
  assert.equal(parsed.audio[0]?.language, "es");
  assert.equal(parsed.audio[0]?.baseUrl, "https://live.example.com/ch1/audio/es.m4a");
  assert.equal(parsed.subtitles[0]?.baseUrl, "https://live.example.com/subs/en.ttml");
});

test("parseSubtitles & srtToVtt handle BOM, CRLF, cues, and invalid blocks cleanly", () => {
  const srt = "\uFEFF1\r\n00:00:00,500 --> 00:00:02,000\r\nFirst line\r\n\r\nBAD BLOCK\r\n\r\n2\r\n00:00:05,000 --> 00:00:03,000\r\nReversed\r\n\r\n3\r\n00:01:02,050 --> 00:01:04,900\r\nSecond\r\n";
  const cues = parseSubtitles(srt);
  assert.equal(cues.length, 2);
  assert.deepEqual(cues[0], { startMs: 500, endMs: 2000, text: "First line" });
  assert.deepEqual(cues[1], { startMs: 62050, endMs: 64900, text: "Second" });
  const vtt = srtToVtt(srt);
  assert.equal(
    vtt,
    "WEBVTT\n\n00:00:00.500 --> 00:00:02.000\nFirst line\n\n00:01:02.050 --> 00:01:04.900\nSecond\n",
  );
  assert.equal(srtToVtt(""), "WEBVTT\n");
});

test("FileStoreBackend persists atomically, recovers from corrupt JSON, and blocks traversal", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "spe-fstore-"));
  try {
    const store = new FileStoreBackend({ directory: dir, maxFileBytes: 4096 });
    assert.deepEqual(await store.load("demo.plugin"), {});

    await store.save("demo.plugin", { counter: 7, theme: "dark" });
    assert.deepEqual(await store.load("demo.plugin"), { counter: 7, theme: "dark" });

    // Overwrite atomically
    await store.save("demo.plugin", { counter: 8 });
    assert.deepEqual(await store.load("demo.plugin"), { counter: 8 });

    // Corrupt file returns {} rather than crashing load
    await writeFile(path.join(dir, "demo.plugin.json"), "{broken", "utf8");
    assert.deepEqual(await store.load("demo.plugin"), {});

    // Non-object JSON returns {}
    await writeFile(path.join(dir, "demo.plugin.json"), "[1,2,3]", "utf8");
    assert.deepEqual(await store.load("demo.plugin"), {});

    // Size cap rejects oversized write
    await assert.rejects(
      () => store.save("demo.plugin", { big: "x".repeat(5000) }),
      /maxFileBytes/,
    );

    // Path traversal / invalid IDs rejected
    await assert.rejects(() => store.load("../escape"), /Invalid pluginId/);
    await assert.rejects(() => store.save("a/b", { x: 1 }), /Invalid pluginId/);

    await store.delete("demo.plugin");
    assert.deepEqual(await store.load("demo.plugin"), {});
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("CLI supports run --store-dir, collection build, and verify", async () => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), "spe-cli-next-"));
  const cli = path.resolve("dist/src/cli.js");
  const pluginsRoot = path.join(workDir, "plugins");
  const pluginDir = path.join(pluginsRoot, "counter.demo");
  const storeDir = path.join(workDir, "store");
  const feedPath = path.join(workDir, "registry.json");
  const collPath = path.join(workDir, "collection.json");

  try {
    await execFileAsync(process.execPath, [cli, "init", "counter.demo", "--dir", pluginDir]);
    await writeFile(
      path.join(pluginDir, "plugin.js"),
      `export const plugin = {
        bump(context) {
          const n = (context.store.get("hits") || 0) + 1;
          context.store.set("hits", n);
          return n;
        },
      };\n`,
      "utf8",
    );

    const run1 = await execFileAsync(process.execPath, [
      cli,
      "run",
      "counter.demo",
      "bump",
      "--plugins-dir",
      pluginsRoot,
      "--store-dir",
      storeDir,
    ]);
    assert.match(run1.stdout, /Result: 1/);

    const run2 = await execFileAsync(process.execPath, [
      cli,
      "run",
      "counter.demo",
      "bump",
      "--plugins-dir",
      pluginsRoot,
      "--store-dir",
      storeDir,
    ]);
    assert.match(run2.stdout, /Result: 2/);

    // repo build + verify valid feed
    await execFileAsync(process.execPath, [
      cli,
      "repo",
      "build",
      pluginsRoot,
      "--base-url",
      "https://cdn.example/plugins",
      "--out",
      feedPath,
    ]);
    const vFeed = await execFileAsync(process.execPath, [cli, "verify", feedPath]);
    assert.match(vFeed.stdout, /VALID registry feed: 1 plugin\(s\), 1 with manifestSha256/);

    // collection build + verify valid collection
    await execFileAsync(process.execPath, [
      cli,
      "collection",
      "build",
      collPath,
      "--name",
      "Demo Hub",
      "--repos",
      "https://a.example/registry.json,https://b.example/registry.json",
    ]);
    const vColl = await execFileAsync(process.execPath, [cli, "verify", collPath]);
    assert.match(vColl.stdout, /VALID collection: Demo Hub \(2 repositories\)/);

    // Tampered feed fails verify with exit code 1
    const feedObj = JSON.parse(await readFile(feedPath, "utf8")) as {
      plugins: Array<{ sha256: string }>;
    };
    feedObj.plugins[0]!.sha256 = "not-a-sha256";
    await writeFile(feedPath, JSON.stringify(feedObj), "utf8");
    await assert.rejects(
      () => execFileAsync(process.execPath, [cli, "verify", feedPath]),
    );
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});
