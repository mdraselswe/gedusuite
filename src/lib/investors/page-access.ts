import { redirect } from "next/navigation";
import { workspaceAccess, type WorkspaceAccess } from "@/lib/authz";
import { can } from "@/lib/rbac";
import { prisma } from "@/lib/prisma";

/** The door every investor page goes through. `full` for papers with somebody's ID number on them. */
export async function investorPage(slug: string, need: "view" | "full" = "view"): Promise<{ access: WorkspaceAccess; workspaceId: string; canManage: boolean }> {
  const access = await workspaceAccess(slug);
  if (!access) redirect("/");
  if (!can(access.role, "investors", need, access.permissions)) redirect(`/${slug}/dashboard`);
  const on = await prisma.workspace.count({ where: { id: access.workspaceId, investorsEnabled: true } });
  if (!on) redirect(`/${slug}/dashboard`);
  return { access, workspaceId: access.workspaceId, canManage: can(access.role, "investors", "full", access.permissions) };
}
