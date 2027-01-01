import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { GET as connect } from "@/app/api/google/personal/connect/route";
import { GET as callback } from "@/app/api/google/personal/callback/route";
import { GET as cron } from "@/app/api/cron/personal-backup/route";
import { removeMember, updateMemberRole } from "@/server/actions/team";
import { actAs, addMember, createUser, createWorkspaceWithOwner, resetDatabase } from "./harness";

/** Google is faked; who may connect, and what gets built for whom, is real. */
const google = vi.hoisted(() => ({
  exchanged: [] as string[],
  snapshots: [] as string[],
  uploads: 0,
  failFor: null as string | null,
}));
vi.mock("@/lib/google-personal", async (original) => ({
  ...(await original<object>()),
  personalBackupConfigured: () => true,
  consentUrl: (state: string) => `https://accounts.google.com/consent?state=${state}`,
  exchangeCode: async (code: string) => {
    google.exchanged.push(code);
    return { access_token: `at-${code}`, refresh_token: `rt-${code}`, expiry_date: 1 };
  },
  clientForConnection: () => ({ credentials: {} }),
}));
vi.mock("@/lib/google", async (original) => ({
  ...(await original<object>()),
  syncSnapshotForUser: async () => {
    google.uploads++;
    return { sheetId: "sheet", url: "u" };
  },
  uploadJsonBackupToDrive: async () => ({ url: "json" }),
}));
vi.mock("@/lib/backup", async (original) => {
  const real = await original<typeof import("@/lib/backup")>();
  return {
    ...real,
    buildSnapshot: async (id: string) => {
      google.snapshots.push(id);
      if (google.failFor === id) throw new Error("snapshot failed");
      return real.buildSnapshot(id);
    },
  };
});
vi.mock("@/lib/reseller-sheet", async (original) => ({
  ...(await original<object>()),
  googleAccountEmail: async () => "sheet@shop.test",
}));

const ORIGIN = "http://localhost:3000";
let shop: string;
let other: string;
let owner: string;
let partner: string;
let staff: string;
let outsider: string;

const connection = (userId: string) => prisma.userGoogleConnection.findUnique({ where: { userId } });
const connectTo = (userId: string, workspaceId: string) =>
  prisma.userGoogleConnection.create({ data: { userId, workspaceId, accessToken: "x", refreshToken: "y" } });

/** Press "Connect", and come back from Google with the same browser. */
async function start(slug: string, purpose?: string) {
  const res = await connect(
    new NextRequest(`${ORIGIN}/api/google/personal/connect?slug=${slug}${purpose ? `&purpose=${purpose}` : ""}`),
  );
  const to = new URL(res.headers.get("location")!);
  return { res, to, state: to.searchParams.get("state"), cookie: res.cookies.getAll()[0] };
}
async function finish(state: string | null, cookie?: { name: string; value: string }, code = "c1") {
  const req = new NextRequest(`${ORIGIN}/api/google/personal/callback?code=${code}&state=${state ?? ""}`);
  if (cookie) req.cookies.set(cookie.name, cookie.value);
  const res = await callback(req);
  return { res, to: res.headers.get("location")! };
}
const forged = (fields: object) => Buffer.from(JSON.stringify(fields)).toString("base64url");
async function runCron() {
  const res = await cron(
    new NextRequest(`${ORIGIN}/api/cron/personal-backup`, { headers: { authorization: "Bearer cron-test" } }),
  );
  expect(res.status).toBe(200);
  return res.json();
}

beforeAll(async () => {
  process.env.CRON_SECRET = "cron-test";
  process.env.BACKUP_ENCRYPTION_KEY ||= "0".repeat(64);
  await resetDatabase();
});
beforeEach(async () => {
  await prisma.workspace.deleteMany();
  await prisma.user.deleteMany();
  Object.assign(google, { exchanged: [], snapshots: [], uploads: 0, failFor: null });
  const people = await Promise.all(
    ["owner", "partner", "staff", "outsider"].map((n) => createUser(`${n}@pb.test`, n)),
  );
  [owner, partner, staff, outsider] = people.map((p) => p.id);
  shop = (await createWorkspaceWithOwner("Shop", "shop", owner)).id;
  other = (await createWorkspaceWithOwner("Other", "other", outsider)).id;
  await addMember(shop, partner, "PARTNER");
  await addMember(shop, staff, "STAFF");
});

