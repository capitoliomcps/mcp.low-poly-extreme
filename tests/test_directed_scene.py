"""EXT-020-06. Validate authored windows again at every revision boundary."""
from copy import deepcopy
import json
from pathlib import Path

import pytest

from choreography import compile_choreography, directed_clock, prepare_choreography
from scene_spec import SceneSpec

ROOT = Path(__file__).resolve().parents[1]


def fixture(variant="yes"):
    return json.loads((ROOT / f"tests/fixtures/platform-{variant}.json").read_text())


@pytest.mark.parametrize("variant", ["yes", "no"])
def test_recompile_platform_from_intent(variant):
    data = fixture(variant)
    scene = SceneSpec.model_validate(data)
    result = prepare_choreography(scene)
    assert SceneSpec.model_validate_json(result.model_dump_json()) == result == scene
    assert set(result.choreography.identities) == {"parceiro", "viajante", "grade"}
    assert result.animation.frames == 240 and result.animation.fps == 24
    assert result.direction.performances[6].clip == ("ual2/Yes" if variant == "yes" else "ual2/Idle_No_Loop")
    assert result.direction.performances[6].interval.model_dump() == {"first": 85, "last": 144}
    assert directed_clock(scene, 95, "viajante") == directed_clock(scene, 95, "parceiro")
    assert data == fixture(variant)
    # Neither the caller's old compilation nor a patched plan is trusted.
    proposal = scene.choreography.plan.model_copy(deep=True)
    proposal.events[5].participants.remove("object:viajante")
    with pytest.raises(ValueError, match="viajante, resposta"):
        compile_choreography(scene, proposal)
    altered = result.model_copy(deep=True)
    altered.direction = None
    with pytest.raises(ValueError, match="atuação dirigida"):
        prepare_choreography(altered, result, allow_change=True)
    altered = result.model_copy(deep=True)
    altered.objects[0].actor.model = "universal_pro"
    with pytest.raises(ValueError, match="Identidade protegida"):
        prepare_choreography(altered, result)
    altered = result.model_copy(deep=True)
    altered.choreography = None
    with pytest.raises(ValueError, match="evento"):
        prepare_choreography(altered, result, allow_change=True)


@pytest.mark.parametrize("path,value,reason", [
    ("direction.performances.6.event", "ausente", "evento"),
    ("direction.performances.6.actor", "grade", "evento"),
    ("direction.performances.6.root", "trajectory", "root"),
    ("direction.performances.6.channel", "body", "Canal"),
    ("direction.performances.6.repeat", "loop", "Repetição"),
    ("direction.performances.6.clip", "ual2/Zombie_Idle_Loop", "indisponível"),
    ("direction.performances.6.clip", "ual1/Crouch_Bwd_R_Loop", "indisponível"),
    ("direction.performances.6.clip", "ual2/Yes:rm:abc", "clip"),
    ("direction.performances.6.offset_s", 1, "duração"),
    ("direction.performances.6.clock", "distance", "clock"),
    ("direction.performances.5.blend_in", 13, "Transição"),
    ("direction.performances.6.interval.first", 84, "fora do evento"),
    ("direction.performances.6.interval.last", 85, "colapsado"),
    ("direction.performances.6.interval.last", True, "last"),
    ("direction.coverage.2.camera", "camera:desconhecida", "Câmera"),
    ("direction.coverage.2.event", "ausente", "evento"),
    ("direction.coverage.2.actor", "grade", "evento"),
    ("direction.coverage.2.anchor", "right_knee", "anchor"),
    ("direction.bindings.0.surface", "camera", "Superfície"),
    ("direction.bindings.0.point", [1, 2], "Marca"),
    ("direction.bindings.0.surface", "parceiro", "Ciclo"),
    ("objects.1.actor.motion", "Idle_Loop", "indisponível"),
    ("objects.1.keyframes", [dict(frame=2, location=[0, 0, 0])], "fixa"),
    ("objects.2.keyframes", [dict(frame=2, location=[0, 0, 0])], "fixa"),
    ("animation.editorial_reverse", dict(start_frame=75, end_frame=90), "Reverso"),
    ("object_speed_windows", {"viajante": [dict(start=1, end=2, rate=.5)]}, "Relógio comum"),
    ("animation.speed_windows", [dict(start=3, end=3.5, rate=0)], "colapsado"),
    ("animation.speed_windows", [dict(start=83/24, end=84/24, rate=0)], "Disputa de canal pose na fonte"),
])
def test_reject_invalid_direction(path, value, reason):
    raw = fixture()
    *keys, field = path.split(".")
    obj = raw
    for key in keys:
        obj = obj[int(key)] if key.isdigit() else obj[key]
    obj[field] = value
    with pytest.raises(ValueError, match=reason):
        SceneSpec.model_validate(raw)


