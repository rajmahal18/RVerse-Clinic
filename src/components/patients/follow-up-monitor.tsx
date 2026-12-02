"use client";

import {
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type FormEvent,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import {
  CalendarClock,
  Check,
  ClipboardList,
  Eye,
  Printer,
  X,
} from "lucide-react";
import Link from "@/components/navigation/app-link";
import { updateFollowUpAction } from "@/app/actions/follow-ups";
import { createVisitAction } from "@/app/actions/workflow";
import { CsrfField } from "@/components/security/csrf-field";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Button } from "@/components/ui/button";
import type {
  FollowUpMonitoringRow,
  FollowUpStaff,
} from "@/lib/follow-up-monitoring";

type Action = (data: FormData) => Promise<void>;
const inputClass =
  "w-full min-w-0 max-w-full rounded-lg border bg-white px-3 py-2 text-sm font-normal";
function Detail({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-slate-500">{label}</dt>
      <dd className="mt-1 whitespace-pre-wrap break-words text-sm text-slate-800">
        {children || "—"}
      </dd>
    </div>
  );
}

type FormControl = {
  selected: FollowUpMonitoringRow | null | undefined;
  busy: boolean;
  returnTo: string;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onSettled: () => void;
  detailsForm: RefObject<HTMLFormElement | null>;
  withDetails: (data: FormData) => FormData;
};
function ActionForm({
  operation,
  action = updateFollowUpAction,
  children,
  control,
}: {
  operation?: string;
  action?: Action;
  children: ReactNode;
  control: FormControl;
}) {
  const { selected, busy, returnTo, onSubmit, onSettled } = control;
  if (!selected) return null;
  const target = new URL(returnTo, "https://clinic.local");
  target.searchParams.set("followUpId", selected.id);
  return (
    <form
      ref={operation === "save" ? control.detailsForm : undefined}
      className="grid min-w-0 gap-3"
      onSubmit={onSubmit}
      action={async (data) => {
        try {
          await action(control.withDetails(data));
        } finally {
          onSettled();
        }
      }}
    >
      <FormFeedback />
      <CsrfField />
      <input type="hidden" name="followUpId" value={selected.id} />
      <input type="hidden" name="patientId" value={selected.patientId} />
      <input type="hidden" name="version" value={selected.version} />
      <input
        type="hidden"
        name="returnTo"
        value={target.pathname + target.search}
      />
      {operation ? (
        <input type="hidden" name="operation" value={operation} />
      ) : null}
      <fieldset disabled={busy} className="grid min-w-0 gap-3">
        {children}
      </fieldset>
    </form>
  );
}

