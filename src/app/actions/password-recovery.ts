"use server";

import { randomBytes } from "crypto";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getCurrentUser, clearAuthCookie } from "@/lib/auth";
import { assertValidCsrfToken } from "@/lib/csrf";
import { prisma } from "@/lib/prisma";
import { hashPassword, isStrongPassword, verifyPassword } from "@/lib/password";
import { getActionErrorMessage } from "@/lib/action-feedback";
import { isPasswordChangeDue } from "@/lib/password-policy";

function newPassword(data: FormData) {
  const password = String(data.get("password") ?? "");
  if (
    password !== password.trim() ||
    password.length > 256 ||
    !isStrongPassword(password)
  )
    throw new Error(
      "Use at least 9 characters including uppercase, lowercase, a number, and a special character. Do not start or end with spaces.",
    );
  if (password !== data.get("confirmPassword"))
    throw new Error("Passwords do not match.");
  return password;
}

export async function changeOwnPasswordAction(data: FormData) {
  let error = "";
  try {
    await assertValidCsrfToken(data);
    const user = await getCurrentUser({ allowPasswordChange: true });
    if (!user || user.mustChangePassword)
      throw new Error("Your session expired. Sign in again.");
    const password = newPassword(data);
    const oldPassword = String(data.get("currentPassword") ?? "");
    if (!oldPassword) throw new Error("Enter your current password.");
    const changed = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${user.id} FOR UPDATE`;
      const current = await tx.user.findFirst({
        where: {
          id: user.id,
          clinicId: user.clinicId,
          isActive: true,
          deletedAt: null,
        },
      });
      if (
        !current ||
        current.mustChangePassword ||
        current.sessionVersion !== user.sessionVersion
      )
        throw new Error("Your session expired. Sign in again.");
      const failures = await tx.activityLog.count({
        where: {
          userId: user.id,
          action: "Password change verification",
          status: "FAILED",
          createdAt: { gte: new Date(Date.now() - 15 * 60 * 1000) },
        },
      });
      if (failures >= 5)
        throw new Error(
          "Too many password change attempts. Try again in 15 minutes.",
        );
      if (!verifyPassword(oldPassword, current.passwordHash)) {
        await tx.activityLog.create({
          data: {
            clinicId: user.clinicId,
            userId: user.id,
            module: "Authentication",
            action: "Password change verification",
            status: "FAILED",
            description: "Current password verification failed.",
          },
        });
        return false;
      }
      if (verifyPassword(password, current.passwordHash))
        throw new Error(
          "Choose a password different from your current password.",
        );
      await tx.user.update({
        where: { id: user.id },
        data: {
          passwordHash: hashPassword(password),
          passwordChangedAt: new Date(),
          sessionVersion: { increment: 1 },
        },
      });
      await tx.activityLog.create({
        data: {
          clinicId: user.clinicId,
          userId: user.id,
          module: "Authentication",
          action: "Change own password",
          entityType: "User",
          entityId: user.id,
          description: "Changed own password and revoked existing sessions.",
        },
      });
      return true;
    });
    if (!changed) error = "Current password is incorrect.";
  } catch (cause) {
    error = getActionErrorMessage(cause);
  }
  if (error) redirect(`/change-password?error=${encodeURIComponent(error)}`);
  await clearAuthCookie();
  redirect("/login?message=Password+changed.+Sign+in+with+your+new+password.");
}

export async function resetStaffPasswordAction(
  data: FormData,
): Promise<{ error?: string; password?: string; expiresAt?: string }> {
  try {
    await assertValidCsrfToken(data);
    const admin = await getCurrentUser();
    if (!admin || admin.role !== "ADMIN")
      throw new Error("Only administrators can reset staff passwords.");
    const targetId = String(data.get("userId") ?? "");
    if (targetId === admin.id)
      throw new Error("Ask another administrator to reset your password.");
    const confirmation = String(data.get("adminPassword") ?? "");
    if (!confirmation || confirmation.length > 256)
      throw new Error("Enter your administrator password.");
    const password = `Aa1!${randomBytes(18).toString("base64url")}`;
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const reset = await prisma.$transaction(async (tx) => {
      // Serialize concurrent reset attempts by the same administrator.
      await tx.$queryRaw`SELECT id FROM "User" WHERE id IN (${admin.id}, ${targetId}) ORDER BY id FOR UPDATE`;
      const actor = await tx.user.findFirst({
        where: {
          id: admin.id,
          clinicId: admin.clinicId,
          isActive: true,
          deletedAt: null,
        },
      });
      if (actor && isPasswordChangeDue(actor))
        throw new Error(
          "Change your own password before resetting another account.",
        );
      const failures = await tx.activityLog.count({
        where: {
          userId: admin.id,
          action: "Password reset verification",
          status: "FAILED",
          createdAt: { gte: new Date(Date.now() - 15 * 60 * 1000) },
        },
      });
      if (failures >= 5)
        throw new Error("Too many reset attempts. Try again in 15 minutes.");
      if (
        !actor ||
        actor.role !== "ADMIN" ||
        actor.mustChangePassword ||
        actor.sessionVersion !== admin.sessionVersion ||
        !verifyPassword(confirmation, actor.passwordHash)
      ) {
        await tx.activityLog.create({
          data: {
            clinicId: admin.clinicId,
            userId: admin.id,
            module: "Accounts",
            action: "Password reset verification",
            status: "FAILED",
            description: "Administrator password verification failed.",
          },
        });
        return false;
      }
      const target = await tx.user.findFirst({
        where: {
          id: targetId,
          clinicId: admin.clinicId,
          deletedAt: null,
          isActive: true,
        },
      });
      if (!target) throw new Error("Select an active account in your clinic.");
      await tx.user.update({
        where: { id: target.id },
        data: {
          passwordHash: hashPassword(password),
          mustChangePassword: true,
          temporaryPasswordExpiresAt: expiresAt,
          sessionVersion: { increment: 1 },
        },
      });
      await tx.activityLog.create({
        data: {
          clinicId: admin.clinicId,
          userId: admin.id,
          module: "Accounts",
          action: "Reset staff password",
          entityType: "User",
          entityId: target.id,
          description: `Reset password for ${target.name}. Existing sessions revoked.`,
          metadata: { expiresAt: expiresAt.toISOString() },
        },
      });
      return true;
    });
    if (!reset) return { error: "Administrator verification failed." };
    revalidatePath("/accounts");
    return { password, expiresAt: expiresAt.toISOString() };
  } catch (error) {
    // No credentials or form contents enter logs or URLs.
    return { error: getActionErrorMessage(error) };
  }
}

export async function changeTemporaryPasswordAction(data: FormData) {
  let error = "";
  try {
    await assertValidCsrfToken(data);
    const user = await getCurrentUser({ allowPasswordChange: true });
    if (!user?.mustChangePassword)
      throw new Error(
        "Your reset session expired. Sign in again or contact your administrator.",
      );
    const password = newPassword(data);
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${user.id} FOR UPDATE`;
      const current = await tx.user.findFirst({
        where: {
          id: user.id,
          clinicId: user.clinicId,
          isActive: true,
          deletedAt: null,
        },
      });
      if (
        !current?.mustChangePassword ||
        current.sessionVersion !== user.sessionVersion ||
        !current.temporaryPasswordExpiresAt ||
        current.temporaryPasswordExpiresAt.getTime() <= Date.now()
      )
        throw new Error(
          "Your reset session expired. Sign in again or contact your administrator.",
        );
      if (verifyPassword(password, current.passwordHash))
        throw new Error(
          "Choose a password different from the temporary password.",
        );
      await tx.user.update({
        where: { id: user.id },
        data: {
          passwordHash: hashPassword(password),
          mustChangePassword: false,
          passwordChangedAt: new Date(),
          temporaryPasswordExpiresAt: null,
          sessionVersion: { increment: 1 },
        },
      });
      await tx.activityLog.create({
        data: {
          clinicId: user.clinicId,
          userId: user.id,
          module: "Authentication",
          action: "Change temporary password",
          entityType: "User",
          entityId: user.id,
          description:
            "Replaced temporary password and revoked reset sessions.",
        },
      });
    });
  } catch (cause) {
    error = getActionErrorMessage(cause);
  }
  if (error) redirect(`/change-password?error=${encodeURIComponent(error)}`);
  await clearAuthCookie();
  redirect("/login?message=Password+changed.+Sign+in+with+your+new+password.");
}