def test_multiple_claims_and_cyclic_bindings():
    for group in ("performances", "bindings"):
        raw = fixture()
        rows = raw["direction"][group]
        rows.append(deepcopy(rows[-1]))
        with pytest.raises(ValueError, match="Disputa de canal"):
            SceneSpec.model_validate(raw)
    raw = fixture()
    links = raw["direction"]["bindings"]
    links[0]["surface"] = "viajante"
    links[1].update(actor="viajante", surface="parceiro")
    with pytest.raises(ValueError, match="Ciclo"):
        SceneSpec.model_validate(raw)


def test_verified_resource_unavailable_and_legacy_independent(monkeypatch):
    original = Path.read_bytes

    def missing(path):
        if path.name == "universal-animation-2-pilot.glb":
            raise FileNotFoundError
        return original(path)

    monkeypatch.setattr(Path, "read_bytes", missing)
    with pytest.raises(ValueError, match="indisponível"):
        SceneSpec.model_validate(fixture())
    old = SceneSpec.model_validate_json((ROOT / "tests/fixtures/ual-stop-24.json").read_text())
    assert "direction" not in old.model_dump()
    assert prepare_choreography(old).model_dump_json() == old.model_dump_json()


def test_planner_checks_base_performance_through_source_time(tmp_path, monkeypatch):
    import server
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path))
    monkeypatch.setenv("LOW_POLY_COMPACT_HISTORY", "0")
    path = tmp_path / "default" / "dupla" / "revisions" / "0123456789ab"
    path.mkdir(parents=True)
    (path / "revision.json").write_text('{"created_at":"2026-12-18"}')
    data = fixture()
    (path / "scene.json").write_text(json.dumps(data))
    result = server.plan_low_poly_take(project="default",
        basis=dict(kind="scene", scene_id="dupla", base_revision=path.name),
        record=dict(request="Mude a resposta.", brief=dict(action="plan", intent="Reveja o sinal.")),
        operations=[dict(type="perform", actor="viajante", event="resposta", clip="ual2/Idle_No_Loop",
                         interval=dict(first=85, last=144))], preserve=[])
    assert result["issues"][0]["code"] == "CHANNEL_CONFLICT"
    assert result["plan_hash"] is None
    assert json.loads((path / "scene.json").read_text()) == data


def platform_request(variant="yes"):
    data = fixture(variant)
    direction = data.pop("direction")
    events = data.pop("choreography")["plan"]["events"]
    data.pop("sky_color")
    ops = [dict(type="event", event=e) for e in events]
    ops += [dict(type="perform", **p) for p in direction["performances"] if "clip" in p]
    ops += [dict(type="bind", **b) for b in direction["bindings"]]
    ops += [dict(type="coverage", **c) for c in direction["coverage"]]
    return dict(project="default", basis=dict(kind="new", scene=data), operations=ops, preserve=[],
                record=dict(request="Planeje o ensaio.", brief=dict(action="plan", intent="Verifique a grade.")))


