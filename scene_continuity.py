"""Continue a scene from one of its frames as a new, independent scene.

The capture runs in the viewer's engine (scripts/capture-continuity.mjs) on the saved revision, with the frozen
physics and impact poses the viewer draws. Its result is validated against the source, published through the normal
revision pipeline and recorded in the scene catalog with its origin. The source scene never changes.
"""
import asyncio
import fcntl
import os
import json
from pathlib import Path
import tempfile
from typing import Annotated, Literal
from uuid import uuid4

from mcp.types import ToolAnnotations
from pydantic import Field, ValidationError

import scene_catalog
from scene_spec import DirectedCut, Revision, SceneSpec, Slug, object_path_key

SCRIPT = "capture-continuity.mjs"
TIMEOUT = 120
MOTION_MAX_FRAMES = 240
INCOMPATIBLE = "A captura de continuidade devolveu um resultado incompatível."
KEYS = ("version", "etag", "scenes", "scenes_truncated", "archived_scene_count")

Selection = Annotated[list[Slug], Field(max_length=250)]
Timeline = Literal["video", "scene"]
Mode = Literal["pose", "motion", "flight", "vehicles"]
Frame = Annotated[int, Field(strict=True, ge=1, le=7200)]
Request = Annotated[str, Field(pattern=r"^[a-f0-9]{32}$")]


def viewer_spec(api, path: Path, scene: dict) -> dict:
    """The scene as the viewer draws it, with the frozen impact and physics poses saved with the revision."""
    scene = api.scene_with_saved_impacts(path, scene)
    if physics := api.revision_physics_path(path):
        scene = {**scene, "physics_poses": api.read_json(physics)}
    return scene


def _recovered(api, project: str, copy_request: str) -> dict | None:
    """A request that already produced a scene (a reply lost to a timeout) returns that scene again."""
    data = scene_catalog._read(api, project, strict=False)
    requests = data.get("copy_requests")
    if not isinstance(requests, dict):
        return None
    scene = next((scene for scene, request in requests.items() if request == copy_request), None)
    heads = scene_catalog._heads(api, project)
    if scene not in heads:
        return None
    payload = scene_catalog._payload(api, project, data, heads, scene)
    origins = data.get("origins")
    return {"already": True, "project": project, "scene_id": scene, "revision": heads[scene]["head_revision"],
            "title": payload["scene"]["title"], "origin": origins.get(scene) if isinstance(origins, dict) else None,
            "catalog": {key: payload[key] for key in KEYS}}


def _directed_routes(scene):
    keys = {object_path_key(obj.id) for obj in scene.objects if obj.kind == "actor"}
    return {key: path for key, path in scene.ground_paths.items() if key in keys}


def _directed_actors(scene):
    # The renderer resolves a missing per-object override against the scene.
    return {obj.id: obj.model_copy(update={"appearance": obj.appearance or scene.appearance})
            for obj in scene.objects if obj.kind == "actor"}


def _check_direction(api, source, continued, frame, timeline, mode):
    if source.direction is None and continued.direction is None:
        return
    if not source.direction or not continued.direction or source.choreography or mode not in ("motion", "pose"):
        raise api.Refusal(INCOMPATIBLE + " A captura não preservou o modo de direção.")
    previous = source.direction.continuation
    expected = DirectedCut(animation=previous.animation if previous else source.animation,
                           frame=previous.at(frame) if previous else frame,
                           timeline=previous.timeline if previous else timeline,
                           mode="pose" if previous and previous.mode == "pose" else mode,
                           frames=continued.animation.frames)
    if (continued.direction != source.direction.model_copy(update={"continuation": expected})
            or continued.object_speed_windows != source.object_speed_windows
            or continued.ground_paths != _directed_routes(source)
            or _directed_actors(continued) != _directed_actors(source)):
        raise api.Refusal(INCOMPATIBLE + " A captura alterou a atuação dirigida de origem.")


