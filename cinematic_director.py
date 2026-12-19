"""Small, deterministic camera moves over an existing scene and its stable object IDs."""

import math
import re
import unicodedata
from typing import Literal

from paths import ground_position
from scene_spec import Camera, CameraKeyframe, SceneObject, SceneSpec, object_path_key


CameraMove = Literal["auto", "orbit", "dolly", "rise", "descend", "follow"]


def _plain(text: str) -> str:
    return "".join(ch for ch in unicodedata.normalize("NFKD", text.casefold()) if not unicodedata.combining(ch))


def _move(request: str) -> CameraMove | None:
    text = _plain(request)
    for pattern, move in (
        (r"\b(orbita|orbitar|contorna|gira|rodeia|volta|orbit)\b", "orbit"),
        (r"\b(aproxima|aproximar|avanca|push.in|dolly.in|dolly|push)\b", "dolly"),
        (r"\b(sobe|subir|eleva|grua|crane|rise)\b", "rise"),
        (r"\b(desce|descer|abaixa|rasante|descend|lower)\b", "descend"),
        (r"\b(acompanha|acompanhar|segue|seguir|persegue|follow|chase|tracking)\b", "follow"),
    ):
        if re.search(pattern, text):
            return move
    return None


def _center(item: SceneObject) -> tuple[float, float, float]:
    z = {"actor": 1.0, "car": 0.75, "motorcycle": 0.85, "house": 1.8, "tree": 2.0}.get(item.kind, item.scale[2] / 2)
    if item.kind == "mesh" and item.parts:
        heights = [vertex[2] for part in item.parts for vertex in part.vertices]
        z = (min(heights) + max(heights)) * item.scale[2] / 2
    return item.location[0], item.location[1], item.location[2] + z


def _position(scene: SceneSpec, item: SceneObject, frame: float) -> tuple[float, float, float]:
    """Mirror the authored source-frame track; a drawn ground route overrides only XY."""
    track = [(1, item.location), *[(key.frame, key.location) for key in item.keyframes]]
    if frame <= track[0][0]:
        position = list(track[0][1])
    elif frame >= track[-1][0]:
        position = list(track[-1][1])
    else:
        high = next(index for index in range(1, len(track)) if track[index][0] >= frame)
        low = high - 1
        start_frame, start = track[low]
        end_frame, end = track[high]
        amount = (frame - start_frame) / (end_frame - start_frame)
        if item.interpolation == "smooth":
            def smooth_axis(axis: int) -> float:
                slope = (end[axis] - start[axis]) / (end_frame - start_frame)
                def tangent(neighbor: float) -> float:
                    return 2 * slope * neighbor / (slope + neighbor) if slope * neighbor > 0 else 0
                before = track[low - 1] if low else None
                after = track[high + 1] if high + 1 < len(track) else None
                left = tangent((start[axis] - before[1][axis]) / (start_frame - before[0])) if before else slope
                right = tangent((after[1][axis] - end[axis]) / (after[0] - end_frame)) if after else slope
                t2, t3 = amount * amount, amount * amount * amount
                return ((2*t3 - 3*t2 + 1) * start[axis] + (t3 - 2*t2 + amount) * left * (end_frame - start_frame)
                        + (-2*t3 + 3*t2) * end[axis] + (t3 - t2) * right * (end_frame - start_frame))
            position = [smooth_axis(axis) for axis in range(3)]
        else:
            position = [start[axis] + (end[axis] - start[axis]) * amount for axis in range(3)]
    path = scene.ground_paths.get(object_path_key(item.id))
    if path:
        xy, _ = ground_position(path, frame)
        position[0], position[1] = xy
    return tuple(position)


def _center_at(scene: SceneSpec, item: SceneObject, frame: float) -> tuple[float, float, float]:
    position = _position(scene, item, frame)
    height = _center(item)[2] - item.location[2]
    return position[0], position[1], position[2] + height


def _camera(scene: SceneSpec) -> Camera | None:
    return next((camera for camera in scene.cameras if camera.id == scene.active_camera), None) if scene.active_camera else scene.camera


def _frames(count: int) -> list[int]:
    return sorted({frame for step in range(1, 6)
                   if (frame := round(1 + (count - 1) * step / 5)) > 1})


