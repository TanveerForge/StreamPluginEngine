import path from "node:path";

import { normalizeDomainPattern } from "./network.js";
import { isValidStoreKey } from "./store.js";
import type {
  ManifestValidationResult,
  PluginManifest,
  PluginSetting,
  PluginSubProvider,
} from "./types.js";

/**
 * IDs look like "example.source" or "my-source.v2": one or more dot-separated
 * segments of lowercase letters, digits, and hyphens, each starting with a
 * letter or digit.
 */
const ID_PATTERN = /^[a-z0-9][a-z0-9-]*(?:\.[a-z0-9][a-z0-9-]*)*$/;

/** Official semantic version pattern (semver.org). */
const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

const KNOWN_FIELDS: ReadonlySet<string> = new Set([
  "id",
  "name",
  "version",
  "entry",
  "author",
  "description",
  "domains",
  "apiVersion",
  "mirrors",
  "settings",
  "providers",
]);

/**
 * The plugin API version this engine implements (the contract between a
 * plugin and the engine: the context surface + capability semantics).
 *
 * Bump this only when the plugin contract changes incompatibly. A
 * manifest may declare `apiVersion`; requiring a version this engine does
 * not implement is rejected at validation time, so an incompatible
 * plugin fails loudly at load instead of mysteriously at runtime.
 * Absent means 1 (the original contract).
 *
 * Version history:
 * - **1** — `context.html.parse/select/extract` exchange JSON document
 *   trees and element nodes with the guest.
 * - **2** — `context.html` is HANDLE-based: `parse` returns a numeric
 *   document handle, `select` returns numeric element handles, `extract`
 *   returns the info object. The tree never crosses the Wasm boundary,
 *   which makes the pipeline several times faster, removes the ~500-level
 *   nesting limit (a QuickJS value-delivery limit), and stops untrusted
 *   document structures from being handed to the host selector engine.
 *   Manifests with apiVersion 1 (or absent) keep the version-1 behaviour
 *   unchanged, so no existing plugin breaks.
 */
export const ENGINE_API_VERSION = 2;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const SETTING_TYPES: ReadonlySet<string> = new Set([
  "string",
  "number",
  "boolean",
  "select",
  "mirror",
]);

/** Maximum entries in a `select` setting's `options` list. */
const MAX_SETTING_OPTIONS = 16;
/** Maximum declared settings in one manifest. */
const MAX_SETTINGS = 64;
const MAX_SETTING_LABEL_LENGTH = 100;
const MAX_SETTING_DESCRIPTION_LENGTH = 500;
const MAX_PROVIDERS = 64;

/**
 * Validates ONE declared setting. Returns human-readable problems (empty
 * when the setting is fine).
 *
 * The interesting cases are the two constrained types: a `select` whose
 * default is not among its own options, and a `mirror` whose value is not
 * one of the manifest's declared mirrors. Both are rejected at validation
 * time, because either would otherwise hand an application a value the
 * engine is about to refuse at the HTTP layer.
 */
