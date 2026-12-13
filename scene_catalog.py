"""Scene catalog of a project: display titles, order, archive flags and approvals over the saved scenes.

Metadata only, in ``<project>/.scene-catalog.json``. Revisions are never deleted or rewritten: archiving
only hides a scene from the default listing, and a duplicate is published through the normal revision
pipeline as a new scene. An approved scene is pinned to its revision: ``guard`` (called by build_revision)
refuses new revisions until it is explicitly unlocked; copies publish under a new scene_id and stay free.
Every function takes the server module as ``api``; ``register`` adds the tools.
"""
import asyncio
from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import tempfile
from typing import Annotated
from uuid import uuid4

from mcp.types import ToolAnnotations
from pydantic import Field, ValidationError

from scene_spec import Revision, SceneSpec, Slug

FILE = ".scene-catalog.json"
TITLE_MAX = 80
LIGHT_LIMIT = 200
# Scene-level stores (not per revision) that a duplicate carries over.
SCENE_FILES = ("camera-cards.json", "trajectories.json")
CHANGED = "O catálogo de cenas mudou. Recarregue a lista e tente de novo."
UNKNOWN = "Cena não encontrada neste projeto."
STALE = "A cena recebeu outra revisão. Atualize o painel e confira a revisão antes de aprová-la."

Title = Annotated[str, Field(max_length=TITLE_MAX)]
Version = Annotated[int, Field(strict=True, ge=0)]

_created: dict[tuple[str, str], str] = {}


def _empty() -> dict:
    return {"version": 0, "order": [], "titles": {}, "archived": []}


def _read(api, project: str, *, strict: bool) -> dict:
    path = api.workspace_path(project, FILE)
    if not path.exists() and not path.is_symlink():
        return _empty()
    try:
        if path.is_symlink() or not path.is_file():
            raise ValueError
        data = json.loads(path.read_text(encoding="utf-8"))
        version, order, titles, archived = data["version"], data["order"], data["titles"], data["archived"]
        if (type(version) is not int or version < 0 or not isinstance(order, list) or not isinstance(archived, list)
                or not isinstance(titles, dict) or not all(isinstance(item, str) for item in [*order, *archived])
                or not all(isinstance(key, str) and isinstance(value, str) for key, value in titles.items())):
            raise ValueError
    except (OSError, ValueError, KeyError, TypeError):
        if strict:
            raise api.Refusal(f"O catálogo de cenas deste projeto está ilegível. Restaure {FILE} ou remova-o para "
                              "recomeçar títulos, ordem e arquivo; as cenas e revisões continuam salvas.") from None
        return _empty()
    # Keys added by a later version are kept on write.
    return {**data, "version": version, "order": list(dict.fromkeys(order)), "titles": dict(titles),
            "archived": list(dict.fromkeys(archived))}


def _write(folder: Path, data: dict) -> None:
    descriptor, staged = tempfile.mkstemp(dir=folder, prefix=".scene-catalog.", suffix=".tmp")
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as stream:
            json.dump(data, stream, ensure_ascii=False, sort_keys=True, indent=2)
            stream.write("\n")
        os.replace(staged, folder / FILE)
    except BaseException:
        Path(staged).unlink(missing_ok=True)
        raise


@contextmanager
def _locked(folder: Path):
    handle = os.open(folder, os.O_RDONLY | os.O_DIRECTORY)
    try:
        fcntl.flock(handle, fcntl.LOCK_EX)
        yield
    finally:
        os.close(handle)


def _heads(api, project: str) -> dict[str, dict]:
    """scene_id → head facts, from the compact store and from legacy revision folders."""
    heads = {}
    store = api.history(project)
    if store:
        for scene in store.scenes(project):
            if head := store.head(project, scene):
                record = store.get(project, scene, head)
                heads[scene] = {"head_revision": head, "updated_at": record.created_at,
                                "name": record.metadata.get("name") or scene, "record": record}
    folder = api.workspace_path(project)
    if folder.is_dir():
        for directory in sorted(folder.iterdir()):
            if (directory.name.startswith(".") or directory.name in heads or directory.is_symlink()
                    or not (directory / "revisions").is_dir()):
                continue
            if path := api.latest_revision(project, directory.name):
                meta = api.read_json(path / "revision.json")
                heads[directory.name] = {"head_revision": path.name, "updated_at": meta["created_at"],
                                         "name": meta.get("name") or directory.name, "path": path}
    return heads


