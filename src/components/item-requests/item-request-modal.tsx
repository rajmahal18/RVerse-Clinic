"use client";

import { useEffect, useRef, useState } from "react";
import { ClipboardPlus, Plus, Trash2, X } from "lucide-react";
import { createItemRequestAction } from "@/app/actions/workflow";
import { CsrfField } from "@/components/security/csrf-field";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Button } from "@/components/ui/button";
import { formatDateKey } from "@/lib/date-time";

type InventoryRequestOption = {
  id: string;
  name: string;
  dosage: string | null;
  brandName: string | null;
  category: string;
  expirationDate: Date | null;
  unit: string;
  stock: number;
};
type RequestLine = {
  key: number;
  inventoryItemId: string;
  quantity: string;
  remarks: string;
  search: string;
};
const emptyLine = (key: number): RequestLine => ({
  key,
  inventoryItemId: "",
  quantity: "",
  remarks: "",
  search: "",
});
const categoryLabels: Record<string, string> = {
  MEDICINE: "Medicine",
  VACCINE: "Vaccine",
  SUPPLY: "Medical supplies",
  OFFICE_SUPPLY: "Office supplies",
  EQUIPMENT: "Equipment",
  AMBULANCE_SUPPLY: "Ambulance supplies",
};

export function ItemRequestModal({
  inventoryOptions,
}: {
  inventoryOptions: InventoryRequestOption[];
}) {
  const [open, setOpen] = useState(false);
  const [lines, setLines] = useState<RequestLine[]>([emptyLine(0)]);
  const nextKey = useRef(1);
  const [pending, setPending] = useState(false);
  const saving = useRef(false);
  const closeButton = useRef<HTMLButtonElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = () => {
    if (!saving.current) setOpen(false);
  };
  const update = (key: number, patch: Partial<RequestLine>) =>
    setLines((current) =>
      current.map((line) => (line.key === key ? { ...line, ...patch } : line)),
    );
  useEffect(() => {
    if (!open) return;
    const previous = document.body.style.overflow;
    const returnFocus = trigger.current;
    document.body.style.overflow = "hidden";
    closeButton.current?.focus();
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !saving.current) setOpen(false);
    };
    document.addEventListener("keydown", escape);
    return () => {
      document.body.style.overflow = previous;
      document.removeEventListener("keydown", escape);
      returnFocus?.focus({ preventScroll: true });
    };
  }, [open]);
  return (
    <>
      <Button
        ref={trigger}
        type="button"
        variant="outline"
        onClick={() => setOpen(true)}
      >
        <ClipboardPlus className="h-4 w-4" />
        New Request
      </Button>
      {open ? (
        <div
          className="fixed inset-0 z-50 grid place-items-end bg-slate-950/40 md:place-items-center md:p-4"
          onClick={close}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="new-item-request-title"
            className="flex max-h-[92dvh] w-full min-w-0 max-w-2xl flex-col overflow-hidden rounded-t-2xl border bg-white shadow-2xl md:rounded-2xl"
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
              if (event.key !== "Tab") return;
              const focusable = [
                ...event.currentTarget.querySelectorAll<HTMLElement>(
                  'button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled])',
                ),
              ].filter((element) => element.getClientRects().length > 0);
              const first = focusable[0],
                last = focusable[focusable.length - 1];
              if (event.shiftKey && document.activeElement === first) {
                event.preventDefault();
                last?.focus();
              } else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault();
                first?.focus();
              }
            }}
          >
            <div className="flex items-start justify-between gap-3 border-b bg-slate-50 px-4 py-3">
              <div className="min-w-0">
                <h2
                  id="new-item-request-title"
                  className="font-bold text-slate-900"
                >
                  New Item Request
                </h2>
                <p className="text-sm text-slate-500">
                  Request up to 30 items for supply review.
                </p>
              </div>
              <Button
                ref={closeButton}
                type="button"
                variant="ghost"
                size="icon"
                onClick={close}
                disabled={pending}
                aria-label="Close new request"
              >
                <X className="h-5 w-5" />
              </Button>
            </div>
            <form
              onSubmit={(event) => {
                if (saving.current) {
                  event.preventDefault();
                  return;
                }
                saving.current = true;
                setPending(true);
              }}
              action={async (data) => {
                try {
                  await createItemRequestAction(data);
                } finally {
                  saving.current = false;
                  setPending(false);
                }
              }}
              className="grid min-h-0 min-w-0 gap-4 overflow-y-auto p-4 pb-[max(1rem,env(safe-area-inset-bottom))]"
            >
              <FormFeedback />
              <CsrfField />
              {lines.map((line, index) => (
                <fieldset
                  key={line.key}
                  disabled={pending}
                  className="grid min-w-0 gap-3 border-b pb-4"
                >
                  <legend className="mb-2 w-full text-sm font-bold text-slate-800">
                    <span className="flex items-center justify-between gap-2">
                      Item {index + 1}
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        disabled={lines.length === 1 || pending}
                        aria-label={`Remove item ${index + 1}`}
                        onClick={() =>
                          setLines((current) =>
                            current.filter((entry) => entry.key !== line.key),
                          )
                        }
                      >
                        <Trash2 className="h-4 w-4 text-rose-600" />
                      </Button>
                    </span>
                  </legend>
                  <label className="grid min-w-0 gap-1 text-sm font-semibold">
                    Search items
                    <input
                      type="search"
                      value={line.search}
                      onChange={(event) =>
                        update(line.key, { search: event.target.value })
                      }
                      placeholder="Name, brand, or dosage"
                      className="h-10 w-full min-w-0 rounded-lg border px-3 font-normal"
                    />
                  </label>
                  <div className="grid min-w-0 gap-3 sm:grid-cols-[minmax(0,1fr)_7rem]">
                    <label className="grid min-w-0 gap-1 text-sm font-semibold">
                      Item
                      <select
                        name="inventoryItemId"
                        value={line.inventoryItemId}
                        onChange={(event) =>
                          update(line.key, {
                            inventoryItemId: event.target.value,
                          })
                        }
                        required
                        className="h-10 w-full min-w-0 max-w-full rounded-lg border bg-white px-3 font-normal"
                      >
                        <option value="">Select inventory item</option>
                        {inventoryOptions
                          .filter(
                            (item) =>
                              item.id === line.inventoryItemId ||
                              `${item.name} ${item.brandName ?? ""} ${item.dosage ?? ""}`
                                .toLowerCase()
                                .includes(line.search.trim().toLowerCase()),
                          )
                          .map((item) => (
                            <option
                              key={item.id}
                              value={item.id}
                              disabled={lines.some(
                                (other) =>
                                  other.key !== line.key &&
                                  other.inventoryItemId === item.id,
                              )}
                            >
                              {categoryLabels[item.category] ?? item.category} /{" "}
                              {item.name}
                              {item.dosage ? ` ${item.dosage}` : ""}
                              {item.brandName ? ` / ${item.brandName}` : ""}
                              {item.expirationDate
                                ? ` / exp ${formatDateKey(item.expirationDate)}`
                                : ""}
                              {` / stock ${item.stock} ${item.unit}`}
                            </option>
                          ))}
                      </select>
                    </label>
                    <label className="grid min-w-0 gap-1 text-sm font-semibold">
                      Quantity
                      <input
                        name="quantity"
                        type="number"
                        min="1"
                        max="2147483647"
                        step="1"
                        required
                        value={line.quantity}
                        onChange={(event) =>
                          update(line.key, { quantity: event.target.value })
                        }
                        className="h-10 w-full min-w-0 rounded-lg border px-3 font-normal"
                      />
                    </label>
                  </div>
                  <label className="grid min-w-0 gap-1 text-sm font-semibold">
                    Remarks (optional)
                    <textarea
                      name="remarks"
                      maxLength={1000}
                      rows={2}
                      value={line.remarks}
                      onChange={(event) =>
                        update(line.key, { remarks: event.target.value })
                      }
                      className="w-full min-w-0 rounded-lg border px-3 py-2 font-normal"
                    />
                  </label>
                </fieldset>
              ))}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Button
                  type="button"
                  variant="outline"
                  disabled={pending || lines.length >= 30}
                  onClick={() =>
                    setLines((current) =>
                      current.length < 30
                        ? [...current, emptyLine(nextKey.current++)]
                        : current,
                    )
                  }
                >
                  <Plus className="h-4 w-4" />
                  Add item
                </Button>
                <span className="text-xs text-slate-500">
                  {lines.length} of 30 items
                </span>
              </div>
              <div className="flex flex-wrap justify-end gap-2 border-t pt-3">
                <Button
                  type="button"
                  variant="outline"
                  onClick={close}
                  disabled={pending}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  disabled={pending || !inventoryOptions.length}
                >
                  <ClipboardPlus className="h-4 w-4" />
                  {pending ? "Submitting..." : "Submit Request"}
                </Button>
              </div>
              {!inventoryOptions.length ? (
                <p className="text-sm text-slate-500">
                  No inventory items are available for requests.
                </p>
              ) : null}
            </form>
          </div>
        </div>
      ) : null}
    </>
  );
}
