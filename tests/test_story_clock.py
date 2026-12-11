"""The script names the video second of every source frame it quotes, and says plainly what a 0x or slow window does."""

import json
from pathlib import Path
import random
import re
import shutil
import subprocess
import unittest

from choreography import scene_story_prompt, video_seconds
from paths import round_half_up, source_frame_at
from scene_spec import SceneSpec

ROOT = Path(__file__).resolve().parents[1]
FPS = 24


def scene(windows=(), **extra):
    return SceneSpec.model_validate({
        "name": "relogio", "objects": [{"id": "cone", "kind": "cone"}],
        "animation": {"frames": 120, "fps": FPS, "speed_windows": list(windows)},
        "pose_events": {"cone": [{"at": 24, "location": [0, 2, 0], "rotation_z": 0}, {"at": 42, "location": [0, 4, 0], "rotation_z": 45}]},
        **extra})


def clock(second, animation):
    return source_frame_at(1 + second * animation.fps, animation)


def random_windows(rng):
    rates = [0, .1, .25, .5, 1, 2, 4]
    windows, at = [], rng.choice([0, .25, .5])
    for _ in range(rng.randint(1, 3)):
        start = at + rng.choice([0, .25, .5])
        end = start + rng.choice([.25, .5, 1])
        if end > 4.9: break
        windows.append({"start": start, "end": end, "rate": rng.choice(rates)})
        at = end
    return windows


class VideoSecondsTests(unittest.TestCase):
    def test_without_windows_the_clocks_are_the_same(self):
        animation = scene().animation
        for source in (1, 13, 60.5, 120):
            self.assertAlmostEqual(video_seconds(source, animation), (source - 1) / FPS, places=9)

    def test_slow_window_stretches_and_freeze_is_reached_on_entry(self):
        slow = scene([{"start": .5, "end": 1.5, "rate": .25}]).animation
        self.assertAlmostEqual(video_seconds(13, slow), .5)          # entering the window
        self.assertAlmostEqual(video_seconds(16, slow), 1.0)         # 3 frames at a quarter of 24 fps
        self.assertAlmostEqual(video_seconds(19, slow), 1.5)         # leaving it
        self.assertAlmostEqual(video_seconds(19 + 24, slow), 2.5)    # normal speed again
        freeze = scene([{"start": 1, "end": 2, "rate": 0}]).animation
        self.assertAlmostEqual(video_seconds(25, freeze), 1.0)       # the held frame shows from the freeze's first second
        self.assertAlmostEqual(video_seconds(26, freeze), 2 + 1 / FPS)

    def test_a_frame_the_video_never_reaches_goes_to_the_last_frame(self):
        animation = scene([{"start": 1, "end": 2, "rate": 0}]).animation
        self.assertAlmostEqual(video_seconds(120, animation), (animation.frames - 1) / FPS)
        self.assertAlmostEqual(video_seconds(1e6, animation), (animation.frames - 1) / FPS)
        plain = scene().animation  # half a frame past the last frame the video shows is still not shown
        self.assertAlmostEqual(video_seconds(plain.frames + .5, plain), (plain.frames - 1) / FPS)

    def test_first_second_the_clock_reaches_the_frame(self):
        rng = random.Random(7)
        checked = 0
        for _ in range(400):
            animation = scene(random_windows(rng)).animation
            top = clock((animation.frames - 1) / FPS, animation)
            for _ in range(12):
                source = rng.uniform(1, top)
                second = video_seconds(source, animation)
                self.assertAlmostEqual(clock(second, animation), source, places=6, msg=(source, animation.speed_windows))
                if second > 1e-3:
                    self.assertLess(clock(second - 1e-3, animation), source - 1e-9, msg=(source, animation.speed_windows))
                checked += 1
        self.assertEqual(checked, 4800)

    def test_every_held_frame_is_reached_on_freeze_entry(self):
        rng = random.Random(11)
        for _ in range(200):
            windows = [w for w in random_windows(rng)]
            animation = scene(windows).animation
            for window in animation.speed_windows:
                if window.rate:
                    continue
                held = clock(window.start, animation)
                self.assertAlmostEqual(video_seconds(held, animation), window.start, places=6)

    @unittest.skipUnless(shutil.which("node"), "node missing")
    def test_agrees_with_the_browser_clock(self):
        rng = random.Random(3)
        cases = []
        for _ in range(300):
            windows = random_windows(rng)
            animation = scene(windows).animation
            top = clock((animation.frames - 1) / FPS, animation)
            source = rng.uniform(1, top)
            cases.append({"windows": windows, "source": source, "second": video_seconds(source, animation)})
        script = ("import {sourceFrameAt} from %s;let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.stringify("
                  "JSON.parse(s).map(c=>sourceFrameAt(1+c.second*%d,%d,c.windows)))));") % (json.dumps((ROOT / "web/motion-offsets.js").as_uri()), FPS, FPS)
        done = subprocess.run(["node", "--input-type=module", "-e", script], input=json.dumps(cases), text=True, capture_output=True, check=True)
        for case, browser in zip(cases, json.loads(done.stdout)):
            self.assertAlmostEqual(browser, case["source"], places=6, msg=case)


