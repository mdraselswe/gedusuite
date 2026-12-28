import { Suspense } from "react";
import { notFound } from "next/navigation";
import {
  Coins,
  LayoutDashboard,
  Package,
  ShoppingCart,
  Receipt,
  Users,
  Handshake,
  Wallet,
  Megaphone,
  Truck,
  ClipboardList,
  BarChart3,
  History,
  UserCog,
  DatabaseBackup,
  Palette,
  PhoneCall,
  Globe,
  CreditCard,
  LifeBuoy,
  HandCoins,
} from "lucide-react";
import { requireMembership } from "@/lib/session";
import { prisma } from "@/lib/prisma";
import { can } from "@/lib/rbac";
import { getUserPrefs } from "@/lib/user-prefs";
import { translate, isLocale, type Locale } from "@/lib/i18n";
import { AppShell, type NavItem } from "@/components/layout/app-shell";
import { AppShellSkeleton } from "@/components/layout/app-shell-skeleton";
import { LiveRefresh } from "@/components/live-refresh";
import { VerifyEmailBanner } from "@/components/verify-email-banner";
import { SubscriptionBanner } from "@/components/billing/subscription-banner";
import { billingEnforced, entitlementOf } from "@/lib/billing";

// Identity helper so each object literal below is individually contextually
// typed against NavItem (narrowing `color` to the SectionColor union) instead
// of being widened to `string` the way a single array-level annotation would.
function navItem(n: NavItem & { show: boolean }) {
  return n;
}

/**
 * Deliberately synchronous, so the HTML shell flushes on the first tick and
 * the skeleton streams out while the chrome's DB round trips are still in
 * flight. Awaiting here instead would block the whole document: a segment's
 * loading.tsx sits *inside* its own layout, so it cannot cover this.
 */
export default function WorkspaceLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ workspace: string }>;
}) {
  return (
    <Suspense fallback={<AppShellSkeleton />}>
      <WorkspaceChrome params={params}>{children}</WorkspaceChrome>
    </Suspense>
  );
}