def _first_created(api, project: str, scene: str, facts: dict) -> str:
    """When the scene was created. It never changes, so it is computed once per process."""
    key = (str(api.workspace_path(project)), scene)
    if key not in _created:
        store = api.history(project)
        records = store.list(project, scene) if store and "record" in facts else []
        if records:
            _created[key] = min(record.created_at for record in records)
        else:
            _created[key] = min((api.read_json(path / "revision.json")["created_at"]
                                 for path in api.legacy_revisions(project, scene)), default=facts["updated_at"])
    return _created[key]


def _arrange(api, project: str, data: dict, heads: dict) -> tuple[list[str], list[str]]:
    archived = [scene for scene in data["archived"] if scene in heads]
    hidden = set(archived)
    explicit = [scene for scene in data["order"] if scene in heads and scene not in hidden]
    placed = set(explicit)
    rest = sorted((scene for scene in heads if scene not in hidden and scene not in placed),
                  key=lambda scene: (_first_created(api, project, scene, heads[scene]), scene))
    return explicit + rest, archived


def _etag(data: dict, heads: dict) -> str:
    raw = json.dumps([data["version"], sorted((scene, facts["head_revision"]) for scene, facts in heads.items()),
                      data["order"], data["titles"], data["archived"]], ensure_ascii=False, sort_keys=True)
    return hashlib.sha256(raw.encode()).hexdigest()[:16]


def _approval(data: dict, scene: str) -> dict | None:
    """{revision, approved_at} when the scene is approved and pinned to that revision."""
    approved = data.get("approved")
    entry = approved.get(scene) if isinstance(approved, dict) else None
    return entry if isinstance(entry, dict) and isinstance(entry.get("revision"), str) else None


def _light(data: dict, heads: dict, scene: str, position: int | None) -> dict:
    facts = heads[scene]
    approval = _approval(data, scene)
    requests = data.get("copy_requests", {})
    token = requests.get(scene) if isinstance(requests, dict) else None
    origins = data.get("origins", {})
    origin = origins.get(scene) if isinstance(origins, dict) else None
    provenance = {}
    if isinstance(origin, dict) and isinstance(origin.get("scene_id"), str):
        source = heads.get(origin["scene_id"])
        provenance = {"origin": origin, "origin_status": "missing" if not source else
                      "current" if source["head_revision"] == origin.get("revision") else "changed"}
    return {**provenance, **({"copy_request": token} if isinstance(token, str) else {}),
            **({"approved_revision": approval["revision"], "approved_at": approval.get("approved_at")}
               if approval else {}),
            "scene_id": scene, "title": data["titles"].get(scene) or facts["name"], "name": facts["name"],
            "position": position, "head_revision": facts["head_revision"], "updated_at": facts["updated_at"]}


def _full(api, project: str, data: dict, heads: dict, scene: str, position: int | None) -> dict:
    facts = heads[scene]
    preview = None
    if record := facts.get("record"):
        if "preview/preview.png" in record.files:
            preview = {"uri": f"low-poly://files/{project}/{scene}/{record.revision}/preview-png.png"}
    elif (file := facts["path"] / "preview" / "preview.png").is_file():
        preview = api.artifact(file)
    return {**_light(data, heads, scene, position), "archived": position is None,
            "created_at": _first_created(api, project, scene, facts),
            "revision_count": sum(1 for _ in api.published_revisions(project, scene)), "preview": preview}


def _payload(api, project: str, data: dict, heads: dict, scene: str | None = None) -> dict:
    active, archived = _arrange(api, project, data, heads)
    result = {"project": project, "version": data["version"], "etag": _etag(data, heads),
              "scenes": [_light(data, heads, item, index + 1) for index, item in enumerate(active[:LIGHT_LIMIT])],
              "scenes_truncated": len(active) > LIGHT_LIMIT, "archived_scene_count": len(archived)}
    if scene:
        result["scene"] = _full(api, project, data, heads, scene, active.index(scene) + 1 if scene in active else None)
    return result


