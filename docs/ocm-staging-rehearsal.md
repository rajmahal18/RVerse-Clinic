# OCM Clinic supervised staging rehearsal

Date: November 23, 2026 (Asia/Manila).

## Isolation and test scope

The rehearsal uses the dedicated local WSL2 distribution
`OCM-Clinic-Staging`. Its marker, accounts, database, TLS CA, Nginx, PM2
state, backups, and systemd units exist only in that distro. Nginx listens
on loopback with the staging origin `ocm-clinic-staging.test`. All database
connections target new loopback-only synthetic PostgreSQL databases. No OCM
host, production database, or production credentials are used. The legacy
automatic-cutover marker is absent.

The official Ubuntu 24.04 LTS image matched SHA-256
`2a790896740b14d637dbdc583cce1ba081ac53b9e9cdb46dc09a2f73abbd9934`.
The lab runs systemd 255, Nginx 1.24.0, PostgreSQL 16.15, Node 24.21.0,
npm 11.19.0, and PM2 7.0.4. Ubuntu and PostgreSQL differ from the
reported OCM Ubuntu 26.04.1 and PostgreSQL 18 tooling. A targeted WSL
distribution restart exercises service startup and resurrection. A
bare-metal/VM maintenance-window boot rehearsal is a separate gate.

## Evidence

| Gate | Result | Evidence |
| --- | --- | --- |
| Native controller fault suite | PASS | 18 tests on Linux. The fixture subprocess received actual SIGKILL at ten journal boundaries. PM2 dump permissions and the GitHub rate-limit failure are now regression-tested. |
| Effective staging unit syntax | PASS | `systemd-analyze verify` accepted the supervised template, monitor service and monitor timer. |
| Worker authorization | PASS | A real `systemctl --no-ask-password start` from clinicadmin was denied with `Interactive authentication required`. The unit remained inactive and the journal was absent. |
| Monitoring only | PASS | The real DynamicUser, NoNewPrivileges oneshot reported published tag `prod-2026-11-23-v1.0-ui`. It created no deployment journal. |
| Basic backup adapter and independent restore | PASS | Real PostgreSQL 16.15 dump with mode 0600 and verified SHA-256, 3,524 bytes. Restore into a separately initialized cluster took four seconds and preserved the synthetic sentinel and constraints. |
| Pinned source builds and GitHub approval | PASS | Production builds for `d745cea9d10277d52721fab8c4b5d42696cfb3c1` and `2651f230de11c86fa5b46335f18a53a7ca8e9057` succeeded on Node 24.21.0. The live GitHub tag object, workflow `427295952`, and `Validate` attempt 1 of run `45111370445` matched the candidate's root approval. |
| PM2 baseline and Nginx identity | PASS after fix | The first real PM2 save was rejected because the dump had group or other read bits. The controller now tightens the dump and backup as clinicadmin within its private PM2 home and verifies the result. Both files were mode 0600. The supervised adopt unit returned exit 0 and real TLS readiness identified the prior SHA. |
| Real skipped systemd condition | PASS | A staging-only missing-path condition returned `ConditionResult=no`. HTTPS release identity and durable production state stayed on the prior release. |
| Real Nginx reload followed by an injected failure | PASS | A staging-only test wrapper raised a failure after the real reload and HTTPS identity check. Recovery restored the previous upstream and HTTPS identity and cleared the journal. |
| Real systemd SIGTERM after switch | PASS | The candidate was served with a pending switch journal when signaled. The unit reported interruption, restored the prior HTTPS release SHA, and cleared the journal. |
| Real systemd SIGKILL and operator recovery | PASS | The journal survived worker death and Nginx continued serving the candidate. The distinct `@recover` unit restored the prior HTTPS release and cleared the journal before a new run. |
| Plain cutover with live GitHub API | FAIL, external limit | Earlier real pre-cutover attempts verified GitHub live. The final plain unit received HTTP 403 with zero unauthenticated requests remaining. The old HTTPS release remained active and the journal was absent. The controller now reports a specific rate-limit diagnostic. |
| Approved release transaction with verified metadata replay | PASS | A staging-only drop-in replayed the five GitHub responses fetched for this exact approval. Verification logic, systemd, sealed artifacts, Prisma status, backup, PM2, Nginx and durable commit were real. The unit returned exit 0, committed `2651f230de11c86fa5b46335f18a53a7ca8e9057` on loopback port 3000 and retained `d745cea`. The replay drop-in was removed. |
| Independent restore of the deployed candidate's pre-cutover backup | PASS | Verified SHA-256 and mode 0600 for the 129,002-byte archive. Restored with a single transaction into a different PostgreSQL cluster with a different system identifier. All 26 Prisma migration names and checksums matched, along with the synthetic marker, constraints and index. Restore took four seconds. |
| HTTPS application smoke | PASS | Landing page, login page, and a built CSS asset returned HTTP 200 through staged Nginx. Authenticated clinical workflows were outside this smoke check. |
| Staging restart and PM2 resurrection | PASS | Restarted only the dedicated WSL distribution. PM2, Nginx and PostgreSQL started under systemd. Both retained PM2 apps passed listener identity checks and HTTPS readiness still reported the committed candidate. The journal was absent. |
| Operator rollback after restart | PASS | The real supervised rollback unit restored `d745cea` over HTTPS. No unattended mode was enabled. |

The staged candidate approval pinned release ID `454984080`, tag
`prod-2026-11-23-v1.0-ui`, and tree digest
`eec8050711550d8f9316959556685fa3a4d8e82bbcd7346be9e4535b0acf83f6`.
The isolated build user was denied read access to runtime and backup
credential files and could not traverse the PM2 home. GitHub credentials
were not copied to staging. The replay contains only release, tag, workflow,
run and job metadata. [Exact GitHub CI run](https://github.com/rajmahal18/RVerse-Clinic/actions/runs/45111370445)

## Acceptance decision

**NO-GO for OCM activation or unattended deployment.** The staged transaction,
rollback, restart and restore worked on real services. The final unmodified
online promotion remains unverified. Repeat a clean approved-release run
using available GitHub API quota or a separately approved read-only
authentication design. Keep the API failure fail-closed. The staging replay
is a test fixture and remains outside the controller's normal path.

Before any OCM change, verify Ubuntu/PostgreSQL parity, effective units and
Polkit/sudo grants, and boot recovery in a maintenance-window rehearsal.
An independent staging cluster covers restoration from the dump. Verify
production off-host encryption, retrieval and restore separately. Confirm
authenticated clinical workflow smoke tests and designate a rollback operator.
Do not implement or activate unattended deployment until the full live-API
staging gate passes and a separate design is reviewed.

### Live API retry

The controller can now read a fine-grained GitHub token from a private systemd
credential file. The Linux suite passed all 19 tests, including the GET-only
request and redirect credential isolation. The plain supervised unit was
rerun without metadata replay. With no dedicated read-only token available,
GitHub still returned an exhausted anonymous quota and the cutover failed
closed. The existing Git login has broader write-capable scopes and was not
installed in staging.
