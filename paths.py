"""Bake a ground-plane stroke into a timed XY track without rewriting the original pose.

Linear strokes keep their original behaviour. Bézier strokes keep their anchors and handles (so the editor can reopen
them) and are timed by real arc length. The geometry mirrors web/ground-path.js, which drives the panel, the MP4 and
the contact check; tests compare both on shared fixtures.
"""

import math
from math import dist, hypot
from typing import Annotated

from pydantic import BaseModel, ConfigDict, Field

from scene_spec import (MIN_OFFSET_SPAN, Animation, GroundKeyframe, HeightOffset, LookPitch, LookYaw, GroundPath, GroundPosition, NodeMode, PathAim, PathInterpolation,
                        SceneSpec, object_path_key)


Stroke = Annotated[list[GroundPosition], Field(min_length=2, max_length=128)]
ScreenFrame = Annotated[int, Field(ge=1, le=1800, strict=True)]
STEPS = 32  # same as web/ground-path.js
NEWTON_STEPS = 2
GAUSS = ((-0.906179845938664, 0.2369268850561891), (-0.5384693101056831, 0.4786286704993665), (0.0, 0.5688888888888889),
         (0.5384693101056831, 0.4786286704993665), (0.906179845938664, 0.2369268850561891))


class PathNode(BaseModel):
    """Handles for one anchor of a Bézier stroke, in the same order as the points."""

    model_config = ConfigDict(extra="forbid")
    handle_in: GroundPosition | None = None
    handle_out: GroundPosition | None = None
    node_mode: NodeMode = "smooth"


Handles = Annotated[list[PathNode], Field(min_length=2, max_length=128)]


class PathLook(BaseModel):
    """Camera cue for one route anchor, in the same order as the points: local look (aim=path only) and height Y."""

    model_config = ConfigDict(extra="forbid")
    look_yaw: LookYaw = 0
    look_pitch: LookPitch = 0
    height_offset: HeightOffset = 0


Looks = Annotated[list[PathLook], Field(min_length=2, max_length=128)]


SOURCE_DECIMALS = 9  # a stored source frame is rounded so preview, export and a repeated edit agree to the bit


def source_frame(frame: float, animation: Animation) -> float:
    """Match the screen-to-source clock used in web/scene.js. A pause between two frames gives a fractional frame."""
    seconds = (frame - 1) / animation.fps
    elapsed = sum(
        max(0, min(seconds, window.end) - window.start) * (window.rate - 1)
        for window in animation.speed_windows
    )
    return max(1.0, frame + animation.fps * elapsed)


def source_frame_at(frame: float, animation: Animation) -> float:
    """Bit-for-bit mirror of sourceFrameAt in web/motion-offsets.js: start from the frame and add one window at a time,
    in that order, so the floating-point result is the same number the browser computes."""
    seconds = (frame - 1) / animation.fps
    source = frame
    for window in animation.speed_windows:
        source += animation.fps * max(0, min(seconds, window.end) - window.start) * (window.rate - 1)
    return max(1, source)


def round_half_up(value: float, decimals: int = SOURCE_DECIMALS) -> float:
    """Math.round(value * 10**decimals) / 10**decimals as JavaScript does it: halves go up, never to the even number."""
    scaled = value * 10.0 ** decimals
    floor = math.floor(scaled)
    return (floor + 1 if scaled - floor >= 0.5 else floor) / 10.0 ** decimals


def source_instant(frame: float, animation: Animation) -> float:
    """One screen frame (fractional when the director paused between two frames) as the source instant a pose event
    is saved at. Same arithmetic and rounding as sourceMoment in web/scene.js, so a draft and a saved revision agree."""
    if not 1 <= frame <= animation.frames:
        raise ValueError(f"Escolha um quadro de tela de 1 a {animation.frames} (recebi {frame:g}).")
    return float(round_half_up(source_frame_at(frame, animation)))


