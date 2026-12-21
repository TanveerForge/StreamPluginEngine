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
  if (entry.startsWith("/")) return `${origin}${entry}`;
  const cleanBase = baseUrl.split("?")[0]!.split("#")[0]!;
  const lastSlash = cleanBase.lastIndexOf("/");
  const dir = lastSlash > schemeEnd + 2 ? cleanBase.slice(0, lastSlash + 1) : `${origin}/`;
  return `${dir}${entry}`;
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
