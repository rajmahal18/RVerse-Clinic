import contextlib
import io
import json
import os
import signal
import stat
import subprocess
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from urllib.error import HTTPError

sys.path.insert(0, str(Path(__file__).resolve().parent))
from ocm_clinic_authorize import Blocked, REPO, github, tree_digest, verify_forward, verify_github, write_json
from ocm_clinic_automatic import UNBUILT, extract_build, run_automatic
from ocm_clinic_deployment import Deployment, Interrupted
from ocm_clinic_host import HOSTNAME, Host, local_database, nginx_include

TEST_TEMP = os.environ.get("OCM_TEST_TMP")

if os.name == "nt":
    # Windows cannot fsync an opened directory through Python's POSIX API.
    # The Linux controller always performs the directory fsync.
    patch("ocm_clinic_authorize.sync_dir").start()

OLD = {"sha": "a" * 40, "digest": "1" * 64, "tag": "prod-v1.0", "port": 3002, "legacy": True}
MANIFEST = {"tag": "prod-v1.1", "tag_object": "b" * 40, "sha": "b" * 40, "digest": "2" * 64,
            "release_id": 10, "workflow_id": 20, "run_id": 30, "attempt": 1}
INITIAL = {"version": 1, "current": OLD, "previous": None, "retired": []}


class Fixture:
    """Durable disk files with fake GitHub, Nginx, PM2, health and PostgreSQL."""
    def __init__(self, path, faults=None):
        self.path = Path(path)
        self.faults = faults or {}
        if not (self.path / "production").exists():
            for name, value in {"production": INITIAL, "upstream": OLD, "loaded": OLD,
                                "processes": [OLD], "saved": [OLD]}.items():
                self.put(name, value)

    def get(self, name):
        path = self.path / name
        return json.loads(path.read_text()) if path.exists() else None

    def put(self, name, value):
        write_json(self.path / name, value)

    def fault(self, stage):
        effect = self.faults.pop(stage, None)
        if effect:
            effect()

    def production(self):
        return self.get("production")

    def pending(self):
        return self.get("pending")

    def write_pending(self, value):
        self.put("pending", value)
        self.fault("journal_" + value["phase"])

    def automatic_attempt(self, sha):
        return self.get("attempt-" + sha)

    def write_automatic_attempt(self, value):
        self.put("attempt-" + value["sha"], value)

    def build_automatic(self, prior, approval):
        self.fault("automatic_build")
        sealed = {**approval, "digest": MANIFEST["digest"]}
        self.write_automatic_attempt(sealed)
        return sealed

    def discard_automatic_artifact(self, sha):
        pass

    def clear_pending(self):
        self.fault("before_clear")
        (self.path / "pending").unlink()

    def write_production(self, value):
        self.fault("before_commit")
        self.put("production", value)
        self.fault("after_commit")

    def upstream(self):
        return self.get("upstream")

    def verify_live(self, value):
        if self.upstream() != value or self.get("loaded") != value:
            raise Blocked("Nginx identity mismatch")
        if value["sha"] != OLD["sha"]:
            self.fault("post_cutover")
        self.verify_candidate(value)

    def verify_approval(self, value):
        self.fault("approval")

    def verify_artifact(self, value):
        self.fault("build")

    def check_forward(self, old, value):
        self.fault("ancestry")

    def check_schema(self, old, value):
        self.fault("migrations")
        self.check_applied(value)

    def check_artifact_schema(self, old, value):
        self.fault("migrations")

    def check_applied(self, value):
        self.fault("migration_status")

    def ports(self):
        return {r["port"] for r in self.get("processes")} | {3000, 3001}

    def start(self, value):
        self.put("processes", [*self.get("processes"), value])
        self.fault("after_start")

    def verify_candidate(self, value):
        if value["sha"] != OLD["sha"]:
            self.fault("candidate")
        if value not in self.get("processes"):
            raise Blocked("Candidate process missing")

    def backup(self, value):
        self.fault("backup")
        self.put("backup", value)
        self.fault("after_backup")

    def save_pm2(self):
        self.put("saved", self.get("processes"))
        self.fault("after_save")

    def switch(self, value):
        if value == OLD:
            self.fault("restore")
        else:
            self.fault("pre_cutover")
        self.put("upstream", value)
        self.fault("after_rename")
        if self.faults.pop("skip_reload", None):
            raise Blocked("Unit skipped or reload was a no-op")
        self.put("loaded", value)
        self.fault("after_reload")

    def remove_process(self, value):
        if self.upstream() == value or self.get("loaded") == value:
            raise AssertionError("attempted cleanup of routed candidate")
        self.put("processes", [r for r in self.get("processes") if r != value])

    def remove_retired(self, value):
        self.remove_process(value)


