"""Publish a take/1. The committed revision itself is the operation journal."""
from contextlib import ExitStack
from contextvars import ContextVar
from dataclasses import dataclass
from hashlib import sha256
import json
import os
import sqlite3
from pathlib import Path
from typing import Annotated, Literal
from uuid import uuid4

from pydantic import Field, TypeAdapter

from choreography import directed_clock, event_timeline, prepare_choreography, replace_performance
from revision_store import CorruptRevision, InvalidHistory, RevisionStoreError, StaleHead, UnknownRevision
import scene_catalog
from scene_spec import SceneSpec
import take_plan as plan
from take_rehearsal import Refused, fixed, source
from take_spec import NewBasis, Operations, Perform, Protection, ReplacePerformance, SceneBasis, TakeRequest, TimelineBasis

OPERATIONS = TypeAdapter(Operations)
# A single actor guard in the input expands into four channel guards.
# The receipt stores the expanded form. The public limit remains 200.
PROTECTIONS = TypeAdapter(Annotated[
    list[Protection | Literal["world", "cameras", "lighting", "total_frames"]], Field(max_length=800),
])


# Distinct from the process-local job owner. Only the authenticated transport
# sets this value, never a field from the proposal or an HTTP request header.
principal = ContextVar("take_writer", default=None)
MANIFEST = "take-manifest.json"
RECEIPT = "take-receipt.json"


@dataclass(frozen=True)
class Operation:
    request: TakeRequest
    folder: Path
    key: str
    operation_id: str
    content: str
    fingerprint: str

    @property
    def replacement(self):
        first = self.request.operations[0]
        return first if isinstance(first, ReplacePerformance) else None

    def lookup(self, api):
        """Search all revisions, including archived scenes and superseded heads."""
        project = self.request.project
        if api.workspace_path(project) != self.folder:
            raise Refused("STALE_BASE", "A pasta do projeto mudou.")
        for path, link, receipt, legacy in _links(api, project):
            if link["key"] != self.key:
                continue
            if link["digest"] != self.content:
                raise Refused("OPERATION_CONFLICT", "Esta chave já identifica outra proposta.",
                              expected=link["digest"], found=self.content,
                              scene_id=path.parents[1].name, revision=path.name)
            if receipt["operation_id"] != self.operation_id or receipt["plan_hash"] != self.fingerprint:
                raise Refused("INVALID_RECEIPT", "Recibo inconsistente. Confira a revisão.")
            if legacy:
                # Recovery may be the first process to run after rename.
                sync_publication(path)
            return receipt
        return None


def _binding(link):
    return plan.digest([link["key"], link["digest"]])


def _journal(api, project, path, stored=None):
    """Check the private receipt before using even the key to filter a revision."""
    names = ("revision.json", MANIFEST, RECEIPT)
    try:
        if stored:
            store, record = stored
            if not isinstance(record.metadata, dict):
                raise ValueError
            if "take" not in record.metadata and not {MANIFEST, RECEIPT}.intersection(record.files):
                return None
            if any(record.files[name].kind != "core" for name in names):
                raise ValueError
            meta, receipt = [json.loads(api.stored_file(store, record, name))
                             for name in ("revision.json", RECEIPT)]
            if meta != record.metadata:
                raise ValueError
        else:
            if any((path / name).is_symlink() for name in names):
                raise ValueError
            present = [(path / name).is_file() for name in names]
            meta = api.read_json(path / names[0]) if present[0] else {}
            if "take" not in meta and not any(present[1:]):
                return None
            if not all(present):
                raise ValueError
            receipt = api.read_json(path / RECEIPT)
        link = meta["take"]
        ids = dict(project=project, scene_id=path.parents[1].name, revision=path.name)
        if (not isinstance(receipt["operation_id"], str) or receipt["plan_hash"] != receipt["manifest"]["plan_hash"]
                or receipt["binding_sha256"] != _binding(link) or plan.digest(receipt) != link["receipt_sha256"]
                or plan.digest(receipt["manifest"]) != link["manifest_sha256"]
                or any(receipt[k] != v or meta[k] != v for k, v in ids.items())):
            raise ValueError
        return link, receipt
    except (KeyError, TypeError, ValueError, CorruptRevision, UnknownRevision, FileNotFoundError) as exc:
        raise Refused("INVALID_RECEIPT", "Vínculo de tomada inconsistente. Confira o histórico.") from exc


