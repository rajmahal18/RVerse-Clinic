# Personal item requests

Open **Item Requests > New Request**, select an item, and enter its quantity.
Use **Add item** to include additional items, then **Submit Request** once.
Each item has its own search, quantity, and optional remarks. Up to 30 distinct
inventory items/batches may be included. Remove an extra line using its trash
button. The same batch cannot appear twice; adjust its quantity instead.

The existing allowed requester roles remain Admin, Doctor, Nurse, legacy
Doctor/Nurse, Pharmacist, and Supply Officer. Requests belong to the signed-in
user's clinic and account and appear in **My Requests**. No device-specific setup
is needed.

Each line becomes a separate existing MedicineRequest record with REQUESTED
status, so supply staff continue approving, rejecting, and releasing items
individually. This update does not introduce grouped approvals. Requests do not
reserve or deduct stock; existing release checks and inventory movements apply.

Approval checks the current batch stock. Medicine batches at or below their
configured reorder level show a warning only. Approval remains available when
stock covers the requested quantity. Requests exceeding available stock remain
blocked and pending, with Reject available. Replenishing stock to at least the
requested quantity allows approval after refreshing.
Existing approvals remain as recorded; release still checks available stock.

All lines and their activity logs save in one transaction. Invalid quantities,
duplicate/blank items, items outside the clinic, and unavailable medicine batches
reject the submission without leaving partial requests. Remarks are limited to
1,000 characters per item. Existing medicine requestability, positive-stock, and
expiry checks remain in effect. Other inventory categories retain their existing
supply-review rules.

No schema migration is required for this feature. Existing single-item form
submissions remain accepted, including submissions without remarks.

Validation: `node scripts/check-personal-item-requests.cjs --browser` covers
atomic rollback, requester identity, tenant/role/CSRF guards, invalid input,
legacy single requests, unchanged stock, form submission, add/remove/search,
duplicate controls, the 30-item limit, and 320/375/768/1280px layouts.
