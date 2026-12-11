"""Small, repeatable scene compositions that do not depend on the MCP host model."""

import hashlib
import json
import math
import re
import unicodedata
from pathlib import Path
from typing import Literal

from PIL import Image
from pydantic import Field

from direction import DirectionBrief, RecordedDirection, RequestText
from scene_spec import Camera, MeshPart, SceneData, SceneObject, SceneSpec, Slug
from architecture import architecture_review
from asset_rules import asset_warnings


Setting = Literal["auto", "urban_street", "coastal_village", "homestead", "studio"]


class SceneSubject(SceneData):
    """A short subject cue; the director supplies the surroundings and camera."""

    id: Slug
    kind: Literal["actor", "car", "motorcycle", "house", "tree", "rock", "scaffolding", "cube", "sphere", "cylinder", "cone"]
    location: tuple[float, float, float] | None = None
    scale: tuple[float, float, float] | None = None
    color: str | None = Field(None, pattern=r"^#[0-9a-fA-F]{6}$")


def plain(value: str) -> str:
    return "".join(ch for ch in unicodedata.normalize("NFKD", value.casefold()) if not unicodedata.combining(ch))


def scene_name(request: str) -> str:
    words = re.findall(r"[a-z0-9]+", plain(request))[:5]
    name = "-".join(words)[:48].rstrip("-")
    return name or "cena-dirigida"


def setting_for(request: str) -> Setting | None:
    text = plain(request)
    if re.search(r"\b(rua|avenida|cidade|urbano|predios|arranha.ceu|city|street|manhattan|manhattanhenge)\b", text):
        return "urban_street"
    if re.search(r"\b(praia|litoral|costa|mar|ilha|porto|coastal|seaside)\b", text):
        return "coastal_village"
    if re.search(r"\b(sitio|fazenda|chacara|cercado|caatinga|sertao|terreiro|farm|homestead)\b", text):
        return "homestead"
    if re.search(r"\b(interior|dentro|quarto|sala|kitchen|room)\b", text):
        return "studio"
    if re.search(r"\b(estudio|studio|produto|objeto|fundo neutro|palco)\b", text):
        return "studio"
    return None


def requested(request: str, nouns: str) -> bool:
    """Only include optional motifs when the user asks for them now."""
    text = plain(request)
    for match in re.finditer(rf"\b(?:{nouns})\b", text):
        before = text[max(0, match.start() - 35):match.start()]
        after = text[match.end():match.end() + 28]
        if re.search(r"\b(sem|nenhum|nenhuma|nao|excluir|retirar|remover)\s+(?:\w+\s+){0,2}$", before):
            continue
        if re.search(r"\b(depois|posteriormente|mais tarde|futuramente)\b", after):
            continue
        if re.search(r"\b(depois|posteriormente|mais tarde|futuramente)\b", before[-22:]):
            continue
        return True
    return False


def cue(request: str, requirements: str, nouns: str) -> bool:
    """The latest utterance wins; recorded requirements fill only absent motifs."""
    if re.search(rf"\b(?:{nouns})\b", plain(request)):
        return requested(request, nouns)
    return requested(requirements, nouns)


def _urban(request: str, requirements: str) -> list[SceneObject]:
    objects = []
    if cue(request, requirements, r"multidao|plateia|pessoas|pedestres|personagens|crowd|people"):
        many = bool(re.search(r"\b(multidao|plateia|crowd|muitas|muitos)\b", plain(request + " " + requirements)))
        colors = ("#d96b45", "#e7a638", "#357c91", "#4a9777", "#8957a1")
        for side in (-1, 1):
            for index in range(20 if many else 6):
                x = -37 + index * (2.3 if many else 5.8) + (0.42 if side > 0 else 0)
                y = side * (5.25 + (index % 3) * 0.36)
                objects.append(SceneObject(id=f"pedestre-{'e' if side < 0 else 'd'}-{index + 1:02}",
                                           kind="actor", location=(x, y, 0.16),
                                           rotation_z=175 if side < 0 else -7, color=colors[(index + (side > 0)) % 5]))
    if cue(request, requirements, r"carro|carros|automovel|veiculo|veiculos|taxi|cars"):
        objects.extend([
            SceneObject(id="carro-perto", kind="car", variant="taxi", location=(-22, -1.8, 0)),
            SceneObject(id="carro-longe", kind="car", variant="sedan", location=(24, 1.9, 0), color="#73808b"),
        ])
    return objects