def source_interval(start_frame: float, end_frame: float, animation: Animation) -> tuple[float, float]:
    """Screen frames of a motion offset as an interval of source frames.

    A slow-motion window stretches the interval and a 0x window collapses it: the source clock does not advance while
    the world is frozen, so an interval that fits inside one freeze has no source time to ease an offset in and out.
    """
    if not 1 <= start_frame < end_frame <= animation.frames:
        raise ValueError(f"Escolha quadros de tela de 1 a {animation.frames}, com o fim depois do início "
                         f"(recebi {start_frame:g} e {end_frame:g}).")
    start = source_instant(start_frame, animation)
    end = source_instant(end_frame, animation)
    if not end - start > MIN_OFFSET_SPAN:
        raise ValueError(
            f"O trecho escolhido dura {end - start:.3g} quadros-fonte e o ajuste precisa de mais de {MIN_OFFSET_SPAN} "
            "para ser uma transição contínua. Em parada de 0× o tempo-fonte não anda: escolha um fim depois do congelamento.")
    return start, end


# ------------------------------------------------------------------ Bézier geometry (mirror of ground-path.js)

def _lerp(a: float, b: float, t: float) -> float:
    return a + (b - a) * t


def cubic(controls, t: float) -> tuple[float, float]:
    p0, p1, p2, p3 = controls
    u = 1 - t
    a, b, c, d = u * u * u, 3 * u * u * t, 3 * u * t * t, t * t * t
    return (a * p0[0] + b * p1[0] + c * p2[0] + d * p3[0], a * p0[1] + b * p1[1] + c * p2[1] + d * p3[1])


def segment_controls(keyframes, index: int):
    start, end = keyframes[index], keyframes[index + 1]
    p0, p3 = tuple(start.position), tuple(end.position)
    p1 = tuple(start.handle_out) if start.handle_out is not None else (_lerp(p0[0], p3[0], 1 / 3), _lerp(p0[1], p3[1], 1 / 3))
    p2 = tuple(end.handle_in) if end.handle_in is not None else (_lerp(p3[0], p0[0], 1 / 3), _lerp(p3[1], p0[1], 1 / 3))
    return p0, p1, p2, p3


def tangent(controls, t: float) -> tuple[float, float]:
    p0, p1, p2, p3 = controls
    u = 1 - t
    a, b, c = 3 * u * u, 6 * u * t, 3 * t * t
    return (a * (p1[0] - p0[0]) + b * (p2[0] - p1[0]) + c * (p3[0] - p2[0]),
            a * (p1[1] - p0[1]) + b * (p2[1] - p1[1]) + c * (p3[1] - p2[1]))


def _speed(controls, t: float) -> float:
    return hypot(*tangent(controls, t))


def arc_between(controls, a: float, b: float) -> float:
    middle, half = (a + b) / 2, (b - a) / 2
    return half * sum(weight * _speed(controls, middle + half * x) for x, weight in GAUSS)


def arc_table(controls, steps: int = STEPS) -> list[float]:
    lengths = [0.0]
    for k in range(steps):
        lengths.append(lengths[-1] + arc_between(controls, k / steps, (k + 1) / steps))
    return lengths


def parameter_at(controls, lengths: list[float], travelled: float) -> float:
    total = lengths[-1]
    if not total > 0 or travelled <= 0:
        return 0.0
    if travelled >= total:
        return 1.0
    low, high = 0, len(lengths) - 1
    while high - low > 1:
        middle = (low + high) >> 1
        if lengths[middle] > travelled:
            high = middle
        else:
            low = middle
    steps = len(lengths) - 1
    a, b = low / steps, high / steps
    target = travelled - lengths[low]
    span = lengths[high] - lengths[low]
    t = a + (b - a) * (target / span if span > 0 else 0.0)
    for _ in range(NEWTON_STEPS):
        rate = _speed(controls, t)
        if not rate > 1e-12:
            break
        t = min(b, max(a, t - (arc_between(controls, a, t) - target) / rate))
    return t


