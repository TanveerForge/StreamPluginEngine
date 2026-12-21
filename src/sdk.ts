/**
 * StreamPluginEngine SDK — pure-data, zero-I/O helpers.
 *
 * Every function in this module is pure JavaScript with NO Node.js
 * imports, NO filesystem access, NO network calls, and NO global
 * `Buffer`/`crypto`/`TextEncoder` dependencies — so the exact same code
 * runs on the host AND inside QuickJS, Hermes, or browser sandboxes.
 *
 * Eliminates the biggest porting friction from Nuvio/SkyStream/Vega
 * (missing `atob`/`btoa`, `crypto`, `URLSearchParams`, and HLS manifest
 * parsing inside lightweight JS sandboxes).
 */

// ---------------------------------------------------------------------------
// Base64 (UTF-8 safe, pure JS)
// ---------------------------------------------------------------------------

const B64_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_LOOKUP = new Uint8Array(128).fill(255);
for (let i = 0; i < B64_ALPHABET.length; i += 1) {
  B64_LOOKUP[B64_ALPHABET.charCodeAt(i)] = i;
}

function utf8Encode(str: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < str.length; i += 1) {
    let code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = ((code - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
        i += 1;
      }
    }
    if (code < 0x80) {
      out.push(code);
    } else if (code < 0x800) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      out.push(
        0xe0 | (code >> 12),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    } else {
      out.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return Uint8Array.from(out);
}

function utf8Decode(bytes: Uint8Array): string {
  let out = "";
  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i]!;
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
      i += 1;
    } else if ((b0 & 0xe0) === 0xc0 && i + 1 < bytes.length) {
      const b1 = bytes[i + 1]!;
      out += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f));
      i += 2;
    } else if ((b0 & 0xf0) === 0xe0 && i + 2 < bytes.length) {
      const b1 = bytes[i + 1]!;
      const b2 = bytes[i + 2]!;
      out += String.fromCharCode(
        ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f),
      );
      i += 3;
    } else if ((b0 & 0xf8) === 0xf0 && i + 3 < bytes.length) {
      const b1 = bytes[i + 1]!;
      const b2 = bytes[i + 2]!;
      const b3 = bytes[i + 3]!;
      const cp =
        ((b0 & 0x07) << 18) |
        ((b1 & 0x3f) << 12) |
        ((b2 & 0x3f) << 6) |
        (b3 & 0x3f);
      const adj = cp - 0x10000;
      out += String.fromCharCode(0xd800 + (adj >> 10), 0xdc00 + (adj & 0x3ff));
      i += 4;
    } else {
      out += "\ufffd";
      i += 1;
    }
  }
  return out;
}

/** Encode a UTF-8 string to Base64 (no Node `Buffer` needed). */
export function base64Encode(text: string): string {
  const bytes = utf8Encode(text);
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const has1 = i + 1 < bytes.length;
    const has2 = i + 2 < bytes.length;
    const b1 = has1 ? bytes[i + 1]! : 0;
    const b2 = has2 ? bytes[i + 2]! : 0;
    out += B64_ALPHABET[b0 >> 2]!;
    out += B64_ALPHABET[((b0 & 0x03) << 4) | (b1 >> 4)]!;
    out += has1 ? B64_ALPHABET[((b1 & 0x0f) << 2) | (b2 >> 6)]! : "=";
    out += has2 ? B64_ALPHABET[b2 & 0x3f]! : "=";
  }
  return out;
}

