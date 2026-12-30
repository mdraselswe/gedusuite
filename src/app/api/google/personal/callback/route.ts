import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { auth } from "@/lib/session";
import { requireAccess } from "@/lib/authz";
import { prisma } from "@/lib/prisma";
import { exchangeCode } from "@/lib/google-personal";
import { encrypt } from "@/lib/crypto";
import { clearNonce, readOAuthState } from "@/lib/google-oauth-state";
import { connectResellerGoogle } from "@/lib/reseller-connect";

// OAuth callback — stores the user's encrypted tokens, then returns to Settings.
export async function GET(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.id) return NextResponse.redirect(new URL("/login", req.url));

  const res = await handleCallback(req, session.user.id);
  clearNonce(res);
  return res;
}

async function handleCallback(req: NextRequest, userId: string): Promise<NextResponse> {
  const code = req.nextUrl.searchParams.get("code");
  const { uid, slug, purpose, valid } = readOAuthState(req);
  // This browser started the flow, as the person who is signed in now.
  const ours = valid && uid === userId;

  if (purpose === "reseller") {
    const resellerBack = slug ? `/${slug}/products/reseller` : "/";
    if (!code || !slug || !ours) {
      return NextResponse.redirect(new URL(`${resellerBack}?google=error`, req.url));
    }
    const res = await connectResellerGoogle(slug, code);
    const q = res.ok ? "google=connected" : `google=error&reason=${encodeURIComponent(res.error)}`;
    return NextResponse.redirect(new URL(`${resellerBack}?${q}`, req.url));
  }

  const back = slug ? `/${slug}/settings/backup` : "/";
  if (!code || !slug || !ours) {
    return NextResponse.redirect(new URL(`${back}?personal=error`, req.url));
  }
  // The nightly job sends this workspace's data to the account being connected,
  // so it takes the same access as "Sync now". Before anything is stored.
  const gate = await requireAccess(slug, "backup", "view");
  if (!gate.ok) return NextResponse.redirect(new URL(`${back}?personal=error`, req.url));
  const workspaceId = gate.access.workspaceId;

  try {
    const tokens = await exchangeCode(code);
    if (!tokens.access_token) throw new Error("No access token returned");
    await prisma.userGoogleConnection.upsert({
      where: { userId },
      create: {
        userId,
        accessToken: encrypt(tokens.access_token),
        refreshToken: tokens.refresh_token ? encrypt(tokens.refresh_token) : null,
        expiryDate: tokens.expiry_date ? BigInt(tokens.expiry_date) : null,
        workspaceId,
      },
      update: {
        accessToken: encrypt(tokens.access_token),
        ...(tokens.refresh_token ? { refreshToken: encrypt(tokens.refresh_token) } : {}),
        expiryDate: tokens.expiry_date ? BigInt(tokens.expiry_date) : null,
        connectedAt: new Date(),
        workspaceId,
      },
    });
    return NextResponse.redirect(new URL(`${back}?personal=connected`, req.url));
  } catch {
    return NextResponse.redirect(new URL(`${back}?personal=error`, req.url));
  }
}