function validateSetting(
  input: unknown,
  index: number,
  mirrors: unknown,
  seenKeys: Set<string>,
): string[] {
  const errors: string[] = [];
  const where = `Plugin manifest: 'settings[${index}]'`;
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return [`${where} must be an object`];
  }
  const {
    key,
    type,
    default: fallback,
    label,
    description,
    options,
    group,
    placeholder,
    min,
    max,
    step,
    visibleWhen,
  } = input as Record<string, unknown>;

  for (const field of Object.keys(input as Record<string, unknown>)) {
    if (
      ![
        "key",
        "type",
        "default",
        "label",
        "description",
        "options",
        "group",
        "placeholder",
        "min",
        "max",
        "step",
        "visibleWhen",
      ].includes(field)
    ) {
      errors.push(`${where} has an unknown field '${field}'`);
    }
  }

  if (!isValidStoreKey(key)) {
    errors.push(
      `${where}.key must be 1-64 characters of [A-Za-z0-9._-], starting with a letter or digit`,
    );
  } else if (seenKeys.has(key)) {
    errors.push(`${where}.key '${key}' is declared more than once`);
  } else {
    seenKeys.add(key);
  }

  if (typeof type !== "string" || !SETTING_TYPES.has(type)) {
    errors.push(
      `${where}.type must be one of ${[...SETTING_TYPES].join(", ")}`,
    );
    return errors;
  }

  if (label !== undefined) {
    if (typeof label !== "string") {
      errors.push(`${where}.label must be a string`);
    } else if (label.length > MAX_SETTING_LABEL_LENGTH) {
      errors.push(`${where}.label exceeds ${MAX_SETTING_LABEL_LENGTH} characters`);
    }
  }
  if (description !== undefined) {
    if (typeof description !== "string") {
      errors.push(`${where}.description must be a string`);
    } else if (description.length > MAX_SETTING_DESCRIPTION_LENGTH) {
      errors.push(`${where}.description exceeds ${MAX_SETTING_DESCRIPTION_LENGTH} characters`);
    }
  }

  const validOptions =
    options === undefined
      ? undefined
      : Array.isArray(options)
        ? options
        : null;
  if (validOptions === null) {
    errors.push(`${where}.options must be an array of strings`);
  } else if (validOptions) {
    if (type !== "select") {
      errors.push(`${where}.options is only meaningful for type 'select'`);
    }
    if (validOptions.length < 2 || validOptions.length > MAX_SETTING_OPTIONS) {
      errors.push(
        `${where}.options must list 2-${MAX_SETTING_OPTIONS} values`,
      );
    }
    const seenOptions = new Set<string>();
    validOptions.forEach((option, optionIndex) => {
      if (typeof option !== "string" || option.length === 0) {
        errors.push(`${where}.options[${optionIndex}] must be a non-empty string`);
      } else if (seenOptions.has(option)) {
        errors.push(`${where}.options[${optionIndex}] duplicates '${option}'`);
      } else {
        seenOptions.add(option);
      }
    });
  }
  if (type === "select" && !validOptions) {
    errors.push(`${where}.options is required for type 'select'`);
  }

  if (fallback !== undefined) {
    if (type === "string" && typeof fallback !== "string") {
      errors.push(`${where}.default must be a string`);
    } else if (type === "number") {
      if (typeof fallback !== "number" || !Number.isFinite(fallback)) {
        errors.push(`${where}.default must be a finite number`);
      }
    } else if (type === "boolean" && typeof fallback !== "boolean") {
      errors.push(`${where}.default must be a boolean`);
    } else if (
      (type === "select" || type === "mirror") &&
      typeof fallback !== "string"
    ) {
      errors.push(`${where}.default must be a string`);
    }
  }

  if (type === "select" && typeof fallback === "string" && validOptions) {
    if (!validOptions.includes(fallback)) {
      errors.push(
        `${where}.default '${fallback}' is not one of its own options`,
      );
    }
  }

  if (type === "mirror") {
    const mirrorList = Array.isArray(mirrors) ? mirrors : [];
    if (mirrorList.length === 0) {
      errors.push(
        `${where} is type 'mirror' but the manifest declares no 'mirrors'`,
      );
    } else if (typeof fallback === "string" && !mirrorList.includes(fallback)) {
      errors.push(
        `${where}.default '${fallback}' is not one of the manifest's declared mirrors`,
      );
    }
  }

  if (group !== undefined) {
    if (typeof group !== "string" || group.trim().length === 0 || group.length > MAX_SETTING_LABEL_LENGTH) {
      errors.push(`${where}.group must be a non-empty string up to ${MAX_SETTING_LABEL_LENGTH} characters`);
    }
  }
  if (placeholder !== undefined) {
    if (typeof placeholder !== "string" || placeholder.length > MAX_SETTING_LABEL_LENGTH) {
      errors.push(`${where}.placeholder must be a string up to ${MAX_SETTING_LABEL_LENGTH} characters`);
    }
  }
  if (min !== undefined || max !== undefined || step !== undefined) {
    if (type !== "number") {
      errors.push(`${where}: min/max/step are only valid for type 'number'`);
    } else {
      if (min !== undefined && (typeof min !== "number" || !Number.isFinite(min))) {
        errors.push(`${where}.min must be a finite number`);
      }
      if (max !== undefined && (typeof max !== "number" || !Number.isFinite(max))) {
        errors.push(`${where}.max must be a finite number`);
      }
      if (
        typeof min === "number" &&
        typeof max === "number" &&
        Number.isFinite(min) &&
        Number.isFinite(max) &&
        min > max
      ) {
        errors.push(`${where}.min must be <= max`);
      }
      if (step !== undefined && (typeof step !== "number" || !Number.isFinite(step) || step <= 0)) {
        errors.push(`${where}.step must be a positive finite number`);
      }
      if (typeof fallback === "number" && Number.isFinite(fallback)) {
        if (typeof min === "number" && Number.isFinite(min) && fallback < min) {
          errors.push(`${where}.default (${fallback}) is below min (${min})`);
        }
        if (typeof max === "number" && Number.isFinite(max) && fallback > max) {
          errors.push(`${where}.default (${fallback}) is above max (${max})`);
        }
      }
    }
  }
  if (visibleWhen !== undefined) {
    if (!isPlainObject(visibleWhen)) {
      errors.push(`${where}.visibleWhen must be an object { key, equals }`);
    } else {
      for (const field of Object.keys(visibleWhen)) {
        if (field !== "key" && field !== "equals") {
          errors.push(`${where}.visibleWhen has an unknown field '${field}'`);
        }
      }
      if (typeof visibleWhen.key !== "string" || !isValidStoreKey(visibleWhen.key)) {
        errors.push(`${where}.visibleWhen.key must be a valid setting key`);
      } else if (visibleWhen.key === key) {
        errors.push(`${where}.visibleWhen.key cannot reference itself`);
      }
      const eq = visibleWhen.equals;
      if (
        typeof eq !== "string" &&
        (typeof eq !== "number" || !Number.isFinite(eq)) &&
        typeof eq !== "boolean"
      ) {
        errors.push(`${where}.visibleWhen.equals must be a string, finite number, or boolean`);
      }
    }
  }

  return errors;
}

