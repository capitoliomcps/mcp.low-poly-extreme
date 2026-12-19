#!/usr/bin/env python3
"""Prepare an English reference brief and compare timing evidence in short video guides."""

import argparse
from dataclasses import dataclass
from hashlib import file_digest
import json
import math
from pathlib import Path
import re
import statistics
import subprocess
from tempfile import TemporaryDirectory

WIDTH, HEIGHT = 144, 256
PIXELS = WIDTH * HEIGHT
MAX_SECONDS = 30
CUT_SEARCH_SECONDS = .4
MAX_FRAMES = 3600
HOLD_MIN_SECONDS = .16
PROVIDERS = {
    "happywan": ("@Video{n}", "@Image{n}", "Bind the numbered tags to the matching uploads in your interface."),
    "seedance-2.5": ("[Video {n}]", "[Image {n}]", "Select the matching reference slots in ModelArk or Dreamina."),
    "magi-2": ("Video {n}", "@Image{n}", "Use MAGI-2 with multimodal references. Match the uploads in order and set the duration in the form."),
}
INPUTS = {
    "video": (".mp4", ".mov"),
    "layout": (".png", ".jpg", ".jpeg", ".webp"),
    "first-frame": (".png", ".jpg", ".jpeg", ".webp"),
}


def command(*args):
    try:
        return subprocess.run(args, capture_output=True, check=True, timeout=90).stdout
    except FileNotFoundError as error:
        raise ValueError(f"Instale {args[0]} para medir o vídeo.") from error
    except subprocess.CalledProcessError as error:
        raise ValueError(error.stderr.decode(errors="replace").strip() or f"{args[0]} falhou.") from error


def second(value, label):
    if type(value) not in (int, float) or not math.isfinite(value) or not 0 <= value <= MAX_SECONDS:
        raise ValueError(f"{label} deve ser um número de 0 a {MAX_SECONDS} segundos.")
    return value


def manifest(path):
    data = json.loads(path.read_text(encoding="utf-8"))
    end = second(data["duration"], "duration")
    if not end:
        raise ValueError("A duração precisa ser maior que zero.")
    shots = data["shots"]
    if not isinstance(shots, list) or not shots:
        raise ValueError("Informe pelo menos um plano.")
    previous = 0
    for shot in shots:
        start = second(shot["start"], "start")
        stop = second(shot["end"], "end")
        if abs(start - previous) > 1e-8 or stop <= start or not shot["action"].strip():
            raise ValueError("Os planos precisam ser contíguos, crescentes e descrever a ação.")
        previous = stop
    if abs(previous - end) > 1e-8:
        raise ValueError("O último plano precisa terminar na duração declarada.")
    previous = 0
    for window in data.get("freezes", []):
        start = second(window["start"], "freeze.start")
        stop = second(window["end"], "freeze.end")
        if start < previous or not start < stop <= end:
            raise ValueError("As paradas precisam estar em ordem e dentro do vídeo.")
        previous = stop
    for window in data.get("speed_windows", []):
        start = second(window["start"], "speed_window.start")
        stop = second(window["end"], "speed_window.end")
        rate = window["rate"]
        if not start < stop <= end or type(rate) not in (int, float) or not 0 < rate <= 4:
            raise ValueError("A janela de velocidade precisa estar dentro do vídeo e ter taxa maior que zero, até 4×.")
    ids = set()
    for entry in data.get("events", []):
        if not entry["id"].strip() or entry["id"] in ids or not entry["action"].strip():
            raise ValueError("Os eventos precisam de identificadores únicos e descrição.")
        if second(entry["time"], "event.time") >= end:
            raise ValueError("Cada evento precisa aparecer antes do fim do vídeo.")
        ids.add(entry["id"])
    for key in ("title", "look", "identity"):
        if not isinstance(data[key], str) or not data[key].strip():
            raise ValueError(f"Preencha {key} com uma descrição em inglês.")
    return data


def set_reference(data):
    direction = data.get("direction")
    note = direction.get("set_reference") if isinstance(direction, dict) else None
    return note if isinstance(note, str) and note.strip() else None


