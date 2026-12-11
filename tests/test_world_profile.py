"""World profiles: the profile and the exceptions resolve the car reaction, the solver and the panel see the resolved value."""

import asyncio
import inspect
import json
from pathlib import Path
import sys

import pytest
from mcp.server.mcpserver.exceptions import ToolError, UnexpectedToolError
from pydantic import ValidationError

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import server  # noqa: E402
from scene_spec import SceneChanges, SceneSpec  # noqa: E402
from test_impact_wiring import studio, workspace  # noqa: E402,F401  (fixture: legacy and compact history)
from test_vehicle_final_pose import head_on  # noqa: E402

RULE = "vehicle_impact_response"
ARGS = ["project", "scene_id", "base_revision", "profile", "overrides"]


def spec_of(**extra) -> SceneSpec:
    return SceneSpec.model_validate({"name": "mundo", **extra})


def build(data: dict, name: str = "mundo") -> str:
    return server.build_revision("default", name, SceneSpec.model_validate(data))["revision"]


def two_cars(**extra) -> dict:
    data = head_on(**extra)
    if RULE not in extra:
        data.pop(RULE)  # a scene that never heard of the flag
    return data


def head(name: str = "mundo") -> Path:
    return server.latest_revision("default", name)


def stored(name: str = "mundo") -> dict:
    return server.read_json(head(name) / "scene.json")


def tracks(name: str = "mundo") -> set[str]:
    file = server.revision_impacts_path(head(name))
    return set(server.read_json(file).get("vehicle_tracks", {})) if file else set()


def apply(base: str, profile: str, overrides=None, name: str = "mundo") -> dict:
    return asyncio.run(server.apply_low_poly_world_profile("default", name, base, profile, overrides))


def rehearse(base: str, profile: str, overrides=None, name: str = "mundo") -> dict:
    return asyncio.run(server.rehearse_low_poly_world_profile("default", name, base, profile, overrides))


def rule(name: str = "mundo") -> dict:
    return server.director_state("default", name)["world_rules"]["rules"][RULE]


def revise(base: str, name: str = "mundo", **changes) -> None:
    asyncio.run(server.revise_low_poly_scene(name, base, changes=SceneChanges(**changes)))


def refusal(tool: str, arguments: dict) -> str:
    with pytest.raises(ToolError) as caught:
        asyncio.run(server.mcp.call_tool(tool, arguments))
    assert not isinstance(caught.value, UnexpectedToolError), str(caught.value)
    return str(caught.value)


@pytest.fixture
def plain(tmp_path, monkeypatch):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path / "workspace"))
    monkeypatch.setenv("LOW_POLY_COMPACT_HISTORY", "0")
    return tmp_path / "workspace"


# ------------------------------------------------------------------ the spec
def test_the_new_fields_are_omitted_by_default_and_old_scenes_are_untouched():
    old = {"name": "antiga", "vehicle_impact_response": True}
    assert SceneSpec.model_validate(old).model_dump(mode="json") == SceneSpec.model_validate(old).model_dump(mode="json")
    dumped = spec_of(world_profile="studio", world_rule_overrides={}).model_dump(mode="json")
    assert "world_profile" not in dumped and "world_rule_overrides" not in dumped
    assert dumped == spec_of().model_dump(mode="json")
    legacy = SceneSpec.model_validate(old)
    assert legacy.vehicle_impact_response and legacy.model_dump(mode="json")["vehicle_impact_response"] is True
    assert set(legacy.model_dump(mode="json")) == set(SceneSpec.model_validate({"name": "antiga"}).model_dump(mode="json")) | {RULE}


