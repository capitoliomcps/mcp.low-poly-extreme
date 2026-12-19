"""Portable direction contracts. Inputs use final screen seconds; compiled tracks use source frames."""

from typing import Annotated, Literal
from pydantic import BaseModel, ConfigDict, Field, model_validator

Name = Annotated[str, Field(pattern=r"^[a-z0-9][a-z0-9_-]{0,47}$")]
Text = Annotated[str, Field(min_length=1, max_length=1200)]
Seconds = Annotated[float, Field(ge=0, le=1800, allow_inf_nan=False)]
Number = Annotated[float, Field(ge=-10000, le=10000, allow_inf_nan=False)]
Point = tuple[Number, Number, Number]
Angle = Annotated[float, Field(ge=-3600, le=3600, allow_inf_nan=False)]
Lens = Annotated[float, Field(ge=8, le=250, allow_inf_nan=False)]
Target = Annotated[str, Field(pattern=r"^(?:camera(?::[a-z0-9][a-z0-9_-]{0,47})?|(?:object|rider):[a-z0-9][a-z0-9_-]{0,47}|joint:[a-z0-9][a-z0-9_-]{0,47}:[a-z0-9][a-z0-9_-]{0,47})$")]
Selection = Annotated[str, Field(pattern=r"^(?:camera(?::[a-z0-9][a-z0-9_-]{0,47})?|(?:object|rider):[a-z0-9][a-z0-9_-]{0,47}|joint:[a-z0-9][a-z0-9_-]{0,47}:[a-z0-9][a-z0-9_-]{0,47}|part:[a-z0-9][a-z0-9_-]{0,47}:[0-9]{1,2})$")]


class StoryData(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)


class Articulation(StoryData):
    id: Name
    parts: list[Annotated[int, Field(ge=0, le=23, strict=True)]] = Field(min_length=1, max_length=24)
    pivot: Point
    axis: Point = (0, 0, 1)
    angle: Angle = 0
    limits: tuple[Angle, Angle] = (-180, 180)

    @model_validator(mode="after")
    def coherent(self):
        if abs(sum(n*n for n in self.axis)-1)>1e-6:
            raise ValueError("A junta exige eixo unitário no sistema XYZ local.")
        if len(set(self.parts))!=len(self.parts):
            raise ValueError("Não repita uma peça na junta.")
        if not self.limits[0] <= self.angle <= self.limits[1] or self.limits[0]==self.limits[1]:
            raise ValueError("A posição da junta precisa caber nos limites em ordem crescente.")
        return self


class CueValues(StoryData):
    location: Point | None = None
    rotation_z: Angle | None = None
    pitch: Angle | None = None
    roll: Angle | None = None
    look_at: Point | None = None
    lens: Lens | None = None
    angle: Angle | None = None
    crouch: Annotated[float, Field(ge=0, le=1)] | None = None
    rise: Annotated[float, Field(ge=0, le=1)] | None = None
    lean: Annotated[float, Field(ge=-45, le=45)] | None = None


CHANNELS = {
    "object": {"location", "rotation_z", "pitch", "roll"},
    "camera": {"location", "look_at", "lens", "roll"},
    "joint": {"angle"},
    "rider": {"crouch", "rise", "lean"},
}


class StoryCue(CueValues):
    target: Target
    at: Seconds

    @model_validator(mode="after")
    def channels_match(self):
        values={key for key in CueValues.model_fields if getattr(self,key) is not None}
        allowed=CHANNELS[self.target.split(":")[0]]
        if not values or values-allowed:
            raise ValueError("Informe apenas canais do alvo: " + ", ".join(sorted(allowed)))
        return self