async function WorkspaceChrome({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ workspace: string }>;
}) {
  const { workspace: slug } = await params;
  const { user, membership, account } = await requireMembership(slug);
  // Only worth saying something when it matters and limits are really applied.
  let subscriptionBanner: {
    slug: string;
    state: "trial" | "grace" | "readonly";
    daysLeft: number | null;
    owner: boolean;
  } | null = null;
  if (billingEnforced()) {
    const ent = await entitlementOf(membership.workspaceId);
    const soon = ent.state === "trial" && (ent.daysLeft ?? 99) <= 5;
    if (ent.state === "grace" || ent.state === "readonly" || soon) {
      subscriptionBanner = {
        slug,
        state: ent.state === "trial" ? "trial" : (ent.state as "grace" | "readonly"),
        daysLeft: ent.daysLeft,
        owner: membership.role === "OWNER",
      };
    }
  }

  // Was 3 sequential DB round trips (workspace -> locale -> notif count) on
  // every navigation; each round trip costs ~300ms over a long-haul network
  // link, so this alone was adding ~600ms of pure latency per page. Run them
  // concurrently, and reuse getUserPrefs (React cache()) so the root layout's
  // identical user-prefs query isn't fetched twice per request.
  const [workspace, dbUser, unread] = await Promise.all([
    prisma.workspace.findUnique({ where: { slug }, select: { name: true, logoUrl: true, investorsEnabled: true } }),
    getUserPrefs(user.id),
    prisma.notification.count({
      where: { workspaceId: membership.workspaceId, read: false },
    }),
  ]);
  if (!workspace) notFound();

  const rawLocale = dbUser?.locale;
  const locale: Locale = isLocale(rawLocale) ? rawLocale : "en";
  const t = (k: Parameters<typeof translate>[1]) => translate(locale, k);

  const role = membership.role;
  const nav = [
    navItem({ href: `/${slug}/dashboard`, label: t("dashboard"), icon: <LayoutDashboard className="size-4" />, color: "blue", show: true }),
    navItem({
      href: `/${slug}/products`,
      label: t("products"),
      icon: <Package className="size-4" />,
      color: "violet",
      show: can(role, "products", "view"),
    }),
    navItem({
      href: `/${slug}/purchases`,
      label: t("purchases"),
      icon: <ShoppingCart className="size-4" />,
      color: "orange",
      show: can(role, "purchases", "view"),
    }),
    navItem({
      href: `/${slug}/sales/orders`,
      label: t("sales"),
      icon: <Receipt className="size-4" />,
      color: "emerald",
      show: can(role, "sales", "view"),
    }),
    navItem({
      // Gated on `sales` (not a module of its own) and labelled in English
      // rather than via t(), so neither rbac.ts nor i18n.ts needs an entry.
      href: `/${slug}/leads`,
      label: "Call list",
      icon: <PhoneCall className="size-4" />,
      color: "sky",
      show: can(role, "sales", "view"),
    }),
    navItem({
      // Where courier money is reconciled — same gate as sales, since it's
      // the delivered-but-unpaid half of the order list.
      href: `/${slug}/couriers`,
      label: "Courier",
      icon: <Truck className="size-4" />,
      color: "violet",
      show: can(role, "sales", "view"),
    }),
    navItem({
      href: `/${slug}/customers`,
      label: t("customers"),
      icon: <Users className="size-4" />,
      color: "pink",
      show: can(role, "customers", "view"),
    }),
    navItem({
      href: `/${slug}/customers/follow-ups`,
      label: "Follow-ups",
      icon: <PhoneCall className="size-4" />,
      color: "sky",
      show: can(role, "customers", "view"),
    }),
    navItem({
      href: `/${slug}/partners`,
      label: t("partners"),
      icon: <Handshake className="size-4" />,
      color: "cyan",
      show: can(role, "partners", "view"),
    }),
    navItem({
      href: `/${slug}/treasury`,
      label: t("treasury"),
      icon: <Wallet className="size-4" />,
      color: "amber",
      show: can(role, "treasury", "view"),
    }),
    navItem({
      href: `/${slug}/investors`,
      label: "Investor",
      icon: <HandCoins className="size-4" />,
      color: "indigo",
      // An owner sees it before it is turned on, because that is where it is
      // turned on; everybody else only once there is something there.
      show: can(role, "investors", workspace.investorsEnabled ? "view" : "full"),
    }),
    navItem({
      href: `/${slug}/boosting`,
      label: t("boosting"),
      icon: <Megaphone className="size-4" />,
      color: "sky",
      show: can(role, "boosting", "view"),
    }),
    navItem({
      href: `/${slug}/expenses`,
      label: "Spending",
      icon: <Coins className="size-4" />,
      color: "orange",
      // Same gate as the page: the spending side of purchase data.
      show: can(role, "purchases", "view"),
    }),
    navItem({
      href: `/${slug}/internal-purchases`,
      label: t("internal"),
      icon: <ClipboardList className="size-4" />,
      color: "indigo",
      show: can(role, "internal-purchases", "view"),
    }),
    navItem({
      href: `/${slug}/reports`,
      label: t("reports"),
      icon: <BarChart3 className="size-4" />,
      color: "teal",
      show: can(role, "reports", "view"),
    }),
    navItem({
      href: `/${slug}/activity`,
      label: "Activity",
      icon: <History className="size-4" />,
      color: "slate",
      show: can(role, "activity", "view"),
    }),
    navItem({
      href: `/${slug}/settings/team`,
      label: t("team"),
      icon: <UserCog className="size-4" />,
      color: "slate",
      show: can(role, "team", "view"),
    }),
    navItem({
      href: `/${slug}/settings/billing`,
      label: "Plan & billing",
      icon: <CreditCard className="size-4" />,
      color: "emerald",
      show: can(role, "team", "full"),
    }),
    navItem({
      href: `/${slug}/settings/website`,
      label: "Website",
      icon: <Globe className="size-4" />,
      color: "sky",
      show: can(role, "team", "full"),
    }),
    navItem({
      href: `/${slug}/settings/backup`,
      label: t("backup"),
      icon: <DatabaseBackup className="size-4" />,
      color: "rose",
      show: can(role, "backup", "view"),
    }),
    navItem({
      href: `/${slug}/help`,
      label: "Help & support",
      icon: <LifeBuoy className="size-4" />,
      color: "sky",
      show: true,
    }),
    navItem({
      href: `/${slug}/settings/appearance`,
      label: t("appearance"),
      icon: <Palette className="size-4" />,
      color: "fuchsia",
      show: true,
    }),
  ].filter((n) => n.show);

  return (
    <>
      {/* Outside the shell, so navigating between pages doesn't remount it and
          lose track of how long the tab has been away — or of a change another
          tab announced while this one was hidden. */}
      <LiveRefresh workspace={slug} />
      {subscriptionBanner ? <SubscriptionBanner {...subscriptionBanner} /> : null}
      {!account.emailVerified ? (
        <VerifyEmailBanner email={account.email} />
      ) : null}
      <AppShell
        slug={slug}
        workspaceName={workspace.name}
        logoUrl={workspace.logoUrl}
        nav={nav}
        unread={unread}
        role={membership.role}
        notifLabel={t("notifications")}
      >
        {children}
      </AppShell>
    </>
  );
}