@pytest.mark.parametrize("profile,legacy,override,effective", [
    ("studio", False, None, False), ("studio", True, None, True),  # unconfigured: the saved flag stands
    ("studio", False, True, True), ("studio", True, False, False),
    ("realistic", False, None, True), ("realistic", True, None, True), ("realistic", True, False, False),
    ("cartoon", True, None, False), ("cartoon", False, True, True), ("cartoon", True, False, False),
    ("fantasy", True, None, False), ("fantasy", False, True, True), ("fantasy", False, False, False),
])
def test_the_effective_rule_is_the_exception_or_the_profile_default_or_the_saved_flag(profile, legacy, override, effective):
    overrides = {} if override is None else {RULE: override}
    spec = spec_of(world_profile=profile, world_rule_overrides=overrides, vehicle_impact_response=legacy)
    assert spec.vehicle_impact_response is effective
    again = SceneSpec.model_validate(spec.model_dump(mode="json"))
    assert again == spec and again.vehicle_impact_response is effective  # stable when saved and read back
    assert (RULE in spec.model_dump(mode="json")) is effective


@pytest.mark.parametrize("bad", [
    {"world_profile": "arcade"}, {"world_rule_overrides": {"gravity": True}}, {"world_rule_overrides": {RULE: "yes"}},
    {"world_rule_overrides": {RULE: 1}}, {"world_profile": None},
])
def test_unknown_profiles_rules_and_non_booleans_are_refused(bad):
    with pytest.raises(ValidationError):
        spec_of(**bad)


# ------------------------------------------------------------------ what the panel is told
def test_the_summary_says_where_the_value_comes_from_and_whether_the_scene_can_act_on_it(plain):
    pair = SceneSpec.model_validate(two_cars())
    solo = SceneSpec.model_validate(studio())
    for spec, source, effective in ((spec_of(vehicle_impact_response=True), "legacy", True), (spec_of(), "profile", False),
                                    (spec_of(world_profile="realistic"), "profile", True),
                                    (spec_of(world_profile="cartoon", world_rule_overrides={RULE: True}), "override", True)):
        found = server.world_rules(spec)["rules"][RULE]
        assert (found["source"], found["effective"]) == (source, effective)
        assert found["profile_default"] is (spec.world_profile == "realistic")
    realistic_solo = server.world_rules(SceneSpec.model_validate({**studio(), "world_profile": "realistic"}))
    assert realistic_solo["rules"][RULE]["effective"] and not realistic_solo["rules"][RULE]["eligible"]
    assert not realistic_solo["rules"][RULE]["applies"] and realistic_solo["rules"][RULE]["reason"]
    realistic_pair = server.world_rules(SceneSpec.model_validate({**two_cars(), "world_profile": "realistic"}))
    assert realistic_pair == {"profile": "realistic", "configured": True, "overrides": {}, "rules": {RULE: {
        "effective": True, "source": "profile", "profile_default": True, "eligible": True, "reason": None, "applies": True}}}
    assert pair and solo


def test_the_state_carries_the_summary_on_every_poll(plain):
    build(two_cars())
    state = server.director_state("default", "mundo")
    assert state["world_rules"]["profile"] == "studio" and state["world_rules"]["configured"] is False
    assert state["vehicle_response_available"] is True
    assert server.director_state("projeto-vazio", None)["world_rules"] is None  # nothing saved there: no rules to show


# ------------------------------------------------------------------ the tools
def test_both_tools_are_app_only_and_take_the_same_arguments():
    tools = {tool.name: tool for tool in asyncio.run(server.mcp.list_tools())}
    for name in ("rehearse_low_poly_world_profile", "apply_low_poly_world_profile"):
        assert tools[name].meta["ui"]["visibility"] == ["app"]
        assert list(inspect.signature(getattr(server, name)).parameters) == ARGS
    assert tools["rehearse_low_poly_world_profile"].annotations.read_only_hint is True


def tree(root: Path) -> dict[str, int]:
    return {str(item.relative_to(root)): item.stat().st_size for item in sorted(root.rglob("*")) if item.is_file()}