describe("connecting a personal Google account", () => {
  it("works for a member who may see backups", async () => {
    await actAs(partner);
    const { state, cookie } = await start("shop");
    expect(cookie).toMatchObject({ httpOnly: true, secure: true, sameSite: "lax" });
    expect(cookie.maxAge).toBeLessThanOrEqual(900);
    const { to, res } = await finish(state, cookie);
    expect(to).toContain("/shop/settings/backup?personal=connected");
    expect((await connection(partner))?.workspaceId).toBe(shop);
    // Good for one use.
    expect(res.cookies.get(cookie.name)).toMatchObject({ value: "", maxAge: 0 });
  });

  it.each([
    ["a non-member", () => outsider],
    ["a member without backup access", () => staff],
  ])("is refused at the start for %s", async (_who, id) => {
    await actAs(id());
    const { to, state } = await start("shop");
    expect(to.host).toBe("localhost:3000");
    expect(state).toBeNull();
  });

  it.each([
    ["a non-member", () => outsider],
    ["a member without backup access", () => staff],
  ])("is refused on the way back for %s, leaving their connection alone", async (_who, id) => {
    await connectTo(id(), other);
    const before = await connection(id());
    await actAs(id());
    // Gets a real nonce for a place they may use, then points it at the shop.
    if (id() === staff) await addMember(other, staff, "PARTNER");
    const { state, cookie } = await start("other");
    const fields = JSON.parse(Buffer.from(state!, "base64url").toString());
    const { to } = await finish(forged({ ...fields, slug: "shop" }), cookie);
    expect(to).toContain("personal=error");
    expect(google.exchanged).toEqual([]);
    expect(await connection(id())).toEqual(before);
  });

  it("is refused when access was lost while Google was asking", async () => {
    await actAs(partner);
    const { state, cookie } = await start("shop");
    await prisma.membership.updateMany({ where: { userId: partner }, data: { permissions: { backup: "none" } } });
    expect((await finish(state, cookie)).to).toContain("personal=error");
    expect(await connection(partner)).toBeNull();
  });

  it("is refused with a missing, wrong or reused nonce", async () => {
    await actAs(partner);
    const { state, cookie } = await start("shop");
    expect((await finish(state)).to).toContain("personal=error");
    expect((await finish(state, { name: cookie.name, value: "guess" })).to).toContain("personal=error");
    expect((await finish(forged({ uid: partner, slug: "shop" }), cookie)).to).toContain("personal=error");
    expect((await finish("", cookie)).to).toContain("personal=error");
    expect(google.exchanged).toEqual([]);
    expect(await connection(partner)).toBeNull();
  });

  it("still connects the reseller sheet, with the same nonce rule", async () => {
    await actAs(owner);
    const { state, cookie } = await start("shop", "reseller");
    expect((await finish(state)).to).toContain("/shop/products/reseller?google=error");
    expect(await prisma.resellerPriceList.count()).toBe(0);
    expect((await finish(state, cookie)).to).toContain("/shop/products/reseller?google=connected");
    expect((await prisma.resellerPriceList.findUniqueOrThrow({ where: { workspaceId: shop } })).googleEmail).toBe(
      "sheet@shop.test",
    );
    expect(await connection(owner)).toBeNull();
  });
});

describe("the nightly personal backup", () => {
  it("skips people who left, were demoted or were narrowed, before building anything", async () => {
    const narrowed = await createUser("narrowed@pb.test", "narrowed");
    await prisma.membership.create({
      data: { workspaceId: shop, userId: narrowed.id, role: "OWNER", permissions: { backup: "none" } },
    });
    for (const id of [outsider, staff, narrowed.id]) await connectTo(id, shop);
    await runCron();
    expect(google.snapshots).toEqual([]);
    expect(google.uploads).toBe(0);
    for (const id of [outsider, staff, narrowed.id]) {
      // The Google link itself is theirs and stays; only the shop is taken off it.
      expect(await connection(id)).toMatchObject({ workspaceId: null, accessToken: "x" });
    }
  });

  it("still backs up the people who may, even when another one fails", async () => {
    await connectTo(partner, shop);
    await connectTo(outsider, other);
    for (const failing of [shop, other]) {
      google.failFor = failing;
      google.uploads = 0;
      const { results } = await runCron();
      expect(results.map((r: { status: string }) => r.status).sort()).toEqual(["FAILED", "SUCCESS"]);
      expect(google.uploads).toBe(1);
    }
    expect((await connection(partner))?.workspaceId).toBe(shop);
  });

  it("carries on when even recording a failure fails", async () => {
    await connectTo(partner, shop);
    await connectTo(outsider, other);
    google.failFor = shop;
    const log = vi.spyOn(prisma.backupLog, "create").mockRejectedValueOnce(new Error("log down") as never);
    const { results } = await runCron();
    log.mockRestore();
    expect(results).toHaveLength(2);
  });
});

describe("losing access to the workspace", () => {
  const membershipOf = async (userId: string) =>
    (await prisma.membership.findUniqueOrThrow({ where: { userId_workspaceId: { userId, workspaceId: shop } } })).id;

  it("takes the shop off a removed or demoted member's connection", async () => {
    await actAs(owner);
    await connectTo(partner, shop);
    expect(await updateMemberRole("shop", await membershipOf(partner), "MANAGER")).toEqual({ ok: true });
    expect((await connection(partner))?.workspaceId).toBeNull();

    await prisma.userGoogleConnection.update({ where: { userId: partner }, data: { workspaceId: shop } });
    expect(await removeMember("shop", await membershipOf(partner))).toEqual({ ok: true });
    expect((await connection(partner))?.workspaceId).toBeNull();
  });

  it("leaves it alone when backup access stays, or it points somewhere else", async () => {
    await actAs(owner);
    await connectTo(partner, shop);
    await updateMemberRole("shop", await membershipOf(partner), "OWNER");
    expect((await connection(partner))?.workspaceId).toBe(shop);

    await prisma.userGoogleConnection.update({ where: { userId: partner }, data: { workspaceId: other } });
    await updateMemberRole("shop", await membershipOf(partner), "STAFF");
    await removeMember("shop", await membershipOf(partner));
    expect((await connection(partner))?.workspaceId).toBe(other);
  });
});
