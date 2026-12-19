"""Read the requested project once, then compile take/1 without a workspace or renderer."""

from bisect import bisect_left, bisect_right
from contextvars import ContextVar
from dataclasses import dataclass, field
from hashlib import sha256
import json
import math
from pathlib import Path

from pydantic import ValidationError

import cinematic_timeline as timeline
import scene_catalog
from appearance import insertion_mode, prepare_insertions
from choreography import (BASE_UPPER, clip_seconds, compile_choreography, coverage_rules, replace_performance, resolve_target,
                          screen_source, validate_coverage)
from choreography_spec import ChoreographyPlan, DirectedClip
from paths import round_half_up, source_frame_at, source_instant
from scene_spec import SceneSpec, UNIVERSAL_MOTIONS, object_path_key
from scripts import ual_catalog
from scripts.ual_pilot import verified_pilot
from take_spec import (
    Bind, Candidates, CameraChange, Coverage, Edit, Event, Light, NewBasis, Perform,
    Protection, ReplacePerformance, RollCut, SceneBasis, Shot, Stage, TakeRequest, TimelineBasis, Window,
)


COMPILER = "take/1.11"
EDITING = {"edit", "roll_cut"}
SCOPES = {"editing": EDITING, "camera": {"camera", "coverage"}, "lighting": {"light"},
          "acting": {"perform", "bind", "event", "replace_performance"},
          "scene": {"stage", "event", "perform", "bind", "camera", "light", "coverage", "replace_performance"}}
LIMIT = "Montagem indisponível nesta conexão. Proponha os cortes no chat, no mesmo projeto. Nada foi aplicado."
ASSETS = {"universal_pro": "universal-mannequin.glb", "universal_female": "universal-mannequin-female.glb",
          "ual1": "universal-animation-1.glb"}
http_connection = ContextVar("http_connection", default=None)


def capabilities(mcp):
    mcp = http_connection.get() or mcp
    names = {tool.name for tool in mcp._tool_manager.list_tools()
             if "model" in ((tool.meta or {}).get("ui", {}).get("visibility", ["model"]))}
    app = {t.name for t in mcp._tool_manager.list_tools()
           if "app" in (t.meta or {}).get("ui", {}).get("visibility", [])}
    jobs = {"get_low_poly_take_job", "cancel_low_poly_take_job"}
    rehearse = jobs | {"rehearse_low_poly_take", "plan_low_poly_take"} <= names
    check = jobs | {"check_low_poly_take"} <= names
    append = {"get_low_poly_timeline", "get_low_poly_timeline_version", "append_low_poly_timeline_version"} <= names
    replace = {"get_low_poly_timeline", "save_low_poly_timeline"} <= names
    editing = append or replace
    planning = "plan_low_poly_take" in names
    # An external connector may further filter this registry. The client must intersect tools/list.
    operations = ["stage", "event", "perform", "replace_performance", "bind", "camera", "light", "coverage"]
    return {
        "contract": "take/1" if planning else None,
        "planner": "plan_low_poly_take" if planning else None,
        "apply": "apply_low_poly_take" if "apply_low_poly_take" in names else None,
        "operations": (operations + (sorted(EDITING) if editing else [])) if planning else [],
        "timeline": editing,
        "timeline_replace": replace,
        **({"timeline_append":"append_low_poly_timeline_version"} if append else {}),
        "read_delivery": {"get_low_poly_timeline", "get_low_poly_timeline_delivery"} <= names,
        "review_timeline": http_connection.get() is None and {
            "get_low_poly_timeline", "get_low_poly_timeline_delivery", "review_low_poly_timeline"} <= names,
        "timeline_audio": {
            "info": {"get_low_poly_timeline", "get_low_poly_timeline_audio_info"} <= names,
            "import": editing and "import_low_poly_timeline_audio" in names,
            "bind": editing,
            "preview": {"get_low_poly_timeline", "get_low_poly_timeline_audio", "get_low_poly_timeline_source"} <= app,
            "export": "get_low_poly_timeline" in names and "export_low_poly_timeline" in names,
            "guides": "get_low_poly_timeline" in names and "export_low_poly_timeline_guides" in names,
            "format": "WAV PCM16 stereo 48000 Hz, 16 MiB, Q1 = sample 0",
        },
        "read_timeline": "get_low_poly_timeline" in names,
        "rehearsal": "rehearse_low_poly_take" if rehearse else None,
        "check": "check_low_poly_take" if check else None,
        "jobs": sorted(jobs) if rehearse or check else [],
        "panel": jobs | {"get_low_poly_capabilities"} <= app and (rehearse or check),
        "check_targets": (["revision"] + (["timeline"] if "get_low_poly_timeline" in names else []) +
                          (["rehearsal"] if rehearse else [])) if check else [],
        "temporary_limits": {"seconds": 900, "images": 1800, "diagnostics": 20000,
                             "png_mib": 256} if rehearse or check else None,
        "checks": ["gesture_visibility"] if check else [],
        "alternative": None if rehearse and check else
            "Mantenha a proposta no chat neste servidor e projeto. Sem a operação, deixe a prova pendente.",
        "limit": None if editing else LIMIT,
        "note": "Planejamento estrutural sem gravação ou prova visual. Confira tools/list nesta conexão.",
    }


@dataclass
class Inputs:
    cinema: dict
    scene: SceneSpec | None = None
    head: str | None = None
    locked: bool = False
    version: int | None = None
    timeline: dict | None = None
    sources: dict = field(default_factory=dict)
    edits: dict = field(default_factory=dict)
    resources: dict = field(default_factory=dict)
    clips: dict = field(default_factory=dict)
    tracks: dict = field(default_factory=dict)
    origin: dict | None = None


def model_key(actor):
    return "universal_female" if actor.model in ("female", "universal_female") else "universal_pro"


def bundled_resources(objects):
    """The installed package is the minimum inventory. Never resolve a path from a clip ID."""
    models = {model_key(actor) for item in objects for actor in (item.actor, item.rider) if actor}
    result = {}
    for key in sorted(models | ({"ual1"} if models else set())):
        path = Path(__file__).parent / "web" / "assets" / ASSETS[key]
        if path.is_file() and not path.is_symlink():
            result[key] = sha256(path.read_bytes()).hexdigest()
    return result


