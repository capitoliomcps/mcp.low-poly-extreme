"""Persistent project locations and a directory-only picker shared by MCP clients."""

import fcntl
import json
import os
from pathlib import Path
import tempfile
import subprocess
import threading
from contextlib import contextmanager

from pydantic import TypeAdapter

from scene_spec import Slug


def _slug(project: str) -> str:
    return TypeAdapter(Slug).validate_python(project)


def _plain(path: Path) -> Path:
    if not path.is_absolute() or ".." in path.parts or path != path.resolve():
        raise ValueError("Escolha uma pasta absoluta sem vínculos simbólicos.")
    return path


_finder_lock = threading.Lock()


def finder_state():
    store = os.getenv("LOW_POLY_FINDER_STORE")
    if not store:
        return {}
    try:
        return json.loads(Path(store).read_text())
    except FileNotFoundError:
        return {}


def choose_on_mac():
    store = Path(os.environ["LOW_POLY_FINDER_STORE"])
    label = os.environ["LOW_POLY_FINDER_LABEL"]
    script = """on run argv
        activate
        set chosen to choose folder with prompt ("LOW-POLY Extreme · " & item 1 of argv & " — Compartilhar esta pasta e subpastas com os usuários deste conector")
        return POSIX path of chosen
    end run"""
    store.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with project_lock(store.parent):
        result = subprocess.run(["/usr/bin/osascript", "-e", script, label],
                                capture_output=True, text=True, timeout=180)
        if result.returncode or not result.stdout.strip():
            return
        path = Path(result.stdout.rstrip("\n")).resolve(strict=True)
        if not path.is_dir() or path == Path("/") or path == Path("/Volumes"):
            return
        state = finder_state()
        paths = list(dict.fromkeys([*state.get("paths", []), str(path)]))
        with tempfile.NamedTemporaryFile("w", dir=store.parent, delete=False) as f:
            json.dump(dict(paths=paths, selected=str(path), version=state.get("version", 0)+1), f)
        os.replace(f.name, store)


def request_finder():
    if not _finder_lock.acquire(False):
        return
    def run():
        try:
            choose_on_mac()
        finally:
            _finder_lock.release()
    threading.Thread(target=run, daemon=True).start()


def folder_roots(workspace: Path) -> list[dict[str, str]]:
    candidates = [(workspace, os.environ.get("LOW_POLY_PUBLIC_WORKSPACE") or str(workspace))]
    configured = os.environ.get("LOW_POLY_PROJECT_ROOTS")
    if configured:
        try:
            roots = json.loads(configured)
            if not isinstance(roots, list):
                raise ValueError()
            for entry in roots:
                path = entry if isinstance(entry, str) else entry["path"]
                public = path if isinstance(entry, str) else entry.get("public_path", path)
                candidates.append((Path(path).expanduser(), public))
        except (ValueError, TypeError, KeyError):
            raise ValueError("LOW_POLY_PROJECT_ROOTS precisa ser uma lista JSON de pastas absolutas.") from None
    elif Path("/.dockerenv").exists():
        if Path("/projects").is_dir():
            candidates.append((Path("/projects"), os.environ.get("LOW_POLY_PUBLIC_PROJECTS") or "/projects"))
    else:
        candidates.append((Path.home().resolve(), str(Path.home().resolve())))
        if Path("/Volumes").is_dir():
            candidates.append((Path("/Volumes"), "/Volumes"))
        if Path("/projects").is_dir():
            candidates.append((Path("/projects"), os.environ.get("LOW_POLY_PUBLIC_PROJECTS") or "/projects"))
    for entry in finder_state().get("paths", []):
        path = Path(entry)
        if path.is_dir() and path.resolve() == path:
            candidates.append((path, entry))
    result = {}
    for path, public in candidates:
        path = _plain(path)
        if not Path(public).is_absolute():
            raise ValueError("O caminho público da pasta precisa ser absoluto.")
        result[str(path)] = {"name": Path(public).name or str(public), "path": str(path), "display_path": str(public)}
    return list(result.values())