/** Validate cross-setting `visibleWhen` references (targets exist, types match, no cycles). */
function validateSettingConditions(settings: readonly unknown[]): string[] {
  const errors: string[] = [];
  const byKey = new Map<string, Record<string, unknown>>();
  for (const s of settings) {
    if (isPlainObject(s) && typeof s.key === "string") {
      byKey.set(s.key, s);
    }
  }
  settings.forEach((s, index) => {
    if (!isPlainObject(s) || !isPlainObject(s.visibleWhen)) return;
    const where = `Plugin manifest: 'settings[${index}].visibleWhen'`;
    const targetKey = s.visibleWhen.key;
    const eq = s.visibleWhen.equals;
    if (typeof targetKey !== "string") return;
    const target = byKey.get(targetKey);
    if (!target) {
      errors.push(`${where}.key '${targetKey}' does not match any declared setting`);
      return;
    }
    const targetType = target.type;
    const expectedJsType =
      targetType === "number" ? "number" : targetType === "boolean" ? "boolean" : "string";
    if (typeof eq !== expectedJsType) {
      errors.push(
        `${where}.equals must be a ${expectedJsType} to match setting '${targetKey}' (${String(targetType)})`,
      );
    }
    // Cycle detection (DFS).
    const visited = new Set<string>();
    let cur: string | undefined = typeof s.key === "string" ? s.key : undefined;
    while (cur !== undefined) {
      if (visited.has(cur)) {
        errors.push(`${where} introduces a circular visibility dependency`);
        break;
      }
      visited.add(cur);
      const node = byKey.get(cur);
      cur =
        node && isPlainObject(node.visibleWhen) && typeof node.visibleWhen.key === "string"
          ? node.visibleWhen.key
          : undefined;
    }
  });
  return errors;
}

/**
 * Validates a candidate manifest (typically parsed JSON) against the
 * PluginManifest format.
 *
 * Input is treated as untrusted. Invalid manifests are never repaired or
 * mutated; all problems are collected into human-readable error messages so
 * a single call reports everything that is wrong.
 */
