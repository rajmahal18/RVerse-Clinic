"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getCurrentUser } from "@/lib/auth";
import { assertValidCsrfToken } from "@/lib/csrf";
import { prisma } from "@/lib/prisma";
import { agencyChoices, agencyKey } from "@/lib/agency-offices";
import { getActionErrorMessage } from "@/lib/action-feedback";

async function changeOffice(formData: FormData, isActive: boolean) {
  let error = "";
  try {
    await assertValidCsrfToken(formData);
    const user = await getCurrentUser();
    if (!user || user.role !== "ADMIN")
      throw new Error("Only admins can manage agencies / offices.");
    const name = String(formData.get("name") ?? "")
      .trim()
      .replace(/\s+/g, " ");
    if (!name || name.length > 180)
      throw new Error("Enter an agency / office name of up to 180 characters.");
    const nameKey = agencyKey(name);
    await prisma.$transaction(async (tx) => {
      // Serialize catalog changes, including case-insensitive duplicate checks.
      await tx.$queryRaw`SELECT id FROM "Clinic" WHERE id = ${user.clinicId} FOR UPDATE`;
      const settings = await tx.agencyOfficeSetting.findMany({
        where: { clinicId: user.clinicId },
      });
      const current = agencyChoices(settings).find(
        (choice) => agencyKey(choice) === nameKey,
      );
      if (isActive && current)
        throw new Error("This agency / office already exists.");
      if (!isActive && !current)
        throw new Error(
          "This agency / office is no longer in the list. Refresh the page.",
        );
      const saved = await tx.agencyOfficeSetting.upsert({
        where: { clinicId_nameKey: { clinicId: user.clinicId, nameKey } },
        create: {
          clinicId: user.clinicId,
          nameKey,
          name: current ?? name,
          isActive,
        },
        update: { name: current ?? name, isActive },
      });
      await tx.activityLog.create({
        data: {
          clinicId: user.clinicId,
          userId: user.id,
          module: "Settings",
          action: isActive ? "Add agency / office" : "Delete agency / office",
          entityType: "AgencyOfficeSetting",
          entityId: saved.id,
          description: `${isActive ? "Added" : "Removed"} agency / office: ${saved.name}.`,
          metadata: { name: saved.name, isActive },
        },
      });
    });
  } catch (cause) {
    error =
      (cause as { code?: string } | null)?.code === "P2021"
        ? "Apply the agency / office catalog migration before managing this list."
        : getActionErrorMessage(cause);
  }
  if (error)
    redirect(`/settings?tab=agencies&error=${encodeURIComponent(error)}`);
  revalidatePath("/settings");
  revalidatePath("/patients", "layout");
  redirect(
    `/settings?tab=agencies&message=${encodeURIComponent(isActive ? "Agency / office added." : "Agency / office removed from choices. Existing records were kept.")}`,
  );
}

export async function addAgencyOfficeAction(formData: FormData) {
  await changeOffice(formData, true);
}
export async function deleteAgencyOfficeAction(formData: FormData) {
  await changeOffice(formData, false);
}
