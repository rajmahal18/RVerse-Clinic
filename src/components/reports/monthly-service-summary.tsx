"use client";

import { useId, useState } from "react";
import type { MonthlyServiceSummary } from "@/lib/monthly-service-summary";

const total = (counts: number[]) => counts.reduce((sum, count) => sum + count, 0);
const instructions: Record<string, string> = {
  nurse: "Counts are credited to the nurse on duty recorded for each visit.",
  customer: "Uses the visit’s customer type, with Employee or Dependent survey answers as a fallback.",
  age: "Age is calculated on the visit date.",
  office: "Uses the patient’s recorded agency. Visitors, dependents, and patients without an agency share one row.",
};

export function MonthlyServiceSummaryView({ summary }: { summary: MonthlyServiceSummary }) {
  const [active, setActive] = useState(0);
  const [service, setService] = useState(-1);
  const serviceId = useId();
  const section = summary.sections[active];
  const label = service === -1 ? "All services" : summary.services[service];
  const count = (counts: number[]) => service === -1 ? total(counts) : counts[service];

  return (
    <section className="min-w-0 space-y-4" aria-label="Monthly service summary">
      <p className="text-sm leading-6 text-slate-600">
        Each service recorded as availed counts once per completed visit. Repeat visits count separately. CS 211 and regular certificates share one column.
      </p>
      <nav aria-label="Summary breakdowns" className="flex gap-4 overflow-x-auto border-b">
        {summary.sections.map(({ id, title }, index) => (
          <button key={id} type="button" aria-pressed={index === active}
            className={`shrink-0 border-b-2 px-1 py-3 text-sm font-semibold ${index === active ? "border-primary text-primary" : "border-transparent text-slate-600"}`}
            onClick={() => setActive(index)}>
            {title}
          </button>
        ))}
      </nav>
      {instructions[section.id] ? <p className="text-sm text-slate-500">{instructions[section.id]}</p> : null}
      <div className="grid max-w-sm gap-1 xl:hidden">
        <label htmlFor={serviceId} className="text-xs font-semibold text-slate-600">
          Service
        </label>
        <select id={serviceId} value={service} onChange={(event) => setService(Number(event.target.value))}
          className="h-10 w-full min-w-0 rounded-lg border bg-white px-3 text-sm text-slate-900">
          <option value={-1}>All services</option>
          {summary.services.map((name, index) => <option key={name} value={index}>{name}</option>)}
        </select>
      </div>
      {!section.rows.length && <p className="text-sm text-slate-500">No services availed in completed visits for this month.</p>}
      <table aria-label={`${section.title} by service`} className="w-full table-fixed text-sm tabular-nums">
        <thead className="border-y bg-slate-50 text-slate-600">
          <tr>
            <th scope="col" className="w-2/3 px-2 py-3 text-left xl:w-1/5">{section.title}</th>
            {summary.services.map((name) => (
              <th key={name} scope="col" className="hidden break-words px-1 py-3 text-right text-xs xl:table-cell">{name}</th>
            ))}
            <th scope="col" className="break-words px-2 py-3 text-right xl:hidden">{label}</th>
            <th scope="col" className="hidden w-14 px-2 py-3 text-right xl:table-cell">Total</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {section.rows.map((row) => (
            <tr key={row.label}>
              <th scope="row" className="break-words px-2 py-3 text-left font-medium text-slate-900">{row.label}</th>
              {summary.services.map((name, index) => <td key={name} className="hidden px-1 py-3 text-right xl:table-cell">{row.counts[index]}</td>)}
              <td className="px-2 py-3 text-right xl:hidden">{count(row.counts)}</td>
              <td className="hidden px-2 py-3 text-right font-semibold xl:table-cell">{total(row.counts)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot className="border-t bg-slate-50 font-bold text-slate-900">
          <tr>
            <th scope="row" className="px-2 py-3 text-left">Total</th>
            {summary.services.map((name, index) => <td key={name} className="hidden px-1 py-3 text-right xl:table-cell">{summary.totals[index]}</td>)}
            <td className="px-2 py-3 text-right xl:hidden">{count(summary.totals)}</td>
            <td className="hidden px-2 py-3 text-right xl:table-cell">{total(summary.totals)}</td>
          </tr>
        </tfoot>
      </table>
    </section>
  );
}
