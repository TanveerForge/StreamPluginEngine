# StreamPluginEngine

Lightweight, cross-platform JavaScript/TypeScript plugin engine for media and streaming applications. This repository contains the **engine only** — no UI, browser automation, anti-bot bypass, or media-player app.

- **Version:** `0.5.0` (`ENGINE_API_VERSION = 2`)
- **License:** MIT
- **Public surface:** `122` exports across `15` subpath modules (`package.json`)
- **Verification:** `368/368` offline deterministic tests + `9` cross-language `conformance/*.json` suites
- **Mandatory runtime deps:** QuickJS/Wasm (`quickjs-emscripten`) + HTML parser stack (`htmlparser2`, `css-select`, `dom-serializer`, `domhandler`, `domutils`)

## Highlights

- **Sandboxed QuickJS/Wasm execution (`src/runtime.ts`)** — one isolated QuickJS runtime per plugin, heap cap (`memoryLimitBytes`), CPU deadline (`timeoutMs`), realpath-contained relative imports, and opt-in `AbortSignal` cancellation + `ExecutionTrace` profiling.
- **Zero-copy HTML handles + batch DOM ops (`src/parsing.ts`)** — `parse` → `select` / `selectOne` → `extractMany(handles, fields?)` / `text` / `attr` backed by a compiled selector LRU cache. The document tree never crosses the Wasm boundary (`extractMany x20` runs **0.44 ms**, **11× faster** than v1 tree passing). Also ships `createHtmlHelper` (`$`) for Cheerio-style authoring over integer handles.
- **Controlled IP-pinned HTTP (`src/http.ts`, `src/network.ts`)** — SSRF policy on every redirect hop, enforced manifest `domains` + `mirrors` allowlists, bounded `DnsCache` pinning validated IPs on pooled keep-alive agents, capped `gzip`/`deflate`/`br` decompression, cross-origin `Authorization`/`Cookie` stripping, `POST`→`GET` body-header stripping, per-plugin in-flight request cap (default `8`), and opt-in scoped GET caching + singleflight dedup (skipping `Set-Cookie` and `Vary: *`).
- **Sync-read persistent store (`src/store.ts`, `src/store-file.ts`)** — `context.store` reads synchronously from a host-side map with a per-call in-guest read cache (**100 reads in 0.12 ms**) and persists once per call. Includes declarative `settings[]` (`group`, `placeholder`, `min`, `max`, `step`, cycle-checked `visibleWhen`, `resolveVisibleSettings()`) and an atomic JSON `FileStoreBackend` for Node/desktop/CLI hosts.
- **Parallel fan-out & ranking (`src/coordinator.ts`)** — `collectSources()` and progressive `collectSourcesStream()` with `softTimeoutMs`, bounded concurrency, per-plugin error isolation, URL deduplication, `rankSources()` weighted scoring, `PluginReliabilityTracker`, `MirrorHealthTracker`, opt-in `probeTopSources()`, and lazy LRU `PluginPool`.
- **Verified registry & multi-repo collections (`src/registry.ts`)** — `PluginRegistry` requires `sha256` (plus optional `manifestSha256` and per-file `files[].sha256`), validates `apiVersion` before writing, performs atomic rollback-safe installs, supports `fetchMirrorDelta()`, parallel error-isolated `loadCollection()`, and batch `updateAll()`.
- **Pure-JS Media & Crypto SDK (`src/sdk.ts`) + Opt-in Native OpenSSL (`src/crypto-host.ts`)** — zero-Node-dep HLS `parseM3u8`, DASH `parseMpd`, `parseSubtitles` / `srtToVtt`, UTF-8 Base64, hex/UTF-8, SHA-256, HMAC-SHA-256, AES-128/192/256-CBC/CTR, PBKDF2-SHA-256, `constantTimeEqual`, RFC 3986 `resolveUrl`, `buildUrl`, `parseQueryString`, `parseSetCookie`, and `createHtmlHelper`. Setting `enableNativeCrypto: true` (default `false`) attaches bounded OpenSSL-accelerated `context.crypto` (**~90× faster** AES-CBC, **~46× faster** PBKDF2).
- **Zero-I/O Ecosystem Adapters (`src/compat.ts`)** — `isStremioManifest`, `adaptStremioManifest`, `stremioStreamsToSourceResults`, `stremioMetasToSourceResults`, `adaptVegaStreams`, `adaptVegaSettings`, and `adaptNuvioStreams`, all routing through `validateManifest()` and `normalizeSourceResults()`.
- **Developer CLI (`spe`, `src/cli.ts`)** — `init`, `validate`, `test`, `run`, `list`, `pack`, `repo build`, `collection build`, `verify`, `dev`, and `bundle`.

