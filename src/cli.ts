#!/usr/bin/env node
/**
 * CLI (`spe`) for StreamPluginEngine.
 *
 * Commands:
 *   spe [list] [pluginsDir] [--plugins-dir <dir>]
 *   spe run <pluginId> <operation> [jsonArgs] [--plugins-dir <dir>] [--trace]
 *   spe validate <pluginDir | manifest.json>
 *   spe init <pluginId> [--dir <targetDir>]
 *   spe pack <pluginDir> --base-url <url> [--files a.js,lib/b.js] [--out <file>] [--tags a,b]
 *   spe test <pluginDir> [--fixture <file.json>] [--trace]
 *   spe dev <pluginDir> [--port <port>] [--files a.js,lib/b.js]
 *   spe bundle <entry.ts> [--out <plugin.js>]
 *   spe --help | --version
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

import { ENGINE_API_VERSION, validateManifest } from "./manifest.js";
import { PluginLoader } from "./loader.js";
import { PluginManager } from "./manager.js";
import {
  REGISTRY_COLLECTION_FORMAT,
  REGISTRY_COLLECTION_VERSION,
  REGISTRY_FEED_FORMAT,
  REGISTRY_FEED_VERSION,
  createRegistryEntry,
  validateRegistryCollection,
  validateRegistryFeed,
} from "./registry.js";
import { normalizeSourceResults } from "./results.js";
import { PluginRuntime } from "./runtime.js";
import { FileStoreBackend } from "./store-file.js";

const RULE = "─".repeat(24);
const CLI_VERSION = "0.5.0";

const HELP_TEXT = `StreamPluginEngine CLI (spe ${CLI_VERSION}, API v${ENGINE_API_VERSION})

Usage:
  spe [list] [pluginsDir] [--plugins-dir <dir>]
  spe run <pluginId> <operation> [jsonArgs] [--plugins-dir <dir>] [--store-dir <dir>] [--trace]
  spe validate <pluginDir | manifest.json>
  spe init <pluginId> [--dir <targetDir>] [--template single|multi]
  spe pack <pluginDir> --base-url <url> [--files a.js,lib/b.js | --auto-files] [--out <file>] [--tags a,b]
  spe repo build <pluginsDir> --base-url <url> [--out <file>]
  spe collection build <outFile> --repos <url1,url2,...> [--name <name>]
  spe verify <registry.json | collection.json>
  spe test <pluginDir> [--fixture <file.json>] [--trace]
  spe dev <pluginDir> [--port <port>] [--files a.js,lib/b.js]
  spe bundle <entry.ts> [--out <plugin.js>]
  spe --help | -h
  spe --version | -v
`;

interface ParsedFlags {
  positional: string[];
  pluginsDir?: string;
  storeDir?: string;
  dir?: string;
  template?: string;
  baseUrl?: string;
  out?: string;
  tags?: string;
  files?: string;
  repos?: string;
  name?: string;
  autoFiles: boolean;
  fixture?: string;
  port?: number;
  portInvalid?: string;
  trace: boolean;
  help: boolean;
  version: boolean;
}

/**
 * Extract recognized CLI flags. Unknown flags stay in `positional` so
 * existing invocations remain unaffected.
 */
function extractFlags(args: string[]): ParsedFlags {
  const positional: string[] = [];
  const flags: ParsedFlags = {
    positional,
    autoFiles: false,
    trace: false,
    help: false,
    version: false,
  };

  const takeValue = (arg: string, i: number, name: string): { val?: string; skip: boolean } => {
    if (arg === name) {
      const next = args[i + 1];
      return next !== undefined ? { val: next, skip: true } : { skip: false };
    }
    if (arg.startsWith(`${name}=`)) {
      return { val: arg.slice(name.length + 1), skip: false };
    }
    return { skip: false };
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === "--help" || arg === "-h") {
      flags.help = true;
      continue;
    }
    if (arg === "--version" || arg === "-v") {
      flags.version = true;
      continue;
    }
    if (arg === "--trace") {
      flags.trace = true;
      continue;
    }
    if (arg === "--auto-files") {
      flags.autoFiles = true;
      continue;
    }
    const pd = takeValue(arg, i, "--plugins-dir");
    if (pd.val !== undefined) {
      flags.pluginsDir = pd.val;
      if (pd.skip) i += 1;
      continue;
    }
    const sd = takeValue(arg, i, "--store-dir");
    if (sd.val !== undefined) {
      flags.storeDir = sd.val;
      if (sd.skip) i += 1;
      continue;
    }
    const rp = takeValue(arg, i, "--repos");
    if (rp.val !== undefined) {
      flags.repos = rp.val;
      if (rp.skip) i += 1;
      continue;
    }
    const nm = takeValue(arg, i, "--name");
    if (nm.val !== undefined) {
      flags.name = nm.val;
      if (nm.skip) i += 1;
      continue;
    }
    const dr = takeValue(arg, i, "--dir");
    if (dr.val !== undefined) {
      flags.dir = dr.val;
      if (dr.skip) i += 1;
      continue;
    }
    const tp = takeValue(arg, i, "--template");
    if (tp.val !== undefined) {
      flags.template = tp.val;
      if (tp.skip) i += 1;
      continue;
    }
    const bu = takeValue(arg, i, "--base-url");
    if (bu.val !== undefined) {
      flags.baseUrl = bu.val;
      if (bu.skip) i += 1;
      continue;
    }
    const ot = takeValue(arg, i, "--out");
    if (ot.val !== undefined) {
      flags.out = ot.val;
      if (ot.skip) i += 1;
      continue;
    }
    const tg = takeValue(arg, i, "--tags");
    if (tg.val !== undefined) {
      flags.tags = tg.val;
      if (tg.skip) i += 1;
      continue;
    }
    const fl = takeValue(arg, i, "--files");
    if (fl.val !== undefined) {
      flags.files = fl.val;
      if (fl.skip) i += 1;
      continue;
    }
    const fx = takeValue(arg, i, "--fixture");
    if (fx.val !== undefined) {
      flags.fixture = fx.val;
      if (fx.skip) i += 1;
      continue;
    }
    const pt = takeValue(arg, i, "--port");
    if (pt.val !== undefined) {
      const parsed = Number(pt.val);
      if (Number.isInteger(parsed) && parsed > 0 && parsed < 65536) {
        flags.port = parsed;
      } else {
        flags.portInvalid = pt.val;
      }
      if (pt.skip) i += 1;
      continue;
    }
    positional.push(arg);
  }
  return flags;
}