def _links(api, project):
    compact = set()
    try:
        store = api.history(project)
        records = store.list(project, reject_orphans=True) if store else []
    except InvalidHistory as exc:
        raise Refused("INVALID_REVISION", "Histórico compacto indisponível. Confira o índice.") from exc
    except (CorruptRevision, json.JSONDecodeError) as exc:
        raise Refused("INVALID_RECEIPT", "Histórico compacto inconsistente.") from exc
    if store:
        for record in records:
            path = api.workspace_path(project, record.scene_id, "revisions", record.revision)
            compact.add(path)
            if journal := _journal(api, project, path, (store, record)):
                yield path, *journal, False
    elif api.workspace_path(project, ".history").exists():
        raise Refused("INVALID_REVISION", "Histórico compacto incompleto.")
    for path in api.legacy_revisions(project, include_orphans=True):
        if path not in compact and (journal := _journal(api, project, path)):
            yield path, *journal, True


def _snapshot(state):
    # Compare the inputs, not a second, potentially expensive compilation.
    return plan.digest(dict(head=state.head, locked=state.locked, version=state.version,
                            scene=state.scene.model_dump(mode="json") if state.scene else None,
                            resources=state.resources, clips=state.clips, tracks=state.tracks,
                            sources=state.sources, timeline=state.timeline, origin=state.origin))


def _check_base(request, state):
    basis = request.basis
    if isinstance(basis, SceneBasis) and state.head != basis.base_revision:
        raise Refused("STALE_BASE", "A cena mudou.", expected=basis.base_revision, found=state.head)
    if state.locked:
        raise Refused("SCENE_LOCKED", "A cena está aprovada e protegida.", found=state.head)
    if basis.expected_version is not None and not state.cinema["timeline"]:
        raise Refused("UNSUPPORTED_CAPABILITY", plan.LIMIT)
    if state.version != basis.expected_version:
        raise Refused("STALE_BASE", "A montagem mudou.", expected=basis.expected_version, found=state.version)


@dataclass(frozen=True)
class Prepared:
    operation: Operation
    result: dict
    inputs: str
    scene_hash: str
    tracks: dict

    def revalidate(self, api, spec):
        request = self.operation.request
        state = plan.read_inputs(api, request, plan.capabilities(api.mcp))
        _check_base(request, state)
        current = _snapshot(state)
        if current != self.inputs or self.result["compiler"] != plan.COMPILER:
            raise Refused("DEPENDENCY_CHANGED", "A base ou os recursos mudaram.",
                          expected=self.inputs, found=current)
        previous = None
        if isinstance(request.basis, SceneBasis):
            previous, _, _, _ = fixed(api, request.project, request.basis.scene_id, state.head)
            if previous != state.scene:
                raise Refused("STALE_BASE", "A revisão mudou durante a leitura.")
        try:
            checked = prepare_choreography(spec, previous, allow_change=True, extend_direction=True,
                                           replacement=self.operation.replacement)
        except ValueError as exc:
            raise Refused("IDENTITY_PROTECTED", "Confira a identidade e a coreografia protegidas.") from exc
        if plan.digest(checked.model_dump(mode="json")) != self.scene_hash:
            raise Refused("IDENTITY_PROTECTED", "A cena preparada diverge da proposta.")


