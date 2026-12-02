import { redirect } from "next/navigation";
import { getCurrentUser } from "@/lib/auth";
import {
  changeTemporaryPasswordAction,
  changeOwnPasswordAction,
} from "@/app/actions/password-recovery";
import Link from "@/components/navigation/app-link";
import { FormFeedback } from "@/components/ui/form-feedback";
import { logoutAction } from "@/app/actions/workflow";
import { CsrfField } from "@/components/security/csrf-field";
import { Button } from "@/components/ui/button";

export default async function ChangePasswordPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const user = await getCurrentUser({ allowPasswordChange: true });
  if (!user)
    redirect(
      "/login?error=Your+session+expired.+Sign+in+again+or+contact+your+administrator+if+needed.",
    );
  const { error } = await searchParams;
  return (
    <main className="mx-auto grid w-full max-w-lg gap-5 px-4 py-12">
      <h1 className="text-2xl font-bold">
        {user.mustChangePassword
          ? "Change temporary password"
          : "Change password"}
      </h1>
      <p className="break-words text-sm text-slate-600">
        {user.mustChangePassword
          ? `Set a new password for ${user.email} before using the clinic system.`
          : `Change the password for ${user.email}. You will sign in again after saving.`}
      </p>
      {user.passwordChangeRequired && !user.mustChangePassword ? (
        <p role="status" className="text-sm font-semibold text-amber-800">
          Your password is due for its three-month change. Set a new password
          before using the clinic system.
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-red-700">
          {error}
        </p>
      ) : null}
      <form
        action={
          user.mustChangePassword
            ? changeTemporaryPasswordAction
            : changeOwnPasswordAction
        }
        className="grid gap-4"
      >
        <FormFeedback />
        <CsrfField />
        {!user.mustChangePassword ? (
          <label className="grid gap-1 text-sm font-semibold">
            Current password
            <input
              type="password"
              name="currentPassword"
              required
              autoComplete="current-password"
              className="w-full min-w-0 rounded-lg border px-3 py-2 font-normal"
            />
          </label>
        ) : null}
        <p className="text-sm">
          Use at least 9 characters including uppercase, lowercase, a number,
          and a special character.
        </p>
        {[
          ["password", "New password"],
          ["confirmPassword", "Confirm new password"],
        ].map(([name, label]) => (
          <label key={name} className="grid gap-1 text-sm font-semibold">
            {label}
            <input
              type="password"
              name={name}
              required
              minLength={9}
              maxLength={256}
              autoComplete="new-password"
              className="w-full min-w-0 rounded-lg border px-3 py-2 font-normal"
            />
          </label>
        ))}
        <Button type="submit">Save new password</Button>
      </form>
      {!user.mustChangePassword && !user.passwordChangeRequired ? (
        <Link href="/dashboard" className="text-sm font-semibold text-primary">
          Back to dashboard
        </Link>
      ) : null}
      <form action={logoutAction}>
        <CsrfField />
        <Button type="submit" variant="outline">
          Sign out
        </Button>
      </form>
    </main>
  );
}
