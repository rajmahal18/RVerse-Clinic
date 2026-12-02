# Staff password recovery

## Change your own password

Any signed-in user, including Admin, can select their initials in the header to
open **Change password**. Enter the current password, new password, and matching
confirmation. After saving, all existing sessions end and the user signs in with
the new password. The current password is required, and the new password must
differ. Five failed current-password checks block further attempts for 15 minutes.
No account identifier from the form is used to choose whose password to change.

## Three-month password policy

All roles, including Admin, follow this policy. Existing accounts start on
January 1, 2027 at 00:00 Philippine time; their first mandatory change is
April 1, 2027 at 00:00. Password changes before January 1 do not move this baseline
earlier. Accounts created after January 1 start from their creation date.

Each successful permanent password change starts a new three-calendar-month
cycle. Month-end dates clamp to the last valid day of the target month, keeping
the Philippine time of day. General profile/account edits never restart the clock.

Due users can sign in with the existing password but must change it before using
other modules. Existing sessions are also restricted; APIs and server actions
check the database policy. Current-password verification remains required for
the regular three-month change, and successful changes revoke existing sessions.

Admin-generated temporary passwords still expire after 24 hours. Generating a
reset does not restart the permanent-password cycle; completing the replacement
password change does. No password is automatically generated on the due date.

Deployment requires additive migration `20261202030000_password_rotation` and
Prisma Client generation before starting the updated app. Existing password
hashes remain intact; no live migration is performed by these regression tests.

## Administrator-assisted reset procedure

An Admin opens **Accounts**, selects an active account, and uses **Reset password**.
The app uses the existing Admin role; there is no separate Superadmin role.
Verify the staff member's identity, enter your own administrator password, and
generate the temporary password. Self-reset is denied; ask another administrator.

The dialog close button and backdrop are disabled while a reset is pending, so
the one-time result remains available once it finishes. An admin whose own
password becomes due while waiting for an account lock must change it first.

The password appears only in that action response and the open account details.
Copy it and deliver it privately to the verified staff member. Closing, dismissing,
or reloading clears the display; it cannot be retrieved later. Clipboard copies
remain subject to the device's clipboard history. If lost, generate another reset.

The temporary password expires after 24 hours. Reset immediately revokes existing
sessions. Staff sign in with their existing email and temporary password, choose a
new password on the required change screen, then sign in again. Other application
pages, APIs, and actions remain unavailable during the reset session. Expired
temporary passwords require another administrator reset. This is not email/SMS
delivery or an email recovery-link flow.

Passwords must meet the existing complexity rules, cannot start/end with spaces,
and are limited to 256 characters in this flow. The chosen password must differ
from the temporary password. Failed administrator verification is limited to five
attempts per 15 minutes; ordinary login attempt limits also apply.

Reset and password changes commit with their audit logs. Logs record account,
actor, operation, and reset expiry, never passwords. Existing records and account
identity are retained. Only salted password hashes are stored.

Before starting the updated app, back up using the deployment procedure, apply
pending migrations with `npm run prisma:deploy`, and run `npm run prisma:generate`.
The additive migration `20261202020000_password_recovery` defaults existing users
to no required change, preserving existing passwords. No live migration is run by
the regression checks.