## Quick start

```bash
npm ci
npm run typecheck                            # tsc --noEmit (strict)
npm run lint                                 # ESLint (type-aware)
npm test                                     # 368 tests, offline, deterministic
npm run bench                                # developer benchmark suite
```

```js
import {
  FileStoreBackend,
  PluginCoordinator,
  PluginLoader,
  PluginRuntime,
} from "stream-plugin-engine";

const runtime = new PluginRuntime({
  storeBackend: new FileStoreBackend({ directory: "./plugin-data" }),
});
const loader = new PluginLoader();
const raw = await loader.loadPlugin("./plugins/example-media");
const loaded = await runtime.loadPlugin(raw);

if (loaded.ok) {
  const coordinator = new PluginCoordinator(runtime, { concurrency: 4 });
  const { results, outcomes, stats } = await coordinator.collectSources([loaded.plugin]);
  console.log({ count: results.length, stats, outcomes });
}

runtime.shutdown();
```

## Project layout

All source and test files are named after what they implement — no phase numbers or temporary milestone names.

### Source modules (`src/`)

| File | Responsibility |
| --- | --- |
| `src/index.ts` | Main package entry point (`122` exports) |
| `src/types.ts` | Shared manifest, runtime, execution, settings, and result types |
| `src/manifest.ts` | Manifest schema validation, `apiVersion` check, `mirrors[]`, `providers[]`, `settings[]` & `visibleWhen` cycle checks |
| `src/loader.ts` | Directory discovery, `realpath` symlink confinement, manifest loading |
| `src/manager.ts` | Multi-plugin discovery and lookup (`PluginManager`) |
| `src/runtime.ts` | Sandboxed QuickJS/Wasm execution, `PluginPool`, capability bridge, `AbortSignal`, `ExecutionTrace` |
| `src/http.ts` | `HttpClient`, IP-pinned pooling, capped decompression, redirect sanitization, opt-in GET cache & singleflight |
| `src/network.ts` | SSRF target classification, `DnsCache`, wildcard domain & mirror allowlists |
| `src/parsing.ts` | Host-side JSON/HTML parser, CSS selector LRU cache, handle-based DOM operations, depth/node/result caps |
| `src/parsing-types.ts` | Guest-facing `context.json` and `context.html` (v1 & v2 handle) TypeScript contracts |
| `src/results.ts` | `normalizeSourceResults()` validation, URL canonicalization, deduplication, header denylist, rich playback metadata |
| `src/coordinator.ts` | `PluginCoordinator`, `collectSourcesStream()`, `rankSources()`, `PluginReliabilityTracker`, `MirrorHealthTracker`, `probeTopSources()` |
| `src/store.ts` | Pure-JS `PluginStore`, quotas, bounds checks, `resolveVisibleSettings()` |
| `src/store-file.ts` | Atomic temp+rename JSON `FileStoreBackend` for Node/desktop/CLI hosts |
| `src/registry.ts` | `PluginRegistry`, verified single/multi-file bundles, `fetchMirrorDelta()`, `loadCollection()`, `updateAll()` |
| `src/sdk.ts` | Pure-JS zero-Node-dep utilities (HLS/DASH/SRT-VTT, AES-CBC/CTR, PBKDF2, SHA-256/HMAC, Base64, URL/cookie, `$` helper) |
| `src/compat.ts` | Zero-I/O Stremio, Vega, and Nuvio manifest/stream/settings adapters |
| `src/crypto-host.ts` | Opt-in OpenSSL-backed host crypto surface with strict input/iteration limits |
| `src/cli.ts` | `spe` developer and repository management CLI |

