"""Single supervised deployment transaction. Adapter methods are idempotent."""
import time
from copy import deepcopy

from ocm_clinic_authorize import Blocked, PORTS, manifest, release, require, state


class Interrupted(Exception):
    pass


class Deployment:
    def __init__(self, host, retention_seconds):
        self.host = host
        self.retention_seconds = retention_seconds

    def recover(self, *, resume=True):
        h = self.host
        journal = h.pending()
        if journal is None:
            return False
        require(set(journal) == {"before", "after", "manifest", "phase"}
                and journal["phase"] in {"planned", "switch", "rollback"}, "Invalid deployment journal")
        before, after = state(journal["before"]), state(journal["after"])
        approval = journal["manifest"]
        prior, candidate = before["current"], after["current"]
        require(after["previous"] == prior, "Mismatched deployment journal")
        if approval is None:
            require(before["previous"] == candidate and after["retired"] == before["retired"],
                    "Mismatched rollback journal")
        else:
            manifest(approval)
            require(all(candidate[k] == approval[k] for k in ("sha", "digest", "tag"))
                    and not candidate["legacy"], "Mismatched deployment manifest")
        actual = h.production()
        require(actual in (before, after), "Production state outside pending transaction")
        require(h.upstream() in (prior, candidate), "Unexpected upstream; preserve both processes")
        if actual == after:
            h.verify_live(candidate)
            h.clear_pending()
            return True
        if resume and approval is not None and journal["phase"] == "switch":
            try:
                h.verify_live(candidate)
            except Blocked:
                pass
            else:
                h.check_schema(prior, candidate)
                h.write_production(after)
                h.clear_pending()
                return True
        if journal["phase"] != "planned" or h.upstream() != prior:
            # Both journal releases must still match the applied schema before
            # a reload can send traffic back to the previous process.
            h.check_artifact_schema(candidate, prior)
            h.check_applied(candidate if prior["legacy"] else prior)
            h.verify_candidate(prior)
            journal["phase"] = "rollback"
            h.write_pending(journal)
            # Reload even if the file already names the prior release; the
            # last crash could have occurred after rename but before reload.
            h.switch(prior)
        h.verify_live(prior)
        if approval is not None:
            h.remove_process(candidate)
            h.save_pm2()
        if actual != before:
            h.write_production(before)
        h.clear_pending()
        return True

    def rollback(self):
        h = self.host
        require(h.pending() is None, "Pending deployment; supervised recovery required")
        before = h.production()
        prior, target = before["current"], before["previous"]
        require(target is not None, "No previous release is retained")
        # The currently serving process may have failed. Verify the trusted
        # configured identity and independently test the rollback target.
        require(h.upstream() == prior, "Unexpected production upstream")
        h.verify_candidate(target)
        h.check_artifact_schema(prior, target)
        h.check_applied(prior if target["legacy"] else target)
        after = {**before, "current": target, "previous": prior}
        try:
            h.write_pending({"before": before, "after": after, "manifest": None, "phase": "switch"})
            h.switch(target)
            h.verify_live(target)
            h.save_pm2()
            h.write_production(after)
            h.clear_pending()
        except (Exception, KeyboardInterrupt):
            self.recover(resume=False)
            raise

    def candidate_port(self, before, sha):
        prior = before["current"]
        # A rollback is a distinct operation; do not stage a known prior SHA
        # or reuse its PM2 identity in this transaction.
        reserved = [item["release"] for item in before["retired"]]
        if before["previous"]:
            reserved.append(before["previous"])
        require(sha not in {r["sha"] for r in reserved}, "Release already retained; use manual rollback review")
        busy = self.host.ports() | {r["port"] for r in [prior, *reserved]}
        port = next((p for p in PORTS if p not in busy), None)
        require(port is not None, "No unoccupied candidate port")
        return port

    def deploy(self, approval):
        h = self.host
        require(h.pending() is None, "Pending deployment; supervised recovery required")
        before = h.production()
        prior = before["current"]
        h.verify_live(prior)
        m = manifest(approval)
        if m["sha"] == prior["sha"]:
            return False
        port = self.candidate_port(before, m["sha"])
        h.verify_approval(m)
        h.check_forward(prior, m)
        h.verify_artifact(m)
        h.check_schema(prior, m)
        candidate = release({**{k: m[k] for k in ("sha", "digest", "tag")}, "port": port, "legacy": False})
        after = deepcopy(before)
        if before["previous"]:
            after["retired"].append({"release": before["previous"],
                                     "after": int(time.time()) + self.retention_seconds})
        after.update(current=candidate, previous=prior)
        journal = {"before": before, "after": after, "manifest": m, "phase": "planned"}
        try:
            h.write_pending(journal)
            h.start(candidate)
            h.verify_candidate(candidate)
            h.save_pm2()
            h.backup(candidate)
            h.verify_approval(m)
            h.verify_candidate(candidate)
            h.verify_live(prior)
            journal["phase"] = "switch"
            h.write_pending(journal)
            h.switch(candidate)
            h.verify_live(candidate)
            h.write_production(after)
            h.clear_pending()
        except (Exception, KeyboardInterrupt):
            # If recovery fails, keep its journal and every possibly routed
            # process. SIGKILL/reboot instead uses the same explicit recovery.
            self.recover(resume=False)
            raise
        return True

    def prune(self):
        h = self.host
        require(h.pending() is None, "Pending deployment; supervised recovery required")
        current = h.production()
        h.verify_live(current["current"])
        expired = [entry for entry in current["retired"] if entry["after"] <= time.time()]
        for entry in expired:
            h.remove_retired(entry["release"])
            h.save_pm2()
            current["retired"].remove(entry)
            h.write_production(current)
        return len(expired)
