"""direction/1. Same display clock, root ownership and refusals on both sides."""
import asyncio
from copy import deepcopy
import json
from pathlib import Path
import subprocess

import pytest

from choreography import compile_choreography, directed_clock, prepare_choreography
from choreography_spec import ChoreographyPlan
from scene_spec import ObjectChanges, SceneChanges, SceneSpec, impact_pair

ROOT = Path(__file__).resolve().parents[1]
FIXTURE = ROOT / "tests/fixtures/ual-stop-24.json"


def scene():
    data = json.loads(FIXTURE.read_text())
    data["direction"] = {"version": "direction/1", "performances": [{"actor": "atriz", "root": "trajectory"}]}
    return data


def marked():
    data = scene()
    obj = data["objects"][0]
    obj["keyframes"] = [{"frame": 49, "location": obj["location"], "rotation_z": 30}]
    target = "object:atriz"
    event = dict(id="chegada", title="Marca", setup_at=0, at=2, resolve_at=3, preparation="Corre", action="Chega",
                 aftermath="Espera", participants=[target], cues=[dict(target=target, at=2, location=[2.1, 0, 0])])
    data["choreography"] = {"plan": {"events": [event], "continuity": {"identities": [{"object_id": "atriz"}]}}}
    data["direction"]["performances"][0].update(root="choreography", event="chegada")
    return data


def compare_clock(spec, frames):
    rows = [directed_clock(spec, q, "atriz") for q in frames]
    source = """
      import { directedClock, validateDirection } from './web/directed-state.js';
      import { readFileSync } from 'node:fs';
      const {spec, frames} = JSON.parse(readFileSync(0, 'utf8'));
      validateDirection(spec);
      console.log(JSON.stringify(frames.map(q => directedClock(spec, q, 'atriz'))));
    """
    result = subprocess.run(["node", "--input-type=module", "-e", source], cwd=ROOT, check=True, capture_output=True,
                            text=True, input=json.dumps({"spec": spec.model_dump(mode="json"), "frames": frames}))
    observed = json.loads(result.stdout)
    assert rows == observed
    return rows, observed


@pytest.mark.parametrize("fps", [16, 24, 25, 60])
def test_global_local_reverse_clock(fps):
    data = scene()
    data["animation"] = dict(fps=fps, frames=8 * fps, editorial_reverse=dict(start_frame=5 * fps, end_frame=6 * fps),
                             speed_windows=[dict(start=.25, end=.75, rate=.1), dict(start=1, end=2, rate=0),
                                            dict(start=2, end=3, rate=2), dict(start=3, end=4, rate=.5)])
    data["object_speed_windows"] = {"atriz": [dict(start=.1, end=.4, rate=0), dict(start=1, end=2, rate=1.25)]}
    spec = SceneSpec.model_validate(data)
    frames = list(range(1, 8 * fps + 1)) + [1 + fps * t for t in (.25, .33, .75, .99999, 1.00001, 1.99, 2.00001, 5.125)]
    rows, _ = compare_clock(spec, frames)
    assert rows[fps]["sourceFrame"] == rows[2 * fps]["sourceFrame"] == 1 + fps * 55 / 100
    assert rows[5 * fps - 1]["authoredFrame"] == 6 * fps
    assert rows[6 * fps - 1]["authoredFrame"] == 5 * fps


def test_legacy_round_trip_and_strict_version():
    old = SceneSpec.model_validate_json(FIXTURE.read_bytes())
    doc = old.model_dump_json()
    assert "direction" not in json.loads(doc)
    assert SceneSpec.model_validate_json(doc).model_dump_json() == doc
    for change in ({"version": "direction/2"}, {"coverage": []}, {"light": {}}, {"performances": []}):
        data = scene()
        data["direction"].update(change)
        with pytest.raises(ValueError):
            SceneSpec.model_validate(data)
    data = scene()
    data["direction"]["performances"][0]["clip"] = "Idle_Loop"
    with pytest.raises(ValueError, match="clip"):
        SceneSpec.model_validate(data)