export function FollowUpMonitor({
  rows,
  nurses,
  services,
  canManage,
  canQueue,
  offset,
  returnTo,
  initialRecord,
}: {
  rows: FollowUpMonitoringRow[];
  nurses: FollowUpStaff[];
  services: { value: string; label: string }[];
  canManage: boolean;
  canQueue: boolean;
  offset: number;
  returnTo: string;
  initialRecord?: FollowUpMonitoringRow | null;
}) {
  const [selectedId, setSelectedId] = useState(initialRecord?.id ?? "");
  const selected =
    rows.find((row) => row.id === selectedId) ??
    (initialRecord?.id === selectedId ? initialRecord : null);
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const detailsForm = useRef<HTMLFormElement>(null);
  const submittedDetails = useRef<FormData | null>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const close = () => {
    if (!saving.current) setSelectedId("");
  };
  useEffect(() => {
    if (!selected) return;
    const before = document.body.style.overflow;
    const focused = document.activeElement as HTMLElement | null;
    document.body.style.overflow = "hidden";
    closeButton.current?.focus();
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !saving.current) setSelectedId("");
    };
    document.addEventListener("keydown", escape);
    return () => {
      document.body.style.overflow = before;
      document.removeEventListener("keydown", escape);
      focused?.focus({ preventScroll: true });
    };
  }, [selected]);

  const formControl: FormControl = {
    selected,
    busy,
    returnTo,
    detailsForm,
    withDetails: (data) => {
      for (const field of [
        "instructions",
        "monitoringRemarks",
        "assignedNurseId",
      ]) {
        const value = submittedDetails.current?.get(field);
        if (typeof value === "string") data.set(field, value);
      }
      return data;
    },
    onSubmit: (event) => {
      if (saving.current) {
        event.preventDefault();
        return;
      }
      // Capture before disabling the fieldsets; disabled controls are omitted
      // from FormData. Every successful action saves the current details too.
      submittedDetails.current =
        canManage && detailsForm.current
          ? new FormData(detailsForm.current)
          : null;
      saving.current = true;
      setBusy(true);
    },
    onSettled: () => {
      saving.current = false;
      submittedDetails.current = null;
      setBusy(false);
    },
  };
  const statusLabel = (row: FollowUpMonitoringRow) =>
    row.status === "SCHEDULED"
      ? row.returnVisitId && row.returnVisitStatus !== "CANCELLED"
        ? "Returned · Pending completion"
        : "Scheduled"
      : row.status === "COMPLETED"
        ? "Completed"
        : "Cancelled";
  const hasLinkedReturnVisit = Boolean(
    selected?.returnVisitId && selected.returnVisitStatus !== "CANCELLED",
  );
  const details = selected ? (
    <div
      className="no-print fixed inset-0 z-[80] flex items-center justify-center bg-slate-950/50 p-3"
      onClick={close}
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="follow-up-detail-title"
        className="flex max-h-[90dvh] w-full min-w-0 max-w-2xl flex-col overflow-hidden rounded-xl bg-white shadow-xl"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.key !== "Tab") return;
          const elements = [
            ...event.currentTarget.querySelectorAll<HTMLElement>(
              'button:not([disabled]),a[href],input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),summary',
            ),
          ].filter(
            (element) =>
              element.getClientRects().length > 0 &&
              !element.closest("fieldset[disabled]"),
          );
          const first = elements[0],
            last = elements[elements.length - 1];
          if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last?.focus();
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first?.focus();
          }
        }}
      >
        <div className="flex items-start justify-between gap-3 border-b px-4 py-3">
          <div className="min-w-0">
            <h2
              id="follow-up-detail-title"
              className="font-bold text-slate-900"
            >
              Follow-up details
            </h2>
            <p className="break-words text-sm text-slate-500">
              {selected.patientName}
            </p>
          </div>
          <Button
            ref={closeButton}
            type="button"
            size="icon"
            variant="ghost"
            aria-label="Close follow-up details"
            disabled={busy}
            onClick={close}
          >
            <X className="h-4 w-4" />
          </Button>
        </div>
        <div className="grid min-w-0 gap-5 overflow-y-auto p-4">
          <dl className="grid min-w-0 grid-cols-2 gap-3">
            <Detail label="Visit date">{selected.visitDate}</Detail>
            <Detail label="Return schedule (PHT)">
              {selected.scheduledFor}
            </Detail>
            <Detail label="Office">{selected.office}</Detail>
            <Detail label="Contact No.">{selected.contact}</Detail>
            <Detail label="NOD / Assigned nurse">
              {selected.nurse}
              {selected.nurseInactive ? " (unavailable)" : ""}
            </Detail>
            <Detail label="Status">{statusLabel(selected)}</Detail>
          </dl>
          <div className="flex flex-wrap gap-3 text-sm font-semibold text-primary">
            <Link
              href={`/patients/${selected.patientId}?visitId=${selected.visitId}&tab=history`}
            >
              Open original visit
            </Link>
            {selected.returnVisitId ? (
              <Link
                href={`/patients/${selected.patientId}?visitId=${selected.returnVisitId}`}
              >
                Open return visit
              </Link>
            ) : null}
          </div>
          {canManage && selected.status === "SCHEDULED" ? (
            <>
              <ActionForm control={formControl} operation="save">
                <h3 className="border-b pb-2 text-sm font-bold">
                  Monitoring details
                </h3>
                <label className="grid min-w-0 gap-1 text-sm font-semibold">
                  Follow-up instructions
                  <textarea
                    name="instructions"
                    aria-label="Follow-up instructions"
                    defaultValue={selected.instructions}
                    maxLength={1000}
                    rows={3}
                    className={inputClass}
                  />
                </label>
                <label className="grid min-w-0 gap-1 text-sm font-semibold">
                  Assigned nurse
                  <select
                    name="assignedNurseId"
                    aria-label="Assigned nurse"
                    defaultValue={selected.assignedNurseId}
                    className={inputClass}
                  >
                    <option value="">
                      Unassigned (visible to nursing staff)
                    </option>
                    {selected.assignedNurseId &&
                    !nurses.some(
                      (nurse) => nurse.id === selected.assignedNurseId,
                    ) ? (
                      <option value={selected.assignedNurseId}>
                        {selected.nurse} (unavailable)
                      </option>
                    ) : null}
                    {nurses.map((nurse) => (
                      <option key={nurse.id} value={nurse.id}>
                        {nurse.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="grid min-w-0 gap-1 text-sm font-semibold">
                  Remarks
                  <textarea
                    name="monitoringRemarks"
                    aria-label="Remarks"
                    defaultValue={selected.remarks}
                    maxLength={1000}
                    rows={2}
                    className={inputClass}
                  />
                </label>
                <Button type="submit" className="justify-self-start">
                  Save details
                </Button>
              </ActionForm>
            </>
          ) : (
            <dl className="grid gap-3">
              <Detail label="Follow-up instructions">
                {selected.instructions}
              </Detail>
              <Detail label="Remarks">{selected.remarks}</Detail>
            </dl>
          )}
          {canQueue &&
          selected.status === "SCHEDULED" &&
          (!selected.returnVisitId ||
            selected.returnVisitStatus === "CANCELLED") ? (
            <ActionForm control={formControl} action={createVisitAction}>
              <h3 className="border-b pb-2 text-sm font-bold">
                Patient arrival
              </h3>
              <p className="text-sm text-slate-500">
                Queue a new visit when the patient arrives. The follow-up stays
                pending until marked completed.
              </p>
              <fieldset className="grid min-w-0 gap-2">
                <legend className="mb-2 text-sm font-semibold">
                  Services requested
                </legend>
                {services.map((service) => (
                  <label
                    key={service.value}
                    className="flex min-w-0 items-start gap-2 text-sm"
                  >
                    <input
                      type="checkbox"
                      name="requestTypes"
                      value={service.value}
                      defaultChecked={service.value === "CONSULTATION"}
                      className="mt-1"
                    />
                    <span className="min-w-0 break-words">{service.label}</span>
                  </label>
                ))}
              </fieldset>
              <label className="grid min-w-0 gap-1 text-sm font-semibold">
                Referral reason (if requesting referral)
                <input
                  name="referralReason"
                  maxLength={1000}
                  className={inputClass}
                />
              </label>
              <Button
                type="submit"
                className="justify-self-start"
                disabled={!services.length}
              >
                <ClipboardList className="h-4 w-4" />
                Queue Patient
              </Button>
            </ActionForm>
          ) : null}
          {canManage && selected.status === "SCHEDULED" ? (
            <>
              <ActionForm control={formControl} operation="complete">
                <h3 className="border-b pb-2 text-sm font-bold">Completion</h3>
                <p className="text-sm text-slate-500">
                  Mark completed after the follow-up has been addressed.
                </p>
                <Button type="submit" className="justify-self-start">
                  <Check className="h-4 w-4" />
                  Mark Completed
                </Button>
              </ActionForm>
              {!hasLinkedReturnVisit ? (
                <details className="min-w-0 border-t pt-3">
                  <summary className="cursor-pointer text-sm font-semibold text-primary">
                    Reschedule
                  </summary>
                  <div className="pt-3">
                    <ActionForm control={formControl} operation="reschedule">
                      <label className="grid min-w-0 gap-1 text-sm font-semibold">
                        New return date and time
                        <input
                          type="datetime-local"
                          name="scheduledFor"
                          defaultValue={selected.scheduledForInput}
                          required
                          className={inputClass}
                        />
                      </label>
                      <label className="grid min-w-0 gap-1 text-sm font-semibold">
                        Reason for rescheduling
                        <textarea
                          name="reason"
                          required
                          maxLength={1000}
                          rows={2}
                          className={inputClass}
                        />
                      </label>
                      <Button
                        type="submit"
                        variant="outline"
                        className="justify-self-start"
                      >
                        <CalendarClock className="h-4 w-4" />
                        Save new schedule
                      </Button>
                    </ActionForm>
                  </div>
                </details>
              ) : (
                <p className="border-t pt-3 text-sm text-slate-500">
                  A return visit is already linked. Complete this follow-up
                  after it has been addressed.
                </p>
              )}
              <details className="min-w-0 border-t pt-3">
                <summary className="cursor-pointer text-sm font-semibold text-rose-700">
                  Cancel follow-up
                </summary>
                <div className="pt-3">
                  <ActionForm control={formControl} operation="cancel">
                    <label className="grid min-w-0 gap-1 text-sm font-semibold">
                      Reason for cancellation
                      <textarea
                        name="reason"
                        required
                        maxLength={1000}
                        rows={2}
                        className={inputClass}
                      />
                    </label>
                    <Button
                      type="submit"
                      variant="outline"
                      className="justify-self-start text-rose-700"
                    >
                      Confirm cancellation
                    </Button>
                  </ActionForm>
                </div>
              </details>
            </>
          ) : null}
        </div>
      </section>
    </div>
  ) : null;

  return (
    <section className="min-w-0 border-y bg-white">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3">
        <h2 className="font-bold text-slate-900">Follow-up Monitoring</h2>
        <Button
          type="button"
          variant="outline"
          className="no-print"
          onClick={() => window.print()}
        >
          <Printer className="h-4 w-4" />
          Print current page
        </Button>
      </div>
      <div className="hidden md:block print:block">
        <table className="w-full table-fixed text-left text-xs">
          <thead className="border-b bg-slate-50 text-slate-600">
            <tr>
              {[
                "No.",
                "Visit date",
                "Patient",
                "Office",
                "Contact No.",
                "Follow-up instructions",
                "NOD",
                "Remarks",
                "Return schedule (PHT)",
                "Status",
              ].map((label, index) => (
                <th
                  key={label}
                  className={`break-words px-2 py-3 align-top ${index === 0 ? "w-10" : ""}`}
                >
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y">
            {rows.map((row, index) => (
              <tr key={row.id} className="align-top hover:bg-slate-50">
                <td className="px-2 py-3">{offset + index + 1}</td>
                <td className="break-words px-2 py-3">{row.visitDate}</td>
                <td className="break-words px-2 py-3">
                  <button
                    type="button"
                    className="text-left font-semibold text-primary hover:underline"
                    onClick={() => setSelectedId(row.id)}
                  >
                    {row.patientName}
                    <Eye
                      aria-hidden="true"
                      className="no-print ml-1 inline h-3 w-3"
                    />
                  </button>
                </td>
                {[
                  row.office,
                  row.contact,
                  row.instructions || "—",
                  row.nurse,
                  row.remarks || "—",
                  row.scheduledFor,
                  statusLabel(row),
                ].map((value, i) => (
                  <td
                    key={i}
                    className="whitespace-pre-wrap break-words px-2 py-3"
                  >
                    {value}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="divide-y md:hidden print:hidden">
        {rows.map((row, index) => (
          <div key={row.id} className="min-w-0 px-4 py-4">
            <button
              type="button"
              className="flex w-full min-w-0 items-start gap-2 text-left font-semibold text-primary"
              onClick={() => setSelectedId(row.id)}
            >
              <span className="text-sm text-slate-400">
                {offset + index + 1}.
              </span>
              <span className="min-w-0 flex-1 break-words">
                {row.patientName}
              </span>
              <Eye className="mt-1 h-4 w-4 shrink-0" />
            </button>
            <dl className="mt-3 grid min-w-0 grid-cols-2 gap-3">
              <Detail label="Visit date">{row.visitDate}</Detail>
              <Detail label="Return schedule (PHT)">{row.scheduledFor}</Detail>
              <Detail label="Office">{row.office}</Detail>
              <Detail label="Contact No.">{row.contact}</Detail>
              <Detail label="NOD">{row.nurse}</Detail>
              <Detail label="Status">{statusLabel(row)}</Detail>
              <div className="col-span-2">
                <Detail label="Follow-up instructions">
                  {row.instructions}
                </Detail>
              </div>
              <div className="col-span-2">
                <Detail label="Remarks">{row.remarks}</Detail>
              </div>
            </dl>
          </div>
        ))}
      </div>
      {!rows.length ? (
        <p className="px-4 py-8 text-sm text-slate-500">
          No follow-ups in this view.
        </p>
      ) : null}
      {typeof document !== "undefined" && details
        ? createPortal(details, document.body)
        : null}
    </section>
  );
}
