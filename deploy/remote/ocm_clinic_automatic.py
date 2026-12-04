"""Discover one GitHub release and prepare it for the existing transaction."""
import tarfile
from pathlib import PurePosixPath

from ocm_clinic_authorize import discover_approval, github, latest_release, manifest, require, tag_pin, verify_github

ARCHIVE_LIMIT = 2 * 1024**3
UNBUILT = "0" * 64


class BuildEntry(tarfile.TarInfo):
    def _proc_pax(self, archive):
        require(self.size <= 65536, "Build export has oversized metadata")
        return super()._proc_pax(archive)

    def _proc_gnulong(self, archive):
        require(self.size <= 65536, "Build export has oversized metadata")
        return super()._proc_gnulong(archive)


def extract_build(archive, target):
    """Extract a bounded worker export into a private root-owned directory."""
    require(archive.stat().st_size <= ARCHIVE_LIMIT, "Build export exceeds the size limit")
    with tarfile.open(archive, mode="r:", tarinfo=BuildEntry) as stream:
        members = {}
        contents_size = 0
        for entry in stream:
            path = PurePosixPath(entry.name)
            if path == PurePosixPath(".") and entry.isdir():
                continue
            require(path != PurePosixPath(".") and not path.is_absolute()
                    and not {"..", ".git"}.intersection(path.parts)
                    and path not in members and (entry.isfile() or entry.isdir() or entry.issym())
                    and not entry.sparse and entry.size >= 0, "Unsafe build export entry")
            contents_size += entry.size
            require(len(members) < 150_000 and contents_size <= ARCHIVE_LIMIT,
                    "Build export exceeds extraction limits")
            members[path] = entry
        for path in members:
            require(all(parent not in members or members[parent].isdir() for parent in path.parents),
                    "Build export has a non-directory ancestor")
        # The filter strips ownership and rejects links escaping the destination.
        stream.extractall(target, members=members.values(), filter="data")
        directories = {parent for path in members for parent in path.parents}
        directories.update(path for path, entry in members.items() if entry.isdir())
        for directory in directories - {PurePosixPath(".")}:
            (target / directory).chmod(0o755)


def run_automatic(host, deployment, get=github):
    pending = host.pending()
    if pending is not None:
        require(pending["manifest"] is not None, "Pending supervised rollback requires explicit recovery")
        pinned = manifest(pending["manifest"])
        require(host.automatic_attempt(pinned["sha"]) == pinned,
                "Pending supervised transaction requires explicit recovery")
        deployment.recover()
        host.discard_automatic_artifact(pinned["sha"])
        print("Recovered automatic transaction")
        return

    published = latest_release(get)
    if published is None:
        print("No published production release")
        return
    object_sha, sha = tag_pin(published["tag_name"], get)
    before = host.production()
    prior = before["current"]
    if sha == prior["sha"]:
        host.verify_live(prior)
        print("Already deployed")
        return
    attempt = host.automatic_attempt(sha)
    if attempt is not None:
        host.discard_automatic_artifact(sha)
        print(f"Already attempted {sha}; publish a new commit to deploy")
        return

    host.check_forward(prior, {"sha": sha})
    approval = manifest({**discover_approval(published, object_sha, sha, get), "digest": UNBUILT})
    verify_github(approval, get)
    deployment.prune()
    deployment.candidate_port(host.production(), sha)
    host.write_automatic_attempt(approval)
    try:
        approval = host.build_automatic(prior, approval)
        if deployment.deploy(approval):
            print(f"Deployment committed for {sha}")
    finally:
        host.discard_automatic_artifact(sha)
