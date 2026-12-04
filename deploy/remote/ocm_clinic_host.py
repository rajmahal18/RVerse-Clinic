"""Ubuntu adapter for the supervised, root-owned deployment transaction."""
import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
import time
from pathlib import Path
from urllib.parse import parse_qsl, unquote, urlsplit
from uuid import uuid4

from ocm_clinic_automatic import ARCHIVE_LIMIT, UNBUILT, extract_build
from ocm_clinic_authorize import (
    Blocked, manifest, read_json, require, state, sync_dir, tree_digest,
    trusted, verify_forward, verify_github, write_json,
)

STATE = Path("/var/lib/ocm-clinic-deploy")
RELEASES = Path("/srv/ocm-clinic/releases")
ETC = Path("/etc/ocm-clinic")
LOCK = Path("/var/lib/ocm-clinic-ops/operations.lock")
UPSTREAM = Path("/etc/nginx/ocm-clinic/upstream.conf")
RUNTIME = ETC / "runtime.json"
BUILD_ROOT = Path("/var/lib/ocm-clinic-build")
BUILD_SCRIPT = Path("/usr/local/libexec/ocm-clinic/build-release.sh")
HOSTNAME = "ocmtheclinic.barmm.gov.ph"
PM2_HOME = "/home/clinicadmin/.pm2"
NODE_HOME = "/opt/ocm-clinic/node/bin"
NODE = NODE_HOME + "/node"
PM2 = "/opt/ocm-clinic/pm2/node_modules/pm2/bin/pm2"
SAFE_ENV = {"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LANG": "C"}
RUNTIME_KEYS = {"DATABASE_URL", "DIRECT_URL", "AUTH_SECRET", "AUTH_COOKIE_SECURE", "APP_BASE_URL",
                "TRUST_PROXY_HEADERS"}


def command(args, label, *, env=None, timeout=30, stdout=subprocess.PIPE):
    try:
        result = subprocess.run(args, env=SAFE_ENV if env is None else env,
                                stdin=subprocess.DEVNULL, stdout=stdout,
                                stderr=subprocess.DEVNULL, timeout=timeout, check=False)
    except (OSError, subprocess.TimeoutExpired):
        raise Blocked(label + " could not complete") from None
    require(result.returncode == 0, label + " failed")
    return result.stdout


