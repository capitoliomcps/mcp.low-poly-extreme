"""Immutable project WAV and the single global audio clock of a saved edit."""
import base64
from hashlib import sha256
import json
import os
from pathlib import Path
import subprocess
import tempfile
from typing import Annotated
import struct

from pydantic import Field

import scene_catalog


AudioId = Annotated[str, Field(pattern=r"^[a-f0-9]{64}$")]
LIMIT = 16 * 1024 * 1024
RATE = 48000


def position(frame, fps):
    """Sample at the start of a 1-based display frame, without cumulative rounding."""
    return (frame - 1) * RATE // fps


def check_duration(audio, frames, fps):
    if audio is not None and frames and audio["samples"] < position(frames+1, fps):
        raise ValueError("Áudio mais curto que a montagem. Confira a faixa ou os cortes.")


def inspect_wav(api, data, identity):
    if len(data) > LIMIT or sha256(data).hexdigest() != identity:
        raise api.Refusal("Tamanho ou hash do áudio divergente.")
    # A single unambiguous PCM payload. Ignore ancillary RIFF chunks such
    # as LIST, but never let the monitor and encoder select different tracks.
    try:
        if data[:12] != struct.pack("<4sI4s", b"RIFF", len(data)-8, b"WAVE"):
            raise ValueError
        offset, fmt, pcm = 12, False, None
        while offset < len(data):
            label, size = struct.unpack_from("<4sI", data, offset)
            offset += 8
            end = offset + size
            if end > len(data):
                raise ValueError
            if label == b"fmt ":
                if (fmt or size < 16 or struct.unpack_from("<HHIIHH", data, offset)
                        != (1, 2, RATE, 4*RATE, 4, 16)):
                    raise ValueError
                fmt = True
            elif label == b"data":
                if not fmt or pcm is not None or not size or size % 4:
                    raise ValueError
                pcm = data[offset:end]
            offset = end + (size % 2)
        if pcm is None or offset != len(data):
            raise ValueError
    except (ValueError, struct.error) as exc:
        raise api.Refusal("Use um WAV íntegro, PCM 16 bits estéreo a 48 kHz.") from exc
    samples = len(pcm)//4
    return dict(id=identity, sha256=identity, channels=2, sample_rate=RATE,
                samples=samples, origin_sample=0), pcm


def capture(api, project, identity, expected=None):
    # Even persisted manifests are untrusted. Never derive a path from a script.
    if not isinstance(identity, str) or len(identity) != 64 or any(c not in "0123456789abcdef" for c in identity):
        raise api.Refusal("ID de áudio inválido.")
    try:
        path = api.workspace_path(project, ".timeline-audio", identity+".wav")
        if not path.is_file():
            raise FileNotFoundError
        with path.open("rb") as stream:
            data = stream.read(LIMIT + 1)
    except (OSError, ValueError, RuntimeError) as exc:
        raise api.Refusal("Áudio ausente ou inacessível neste projeto. Restaure o WAV original.") from exc
    manifest, pcm = inspect_wav(api, data, identity)
    if expected is not None and json.dumps(expected, sort_keys=True) != json.dumps(manifest, sort_keys=True):
        raise api.Refusal("Manifesto de áudio divergente. Restaure a versão da montagem.")
    return manifest, data, pcm


def ingest(api, project, encoded, identity):
    if len(encoded) > 4*((LIMIT + 2)//3):
        raise api.Refusal("WAV acima de 16 MiB.")
    try:
        data = base64.b64decode(encoded, validate=True)
    except ValueError as exc:
        raise api.Refusal("Base64 de áudio inválido.") from exc
    manifest, _ = inspect_wav(api, data, identity)
    folder = api.workspace_path(project)
    if not folder.is_dir():
        raise api.Refusal("Abra um projeto antes de importar áudio.")
    with scene_catalog._locked(folder):
        store = api.workspace_path(project, ".timeline-audio")
        store.mkdir(exist_ok=True)
        with tempfile.TemporaryDirectory(dir=store) as tmp:
            draft = Path(tmp)/"audio.wav"
            draft.write_bytes(data)
            try:
                os.link(draft, store/(identity+".wav"))
            except FileExistsError:
                capture(api, project, identity, manifest)
    return manifest


def _run(tool, *args, data=None):
    try:
        return subprocess.run([os.environ.get("LOW_POLY_"+tool.upper()) or tool, "-v", "error", *args],
                              input=data, capture_output=True, timeout=90, check=True).stdout
    except (OSError, subprocess.SubprocessError) as exc:
        raise ValueError(f"Falha na trilha de áudio com {tool}.") from exc


def verify_silent(path):
    """The renderer's report and image references cannot establish absence of sound."""
    info = json.loads(_run("ffprobe", "-show_entries", "stream=codec_type", "-of", "json", path))
    if info["streams"] != [{"codec_type": "video"}]:
        raise ValueError(f"Esperado somente vídeo, sem áudio, em {path.name}.")


def decoded(path, count):
    # FFmpeg applies the MP4 edit list (AAC priming). Discard only final packet padding.
    info = json.loads(_run("ffprobe", "-select_streams", "a", "-show_entries",
                          "stream=codec_name,sample_rate,channels,start_pts,time_base,duration_ts:packet=pts,duration",
                          "-of", "json", path))
    if info["streams"] != [dict(codec_name="aac", sample_rate=str(RATE), channels=2, start_pts=0,
                                time_base="1/48000", duration_ts=count)]:
        raise ValueError("Duração ou formato da trilha de áudio divergente.")
    # A raw decode alone does not detect a gap in the packet timestamps.
    cursor = info["packets"][0]["pts"] if info.get("packets") else None
    if cursor not in (-1024, 0):
        raise ValueError("Origem de áudio divergente.")
    for packet in info["packets"]:
        if packet["pts"] != cursor or packet["duration"] != min(1024, count-cursor):
            raise ValueError("Relógio de áudio descontínuo.")
        cursor += packet["duration"]
    if cursor != count:
        raise ValueError("Fim da faixa de áudio divergente.")
    raw = _run("ffmpeg", "-nostdin", "-xerror", "-i", path, "-map", "0:a:0", "-f", "s16le", "-")
    if not count*4 <= len(raw) < (count+1024)*4:
        raise ValueError("Quantidade de amostras de áudio divergente.")
    return dict(codec="aac", samples=count, pcm_s16le_sha256=sha256(raw[:count*4]).hexdigest())


def encode(stage, edit, pcm):
    """Encode once from captured samples. Keep the reference digest outside the renderer."""
    count = position(edit["frames"]+1, edit["fps"])
    path = stage/"audio.m4a"
    _run("ffmpeg", "-nostdin", "-xerror", "-f", "s16le", "-ar", str(RATE), "-ac", "2",
         "-i", "pipe:0", "-c:a", "aac", "-b:a", "256k", "-movie_timescale", str(RATE),
         path, data=pcm[:count*4])
    return dict(input=str(path), sha256=sha256(path.read_bytes()).hexdigest()), decoded(path, count)