/** Decode a Base64 (or Base64url) string to UTF-8 text. */
export function base64Decode(input: string): string {
  const cleaned = input.replace(/[\r\n\s]+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  const out: number[] = [];
  for (let i = 0; i < cleaned.length; i += 4) {
    const c0 = cleaned.charCodeAt(i);
    const c1 = cleaned.charCodeAt(i + 1);
    const c2 = cleaned.charCodeAt(i + 2);
    const c3 = cleaned.charCodeAt(i + 3);
    const v0 = c0 < 128 ? B64_LOOKUP[c0]! : 255;
    const v1 = c1 < 128 ? B64_LOOKUP[c1]! : 255;
    if (v0 === 255 || v1 === 255) {
      throw new Error("Invalid Base64 input");
    }
    out.push((v0 << 2) | (v1 >> 4));
    if (!Number.isNaN(c2) && c2 !== 61 /* '=' */) {
      const v2 = c2 < 128 ? B64_LOOKUP[c2]! : 255;
      if (v2 === 255) throw new Error("Invalid Base64 input");
      out.push(((v1 & 0x0f) << 4) | (v2 >> 2));
      if (!Number.isNaN(c3) && c3 !== 61 /* '=' */) {
        const v3 = c3 < 128 ? B64_LOOKUP[c3]! : 255;
        if (v3 === 255) throw new Error("Invalid Base64 input");
        out.push(((v2 & 0x03) << 6) | v3);
      }
    }
  }
  return utf8Decode(Uint8Array.from(out));
}

// ---------------------------------------------------------------------------
// SHA-256 & HMAC-SHA-256 (FIPS 180-4 / RFC 2104, pure JS)
// ---------------------------------------------------------------------------

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

function sha256Bytes(data: Uint8Array): Uint8Array {
  const bitLen = data.length * 8;
  const paddedLen = Math.ceil((data.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(data);
  buf[data.length] = 0x80;
  const view = new DataView(buf.buffer);
  const hi = Math.floor(bitLen / 0x100000000);
  const lo = bitLen >>> 0;
  view.setUint32(paddedLen - 8, hi, false);
  view.setUint32(paddedLen - 4, lo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const digest = new Uint8Array(32);
  const dv = new DataView(digest.buffer);
  dv.setUint32(0, h0, false);
  dv.setUint32(4, h1, false);
  dv.setUint32(8, h2, false);
  dv.setUint32(12, h3, false);
  dv.setUint32(16, h4, false);
  dv.setUint32(20, h5, false);
  dv.setUint32(24, h6, false);
  dv.setUint32(28, h7, false);
  return digest;
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

/** Pure-JS SHA-256 returning lowercase 64-char hex (zero Node deps). */
export function sha256HexPure(text: string): string {
  return bytesToHex(sha256Bytes(utf8Encode(text)));
}

/** Pure-JS HMAC-SHA-256 returning lowercase 64-char hex (zero Node deps). */
export function hmacSha256Hex(key: string, message: string): string {
  let keyBytes = utf8Encode(key);
  if (keyBytes.length > 64) {
    keyBytes = sha256Bytes(keyBytes);
  }
  const blockKey = new Uint8Array(64);
  blockKey.set(keyBytes);
  const ipad = new Uint8Array(64);
  const opad = new Uint8Array(64);
  for (let i = 0; i < 64; i += 1) {
    ipad[i] = blockKey[i]! ^ 0x36;
    opad[i] = blockKey[i]! ^ 0x5c;
  }
  const msgBytes = utf8Encode(message);
  const inner = new Uint8Array(64 + msgBytes.length);
  inner.set(ipad);
  inner.set(msgBytes, 64);
  const innerHash = sha256Bytes(inner);
  const outer = new Uint8Array(64 + 32);
  outer.set(opad);
  outer.set(innerHash, 64);
  return bytesToHex(sha256Bytes(outer));
}

// ---------------------------------------------------------------------------
// Query string & URL builder (pure JS, no globals required)
// ---------------------------------------------------------------------------

/** Parse a URL query string (with or without leading `?`). */
export function parseQueryString(query: string): Record<string, string> {
  const cleaned = query.startsWith("?") ? query.slice(1) : query;
  const out: Record<string, string> = {};
  if (cleaned.length === 0) return out;
  for (const part of cleaned.split("&")) {
    if (part.length === 0) continue;
    const eq = part.indexOf("=");
    const rawKey = eq === -1 ? part : part.slice(0, eq);
    const rawVal = eq === -1 ? "" : part.slice(eq + 1);
    const key = decodeURIComponent(rawKey.replace(/\+/g, " "));
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      continue;
    }
    out[key] = decodeURIComponent(rawVal.replace(/\+/g, " "));
  }
  return out;
}

/** Append encoded query parameters onto a base URL string. */
export function buildUrl(
  base: string,
  params: Record<string, string | number | boolean | undefined>,
): string {
  const hashIdx = base.indexOf("#");
  const hash = hashIdx === -1 ? "" : base.slice(hashIdx);
  const withoutHash = hashIdx === -1 ? base : base.slice(0, hashIdx);
  const qIdx = withoutHash.indexOf("?");
  const pairs: string[] = [];
  if (qIdx !== -1 && qIdx + 1 < withoutHash.length) {
    pairs.push(withoutHash.slice(qIdx + 1));
  }
  const stem = qIdx === -1 ? withoutHash : withoutHash.slice(0, qIdx);
  for (const [key, val] of Object.entries(params)) {
    if (val === undefined) continue;
    pairs.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(val))}`);
  }
  return `${stem}${pairs.length > 0 ? `?${pairs.join("&")}` : ""}${hash}`;
}

// ---------------------------------------------------------------------------
// HLS M3U8 Playlist Parser (pure data, zero fetching)
// ---------------------------------------------------------------------------

export interface M3u8Variant {
  url: string;
  bandwidth?: number;
  averageBandwidth?: number;
  width?: number;
  height?: number;
  frameRate?: number;
  codecs?: string;
  audioGroup?: string;
  subtitlesGroup?: string;
}

export interface M3u8MediaTrack {
  type: "AUDIO" | "SUBTITLES" | "VIDEO" | "CLOSED-CAPTIONS";
  groupId?: string;
  name?: string;
  language?: string;
  url?: string;
  isDefault: boolean;
}

export interface M3u8Segment {
  url: string;
  duration: number;
  title?: string;
}

export type ParsedM3u8 =
  | {
      kind: "master";
      variants: M3u8Variant[];
      audioTracks: M3u8MediaTrack[];
      subtitleTracks: M3u8MediaTrack[];
    }
  | {
      kind: "media";
      segments: M3u8Segment[];
      targetDuration?: number;
      isLive: boolean;
      totalDuration: number;
    };

function parseAttrList(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(raw)) !== null) {
    const key = match[1];
    const val = match[3] !== undefined ? match[3] : match[2];
    if (key !== undefined && val !== undefined) {
      attrs[key] = val;
    }
  }
  return attrs;
}

function removeDotSegments(rawPath: string): string {
  const hashIdx = rawPath.indexOf("#");
  const withoutHash = hashIdx === -1 ? rawPath : rawPath.slice(0, hashIdx);
  const hash = hashIdx === -1 ? "" : rawPath.slice(hashIdx);
  const qIdx = withoutHash.indexOf("?");
  const pathname = qIdx === -1 ? withoutHash : withoutHash.slice(0, qIdx);
  const query = qIdx === -1 ? "" : withoutHash.slice(qIdx);

  const trailingSlash = pathname.endsWith("/") || pathname.endsWith("/.") || pathname.endsWith("/..");
  const stack: string[] = [];
  for (const seg of pathname.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      stack.pop();
    } else {
      stack.push(seg);
    }
  }
  const normalized = `/${stack.join("/")}${trailingSlash && stack.length > 0 ? "/" : ""}`;
  return `${normalized}${query}${hash}`;
}

function resolveRelativeUrl(entry: string, baseUrl?: string): string {
  if (!baseUrl || /^https?:\/\//i.test(entry)) return entry;
  if (entry.startsWith("//")) {
    const scheme = baseUrl.startsWith("http://") ? "http:" : "https:";
    return `${scheme}${entry}`;
  }
  const schemeEnd = baseUrl.indexOf("://");
  if (schemeEnd === -1) return entry;
  const pathStart = baseUrl.indexOf("/", schemeEnd + 3);
  const origin = pathStart === -1 ? baseUrl : baseUrl.slice(0, pathStart);
  if (entry.startsWith("/")) return `${origin}${removeDotSegments(entry)}`;
  const cleanBase = baseUrl.split("?")[0]!.split("#")[0]!;
  const lastSlash = cleanBase.lastIndexOf("/");
  const basePath =
    lastSlash > schemeEnd + 2 ? cleanBase.slice(origin.length, lastSlash + 1) : "/";
  return `${origin}${removeDotSegments(`${basePath}${entry}`)}`;
}

/**
 * Parse an HLS master or media M3U8 playlist into structured metadata.
 * Pure data — never fetches URLs or playlists.
 */
export function parseM3u8(text: string, baseUrl?: string): ParsedM3u8 {
  const lines = text.split(/\r?\n/);
  const variants: M3u8Variant[] = [];
  const audioTracks: M3u8MediaTrack[] = [];
  const subtitleTracks: M3u8MediaTrack[] = [];
  const segments: M3u8Segment[] = [];
  let isMaster = false;
  let hasEndList = false;
  let targetDuration: number | undefined;
  let pendingVariant: Omit<M3u8Variant, "url"> | null = null;
  let pendingSegment: { duration: number; title?: string } | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim();
    if (line.length === 0) continue;

    if (line.startsWith("#EXT-X-STREAM-INF:")) {
      isMaster = true;
      const attrs = parseAttrList(line.slice("#EXT-X-STREAM-INF:".length));
      const bw = attrs.BANDWIDTH ? Number(attrs.BANDWIDTH) : undefined;
      const avgBw = attrs["AVERAGE-BANDWIDTH"]
        ? Number(attrs["AVERAGE-BANDWIDTH"])
        : undefined;
      const fr = attrs["FRAME-RATE"] ? Number(attrs["FRAME-RATE"]) : undefined;
      let width: number | undefined;
      let height: number | undefined;
      if (attrs.RESOLUTION) {
        const parts = attrs.RESOLUTION.split("x");
        const w = Number(parts[0]);
        const h = Number(parts[1]);
        if (Number.isFinite(w) && Number.isFinite(h)) {
          width = w;
          height = h;
        }
      }
      pendingVariant = {
        bandwidth: bw !== undefined && Number.isFinite(bw) ? bw : undefined,
        averageBandwidth:
          avgBw !== undefined && Number.isFinite(avgBw) ? avgBw : undefined,
        width,
        height,
        frameRate: fr !== undefined && Number.isFinite(fr) ? fr : undefined,
        codecs: attrs.CODECS,
        audioGroup: attrs.AUDIO,
        subtitlesGroup: attrs.SUBTITLES,
      };
    } else if (line.startsWith("#EXT-X-MEDIA:")) {
      isMaster = true;
      const attrs = parseAttrList(line.slice("#EXT-X-MEDIA:".length));
      const mediaType = attrs.TYPE;
      if (mediaType === "AUDIO" || mediaType === "SUBTITLES") {
        const track: M3u8MediaTrack = {
          type: mediaType,
          groupId: attrs["GROUP-ID"],
          name: attrs.NAME,
          language: attrs.LANGUAGE,
          url: attrs.URI ? resolveRelativeUrl(attrs.URI, baseUrl) : undefined,
          isDefault: attrs.DEFAULT === "YES",
        };
        if (mediaType === "AUDIO") {
          audioTracks.push(track);
        } else {
          subtitleTracks.push(track);
        }
      }
    } else if (line.startsWith("#EXT-X-TARGETDURATION:")) {
      const td = Number(line.slice("#EXT-X-TARGETDURATION:".length));
      if (Number.isFinite(td)) targetDuration = td;
    } else if (line.startsWith("#EXTINF:")) {
      const rest = line.slice("#EXTINF:".length);
      const comma = rest.indexOf(",");
      const dur = Number(comma === -1 ? rest : rest.slice(0, comma));
      const title = comma === -1 ? undefined : rest.slice(comma + 1).trim();
      pendingSegment = {
        duration: Number.isFinite(dur) ? dur : 0,
        title: title && title.length > 0 ? title : undefined,
      };
    } else if (line === "#EXT-X-ENDLIST") {
      hasEndList = true;
    } else if (!line.startsWith("#")) {
      const resolved = resolveRelativeUrl(line, baseUrl);
      if (pendingVariant !== null) {
        variants.push({ url: resolved, ...pendingVariant });
        pendingVariant = null;
      } else if (pendingSegment !== null) {
        segments.push({ url: resolved, ...pendingSegment });
        pendingSegment = null;
      }
    }
  }

  if (isMaster) {
    variants.sort((a, b) => (b.height ?? 0) - (a.height ?? 0) || (b.bandwidth ?? 0) - (a.bandwidth ?? 0));
    return { kind: "master", variants, audioTracks, subtitleTracks };
  }

  let totalDuration = 0;
  for (const seg of segments) totalDuration += seg.duration;
  return {
    kind: "media",
    segments,
    ...(targetDuration !== undefined ? { targetDuration } : {}),
    isLive: !hasEndList,
    totalDuration,
  };
}

// ---------------------------------------------------------------------------
// Pure-JS bytes, hex, constant-time compare, URL & cookie helpers
// ---------------------------------------------------------------------------

/** Encode a UTF-8 string into raw bytes (zero Node deps). */
export function utf8ToBytes(text: string): Uint8Array {
  return utf8Encode(text);
}

/** Decode UTF-8 raw bytes back to a string (zero Node deps). */
export function bytesToUtf8(bytes: Uint8Array): string {
  return utf8Decode(bytes);
}

/** Lowercase hex-encode raw bytes. */
export function hexEncode(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

/** Decode a hex string into raw bytes (throws on odd length or invalid chars). */
export function hexDecode(hex: string): Uint8Array {
  const clean = hex.trim();
  if (clean.length % 2 !== 0) {
    throw new Error("Hex string must have an even length");
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < clean.length; i += 2) {
    const byte = Number.parseInt(clean.slice(i, i + 2), 16);
    if (Number.isNaN(byte)) {
      throw new Error("Hex string contains invalid characters");
    }
    out[i / 2] = byte;
  }
  return out;
}

/** Timing-safe equality comparison for strings or byte arrays. */
export function constantTimeEqual(
  a: string | Uint8Array,
  b: string | Uint8Array,
): boolean {
  const left = typeof a === "string" ? utf8Encode(a) : a;
  const right = typeof b === "string" ? utf8Encode(b) : b;
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) {
    diff |= left[i]! ^ right[i]!;
  }
  return diff === 0;
}

/** Resolve a relative URL or path against a base http(s) URL (pure JS). */
export function resolveUrl(ref: string, baseUrl: string): string {
  return resolveRelativeUrl(ref, baseUrl);
}

/** Parse one or more `Set-Cookie` header values into name→value pairs. */
export function parseSetCookie(header: string | readonly string[]): Record<string, string> {
  const list = typeof header === "string" ? [header] : header;
  const out: Record<string, string> = {};
  for (const raw of list) {
    const firstPart = raw.split(";")[0]?.trim() ?? "";
    const eq = firstPart.indexOf("=");
    if (eq <= 0) continue;
    const name = firstPart.slice(0, eq).trim();
    const val = firstPart.slice(eq + 1).trim();
    if (name.length > 0 && name !== "__proto__" && name !== "constructor" && name !== "prototype") {
      out[name] = val;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Pure-JS raw HMAC-SHA-256 bytes + PBKDF2-SHA-256 (reuses sha256Bytes above)
// ---------------------------------------------------------------------------

function hmacSha256Raw(key: Uint8Array, msg: Uint8Array): Uint8Array {
  const k = key.length > 64 ? sha256Bytes(key) : key;
  const ipad = new Uint8Array(64 + msg.length);
  const opad = new Uint8Array(64 + 32);
  for (let i = 0; i < 64; i += 1) {
    const kb = i < k.length ? k[i]! : 0;
    ipad[i] = kb ^ 0x36;
    opad[i] = kb ^ 0x5c;
  }
  ipad.set(msg, 64);
  opad.set(sha256Bytes(ipad), 64);
  return sha256Bytes(opad);
}

/**
 * Pure-JS PBKDF2-HMAC-SHA-256 (RFC 8018). Returns lowercase hex.
 * Iteration count is capped at 100,000 and derived key length at 128 bytes.
 */
export function pbkdf2Sha256(
  password: string | Uint8Array,
  salt: string | Uint8Array,
  iterations: number,
  keyLenBytes = 32,
): string {
  if (!Number.isInteger(iterations) || iterations < 1 || iterations > 100_000) {
    throw new Error("iterations must be an integer between 1 and 100000");
  }
  if (!Number.isInteger(keyLenBytes) || keyLenBytes < 1 || keyLenBytes > 128) {
    throw new Error("keyLenBytes must be an integer between 1 and 128");
  }
  const pw = typeof password === "string" ? utf8Encode(password) : password;
  const st = typeof salt === "string" ? utf8Encode(salt) : salt;
  const blocks = Math.ceil(keyLenBytes / 32);
  const out = new Uint8Array(blocks * 32);

  for (let b = 1; b <= blocks; b += 1) {
    const saltBlock = new Uint8Array(st.length + 4);
    saltBlock.set(st, 0);
    saltBlock[st.length] = (b >>> 24) & 0xff;
    saltBlock[st.length + 1] = (b >>> 16) & 0xff;
    saltBlock[st.length + 2] = (b >>> 8) & 0xff;
    saltBlock[st.length + 3] = b & 0xff;
    let u = hmacSha256Raw(pw, saltBlock);
    const t = new Uint8Array(u);
    for (let i = 2; i <= iterations; i += 1) {
      u = hmacSha256Raw(pw, u);
      for (let j = 0; j < 32; j += 1) t[j] = t[j]! ^ u[j]!;
    }
    out.set(t, (b - 1) * 32);
  }
  return hexEncode(out.subarray(0, keyLenBytes));
}

// ---------------------------------------------------------------------------
// Pure-JS AES-128 / AES-192 / AES-256 (CBC + PKCS#7 and CTR)
// ---------------------------------------------------------------------------

const AES_SBOX = new Uint8Array([
  0x63,0x7c,0x77,0x7b,0xf2,0x6b,0x6f,0xc5,0x30,0x01,0x67,0x2b,0xfe,0xd7,0xab,0x76,
  0xca,0x82,0xc9,0x7d,0xfa,0x59,0x47,0xf0,0xad,0xd4,0xa2,0xaf,0x9c,0xa4,0x72,0xc0,
  0xb7,0xfd,0x93,0x26,0x36,0x3f,0xf7,0xcc,0x34,0xa5,0xe5,0xf1,0x71,0xd8,0x31,0x15,
  0x04,0xc7,0x23,0xc3,0x18,0x96,0x05,0x9a,0x07,0x12,0x80,0xe2,0xeb,0x27,0xb2,0x75,
  0x09,0x83,0x2c,0x1a,0x1b,0x6e,0x5a,0xa0,0x52,0x3b,0xd6,0xb3,0x29,0xe3,0x2f,0x84,
  0x53,0xd1,0x00,0xed,0x20,0xfc,0xb1,0x5b,0x6a,0xcb,0xbe,0x39,0x4a,0x4c,0x58,0xcf,
  0xd0,0xef,0xaa,0xfb,0x43,0x4d,0x33,0x85,0x45,0xf9,0x02,0x7f,0x50,0x3c,0x9f,0xa8,
  0x51,0xa3,0x40,0x8f,0x92,0x9d,0x38,0xf5,0xbc,0xb6,0xda,0x21,0x10,0xff,0xf3,0xd2,
  0xcd,0x0c,0x13,0xec,0x5f,0x97,0x44,0x17,0xc4,0xa7,0x7e,0x3d,0x64,0x5d,0x19,0x73,
  0x60,0x81,0x4f,0xdc,0x22,0x2a,0x90,0x88,0x46,0xee,0xb8,0x14,0xde,0x5e,0x0b,0xdb,
  0xe0,0x32,0x3a,0x0a,0x49,0x06,0x24,0x5c,0xc2,0xd3,0xac,0x62,0x91,0x95,0xe4,0x79,
  0xe7,0xc8,0x37,0x6d,0x8d,0xd5,0x4e,0xa9,0x6c,0x56,0xf4,0xea,0x65,0x7a,0xae,0x08,
  0xba,0x78,0x25,0x2e,0x1c,0xa6,0xb4,0xc6,0xe8,0xdd,0x74,0x1f,0x4b,0xbd,0x8b,0x8a,
  0x70,0x3e,0xb5,0x66,0x48,0x03,0xf6,0x0e,0x61,0x35,0x57,0xb9,0x86,0xc1,0x1d,0x9e,
  0xe1,0xf8,0x98,0x11,0x69,0xd9,0x8e,0x94,0x9b,0x1e,0x87,0xe9,0xce,0x55,0x28,0xdf,
  0x8c,0xa1,0x89,0x0d,0xbf,0xe6,0x42,0x68,0x41,0x99,0x2d,0x0f,0xb0,0x54,0xbb,0x16,
]);

const AES_INV_SBOX = new Uint8Array(256);
for (let i = 0; i < 256; i += 1) {
  AES_INV_SBOX[AES_SBOX[i]!] = i;
}

const AES_RCON = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36];

function gmul(a: number, b: number): number {
  let p = 0;
  let x = a;
  let y = b;
  for (let i = 0; i < 8; i += 1) {
    if ((y & 1) !== 0) p ^= x;
    const hi = x & 0x80;
    x = (x << 1) & 0xff;
    if (hi !== 0) x ^= 0x1b;
    y >>>= 1;
  }
  return p;
}

function aesExpandKey(key: Uint8Array): { roundKeys: Uint8Array; rounds: number } {
  const nk = key.length / 4;
  if (nk !== 4 && nk !== 6 && nk !== 8) {
    throw new Error("AES key must be 16, 24, or 32 bytes");
  }
  const rounds = nk + 6;
  const totalBytes = (rounds + 1) * 16;
  const rk = new Uint8Array(totalBytes);
  rk.set(key, 0);
  const temp = new Uint8Array(4);
  let i = nk;
  while (i * 4 < totalBytes) {
    const off = (i - 1) * 4;
    temp[0] = rk[off]!;
    temp[1] = rk[off + 1]!;
    temp[2] = rk[off + 2]!;
    temp[3] = rk[off + 3]!;
    if (i % nk === 0) {
      const t0 = temp[0];
      temp[0] = AES_SBOX[temp[1]!]! ^ AES_RCON[i / nk - 1]!;
      temp[1] = AES_SBOX[temp[2]!]!;
      temp[2] = AES_SBOX[temp[3]!]!;
      temp[3] = AES_SBOX[t0]!;
    } else if (nk > 6 && i % nk === 4) {
      temp[0] = AES_SBOX[temp[0]]!;
      temp[1] = AES_SBOX[temp[1]]!;
      temp[2] = AES_SBOX[temp[2]]!;
      temp[3] = AES_SBOX[temp[3]]!;
    }
    const prev = (i - nk) * 4;
    const cur = i * 4;
    for (let j = 0; j < 4; j += 1) {
      rk[cur + j] = rk[prev + j]! ^ temp[j]!;
    }
    i += 1;
  }
  return { roundKeys: rk, rounds };
}

function addRoundKey(s: Uint8Array, rk: Uint8Array, offset: number): void {
  for (let i = 0; i < 16; i += 1) s[i] = s[i]! ^ rk[offset + i]!;
}

function aesEncryptBlock(block: Uint8Array, rk: Uint8Array, rounds: number): Uint8Array {
  const s = new Uint8Array(block);
  addRoundKey(s, rk, 0);
  for (let r = 1; r <= rounds; r += 1) {
    for (let i = 0; i < 16; i += 1) s[i] = AES_SBOX[s[i]!]!;
    // ShiftRows
    let t = s[1]!; s[1] = s[5]!; s[5] = s[9]!; s[9] = s[13]!; s[13] = t;
    t = s[2]!; s[2] = s[10]!; s[10] = t; t = s[6]!; s[6] = s[14]!; s[14] = t;
    t = s[15]!; s[15] = s[11]!; s[11] = s[7]!; s[7] = s[3]!; s[3] = t;
    if (r < rounds) {
      for (let c = 0; c < 16; c += 4) {
        const s0 = s[c]!;
        const s1 = s[c + 1]!;
        const s2 = s[c + 2]!;
        const s3 = s[c + 3]!;
        s[c] = gmul(s0, 2) ^ gmul(s1, 3) ^ s2 ^ s3;
        s[c + 1] = s0 ^ gmul(s1, 2) ^ gmul(s2, 3) ^ s3;
        s[c + 2] = s0 ^ s1 ^ gmul(s2, 2) ^ gmul(s3, 3);
        s[c + 3] = gmul(s0, 3) ^ s1 ^ s2 ^ gmul(s3, 2);
      }
    }
    addRoundKey(s, rk, r * 16);
  }
  return s;
}

function aesDecryptBlock(block: Uint8Array, rk: Uint8Array, rounds: number): Uint8Array {
  const s = new Uint8Array(block);
  addRoundKey(s, rk, rounds * 16);
  for (let r = rounds - 1; r >= 0; r -= 1) {
    // InvShiftRows
    let t = s[13]!; s[13] = s[9]!; s[9] = s[5]!; s[5] = s[1]!; s[1] = t;
    t = s[2]!; s[2] = s[10]!; s[10] = t; t = s[6]!; s[6] = s[14]!; s[14] = t;
    t = s[3]!; s[3] = s[7]!; s[7] = s[11]!; s[11] = s[15]!; s[15] = t;
    for (let i = 0; i < 16; i += 1) s[i] = AES_INV_SBOX[s[i]!]!;
    addRoundKey(s, rk, r * 16);
    if (r > 0) {
      for (let c = 0; c < 16; c += 4) {
        const s0 = s[c]!;
        const s1 = s[c + 1]!;
        const s2 = s[c + 2]!;
        const s3 = s[c + 3]!;
        s[c] = gmul(s0, 14) ^ gmul(s1, 11) ^ gmul(s2, 13) ^ gmul(s3, 9);
        s[c + 1] = gmul(s0, 9) ^ gmul(s1, 14) ^ gmul(s2, 11) ^ gmul(s3, 13);
        s[c + 2] = gmul(s0, 13) ^ gmul(s1, 9) ^ gmul(s2, 14) ^ gmul(s3, 11);
        s[c + 3] = gmul(s0, 11) ^ gmul(s1, 13) ^ gmul(s2, 9) ^ gmul(s3, 14);
      }
    }
  }
  return s;
}

/** Pure-JS AES-128/192/256-CBC encrypt with PKCS#7 padding. */
export function aesCbcEncrypt(
  key: Uint8Array,
  iv: Uint8Array,
  plaintext: Uint8Array,
): Uint8Array {
  if (iv.length !== 16) throw new Error("AES-CBC IV must be 16 bytes");
  const { roundKeys, rounds } = aesExpandKey(key);
  const pad = 16 - (plaintext.length % 16);
  const padded = new Uint8Array(plaintext.length + pad);
  padded.set(plaintext, 0);
  padded.fill(pad, plaintext.length);
  const out = new Uint8Array(padded.length);
  let prev: Uint8Array = iv;
  const xored = new Uint8Array(16);
  for (let off = 0; off < padded.length; off += 16) {
    for (let i = 0; i < 16; i += 1) xored[i] = padded[off + i]! ^ prev[i]!;
    const enc = aesEncryptBlock(xored, roundKeys, rounds);
    out.set(enc, off);
    prev = enc;
  }
  return out;
}

/** Pure-JS AES-128/192/256-CBC decrypt with strict PKCS#7 unpadding. */
export function aesCbcDecrypt(
  key: Uint8Array,
  iv: Uint8Array,
  ciphertext: Uint8Array,
): Uint8Array {
  if (iv.length !== 16) throw new Error("AES-CBC IV must be 16 bytes");
  if (ciphertext.length === 0 || ciphertext.length % 16 !== 0) {
    throw new Error("AES-CBC ciphertext must be a positive multiple of 16 bytes");
  }
  const { roundKeys, rounds } = aesExpandKey(key);
  const out = new Uint8Array(ciphertext.length);
  let prev: Uint8Array = iv;
  for (let off = 0; off < ciphertext.length; off += 16) {
    const block = ciphertext.subarray(off, off + 16);
    const dec = aesDecryptBlock(block, roundKeys, rounds);
    for (let i = 0; i < 16; i += 1) out[off + i] = dec[i]! ^ prev[i]!;
    prev = block;
  }
  const pad = out[out.length - 1]!;
  if (pad < 1 || pad > 16) throw new Error("Invalid PKCS#7 padding");
  let bad = 0;
  for (let i = out.length - pad; i < out.length; i += 1) {
    bad |= out[i]! ^ pad;
  }
  if (bad !== 0) throw new Error("Invalid PKCS#7 padding");
  return out.subarray(0, out.length - pad);
}

/** Pure-JS AES-128/192/256-CTR encrypt/decrypt (big-endian 128-bit counter). */
export function aesCtrCrypt(
  key: Uint8Array,
  initialCounter: Uint8Array,
  input: Uint8Array,
): Uint8Array {
  if (initialCounter.length !== 16) {
    throw new Error("AES-CTR counter block must be 16 bytes");
  }
  const { roundKeys, rounds } = aesExpandKey(key);
  const counter = new Uint8Array(initialCounter);
  const out = new Uint8Array(input.length);
  for (let off = 0; off < input.length; off += 16) {
    const stream = aesEncryptBlock(counter, roundKeys, rounds);
    const take = Math.min(16, input.length - off);
    for (let i = 0; i < take; i += 1) {
      out[off + i] = input[off + i]! ^ stream[i]!;
    }
    for (let i = 15; i >= 0; i -= 1) {
      const next = (counter[i]! + 1) & 0xff;
      counter[i] = next;
      if (next !== 0) break;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Cheerio-style `$` wrapper backed by zero-copy v2 host HTML handles
// ---------------------------------------------------------------------------

export interface HandleHtmlLike {
  parse(html: string): number;
  select(docOrEl: number, selector: string): number[];
  extract(el: number): {
    tagName: string;
    text: string;
    attributes: Record<string, string>;
    href?: string;
    src?: string;
    class?: string;
    id?: string;
    data: Record<string, string>;
    innerHTML: string;
    outerHTML: string;
  };
  selectOne?(docOrEl: number, selector: string): number | null;
  extractMany?(els: readonly number[], fields?: readonly string[]): Array<Record<string, unknown>>;
  text?(el: number): string;
  attr?(el: number, name: string): string | null;
}

export interface HtmlSelection {
  readonly length: number;
  readonly handles: readonly number[];
  first(): HtmlSelection;
  eq(index: number): HtmlSelection;
  find(selector: string): HtmlSelection;
  text(): string;
  attr(name: string): string | undefined;
  data(name: string): string | undefined;
  html(): string;
  outerHtml(): string;
  map<T>(fn: (el: HtmlSelection, index: number) => T): T[];
  extractMany(fields?: readonly string[]): Array<Record<string, unknown>>;
}

/**
 * Lightweight Cheerio-style `$` facade over v2 `context.html` integer handles.
 * Gives Vega/Cheerio authoring ergonomics with zero guest DOM tree bloat.
 */
export function createHtmlHelper(
  api: HandleHtmlLike,
  sourceHtml: string,
): (selector: string) => HtmlSelection {
  const doc = api.parse(sourceHtml);

  const wrap = (handles: readonly number[]): HtmlSelection => {
    const firstHandle = (): number | undefined => handles[0];
    return {
      get length() {
        return handles.length;
      },
      handles,
      first: () => wrap(handles.length > 0 ? [handles[0]!] : []),
      eq: (index: number) => {
        const idx = index < 0 ? handles.length + index : index;
        const h = handles[idx];
        return wrap(h !== undefined ? [h] : []);
      },
      find: (selector: string) => {
        const found: number[] = [];
        for (const h of handles) {
          for (const child of api.select(h, selector)) found.push(child);
        }
        return wrap(found);
      },
      text: () => {
        const h = firstHandle();
        if (h === undefined) return "";
        if (api.text) return api.text(h);
        return api.extract(h).text;
      },
      attr: (name: string) => {
        const h = firstHandle();
        if (h === undefined) return undefined;
        if (api.attr) return api.attr(h, name) ?? undefined;
        return api.extract(h).attributes[name.toLowerCase()];
      },
      data: (name: string) => {
        const h = firstHandle();
        if (h === undefined) return undefined;
        const clean = name.startsWith("data-") ? name.slice(5) : name;
        if (api.attr) return api.attr(h, `data-${clean}`) ?? undefined;
        return api.extract(h).data[clean];
      },
      html: () => {
        const h = firstHandle();
        return h === undefined ? "" : api.extract(h).innerHTML;
      },
      outerHtml: () => {
        const h = firstHandle();
        return h === undefined ? "" : api.extract(h).outerHTML;
      },
      map: <T>(fn: (el: HtmlSelection, index: number) => T): T[] =>
        handles.map((h, i) => fn(wrap([h]), i)),
      extractMany: (fields?: readonly string[]) => {
        if (api.extractMany) return api.extractMany(handles, fields);
        return handles.map((h) => api.extract(h) as unknown as Record<string, unknown>);
      },
    };
  };

  return (selector: string): HtmlSelection => wrap(api.select(doc, selector));
}

// ---------------------------------------------------------------------------
// Pure-JS DASH (.mpd) manifest parser & SRT/WebVTT subtitle helpers
// ---------------------------------------------------------------------------

export interface MpdRepresentation {
  id?: string;
  bandwidth?: number;
  width?: number;
  height?: number;
  codecs?: string;
  mimeType?: string;
  language?: string;
  baseUrl?: string;
  frameRate?: string;
}

export interface ParsedMpd {
  kind: "mpd";
  isLive: boolean;
  durationSeconds?: number;
  minBufferTimeSeconds?: number;
  baseUrl?: string;
  video: MpdRepresentation[];
  audio: MpdRepresentation[];
  subtitles: MpdRepresentation[];
}

export interface SubtitleCue {
  startMs: number;
  endMs: number;
  text: string;
}

function xmlAttrs(tagBody: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([A-Za-z_][\w:.-]*)\s*=\s*"([^"]*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(tagBody)) !== null) {
    out[m[1]!] = m[2]!
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"');
  }
  return out;
}

function parseIsoDurationSeconds(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i.exec(raw.trim());
  if (!m) return undefined;
  const days = m[1] ? Number(m[1]) : 0;
  const hours = m[2] ? Number(m[2]) : 0;
  const mins = m[3] ? Number(m[3]) : 0;
  const secs = m[4] ? Number(m[4]) : 0;
  const total = days * 86_400 + hours * 3_600 + mins * 60 + secs;
  return Number.isFinite(total) ? total : undefined;
}

function extractFirstBaseUrl(xml: string, fallback?: string): string | undefined {
  const m = /<BaseURL[^>]*>([^<]+)<\/BaseURL>/i.exec(xml);
  if (!m) return fallback;
  const raw = m[1]!.trim();
  if (!raw) return fallback;
  return fallback ? resolveRelativeUrl(raw, fallback) : raw;
}

/**
 * Parse a DASH `.mpd` XML manifest into structured video/audio/subtitle
 * representations. Pure JS, zero deps, data-only (never fetches URLs).
 */
export function parseMpd(xml: string, baseUrl?: string): ParsedMpd {
  const mpdOpen = /<MPD\b([^>]*)>/i.exec(xml);
  const rootAttrs = mpdOpen ? xmlAttrs(mpdOpen[1]!) : {};
  const isLive = (rootAttrs.type ?? "").toLowerCase() === "dynamic";
  const durationSeconds = parseIsoDurationSeconds(rootAttrs.mediaPresentationDuration);
  const minBufferTimeSeconds = parseIsoDurationSeconds(rootAttrs.minBufferTime);

  // Use the top-level BaseURL only if it appears before the first Period.
  const firstPeriodIdx = xml.search(/<Period\b/i);
  const headerSlice = firstPeriodIdx === -1 ? xml : xml.slice(0, firstPeriodIdx);
  const rootBase = extractFirstBaseUrl(headerSlice, baseUrl);

  const video: MpdRepresentation[] = [];
  const audio: MpdRepresentation[] = [];
  const subtitles: MpdRepresentation[] = [];

  const adaptRe = /<AdaptationSet\b([^>]*)>([\s\S]*?)<\/AdaptationSet>/gi;
  let adaptMatch: RegExpExecArray | null;
  while ((adaptMatch = adaptRe.exec(xml)) !== null) {
    const aAttrs = xmlAttrs(adaptMatch[1]!);
    const body = adaptMatch[2]!;
    const firstRepIdx = body.search(/<Representation\b/i);
    const adaptHeader = firstRepIdx === -1 ? body : body.slice(0, firstRepIdx);
    const aBase = extractFirstBaseUrl(adaptHeader, rootBase);
    const contentType = (aAttrs.contentType ?? "").toLowerCase();
    const adaptMime = aAttrs.mimeType ?? "";
    const adaptLang = aAttrs.lang;

    const repRe = /<Representation\b([^>]*?)(?:\/>|>([\s\S]*?)<\/Representation>)/gi;
    let repMatch: RegExpExecArray | null;
    while ((repMatch = repRe.exec(body)) !== null) {
      const rAttrs = xmlAttrs(repMatch[1]!);
      const rBody = repMatch[2] ?? "";
      const mimeType = rAttrs.mimeType ?? (adaptMime || undefined);
      const bw = rAttrs.bandwidth !== undefined ? Number(rAttrs.bandwidth) : undefined;
      const w = rAttrs.width !== undefined ? Number(rAttrs.width) : undefined;
      const h = rAttrs.height !== undefined ? Number(rAttrs.height) : undefined;
      const rep: MpdRepresentation = {};
      if (rAttrs.id) rep.id = rAttrs.id;
      if (bw !== undefined && Number.isFinite(bw)) rep.bandwidth = bw;
      if (w !== undefined && Number.isFinite(w)) rep.width = w;
      if (h !== undefined && Number.isFinite(h)) rep.height = h;
      if (rAttrs.codecs ?? aAttrs.codecs) rep.codecs = rAttrs.codecs ?? aAttrs.codecs;
      if (mimeType) rep.mimeType = mimeType;
      if (rAttrs.lang ?? adaptLang) rep.language = rAttrs.lang ?? adaptLang;
      if (rAttrs.frameRate ?? aAttrs.frameRate) {
        rep.frameRate = rAttrs.frameRate ?? aAttrs.frameRate;
      }
      const repBase = extractFirstBaseUrl(rBody, aBase);
      if (repBase) rep.baseUrl = repBase;

      const mimeLower = (mimeType ?? "").toLowerCase();
      if (contentType === "audio" || mimeLower.startsWith("audio/")) {
        audio.push(rep);
      } else if (
        contentType === "text" ||
        mimeLower.startsWith("text/") ||
        mimeLower.includes("ttml") ||
        mimeLower.includes("vtt")
      ) {
        subtitles.push(rep);
      } else {
        video.push(rep);
      }
    }
  }

  return {
    kind: "mpd",
    isLive,
    ...(durationSeconds !== undefined ? { durationSeconds } : {}),
    ...(minBufferTimeSeconds !== undefined ? { minBufferTimeSeconds } : {}),
    ...(rootBase !== undefined ? { baseUrl: rootBase } : {}),
    video,
    audio,
    subtitles,
  };
}

function parseTimestampMs(raw: string): number | null {
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})$/.exec(raw.trim());
  if (!m) return null;
  const hours = m[1] ? Number(m[1]) : 0;
  const mins = Number(m[2]!);
  const secs = Number(m[3]!);
  const fracRaw = m[4]!;
  const ms = Number(fracRaw.padEnd(3, "0"));
  if (!Number.isFinite(hours + mins + secs + ms)) return null;
  return ((hours * 60 + mins) * 60 + secs) * 1000 + ms;
}

function formatVttTimestamp(ms: number): string {
  const clamped = Math.max(0, Math.round(ms));
  const h = Math.floor(clamped / 3_600_000);
  const m = Math.floor((clamped % 3_600_000) / 60_000);
  const s = Math.floor((clamped % 60_000) / 1_000);
  const milli = clamped % 1_000;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(milli).padStart(3, "0")}`;
}

/**
 * Parse SRT or WebVTT subtitle text into normalized `{ startMs, endMs, text }` cues.
 */
export function parseSubtitles(input: string): SubtitleCue[] {
  const cleaned = input.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const blocks = cleaned.split(/\n{2,}/);
  const cues: SubtitleCue[] = [];
  for (const block of blocks) {
    const lines = block.split("\n").filter((l) => l.length > 0);
    if (lines.length === 0) continue;
    if (lines[0]!.startsWith("WEBVTT") || lines[0]!.startsWith("NOTE")) continue;
    let timeIdx = 0;
    if (!lines[0]!.includes("-->") && lines[1]?.includes("-->")) {
      timeIdx = 1;
    }
    const timeLine = lines[timeIdx];
    if (!timeLine || !timeLine.includes("-->")) continue;
    const [rawStart, rawEndPart] = timeLine.split("-->");
    const rawEnd = rawEndPart?.trim().split(/\s+/)[0];
    if (!rawStart || !rawEnd) continue;
    const startMs = parseTimestampMs(rawStart);
    const endMs = parseTimestampMs(rawEnd);
    if (startMs === null || endMs === null || endMs < startMs) continue;
    const text = lines.slice(timeIdx + 1).join("\n").trim();
    cues.push({ startMs, endMs, text });
  }
  return cues;
}

/** Convert SRT (or normalize WebVTT) subtitle text into a valid WebVTT string. */
export function srtToVtt(srt: string): string {
  const cues = parseSubtitles(srt);
  const body = cues
    .map((c) => `${formatVttTimestamp(c.startMs)} --> ${formatVttTimestamp(c.endMs)}\n${c.text}`)
    .join("\n\n");
  return body.length > 0 ? `WEBVTT\n\n${body}\n` : "WEBVTT\n";
}