def auto_handles(points) -> list[PathNode]:
    """Smooth, loop-free handles: see autoHandles in web/ground-path.js."""
    nodes = []
    for index, point in enumerate(points):
        previous = points[index - 1] if index > 0 else None
        following = points[index + 1] if index + 1 < len(points) else None
        node = PathNode()
        if previous is not None and following is not None:
            incoming = (point[0] - previous[0], point[1] - previous[1])
            outgoing = (following[0] - point[0], following[1] - point[1])
            back, ahead = hypot(*incoming), hypot(*outgoing)
            if back < 1e-9 or ahead < 1e-9:
                node.node_mode = "corner"
                if back >= 1e-9:
                    node.handle_in = (point[0] - incoming[0] / 3, point[1] - incoming[1] / 3)
                if ahead >= 1e-9:
                    node.handle_out = (point[0] + outgoing[0] / 3, point[1] + outgoing[1] / 3)
                nodes.append(node)
                continue
            in_unit = (incoming[0] / back, incoming[1] / back)
            out_unit = (outgoing[0] / ahead, outgoing[1] / ahead)
            # A U-turn has no stable smooth tangent. Keeping both controls inside their adjacent chords prevents the
            # automatic curve from inventing a loop; the director can smooth the corner manually if desired.
            if in_unit[0] * out_unit[0] + in_unit[1] * out_unit[1] < -0.5:
                node.node_mode = "corner"
                node.handle_in = (point[0] - in_unit[0] * back / 3, point[1] - in_unit[1] * back / 3)
                node.handle_out = (point[0] + out_unit[0] * ahead / 3, point[1] + out_unit[1] * ahead / 3)
            else:
                dx, dy = in_unit[0] + out_unit[0], in_unit[1] + out_unit[1]
                size = hypot(dx, dy)
                if size < 1e-9:
                    dx, dy, size = out_unit[0], out_unit[1], 1.0
                ux, uy = dx / size, dy / size
                node.handle_in = (point[0] - ux * back / 3, point[1] - uy * back / 3)
                node.handle_out = (point[0] + ux * ahead / 3, point[1] + uy * ahead / 3)
        elif following is not None:
            node.handle_out = (_lerp(point[0], following[0], 1 / 3), _lerp(point[1], following[1], 1 / 3))
        elif previous is not None:
            node.handle_in = (_lerp(point[0], previous[0], 1 / 3), _lerp(point[1], previous[1], 1 / 3))
        nodes.append(node)
    return nodes


def segment_lengths(path: GroundPath) -> list[float]:
    keys = path.keyframes
    if path.interpolation != "bezier":
        return [dist(keys[i].position, keys[i + 1].position) for i in range(len(keys) - 1)]
    return [arc_table(segment_controls(keys, i))[-1] for i in range(len(keys) - 1)]


def ground_position(path: GroundPath, frame: float) -> tuple[tuple[float, float], float]:
    """Position and arc distance at a source frame; outside the range, the first or last anchor."""
    keys = path.keyframes
    lengths = segment_lengths(path)
    if frame <= keys[0].frame:
        return tuple(keys[0].position), 0.0
    if frame >= keys[-1].frame:
        return tuple(keys[-1].position), sum(lengths)
    index = next(i for i in range(len(keys) - 1) if keys[i + 1].frame >= frame)
    amount = (frame - keys[index].frame) / (keys[index + 1].frame - keys[index].frame)
    before = sum(lengths[:index])
    along = amount * lengths[index]
    if path.interpolation != "bezier":
        a, b = keys[index].position, keys[index + 1].position
        return (_lerp(a[0], b[0], amount), _lerp(a[1], b[1], amount)), before + along
    controls = segment_controls(keys, index)
    return cubic(controls, parameter_at(controls, arc_table(controls), along)), before + along


# ------------------------------------------------------------------------------------------ stroke → path

def cut_actor(scene: SceneSpec, key: str) -> str | None:
    if scene.direction and scene.direction.continuation:
        return next((w.actor for w in scene.direction.performances if object_path_key(w.actor) == key), None)
    return None


def cut_edit_range(scene: SceneSpec, actor: str, start: int, end: int, *, local: bool) -> tuple[float, float]:
    """Screen interval -> original actor frames for paths, original global seconds for rhythm."""
    from choreography import directed_clock
    cut = scene.direction.continuation
    edit = cut.animation.editorial_reverse if cut.timeline == "video" else None
    if cut.mode == "pose":
        raise ValueError("O recorte mantém uma pose fixa. Edite a atuação na cena de origem.")
    if edit and cut.frame <= edit.end_frame and cut.at(cut.frames) >= edit.start_frame:
        raise ValueError("O recorte contém um reverso. Edite a atuação na origem ou recorte na ordem da cena.")
    channel = "localFrame" if local else "sourceFrame"
    a, b = (directed_clock(scene, q, actor)[channel] for q in (start, end))
    if b - a < 1e-8:
        raise ValueError("O relógio da atuação está parado neste trecho do recorte. Escolha outro intervalo.")
    if local:
        if b > 7200:
            raise ValueError("A rota ultrapassa o limite de 7200 quadros da atuação. Escolha outro recorte.")
        return a, b
    return (a - 1) / cut.animation.fps, (b - 1) / cut.animation.fps