def _prepare(api, operation):
    request = operation.request
    state = plan.read_inputs(api, request, plan.capabilities(api.mcp))
    _check_base(request, state)
    compiler = plan.Compiler(request, state)
    result = compiler.run()
    if result["status"] != "planned":
        raise Refused(result["issues"][0]["code"], "Recompile a proposta.", issues=result["issues"])
    if operation.fingerprint != result["plan_hash"]:
        raise Refused("HASH_MISMATCH", "O plano ou os recursos mudaram.",
                      expected=operation.fingerprint, found=result["plan_hash"], dependencies=result["dependencies"])
    if all(item.type in plan.EDITING for item in request.operations):
        next_tool = plan.timeline.next_writer(api,request.project)
        if not next_tool:
            return dict(status="editing_only",applied=False,project=request.project,next_tool=None,
                        message="Montagem somente para leitura neste projeto e conexão.")
        return dict(status="editing_only", applied=False, project=request.project, next_tool=next_tool)
    if any(op["type"] == "perform" and "channel" not in op for op in compiler.operations):
        raise Refused("UNSUPPORTED_CAPABILITY", "Declare um canal de atuação executável.")
    path = metadata = previous = None
    if isinstance(request.basis, SceneBasis):
        previous, path, approval, metadata = fixed(api, request.project, request.basis.scene_id, state.head)
        if approval or previous != state.scene:
            raise Refused("STALE_BASE", "A base ou aprovação mudou.")
    candidate = SceneSpec.model_validate(compiler.scene.model_dump())
    existing = {item.id for item in previous.objects} if previous else set()
    if any(item.id not in existing and item.appearance is None for item in candidate.objects):
        raise Refused("DECISION", "Confirme Clay ou Color dos novos elementos antes de gravar.")
    candidate = prepare_choreography(candidate, previous, allow_change=True, extend_direction=True,
                                     replacement=operation.replacement)
    source(api, candidate, path, metadata=metadata, expected_tracks=state.tracks)
    prepared = Prepared(operation, result, _snapshot(state), plan.digest(candidate.model_dump(mode="json")),
                        state.tracks)
    return api.build_revision(request.project, request.basis.scene_id if previous else None, candidate,
                              parent=state.head, direction=request.record, require_current=bool(previous),
                              allow_choreography_change=True, baked_from=path, take=prepared)


def verified_origin(api, project, basis, state):
    """A replacement makes its parent historical. Never strand an unverifiable cut."""
    try:
        manifest = validate_manifest(api, project, basis.scene_id, basis.base_revision)["manifest"]
    except Refused:
        return None
    if not manifest or manifest["scene_sha256"] != plan.digest(state.scene.model_dump(mode="json")):
        return None
    tracks = {k: v for k, v in manifest["tracks"].items() if k in ("physics", "impacts")}
    if (state.tracks != tracks or plan.source_resources(state.scene) != manifest["resources"]
            or any(state.resources.get(k) != v for k, v in manifest["resources"].items())):
        return None
    key = basis.scene_id + "/" + basis.base_revision
    if key in state.sources and state.sources[key] != plan.source_dependencies(
            state.scene, manifest["resources"], tracks, None):
        return None
    return dict(revision=basis.base_revision, manifest_sha256=plan.digest(manifest))


def _resolution(api, path, scene, meta):
    data = scene.model_dump(mode="json")
    tracks, poses = plan.frozen_tracks(api, path, scene, meta, strict=True)
    viewer = api.revision_bytes(path / "scene.html")
    embedded = viewer.partition(b'<script id="scene-spec" type="application/json">')[2].partition(b"</script>")[0]
    if not embedded or json.loads(embedded) != {**data, **poses}:
        raise Refused("INVALID_MANIFEST", "A prévia não reproduz a cena e as trilhas da revisão.")
    for name in ("fall", "body_interaction"):
        if track := (data.get(name) or {}).get("track"):
            tracks[name] = plan.digest(track)
    if scene.choreography:
        tracks["choreography"] = plan.digest(data["choreography"]["tracks"])
    direction = data.get("direction", {})
    channels = [dict(item) for item in direction.get("performances", [])]
    for channel in channels:
        if window := channel.get("interval"):
            channel["timing"] = {edge: directed_clock(scene, q, channel["actor"]) for edge, q in window.items()}
    return dict(compiler=plan.COMPILER, scene_sha256=plan.digest(data), resources=plan.source_resources(scene),
                tracks=tracks, clock=data["animation"], duration_seconds=scene.animation.frames / scene.animation.fps,
                events=event_timeline(scene.choreography.plan, scene.animation) if scene.choreography else [],
                channels=channels, bindings=direction.get("bindings", []),
                coverage=plan.coverage(scene),
                viewer_sha256=sha256(viewer).hexdigest())


