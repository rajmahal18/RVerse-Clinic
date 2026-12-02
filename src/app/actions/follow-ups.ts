"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getCurrentUser } from "@/lib/auth";
import { assertValidCsrfToken } from "@/lib/csrf";
import { prisma } from "@/lib/prisma";
import { getActionErrorMessage } from "@/lib/action-feedback";
import {
  followUpClinicalRoles,
  followUpDate,
  lockedFollowUp,
  followUpDetailChanges,
} from "@/lib/follow-up-monitoring";

function text(data: FormData, key: string, required = false) {
  const value = String(data.get(key) ?? "").trim();
  if (value.length > 1000 || (required && !value))
    throw new Error(
      `${key === "reason" ? "Reason" : "Follow-up text"} must ${required ? "contain 1 to" : "be no more than"} 1,000 characters.`,
    );
  return value;
}

function followUpReturnTo(value: FormDataEntryValue | null) {
  try {
    const url = new URL(String(value ?? ""), "https://clinic.local");
    if (url.origin === "https://clinic.local" && url.pathname === "/follow-ups")
      return url.pathname + url.search;
  } catch {
    /* Use the monitoring page for invalid return targets. */
  }
  return "/follow-ups";
}

export async function updateFollowUpAction(data: FormData) {
  const returnTo = followUpReturnTo(data.get("returnTo"));
  let error = "";
  try {
    await assertValidCsrfToken(data);
    const user = await getCurrentUser();
    if (!user || !followUpClinicalRoles.includes(user.role))
      throw new Error("Only clinical staff can manage follow-ups.");
    const id = String(data.get("followUpId") ?? "");
    const operation = String(data.get("operation") ?? "");
    if (!["save", "reschedule", "complete", "cancel"].includes(operation))
      throw new Error("Choose a valid follow-up action.");
    await prisma.$transaction(async (tx) => {
      const item = await lockedFollowUp(tx, id, user.clinicId);
      if (String(data.get("version") ?? "") !== item.updatedAt.toISOString())
        throw new Error("This follow-up has changed. Refresh before saving.");
      if (item.status !== "SCHEDULED")
        throw new Error("This follow-up is already completed or cancelled.");
      if (
        operation === "reschedule" &&
        item.returnVisit &&
        !item.returnVisit.deletedAt &&
        item.returnVisit.status !== "CANCELLED"
      )
        throw new Error(
          "This follow-up already has a return visit. Complete it once addressed; record any further follow-up separately.",
        );
      const reason =
        operation === "reschedule" || operation === "cancel"
          ? text(data, "reason", true)
          : "";
      const details = await followUpDetailChanges(
        tx,
        user.clinicId,
        item,
        data,
      );
      const changes: {
        remarks?: string | null;
        monitoringRemarks?: string | null;
        assignedNurseId?: string | null;
        scheduledFor?: Date;
        status?: "COMPLETED" | "CANCELLED";
      } = { ...details.data };
      if (operation === "reschedule")
        changes.scheduledFor = followUpDate(
          String(data.get("scheduledFor") ?? ""),
        );
      else if (operation !== "save")
        changes.status = operation === "complete" ? "COMPLETED" : "CANCELLED";
      await tx.followUp.update({ where: { id }, data: changes });
      await tx.activityLog.create({
        data: {
          clinicId: user.clinicId,
          userId: user.id,
          module: "Follow-ups",
          action: {
            save: "Update follow-up",
            reschedule: "Reschedule follow-up",
            complete: "Complete follow-up",
            cancel: "Cancel follow-up",
          }[operation]!,
          entityType: "FollowUp",
          entityId: id,
          description: `${operation === "save" ? "Updated" : operation === "reschedule" ? "Rescheduled" : operation === "complete" ? "Completed" : "Cancelled"} follow-up for ${item.visit.patient.lastName}, ${item.visit.patient.firstName}.${reason ? ` Reason: ${reason}` : ""}`,
          metadata: {
            patientId: item.visit.patientId,
            visitId: item.visitId,
            reason: reason || null,
            before: {
              scheduledFor: item.scheduledFor.toISOString(),
              status: item.status,
              instructions: item.remarks,
              monitoringRemarks: item.monitoringRemarks,
              assignedNurseId: item.assignedNurseId,
            },
            after: {
              ...changes,
              ...(changes.scheduledFor
                ? { scheduledFor: changes.scheduledFor.toISOString() }
                : {}),
            },
          },
        },
      });
    });
  } catch (cause) {
    error = getActionErrorMessage(cause);
  }
  const target = new URL(returnTo, "https://clinic.local");
  if (error) target.searchParams.set("error", error);
  else {
    revalidatePath("/follow-ups");
    revalidatePath("/patients", "layout");
    revalidatePath("/activity-logs");
    target.searchParams.delete("error");
    target.searchParams.set("message", "Follow-up updated.");
  }
  redirect(target.pathname + target.search);
}