def visual_direction(data):
    look = data["look"]
    if set_reference(data):
        # The original MCP default stays in the JSON for export verification.
        default = "Rebuild the setting with natural materials and consistent cinematic lighting. "
        if look.startswith(default + set_reference(data)):
            look = look[len(default):]
        look = "Apply the overall brief only to what is in frame. " + look
    return "VISUAL DIRECTION: " + look


def prompt(data, guide_label, look_label, layer="combined", freeze_in_edit=False):
    lines = [
        f"{data['title']} · {data['duration']:g} seconds · {data.get('format', 'vertical 9:16')}",
        "",
    ]
    reference = set_reference(data)
    if layer != "motion":
        lines.append(visual_direction(data))
        if look_label and reference:
            lines.append(f"Use {look_label} for surface detail within the directed composition and lighting.")
        elif look_label:
            lines.append(
                f"Use {look_label} for visual appearance, materials and lighting. "
                "If the written visual direction differs on these details, follow the image and use the text "
                "to fill in missing details."
            )
    if layer == "context":
        return "\n".join(lines) + "\n"
    lines.append(f"SUBJECT CONTINUITY: {data['identity']}")
    if guide_label:
        motion = (f"Use {guide_label} for camera movement, paths, contact timing and physical reactions. "
                  "Follow the written shot boundaries and speed instructions.")
        if reference:
            if layer == "motion":
                motion += " " + reference
        else:
            motion += " Treat its simple floor, background geometry and flat shading as placeholders. "
            motion += ("Rebuild those elements using the visual direction." if layer == "combined"
                       else "Use the separate visual context for the finished scene.")
        lines.append(motion)
    lines.extend(["", "SHOT TIMELINE"])
    lines.extend(f"{shot['start']:.2f}–{shot['end']:.2f} s · {shot['action']}" for shot in data["shots"])
    if data.get("events"):
        lines.extend(["", "CRITICAL EVENTS"])
        lines.extend(f"{event['time']:.2f} s · {event['action']}"
                     for event in sorted(data["events"], key=lambda event: event["time"]))
    tempo = [(w["start"], w["end"], f"Play the scene at {w['rate']:g}× normal speed.")
             for w in data.get("speed_windows", [])]
    hold = ("Keep the pose and framing stable here. The exact freeze will be applied in editing."
            if freeze_in_edit else "Hold the entire image. Resume from the same pose and framing.")
    tempo += [(w["start"], w["end"], hold)
              for w in data.get("freezes", [])]
    if tempo:
        lines.extend(["", "SPEED AND HOLDS"])
        lines.extend(f"{start:.2f}–{end:.2f} s · {action}" for start, end, action in sorted(tempo))
    return "\n".join(lines) + "\n"


def production_direction(data):
    direction = data.get("direction", {})
    if not isinstance(direction, dict):
        raise ValueError("direction precisa ser um objeto.")
    for field in ("camera", "final_state", "audio"):
        if field in direction and (not isinstance(direction[field], str) or not direction[field].strip()):
            raise ValueError(f"Preencha direction.{field} em inglês.")
    if direction.get("lighting", "context") not in ("context", "guide"):
        raise ValueError("direction.lighting precisa ser context ou guide.")
    subjects = {}
    for subject in direction.get("subjects", []):
        identifier = subject["id"]
        if not re.fullmatch(r"[A-Za-z][A-Za-z0-9_-]*", identifier) or identifier in subjects:
            raise ValueError("Cada sujeito precisa de um ID único.")
        for field in ("proxy", "identity"):
            if not isinstance(subject[field], str) or not subject[field].strip():
                raise ValueError(f"Preencha {field} em inglês para {identifier}.")
        subjects[identifier] = subject
    checks = direction.get("checks")
    if checks is not None and (not isinstance(checks, list) or len(checks) != 3
                               or any(not isinstance(check, str) or not check.strip() for check in checks)):
        raise ValueError("Informe três perguntas observáveis em direction.checks.")
    return direction, subjects


def attachment(path, formats):
    path = path.expanduser().resolve()
    if path.suffix.lower() not in formats or not path.is_file() or path.stat().st_size == 0:
        raise ValueError(f"Referência ausente ou formato incompatível: {path.name}. Use {', '.join(formats)}.")
    return {"file": str(path), "sha256": sha256(path)}