@pytest.mark.parametrize("variant", ["yes", "no"])
def test_plan_real_platform_operations_without_writing(variant, tmp_path, monkeypatch):
    import server
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path / "absent"))
    args = platform_request(variant)
    ops = args["operations"]
    direction = fixture(variant)["direction"]
    plan = server.plan_low_poly_take(**args)
    assert plan["status"] == "planned", plan["issues"]
    assert not plan["applied"] and len(plan["operations"]) == len(ops)
    resources = plan["dependencies"]["resources"]
    assert all(p["clip"] in resources for p in direction["performances"] if "clip" in p)
    assert resources["ual2"] == json.loads((ROOT / "web/assets/ual-pilot.json").read_text())["sha256"]
    from take_plan import capabilities, compile_take, read_inputs
    from take_spec import TakeRequest
    request = TakeRequest(**args)
    inputs = read_inputs(server, request, capabilities(server.mcp))
    with monkeypatch.context() as patch:
        def no_read(*_args, **_kwargs):
            raise AssertionError("Detached compiler reopened an asset.")
        patch.setattr(Path, "read_bytes", no_read)
        patch.setattr(Path, "read_text", no_read)
        assert compile_take(request, inputs)["plan_hash"] == plan["plan_hash"]
    ops[-5]["point"] = [4, 5]
    assert not server.plan_low_poly_take(**args)["plan_hash"]
    assert not (tmp_path / "absent").exists()


def test_configuration_cannot_drop_an_identity():
    before = SceneSpec.model_validate(fixture())
    changed = before.model_copy(deep=True)
    changed.choreography.plan.continuity.identities.pop(0)
    with pytest.raises(ValueError, match="identidade protegida"):
        prepare_choreography(changed, before, allow_change=True)


@pytest.fixture
def rehearsal(tmp_path, monkeypatch):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path))
    monkeypatch.setenv("LOW_POLY_COMPACT_HISTORY", "0")
    path = tmp_path / "default" / "dupla" / "revisions" / "0123456789ab"
    path.mkdir(parents=True)
    (path / "revision.json").write_text('{"created_at":"2026-12-18"}')
    return path


def test_composed_score_rejects_mobile_rail_and_partial_body_in_either_order(rehearsal):
    import server
    args = platform_request()
    ops = args['operations']
    light = dict(type="light", preset="golden_hour")
    move = deepcopy(ops[0])
    move['event'].update(id="mover", cues=[dict(target="object:grade", at=1, location=[0, 0, 2])])
    for operations, reason in [([move, *ops], "fixa"), ([*ops, move], "fixa"),
                               ([ops[2], ops[9]], "contínua")]:
        result = server.plan_low_poly_take(**dict(args, operations=[*operations, light]))
        assert not result['plan_hash'] and not result['applied']
        assert any(reason in i['message'] for i in result['issues'])
        assert result['operations'][-1] == light and result['diff'][-1]['channel'] == "lighting"
        assert all(op['type'] != 'bind' for op in result['operations'])
    # Binding/coverage can precede performance once their events are declared.
    control = server.plan_low_poly_take(**dict(args, operations=[*ops[:8], *reversed(ops[8:])]))
    assert control['plan_hash'] and len(control['operations']) == len(ops)
    assert not (rehearsal / 'scene.json').exists()


@pytest.mark.parametrize("start,end,rate,valid", [
    (239/24, 10, 0, False), (6, 7, 0, False), (7, 8, 0, True), (1.5, 3, .125, True),
])
def test_plan_and_final_compiler_agree_on_retimed_clips(start, end, rate, valid, rehearsal):
    import server
    args, raw = platform_request(), fixture()
    raw['direction'].pop('bindings')
    raw['direction'].pop('coverage')
    args['operations'] = [op for op in args['operations'] if op['type'] in ('event', 'perform')]
    for data in [raw, args['basis']['scene']]:
        data['animation']['speed_windows'] = [dict(start=start, end=end, rate=rate)]
    result = server.plan_low_poly_take(**args)
    assert bool(result['plan_hash']) == valid
    if valid:
        prepare_choreography(SceneSpec.model_validate(raw))
        assert any('acentos' in warning for warning in result['warnings'])
    else:
        with pytest.raises(ValueError, match='colapsado'):
            SceneSpec.model_validate(raw)