def atomic_bytes(path, content, mode=0o644):
    fd, name = tempfile.mkstemp(prefix="." + path.name + ".", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as stream:
            os.fchmod(stream.fileno(), mode)
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(name, path)
        sync_dir(path.parent)
    finally:
        Path(name).unlink(missing_ok=True)


def nginx_include(sha, port):
    return (f"proxy_pass http://127.0.0.1:{port};\n"
            "proxy_hide_header X-OCM-Release;\n"
            f'add_header X-OCM-Release "{sha}" always;\n').encode()


def process_name(value):
    return "rverse-clinic-" + (value["sha"][:7] if value["legacy"] else value["sha"])


def local_database(url, expected):
    parts = urlsplit(url)
    parameters = parse_qsl(parts.query, keep_blank_values=True, strict_parsing=bool(parts.query))
    allowed = {"schema", "sslmode", "connection_limit", "pool_timeout", "connect_timeout"}
    require(parts.scheme in {"postgres", "postgresql"} and parts.hostname == "127.0.0.1"
            and (parts.port or 5432) == expected["port"]
            and unquote(parts.path) == "/" + expected["name"]
            and not parts.fragment and len({key for key, _ in parameters}) == len(parameters)
            and all(key in allowed for key, _ in parameters), "Runtime database target is unexpected")


class Host:
    def __init__(self, *, automatic=False):
        self.automatic = automatic
        self.config = read_json(trusted(ETC / "deployment.json", private=True))
        require(set(self.config) - {"legacy_node", "origin_ca"} == {"database", "retention_seconds"}
                and type(self.config["retention_seconds"]) is int
                and 3600 <= self.config["retention_seconds"] <= 604800,
                "Invalid deployment configuration")
        if "origin_ca" in self.config:
            ca = self.config["origin_ca"]
            require(isinstance(ca, str) and "\0" not in ca and Path(ca).is_absolute()
                    and ".." not in Path(ca).parts, "Invalid origin CA path")
        if "legacy_node" in self.config:
            require(isinstance(self.config["legacy_node"], str)
                    and Path(self.config["legacy_node"]).is_absolute(),
                    "Invalid legacy Node executable path")
        db = self.config["database"]
        require(isinstance(db, dict) and set(db) == {"name", "port", "user"}
                and all(isinstance(db[k], str) and re.fullmatch(r"[A-Za-z0-9_]{1,63}", db[k])
                        for k in ("name", "user"))
                and type(db["port"]) is int and 1 <= db["port"] <= 65535,
                "Invalid backup database identity")
        trusted(STATE, private=True)
        trusted(RELEASES)
        trusted(UPSTREAM)
        trusted(Path(NODE))
        trusted(Path(PM2))

    def production(self):
        return state(read_json(trusted(STATE / "production.json", private=True)))

    def pending(self):
        path = STATE / "pending-deploy.json"
        return read_json(trusted(path, private=True)) if path.exists() else None

    def write_production(self, value):
        write_json(STATE / "production.json", state(value))

    def write_pending(self, value):
        write_json(STATE / "pending-deploy.json", value)

    def clear_pending(self):
        (STATE / "pending-deploy.json").unlink(missing_ok=True)
        sync_dir(STATE)

    def artifact_path(self, value):
        return RELEASES / value["sha"]

    def verify_approval(self, value):
        if self.automatic:
            pinned = self.automatic_attempt(value["sha"])
        else:
            pinned = read_json(trusted(ETC / "approvals" / (value["sha"] + ".json"), private=True))
        require(pinned == value, "Root approval changed")
        verify_github(value)

    def attempt_path(self, sha):
        return trusted(STATE / "automatic-attempts", private=True) / (sha + ".json")

    def automatic_attempt(self, sha):
        path = self.attempt_path(sha)
        return manifest(read_json(trusted(path, private=True))) if os.path.lexists(path) else None

    def write_automatic_attempt(self, value):
        write_json(self.attempt_path(value["sha"]), manifest(value))

    def build_export(self, sha, worker, mode, archive):
        timeout = 120 if mode == "fetch" else 1200
        unit = f"ocm-clinic-build-{uuid4().hex}"
        args = ["/usr/bin/systemd-run", "--quiet", "--wait", "--pipe", "--collect",
                "--unit=" + unit, "--uid=ocm-clinic-build", "--working-directory=" + str(worker),
                "--setenv=HOME=" + str(worker), "--setenv=PATH=" + NODE_HOME + ":" + SAFE_ENV["PATH"],
                "--setenv=LANG=C", "--property=ProtectHome=true", "--property=ProtectSystem=strict",
                "--property=PrivateTmp=true", "--property=NoNewPrivileges=true",
                "--property=ReadWritePaths=" + str(worker), "--property=IPAddressDeny=localhost",
                "--property=InaccessiblePaths=-/run/postgresql", "--property=MemoryMax=2G",
                "--property=CPUQuota=100%", "--property=TasksMax=256",
                f"--property=LimitFSIZE={ARCHIVE_LIMIT}", f"--property=RuntimeMaxSec={timeout}s"]
        credentials = os.environ.get("CREDENTIALS_DIRECTORY")
        if mode == "fetch" and credentials:
            token = Path(credentials) / "github-read-token"
            if token.is_file():
                # PID 1 may have a different mount namespace from this unit.
                args.append(f"--property=LoadCredential=github-read-token:/proc/{os.getpid()}/root{token}")
        args.extend([str(trusted(BUILD_SCRIPT)), sha, str(worker / "checkout"), mode])
        with archive.open("xb") as output:
            try:
                command(args, f"Isolated release {mode}", timeout=timeout + 30, stdout=output)
            finally:
                # A killed client can leave the transient service alive.
                subprocess.run(["/usr/bin/systemctl", "stop", unit], env=SAFE_ENV, timeout=20,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)

    def build_automatic(self, prior, approval):
        from pwd import getpwnam

        target = self.artifact_path(approval)
        require(not os.path.lexists(target), "Release artifact destination already exists")
        build_root = trusted(BUILD_ROOT)
        require(build_root.is_mount() and all(build_root.stat().st_dev != path.stat().st_dev
                                               for path in (STATE, RELEASES)),
                "Automatic builds require the isolated build filesystem")
        require(shutil.disk_usage(RELEASES).free >= 5 * 1024**3 + ARCHIVE_LIMIT,
                "Insufficient space to seal a release")
        # The operations lock excludes an active controller. A prior forced
        # exit can still have left a transient worker and its scratch trees.
        abandoned = [*build_root.glob("worker-*"), *build_root.glob("export-*"), *RELEASES.glob(".seal-*")]
        if abandoned:
            running = command(["/usr/bin/systemctl", "list-units", "--plain", "--no-legend",
                               "ocm-clinic-build-*.service"], "Abandoned build inventory").decode()
            units = [line.split()[0] for line in running.splitlines() if line.strip()]
            require(all(re.fullmatch(r"ocm-clinic-build-[0-9a-f]{32}\.service", unit) for unit in units),
                    "Unexpected build service identity")
            if units:
                command(["/usr/bin/systemctl", "stop", *units], "Abandoned build cleanup")
            for path in abandoned:
                shutil.rmtree(path)
        account = getpwnam("ocm-clinic-build")
        with tempfile.TemporaryDirectory(prefix="worker-", dir=build_root) as workspace, \
                tempfile.TemporaryDirectory(prefix="export-", dir=build_root) as exports, \
                tempfile.TemporaryDirectory(prefix=".seal-", dir=RELEASES) as staging:
            worker, exports, staging = Path(workspace), Path(exports), Path(staging)
            os.chown(worker, account.pw_uid, account.pw_gid)
            source_tar = exports / "source.tar"
            self.build_export(approval["sha"], worker, "fetch", source_tar)
            source = exports / "source"
            source.mkdir()
            extract_build(source_tar, source)
            self.verify_artifact(prior)
            expected = self.migration_snapshot(source)
            require(expected == self.migration_snapshot(self.artifact_path(prior)),
                    "Prisma schema or migrations changed; separate migration approval required")
            artifact_tar = exports / "artifact.tar"
            self.build_export(approval["sha"], worker, "build", artifact_tar)
            sealed = staging / "runtime"
            sealed.mkdir(mode=0o755)
            extract_build(artifact_tar, sealed)
            require(expected == self.migration_snapshot(sealed), "Build modified the pinned Prisma tree")
            # The service umask is private. Only the final runtime tree is public.
            sealed.chmod(0o755)
            approval = manifest({**approval, "digest": tree_digest(sealed, sealed=True)})
            command(["/usr/bin/sync", "-f", str(sealed)], "Sealed artifact sync", timeout=120)
            self.write_automatic_attempt(approval)
            os.rename(sealed, target)
            sync_dir(RELEASES)
        return approval

    def discard_automatic_artifact(self, sha):
        if self.pending() is not None:
            return
        current = self.production()
        kept = (current["current"], current["previous"], *(item["release"] for item in current["retired"]))
        if any(value and value["sha"] == sha for value in kept):
            return
        attempt = self.automatic_attempt(sha)
        target = self.artifact_path({"sha": sha})
        if attempt and attempt["digest"] != UNBUILT and os.path.lexists(target):
            require(tree_digest(target, sealed=True) == attempt["digest"],
                    "Automatic artifact changed; preserve it for review")
            shutil.rmtree(target)
            sync_dir(RELEASES)

    def check_forward(self, prior, candidate):
        verify_forward(prior["sha"], candidate["sha"])

    def process_path(self, value):
        if value["legacy"]:
            return Path("/home/clinicadmin/ocm-clinic-releases") / value["sha"][:7]
        return self.artifact_path(value)

    def verify_legacy_checkout(self, value):
        directory = self.process_path(value)
        git = ["/usr/bin/git", "-C", str(directory), "-c", "core.fsmonitor=false"]
        head = self.app_command([*git, "rev-parse", "--show-toplevel", "HEAD"],
                                "Legacy checkout identity").decode().splitlines()
        require(head == [str(directory), value["sha"]], "Legacy checkout SHA or root mismatch")
        sealed = self.artifact_path(value) / "prisma"
        for name in ("schema.prisma", "migrations"):
            self.app_command(["/usr/bin/diff", "-qr", "--no-dereference", "--",
                              str(sealed / name), str(directory / "prisma" / name)],
                             "Legacy Prisma tree differs from the sealed baseline")

    def verify_artifact(self, value):
        directory = self.artifact_path(value)
        require(tree_digest(directory, sealed=True) == value["digest"], "Approved artifact digest mismatch")
        require((value.get("legacy") or (directory / ".next/BUILD_ID").is_file())
                and (directory / "prisma/schema.prisma").is_file()
                and (directory / "prisma/migrations").is_dir(), "Incomplete build artifact")

    def runtime(self):
        values = read_json(trusted(RUNTIME, private=True))
        require(isinstance(values, dict) and not values.keys() - RUNTIME_KEYS
                and all(isinstance(v, str) and "\x00" not in v for v in values.values())
                and {"DATABASE_URL", "DIRECT_URL", "AUTH_SECRET", "APP_BASE_URL",
                     "AUTH_COOKIE_SECURE", "TRUST_PROXY_HEADERS"} <= values.keys()
                and values["APP_BASE_URL"] == "https://" + HOSTNAME
                and values["AUTH_COOKIE_SECURE"] == "true"
                and values["TRUST_PROXY_HEADERS"] in {"true", "false"}
                and len(values["AUTH_SECRET"]) >= 32, "Invalid production runtime configuration")
        # The reference host uses direct loopback PostgreSQL; a pooler
        # requires an explicitly reviewed target policy.
        for key in ("DATABASE_URL", "DIRECT_URL"):
            local_database(values[key], self.config["database"])
        return values

    def app_command(self, args, label, *, env=None, timeout=30):
        settings = {**SAFE_ENV, "PATH": NODE_HOME + ":" + SAFE_ENV["PATH"],
                    "HOME": "/home/clinicadmin", "PM2_HOME": PM2_HOME, **(env or {})}
        return command(["/usr/sbin/runuser", "--preserve-environment", "-u", "clinicadmin", "--", *args],
                       label, env=settings, timeout=timeout)

    def migration_snapshot(self, directory):
        prisma = directory / "prisma"
        require(prisma.is_dir() and not prisma.is_symlink()
                and (prisma / "schema.prisma").is_file() and (prisma / "migrations").is_dir(),
                "Prisma snapshot is incomplete")
        entries = [prisma / "schema.prisma", *sorted((prisma / "migrations").rglob("*"))]
        require(not (prisma / "migrations").is_symlink() and not any(p.is_symlink() for p in entries),
                "Prisma schema and migrations must be part of the sealed tree")
        return [(str(p.relative_to(prisma)), None if p.is_dir() else hashlib.sha256(p.read_bytes()).digest())
                for p in entries]

    def check_artifact_schema(self, prior, candidate):
        self.verify_artifact(prior)
        self.verify_artifact(candidate)
        require(self.migration_snapshot(self.artifact_path(prior)) ==
                self.migration_snapshot(self.artifact_path(candidate)),
                "Prisma schema or migrations changed; separate migration approval required")

    def check_applied(self, candidate):
        directory = self.artifact_path(candidate)
        self.app_command([NODE, str(directory / "node_modules/prisma/build/index.js"), "migrate", "status",
                          "--schema", str(directory / "prisma/schema.prisma")],
                         "Applied Prisma migration check", env=self.runtime(), timeout=45)

    def check_schema(self, prior, candidate):
        self.check_artifact_schema(prior, candidate)
        self.check_applied(candidate)

    def listener_rows(self):
        output = command(["/usr/bin/ss", "-ltnHp"], "TCP listener inspection").decode()
        rows = []
        for line in output.splitlines():
            parts = line.split(maxsplit=5)
            if len(parts) >= 5 and re.search(r":\d+$", parts[3]):
                address, port = parts[3].rsplit(":", 1)
                rows.append((address, int(port), parts[5] if len(parts) == 6 else ""))
        return rows

    def ports(self):
        return {row[1] for row in self.listener_rows()}

    def pm2_process(self, value):
        # The daemon and its process metadata can contain secrets. Never log raw output.
        self.check_pm2_home()
        entries = json.loads(self.app_command([NODE, PM2, "jlist"], "PM2 inventory"))
        entries = [entry for entry in entries if entry.get("name") == process_name(value)]
        require(len(entries) <= 1, "Ambiguous PM2 process name")
        if not entries:
            return None
        entry = entries[0]
        require(entry.get("pm2_env", {}).get("pm_cwd") == str(self.process_path(value)),
                "PM2 name exists with an unexpected working directory")
        return entry

    def start(self, value):
        require(value["port"] not in self.ports() and self.pm2_process(value) is None,
                "Candidate port or PM2 identity became occupied")
        directory = self.artifact_path(value)
        self.app_command([NODE, PM2, "start", str(directory / "node_modules/next/dist/bin/next"),
                          "--interpreter", NODE, "--name", process_name(value), "--cwd", str(directory), "--",
                          "start", "--hostname", "127.0.0.1", "--port", str(value["port"])],
                         "PM2 candidate start", env={**self.runtime(), "NODE_ENV": "production"})

    def listener_identity(self, value):
        entry = self.pm2_process(value)
        require(entry and entry["pm2_env"].get("status") == "online" and entry["pid"] > 0,
                "Expected PM2 release is not online")
        rows = [row for row in self.listener_rows() if row[1] == value["port"]]
        require(len(rows) == 1 and rows[0][0] == "127.0.0.1", "Expected exclusive loopback listener missing")
        pids = set(re.findall(r"pid=(\d+)", rows[0][2]))
        require(len(pids) == 1, "Loopback listener process is ambiguous")
        pid = next(iter(pids))
        require(Path(f"/proc/{pid}/cwd").resolve(strict=True) == self.process_path(value),
                "Listener process working directory mismatch")
        executable = self.config.get("legacy_node") if value["legacy"] else NODE
        require(executable and Path(f"/proc/{pid}/exe").resolve(strict=True) == Path(executable),
                "Listener executable does not match the configured Node runtime")
        # Existing npm-wrapped PM2 configurations can have a child listener.
        for _ in range(16):
            if int(pid) == entry["pid"]:
                return
            status = Path(f"/proc/{pid}/status").read_text()
            pid = re.search(r"^PPid:\s+(\d+)$", status, re.M)[1]
            if pid == "0":
                break
        raise Blocked("Listener is outside the expected PM2 process tree")

    def verify_candidate(self, value):
        self.verify_artifact(value)
        if value["legacy"]:
            self.verify_legacy_checkout(value)
        for _ in range(15):
            try:
                self.listener_identity(value)
                self.http(f"http://127.0.0.1:{value['port']}/api/health/ready")
                return
            except (Blocked, FileNotFoundError, ProcessLookupError):
                time.sleep(2)
        raise Blocked("Candidate listener identity or readiness could not be verified")

    def http(self, url, *, tls=False):
        opts = ["--resolve", f"{HOSTNAME}:443:127.0.0.1"] if tls else []
        if tls and "origin_ca" in self.config:
            try:
                ca = trusted(Path(self.config["origin_ca"]))
                require(ca.is_file(), "Origin CA must be a regular file")
            except OSError:
                raise Blocked("Origin CA file could not be accessed") from None
            opts.extend(["--cacert", str(ca)])
        headers = command(["/usr/bin/curl", "-q", "--noproxy", "*", "--fail", "--silent",
                           "--max-time", "4", "--dump-header", "-", "--output", "/dev/null",
                           *opts, url], "Readiness probe", timeout=5).decode("latin-1")
        require(re.match(r"^HTTP/\S+ 200(?:\s|$)", headers), "Expected HTTP 200")
        return re.findall(r"^X-OCM-Release:[ \t]*([0-9a-f]{40})\s*$", headers, re.I | re.M)

    def upstream(self):
        data = trusted(UPSTREAM).read_bytes()
        match = re.match(rb"proxy_pass http://127\.0\.0\.1:(300[0-9]);\n", data)
        sha = re.search(rb'add_header X-OCM-Release "([0-9a-f]{40})" always;\n', data)
        require(match and sha and data == nginx_include(sha[1].decode(), int(match[1])),
                "Unrecognized managed upstream; preserve both releases")
        port, sha = int(match[1]), sha[1].decode()
        pending = self.pending()
        known = [self.production()["current"]]
        if pending:
            known.extend([pending["before"]["current"], pending["after"]["current"]])
        for value in known:
            if port == value["port"] and sha == value["sha"]:
                return value
        raise Blocked("Managed upstream disagrees with the trusted state")

    def verify_live(self, value):
        require(self.upstream() == value, "Configured upstream identity mismatch")
        self.verify_candidate(value)
        require(self.http(f"https://{HOSTNAME}/api/health/ready", tls=True) == [value["sha"]],
                "HTTPS readiness did not identify the expected loaded upstream")

    def switch(self, value):
        self.verify_candidate(value)
        trusted(UPSTREAM)
        atomic_bytes(UPSTREAM, nginx_include(value["sha"], value["port"]))
        command(["/usr/sbin/nginx", "-t"], "Nginx configuration validation")
        command(["/usr/bin/systemctl", "reload", "nginx.service"], "Nginx reload")
        # A no-op reload/condition skip cannot satisfy the HTTPS identity gate.
        for _ in range(10):
            try:
                self.verify_live(value)
                return
            except Blocked:
                time.sleep(1)
        raise Blocked("Loaded Nginx upstream could not be verified")

    def remove_process(self, value):
        require(self.upstream()["port"] != value["port"], "Refusing to stop a routed process")
        if self.pm2_process(value):
            self.app_command([NODE, PM2, "delete", process_name(value)], "PM2 candidate cleanup")
        require(value["port"] not in self.ports(), "Candidate port still occupied; manual inspection required")

    def remove_retired(self, value):
        self.remove_process(value)
        path = self.artifact_path(value)
        if path.exists():
            trusted(path)
            shutil.rmtree(path)
            sync_dir(RELEASES)

    def save_pm2(self):
        self.check_pm2_home()
        self.app_command([NODE, PM2, "save"], "PM2 state save")
        for name in ("dump.pm2", "dump.pm2.bak"):
            dump = Path(PM2_HOME, name)
            if name.endswith(".bak") and not os.path.lexists(dump):
                continue
            require(not dump.is_symlink() and dump.is_file(), "Saved PM2 state is not a regular file")
            # PM2 writes using its daemon's umask, which can differ from this
            # unit's umask. The parent is private. Tighten as the PM2 user so
            # an owner-controlled path cannot cause a privileged chmod.
            if dump.stat().st_mode & 0o077:
                self.app_command(["/usr/bin/chmod", "600", "--", str(dump)], "Protect saved PM2 state")
            require(not dump.is_symlink() and dump.is_file() and not dump.stat().st_mode & 0o077,
                    "Saved PM2 dump permissions are too broad")

    def check_pm2_home(self):
        import pwd

        home = Path(PM2_HOME)
        require(not home.is_symlink() and home.is_dir() and not home.stat().st_mode & 0o077
                and home.stat().st_uid == pwd.getpwnam("clinicadmin").pw_uid
                and (home / "rpc.sock").is_socket(), "Expected private PM2 daemon state is unavailable")

    def backup(self, candidate):
        # The caller already holds the shared operations lock.
        db = self.config["database"]
        env = {**SAFE_ENV, "PGHOST": "127.0.0.1", "PGPORT": str(db["port"]), "PGUSER": db["user"],
               "PGDATABASE": db["name"], "PGPASSFILE": str(trusted(ETC / "cutover.pgpass", private=True)),
               "PGCONNECT_TIMEOUT": "10"}
        name = command(["/usr/bin/psql", "-XAtw", "-v", "ON_ERROR_STOP=1", "-c",
                        "SELECT current_database()"], "Backup database identity", env=env)
        require(name.decode().strip() == db["name"], "Backup database identity mismatch")
        directory = trusted(STATE / "cutover-backups", private=True)
        limit = 512 * 1024**2
        require(shutil.disk_usage(directory).free >= 5 * 1024**3 + limit, "Insufficient backup disk space")
        with tempfile.TemporaryDirectory(prefix=".cutover-", dir=directory) as temporary:
            work = Path(temporary)
            archive = work / "archive.dump"
            with archive.open("xb") as stream:
                os.fchmod(stream.fileno(), 0o600)
                command(["/usr/bin/prlimit", "--core=0:0", f"--fsize={limit}:{limit}", "--",
                         "/usr/bin/pg_dump", "--no-password", "--format=custom", "--compress=6",
                         "--no-owner", "--no-privileges", "--lock-wait-timeout=30s"],
                        "Pre-cutover PostgreSQL dump", env=env, timeout=120, stdout=stream)
                stream.flush()
                os.fsync(stream.fileno())
            require(0 < archive.stat().st_size <= limit, "Invalid cutover archive size")
            for option in ("--list", "--file=/dev/null"):
                command(["/usr/bin/pg_restore", "--exit-on-error", option, str(archive)],
                        "Offline cutover archive verification", timeout=120, stdout=subprocess.DEVNULL)
            with archive.open("rb") as stream:
                digest = hashlib.file_digest(stream, "sha256").hexdigest()
            atomic_bytes(work / "archive.sha256", f"{digest}  archive.dump\n".encode(), 0o600)
            require(shutil.disk_usage(directory).free >= 5 * 1024**3, "Backup disk reserve fell below 5 GiB")
            # Publish a separate verified bundle and never prune earlier backups here.
            os.rename(work, directory / f"{candidate['sha']}-{time.time_ns()}")
            sync_dir(directory)
