# Agencies / Offices

Admins can open **Settings > Agencies / Offices** to search, add, and delete
agency/office choices. Changes apply only to their clinic and are recorded in
Activity Logs. Names are required, limited to 180 characters, and checked for
duplicates ignoring capitalization and repeated whitespace. Adding a previously
deleted name makes it available again.

The existing agency list remains the initial list for every clinic. Admin changes
are stored as catalog overrides. Deleting a choice does not change any saved
patient agency, survey answer, report, or printed form. Patient edit forms retain
an existing agency even if it has been removed from the available choices.

Registration and patient edit forms use the managed choices. Patient agency in
the satisfaction survey offers the same choices as suggestions while retaining
its existing free-text and historical-value support. The separate Office visited
survey field is unchanged.

## Deployment

Follow the existing backup and deployment procedure, then apply the additive
catalog migration and regenerate the Prisma client before building the release:

```powershell
npx prisma migrate deploy
npx prisma generate
npm run build
```

Migration `20261202000000_agency_office_settings` adds only the
`AgencyOfficeSetting` table, its unique index, and a foreign key to Clinic.
It does not alter or backfill patient or survey fields. Older application
versions can continue using the existing schema fields.

If the new table has not yet been deployed, catalog reads fall back to the
original choices and the Settings management controls are disabled. Database
errors other than a missing table are not suppressed. No live database migration
was performed during implementation.

## Validation

- `node scripts/check-agency-offices.cjs --browser`: permissions, CSRF, tenant
  isolation, duplicate names, add/delete/restore, atomic activity logging,
  pre-migration fallback, legacy patient selections, and mobile layouts.
- `node scripts/check-clinical-patch.cjs`: clinical regression checks and all SQL
  migrations against an isolated test database.
