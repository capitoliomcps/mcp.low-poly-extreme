"""The script (prompt.txt) tells the video model where each car handed to physics ends the take, as the last frame shows it."""

import json
import math
import os
from pathlib import Path
import re
import subprocess
import sys
import textwrap

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import server  # noqa: E402
from scene_spec import SceneSpec, source_end  # noqa: E402
from test_impact_wiring import workspace  # noqa: E402,F401  (fixture: legacy and compact history)

FPS = 24
FRAMES = 96
ANIMATION = SceneSpec.model_validate({"name": "x", "animation": {"frames": FRAMES, "fps": FPS}}).animation


def yaw(degrees: float) -> list[float]:
    half = math.radians(degrees) / 2
    return [0.0, math.sin(half), 0.0, math.cos(half)]


def track(poses: list[list[float]], at: float = 10.0) -> dict:
    return {"at": at, "hz": 240, "poses": poses}


def line(saved_tracks: dict, animation=ANIMATION) -> str:
    (text,) = server.final_pose_lines({"vehicle_tracks": saved_tracks}, animation)
    return text


# ------------------------------------------------------------------ sampling: the pose of the last visible frame
def test_the_pose_is_taken_at_the_last_visible_frame_not_at_the_last_sample():
    # 1000 samples move 1 cm each; the take ends at tick (96 - 10) * 10 = 860, long before the track does.
    poses = [[i * 0.01, 0, 0, *yaw(0)] for i in range(1000)]
    pose = server.car_pose_at(track(poses), source_end(ANIMATION), FPS)
    assert pose["position"] == pytest.approx([8.6, 0.0], abs=1e-9)
    assert "posição [8.6, 0]" in line({"carro": track(poses)})


def test_a_fractional_tick_is_interpolated_between_its_two_samples():
    poses = [[i * 0.01, 0, -i * 0.02, *yaw(0)] for i in range(1000)]
    pose = server.car_pose_at(track(poses, at=10.05), source_end(ANIMATION), FPS)  # tick 859.5
    assert pose["position"] == pytest.approx([8.595, 8.595 * 2], abs=1e-9)  # y is -z


def test_rotation_is_interpolated_by_slerp_and_takes_the_short_way():
    first, second = [0, 0, 0, *yaw(80)], [0, 0, 0, *yaw(100)]
    middle = server.car_pose_at(track([first, second], at=source_end(ANIMATION) - 0.05), source_end(ANIMATION), FPS)
    assert middle["heading"] == pytest.approx(90, abs=1e-6)  # 0.05 source frames = half a tick at 240 Hz and 24 fps
    negated = [0, 0, 0, *[-v for v in yaw(100)]]  # the same rotation, opposite sign
    assert server.car_pose_at(track([first, negated], at=source_end(ANIMATION) - 0.05), source_end(ANIMATION), FPS)["heading"] == pytest.approx(90, abs=1e-6)


@pytest.mark.parametrize("degrees", [0, 30, 90, 135, 180, -90, -170])
def test_heading_is_the_authored_rotation_z(degrees):
    pose = server.car_pose_at(track([[0, 0, 0, *yaw(degrees)]]), 50, FPS)
    assert (pose["heading"] - degrees + 180) % 360 - 180 == pytest.approx(0, abs=1e-6)
    assert pose["tilt"] == pytest.approx(0, abs=1e-6)


def test_a_track_that_stops_short_of_the_take_holds_its_last_pose():
    poses = [[i * 0.01, 0, 0, *yaw(0)] for i in range(10)]
    assert server.car_pose_at(track(poses), source_end(ANIMATION), FPS)["position"] == pytest.approx([0.09, 0.0])


def test_the_hand_over_at_the_very_last_frame_gives_its_first_pose():
    pose = server.car_pose_at(track([[3, 0, -4, *yaw(0)], [9, 0, 9, *yaw(0)]], at=source_end(ANIMATION)), source_end(ANIMATION), FPS)
    assert pose["position"] == pytest.approx([3, 4])