def test_marks_use_canonical_world_clock_and_protected_identities():
    data = marked()
    data["animation"]["speed_windows"] = [dict(start=.5, end=1.5, rate=.25)]
    spec = SceneSpec.model_validate(data)
    rows, _ = compare_clock(spec, [1, 13, 37, 49])
    assert spec.choreography.tracks[0].keys[-1].frame == rows[-1]["sourceFrame"] == 31
    assert SceneSpec.model_validate_json(spec.model_dump_json()) == spec
    updated = spec.model_copy(deep=True)
    updated.objects[0].actor.model = "universal_pro"
    with pytest.raises(ValueError, match="Identidade protegida.*atriz"):
        prepare_choreography(updated, spec)
    updated = spec.model_copy(deep=True)
    updated.choreography = None
    with pytest.raises(ValueError, match="chegada.*atriz"):
        prepare_choreography(updated, spec, allow_change=True)


def test_refuse_two_writers_and_protected_reverse():
    data = marked()
    data["objects"][0]["keyframes"] = scene()["objects"][0]["keyframes"]
    with pytest.raises(ValueError, match=r"Raiz dupla atriz chegada .*Q1, Q193"):
        SceneSpec.model_validate(data)
    data = marked()
    data["ground_paths"] = {"atriz": {"keyframes": [dict(frame=1, position=[0, 0]), dict(frame=49, position=[1, 0])]}}
    with pytest.raises(ValueError, match=r"Raiz dupla atriz chegada .*Q193"):
        SceneSpec.model_validate(data)
    data = marked()
    data["animation"]["editorial_reverse"] = dict(start_frame=13, end_frame=49)
    with pytest.raises(ValueError, match=r"Reverso protegido chegada atriz .*Q13, Q50"):
        SceneSpec.model_validate(data)
    data = scene()
    data["direction"]["performances"] *= 2
    with pytest.raises(ValueError, match=r"Raiz dupla atriz .*Q193"):
        SceneSpec.model_validate(data)


def test_freeze_only_conflicts_for_incompatible_marks():
    data = marked()
    data["animation"]["speed_windows"] = [dict(start=1, end=2, rate=0)]
    events = data["choreography"]["plan"]["events"]
    earlier = deepcopy(events[0])
    earlier.update(id="antes", at=1.25)
    earlier["cues"][0]["at"] = 1.25
    events.insert(0, earlier)
    spec = SceneSpec.model_validate(data)
    assert len(spec.choreography.tracks[0].keys) == 2
    compare_clock(spec, [25, 31, 49])
    earlier["cues"][0]["location"] = [1, 0, 0]
    with pytest.raises(ValueError, match=r"antes, chegada .*atriz.location .*1.25, 2.*fonte Q25"):
        SceneSpec.model_validate(data)


def test_pair_shares_global_source_and_refuses_independent_time():
    data = scene()
    data["objects"].append({**deepcopy(data["objects"][0]), "id": "ator"})
    data["direction"]["performances"].append(dict(actor="ator", root="trajectory"))
    data["direction"]["pairs"] = [["ator", "atriz"]]
    data["animation"]["speed_windows"] = [dict(start=.5, end=1, rate=.25)]
    spec = SceneSpec.model_validate(data)
    rows, _ = compare_clock(spec, [1, 13, 25, 73])
    for q, row in zip([1, 13, 25, 73], rows):
        assert directed_clock(spec, q, "ator") == row
        assert row["localFrame"] == row["sourceFrame"]
    data["object_speed_windows"] = {"ator": [dict(start=.1, end=1, rate=.5)]}
    with pytest.raises(ValueError, match=r"dupla ator, atriz .*Q193"):
        SceneSpec.model_validate(data)


