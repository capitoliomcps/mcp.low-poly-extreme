"""Detached, revision-scoped render jobs shared by text-only MCP clients."""

from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import math
import os
from pathlib import Path
import re
import socket
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from uuid import uuid4


ACTIVE = {"queued", "running"}
TERMINAL = {"succeeded", "failed", "interrupted"}
JOB_ID = re.compile(r"[0-9a-f]{32}")
SLUG = re.compile(r"[a-z0-9][a-z0-9_-]{0,47}")
REVISION = re.compile(r"[0-9a-f]{12}")
HEARTBEAT_SECONDS = 5
LEASE_SECONDS = 30
PROCESS_IDENTITY_VERSION = "birth/1"


def _now():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def _plain(path):
    path = Path(path)
    if not path.is_absolute() or ".." in path.parts or path != path.resolve():
        raise ValueError("O caminho da renderização precisa ser absoluto e sem vínculos simbólicos.")
    return path


def _invalid_number(_):
    raise ValueError("Número não finito no registro de renderização.")


def _json(path):
    path = _plain(path)
    if path.stat().st_size > 1024 * 1024:
        raise ValueError("Registro de renderização inválido.")
    value = json.loads(path.read_text(encoding="utf-8"), parse_constant=_invalid_number)
    if not isinstance(value, dict):
        raise ValueError("Registro de renderização inválido.")
    return value


def _write(path, value):
    path = _plain(path)
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", prefix=".job-", dir=path.parent, delete=False) as handle:
        temporary = Path(handle.name)
        json.dump(value, handle, ensure_ascii=False, allow_nan=False)
        handle.write("\n")
    try:
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


@contextmanager
def _lock(directory):
    descriptor = os.open(_plain(directory), os.O_RDONLY | os.O_DIRECTORY)
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX)
        yield
    finally:
        os.close(descriptor)


def _identity(pid):
    """A reused PID must not keep a dead job alive. This never signals a process."""
    if type(pid) is not int or pid <= 0:
        return None
    try:
        proc = Path("/proc") / str(pid)
        if Path("/proc/self/stat").exists():
            stat = (proc / "stat").read_text().rsplit(")", 1)[1].split()
            if stat[0] == "Z":
                return None
            value = stat[19].encode()
        else:
            # macOS framework Python re-execs Python.app after Popen returns. Its
            # command line changes, but the kernel process birth time stays stable.
            result = subprocess.run(["ps", "-p", str(pid), "-o", "lstart="],
                                    capture_output=True, timeout=2, check=False,
                                    env={**os.environ, "LC_ALL": "C", "TZ": "UTC"})
            value = result.stdout.strip() if result.returncode == 0 else b""
        return hashlib.sha256(value).hexdigest() if value else None
    except (OSError, subprocess.TimeoutExpired, IndexError):
        return None


def _executor_identity():
    """PIDs are comparable only within the same host boot and process namespace."""
    values = [socket.gethostname()]
    for name in ("/proc/sys/kernel/random/boot_id", "/proc/self/ns/pid"):
        try:
            path = Path(name)
            values.append(os.readlink(path) if path.is_symlink() else path.read_text().strip())
        except OSError:
            values.append("")
    return hashlib.sha256("\0".join(values).encode()).hexdigest()


