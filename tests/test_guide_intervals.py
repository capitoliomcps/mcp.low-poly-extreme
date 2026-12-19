"""Shot instructions use display intervals and the evaluator's source clock."""
import json
from pathlib import Path
import subprocess

import pytest

import cinematic_timeline as timeline
import server
from choreography import event_timeline
from test_contratempo_take import proposed, request_data
from test_directed_scene import fixture
from timeline_guides import write_guides


def guide_documents(tmp_path, monkeypatch, raw, cuts):
    """Exercise snapshot and the actual JSON/text writer without encoding media."""
    monkeypatch.setenv("LOW_POLY_PROJECT_ROOTS", "[]")
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path))
    spec = server.SceneSpec.model_validate(raw)
    manifest = dict(channels=raw["direction"]["performances"],
                    events=event_timeline(spec.choreography.plan, spec.animation),
                    bindings=raw["direction"].get("bindings", []))
    monkeypatch.setattr(timeline, "_capture_source", lambda *args: (spec, raw, {}, dict(manifest=manifest)))

    def preview(script, *args, **kwargs):
        assert script == "build-preview.mjs"
        (Path(args[args.index("--out")+1])/"scene.html").write_bytes(b"test input")

    monkeypatch.setattr(server, "run_node", preview)
    clips = [timeline.Clip(scene_id="test", revision="123456789abc", first=a, last=b,
                           camera_id=angle, primary=angle is None) for a,b,angle in cuts]
    edit, _, captured = timeline._snapshot(server, "default", 1, clips, tmp_path, lambda:False)
    edit.update(mode="clay", export_sha256="0"*64)
    names = [f"shot-{i+1:03}" for i in range(len(cuts))] + ["scene"]
    for name in names:
        (tmp_path/(name+".mp4")).write_bytes(b"test input")
    write_guides(edit, tmp_path, captured, "happywan", "Follow the framing.")
    result = []
    for name in names:
        doc = json.loads((tmp_path/(name+".json")).read_bytes())
        actions = [e["action"] for e in sorted(doc["events"], key=lambda e:e["time"])]
        if name != "scene":
            assert doc["action_context"] == actions
            result.append(doc)
        else:
            assert actions == [a for shot in result for a in shot["action_context"]]
        for layer in ("motion","combined","context") if name != "scene" else ("motion","combined"):
            text = (tmp_path/f"{name}-{layer}.txt").read_text()
            assert all(a in text for a in actions)
    return result


def test_protection_on_last_frame_does_not_erase_other_actions(tmp_path, monkeypatch):
    cuts = [(145,168,None), (145,169,None), (169,170,None)]
    first, extended, after = guide_documents(tmp_path, monkeypatch, fixture(), cuts)
    assert not first["protection"] and extended["protection"][0]["local"] == {"first":25,"last":25}
    for doc in (first, extended):
        text = " ".join(doc["action_context"])
        assert "Continue parceiro · retorno" in text and "Match viajante · recupera" in text
        assert "Accent retorno at local frame 1 " in text and "Accent recupera at local frame 14 " in text
    assert not any("recupera" in a for a in after["action_context"])


def test_low_camera_preserves_call_and_support_with_or_without_key(tmp_path, monkeypatch):
    raw = fixture()
    camera = dict(id="detalhe", name="Detalhe", location=[.68,.30,1], target=[.68,.80,1.44], lens=24)
    raw["cameras"] = [camera]
    cuts = [(65,68,"detalhe"), (65,73,"detalhe")]
    for keyed in (False, True):
        if keyed:
            camera["keyframes"] = [dict(frame=2, location=camera["location"], target=camera["target"], lens=24)]
        out = tmp_path/str(keyed)
        out.mkdir()
        docs = guide_documents(out, monkeypatch, raw, cuts)
        for i, doc in enumerate(docs, 1):
            actions = doc["action_context"]
            assert any("parceiro · chamado" in a and "right hand" in a for a in actions)
            assert any("Keep parceiro left_forearm on grade" in a for a in actions)
            accents = [a for a in actions if a.startswith("Accent chamado")]
            assert accents == (["Accent chamado at local frame 5 (source Q69, edit Q9)."] if i == 2 else [])
        if keyed:
            for text in out.glob("*.txt"):
                assert text.read_bytes() == (tmp_path/"False"/text.name).read_bytes()