def blocked():
    raise Blocked("Injected failure")


def interrupted():
    raise Interrupted("Injected SIGTERM")


CRASH_STAGES = ("journal_planned", "after_start", "after_backup", "after_save",
                "journal_switch", "after_rename", "after_reload", "before_commit",
                "after_commit", "before_clear")


class TransactionTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(dir=TEST_TEMP)
        self.addCleanup(self.temp.cleanup)

    def fixture(self, suffix="", faults=None):
        directory = Path(self.temp.name, suffix)
        directory.mkdir(exist_ok=True)
        return Fixture(directory, faults)

    def assert_original(self, f):
        self.assertEqual(f.production(), INITIAL)
        self.assertEqual(f.upstream(), OLD)
        self.assertEqual(f.get("loaded"), OLD)
        self.assertEqual(f.get("processes"), [OLD])
        self.assertIsNone(f.pending())

    def test_no_update(self):
        f = self.fixture()
        self.assertFalse(Deployment(f, 3600).deploy({**MANIFEST, "sha": OLD["sha"]}))
        self.assert_original(f)

    def test_all_candidate_ports_occupied(self):
        f = self.fixture()
        f.ports = lambda: set(range(3000, 3010))
        with self.assertRaisesRegex(Blocked, "unoccupied candidate port"):
            Deployment(f, 3600).deploy(MANIFEST)
        self.assert_original(f)

    def test_release_success_dynamic_port_and_manual_rollback(self):
        f = self.fixture()
        deploy = Deployment(f, 3600)
        self.assertTrue(deploy.deploy(MANIFEST))
        candidate = f.production()["current"]
        self.assertEqual(candidate["port"], 3003)
        self.assertEqual(f.get("backup"), candidate)
        self.assertEqual(f.get("saved"), [OLD, candidate])
        self.assertEqual(f.get("loaded"), candidate)
        self.assertIsNone(f.pending())
        deploy.rollback()
        self.assertEqual(f.production()["current"], OLD)
        self.assertEqual(f.production()["previous"], candidate)
        self.assertEqual(f.get("loaded"), OLD)

    def test_retired_release_pruned_only_after_grace(self):
        f = self.fixture()
        deploy = Deployment(f, 3600)
        deploy.deploy(MANIFEST)
        deploy.deploy({**MANIFEST, "sha": "c" * 40})
        self.assertEqual(deploy.prune(), 0)
        with patch("ocm_clinic_deployment.time.time", return_value=10**12):
            self.assertEqual(deploy.prune(), 1)
        self.assertNotIn(OLD, f.get("processes"))

    def test_failure_paths(self):
        for stage in ("approval", "ancestry", "build", "migrations", "migration_status", "after_start", "candidate",
                      "backup", "pre_cutover", "skip_reload", "post_cutover", "before_commit"):
            with self.subTest(stage=stage):
                f = self.fixture(stage, {stage: blocked})
                with self.assertRaises(Blocked):
                    Deployment(f, 3600).deploy(MANIFEST)
                self.assert_original(f)

    def test_rollback_failure_leaves_both_running_and_retries(self):
        f = self.fixture(faults={"post_cutover": blocked, "restore": blocked})
        deploy = Deployment(f, 3600)
        with self.assertRaises(Blocked):
            deploy.deploy(MANIFEST)
        self.assertEqual(len(f.get("processes")), 2)
        self.assertEqual(f.pending()["phase"], "rollback")
        self.assertTrue(Deployment(Fixture(f.path), 3600).recover())
        self.assert_original(f)

    def test_sigterm_at_each_durable_boundary(self):
        for stage in CRASH_STAGES:
            with self.subTest(stage=stage):
                f = self.fixture(stage, {stage: interrupted})
                with self.assertRaises(Interrupted):
                    Deployment(f, 3600).deploy(MANIFEST)
                if stage in {"after_commit", "before_clear"}:
                    self.assertEqual(f.production()["current"]["sha"], MANIFEST["sha"])
                    self.assertEqual(f.get("loaded"), f.production()["current"])
                    self.assertIsNone(f.pending())
                else:
                    self.assert_original(f)

    def test_abrupt_worker_death_at_each_durable_boundary(self):
        for stage in CRASH_STAGES:
            with self.subTest(stage=stage):
                f = self.fixture(stage)
                proc = subprocess.run([sys.executable, "-B", __file__, "crash", str(f.path), stage], check=False)
                self.assertEqual(proc.returncode, -signal.SIGKILL if os.name == "posix" else 77)
                self.assertTrue(Deployment(Fixture(f.path), 3600).recover())
                if stage in {"after_reload", "before_commit", "after_commit", "before_clear"}:
                    self.assertEqual(f.production()["current"]["sha"], MANIFEST["sha"])
                    self.assertEqual(f.get("loaded"), f.production()["current"])
                    self.assertIsNone(f.pending())
                else:
                    self.assert_original(f)

    def test_recovery_does_not_reload_an_incompatible_prior(self):
        f = self.fixture(faults={"after_reload": blocked, "restore": blocked})
        with self.assertRaises(Blocked):
            Deployment(f, 3600).deploy(MANIFEST)
        routed = f.get("loaded")
        f.faults["migration_status"] = blocked
        with self.assertRaises(Blocked):
            Deployment(f, 3600).recover()
        self.assertEqual(f.get("loaded"), routed)
        self.assertEqual(len(f.get("processes")), 2)
        self.assertIsNotNone(f.pending())

    def test_state_replace_failure_leaves_previous_json(self):
        f = self.fixture()
        with patch("ocm_clinic_authorize.os.replace", side_effect=OSError("disk error")):
            with self.assertRaises(OSError):
                write_json(f.path / "production", {"incomplete": True})
        self.assertEqual(f.production(), INITIAL)
        self.assertEqual(list(f.path.glob(".production.*")), [])