def _request(revision_dir, arguments, scene_source=None):
    if not isinstance(arguments, dict) or any(key.startswith("_") for key in arguments):
        raise ValueError("Parâmetros de renderização inválidos.")
    for key, pattern in (("project", SLUG), ("scene_id", SLUG), ("revision", REVISION)):
        if not isinstance(arguments.get(key), str) or not pattern.fullmatch(arguments[key]):
            raise ValueError("Identificação do projeto, cena ou revisão inválida.")
    if arguments.get("output") not in {"color", "clay", "depth", "wire", "clean", "regions", "ids"} or type(arguments.get("video")) is not bool:
        raise ValueError("Informe output=color/clay/depth/wire/clean/regions/ids e video=true/false.")
    if type(arguments.get("frame")) is not int or not 1 <= arguments["frame"] <= 1800:
        raise ValueError("Informe um quadro válido para renderizar.")
    if revision_dir.name != arguments["revision"] or revision_dir.parent.name != "revisions" or revision_dir.parent.parent.name != arguments["scene_id"]:
        raise ValueError("A revisão não corresponde à cena da renderização.")
    if scene_source is None and (not _plain(revision_dir / "revision.json").is_file()
                                 or not _plain(revision_dir / "scene.json").is_file()):
        raise ValueError("Revisão não encontrada para renderizar.")
    # Reject non-JSON and non-finite values before spawning an expensive worker.
    encoded = json.dumps(arguments, sort_keys=True, separators=(",", ":"), allow_nan=False)
    if len(encoded) > 16000:
        raise ValueError("Parâmetros de renderização grandes demais.")
    return json.loads(encoded)


def _progress(value):
    if not isinstance(value, dict) or value.get("phase") not in {"queued", "preparing", "rendering", "encoding", "publishing", "completed", "failed", "interrupted"}:
        return None
    result = {"phase": value["phase"]}
    percent = value.get("percent")
    if type(percent) in (int, float) and math.isfinite(percent) and 0 <= percent <= 100:
        result["percent"] = percent
    for key in ("frame", "total_frames"):
        if type(value.get(key)) is int and 0 <= value[key] <= 1800:
            result[key] = value[key]
    if result.get("frame", 0) > result.get("total_frames", 1800):
        return None
    return result