def _check_inventory(scene, declared, inventory):
    # The compiler consumes a subset of the complete inventory. Inherited
    # actor.motion and pilot metadata need not be explicit operations.
    required = {plan.model_key(actor) for obj in scene.objects for actor in (obj.actor, obj.rider) if actor}
    if required:
        required.add("ual1")
    if scene.direction:
        clips = {p.clip for p in scene.direction.performances if isinstance(p, plan.DirectedClip)}
        required.update(clips)
        if any(name.startswith("ual2/") for name in clips):
            required.add("ual2")
    if not required <= declared.keys() or any(inventory.get(k) != v or not v for k, v in declared.items()):
        raise ValueError


def _check_performances(scene, operations, diff):
    # perform appends. A light-only revision may inherit all of its channels.
    declared = [(i, op) for i, op in enumerate(operations, 1) if isinstance(op, Perform)]
    times = [item for item in diff if item["channel"] == "time" and item["interval"] is not None]
    if len(times) != len(declared):
        raise ValueError
    if not declared:
        return
    if not scene.direction:
        raise ValueError
    # The compiler keeps input order even when it folds repeated coverage
    # or omits unchanged fields. All changes at one position belong together.
    groups = {}
    last = 0
    for row in diff:
        position = row["operation"]
        if type(position) is not int or not max(last, 1) <= position <= 100:
            raise ValueError
        groups.setdefault(position, []).append(row)
        last = position
    appended = scene.direction.performances[-len(declared):]
    windows = dict(plan.pose_windows(scene))
    # Repeated coverage requirements collapse in operations. Receipt indices
    # keep the original input positions, shared by each pose/time pair.
    offset = 0
    for (index, op), part, timing in zip(declared, appended, times, strict=True):
        position = timing["operation"]
        if (position < index + offset or position + len(operations) - index > 100
                or position > index and not any(o.type == "coverage" for o in operations[:index-1])):
            raise ValueError
        offset = position - index
        if not op.channel or plan.DirectedClip.model_validate(
                op.model_dump(exclude={"type"}, exclude_none=True)) != part:
            raise ValueError
        target = "object:" + part.actor
        window = part.interval.model_dump()
        affected = windows[part.actor, part.interval.first].model_dump()
        common = dict(operation=position, target=target, interval=window, before=None)
        expected = [dict(common, channel="pose", after=part.clip, affected_interval=affected),
                    dict(common, channel="time", after=part.event)]
        rows = groups[position]
        # The first clip may also have activated direction/1 for all actors.
        if index == declared[0][0] and len(rows) > 2:
            span = dict(first=1, last=scene.animation.frames)
            expected.extend(dict(operation=position, target="object:" + root.actor, channel="pose",
                                 interval=span, affected_interval=span, before={"controller": "legacy"},
                                 after={"controller": "direction/1", **root.model_dump(mode="json")})
                            for root in scene.direction.performances if not isinstance(root, plan.DirectedClip))
        if rows != expected:
            raise ValueError


