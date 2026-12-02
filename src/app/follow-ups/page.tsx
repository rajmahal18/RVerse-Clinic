import { redirect, notFound } from "next/navigation";
import { AppShell } from "@/components/layout/app-shell";
import { PageHeader } from "@/components/layout/page-header";
import Link from "@/components/navigation/app-link";
import { ActionAlert } from "@/components/ui/action-alert";
import { FollowUpMonitor } from "@/components/patients/follow-up-monitor";
import { getCurrentUser } from "@/lib/auth";
import { clinicServiceOptions } from "@/lib/service-settings";
import {
  followUpTab,
  followUpTabs,
  followUpReadRoles,
  followUpClinicalRoles,
  getFollowUpMonitoring,
  getFollowUpMonitoringDetail,
  getFollowUpStaff,
} from "@/lib/follow-up-monitoring";

export default async function FollowUpsPage({
  searchParams,
}: {
  searchParams?: Promise<{
    tab?: string;
    page?: string;
    q?: string;
    followUpId?: string;
    error?: string;
    message?: string;
  }>;
}) {
  const params = await searchParams;
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  if (!followUpReadRoles.includes(user.role)) redirect("/dashboard");
  const tab = followUpTab(params?.tab);
  const search = params?.q?.trim() ?? "";
  const [result, nurses, allServices, initialRecord] = await Promise.all([
    getFollowUpMonitoring(
      user.clinicId,
      tab,
      search,
      Number(params?.page ?? 1),
    ),
    getFollowUpStaff(user.clinicId),
    clinicServiceOptions(user.clinicId),
    params?.followUpId
      ? getFollowUpMonitoringDetail(user.clinicId, params.followUpId)
      : Promise.resolve(null),
  ]);
  if (params?.followUpId && !initialRecord) notFound();
  const canManage = followUpClinicalRoles.includes(user.role);
  const query = new URLSearchParams({ tab });
  if (search) query.set("q", search);
  if (result.page > 1) query.set("page", String(result.page));
  if (params?.followUpId) query.set("followUpId", params.followUpId);
  const returnTo = `/follow-ups?${query}`;
  const pageLink = (page: number) => {
    const next = new URLSearchParams(query);
    next.delete("followUpId");
    next.set("page", String(page));
    return `/follow-ups?${next}`;
  };
  return (
    <AppShell>
      <div className="min-w-0 space-y-4">
        <div className="no-print">
          <PageHeader title="Follow-up Monitoring" />
          <ActionAlert error={params?.error} message={params?.message} />
          <nav
            className="flex overflow-x-auto border-b"
            aria-label="Follow-up views"
          >
            {followUpTabs.map((value) => (
              <Link
                key={value}
                href={`/follow-ups?${new URLSearchParams({ tab: value, ...(search ? { q: search } : {}) })}`}
                aria-current={tab === value ? "page" : undefined}
                className={`whitespace-nowrap border-b-2 px-4 py-3 text-sm font-semibold ${tab === value ? "border-primary text-primary" : "border-transparent text-slate-500"}`}
              >
                {value[0].toUpperCase() + value.slice(1)}
              </Link>
            ))}
          </nav>
          <form
            action="/follow-ups"
            className="mt-3 flex min-w-0 flex-wrap gap-2"
          >
            <input type="hidden" name="tab" value={tab} />
            <label className="grid min-w-0 flex-1 gap-1 text-xs font-semibold text-slate-500">
              Search follow-ups
              <input
                type="search"
                name="q"
                defaultValue={search}
                placeholder="Patient, office, or contact"
                className="h-10 w-full min-w-0 rounded-lg border bg-white px-3 text-sm font-normal"
              />
            </label>
            <button className="h-10 self-end rounded-lg border bg-white px-4 text-sm font-semibold text-primary">
              Search
            </button>
          </form>
        </div>
        <p className="text-sm text-slate-500">
          {tab[0].toUpperCase() + tab.slice(1)} | {result.total} follow-ups |
          Asia/Manila
        </p>
        <FollowUpMonitor
          key={`${returnTo}:${initialRecord?.version ?? ""}`}
          rows={result.rows}
          nurses={nurses}
          services={allServices.filter((service) => service.isActive)}
          canManage={canManage}
          canQueue={followUpReadRoles.includes(user.role)}
          offset={(result.page - 1) * result.pageSize}
          returnTo={returnTo}
          initialRecord={initialRecord}
        />
        <nav
          aria-label="Follow-up pages"
          className="no-print flex flex-wrap items-center justify-between gap-3 text-sm"
        >
          <span className="text-slate-500">
            Page {result.page} of {result.totalPages}
          </span>
          <div className="flex gap-3">
            {result.page > 1 ? (
              <Link
                href={pageLink(result.page - 1)}
                className="font-semibold text-primary"
              >
                Previous
              </Link>
            ) : null}
            {result.page < result.totalPages ? (
              <Link
                href={pageLink(result.page + 1)}
                className="font-semibold text-primary"
              >
                Next
              </Link>
            ) : null}
          </div>
        </nav>
      </div>
    </AppShell>
  );
}