class StoryClockTextTests(unittest.TestCase):
    PHYSICAL = {"car": 30}

    def with_car(self, windows):
        data = scene(windows).model_dump(mode="json", exclude_none=True)
        data["objects"].append({"id": "car", "kind": "car", "variant": "taxi", "keyframes": [{"frame": 61, "location": [0, 5, 0], "rotation_z": 0}]})
        return SceneSpec.model_validate(data)

    def test_without_windows_the_text_is_what_it_always_was(self):
        text = scene_story_prompt(scene())
        for gone in ("no vídeo", "RELÓGIO GLOBAL", "relógio da cena", "parada total"):
            self.assertNotIn(gone, text)
        self.assertIn("- Quadro-fonte 24 · cone · reposicionamento imediato para [0.0, 2.0, 0.0], orientação 0°.", text)
        self.assertIn("- Quadro-fonte 42 · cone · reposicionamento imediato para [0.0, 4.0, 0.0], orientação 45°.", text)
        self.assertIn("Tempos abaixo são do vídeo final.", text)

    def test_windows_explain_the_two_clocks_once(self):
        text = scene_story_prompt(scene([{"start": .5, "end": 1.5, "rate": .25}]))
        self.assertEqual(text.count("Os quadros-fonte são o relógio da cena, não o do vídeo"), 1)
        self.assertIn("Tempos abaixo são do vídeo final.", text)

    def test_source_frames_carry_their_video_second(self):
        animation = scene([{"start": .5, "end": 1.5, "rate": .25}]).animation
        text = scene_story_prompt(scene([{"start": .5, "end": 1.5, "rate": .25}]))
        for source in (24, 42):
            match = re.search(rf"- Quadro-fonte {source} \(no vídeo: (\d+\.\d{{3}}) s\) · cone", text)
            self.assertIsNotNone(match, source)
            self.assertAlmostEqual(video_seconds(source, animation), float(match.group(1)), places=3)
            self.assertAlmostEqual(clock(float(match.group(1)), animation), source, delta=.05)

    def test_a_reposition_past_the_last_visible_source_frame_is_not_reported_at_the_end(self):
        text = scene_story_prompt(scene([{"start": .5, "end": 4.9, "rate": 0}]))
        self.assertIn("- Quadro-fonte 24 (fora do trecho visível no vídeo) · cone", text)
        self.assertIn("- Quadro-fonte 42 (fora do trecho visível no vídeo) · cone", text)

    def test_physical_limit_and_redirect_name_the_video_second_too(self):
        windows = [{"start": .5, "end": 1.5, "rate": .25}]
        car = self.with_car(windows)
        text = scene_story_prompt(car, self.PHYSICAL)
        second = f"{video_seconds(30, car.animation):.3f}"
        self.assertIn(f"Vale só até o quadro-fonte 30 (no vídeo: {second} s); depois a física assume o carro.", text)
        plain = scene_story_prompt(self.with_car([]), self.PHYSICAL)
        self.assertIn("Vale só até o quadro-fonte 30; depois a física assume o carro.", plain)
        self.assertNotIn("no vídeo", plain)

    def test_a_redirect_names_the_video_second_too(self):
        def redirected(windows):
            return SceneSpec.model_validate({
                "name": "desvio", "animation": {"frames": 96, "fps": FPS, "speed_windows": windows},
                "objects": [{"id": "carro", "kind": "car", "variant": "sedan"}, {"id": "piso", "kind": "ground"}],
                "ground_paths": {"carro": {"keyframes": [{"frame": 1, "position": [0, 0]}, {"frame": 60, "position": [12, 0]}]}},
                "route_redirects": {"carro": [{"at": 12, "end": 80.0, "points": [[5, 3], [10, 4]]}]}})
        slow = redirected([{"start": .25, "end": .75, "rate": .5}])
        second = f"{video_seconds(12, slow.animation):.3f}"
        self.assertIn(f"- Quadro-fonte 12 (no vídeo: {second} s) · carro muda de rota", scene_story_prompt(slow))
        limit = f"{video_seconds(40, slow.animation):.3f}"
        self.assertIn(f"carro (só até o quadro-fonte 40 (no vídeo: {limit} s), quando a física assume o carro)", scene_story_prompt(slow, {"carro": 40}))
        self.assertIn("carro (só até o quadro-fonte 40, quando a física assume o carro)", scene_story_prompt(redirected([]), {"carro": 40}))
        self.assertIn("- Quadro-fonte 12 · carro muda de rota", scene_story_prompt(redirected([])))

    def test_a_freeze_is_named_a_total_stop_and_a_slow_window_is_not(self):
        text = scene_story_prompt(scene([{"start": 1, "end": 2, "rate": 0}, {"start": 3, "end": 4, "rate": .25}, {"start": 4.25, "end": 4.75, "rate": 2}]))
        self.assertIn("1–2 s: parada total (0×). Câmera, personagens e objetos ficam congelados: a imagem não muda durante todo o intervalo.", text)
        self.assertIsNone(re.search(r"(?<![\d.])0% da velocidade", text))
        self.assertIn("3–4 s: 25% da velocidade em câmera, personagens e objetos (câmera lenta).", text)
        self.assertIn("4.25–4.75 s: 200% da velocidade em câmera, personagens e objetos (acelerado).", text)
        self.assertIn("Nenhum participante usa um relógio independente.", text)


if __name__ == "__main__":
    unittest.main()