def clip_inventory(state, requested):
    """05a supplies restrictions, never permission to play a clip. Pin in-place data only."""
    if not requested:
        return
    if not ual_catalog.INDEX.is_file():
        return
    catalog = json.loads(ual_catalog.INDEX.read_text(encoding="utf-8"))
    package = catalog["package"]
    # Both libraries require the base walk, even a proposal naming only Yes.
    if package["status"] == "verified":
        state.resources["ual1_expected"] = package["expected_sha256"]
    pilot = None
    if any(e["id"] in requested and e["library"] == "ual2" and e["state"] == "packaged"
           and not e["restriction"] for e in catalog["entries"]):
        try:
            pilot = verified_pilot(ual_catalog.INDEX.parent, catalog)
        except (OSError, ValueError):
            pass  # Unavailable pilot must not block independent operations.
    for entry in catalog["entries"]:
        if entry["id"] not in requested:
            continue
        state.clips[entry["id"]] = entry
        variant = entry["variants"]["in_place"]
        if (pilot and entry["library"] == "ual2" and entry["name"] in pilot["clips"]
                and entry["state"] == variant["state"] == "packaged" and variant["source_status"] == "verified"):
            state.resources["ual2"] = pilot["sha256"]
            state.resources[entry["id"]] = variant["channels_sha256"]
            state.resources["pilot_models"] = pilot["model_sha256"]
        if (entry["library"] == "ual1" and entry["name"] in UNIVERSAL_MOTIONS and entry["state"] == "packaged"
                and package["status"] == "verified" and package["expected_sha256"] == state.resources.get("ual1")
                and variant["state"] == "packaged" and variant["source_status"] == "verified"):
            state.resources[entry["id"]] = variant["channels_sha256"]


class InvalidTrack(ValueError):
    def __init__(self, kind):
        label = "queda" if kind == "physics" else "impactos"
        super().__init__(f"Trilha de {label} ausente, inválida ou divergente da revisão. Confira a base.")
        self.take_error = dict(code="INVALID_TRACK", track=kind, message=str(self))


def validate_drop(data, scene):
    """The baked box uses a fixed 240 Hz clock, including legacy solver revisions."""
    poses, tick = data.get("poses"), data.get("impact_tick")
    release = scene.physics_carry.release_at if scene.physics_carry else 0
    if (not scene.physics_drop or data.get("object") != scene.physics_drop
            or type(data.get("schema")) not in (int, float) or data["schema"] != 1
            or data.get("hz") != 240 or not isinstance(data.get("engine"), str)
            or type(data.get("release_seconds", 0)) not in (int, float) or data.get("release_seconds", 0) != release
            or not isinstance(poses, list) or not 1 <= len(poses) <= 2401
            or type(tick) is not int or not 0 <= tick < len(poses)):
        raise InvalidTrack("physics")
    for pose in poses:
        if (not isinstance(pose, list) or len(pose) != 7
                or not all(type(n) in (int, float) and math.isfinite(n) for n in pose)
                or abs(math.hypot(*pose[3:]) - 1) > 1e-3):
            raise InvalidTrack("physics")


def validate_saved_impacts(api, data, scene, *, legacy=False):
    api.validated_impacts(data, scene)
    # The solver emits one segment for each reachable pose event. The viewer
    # looks up the exact (object id, event.at) pair and otherwise ignores it.
    end = api.source_end(scene.animation)
    actual = {key: [s["at"] for s in segments] for key, segments in data["tracks"].items()}
    expected = {}
    for key in api.impact_bodies(scene):
        times = [e.at for e in scene.pose_events[key]]
        saved = actual.get(key, [])
        if legacy and scene.vehicle_resume:
            # Match continuedPoseEvents. At most one ULP of the largest source
            # frame (7200), only when the stored segment is exactly on the grid.
            starts = set(saved)
            for i, (at, start) in enumerate(zip(times, saved)):
                rounded = round_half_up(at)
                if at not in starts and rounded == start and abs(at-rounded) <= math.ulp(7200.0):
                    times[i] = rounded
            if len(set(times)) != len(times):
                raise InvalidTrack("impacts")
        # Every mark shown by the preview, including the last, is mandatory.
        # Older solvers also emitted a terminal segment just beyond the end.
        # Accept only the exact ordered list for a known historical cutoff.
        visible = [at for at in times if at <= end]
        if len(saved) > len(visible):
            padded = [at for at in times if at <= end + 1e-9]
            if legacy and saved != padded:
                raw_end = source_frame_at(scene.animation.frames, scene.animation)
                padded = [at for at in times if at - raw_end <= 1e-9]
            visible = padded
        if visible:
            expected[key] = visible
    if actual != expected:
        raise InvalidTrack("impacts")


def frozen_tracks(api, path, scene, metadata=None, *, strict=False):
    """Hash and decode exactly the same bytes. A verified path alone can change before use."""
    if metadata is None:
        metadata = api.read_json(path / "revision.json")
    hashes, poses = {}, {}
    for kind, field, required in (("physics", "physics_poses", scene.physics_drop),
                                  ("impacts", "impact_poses", scene.vehicle_resume or api.impacts_apply(scene))):
        record = metadata.get(kind)
        if record is None and not required:
            continue
        file = path / (field.replace("_", "-") + ".json")
        if not isinstance(record, dict) or file.is_symlink():
            raise InvalidTrack(kind)
        try:
            raw = api.revision_bytes(file)
            hashes[kind] = sha256(raw).hexdigest()
            if hashes[kind] != record.get("poses_sha256"):
                raise InvalidTrack(kind)
            decoded = json.loads(raw)
            if not isinstance(decoded, dict):
                raise InvalidTrack(kind)
            for name in ("engine", "hz", "solver_version"):
                if name in record and record[name] != decoded.get(name, "legacy" if name == "solver_version" else None):
                    raise InvalidTrack(kind)
            if kind == "physics":
                validate_drop(decoded, scene)
            else:
                validate_saved_impacts(api, decoded, scene, legacy=not strict and "take" not in metadata)
        except InvalidTrack:
            raise
        except (OSError, ValueError, OverflowError) as exc:
            raise InvalidTrack(kind) from exc
        poses[field] = decoded
    return hashes, poses


def coverage(scene):
    return [rule.model_dump(mode="json") for rule in coverage_rules(scene)]


def saved_scene(raw, metadata=None):
    """Use web/scene.js defaults on saved JSON only, before hashing or editing it."""
    scene = SceneSpec.model_validate(timeline.saved_format(raw))
    if "seed" not in scene.model_fields_set:
        scene.seed = 0
    # prepareTrack carries the preceding heading through a key with no rotation.
    for item in scene.objects:
        heading = item.rotation_z
        for key in item.keyframes:
            if "rotation_z" not in key.model_fields_set:
                key.rotation_z = heading
            heading = key.rotation_z
    default = {"urban_street": 31, "coastal_village": 39}.get(scene.preset, 36)
    for camera in [scene.camera, *scene.cameras]:
        if camera and "lens" not in camera.model_fields_set and not getattr(camera, "event_move", None):
            camera.lens = default
    if scene.choreography:
        validate_coverage(scene, scene.choreography.plan)
    link = (metadata or {}).get("take") or {}
    if "coverage_sha256" in link and digest(coverage(scene)) != link["coverage_sha256"]:
        raise ValueError("A cobertura salva diverge da revisão.")
    return scene


