"""The parent has to survive as a source when a replacement advances the head."""
from copy import deepcopy
from hashlib import sha256

import pytest

import server
import take_commit
import take_plan
import take_rehearsal
from test_take_edits import PROJECT, invoke
from test_take_replacement import original, plan, replace_request


def relink(path, manifest, receipt):
    meta = server.read_json(path / "revision.json")
    receipt["manifest"] = manifest
    meta["take"].update(manifest_sha256=take_plan.digest(manifest), receipt_sha256=take_plan.digest(receipt))
    for name, data in [("revision.json", meta), ("take-receipt.json", receipt), ("take-manifest.json", manifest)]:
        server.write_json(path / name, data)


def test_origin_is_required_and_pinned_even_without_editing(original):
    path = server.revision_path(PROJECT, **original)
    request = replace_request(original)
    first = plan(request)
    manifest = server.read_json(path / "take-manifest.json")
    receipt = server.read_json(path / "take-receipt.json")
    assert first["dependencies"]["origin"]["manifest_sha256"] == take_plan.digest(manifest)
    viewer = path / "scene.html"
    viewer.write_bytes(viewer.read_bytes() + b" ")
    assert plan(request)["issues"][0]["code"] == "INVALID_MANIFEST"
    rehearsal = invoke("rehearse_low_poly_take", **request, plan_hash=first["plan_hash"])
    assert rehearsal["status"] == "blocked"
    manifest["viewer_sha256"] = sha256(viewer.read_bytes()).hexdigest()
    relink(path, manifest, receipt)
    second = plan(request)
    assert second["plan_hash"] and second["plan_hash"] != first["plan_hash"]
    assert invoke("rehearse_low_poly_take", **request, plan_hash=first["plan_hash"])["error"]["code"] == "HASH_MISMATCH"
    for invalid in ({}, dict(manifest, compiler="take/1.99")):
        server.write_json(path / "take-manifest.json", invalid)
        assert not plan(request)["plan_hash"]
    relink(path, dict(manifest, compiler="take/1.99"), receipt)
    assert not plan(request)["plan_hash"]

    meta = server.read_json(path / "revision.json")
    del meta["take"]
    server.write_json(path / "revision.json", meta)
    for name in ("take-manifest.json", "take-receipt.json"):
        (path / name).unlink()
    assert take_commit.validate_manifest(server, PROJECT, **original)["status"] == "legacy"
    assert take_rehearsal.timeline_source(server, PROJECT, **original)
    assert not plan(request)["plan_hash"]
    request["record"]["brief"]["action"] = "revise"
    rejected = invoke("apply_low_poly_take", **request, operation_id="legacy", plan_hash=second["plan_hash"])
    assert not rejected["applied"] and rejected["error"]["code"] == "INVALID_MANIFEST"
    del request["basis"]["expected_version"]
    request["preserve"].pop()
    assert not plan(request)["plan_hash"]
    assert server.latest_revision(PROJECT, original["scene_id"]) == path


def test_origin_rechecked_at_publication_and_resource_capture(original, monkeypatch):
    request = replace_request(original)
    request["record"]["brief"]["action"] = "revise"
    key = plan(request)["plan_hash"]
    path = server.revision_path(PROJECT, **original)
    before = invoke("get_low_poly_timeline")
    render = server.run_node
    html = path / "scene.html"
    raw = html.read_bytes()

    def changed(*args, **kwargs):
        value = render(*args, **kwargs)
        html.write_bytes(raw + b" ")
        return value

    monkeypatch.setattr(server, "run_node", changed)
    result = invoke("apply_low_poly_take", **request, plan_hash=key, operation_id="race")
    assert html.read_bytes() != raw
    assert result["error"]["code"] == "DEPENDENCY_CHANGED" and not result["applied"]
    assert server.latest_revision(PROJECT, original["scene_id"]) == path
    html.write_bytes(raw)
    assert invoke("get_low_poly_timeline") == before
    validate = take_commit.validate_manifest
    read = take_plan.source_resources

    def capture(scene):
        return {**read(scene), "ual2/Yes": "0" * 64}

    def validated(*args, **kwargs):
        found = validate(*args, **kwargs)
        monkeypatch.setattr(take_plan, "source_resources", capture)
        return found

    monkeypatch.setattr(take_commit, "validate_manifest", validated)
    with pytest.raises(take_rehearsal.Refused) as error:
        take_rehearsal.timeline_source(server, PROJECT, **original)
    assert error.value.take_error["code"] == "DEPENDENCY_CHANGED"