def test_camera_checks_height_and_reach_before_excluding_an_actor(tmp_path, monkeypatch):
    raw = fixture()
    raw["cameras"] = [
        # The feet are over a metre behind the camera plane, the head is in front.
        dict(id="up", name="Up", location=[1.05,.80,1.30], target=[1.05,.86,1.50], lens=24),
        # A hand can cross the plane even when the whole upright axis is behind it.
        dict(id="near", name="Near", location=[1.05,1.08,1], target=[1.05,1.58,1], lens=24),
        dict(id="away", name="Away", location=[1.05,2.45,1], target=[1.05,2.95,1], lens=24),
    ]
    docs = guide_documents(tmp_path, monkeypatch, raw, [(65,68,c["id"]) for c in raw["cameras"]])
    for doc, keep in zip(docs, [True,True,False], strict=True):
        text = " ".join(doc["action_context"])
        assert ("right hand" in text) == keep
        assert ("left_forearm" in text) == keep


@pytest.mark.parametrize("slow", [False, True])
def test_trimmed_blends_match_segment_at(tmp_path, monkeypatch, slow):
    raw = fixture()
    raw.update(json.loads((Path(__file__).parent/"fixtures/platform-cameras.json").read_text()))
    if slow:
        raw["animation"]["speed_windows"] = [dict(start=3, end=3.125, rate=.5),
                                               dict(start=6.25, end=6.5, rate=.5)]
    cuts = [(73,75,"escuta"), (76,84,"escuta"), (145,165,"geral"), (166,168,"geral")]
    docs = guide_documents(tmp_path, monkeypatch, raw, cuts)
    script = """
    import {readFileSync} from 'node:fs';
    import {validateDirection,worldFrame} from './web/directed-state.js';
    import {segmentAt} from './web/directed-segments.js';
    const spec=JSON.parse(readFileSync(0));
    const {score}=validateDirection(spec).get('viajante');
    console.log(JSON.stringify(Array.from({length:168},(_,i)=>{
      const source=worldFrame(spec,i+1);
      const pose=segmentAt(score,source,spec.animation.fps);
      const clip=score.clips.find(c=>c.event===pose?.event);
      return [source,pose?.weight,!!clip?.leave && source===clip.end-clip.leave];
    })));
    """
    samples = json.loads(subprocess.check_output(["node","--input-type=module","-e",script],
                                                 input=json.dumps(raw).encode()))
    for (first,last,_),doc in zip(cuts,docs,strict=True):
        cue, = [e for e in doc["events"] if "blend" in e]
        blend = cue["blend"]
        assert 1 <= blend["first"] <= blend["last"] <= last-first+1
        assert cue["time"] == (blend["first"]-1)/24
        assert cue["action"].startswith("Continue" if first in (76,166) else "Match")
        for sample in blend["samples"]:
            src,weight,_ = samples[sample["frame"]-1]
            assert (sample["source"],sample["weight"]) == (src,weight)
        covered = {s["frame"] for s in blend["samples"]}
        assert covered == {q for q in range(first,last+1) if samples[q-1][1] < 1 or samples[q-1][2]}


def test_focused_angles_and_empty_intervals(tmp_path, monkeypatch):
    monkeypatch.setenv("LOW_POLY_PROJECT_ROOTS", "[]")
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path))
    monkeypatch.setenv("LOW_POLY_UPDATE_CHECK", "0")
    raw = proposed(request_data())
    cuts = [(37,72,"espectador"), (37,72,"maos"), (198,228,"resposta"), (165,168,"iniciativa"),
            (81,84,"interrupcao"), (120,120,"interrupcao"), (198,203,"resposta")]
    seated, hands, answer, entry, exit_, pause, hold = guide_documents(tmp_path, monkeypatch, raw, cuts)
    assert "Remain seated" in seated["action_context"][0] and "frase" not in str(seated["events"])
    assert "Accent frase" in str(hands["events"]) and "sair" not in str(hands["events"])
    assert "Accent retomar" in str(answer["events"]) and "oferta" not in str(answer["events"])
    assert not pause["events"] and not hold["events"]
    for doc,kind,weights in [(entry,"blend_in",(0,.11807580174927114)),
                             (exit_,"blend_out",(.25925925925925924,.019675925925925927))]:
        blend, = [e["blend"] for e in doc["events"] if "blend" in e]
        assert blend["kind"] == kind and (blend["first"],blend["last"]) == (1,4)
        assert [blend["samples"][k]["weight"] for k in (0,-1)] == pytest.approx(weights)