def test_the_rehearsal_publishes_nothing_and_matches_what_apply_saves(workspace):
    base = build(two_cars())
    before = tree(workspace)
    draft = rehearse(base, "realistic")
    assert tree(workspace) == before
    assert set(draft) == {"scene", "contacts", "world_rules", "rule_changes"}
    assert draft["rule_changes"] == {RULE: [False, True]}
    assert draft["world_rules"]["rules"][RULE]["effective"] and set(draft["scene"]["impact_poses"]["vehicle_tracks"]) == {"a", "b"}
    state = apply(base, "realistic")
    assert state["scene"] == draft["scene"] and state["world_rules"] == draft["world_rules"]
    assert rehearse(head().name, "realistic")["rule_changes"] == {}


def test_the_solver_follows_the_profile_and_the_exception(workspace):
    base = build(two_cars())
    assert tracks() == set()
    apply(base, "realistic")
    assert stored()["world_profile"] == "realistic" and stored()[RULE] is True and tracks() == {"a", "b"}
    apply(head().name, "realistic", {RULE: False})
    assert stored()["world_rule_overrides"] == {RULE: False} and RULE not in stored() and tracks() == set()
    apply(head().name, "cartoon")
    assert stored()["world_profile"] == "cartoon" and "world_rule_overrides" not in stored() and tracks() == set()
    apply(head().name, "cartoon", {RULE: True})
    assert stored()[RULE] is True and tracks() == {"a", "b"}
    assert rule()["source"] == "override" and rule()["applies"]


def test_unchanged_configuration_creates_no_revision(plain):
    base = build(two_cars())
    apply(base, "studio")  # nothing to change
    assert head().name == base
    apply(base, "cartoon")
    after = head().name
    assert after != base
    for call in (lambda: apply(after, "cartoon"), lambda: apply(after, "cartoon", {}), lambda: rehearse(after, "cartoon")):
        call()
        assert head().name == after


def test_a_scene_saved_before_profiles_with_the_flag_on_is_a_historical_exception_that_studio_can_turn_off(workspace):
    first = build(two_cars(vehicle_impact_response=True))
    old_scene, old_sidecar = stored(), server.read_json(server.revision_impacts_path(head()))
    assert tracks() == {"a", "b"} and rule()["source"] == "legacy" and rule()["effective"] and rule()["profile_default"] is False

    state = apply(first, "studio")  # "Do perfil": the studio default is off
    second = head().name
    assert second != first and RULE not in stored() and "world_profile" not in stored() and tracks() == set()
    assert state["world_rules"]["rules"][RULE]["effective"] is False and state["world_rules"]["rules"][RULE]["source"] == "profile"
    # the old revision keeps its reaction, byte for byte
    old = server.revision_path("default", "mundo", first)
    assert server.read_json(old / "scene.json") == old_scene
    assert server.read_json(server.revision_impacts_path(old)) == old_sidecar
    assert apply(second, "studio") and head().name == second  # turned off already: a no-op now

    apply(second, "studio", {RULE: True})  # keeping it on is an explicit choice
    assert stored()["world_rule_overrides"] == {RULE: True} and tracks() == {"a", "b"} and rule()["source"] == "override"
    off = apply(head().name, "studio")
    assert RULE not in stored() and "world_rule_overrides" not in stored() and off["world_rules"]["configured"] is False


def test_an_unconfigured_scene_with_the_flag_off_stays_untouched_by_the_studio_choice(plain):
    base = build(two_cars(vehicle_impact_response=False))
    apply(base, "studio", {})
    assert head().name == base


def test_the_profile_can_be_chosen_in_any_scene_but_an_exception_to_turn_the_rule_on_needs_a_scene_that_can_act(plain):
    base = build(studio())  # one car, no solid moved by a pose event: nothing can react
    arguments = {"project": "default", "scene_id": "mundo", "base_revision": base, "profile": "cartoon", "overrides": {RULE: True}}
    for tool in ("apply_low_poly_world_profile", "rehearse_low_poly_world_profile"):
        assert "Não é possível ligar a reação do carro" in refusal(tool, arguments)
    assert head().name == base
    apply(base, "realistic")  # choosing a profile is never refused: the rule is on, and inactive here
    assert stored()["world_profile"] == "realistic" and rule()["effective"] is True
    assert rule()["eligible"] is False and rule()["applies"] is False and rule()["reason"]
    current = head().name
    apply(current, "cartoon", {RULE: True})  # already on: not a new activation, same as the old toggle
    assert stored()["world_rule_overrides"] == {RULE: True}
    off = head().name
    apply(off, "cartoon", {RULE: False})  # turning off, or choosing another profile, is never refused
    assert head().name != off


