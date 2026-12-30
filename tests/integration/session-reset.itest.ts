import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { encode, type JWT } from "next-auth/jwt";
import { authOptions, decodeLive } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { auth, requireMembership, requireUser } from "@/lib/session";
import { platformAdminOrNull, requirePlatformAdmin } from "@/lib/platform-admin";
import { deleteMyAccount, resendVerificationEmail } from "@/server/actions/auth";
import { acceptInvite, inviteMember, revokeInvite } from "@/server/actions/team";
import { createWorkspace } from "@/server/actions/workspace";
import { updatePreferences } from "@/server/actions/preferences";
import { createCustomer } from "@/server/actions/customers";
import { GET as connect } from "@/app/api/google/personal/connect/route";
import { createUser, createWorkspaceWithOwner, fd, resetDatabase } from "./harness";

const jwt = authOptions.callbacks!.jwt!;
const session = authOptions.callbacks!.session!;
const LOGIN = "REDIRECT:/login";

/** Sign in for real, through the callbacks NextAuth calls. */
const signIn = (user: { id: string; email: string; name: string | null }) =>
  jwt({
    token: { name: user.name, email: user.email, sub: user.id },
    user,
    account: null,
    trigger: "signIn",
  } as never) as Promise<JWT>;
/** What /api/auth/session does on every call: run the callback, stamp a new iat. */
const refresh = async (token: JWT, trigger?: "update") => ({
  ...((await jwt({ token, trigger } as never)) as JWT),
  iat: Math.floor(Date.now() / 1000),
});
/** Send this cookie with whatever comes next. */
async function use(token: JWT) {
  (globalThis as { __testSession?: unknown }).__testSession = await session({
    session: { user: { name: token.name, email: token.email }, expires: "" },
    token,
  } as never);
}

let user: { id: string; email: string; name: string | null };
let old: JWT;
let n = 0;
const reset = () => prisma.user.update({ where: { id: user.id }, data: { sessionsValidAfter: new Date() } });
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

beforeAll(resetDatabase);
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await prisma.workspace.deleteMany();
  await prisma.user.deleteMany();
  await prisma.rateLimit.deleteMany();
  user = await createUser("me@reset.test", "Me");
  process.env.PLATFORM_ADMIN_EMAILS = user.email;
  await createWorkspaceWithOwner("Mine", "mine", user.id);
  old = { ...(await signIn(user)), iat: Math.floor(Date.now() / 1000) };
  later(60_000);
  return () => vi.useRealTimers();
});

/** Everything that acts as the signed-in person. */
async function expectShutOut() {
  expect((await auth())?.user?.id).toBeUndefined();
  await expect(requireUser()).rejects.toThrow(LOGIN);
  await expect(requireMembership("mine")).rejects.toThrow(LOGIN);

  const invites = await prisma.invite.count();
  await expect(inviteMember(fd({ slug: "mine", email: "x@evil.test", role: "OWNER" }))).rejects.toThrow(LOGIN);
  const theirs = await createUser(`boss${++n}@reset.test`, "Boss");
  const ws = await createWorkspaceWithOwner("Theirs", `theirs-${n}`, theirs.id);
  const invite = await prisma.invite.create({
    data: { email: user.email, workspaceId: ws.id, role: "OWNER", token: `t${n}`, invitedBy: theirs.id },
  });
  await expect(acceptInvite(invite.token)).rejects.toThrow(LOGIN);
  expect(await prisma.membership.count({ where: { userId: user.id } })).toBe(1);
  expect(await prisma.invite.count()).toBe(invites + 1);

  await expect(createWorkspace(fd({ name: "Another" }))).rejects.toThrow(LOGIN);
  await expect(createCustomer("mine", fd({ name: "C" }))).rejects.toThrow(LOGIN);
  await expect(updatePreferences(fd({ theme: "dark", colorPreset: "rose", locale: "bn" }))).rejects.toThrow(LOGIN);
  expect(await platformAdminOrNull()).toBeNull();
  await expect(requirePlatformAdmin()).rejects.toThrow(LOGIN);
  expect(await deleteMyAccount(fd({ confirmEmail: user.email }))).toMatchObject({ ok: false });
  expect(await resendVerificationEmail()).toMatchObject({ ok: false });
  const res = await connect(new NextRequest("http://localhost:3000/api/google/personal/connect?slug=mine"));
  expect(new URL(res.headers.get("location")!).pathname).toBe("/login");
}
async function expectSignedIn() {
  expect((await auth())?.user?.id).toBe(user.id);
  expect((await requireMembership("mine")).membership.role).toBe("OWNER");
  expect((await platformAdminOrNull())?.id).toBe(user.id);
}