@pytest.mark.parametrize("mode,first", [
    ("normal", 83), ("slow", 81), ("half-duration", 84), ("blend-in", 85), ("blend-out", 85),
])
def test_pose_protection_uses_actual_source_seam(rehearsal, mode, first):
    import server
    raw, args = fixture(), platform_request()
    direction = raw["direction"]
    direction.pop("bindings")
    direction.pop("coverage")
    previous = direction["performances"][5]
    direction["performances"] = [*direction["performances"][:2], previous]
    raw['choreography']['plan']['events'] = raw['choreography']['plan']['events'][4:7]
    incoming = dict(args["operations"][12], turn=-31, look_up=-14)
    if mode == "slow":
        previous["blend_in"] = 0
        raw["animation"]["speed_windows"] = [dict(start=3, end=3.5, rate=.5)]
    if mode == "half-duration":
        previous.update(interval=dict(first=81, last=84), blend_in=0)
    if mode == "blend-in":
        incoming["blend_in"] = 1
    if mode == "blend-out":
        previous["blend_out"] = 1
    (rehearsal / "scene.json").write_text(json.dumps(raw))
    light = dict(type="light", preset="golden_hour")
    args.update(basis=dict(kind="scene", scene_id="dupla", base_revision=rehearsal.name), operations=[incoming, light])
    for q in (first-1, first, 84, 85):
        args["preserve"] = [dict(target="object:viajante", channel="pose", interval=dict(first=q, last=q))]
        r = server.plan_low_poly_take(**args)
        if q < first:
            assert r["plan_hash"]
            change = r["diff"][0]
            assert change["interval"] == dict(first=85, last=144)
            assert change["affected_interval"] == dict(first=first, last=144)
        else:
            assert r["plan_hash"] is None and r["operations"] == [light]
            issue = r["issues"][0]
            assert issue["code"] == "CHANNEL_CONFLICT" and issue["operation"] == 1
            if q < 85:
                assert issue["affected_interval"]["first"] == first
                assert issue["interval"] == incoming["interval"]
    assert json.loads((rehearsal / "scene.json").read_text()) == raw


def test_pilot_only_still_needs_installed_verified_base(rehearsal, tmp_path, monkeypatch):
    import hashlib
    import shutil
    import server
    import take_plan

    args = platform_request()
    args['operations'] = [args['operations'][5], args['operations'][12]]
    private = tmp_path / "private"
    assets = private / "web/assets"
    assets.mkdir(parents=True)
    for name in [*take_plan.ASSETS.values(), 'ual-pilot.json', 'universal-animation-2-pilot.glb', 'ual-catalog.json']:
        shutil.copyfile(ROOT / "web/assets" / name, assets / name)
    monkeypatch.setattr(take_plan, "__file__", str(private / "take_plan.py"))
    monkeypatch.setattr(take_plan.ual_catalog, "INDEX", assets / "ual-catalog.json")
    base = assets / "universal-animation-1.glb"
    ok = server.plan_low_poly_take(**args)
    assert ok['plan_hash']
    resources = ok['dependencies']['resources']
    assert resources['ual1'] == hashlib.sha256(base.read_bytes()).hexdigest()
    assert {"ual2", "ual2/Yes", "universal_female", "universal_pro"} <= resources.keys()
    base.write_bytes(base.read_bytes()[:-1])
    denied = server.plan_low_poly_take(**args)
    assert not denied["plan_hash"]
    assert denied["issues"][0]["code"] == "ASSET_UNAVAILABLE"
    assert denied["issues"][0]["resource"] == "ual1"


