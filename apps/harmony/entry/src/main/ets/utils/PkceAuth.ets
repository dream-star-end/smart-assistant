// Pure ArkTS RFC 7636 PKCE (S256) and openclaude://auth/callback URI parser
// Zero external dependencies, 100% compatible with HarmonyOS NEXT offline CLT strict ArkTS.

export const NATIVE_AUTH_REDIRECT_URI: string = 'openclaude://auth/callback';

export class PkcePair {
  state: string = '';
  codeVerifier: string = '';
  codeChallenge: string = '';
  origin: string = '';
}

export class ParsedAuthCallback {
  ok: boolean = false;
  isError: boolean = false;
  code: string = '';
  state: string = '';
  error: string = '';
  profileHint: string = '';
  reason: string = '';
}

const HEX_CHARS: string = '0123456789abcdef';
const B64URL_CHARS: string = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

const SHA256_K: number[] = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
];

export type SecureRandomBytesProvider = (count: number) => Uint8Array;

let secureRandomProvider: SecureRandomBytesProvider | null = null;
let fallbackEntropyCounter: number = 1;
let fallbackEntropyState: Uint8Array = new Uint8Array(32);
let fallbackEntropySeeded: boolean = false;

export function setSecureRandomProvider(provider: SecureRandomBytesProvider | null): void {
  secureRandomProvider = provider;
}

function mixFallbackSeed(): void {
  const seedStr: string = Date.now().toString(16) + ':' + (++fallbackEntropyCounter).toString(16) + ':clarvy_pkce_v1';
  fallbackEntropyState = sha256Bytes(asciiToBytes(seedStr));
  fallbackEntropySeeded = true;
}

function randomBytesSecure(count: number): Uint8Array {
  if (secureRandomProvider !== null) {
    try {
      const provided: Uint8Array = secureRandomProvider(count);
      if (provided !== undefined && provided !== null && provided.length >= count) {
        return provided.length === count ? provided : provided.slice(0, count);
      }
    } catch (_err) {
      // Fallback to SHA-256 DRBG if platform CSPRNG throws in restricted environment
    }
  }
  if (!fallbackEntropySeeded) {
    mixFallbackSeed();
  }
  const out: Uint8Array = new Uint8Array(count);
  let written: number = 0;
  while (written < count) {
    const now: number = Date.now();
    const ctr: number = ++fallbackEntropyCounter;
    const blockInput: Uint8Array = new Uint8Array(40);
    for (let i: number = 0; i < 32; i++) {
      blockInput[i] = fallbackEntropyState[i];
    }
    blockInput[32] = (now >>> 24) & 0xff;
    blockInput[33] = (now >>> 16) & 0xff;
    blockInput[34] = (now >>> 8) & 0xff;
    blockInput[35] = now & 0xff;
    blockInput[36] = (ctr >>> 24) & 0xff;
    blockInput[37] = (ctr >>> 16) & 0xff;
    blockInput[38] = (ctr >>> 8) & 0xff;
    blockInput[39] = ctr & 0xff;
    const digest: Uint8Array = sha256Bytes(blockInput);
    fallbackEntropyState = digest;
    const take: number = (count - written) < 32 ? (count - written) : 32;
    for (let i: number = 0; i < take; i++) {
      out[written + i] = digest[i];
    }
    written += take;
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let out: string = '';
  for (let i: number = 0; i < bytes.length; i++) {
    const b: number = bytes[i];
    out += HEX_CHARS.charAt((b >> 4) & 0x0f);
    out += HEX_CHARS.charAt(b & 0x0f);
  }
  return out;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let out: string = '';
  const len: number = bytes.length;
  let i: number = 0;
  while (i < len) {
    const b0: number = bytes[i];
    const has1: boolean = i + 1 < len;
    const has2: boolean = i + 2 < len;
    const b1: number = has1 ? bytes[i + 1] : 0;
    const b2: number = has2 ? bytes[i + 2] : 0;

    out += B64URL_CHARS.charAt((b0 >> 2) & 0x3f);
    out += B64URL_CHARS.charAt(((b0 & 0x03) << 4) | ((b1 >> 4) & 0x0f));
    if (has1) {
      out += B64URL_CHARS.charAt(((b1 & 0x0f) << 2) | ((b2 >> 6) & 0x03));
    }
    if (has2) {
      out += B64URL_CHARS.charAt(b2 & 0x3f);
    }
    i += 3;
  }
  return out;
}

function asciiToBytes(s: string): Uint8Array {
  const out: Uint8Array = new Uint8Array(s.length);
  for (let i: number = 0; i < s.length; i++) {
    out[i] = s.charCodeAt(i) & 0xff;
  }
  return out;
}

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

function sha256Bytes(data: Uint8Array): Uint8Array {
  const bitLenHi: number = Math.floor((data.length * 8) / 4294967296);
  const bitLenLo: number = (data.length * 8) >>> 0;
  const paddedLen: number = Math.ceil((data.length + 9) / 64) * 64;
  const msg: Uint8Array = new Uint8Array(paddedLen);
  for (let i: number = 0; i < data.length; i++) {
    msg[i] = data[i];
  }
  msg[data.length] = 0x80;
  msg[paddedLen - 8] = (bitLenHi >>> 24) & 0xff;
  msg[paddedLen - 7] = (bitLenHi >>> 16) & 0xff;
  msg[paddedLen - 6] = (bitLenHi >>> 8) & 0xff;
  msg[paddedLen - 5] = bitLenHi & 0xff;
  msg[paddedLen - 4] = (bitLenLo >>> 24) & 0xff;
  msg[paddedLen - 3] = (bitLenLo >>> 16) & 0xff;
  msg[paddedLen - 2] = (bitLenLo >>> 8) & 0xff;
  msg[paddedLen - 1] = bitLenLo & 0xff;

  let h0: number = 0x6a09e667;
  let h1: number = 0xbb67ae85;
  let h2: number = 0x3c6ef372;
  let h3: number = 0xa54ff53a;
  let h4: number = 0x510e527f;
  let h5: number = 0x9b05688c;
  let h6: number = 0x1f83d9ab;
  let h7: number = 0x5be0cd19;

  const w: Int32Array = new Int32Array(64);
  for (let offset: number = 0; offset < paddedLen; offset += 64) {
    for (let i: number = 0; i < 16; i++) {
      const idx: number = offset + i * 4;
      w[i] = (
        ((msg[idx] & 0xff) << 24) |
        ((msg[idx + 1] & 0xff) << 16) |
        ((msg[idx + 2] & 0xff) << 8) |
        (msg[idx + 3] & 0xff)
      ) | 0;
    }
    for (let i: number = 16; i < 64; i++) {
      const s0: number = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1: number = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }

    let a: number = h0;
    let b: number = h1;
    let c: number = h2;
    let d: number = h3;
    let e: number = h4;
    let f: number = h5;
    let g: number = h6;
    let h: number = h7;

    for (let i: number = 0; i < 64; i++) {
      const S1: number = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch: number = (e & f) ^ ((~e) & g);
      const temp1: number = (h + S1 + ch + SHA256_K[i] + w[i]) | 0;
      const S0: number = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj: number = (a & b) ^ (a & c) ^ (b & c);
      const temp2: number = (S0 + maj) | 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) | 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) | 0;
    }

    h0 = (h0 + a) | 0;
    h1 = (h1 + b) | 0;
    h2 = (h2 + c) | 0;
    h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0;
    h5 = (h5 + f) | 0;
    h6 = (h6 + g) | 0;
    h7 = (h7 + h) | 0;
  }

  const digest: Uint8Array = new Uint8Array(32);
  const words: number[] = [h0, h1, h2, h3, h4, h5, h6, h7];
  for (let i: number = 0; i < 8; i++) {
    const v: number = words[i];
    digest[i * 4] = (v >>> 24) & 0xff;
    digest[i * 4 + 1] = (v >>> 16) & 0xff;
    digest[i * 4 + 2] = (v >>> 8) & 0xff;
    digest[i * 4 + 3] = v & 0xff;
  }
  return digest;
}