describe("after a password reset", () => {
  it("a cookie from before it is refused everywhere", async () => {
    await reset();
    await use(old);
    await expectShutOut();
  });

  it("and stays refused however often it refreshes itself", async () => {
    await reset();
    later(60_000);
    await use(await refresh(old));
    await expectShutOut();
    await use(await refresh(await refresh(old), "update"));
    await expectShutOut();
  });

  it("NextAuth's own endpoints see no session in it either", async () => {
    // They decode the cookie themselves: to refresh it, and on a Google sign-in,
    // where an account signed in already has the Google account attached to it.
    const secret = "test-secret";
    const read = async (token: JWT) => decodeLive({ token: await encode({ token, secret }), secret });
    expect(await read(old)).toMatchObject({ uid: user.id, authAt: old.authAt });
    await reset();
    expect(await read(old)).toBeNull();
    expect(await read(await refresh(old))).toBeNull();
    expect(await read(await signIn(user))).toMatchObject({ uid: user.id });
    // The sign-in flow keeps its own short-lived values the same way.
    expect(await read({ value: "pkce" } as never)).toMatchObject({ value: "pkce" });
    expect(await decodeLive({ token: "junk", secret }).catch(() => null)).toBeNull();
  });

  it("a cookie from before sign-in times were recorded is refused too", async () => {
    await reset();
    const { authAt: _, ...legacy } = old;
    await use(await refresh(legacy));
    await expectShutOut();
  });

  it("signing in again works, and goes on working", async () => {
    await reset();
    const fresh = await signIn(user);
    await use(fresh);
    await expectSignedIn();
    later(86_400_000);
    await use(await refresh(fresh, "update"));
    await expectSignedIn();
  });
});

describe("without a reset", () => {
  it("everybody stays signed in, including cookies from before this change", async () => {
    await use(await refresh(old));
    await expectSignedIn();
    const { authAt: _, ...legacy } = old;
    await use(await refresh(legacy));
    await expectSignedIn();
  });

  it("the sign-in time survives refreshes and updates", async () => {
    const at = old.authAt;
    expect(at).toBeTypeOf("number");
    later(86_400_000);
    expect((await refresh(await refresh(old), "update")).authAt).toBe(at);
  });

  it("a deleted account's cookie is signed out", async () => {
    await prisma.workspace.deleteMany();
    await prisma.user.delete({ where: { id: user.id } });
    await use(old);
    expect((await auth())?.user?.id).toBeUndefined();
  });
});

describe("inviting", () => {
  it("still works for an owner, and only for full team access", async () => {
    await use(old);
    expect(await inviteMember(fd({ slug: "mine", email: "new@reset.test", role: "STAFF" }))).toMatchObject({ ok: true });
    const invite = await prisma.invite.findFirstOrThrow();

    // Somebody else's owner can't revoke it, whichever slug they send.
    const them = await createUser("them@reset.test", "Them");
    await createWorkspaceWithOwner("Them", "them", them.id);
    await use(await signIn(them));
    await revokeInvite(fd({ slug: "them", inviteId: invite.id }));
    await revokeInvite(fd({ slug: "mine", inviteId: invite.id }));
    expect(await prisma.invite.count()).toBe(1);
    expect(await inviteMember(fd({ slug: "mine", email: "a@b.test", role: "OWNER" }))).toMatchObject({ ok: false });

    await use(old);
    await prisma.membership.updateMany({ where: { userId: user.id }, data: { permissions: { team: "view" } } });
    expect(await inviteMember(fd({ slug: "mine", email: "a@b.test", role: "OWNER" }))).toMatchObject({ ok: false });
    await revokeInvite(fd({ slug: "mine", inviteId: invite.id }));
    expect(await prisma.invite.count()).toBe(1);

    await prisma.membership.updateMany({ where: { userId: user.id }, data: { permissions: {} } });
    await revokeInvite(fd({ slug: "mine", inviteId: invite.id }));
    expect(await prisma.invite.count()).toBe(0);
  });
});