def plan_camera_move(
    scene: SceneSpec, request: str, subject_id: str | None = None, move: CameraMove = "auto",
    *, degrees: float = 90, distance: float = 3, height: float = 3,
) -> dict:
    """Propose one uninterrupted camera move; never changes subject geometry or authored routes."""
    camera = _camera(scene)
    camera_key = "camera:" + scene.active_camera if scene.active_camera else "camera"
    if camera is None or scene.animation.frames < 3:
        return {"status": "needs_camera", "message": "Defina a câmera e ao menos três quadros antes de dirigir o movimento."}
    if camera.keyframes or getattr(camera, "event_move", None) or camera_key in scene.ground_paths:
        return {"status": "needs_manual_edit", "message": "A câmera já tem um percurso autoral. Edite ou salve esse trajeto antes de substituí-lo."}
    if scene.choreography and any(track.target == camera_key for track in scene.choreography.tracks):
        return {"status": "needs_manual_edit", "message": "A coreografia já controla esta câmera. Ajuste os cues desse contrato para preservar a continuidade."}
    selected = _move(request) if move == "auto" else move
    if selected is None:
        return {"status": "needs_move", "message": "Indique órbita, aproximação, subida, descida ou acompanhamento da câmera."}
    if move == "auto" and selected == "orbit" and re.search(r"\b(volta completa|360 graus|360[°])\b", _plain(request)):
        degrees = 360
    by_id = {item.id: item for item in scene.objects}
    if subject_id is None:
        candidates = [item for item in scene.objects if item.kind not in {"ground", "water"}]
        if len(candidates) == 1:
            subject_id = candidates[0].id
    subject = by_id.get(subject_id)
    if subject is None:
        return {"status": "needs_subject", "message": "Informe subject_id de um elemento existente para orientar a câmera.",
                "subject_ids": sorted(by_id)[:40]}
    center = _center(subject)
    x, y, z = camera.location
    dx, dy = x - center[0], y - center[1]
    radius = math.hypot(dx, dy)
    if radius < 0.5 and selected in {"orbit", "dolly"}:
        return {"status": "needs_position", "message": "Afaste a câmera do centro do assunto antes desta manobra."}
    warnings = []
    keys = []
    if selected == "follow":
        subject_route = scene.ground_paths.get(object_path_key(subject.id))
        frames = sorted({*(key.frame for key in subject.keyframes),
                         *(key.frame for key in subject_route.keyframes)} if subject_route else
                        {key.frame for key in subject.keyframes})
        frames = [frame for frame in frames if frame > 1]
        if not frames:
            return {"status": "needs_subject_motion", "message": "O assunto ainda não tem deslocamento autoral para acompanhar."}
        for frame in frames:
            current = _center_at(scene, subject, frame)
            shift = tuple(current[index] - center[index] for index in range(3))
            keys.append(CameraKeyframe(frame=frame,
                location=tuple(camera.location[index] + shift[index] for index in range(3)),
                target=current))
    else:
        angle = math.atan2(dy, dx)
        final_radius = max(2.4, radius - distance)
        if selected == "dolly" and final_radius > radius - distance + 1e-9:
            warnings.append("A aproximação foi limitada para manter ao menos 2,4 m do centro do assunto.")
        for frame in _frames(scene.animation.frames):
            progress = (frame - 1) / (scene.animation.frames - 1)
            focus = _center_at(scene, subject, frame)
            lift = focus[2] - center[2]
            if selected == "orbit":
                theta = angle + math.radians(degrees) * progress
                location = (focus[0] + radius * math.cos(theta), focus[1] + radius * math.sin(theta), z + lift)
            elif selected == "dolly":
                r = radius + (final_radius - radius) * progress
                location = (focus[0] + r * math.cos(angle), focus[1] + r * math.sin(angle), z + lift)
            else:
                delta = height * progress * (1 if selected == "rise" else -1)
                location = (x + focus[0] - center[0], y + focus[1] - center[1], max(0.75, z + lift + delta))
            keys.append(CameraKeyframe(frame=frame, location=location, target=focus))
    proposal = camera.model_copy(deep=True)
    proposal.interpolation = "smooth"
    proposal.keyframes = keys
    return {"status": "ready", "move": selected, "subject_id": subject_id,
            "camera_id": scene.active_camera, "camera": proposal.model_dump(mode="json"),
            "continuity": {"camera": camera_key, "same_camera": True,
                           "objects_preserved": len(scene.objects), "lens_preserved_mm": camera.lens,
                           "authored_routes_preserved": True},
            "warnings": warnings,
            "review_note": "Percurso e mira são reproduzíveis; confira visualmente paredes, oclusões e o ritmo antes de exportar."}