class HTTPSProbeTests(unittest.TestCase):
    url = f"https://{HOSTNAME}/api/health/ready"
    ca = Path(Path.cwd().anchor) / "etc" / "ocm-clinic" / "origin-ca.pem"
    headers = f"HTTP/2 200\r\nX-OCM-Release: {OLD['sha']}\r\n\r\n".encode()

    def host(self, **config):
        config = {"database": {"name": "clinic", "user": "backup", "port": 5432},
                  "retention_seconds": 86400, **config}
        with patch("ocm_clinic_host.read_json", return_value=config), patch("ocm_clinic_host.trusted"):
            return Host()

    def test_probe_options_and_release_header(self):
        for tls, configured in ((True, False), (True, True), (False, True)):
            with self.subTest(tls=tls, configured=configured):
                host = self.host(**({"origin_ca": str(self.ca)} if configured else {}))
                url = self.url if tls else "http://127.0.0.1:3002/api/health/ready"
                options = ["--resolve", f"{HOSTNAME}:443:127.0.0.1"] if tls else []
                if tls and configured:
                    options += ["--cacert", str(self.ca)]
                with patch("ocm_clinic_host.trusted", return_value=self.ca) as trust, patch(
                        "ocm_clinic_host.Path.is_file", return_value=True), patch(
                        "ocm_clinic_host.command", return_value=self.headers) as run:
                    self.assertEqual(host.http(url, tls=tls), [OLD["sha"]])
                if tls and configured:
                    trust.assert_called_once_with(self.ca)
                else:
                    trust.assert_not_called()
                run.assert_called_once_with(
                    ["/usr/bin/curl", "-q", "--noproxy", "*", "--fail", "--silent",
                     "--max-time", "4", "--dump-header", "-", "--output", "/dev/null",
                     *options, url], "Readiness probe", timeout=5)

    def test_invalid_ca_paths_are_rejected(self):
        for value in (None, "", 42, "origin-ca.pem", str(self.ca.parent / ".." / self.ca.name), "\0"):
            with self.subTest(value=value), self.assertRaisesRegex(Blocked, "Invalid origin CA path"):
                self.host(origin_ca=value)

    def test_untrusted_or_missing_ca_blocks_before_curl(self):
        host = self.host(origin_ca=str(self.ca))
        for owner, mode, missing in (
                (1000, stat.S_IFREG | 0o644, False),
                (0, stat.S_IFREG | 0o664, False),
                (0, stat.S_IFREG | 0o646, False),
                (0, stat.S_IFLNK | 0o644, False),
                (0, stat.S_IFDIR | 0o755, False),
                (0, 0, True)):
            def path_info(path, *, follow_symlinks=False):
                if path == self.ca:
                    if missing:
                        raise FileNotFoundError()
                    return SimpleNamespace(st_uid=owner, st_mode=mode)
                return SimpleNamespace(st_uid=0, st_mode=stat.S_IFDIR | 0o755)

            with self.subTest(owner=owner, mode=mode, missing=missing), patch(
                    "ocm_clinic_host.Path.lstat", path_info), patch(
                    "ocm_clinic_host.Path.stat", path_info), patch("ocm_clinic_host.command") as run:
                with self.assertRaises(Blocked):
                    host.http(self.url, tls=True)
                run.assert_not_called()

    def test_curl_verification_failure_has_no_fallback(self):
        host = self.host(origin_ca=str(self.ca))
        for code in (60, 77):
            with self.subTest(code=code), patch("ocm_clinic_host.trusted", return_value=self.ca), patch(
                    "ocm_clinic_host.Path.is_file", return_value=True), patch(
                    "ocm_clinic_host.subprocess.run", return_value=SimpleNamespace(returncode=code)) as run:
                with self.assertRaisesRegex(Blocked, "Readiness probe failed"):
                    host.http(self.url, tls=True)
                self.assertEqual(run.call_count, 1)