def test_operations_match_version_parent_edit_and_receipt(original):
    request = replace_request(original)
    request["record"]["brief"]["action"] = "revise"
    args = dict(request, plan_hash=plan(request)["plan_hash"], operation_id="verified")
    receipt = invoke("apply_low_poly_take", **args)
    assert receipt["applied"] and invoke("apply_low_poly_take", **args) == receipt
    ids = (PROJECT, original["scene_id"], receipt["revision"])
    path = server.revision_path(*ids)
    saved = take_commit.validate_manifest(server, *ids)["manifest"]
    assert saved["compiler"] == "take/1.11"
    for case in ("empty", "unknown", "downgrade", "pretend", "clip", "accent", "rule", "before",
                 "affected", "parent", "origin", "digest", "resources", "source", "source_channel",
                 "source_scene", "world", "scope", "seam", "model"):
        copy = deepcopy(receipt)
        m = copy["manifest"]
        op, = m["operations"]
        if case in ("empty", "unknown", "downgrade", "pretend"):
            m["compiler"] = "take/1.9"
            if case == "empty":
                m["operations"] = []
            elif case == "unknown":
                m["operations"] = [dict(type="unknown")]
            elif case == "pretend":
                m["operations"] = [dict(type="light", preset="clay")]
        elif case == "clip":
            op["performance"]["clip"] = "ual2/Yes"
        elif case == "accent":
            op["accent"]["at"] += .1
        elif case == "rule":
            op["coverage"]["anchor"] = "left_thumb_tip"
        elif case == "before":
            copy["diff"][0]["before"]["clip"] = "ual1/Idle_Loop"
        elif case == "affected":
            copy["diff"][0]["affected_interval"]["first"] = 85
        elif case == "parent":
            copy["parent_revision"] = "aaaaaaaaaaaa"
        elif case == "origin":
            m["dependencies"]["origin"]["revision"] = "aaaaaaaaaaaa"
        elif case == "digest":
            m["dependencies"]["origin"]["manifest_sha256"] = "0" * 64
        elif case in ("source", "source_scene", "source_channel"):
            sources = m["dependencies"]["sources"]
            key = original["scene_id"] + "/" + original["revision"]
            if case == "source":
                del sources[key]
            elif case == "source_channel":
                sources[key]["resources"]["ual2/Yes"] = "0" * 64
            else:
                sources[key]["scene"] = "0" * 64
        elif case == "world":
            m["proposal"]["preserve"].append("world")
        elif case == "scope":
            m["proposal"]["scope"] = "lighting"
        elif case == "seam":
            m["proposal"]["preserve"].append(dict(target="object:viajante", channel="time",
                                                 interval=dict(first=83, last=83)))
        elif case == "model":
            del m["dependencies"]["base_resources"]["universal_female"]
        else:
            m["dependencies"]["base_resources"]["ual2/Yes"] = "0" * 64
        # Recompute even the proposal digest to test semantic checks in isolation.
        if m["compiler"] == "take/1.11":
            normalized = {k: m[k] for k in ("project", "operations", "dependencies", "compiler")}
            m["plan_hash"] = copy["plan_hash"] = take_plan.digest({**normalized, **m["proposal"]})
        relink(path, m, copy)
        with pytest.raises(take_rehearsal.Refused) as error:
            take_commit.validate_manifest(server, *ids)
        assert error.value.take_error["code"] == "INVALID_MANIFEST", case
    relink(path, saved, receipt)
    assert take_commit.validate_manifest(server, *ids)["manifest"] == saved


def test_source_includes_inherited_actor_motion():
    scene = server.SceneSpec.model_validate(dict(name="herdada", objects=[
        dict(id="viajante", kind="actor", actor=dict(model="universal_female", motion="Idle_Loop"))]))
    assert "ual1/Idle_Loop" in take_plan.source_resources(scene)