def generation_brief(data, model, mode, source=None, look=None, subject_images=(), detail="coarse",
                     output_duration=None, freeze_in_edit=False):
    direction, subjects = production_direction(data)
    video_tag, image_tag, binding_note = PROVIDERS[model]
    if mode != "video" and (detail == "fine" or direction.get("lighting") == "guide"):
        raise ValueError("Re-renderização fina e mudança de luz da maquete exigem referência de vídeo.")
    if mode == "text" and (source or look or subject_images):
        raise ValueError("O controle só-texto exige zero anexos.")
    if mode == "first-frame" and (look or subject_images):
        raise ValueError("Neste fluxo de primeiro quadro, consolide a aparência no quadro inicial.")
    images = {}
    for identifier, path in subject_images:
        if identifier not in subjects or identifier in images:
            raise ValueError(f"Use uma única imagem por ID declarado em direction.subjects: {identifier}.")
        images[identifier] = Path(path)

    sources = []
    notes = []
    bindings = []
    warnings = []
    video = mode == "video"
    image_index = 1
    source_label = video_tag.format(n=1) if video else image_tag.format(n=1)
    if source:
        item = attachment(source, INPUTS[mode])
        item.update(id="V1" if video else "I1", label=source_label, role={
            "video": "motion", "layout": "layout", "first-frame": "first_frame",
        }[mode])
        if video:
            stream, duration = video_stream(Path(item["file"]))
            item["video"] = {**stream, "duration": duration}
            if abs(duration - data["duration"]) > .01:
                warnings.append("Align the guide duration with the shot brief before generating.")
            ratio = re.search(r"(\d+):(\d+)", data.get("format", "9:16"))
            if ratio and not math.isclose(item["video"]["width"] * int(ratio[2]),
                                          item["video"]["height"] * int(ratio[1]), rel_tol=.005):
                warnings.append("The guide aspect ratio differs from the shot brief.")
        else:
            image_index += 1
        sources.append(item)

    reference = set_reference(data)
    if source and video:
        light = (" Preserve the guide's lighting changes and match its light when the appearance references differ."
                 if direction.get("lighting") == "guide"
                 else " Take the final light from the visual direction.")
        geometry = (" Preserve the resolved silhouette, articulated parts, openings and construction while applying the final materials."
                    if detail == "fine" else
                    " Replace the placeholder colors, background, floor and shading with the final visual direction.")
        if reference:
            light = ""
            if detail != "fine":
                geometry = ""
        notes.append(f"Use {source_label} for camera movement, paths, occlusion, contact timing and reactions. "
                     f"Follow the written cuts and speed.{geometry}{light}")
    elif source and mode == "layout" and reference:
        notes.append(f"Use {source_label} for initial composition and depth order. "
                     "Drive all temporal action from the written timeline.")
    elif source and mode == "layout":
        notes.append(f"Use {source_label} for initial blocking and depth order. "
                     "Treat the guide colors as identity markers only. Drive all temporal action from the written timeline.")
    elif source:
        notes.append("Use the supplied first frame for opening composition and appearance. Follow the written timeline for motion.")

    def add_image(path, role, subject=None):
        nonlocal image_index
        label = image_tag.format(n=image_index)
        row = {**attachment(path, INPUTS["layout"]), "id": f"I{image_index}", "label": label, "role": role}
        if subject:
            row["subject"] = subject
        sources.append(row)
        image_index += 1
        return label

    if look:
        label = add_image(look, "scene_appearance")
        bindings.append(f"Use {label} for scene materials and style. Use text for missing visual details. "
                        "Keep the written movement and framing.")
    for identifier, subject in subjects.items():
        if source and mode in ("video", "layout"):
            mapping = f"{identifier} ({subject['proxy']}) represents {subject['identity']}."
        else:
            mapping = f"{identifier} is {subject['identity']}."
        if identifier in images:
            label = add_image(images[identifier], "subject_appearance", identifier)
            mapping += f" Use {label} for this subject's appearance and proportions. Keep the directed pose, screen direction and movement."
        bindings.append(mapping)

    if output_duration is not None:
        if not second(output_duration, "output_duration"):
            raise ValueError("A duração de saída precisa ser maior que zero.")
        if abs(output_duration - data["duration"]) > .01:
            warnings.append("Selected output duration differs from the brief. Reconcile the durations before generation.")
    pending = mode != "text" and not source
    if pending:
        warnings.append("Prepare and attach the missing guide before using this prompt.")

    cut_count = len(data["shots"]) - 1
    camera = direction.get("camera")
    end_state = direction.get("final_state")
    motion = [*notes, f"Camera and editing: {cut_count} cut{'s' if cut_count != 1 else ''}. Keep left and right relative to the screen."]
    if camera:
        motion.append(camera)
    if end_state:
        motion.append("Final visible state: " + end_state)
    if direction.get("audio"):
        motion.append("Audio: " + direction["audio"])
    context = "\n".join([visual_direction(data), *bindings])
    timeline = prompt(data, None, None, "motion", freeze_in_edit).strip()
    heading, body = timeline.split("\n\n", 1)
    standalone = motion + [reference] if reference and source and video else motion
    motion_prompt = "\n\n".join([heading, "\n".join(standalone), body])
    combined = "\n\n".join([heading, "\n".join(motion), context, body])
    checks = direction.get("checks", [
        f"Does the video have exactly {cut_count} cuts and preserve the planned framing?",
        "Are the critical actions readable in screen order, including occlusions and contacts?",
        "Do identity, finish and the final visible state match the brief?",
    ])
    return {
        "status": "pending_reference" if pending else "review" if warnings else "ready_to_review",
        "model": model, "mode": mode, "duration_s": data["duration"], "output_duration_s": output_duration,
        "format": data.get("format", "vertical 9:16"), "cuts": cut_count, "attachments": sources,
        "plan": {"camera": camera, "shots": data["shots"], "events": sorted(
            data.get("events", []), key=lambda entry: entry["time"]), "final_state": end_state},
        "binding_note": binding_note if sources else None, "warnings": warnings,
        "prompt": None if pending else combined, "motion_prompt": motion_prompt, "context_prompt": context,
        "review_checks": checks,
        "attempt_record": {
            "model_version": None, "interface": None, "date": None,
            "proxy_revision": None, "seed": None, "output_file": None, "review_notes": None,
        },
        "guide_checks": [
            "Inspect the opening, each critical event and the last frame from the final camera.",
            "Verify screen direction, occlusion and contact in the exported pixels. Keep guides and labels out of the MP4.",
            "Put frame-exact cuts, freezes or animation-on-twos in the edit.",
        ],
    }