def _manhattanhenge() -> list[SceneObject]:
    """A recognizable skyline and low sun, composed from editable scene objects."""
    tower = [
        SceneObject(id="empire-base", kind="cube", location=(65, -3.3, 0), scale=(7.0, 8.1, 23), color="#867469"),
        SceneObject(id="empire-recuo", kind="cube", location=(65, -3.3, 23), scale=(5.7, 6.6, 3.2), color="#988478"),
        SceneObject(id="empire-coroa", kind="cube", location=(65, -3.3, 26.2), scale=(4.4, 5.0, 3.0), color="#a08a7d"),
        SceneObject(id="empire-topo", kind="cube", location=(65, -3.3, 29.2), scale=(2.9, 3.4, 2.5), color="#ab978a"),
        SceneObject(id="empire-antena", kind="cylinder", location=(65, -3.3, 31.7), scale=(0.35, 0.35, 5.0), color="#c2ab96"),
    ]
    vertices = []
    dark_faces = []
    lit_faces = []
    for row, z in enumerate((4.2, 7.2, 10.2, 13.2, 16.2, 19.2)):
        for column in range(6):
            y = -3.08 + column * 1.22
            start = len(vertices)
            vertices.extend([(-3.53, y - 0.27, z - 0.62), (-3.53, y + 0.27, z - 0.62),
                             (-3.53, y + 0.27, z + 0.62), (-3.53, y - 0.27, z + 0.62)])
            (lit_faces if (row * 7 + column) % 5 == 0 else dark_faces).append([start, start + 1, start + 2, start + 3])
    tower.append(SceneObject(id="empire-janelas", kind="mesh", location=(65, -3.3, 0), parts=[
        MeshPart(vertices=vertices, faces=dark_faces, color="#554b45"),
        MeshPart(vertices=vertices, faces=lit_faces, color="#d7a76b", emissive="#c78a49", emissive_strength=0.45),
    ]))
    radius = 4.1
    disc = [(0, 0, 4.5)] + [(0, radius * math.cos(2 * math.pi * i / 40),
                              4.5 + radius * math.sin(2 * math.pi * i / 40)) for i in range(40)]
    faces = [[0, i + 1, (i + 1) % 40 + 1] for i in range(40)]
    tower.append(SceneObject(id="sol-no-eixo", kind="mesh", location=(92, 5.2, 0), parts=[
        MeshPart(vertices=disc, faces=faces, color="#f6d196", emissive="#ffc267", emissive_strength=1.6),
    ]))
    return tower


def _homestead(request: str, requirements: str) -> tuple[list[SceneObject], dict]:
    folder = Path(__file__).resolve().parent / "templates"
    environment = json.loads((folder / "caatinga-environment.json").read_text(encoding="utf-8"))
    objects = [SceneObject.model_validate(item) for item in environment["objects"]]
    if re.search(r"\b(cenario|ambiente|terreiro)\s+(?:em\s+)?clay\b", plain(request)):
        for item in objects:
            item.appearance = "clay"
    if cue(request, requirements, r"galinha|galinhas|chicken|hens"):
        flock = json.loads((folder / "caatinga-chickens.json").read_text(encoding="utf-8"))
        chickens = [SceneObject.model_validate(item) for item in flock["objects"]]
        if re.search(r"\bgalinhas?\s+(?:em\s+)?color\b|\bcolor\s+s[oó]\s+nas\s+galinhas\b", plain(request)):
            for chicken in chickens:
                chicken.appearance = "color"
        objects.extend(chickens)
    return objects, environment["palette"]