def test_a_stale_base_is_refused_with_its_reason(plain):
    base = build(two_cars())
    apply(base, "realistic")
    arguments = {"project": "default", "scene_id": "mundo", "base_revision": base, "profile": "cartoon"}
    for tool in ("apply_low_poly_world_profile", "rehearse_low_poly_world_profile"):
        assert "outra revisão" in refusal(tool, arguments)


def test_the_old_toggle_writes_an_exception_once_a_profile_or_an_exception_is_saved(plain):
    base = build(two_cars())
    asyncio.run(server.apply_low_poly_vehicle_response("default", "mundo", base, True))
    assert stored()[RULE] is True and "world_rule_overrides" not in stored()  # unconfigured: the legacy flag, as before
    asyncio.run(server.apply_low_poly_vehicle_response("default", "mundo", head().name, False))
    assert RULE not in stored()
    apply(head().name, "cartoon")
    asyncio.run(server.apply_low_poly_vehicle_response("default", "mundo", head().name, True))
    assert stored()["world_rule_overrides"] == {RULE: True} and stored()[RULE] is True and rule()["source"] == "override"
    asyncio.run(server.apply_low_poly_vehicle_response("default", "mundo", head().name, False))
    assert stored()["world_rule_overrides"] == {RULE: False} and RULE not in stored()
    current = head().name
    asyncio.run(server.apply_low_poly_vehicle_response("default", "mundo", current, False))
    assert head().name == current  # same value: nothing to save


# ------------------------------------------------------------------ revisions through the chat track
def test_every_revision_carries_the_configuration(plain):
    base = build(two_cars())
    apply(base, "realistic", {RULE: False})
    revise(head().name, sky_color="#335577")
    assert stored()["world_profile"] == "realistic" and stored()["world_rule_overrides"] == {RULE: False}
    assert stored()["sky_color"] == "#335577"


def test_a_flag_sent_to_a_configured_scene_becomes_an_exception(plain):
    base = build(two_cars())
    apply(base, "cartoon")
    revise(head().name, vehicle_impact_response=True)
    assert stored()["world_rule_overrides"] == {RULE: True} and stored()[RULE] is True


def test_going_back_to_the_studio_does_not_leave_a_derived_flag_behind(plain):
    base = build(two_cars())
    apply(base, "realistic")
    assert stored()[RULE] is True
    revise(head().name, world_profile="studio")  # the true came from the profile, not from a historical decision
    assert RULE not in stored() and "world_profile" not in stored()
    assert rule()["effective"] is False and rule()["source"] == "profile"


def test_clearing_the_last_exception_in_the_studio_resolves_the_flag_again(plain):
    base = build(two_cars())
    apply(base, "studio", {RULE: True})
    assert stored()["world_rule_overrides"] == {RULE: True}
    revise(head().name, world_rule_overrides={})
    assert "world_rule_overrides" not in stored() and RULE not in stored() and rule()["source"] == "profile"


def test_an_explicit_flag_in_the_same_call_is_the_legacy_decision_when_nothing_stays_configured(plain):
    base = build(two_cars())
    apply(base, "studio", {RULE: False})
    revise(head().name, world_rule_overrides={}, vehicle_impact_response=True)
    assert stored()[RULE] is True and "world_rule_overrides" not in stored() and rule()["source"] == "legacy"