def draw_ground_path(
    scene: SceneSpec, target: str, points: Stroke, start_frame: int = 1, end_frame: int | None = None,
    interpolation: PathInterpolation = "linear", handles: list[PathNode] | None = None,
    aim: PathAim = "keep", aim_yaw: float = 0, aim_pitch: float = 0, looks: list[PathLook] | None = None,
) -> tuple[str, GroundPath]:
    if target.startswith("object:"):
        target = object_path_key(target.removeprefix("object:"))
    if target.startswith("camera:"):
        camera_id = target.removeprefix("camera:")
        camera = next((c for c in scene.cameras if c.id == camera_id), None)
        if camera is None:
            raise ValueError("A câmera do percurso não existe nesta revisão.")
        if camera.event_move:
            raise ValueError(f"Controle concorrente da câmera {camera_id}. Preserve o movimento do evento {camera.event_move.event}.")
    elif target != "camera" and not any(object_path_key(obj.id) == target for obj in scene.objects):
        raise ValueError("O objeto do percurso não existe nesta revisão.")
    if aim != "keep" and not (target == "camera" or target.startswith("camera:")):
        raise ValueError("Olhar para o trajeto vale só para câmeras.")
    if interpolation == "linear" and handles:
        raise ValueError("Alças só valem com interpolation=bezier.")
    if handles is not None and len(handles) != len(points):
        raise ValueError("Envie uma entrada de alças para cada ponto, na mesma ordem.")
    if looks is not None and len(looks) != len(points):
        raise ValueError("Envie uma direção de câmera para cada ponto, na mesma ordem.")
    if looks is not None and not (target == "camera" or target.startswith("camera:")):
        raise ValueError("Pontos de câmera (direção e altura Y) valem só para câmeras.")
    if looks is not None and aim != "path" and any(look.look_yaw or look.look_pitch for look in looks):
        raise ValueError("Giro e inclinação por ponto exigem aim=path. A altura Y por ponto vale também com aim=keep.")

    end_frame = scene.animation.frames if end_frame is None else end_frame
    if not 1 <= start_frame < end_frame <= scene.animation.frames:
        raise ValueError("O percurso precisa de dois ou mais quadros dentro da duração da cena.")
    if actor := cut_actor(scene, target):
        first, last = cut_edit_range(scene, actor, start_frame, end_frame, local=True)
    else:
        first = source_frame(start_frame, scene.animation)
        last = source_frame(end_frame, scene.animation)
    if last - first < 1e-8:
        raise ValueError("O relógio da animação está parado nesse intervalo. Escolha um trecho com movimento.")

    # Repeated anchors are dropped together with their handles.
    anchors, nodes, directed = [], [], []
    for index, point in enumerate(points):
        if anchors and dist(anchors[-1], point) < 1e-7:
            continue
        anchors.append(point)
        nodes.append(handles[index] if handles is not None else None)
        directed.append(looks[index] if looks is not None else None)
    if len(anchors) < 2:
        raise ValueError("Desenhe ao menos dois pontos diferentes no chão.")
    if interpolation == "bezier" and handles is None:
        nodes = auto_handles(anchors)

    keys = [GroundKeyframe(frame=1, position=point) for point in anchors]
    if interpolation == "bezier":
        for index, (key, node) in enumerate(zip(keys, nodes)):
            key.node_mode = node.node_mode
            key.handle_in = node.handle_in if index > 0 else None
            key.handle_out = node.handle_out if index + 1 < len(keys) else None
    for key, look in zip(keys, directed):
        if look is not None:
            key.look_yaw = look.look_yaw
            key.look_pitch = look.look_pitch
            key.height_offset = look.height_offset
    draft = GroundPath.model_construct(interpolation=interpolation, keyframes=keys)
    lengths = segment_lengths(draft)
    length = sum(lengths)
    if length == 0:
        raise ValueError("Desenhe ao menos dois pontos diferentes no chão.")
    travelled = 0.0
    for index, key in enumerate(keys):
        key.frame = first + travelled / length * (last - first)
        if index < len(lengths):
            travelled += lengths[index]
    keys[-1].frame = last
    return target, GroundPath(interpolation=interpolation, keyframes=keys, aim=aim, aim_yaw=aim_yaw, aim_pitch=aim_pitch)