def _validated(api, result, source: SceneSpec, frame: int, timeline: str, mode: str):
    if not isinstance(result, dict) or not isinstance(result.get("scene"), dict) or not isinstance(result.get("summary"), dict):
        raise api.Refusal(INCOMPATIBLE + " Esperava um objeto com scene e summary.")
    try:
        continued = SceneSpec.model_validate(result["scene"])
    except ValidationError as error:
        raise api.Refusal(INCOMPATIBLE + " A cena capturada não passa na validação: "
                          + "; ".join(dict.fromkeys(item["msg"] for item in error.errors()))) from error
    changed = [label for label, ours, theirs in (
        ("largura", continued.width, source.width), ("altura", continued.height, source.height),
        ("fps", continued.animation.fps, source.animation.fps), ("cenário", continued.preset, source.preset),
    ) if ours != theirs]
    if changed:
        raise api.Refusal(INCOMPATIBLE + " A continuação mudou " + ", ".join(changed) + " da cena de origem.")
    total = source.animation.frames
    expected = total if mode != "motion" else min(MOTION_MAX_FRAMES, total - frame + 1)
    if mode == "flight":
        if not source.flight or not continued.flight or continued.flight.model_copy(
                update={"velocity": source.flight.velocity, "resume": source.flight.resume}) != source.flight or (
                    continued.flight.model == "flight-2" and not continued.flight.resume):
            raise api.Refusal(INCOMPATIBLE + " A retomada deve preservar as forças do voo.")
    if continued.animation.frames != expected:
        label = {'pose': 'pose', 'motion': 'movimento', 'flight': 'retomada de voo', 'vehicles': 'retomada dos carros'}[mode]
        raise api.Refusal(INCOMPATIBLE + f" O modo {label} deve conservar "
                          f"{expected} quadros; a captura trouxe {continued.animation.frames}.")
    _check_direction(api, source, continued, frame, timeline, mode)
    summary = result["summary"]
    for key, expected in (("frame", frame), ("timeline", timeline), ("mode", mode)):
        if key in summary and summary[key] != expected:
            raise api.Refusal(INCOMPATIBLE + f" O resumo indica {key} {summary[key]!r}, mas o pedido foi {expected!r}.")
    return continued, summary