def test_identity_preflight_and_authorized_rebaseline(rehearsal):
    import server
    raw = fixture()
    (rehearsal / "scene.json").write_text(json.dumps(raw))
    before = SceneSpec.model_validate(raw)
    proposal = before.choreography.plan.model_copy(deep=True)
    assert server.plan_low_poly_choreography("dupla", plan=proposal)["status"] == "ready"
    proposal.continuity.identities.pop(0)
    with pytest.raises(ValueError, match="identidade protegida"):
        server.plan_low_poly_choreography("dupla", plan=proposal)
    authorized = before.model_copy(deep=True)
    authorized.objects[0].actor.model = "universal_pro"
    updated = prepare_choreography(authorized, before, allow_change=True, rebaseline=True)
    assert updated.choreography.identities["viajante"] != before.choreography.identities["viajante"]
    assert json.loads((rehearsal / "scene.json").read_text()) == raw


def test_missing_or_incomplete_foot_check_blocks_ready(rehearsal, monkeypatch):
    import server
    raw = fixture()
    raw['direction'].pop('coverage')
    for part, event in zip(raw['direction']['performances'], ('saida', 'apoio')):
        part['event'] = event
    scene = SceneSpec.model_validate(raw)
    (rehearsal / "scene.json").write_text(scene.model_dump_json())
    required = server.expected_choreography_checks(scene)
    feet = [r for r in required if r['kind'] == 'foot_support']
    assert len(feet) == 4
    for omit in (None, 239, 240):
        checks = [dict(r, ok=True, message='OK') for r in required if r != feet[0]]
        if omit:
            checks.append(dict(feet[0], samples=omit, ok=True, message='OK'))
        engine = dict(version="choreography-review/1", applicable=True, status="ready",
                      checks=checks, warnings=[], captures=[])
        monkeypatch.setattr(server, "run_node", lambda *a, **kw: json.dumps(engine))
        result = server.audit_choreography_revision(rehearsal, scene)
        assert result['engine_checked'] == (omit == 240)
        assert result['status'] == ('ready' if omit == 240 else 'review')


def activation_request(path, mode):
    """A single Yes, its visibility requirement and an independent light."""
    args = platform_request()
    ops = args['operations']
    if mode == 'new':
        events = [ops[5]]
    else:
        events = []
        data = fixture()
        if mode == 'legacy':
            del data['direction']
        else:
            data['direction'] = dict(version='direction/1', performances=data['direction']['performances'][:2])
        (path / 'scene.json').write_text(json.dumps(data))
        args['basis'] = dict(kind='scene', scene_id='dupla', base_revision=path.name)
    args['operations'] = [*events, ops[12], ops[19], dict(type='light', preset='golden_hour')]
    return args


@pytest.mark.parametrize('mode', ['legacy', 'new', 'roots'])
def test_first_controller_has_one_full_pose_dependency_per_actor(mode, rehearsal):
    import server
    args = activation_request(rehearsal, mode)
    before = {p.name: p.read_bytes() for p in rehearsal.iterdir()}
    proposal = server.plan_low_poly_take(**args)
    assert proposal['plan_hash'] and not proposal['applied']
    poses = [d for d in proposal['diff'] if d['channel'] == 'pose']
    [clip] = [d for d in poses if d['after'] == 'ual2/Yes']
    assert clip['interval'] == clip['affected_interval'] == dict(first=85, last=144)
    dependencies = [d for d in poses if d != clip]
    if mode == 'roots':
        assert not dependencies
    else:
        assert len(dependencies) == 2
        assert {d['target'] for d in dependencies} == {'object:viajante', 'object:parceiro'}
        for d in dependencies:
            assert d['before']['controller'] == 'legacy'
            assert d['after']['controller'] == 'direction/1'
            assert d['after']['root'] == 'trajectory'
            assert d['operation'] == clip['operation']
            assert d['interval'] == d['affected_interval'] == dict(first=1, last=240)
    for rule in [dict(target='object:parceiro', channel='actor'),
                 dict(target='object:parceiro', channel='pose', interval=dict(first=95, last=95)),
                 dict(target='object:viajante', channel='pose', interval=dict(first=1, last=72)),
                 dict(target='object:viajante', channel='pose', interval=dict(first=240, last=240)), 'world']:
        result = server.plan_low_poly_take(**dict(args, preserve=[rule]))
        assert result['diff'][-1]['channel'] == 'lighting' and not result['applied']
        if mode == 'roots' and rule != 'world':
            assert result['plan_hash'] and not result['issues']
            assert not any(d['target'] == 'object:parceiro' for d in result['diff'])
            continue
        assert not result['plan_hash']
        assert not any(d['channel'] in ('time', 'pose') for d in result['diff'])
        assert result['issues'][0]['code'] == 'CHANNEL_CONFLICT'
        if rule != 'world':
            issue = result['issues'][0]
            assert issue['target'] == rule['target'] and issue['channel'] == 'pose'
            assert issue['affected_interval'] == dict(first=1, last=240)
            assert issue['operation'] == clip['operation']
            assert any(d['channel'] == 'coverage' for d in result['diff'])
            assert all(op['type'] != 'perform' for op in result['operations'])
    assert before == {p.name: p.read_bytes() for p in rehearsal.iterdir()}