export function generatePkcePair(origin: string): PkcePair {
  const pair: PkcePair = new PkcePair();
  const stateBytes: Uint8Array = randomBytesSecure(16);
  const verifierBytes: Uint8Array = randomBytesSecure(32);
  pair.state = 'nat_' + bytesToHex(stateBytes);
  pair.codeVerifier = bytesToBase64Url(verifierBytes);
  pair.codeChallenge = bytesToBase64Url(sha256Bytes(asciiToBytes(pair.codeVerifier)));
  pair.origin = origin;
  return pair;
}

export function buildNativeAuthorizeUrl(origin: string, pair: PkcePair): string {
  return (
    origin +
    '/auth/native/authorize?client_mode=native' +
    '&code_challenge=' + encodeURIComponent(pair.codeChallenge) +
    '&code_challenge_method=S256' +
    '&redirect_uri=' + encodeURIComponent(NATIVE_AUTH_REDIRECT_URI) +
    '&state=' + encodeURIComponent(pair.state)
  );
}

export function parseAuthCallbackUri(rawUri: string): ParsedAuthCallback {
  const out: ParsedAuthCallback = new ParsedAuthCallback();
  const trimmed: string = rawUri.trim();
  if (!trimmed.startsWith(NATIVE_AUTH_REDIRECT_URI)) {
    out.reason = 'unsupported-route';
    return out;
  }
  const qIdx: number = trimmed.indexOf('?');
  if (qIdx < 0 || qIdx >= trimmed.length - 1) {
    out.reason = 'missing-query';
    return out;
  }
  let queryStr: string = trimmed.substring(qIdx + 1);
  const hashIdx: number = queryStr.indexOf('#');
  if (hashIdx >= 0) {
    queryStr = queryStr.substring(0, hashIdx);
  }
  const pairs: string[] = queryStr.split('&');
  for (let i: number = 0; i < pairs.length; i++) {
    const seg: string = pairs[i];
    if (seg.length === 0) {
      continue;
    }
    const eqIdx: number = seg.indexOf('=');
    const rawKey: string = eqIdx >= 0 ? seg.substring(0, eqIdx) : seg;
    const rawVal: string = eqIdx >= 0 ? seg.substring(eqIdx + 1) : '';
    let key: string = rawKey;
    let val: string = rawVal;
    try {
      key = decodeURIComponent(rawKey);
      val = decodeURIComponent(rawVal.replace(/\+/g, ' '));
    } catch (_err) {
      // Keep raw strings if decoding fails
    }
    if (key === 'code') {
      out.code = val.trim();
    } else if (key === 'state') {
      out.state = val.trim();
    } else if (key === 'error') {
      out.error = val.trim();
    } else if (key === 'profile_hint') {
      out.profileHint = val.trim();
    }
  }

  if (out.error.length > 0) {
    out.ok = true;
    out.isError = true;
    return out;
  }
  if (out.code.length >= 16 && out.state.length >= 8) {
    out.ok = true;
    out.isError = false;
    return out;
  }
  out.reason = 'invalid-params';
  return out;
}