export function validateManifest(input: unknown): ManifestValidationResult {
  if (!isPlainObject(input)) {
    return { ok: false, errors: ["Plugin manifest: expected a JSON object"] };
  }

  const {
    id,
    name,
    version,
    entry,
    author,
    description,
    domains,
    apiVersion,
    mirrors,
    settings,
    providers,
  } = input;
  const errors: string[] = [];

  for (const field of Object.keys(input)) {
    if (!KNOWN_FIELDS.has(field)) {
      errors.push(`Plugin manifest: unknown field '${field}'`);
    }
  }

  if (id === undefined) {
    errors.push("Plugin manifest: 'id' is required");
  } else if (typeof id !== "string" || id.length === 0) {
    errors.push("Plugin manifest: 'id' must be a non-empty string");
  } else if (!ID_PATTERN.test(id)) {
    errors.push(
      "Plugin manifest: 'id' must be lowercase letters, digits, and hyphens separated by dots (e.g. 'example.source')",
    );
  }

  if (name === undefined) {
    errors.push("Plugin manifest: 'name' is required");
  } else if (typeof name !== "string" || name.trim().length === 0) {
    errors.push("Plugin manifest: 'name' must be a non-empty string");
  }

  if (version === undefined) {
    errors.push("Plugin manifest: 'version' is required");
  } else if (
    typeof version !== "string" ||
    !SEMVER_PATTERN.test(version)
  ) {
    errors.push(
      "Plugin manifest: 'version' must be a semantic version (e.g. '1.0.0')",
    );
  }

  if (entry === undefined) {
    errors.push("Plugin manifest: 'entry' is required");
  } else if (typeof entry !== "string" || entry.length === 0) {
    errors.push("Plugin manifest: 'entry' must be a non-empty string");
  } else if (entry.includes("\\")) {
    errors.push("Plugin manifest: 'entry' must use forward slashes");
  } else if (entry.startsWith("/")) {
    errors.push(
      "Plugin manifest: 'entry' must be relative to the plugin directory",
    );
  } else if (entry.split("/").some((segment) => segment === "..")) {
    errors.push(
      "Plugin manifest: 'entry' must not contain path traversal ('..')",
    );
  } else {
    const normalizedEntry = path.posix.normalize(entry);
    if (
      normalizedEntry === "." ||
      normalizedEntry === "" ||
      normalizedEntry.endsWith("/")
    ) {
      errors.push(
        "Plugin manifest: 'entry' must point to a file inside the plugin directory",
      );
    } else if (normalizedEntry.toLowerCase() === "manifest.json") {
      errors.push(
        "Plugin manifest: 'entry' must not collide with 'manifest.json'",
      );
    }
  }

  if (author !== undefined && typeof author !== "string") {
    errors.push("Plugin manifest: 'author' must be a string");
  }

  if (description !== undefined && typeof description !== "string") {
    errors.push("Plugin manifest: 'description' must be a string");
  }

  if (domains !== undefined) {
    if (!Array.isArray(domains)) {
      errors.push("Plugin manifest: 'domains' must be an array of strings");
    } else {
      domains.forEach((domain, index) => {
        if (typeof domain !== "string" || domain.length === 0) {
          errors.push(
            `Plugin manifest: 'domains[${index}]' must be a non-empty string`,
          );
        } else if (normalizeDomainPattern(domain) === null) {
          errors.push(
            `Plugin manifest: 'domains[${index}]' is not a valid domain pattern ('${domain}')`,
          );
        }
      });
    }
  }

  if (mirrors !== undefined) {
    if (!Array.isArray(mirrors)) {
      errors.push("Plugin manifest: 'mirrors' must be an array of strings");
    } else {
      mirrors.forEach((mirror, index) => {
        if (typeof mirror !== "string" || mirror.length === 0) {
          errors.push(
            `Plugin manifest: 'mirrors[${index}]' must be a non-empty string`,
          );
        } else if (normalizeDomainPattern(mirror) === null) {
          errors.push(
            `Plugin manifest: 'mirrors[${index}]' is not a valid domain pattern ('${mirror}')`,
          );
        }
      });
    }
  }

  if (settings !== undefined) {
    if (!Array.isArray(settings)) {
      errors.push("Plugin manifest: 'settings' must be an array of objects");
    } else {
      if (settings.length > MAX_SETTINGS) {
        errors.push(
          `Plugin manifest: 'settings' must list at most ${MAX_SETTINGS} entries`,
        );
      }
      const seenKeys = new Set<string>();
      settings.forEach((setting, index) => {
        errors.push(...validateSetting(setting, index, mirrors, seenKeys));
      });
      errors.push(...validateSettingConditions(settings));
    }
  }

  if (providers !== undefined) {
    if (!Array.isArray(providers)) {
      errors.push("Plugin manifest: 'providers' must be an array of objects");
    } else {
      if (providers.length > MAX_PROVIDERS) {
        errors.push(
          `Plugin manifest: 'providers' must list at most ${MAX_PROVIDERS} entries`,
        );
      }
      const seenProviders = new Set<string>();
      providers.forEach((provider, index) => {
        const where = `Plugin manifest: 'providers[${index}]'`;
        if (!isPlainObject(provider)) {
          errors.push(`${where} must be an object`);
          return;
        }
        for (const field of Object.keys(provider)) {
          if (!["id", "name", "baseUrl", "mirrors"].includes(field)) {
            errors.push(`${where} has an unknown field '${field}'`);
          }
        }
        const { id: pid, name: pname, baseUrl, mirrors: pmirrors } = provider;
        if (typeof pid !== "string" || !ID_PATTERN.test(pid)) {
          errors.push(`${where}.id must match the plugin id pattern`);
        } else if (seenProviders.has(pid)) {
          errors.push(`${where}.id '${pid}' is declared more than once`);
        } else {
          seenProviders.add(pid);
        }
        if (typeof pname !== "string" || pname.trim().length === 0) {
          errors.push(`${where}.name must be a non-empty string`);
        }
        if (baseUrl !== undefined) {
          if (typeof baseUrl !== "string" || normalizeDomainPattern(baseUrl) === null) {
            errors.push(`${where}.baseUrl must be a valid domain pattern`);
          }
        }
        if (pmirrors !== undefined) {
          if (!Array.isArray(pmirrors)) {
            errors.push(`${where}.mirrors must be an array of strings`);
          } else {
            pmirrors.forEach((m, mi) => {
              if (typeof m !== "string" || normalizeDomainPattern(m) === null) {
                errors.push(`${where}.mirrors[${mi}] must be a valid domain pattern`);
              }
            });
          }
        }
      });
    }
  }

  if (apiVersion !== undefined) {
    if (
      typeof apiVersion !== "number" ||
      !Number.isInteger(apiVersion) ||
      apiVersion < 1
    ) {
      errors.push(
        "Plugin manifest: 'apiVersion' must be a positive integer (e.g. 1)",
      );
    } else if (apiVersion > ENGINE_API_VERSION) {
      errors.push(
        `Plugin manifest: 'apiVersion' ${apiVersion} is not supported by this engine (implements ${ENGINE_API_VERSION})`,
      );
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  // All checks passed: build the typed manifest.
  const manifest: PluginManifest = {
    id: id as string,
    name: name as string,
    version: version as string,
    entry: entry as string,
  };
  if (typeof author === "string") {
    manifest.author = author;
  }
  if (typeof description === "string") {
    manifest.description = description;
  }
  if (Array.isArray(domains)) {
    manifest.domains = domains as string[];
  }
  if (typeof apiVersion === "number") {
    manifest.apiVersion = apiVersion;
  }
  if (Array.isArray(mirrors)) {
    manifest.mirrors = mirrors as string[];
  }
  if (Array.isArray(settings)) {
    manifest.settings = settings as PluginSetting[];
  }
  if (Array.isArray(providers)) {
    manifest.providers = providers as PluginSubProvider[];
  }

  return { ok: true, manifest };
}
