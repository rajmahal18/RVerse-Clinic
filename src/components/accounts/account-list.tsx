"use client";
import { FormFeedback } from "@/components/ui/form-feedback";
import { PasswordReset } from "@/components/accounts/password-reset";

import { RecordAction } from "@/components/admin/record-action";

import { useMemo, useRef, useState } from "react";
import { useRetainedViewState } from "@/components/navigation/view-retention";
import { CheckCircle2, CircleOff, X } from "lucide-react";
import {
  toggleUserStatusAction,
  updateUserRoleAction,
  updateUserDisplayNameAction,
} from "@/app/actions/workflow";
import type { ClinicSettingsData } from "@/lib/patient-view";
import { CsrfField } from "@/components/security/csrf-field";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

type AccountUser = ClinicSettingsData["users"][number];

function roleLabel(role: string) {
  return role === "DOCTOR"
    ? "Doctor"
    : role === "NURSE"
      ? "Nurse"
      : role === "DOCTOR_NURSE"
        ? "Clinical staff (assign role)"
        : role === "PHARMACIST"
          ? "Pharmacist"
          : role === "SUPPLY_OFFICER"
            ? "Supply Officer"
            : role === "RECORDS"
              ? "Records"
              : "Admin";
}

function StatusBadge({ active }: { active: boolean }) {
  return (
    <Badge className={active ? "bg-emerald-50 text-emerald-700" : "bg-rose-50 text-rose-700"}>
      {active ? "Active" : "Inactive"}
    </Badge>
  );
}

function ToggleAccountForm({
  user,
  compact = false,
}: {
  user: AccountUser;
  compact?: boolean;
}) {
  return (
    <form
      action={toggleUserStatusAction}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <FormFeedback />
      <CsrfField />
      <input type="hidden" name="redirectTo" value="/accounts" />
      <input type="hidden" name="userId" value={user.id} />
      <input type="hidden" name="isActive" value={String(!user.isActive)} />
      <Button type="submit" size={compact ? "default" : "sm"} variant={user.isActive ? "outline" : "default"} className={compact ? "w-full" : undefined}>
        {user.isActive ? (
          <>
            <CircleOff className="h-4 w-4" /> Deactivate
          </>
        ) : (
          <>
            <CheckCircle2 className="h-4 w-4" /> Activate
          </>
        )}
      </Button>
    </form>
  );
}