# ------------------------------------------------------------------ what the solver receives
def watching_the_solver(monkeypatch) -> list[dict]:
    seen, original = [], server.run_node

    def wrapper(script, *arguments, timeout):
        if script == server.IMPACT_SCRIPT:
            seen.append(json.loads(Path(arguments[0]).read_text()))
        return original(script, *arguments, timeout=timeout)

    monkeypatch.setattr(server, "run_node", wrapper)
    return seen


def test_the_solver_gets_the_canonical_scene_with_the_resolved_flag(monkeypatch):
    seen = watching_the_solver(monkeypatch)
    raw = two_cars()
    raw["world_profile"] = "realistic"  # a draft that never set the flag: the profile resolves it
    result = server.simulate_impacts(raw)
    assert seen[-1][RULE] is True and set(result["vehicle_tracks"]) == {"a", "b"}
    events = {"cone": [{"at": 24, "location": [6, 0.3, 0], "rotation_z": 0}]}
    stale = studio(pose_events=events, world_profile="cartoon", **{RULE: True})  # a flag the profile overrules
    server.simulate_impacts(stale)
    assert RULE not in seen[-1] and seen[-1]["world_profile"] == "cartoon"


# ------------------------------------------------------------------ the script
@pytest.mark.parametrize("data,line", [
    ({"world_profile": "realistic"}, "ligada (padrão do perfil). Só age nas colisões simuladas listadas em IMPACTOS SIMULADOS."),
    ({"world_profile": "cartoon"}, "desligada (padrão do perfil). O carro segue o percurso desenhado, sem reagir ao contato."),
    ({"world_profile": "fantasy"}, "desligada (padrão do perfil). O carro segue o percurso desenhado, sem reagir ao contato."),
    ({"world_profile": "realistic", "world_rule_overrides": {RULE: False}},
     "desligada (exceção explícita: o perfil ligaria). O carro segue o percurso desenhado, sem reagir ao contato."),
    ({"world_profile": "cartoon", "world_rule_overrides": {RULE: True}},
     "ligada (exceção explícita: o perfil deixaria desligada). Só age nas colisões simuladas listadas em IMPACTOS SIMULADOS."),
    ({"world_profile": "realistic", "world_rule_overrides": {RULE: True}},
     "ligada (escolha explícita, igual ao padrão do perfil). Só age nas colisões simuladas listadas em IMPACTOS SIMULADOS."),
    ({"world_rule_overrides": {RULE: True}},
     "ligada (exceção explícita: o perfil deixaria desligada). Só age nas colisões simuladas listadas em IMPACTOS SIMULADOS."),
])
def test_the_script_states_the_effective_rule_and_its_origin(data, line):
    names = {"realistic": "realista", "cartoon": "cartunesco", "fantasy": "fantástico"}
    assert server.world_rule_lines(spec_of(**data)) == [
        "PERFIL DO MUNDO", f"Perfil: {names.get(data.get('world_profile'), 'estúdio')}.",
        f"- Reação física dos carros ao impacto: {line}", "Este perfil configura somente a reação do carro nesta versão."]


def test_a_scene_never_configured_has_no_profile_lines_even_with_the_legacy_flag_on():
    assert server.world_rule_lines(spec_of()) == [] == server.world_rule_lines(spec_of(vehicle_impact_response=True))


def test_the_saved_script_carries_the_profile_before_the_impacts(workspace):
    base = build(two_cars())
    old = server.prompt_for_revision("default", "mundo", base)[1]
    assert "PERFIL DO MUNDO" not in old
    apply(base, "realistic")
    script = server.prompt_for_revision("default", "mundo", head().name)[1]
    assert script.index("ROTEIRO DA REFERÊNCIA 3D") < script.index("PERFIL DO MUNDO") < script.index("IMPACTOS SIMULADOS")
    assert "Perfil: realista." in script and "ligada (padrão do perfil)" in script
    apply(head().name, "realistic", {RULE: False})
    off = server.prompt_for_revision("default", "mundo", head().name)[1]
    assert "desligada (exceção explícita: o perfil ligaria)" in off and "IMPACTOS SIMULADOS" not in off
