"use client";

import { useRef, useState } from "react";
import { resetStaffPasswordAction } from "@/app/actions/password-recovery";
import { CsrfField } from "@/components/security/csrf-field";
import { Button } from "@/components/ui/button";

export function PasswordReset({
  userId,
  onBusyChange,
}: {
  userId: string;
  onBusyChange?: (busy: boolean) => void;
}) {
  const [result, setResult] = useState<{
    password?: string;
    expiresAt?: string;
    error?: string;
  }>({});
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [copied, setCopied] = useState(false);
  return (
    <section className="min-w-0 border-t pt-4">
      <h3 className="text-sm font-bold">Reset password</h3>
      {result.password ? (
        <div className="mt-3 grid min-w-0 gap-3" aria-live="polite">
          <p className="text-sm">
            Give this password privately to the staff member. It expires in 24
            hours and will not be shown again after closing these details.
          </p>
          <code className="select-all break-all rounded border bg-slate-50 p-3 text-sm">
            {result.password}
          </code>
          <p className="text-xs text-slate-600">
            Expires:{" "}
            {new Date(result.expiresAt!).toLocaleString("en-PH", {
              timeZone: "Asia/Manila",
            })}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(result.password!);
                  setCopied(true);
                } catch {
                  setResult({
                    ...result,
                    error:
                      "Copy unavailable. Select and copy the password manually.",
                  });
                }
              }}
            >
              {copied ? "Copied" : "Copy password"}
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setResult({});
                setCopied(false);
              }}
            >
              Dismiss password
            </Button>
          </div>
        </div>
      ) : (
        <form
          className="mt-3 grid gap-3"
          onSubmit={(event) => {
            if (pending.current) {
              event.preventDefault();
              return;
            }
            pending.current = true;
            onBusyChange?.(true);
            setBusy(true);
          }}
          action={async (data) => {
            try {
              setResult(await resetStaffPasswordAction(data));
            } catch {
              setResult({
                error:
                  "Reset could not be confirmed. Refresh before trying again.",
              });
            } finally {
              pending.current = false;
              onBusyChange?.(false);
              setBusy(false);
            }
          }}
        >
          <CsrfField />
          <input type="hidden" name="userId" value={userId} />
          <p className="text-sm text-slate-600">
            Existing sessions will end. The staff member must choose a new
            password after signing in.
          </p>
          <label className="grid gap-1 text-sm font-semibold">
            Your administrator password
            <input
              name="adminPassword"
              type="password"
              autoComplete="current-password"
              required
              maxLength={256}
              className="w-full min-w-0 rounded-lg border px-3 py-2 font-normal"
            />
          </label>
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" required className="mt-1" />I verified the
            staff member’s identity and want to reset this account.
          </label>
          <Button type="submit" disabled={busy}>
            {busy ? "Resetting..." : "Generate temporary password"}
          </Button>
        </form>
      )}
      {result.error ? (
        <p role="alert" className="mt-2 text-sm text-red-700">
          {result.error}
        </p>
      ) : null}
    </section>
  );
}