def _subject_objects(subjects: list[SceneSubject]) -> list[SceneObject]:
    return [SceneObject(id=subject.id, kind=subject.kind,
                        location=subject.location or (0, 0, 0), scale=subject.scale or (1, 1, 1),
                        color=subject.color) for subject in subjects]


def compose(request: RequestText, name: Slug | None = None, setting: Setting = "auto",
            subjects: list[SceneSubject] | None = None, width: int = 1280, height: int = 720,
            brief: DirectionBrief | None = None) -> SceneSpec | None:
    requirements = " ".join(brief.requirements) if brief else ""
    context = " ".join(part for part in ((brief.intent if brief else None), (brief.staging if brief else None)) if part)
    semantic = request + " " + context
    selected = setting_for(semantic) if setting == "auto" else setting
    if selected is None or (selected == "studio" and not subjects):
        return None
    seed = int.from_bytes(hashlib.sha256(request.encode("utf-8")).digest()[:4], "big")
    palette = None
    if selected == "urban_street":
        objects = _urban(request, requirements)
        camera = Camera(location=(-42, 0, 2.25), target=(20, 0, 2.1), lens=34)
        preset = "urban_street"
        lighting = "golden_hour" if requested(semantic, r"sol|poente|entardecer|dourad[oa]|sunset") else "cinematic"
        if "manhattanhenge" in plain(semantic):
            objects.extend(_manhattanhenge())
            camera = Camera(location=(-42, 0, 1.75), target=(65, 0, 7.5), lens=30)
    elif selected == "coastal_village":
        objects = []
        camera = Camera(location=(14, -17, 13), target=(0, 0, 0.7), lens=39)
        preset, lighting = "coastal_village", "golden_hour"
    elif selected == "homestead":
        objects, palette = _homestead(request, requirements)
        camera = Camera(location=(17.8, -26.6, 23), target=(-1.2, 0.9, 0.7), lens=42)
        preset, lighting = "studio", "cinematic"
    else:
        objects = []
        camera = Camera(location=(7, -10, 5.2), target=(0, 0, 0.8), lens=42)
        preset, lighting = "studio", "cinematic"
    objects.extend(_subject_objects(subjects or []))
    mode = "clay" if cue(request, requirements, r"clay|argila") else "color"
    future = mode if re.search(r"\b(tudo|todos|todas|everything|all)\s+(?:em\s+)?(?:clay|color)\b", plain(request)) else "ask"
    return SceneSpec(name=name or scene_name(request), seed=seed, preset=preset,
                     width=width, height=height, lighting=lighting, appearance=mode,
                     insertion_appearance=future, camera=camera, objects=objects,
                     **({"palette": palette} if palette else {}),
                     sky_color="#c8aaa0" if selected == "urban_street" and "manhattanhenge" in plain(semantic) else None,
                     fog_density=0.006 if selected == "urban_street" and "manhattanhenge" in plain(semantic) else None)


def recorded_request(request: RequestText, spec: SceneSpec) -> RecordedDirection:
    return RecordedDirection(request=request, brief=DirectionBrief(
        action="create", intent=request[:1200],
        staging=f"Composição {spec.preset} com {len(spec.objects)} objetos dirigidos e câmera definida.",
        form="Geometria facetada, proporções legíveis e detalhes gerados pelo motor da cena.",
        cinematography=f"Câmera a {spec.camera.location}, lente {spec.camera.lens} mm, luz {spec.lighting}.",
        check="Conferir o assunto, o enquadramento, as exclusões pedidas e a leitura da prévia.",
    ))