async function listPlugins(pluginsDirArg?: string): Promise<void> {
  const pluginsDir = path.resolve(pluginsDirArg ?? "plugins");
  const manager = new PluginManager();

  try {
    await manager.discoverPlugins(pluginsDir);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
    return;
  }

  const plugins = manager.listPlugins();
  console.log("Plugins");
  console.log(RULE);
  if (plugins.length === 0) console.log(`(no plugins found in ${pluginsDir})`);

  for (const plugin of plugins) {
    const manifest = plugin.manifest;
    if (!manifest) continue;
    console.log(manifest.name);
    console.log(`ID: ${manifest.id}`);
    console.log(`Version: ${manifest.version}`);
    console.log(`Status: ${plugin.status}`);
    console.log(`Enabled: ${plugin.enabled === false ? "no" : "yes"}`);
    if (manifest.domains && manifest.domains.length > 0) {
      console.log(`Domains (enforced): ${manifest.domains.join(", ")}`);
    }
    console.log("");
  }

  const problems = manager.getProblems();
  if (problems.length > 0) {
    console.log("Problems");
    console.log(RULE);
    for (const problem of problems) {
      console.log(problem.pluginPath);
      for (const error of problem.errors ?? []) console.log(`  - ${error}`);
      console.log("");
    }
  }
}

async function runPlugin(
  pluginId: string,
  operation: string,
  argsJson?: string,
  pluginsDirArg?: string,
  trace = false,
  storeDirArg?: string,
): Promise<void> {
  let args: unknown[] = [];
  if (argsJson !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(argsJson);
    } catch {
      console.error(
        'Invalid arguments: expected JSON — an array of arguments, e.g. ["query"], or a single value, e.g. "query"',
      );
      process.exitCode = 1;
      return;
    }
    args = Array.isArray(parsed) ? parsed : [parsed];
  }

  const pluginsDir = path.resolve(pluginsDirArg ?? "plugins");
  const manager = new PluginManager();
  try {
    await manager.discoverPlugins(pluginsDir);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
    return;
  }

  const found = manager.getPlugin(pluginId);
  if (!found || !found.manifest) {
    console.error(`Plugin not found: ${pluginId}`);
    process.exitCode = 1;
    return;
  }

  const runtime = new PluginRuntime({
    logger: (id, message) => console.log(`  [${id}] ${message}`),
    ...(storeDirArg
      ? { storeBackend: new FileStoreBackend({ directory: storeDirArg }) }
      : {}),
  });

  const manifest = found.manifest;
  const loadResult = await runtime.loadPlugin(found);
  if (!loadResult.ok) {
    console.log(`Plugin: ${manifest.name}`);
    console.log(`Operation: ${operation}`);
    console.log("Status: FAILURE");
    console.log(`Error: ${loadResult.error.type}: ${loadResult.error.message}`);
    process.exitCode = 1;
    runtime.shutdown();
    return;
  }

  const loaded = loadResult.plugin;
  if (!loaded.capabilities.includes(operation)) {
    console.log(`Plugin: ${manifest.name}`);
    console.log(`Operation: ${operation}`);
    console.log("Status: FAILURE");
    console.log(
      `Error: PLUGIN_CAPABILITY_NOT_FOUND: plugin exposes ${loaded.capabilities.join(", ")}`,
    );
    process.exitCode = 1;
    runtime.dispose(loaded);
    runtime.shutdown();
    return;
  }

  const result = await runtime.execute(loaded, operation, args, { trace });
  console.log(`Plugin: ${manifest.name}`);
  console.log(`Operation: ${operation}`);
  if (result.success) {
    console.log("Status: SUCCESS");
    console.log(`Result: ${JSON.stringify(result.value)}`);
    console.log(`Execution time: ${result.executionTimeMs.toFixed(2)} ms`);
  } else {
    console.log("Status: FAILURE");
    console.log(`Error: ${result.error.type}: ${result.error.message}`);
    console.log(`Execution time: ${result.executionTimeMs.toFixed(2)} ms`);
    process.exitCode = 1;
  }
  if (result.trace) {
    const t = result.trace;
    console.log("Trace");
    console.log(RULE);
    console.log(
      `  http: ${t.httpRequests} req, ${t.httpBytes} B, ${t.httpTimeMs.toFixed(2)} ms (${t.blockedDomains} blocked)`,
    );
    console.log(
      `  html: ${t.htmlParses} parses, ${t.htmlSelects} selects, ${t.htmlExtracts} extracts`,
    );
    console.log(`  total: ${t.durationMs.toFixed(2)} ms`);
  }

  runtime.dispose(loaded);
  runtime.shutdown();
}