def sha256(path):
    with path.open("rb") as stream:
        return file_digest(stream, "sha256").hexdigest()


@dataclass
class Clip:
    info: dict
    frames: list[bytes]
    times: list[float]


def video_stream(path):
    result = json.loads(command(
        "ffprobe", "-v", "error", "-select_streams", "v:0",
        "-show_entries", "stream=codec_name,width,height,avg_frame_rate,duration:format=duration",
        "-of", "json", str(path.resolve())))
    if not result.get("streams"):
        raise ValueError(f"{path.name} não tem uma trilha de vídeo.")
    stream = result["streams"][0]
    raw_duration = stream.get("duration")
    if raw_duration in (None, "N/A"):
        raw_duration = result.get("format", {}).get("duration")
    if raw_duration in (None, "N/A"):
        raise ValueError(f"{path.name} não informa a duração do vídeo.")
    duration = float(raw_duration)
    if not math.isfinite(duration) or not 0 < duration <= MAX_SECONDS:
        raise ValueError(f"{path.name} precisa ter duração entre 0 e {MAX_SECONDS} segundos.")
    return stream, duration


def clip(path):
    stream, duration = video_stream(path)
    timestamps = json.loads(command(
        "ffprobe", "-v", "error", "-select_streams", "v:0", "-show_frames",
        "-show_entries", "frame=best_effort_timestamp_time", "-of", "json", str(path.resolve())))
    times = [float(entry["best_effort_timestamp_time"]) for entry in timestamps.get("frames", [])]
    if (not 2 <= len(times) <= MAX_FRAMES or any(not math.isfinite(t) for t in times)
            or any(a >= b for a, b in zip(times, times[1:]))):
        raise ValueError(f"{path.name} precisa ter timestamps nativos crescentes e até {MAX_FRAMES} quadros.")
    times = [t - times[0] for t in times]
    raw = command(
        "ffmpeg", "-nostdin", "-v", "error", "-i", str(path.resolve()),
        "-map", "0:v:0", "-an", "-vf",
        f"scale={WIDTH}:{HEIGHT}:force_original_aspect_ratio=decrease,"
        f"pad={WIDTH}:{HEIGHT}:(ow-iw)/2:(oh-ih)/2,format=gray",
        "-fps_mode", "passthrough", "-pix_fmt", "gray", "-f", "rawvideo", "-")
    if len(raw) != len(times) * PIXELS:
        raise ValueError(f"O número de quadros decodificados de {path.name} difere dos timestamps.")
    frames = [raw[i:i + PIXELS] for i in range(0, len(raw), PIXELS)]
    info = {key: stream[key] for key in ("codec_name", "width", "height", "avg_frame_rate") if key in stream}
    return Clip({**info, "file": path.name, "duration": duration, "sha256": sha256(path)}, frames, times)