def summary(api, project: str) -> dict:
    """The light catalog the monitor reads with every director state."""
    data = _read(api, project, strict=False)
    heads = _heads(api, project)
    payload = _payload(api, project, data, heads)
    return {"scenes": payload["scenes"], "scenes_truncated": payload["scenes_truncated"],
            "archived_scene_count": payload["archived_scene_count"], "scenes_version": data["version"],
            "scenes_etag": payload["etag"]}


def archived_ids(api, project: str) -> set[str]:
    return set(_read(api, project, strict=False)["archived"])


def _title(api, value: str) -> str:
    title = " ".join(value.split())
    if re.search(r"[\x00-\x1f\x7f]", value):
        raise api.Refusal("Use um título sem quebras de linha nem caracteres de controle.")
    return title


def _mutate(api, project: str, expected_version: int | None, change, scene: str | None = None) -> dict:
    folder = api.workspace_path(project)
    if not folder.is_dir():
        raise api.Refusal(UNKNOWN)
    with _locked(folder):
        data = _read(api, project, strict=True)
        if expected_version is not None and expected_version != data["version"]:
            raise api.Refusal(CHANGED)
        heads = _heads(api, project)
        updated = change({**data, "order": list(data["order"]), "titles": dict(data["titles"]),
                          "archived": list(data["archived"])}, heads)
        if updated != data:
            updated["version"] = data["version"] + 1
            _write(folder, updated)
            data = updated
    return _payload(api, project, data, heads, scene)


def rename(api, project: str, scene_id: str, title: str, expected_version: int | None = None) -> dict:
    title = _title(api, title)

    def change(data, heads):
        if scene_id not in heads:
            raise api.Refusal(UNKNOWN)
        if title and title != heads[scene_id]["name"]:
            data["titles"][scene_id] = title
        else:
            data["titles"].pop(scene_id, None)
        return data
    return _mutate(api, project, expected_version, change, scene_id)


def reorder(api, project: str, scene_ids: list[str], expected_version: int | None = None) -> dict:
    if len(set(scene_ids)) != len(scene_ids):
        raise api.Refusal("Informe cada cena uma única vez.")

    def change(data, heads):
        active, archived = _arrange(api, project, data, heads)
        if any(scene not in heads for scene in scene_ids):
            raise api.Refusal(UNKNOWN)
        if any(scene in archived for scene in scene_ids):
            raise api.Refusal("Desarquive a cena antes de mudá-la de posição.")
        order = [*scene_ids, *(scene for scene in active if scene not in scene_ids)]
        if order != active:
            data["order"] = order
        return data
    return _mutate(api, project, expected_version, change)


def archive(api, project: str, scene_id: str, archived: bool = True, expected_version: int | None = None) -> dict:
    def change(data, heads):
        if scene_id not in heads:
            raise api.Refusal(UNKNOWN)
        active, hidden = _arrange(api, project, data, heads)
        if archived and scene_id not in hidden:
            data["order"] = [scene for scene in active if scene != scene_id]
            data["archived"] = [*hidden, scene_id]
        elif not archived and scene_id in hidden:
            data["order"] = [*active, scene_id]
            data["archived"] = [scene for scene in hidden if scene != scene_id]
        return data
    return _mutate(api, project, expected_version, change, scene_id)


def guard(api, project: str, scene_id: str) -> None:
    """The central check of build_revision: an approved scene takes no new revision until it is explicitly unlocked.
    Copies and continuations publish under a new scene_id and pass. An unreadable catalog refuses too, since the
    approvals it holds cannot be checked."""
    if approval := _approval(_read(api, project, strict=True), scene_id):
        raise api.Refusal(f"Esta cena foi aprovada na revisão {approval['revision']} e está protegida contra novas "
                          "revisões. Duplique ou continue a cena para seguir editando, ou destrave-a explicitamente "
                          "com approve_low_poly_scene(approved=false).")