async function validatePlugin(target: string): Promise<void> {
  const resolved = path.resolve(target);
  const targetStat = await stat(resolved).catch(() => null);

  console.log("Validate");
  console.log(RULE);
  console.log(`Target: ${resolved}`);

  if (!targetStat) {
    console.error(`Not found: ${resolved}`);
    process.exitCode = 1;
    return;
  }

  if (targetStat.isDirectory()) {
    const plugin = await new PluginLoader().loadPlugin(resolved);
    const manifest = plugin.manifest;
    if (manifest) {
      console.log(`ID: ${manifest.id}`);
      console.log(`Name: ${manifest.name}`);
      console.log(`Version: ${manifest.version}`);
      console.log(`Entry: ${manifest.entry}`);
      console.log(`API version: ${manifest.apiVersion ?? 1}`);
      console.log(
        `Domains (enforced): ${
          manifest.domains && manifest.domains.length > 0
            ? manifest.domains.join(", ")
            : "(none — unrestricted by the domain gate)"
        }`,
      );
      if (manifest.mirrors && manifest.mirrors.length > 0) {
        console.log(`Mirrors (enforced): ${manifest.mirrors.join(", ")}`);
      }
      if (manifest.providers && manifest.providers.length > 0) {
        console.log(`Providers: ${manifest.providers.map((p) => p.id).join(", ")}`);
      }
      if (manifest.settings && manifest.settings.length > 0) {
        const condCount = manifest.settings.filter((s) => s.visibleWhen !== undefined).length;
        console.log(
          `Settings: ${manifest.settings.length} declared${condCount > 0 ? ` (${condCount} conditional)` : ""}`,
        );
      }
    }
    if (plugin.status === "loaded") {
      console.log(`Status: OK (the engine can load this plugin)`);
      return;
    }
    console.log(`Status: FAILED`);
    console.log("Problems");
    console.log(RULE);
    for (const error of plugin.errors ?? []) console.log(`  - ${error}`);
    process.exitCode = 1;
    return;
  }

  const raw = await readFile(resolved, "utf8").catch(() => null);
  if (raw === null) {
    console.error(`Not readable: ${resolved}`);
    process.exitCode = 1;
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.error("Status: FAILED");
    console.error(`  - Not valid JSON`);
    process.exitCode = 1;
    return;
  }
  const result = validateManifest(parsed);
  if (result.ok) {
    console.log(`Status: OK (valid manifest, engine API version ${ENGINE_API_VERSION})`);
    return;
  }
  console.log("Status: FAILED");
  console.log("Problems");
  console.log(RULE);
  for (const error of result.errors) console.log(`  - ${error}`);
  process.exitCode = 1;
}