def display_path(workspace: Path, path: Path) -> str:
    for root in sorted(folder_roots(workspace), key=lambda entry: len(entry["path"]), reverse=True):
        base = Path(root["path"])
        if path.is_relative_to(base):
            return str(Path(root["display_path"]) / path.relative_to(base))
    return str(path)


def _mapped_path(workspace: Path, path: Path) -> Path:
    path = _plain(path)
    roots = folder_roots(workspace)
    if not any(path.is_relative_to(Path(root["path"])) for root in roots):
        for root in sorted(roots, key=lambda entry: len(Path(entry["display_path"]).parts), reverse=True):
            public = Path(root["display_path"])
            if path.is_relative_to(public):
                return _plain(Path(root["path"]) / path.relative_to(public))
    return path


def _allowed(workspace: Path, path: Path) -> Path:
    path = _mapped_path(workspace, path)
    if not any(path.is_relative_to(Path(root["path"])) for root in folder_roots(workspace)):
        hint = ("Use Adicionar pasta pelo Finder no Mac servidor." if os.getenv("LOW_POLY_FINDER_STORE")
                else "Escolha uma pasta liberada ou configure LOW_POLY_PROJECTS_DIR no Docker.")
        raise ValueError("Esta pasta não está disponível no LOW-POLY Extreme. " + hint)
    return path


def _registry(workspace: Path) -> dict[str, str]:
    path = _plain(workspace / ".projects.json")
    if not path.exists():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(data, dict) or not all(isinstance(value, str) for value in data.values()):
            raise ValueError()
        translated = {}
        for project, value in data.items():
            _slug(project)
            translated[project] = str(_mapped_path(workspace, Path(value)))
        return translated
    except (ValueError, TypeError):
        raise ValueError("O registro de pastas dos projetos está inválido. Confira .projects.json na pasta de trabalho.") from None


def project_root(workspace: Path, project: str) -> Path:
    project = _slug(project)
    registered = _registry(workspace).get(project)
    return _allowed(workspace, Path(registered)) if registered else _plain(workspace / project)


def has_content(path: Path) -> bool:
    try:
        return path.exists() and (not path.is_dir() or next(path.iterdir(), None) is not None)
    except OSError:
        raise ValueError("Não foi possível consultar a pasta do projeto. Confira o disco e as permissões.") from None


def project_location(workspace: Path, project: str) -> dict:
    path = project_root(workspace, project)
    return {
        "project": project, "folder": str(path), "parent_folder": str(path.parent),
        "display_folder": display_path(workspace, path),
        "display_parent_folder": display_path(workspace, path.parent),
        "configured": project in _registry(workspace), "has_content": has_content(path),
    }


def list_projects(workspace: Path) -> list[dict]:
    registered = _registry(workspace)
    folders = dict(registered)
    if workspace.is_dir():
        for child in workspace.iterdir():
            if child.name in folders or child.is_symlink() or not child.is_dir():
                continue
            try:
                name = _slug(child.name)
            except ValueError:
                continue
            if ((child / ".history" / "history.sqlite3").is_file() or (child / "references").is_dir()
                    or any(scene.is_dir() and not scene.is_symlink() and (scene / "revisions").is_dir()
                           for scene in child.iterdir())):
                folders[name] = str(child)
    result = []
    for name, folder in sorted(folders.items()):
        try:
            path = _allowed(workspace, Path(folder))
            if path.is_dir():
                result.append({"project": name, "display_folder": display_path(workspace, path),
                               "configured": name in registered, "has_content": has_content(path)})
        except (ValueError, OSError):
            continue
    return result