def approve(api, project: str, scene_id: str, base_revision: str | None = None, approved: bool = True,
            expected_version: int | None = None) -> dict:
    """Pins the scene to base_revision, which must still be its head (CAS), or explicitly unlocks it."""
    if approved and not base_revision:
        raise api.Refusal("Informe em base_revision a revisão exibida para aprovar a cena.")
    if scene_id not in _heads(api, project):
        raise api.Refusal(UNKNOWN)

    def change(data, heads):
        if scene_id not in heads:
            raise api.Refusal(UNKNOWN)
        current = _approval(data, scene_id)
        if not approved:
            if current:
                data["approved"] = {scene: entry for scene, entry in data["approved"].items() if scene != scene_id}
            return data
        if heads[scene_id]["head_revision"] != base_revision:
            raise api.Refusal(STALE)
        if not current or current["revision"] != base_revision:
            others = data["approved"] if isinstance(data.get("approved"), dict) else {}
            data["approved"] = {**others, scene_id: {
                "revision": base_revision, "approved_at": datetime.now(timezone.utc).isoformat(timespec="seconds")}}
        return data
    # build_revision publishes under this same lock, so its guard and this head check never interleave.
    revisions = api.workspace_path(project, scene_id, "revisions")
    revisions.mkdir(parents=True, exist_ok=True)
    with _locked(revisions):
        return _mutate(api, project, expected_version, change, scene_id)


def duplicate(api, project: str, scene_id: str, base_revision: str | None = None, title: str | None = None,
              copy_request: str | None = None) -> dict:
    title = _title(api, title) if title is not None else None
    data = _read(api, project, strict=True)
    heads = _heads(api, project)
    if scene_id not in heads:
        raise api.Refusal(UNKNOWN)
    revision = base_revision or heads[scene_id]["head_revision"]
    try:
        source = api.revision_path(project, scene_id, revision)
        spec = SceneSpec.model_validate(api.read_json(source / "scene.json"))
    except ValidationError as error:
        raise api.Refusal("A revisão de origem não é válida para publicar uma cópia: "
                          + "; ".join(dict.fromkeys(item["msg"] for item in error.errors()))) from error
    except ValueError as error:
        raise api.Refusal(str(error)) from error
    new_id = f"{spec.name[:34]}-{uuid4().hex[:12]}"
    try:
        described = api.build_revision(project, new_id, spec, capture_preview=True, baked_from=source)
    except (ValueError, RuntimeError) as error:
        raise api.Refusal("A cópia não pôde ser publicada: " + str(error).splitlines()[0][:300]) from error
    target = api.workspace_path(project, new_id)
    for name in SCENE_FILES:
        origin = api.workspace_path(project, scene_id, name)
        if origin.is_file() and not origin.is_symlink():
            descriptor, staged = tempfile.mkstemp(dir=target, prefix="." + name + ".", suffix=".tmp")
            with os.fdopen(descriptor, "wb") as stream:
                stream.write(origin.read_bytes())
            os.replace(staged, target / name)
    copy_title = title or (data["titles"].get(scene_id) or heads[scene_id]["name"])[:TITLE_MAX - 8] + " (cópia)"

    def change(data, heads):
        active, _ = _arrange(api, project, data, heads)
        order = [scene for scene in active if scene != new_id]
        order.insert(order.index(scene_id) + 1 if scene_id in order else len(order), new_id)
        data["order"] = order
        data["titles"][new_id] = copy_title
        if copy_request:
            data["copy_requests"] = {**data.get("copy_requests", {}), new_id: copy_request}
        return data
    catalog = _mutate(api, project, None, change, new_id)
    return {**described, "title": copy_title, "source": {"scene_id": scene_id, "revision": revision},
            "catalog": {key: catalog[key] for key in ("version", "etag", "scenes", "scenes_truncated",
                                                       "archived_scene_count")}}