def continue_scene(api, project: str, scene_id: str, base_revision: str, frame: int, timeline: str = "video",
                   mode: str = "pose", title: str | None = None, copy_request: str | None = None,
                   object_ids: Selection | None = None) -> dict:
    title = scene_catalog._title(api, title) if title else None
    args = (api, project, scene_id, base_revision, frame, timeline, mode, title, copy_request, object_ids)
    if not copy_request:
        return _publish(*args)
    # Separate from the catalog lock, which publication itself needs. Keep the inode
    # stable so different MCP processes serialize recovery through catalog commit.
    lock = api.workspace_path(project, ".continuity.lock")
    if not lock.parent.is_dir():
        raise api.Refusal("Projeto de origem não encontrado.")
    fd = os.open(lock, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        return _publish(*args)
    finally:
        os.close(fd)


def _publish(api, project, scene_id, base_revision, frame, timeline, mode, title, copy_request, object_ids):
    if copy_request and (found := _recovered(api, project, copy_request)):
        return found
    try:
        source = api.revision_path(project, scene_id, base_revision)
        data = api.read_json(source / "scene.json")
        spec = SceneSpec.model_validate(data)
    except ValidationError as error:
        raise api.Refusal("A revisão de origem não é válida para continuar: "
                          + "; ".join(dict.fromkeys(item["msg"] for item in error.errors()))) from error
    except ValueError as error:
        raise api.Refusal(str(error)) from error
    if any(obj.actor and obj.actor.seat_exit for obj in spec.objects):
        raise api.Refusal("A continuação ainda não preserva Sitting_Exit. Use Duplicar.")
    # Both timelines last animation.frames: scene counts screen frames before the editorial montage, video after it.
    if object_ids is not None:
        selected = set(object_ids)
        if len(selected) != len(object_ids) or selected - {obj.id for obj in spec.objects}:
            raise api.Refusal("Escolha IDs distintos que existam na revisão de origem.")
        if spec.body_interaction and set(spec.body_interaction.actors) != selected:
            raise api.Refusal("Selecione os dois atores para preservar a interação corporal.")
        if spec.soft_contact and len(selected.intersection(spec.soft_contact.actors)) == 1:
            raise api.Refusal("Para preservar o contato, selecione os dois atores ou retire ambos.")
    if mode == "flight":
        if not spec.flight:
            raise api.Refusal("Retomar voo exige flight-1 ou flight-2.")
        if object_ids is not None and spec.flight.object_id not in selected:
            raise api.Refusal("Inclua o objeto em voo na seleção.")
    total = spec.animation.frames
    if not 1 <= frame <= total:
        raise api.Refusal(f"Escolha um quadro {'do vídeo' if timeline == 'video' else 'da cena'} entre 1 e {total}.")
    if mode == "motion" and frame == total:
        raise api.Refusal("O modo movimento precisa de pelo menos um quadro depois do escolhido. "
                          "Escolha um quadro anterior ou use o modo pose.")
    catalog = scene_catalog._read(api, project, strict=True)
    heads = scene_catalog._heads(api, project)
    base_title = catalog["titles"].get(scene_id) or heads.get(scene_id, {}).get("name") or spec.name
    suffix = f" (continuação do quadro {frame})"
    new_title = title or base_title[:scene_catalog.TITLE_MAX - len(suffix)] + suffix
    try:
        drawn = viewer_spec(api, source, data)
    except ValueError as error:
        raise api.Refusal(str(error)) from error
    with tempfile.TemporaryDirectory(prefix="low-poly-continuity-") as folder:
        spec_file, output = Path(folder) / "scene.json", Path(folder) / "continuity.json"
        spec_file.write_text(json.dumps(drawn, ensure_ascii=False), encoding="utf-8")
        selection = ("--selected", json.dumps(object_ids)) if mode == "vehicles" and object_ids is not None else ()
        try:
            api.run_node(SCRIPT, "--spec", str(spec_file), "--frame", str(frame), "--timeline", timeline,
                         "--mode", mode, "--output", str(output), *selection, timeout=TIMEOUT)
        except RuntimeError as error:
            raise api.Refusal("A continuidade não pôde ser capturada: " + str(error).strip()[:500]) from error
        try:
            result = json.loads(output.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            raise api.Refusal(INCOMPATIBLE + " O arquivo de saída está ausente ou ilegível.") from None
    continued, summary = _validated(api, result, spec, frame, timeline, mode)
    if mode == "vehicles":
        tracks = drawn.get("impact_poses", {}).get("vehicle_tracks", {})
        if not continued.vehicle_resume or continued.vehicle_resume.keys() - tracks.keys():
            raise api.Refusal(INCOMPATIBLE + " A retomada exige trilhas físicas salvas.")
        if object_ids is not None:
            continued.vehicle_resume = {k:v for k,v in continued.vehicle_resume.items() if k in selected}
            if not continued.vehicle_resume:
                raise api.Refusal("Inclua um carro com reação física já iniciada no quadro escolhido.")
    if object_ids is not None:
        continued.objects = [obj for obj in continued.objects if obj.id in selected]
        if direction := continued.direction:
            direction.performances = [walk for walk in direction.performances if walk.actor in selected]
            direction.pairs = [pair for pair in direction.pairs if set(pair) <= selected]
            continued.ground_paths = _directed_routes(continued)
            continued.object_speed_windows = {k: v for k, v in continued.object_speed_windows.items() if k in selected}
            if not direction.performances:
                continued.direction = None
        if continued.soft_contact and not selected.intersection(continued.soft_contact.actors):
            continued.soft_contact = None
        if isinstance(summary.get("initial_velocity_m_s"), dict):
            summary["initial_velocity_m_s"] = {k:v for k,v in summary["initial_velocity_m_s"].items() if k in selected}
        continued = SceneSpec.model_validate(continued.model_dump(mode="json"))
    new_id = f"{continued.name[:34]}-{uuid4().hex[:12]}"
    try:
        extra = {}
        if spec.body_interaction:
            extra["pair_source"] = spec.model_dump(mode="json")
        if mode == "vehicles" and result.get("baked_impacts"):
            extra["continued_impacts"] = api.validated_impacts(result["baked_impacts"], continued)
        described = api.build_revision(project, new_id, continued, capture_preview=True, **extra)
    except (ValueError, RuntimeError) as error:
        raise api.Refusal("A continuação não pôde ser publicada: " + str(error).splitlines()[0][:300]) from error
    origin = {"kind": "continuation", "scene_id": scene_id, "revision": base_revision, "frame": frame,
              "timeline": timeline, "mode": mode}

    origin["initial_revision"] = described["revision"]
    if object_ids is not None:
        origin["object_ids"] = object_ids

    def change(data, heads):
        active, _ = scene_catalog._arrange(api, project, data, heads)
        order = [scene for scene in active if scene != new_id]
        order.insert(order.index(scene_id) + 1 if scene_id in order else len(order), new_id)
        data["order"] = order
        data["titles"][new_id] = new_title
        data["origins"] = {**(data.get("origins") or {}), new_id: origin}
        if copy_request:
            data["copy_requests"] = {**(data.get("copy_requests") or {}), new_id: copy_request}
        return data
    published = scene_catalog._mutate(api, project, None, change, new_id)
    return {**described, "title": new_title, "origin": origin, "summary": summary,
            "catalog": {key: published[key] for key in KEYS}}


def register(mcp, api):
    meta = {"ui": {"visibility": ["model", "app"]}}
    @mcp.tool(meta=meta, annotations=ToolAnnotations(readOnlyHint=True, destructiveHint=False, openWorldHint=False))
    def audit_low_poly_continuity(scene_id: Slug, project: Slug = "default") -> dict:
        """Compara a continuação atual à sua primeira revisão e confere a dependência de origem."""
        origin = scene_catalog._read(api, project, strict=True).get("origins", {}).get(scene_id)
        if not origin or not origin.get("initial_revision"):
            raise api.Refusal("Esta cena não tem uma captura inicial registrada para comparar.")
        heads = scene_catalog._heads(api, project)
        current = heads[scene_id]["head_revision"]
        def read(revision):
            return api.read_json(api.revision_path(project, scene_id, revision) / "scene.json")
        initial, latest = read(origin["initial_revision"]), read(current)
        a, b = ({item["id"]: item for item in data["objects"]} for data in (initial, latest))
        changed = {key: sorted(field for field in set(a[key]) | set(b[key])
                               if a[key].get(field) != b[key].get(field)) for key in a.keys() & b.keys()}
        changed = {k:v for k,v in changed.items() if v}
        source_head = heads.get(origin["scene_id"], {}).get("head_revision")
        fields = sorted(k for k in set(initial) | set(latest) if k != "objects" and initial.get(k) != latest.get(k))
        return dict(scene_id=scene_id, revision=current, origin=origin, source_head=source_head,
                    source_changed=source_head != origin["revision"], added=sorted(b.keys()-a.keys()),
                    removed=sorted(a.keys()-b.keys()), changed_objects=changed, changed_fields=fields,
                    unchanged=not changed and not fields and a.keys()==b.keys() and source_head==origin["revision"])

    write = ToolAnnotations(readOnlyHint=False, destructiveHint=False, openWorldHint=False)

    @mcp.tool(meta=meta, annotations=write)
    async def continue_low_poly_scene(
        scene_id: Slug, base_revision: Revision, frame: Frame, project: Slug = "default",
        timeline: Timeline = "video", mode: Mode = "pose", title: scene_catalog.Title | None = None,
        copy_request: Request | None = None, object_ids: Selection | None = None,
    ) -> dict:
        """Cria uma cena nova e independente que continua outra a partir de um quadro. A origem não muda.
        timeline=video conta os quadros do vídeo final, depois da montagem; scene, os quadros de tela antes dela.
        mode=vehicles retoma carros, rotas e peças físicas a 1× após impacto. Leve todos para preservar a cadeia de contatos.
        mode=flight retoma flight-1 no ar ou flight-2 inclusive no piso com a velocidade física original a 1×, câmera e demais objetos fixos.
        mode=pose começa na pose do quadro e mantém a duração original; motion conserva até 240 quadros de
        movimento a partir dele, inclusive, e não vale no último quadro. object_ids seleciona objetos, [] leva só ambiente e câmera. Omita para todos."""
        return await asyncio.to_thread(continue_scene, api, project, scene_id, base_revision, frame, timeline,
                                       mode, title, copy_request, object_ids)

    return continue_low_poly_scene