# ------------------------------------------------------------------ what the line says
def test_a_resting_car_and_a_moving_car_are_told_apart():
    resting = [[2, 0, 1, *yaw(0)]] * 40
    assert line({"carro": track(resting)}).endswith(", em repouso.")
    moving = [[i * 5 / 240, 0, 0, *yaw(0)] for i in range(1000)]
    assert "ainda em movimento a 5.0 m/s." in line({"carro": track(moving)})


def test_a_tipped_car_is_flagged_and_a_level_one_is_not():
    half = math.radians(90) / 2
    on_its_side = [math.sin(half), 0.0, 0.0, math.cos(half)]  # a quarter turn about the forward axis
    assert ", inclinado 90°," in line({"carro": track([[0, 0.8, 0, *on_its_side]])})
    assert "inclinado" not in line({"carro": track([[0, 0, 0, *yaw(20)]])})


def test_the_text_has_no_negative_zero_and_names_the_source_frame():
    text = line({"carro": track([[-0.0004, 0, -0.0003, *yaw(0)]])})
    assert text == ("- Pose final · quadro-fonte 96 (último quadro do vídeo) · carro: posição [0, 0], orientação 0°, em repouso.")


def test_slow_motion_moves_the_last_visible_source_frame():
    slow = SceneSpec.model_validate({"name": "x", "animation": {"frames": FRAMES, "fps": FPS,
                                    "speed_windows": [{"start": 0, "end": 3.9, "rate": 0.5}]}}).animation
    last = source_end(slow)
    assert last < FRAMES - 10
    poses = [[i * 0.01, 0, 0, *yaw(0)] for i in range(1000)]
    text = line({"carro": track(poses, at=5)}, slow)
    assert f"quadro-fonte {last:g} " in text
    assert f"posição [{round((last - 5) * 10 * 0.01, 2):g}, 0]" in text


def test_cars_are_listed_by_hand_over_then_name_and_only_when_physical():
    saved = {"vehicle_tracks": {"b": track([[0, 0, 0, *yaw(0)]], at=30), "a": track([[0, 0, 0, *yaw(0)]], at=30),
                                "c": track([[0, 0, 0, *yaw(0)]], at=20)}}
    assert [re.search(r"· (\w): posição", text).group(1) for text in server.final_pose_lines(saved, ANIMATION)] == ["c", "a", "b"]
    assert server.final_pose_lines({"tracks": {}}, ANIMATION) == []


# ------------------------------------------------------------------ the real flow, checked against the engine
PROBE = textwrap.dedent("""
    import { build } from 'esbuild';
    import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
    import { tmpdir } from 'node:os';
    import { join } from 'node:path';
    import { pathToFileURL } from 'node:url';
    const bundle = await build({ stdin: { contents: "export { buildScene } from './web/scene.js';", resolveDir: process.cwd() },
      bundle: true, write: false, platform: 'node', format: 'esm', loader: { '.glb': 'binary' }, logLevel: 'silent' });
    const folder = await mkdtemp(join(tmpdir(), 'final-pose-'));
    await writeFile(join(folder, 'engine.mjs'), bundle.outputFiles[0].text);
    const { buildScene } = await import(pathToFileURL(join(folder, 'engine.mjs')).href);
    await rm(folder, { recursive: true, force: true });
    const { scene, ids } = JSON.parse(await readFile(process.env.CASE_FILE, 'utf8'));
    const view = buildScene(scene);
    view.draw(scene.animation.frames);
    view.scene.updateMatrixWorld(true);
    process.stdout.write(JSON.stringify(Object.fromEntries(ids.map(id => {
      const e = view.getSceneObject(id).matrixWorld.elements;  // columns: forward (+x), up (+y), ..., translation
      return [id, { x: e[12], y: -e[14], heading: Math.atan2(-e[2], e[0]) * 180 / Math.PI, upY: e[5] }];
    }))));
""")