def source_dependencies(scene, resources, tracks, approval):
    return dict(scene=digest(scene.model_dump(mode="json")), resources=resources, tracks=tracks,
                approval=digest(approval) if approval else None, coverage_sha256=digest(coverage(scene)))


def source_resources(scene):
    resources = bundled_resources(scene.objects)
    requested = {"ual1/" + actor.motion for item in scene.objects for actor in (item.actor, item.rider)
                 if actor and actor.motion}
    if scene.direction:
        requested.update(p.clip for p in scene.direction.performances if hasattr(p, "clip"))
    clip_inventory(Inputs({}, resources=resources), requested)
    return resources


def saved_dependencies(api, project, key, catalog):
    scene_id, revision = key.split("/")
    path = api.revision_path(project, scene_id, revision)
    spec = saved_scene(api.read_json(path / "scene.json"), api.read_json(path / "revision.json"))
    tracks, _ = frozen_tracks(api, path, spec)
    return source_dependencies(spec, source_resources(spec), tracks, scene_catalog._approval(catalog, scene_id))


def read_inputs(api, request, cinema):
    basis, project = request.basis, request.project
    state = Inputs(cinema)
    if isinstance(basis, NewBasis):
        state.scene = SceneSpec.model_validate(basis.scene.model_dump())
    elif isinstance(basis, SceneBasis):
        path = api.latest_revision(project, basis.scene_id)
        if not path:
            raise ValueError("Cena ausente neste projeto.")
        state.head = path.name
        if state.head != basis.base_revision:
            return state
        state.scene = saved_scene(api.read_json(path / "scene.json"), api.read_json(path / "revision.json"))
        state.locked = bool(scene_catalog._approval(scene_catalog._read(api, project, strict=True), basis.scene_id))
        if not state.locked:
            state.tracks, _ = frozen_tracks(api, path, state.scene)
    if state.scene:
        additions = [op.element for op in request.operations if isinstance(op, Stage)]
        state.resources = bundled_resources([*state.scene.objects, *additions])
        proposed = [*state.scene.objects, *additions] if isinstance(basis, NewBasis) else additions
        requested = {op.clip for op in request.operations if isinstance(op, Perform)}
        if any(isinstance(op, ReplacePerformance) for op in request.operations):
            requested.update(op.performance.clip for op in request.operations if isinstance(op, ReplacePerformance))
            requested.update("ual1/" + actor.motion for item in state.scene.objects
                             for actor in (item.actor, item.rider) if actor and actor.motion)
        requested.update("ual1/" + item.actor.motion for item in proposed if item.actor and item.actor.motion)
        if state.scene.direction:
            requested.update(p.clip for p in state.scene.direction.performances if hasattr(p, "clip"))
        clip_inventory(state, requested)
    if cinema["timeline"] and basis.expected_version is not None:
        state.version, clips, audio = timeline.read_edit(api, project)
        if state.version == basis.expected_version:
            if audio is not None:
                timeline.sound.capture(api, project, audio.get("id"), audio)
            state.timeline = timeline.plan(api, project, state.version, clips, audio)
            for i, op in enumerate(request.operations, 1):
                if isinstance(basis, TimelineBasis) and isinstance(op, Edit) and all(isinstance(c, timeline.Clip) for c in op.clips):
                    try:
                        state.edits[i] = timeline.plan(api, project, state.version, op.clips, audio)
                    except ValueError as exc:
                        state.edits[i] = str(exc)
        # Pin the actual sources even if a revision file is replaced in place.
        catalog = scene_catalog._read(api, project, strict=True) if state.timeline else None
        for plan in [state.timeline, *state.edits.values()]:
            if not isinstance(plan, dict):
                continue
            for c in plan["clips"]:
                key = c["scene_id"] + "/" + c["revision"]
                if key in state.sources:
                    continue
                state.sources[key] = saved_dependencies(api, project, key, catalog)
    if (isinstance(basis, SceneBasis) and not state.locked
            and any(isinstance(op, ReplacePerformance) for op in request.operations)):
        from take_commit import verified_origin
        state.origin = verified_origin(api, project, basis, state)
    return state


def digest(value):
    data = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)
    return sha256(data.encode()).hexdigest()


def protections(preserve, state):
    normalized = []
    for rule in preserve:
        if isinstance(rule, str):
            normalized.append(rule)
            continue
        if rule.target == "timeline":
            if not state.cinema["timeline"]:
                # Keep the unresolved constraint in the partial proposal. No edit can run.
                normalized.append(rule)
                continue
            if not state.timeline:
                raise ValueError("Proteção de montagem exige uma versão disponível.")
            frames = state.timeline["frames"]
        else:
            if not state.scene:
                raise ValueError("Na montagem proteja a cena por grupos.")
            frames = state.scene.animation.frames
            if rule.target != "scene":
                item = resolve_target(state.scene, rule.target)
                if rule.channel == "actor" and not item.actor:
                    raise ValueError("A proteção integral de atuação exige um ator.")
        if rule.interval and rule.interval.last > frames:
            raise ValueError("Proteção fora da duração da base.")
        channels = ("identity", "pose", "time", "path") if rule.channel == "actor" else (rule.channel,)
        normalized.extend(rule.model_copy(update={"channel": channel}) for channel in channels)
    return normalized


def overlaps(a, b, animation=None):
    if a is None or b is None:
        return True
    first, last = max(a.first, b.first), min(a.last, b.last)
    # A monotone clock can map disjoint display windows to the same frozen pose.
    # Cuts and visual requirements remain in display frames.
    return first <= last or (animation is not None and
                             source_instant(first, animation) <= source_instant(last, animation))


def protected(rules, target, channel, interval, animation=None):
    for rule in rules:
        if isinstance(rule, Protection):
            if rule.target == target and rule.channel == channel and overlaps(interval, rule.interval, animation):
                return True
        elif (rule == "world" and target.startswith(("object:", "event:"))
              or rule == "cameras" and target.startswith("camera")
              or rule == channel):
            return True
    return False


