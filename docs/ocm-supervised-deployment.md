# OCM Clinic supervised deployment reference

## Automatic deployment from the December 2, 2026 baseline

After one-time setup, wait for **Validate** to pass on the exact commit's
`main` push, create a new protected `prod-*` tag at that SHA, and publish
a normal GitHub Release. The timer polls every five minutes. A draft, a
prerelease, or a tag without a published Release does not authorize deployment.
The newest eligible publication is considered. Older or divergent Git history
is rejected.

### One-time setup

Keep the active GitHub ruleset for `prod-*` in `rajmahal18/RVerse-Clinic`.
Verify that only authorized release maintainers can create tags and that
their creation bypass cannot also move or delete a tag. Use separate
rulesets if those bypass permissions differ. Keep GitHub release publication
permissions limited to trusted maintainers and preserve protection on
`main` and CI.
Treat any account or automation that can publish a Release for a protected
tag as a production approver.

On the Ubuntu host, run the following from the reviewed checkout in an
approved installation window. Rehearse in isolated staging first using its
separate baseline, hostname and paths. Prepare root-private copies of the
live runtime settings and the cutover backup role's passfile. The runtime
JSON must contain the existing string values for `DATABASE_URL`,
`DIRECT_URL`, `AUTH_SECRET`, `APP_BASE_URL` (exactly
`https://ocmtheclinic.barmm.gov.ph` in production, with no trailing slash),
`AUTH_COOKIE_SECURE` (`"true"`) and `TRUST_PROXY_HEADERS`. Both URLs use
the same loopback database and port. The dedicated backup passfile uses
`127.0.0.1:port:database:role:password`. Prepare the verified Node 24.21.0
distribution and PM2 dependency tree if the managed paths are missing. The
script prompts for host-specific paths and role names. Use a repo-scoped,
fine-grained token with **Contents: read** and **Actions: read** if API quota
or authentication requires it. Keep the token in its root-private file.

