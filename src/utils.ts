import type { Env, PublicUser } from "./types";

export function json(data: unknown, status = 200, headers: HeadersInit = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...headers,
    },
  });
}

export function error(message: string, status = 400): Response {
  return json({ error: message }, status);
}

export function now(): number {
  return Date.now();
}

export function id(prefix = ""): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return prefix ? `${prefix}_${hex}` : hex;
}

export function pairUserIds(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
}

export async function readJson<T>(request: Request): Promise<T | null> {
  try {
    return (await request.json()) as T;
  } catch {
    return null;
  }
}

export function getBearerToken(request: Request): string | null {
  const auth = request.headers.get("authorization");
  if (auth?.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim() || null;
  }
  const cookie = request.headers.get("cookie") || "";
  const match = cookie.match(/(?:^|;\s*)privchat_session=([^;]+)/);
  return match ? decodeURIComponent(match[1]) : null;
}

export function sessionCookie(token: string, maxAgeSeconds: number): string {
  const secure = "Secure; ";
  return `privchat_session=${encodeURIComponent(token)}; Path=/; HttpOnly; ${secure}SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}

export function clearSessionCookie(): string {
  return "privchat_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0";
}

function toHex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function sha256Hex(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  return toHex(await crypto.subtle.digest("SHA-256", data));
}

export async function pbkdf2Hash(password: string, saltHex: string): Promise<string> {
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, [
    "deriveBits",
  ]);
  const salt = hexToBytes(saltHex);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: 100_000, hash: "SHA-256" },
    keyMaterial,
    256,
  );
  return toHex(bits);
}

export function randomSaltHex(bytes = 16): string {
  return toHex(crypto.getRandomValues(new Uint8Array(bytes)).buffer);
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export async function hmacSign(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return toHex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload)));
}

export async function hmacVerify(secret: string, payload: string, sig: string): Promise<boolean> {
  const expected = await hmacSign(secret, payload);
  if (expected.length !== sig.length) return false;
  let ok = 0;
  for (let i = 0; i < expected.length; i++) {
    ok |= expected.charCodeAt(i) ^ sig.charCodeAt(i);
  }
  return ok === 0;
}

export function mediaSigningSecret(env: Env): string {
  return env.MEDIA_SIGNING_SECRET || env.SESSION_SECRET || "dev-media-secret";
}

export function sessionSecret(env: Env): string {
  return env.SESSION_SECRET || "dev-session-secret";
}

export const ALLOWED_IMAGE_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
]);

export async function signedMediaUrl(
  env: Env,
  mediaId: string,
  requestOrigin: string,
): Promise<string> {
  const ttl = Number(env.MEDIA_URL_TTL_SECONDS || "300");
  const exp = Math.floor(Date.now() / 1000) + ttl;
  const payload = `${mediaId}.${exp}`;
  const sig = await hmacSign(mediaSigningSecret(env), payload);
  return `${requestOrigin}/api/media/${mediaId}/content?exp=${exp}&sig=${sig}`;
}

export const MAX_AVATAR_BYTES = 1024 * 1024;

const DAY_SECONDS = 24 * 60 * 60;

/**
 * Signed avatar URL. Expiry is bucketed to day boundaries so the URL stays
 * stable (and browser-cacheable) within a day; `v` busts the cache on change.
 */
export async function signedAvatarUrl(
  env: Env,
  userId: string,
  version: number,
): Promise<string> {
  const exp = (Math.floor(Date.now() / 1000 / DAY_SECONDS) + 2) * DAY_SECONDS;
  const sig = await hmacSign(mediaSigningSecret(env), `avatar.${userId}.${version}.${exp}`);
  return `/api/avatars/${userId}?v=${version}&exp=${exp}&sig=${sig}`;
}

export async function avatarUrlFor(
  env: Env,
  user: { id: string; avatar_key?: string | null; avatar_updated_at?: number | null },
): Promise<string | null> {
  if (!user.avatar_key) return null;
  return signedAvatarUrl(env, user.id, user.avatar_updated_at || 0);
}

export async function userDto(
  env: Env,
  u: {
    id: string;
    username: string;
    nickname?: string | null;
    avatar_key?: string | null;
    avatar_updated_at?: number | null;
  },
): Promise<PublicUser> {
  return {
    id: u.id,
    username: u.username,
    nickname: u.nickname || null,
    avatarUrl: await avatarUrlFor(env, u),
  };
}
