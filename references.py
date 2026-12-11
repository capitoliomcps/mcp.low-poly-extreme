"""Armazenamento local de referências visuais recebidas pelo MCP."""

import base64
import binascii
import json
import re
import tempfile
from io import BytesIO
from pathlib import Path
from typing import Literal
from uuid import uuid4

from PIL import Image, UnidentifiedImageError


REFERENCE_MAX_BYTES = 5 * 1024 * 1024
REFERENCE_FORMATS = {"image/png": "PNG", "image/jpeg": "JPEG", "image/webp": "WEBP"}
MAX_BASE64_LENGTH = 4 * ((REFERENCE_MAX_BYTES + 2) // 3)
MAX_IMAGE_SIDE = 8_192
MAX_IMAGE_PIXELS = 24_000_000
MAX_METADATA_BYTES = 4_096
REFERENCE_ID = re.compile(r"[a-f0-9]{32}")
ReferenceKind = Literal["environment", "trajectory"]


def decode_image(mime_type: str, data_base64: str) -> tuple[bytes, int, int]:
    if mime_type not in REFERENCE_FORMATS:
        raise ValueError("Envie uma referência em PNG, JPEG ou WebP.")
    if len(data_base64) > MAX_BASE64_LENGTH:
        raise ValueError("A referência deve ter até 5 MiB.")
    try:
        image_data = base64.b64decode(data_base64, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ValueError("A referência precisa conter uma imagem codificada em base64.") from exc
    if len(image_data) > REFERENCE_MAX_BYTES:
        raise ValueError("A referência deve ter até 5 MiB.")

    try:
        with Image.open(BytesIO(image_data), formats=list(REFERENCE_FORMATS.values())) as image:
            if image.format != REFERENCE_FORMATS[mime_type]:
                raise ValueError("O formato da imagem difere do tipo informado.")
            width, height = image.size
            if max(width, height) > MAX_IMAGE_SIDE or width * height > MAX_IMAGE_PIXELS:
                raise ValueError("A resolução da referência deve ter até 8.192 pixels por lado e 24 megapixels.")
            image.verify()
        with Image.open(BytesIO(image_data), formats=[REFERENCE_FORMATS[mime_type]]) as image:
            image.load()
    except (Image.DecompressionBombError, Image.DecompressionBombWarning) as exc:
        raise ValueError("A resolução da referência ultrapassa o limite.") from exc
    except (UnidentifiedImageError, OSError, SyntaxError, EOFError) as exc:
        raise ValueError("O conteúdo da referência não é uma imagem válida.") from exc
    return image_data, width, height


def save_reference(folder: Path, name: str, mime_type: str, data_base64: str,
                   kind: ReferenceKind = "environment", notes: str = "", scene_id: str | None = None) -> dict:
    """Publica a imagem original e seus metadados em uma pasta imutável."""
    name = name.strip()
    if not 1 <= len(name) <= 255:
        raise ValueError("Informe um nome de referência de 1 a 255 caracteres.")
    mime_type = mime_type.strip().lower()
    image, width, height = decode_image(mime_type, data_base64)
    if folder.is_symlink():
        raise ValueError("A pasta de referências contém um vínculo simbólico.")
    folder.mkdir(parents=True, exist_ok=True)
    reference_id = uuid4().hex
    metadata = {"id": reference_id, "name": name, "mime_type": mime_type, "width": width, "height": height,
                "kind": kind, "notes": notes.strip(), "scene_id": scene_id}
    with tempfile.TemporaryDirectory(prefix=".saving-", dir=folder) as staging:
        stage = Path(staging)
        (stage / "image").write_bytes(image)
        (stage / "metadata.json").write_text(json.dumps(metadata, ensure_ascii=False), encoding="utf-8")
        stage.rename(folder / reference_id)
    return metadata


def read_local_file(path: Path, limit: int) -> bytes:
    if path.is_symlink() or not path.is_file():
        raise ValueError("Arquivo da referência indisponível.")
    with path.open("rb") as file:
        data = file.read(limit + 1)
    if len(data) > limit:
        raise ValueError("Arquivo da referência ultrapassa o limite.")
    return data


def reference_path(folder: Path, reference_id: str) -> Path:
    if not REFERENCE_ID.fullmatch(reference_id) or folder.is_symlink():
        raise ValueError("Referência visual inexistente.")
    path = folder / reference_id
    if path.is_symlink() or not path.is_dir():
        raise ValueError("Referência visual inexistente.")
    return path


def read_metadata(path: Path) -> dict:
    try:
        metadata = json.loads(read_local_file(path / "metadata.json", MAX_METADATA_BYTES))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ValueError("Metadados inválidos para a referência visual.") from exc
    if (
        not isinstance(metadata, dict) or metadata.get("id") != path.name
        or not isinstance(metadata.get("name"), str)
        or not isinstance(metadata.get("mime_type"), str)
        or metadata.get("mime_type") not in REFERENCE_FORMATS
    ):
        raise ValueError("Metadados inválidos para a referência visual.")
    metadata.setdefault("kind", "environment")
    metadata.setdefault("notes", "")
    metadata.setdefault("scene_id", None)
    return metadata


def list_references(folder: Path) -> list[dict]:
    """Lista as referências completas publicadas na pasta do projeto."""
    if folder.is_symlink() or not folder.is_dir():
        return []
    references = []
    for entry in sorted(folder.iterdir()):
        try:
            path = reference_path(folder, entry.name)
            image = path / "image"
            if image.is_symlink() or not image.is_file():
                continue
            references.append(read_metadata(path))
        except (OSError, ValueError):
            continue
    return references


def read_reference(folder: Path, reference_id: str) -> tuple[dict, bytes]:
    """Recupera os metadados e a imagem pelo ID interno do projeto."""
    path = reference_path(folder, reference_id)
    return read_metadata(path), read_local_file(path / "image", REFERENCE_MAX_BYTES)
