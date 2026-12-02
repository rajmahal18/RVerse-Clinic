# Follow-up Monitoring

## Scheduling

In an active patient visit, use **Treatment Actions > Schedule Follow-up**.
Enter the return date/time, optional follow-up instructions, assigned nurse,
and optional monitoring remarks. The date/time uses Asia/Manila. When the visit's
NOD matches an active nurse account, that nurse is initially selected; the user
may choose another nurse or leave the follow-up unassigned.

Existing clinical-role, started-visit, pending-medicine, clinic, and audit-log
checks still apply. Scheduling marks the source visit For Follow-up as before.
Existing `FollowUp.remarks` values remain the instructions; historical text is
not reclassified or erased. Monitoring remarks use a separate nullable field.

## Monitoring sheet

The Follow-ups module now shows one row per follow-up, including multiple
follow-ups for the same patient. Columns are No., Visit date, Patient, Office,
Contact No., Follow-up instructions, NOD, Remarks, Return schedule, and Status.
Visit date comes from the original visit. Return schedule is stored separately.
Office/contact come from the current patient profile. Names and office/contact
values are not historical snapshots.

- **Today:** scheduled within the current Manila calendar day, including earlier
  times today that have not yet been addressed.
- **Upcoming:** scheduled from the start of tomorrow onward.
- **Overdue:** still scheduled before the start of today. Missing the appointment
  never automatically completes or cancels it.
- **Completed / Cancelled:** explicitly resolved follow-ups.

Scheduled views sort by earliest return schedule, then ID. Completed/cancelled
views sort by latest update, then ID. Search covers patient name, office,
contact, and patient number. Results paginate at 25 records per page. Printing
prints the current page and view; it does not export hidden pages. Mobile views
use labeled rows and a details dialog without page-level horizontal scrolling.

Admin, Doctor, Nurse, legacy Doctor/Nurse, and Records can view their clinic's
records. Clinical staff can edit instructions, nurse assignment, and monitoring
remarks, reschedule, cancel, or mark completed. Records can queue a return visit
but cannot perform those clinical follow-up updates. Rescheduling/cancellation
requires a reason, retained in Activity Logs. Writes use the displayed version;
stale forms must refresh. Completed/cancelled records are read-only.

Current instructions, nurse selection, and monitoring remarks are included when
clinical staff save details, queue, complete, reschedule, or cancel. These details
and the selected action save atomically; a failed action does not partially save
them. Records can queue without modifying clinical monitoring details.

## Patient arrival and completion

Open the follow-up details and use **Queue Patient** when the patient arrives.
Select the services requested and enter a referral reason when applicable.
This creates a new visit linked to the follow-up and uses its active assigned
nurse as NOD. An unassigned, inactive, or no-longer-nursing assignment leaves
the new visit unassigned.
The original visit and its clinical data remain intact.

The follow-up remains Scheduled and displays **Returned · Pending completion**.
Use **Mark Completed** after the follow-up is addressed. Arrival and completion
are separate actions; completion does not fabricate a clinical visit or change
the original visit's clinical completion status.

Queueing uses a patient lock, an open-visit check, and an atomic return link/log.
Repeated submissions reuse the linked noncancelled visit. If that return visit
was cancelled or archived, an authorized user may queue a replacement, subject
to the open-visit checks. Cancelling a follow-up does not cancel an existing
return visit. Marking completed can also document a follow-up addressed without
a new in-person visit.

Once a noncancelled return visit is linked, rescheduling this same follow-up is
disabled. Complete it once addressed and record further follow-ups separately.
Cancelled or archived return visits still permit rescheduling/replacement.
Idempotent queue retries reuse the linked visit only when submitted monitoring
details match the saved record; differing stale edits must refresh.

## Due-day notifications

The existing notification bell polls while the app is open. It now includes
scheduled follow-ups due today, based on the Manila day, regardless of when
the schedule was created. No email, SMS, push permission, or background job is
required for these in-app reminders.

Assigned nurses receive their own due follow-ups. Unassigned follow-ups, and
those whose nurse is inactive, archived, or no longer in a nursing role, are shown to Nurse and legacy
Doctor/Nurse accounts in the clinic. Admins see all due records. Completed,
cancelled, archived, and cancelled-source-visit records are excluded. Clicking
a reminder opens the exact follow-up, even if it is outside the first page or
has subsequently moved to another tab.

The ID is stable per follow-up and Manila day, so the 15-second poll does not
create repeated copies or reset a read reminder. Read state follows the app's
existing per-user browser storage; it is not synchronized across devices.
Rescheduling to another day produces that day's reminder when it becomes due.

## Deployment and compatibility

Use the existing backup/deployment procedure. Apply all pending migrations and
generate the client **before starting the updated application**:

```powershell
npx prisma migrate deploy
npx prisma generate
npm run build
```

Migration `20261202010000_follow_up_monitoring` adds nullable assigned nurse,
monitoring remarks, and return-visit fields, indexes, and foreign keys. It does
not rename/remove fields or change existing status values. Existing nurse names
are linked only when exactly one same-clinic nursing account matches the original
NOD. Unmatched/ambiguous names remain unassigned; original visit NOD text remains
unchanged. Old application versions can continue using their existing fields.

The new fields require migration; do not start the new application against the
old schema. No live database migration was applied during implementation.

## Validation

- `node scripts/check-follow-up-monitoring.cjs --browser`: date boundaries,
  filters, reminders/API links, roles/clinic/CSRF, stale writes, atomic logging,
  linked/idempotent return visits, legacy migration data, mobile layouts,
  pending submission, print, and off-page notification details.
- Existing clinic SQL, follow-up scheduling, Records queue, workflow notification,
  patient-workflow, monthly-report, and service-cancellation checks.