For a Cloudflare RSA Origin CA origin, install the official
**Cloudflare Origin RSA PEM** at `/etc/ocm-clinic/origin-ca.pem` as
`root:root` mode 0644. Create `/etc/ocm-clinic` as `root:root` mode 0700
first. Supply that absolute path when setup prompts for the origin CA.
Use the CA certificate published by Cloudflare. [Cloudflare Origin CA root certificates](https://developers.cloudflare.com/ssl/origin-configuration/origin-ca/#cloudflare-origin-ca-root-certificate)

Leave the prompt blank when the origin certificate chains to Ubuntu's system
trust store. The optional `origin_ca` key in `deployment.json` applies only
to the loopback HTTPS readiness probe. The CA must be a regular file, with
root-owned, non-symlink path components that are free of group and other
write permissions. A missing, unsafe or unusable configured CA blocks the
probe. The probe uses the canonical hostname for SNI and certificate
verification while connecting to loopback.

### Builder DNS on a systemd-resolved host

The builder denies localhost IP traffic. On production, GitHub resolution
failed because `/etc/resolv.conf` pointed to the systemd-resolved stub at
`127.0.0.53`. The following production drop-in uses resolved's upstream
resolver list inside builder units only. Production used `8.8.8.8`.
Verify that the approved upstream resolver is reachable from the builder.
Leave the existing drop-in in place if it already contains this setting.
[systemd-resolved resolver files](https://www.freedesktop.org/software/systemd/man/latest/systemd-resolved.service.html#/etc/resolv.conf)

```bash
readlink -f /etc/resolv.conf
grep '^nameserver ' /run/systemd/resolve/resolv.conf
sudo install -d -o root -g root -m 0755 /etc/systemd/system/ocm-clinic-build-.service.d
sudo install -o root -g root -m 0644 /dev/stdin \
  /etc/systemd/system/ocm-clinic-build-.service.d/10-dns.conf <<'EOF'
[Service]
BindReadOnlyPaths=/run/systemd/resolve/resolv.conf:/run/systemd/resolve/stub-resolv.conf
EOF
sudo systemctl daemon-reload
sudo systemd-run --unit="ocm-clinic-build-dns-$(date +%s)" --wait --pipe --collect \
  --uid=ocm-clinic-build --property=IPAddressDeny=localhost \
  /usr/bin/getent ahostsv4 github.com
```

Use this correction after creating the build user and before the first
automatic fetch. Preserve `IPAddressDeny=localhost` and the host's existing
DNS configuration.

### Nginx response headers

Before installing the managed include, inspect the clinic proxy location and
its parent scopes with `sudo nginx -T`. Under default Nginx inheritance,
the include's `add_header X-OCM-Release` stops that location from inheriting
parent `add_header` directives. If the location relied on inherited headers,
include the same headers in the clinic location beside the managed include,
preserving their values and `always` flags. Reuse an existing headers snippet
if available. On Nginx 1.29.3 or later, a location-level
`add_header_inherit merge;` also works when merging yields the intended
headers exactly once. Preserve headers already defined in the location.
Keep the generated `upstream.conf` unchanged because the controller checks
its exact content. [Nginx headers module](https://nginx.org/en/docs/http/ngx_http_headers_module.html#add_header)

Apply any needed correction to the active site file in the installation
window before reloading. Run `sudo nginx -t` before each reload and verify
the expected security and cache headers on direct origin responses for
readiness and representative clinic routes. Check error responses for
headers configured with `always`. Verify that readiness returns exactly one
`X-OCM-Release` with the expected SHA. Check public HTTPS separately, since
Cloudflare can change the response headers.

### Fresh installation commands

```bash
bash <<'SETUP'
set -euo pipefail
umask 077
base=9286f103855d33a323ffb61ec09ec5bdb6f116dc
port=3003
live=/home/clinicadmin/ocm-clinic-releases/9286f10
origin=ocmtheclinic.barmm.gov.ph
release_root=/srv/ocm-clinic/releases
build_root=/var/lib/ocm-clinic-build
build_image=/var/lib/ocm-clinic-build.ext4
ops=/var/lib/ocm-clinic-deploy
libexec=/usr/local/libexec/ocm-clinic
unit=ocm-clinic-supervised@automatic.service
timer=ocm-clinic-automatic.timer
upstream=/etc/nginx/ocm-clinic/upstream.conf
sudo -v
test -f deploy/remote/ocm_clinic_automatic.py
test "$(id -u)" != 0
git cat-file -e "$base^{commit}" || git fetch origin "$base"
read -r -p 'Active Nginx site path in /etc/nginx/sites-enabled/: ' site </dev/tty
site=$(sudo readlink -e -- "$site")
case "$site" in /etc/nginx/*) ;; *) exit 1 ;; esac
read -r -p 'Root-private runtime JSON path: ' runtime_json </dev/tty
read -r -p 'Root-private cutover pgpass path: ' cutover_pass </dev/tty
read -r -p 'Expected PostgreSQL database name: ' database </dev/tty
read -r -p 'Expected PostgreSQL port [5432]: ' db_port </dev/tty
db_port=${db_port:-5432}
read -r -p 'Dedicated PostgreSQL backup role: ' backup_user </dev/tty
read -r -p 'Optional root-private GitHub token path: ' token </dev/tty
read -r -p 'Optional absolute origin CA PEM path: ' origin_ca </dev/tty
ca_opts=()
if [[ -n "$origin_ca" ]]; then
  ca_opts=(--cacert "$origin_ca")
fi

sudo test -f /var/lib/ocm-clinic-ops/operations.lock
sudo test ! -e "$ops/production.json"
sudo test ! -L "$ops/production.json"
sudo test ! -e /etc/ocm-clinic/auto-deploy.enabled
sudo test ! -L /etc/ocm-clinic/auto-deploy.enabled
pid=$(sudo ss -H -ltnp "sport = :$port" | sed -n 's/.*pid=\([0-9][0-9]*\).*/\1/p')
[[ "$pid" =~ ^[0-9]+$ ]]
test "$(sudo readlink -e "/proc/$pid/cwd")" = "$live"
legacy_node=$(sudo readlink -e "/proc/$pid/exe")
test "$(sudo -u clinicadmin -- "$legacy_node" --version)" = v24.21.0
test "$(sudo -u clinicadmin -- git -C "$live" rev-parse HEAD)" = "$base"
pg_dump --version | grep -E ' 18\.'
pg_restore --version | grep -E ' 18\.'

work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
git archive "$base" prisma/schema.prisma prisma/migrations >"$work/baseline.tar"
tar -xf "$work/baseline.tar" -C "$work"

if ! sudo test -x /opt/ocm-clinic/node/bin/node; then
  read -r -p 'Verified Node distribution directory containing bin/node and bin/npm: ' node_dist </dev/tty
  sudo install -d -m 0755 /opt/ocm-clinic/node
  sudo cp -a --no-preserve=ownership "$node_dist/." /opt/ocm-clinic/node/
fi
if ! sudo test -f /opt/ocm-clinic/pm2/node_modules/pm2/bin/pm2; then
  read -r -p 'Verified PM2 bundle directory containing node_modules/pm2: ' pm2_dist </dev/tty
  sudo install -d -m 0755 /opt/ocm-clinic/pm2
  sudo cp -a --no-preserve=ownership "$pm2_dist/." /opt/ocm-clinic/pm2/
fi
# Keep the approved binaries and remove group and other write access.
sudo chown -hR root:root /opt/ocm-clinic/{node,pm2}
sudo find /opt/ocm-clinic/{node,pm2} \( -type f -o -type d \) -exec chmod go-w -- {} +
test "$(sudo /opt/ocm-clinic/node/bin/node --version)" = v24.21.0
sudo test -x /opt/ocm-clinic/node/bin/npm
sudo test ! -L /home/clinicadmin/.pm2
sudo -u clinicadmin chmod 0700 /home/clinicadmin/.pm2

getent passwd ocm-clinic-build >/dev/null ||
  sudo useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin ocm-clinic-build
sudo install -d -o root -g root -m 0755 "$libexec" "$release_root" /etc/nginx/ocm-clinic
sudo chown root:root /srv/ocm-clinic
sudo chmod 0711 /srv/ocm-clinic
sudo -u clinicadmin test -x "$release_root"
sudo install -d -o root -g root -m 0700 /etc/ocm-clinic /etc/ocm-clinic/approvals \
  "$ops" "$ops/cutover-backups" "$ops/automatic-attempts"
sudo install -d -o root -g root -m 0711 "$build_root"
# The worker's filesystem is bounded independently of the serving filesystem.
if ! mountpoint -q "$build_root"; then
  sudo test ! -e "$build_image"
  sudo test ! -L "$build_image"
  test "$(df -Pk /var/lib | awk 'NR==2 { print $4 }')" -ge 13631488
  sudo install -m 0600 /dev/null "$build_image"
  sudo fallocate -l 6G "$build_image"
  sudo mkfs.ext4 -q -F -m 0 "$build_image"
  printf '%s %s ext4 loop,nodev,nosuid 0 0\n' "$build_image" "$build_root" |
    sudo tee -a /etc/fstab >/dev/null
  sudo systemctl daemon-reload
  sudo mount "$build_root"
fi
sudo chown root:root "$build_root"
sudo chmod 0711 "$build_root"

sudo install -m 0755 deploy/remote/ocm-clinic-cutover deploy/remote/build-release.sh "$libexec/"
sudo install -m 0644 deploy/remote/ocm_clinic_{authorize,automatic,deployment,host}.py "$libexec/"
sudo install -m 0644 deploy/remote/ocm-clinic-supervised@.service \
  deploy/remote/ocm-clinic-automatic.timer /etc/systemd/system/
sudo install -d -m 0755 "/etc/systemd/system/$unit.d"
printf '[Unit]\nRequiresMountsFor=%s\n[Service]\nTimeoutStartSec=40min\n' "$build_root" |
  sudo tee "/etc/systemd/system/$unit.d/automatic.conf" >/dev/null
sudo chmod 0644 "/etc/systemd/system/$unit.d/automatic.conf"
if [[ -n "$token" ]]; then
  if [[ "$token" != /etc/ocm-clinic/github-read-token ]]; then
    sudo install -m 0600 "$token" /etc/ocm-clinic/github-read-token
  fi
  printf '[Service]\nLoadCredential=github-read-token:/etc/ocm-clinic/github-read-token\n' |
    sudo tee "/etc/systemd/system/$unit.d/github.conf" >/dev/null
  sudo chmod 0644 "/etc/systemd/system/$unit.d/github.conf"
fi
if [[ "$runtime_json" != /etc/ocm-clinic/runtime.json ]]; then
  sudo install -m 0600 "$runtime_json" /etc/ocm-clinic/runtime.json
fi
if [[ "$cutover_pass" != /etc/ocm-clinic/cutover.pgpass ]]; then
  sudo install -m 0600 "$cutover_pass" /etc/ocm-clinic/cutover.pgpass
fi
sudo python3 - "$database" "$db_port" "$backup_user" "$legacy_node" "$origin_ca" <<'PY'
import json, os, sys
os.umask(0o077)
database, port, role, node, origin_ca = sys.argv[1:]
config = {'database': {'name': database, 'port': int(port), 'user': role},
          'retention_seconds': 86400, 'legacy_node': node}
if origin_ca:
    config['origin_ca'] = origin_ca
with open('/etc/ocm-clinic/deployment.json', 'x') as file:
    json.dump(config, file)
PY

sudo test ! -e "$release_root/$base"
sudo test ! -L "$release_root/$base"
sudo install -d -m 0755 "$release_root/$base"
sudo cp -R --no-preserve=ownership "$work/prisma" "$release_root/$base/"
sudo chmod -R a+rX,go-w "$release_root/$base/prisma"
digest=$(cd "$libexec" && sudo python3 -B -E -s -c \
  'from pathlib import Path; from ocm_clinic_authorize import tree_digest; import sys; print(tree_digest(Path(sys.argv[1]), sealed=True))' \
  "$release_root/$base")
printf '{"sha":"%s","port":%s,"digest":"%s","tag":"prod-baseline-2026-12-02","legacy":true}\n' \
  "$base" "$port" "$digest" | sudo install -m 0600 /dev/stdin /etc/ocm-clinic/bootstrap.json

# Save the active site and retire the old mutation authority.
archive=$(sudo mktemp -d /root/ocm-legacy.XXXXXXXX)
sudo cp -a -- "$site" "$archive/nginx-site"
sudo systemctl disable --now ocm-clinic-deploy.timer
for old_unit in ocm-clinic-deploy.service ocm-clinic-cutover@300{0..9}.service; do
  case "$(systemctl show "$old_unit" -p ActiveState --value)" in
    inactive|failed) ;;
    *) printf 'Legacy unit is busy: %s\n' "$old_unit" >&2; exit 1 ;;
  esac
done
for path in /usr/local/sbin/ocm-clinic-cutover /usr/local/libexec/ocm-clinic-authorize.py \
  /etc/systemd/system/ocm-clinic-cutover@.service /etc/systemd/system/ocm-clinic-cutover@.service.d \
  /etc/systemd/system/ocm-clinic-cutover@300{0..9}.service{,.d} \
  /etc/systemd/system/ocm-clinic-deploy.service /etc/systemd/system/ocm-clinic-deploy.service.d \
  /etc/systemd/system/ocm-clinic-deploy.timer \
  /etc/polkit-1/rules.d/49-ocm-clinic-cutover.rules; do
  if sudo test -e "$path" || sudo test -L "$path"; then
    sudo install -d -m 0700 "$archive$(dirname "$path")"
    sudo mv -- "$path" "$archive$path"
  fi
done

# Replace the single existing proxy_pass in the approved clinic location.
printf 'proxy_pass http://127.0.0.1:%s;\nproxy_hide_header X-OCM-Release;\nadd_header X-OCM-Release "%s" always;\n' \
  "$port" "$base" | sudo install -m 0644 /dev/stdin "$upstream"
(cd "$libexec" && sudo python3 -B -E -s -c \
  'from ocm_clinic_authorize import read_json; from ocm_clinic_host import ETC, Host; host=Host(); host.runtime(); host.verify_candidate(read_json(ETC / "bootstrap.json"))')
sudo python3 - "$site" "$upstream" "$port" <<'PY'
import pathlib, re, sys
site, include, port = sys.argv[1:]
path = pathlib.Path(site)
pattern = rf'(?m)^([ \t]*)proxy_pass http://127\.0\.0\.1:{port};[ \t]*$'
updated, replacements = re.subn(pattern, lambda match: f'{match[1]}include {include};', path.read_text())
if replacements != 1:
    raise SystemExit('Expected one clinic proxy_pass in the approved site')
path.write_text(updated)
PY
sudo systemctl daemon-reload
if ! {
  sudo systemd-analyze verify "$timer" "$unit" &&
  sudo nginx -t &&
  sudo systemctl reload nginx.service &&
  sudo systemctl start ocm-clinic-supervised@adopt.service
}; then
  sudo cp -a -- "$archive/nginx-site" "$site"
  sudo nginx -t && sudo systemctl reload nginx.service
  exit 1
fi
printf 'Legacy configuration archive: %s\n' "$archive"
sudo curl -q --fail --silent --show-error --noproxy '*' "${ca_opts[@]}" --resolve "$origin:443:127.0.0.1" \
  --dump-header - --output /dev/null "https://$origin/api/health/ready"
# Confirm the baseline SHA and effective security/cache headers before activation.
read -r -p 'Type ARM to enable automatic deployments: ' activation </dev/tty
test "$activation" = ARM
sudo systemctl enable --now "$timer"
systemctl list-timers --all "$timer"
SETUP
```

The controller uses the existing lock, and installation preserves its inode.
The baseline is adopted in place at port 3003. The old PM2 process and state
files are preserved for reversal. Check for local legacy unit overrides and
sudo/Polkit grants before activation. The backup timer keeps its existing
schedule and configuration.

### Synchronize the already-adopted production controller

Use this procedure for the adopted baseline
`2660443732441a373b66dea827747f38335ea3d5` at port 3004. Use a reviewed
checkout containing this fix. The repository commit used as the source for
the controller is independent of the running application SHA. Coordinate a
maintenance window with other operators and resolve any pending transaction
before copying files. Keep the automatic timer disabled and inactive through
verification. This update replaces only the host adapter and adds the CA
setting while preserving the other installed controller files and deployment
state. Run `git diff --exit-code HEAD -- deploy/remote` on the reviewed
checkout after the fix has been committed and transferred.

```bash
sudo bash -s -- "$PWD/deploy/remote/ocm_clinic_host.py" <<'SYNC'
set -euo pipefail
umask 077
timer=ocm-clinic-automatic.timer
libexec=/usr/local/libexec/ocm-clinic
config=/etc/ocm-clinic/deployment.json
host="$libexec/ocm_clinic_host.py"
pending=/var/lib/ocm-clinic-deploy/pending-deploy.json
test "$(systemctl is-enabled "$timer")" = disabled
test "$(systemctl show "$timer" -p ActiveState --value)" = inactive
exec 9</var/lib/ocm-clinic-ops/operations.lock
flock -n -x 9
test ! -e "$pending" && test ! -L "$pending" || exit 1
archive=$(mktemp -d /root/ocm-controller.XXXXXXXX)
cp -a -- "$host" "$config" "$archive/"
printf 'Controller and configuration backup %s\n' "$archive"
new_host=$(mktemp "$libexec/.ocm_clinic_host.XXXXXXXX")
new_config=$(mktemp /etc/ocm-clinic/.deployment.XXXXXXXX)
trap 'rm -f -- "$new_host" "$new_config"' EXIT
install -o root -g root -m 0644 -- "$1" "$new_host"
cd "$libexec"
/usr/bin/python3 -B -E -s - "$config" "$new_config" <<'PY'
import json
import sys
from pathlib import Path
from ocm_clinic_authorize import trusted

source, target = map(Path, sys.argv[1:])
ca = trusted(Path("/etc/ocm-clinic/origin-ca.pem"))
if not ca.is_file():
    raise SystemExit("Expected a regular origin CA PEM file")
values = json.loads(trusted(source, private=True).read_text())
values["origin_ca"] = str(ca)
target.write_text(json.dumps(values, indent=2) + "\n")
PY
mv -Tf -- "$new_host" "$host"
mv -Tf -- "$new_config" "$config"
cmp -- "$1" "$host"
/usr/bin/python3 -B -E -s - <<'PY'
from ocm_clinic_authorize import require
from ocm_clinic_host import Host

host = Host(automatic=True)
current = host.production()["current"]
require((current["sha"], current["port"]) ==
        ("2660443732441a373b66dea827747f38335ea3d5", 3004),
        "Unexpected production release or port")
host.runtime()
host.verify_live(current)
print("Verified the installed controller against the adopted production release")
PY
SYNC
```

If synchronization or validation fails, leave the timer disabled. With other
operators clear, restore both originals under the shared lock, using the
backup path printed above. Diagnose the failure before retrying.

```bash
sudo flock -n -x /var/lib/ocm-clinic-ops/operations.lock bash -s -- /root/ocm-controller.REPLACE_ME <<'RESTORE'
set -euo pipefail
cp -a -- "$1/ocm_clinic_host.py" /usr/local/libexec/ocm-clinic/ocm_clinic_host.py
cp -a -- "$1/deployment.json" /etc/ocm-clinic/deployment.json
RESTORE
```

After successful synchronization, review the Nginx headers as described above.
If the active site needs the correction, back up its resolved site file,
edit that file, and run `sudo nginx -t && sudo systemctl reload nginx.service`.
Check the direct origin and public endpoints before enabling the timer.

```bash
origin=ocmtheclinic.barmm.gov.ph
sudo curl -q --fail --silent --show-error --noproxy '*' \
  --cacert /etc/ocm-clinic/origin-ca.pem --resolve "$origin:443:127.0.0.1" \
  --dump-header - --output /dev/null "https://$origin/api/health/ready"
curl -q --fail --silent --show-error --noproxy '*' \
  --dump-header - --output /dev/null "https://$origin/api/health/ready"
sudo systemd-analyze verify ocm-clinic-automatic.timer ocm-clinic-supervised@automatic.service
```

Confirm the newest eligible GitHub Release is the SHA you intend the
controller to consider. The first tick can run immediately on an already
booted host. When authorized to activate, run the following.

```bash
sudo systemctl enable --now ocm-clinic-automatic.timer
systemctl list-timers --all ocm-clinic-automatic.timer
sudo journalctl -u ocm-clinic-supervised@automatic.service -n 40 --no-pager
```

### Roll out the registration and runtime-cache fix

For the running `9fb99ea09185223b9cd714b2a22d10611ef6be1c` release, use a
forward automatic release to replace the immutable artifact. Next.js
15.5.29 honors `experimental.isrFlushToDisk: false` for both its incremental
cache and image optimizer. Image optimization still runs, and cacheable
static responses retain their normal HTTP cache headers. Next can regenerate
responses and images after a process restart or cache miss, with no shared
writable cache across releases. Leave the current sealed tree intact.
The installed controller and its artifact verification require no update.

Before the cutover, ask staff to finish their open registrations and use the
[official clinic origin](https://ocmtheclinic.barmm.gov.ph). For an uncertain
submission from an old form, check Patient Records before entering the
patient again. Forms already open from the old release still use the old
Server Action. Fixed releases keep the new form's request contract stable
across deployments. When a response is lost, retrying the same open form
checks the same registration and returns the existing record if it was saved.
Opening a new form creates a new registration identity, so check the records
first. A rollback to a pre-fix release leaves the fixed form open with an
unconfirmed-save message if the endpoint is unavailable.

After authorized merge to `main`, run these release commands from a checkout
using an authorized release maintainer account. Set the exact reviewed fix
SHA and a new, unused protected tag.

```bash
set -euo pipefail
repo=rajmahal18/RVerse-Clinic
sha=REPLACE_WITH_FULL_FIX_SHA
tag=prod-REPLACE_WITH_APPROVED_TAG
git fetch origin main
test "$(git rev-parse origin/main)" = "$sha"
run=$(gh run list --repo "$repo" --workflow ci.yml --event push --branch main \
  --commit "$sha" --limit 1 --json databaseId --jq '.[0].databaseId')
test -n "$run"
gh run watch "$run" --repo "$repo" --exit-status
test "$(gh run view "$run" --repo "$repo" --json jobs \
  --jq '[.jobs[] | select(.name == "Validate" and .conclusion == "success")] | length')" = 1
git tag -a "$tag" "$sha" -m "OCM Clinic registration and runtime cache fix"
git push origin "refs/tags/$tag"
gh release create "$tag" --repo "$repo" --verify-tag \
  --title "$tag" --notes "Registration cutover recovery and read-only runtime cache fix."
```

On production, let the existing timer pick up the publication and check the
new SHA, readiness, and build cache path. Use the image optimizer request as
a read-only smoke test. The application log since this cutover should be
free of `.next/cache` permission errors.

```bash
origin=ocmtheclinic.barmm.gov.ph
sha=REPLACE_WITH_FULL_FIX_SHA
sudo journalctl -u ocm-clinic-supervised@automatic.service -n 60 --no-pager
sudo test ! -e /var/lib/ocm-clinic-deploy/pending-deploy.json
test "$(sudo python3 -c 'import json; print(json.load(open("/var/lib/ocm-clinic-deploy/production.json"))["current"]["sha"])')" = "$sha"
sudo curl -qfsS --noproxy '*' --cacert /etc/ocm-clinic/origin-ca.pem \
  --resolve "$origin:443:127.0.0.1" -D - -o /dev/null "https://$origin/api/health/ready"
curl -qfsS -D - -o /dev/null "https://$origin/api/health/ready"
sudo curl -qfsS --noproxy '*' --cacert /etc/ocm-clinic/origin-ca.pem \
  --resolve "$origin:443:127.0.0.1" -o /dev/null \
  "https://$origin/_next/image?url=%2Ficons%2Focmlogo.png&w=64&q=75"
sudo test ! -e "/srv/ocm-clinic/releases/$sha/.next/cache"
```

For a local reproduction, prepare a disposable loopback PostgreSQL database
named `ocm_registration_test` and apply migrations to it. Set
`OCM_REGRESSION_DATABASE_URL` to its URL and `CHROME_PATH` to the Chrome
binary if needed. Use independently built, unstarted Next production
directories for both arguments. The test creates synthetic database rows.

```bash
node scripts/check-registration-cutover.cjs legacy /path/to/previous-build /path/to/current-build
node scripts/check-registration-cutover.cjs fixed /path/to/fixed-build-a /path/to/fixed-build-b
```

### Optional origin hardening for raw IP access

Share and bookmark the official domain. Raw IP access uses a different
cookie host and cannot reuse the official domain session. The origin
certificate must validate for the URL hostname before an HTTPS redirect can
be sent. The production app's CSRF same-origin fallback checks the request
host and HTTPS scheme, while Next.js Server Actions also compare Origin with
Host or X-Forwarded-Host. Keep the forwarded host set by Nginx consistent with
the canonical host. Keep the runtime `APP_BASE_URL` on the official domain
for generated URLs.

If reviewing a separate Nginx change, replace the applicable catch-all
listener only after inventorying the existing default virtual hosts, listen
addresses, other sites and health checks with `sudo nginx -T`. Example for
an IPv4 wildcard HTTPS listener using a dedicated default virtual host
[Nginx TLS handshake rejection](https://nginx.org/en/docs/http/ngx_http_ssl_module.html#ssl_reject_handshake).

```nginx
server {
    listen 443 ssl default_server;
    server_name _;
    ssl_reject_handshake on;
}
```

Use the actual production listen addresses, including IPv6 if applicable.
Keep the canonical clinic virtual host on those listeners. In an approved
change window, back up the active site file, run
`sudo nginx -t && sudo systemctl reload nginx.service`, and verify the
canonical public and loopback HTTPS checks above and the official login.
Use `openssl s_client -connect ORIGIN_IP:443 -noservername -brief </dev/null`
to confirm that the raw IP handshake is rejected. If the canonical checks
fail, restore the reviewed site backup and test and reload again.

### One end-to-end acceptance check

Use a staging baseline with the same Prisma schema and migrations as the
candidate. Publish one new schema-compatible staging Release after CI passes. On the
first successful tick, check the approved full SHA in the HTTPS header and
production JSON, confirm no pending journal, and verify that a backup bundle
exists for that SHA. The following tick should report `Already deployed`.
Use staging's hostname in the curl command when rehearsing. If the host uses
`origin_ca`, run the direct origin curl with `sudo` and pass the configured
PEM path via `--cacert`.

```sh
sudo journalctl -u ocm-clinic-supervised@automatic.service -n 40 --no-pager
sudo python3 -c 'import json; print(json.load(open("/var/lib/ocm-clinic-deploy/production.json"))["current"]["sha"])'
sudo test ! -e /var/lib/ocm-clinic-deploy/pending-deploy.json
sudo ls -d /var/lib/ocm-clinic-deploy/cutover-backups/FULL_APPROVED_SHA-*
curl --fail --silent --show-error --noproxy '*' \
  --resolve ocmtheclinic.barmm.gov.ph:443:127.0.0.1 \
  --dump-header - --output /dev/null https://ocmtheclinic.barmm.gov.ph/api/health/ready
```

When an attempted SHA fails, later ticks skip it. To retry from home, correct
the issue if needed, get a new commit through CI and publish a new protected
tag. Schema and migration changes use the supervised maintenance procedure.
After a manual schema change, reconcile the controller's serving baseline
before restarting its timer. For a manual rollback, stop the timer and allow
the active deployment to finish first. Automatic recovery handles the
controller's own journal before polling for another release.

## Original supervised staging reference

The seven review-archive scripts informed this replacement. The application,
existing Phase 2C backup timer, and live deployment files have not been altered.
The supplied November 23 baseline was v1.0 at
`2651f230de11c86fa5b46335f18a53a7ca8e9057` and loopback port 3002. Recheck
those facts before making any integration decision. The eight redacted live
files were reviewed as evidence of the legacy configuration. They are not
installation inputs. Effective runtime state still requires verification.

## Architecture and authority

- **Monitor:** a DynamicUser systemd timer reads public GitHub release metadata.
  It does not build, stage, write state, or invoke systemctl. No auto-enable
  marker is used by the replacement. Keep the old marker absent and retire the
  old executable path before adopting the reference.
- **Build:** an isolated, unprivileged `ocm-clinic-build` account or VM builds
  an exact SHA from the lockfile with synthetic values. Its npm lifecycle
  scripts receive no production credentials, PM2 access, database access, or
  sudo. The reference uses an operator-sealed tree rather than a GitHub build
  attestation. A protected CI-built artifact could replace the builder later.
- **Authorize:** an operator verifies the source-to-build provenance and
  proposes the exact tag, tag-object SHA, source SHA, GitHub release ID, CI
  workflow ID, push run ID and attempt, and full runtime tree SHA-256. A
  second authorized reviewer installs the approval under a root-owned path.
  The cutover checks official GitHub metadata, including the pinned successful
  `Validate` job on a `main` push from the expected repository. A moved tag,
  superseded run attempt, or changed manifest requires a new review. The
  runtime verifies the sealed content itself, including modes and symlinks.
- **Promote:** an authorized operator starts a root-owned SHA-named systemd
  instance. The SHA is only a lookup key. Authorization comes from the
  root-owned manifest, sealed artifact, active state and journal. A worker may
  submit the requested SHA and evidence through the operator's normal review
  channel. Do not grant workers permission to start cutover/recovery instances.
  Root or broad sudo users and privileged GitHub administrators remain capable
  of bypassing controls. Audit their access and protect main, tags and releases.
- **Recover:** the root helper holds the stable
  `/var/lib/ocm-clinic-ops/operations.lock` shared with scheduled backup and
  every approved manual deploy. It records candidate intent before starting
  PM2. It atomically writes and synchronizes the journal before replacing
  the Nginx include, then synchronizes the new production state after HTTPS
  verification. A restart requires operator-run recovery under the same lock.
  A previously committed healthy release is retained. An uncommitted
  cutover restores the pinned prior upstream and verifies HTTPS identity before
  deleting any candidate. A failed restore leaves both processes and the
  journal for a subsequent recovery attempt. Signal handling is best effort.
- **Check serving identity:** compare the managed include, candidate PM2
  identity and cwd, the PID that owns the exclusive loopback listener, and
  HTTPS readiness with a release header injected by Nginx in the same proxy
  location. The HTTPS probe connects to local Nginx with production SNI and
  hostname validation. A skipped/no-op reload or a generic 200 does not pass.
- **Backup and compatibility:** compare both Prisma schema and migration tree
  and run the pinned Prisma CLI's read-only migration-status command using
  protected runtime configuration. Validate the expected database name with
  the separate backup role just before a capped custom-format dump. Read the
  archive offline, hash it and publish a protected bundle before switching.
  No migration, seed, import, reset or restore is performed by this helper.
  Separate encrypted off-host backups and successful restore drills remain
  release prerequisites. Local cutover bundles are preserved for IT review
  and need an approved archival/cleanup schedule.

## Required server-side inventory

| Path | Responsibility |
| --- | --- |
| `/usr/local/libexec/ocm-clinic/ocm-clinic-cutover` and `ocm_clinic_{authorize,deployment,host}.py` in the same directory | Root-owned helper, authorizer, transaction, and Ubuntu adapter |
| `/usr/local/libexec/ocm-clinic/ocm-clinic-monitor` | Root-installed read-only monitor |
| `/etc/systemd/system/ocm-clinic-supervised@.service`, `ocm-clinic-release-monitor.service`, `ocm-clinic-release-monitor.timer` | Root-owned supervised instance, monitor and timer |
| `/etc/ocm-clinic/deployment.json`, `runtime.json`, `cutover.pgpass`, `bootstrap.json`, `approvals/<SHA>.json` | Root-owned configuration and protected runtime secrets, legacy adoption pin and per-SHA human approval |
| `/srv/ocm-clinic/releases/<SHA>` | Full-SHA sealed runtime tree. Root owns all files and all ancestors. Runtime account has read/execute access only |
| `/opt/ocm-clinic/node/bin/node` and `/opt/ocm-clinic/pm2/node_modules/pm2/bin/pm2` | IT-verified Node 24.21.0 and PM2 7.0.4 client, with root-owned dependency trees and ancestors. Use trusted distribution media; do not run npm lifecycle scripts as root |
| `/var/lib/ocm-clinic-deploy/{production.json,pending-deploy.json,cutover-backups/}` | Private root state, journal and verified pre-cutover backup bundles |
| `/var/lib/ocm-clinic-ops/operations.lock` | Stable root-owned inode used by backup and deployment. Preserve existing shared-group access and never replace the inode |
| `/etc/nginx/ocm-clinic/upstream.conf` and the corresponding site include | Root-owned mapping of loopback port and release SHA |
| Existing Polkit and sudo rules | Audit existing grants and remove any compatibility grant that permits a worker to start cutover or recovery. No new Polkit allow rule is required by this design |

Retain rollback candidates. The current and previous releases stay available.
An older release becomes eligible for explicit `prune` after the configured
grace period, initially 24 hours. Cleanup touches only root-tracked managed
trees and refuses to stop a routed process. Reserve capacity for concurrent
candidate/rollback processes and their artifacts, backups and logs.

## Exact staging installation sequence

**State-changing, isolated Ubuntu staging only.** Review the real integration
files before installing anything on OCM. Use a staging configuration and
staging data. The reference uses fixed OCM paths, hostname, runtime user and
Node path. For a staging rehearsal, use an isolated VM and a reviewed local
copy of the adapter with staging hostname/paths and matching trusted TLS.
Do not point staging at live OCM services.

### 1. Quarantine the legacy mutation path

| Existing file | Disposition |
| --- | --- |
| `/usr/local/sbin/ocm-clinic-cutover` | Quarantine. It edits the old site's proxy configuration by port and has no durable journal. |
| `/usr/local/libexec/ocm-clinic-authorize.py` | Quarantine with the old helper. It treats a detached user-owned Git checkout and a broad CI match as authority. |
| `/etc/systemd/system/ocm-clinic-cutover@.service` and `ocm-clinic-cutover@.service.d/timeout.conf` | Quarantine both. The old template expects a port and skips when the auto marker is absent. The new template uses a distinct name and a full SHA or fixed operator action. |
| `/etc/systemd/system/ocm-clinic-deploy.service` and `ocm-clinic-deploy.service.d/override.conf` | Quarantine both. The base calls the old dry-run script, but the override clears its `ExecStart` and invokes `auto-run.sh`. Only the reviewed base is eligible for monitoring rollback. |
| `/etc/systemd/system/ocm-clinic-deploy.timer` | Disable and quarantine. Install the independently named read-only timer. |
| `/etc/polkit-1/rules.d/49-ocm-clinic-cutover.rules` | Revoke and quarantine. Its passwordless start grant applies to the ten old port instances. Do not carry it over to SHA instances or grant a worker a general systemd start permission. |

First verify the marker is absent, confirm there is no in-flight legacy
service or manual deployment, and coordinate with the backup operator. The
legacy scripts used separate locks, so possession of the new lock alone does
not prove they are idle. Record the old timer's enablement and keep the
original release and process available. Run the following only in the
isolated staging migration, after reviewing the effective units and stopping
any separately scheduled legacy entry points. The archive below stays
root-private on the host.

```sh
sudo bash -euo pipefail <<'SH'
umask 077
test ! -e /etc/ocm-clinic/auto-deploy.enabled
test ! -L /etc/ocm-clinic/auto-deploy.enabled
systemctl disable --now ocm-clinic-deploy.timer
for unit in ocm-clinic-deploy.service ocm-clinic-cutover@300{0..9}.service; do
  case "$(systemctl show "$unit" -p ActiveState --value)" in
    inactive|failed) ;;
    *) printf 'Wait for legacy unit to become idle: %s\n' "$unit" >&2; exit 1 ;;
  esac
done
archive="$(mktemp -d /root/ocm-legacy.XXXXXXXX)"
for file in /usr/local/sbin/ocm-clinic-cutover /usr/local/libexec/ocm-clinic-authorize.py \
  /etc/systemd/system/ocm-clinic-cutover@.service /etc/systemd/system/ocm-clinic-cutover@.service.d \
  /etc/systemd/system/ocm-clinic-deploy.service /etc/systemd/system/ocm-clinic-deploy.service.d \
  /etc/systemd/system/ocm-clinic-deploy.timer /etc/polkit-1/rules.d/49-ocm-clinic-cutover.rules; do
  if test -e "$file" || test -L "$file"; then
    install -d -m 0700 "$archive$(dirname "$file")"
    mv -- "$file" "$archive$file"
  fi
done
systemctl daemon-reload
printf 'Legacy quarantine: %s\n' "$archive"
SH
```

Check for additional local overrides, drop-ins, stale loaded instances, other
Polkit/sudo grants, and timers or cron entries referencing worker scripts.
Disable any such legacy paths through the reviewed staging change. Confirm
Polkit observed the removal with a read-only authorization check. Never use
an attempted live cutover as a permissions test.

### 2. Install the distinct reference units and files

From a reviewed checkout on that host, install the reference files as root.

```sh
cd /path/to/reviewed-checkout
sudo install -d -o root -g root -m 0755 /usr/local/libexec/ocm-clinic
sudo install -o root -g root -m 0755 deploy/remote/ocm-clinic-cutover \
  deploy/remote/ocm-clinic-monitor /usr/local/libexec/ocm-clinic/
sudo install -o root -g root -m 0644 deploy/remote/ocm_clinic_*.py \
  /usr/local/libexec/ocm-clinic/
sudo install -d -o root -g root -m 0755 /srv/ocm-clinic/releases /etc/nginx/ocm-clinic
sudo install -d -o root -g root -m 0700 /etc/ocm-clinic \
  /etc/ocm-clinic/approvals /var/lib/ocm-clinic-deploy /var/lib/ocm-clinic-deploy/cutover-backups
sudo install -o root -g root -m 0600 deploy/remote/deployment.example.json /etc/ocm-clinic/deployment.json
sudo install -o root -g root -m 0644 deploy/remote/ocm-clinic-supervised@.service \
  deploy/remote/ocm-clinic-release-monitor.service deploy/remote/ocm-clinic-release-monitor.timer /etc/systemd/system/
```

Run the example configuration install only for a fresh staging setup. On an
existing setup, preserve reviewed configuration and file modes. Provision the
shared lock once per the [PM2 recovery runbook](ocm-pm2-recovery.md). Populate
`deployment.json` with the expected direct loopback PostgreSQL database, port,
and backup role. The current adapter accepts `127.0.0.1` and the same expected
database and port in both runtime URLs. A pooler, socket, different hostname or
different Prisma URL options require a reviewed adapter change. IT must create
these files using protected editing or its secret manager, with ownership
`root:root` and mode 0600.
Install the approved Node binary and PM2 client tree at the inventory paths
before starting any unit. Verify the binary and client against the approved
versions and check that the candidate's listener uses that Node executable.
The old PM2 daemon and its effective user are separate integration checks.
An account that owns the live runtime or has broad sudo can interfere with
the application independently of the deployment worker's restrictions.

- `runtime.json` contains string values for `DATABASE_URL`, `DIRECT_URL`,
  `AUTH_SECRET`, `APP_BASE_URL`, `AUTH_COOKIE_SECURE`, and `TRUST_PROXY_HEADERS`.
  Retain the approved session secret. Set the reviewed HTTPS origin and secure
  cookie policy. The candidate receives them only at runtime. Prisma status
  uses the same protected connection configuration. Never include this file
  in Git, an artifact, or an audit bundle.
- `cutover.pgpass` contains the expected host, port, database and dedicated
  backup role credential. Confirm the role can read the complete database,
  including any row-level-security cases, and verify tool/server compatibility.
- `bootstrap.json` contains `{"sha":"FULL_CURRENT_SHA","port":3002,"digest":"SEALED_TREE_SHA256","tag":"prod-2026-11-23-v1.0-ui","legacy":false}`.
  Set the actual managed listener port after the adoption rehearsal. This
  configuration expects the full-SHA PM2 process name.
- Each root-approved manifest has exactly these keys. Replace every placeholder
  with independently reviewed evidence before local installation as mode 0600
  under `/etc/ocm-clinic/approvals/<SHA>.json`.

```json
{
  "tag": "prod-vX.Y",
  "tag_object": "FULL_GITHUB_TAG_OBJECT_SHA",
  "sha": "FULL_COMMIT_SHA",
  "release_id": 1,
  "workflow_id": 1,
  "run_id": 1,
  "attempt": 1,
  "digest": "SEALED_TREE_SHA256"
}
```

### 3. Stage and seal the runtime artifact

On the isolated builder, execute
`bash deploy/remote/build-release.sh FULL_SHA /approved/builds/NEW_DIRECTORY`
as `ocm-clinic-build`. Validate dependencies and provenance using the reviewed
SHA and GitHub run. Export the build as one reviewed runtime tree including
`.next`, `public`, Prisma schema and migrations, `node_modules`, package
manifests, and required Next configuration and imported runtime files. Remove
`.git`, local environment files, build caches, database dumps and logs from the
export. Reject any unexpected data before transferring. Use an IT-controlled
transfer to an isolated review location. Never extract an unreviewed archive
as root. Verify ownership, effective ACLs, internal symlink targets, disk
capacity, and compatibility with the target Node and OS. Root seals the
reviewed tree with no group/other write, preserving executable modes. Any
runtime write paths, including image optimization/cache paths if needed,
must be demonstrated on staging and approved separately from the sealed tree.

Compute the digest independently on the reviewed snapshot and verify it again
on the installed root-owned tree. Use the reviewed Python module below.
Do not assign a production approval simply by hashing whatever files a worker
provides.

```sh
cd /usr/local/libexec/ocm-clinic
sudo python3 -B -E -s -c 'from pathlib import Path; from ocm_clinic_authorize import tree_digest; import sys; print(tree_digest(Path(sys.argv[1]), sealed=True))' \
  /srv/ocm-clinic/releases/FULL_SHA
```

### 4. Migrate the legacy state and verify the integration

Under a separate supervised maintenance change, inventory the existing
production SHA, PM2 app/cwd/listener and real Nginx upstream. Save protected
copies of the old `production.sha` and `production.port`, Nginx site
configuration and service definitions. Preserve the actual old app and
release for reversal. The reference cannot adopt the current user-writable
checkout as trusted content. First seal a reviewed copy of the existing
production SHA at its managed full-SHA path. Start and validate that same
version at a free loopback port under `rverse-clinic-<FULL_SHA>` with the
managed Node executable. This distinct name lets the original short-name
process stay available for rollback. Never overwrite a live PM2 name. This
step must be rehearsed against the actual PM2 layout.

Install the managed include with the format below as root mode 0644. Include
it in the live site's actual proxy location used by `/api/health/ready` and
application traffic, replacing that location's old `proxy_pass`. Review
existing headers, inheritance, cache behavior, origin forwarding and TLS.
Disable proxy caching for readiness and confirm the managed include did not
change inherited security headers on application routes. Verify that the
release header observed through HTTPS comes from the current Nginx worker
configuration, including after a graceful reload.
Keep the initial root include pointed at the independently validated managed
copy of the active SHA. The format is checked exactly by the helper.

```nginx
proxy_pass http://127.0.0.1:3002;
proxy_hide_header X-OCM-Release;
add_header X-OCM-Release "REPLACE_WITH_FULL_CURRENT_SHA" always;
```

Verify local Nginx and TLS routing and test effective unit definitions before
activating the state. This is a **staging** sequence, with the root bootstrap
file and a live staging listener already verified.

```sh
sudo systemd-analyze verify /etc/systemd/system/ocm-clinic-supervised@.service \
  /etc/systemd/system/ocm-clinic-release-monitor.service /etc/systemd/system/ocm-clinic-release-monitor.timer
sudo nginx -t
sudo systemctl daemon-reload
sudo systemctl show ocm-clinic-supervised@adopt.service ocm-clinic-release-monitor.service \
  -p FragmentPath -p DropInPaths -p ExecStart -p Conditions -p TimeoutStartUSec
sudo systemctl start ocm-clinic-release-monitor.service
sudo systemctl start ocm-clinic-supervised@adopt.service
```

Adoption initializes `production.json` only when the sealed artifact, PM2
listener, configured upstream and HTTPS release header all agree. The helper
never rewrites the legacy state files. For any supervised success, verify the
effective unit ran, validate the loaded HTTPS identity, and confirm the
root-owned transaction state. After staging sign-off, enabling only
`ocm-clinic-release-monitor.timer` schedules metadata reads. It cannot start
the supervised unit.

### 5. Roll back to the previous monitoring setup

1. Stop the new metadata timer and wait for any supervised operation to finish.
   If a journal exists, recover under the new controller first. Keep both
   processes available until routing is verified. If any release has been
   promoted, approve and perform the application rollback separately, or keep
   the current release and reconcile the old monitor's read-only state inputs.
2. If undoing adoption, verify the preserved original process, restore the
   approved Nginx site under supervision, and confirm served identity and
   HTTPS. Archive the root JSON state for incident review. Restore only the
   old monitoring service and timer after verifying their source. Leave the
   old override, root helpers, port cutover template and Polkit grant
   quarantined. Keep the marker absent.
3. Verify the restored service runs the original `deploy.sh` without
   arguments, review the effective configuration for unexpected overrides,
   and start the previous timer only if its prior state was enabled. The
   old checker reads `production.sha`. Use the verified serving SHA as the
   baseline and keep legacy state separate from the new JSON journal.

```sh
sudo systemctl disable --now ocm-clinic-release-monitor.timer
# After recovery/routing checks above, set the path printed at quarantine.
archive=/root/ocm-legacy.REPLACE_ME
sudo install -o root -g root -m 0644 "$archive/etc/systemd/system/ocm-clinic-deploy.service" \
  /etc/systemd/system/ocm-clinic-deploy.service
sudo install -o root -g root -m 0644 "$archive/etc/systemd/system/ocm-clinic-deploy.timer" \
  /etc/systemd/system/ocm-clinic-deploy.timer
sudo systemctl daemon-reload
sudo systemctl show ocm-clinic-deploy.service -p FragmentPath -p DropInPaths -p ExecStart
# Confirm ExecStart is the reviewed deploy.sh with no arguments first.
sudo systemctl start ocm-clinic-deploy.service
# Only if previously enabled and the one-shot dry run was verified:
sudo systemctl enable --now ocm-clinic-deploy.timer
```

### Operator commands after staging sign-off

A metadata-only dry run needs no root state or database. It reaches the public
GitHub API without credentials.

For authenticated supervised checks, use a short-lived fine-grained GitHub
token scoped to `rajmahal18/RVerse-Clinic` with **Contents: read** and
**Actions: read**. Store it outside the checkout as a root-owned mode-0600
file. In a staging systemd drop-in, set
`LoadCredential=github-read-token:/protected/path/to/github-read-token`
under `[Service]`, then reload the staging units. The controller reads the
credential from systemd's credential directory and sends it only on live
GitHub API GETs. It does not forward the Authorization header on redirects.
Keep the token out of environment variables, shell arguments, and logs.
Without the drop-in, the existing public read path still applies.

```sh
python3 -B deploy/remote/ocm-clinic-monitor
python3 -B deploy/remote/check_deployment.py -v
```

The following commands are **production-impacting on a production host**.
Run only under separate approval, using console access and a tested
off-host restore. The existing manual deployment path and production timer
should remain untouched until integration review. The automatic timer is
   installed separately in the unattended procedure above.

```sh
sudo systemctl start "ocm-clinic-supervised@FULL_APPROVED_SHA.service"
sudo journalctl -u "ocm-clinic-supervised@FULL_APPROVED_SHA.service" --no-pager
# For an interrupted transaction, after checking host health:
sudo systemctl start ocm-clinic-supervised@recover.service
# To restore the retained compatible release after a completed deployment:
sudo systemctl start ocm-clinic-supervised@rollback.service
# After retention expiry and operator review:
sudo systemctl start ocm-clinic-supervised@prune.service
```

If recovery fails, leave the journal and both processes intact. Investigate
configured and loaded Nginx routes, process bindings, protected state, and
backup evidence. A database reversal is a separate incident procedure.
Validate login, existing sessions, old tabs, static assets and clinician
workflows using approved synthetic testing. Keep patient data out of reports.
Rehearse PM2 boot recovery only under a separate maintenance window.
Assign an IT operator to monitor failed cutover units, unfinished transactions,
and missed backup evidence. An interrupted transaction blocks a new cutover
until the operator runs recovery. The release metadata timer never retries a
cutover or performs recovery.

## Local and pre-activation verification

| Integration | Reconciliation and remaining staging gate |
| --- | --- |
| GitHub | Release `prod-2026-11-23-v1.0-ui` resolves to `2651f230de11c86fa5b46335f18a53a7ca8e9057`. The exact `main` push run `45111370445`, attempt 1, passed `Validate` in workflow `427295952`. This verifies the metadata shape used by the authorizer. The sealed artifact digest and root approval are separate inputs. |
| PM2 | The archived workflow used clinicadmin's NVM environment and a short-name app in a home-directory checkout. Provision the managed runtime and full-SHA process alongside the old app. Prove daemon ownership, cwd and executable identity, private dump permissions, and maintenance-window resurrection on staging. |
| Nginx | The old helper edits the sites-enabled target in place. The new namespaced unit writes a dedicated include and checks loaded HTTPS identity. Verify the real include location, security headers, TLS, cache bypass and graceful reload on staging. |
| PostgreSQL | Prisma 5 and custom archives remain supported by the design. Confirm both runtime URLs and the backup role address the same expected loopback DB, verify actual server/tool versions and role coverage, check applied migration status, and restore an encrypted off-host copy in isolation. |

The suite uses temp directories and mocks for GitHub, PM2, listeners, Nginx
configured/loaded state, readiness, the backup and the service no-op case.
It executes an abrupt child-process exit at ten journal boundaries. The
POSIX variant uses SIGKILL. The Windows variant exits without cleanup and
mocks directory fsync because Windows cannot open directories through the
same API. SIGTERM handling is modeled with the controller's interruption
exception. The suite also checks an atomic write failure, rollback failure
and retry, and a retained release rollback.

Before OCM activation, reconcile the **actual** root helper, authorizer,
systemd services/timer, Polkit and sudo rules, Nginx proxy and TLS includes,
PM2 executable, PM2 saved mode and controlled boot behavior, PostgreSQL host
and role, existing backup lock ownership, installation filesystem/ACLs,
and free-space budget. Rehearse the real unit operations and real signals
against isolated processes. Confirm off-host restore and authenticated
workflow validation separately. Until then, leave the existing monitor in
monitoring mode and the automatic deployment marker absent.

### One read-only batch for remaining runtime evidence

An authorized IT operator can run this batch once. Replace the site path and
runtime account if they differ. Share the redacted output only. It reads no
process environment, PM2 dump, secrets, or database records. Use the approved
credential inventory separately to report whether both application URLs and
the backup role point to the same expected loopback database and port.

```sh
systemctl show ocm-clinic-deploy.service ocm-clinic-deploy.timer \
  ocm-clinic-cutover@3002.service pm2-clinicadmin.service nginx.service \
  -p Id -p FragmentPath -p DropInPaths -p ActiveState -p UnitFileState \
  -p ConditionResult -p TimeoutStartUSec -p Triggers
systemctl list-timers --all 'ocm-clinic*' --no-pager
systemctl list-jobs --no-pager
sudo systemctl cat ocm-clinic-deploy.service ocm-clinic-cutover@3002.service |
  awk '/^# \/|^ConditionPathExists=|^TimeoutStartSec=|^NoNewPrivileges=/ {print}
       /^ExecStart=/ {
         if ($0 ~ /\/auto-run\.sh$|\/deploy\.sh$|\/ocm-clinic-cutover %i$/) print;
         else if ($0 != "ExecStart=") print "ExecStart: unrecognized, review locally"
       }'
sudo ss -H -ltnp '( sport >= :3000 and sport <= :3009 )'
# Substitute the actual listener PID identified above.
pid=REPLACE_WITH_LISTENER_PID
if test -d "/proc/$pid"; then
  sudo readlink -f "/proc/$pid/cwd" "/proc/$pid/exe"
fi
sudo stat -c '%F %a %U:%G %n' /home/clinicadmin/.pm2 \
  /home/clinicadmin/.pm2/rpc.sock /home/clinicadmin/.pm2/dump.pm2 \
  /var/lib/ocm-clinic-ops /var/lib/ocm-clinic-ops/operations.lock
site=/etc/nginx/sites-enabled/REPLACE_WITH_CLINIC_SITE
sudo readlink -f "$site"
sudo awk '/^[[:space:]]*proxy_pass http:\/\/127\.0\.0\.1:300[0-9];/ {print}' "$site"
nginx -v
pg_dump --version
pg_restore --version
df -h / /home/clinicadmin
sudo -u clinicadmin sh -c '
  for unit in ocm-clinic-cutover@3002.service \
    ocm-clinic-supervised@2651f230de11c86fa5b46335f18a53a7ca8e9057.service; do
    pkcheck --action-id org.freedesktop.systemd1.manage-units --process "$$" \
      --detail verb start --detail unit "$unit" >/dev/null 2>&1
    printf "Polkit noninteractive start check for %s: %s\n" "$unit" "$?"
  done
'
```

Also report whether another sudo or Polkit grant can start either template,
whether the clinic readiness location inherits cache and security headers,
the latest independently verified off-host restore, and the approved staging
Node/PM2 executable locations. The old config has no release-identity
header. A live HTTPS 200 from that configuration cannot prove the loaded SHA.

**Decision:** GO for an isolated, supervised Ubuntu staging installation and
fault rehearsal once separate staging credentials and TLS are available.
NO-GO for installing on OCM or enabling unattended cutover. Staging acceptance
requires effective-unit review, noninteractive worker denial tests, real
systemd restart and signal recovery, listener and loaded-Nginx verification,
and a proven PostgreSQL backup/restore path.