def freeze_video(data, source, output, fps):
    if output.suffix.lower() != ".mp4" or output.exists() or output.is_symlink():
        raise ValueError("Escolha um novo arquivo de saída .mp4.")
    if not 1 <= fps <= 60:
        raise ValueError("Escolha uma cadência entre 1 e 60 fps.")
    if not data.get("freezes"):
        raise ValueError("O manifesto não declara nenhuma parada.")
    _, duration = video_stream(source)
    graph = [f"[0:v:0]fps={fps}:start_time=0[v0]"]
    for i, window in enumerate(data["freezes"], 1):
        start, end = window["start"], window["end"]
        first, last = math.ceil(start * fps - 1e-9), math.ceil(end * fps - 1e-9) - 1
        if end > duration or first >= last:
            raise ValueError("Cada parada precisa caber no vídeo e cobrir pelo menos dois quadros de saída.")
        graph.append(f"[v{i-1}]split=2[main{i}][still{i}]")
        graph.append(f"[main{i}][still{i}]freezeframes=first={first}:last={last}:replace={first}[v{i}]")
    with TemporaryDirectory(prefix=".video-guide-", dir=output.parent) as folder:
        staged = Path(folder) / "freeze.mp4"
        command("ffmpeg", "-nostdin", "-v", "error", "-i", str(source.resolve()), "-filter_complex", ";".join(graph),
                "-map", f"[v{i}]", "-map", "0:a?", "-c:v", "libx264", "-pix_fmt", "yuv420p",
                "-c:a", "aac", "-movflags", "+faststart", str(staged))
        if staged.stat().st_size == 0:
            raise ValueError("A edição não produziu um MP4.")
        output.hardlink_to(staged)


def frame_change(a, b):
    delta = [x - y for x, y in zip(a, b, strict=True)]
    return (sum(map(abs, delta)) / len(delta),
            sum(abs(value) > 10 for value in delta) / len(delta))


def structural_change(a, b):
    delta = [x - y for x, y in zip(a, b, strict=True)]
    shift = statistics.mean(delta)
    return sum(abs(value - shift) for value in delta) / len(delta)


def observed_holds(frames, times, changes, tail):
    holds = []
    start = 0
    for i in range(1, len(frames) + 1):
        if i < len(frames) and changes[i - 1][0] <= 1 and changes[i - 1][1] <= .003:
            continue
        end = times[i] if i < len(times) else tail
        if i - start >= 5 and end - times[start] >= HOLD_MIN_SECONDS:
            drift = [frame_change(frames[start], frame) for frame in frames[start + 1:i]]
            holds.append({"start": round(times[start], 4), "end": round(end, 4),
                          "frames": i - start, "max_changed_fraction": round(max(fraction for _, fraction in drift), 6),
                          "max_luma_drift_255": round(max(value for value, _ in drift), 4)})
        start = i
    return holds