def test_declared_performance_must_match_saved_channel(tmp_path, monkeypatch):
    from test_platform_e2e import initial_request

    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path))
    monkeypatch.setenv("LOW_POLY_PROJECT_ROOTS", "[]")
    monkeypatch.setenv("LOW_POLY_UPDATE_CHECK", "0")
    monkeypatch.setenv("LOW_POLY_COMPACT_HISTORY", "0")
    request = initial_request()
    # Two identical coverage requests before the first performance become
    # one stored operation. The diff must retain its original indices.
    operations = request["operations"]
    rule = next(op for op in operations if op["type"] == "coverage")
    operations.remove(rule)
    operations[:0] = [rule, deepcopy(rule)]
    request["record"]["brief"]["action"] = "revise"
    receipt = invoke("apply_low_poly_take", **request, plan_hash=plan(request)["plan_hash"], operation_id="first")
    assert len(receipt["manifest"]["operations"]) == len(operations) - 1
    assert next(d["operation"] for d in receipt["diff"] if d["channel"] == "time") == 3
    ids = PROJECT, receipt["scene_id"], receipt["revision"]
    path = server.revision_path(*ids)
    assert take_commit.validate_manifest(server, *ids)["status"] == "valid"
    for case in ("clip", "time", "resources"):
        copy = deepcopy(receipt)
        m = copy["manifest"]
        if case == "clip":
            op, = [item for item in m["operations"] if item.get("clip") == "ual2/Yes"]
            op["clip"] = "ual2/Idle_No_Loop"
        elif case == "time":
            next(d for d in copy["diff"] if d["channel"] == "time")["after"] = "other"
        else:
            del m["dependencies"]["resources"]["ual2/Yes"]
        relink(path, m, copy)
        with pytest.raises(take_rehearsal.Refused) as error:
            take_commit.validate_manifest(server, *ids)
        assert error.value.take_error["code"] == "INVALID_MANIFEST"


@pytest.mark.parametrize("count", [50, 51, 200])
def test_expanded_protections_reopen_without_relaxing_public_limits(original, count):
    request = replace_request(original)
    rules = [dict(target="object:parceiro", channel="actor", interval=dict(first=i, last=i))
             for i in range(1, count + 1)]
    request["preserve"] = rules
    if count == 200:
        with pytest.raises(Exception, match="200"):
            plan(dict(request, preserve=[*rules, rules[0]]))
        guarded = [*rules[:-1], dict(target="object:viajante", channel="actor", interval=dict(first=83, last=83))]
        blocked = plan(dict(request, preserve=guarded))
        assert not blocked["plan_hash"] and blocked["issues"][0]["code"] == "CHANNEL_CONFLICT"
    result = plan(request)
    assert len(result["preserve"]) == 4 * count
    request["record"]["brief"]["action"] = "revise"
    args = dict(request, operation_id="expanded", plan_hash=result["plan_hash"])
    receipt = invoke("apply_low_poly_take", **args)
    assert receipt["applied"] and invoke("apply_low_poly_take", **args) == receipt
    saved = take_commit.validate_manifest(server, PROJECT, original["scene_id"], receipt["revision"])
    assert saved["manifest"]["proposal"]["preserve"] == result["preserve"]
    assert take_rehearsal.timeline_source(server, PROJECT, **original)


def test_pair_positions_respect_order_and_leave_room_for_unchanged_operations(tmp_path, monkeypatch):
    from test_directed_scene import platform_request
    from take_spec import TakeRequest

    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path))
    data = platform_request()
    # A repeated coverage request may disappear, a no-op light may have
    # no diff, and the first performance carries extra controller rows.
    events = [op for op in data["operations"] if op["type"] == "event"]
    acts = [op for op in data["operations"] if op["type"] == "perform"]
    rest = [op for op in data["operations"] if op["type"] == "bind"]
    rule = next(op for op in data["operations"] if op["type"] == "coverage")
    light = dict(type="light", preset=data["basis"]["scene"]["lighting"])
    for between in (0, 3, len(acts)):
        items = [*events, rule, *acts, *rest, light]
        start = len(events) + 1 + between
        items[start:start] = [deepcopy(rule) for _ in range(100 - len(items))]
        request = TakeRequest.model_validate(dict(data, operations=items))
        state = take_plan.read_inputs(server, request, take_plan.capabilities(server.mcp))
        compiler = take_plan.Compiler(request, state)
        result = compiler.run()
        assert result["plan_hash"], result["issues"]
        ops = take_commit.OPERATIONS.validate_python(result["operations"])
        diff = result["diff"]
        assert all(d["channel"] != "lighting" for d in diff)
        assert sum(d["before"] == {"controller": "legacy"} for d in diff) == 2
        take_commit._check_performances(compiler.scene, ops, diff)
        last = max(d["operation"] for d in diff if d["channel"] == "time")
        following = min(d["operation"] for d in diff if d["operation"] > last)
        for offset in (following - last, following - last + 1, 100 - last):
            changed = deepcopy(diff)
            for d in changed:
                if d["operation"] == last:
                    d["operation"] += offset
            with pytest.raises(ValueError):
                take_commit._check_performances(compiler.scene, ops, changed)
        if between == 0:
            # Keep every recorded change in order but crowd out the light
            # that still needs position 100 despite producing no change.
            changed = deepcopy(diff)
            for d in changed:
                if d["operation"] >= last:
                    d["operation"] += 1
            assert changed[-1]["operation"] == 100
            with pytest.raises(ValueError):
                take_commit._check_performances(compiler.scene, ops, changed)