def last_frame(tmp_path: Path, scene: dict, ids: list[str]) -> dict:
    case = tmp_path / "case.json"
    case.write_text(json.dumps({"scene": scene, "ids": ids}))
    out = subprocess.run(["node", "--input-type=module", "-e", PROBE], capture_output=True, text=True, cwd=ROOT, timeout=120,
                         env={**os.environ, "CASE_FILE": str(case)})
    assert out.returncode == 0, out.stderr
    return json.loads(out.stdout)


def car(name: str, start: float, end: float, heading: float) -> dict:
    return {"id": name, "kind": "car", "variant": "taxi", "location": [start, 0, 0], "rotation_z": heading,
            "keyframes": [{"frame": FRAMES, "location": [end, 0, 0], "rotation_z": heading}]}


def head_on(**extra) -> dict:
    data = {"name": "pose-final", "preset": "studio", "width": 480, "height": 270, "animation": {"frames": FRAMES, "fps": FPS},
            "vehicle_impact_response": True, "objects": [car("a", -12, 12, 0), car("b", 12, -12, 180)]}
    data.update(extra)
    return data


def test_the_script_gives_the_pose_the_last_frame_shows(workspace, tmp_path):
    entry = server.build_revision("default", "pose-final", SceneSpec.model_validate(head_on()))
    path = server.revision_path("default", "pose-final", entry["revision"])
    assert set(server.read_json(server.revision_impacts_path(path))["vehicle_tracks"]) == {"a", "b"}
    script = server.prompt_for_revision("default", "pose-final", entry["revision"])[1]
    stated = {m["car"]: m for m in re.finditer(
        r"· (?P<car>\w): posição \[(?P<x>-?[\d.]+), (?P<y>-?[\d.]+)\], orientação (?P<h>-?\d+)°", script)}
    assert set(stated) == {"a", "b"}, script
    drawn = last_frame(tmp_path, server.scene_with_saved_impacts(path, server.read_json(path / "scene.json")), ["a", "b"])
    for name, found in stated.items():
        assert float(found["x"]) == pytest.approx(drawn[name]["x"], abs=0.006)
        assert float(found["y"]) == pytest.approx(drawn[name]["y"], abs=0.006)
        assert (int(found["h"]) - drawn[name]["heading"] + 180) % 360 - 180 == pytest.approx(0, abs=0.51)
        assert drawn[name]["upY"] > 0.98  # level, so the script says nothing about tilt
    assert "inclinado" not in script
    # the whole block, in order: header, impact, collision, reactions, final poses
    block = script[script.index("IMPACTOS SIMULADOS"):]
    assert block.index("Colisão simulada") < block.index("Reação do carro") < block.index("Pose final")


def test_nothing_is_said_without_the_reaction_or_without_a_collision(workspace):
    off = server.build_revision("default", "pose-final", SceneSpec.model_validate(head_on(vehicle_impact_response=False)))
    assert "Pose final" not in server.prompt_for_revision("default", "pose-final", off["revision"])[1]
    apart = head_on(objects=[car("a", -12, 12, 0), {**car("b", 12, -12, 180), "location": [12, 9, 0],
                                                     "keyframes": [{"frame": FRAMES, "location": [-12, 9, 0], "rotation_z": 180}]}])
    clear = server.build_revision("default", "pose-apart", SceneSpec.model_validate(apart))
    assert "Pose final" not in server.prompt_for_revision("default", "pose-apart", clear["revision"])[1]


# ------------------------------------------------------------------ the story header must not outlive the route
from choreography import scene_story_prompt  # noqa: E402

OLD_HEADER = "Percursos desenhados preservados: azul, camera, coral."


def with_paths(**extra) -> SceneSpec:
    path = {"keyframes": [{"frame": 1, "position": [0, 0]}, {"frame": FRAMES, "position": [5, 0]}]}
    data = {"name": "roteiro", "animation": {"frames": FRAMES, "fps": FPS}, "objects": [
        {"id": "azul", "kind": "car", "variant": "taxi", "location": [0, 0, 0]},
        {"id": "coral", "kind": "car", "variant": "taxi", "location": [0, 4, 0]}],
        "ground_paths": {"azul": path, "coral": path, "camera": path}}
    data.update(extra)
    return SceneSpec.model_validate(data)


