"""take/1. Structured decisions supplied by the client, never instructions to publish."""

from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from choreography_spec import CoverageWindow, DirectedClip, Number, StoryEvent, Text
from cinematic_timeline import Clip, Frame, Version
from direction import RecordedDirection
from scene_spec import (
    Animation, AppearanceMode, Camera, FocusDistance, Height, InsertionAppearance,
    Lens, Lighting, LightRig, NamedCamera, Palette, Position, Preset, Revision,
    SceneObject, Scenery, Slug, Width,
)


class TakeData(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)


class Window(TakeData):
    """Quadros de tela inclusivos, a partir de 1."""

    first: Frame
    last: Frame

    @model_validator(mode="after")
    def ordered(self):
        if self.last < self.first:
            raise ValueError("Intervalo invertido.")
        return self


class Element(SceneObject):
    """Elemento local. Nenhum caminho, importação ou consulta a outra obra."""

    @model_validator(mode="after")
    def local(self):
        if self.library_asset is not None or self.project_asset or self.captured_walk:
            raise ValueError("A tomada nova aceita apenas elementos locais sem vínculo externo.")
        return self


class InitialScene(TakeData):
    """Subconjunto autoral de SceneSpec. Declare eventos como operações."""

    name: Slug
    animation: Animation = Field(default_factory=Animation)
    preset: Preset = "studio"
    width: Width = 960
    height: Height = 540
    lighting: Lighting = "clay"
    light_rig: LightRig | None = Field(None, exclude_if=lambda value: value is None)
    scenery: Scenery | None = Field(None, exclude_if=lambda value: value is None)
    palette: Palette = Field(default_factory=Palette)
    appearance: AppearanceMode = "color"
    insertion_appearance: InsertionAppearance = "ask"
    camera: Camera | None = None
    cameras: list[NamedCamera] = Field(default_factory=list, max_length=15)
    active_camera: Slug | None = None
    objects: list[Element] = Field(default_factory=list, max_length=250)


class NewBasis(TakeData):
    kind: Literal["new"]
    scene: InitialScene
    expected_version: Version | None = None


class SceneBasis(TakeData):
    kind: Literal["scene"]
    scene_id: Slug
    base_revision: Revision
    expected_version: Version | None = None


class TimelineBasis(TakeData):
    kind: Literal["timeline"]
    expected_version: Version


Basis = Annotated[NewBasis | SceneBasis | TimelineBasis, Field(discriminator="kind")]


class Stage(TakeData):
    """Acrescentar um elemento com ID local, sem substituir uma identidade."""

    type: Literal["stage"]
    element: Element


class Event(TakeData):
    type: Literal["event"]
    event: StoryEvent


class Candidates(TakeData):
    """Somente se o contexto não definir um ID. Uma opção única resolve a referência."""

    candidates: list[Slug] = Field(min_length=1, max_length=40)


class Perform(TakeData):
    """Proposta de pose e tempo. A trajetória continua sob controle da cena."""

    type: Literal["perform"]
    actor: Slug | Candidates
    event: Slug
    clip: Annotated[str, Field(pattern=r"^ual[12]/[A-Za-z][A-Za-z0-9_]{0,63}$")]
    interval: Window
    root: Literal["inherit"] = "inherit"
    clock: Literal["elapsed", "distance"] = "elapsed"
    repeat: Literal["once", "loop"] = "once"
    sway: Annotated[float, Field(strict=True, ge=1, le=1.4)] | None = Field(None, exclude_if=lambda v: v is None)
    channel: Literal["upper_body", "body", "dance"] | None = None
    offset_s: Annotated[float, Field(strict=True, ge=0, lt=2.5)] | None = None
    blend_in: Annotated[int, Field(strict=True, ge=0, le=1800)] | None = None
    blend_out: Annotated[int, Field(strict=True, ge=0, le=1800)] | None = None
    turn: Annotated[float, Field(strict=True, ge=-60, le=60)] | None = None
    look_up: Annotated[float, Field(strict=True, ge=-35, le=35)] | None = None


class Accent(TakeData):
    title: Text
    action: Text
    at: Annotated[float, Field(strict=True, ge=0, le=1800)]


class ReplacePerformance(TakeData):
    """Operação única em scene. Mesmos ator, evento, janela e canal da atuação substituída."""

    type: Literal["replace_performance"]
    expected_clip: Annotated[str, Field(pattern=r"^ual[12]/[A-Za-z][A-Za-z0-9_]{0,63}$")]
    performance: DirectedClip
    accent: Accent
    coverage: CoverageWindow


class Bind(TakeData):
    type: Literal["bind"]
    actor: Slug
    event: Slug
    surface: Slug
    point: tuple[Number, Number] | None = None
    anchor: Literal["left_hand", "right_hand", "left_forearm", "right_forearm"]
    interval: Window


