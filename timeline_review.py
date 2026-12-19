"""Bounded local review of the actual sealed movie, independent of the current edit."""
import base64
from hashlib import sha256
import io
from itertools import pairwise
import json
from typing import Annotated, Literal
import wave

from mcp.server.mcpserver.context import Context
from mcp.server.mcpserver.exceptions import ResourceError
from mcp.types import AudioContent, CallToolResult, ImageContent, TextContent, ToolAnnotations
from PIL import Image
from pydantic import Field, TypeAdapter

import cinematic_timeline as timeline
from scene_spec import Height, Slug, Width
import timeline_audio as sound


MOVIE_URI = "low-poly://timeline/{project}/{index_sha256}/scene.mp4"
RESOURCE_LIMIT = 16 * 1024 * 1024
DECODE_LIMIT = 128 * 1024 * 1024
SECONDS = 8
Samples = Annotated[int, Field(strict=True, ge=2, le=12)]


def _delivery(api, ctx, project, index_sha256):
    # Check the registry serving this request, even if a template was copied.
    if ((ctx.protocol_version is not None and ctx.headers is not None)
            or not api.take_plan.capabilities(ctx.mcp_server)["review_timeline"]):
        raise api.Refusal("Revisão da montagem indisponível nesta conexão. Requer cliente local.")
    with api.planning_reads():
        summary, index, folder = timeline._verified_delivery(api, project, index_sha256)
    try:
        # Bind the movie to the renderer's verified output, not just a filename.
        with (folder/"render.json").open("rb") as stream:
            report = stream.read(32 * 1024 * 1024)
        if sha256(report).hexdigest() != index["hashes"]["render.json"]:
            raise ValueError
        report = json.loads(report)
        movie = report["files"][-1]
        probe = movie["probe"]
        if (index["files"] != report["files"] or movie["video"] != "scene.mp4"
                or movie["sha256"] != summary["video_sha256"] or movie["frames"] != summary["frames"]
                or probe["width"] != TypeAdapter(Width).validate_python(summary["width"])
                or probe["height"] != TypeAdapter(Height).validate_python(summary["height"])
                or summary["fps"] > 60 or probe["avg_frame_rate"] != f'{summary["fps"]}/1'
                or ("audio_id" in summary) != ("audio_sha256" in report)):
            raise ValueError
        path = folder/"scene.mp4"
        if path.is_symlink() or path.resolve() != path:
            raise ValueError
        return summary, _shots(summary, index), path
    except (KeyError, IndexError, TypeError, ValueError, OSError, RuntimeError):
        raise api.Refusal("Relatório do filme ausente ou divergente.") from None


def _movie(api, path, summary, limit):
    # Hash the very bytes passed to the client or decoder. Never give FFmpeg
    # a path it could reopen after a replacement or resolve as another protocol.
    try:
        with path.open("rb") as stream:
            data = stream.read(limit + 1)
        if len(data) > limit:
            raise api.Refusal(f"Filme acima do limite de {limit // 2**20} MiB.")
        if data[4:8] != b"ftyp" or sha256(data).hexdigest() != summary["video_sha256"]:
            raise api.Refusal("Filme divergente.")
        return data
    except OSError:
        raise api.Refusal("Filme inacessível.") from None


def _shots(summary, index):
    """Keep only typed shot fields. Never copy scripts, prompts or arbitrary index data."""
    shots = []
    end = 0
    for number, (raw, source) in enumerate(zip(index["clips"], summary["shots"], strict=True), 1):
        clip = timeline.Clip.model_validate({k: raw[k] for k in timeline.Clip.model_fields})
        start = end + 1 - clip.transition_frames
        end = start + clip.last - clip.first
        if (start < 1 or end < start + clip.transition_frames
                or start != raw["start_frame"] or end != raw["end_frame"]
                or (shots and start <= shots[-1]["start_frame"] + shots[-1]["transition_frames"])
                or (clip.transition == "cut") != (clip.transition_frames == 0)):
            raise ValueError
        shots.append(dict(shot=number, start_frame=start, end_frame=end, transition=clip.transition,
                          transition_frames=clip.transition_frames,
                          **{k: source[k] for k in ("scene_id", "revision", "camera", "first", "last")}))
    if end != summary["frames"]:
        raise ValueError
    return shots


def _context(shots, first, last):
    """Include a neighbour on either side, never extra media."""
    inside = [i for i, shot in enumerate(shots) if shot["start_frame"] <= last and shot["end_frame"] >= first]
    return shots[max(0, inside[0]-1):inside[-1]+2]