def _check_replacement_source(base, manifest, changes):
    deps = manifest["dependencies"]
    inventory = plan.source_resources(base)
    _check_inventory(base, deps["base_resources"], inventory)
    key = manifest["scene_id"] + "/" + manifest["parent_revision"]
    clips = deps.get("clips", [])
    sources = deps.get("sources", {})
    selected = any(c["scene_id"] + "/" + c["revision"] == key for c in clips)
    if selected != (key in sources):
        raise ValueError
    if selected and sources[key] != plan.source_dependencies(base, inventory, deps["tracks"], None):
        raise ValueError
    if manifest["compiler"] == "take/1.10":
        return
    proposal = manifest["proposal"]
    scope = proposal["scope"]
    if scope is not None and "replace_performance" not in plan.SCOPES[scope]:
        raise ValueError
    timeline = None
    if "clips" in deps:
        frames = sum(c["last"] - c["first"] + 1 - c["transition_frames"] for c in clips)
        timeline = dict(frames=frames)
    state = plan.Inputs(dict(timeline=True), scene=base, timeline=timeline)
    rules = plan.protections(PROTECTIONS.validate_python(proposal["preserve"]), state)
    for change in changes:
        if change["channel"] == "pose":
            affected = plan.Window(**change["affected_interval"])
            if any(plan.protected(rules, change["target"], channel, affected, base.animation)
                   for channel in ("pose", "time")):
                raise ValueError
        elif plan.protected(rules, change["target"], change["channel"], plan.Window(**change["interval"])):
            raise ValueError


def _validate_operations(api, path, scene, manifest, receipt):
    operations = OPERATIONS.validate_python(manifest["operations"])
    deps = manifest["dependencies"]
    if (receipt["parent_revision"] != manifest["parent_revision"] or receipt["applied"] is not True
            or receipt["status"] != "applied" or deps["coverage_sha256"] != plan.digest(manifest["coverage"])
            or receipt["candidate_clips"] != _cuts(manifest["operations"], manifest["scene_id"], manifest["revision"])):
        raise ValueError
    _check_inventory(scene, deps["resources"], manifest["resources"])
    _check_performances(scene, operations, receipt["diff"])
    replaced = [op for op in operations if isinstance(op, ReplacePerformance)]
    if not replaced:
        if (all(op.type in plan.EDITING for op in operations) or any(op.type == "roll_cut" for op in operations)
                or "base_resources" in deps or "origin" in deps or "proposal" in manifest
                or any("before_interval" in change for change in receipt["diff"])):
            raise ValueError
        return
    if (len(operations) != 1 or manifest["compiler"] == "take/1.9" or not manifest["parent_revision"]
            or not scene.direction or not scene.choreography):
        raise ValueError
    op = replaced[0]
    if manifest["compiler"] == "take/1.10":
        if "origin" in deps or "proposal" in manifest:
            raise ValueError
    else:
        origin = deps["origin"]
        proposal = manifest["proposal"]
        basis = SceneBasis.model_validate(proposal["basis"])
        if (origin["revision"] != manifest["parent_revision"] or basis.base_revision != origin["revision"]
                or basis.scene_id != manifest["scene_id"] or basis.expected_version != receipt["expected_version"]
                or len(bytes.fromhex(origin["manifest_sha256"])) != 32):
            raise ValueError
        # A detached export can stand alone. If the parent is present, the
        # pinned manifest must actually belong to that revision.
        parent = path.parent / basis.base_revision
        if api.revision_file_exists(parent / "revision.json"):
            prior = api.read_json(parent / MANIFEST)
            if (plan.digest(prior) != origin["manifest_sha256"] or prior["scene_sha256"] != deps["scene"]
                    or prior["revision"] != basis.base_revision or prior["scene_id"] != basis.scene_id
                    or prior["project"] != manifest["project"]):
                raise ValueError
        normalized = {k: manifest[k] for k in ("project", "operations", "dependencies", "compiler")}
        normalized.update({k: proposal[k] for k in ("basis", "preserve", "scope")})
        if plan.digest(normalized) != manifest["plan_hash"]:
            raise ValueError

    # Restore exactly the three allowed fields, without requiring a live parent
    # or its viewer. The previous scene digest also covers the untouched partner.
    data = scene.model_dump(mode="json")
    groups = {"pose": data["direction"]["performances"], "event": data["choreography"]["plan"]["events"],
              "coverage": data["direction"]["coverage"]}
    for change in receipt["diff"]:
        group = groups[change["channel"]]
        group[group.index(change["after"])] = change["before"]
    if plan.digest(data) != deps["scene"]:
        raise ValueError
    base = SceneSpec.model_validate(data)
    expected, before, after = replace_performance(base, op)
    changes = [dict(item, operation=1, interval=item["interval"].model_dump())
               for item in plan.replacement_changes(base, expected, before, after)]
    if (expected != scene or changes != receipt["diff"] or op.expected_clip not in deps["base_resources"]
            or op.performance.clip not in deps["resources"]):
        raise ValueError
    _check_replacement_source(base, manifest, changes)


