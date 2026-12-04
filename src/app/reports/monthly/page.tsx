
import { FormFeedback } from "@/components/ui/form-feedback";
import Link from "@/components/navigation/app-link";
import { redirect } from "next/navigation";
import { ArrowLeft, ClipboardCheck, MessageSquareText, Table2 } from "lucide-react";
import { AppShell } from "@/components/layout/app-shell";
import { getCurrentUser } from "@/lib/auth";
import {
  getMonthlyReports,
  getAccomplishmentReports,
} from "@/lib/monthly-report-data";
import { accomplishmentRange } from "@/lib/report-period";
import { formatDateKey, getDateParts } from "@/lib/date-time";
import { AccomplishmentFilters } from "@/components/reports/accomplishment-filters";
import { ReportViewRetention } from "@/components/reports/report-view-retention";
import { RetainedBackLink } from "@/components/navigation/retained-back-link";
import {
  reportMonth,
  reportRoles,
  reportThresholds,
  defaultThresholds,
} from "@/lib/monthly-reports";
import { ReportTable } from "@/components/reports/report-table";
import { ReportExport } from "@/components/reports/report-export";
import { MonthlyServiceSummaryView } from "@/components/reports/monthly-service-summary";
import { getMonthlyServiceSummary } from "@/lib/monthly-service-summary-data";

