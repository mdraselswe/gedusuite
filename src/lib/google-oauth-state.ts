import { randomBytes, timingSafeEqual } from "node:crypto";
import type { NextRequest, NextResponse } from "next/server";

/**
 * The `state` of the Google consent flow.
 *
 * It travels through the browser and Google and comes back unsigned, so nothing
 * in it is trusted on its own: the nonce has to match a cookie only our own
 * /connect sets, and the callback still checks access to the slug itself.
 */
export type OAuthPurpose = "personal" | "reseller";
export type OAuthState = { uid: string; slug: string; purpose: OAuthPurpose };

const COOKIE = "gedusuite-google-oauth";
const COOKIE_PATH = "/api/google/personal";
/** Long enough to pick an account and read Google's consent screen. */
const MAX_AGE_SEC = 10 * 60;

export function newOAuthState(fields: OAuthState): { state: string; nonce: string } {
  const nonce = randomBytes(32).toString("base64url");
  return { nonce, state: Buffer.from(JSON.stringify({ ...fields, nonce })).toString("base64url") };
}

export function setNonce(res: NextResponse, nonce: string): void {
  res.cookies.set(COOKIE, nonce, {
    httpOnly: true,
    secure: true,
    // Lax, not strict: the way back is a top-level navigation from Google.
    sameSite: "lax",
    path: COOKIE_PATH,
    maxAge: MAX_AGE_SEC,
  });
}

/** Every answer from the callback spends the nonce, whether it worked or not. */
export function clearNonce(res: NextResponse): void {
  res.cookies.set(COOKIE, "", { httpOnly: true, secure: true, sameSite: "lax", path: COOKIE_PATH, maxAge: 0 });
}

/**
 * What came back from Google. `valid` is false unless this browser started this
 * flow; the slug and purpose are still returned so an error can be shown on the
 * page the person came from.
 */
export function readOAuthState(req: NextRequest): OAuthState & { valid: boolean } {
  let parsed: Record<string, unknown> = {};
  try {
    const raw = JSON.parse(Buffer.from(req.nextUrl.searchParams.get("state") ?? "", "base64url").toString());
    if (raw && typeof raw === "object") parsed = raw;
  } catch {
    /* not ours */
  }
  const text = (k: string) => (typeof parsed[k] === "string" ? (parsed[k] as string) : "");
  // Slugs are only ever [a-z0-9-]; anything else could steer the redirect.
  const slug = /^[a-z0-9-]+$/i.test(text("slug")) ? text("slug") : "";
  const given = Buffer.from(text("nonce"));
  const expected = Buffer.from(req.cookies.get(COOKIE)?.value ?? "");
  return {
    uid: text("uid"),
    slug,
    purpose: text("purpose") === "reseller" ? "reseller" : "personal",
    valid: given.length > 0 && given.length === expected.length && timingSafeEqual(given, expected),
  };
}