def motion(clip_data, data):
    frames = clip_data.frames
    times = clip_data.times
    changes = [frame_change(previous, current) for previous, current in zip(frames, frames[1:])]
    steps = [b - a for a, b in zip(times, times[1:])]
    tail = min(clip_data.info["duration"], times[-1] + statistics.median(steps))
    cuts = []
    targets = [shot["start"] for shot in data["shots"][1:]]
    for i, target in enumerate(targets):
        left = (targets[i - 1] + target) / 2 if i else target - CUT_SEARCH_SECONDS
        right = (targets[i + 1] + target) / 2 if i + 1 < len(targets) else target + CUT_SEARCH_SECONDS
        area = [i for i, time in enumerate(times[1:], 1)
                if left < time <= right and abs(time - target) <= CUT_SEARCH_SECONDS]
        baseline = statistics.median(changes[i - 1][0] for i in area) if area else 0
        candidates = []
        for i in area:
            value, _ = changes[i - 1]
            if value < max(3, baseline * 6) or structural_change(frames[i - 1], frames[i]) < 3:
                continue
            flash_ends = i >= 2 and frame_change(frames[i - 2], frames[i])[0] < value / 4
            flash_starts = i + 1 < len(frames) and frame_change(frames[i - 1], frames[i + 1])[0] < value / 4
            if flash_starts or flash_ends:
                continue
            candidates.append(i)
        chosen = min(candidates, key=lambda i: abs(times[i] - target), default=None)
        cuts.append({
            "target": target,
            "candidate": round(times[chosen], 4) if chosen is not None else None,
            "absolute_error": round(abs(times[chosen] - target), 4) if chosen is not None else None,
            "peak_luma_delta_255": round(changes[chosen - 1][0], 3) if chosen is not None else None,
        })
    holds = observed_holds(frames, times, changes, tail)
    freezes = []
    for window in data.get("freezes", []):
        start, end = window["start"], window["end"]
        overlapping = [hold for hold in holds if hold["start"] < end and start < hold["end"]]
        match = max(overlapping, key=lambda h: min(end, h["end"]) - max(start, h["start"]), default=None)
        freezes.append({**window, "covered": tail + .0001 >= end, "observed": match})
    return {**clip_data.info, "duration_delta_s": round(clip_data.info["duration"] - data["duration"], 3),
            "frame_count": len(frames), "frame_interval_ms": {
                name: round(value * 1000, 3)
                for name, value in (("min", min(steps)), ("median", statistics.median(steps)), ("max", max(steps)))},
            "cut_candidates": cuts, "freeze_windows": freezes, "observed_holds": holds}


def report(data, reference, candidates, prompts):
    return {
        "title": data["title"], "timebase": "native_video_pts",
        "expected": {"duration": data["duration"], "manual_events": data.get("events", [])},
        "reference": motion(clip(reference), data),
        "results": [motion(clip(path), data) for path in candidates],
        "prompt_files": [{"file": path.name, "sha256": sha256(path)} for path in prompts],
        "limits": [
            "Os timestamps nativos são relativos ao primeiro quadro. A ferramenta não estica nem reamostra o vídeo.",
            "Cortes são sugestões por contraste e mudança espacial de luminância. A busca fica a ±0,4 s do alvo.",
            "Paradas são sugestões por baixa mudança entre quadros. Movimento sutil ou só de cor pode escapar.",
            "Confira cada contato, continuidade, identidade e direção de arte por inspeção. Não há pontuação automática.",
        ],
    }


def clock_anchors(data):
    anchors = {f"cut:{i}": shot["start"] for i, shot in enumerate(data["shots"][1:], 1)}
    anchors.update({f"event:{item['id']}": item["time"] for item in data.get("events", [])})
    for i, window in enumerate(data.get("freezes", []), 1):
        anchors[f"hold:{i}:start"] = window["start"]
        anchors[f"hold:{i}:end"] = window["end"]
    return anchors