def list_folders(workspace: Path, folder: str | None = None) -> dict:
    roots = folder_roots(workspace)
    if folder:
        path = _allowed(workspace, Path(folder).expanduser())
    else:
        path = next((Path(root["path"]) for root in roots if Path(root["path"]).is_dir()), workspace)
    if not path.is_dir():
        raise ValueError("A pasta escolhida não existe ou não está disponível.")
    directories = []
    try:
        for child in path.iterdir():
            if child.name.startswith(".") or child.is_symlink() or not child.is_dir() or not os.access(child, os.R_OK | os.X_OK):
                continue
            directories.append({"name": child.name, "path": str(child), "display_path": display_path(workspace, child)})
    except OSError:
        raise ValueError("Não foi possível abrir esta pasta. Confira a conexão do disco e as permissões.") from None
    parent = path.parent
    parent_allowed = parent != path and any(parent.is_relative_to(Path(root["path"])) for root in roots)
    finder = finder_state()
    return {
        **({"finder": {"version": finder.get("version", 0),
                       "selected": finder.get("selected"), "pending": _finder_lock.locked()}}
           if os.getenv("LOW_POLY_FINDER_STORE") else {}),
        "folder": str(path), "display_folder": display_path(workspace, path),
        "parent": str(parent) if parent_allowed else None, "roots": roots,
        "folders": sorted(directories, key=lambda child: child["name"].casefold()),
        "writable": os.access(path, os.W_OK | os.X_OK),
    }


@contextmanager
def project_lock(workspace: Path):
    """Serialize location changes with the first creation of scene/reference directories."""
    workspace.mkdir(parents=True, exist_ok=True)
    lock = os.open(workspace, os.O_RDONLY | os.O_DIRECTORY)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield
    finally:
        os.close(lock)


def configure_project(workspace: Path, project: str, parent_folder: str, *, create_only: bool = False) -> dict:
    project = _slug(project)
    parent = _allowed(workspace, Path(parent_folder).expanduser())
    try:
        if parent == workspace:
            parent.mkdir(parents=True, exist_ok=True)
    except OSError:
        raise ValueError("Não foi possível criar a pasta de trabalho. Confira o disco e as permissões.") from None
    if not parent.is_dir() or not os.access(parent, os.W_OK | os.X_OK):
        raise ValueError("Escolha uma pasta existente onde seja possível salvar o projeto.")
    target = _plain(parent / project)
    try:
        with project_lock(workspace):
            data = _registry(workspace)
            current = project_root(workspace, project)
            if create_only and (has_content(current) or (project in data and target != current)):
                raise ValueError("Já existe um projeto com esse nome. Escolha outro nome.")
            if create_only and project not in data and target.exists():
                raise ValueError("Já existe uma pasta com esse nome nesse local. Escolha outro nome ou outra pasta.")
            if target != current and has_content(current):
                raise ValueError("Este projeto já tem arquivos. Sua pasta será mantida; escolha outro nome para começar em outro local.")
            if target != current and has_content(target):
                raise ValueError("Já existe uma pasta com este nome e arquivos nesse local. Escolha outro nome ou outra pasta.")
            target.mkdir(exist_ok=True)
            with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", prefix=".projects-", dir=workspace, delete=False) as staged:
                temporary = Path(staged.name)
                try:
                    data[project] = str(target)
                    json.dump({name: display_path(workspace, Path(folder)) for name, folder in data.items()},
                              staged, ensure_ascii=False, indent=2)
                    staged.write("\n")
                    staged.flush()
                    os.fsync(staged.fileno())
                except BaseException:
                    temporary.unlink(missing_ok=True)
                    raise
            try:
                os.replace(temporary, workspace / ".projects.json")
            finally:
                temporary.unlink(missing_ok=True)
    except OSError:
        raise ValueError("Não foi possível salvar o projeto nessa pasta. Confira o disco e as permissões.") from None
    return project_location(workspace, project)


def artifact(workspace: Path, path: Path) -> dict[str, str]:
    path = _plain(path)
    folders = sorted(((project, Path(folder)) for project, folder in _registry(workspace).items()),
                     key=lambda entry: len(entry[1].parts), reverse=True)
    match = next(((project, folder) for project, folder in folders if path.is_relative_to(folder)), None)
    if match:
        project, folder = match
        relative = Path(project) / path.relative_to(folder)
    elif path.is_relative_to(workspace):
        relative = path.relative_to(workspace)
    else:
        raise ValueError("O arquivo não pertence a um projeto registrado.")
    return {"path": display_path(workspace, path), "relative_path": relative.as_posix()}
