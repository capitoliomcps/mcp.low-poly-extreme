"""Project edit list. All trim points use displayed video frames, inclusive."""
import asyncio
import json
import os
from pathlib import Path
import tempfile
from typing import Annotated, Literal
from uuid import uuid4

from mcp.types import ToolAnnotations
from pydantic import BaseModel, ConfigDict, Field, TypeAdapter
import scene_catalog
from scene_spec import Slug, Revision, SceneSpec

Frame = Annotated[int, Field(strict=True, ge=1, le=1800)]
Version = Annotated[int, Field(strict=True, ge=0)]


class Clip(BaseModel):
    model_config = ConfigDict(extra="forbid")
    scene_id: Slug
    revision: Revision
    first: Frame
    last: Frame
    camera_id: Slug | None = None
    primary: bool = False
    transition: Literal["cut","dissolve","black","white"] = "cut"
    transition_frames: Annotated[int, Field(strict=True, ge=0, le=1800)] = 0


Clips = Annotated[list[Clip], Field(max_length=100)]


def read(api, project):
    path = api.workspace_path(project, ".timeline.json")
    if not path.exists():
        return 0, []
    try:
        data = api.read_json(path)
        return TypeAdapter(Version).validate_python(data["version"]), TypeAdapter(Clips).validate_python(data["clips"])
    except (KeyError, ValueError, TypeError, OSError) as exc:
        raise api.Refusal("O arquivo de montagem está ilegível. Restaure .timeline.json.") from exc


def plan(api, project, version, clips):
    heads = scene_catalog._heads(api, project)
    total, entries, fmt = 0, [], None
    for i, clip in enumerate(clips, 1):
        path = api.revision_path(project, clip.scene_id, clip.revision)
        spec = SceneSpec.model_validate(api.read_json(path / "scene.json"))
        if not clip.first <= clip.last <= spec.animation.frames:
            raise api.Refusal(f"Trecho {i} fora da cena. Use entrada e saída de 1 a {spec.animation.frames}, em ordem.")
        camera = None if clip.primary else clip.camera_id or spec.active_camera
        if (clip.primary and clip.camera_id) or (camera and camera not in {c.id for c in spec.cameras}):
            raise api.Refusal(f"Confira a câmera do trecho {i}. Escolha somente uma câmera existente.")
        current = (spec.width, spec.height, spec.animation.fps)
        if fmt and current != fmt:
            raise api.Refusal(f"Trecho {i} incompatível. Use o mesmo tamanho e FPS do primeiro trecho.")
        fmt = current
        length = clip.last - clip.first + 1
        overlap = clip.transition_frames
        if (clip.transition == "cut") != (overlap == 0):
            raise api.Refusal(f"Trecho {i}: use zero quadros para corte seco e ao menos um para transição.")
        if overlap and (not entries or overlap >= length or overlap > total - entries[-1]["start_frame"] - entries[-1]["transition_frames"]):
            raise api.Refusal(f"Trecho {i}: reduza a transição. Preserve um quadro sem mistura em cada trecho e deixe a primeira entrada em corte seco.")
        total -= overlap
        entries.append(dict(**clip.model_dump(), start_frame=total+1, end_frame=total+length,
                            source_frames=spec.animation.frames, active_camera=camera, cameras=[c.id for c in spec.cameras],
                            source_changed=heads.get(clip.scene_id, {}).get("head_revision") != clip.revision))
        total += length
        if total > 1800:
            raise api.Refusal("Reduza a montagem para até 1800 quadros.")
    return dict(project=project, version=version, clips=entries, frames=total, fps=fmt[2] if fmt else None)


def save(api, project, expected_version, clips):
    folder = api.workspace_path(project)
    if not folder.is_dir():
        raise api.Refusal("Abra um projeto existente antes de editar a montagem.")
    with scene_catalog._locked(folder):
        version, previous = read(api, project)
        if expected_version != version:
            raise api.Refusal("Outra edição alterou a montagem. Recarregue antes de salvar.")
        result = plan(api, project, version + int(previous != clips), clips)
        if previous != clips:
            data = dict(version=result["version"], clips=[c.model_dump() for c in clips])
            with tempfile.TemporaryDirectory(dir=folder) as tmp:
                draft = Path(tmp)/"timeline.json"
                draft.write_text(json.dumps(data), encoding="utf8")
                os.replace(draft, folder/".timeline.json")
        return result