def validate_manifest(api, project, scene_id, revision):
    """09b export gate. No regeneration, mutation or requirement that this is still head."""
    try:
        path = api.revision_path(project, scene_id, revision)
        try:
            _journal(api, project, path, api.stored_revision(path))
        except Refused as exc:
            raise ValueError from exc
        meta = api.read_json(path / "revision.json")
        if "take" not in meta:
            if not any(api.revision_file_exists(path / name) for name in (MANIFEST, RECEIPT)):
                return {"status": "legacy", "manifest": None}
            raise ValueError
        manifest = api.read_json(path / MANIFEST)
        receipt = api.read_json(path / RECEIPT)
        if (not isinstance(manifest, dict) or plan.digest(manifest) != meta["take"]["manifest_sha256"]
                or manifest.get("version") != "take-manifest/1"
                or receipt["manifest"] != manifest or plan.digest(receipt) != meta["take"]["receipt_sha256"]
                or manifest["parent_revision"] != meta.get("parent_revision")
                or any(manifest[k] != v or meta[k] != v for k, v in
                       dict(project=project, scene_id=scene_id, revision=revision).items())
                or any((path / f).is_symlink() for f in (MANIFEST, RECEIPT, "scene.json", "scene.html", "revision.json"))):
            raise ValueError
        scene = plan.saved_scene(api.read_json(path / "scene.json"), meta)
        if prepare_choreography(scene) != scene:
            raise ValueError
        actual = _resolution(api, path, scene, meta)
        if manifest.get("compiler") in ("take/1.9", "take/1.10"):
            actual["compiler"] = manifest["compiler"]
        differences = sorted(k for k, v in actual.items() if manifest.get(k) != v)
        if differences:
            raise Refused("INVALID_MANIFEST", "Derivado incompatível com a revisão.", differences=differences)
        _validate_operations(api, path, scene, manifest, receipt)
        return {"status": "valid", "manifest": manifest}
    except Refused:
        raise
    except (ValueError, OSError, KeyError, TypeError, AttributeError, RevisionStoreError, sqlite3.Error) as exc:
        raise Refused("INVALID_MANIFEST", "Não foi possível validar o manifesto da revisão.") from exc


def _cuts(operations, scene_id, revision):
    edits = [op for op in operations if op["type"] == "edit"]
    if not edits:
        return []
    return [dict(scene_id=scene_id, revision=revision, first=s["first"], last=s["last"],
                 primary=s["camera"] == "camera", camera_id=s["camera"].partition(":")[2] or None)
            for s in edits[-1]["clips"]]


def sync_path(path):
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def sync_publication(path):
    for folder in (path.parent, path.parents[1], path.parents[2]):
        sync_path(folder)


