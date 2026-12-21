/**
 * StreamPluginEngine — entry point.
 *
 * Phase 6 (final): plugin manifest, validation, loading, the sandboxed
 * PluginRuntime (QuickJS/Wasm), controlled HTTP, HTML/JSON parsing
 * capabilities, and the normalized source result pipeline. Plugins
 * execute inside an isolated JS engine with a controlled context.
 * Network access is only available through context.http; HTML parsing
 * never executes JavaScript or fetches linked resources; plugin result
 * output is validated and normalized before the application consumes it.
 * See ARCHITECTURE.md for the design and README.md for status.
 */

export const ENGINE_NAME = "stream-plugin-engine";
export const ENGINE_VERSION = "0.5.0";
/**
 * The engine's PRODUCTION RUNTIME capability level: Phase 6 (normalized
 * source result pipeline) is the last phase that adds runtime behaviour.
 *
 * Phase 7 exists but is deliberately NOT reflected here: it is
 * developer-only validation tooling (security regression, CLI end-to-end,
 * lifecycle/concurrency tests, and `tools/benchmark.mjs`). It adds no
 * runtime capability and is not part of this public API.
 */
export const ENGINE_PHASE = 6 as const;

export { ENGINE_API_VERSION, validateManifest } from "./manifest.js";
export { MANIFEST_FILE_NAME, PluginLoader } from "./loader.js";
export { PluginManager } from "./manager.js";
export { PluginPool, PluginRuntime } from "./runtime.js";
export type { PluginPoolOptions } from "./runtime.js";

export {
  DEFAULT_HTTP_LIMITS,
  HTTP_ERROR_CODES,
  HttpClient,
  HttpError,
} from "./http.js";

export type {
  HttpCacheOptions,
  HttpClientOptions,
  HttpErrorObject,
  HttpErrorCode,
  HttpLimits,
  HttpMethod,
  HttpRequestOptions,
  HttpResponse,
  RequestPolicy,
} from "./http.js";

export {
  DEFAULT_NETWORK_POLICY,
  DnsCache,
  checkDeclaredDomain,
  checkRequestTarget,
  classifyAddress,
  domainPatternMatches,
  hostFromUrl,
  isAddressAllowed,
  isHostAllowed,
  isSubdomainOnlyPattern,
  normalizeDomainPattern,
  resolveAndCheckTarget,
} from "./network.js";

export type {
  AddressClass,
  AddressResolver,
  DnsCacheOptions,
  NetworkDecision,
  NetworkPolicy,
  PinnedAddress,
} from "./network.js";

export {
  HTML_EXTRACT_FIELDS,
  JSON_GUEST_SOURCE,
  PARSING_ERROR_CODES,
  PARSING_LIMITS,
  PHASE5_ERROR_CODES,
  PHASE5_LIMITS,
  ParsingError,
  Phase5Error,
  extractAttrDom,
  extractHtml,
  extractHtmlDom,
  extractTextDom,
  parseHtml,
  parseHtmlDom,
  selectHtml,
  selectHtmlDom,
  selectOneHtmlDom,
} from "./parsing.js";

export type {
  HtmlExtractField,
  ParsingErrorCode,
  ParsingErrorObject,
  Phase5ErrorCode,
  Phase5ErrorObject,
  HtmlDocument,
  HtmlNode,
  HtmlElement,
  HtmlElementInfo,
} from "./parsing.js";

export type { PluginJson, PluginHtml, PluginHtml2 } from "./parsing-types.js";

export {
  RESULT_LIMITS,
  RESULT_ERROR_CODES,
  SKIP_TIMING_TYPES,
  SOURCE_RESULT_FORMATS,
  SOURCE_RESULT_HDR_FORMATS,
  SOURCE_RESULT_TYPES,
  normalizeSourceResults,
} from "./results.js";