def export(api, project, expected_version, guides=None):
    version, clips = read(api, project)
    if not clips or version != expected_version:
        raise api.Refusal("Confira a versão e salve ao menos um trecho antes de exportar.")
    result = plan(api, project, version, clips)
    folder = api.workspace_path(project, "montagens")
    folder.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=folder) as tmp:
        stage = Path(tmp)
        prepared, sequence = {}, []
        for entry in result["clips"]:
            key = (entry["scene_id"], entry["revision"], entry["active_camera"])
            if key not in prepared:
                path = api.revision_path(project, *key[:2])
                data = api.read_json(path/"scene.json")
                data["active_camera"] = key[2]
                target = stage/str(len(prepared))
                target.mkdir()
                spec = target/"scene.json"
                spec.write_text(json.dumps(data), encoding="utf8")
                args = []
                for flag, saved in [("--physics", api.revision_physics_path(path)),
                                    ("--impacts", api.revision_impacts_path(path))]:
                    if saved:
                        local = target/("saved"+flag+".json")
                        local.write_text(json.dumps(api.read_json(saved)), encoding="utf8")
                        args.extend([flag,str(local)])
                    elif flag == "--impacts":
                        args.append("--no-impacts")
                api.run_node("build-preview.mjs","--spec",str(spec),"--out",str(target),*args,timeout=90)
                prepared[key] = str(target/"scene.html")
            sequence.append(dict(input=prepared[key], first=entry["first"], last=entry["last"],
                                 transition=entry["transition"], transition_frames=entry["transition_frames"]))
        manifest = stage/"sequence.json"
        manifest.write_text(json.dumps(sequence), encoding="utf8")
        out = stage/"guides" if guides else stage
        out.mkdir(exist_ok=True)
        flags = ["--shots","--mode","clay"] if guides else []
        api.run_node("render.mjs","--sequence",str(manifest),"--out",str(out),*flags,timeout=1800)
        if guides:
            from timeline_guides import write_guides
            index = write_guides(api,result,out,**guides)
            package = folder/f"guides-v{version}-{uuid4().hex[:8]}"
            os.replace(out,package)
            return dict(version=version,folder=str(package),index=str(package/"index.json"),
                        shots=len(clips),frames=result["frames"],warnings=index["warnings"])

        video = folder/f"timeline-v{version}-{uuid4().hex[:8]}.mp4"
        os.replace(stage/"scene.mp4",video)
        return dict(version=version, frames=result["frames"], fps=result["fps"], file=str(video), size=video.stat().st_size)


def register(mcp, api):
    @mcp.tool(meta={"ui":{"visibility":["app"]}}, annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
    def get_low_poly_timeline_source(scene_id: Slug, revision: Revision, project: Slug = "default") -> dict:
        """Carrega uma revisão fixa com as poses salvas para a prévia da montagem."""
        from scene_continuity import viewer_spec
        path = api.revision_path(project, scene_id, revision)
        return api.panel_payload({"scene": viewer_spec(api, path, api.read_json(path/"scene.json"))})

    meta = {"ui":{"visibility":["model","app"]}}
    @mcp.tool(meta=meta, annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
    def get_low_poly_timeline(project: Slug = "default") -> dict:
        """Lista cortes, câmeras, revisões fixas e mudanças de origem na montagem do projeto."""
        return plan(api,project,*read(api,project))

    @mcp.tool(meta=meta, annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=True, openWorldHint=False))
    def save_low_poly_timeline(clips: Clips, expected_version: Version, project: Slug = "default") -> dict:
        """Substitui a montagem. Envie scene_id, revision, first e last inclusivos do vídeo por trecho.
        camera_id escolhe uma câmera nomeada, primary=true a principal. Omitir ambos mantém a ativa.
        transition na entrada do trecho: cut (0), dissolve, black ou white. transition_frames
        sobrepõe os trechos e reduz o total. Preserve um quadro puro por trecho.
        Lista vazia limpa a montagem. Use a versão de get_low_poly_timeline."""
        return save(api,project,expected_version,clips)

    @mcp.tool(annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=False, openWorldHint=False))
    async def export_low_poly_timeline(expected_version: Version, project: Slug = "default") -> dict:
        """Renderiza a montagem salva como um MP4 local com as transições. Preserva as revisões de origem."""
        return await asyncio.to_thread(export,api,project,expected_version)

    @mcp.tool(annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=False, openWorldHint=False))
    async def export_low_poly_timeline_guides(expected_version: Version, project: Slug = "default",
            model: Literal["happywan","seedance-2.5","magi-2"] = "happywan",
            look: str = "Rebuild the setting with natural materials and consistent cinematic lighting.") -> dict:
        """Exporta guias Clay locais por plano e montagem, com prompts em inglês. Escreva look em inglês.
        Não envia mídia nem consome créditos. Use a versão de get_low_poly_timeline."""
        if not look.strip():
            raise api.Refusal("Descreva a direção visual em inglês.")
        return await asyncio.to_thread(export,api,project,expected_version,dict(model=model,look=look))