class TrustTests(unittest.TestCase):
    def test_only_exact_forward_ancestry_is_accepted(self):
        old, new = OLD["sha"], MANIFEST["sha"]

        def compare(status, behind, base):
            def get(path):
                self.assertEqual(path, f"/compare/{old}...{new}?per_page=1")
                return {"status": status, "behind_by": behind, "merge_base_commit": {"sha": base}}
            return get

        verify_forward(old, new, compare("ahead", 0, old))
        for values in [("behind", 1, new), ("diverged", 1, "c" * 40), ("ahead", 0, new)]:
            with self.subTest(values=values), self.assertRaises(Blocked):
                verify_forward(old, new, compare(*values))

    def test_github_credential_is_get_only_and_not_forwarded_on_redirect(self):
        from urllib.request import HTTPRedirectHandler
        from io import BytesIO

        class Reply(BytesIO):
            def geturl(self):
                return "https://api.github.com/repos/" + REPO + "/releases/10"

        with tempfile.TemporaryDirectory(dir=TEST_TEMP) as folder:
            (Path(folder) / "github-read-token").write_text("github_pat_syntheticFixture")
            with patch.dict(os.environ, {"CREDENTIALS_DIRECTORY": folder}), patch(
                    "ocm_clinic_authorize.urlopen", return_value=Reply(b'{"id":10}')) as request:
                self.assertEqual(github("/releases/10"), {"id": 10})
            original = request.call_args.args[0]
            self.assertEqual(original.get_method(), "GET")
            self.assertEqual(original.get_header("Authorization"), "Bearer github_pat_syntheticFixture")
            redirected = HTTPRedirectHandler().redirect_request(
                original, None, 302, "redirect", {}, "https://example.invalid/")
            self.assertIsNone(redirected.get_header("Authorization"))

    def test_github_rate_limit_fails_closed(self):
        error = HTTPError("https://api.github.com/", 403, "rate limit", {"X-RateLimit-Remaining": "0"}, None)
        with patch("ocm_clinic_authorize.urlopen", side_effect=error):
            with self.assertRaisesRegex(Blocked, "rate limit reached"):
                github("/releases/10")

    @unittest.skipUnless(os.name == "posix", "requires POSIX file permissions")
    def test_pm2_dump_and_backup_permissions(self):
        h = Host.__new__(Host)
        h.check_pm2_home = lambda: None
        with tempfile.TemporaryDirectory(dir=TEST_TEMP) as folder:
            dumps = [Path(folder, name) for name in ("dump.pm2", "dump.pm2.bak")]
            for path in dumps:
                path.touch()
                path.chmod(0o644)

            def app_command(args, label):
                if args[0] == "/usr/bin/chmod":
                    self.assertEqual(args[1:3], ["600", "--"])
                    Path(args[3]).chmod(0o600)

            h.app_command = app_command
            with patch("ocm_clinic_host.PM2_HOME", folder):
                h.save_pm2()
            self.assertTrue(all(path.stat().st_mode & 0o077 == 0 for path in dumps))

    def test_legacy_cutover_boundary(self):
        from runpy import run_path
        ensure_retired = run_path(str(Path(__file__).with_name("ocm-clinic-cutover")))["ensure_legacy_retired"]
        with tempfile.TemporaryDirectory(dir=TEST_TEMP) as folder:
            root = Path(folder)
            ensure_retired(root)
            for name in ("etc/ocm-clinic/auto-deploy.enabled", "usr/local/sbin/ocm-clinic-cutover",
                         "usr/local/libexec/ocm-clinic-authorize.py",
                         "etc/systemd/system/ocm-clinic-cutover@.service",
                         "etc/systemd/system/ocm-clinic-cutover@.service.d/timeout.conf",
                         "etc/systemd/system/ocm-clinic-deploy.service.d/override.conf",
                         "etc/polkit-1/rules.d/49-ocm-clinic-cutover.rules",
                         "run/systemd/system/ocm-clinic-cutover@3002.service.d/override.conf"):
                with self.subTest(name=name):
                    path = root / name
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.touch()
                    with self.assertRaisesRegex(Blocked, "Legacy cutover"):
                        ensure_retired(root)
                    path.unlink()
                    if path.parent.name.endswith(".service.d"):
                        path.parent.rmdir()

    def test_reference_units_have_distinct_entry_points(self):
        directory = Path(__file__).parent
        cutover = (directory / "ocm-clinic-supervised@.service").read_text()
        monitor = (directory / "ocm-clinic-release-monitor.service").read_text()
        timer = (directory / "ocm-clinic-release-monitor.timer").read_text()
        self.assertIn("/usr/local/libexec/ocm-clinic/ocm-clinic-cutover %i", cutover)
        self.assertNotIn("ConditionPathExists", cutover)
        self.assertIn("/usr/local/libexec/ocm-clinic/ocm-clinic-monitor", monitor)
        self.assertIn("Unit=ocm-clinic-release-monitor.service", timer)
        for text in (cutover, monitor, timer):
            self.assertNotIn("/usr/local/sbin/ocm-clinic-cutover", text)
            self.assertNotIn("auto-run.sh", text)

    def test_runtime_database_target(self):
        target = {"name": "synthetic", "port": 5432}
        local_database("postgresql://127.0.0.1/synthetic?schema=public", target)
        for url in ("postgresql://127.0.0.1/wrong", "postgresql://192.0.2.1/synthetic",
                    "postgresql://127.0.0.1/synthetic?host=/tmp"):
            with self.subTest(url=url), self.assertRaises(Blocked):
                local_database(url, target)

    def github(self):
        sha = MANIFEST["sha"]
        return {
            "/releases/10": {"id": 10, "tag_name": MANIFEST["tag"], "draft": False, "prerelease": False,
                             "published_at": "2026-11-23"},
            "/git/ref/tags/prod-v1.1": {"object": {"type": "commit", "sha": sha}},
            "/actions/workflows/20": {"id": 20, "path": ".github/workflows/ci.yml"},
            "/actions/runs/30": {"id": 30, "workflow_id": 20, "head_sha": sha, "head_branch": "main",
                                  "run_attempt": 1, "event": "push", "status": "completed",
                                  "conclusion": "success", "repository": {"full_name": REPO},
                                  "head_repository": {"full_name": REPO}},
            "/actions/runs/30/attempts/1/jobs?per_page=100": {"jobs": [
                {"name": "Validate", "conclusion": "success"}]},
        }

    def test_release_pinning(self):
        verify_github(MANIFEST, self.github().__getitem__)
        with self.assertRaises(Blocked):
            verify_github({**MANIFEST, "tag": "../bad"}, self.github().__getitem__)
        for key, value in (("conclusion", "failure"), ("head_branch", "other"), ("run_attempt", 2),
                           ("head_repository", {"full_name": "another/repo"})):
            docs = self.github()
            docs["/actions/runs/30"][key] = value
            with self.subTest(key=key), self.assertRaises(Blocked):
                verify_github(MANIFEST, docs.__getitem__)
        docs = self.github()
        docs["/git/ref/tags/prod-v1.1"]["object"]["sha"] = "c" * 40
        with self.assertRaisesRegex(Blocked, "tag moved"):
            verify_github(MANIFEST, docs.__getitem__)

    def automatic_github(self):
        responses = self.github()
        older = {**responses["/releases/10"], "id": 9, "published_at": "2026-11-22"}
        responses.update({
            "/releases?per_page=100&page=1": [older] * 100,
            "/releases?per_page=100&page=2": [
                {**older, "published_at": "2026-11-25", "draft": True}, responses["/releases/10"]],
            "/actions/workflows/ci.yml": responses["/actions/workflows/20"],
            f"/actions/workflows/20/runs?branch=main&event=push&head_sha={MANIFEST['sha']}&per_page=1": {
                "workflow_runs": [responses["/actions/runs/30"]]},
        })
        return responses

    def test_publication_deploys_once_without_a_manual_manifest(self):
        with tempfile.TemporaryDirectory(dir=TEST_TEMP) as directory:
            fixture = Fixture(directory)
            deployment = Deployment(fixture, 3600)
            get = self.automatic_github().__getitem__
            with contextlib.redirect_stdout(io.StringIO()) as output:
                run_automatic(fixture, deployment, get)
                run_automatic(Fixture(directory), Deployment(Fixture(directory), 3600), get)
            self.assertIn("Deployment committed", output.getvalue())
            self.assertIn("Already deployed", output.getvalue())
            self.assertEqual(fixture.get("loaded")["sha"], MANIFEST["sha"])
            self.assertEqual(fixture.automatic_attempt(MANIFEST["sha"]), MANIFEST)

    def test_failed_build_is_persistently_skipped_and_ci_failure_never_builds(self):
        with tempfile.TemporaryDirectory(dir=TEST_TEMP) as directory:
            fixture = Fixture(directory, {"automatic_build": blocked})
            deployment = Deployment(fixture, 3600)
            responses = self.automatic_github()
            responses["/actions/runs/30"]["conclusion"] = "failure"
            with self.assertRaisesRegex(Blocked, "did not pass"):
                run_automatic(fixture, deployment, responses.__getitem__)
            self.assertIsNone(fixture.automatic_attempt(MANIFEST["sha"]))
            responses["/actions/runs/30"]["conclusion"] = "success"
            with self.assertRaisesRegex(Blocked, "Injected failure"):
                run_automatic(fixture, deployment, responses.__getitem__)
            fixture = Fixture(directory, {"automatic_build": self.fail})
            with contextlib.redirect_stdout(io.StringIO()) as output:
                run_automatic(fixture, Deployment(fixture, 3600), responses.__getitem__)
            self.assertIn("Already attempted", output.getvalue())
            self.assertEqual(fixture.automatic_attempt(MANIFEST["sha"])["digest"], UNBUILT)
            self.assertEqual(fixture.get("loaded"), OLD)

    def test_automatic_timer_recovers_its_pinned_cutover_before_polling(self):
        with tempfile.TemporaryDirectory(dir=TEST_TEMP) as directory:
            fixture = Fixture(directory)
            fixture.write_automatic_attempt(MANIFEST)
            worker = subprocess.run([sys.executable, "-B", __file__, "crash", directory, "after_reload"],
                                    check=False)
            self.assertEqual(worker.returncode, -signal.SIGKILL if os.name == "posix" else 77)
            with contextlib.redirect_stdout(io.StringIO()) as output:
                run_automatic(fixture, Deployment(fixture, 3600), self.fail)
            self.assertIn("Recovered automatic transaction", output.getvalue())
            self.assertEqual(fixture.production()["current"]["sha"], MANIFEST["sha"])
            self.assertIsNone(fixture.pending())

    def test_worker_export_rejects_path_escape_and_link_ancestors(self):
        with tempfile.TemporaryDirectory(dir=TEST_TEMP) as directory:
            root = Path(directory)
            archive, target = root / "worker.tar", root / "sealed"
            target.mkdir()
            for name, link in [("../escaped", None), ("alias", "../escaped"),
                               ("alias", "inside"), (".git/config", None)]:
                with self.subTest(name=name, link=link):
                    with tarfile.open(archive, "w") as stream:
                        entry = tarfile.TarInfo(name)
                        if link:
                            entry.type = tarfile.SYMTYPE
                            entry.linkname = link
                        stream.addfile(entry)
                        if link == "inside":
                            stream.addfile(tarfile.TarInfo("alias/child"))
                    with self.assertRaises((Blocked, tarfile.FilterError)):
                        extract_build(archive, target)
                    self.assertFalse((root / "escaped").exists())

    def test_artifact_change_and_env_file(self):
        with tempfile.TemporaryDirectory(dir=TEST_TEMP) as folder:
            root = Path(folder)
            (root / "fixture.txt").write_text("approved")
            digest = tree_digest(root)
            (root / "fixture.txt").write_text("changed")
            self.assertNotEqual(tree_digest(root), digest)
            (root / ".env").touch()
            with self.assertRaisesRegex(Blocked, "environment file"):
                tree_digest(root)

    def test_nginx_reload_must_satisfy_identity(self):
        h = Host.__new__(Host)
        h.upstream = lambda: OLD
        h.verify_candidate = lambda value: None
        h.http = lambda url, tls: ["c" * 40]
        with self.assertRaisesRegex(Blocked, "loaded upstream"):
            h.verify_live(OLD)
        self.assertIn(OLD["sha"].encode(), nginx_include(OLD["sha"], OLD["port"]))

    def test_monitor_never_performs_cutover(self):
        from runpy import run_path
        monitor = run_path(str(Path(__file__).with_name("ocm-clinic-monitor")))["monitor"]
        for releases, expected in (([], "no published production tag"), (
                [{"draft": False, "prerelease": False, "published_at": "2026-11-23",
                  "tag_name": "prod-v1.1"}], "supervised approval required")):
            with contextlib.redirect_stdout(io.StringIO()) as output:
                monitor(lambda path: releases if path == "/releases?per_page=30" else self.fail(path))
            self.assertIn(expected, output.getvalue())


if __name__ == "__main__":
    if len(sys.argv) == 4 and sys.argv[1] == "crash":
        def kill():
            if os.name == "posix":
                os.kill(os.getpid(), signal.SIGKILL)
            os._exit(77)
        Deployment(Fixture(sys.argv[2], {sys.argv[3]: kill}), 3600).deploy(MANIFEST)
    else:
        unittest.main()
