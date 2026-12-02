import { prisma } from "@/lib/prisma";
import { formatDateKey } from "@/lib/date-time";

export const MAX_PERSONAL_REQUEST_ITEMS = 30;

export function personalRequestLines(formData: FormData) {
  const ids = formData.getAll("inventoryItemId");
  const quantities = formData.getAll("quantity");
  const remarks = formData.getAll("remarks");
  if (
    !ids.length ||
    ids.length > MAX_PERSONAL_REQUEST_ITEMS ||
    quantities.length !== ids.length ||
    (remarks.length !== 0 && remarks.length !== ids.length)
  )
    throw new Error(
      "Select 1 to 30 items, each with a quantity and optional remarks.",
    );
  const seen = new Set<string>();
  return ids.map((value, index) => {
    const inventoryItemId = typeof value === "string" ? value.trim() : "";
    if (!inventoryItemId)
      throw new Error(`Select an inventory item for line ${index + 1}.`);
    if (seen.has(inventoryItemId))
      throw new Error(
        "An item can appear only once. Adjust its quantity instead.",
      );
    seen.add(inventoryItemId);
    const quantity = Number(quantities[index]);
    if (!Number.isInteger(quantity) || quantity <= 0 || quantity > 2147483647)
      throw new Error(
        `Quantity for line ${index + 1} must be a positive whole number within the allowed limit.`,
      );
    const remark = remarks[index];
    if (remark !== undefined && typeof remark !== "string")
      throw new Error("Enter valid remarks.");
    const note = typeof remark === "string" ? remark.trim() : "";
    if (note.length > 1000)
      throw new Error("Remarks must be 1,000 characters or fewer per item.");
    return { inventoryItemId, quantity, remarks: note || null };
  });
}

export async function createPersonalItemRequests(
  user: { id: string; clinicId: string },
  formData: FormData,
) {
  const lines = personalRequestLines(formData);
  await prisma.$transaction(async (tx) => {
    for (const line of lines) {
      const item = await tx.inventoryItem.findFirst({
        where: { id: line.inventoryItemId, clinicId: user.clinicId },
      });
      if (!item)
        throw new Error(
          "Selected inventory item was not found. Refresh the list.",
        );
      if (
        item.category === "MEDICINE" &&
        (!item.isRequestable ||
          item.stock <= 0 ||
          (item.expirationDate &&
            formatDateKey(item.expirationDate) < formatDateKey(new Date())))
      )
        throw new Error(
          `Medicine batch ${item.name} is unavailable for new requests.`,
        );
      const request = await tx.medicineRequest.create({
        data: {
          ...line,
          requestedByUserId: user.id,
          itemName: item.name,
          status: "REQUESTED",
        },
      });
      await tx.activityLog.create({
        data: {
          clinicId: user.clinicId,
          userId: user.id,
          module: "Medicines",
          action: "Request inventory item",
          entityType: "MedicineRequest",
          entityId: request.id,
          description: `Requested ${line.quantity} ${item.unit} of ${item.name}.`,
          metadata: {
            inventoryItemId: item.id,
            quantity: line.quantity,
            submissionItemCount: lines.length,
          },
        },
      });
    }
  });
}