async function initPlugin(
  pluginId: string,
  dirArg?: string,
  template = "single",
): Promise<void> {
  if (template !== "single" && template !== "multi") {
    console.error(`Invalid template '${template}': expected 'single' or 'multi'`);
    process.exitCode = 1;
    return;
  }
  const targetDir = path.resolve(dirArg ?? path.join("plugins", pluginId));
  const manifest = {
    id: pluginId,
    name: pluginId,
    version: "1.0.0",
    entry: "plugin.js",
    apiVersion: ENGINE_API_VERSION,
    domains: ["example.com"],
  };
  const check = validateManifest(manifest);
  if (!check.ok) {
    console.error(`Invalid plugin id '${pluginId}': ${check.errors.join("; ")}`);
    process.exitCode = 1;
    return;
  }

  await mkdir(targetDir, { recursive: true });

  if (template === "multi") {
    await writeFile(
      path.join(targetDir, "search.js"),
      `export function search(queryOrContext, maybeContext) {
  const context = maybeContext || queryOrContext;
  const query = maybeContext ? queryOrContext : undefined;
  const html = query && typeof query.html === "string"
    ? query.html
    : '<a class="item" href="https://example.com/movie/1">Demo Movie</a>';
  const doc = context.html.parse(html);
  const rows = context.html.extractMany(context.html.select(doc, "a.item"), ["text", "href"]);
  return rows.map((row, idx) => ({
    id: "${pluginId}-search-" + idx,
    title: row.text || "Result " + idx,
    type: "search",
    url: row.href || "https://example.com/movie/" + idx,
  }));
}
`,
      "utf8",
    );
    await writeFile(
      path.join(targetDir, "details.js"),
      `export function getDetails(idOrContext, maybeContext) {
  const id = maybeContext ? idOrContext : "demo-1";
  return [{
    id: String(id),
    title: "Demo Details",
    type: "movie",
    url: "https://example.com/movie/" + encodeURIComponent(String(id)),
  }];
}
`,
      "utf8",
    );
    await writeFile(
      path.join(targetDir, "episodes.js"),
      `export function getEpisodes() {
  return [{
    id: "${pluginId}-ep-1",
    title: "Episode 1",
    type: "episode",
    url: "https://example.com/episode/1",
  }];
}
`,
      "utf8",
    );
    await writeFile(
      path.join(targetDir, "sources.js"),
      `export function sources(queryOrContext, maybeContext) {
  const context = maybeContext || queryOrContext;
  const query = maybeContext ? queryOrContext : undefined;
  const html = query && typeof query.html === "string"
    ? query.html
    : '<a class="item" href="https://example.com/stream.m3u8">Demo 1080p</a>';
  const doc = context.html.parse(html);
  const rows = context.html.extractMany(context.html.select(doc, "a.item"), ["text", "href"]);
  return rows.map((row, idx) => ({
    id: "${pluginId}-" + idx,
    title: row.text || "Stream " + idx,
    type: "source",
    url: row.href || "https://example.com/stream.m3u8",
    quality: "1080p",
    format: "m3u8",
  }));
}
`,
      "utf8",
    );
    await writeFile(
      path.join(targetDir, "plugin.js"),
      `// Modular apiVersion ${ENGINE_API_VERSION} plugin (Vega-style per-capability modules).
import { search } from "./search.js";
import { getDetails } from "./details.js";
import { getEpisodes } from "./episodes.js";
import { sources } from "./sources.js";

export const plugin = { search, getDetails, getEpisodes, sources };
`,
      "utf8",
    );
  } else {
    const pluginSource = `// StreamPluginEngine apiVersion ${ENGINE_API_VERSION} plugin template.
// Uses host-side HTML handles (parse -> select -> extractMany/text/attr)
// for maximum speed and zero guest tree allocation.
export const plugin = {
  sources(queryOrContext, maybeContext) {
    const context = maybeContext || queryOrContext;
    const query = maybeContext ? queryOrContext : undefined;
    const html = query && typeof query.html === "string"
      ? query.html
      : '<a class="item" href="https://example.com/stream.m3u8">Demo 1080p</a>';
    const doc = context.html.parse(html);
    const items = context.html.select(doc, "a.item");
    const rows = context.html.extractMany(items, ["text", "href"]);
    return rows.map((row, idx) => ({
      id: "${pluginId}-" + idx,
      title: row.text || "Stream " + idx,
      type: "source",
      url: row.href || "https://example.com/stream.m3u8",
      quality: "1080p",
      format: "m3u8",
    }));
  },
};
`;
    await writeFile(path.join(targetDir, "plugin.js"), pluginSource, "utf8");
  }

  const fixture = [
    {
      name: "demo offline source extraction",
      operation: "sources",
      args: [
        {
          html: '<a class="item" href="https://example.com/video.m3u8">Sample Stream</a>',
        },
      ],
      expectSources: true,
    },
  ];

  await writeFile(
    path.join(targetDir, "manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );
  await writeFile(
    path.join(targetDir, "fixture.json"),
    `${JSON.stringify(fixture, null, 2)}\n`,
    "utf8",
  );
  console.log(
    `Initialized apiVersion ${ENGINE_API_VERSION} (${template}) plugin at ${targetDir}`,
  );
}

async function readBundleFiles(
  pluginDir: string,
  entryName: string,
  filesArg?: string,
): Promise<Array<{ path: string; content: string }>> {
  if (!filesArg) return [];
  const rawList = filesArg
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (rawList.length === 0) return [];
  const realRoot = await realpath(pluginDir);
  const entryNorm = path.posix.normalize(entryName.replaceAll("\\", "/")).toLowerCase();
  const seen = new Set<string>();
  const out: Array<{ path: string; content: string }> = [];
  for (const raw of rawList) {
    if (raw.includes("\\") || raw.startsWith("/") || raw.split("/").some((p) => p === "..")) {
      throw new Error(`Invalid bundle file path '${raw}' (must be relative forward-slash path)`);
    }
    const norm = path.posix.normalize(raw);
    const lower = norm.toLowerCase();
    if (norm === "." || lower === "manifest.json" || lower === entryNorm) {
      throw new Error(`Bundle file '${raw}' collides with manifest.json or entry`);
    }
    if (seen.has(norm)) continue;
    seen.add(norm);
    const candidate = path.resolve(realRoot, norm);
    const realTarget = await realpath(candidate);
    const rel = path.relative(realRoot, realTarget);
    if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`Bundle file '${raw}' escapes the plugin directory`);
    }
    const content = await readFile(realTarget, "utf8");
    out.push({ path: norm, content });
  }
  return out;
}