def visual_review(spec: SceneSpec, request: str | None = None, preview: Path | None = None,
                  inspection: dict | None = None) -> dict:
    """Objective checks only; a photograph's semantic fidelity still needs visual inspection."""
    text = plain(request or "")
    warnings = asset_warnings(spec)
    kinds = [item.kind for item in spec.objects]
    if spec.preset == "studio" and not kinds and not re.search(r"\b(vazi[ao]|limp[ao]|empty|blank)\b", text):
        warnings.append("A cena não contém assunto modelado.")
    if (spec.preset == "studio" and len(spec.objects) == 1
            and spec.objects[0].kind in {"cube", "sphere", "cylinder", "cone", "pillar", "ground", "water", "rock"}
            and not re.search(r"\b(minimal|abstrat|abstract)\w*", text)):
        warnings.append("O assunto usa apenas uma forma básica; modele a silhueta característica antes de concluir.")
    for noun, forbidden in (("pessoas", {"actor"}), ("carros", {"car", "bus", "truck", "motorcycle", "library_vehicle"})):
        marker = r"pessoa|pessoas|pedestre|pedestres|personagem|personagens|person|people" if noun == "pessoas" else r"carro|carros|veiculo|veiculos|car|cars"
        if re.search(rf"\b(?:sem|nenhum|nenhuma)\s+(?:\w+\s+)?(?:{marker})\b", text) and any(kind in forbidden for kind in kinds):
            warnings.append(f"A cena contém {noun} apesar do pedido para excluí-los.")
    if spec.camera is None and spec.preset == "studio" and not kinds:
        warnings.append("A cena não define um enquadramento para o assunto.")
    if not re.search(r"\b(flutu|suspens|voan|flying|floating)\w*", text):
        for item in spec.objects:
            if item.kind not in {"cube", "cylinder"} or item.scale[2] < 3 or item.location[2] < 0.5:
                continue
            supported = any(
                other.id != item.id and other.kind in {"cube", "cylinder"}
                and other.location[2] < item.location[2]
                and abs(other.location[2] + other.scale[2] - item.location[2]) < 0.55
                and abs(other.location[0] - item.location[0]) < (other.scale[0] + item.scale[0]) / 2
                and abs(other.location[1] - item.location[1]) < (other.scale[1] + item.scale[1]) / 2
                for other in spec.objects
            )
            if not supported:
                warnings.append(f"{item.id} pode estar suspenso sem apoio; confira sua altura.")
    metrics = None
    if preview and preview.is_file():
        with Image.open(preview) as picture:
            pixels = picture.convert("RGB").resize((128, 72)).quantize(colors=32)
            metrics = {"entropy_bits": round(pixels.entropy(), 2), "colors": len(pixels.getcolors() or [])}
        if metrics["entropy_bits"] < 1.0:
            warnings.append("A prévia tem variação visual muito baixa; confira câmera e geometria.")
    if inspection and spec.objects and inspection.get("visible_count") == 0:
        warnings.append("Nenhum objeto dirigido aparece no primeiro quadro da câmera ativa.")
    visibility = None
    if inspection:
        hidden = [entry["id"] for entry in inspection.get("objects", []) if not entry.get("visible")]
        visibility = {"frame": inspection.get("frame", 1), "visible_count": inspection.get("visible_count", 0),
                      "total": len(inspection.get("objects", [])), "hidden_ids": hidden[:8],
                      "more_hidden": max(0, len(hidden) - 8)}
    return {"status": "review" if warnings else "ready", "checks": {
        "subject_objects": len(kinds), "preset": spec.preset, "camera_defined": spec.camera is not None,
        "actors": kinds.count("actor"), "vehicles": sum(kind in {"car", "bus", "truck", "motorcycle", "library_vehicle"} for kind in kinds),
    }, "preview_metrics": metrics, "visibility": visibility, "warnings": warnings,
            "architecture": architecture_review(spec),
            "scope": "Confere estrutura, exclusões explícitas e legibilidade básica da prévia; referências visuais exigem inspeção humana ou do agente."}