def publish(api, prepared, stage, spec, metadata):
    """Called by build_revision after all Node/preview work, with no locks held."""
    op, result = prepared.operation, prepared.result
    project, scene_id = metadata["project"], metadata["scene_id"]
    parent, revision = metadata["parent_revision"], metadata["revision"]
    saved = plan.saved_scene(api.read_json(stage / "scene.json"))
    resolution = _resolution(api, stage, saved, metadata)
    if saved != spec or resolution["scene_sha256"] != prepared.scene_hash or any(
            resolution["tracks"].get(k) != v for k, v in prepared.tracks.items()):
        raise Refused("DEPENDENCY_CHANGED", "A prévia não corresponde à tomada preparada.")
    with ExitStack() as locks:
        # Same order as approve(): scene first, then project (also used by timeline.save).
        if parent:
            revisions = api.workspace_path(project, scene_id, "revisions")
            revisions.mkdir(parents=True, exist_ok=True)
            locks.enter_context(scene_catalog._locked(revisions))
        locks.enter_context(scene_catalog._locked(op.folder))
        if receipt := op.lookup(api):
            return receipt
        prepared.revalidate(api, saved)
        if (resolution["resources"] != plan.source_resources(saved) or any(
                resolution["resources"].get(k) != v for k, v in result["dependencies"]["resources"].items())):
            raise Refused("DEPENDENCY_CHANGED", "Os recursos da prévia mudaram.")
        if not parent:
            scene_id = f"{spec.name[:34]}-{uuid4().hex[:12]}"
            metadata["scene_id"] = scene_id
            if api.workspace_path(project, scene_id).exists() or api.latest_revision(project, scene_id):
                raise Refused("STALE_BASE", "O identificador da nova cena já existe.")
        scene_catalog.guard(api, project, scene_id)
        path = api.workspace_path(project, scene_id, "revisions", revision)
        manifest = dict(version="take-manifest/1", project=project, scene_id=scene_id, revision=revision,
                        parent_revision=parent, plan_hash=op.fingerprint, dependencies=result["dependencies"],
                        operations=result["operations"], warnings=result["warnings"], **resolution)
        if op.replacement:
            # Retain the normalized inputs needed to verify the replacement hash offline.
            manifest["proposal"] = {k: result[k] for k in ("basis", "preserve", "scope")}
        link = dict(key=op.key, digest=op.content)
        receipt = dict(status="applied", applied=True, project=project, operation_id=op.operation_id,
                       binding_sha256=_binding(link),
                       scene_id=scene_id, revision=revision, parent_revision=parent, plan_hash=op.fingerprint,
                       diff=result["diff"], manifest=manifest, expected_version=op.request.basis.expected_version,
                       candidate_clips=_cuts(result["operations"], scene_id, revision))
        metadata["take"] = dict(**link, receipt_sha256=plan.digest(receipt),
                                coverage_sha256=result["dependencies"]["coverage_sha256"],
                                manifest_sha256=plan.digest(manifest))
        api.write_json(stage / MANIFEST, manifest)
        api.write_json(stage / RECEIPT, receipt)
        store = api.history(project, create=True)
        if not store:
            path.parent.mkdir(parents=True, exist_ok=True)
        api.publish_revision(stage, path, metadata, store, expected_head=parent)
        return receipt


def _summary(value):
    return {"sha256": plan.digest(value)} if isinstance(value, (dict, list)) else value


READ_ERRORS = (ValueError, OSError, KeyError, RuntimeError, RevisionStoreError, sqlite3.Error)


def _uncertain(project):
    return dict(status="uncertain", applied=None, project=project,
                error=dict(code="PERSISTENCE_UNCERTAIN",
                           message="Persistência não confirmada. Reenvie a mesma proposta com a mesma chave."))


