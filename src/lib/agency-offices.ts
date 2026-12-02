import { AGENCIES } from "@/data/agencies";
import { prisma } from "@/lib/prisma";

export function agencyKey(name: string) {
  return name.trim().replace(/\s+/g, " ").toLocaleLowerCase("en");
}

export function agencyChoices(
  settings: { name: string; nameKey: string; isActive: boolean }[],
) {
  const choices = new Map<string, string>(
    AGENCIES.map((name) => [agencyKey(name), name]),
  );
  for (const setting of settings) {
    if (setting.isActive) choices.set(setting.nameKey, setting.name);
    else choices.delete(setting.nameKey);
  }
  return [...choices.values()].sort((a, b) => a.localeCompare(b));
}

export async function getAgencyOffices(clinicId: string) {
  try {
    const settings = await prisma.agencyOfficeSetting.findMany({
      where: { clinicId },
    });
    return { names: agencyChoices(settings), ready: true };
  } catch (error) {
    // Existing installations can continue registering patients before the
    // additive catalog migration is deployed. Other database errors must surface.
    if ((error as { code?: string }).code !== "P2021") throw error;
    return { names: agencyChoices([]), ready: false };
  }
}