def roll_cut(plan, op):
    entries = plan["clips"]
    if op.before_clip > len(entries):
        raise ValueError("O corte indicado não existe nesta versão.")
    i = op.before_clip - 1
    left, right = entries[i-1:i+1]
    if (right["transition"] != "cut" or left["last"] + 1 != right["first"]
            or any(left[k] != right[k] for k in ("scene_id", "revision"))):
        raise ValueError("Use corte seco entre trechos contíguos da mesma revisão.")
    old, new = right["start_frame"], op.output_frame
    tail = entries[i+1]["transition_frames"] if i+1 < len(entries) else 0
    if not left["start_frame"] + left["transition_frames"] < new <= right["end_frame"] - tail:
        raise ValueError("O corte deve manter ao menos um quadro puro de cada lado.")
    first = right["first"] + new - old
    return (Window(first=min(old, new), last=max(min(old, new), max(old, new)-1)),
            {"last": left["last"], "first": right["first"], "output_frame": old},
            {"last": first-1, "first": first, "output_frame": new})


def describe_edits(operations):
    """Describe only supplied intent. A filtered connection cannot resolve the source."""
    lines = []
    for op in operations:
        if isinstance(op, RollCut):
            lines.append(f"Trecho {op.before_clip} a partir de Q{op.output_frame}.")
        elif isinstance(op, Edit):
            for c in op.clips:
                if isinstance(c, timeline.Clip):
                    view = "principal" if c.primary else c.camera_id or "ativa"
                    lines.append(f"{c.scene_id}/{c.revision} Q{c.first}–{c.last} · {view} · "
                                 f"{c.transition} ({c.transition_frames} q)")
    return lines


class Blocked(ValueError):
    def __init__(self, code, message, *, question=None, **detail):
        super().__init__(message)
        self.code, self.question, self.detail = code, question, detail


def conflict(target, channel, interval=None, **detail):
    channels = {"lens": "a distância focal", "location": "a posição", "look_at": "a mira",
                "path": "o percurso", "pose": "a pose", "time": "o tempo", "edit": "o corte",
                "total_frames": "a duração", "lighting": "a luz", "focus_distance": "o foco"}
    label = channels.get(channel, "a escolha anterior")
    raise Blocked("CHANNEL_CONFLICT", "Canal protegido ou já dirigido.",
                  question=f"Quer manter {label} de {target.split(':')[-1]} ou permitir a mudança?",
                  target=target, channel=channel, interval=interval.model_dump() if interval else None, **detail)


def pose_windows(scene):
    """Mirror segmentAt in web/directed-segments.js, in the common source clock.

    Pose influence is wider than channel ownership. A seam may sample the next
    clip before its own clock begins. Frozen frames can also alias either edge.
    """
    animation = scene.animation
    source = [source_instant(q, animation) for q in range(1, animation.frames + 1)]
    source.append(round_half_up(source_frame_at(animation.frames + 1, animation)))
    clips = [p for p in scene.direction.performances if isinstance(p, DirectedClip)]
    outgoing = {(p.actor, source[p.interval.last]): p for p in clips}
    for p in clips:
        first, last = p.interval.first, p.interval.last
        start = source[first - 1]
        low = bisect_left(source, start)
        high = bisect_right(source, source[last - 1], hi=animation.frames)
        previous = outgoing.get((p.actor, start))
        if previous and not previous.blend_out and not p.blend_in:
            fade = min(3 * animation.fps / 30, (start - source[previous.interval.first - 1]) / 2)
            # The exact start of the fade has weight zero.
            while low and 1 - (start - source[low - 1]) / fade > 0:
                low -= 1
        yield (p.actor, first), Window(first=low + 1, last=high)


def replacement_changes(base, candidate, before, after):
    """One description for the proposal, blend protections and receipt verification."""
    part, event, rule = after
    key = part.actor, part.interval.first
    old, new = (dict(pose_windows(s))[key] for s in (base, candidate))
    affected = Window(first=min(old.first, new.first), last=max(old.last, new.last))
    for channel, target, interval, previous, current in zip(
            ("pose", "event", "coverage"), ("object:" + part.actor, "event:" + event.id, rule.camera),
            (part.interval, part.interval, rule.interval), before, after, strict=True):
        if previous != current:
            item = dict(channel=channel, target=target, interval=interval, before=previous.model_dump(mode="json"),
                        after=current.model_dump(mode="json"))
            if channel == "pose":
                item.update(affected_interval=affected.model_dump(), before_interval=old.model_dump(),
                            after_interval=new.model_dump())
            yield item


