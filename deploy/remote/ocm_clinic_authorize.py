"""Release identity, trusted inputs, and durable state for OCM deployment."""
import hashlib
import json
import os
import re
import stat
import tempfile
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import quote
from urllib.request import Request, urlopen

REPO = "rajmahal18/RVerse-Clinic"
SHA = re.compile(r"[0-9a-f]{40}")
DIGEST = re.compile(r"[0-9a-f]{64}")
TAG = re.compile(r"prod-[A-Za-z0-9][A-Za-z0-9._-]{0,90}")
PORTS = range(3000, 3010)


class Blocked(Exception):
    pass


def require(condition, message):
    if not condition:
        raise Blocked(message)


def hex_id(value, pattern=SHA):
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def trusted(path, *, private=False):
    """Check ownership through the entire path and disallow symlink inputs."""
    require(path.is_absolute(), "Trusted path must be absolute")
    for entry in (*reversed(path.parents), path):
        info = entry.lstat()
        require(info.st_uid == 0 and not info.st_mode & 0o022 and not entry.is_symlink(),
                "Root-owned path or permissions invalid")
    if private:
        require(not info.st_mode & 0o077, "Private file permissions invalid")
    return path


def sync_dir(path):
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def write_json(path, value):
    fd, temporary = tempfile.mkstemp(prefix="." + path.name + ".", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump(value, stream, sort_keys=True, allow_nan=False)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
        sync_dir(path.parent)
    finally:
        Path(temporary).unlink(missing_ok=True)


def read_json(path):
    with path.open(encoding="utf-8") as stream:
        return json.load(stream)


def release(value):
    require(isinstance(value, dict) and set(value) == {"sha", "port", "digest", "tag", "legacy"}
            and hex_id(value["sha"]) and hex_id(value["digest"], DIGEST)
            and isinstance(value["tag"], str) and TAG.fullmatch(value["tag"])
            and type(value["port"]) is int and value["port"] in PORTS
            and type(value["legacy"]) is bool, "Invalid release state")
    return value


def state(value):
    require(isinstance(value, dict) and set(value) == {"version", "current", "previous", "retired"}
            and value["version"] == 1 and isinstance(value["retired"], list), "Invalid production state")
    current = release(value["current"])
    previous = value["previous"]
    ids = {current["sha"]}
    if previous is not None:
        release(previous)
        require(previous["sha"] not in ids and previous["port"] != current["port"],
                "Current and rollback release overlap")
        ids.add(previous["sha"])
    for item in value["retired"]:
        require(isinstance(item, dict) and set(item) == {"release", "after"}
                and type(item["after"]) is int and item["after"] >= 0, "Invalid retention state")
        sha = release(item["release"])["sha"]
        require(sha not in ids, "Duplicate release state")
        ids.add(sha)
    return value


def manifest(value):
    keys = {"tag", "tag_object", "sha", "release_id", "workflow_id", "run_id", "attempt", "digest"}
    require(isinstance(value, dict) and set(value) == keys
            and isinstance(value["tag"], str) and TAG.fullmatch(value["tag"])
            and hex_id(value["tag_object"]) and hex_id(value["sha"]) and hex_id(value["digest"], DIGEST)
            and all(type(value[k]) is int and value[k] > 0
                    for k in ("release_id", "workflow_id", "run_id", "attempt")),
            "Invalid release manifest")
    return value


def github(path):
    request = Request(f"https://api.github.com/repos/{REPO}{path}", headers={
        "Accept": "application/vnd.github+json", "User-Agent": "ocm-clinic-release-monitor",
        "X-GitHub-Api-Version": "2022-11-28",
    })
    credentials = os.environ.get("CREDENTIALS_DIRECTORY")
    if credentials:
        token_file = Path(credentials) / "github-read-token"
        if token_file.exists():
            with token_file.open(encoding="ascii") as stream:
                token = stream.read(513).strip()
            require(len(token) <= 512 and re.fullmatch(r"github_pat_[A-Za-z0-9_]+", token),
                    "GitHub credential must be a fine-grained token")
            # urllib does not copy unredirected headers to redirect requests.
            request.add_unredirected_header("Authorization", "Bearer " + token)
    try:
        with urlopen(request, timeout=15) as response:
            require(response.geturl() == request.full_url, "Unexpected GitHub API redirect")
            return json.load(response)
    except HTTPError as error:
        if error.code == 429 or (error.code == 403 and error.headers.get("X-RateLimit-Remaining") == "0"):
            raise Blocked("GitHub API rate limit reached; retry after reset without bypassing release approval") from None
        raise


def verify_forward(prior, candidate, get=github):
    require(hex_id(prior) and hex_id(candidate) and prior != candidate, "Invalid commit comparison")
    comparison = get(f"/compare/{prior}...{candidate}?per_page=1")
    require(comparison.get("status") == "ahead" and comparison.get("behind_by") == 0
            and (comparison.get("merge_base_commit") or {}).get("sha") == prior,
            "Approved release is not a descendant of production")


def production_release(value):
    return (value.get("draft") is False and value.get("prerelease") is False
            and isinstance(value.get("published_at"), str) and bool(value["published_at"])
            and isinstance(value.get("tag_name"), str) and TAG.fullmatch(value["tag_name"]))


def latest_release(get=github):
    latest = None
    page = 1
    while True:
        releases = get(f"/releases?per_page=100&page={page}")
        for value in filter(production_release, releases):
            if latest is None or (value["published_at"], value["id"]) > (latest["published_at"], latest["id"]):
                latest = value
        if len(releases) < 100:
            return latest
        page += 1


def tag_pin(name, get):
    tag = get("/git/ref/tags/" + quote(name, safe=""))["object"]
    object_sha = tag.get("sha")
    require(hex_id(object_sha), "Invalid production tag object")
    seen = set()
    while tag["type"] == "tag":
        require(hex_id(tag["sha"]) and tag["sha"] not in seen and len(seen) < 8,
                "Invalid annotated tag chain")
        seen.add(tag["sha"])
        tag = get(f"/git/tags/{tag['sha']}")["object"]
    require(tag["type"] == "commit" and hex_id(tag["sha"]), "Invalid production tag commit")
    return object_sha, tag["sha"]


def discover_approval(published, object_sha, sha, get=github):
    workflow = get("/actions/workflows/ci.yml")
    workflow_id = workflow["id"]
    require(type(workflow_id) is int and workflow_id > 0, "Invalid CI workflow ID")
    runs = get(f"/actions/workflows/{workflow_id}/runs?branch=main&event=push&head_sha={sha}&per_page=1")
    require(runs["workflow_runs"], "No main CI push run for the production release")
    run = runs["workflow_runs"][0]
    require(run.get("status") == "completed" and run.get("conclusion") == "success",
            "Latest main CI push run did not pass")
    return {"tag": published["tag_name"], "tag_object": object_sha, "sha": sha,
            "release_id": published["id"], "workflow_id": workflow_id,
            "run_id": run["id"], "attempt": run["run_attempt"]}


def verify_github(value, get=github):
    m = manifest(value)
    published = get(f"/releases/{m['release_id']}")
    require(published.get("id") == m["release_id"] and published.get("tag_name") == m["tag"]
            and production_release(published), "Approved production release changed")
    require(tag_pin(m["tag"], get) == (m["tag_object"], m["sha"]), "Production tag moved or commit changed")
    workflow = get(f"/actions/workflows/{m['workflow_id']}")
    require(workflow.get("id") == m["workflow_id"] and workflow.get("path") == ".github/workflows/ci.yml",
            "Unexpected CI workflow")
    run = get(f"/actions/runs/{m['run_id']}")
    require(run.get("id") == m["run_id"] and run.get("workflow_id") == m["workflow_id"]
            and run.get("head_sha") == m["sha"] and run.get("head_branch") == "main"
            and run.get("event") == "push" and run.get("run_attempt") == m["attempt"]
            and run.get("status") == "completed" and run.get("conclusion") == "success"
            and all((run.get(k) or {}).get("full_name") == REPO for k in ("head_repository", "repository")),
            "Pinned main CI run did not pass")
    jobs = get(f"/actions/runs/{m['run_id']}/attempts/{m['attempt']}/jobs?per_page=100")["jobs"]
    matches = [job for job in jobs if job.get("name") == "Validate"]
    require(len(matches) == 1 and matches[0].get("conclusion") == "success",
            "Pinned Validate check did not pass")


def tree_digest(root, *, sealed=False):
    """Digest relative paths, file modes and bytes, and internal symlink targets."""
    if sealed:
        trusted(root)
    require(root.is_dir() and not root.is_symlink(), "Invalid artifact directory")
    digest = hashlib.sha256()
    for path in sorted(root.rglob("*"), key=lambda entry: entry.relative_to(root).as_posix()):
        relative = path.relative_to(root)
        if relative.parts[0] == ".git" and sealed:
            raise Blocked("Candidate artifact contains Git metadata")
        require(not any(part.startswith(".env") and part != ".env.example" for part in relative.parts),
                "Artifact contains an environment file")
        info = path.lstat()
        if sealed:
            require(info.st_uid == 0 and (path.is_symlink() or not info.st_mode & 0o022),
                    "Artifact contains mutable content")
        mode = stat.S_IMODE(info.st_mode)
        if stat.S_ISLNK(info.st_mode):
            target = os.readlink(path)
            require(not os.path.isabs(target) and path.resolve(strict=True).is_relative_to(root.resolve()),
                    "Artifact contains an escaping symlink")
            entry = ["link", relative.as_posix(), target]
        elif stat.S_ISREG(info.st_mode):
            require(not mode & 0o7000 and (not sealed or info.st_nlink == 1),
                    "Unsafe artifact file mode or hard link")
            with path.open("rb") as stream:
                entry = ["file", relative.as_posix(), mode, hashlib.file_digest(stream, "sha256").hexdigest()]
        else:
            require(stat.S_ISDIR(info.st_mode) and not mode & 0o7000, "Unsafe artifact entry")
            entry = ["directory", relative.as_posix(), mode]
        digest.update(json.dumps(entry, ensure_ascii=True, separators=(",", ":")).encode() + b"\n")
    return digest.hexdigest()