export function AccountList({ users }: { users: AccountUser[] }) {
  const resetPending = useRef(false);
  const [resetBusy, setResetBusy] = useState(false);
  const onResetBusy = (busy: boolean) => { resetPending.current = busy; setResetBusy(busy); };
  const [selectedUserId, setSelectedUserId] = useRetainedViewState<string | null>("account-selection", null);
  const closeDetails = () => { if (!resetPending.current) setSelectedUserId(null); };
  const selectedUser = useMemo(
    () => users.find((user) => user.id === selectedUserId) ?? null,
    [users, selectedUserId]
  );

  return (
    <>
      <div className="divide-y-8 divide-slate-100 bg-slate-100 lg:hidden">
        {users.map((user) => (
          <button
            key={user.id}
            type="button"
            onClick={() => setSelectedUserId(user.id)}
            className="block w-full border-y border-slate-200 bg-white px-4 py-3 text-left shadow-sm transition active:bg-slate-50"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="truncate font-black text-slate-900">
                  {user.name}
                </p>
                {user.displayName ? (
                  <p className="truncate text-sm font-semibold text-teal-700">
                    {user.displayName}
                  </p>
                ) : null}
                <p className="truncate text-sm text-slate-500">{user.email}</p>
              </div>
              <StatusBadge active={user.isActive} />
            </div>
            <p className="mt-3 text-xs font-bold uppercase tracking-wide text-slate-400">Role</p>
            <p className="text-sm font-semibold text-slate-700">
              {roleLabel(user.role)}
            </p>
          </button>
        ))}
        {users.length === 0 ? (
          <p className="bg-white px-4 py-10 text-center text-sm text-slate-500">No staff accounts yet.</p>
        ) : null}
      </div>

      <div className="hidden overflow-x-auto scrollbar-thin lg:block">
        <table className="w-full min-w-[980px] text-left text-sm">
          <thead className="bg-slate-100 text-xs uppercase tracking-wide text-slate-500">
            <tr>
              {["Name", "Form Display", "Email", "Role", "Status", "Action"].map((header) => (
                <th key={header} className="px-4 py-3 font-bold">
                  {header}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y">
            {users.map((user) => (
              <tr
                key={user.id}
                tabIndex={0}
                aria-label={`Open ${user.name} account`}
                onClick={() => setSelectedUserId(user.id)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    setSelectedUserId(user.id);
                  }
                }}
                className="cursor-pointer hover:bg-slate-50 focus-visible:bg-teal-50"
              >
                <td className="px-4 py-3 font-bold text-slate-900">
                  {user.name}
                </td>
                <td className="px-4 py-3 font-semibold text-slate-700">
                  {user.displayName || "-"}
                </td>
                <td className="px-4 py-3 text-slate-600">{user.email}</td>
                <td className="px-4 py-3">
                  <Badge className="bg-slate-100 text-slate-700">
                    {roleLabel(user.role)}
                  </Badge>
                </td>
                <td className="px-4 py-3">
                  <StatusBadge active={user.isActive} />
                </td>
                <td className="px-4 py-3">
                  <ToggleAccountForm user={user} />
                </td>
              </tr>
            ))}
            {users.length === 0 ? (
              <tr>
                <td colSpan={6} className="px-4 py-10 text-center text-sm text-slate-500">
                  No staff accounts yet.
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>

      {selectedUser ? (
        <div className="fixed inset-0 z-50 grid place-items-end bg-slate-950/40 p-0 md:place-items-center md:p-4" onClick={closeDetails}>
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="account-details-title"
            className="flex max-h-[88dvh] w-full flex-col overflow-hidden rounded-t-2xl border bg-white shadow-2xl md:max-w-xl md:rounded-2xl"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex shrink-0 items-start justify-between gap-3 border-b px-4 py-4">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 id="account-details-title" className="truncate text-lg font-black text-slate-900">
                    {selectedUser.name}
                  </h2>
                  <StatusBadge active={selectedUser.isActive} />
                </div>
                <p className="mt-0.5 truncate text-sm text-slate-500">
                  {selectedUser.email}
                </p>
                <p className="mt-1 text-xs font-semibold text-slate-600">
                  {roleLabel(selectedUser.role)}
                </p>
              </div>
              <Button type="button" variant="ghost" size="icon" disabled={resetBusy} onClick={closeDetails} aria-label="Close account details">
                <X className="h-5 w-5" />
              </Button>
            </div>
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
              <form
                action={updateUserRoleAction}
                className="flex flex-wrap items-end gap-3"
              >
      <FormFeedback />
                <CsrfField />
                <input type="hidden" name="userId" value={selectedUser.id} />
                <label className="grid flex-1 gap-1 text-sm font-semibold">
                  Role
                  <select
                    name="role"
                    defaultValue={
                      selectedUser.role === "DOCTOR_NURSE"
                        ? "NURSE"
                        : selectedUser.role
                    }
                    className="h-10 rounded-lg border px-3"
                  >
                    {[
                      "ADMIN",
                      "DOCTOR",
                      "NURSE",
                      "PHARMACIST",
                      "SUPPLY_OFFICER",
                      "RECORDS",
                    ].map((role) => (
                      <option key={role} value={role}>
                        {roleLabel(role)}
                      </option>
                    ))}
                  </select>
                </label>
                <Button type="submit" variant="outline" disabled={resetBusy}>
                  Save role
                </Button>
              </form>
              <form action={updateUserDisplayNameAction} className="overflow-hidden rounded-xl border">
      <FormFeedback />
                <CsrfField />
                <input type="hidden" name="redirectTo" value="/accounts" />
                <input type="hidden" name="userId" value={selectedUser.id} />
                <div className="border-b bg-slate-50 px-3 py-2">
                  <p className="text-sm font-black text-slate-900">Form display name</p>
                  <p className="text-xs text-slate-500">Used on certificates, referrals, and printable forms.</p>
                </div>
                <div className="grid gap-3 p-3 sm:grid-cols-[1fr_auto] sm:items-end">
                  <label className="grid gap-1 text-sm font-semibold text-slate-700">
                    Display name
                    <input
                      name="displayName"
                      defaultValue={selectedUser.displayName}
                      className="h-10 rounded-xl border px-3 font-normal"
                      placeholder="e.g. DR. JUAN D. SANTOS, MD"
                    />
                  </label>
                  <Button type="submit" disabled={resetBusy}>Save</Button>
                </div>
              </form>
              {selectedUser.isActive ? <div className="mb-4"><PasswordReset key={selectedUser.id} userId={selectedUser.id} onBusyChange={onResetBusy} /></div> : null}
            </div>
            <fieldset disabled={resetBusy} className="shrink-0 border-t bg-white p-4">
              <ToggleAccountForm user={selectedUser} compact />
              <div className="mt-3"><RecordAction kind="User" recordId={selectedUser.id} label={selectedUser.name} summary="Sign-in access and existing sessions will end. The account name, previous entries, and audit logs remain linked to the original account. Your own account and the last active admin cannot be deleted." returnTo="/accounts" /></div>
            </fieldset>
          </div>
        </div>
      ) : null}
    </>
  );
}