function contentTypeFor(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".js" || ext === ".mjs") return "application/javascript";
  if (ext === ".json") return "application/json";
  return "text/plain; charset=utf-8";
}

async function discoverBundleFiles(
  pluginDir: string,
  entryName: string,
): Promise<Array<{ path: string; content: string }>> {
  const realRoot = await realpath(pluginDir);
  const entryNorm = path.posix.normalize(entryName.replaceAll("\\", "/")).toLowerCase();
  const out: Array<{ path: string; content: string }> = [];

  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const item of entries) {
      if (item.name.startsWith(".") || item.name === "node_modules") continue;
      const full = path.join(dir, item.name);
      if (item.isSymbolicLink()) continue;
      if (item.isDirectory()) {
        await walk(full);
        continue;
      }
      if (!item.isFile()) continue;
      const ext = path.extname(item.name).toLowerCase();
      if (ext !== ".js" && ext !== ".mjs") continue;
      const rel = path.relative(realRoot, full).split(path.sep).join("/");
      const lower = rel.toLowerCase();
      if (lower === "manifest.json" || lower === entryNorm) continue;
      out.push({ path: rel, content: await readFile(full, "utf8") });
    }
  };
  await walk(realRoot);
  out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return out;
}

async function packPlugin(
  pluginDirArg: string,
  baseUrl: string,
  outArg?: string,
  tagsArg?: string,
  filesArg?: string,
  autoFiles = false,
): Promise<void> {
  const pluginDir = path.resolve(pluginDirArg);
  const plugin = await new PluginLoader().loadPlugin(pluginDir);
  if (plugin.status !== "loaded" || !plugin.manifest || !plugin.entryPath) {
    console.error(`Cannot pack invalid plugin: ${(plugin.errors ?? []).join("; ")}`);
    process.exitCode = 1;
    return;
  }
  const manifestSource = await readFile(path.join(pluginDir, "manifest.json"), "utf8");
  const entrySource = await readFile(plugin.entryPath, "utf8");
  let files: Array<{ path: string; content: string }> = [];
  try {
    files = autoFiles
      ? await discoverBundleFiles(pluginDir, plugin.manifest.entry)
      : await readBundleFiles(pluginDir, plugin.manifest.entry, filesArg);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
    return;
  }
  const tags = tagsArg
    ? tagsArg
        .split(",")
        .map((t) => t.trim())
        .filter((t) => t.length > 0)
    : undefined;
  const entry = createRegistryEntry({
    manifest: plugin.manifest,
    entrySource,
    manifestSource,
    baseUrl,
    tags,
    files,
  });
  const feed = {
    format: REGISTRY_FEED_FORMAT,
    version: REGISTRY_FEED_VERSION,
    plugins: [entry],
  };
  const json = `${JSON.stringify(feed, null, 2)}\n`;
  if (outArg) {
    const outPath = path.resolve(outArg);
    await writeFile(outPath, json, "utf8");
    console.log(`Wrote registry feed with sha256 + manifestSha256 to ${outPath}`);
  } else {
    process.stdout.write(json);
  }
}

async function buildRepoFeed(
  pluginsDirArg: string,
  baseUrl: string,
  outArg?: string,
): Promise<void> {
  const pluginsDir = path.resolve(pluginsDirArg);
  const manager = new PluginManager();
  try {
    await manager.discoverPlugins(pluginsDir);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
    return;
  }
  const problems = manager.getProblems();
  if (problems.length > 0) {
    console.error(
      `Refusing to build repo feed with invalid plugins: ${problems.map((p) => p.pluginPath).join(", ")}`,
    );
    process.exitCode = 1;
    return;
  }
  const base = baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;
  const entries = [];
  for (const plugin of manager.listPlugins()) {
    if (!plugin.manifest || !plugin.entryPath) continue;
    const manifestSource = await readFile(path.join(plugin.pluginPath, "manifest.json"), "utf8");
    const entrySource = await readFile(plugin.entryPath, "utf8");
    const files = await discoverBundleFiles(plugin.pluginPath, plugin.manifest.entry);
    const folder = path.basename(plugin.pluginPath);
    entries.push(
      createRegistryEntry({
        manifest: plugin.manifest,
        entrySource,
        manifestSource,
        baseUrl: `${base}/${folder}`,
        files,
      }),
    );
  }
  if (entries.length === 0) {
    console.error(`No valid plugins found in ${pluginsDir}`);
    process.exitCode = 1;
    return;
  }
  const feed = {
    format: REGISTRY_FEED_FORMAT,
    version: REGISTRY_FEED_VERSION,
    plugins: entries,
  };
  const json = `${JSON.stringify(feed, null, 2)}\n`;
  if (outArg) {
    const outPath = path.resolve(outArg);
    await writeFile(outPath, json, "utf8");
    console.log(`Built repository feed (${entries.length} plugins) at ${outPath}`);
  } else {
    process.stdout.write(json);
  }
}