def _failure(api, request, exc):
    error = getattr(exc, "take_error", None) or {"code": "BUILD_FAILED", "message": "Confira a cena e os recursos."}
    current, diff = {}, []
    if isinstance(exc, (CorruptRevision, InvalidHistory)):
        error = dict(code="INVALID_REVISION", message="Histórico compacto inconsistente. Confira os dados da revisão.")
    if isinstance(exc.__cause__, StaleHead):
        stale = exc.__cause__
        current.update(scene_id=stale.scene_id, revision=stale.current_head)
        error = dict(code="STALE_BASE", message="A cena recebeu outra revisão.",
                     expected=stale.expected_head, found=stale.current_head)
    elif error["code"] == "OPERATION_CONFLICT" and isinstance(request.basis, NewBasis):
        try:
            head = api.latest_revision(request.project, error["scene_id"])
            current.update(scene_id=error["scene_id"], revision=head.name if head else None)
        except READ_ERRORS:
            current["readable"] = False
    elif error["code"] == "HASH_MISMATCH":
        current["plan_hash"] = error["found"]
    if isinstance(request.basis, SceneBasis):
        basis = request.basis
        try:
            head = api.latest_revision(request.project, basis.scene_id)
            current["revision"] = head.name if head else None
            current["approved"] = bool(scene_catalog._approval(
                scene_catalog._read(api, request.project, strict=True), basis.scene_id))
            if head and head.name != basis.base_revision:
                path = api.revision_path(request.project, basis.scene_id, basis.base_revision)
                old, new = [plan.saved_scene(api.read_json(p / "scene.json")).model_dump(mode="json")
                            for p in (path, head)]
                for k in sorted(set(old) | set(new)):
                    if old.get(k) != new.get(k):
                        diff.append(dict(target=k, before=_summary(old.get(k)), after=_summary(new.get(k))))
            if current["approved"]:
                diff.append(dict(target="approved", before=False, after=True))
        except READ_ERRORS:
            current["readable"] = False
    if request.basis.expected_version is not None and plan.capabilities(api.mcp)["timeline"]:
        try:
            version, _ = plan.timeline.read(api, request.project)
            current["version"] = version
            if version != request.basis.expected_version:
                diff.append(dict(target="timeline", before=request.basis.expected_version, after=version))
        except READ_ERRORS:
            current["readable"] = False
    if "expected" in error and not diff:
        diff.append(dict(target=error["code"], before=error["expected"], after=error.get("found")))
    conflict = error["code"] in {"STALE_BASE", "OPERATION_CONFLICT", "HASH_MISMATCH",
                                "DEPENDENCY_CHANGED", "SCENE_LOCKED"}
    return dict(status="conflict" if conflict else "blocked", applied=False, project=request.project,
                error=error, current=current, diff=diff)


def apply(api, request, plan_hash, operation_id):
    project = request.project
    if not plan.capabilities(api.mcp)["apply"]:
        return dict(status="blocked", applied=False, project=project,
                    error=dict(code="UNSUPPORTED_CAPABILITY", message="Gravação indisponível nesta conexão."))
    try:
        request.record.for_publication("create" if isinstance(request.basis, NewBasis) else "revise")
    except ValueError:
        return dict(status="blocked", applied=False, project=project,
                    error=dict(code="NOT_AUTHORIZED", message="Confirme a direção de criação ou revisão."))
    try:
        folder = api.workspace_path(project)
        owner = principal.get() or f"stdio:{os.geteuid()}"
        key = plan.digest([owner, str(api.workspace()), str(folder), project, operation_id])
    except (OSError, sqlite3.Error):
        return _uncertain(project)
    content = plan.digest([request.model_dump(mode="json"), plan_hash])
    op = Operation(request, folder, key, operation_id, content, plan_hash)
    try:
        if folder.exists():
            with scene_catalog._locked(folder):
                if receipt := op.lookup(api):
                    return receipt
        edits = all(item.type in plan.EDITING for item in request.operations)
        if edits and not plan.capabilities(api.mcp)["timeline"]:
            raise Refused("UNSUPPORTED_CAPABILITY", plan.LIMIT)
        if isinstance(request.basis, TimelineBasis) and not edits:
            raise Refused("SCOPE", "A montagem só permite cortes.")
        return _prepare(api, op)
    except READ_ERRORS as exc:
        # A concurrent winner may have changed the head while we were preparing.
        try:
            if folder.exists():
                with scene_catalog._locked(folder):
                    if receipt := op.lookup(api):
                        return receipt
        except Refused as lookup_error:
            return _failure(api, request, lookup_error)
        except READ_ERRORS:
            return _uncertain(project)
        return _failure(api, request, exc)
