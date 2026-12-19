"""Background render lifecycle, scope, deduplication and detached-process recovery."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

import render_jobs
from render_jobs import JobStore, execute_job


class RenderJobTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.workspace = self.root / "workspace"
        self.workspace.mkdir()
        self.revision = self.workspace / "project" / "scene" / "revisions" / "0123456789ab"
        self.revision.mkdir(parents=True)
        (self.revision / "scene.json").write_text('{"name":"test"}')
        (self.revision / "revision.json").write_text("{}")
        self.arguments = {"project":"project", "scene_id":"scene", "revision":self.revision.name,
                          "output":"color", "video":True, "frame":1}
        self.store = JobStore(self.workspace)
        self.app = self.root / "app"
        self.app.mkdir()
        for name in ("render_jobs.py", "render_worker.py"):
            shutil.copyfile(Path(render_jobs.__file__).with_name(name), self.app / name)
        (self.app / "server.py").write_text('''import json,time
from pathlib import Path
def perform_render_job(arguments, progress):
    progress({"phase":"rendering","frame":1,"total_frames":3,"percent":33})
    if arguments.get("fail"):
        raise RuntimeError("SECRET_NOT_FOR_CHAT")
    time.sleep(arguments.get("delay",.15))
    Path(arguments["_progress_file"]).write_text(json.dumps({"phase":"encoding","frame":3,"total_frames":3,"percent":100}))
    time.sleep(.15)
    return {"artifacts":{"video":{"path":"finished.mp4"}},"download":{"name":"finished.mp4"}}
''')

    def start(self, **changes):
        with patch.object(render_jobs, "__file__", str(self.app / "render_jobs.py")):
            return self.store.start(self.revision, {**self.arguments, **changes})

    def finish(self, job_id, timeout=5):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            result = self.store.get(self.revision, job_id)
            if result["status"] not in render_jobs.ACTIVE:
                return result
            time.sleep(.03)
        self.fail("Background render did not finish")

    def test_start_returns_before_completion_and_worker_persists_result_for_a_new_store(self):
        started = time.monotonic()
        first = self.start(delay=1)
        self.assertLess(time.monotonic()-started, .8)
        self.assertEqual(first["status"], "queued")
        self.assertNotIn("pid", first)
        self.assertNotIn("_progress_file", first["request"])
        completed = self.finish(first["job_id"])
        self.assertEqual(completed["status"], "succeeded")
        self.assertEqual(completed["progress"]["percent"], 100)
        self.assertEqual(completed["result"]["download"]["name"], "finished.mp4")
        reopened = JobStore(self.workspace).get(self.revision, first["job_id"])
        self.assertEqual(reopened, completed)
        self.assertEqual(json.loads((self.revision / "scene.json").read_text()), {"name":"test"})

    def test_duplicate_live_request_reuses_job_and_new_finished_request_can_render_again(self):
        first = self.start(delay=.3)
        duplicate = self.start(delay=.3)
        self.assertEqual(first["job_id"], duplicate["job_id"])
        self.assertTrue(duplicate["deduplicated"])
        self.finish(first["job_id"])
        second = self.start(delay=.3)
        self.assertNotEqual(first["job_id"], second["job_id"])
        self.finish(second["job_id"])

    def test_running_cap_rejects_excess_workers_across_variants(self):
        first = self.start(delay=.5)
        second = self.start(delay=.5, output="depth")
        with self.assertRaisesRegex(ValueError,"em andamento"):
            self.start(delay=.5, output="clay")
        self.finish(first["job_id"])
        self.finish(second["job_id"])

    def test_failure_never_leaks_renderer_exception_and_allows_another_request(self):
        first = self.start(fail=True)
        failed = self.finish(first["job_id"])
        self.assertEqual(failed["status"],"failed")
        self.assertEqual(failed["error"]["code"],"render_failed")
        self.assertNotIn("SECRET_NOT_FOR_CHAT",json.dumps(failed))
        self.assertNotIn("result",failed)
        retry = self.start()
        self.assertEqual(self.finish(retry["job_id"])["status"],"succeeded")

    def test_process_is_detached_from_the_short_lived_request_process(self):
        payload = json.dumps(self.arguments)
        launcher = self.app / "launch.py"
        launcher.write_text('''import json,sys
from pathlib import Path
from render_jobs import JobStore
print(json.dumps(JobStore(Path(sys.argv[1])).start(Path(sys.argv[2]),{**json.loads(sys.argv[3]),"delay":.5})),flush=True)
''')
        result = subprocess.run([sys.executable,str(launcher),str(self.workspace),str(self.revision),payload],
                                capture_output=True,text=True,check=True,timeout=3)
        started = json.loads(result.stdout)
        self.assertEqual(self.finish(started["job_id"])["status"],"succeeded")

    def test_dead_or_reused_pid_becomes_interrupted_without_signalling_any_process(self):
        first = self.start(delay=.2)
        self.finish(first["job_id"])
        path = self.revision / "jobs" / first["job_id"] / "job.json"
        record = json.loads(path.read_text())
        record.update(status="running",pid=os.getpid(),process_identity="not-this-process",heartbeat_at=time.time())
        path.write_text(json.dumps(record))
        with patch("os.kill",side_effect=AssertionError("Must never signal a PID")),patch("render_jobs._identity",return_value="actual-process"):
            interrupted = self.store.get(self.revision,first["job_id"])
        self.assertEqual(interrupted["status"],"interrupted")
        self.assertIn("nova exportação",interrupted["error"]["message"])
        self.assertEqual(self.store.get(self.revision,first["job_id"])["status"],"interrupted")

    def test_stale_lease_with_unknown_process_does_not_block_future_exports(self):
        first = self.start()
        self.finish(first["job_id"])
        path = self.revision / "jobs" / first["job_id"] / "job.json"
        record = json.loads(path.read_text())
        record.update(status="running",pid=999999999,process_identity=None,heartbeat_at=time.time()-60)
        path.write_text(json.dumps(record))
        with patch("render_jobs._identity",return_value=None):
            self.assertEqual(self.store.get(self.revision,first["job_id"])["status"],"interrupted")
        retry = self.start()
        self.assertEqual(self.finish(retry["job_id"])["status"],"succeeded")

    def test_foreign_container_uses_heartbeat_instead_of_comparing_its_local_pid(self):
        first = self.start()
        self.finish(first["job_id"])
        path = self.revision / "jobs" / first["job_id"] / "job.json"
        record = json.loads(path.read_text())
        record.update(status="running",pid=os.getpid(),process_identity="worker-in-other-container",
                      executor_identity="another-process-namespace",heartbeat_at=time.time())
        path.write_text(json.dumps(record))
        with patch("render_jobs._identity",side_effect=AssertionError("Do not inspect a foreign namespace's PID")):
            active = self.store.get(self.revision,first["job_id"])
        self.assertEqual(active["status"],"running")
        self.assertNotIn("executor_identity",active)
        # A disconnected/terminated container eventually relinquishes its active slot.
        record["heartbeat_at"] = time.time()-60
        path.write_text(json.dumps(record))
        with patch("render_jobs._identity",side_effect=AssertionError("Do not inspect a foreign namespace's PID")):
            expired = self.store.get(self.revision,first["job_id"])
        self.assertEqual(expired["status"],"interrupted")

    def test_same_executor_matching_process_is_not_interrupted_after_host_sleep(self):
        first = self.start()
        self.finish(first["job_id"])
        path = self.revision / "jobs" / first["job_id"] / "job.json"
        record = json.loads(path.read_text())
        record.update(status="running",pid=os.getpid(),process_identity="same-worker",heartbeat_at=time.time()-60)
        path.write_text(json.dumps(record))
        with patch("render_jobs._identity",return_value="same-worker"):
            self.assertEqual(self.store.get(self.revision,first["job_id"])["status"],"running")

    def test_old_identity_format_uses_heartbeat_until_it_expires(self):
        first = self.start()
        self.finish(first["job_id"])
        path = self.revision / "jobs" / first["job_id"] / "job.json"
        record = json.loads(path.read_text())
        record.update(status="running",process_identity="old-command-hash",heartbeat_at=time.time())
        record.pop("process_identity_version")
        path.write_text(json.dumps(record))
        with patch("render_jobs._identity",side_effect=AssertionError("Identity formats are incompatible")):
            self.assertEqual(self.store.get(self.revision,first["job_id"])["status"],"running")

    def test_live_progress_file_is_validated_and_cannot_claim_completion_early(self):
        first = self.start(delay=.5)
        path = self.revision / "jobs" / first["job_id"] / "progress.json"
        path.write_text(json.dumps({"phase":"encoding","frame":3,"total_frames":3,"percent":100,"private":"not returned"}))
        active = self.store.get(self.revision,first["job_id"])
        self.assertEqual(active["progress"],{"phase":"encoding","frame":3,"total_frames":3,"percent":99})
        path.write_text('{"phase":"encoding","percent":NaN}')
        self.assertNotIn("NaN",json.dumps(self.store.get(self.revision,first["job_id"]),allow_nan=False))
        self.finish(first["job_id"])

    def test_scope_and_symlink_guards_reject_foreign_jobs_before_reading_them(self):
        for changes in ({"scene_id":"../scene"},{"revision":"000000000000"},{"project":"../project"},{"frame":True},{"output":"unknown"},{"_progress_file":"/tmp/secret"}):
            with self.subTest(changes=changes),self.assertRaises(ValueError):
                self.start(**changes)
        first = self.start()
        self.finish(first["job_id"])
        for job_id in ("../outside", "not-a-job",first["job_id"][:-1]):
            with self.assertRaises(ValueError):self.store.get(self.revision,job_id)
        foreign = self.workspace / "project" / "other-scene" / "revisions" / self.revision.name
        foreign.mkdir(parents=True)
        (foreign/"scene.json").write_text("{}");(foreign/"revision.json").write_text("{}")
        (foreign/"jobs").symlink_to(self.revision/"jobs",target_is_directory=True)
        with self.assertRaisesRegex(ValueError,"vínculos simbólicos"):
            self.store.get(foreign,first["job_id"])

    def test_heartbeat_keeps_long_running_callback_alive(self):
        first = self.start()
        self.finish(first["job_id"])
        path = self.revision / "jobs" / first["job_id"] / "job.json"
        record = json.loads(path.read_text())
        record["status"]="queued";path.write_text(json.dumps(record))
        def runner(arguments,progress):
            time.sleep(.25)
            during = json.loads(path.read_text())
            self.assertEqual(during["status"],"running")
            self.assertGreater(during["heartbeat_at"],started)
            return {"done":True}
        started = time.time()
        with patch.object(render_jobs,"HEARTBEAT_SECONDS",.05):
            execute_job(self.workspace,self.revision,first["job_id"],runner)
        self.assertEqual(self.store.get(self.revision,first["job_id"])["status"],"succeeded")


def test_temporary_render_expiry_is_per_job_and_stops_running_worker():
    store = render_jobs.TemporaryJobs(lifetime=60)
    def waiting(job):
        job.stop.wait(10)
        job.checkpoint()
    try:
        a = store.start("a","p","check",lambda _: None,waiting)
        b = store.start("a","p","check",lambda _: None,lambda _: {"ok":True})
        assert b.done.wait(2)
        a.deadline = time.monotonic()
        with unittest.TestCase().assertRaises(ValueError):
            store.get("a","p",a.job_id)
        assert a.done.wait(2) and not a.root.exists()
        assert b.status == "succeeded" and b.root.is_dir()
        assert store.get("a","p",b.job_id) is b
    finally:
        store.shutdown()
    assert not b.root.exists()