def listing(api, project: str, include_archived: bool = False, offset: int = 0, limit: int = 50) -> dict:
    data = _read(api, project, strict=False)
    heads = _heads(api, project)
    active, archived = _arrange(api, project, data, heads)
    ordered = [(scene, index + 1) for index, scene in enumerate(active)]
    if include_archived:
        ordered += [(scene, None) for scene in archived]
    page = ordered[offset:offset + limit]
    return {"project": project, "version": data["version"], "etag": _etag(data, heads), "total": len(ordered),
            "archived_count": len(archived), "offset": offset, "limit": limit,
            "next_offset": offset + limit if offset + limit < len(ordered) else None,
            "scenes": [_full(api, project, data, heads, scene, position) for scene, position in page]}


def register(mcp, api):
    meta = {"ui": {"visibility": ["model", "app"]}}
    read = ToolAnnotations(readOnlyHint=True, openWorldHint=False)
    edit = ToolAnnotations(readOnlyHint=False, destructiveHint=False, idempotentHint=True, openWorldHint=False)
    write = ToolAnnotations(readOnlyHint=False, destructiveHint=False, openWorldHint=False)

    @mcp.tool(meta=meta, annotations=read)
    def list_low_poly_scene_catalog(
        project: Slug = "default", include_archived: bool = False,
        offset: Annotated[int, Field(ge=0)] = 0, limit: Annotated[int, Field(ge=1, le=200)] = 50,
    ) -> dict:
        """Lista as cenas do projeto na ordem do catálogo, com título, revisão atual, datas e prévia.
        Arquivadas só aparecem com include_archived=true. Não abre nem altera cenas."""
        return listing(api, project, include_archived, offset, limit)

    @mcp.tool(meta=meta, annotations=edit)
    def rename_low_poly_scene(scene_id: Slug, title: Title, project: Slug = "default",
                              expected_version: Version | None = None) -> dict:
        """Muda o título de exibição da cena. Não cria revisão; título vazio volta ao nome da cena."""
        return rename(api, project, scene_id, title, expected_version)

    @mcp.tool(meta=meta, annotations=edit)
    def reorder_low_poly_scenes(scene_ids: Annotated[list[Slug], Field(max_length=1000)], project: Slug = "default",
                                expected_version: Version | None = None) -> dict:
        """Ordena as cenas ativas. As cenas listadas vêm primeiro, na ordem dada; as demais mantêm a ordem atual."""
        return reorder(api, project, scene_ids, expected_version)

    @mcp.tool(meta=meta, annotations=edit)
    def archive_low_poly_scene(scene_id: Slug, archived: bool = True, project: Slug = "default",
                               expected_version: Version | None = None) -> dict:
        """Arquiva ou desarquiva a cena sem apagar revisões. A cena arquivada continua editável pelo scene_id."""
        return archive(api, project, scene_id, archived, expected_version)

    @mcp.tool(meta=meta, annotations=edit)
    def approve_low_poly_scene(scene_id: Slug, base_revision: Revision | None = None, approved: bool = True,
                               project: Slug = "default", expected_version: Version | None = None) -> dict:
        """Aprova a cena na revisão exibida, que precisa ser a atual, e a protege: nenhuma nova revisão até destravar
        com approved=false. Duplicar e continuar seguem permitidos. Não cria revisão."""
        return approve(api, project, scene_id, base_revision, approved, expected_version)

    @mcp.tool(meta=meta, annotations=write)
    async def duplicate_low_poly_scene(scene_id: Slug, project: Slug = "default", base_revision: Revision | None = None,
                                       title: Title | None = None,
                                       copy_request: Annotated[str, Field(pattern=r"^[a-f0-9]{32}$")] | None = None) -> dict:
        """Cria uma cena nova a partir de uma revisão (a atual, se omitida). A origem não muda.
        A cópia mantém as poses físicas congeladas, os cards de câmera e as trajetórias salvas."""
        return await asyncio.to_thread(duplicate, api, project, scene_id, base_revision, title, copy_request)

    return list_low_poly_scene_catalog, rename_low_poly_scene, reorder_low_poly_scenes, archive_low_poly_scene, \
        approve_low_poly_scene, duplicate_low_poly_scene