interface FixtureCase {
  name?: string;
  operation: string;
  args?: unknown[];
  expectSources?: boolean;
  expectError?: boolean | string;
  expect?: unknown;
}

async function testPlugin(
  pluginDirArg: string,
  fixtureArg?: string,
  showTrace = false,
): Promise<void> {
  const pluginDir = path.resolve(pluginDirArg);
  const plugin = await new PluginLoader().loadPlugin(pluginDir);
  if (plugin.status !== "loaded" || !plugin.manifest) {
    console.error(`Plugin failed validation: ${(plugin.errors ?? []).join("; ")}`);
    process.exitCode = 1;
    return;
  }
  const fixturePath = path.resolve(fixtureArg ?? path.join(pluginDir, "fixture.json"));
  let cases: FixtureCase[];
  try {
    const raw = JSON.parse(await readFile(fixturePath, "utf8")) as unknown;
    if (!Array.isArray(raw)) throw new Error("Fixture must be a JSON array");
    cases = raw as FixtureCase[];
  } catch (error) {
    console.error(
      `Could not load fixture '${fixturePath}': ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
    return;
  }

  const runtime = new PluginRuntime({
    logger: (id, message) => console.log(`  [${id}] ${message}`),
  });
  const loaded = await runtime.loadPlugin(plugin);
  if (!loaded.ok) {
    console.error(`Load failed: ${loaded.error.type}: ${loaded.error.message}`);
    runtime.shutdown();
    process.exitCode = 1;
    return;
  }

  let failed = 0;
  for (let i = 0; i < cases.length; i += 1) {
    const tc = cases[i]!;
    const label = tc.name ?? `${tc.operation} #${i + 1}`;
    const res = await runtime.execute(loaded.plugin, tc.operation, tc.args ?? [], {
      trace: showTrace,
    });
    const traceSuffix =
      showTrace && res.trace
        ? ` [http:${res.trace.httpRequests} html:${res.trace.htmlParses}/${res.trace.htmlSelects}/${res.trace.htmlExtracts}]`
        : "";
    if (tc.expectError !== undefined && tc.expectError !== false) {
      if (res.success) {
        failed += 1;
        console.log(`FAIL ${label}: expected error, got success${traceSuffix}`);
      } else if (typeof tc.expectError === "string" && res.error.type !== tc.expectError) {
        failed += 1;
        console.log(
          `FAIL ${label}: expected error ${tc.expectError}, got ${res.error.type}${traceSuffix}`,
        );
      } else {
        console.log(
          `PASS ${label} (expected ${res.error.type}, ${res.executionTimeMs.toFixed(2)} ms)${traceSuffix}`,
        );
      }
      continue;
    }
    if (!res.success) {
      failed += 1;
      console.log(`FAIL ${label}: ${res.error.type}: ${res.error.message}${traceSuffix}`);
      continue;
    }
    try {
      if (tc.expectSources) {
        const norm = normalizeSourceResults(res.value);
        if (!norm.ok) {
          throw new Error(`${norm.error.code}: ${norm.error.message}`);
        }
      }
      if ("expect" in tc) {
        assert.deepEqual(res.value, tc.expect);
      }
      console.log(`PASS ${label} (${res.executionTimeMs.toFixed(2)} ms)${traceSuffix}`);
    } catch (error) {
      failed += 1;
      console.log(
        `FAIL ${label}: ${error instanceof Error ? error.message : String(error)}${traceSuffix}`,
      );
    }
  }
  runtime.dispose(loaded.plugin);
  runtime.shutdown();
  console.log(`${cases.length - failed}/${cases.length} fixture checks passed`);
  if (failed > 0) process.exitCode = 1;
}

async function devServer(
  pluginDirArg: string,
  port = 3001,
  filesArg?: string,
): Promise<void> {
  const pluginDir = path.resolve(pluginDirArg);
  const plugin = await new PluginLoader().loadPlugin(pluginDir);
  if (plugin.status !== "loaded" || !plugin.manifest || !plugin.entryPath) {
    console.error(`Invalid plugin dir: ${(plugin.errors ?? []).join("; ")}`);
    process.exitCode = 1;
    return;
  }
  const manifest = plugin.manifest;
  const entryPath = plugin.entryPath;
  const manifestPath = path.join(pluginDir, "manifest.json");
  const realRoot = await realpath(pluginDir);

  const server = createServer((req, res) => {
    void (async () => {
      try {
        let reqPath: string;
        try {
          reqPath = decodeURIComponent((req.url ?? "/").split("?")[0]!);
        } catch {
          res.writeHead(400, { "content-type": "text/plain" });
          res.end("Bad request");
          return;
        }
        if (reqPath === "/registry.json") {
          const [manifestSource, entrySource] = await Promise.all([
            readFile(manifestPath, "utf8"),
            readFile(entryPath, "utf8"),
          ]);
          const freshManifest = validateManifest(JSON.parse(manifestSource));
          const activeManifest = freshManifest.ok ? freshManifest.manifest : manifest;
          const files = await readBundleFiles(pluginDir, activeManifest.entry, filesArg);
          const entry = createRegistryEntry({
            manifest: activeManifest,
            entrySource,
            manifestSource,
            baseUrl: `http://127.0.0.1:${port}`,
            files,
          });
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify(
              {
                format: REGISTRY_FEED_FORMAT,
                version: REGISTRY_FEED_VERSION,
                name: `${activeManifest.id} (dev)`,
                plugins: [entry],
              },
              null,
              2,
            ),
          );
          return;
        }
        const relReq = reqPath.replace(/^\/+/, "");
        if (relReq.length === 0 || relReq.includes("\\") || relReq.split("/").some((p) => p === "..")) {
          res.writeHead(404, { "content-type": "text/plain" });
          res.end("Not found");
          return;
        }
        const candidate = path.resolve(realRoot, relReq);
        let realTarget: string;
        try {
          realTarget = await realpath(candidate);
        } catch {
          res.writeHead(404, { "content-type": "text/plain" });
          res.end("Not found");
          return;
        }
        const rel = path.relative(realRoot, realTarget);
        if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
          res.writeHead(403, { "content-type": "text/plain" });
          res.end("Forbidden");
          return;
        }
        const data = await readFile(realTarget);
        res.writeHead(200, { "content-type": contentTypeFor(realTarget) });
        res.end(data);
      } catch (error) {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end(error instanceof Error ? error.message : String(error));
      }
    })();
  });

  const onStop = (): void => {
    server.close(() => {
      process.exitCode = 0;
    });
  };
  process.once("SIGINT", onStop);
  process.once("SIGTERM", onStop);

  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  console.log(`Dev registry serving http://127.0.0.1:${port}/registry.json`);
}