@pytest.mark.parametrize('mode', ['legacy', 'new'])
def test_visibility_is_an_independent_requirement_without_controller(mode, rehearsal):
    import server
    args = activation_request(rehearsal, mode)
    operations = args['operations']
    if mode == 'legacy':
        # An implicit directed root would reject this existing legacy motion.
        scene = json.loads((rehearsal / 'scene.json').read_text())
        scene['objects'][1]['actor']['motion'] = 'Idle_Loop'
        (rehearsal / 'scene.json').write_text(json.dumps(scene))
    args['preserve'] = [dict(target='object:parceiro', channel='actor')]
    args['operations'] = [o for o in operations if o['type'] != 'perform']
    result = server.plan_low_poly_take(**args)
    assert result['plan_hash']
    assert [d['channel'] for d in result['diff'] if d['channel'] != 'event'] == ['coverage', 'lighting']
    assert 'ual2' not in result['dependencies']['resources']
    assert any('não ativa' in w for w in result['warnings'])
    for update in [dict(actor='ausente'), dict(event='ausente'), dict(camera='camera:ausente'),
                   dict(interval=dict(first=84, last=85))]:
        invalid = deepcopy(args)
        invalid['operations'][-2].update(update)
        denied = server.plan_low_poly_take(**invalid)
        assert not denied['plan_hash'] and all(d['channel'] != 'coverage' for d in denied['diff'])
    args['operations'][-2]['anchor'] = 'left_knee'
    with pytest.raises(ValueError, match='anchor'):
        server.plan_low_poly_take(**args)


def test_real_forearm_report_requires_all_inclusive_samples(rehearsal, monkeypatch):
    import server
    raw = fixture()
    raw['direction'].pop('coverage')
    for part, event in zip(raw['direction']['performances'], ('saida', 'apoio')):
        part['event'] = event
    scene = SceneSpec.model_validate(raw)
    (rehearsal / 'scene.json').write_text(scene.model_dump_json())
    report = server.audit_choreography_revision(rehearsal, scene)
    assert report['status'] == 'ready' and report['engine_checked']
    report['checks'] = [c for c in report['checks'] if c['kind'] != 'structure']
    arms = [c for c in report['checks'] if c['kind'] == 'forearm_contact']
    assert sorted(c['samples'] for c in arms) == [36, 144, 240]
    monkeypatch.setattr(server, 'run_node', lambda *a, **kw: json.dumps(report))
    for arm in arms:
        n = arm['samples']
        assert arm['ok'] and n == arm['last'] - arm['first'] + 1
        for count in [None, n - 1, n]:
            if count is None:
                del arm['samples']
            else:
                arm['samples'] = count
            check = server.audit_choreography_revision(rehearsal, scene)
            assert check['engine_checked'] == (count == n)
            assert check['status'] == ('ready' if count == n else 'review')