class JobStore:
    def __init__(self, workspace, max_concurrent=2, *, scene_source=None):
        self.workspace = _plain(workspace)
        self.scene_source = scene_source
        if type(max_concurrent) is not int or not 1 <= max_concurrent <= 4:
            raise ValueError("Use de 1 a 4 renderizações simultâneas.")
        self.max_concurrent = max_concurrent

    def _registry(self):
        path = _plain(self.workspace / ".render-jobs")
        path.mkdir(parents=True, exist_ok=True)
        return path

    def _path(self, revision_dir, job_id):
        if not isinstance(job_id, str) or not JOB_ID.fullmatch(job_id):
            raise ValueError("Identificador de renderização inválido.")
        return _plain(_plain(revision_dir) / "jobs" / job_id / "job.json")

    def _read(self, revision_dir, job_id):
        path = self._path(revision_dir, job_id)
        if not path.is_file():
            raise ValueError("Renderização não encontrada nesta revisão.")
        record = _json(path)
        if record.get("job_id") != job_id or record.get("status") not in ACTIVE | TERMINAL:
            raise ValueError("Registro de renderização inválido.")
        request = _request(revision_dir, record["request"], self.scene_source)
        if self.scene_source is not None:
            self.scene_source(revision_dir, request)
        return path, record

    def _recover(self, path, record):
        if record["status"] not in ACTIVE:
            return record
        identity = record.get("process_identity")
        same_executor = (record.get("executor_identity") == _executor_identity()
                         and record.get("process_identity_version") == PROCESS_IDENTITY_VERSION)
        observed = _identity(record.get("pid")) if same_executor else None
        # Some desktop permission profiles cannot inspect process identities. A fresh
        # worker heartbeat still proves progress; an expired lease never relies on a PID alone.
        lease = time.time() - record.get("heartbeat_at", 0)
        if observed is not None and identity is not None and observed == identity:
            return record
        if (observed is None or identity is None) and lease <= LEASE_SECONDS:
            return record
        with _lock(path.parent):
            current = _json(path)
            if current["status"] in ACTIVE:
                current.update(status="interrupted", updated_at=_now(), progress={"phase": "interrupted"},
                               error={"code": "worker_interrupted", "message": "A renderização foi interrompida. Inicie uma nova exportação para tentar novamente."})
                _write(path, current)
            return current

    def _public(self, path, record, deduplicated=False):
        progress = _progress(record.get("progress")) or {"phase": record["status"]}
        if record["status"] in ACTIVE:
            candidate = _plain(path.parent / "progress.json")
            if candidate.is_file():
                try:
                    progress = _progress(_json(candidate)) or progress
                except (OSError, ValueError):
                    pass
            if progress.get("percent", 0) >= 100:
                progress["percent"] = 99
            if progress["phase"] == "completed":
                progress["phase"] = "publishing"
        result = {"job_id": record["job_id"], **{key: record["request"][key] for key in ("project", "scene_id", "revision", "output", "video", "frame")},
                  "request": record["request"], "status": record["status"], "progress": progress,
                  "created_at": record["created_at"], "updated_at": record["updated_at"], "deduplicated": deduplicated}
        for key in ("result", "error"):
            if key in record:
                result[key] = record[key]
        return result

    def get(self, revision_dir, job_id):
        revision_dir = _plain(revision_dir)
        path, record = self._read(revision_dir, job_id)
        return self._public(path, self._recover(path, record))

    def start(self, revision_dir, arguments):
        revision_dir = _plain(revision_dir)
        arguments = _request(revision_dir, arguments, self.scene_source)
        scene = self.scene_source(revision_dir, arguments) if self.scene_source else (revision_dir / "scene.json").read_bytes()
        fingerprint = hashlib.sha256(json.dumps(arguments, sort_keys=True).encode() + scene).hexdigest()
        registry = self._registry()
        index_path = _plain(registry / "index.json")
        with _lock(registry):
            index = _json(index_path) if index_path.exists() else {}
            active = []
            active_index = {}
            for job_id, entry in index.items():
                try:
                    other_revision = _plain(entry["revision_dir"])
                    path, record = self._read(other_revision, job_id)
                    record = self._recover(path, record)
                except (OSError, ValueError, KeyError, TypeError):
                    continue
                if record["status"] in ACTIVE:
                    active.append(record)
                    active_index[job_id] = entry
                    if record["fingerprint"] == fingerprint and other_revision == revision_dir:
                        return self._public(path, record, True)
            if len(active) >= self.max_concurrent:
                raise ValueError("Já há renderizações em andamento. Consulte o andamento e aguarde uma terminar antes de iniciar outra.")
            job_id = uuid4().hex
            path = self._path(revision_dir, job_id)
            path.parent.mkdir(parents=True)
            record = {"version": "render-job/1", "job_id": job_id, "request": arguments, "fingerprint": fingerprint,
                      "status": "queued", "progress": {"phase": "queued", "percent": 0},
                      "created_at": _now(), "updated_at": _now(), "heartbeat_at": time.time(),
                      "executor_identity": _executor_identity(), "process_identity_version": PROCESS_IDENTITY_VERSION}
            with _lock(path.parent):
                _write(path, record)
                active_index[job_id] = {"revision_dir": str(revision_dir)}
                _write(index_path, active_index)
                environment = {key: value for key, value in os.environ.items() if key.startswith(("LOW_POLY_", "PYTHON")) or key in {
                    "PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "VIRTUAL_ENV", "PLAYWRIGHT_BROWSERS_PATH", "XDG_CACHE_HOME", "SYSTEMROOT", "WINDIR", "USERPROFILE", "APPDATA"}}
                environment["LOW_POLY_WORKSPACE_DIR"] = str(self.workspace)
                try:
                    process = subprocess.Popen([sys.executable, "-B", str(Path(__file__).with_name("render_worker.py")),
                        "--workspace", str(self.workspace), "--revision-dir", str(revision_dir), "--job-id", job_id],
                        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                        start_new_session=True, close_fds=True, env=environment)
                    record.update(pid=process.pid, process_identity=_identity(process.pid))
                    _write(path, record)
                    threading.Thread(target=process.wait, daemon=True).start()
                except OSError:
                    record.update(status="failed", updated_at=_now(), progress={"phase": "failed"},
                                  error={"code": "worker_start_failed", "message": "Não foi possível iniciar o processo de renderização."})
                    _write(path, record)
            return self._public(path, record)


def execute_job(workspace, revision_dir, job_id, runner, *, scene_source=None):
    """Worker entry point. runner is synchronous; the heartbeat remains independent of it."""
    store = JobStore(workspace, scene_source=scene_source)
    path, _ = store._read(_plain(revision_dir), job_id)
    with _lock(path.parent):
        record = _json(path)
        if record["status"] != "queued":
            return
        record.update(status="running", pid=os.getpid(), process_identity=_identity(os.getpid()), executor_identity=_executor_identity(),
                      process_identity_version=PROCESS_IDENTITY_VERSION,
                      heartbeat_at=time.time(), updated_at=_now(), progress={"phase": "preparing", "percent": 0})
        _write(path, record)
    stop = threading.Event()

    def update(progress=None):
        with _lock(path.parent):
            current = _json(path)
            if current["status"] != "running":
                return
            current.update(heartbeat_at=time.time(), updated_at=_now())
            if progress is not None:
                checked = _progress(progress)
                if checked is None:
                    raise ValueError("Andamento de renderização inválido.")
                current["progress"] = checked
            _write(path, current)

    def heartbeat():
        while not stop.wait(HEARTBEAT_SECONDS):
            try:
                update()
            except (OSError, ValueError):
                return

    thread = threading.Thread(target=heartbeat, daemon=True)
    thread.start()
    try:
        arguments = {**record["request"], "_progress_file": str(path.parent / "progress.json")}
        result = runner(arguments, update)
        json.dumps(result, allow_nan=False)
        with _lock(path.parent):
            current = _json(path)
            if current["status"] == "running":
                current.update(status="succeeded", result=result, updated_at=_now(), heartbeat_at=time.time(),
                               progress={"phase": "completed", "percent": 100})
                _write(path, current)
    except Exception:
        # Renderer stderr may contain arbitrary scene text or credentials. Keep failures useful without echoing it.
        with _lock(path.parent):
            current = _json(path)
            if current["status"] == "running":
                current.update(status="failed", updated_at=_now(), progress={"phase": "failed"},
                               error={"code": "render_failed", "message": "A exportação falhou. Confira as dependências de renderização e tente novamente; a revisão foi preservada."})
                _write(path, current)
    finally:
        stop.set()
        thread.join(timeout=HEARTBEAT_SECONDS + 1)


# A preview has no revision folder or durable receipt. Keep the registry local
# to this MCP server and use private system temp space, never the project.
class TemporaryRender:
    def __init__(self, owner, project, kind, lifetime):
        self.job_id, self.owner = uuid4().hex, owner
        self.project, self.kind = project, kind
        self.created_at = _now()
        self.deadline = time.monotonic() + lifetime
        self.expires_at = datetime.fromtimestamp(time.time() + lifetime, timezone.utc).isoformat()
        self.stop = threading.Event()
        self.done = threading.Event()
        self.status, self.progress = "queued", {"phase": "queued", "percent": 0}
        self.error = self.result = None
        self.root = Path(tempfile.mkdtemp(prefix="low-poly-take-")).resolve()

    def cleanup(self):
        if self.root.exists():
            shutil.rmtree(self.root)

    def checkpoint(self):
        if self.stop.is_set() or time.monotonic() >= self.deadline:
            raise InterruptedError()

    def node(self, script, *args):
        """Cancel the process group even while the renderer is preparing."""
        self.checkpoint()
        root = Path(__file__).resolve().parent
        env = {k: v for k, v in os.environ.items() if k in {
            "PATH", "HOME", "LANG", "LC_ALL", "PLAYWRIGHT_BROWSERS_PATH", "XDG_CACHE_HOME",
            "LOW_POLY_LIBRARY_DIR", "LOW_POLY_CHROMIUM_PATH"}}
        env["TMPDIR"] = str(self.root)
        with subprocess.Popen([os.environ.get("LOW_POLY_NODE") or "node", root/"scripts"/script, *args],
                              cwd=root, env=env, start_new_session=True, stdin=subprocess.DEVNULL,
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) as process:
            try:
                while process.poll() is None:
                    self.stop.wait(.1)
                    self.checkpoint()
                    path = self.root / "progress.json"
                    if path.exists() and (value := _progress(_json(path))):
                        self.progress = value
                if process.returncode:
                    raise RuntimeError("Renderer failed")
            finally:
                if process.poll() is None:
                    import signal
                    try:
                        os.killpg(process.pid, signal.SIGTERM)
                        process.wait(timeout=3)
                    except subprocess.TimeoutExpired:
                        os.killpg(process.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass


class TemporaryLimit(ValueError):
    """No free render worker or evidence slot."""


class TemporaryJobs:
    """Only the worker deletes a live directory. A terminal state is a cleanup barrier."""
    def __init__(self, lifetime=900, concurrent=2, capacity=16):
        self.lock = threading.RLock()
        self.entries = {}
        self.lifetime, self.concurrent, self.capacity = lifetime, concurrent, capacity

    def expire(self, job):
        with self.lock:
            if self.entries.pop(job.job_id, None) is job:
                job.stop.set()
                job.timer.cancel()
                if job.done.is_set():
                    job.cleanup()

    def get(self, owner, project, job_id):
        with self.lock:
            job = self.entries.get(job_id)
            if job and job.deadline <= time.monotonic():
                self.expire(job)
                job = None
            if not job or job.owner != owner or job.project != project:
                raise ValueError("Trabalho ausente ou expirado neste projeto e conexão.")
            return job

    def start(self, owner, project, kind, prepare, run):
        with self.lock:
            for j in list(self.entries.values()):
                if time.monotonic() >= j.deadline:
                    self.expire(j)
            if sum(j.status in ACTIVE for j in self.entries.values()) >= self.concurrent:
                raise TemporaryLimit("Limite de trabalhos simultâneos. Aguarde a conclusão ou cancele um trabalho ativo.")
            if len(self.entries) >= self.capacity:
                # A failed or interrupted job retains only a status receipt. Never evict a valid proof.
                released = next((j for j in self.entries.values()
                                 if j.done.is_set() and j.status in {"failed", "interrupted"}), None)
                if not released:
                    raise TemporaryLimit("Limite de provas temporárias. Aguarde a expiração de uma prova.")
                self.expire(released)
            job = TemporaryRender(owner, project, kind, self.lifetime)
            try:
                prepare(job)
                self.entries[job.job_id] = job
                job.timer = threading.Timer(self.lifetime, self.expire, [job])
                job.timer.daemon = True
                job.timer.start()
                threading.Thread(target=self._work, args=(job, run), daemon=True).start()
            except Exception:
                self.expire(job)
                job.cleanup()
                raise
            return job

    def _work(self, job, run):
        with self.lock:
            job.status, job.progress = "running", {"phase": "preparing", "percent": 0}
        result, error = None, None
        try:
            job.checkpoint()
            result = run(job)
            json.dumps(result, allow_nan=False)
        except Exception as exc:
            error = getattr(exc, "take_error", None) or {
                "code": "RENDER_FAILED", "message": "Falha na captura. Confira recursos e Chromium."}
        finally:
            with self.lock:
                if job.stop.is_set() or time.monotonic() >= job.deadline:
                    job.status = "interrupted"
                elif error:
                    job.status, job.error = "failed", error
                else:
                    job.status, job.result = "succeeded", result
                if job.status != "succeeded":
                    job.cleanup()
                job.progress = ({"phase": "completed", "percent": 100}
                                if job.status == "succeeded" else {"phase": job.status})
                job.done.set()

    def shutdown(self):
        with self.lock:
            jobs = list(self.entries.values())
            for job in jobs:
                self.expire(job)
        for job in jobs:
            job.done.wait(5)