async function buildCollectionFile(
  outFileArg: string,
  reposArg: string,
  nameArg?: string,
): Promise<void> {
  const repositories = reposArg
    .split(",")
    .map((u) => u.trim())
    .filter((u) => u.length > 0);
  const candidate = {
    format: REGISTRY_COLLECTION_FORMAT,
    version: REGISTRY_COLLECTION_VERSION,
    ...(nameArg ? { name: nameArg } : {}),
    repositories,
  };
  const check = validateRegistryCollection(candidate);
  if (!check.ok) {
    console.error(`Invalid collection: ${check.errors.join("; ")}`);
    process.exitCode = 1;
    return;
  }
  const outPath = path.resolve(outFileArg);
  await mkdir(path.dirname(outPath), { recursive: true });
  await writeFile(outPath, `${JSON.stringify(check.collection, null, 2)}\n`, "utf8");
  console.log(
    `Built collection manifest (${check.collection.repositories.length} repositories) at ${outPath}`,
  );
}

async function verifyFeedOrCollection(targetArg: string): Promise<void> {
  const targetPath = path.resolve(targetArg);
  let raw: string;
  try {
    raw = await readFile(targetPath, "utf8");
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.error(`Invalid JSON: ${targetPath}`);
    process.exitCode = 1;
    return;
  }
  const fmt =
    parsed !== null && typeof parsed === "object" && "format" in parsed
      ? (parsed as { format?: unknown }).format
      : undefined;
  if (fmt === REGISTRY_COLLECTION_FORMAT) {
    const check = validateRegistryCollection(parsed);
    if (!check.ok) {
      console.error(`INVALID collection: ${check.errors.join("; ")}`);
      process.exitCode = 1;
      return;
    }
    console.log(
      `VALID collection: ${check.collection.name ?? "(unnamed)"} (${check.collection.repositories.length} repositories)`,
    );
    return;
  }
  if (fmt === REGISTRY_FEED_FORMAT) {
    const check = validateRegistryFeed(parsed);
    if (!check.ok) {
      console.error(`INVALID registry feed: ${check.errors.join("; ")}`);
      process.exitCode = 1;
      return;
    }
    const seen = new Set<string>();
    const dupes: string[] = [];
    for (const p of check.feed.plugins) {
      const k = `${p.id}@${p.version}`;
      if (seen.has(k)) dupes.push(k);
      seen.add(k);
    }
    if (dupes.length > 0) {
      console.error(`INVALID registry feed: duplicate entries: ${dupes.join(", ")}`);
      process.exitCode = 1;
      return;
    }
    const pinnedManifests = check.feed.plugins.filter((p) => p.manifestSha256 !== undefined).length;
    console.log(
      `VALID registry feed: ${check.feed.plugins.length} plugin(s), ${pinnedManifests} with manifestSha256`,
    );
    return;
  }
  console.error(
    `Unrecognized format '${String(fmt)}' in ${targetPath} (expected '${REGISTRY_FEED_FORMAT}' or '${REGISTRY_COLLECTION_FORMAT}')`,
  );
  process.exitCode = 1;
}