CameraTarget = Annotated[str, Field(pattern=r"^camera(?::[a-z0-9][a-z0-9_-]{0,47})?$")]


class CameraChange(TakeData):
    type: Literal["camera"]
    target: CameraTarget
    lens: Lens | None = None
    location: Position | None = None
    look_at: Position | None = None
    focus_distance: FocusDistance | None = None

    @model_validator(mode="after")
    def has_channel(self):
        if all(value is None for value in (self.lens, self.location, self.look_at, self.focus_distance)):
            raise ValueError("Indique um canal da câmera.")
        return self


class Light(TakeData):
    """Substitui a iluminação da cena pelo preset, removendo light_rig se presente."""

    type: Literal["light"]
    preset: Lighting


class Coverage(CoverageWindow):
    """Exigência de cobertura, sem atestar visibilidade."""

    type: Literal["coverage"]
    interval: Window


class Shot(Window):
    """Trecho local da cena proposta, ainda sem revisão."""

    camera: CameraTarget


class Edit(TakeData):
    """Em timeline use revisões fixas. Em new/scene use apenas trechos locais."""

    type: Literal["edit"]
    clips: list[Clip | Shot] = Field(min_length=1, max_length=100)


class RollCut(TakeData):
    type: Literal["roll_cut"]
    before_clip: Annotated[int, Field(strict=True, ge=2, le=100)]
    output_frame: Frame


Operation = Annotated[
    Stage | Event | Perform | ReplacePerformance | Bind | CameraChange | Light | Coverage | Edit | RollCut,
    Field(discriminator="type"),
]
Operations = Annotated[list[Operation], Field(min_length=1, max_length=100)]


class Protection(TakeData):
    """actor protege identidade, pose, tempo e percurso. lens corresponde a “sem zoom”."""

    target: CameraTarget | Annotated[str, Field(pattern=r"^object:[a-z0-9][a-z0-9_-]{0,47}$")] | Literal["scene", "timeline"]
    channel: Literal["identity", "pose", "time", "path", "actor", "location", "look_at",
                     "lens", "focus_distance", "lighting", "edit", "total_frames"]
    interval: Window | None = None

    @model_validator(mode="after")
    def coherent(self):
        channels = {
            "object": {"actor", "identity", "pose", "time", "path"},
            "camera": {"location", "look_at", "lens", "focus_distance"},
            "scene": {"lighting"},
            "timeline": {"edit", "total_frames"},
        }
        if self.channel not in channels[self.target.split(":")[0]]:
            raise ValueError("Canal incompatível com o alvo protegido.")
        return self


Protections = Annotated[
    list[Protection | Literal["world", "cameras", "lighting", "total_frames"]], Field(max_length=200),
]


class TakeRecord(RecordedDirection):
    """O cliente traduz “só” em escopo e negativas em preserve, fora do brief."""

    request: Annotated[str, Field(min_length=1, max_length=32000, pattern=r"\S")]
    scope: Literal["scene", "acting", "camera", "lighting", "editing"] | None = None
    question_at: Annotated[int, Field(strict=True, ge=1, le=100)] | None = Field(
        None, description="Operação (a partir de 1) afetada por brief.question. Sem índice a dúvida é global.")


class TakeRequest(TakeData):
    project: Slug
    basis: Basis
    record: TakeRecord
    operations: Operations
    preserve: Protections


OperationId = Annotated[str, Field(pattern=r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$")]


# Temporary take endpoints. A discriminated target cannot name two sources.
JobId = Annotated[str, Field(pattern=r"^[0-9a-f]{32}$")]
Fingerprint = Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]
Views = Annotated[list[CameraTarget], Field(min_length=1, max_length=16)]
Modes = Annotated[list[Literal["color", "clay", "depth", "wire", "clean", "regions", "ids"]],
                  Field(min_length=1, max_length=7)]
Frames = Annotated[list[Frame], Field(min_length=1, max_length=1800)]
Events = Annotated[list[Slug], Field(min_length=1, max_length=100)]
Intervals = Annotated[list[Window], Field(min_length=1, max_length=100)]


class TakeFormat(TakeData):
    width: Width
    height: Height
    crop_width: Width | None = None

    @model_validator(mode="after")
    def central(self):
        if self.crop_width and self.crop_width >= self.width:
            raise ValueError("Recorte central deve ser menor que a imagem.")
        return self


class RevisionTarget(TakeData):
    kind: Literal["revision"]
    scene_id: Slug
    revision: Revision


class RehearsalTarget(TakeData):
    kind: Literal["rehearsal"]
    rehearsal_id: JobId
    plan_hash: Fingerprint


class TimelineTarget(TakeData):
    kind: Literal["timeline"]
    version: Version


CheckTarget = Annotated[RevisionTarget | RehearsalTarget | TimelineTarget, Field(discriminator="kind")]