def compare_clocks(data_a, data_b, observations):
    a, b = clock_anchors(data_a), clock_anchors(data_b)
    if a.keys() != b.keys() or not isinstance(observations, dict) or observations.keys() - a.keys():
        raise ValueError("Use os mesmos eventos e planos nos manifestos e anote apenas as âncoras desses manifestos.")
    rows = {}
    for name, time_a in a.items():
        time_b = b[name]
        observed = observations.get(name)
        row = {"A": time_a, "B": time_b, "observed": observed}
        if observed is not None:
            second(observed, name)
            row.update(error_a_s=round(observed - time_a, 6), error_b_s=round(observed - time_b, 6))
        delta = time_b - time_a
        if abs(delta) < .000001:
            row["type"] = "invariant"
        elif abs(delta) < .25:
            row["type"] = "weak"
        else:
            row["type"] = "discriminating"
            row["rho"] = round((observed - time_a) / delta, 6) if observed is not None else None
        rows[name] = row
    return rows


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="action", required=True)
    prepare = sub.add_parser("prompt", help="Gera o prompt em inglês a partir de um manifesto.")
    prepare.add_argument("manifest", type=Path)
    mode = prepare.add_mutually_exclusive_group()
    mode.add_argument("--guide-label", default="Video 1")
    mode.add_argument("--text-only", action="store_true")
    mode.add_argument("--reference-slots", action="store_true", help="Omite rótulos para fluxos com entradas dedicadas.")
    prepare.add_argument("--look-label")
    prepare.add_argument("--layer", choices=("combined", "motion", "context"), default="combined")
    prepare.add_argument("--freeze-in-edit", action="store_true", help="Descreve a pausa exata como uma etapa de edição.")
    brief = sub.add_parser("brief", help="Prepara ficha de execução, anexos, prompt e critérios de revisão.")
    brief.add_argument("manifest", type=Path)
    brief.add_argument("--model", choices=PROVIDERS, required=True)
    brief.add_argument("--mode", choices=("video", "layout", "first-frame", "text"), default="video")
    brief.add_argument("--source", type=Path, help="MP4/MOV para vídeo ou imagem para layout/primeiro quadro.")
    brief.add_argument("--look", type=Path, help="Imagem opcional de acabamento do cenário.")
    brief.add_argument("--subject-image", metavar=("ID", "IMAGEM"), nargs=2, action="append", default=[])
    brief.add_argument("--detail", choices=("coarse", "fine"), default="coarse")
    brief.add_argument("--output-duration", type=float, help="Duração selecionada no formulário de geração.")
    brief.add_argument("--freeze-in-edit", action="store_true")
    compare = sub.add_parser("compare", help="Compara o guia e os vídeos gerados. Retorna JSON.")
    compare.add_argument("manifest", type=Path)
    compare.add_argument("reference", type=Path)
    compare.add_argument("results", nargs="+", type=Path)
    compare.add_argument("--prompt", action="append", type=Path, default=[])
    clock = sub.add_parser("clock", help="Compara tempos anotados manualmente com dois relógios do manifesto.")
    clock.add_argument("manifest", type=Path, help="Manifesto do relógio A.")
    clock.add_argument("manifest_b", type=Path)
    clock.add_argument("observations", type=Path, help="Objeto JSON com tempos anotados em segundos ou null.")
    freeze = sub.add_parser("freeze", help="Aplica as paradas do manifesto em um novo MP4, mantendo a duração.")
    freeze.add_argument("manifest", type=Path)
    freeze.add_argument("source", type=Path)
    freeze.add_argument("output", type=Path)
    freeze.add_argument("--fps", type=int, default=24)
    args = parser.parse_args()
    try:
        data = manifest(args.manifest)
        if args.action == "prompt":
            if args.look_label and (args.text_only or args.reference_slots or args.layer == "motion"):
                raise ValueError("Use --look-label somente quando o destino aceita rótulos no prompt.")
            guide_label = None if args.text_only or args.reference_slots else args.guide_label
            print(prompt(data, guide_label, args.look_label, args.layer, args.freeze_in_edit), end="")
        elif args.action == "brief":
            result = generation_brief(data, args.model, args.mode, args.source, args.look, args.subject_image,
                                      args.detail, args.output_duration, args.freeze_in_edit)
            result["manifest_sha256"] = sha256(args.manifest)
            print(json.dumps(result, ensure_ascii=False, indent=2))
        elif args.action == "compare":
            print(json.dumps(report(data, args.reference, args.results, args.prompt), ensure_ascii=False, indent=2))
        elif args.action == "clock":
            observed = json.loads(args.observations.read_text(encoding="utf-8"))
            print(json.dumps(compare_clocks(data, manifest(args.manifest_b), observed), ensure_ascii=False, indent=2))
        else:
            freeze_video(data, args.source, args.output, args.fps)
    except (ValueError, OSError, KeyError, TypeError, AttributeError, subprocess.TimeoutExpired) as error:
        parser.exit(2, f"Erro: {error}\n")


if __name__ == "__main__":
    main()