### Directories

```text
src/            Engine source modules (see table above)
conformance/    9 cross-language JSON suites (manifest, domains, results, network, store, registry, sdk, compat, settings)
tests/          28 test suites matching source modules (unit, sandbox, security, HTTP, CLI, conformance)
benchmarks/     Checked-in benchmark snapshots (v0.3.0.txt, v0.4.0.txt, v0.5.0.txt)
tools/          Developer-only benchmark harness and test runner
plugins/        Offline example plugins (example, example-media)
.github/        CI (Linux/Windows/macOS, Node 20/22/24) and release workflows
```

### Package subpath exports

`stream-plugin-engine` exposes `"."` plus focused subpaths:
`./manifest`, `./loader`, `./manager`, `./runtime`, `./http`, `./network`,
`./parsing`, `./results`, `./coordinator`, `./store`, `./store-file`,
`./registry`, `./sdk`, `./compat`, and `./crypto`.

> **Backward compatibility note:** Legacy runtime constants (`PHASE5_LIMITS`, `PHASE5_ERROR_CODES`, `Phase5Error`, `PHASE5_JSON_GUEST_SOURCE`) remain exported alongside the primary names (`PARSING_LIMITS`, `PARSING_ERROR_CODES`, `ParsingError`, `JSON_GUEST_SOURCE`).

## Writing a plugin

A plugin is a directory containing `manifest.json` and an ES-module entry file:

```json
{
  "id": "example.source",
  "name": "Example Source",
  "version": "1.0.0",
  "entry": "plugin.js",
  "apiVersion": 2,
  "domains": ["example.com"],
  "mirrors": ["example.com", "mirror.example.net"],
  "settings": [
    {
      "key": "baseHost",
      "type": "mirror",
      "default": "example.com",
      "group": "Network"
    },
    {
      "key": "customTimeout",
      "type": "boolean",
      "default": false,
      "group": "Advanced"
    },
    {
      "key": "timeoutSec",
      "type": "number",
      "default": 10,
      "min": 2,
      "max": 60,
      "step": 2,
      "visibleWhen": { "key": "customTimeout", "equals": true }
    }
  ]
}
```

Use `apiVersion: 2` to get integer DOM handles (`parse` → `select` / `selectOne` → `extractMany` / `text` / `attr`) so the document tree never enters QuickJS:

```js
export const plugin = {
  async sources(request, context) {
    const host = context.store.get("baseHost", "example.com");
    const res = await context.http.get(`https://${host}/catalog`);
    const doc = context.html.parse(res.body);
    const links = context.html.select(doc, "a.stream-link");
    const rows = context.html.extractMany(links, ["text", "href"]);

    return rows.map((row, idx) => ({
      id: `item-${idx}`,
      title: row.text || `Stream ${idx}`,
      type: "source",
      url: row.href,
      format: "m3u8",
      headers: { Referer: `https://${host}/` },
    }));
  },
};
```

## Capabilities & limits

| Capability | Guest surface | Key limits & controls |
| --- | --- | --- |
| `http` | `get`, `getJson`, `request` | `http`/`https` only, SSRF blocked on every hop, `domains` + `mirrors` allowlist enforced, `10 MiB` body & decoded gzip/deflate/br cap, `10` redirects max, `8` in-flight requests/plugin |
| `json` | `parse`, `stringify` | Synchronous guest-native wrapper, `5 MiB` input/output cap, throws `{ code, message }` |
| `html` (v2) | `parse`, `select`, `selectOne`, `extract`, `extractMany`, `text`, `attr` | Data-only (no scripts/resources), `5 MiB` HTML, `50,000` nodes, `1,000` matches, bounded per-call handle table |
| `store` | `get`, `set`, `has`, `delete`, `keys`, `all` | Sync reads, 1 persist/call, `256` keys, `4 KiB`/value, `64 KiB`/plugin, depth `8`, refuses prototype-polluting keys & nested functions, enforces `mirror` & numeric `min`/`max` |
| `crypto` (opt-in) | `sha256`, `hmacSha256`, `aesCbcEncrypt`, `aesCbcDecrypt`, `aesCtrCrypt`, `pbkdf2Sha256`, `base64Encode`, `base64Decode`, `constantTimeEqual` | **Off by default** (`enableNativeCrypto: false`); `1 MiB` input cap, `100,000` max PBKDF2 iterations, `128 B` derived key cap, strict PKCS#7 padding check |
| `log` / `manifest` | `context.log(...)`, `context.manifest` | Structured logger callback; read-only manifest metadata |

## Result pipeline (`src/results.ts`)

Plugins return raw objects or arrays; the host calls `normalizeSourceResults()` (automatically inside `PluginCoordinator.collectSources()` and `collectSourcesStream()`):

- Validates required fields (`id`, `title`, `type`, `url`) and rejects unsafe URL schemes.
- Canonicalizes URLs, removes duplicates, and trims display fields.
- Validates playback metadata: `format`, `quality`, `isLive`, `isDownload`, `bitrate`, `codec`, `hdr`, `audioLanguages`, `sizeBytes`, `skipTimings`, `subtitles[]`, and playback `headers` (strips CR/LF/NUL and hop-by-hop/forging header names).
- Rebuilds `metadata` cleanly to prevent prototype pollution.

## `spe` CLI

| Command | Purpose |
| --- | --- |
| `spe [list] [pluginsDir]` | List valid plugins and discovery problems |
| `spe run <id> <op> [jsonArgs] [--plugins-dir <dir>] [--store-dir <dir>] [--trace]` | Execute one capability (optionally persisting `context.store` via `FileStoreBackend` and printing `ExecutionTrace`) |
| `spe validate <pluginDir \| manifest.json>` | Validate manifest, domains, mirrors, providers, and settings (incl. conditional count) |
| `spe init <id> [--dir <dir>] [--template single\|multi]` | Scaffold a single-file or modular (`search`/`details`/`episodes`/`sources`) `apiVersion: 2` plugin |
| `spe test <pluginDir> [--fixture <file.json>] [--trace]` | Run offline fixture tests inside QuickJS (supports `expectError`) |
| `spe dev <pluginDir> [--port <port>] [--files a.js,lib/b.js]` | Serve a plugin locally with `realpath`-contained multi-file support |
| `spe bundle <entry.ts> [--out <plugin.js>]` | Bundle a TypeScript plugin via optional `esbuild` |
| `spe pack <pluginDir> --base-url <url> [--files ... \| --auto-files] [--out <file>] [--tags a,b]` | Build a verified single-plugin registry feed with `sha256` + `manifestSha256` |
| `spe repo build <pluginsDir> --base-url <url> [--out <file>]` | Build a verified multi-plugin `registry.json` feed from a directory |
| `spe collection build <outFile> --repos <u1,u2,...> [--name <name>]` | Generate a validated multi-repository collection manifest |
| `spe verify <registry.json \| collection.json>` | Validate schema, hashes, and duplicate `id@version` entries (exits `1` on error) |
| `spe --help \| --version` | Print usage or `spe 0.5.0 (apiVersion 2)` |

## Ecosystem comparison

| Capability | Nuvio | SkyStream | Vega | StreamPluginEngine |
| --- | --- | --- | --- | --- |
| Sandbox | in-app Hermes | QuickJS | in-app Hermes | QuickJS/Wasm, per-plugin heap + deadline |
| HTML parsing | cheerio in-guest | QuickJS + cheerio | cheerio in-guest | Handle-based host capability (**tree never enters guest**) + `$` helper |
| Persistent storage | settings | `getPreference`/`setPreference` | `kvStore` (async/call) | `context.store` (**sync reads, 1 persist/call**) + atomic `FileStoreBackend` |
| Declarative settings | Yes | Yes | Yes | `settings[]` with `mirror`, `select`, `group`, `min`/`max`/`step`, cycle-checked `visibleWhen` |
| Mirrors & sub-providers | — | Yes | Custom setting | `mirrors[]` (enforced HTTP allowlist) + `providers[]` |
| Distribution & integrity | Raw URL | `repo.json` / `.sky` | Repo `manifest.json` | Required `sha256`, `manifestSha256`, `files[]`, mirror deltas, collections, atomic rollback-safe install |
| Network policy | app-level | — | Unbounded `axios` | SSRF policy on every hop, IP pinning, enforced manifest domains, per-plugin in-flight cap |
| Streaming fan-out & ranking | — | — | — | `collectSourcesStream()`, `softTimeoutMs`, `rankSources()`, reliability & mirror trackers, `PluginPool` |
| Media & crypto SDK | partial | native AES | partial | Pure-JS HLS/DASH/SRT-VTT/AES/PBKDF2 + opt-in OpenSSL host offload |
| Compatibility adapters | — | Yes | — | Zero-I/O Stremio, Vega, and Nuvio adapters routed through validation |
| Conformance & CLI | — | `skystream-tools` | `vega-providers` | `9` cross-language JSON suites + full `spe` CLI |

## Benchmarks (`benchmarks/v0.5.0.txt`)

Measured on Node `v20.20.2`, Linux x64, local static/loopback fixtures (`npm run bench`):

| Benchmark | Result | Notes |
| --- | --- | --- |
| `html.extract x20` (v1 tree vs v2 handles) | `4.90 ms` → `0.97 ms` | **5.0× faster** |
| `html.extractMany x20 [text,href]` (v2 projected) | **`0.44 ms/op`** | **11.0× faster** than v1 |
| `100x context.store.get` (sync cached reads) | **`0.12 ms/op`** | `8,294 ops/s` |
| `HttpClient.request` (cached GET hit) | **`0.0025 ms/op`** | `407,166 ops/s` |
| `PluginPool.execute` (warm hit) | **`0.0536 ms/op`** | `18,664 ops/s` |
| `PluginCoordinator` (4 plugins, 120 ms latency) | `489 ms` → **`124 ms`** | **3.95× faster** |
| `sdk: parseM3u8` (master playlist) | **`0.0174 ms/op`** | `57,549 ops/s` |
| `sdk: parseMpd` (DASH manifest) | **`0.0168 ms/op`** | `59,654 ops/s` |
| `sdk: srtToVtt` (50 cues) | **`0.0932 ms/op`** | `10,731 ops/s` |
| AES-128-CBC enc+dec (592 B, pure-JS vs OpenSSL) | `1.38 ms` → **`0.0154 ms`** | **89.8× faster** (opt-in) |
| PBKDF2-SHA-256 (1,000 iter, pure-JS vs OpenSSL) | `14.82 ms` → **`0.324 ms`** | **45.7× faster** (opt-in) |

## Security & explicit non-goals

QuickJS/Wasm provides **engine-level in-process isolation**, not an OS-level security boundary. See `SECURITY.md` for the full threat model.

Explicitly out of scope:
- Media playback or downloading
- Headless browser automation
- CAPTCHA, Cloudflare, DRM, or authentication bypasses
- Site-specific video-host extractors

## Documentation

- `ARCHITECTURE.md` — runtime architecture, limits, and design rationale
- `SECURITY.md` — threat model, controls, and vulnerability reporting
- `INTEGRATION.md` — StormStream (Flutter/Dart) integration and `conformance/` parity guide
- `CONTRIBUTING.md` — development workflow and contribution guidelines
- `CHANGELOG.md` — release history