export type {
  PlaybackHeaders,
  ResultErrorCode,
  ResultErrorObject,
  SkipTimingType,
  SourceResult,
  SourceResultFormat,
  SourceResultHdr,
  SourceResultType,
  SourceResultValidationResult,
  SourceSkipTiming,
  SourceSubtitle,
} from "./results.js";

export {
  MirrorHealthTracker,
  PluginCoordinator,
  PluginReliabilityTracker,
  probeTopSources,
  qualityScore,
  rankSources,
  scoreSource,
} from "./coordinator.js";

export type {
  CollectSourcesResult,
  CollectSourcesStreamOptions,
  FanOutStats,
  PluginCoordinatorOptions,
  PluginExecutor,
  PluginRunOutcome,
  ProbeResult,
  RankingPolicy,
  SourceBatchEvent,
} from "./coordinator.js";

export {
  checkSettingBounds,
  createPluginStore,
  isValidStoreKey,
  MemoryStoreBackend,
  PluginStore,
  resolveVisibleSettings,
  sanitizeStoreValue,
  settingsDefaults,
  STORE_ERROR_CODES,
  STORE_LIMITS,
} from "./store.js";
export type {
  PluginStoreSurface,
  StoreBackend,
  StoreError,
  StoreErrorCode,
} from "./store.js";

export {
  compareVersions,
  createRegistryEntry,
  PluginRegistry,
  REGISTRY_COLLECTION_FORMAT,
  REGISTRY_COLLECTION_VERSION,
  REGISTRY_ERROR_CODES,
  REGISTRY_FEED_FORMAT,
  REGISTRY_FEED_VERSION,
  sha256Hex,
  validateRegistryCollection,
  validateRegistryFeed,
} from "./registry.js";
export type {
  CollectionLoadResult,
  CollectionValidation,
  InstalledPlugin,
  MirrorDelta,
  PluginRegistryOptions,
  RegistryBundleFile,
  RegistryCollection,
  RegistryError,
  RegistryErrorCode,
  RegistryFeed,
  RegistryFeedValidation,
  RegistryFetch,
  RegistryPluginEntry,
  RegistryUpdate,
} from "./registry.js";

export {
  aesCbcDecrypt,
  aesCbcEncrypt,
  aesCtrCrypt,
  base64Decode,
  base64Encode,
  buildUrl,
  bytesToUtf8,
  constantTimeEqual,
  createHtmlHelper,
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
} from "./sdk.js";
export type {
  HandleHtmlLike,
  HtmlSelection,
  M3u8MediaTrack,
  M3u8Segment,
  M3u8Variant,
  MpdRepresentation,
  ParsedM3u8,
  ParsedMpd,
  SubtitleCue,
} from "./sdk.js";

export { FileStoreBackend } from "./store-file.js";
export type { FileStoreBackendOptions } from "./store-file.js";

export {
  adaptNuvioStreams,
  adaptStremioManifest,
  adaptVegaSettings,
  adaptVegaStreams,
  isStremioManifest,
  stremioMetasToSourceResults,
  stremioStreamsToSourceResults,
} from "./compat.js";

export {
  CRYPTO_ERROR_CODES,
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
} from "./crypto-host.js";
export type {
  CryptoErrorCode,
  PluginCryptoSurface,
} from "./crypto-host.js";

export type {
  ExecutionTrace,
  KnownCapability,
  MediaRequest,
  PluginExecuteOptions,
  PluginSetting,
  PluginSettingCondition,
  PluginSubProvider,
  StandardCapability,
  ManifestValidationResult,
  Plugin,
  PluginContext,
  PluginContextV2,
  PluginExecutionResult,
  PluginHttp,
  PluginLoadResult,
  PluginManifest,
  PluginPermissions,
  PluginRuntimeError,
  PluginRuntimeErrorType,
  PluginRuntimeOptions,
  PluginStatus,
  ResolvedPluginPermissions,
} from "./types.js";

export { KNOWN_CAPABILITIES, STANDARD_CAPABILITIES } from "./types.js";
export type { LoadedPlugin } from "./types.js";