def test_invalid_clock_inputs_are_refused_by_both_readers():
    cases = []
    for rate in (-.01, 4.01):
        data = scene()
        data["animation"]["speed_windows"] = [dict(start=0, end=1, rate=rate)]
        cases.append(data)
    for windows in ([dict(start=1, end=2, rate=1), dict(start=1.5, end=3, rate=1)],
                    [dict(start=1, end=1.02, rate=2)], [dict(start=7, end=8, rate=0)]):
        data = scene()
        data["object_speed_windows"] = {"atriz": windows}
        cases.append(data)
    data = scene()
    data["animation"]["editorial_reverse"] = dict(start_frame=25, end_frame=25)
    cases.append(data)
    data = scene()
    data["world_profile"] = "realistic"
    data["object_speed_windows"] = {"atriz": [dict(start=1, end=2, rate=1)]}
    cases.append(data)
    data = marked()
    data["choreography"]["version"] = "choreography/1"
    data["object_speed_windows"] = {"atriz": [dict(start=1, end=2, rate=.5)]}
    cases.append(data)
    for invalid in cases:
        with pytest.raises(ValueError):
            SceneSpec.model_validate(invalid)
    source = """
      import { validateDirection } from './web/directed-state.js';
      import assert from 'node:assert/strict';
      import { readFileSync } from 'node:fs';
      for (const spec of JSON.parse(readFileSync(0, 'utf8'))) {
        assert.throws(() => validateDirection(spec), /Velocidade|Relógio|Reverso/);
      }
    """
    subprocess.run(["node", "--input-type=module", "-e", source], cwd=ROOT, check=True,
                   text=True, input=json.dumps(cases))


@pytest.fixture
def api(tmp_path, monkeypatch):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path / "workspace"))
    monkeypatch.setenv("LOW_POLY_UPDATE_CHECK", "0")
    import server
    return server


def test_api_retime_recompiles_only_inherited_tracks(api):
    before = SceneSpec.model_validate(marked())
    base = api.build_revision("test", "tempo", before)["revision"]
    assert before.choreography.tracks[0].keys[-1].frame == 49
    patch = {"speed_windows": [dict(start=0, end=1, rate=.5)]}
    stale = before.model_dump(mode="json")
    stale["animation"].update(patch)
    with pytest.raises(ValueError, match="trilhas recompiladas"):
        SceneSpec.model_validate(stale)
    with pytest.raises(ValueError, match="trilhas recompiladas"):
        asyncio.run(api.revise_low_poly_scene("tempo", base, "test", changes=SceneChanges(
            animation=patch, choreography=before.choreography)))
    assert api.latest_revision("test", "tempo").name == base
    result = asyncio.run(api.revise_low_poly_scene("tempo", base, "test", changes=SceneChanges(animation=patch)))
    saved = api.get_low_poly_scene("tempo", result["revision"], "test")
    assert saved["parent_revision"] == base
    reopened = SceneSpec.model_validate(saved["scene"])
    assert reopened.choreography.plan == before.choreography.plan
    assert reopened.choreography.identities == before.choreography.identities
    assert reopened.choreography.tracks[0].keys[-1].frame == 37
    assert api.get_low_poly_choreography("tempo", "test", base)["choreography"]["tracks"][0]["keys"][-1]["frame"] == 49
    compare_clock(reopened, [1, 25, 49])