def test_the_header_is_unchanged_while_no_car_is_physical():
    spec = with_paths()
    assert OLD_HEADER in scene_story_prompt(spec)
    assert scene_story_prompt(spec, {}) == scene_story_prompt(spec, None) == scene_story_prompt(spec)


def test_a_physical_car_keeps_its_route_only_until_the_hand_over():
    text = scene_story_prompt(with_paths(), {"azul": 38.7})
    assert ("Percursos desenhados preservados: azul (só até o quadro-fonte 38.7, quando a física assume o carro), "
            "camera, coral.") in text
    assert "coral (só" not in text and "camera (só" not in text
    assert OLD_HEADER not in text
    # a car that is itself called "camera" has the key object:camera, so the camera's own route is never limited by it
    assert OLD_HEADER in scene_story_prompt(with_paths(), {"object:camera": 4})


def test_authored_keyframes_of_a_physical_car_are_limited_the_same_way():
    keyed = SceneSpec.model_validate({"name": "roteiro", "animation": {"frames": FRAMES, "fps": FPS}, "objects": [
        {"id": "azul", "kind": "car", "variant": "taxi", "location": [0, 0, 0],
         "keyframes": [{"frame": FRAMES, "location": [9, 0, 0], "rotation_z": 0}]}]})
    plain = scene_story_prompt(keyed)
    assert "Vale só até" not in plain
    assert "  Movimento autoral: 1 poses após o estado inicial, em quadros-fonte. Vale só até o quadro-fonte 30; depois a física assume o carro." \
        in scene_story_prompt(keyed, {"azul": 30})
    assert plain.splitlines() == [l for l in scene_story_prompt(keyed, {"outro": 30}).splitlines()]


def two_routed_cars(**extra) -> dict:
    def routed(name, start, end, y, heading):
        return {"id": name, "kind": "car", "variant": "taxi", "location": [start, y, 0], "rotation_z": heading}
    data = {"name": "roteiro-fisico", "preset": "studio", "width": 480, "height": 270, "animation": {"frames": FRAMES, "fps": FPS},
            "vehicle_impact_response": True,
            "objects": [routed("azul", -12, 12, 0, 0), routed("coral", 12, -12, 0, 180), routed("livre", -12, 12, 20, 0)],
            "ground_paths": {name: {"keyframes": [{"frame": 1, "position": [a, y]}, {"frame": FRAMES, "position": [b, y]}]}
                             for name, a, b, y in (("azul", -12, 12, 0), ("coral", 12, -12, 0), ("livre", -12, 12, 20))}}
    data.update(extra)
    return data


def test_the_saved_script_limits_only_the_cars_that_became_physical(workspace):
    entry = server.build_revision("default", "roteiro-fisico", SceneSpec.model_validate(two_routed_cars()))
    path = server.revision_path("default", "roteiro-fisico", entry["revision"])
    handovers = server.physical_routes(path)
    assert set(handovers) == {"azul", "coral"}
    script = server.prompt_for_revision("default", "roteiro-fisico", entry["revision"])[1]
    at = f"{handovers['azul']:g}"
    assert (f"Percursos desenhados preservados: azul (só até o quadro-fonte {at}, quando a física assume o carro), "
            f"coral (só até o quadro-fonte {at}, quando a física assume o carro), livre.") in script
    assert script.index("Percursos desenhados") < script.index("IMPACTOS SIMULADOS") < script.index("Pose final")


def test_without_the_reaction_the_script_is_what_it_always_was(workspace):
    entry = server.build_revision("default", "roteiro-fisico", SceneSpec.model_validate(two_routed_cars(vehicle_impact_response=False)))
    path = server.revision_path("default", "roteiro-fisico", entry["revision"])
    assert server.physical_routes(path) == {}
    script = server.prompt_for_revision("default", "roteiro-fisico", entry["revision"])[1]
    assert "Percursos desenhados preservados: azul, coral, livre." in script and "só até" not in script