class StoryEvent(StoryData):
    id: Name
    title: Text
    setup_at: Seconds
    at: Seconds
    resolve_at: Seconds
    preparation: Text
    action: Text
    aftermath: Text
    participants: list[Target] = Field(min_length=1, max_length=40)
    cues: list[StoryCue] = Field(default_factory=list, max_length=160)

    @model_validator(mode="after")
    def causal_order(self):
        if not self.setup_at < self.at < self.resolve_at:
            raise ValueError("Use preparação < instante decisivo < consequência.")
        if len(set(self.participants))!=len(self.participants):
            raise ValueError("Cada participante deve aparecer uma vez no evento.")
        for cue in self.cues:
            if cue.target not in self.participants:
                raise ValueError("A cue precisa pertencer a um participante declarado.")
            if not self.setup_at <= cue.at <= self.resolve_at:
                raise ValueError("A cue precisa caber no intervalo do evento.")
        return self


IdentityField = Literal["kind", "scale", "variant", "color", "actor", "rider", "parts", "vegetation", "articulations", "appearance"]


class IdentityRule(StoryData):
    object_id: Name
    fields: list[IdentityField] = Field(default_factory=lambda: ["kind","scale","variant","color","actor","rider","parts","vegetation","articulations"], min_length=1, max_length=11)

    @model_validator(mode="after")
    def unique(self):
        if len(set(self.fields))!=len(self.fields):raise ValueError("Não repita campos da identidade.")
        return self


class CountRule(StoryData):
    kind: Name
    count: Annotated[int, Field(ge=0, le=250, strict=True)]


class ContinuityRules(StoryData):
    continuous_take: bool = False
    camera: Annotated[str, Field(pattern=r"^camera(?::[a-z0-9][a-z0-9_-]{0,47})?$")] = "camera"
    fixed_lens: Lens | None = None
    max_camera_speed: Annotated[float, Field(gt=0, le=10000)] | None = None
    max_camera_turn_rate: Annotated[float, Field(gt=0, le=36000)] | None = None
    identities: list[IdentityRule] = Field(default_factory=list, max_length=80)
    counts: list[CountRule] = Field(default_factory=list, max_length=30)
    exclusions: list[Text] = Field(default_factory=list, max_length=40)

    @model_validator(mode="after")
    def unique(self):
        if len({r.object_id for r in self.identities})!=len(self.identities):raise ValueError("Não repita identidades.")
        if len({r.kind for r in self.counts})!=len(self.counts):raise ValueError("Não repita contagens.")
        return self


class VisibilityRule(StoryData):
    target: Selection
    at: Seconds
    min_screen_fraction: Annotated[float, Field(gt=0, le=1)] = .005
    require_unoccluded: bool = True


class ClearanceRule(StoryData):
    a: Selection
    b: Selection
    at: Seconds
    minimum: Annotated[float, Field(ge=0, le=10000)] = 0
    maximum: Annotated[float, Field(ge=0, le=10000)] | None = None

    @model_validator(mode="after")
    def coherent(self):
        if self.a==self.b:raise ValueError("A folga exige dois alvos distintos.")
        if self.maximum is not None and self.maximum<self.minimum:raise ValueError("Use folgas em ordem crescente.")
        return self


class MotionRule(StoryData):
    target: Target
    start: Seconds
    end: Seconds
    min_speed: Annotated[float, Field(ge=0, le=10000)] = 0
    max_speed: Annotated[float, Field(gt=0, le=10000)]
    clock: Literal["world", "screen"] = "world"

    @model_validator(mode="after")
    def coherent(self):
        if self.target.split(":")[0] not in {"object","camera"}:raise ValueError("Velocidade exige um objeto ou câmera.")
        if self.start>=self.end or self.min_speed>self.max_speed:raise ValueError("Informe intervalo e velocidades em ordem crescente.")
        return self


class ChoreographyPlan(StoryData):
    # Diagnostic windows for legacy controllers. No direction/1 sampler is installed.
    coverage: list["CoverageWindow"] = Field(default_factory=list, max_length=160, exclude_if=lambda v: not v)
    events: list[StoryEvent] = Field(default_factory=list, max_length=24)
    continuity: ContinuityRules = Field(default_factory=ContinuityRules)
    visibility: list[VisibilityRule] = Field(default_factory=list, max_length=80)
    clearances: list[ClearanceRule] = Field(default_factory=list, max_length=80)
    motions: list[MotionRule] = Field(default_factory=list, max_length=40)
    reference_notes: list[Text] = Field(default_factory=list, max_length=40)
    finish: Text | None = None
    delivery_style: Text | None = None

    @model_validator(mode="after")
    def bounded(self):
        if len({e.id for e in self.events})!=len(self.events):raise ValueError("Cada evento exige ID único.")
        if sum(len(e.cues) for e in self.events)>960:raise ValueError("Use até 960 cues por coreografia.")
        return self