def test_api_rebaseline_updates_only_the_requested_identity(api):
    data = marked()
    data["objects"].append({"id": "apoio", "kind": "cube", "location": [6, 3, 0], "color": "#112233"})
    data["choreography"]["plan"]["continuity"]["identities"].append({"object_id": "apoio"})
    original = SceneSpec.model_validate(data)
    base = api.build_revision("test", "identidade", original)["revision"]
    edits = [ObjectChanges(id="atriz", actor={"model": "universal_pro", "color": "#efb46c"})]
    plan = original.choreography.plan
    with pytest.raises(ValueError, match="Identidade protegida.*atriz"):
        asyncio.run(api.revise_low_poly_scene("identidade", base, "test", upsert_objects=edits))
    with pytest.raises(ValueError, match="rebaseline"):
        asyncio.run(api.configure_low_poly_choreography("identidade", base, "test", plan, identity_updates=edits))
    dropped = plan.model_copy(deep=True)
    dropped.continuity.identities.pop()
    with pytest.raises(ValueError, match="protegida.*apoio"):
        asyncio.run(api.configure_low_poly_choreography("identidade", base, "test", dropped,
                                                       rebaseline=True, identity_updates=edits))
    assert api.latest_revision("test", "identidade").name == base
    result = asyncio.run(api.configure_low_poly_choreography("identidade", base, "test", plan,
                                                             rebaseline=True, identity_updates=edits))
    rev = result["revision"]
    saved = SceneSpec.model_validate(api.get_low_poly_scene("identidade", rev, "test")["scene"])
    assert saved.objects[0].actor.model == "universal_pro"
    assert saved.choreography.identities["atriz"]["actor"]["model"] == "universal_pro"
    assert saved.choreography.identities["apoio"] == original.choreography.identities["apoio"]
    with pytest.raises(ValueError, match="Identidade protegida.*apoio"):
        asyncio.run(api.revise_low_poly_scene("identidade", rev, "test",
                                             upsert_objects=[ObjectChanges(id="apoio", color="#abcdef")]))
    with pytest.raises(ValueError, match="outra revisão"):
        asyncio.run(api.configure_low_poly_choreography("identidade", base, "test", plan,
                                                       rebaseline=True, identity_updates=edits))
    assert api.latest_revision("test", "identidade").name == rev


def test_local_actor_cannot_acquire_a_protected_score_at_planning_time(api):
    data = scene()
    data["object_speed_windows"] = {"atriz": [dict(start=1, end=2, rate=.5)]}
    spec = SceneSpec.model_validate(data)
    base = api.build_revision("test", "livre", spec)["revision"]
    event = marked()["choreography"]["plan"]["events"][0]
    event["cues"] = []
    plan = ChoreographyPlan(events=[event])
    message = "Relógio individual.*atriz.*chegada"
    with pytest.raises(ValueError, match=message):
        compile_choreography(spec, plan)
    with pytest.raises(ValueError, match=message):
        api.plan_low_poly_choreography("livre", "test", plan)
    with pytest.raises(ValueError, match=message):
        asyncio.run(api.configure_low_poly_choreography("livre", base, "test", plan))
    assert api.latest_revision("test", "livre").name == base
    assert spec.choreography is None
    assert compare_clock(spec, [49])[0][0]["localFrame"] == 37


def test_directed_impact_gate_matches_active_participants_and_world_rules():
    data = scene()
    data["objects"] += [dict(id="azul", kind="car", keyframes=[dict(frame=49, location=[5, 0, 0])]),
                        dict(id="ambar", kind="car", location=[5, 0, 0])]
    data["vehicle_impact_response"] = True
    assert not impact_pair(SceneSpec.model_validate(data))  # only one driven car
    data["ground_paths"] = {"ambar": dict(keyframes=[dict(frame=1, position=[5, 0]), dict(frame=49, position=[0, 0])])}
    assert impact_pair(SceneSpec.model_validate({**data, "direction": None}))
    with pytest.raises(ValueError, match="impactos simulados"):
        SceneSpec.model_validate(data)
    for options in (dict(vehicle_impact_response=False), dict(preset="urban_street"), dict(world_profile="cartoon"),
                    dict(world_rule_overrides={"vehicle_impact_response": False})):
        control = SceneSpec.model_validate({**data, **options})
        assert not impact_pair(control)
        compare_clock(control, [25])
    with pytest.raises(ValueError, match="impactos simulados"):
        SceneSpec.model_validate({**data, "vehicle_impact_response": False, "world_profile": "realistic"})