class Compiler:
    def __init__(self, request, state):
        self.request, self.state = request, state
        self.scene = state.scene
        if isinstance(request.basis, NewBasis):
            self.scene, _ = prepare_insertions(state.scene, set())
        self.initial = self.scene
        self.rules, self.operations, self.diff, self.issues, self.warnings = [], [], [], [], []
        self.used, self.question = {}, None
        self.segments = {}
        self.base_resources = {}

    def resource(self, key):
        if not (fingerprint := self.state.resources.get(key)):
            raise Blocked("ASSET_UNAVAILABLE", "Recurso ausente no pacote.", resource=key)
        self.used[key] = fingerprint

    def require_clip(self, clip, actor, repeat):
        entry = self.state.clips.get(clip)
        if entry and entry["restriction"]:
            raise Blocked("ASSET_UNAVAILABLE", "Ciclo em revisão ou isolado. Preserve o gesto solicitado.",
                          resource=clip, restriction=entry["restriction"])
        if not entry or model_key(actor) not in entry["models"] or entry["kind"] == "aim_pose":
            raise Blocked("ASSET_UNAVAILABLE", "Clipe indisponível para este corpo.", resource=clip)
        if clip.startswith("ual2/"):
            if self.state.resources.get("ual1_expected") != self.state.resources.get("ual1"):
                raise Blocked("ASSET_UNAVAILABLE", "Pacote-base da marcha divergente.", resource="ual1")
            self.resource("ual2")
            body = "female" if model_key(actor) == "universal_female" else "mannequin"
            if self.state.resources.get("pilot_models", {}).get(body) != self.state.resources.get(model_key(actor)):
                raise Blocked("ASSET_UNAVAILABLE", "Corpo divergente do manifesto.", resource=clip)
        self.resource(clip)
        if repeat == "loop" and entry["kind"] != "cycle":
            raise Blocked("UNSUPPORTED_CAPABILITY", "O clipe não é um ciclo.", resource=clip)

    def actor_resources(self, item, *, proposed=True):
        if actor := item.actor or item.rider:
            self.resource(model_key(actor))
            self.resource("ual1")
            if proposed and actor.motion:
                self.require_clip("ual1/" + actor.motion, actor, "once")

    def validate(self):
        basis, record = self.request.basis, self.request.record
        if record.brief.action not in ("plan", "revise", "create"):
            raise Blocked("SCOPE", "Só planeje tomadas solicitadas. Discussão termina no brief.")
        if ((record.brief.action == "create" and not isinstance(basis, NewBasis))
                or (record.brief.action == "revise" and isinstance(basis, NewBasis))):
            raise Blocked("SCOPE", "A ação do brief não corresponde à base.")
        if record.brief.question and not record.question_at:
            raise Blocked("DECISION", "Falta uma decisão.", question=record.brief.question)
        if record.question_at and (not record.brief.question or record.question_at > len(self.request.operations)):
            raise ValueError("Confira a pergunta e o índice da operação afetada.")
        if isinstance(basis, SceneBasis) and basis.base_revision != self.state.head:
            raise Blocked("STALE_BASE", "A cena recebeu outra revisão.", expected=basis.base_revision,
                          found=self.state.head)
        if self.state.locked:
            raise Blocked("SCENE_LOCKED", "A cena aprovada está protegida.")
        if any(isinstance(op, ReplacePerformance) for op in self.request.operations):
            if not isinstance(basis, SceneBasis) or len(self.request.operations) != 1:
                raise Blocked("SCOPE", "Substitua uma atuação por vez em uma revisão de cena.")
            if not self.state.origin:
                raise Blocked("INVALID_MANIFEST", "A troca exige uma tomada de origem verificável.")
        if not self.state.cinema["timeline"]:
            if isinstance(basis, TimelineBasis):
                raise Blocked("UNSUPPORTED_CAPABILITY", LIMIT)
            if basis.expected_version is not None or any(
                    isinstance(rule, Protection) and rule.target == "timeline" for rule in self.request.preserve):
                # This dependency invalidates the hash, not independent scene operations.
                requirement = (f"a versão {basis.expected_version}" if basis.expected_version is not None
                               else "a proteção solicitada")
                self.problem(Blocked("UNSUPPORTED_CAPABILITY",
                                     f"Montagem indisponível nesta conexão. Não foi possível verificar {requirement}.",
                                     expected=basis.expected_version))
        elif self.state.version != basis.expected_version:
            raise Blocked("STALE_BASE", "A versão da montagem mudou.", expected=basis.expected_version,
                          found=self.state.version)
        self.rules = protections(self.request.preserve, self.state)
        if self.scene:
            for item in self.scene.objects:
                self.actor_resources(item, proposed=isinstance(basis, NewBasis))
            if self.scene.direction:
                for part in self.scene.direction.performances:
                    if hasattr(part, "clip"):
                        self.require_clip(part.clip, resolve_target(self.scene, "object:" + part.actor).actor, part.repeat)
            if isinstance(basis, NewBasis) and self.scene.insertion_appearance == "ask" and any(
                    item.appearance is None for item in self.scene.objects):
                self.warnings.append("Confirme Clay ou Color dos novos elementos antes de gravar.")

    def apply_proposal(self, i, op):
        """An operation contributes all its differences or none of them."""
        scene, record, basis = self.scene, self.request.record, self.request.basis
        if record.question_at == i:
            raise Blocked("DECISION", "Falta uma decisão.", question=record.brief.question)
        if (record.scope and op.type not in SCOPES[record.scope]
                or record.scope == "acting" and isinstance(op, Event) and op.event.cues):
            raise Blocked("SCOPE", "Operação fora do escopo indicado.",
                          question="Mantenho o limite indicado ou incluo também essa mudança?")
        if isinstance(basis, TimelineBasis) and op.type not in EDITING:
            raise Blocked("SCOPE", "Montagem só altera cortes. Hesitar com o corpo exige atuação.",
                          question="Quer adiar a revelação no corte ou mudar a atuação da cena?")
        if op.type not in self.state.cinema["operations"]:
            raise Blocked("UNSUPPORTED_CAPABILITY", LIMIT if op.type in EDITING else "Operação indisponível nesta conexão.")
        changes = []

        def change(target, channel, before, after, interval=None, **detail):
            if before == after:
                return
            clock = scene.animation if target.startswith("object:") else None
            if protected(self.rules, target, channel, interval, clock):
                conflict(target, channel, interval, **detail)
            for previous in self.diff:
                # Coverage is a requirement, not a camera writer. Multiple
                # subjects may have to remain visible in the same shot.
                if channel != "coverage" and previous["target"] == target and previous["channel"] == channel:
                    window = Window(**previous["interval"]) if previous["interval"] else None
                    if overlaps(window, interval, clock):
                        conflict(target, channel, interval, **detail)
            changes.append(dict(operation=i, target=target, channel=channel, before=before, after=after,
                                interval=interval.model_dump() if interval else None, **detail))

        if op.type in EDITING:
            if basis.expected_version is None:
                raise ValueError("Informe expected_version para propor cortes.")
            plan = self.state.timeline
            if isinstance(basis, TimelineBasis) and self.operations and (
                    isinstance(op, Edit) or self.operations[0]["type"] == "edit"):
                # Even an unchanged replacement has no diff to conflict with a roll.
                conflict("timeline", "edit")
            if isinstance(op, RollCut):
                if not isinstance(basis, TimelineBasis):
                    raise ValueError("roll_cut exige a montagem como base.")
                window, before, after = roll_cut(plan, op)
                for other in self.operations:
                    if other["type"] == "roll_cut" and (
                            (other["before_clip"] - op.before_clip) * (other["output_frame"] - op.output_frame) <= 0):
                        conflict("timeline", "edit", window)
                change("timeline", "edit", before, after, window)
            else:
                if isinstance(basis, TimelineBasis):
                    candidate = self.state.edits.get(i)
                    if not isinstance(candidate, dict):
                        raise ValueError(candidate or "Use somente trechos com revisão fixa.")
                    frames = candidate["frames"]
                else:
                    for clip in op.clips:
                        if not isinstance(clip, Shot) or clip.last > scene.animation.frames:
                            raise ValueError("Use trechos locais dentro da duração da cena.")
                        resolve_target(scene, clip.camera)
                    frames = sum(c.last-c.first+1 for c in op.clips)
                    if frames > 1800:
                        raise ValueError("Use até 1800 quadros de saída.")
                    timeline.sound.check_duration(plan.get("audio"), frames, scene.animation.fps)
                previous = [{k: c[k] for k in timeline.Clip.model_fields} for c in plan["clips"]]
                change("timeline", "edit", previous, op.model_dump(mode="json")["clips"])
                change("timeline", "total_frames", plan["frames"], frames)
        elif isinstance(op, ReplacePerformance):
            scene = self.replace(op, change)
        elif isinstance(op, Stage):
            item = op.element
            mode = insertion_mode(item, scene.insertion_appearance)
            if mode and not item.appearance:
                item = item.model_copy(update={"appearance": mode})
                op = op.model_copy(update={"element": item})
            if any(o.id == item.id for o in scene.objects):
                raise Blocked("IDENTITY_PROTECTED", "O ID já existe. A identidade foi mantida.", target=item.id)
            change("object:" + item.id, "identity", None, item.model_dump(mode="json"))
            scene = scene.model_copy(update={"objects": [*scene.objects, item]})
            self.actor_resources(item)
            if not item.appearance and scene.insertion_appearance == "ask":
                self.warnings.append(f"Confirme Clay ou Color de {item.id} antes de gravar.")
        elif isinstance(op, Event):
            event = op.event
            for target in event.participants:
                resolve_target(scene, target)
            if screen_source(event.setup_at, scene.animation) >= screen_source(event.resolve_at, scene.animation):
                conflict("event:" + event.id, "time")
            change("event:" + event.id, "event", None, event.model_dump(mode="json"))
            for cue in event.cues:
                for field in cue.model_dump(exclude_none=True, exclude={"target", "at"}):
                    target, channel = cue.target, field
                    if not target.startswith("camera"):
                        target = "object:" + target.split(":")[1]
                        channel = "path" if field == "location" else "pose"
                    # Interpolated cues can affect the track outside the event window.
                    change(target, channel, None, event.id)
                    if channel == "path" and protected(self.rules, target, "pose", None):
                        item = resolve_target(scene, target)
                        if item.actor and item.actor.pose == "standing":
                            # Even a stationary legacy location track resamples the actor.
                            raise Blocked(
                                "CHANNEL_CONFLICT",
                                "A marca de posição recalcula a marcha e pode alterar a pose protegida "
                                "antes do evento por interpolação.",
                                question=f"Quer manter a pose de {item.id} ou permitir que a marca altere a atuação?",
                                target=target, channel="pose", dependency="path", event=event.id,
                            )
            plan = scene.choreography.plan if scene.choreography else ChoreographyPlan()
            updated = ChoreographyPlan.model_validate({**plan.model_dump(), "events": [*plan.events, event]})
            compiled = compile_choreography(scene, updated, scene.choreography)
            scene = scene.model_copy(update={"choreography": compiled})
        elif isinstance(op, CameraChange):
            camera = resolve_target(scene, op.target)
            updates = {}
            for channel, value in op.model_dump(mode="json", exclude_none=True, exclude={"target", "type"}).items():
                name = "target" if channel == "look_at" else channel
                change(op.target, channel, camera.model_dump(mode="json")[name], value)
                updates[name] = value
            if changes and (camera.keyframes or op.target in scene.ground_paths or
                            scene.choreography and any(t.target == op.target for t in scene.choreography.tracks)):
                conflict(op.target, changes[0]["channel"])
            updated = type(camera).model_validate({**camera.model_dump(), **updates})
            move = getattr(camera, "event_move", None)
            if (move and move.kind == "dolly" and updated.target != camera.target
                    and updated.location == camera.location):
                # The eye interpolates towards the aim and holds its endpoint after the event.
                event = next(e for e in scene.choreography.plan.events if e.id == move.event)
                clock = scene.animation
                start = round_half_up(source_frame_at(1 + event.setup_at * clock.fps, clock))
                first = next(q for q in range(1, clock.frames + 1) if source_instant(q, clock) > start)

                def endpoint(cam):
                    return [x + (y - x) * (1 - 1 / move.ratio) for x, y in zip(cam.location, cam.target)]

                change(op.target, "location", endpoint(camera), endpoint(updated),
                       Window(first=first, last=clock.frames), dependency="look_at", event=move.event)

            if op.target == "camera":
                scene = scene.model_copy(update={"camera": updated})
            else:
                scene = scene.model_copy(update={"cameras": [updated if c.id == camera.id else c for c in scene.cameras]})
        elif isinstance(op, Light):
            # A preset replaces the active rig even when it matches the fallback.
            before = scene.lighting if scene.light_rig is None else {
                "lighting": scene.lighting, "light_rig": scene.light_rig.model_dump(mode="json")}
            change("scene", "lighting", before, op.preset)
            scene = scene.model_copy(update={"lighting": op.preset, "light_rig": None})
            if changes and any(isinstance(rule, Protection) and rule.target.startswith("object:") for rule in self.rules):
                self.warnings.append("A iluminação global também afeta a aparência do personagem protegido.")
        else:
            op = self.performance(op, change)
            if isinstance(op, Coverage) and op.model_dump(mode="json") in self.operations:
                return

        if isinstance(op, (Stage, CameraChange, Event)):
            if scene.animation.editorial_reverse and scene.choreography:
                raise ValueError("Reverso editorial incompatível com coreografia protegida.")
            scene = SceneSpec.model_validate(scene.model_dump(), context={"verified_clips": self.used.keys()})
            if scene.choreography and not isinstance(op, Event):
                compile_choreography(scene, scene.choreography.plan, scene.choreography)
        self.scene = scene
        self.operations.append(op.model_dump(mode="json", exclude_none=True))
        if isinstance(op, (Bind, Coverage)) or isinstance(op, Perform) and op.channel:
            self.segments[i] = self.operations[-1]
        self.diff.extend(changes)

    def replace(self, op, change):
        candidate, before, after = replace_performance(self.scene, op)
        part = after[0]
        target = "object:" + part.actor
        self.base_resources = self.used.copy()
        self.require_clip(part.clip, resolve_target(candidate, target).actor, part.repeat)
        candidate = SceneSpec.model_validate(candidate.model_dump(), context={"verified_clips": self.used.keys()})
        compile_choreography(candidate, candidate.choreography.plan, self.scene.choreography)
        for item in replacement_changes(self.scene, candidate, before, after):
            if item["channel"] == "pose":
                for channel in ("pose", "time"):
                    affected = Window(**item["affected_interval"])
                    if protected(self.rules, target, channel, affected, candidate.animation):
                        conflict(target, channel, part.interval, affected_interval=affected.model_dump())
            change(**item)
        # The proposal pins the original resources too. Only surviving clips belong to the new viewer.
        retained = {p.clip for p in candidate.direction.performances if isinstance(p, DirectedClip)}
        if op.expected_clip not in retained:
            self.used.pop(op.expected_clip)
        if not any(clip.startswith("ual2/") for clip in retained):
            self.used.pop("ual2", None)
        self.warnings.append("A substituição exige novo ensaio das emendas, dos apoios e da cobertura.")
        return candidate

    def activation_changes(self, candidate):
        """Adopting direction/1 replaces every legacy actor sampler for the whole take.

        These are dependencies of the first clip, not additional pose writers.
        A valid new rail binding also requires at least one directed clip.
        """
        i = next(i for i, op in self.segments.items() if op["type"] == "perform")
        span = Window(first=1, last=candidate.animation.frames)
        for root in candidate.direction.performances:
            if isinstance(root, DirectedClip):
                continue
            target = "object:" + root.actor
            if protected(self.rules, target, "pose", span, candidate.animation):
                raise Blocked("CHANNEL_CONFLICT",
                              f"Ativar direction/1 troca o controlador de {root.actor} em Q1–{span.last} "
                              "e pode alterar a pose protegida fora do gesto.",
                              question=f"Quer manter a pose de {root.actor} ou permitir a troca de controlador?",
                              operation=i, target=target, channel="pose", dependency="direction/1",
                              interval=self.segments[i]["interval"], affected_interval=span.model_dump())
            yield dict(operation=i, target=target, channel="pose", interval=span.model_dump(),
                       affected_interval=span.model_dump(), before={"controller": "legacy"},
                       after={"controller": "direction/1", **root.model_dump(mode="json")})

    def validate_score(self):
        """Validate one complete proposal, including cues added after a binding."""
        if not self.segments:
            return
        # Save diagnostic rules with the event contract until the director
        # explicitly adopts direction/1. Migrate them exactly once on activation.
        if self.scene.direction is None and all(op["type"] == "coverage" for op in self.segments.values()):
            record = self.scene.choreography
            rules = coverage(self.scene)
            for op in self.segments.values():
                rule = {k: v for k, v in op.items() if k != "type"}
                if rule not in rules:
                    rules.append(rule)
            score = ChoreographyPlan.model_validate({**record.plan.model_dump(), "coverage": rules})
            compiled = compile_choreography(self.scene, score, record)
            self.scene = self.scene.model_copy(update={"choreography": compiled})
            return
        data = self.scene.model_dump(mode="json")
        if "direction" not in data:
            marks = {cue.target: event.id for event in self.scene.choreography.plan.events
                     for cue in event.cues if cue.location is not None}
            roots = []
            for item in self.scene.objects:
                if item.kind == "actor":
                    event = marks.get("object:" + item.id)
                    roots.append(dict(actor=item.id, root="choreography", event=event) if event
                                 else dict(actor=item.id, root="trajectory"))
            data["direction"] = dict(version="direction/1", performances=roots)
            if inherited := data["choreography"]["plan"].pop("coverage", None):
                data["direction"]["coverage"] = inherited
        keys = {"perform": "performances", "bind": "bindings", "coverage": "coverage"}
        for op in self.segments.values():
            entries = data["direction"].setdefault(keys[op["type"]], [])
            entry = {k: v for k, v in op.items() if k != "type"}
            if op["type"] != "coverage" or entry not in entries:
                entries.append(entry)
        candidate = SceneSpec.model_validate(data, context={"verified_clips": self.used.keys()})
        windows = dict(pose_windows(candidate))
        for change in self.diff:
            i = change["operation"]
            if i not in self.segments or change["channel"] != "pose":
                continue
            op = self.segments[i]
            requested = Window(**op["interval"])
            affected = windows[op["actor"], requested.first]
            change["affected_interval"] = affected.model_dump()
            if protected(self.rules, change["target"], "pose", affected, candidate.animation):
                conflict(change["target"], "pose", requested, affected_interval=affected.model_dump(), operation=i)
        if self.scene.direction is None:
            self.diff.extend(self.activation_changes(candidate))
            self.diff.sort(key=lambda change: change["operation"])
            self.warnings.append("A primeira atuação dirigida pode mudar a pose de todos os atores durante a tomada inteira.")
        self.scene = candidate
        if candidate.animation.speed_windows:
            self.warnings.append("Ritmo alterado. Confira novamente os acentos, a cobertura e os apoios no ensaio.")

    def plan_binding(self, op, change):
        target = "object:" + op.actor
        surface = resolve_target(self.scene, "object:" + op.surface)
        if op.anchor not in ("left_forearm", "right_forearm") or op.point is None or surface.kind != "cube":
            raise Blocked("UNSUPPORTED_CAPABILITY", "Vínculo exige antebraço e marca no topo de uma barra fixa.")
        for channel in ("pose", "time"):
            if protected(self.rules, target, channel, op.interval, self.scene.animation):
                conflict(target, channel, op.interval)
        change(target, op.anchor, None, op.model_dump(mode="json", exclude={"type"}), op.interval)
        self.warnings.append("Marca de antebraço proposta. Contato, alcance e soltura exigem ensaio.")
        return op

    def performance(self, op, change):
        scene = self.scene
        events = scene.choreography.plan.events if scene.choreography else []
        event = next((e for e in events if e.id == op.event), None)
        if not event:
            raise ValueError("Evento ausente na cena.")
        candidates = op.actor.candidates if isinstance(op.actor, Candidates) else [op.actor]
        actors = {}
        for name in candidates:
            target = "object:" + name
            actor = resolve_target(scene, target)
            if not actor.actor:
                raise ValueError("A atuação exige um ator UAL.")
            if target in event.participants:
                actors[name] = actor
        if not actors:
            raise ValueError("O ator deve participar do evento.")
        if len(actors) > 1:
            raise Blocked("AMBIGUOUS_ACTOR", "Mais de um participante corresponde ao pedido.",
                          question="Quem deve fazer o gesto entre " + ", ".join(sorted(actors)) + "?")
        name, actor = next(iter(actors.items()))
        op = op.model_copy(update={"actor": name})
        target = "object:" + name
        window = op.interval
        animation = scene.animation
        if (window.last > animation.frames or window.first < 1 + event.setup_at * animation.fps - 1e-8
                or window.last > 1 + event.resolve_at * animation.fps + 1e-8):
            raise ValueError("Intervalo fora do evento ou da cena.")
        if isinstance(op, Coverage):
            resolve_target(scene, op.camera)
            rule = op.model_dump(mode="json")
            if op.model_dump(mode="json", exclude={"type"}) not in coverage(scene) and rule not in self.operations:
                change(op.camera, "coverage", None, rule, window)
            self.warnings.append("Cobertura solicitada. A exigência por si só não ativa gestos ou marcha. "
                                 "Visibilidade e oclusão ainda não verificadas.")
            return op
        if isinstance(op, Bind):
            return self.plan_binding(op, change)
        if (actor.actor.pose != "standing" or actor.captured_walk or scene.body_interaction or scene.physics_carry
                or scene.fall or scene.flight or scene.soft_contact or name in scene.object_speed_windows
                or animation.editorial_reverse or op.clock != "elapsed"):
            raise Blocked("UNSUPPORTED_CAPABILITY", "Esta combinação de atuação e controlador ainda não está disponível.")
        if source_instant(window.first, animation) >= source_instant(window.last, animation):
            conflict(target, "time", window)
        if scene.direction:
            for part in scene.direction.performances:
                if part.actor == name and hasattr(part, "interval") and overlaps(part.interval, window, animation):
                    conflict(target, "pose", window)
        if op.sway is not None and (op.channel != "dance" or op.clip != "ual1/Dance_Loop"):
            raise Blocked("UNSUPPORTED_CAPABILITY", "sway exige Dance_Loop no canal dance.")
        self.require_clip(op.clip, actor.actor, op.repeat)
        if op.clip.startswith("ual2/") or op.channel is not None:
            body = op.clip in ("ual2/Idle_Rail_Loop", "ual2/Idle_Rail_Call")
            dance = op.channel == "dance" and op.clip in BASE_UPPER
            channel = "dance" if dance else "body" if body else "upper_body"
            duration = round_half_up(source_frame_at(window.last + 1, animation)) - source_instant(window.first, animation)
            if (op.channel not in (None, channel) or actor.actor.motion or actor.actor.gait != "walk"
                    or actor.project_asset or scene.object_speed_windows or scene.physics_drop or scene.architecture
                    or (not op.clip.startswith("ual2/") and op.clip not in BASE_UPPER)
                    or (body and (actor.keyframes or actor.pitch or actor.roll or op.turn or op.blend_in or op.blend_out
                                  or object_path_key(name) in scene.ground_paths or any(t.target == target for t in scene.choreography.tracks)))
                    or (op.offset_s or 0) >= clip_seconds(op.clip)
                    or (op.repeat == "once" and duration / animation.fps + (op.offset_s or 0) > clip_seconds(op.clip) + 1e-9)
                    or (op.blend_in or 0) + (op.blend_out or 0) > duration):
                raise Blocked("UNSUPPORTED_CAPABILITY", "Trecho incompatível com canal, tempo ou controlador.")
            op = op.model_copy(update={"channel": channel})
        elif any(x is not None for x in (op.offset_s, op.turn, op.look_up, op.blend_in, op.blend_out)):
            raise Blocked("UNSUPPORTED_CAPABILITY", "Declare o canal para configurar a transição.")
        if op.clip == "ual2/Idle_No_Loop" and op.repeat != "once":
            raise Blocked("UNSUPPORTED_CAPABILITY", "A recusa da plataforma admite um único trecho.")

        change(target, "pose", actor.actor.motion, op.clip, window)
        change(target, "time", None, op.event, window)
        self.warnings.append("Atuação proposta. A emenda, o apoio e a leitura do gesto ainda exigem ensaio.")
        return op

    def problem(self, exc, index=None):
        if isinstance(exc, Blocked):
            code, message, detail = exc.code, str(exc), exc.detail
            self.question = self.question or exc.question
        elif isinstance(exc, ValidationError):
            code, message, detail = "INVALID_PLAN", exc.errors()[0]["msg"], {}
        else:
            code, message, detail = "INVALID_PLAN", str(exc), {}
        self.issues.append({"code": code, "operation": index, "message": message, **detail})

    def run(self):
        try:
            self.validate()
        except ValueError as exc:
            self.problem(exc)
        else:
            for i, op in enumerate(self.request.operations, 1):
                try:
                    self.apply_proposal(i, op)
                except ValueError as exc:
                    self.problem(exc, i)
            try:
                self.validate_score()
            except ValueError as exc:
                # No partial score can attest a continuous rail stance. Keep
                # independent operations, with their original request indices.
                self.problem(exc)
                rejected = {i: op for i, op in self.segments.items()
                            if self.scene.direction is not None or op["type"] != "coverage"}
                self.operations = [op for op in self.operations if op not in rejected.values()]
                self.diff = [d for d in self.diff if d["operation"] not in rejected]
        codes = {issue["code"] for issue in self.issues}
        status = ("conflict" if "STALE_BASE" in codes else "needs_clarification" if self.question
                  else "blocked" if codes else "planned")
        basis = self.request.basis.model_dump(mode="json", exclude_none=True)
        if isinstance(self.request.basis, NewBasis):
            for obj, item in zip(basis["scene"]["objects"], self.initial.objects):
                if item.appearance:
                    obj["appearance"] = item.appearance
        rules = [rule.model_dump(exclude_none=True) if isinstance(rule, Protection) else rule for rule in self.rules]
        dependencies = {"resources": self.used}
        if self.base_resources:
            dependencies["base_resources"] = self.base_resources
            dependencies["origin"] = self.state.origin
        if self.scene:
            dependencies["coverage_sha256"] = digest(coverage(self.scene))
        if isinstance(self.request.basis, SceneBasis) and self.state.scene:
            dependencies["scene"] = digest(self.state.scene.model_dump(mode="json"))
            dependencies["tracks"] = self.state.tracks
        if self.state.sources:
            dependencies["sources"] = self.state.sources
        if self.state.timeline:
            if "audio" in self.state.timeline:
                dependencies["audio"] = self.state.timeline["audio"]
            dependencies["clips"] = [{k: clip[k] for k in timeline.Clip.model_fields}
                                     for clip in self.state.timeline["clips"]]
        normalized = dict(project=self.request.project, basis=basis, operations=self.operations, preserve=rules,
                          scope=self.request.record.scope, dependencies=dependencies, compiler=COMPILER)
        result = {
            **normalized, "version": "take/1", "status": status, "plan_hash": digest(normalized) if not codes else None,
            "record": self.request.record.model_dump(mode="json", exclude_unset=True, exclude_none=True),
            "diff": self.diff, "warnings": self.warnings, "issues": self.issues, "question": self.question,
            "cinema": self.state.cinema, "applied": False,
        }
        if isinstance(self.request.basis, TimelineBasis) and "UNSUPPORTED_CAPABILITY" in codes:
            result["unverified_description"] = describe_edits(self.request.operations)
        if not codes and isinstance(self.request.basis, TimelineBasis):
            # A replacement is already validated. Rolls change only the two
            # inclusive trims in each diff, keeping all other clip fields.
            edit = self.state.edits.get(1, self.state.timeline)
            clips = [{k: c[k] for k in timeline.Clip.model_fields} for c in edit["clips"]]
            for change in self.diff:
                op = self.operations[change["operation"] - 1]
                if op["type"] == "roll_cut":
                    i = op["before_clip"] - 1
                    clips[i-1]["last"] = change["after"]["last"]
                    clips[i]["first"] = change["after"]["first"]
            result.update(candidate_clips=clips, coverage_pending=edit["coverage_pending"])
            if edit["coverage_pending"]:
                self.warnings.append("Cobertura pendente. Confira os gestos na câmera exibida, inclusive nas transições.")
        return result


def compile_take(request: TakeRequest, state: Inputs):
    """Only validated choices enter the computation. Neither the request nor the snapshot is mutated."""
    return Compiler(request, state).run()