type Params = {
  month?: string;
  period?: string;
  date?: string;
  year?: string;
  tab?: string;
  systolic?: string;
  diastolic?: string;
  rbs?: string;
};
export default async function MonthlyReportsPage({
  searchParams,
}: {
  searchParams: Promise<Params>;
}) {
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  if (!reportRoles.includes(user.role)) redirect("/reports");
  const params = await searchParams;
  const tab = params.tab === "satisfaction" || params.tab === "summary" ? params.tab : "accomplishment";
  let range = accomplishmentRange({});
  let error = "";
  let month = reportMonth().key;
  let thresholds = defaultThresholds;
  try {
    month = reportMonth(params.month).key;
    thresholds = reportThresholds(params);
    if (tab === "accomplishment") range = accomplishmentRange(params);
  } catch (cause) {
    error = cause instanceof Error ? cause.message : "Invalid report filters.";
  }
  const report = error || tab === "summary"
    ? null
    : tab === "accomplishment"
      ? await getAccomplishmentReports(user.clinicId, range, thresholds)
      : await getMonthlyReports(user.clinicId, month, thresholds);
  const title =
    tab === "accomplishment"
      ? `${range.period === "all-time" ? "All Time" : range.period[0].toUpperCase() + range.period.slice(1)} Accomplishment Report`
      : "Client Satisfaction Measurement Report";
  const sections = tab === "summary" ? [] : report?.[tab] ?? [];
  const serviceSummary = !error && tab === "summary"
    ? await getMonthlyServiceSummary(user.clinicId, month)
    : null;
  const query = new URLSearchParams({
    month,
    period:
      tab === "satisfaction" ? (params.period ?? "monthly") : range.period,
    ...(params.date || range.period === "daily" || range.period === "weekly"
      ? { date: params.date ?? range.key }
      : {}),
    ...(params.year || range.period === "yearly"
      ? { year: params.year ?? range.key }
      : {}),
    systolic: String(thresholds.systolic),
    diastolic: String(thresholds.diastolic),
    rbs: String(thresholds.rbs),
  });
  const returnTo = `/reports/monthly?${query}&tab=${tab}`;
  const retentionKey = `clinic-report:v1:${user.id}:${returnTo}`;
  return (
    <AppShell>
      <div className="monthly-report-screen min-w-0 space-y-5 pb-28 sm:pb-10">
        <ReportViewRetention key={retentionKey} storageKey={retentionKey} />
        <div className="no-print space-y-4">
          <RetainedBackLink
            href="/reports"
            className="inline-flex items-center gap-1 text-sm font-semibold text-slate-500 hover:text-primary"
          >
            <ArrowLeft className="h-4 w-4" /> Reports
          </RetainedBackLink>
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <h1 className="text-2xl font-bold text-slate-900">
                {tab === "accomplishment"
                  ? "Accomplishment Report"
                  : tab === "summary" ? "Monthly Summary" : "Monthly reports"}
              </h1>
              <p className="mt-1 text-sm text-slate-500">
                {tab === "accomplishment"
                  ? "Clinic activity for the selected period."
                  : tab === "summary" ? "Services catered in completed visits, grouped by month." : "Clinic activity and client feedback, grouped by month."}
              </p>
            </div>
            {tab === "accomplishment" ? (
              <AccomplishmentFilters
                key={retentionKey}
                period={range.period}
                date={params.date ?? formatDateKey(new Date())}
                month={month}
                year={params.year ?? String(getDateParts(new Date()).year)}
                thresholds={thresholds}
              />
            ) : (
              <form
                action="/reports/monthly"
                className="flex flex-wrap items-end gap-2"
              >
      <FormFeedback />
                <input type="hidden" name="tab" value={tab} />
                {(["period", "date", "year"] as const).map((name) =>
                  query.has(name) ? (
                    <input
                      key={name}
                      type="hidden"
                      name={name}
                      value={query.get(name)!}
                    />
                  ) : null,
                )}
                {Object.entries(thresholds).map(([name, value]) => (
                  <input key={name} type="hidden" name={name} value={value} />
                ))}
                <label className="grid gap-1 text-xs font-semibold text-slate-500">
                  Report month
                  <input
                    type="month"
                    name="month"
                    defaultValue={month}
                    min="1900-01"
                    max="2199-12"
                    required
                    className="h-10 max-w-full rounded-lg border bg-white px-3 text-sm text-slate-800"
                  />
                </label>
                <button className="h-10 rounded-lg border bg-white px-4 text-sm font-semibold text-primary">
                  View
                </button>
              </form>
            )}
          </div>
          <nav
            aria-label="Monthly report type"
            className="overflow-x-auto border-b"
          >
            <div className="flex min-w-max gap-6">
              {[
                {
                  id: "accomplishment",
                  label: "Accomplishment",
                  icon: ClipboardCheck,
                },
                {
                  id: "satisfaction",
                  label: "Client satisfaction",
                  icon: MessageSquareText,
                },
                {
                  id: "summary",
                  label: "Monthly Summary",
                  icon: Table2,
                },
              ].map(({ id, label, icon: Icon }) => (
                <Link
                  key={id}
                  href={`/reports/monthly?${query}&tab=${id}`}
                  aria-current={tab === id ? "page" : undefined}
                  className={`flex items-center gap-2 border-b-2 px-1 py-3 text-sm font-semibold ${tab === id ? "border-primary text-primary" : "border-transparent text-slate-500"}`}
                >
                  <Icon className="h-4 w-4" />
                  {label}
                </Link>
              ))}
            </div>
          </nav>
        </div>
        {error ? (
          <p
            role="alert"
            className="rounded-lg bg-red-50 px-4 py-3 text-sm text-red-700"
          >
            {error}
          </p>
        ) : serviceSummary ? (
          <>
            <h2 className="text-xl font-bold text-slate-900">{serviceSummary.label}</h2>
            <MonthlyServiceSummaryView key={month} summary={serviceSummary} />
          </>
        ) : report ? (
          <>
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="text-xl font-bold text-slate-900">{title}</h2>
                <p className="mt-1 text-sm text-slate-500">
                  {report.label} · Asia/Manila
                </p>
              </div>
              <ReportExport
                title={title}
                month={report.label}
                sections={sections}
                filename={`${tab}-report-${tab === "accomplishment" ? `${range.period}-${range.key}` : month}`}
              />
            </div>
            <div className="flex flex-wrap gap-x-6 gap-y-3 border-y py-4 text-sm">
              {(tab === "accomplishment"
                ? [
                    ["Recorded visits", report.summary.visits],
                    ["Completed visits", report.summary.completedVisits],
                    [
                      "Unique patients catered",
                      report.summary.completedPatients,
                    ],
                    [
                      "Average turnaround",
                      report.summary.averageMinutes === null
                        ? "Not available"
                        : `${report.summary.averageMinutes.toFixed(1)} min`,
                    ],
                  ]
                : [
                    ["Surveys", report.summary.surveys],
                    ["Unique survey patients", report.summary.surveyPatients],
                    [
                      "Surveys with no service availed",
                      report.summary.withoutAvailedService,
                    ],
                  ]
              ).map(([label, value]) => (
                <div key={label}>
                  <p className="text-xs text-slate-500">{label}</p>
                  <p className="mt-1 font-bold tabular-nums text-slate-900">
                    {value}
                  </p>
                </div>
              ))}
            </div>
            {tab === "satisfaction" ? (
              <p className="text-sm leading-6 text-slate-500">
                Surveys dated this month. Patients may appear under more than
                one service.
                {report.summary.undatedSurveys > 0
                  ? ` ${report.summary.undatedSurveys} surveys with no date are grouped by their submission date.`
                  : ""}
              </p>
            ) : (
              <p className="text-sm leading-6 text-slate-500">
                Visits{" "}
                {range.period === "all-time"
                  ? "across all dates"
                  : "in the selected period"}
                , excluding cancelled appointments. Patients may appear under
                more than one service.
              </p>
            )}
            {tab === "accomplishment" ? (
              <details className="no-print border-b pb-4">
                <summary className="cursor-pointer text-sm font-semibold text-primary">
                  BP / RBS limits
                </summary>
                <form
                  action="/reports/monthly"
                  className="mt-3 flex flex-wrap items-end gap-3"
                >
      <FormFeedback />
                  <input type="hidden" name="month" value={month} />
                  <input type="hidden" name="period" value={range.period} />
                  {query.has("date") ? (
                    <input
                      type="hidden"
                      name="date"
                      value={query.get("date")!}
                    />
                  ) : null}
                  {query.has("year") ? (
                    <input
                      type="hidden"
                      name="year"
                      value={query.get("year")!}
                    />
                  ) : null}
                  <input type="hidden" name="tab" value={tab} />
                  {[
                    { name: "systolic", label: "Systolic BP (mmHg)" },
                    { name: "diastolic", label: "Diastolic BP (mmHg)" },
                    { name: "rbs", label: "Random blood sugar (mg/dL)" },
                  ].map(({ name, label }) => (
                    <label
                      key={name}
                      className="grid max-w-full gap-1 text-xs text-slate-500"
                    >
                      {label}
                      <input
                        name={name}
                        type="number"
                        step="any"
                        min="0.1"
                        max="2000"
                        required
                        defaultValue={
                          thresholds[name as keyof typeof thresholds]
                        }
                        className="h-10 w-36 max-w-full rounded-lg border bg-white px-3 text-sm text-slate-800"
                      />
                    </label>
                  ))}
                  <button className="h-10 rounded-lg border px-4 text-sm font-semibold text-primary">
                    Apply limits
                  </button>
                </form>
                <p className="mt-3 text-xs leading-5 text-slate-500">
                  Adjust the limits used in this report. Readings at or above
                  these limits are counted.
                </p>
              </details>
            ) : null}
            <div className="space-y-7">
              {sections.map((section) => (
                <ReportTable
                  key={`${tab === "accomplishment" ? `${range.period}-${range.key}` : month}-${tab}-${section.id}`}
                  section={section}
                  returnTo={returnTo}
                  retentionKey={`${retentionKey}:${section.id}`}
                  canCorrectSurvey={user.role === "ADMIN"}
                />
              ))}
            </div>
          </>
        ) : null}
      </div>
    </AppShell>
  );
}