async function bundlePlugin(entryArg: string, outArg?: string): Promise<void> {
  const entryFile = path.resolve(entryArg);
  const outFile = path.resolve(
    outArg ?? path.join(path.dirname(entryFile), "plugin.js"),
  );
  try {
    // Optional peer tooling: load dynamically so zero mandatory deps are added.
    const specifier = "esbuild";
    const esbuild = (await import(specifier)) as {
      build: (opts: Record<string, unknown>) => Promise<unknown>;
    };
    await esbuild.build({
      entryPoints: [entryFile],
      bundle: true,
      format: "esm",
      platform: "neutral",
      target: "es2022",
      treeShaking: true,
      outfile: outFile,
    });
    console.log(`Bundled ${entryFile} -> ${outFile}`);
  } catch {
    console.error(
      "esbuild is not installed. Install it as a devDependency (`npm i -D esbuild`) to use `spe bundle`.",
    );
    process.exitCode = 1;
  }
}

async function main(): Promise<void> {
  const flags = extractFlags(process.argv.slice(2));
  if (flags.help) {
    process.stdout.write(HELP_TEXT);
    return;
  }
  if (flags.version) {
    console.log(`spe ${CLI_VERSION} (apiVersion ${ENGINE_API_VERSION})`);
    return;
  }
  if (flags.portInvalid !== undefined) {
    console.error(`Invalid port '${flags.portInvalid}': expected integer 1..65535`);
    process.exitCode = 1;
    return;
  }
  const [command, ...rest] = flags.positional;

  if (command === "run") {
    const [pluginId, operation, argsJson] = rest;
    if (!pluginId || !operation) {
      console.error(
        "Usage: cli run <pluginId> <operation> [jsonArgs] [--plugins-dir <dir>] [--store-dir <dir>] [--trace]",
      );
      process.exitCode = 1;
      return;
    }
    await runPlugin(pluginId, operation, argsJson, flags.pluginsDir, flags.trace, flags.storeDir);
    return;
  }

  if (command === "validate") {
    const target = rest[0];
    if (!target) {
      console.error("Usage: cli validate <pluginDir | manifest.json>");
      process.exitCode = 1;
      return;
    }
    await validatePlugin(target);
    return;
  }

  if (command === "init") {
    const pluginId = rest[0];
    if (!pluginId) {
      console.error("Usage: spe init <pluginId> [--dir <targetDir>] [--template single|multi]");
      process.exitCode = 1;
      return;
    }
    await initPlugin(pluginId, flags.dir, flags.template ?? "single");
    return;
  }

  if (command === "pack") {
    const pluginDir = rest[0];
    if (!pluginDir || !flags.baseUrl) {
      console.error(
        "Usage: spe pack <pluginDir> --base-url <url> [--files a.js,lib/b.js | --auto-files] [--out <file>] [--tags a,b]",
      );
      process.exitCode = 1;
      return;
    }
    await packPlugin(
      pluginDir,
      flags.baseUrl,
      flags.out,
      flags.tags,
      flags.files,
      flags.autoFiles,
    );
    return;
  }

  if (command === "repo") {
    const [sub, pluginsDir] = rest;
    if (sub !== "build" || !pluginsDir || !flags.baseUrl) {
      console.error("Usage: spe repo build <pluginsDir> --base-url <url> [--out <file>]");
      process.exitCode = 1;
      return;
    }
    await buildRepoFeed(pluginsDir, flags.baseUrl, flags.out);
    return;
  }

  if (command === "collection") {
    const [sub, outFile] = rest;
    if (sub !== "build" || !outFile || !flags.repos) {
      console.error("Usage: spe collection build <outFile> --repos <url1,url2,...> [--name <name>]");
      process.exitCode = 1;
      return;
    }
    await buildCollectionFile(outFile, flags.repos, flags.name);
    return;
  }

  if (command === "verify") {
    const target = rest[0];
    if (!target) {
      console.error("Usage: spe verify <registry.json | collection.json>");
      process.exitCode = 1;
      return;
    }
    await verifyFeedOrCollection(target);
    return;
  }

  if (command === "test") {
    const pluginDir = rest[0];
    if (!pluginDir) {
      console.error("Usage: spe test <pluginDir> [--fixture <file.json>] [--trace]");
      process.exitCode = 1;
      return;
    }
    await testPlugin(pluginDir, flags.fixture, flags.trace);
    return;
  }

  if (command === "dev") {
    const pluginDir = rest[0];
    if (!pluginDir) {
      console.error("Usage: spe dev <pluginDir> [--port <port>] [--files a.js,lib/b.js]");
      process.exitCode = 1;
      return;
    }
    await devServer(pluginDir, flags.port ?? 3001, flags.files);
    return;
  }

  if (command === "bundle") {
    const entryFile = rest[0];
    if (!entryFile) {
      console.error("Usage: spe bundle <entry.ts> [--out <plugin.js>]");
      process.exitCode = 1;
      return;
    }
    await bundlePlugin(entryFile, flags.out);
    return;
  }

  const listDir = flags.pluginsDir ?? (command === "list" ? rest[0] : command);
  await listPlugins(listDir);
}

void main();
