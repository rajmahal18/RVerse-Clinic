import type { Prisma } from "@prisma/client";

type ApprovalItem = {
  category: string;
  stock: number;
  reorderLevel: number;
  unit: string;
  deletedAt?: Date | null;
};

export function itemApprovalStockError(
  item: ApprovalItem | null,
  quantity: number,
) {
  if (!item || item.deletedAt)
    return "The requested inventory batch is no longer available.";
  if (!Number.isInteger(quantity) || quantity <= 0)
    return "The requested quantity must be a positive whole number.";
  if (item.stock < quantity)
    return `Insufficient stock. Only ${item.stock} ${item.unit} remain; ${quantity} requested.`;
  return null;
}

export function itemApprovalStockWarning(item: ApprovalItem | null) {
  if (
    item &&
    !item.deletedAt &&
    item.category === "MEDICINE" &&
    item.stock <= item.reorderLevel
  )
    return `Low medicine stock: ${item.stock} ${item.unit} remaining; reorder level ${item.reorderLevel}. Approval is allowed when stock covers the requested quantity.`;
  return null;
}

export async function requireApprovalStock(
  tx: Prisma.TransactionClient,
  inventoryItemId: string | null,
  clinicId: string,
  quantity: number,
  itemName?: string,
) {
  // Legacy requests may predate the batch link. Resolve them by the existing
  // release lookup, then pin approval to the batch that passed the stock check.
  const candidate =
    !inventoryItemId && itemName
      ? await tx.inventoryItem.findFirst({
          where: { clinicId, name: itemName },
          orderBy: [{ expirationDate: "asc" }, { createdAt: "asc" }],
        })
      : null;
  const batchId = inventoryItemId ?? candidate?.id;
  if (!batchId)
    throw new Error("The requested inventory batch is no longer available.");
  // Re-read after locking the batch so approval sees stock changes committed by
  // a competing release or inventory adjustment, not the request's snapshot.
  await tx.$queryRaw`SELECT id FROM "InventoryItem" WHERE id = ${batchId} FOR UPDATE`;
  const item = await tx.inventoryItem.findFirst({
    where: { id: batchId, clinicId },
  });
  const error = itemApprovalStockError(item, quantity);
  if (error) throw new Error(error);
  return item!;
}
