/**
 * Atomic, bounded JSON file `StoreBackend` for Node.js, desktop, and CLI hosts.
 *
 * Kept separate from `src/store.ts` so `src/store.ts` stays pure JS with zero
 * `node:*` imports (portable to browsers and Dart/Flutter).
 *
 * Guarantees:
 * - Strict pluginId filename validation (rejects traversal / slashes / control chars).
 * - Bounded file reads (`maxFileBytes`, default `STORE_LIMITS.maxTotalBytes * 2`).
 * - Atomic temp-file + `rename` writes so crashes never leave half-written JSON.
 * - Corrupt or non-object JSON files are ignored gracefully (never crash a plugin load).
 */
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { STORE_LIMITS } from "./store.js";
import type { StoreBackend } from "./store.js";

const SAFE_PLUGIN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface FileStoreBackendOptions {
  /** Directory where `<pluginId>.json` store files are saved. */
  directory: string;
  /** Maximum bytes allowed when reading an existing store file. */
  maxFileBytes?: number;
}

export class FileStoreBackend implements StoreBackend {
  private readonly dir: string;
  private readonly maxFileBytes: number;

  constructor(options: FileStoreBackendOptions) {
    this.dir = path.resolve(options.directory);
    this.maxFileBytes = options.maxFileBytes ?? STORE_LIMITS.maxTotalBytes * 2;
  }

  private filePathFor(pluginId: string): string {
    if (!SAFE_PLUGIN_ID.test(pluginId) || pluginId.includes("..")) {
      throw new Error(`Invalid pluginId for file store: '${pluginId}'`);
    }
    const resolved = path.resolve(this.dir, `${pluginId}.json`);
    const prefix = this.dir.endsWith(path.sep) ? this.dir : `${this.dir}${path.sep}`;
    if (!resolved.startsWith(prefix)) {
      throw new Error(`Resolved store path escapes store directory for '${pluginId}'`);
    }
    return resolved;
  }

  async load(pluginId: string): Promise<Record<string, unknown>> {
    const filePath = this.filePathFor(pluginId);
    let raw: string;
    try {
      const buf = await readFile(filePath);
      if (buf.byteLength > this.maxFileBytes) return {};
      raw = buf.toString("utf8");
    } catch {
      return {};
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return {};
      }
      return parsed as Record<string, unknown>;
    } catch {
      return {};
    }
  }

  async save(pluginId: string, data: Record<string, unknown>): Promise<void> {
    const filePath = this.filePathFor(pluginId);
    const json = `${JSON.stringify(data, null, 2)}\n`;
    if (Buffer.byteLength(json, "utf8") > this.maxFileBytes) {
      throw new Error(`Store payload for '${pluginId}' exceeds maxFileBytes (${this.maxFileBytes})`);
    }
    await mkdir(this.dir, { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    try {
      await writeFile(tmp, json, "utf8");
      await rename(tmp, filePath);
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw err;
    }
  }

  async delete(pluginId: string): Promise<void> {
    const filePath = this.filePathFor(pluginId);
    await rm(filePath, { force: true });
  }
}