class TrackKey(CueValues):
    frame: Annotated[float, Field(ge=1, le=7200)]


class CompiledTrack(StoryData):
    target: Target
    keys: list[TrackKey] = Field(min_length=1, max_length=512)


class ChoreographyRecord(StoryData):
    version: Literal["choreography/1"] = "choreography/1"
    plan: ChoreographyPlan
    tracks: list[CompiledTrack] = Field(default_factory=list, max_length=200)
    identities: dict[str, dict[str, object]] = Field(default_factory=dict, max_length=80)


class DirectedWalk(StoryData):
    """One root and default gait per actor over the entire take."""
    actor: Name
    root: Literal["trajectory", "choreography"]
    event: Name | None = Field(None, exclude_if=lambda value: value is None)


class FrameWindow(StoryData):
    """Inclusive screen frames, as in take/1."""
    first: Annotated[int, Field(strict=True, ge=1, le=1800)]
    last: Annotated[int, Field(strict=True, ge=1, le=1800)]

    @model_validator(mode="after")
    def ordered(self):
        if self.last < self.first:
            raise ValueError("Intervalo invertido.")
        return self


class EventWindow(StoryData):
    actor: Name
    event: Name
    interval: FrameWindow


class DirectedClip(EventWindow):
    """The gait owns the path. The clip supplies rotations or the whole stationary pose."""
    clip: Annotated[str, Field(pattern=r"^ual[12]/[A-Za-z][A-Za-z0-9_]{0,63}$")]
    root: Literal["inherit"]
    sway: Annotated[float, Field(strict=True, ge=1, le=1.4)] | None = Field(None, exclude_if=lambda v: v is None)
    channel: Literal["upper_body", "body", "dance"]
    clock: Literal["elapsed"]
    repeat: Literal["once", "loop"]
    offset_s: Annotated[float, Field(strict=True, ge=0, lt=2.5)] = 0
    blend_in: Annotated[int, Field(strict=True, ge=0, le=1800)] = 0
    blend_out: Annotated[int, Field(strict=True, ge=0, le=1800)] = 0
    turn: Annotated[float, Field(strict=True, ge=-60, le=60)] = 0
    look_up: Annotated[float, Field(strict=True, ge=-35, le=35)] = 0


class CoverageWindow(EventWindow):
    camera: Annotated[str, Field(pattern=r"^camera(?::[a-z0-9][a-z0-9_-]{0,47})?$")]
    anchor: Literal["head", "neck", "left_hand", "right_hand", "left_thumb_tip", "right_thumb_tip",
                    "left_forearm", "right_forearm", "left_foot", "right_foot"]
    visibility: Literal["required", "preferred"]


ChoreographyPlan.model_rebuild()


class ForearmBinding(EventWindow):
    surface: Name
    anchor: Literal["left_forearm", "right_forearm"]
    # Fixed mark in metres on the top of a horizontal cuboid, from its centre.
    point: tuple[Number, Number]


class Direction(StoryData):
    version: Literal["direction/1"]
    performances: list[DirectedWalk | DirectedClip] = Field(min_length=1, max_length=250)
    coverage: list[CoverageWindow] = Field(default_factory=list, min_length=1, max_length=160,
                                          exclude_if=lambda value: not value)
    bindings: list[ForearmBinding] = Field(default_factory=list, min_length=1, max_length=125,
                                           exclude_if=lambda value: not value)
    # A link shares the world clock. It does not activate a physics solver.
    pairs: list[tuple[Name, Name]] = Field(default_factory=list, max_length=125, exclude_if=lambda value: not value)