def _samples(first, last, count, shots):
    # Keep both sides of a cut when possible, then fill the widest gaps.
    chosen = {first, last}
    for shot in shots[1:]:
        start = shot["start_frame"]
        for q in (start - 1, start, start + shot["transition_frames"] - 1, start + shot["transition_frames"]):
            if first <= q <= last and len(chosen) < count:
                chosen.add(q)
    while len(chosen) < min(count, last-first+1):
        a, b = max(pairwise(sorted(chosen)), key=lambda pair: pair[1]-pair[0])
        chosen.add((a+b)//2)
    return sorted(chosen)


def _decode(movie, *args):
    return sound._run("ffmpeg", "-nostdin", "-xerror", "-protocol_whitelist", "pipe",
                      "-f", "mov", "-i", "pipe:0", *args, "pipe:1", data=movie)


def _images(movie, summary, frames):
    width, height = summary["width"], summary["height"]
    scale = min(1, 640 / max(width, height))
    w, h = round(width*scale), round(height*scale)
    select = "+".join(f"eq(n\\,{q-1})" for q in frames)
    pixels = _decode(movie, "-map", "0:v:0", "-vf", f"select='{select}',scale={w}:{h}:flags=area",
                     "-fps_mode", "passthrough", "-frames:v", str(len(frames)), "-pix_fmt", "rgb24",
                     "-threads", "1", "-f", "rawvideo")
    size = w*h*3
    if len(pixels) != len(frames)*size:
        raise ValueError
    for offset in range(0, len(pixels), size):
        image = Image.frombytes("RGB", (w, h), pixels[offset:offset+size])
        buffer = io.BytesIO()
        image.save(buffer, format="JPEG", quality=85)
        yield ImageContent(data=base64.b64encode(buffer.getvalue()).decode(), mimeType="image/jpeg")


def _audio(movie, summary, start, stop):
    # Match the sealed AAC decode (including priming), then slice on the
    # project's absolute sample clock. Never substitute the original WAV.
    count = sound.position(summary["frames"]+1, summary["fps"])
    if count*4 > sound.LIMIT:
        raise ValueError
    # Convert complete AAC packets before trimming. Conversion of a short
    # last packet can round differently from the PCM16 sealed by sound.decoded.
    fmt = f"aformat=sample_fmts=s16:sample_rates={sound.RATE}:channel_layouts=stereo"
    pcm = _decode(movie, "-map", "0:a:0", "-af", f"{fmt},atrim=end_sample={count}", "-f", "s16le")
    if len(pcm) != 4*count or sha256(pcm).hexdigest() != summary["pcm_sha256"]:
        raise ValueError
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as stream:
        stream.setparams((2, 2, sound.RATE, 0, "NONE", ""))
        stream.writeframes(pcm[start*4:stop*4])
    return AudioContent(data=base64.b64encode(buffer.getvalue()).decode(), mimeType="audio/wav")


def register(mcp, api):
    @mcp.resource(MOVIE_URI, mime_type="video/mp4")
    def read_timeline_movie(ctx: Context, project: Slug, index_sha256: timeline.IndexHash) -> bytes:
        """Filme integral da montagem validada, até 16 MiB. Somente cliente local."""
        try:
            summary, _, path = _delivery(api, ctx, project, index_sha256)
            return _movie(api, path, summary, RESOURCE_LIMIT)
        except api.Refusal as exc:
            raise ResourceError(str(exc)) from None

    @mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
    def review_low_poly_timeline(ctx: Context, project: Slug, index_sha256: timeline.IndexHash,
                                 first: timeline.Frame, last: timeline.Frame,
                                 mode: Literal["av", "images", "text"] = "av", samples: Samples = 8) -> CallToolResult:
        """Reveja no cliente local um trecho do MP4 pelo recibo. first e last são quadros de saída
        inclusivos desde 1, até 8 s. Peça os dois lados do corte. av entrega JPEGs em ordem (até
        samples, 2–12, lado maior até 640 px) e WAV do trecho se houver áudio. images omite o som.
        text devolve só tempos e planos. Até 128 MiB de entrada para decodificar. Para movimento,
        use resources/read com movie_uri (MP4 integral até 16 MiB) se o cliente reproduzir vídeo.
        Quadros não demonstram fluidez. Declare o que conseguiu ver e ouvir."""
        summary, all_shots, path = _delivery(api, ctx, project, index_sha256)
        fps = summary["fps"]
        if first > last or last > summary["frames"] or last-first+1 > SECONDS*fps:
            raise api.Refusal(f"Escolha de Q1 a Q{summary['frames']} em ordem, até {SECONDS} s por trecho.")
        try:
            shots = _context(all_shots, first, last)
            frames = _samples(first, last, samples, shots) if mode != "text" else []
            start, stop = sound.position(first, fps), sound.position(last+1, fps)
            present = "audio_id" in summary
            audio = dict(present=present, included=present and mode == "av")
            if present:
                audio.update(sample_rate=sound.RATE, start_sample=start, end_sample_exclusive=stop)
            uri = MOVIE_URI.format(project=project, index_sha256=index_sha256)
            metadata = dict(project=project, index_sha256=index_sha256, version=summary["version"],
                            video_sha256=summary["video_sha256"], render_mode=summary["mode"],
                            frames=summary["frames"], fps=fps, first=first, last=last, mode=mode,
                            start_s=(first-1)/fps, end_s_exclusive=last/fps, shots=shots,
                            image_frames=frames, audio=audio,
                            movie_uri=uri if path.stat().st_size <= RESOURCE_LIMIT else None,
                            limits="Sem reprodução contínua neste retorno. Só avalie o que viu ou ouviu. "
                                   "O texto indica tempos e planos. Os JPEGs seguem image_frames e o WAV "
                                   "só acompanha av quando há trilha. Para movimento, use resources/read "
                                   "com movie_uri em cliente compatível (filme integral até 16 MiB). "
                                   "Se indisponível, deixe a avaliação pendente.")
            content = [TextContent(text=json.dumps(metadata, ensure_ascii=False))]
            if frames:
                movie = _movie(api, path, summary, DECODE_LIMIT)
                content.extend(_images(movie, summary, frames))
                if audio["included"]:
                    content.append(_audio(movie, summary, start, stop))
            return CallToolResult(content=content, structuredContent=metadata)
        except api.Refusal:
            raise
        except (OSError, ValueError, KeyError, IndexError, TypeError):
            raise api.Refusal("Trecho divergente ou falha ao decodificar o MP4. Confira a entrega e o FFmpeg.") from None
