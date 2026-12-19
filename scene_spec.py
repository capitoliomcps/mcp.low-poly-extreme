"""The editable format shared by the MCP and the standalone viewer."""

import json
import math
from pathlib import Path
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationInfo, model_validator
from architecture_spec import ArchitectureRecord
from crowd_spec import CrowdRecord
from choreography_spec import Articulation, ChoreographyRecord, Direction


Slug = Annotated[str, Field(pattern=r"^[a-z0-9][a-z0-9_-]{0,47}$")]
Revision = Annotated[str, Field(pattern=r"^[0-9a-f]{12}$")]
Coordinate = Annotated[float, Field(ge=-10_000, le=10_000)]
# Camera cues on a route anchor: degrees relative to the route direction, and a height (Y) correction in metres.
LookYaw = Annotated[float, Field(ge=-180, le=180, allow_inf_nan=False)]
LookPitch = Annotated[float, Field(ge=-80, le=80, allow_inf_nan=False)]
HeightOffset = Annotated[float, Field(ge=-500, le=500, allow_inf_nan=False)]
GroundPosition = tuple[Coordinate, Coordinate]
PathTarget = Annotated[str, Field(pattern=r"^(?:(?:object|camera):)?[a-z0-9][a-z0-9_-]{0,47}$")]
Position = tuple[Coordinate, Coordinate, Coordinate]
ScaleAxis = Annotated[float, Field(gt=0, le=1_000)]
Color = Annotated[str, Field(pattern=r"^#[0-9a-fA-F]{6}$")]
SourceFrame = Annotated[float, Field(ge=1, le=7_200)]
Angle = Annotated[float, Field(ge=-3_600, le=3_600)]
Lens = Annotated[float, Field(ge=8, le=250)]
UnitInterval = Annotated[float, Field(ge=0, le=1)]
FocusDistance = Annotated[float, Field(ge=0, le=210)]
Width = Annotated[int, Field(ge=160, le=3_840, multiple_of=2, strict=True)]
Height = Annotated[int, Field(ge=90, le=2_160, multiple_of=2, strict=True)]
Preset = Literal["studio", "urban_street", "coastal_village"]
WorldProfile = Literal["studio", "realistic", "cartoon", "fantasy"]
WorldRuleOverrides = dict[Literal["vehicle_impact_response"], Annotated[bool, Field(strict=True)]]
# What each profile gives a rule when nothing overrides it. A scene saved before profiles existed (studio, no overrides)
# keeps its own flag instead: when that flag is on it reads as a historical exception to the studio default.
PROFILE_VEHICLE_RESPONSE = {"studio": False, "realistic": True, "cartoon": False, "fantasy": False}
Lighting = Literal["clay", "golden_hour", "overcast", "cinematic",
                   "platform_dusk_v1", "platform_diffuse_v1", "platform_night_v1"]
AppearanceMode = Literal["clay", "color"]
InsertionAppearance = Literal["ask", "clay", "color"]
Interpolation = Literal["linear", "smooth"]
PathInterpolation = Literal["linear", "bezier"]
NodeMode = Literal["smooth", "corner"]
PathAim = Literal["keep", "path"]
VehicleVariant = Literal["sedan", "taxi", "utility", "flatbed", "amber"]
Kind = Literal[
    "cube", "sphere", "cylinder", "cone", "tree", "rock", "house",
    "water", "ground", "pillar", "car", "motorcycle", "bus", "truck", "scaffolding", "mesh", "actor", "library_vehicle",
]
UNIVERSAL_MOTIONS = frozenset(json.loads(
    (Path(__file__).resolve().parent / "web" / "assets" / "universal-motions.json").read_text()))


class SceneData(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)


def validate_keyframes(keyframes: list) -> None:
    previous = 1
    for keyframe in keyframes:
        if keyframe.frame <= previous:
            raise ValueError("Os keyframes devem estar em ordem crescente após o quadro inicial 1.")
        previous = keyframe.frame


class ObjectKeyframe(SceneData):
    frame: SourceFrame
    location: Position
    rotation_z: Angle = 0
    pitch: Angle | None = None
    roll: Angle | None = None


class SeatedAction(SceneData):
    prop: Slug
    turn_start: Annotated[float, Field(ge=0, description="Segundos no relógio da ação, antes das rampas de slow motion.")]
    aim_at: Annotated[float, Field(gt=0)]
    shot_at: Annotated[float, Field(gt=0)]
    recover_at: Annotated[float, Field(gt=0)]
    end: Annotated[float, Field(gt=0)]

    @model_validator(mode="after")
    def ordered_action(self):
        if not self.turn_start < self.aim_at < self.shot_at < self.recover_at < self.end:
            raise ValueError("Ordene preparação, mira, disparo e retorno da atuação sentada.")
        return self


# The short model names also select the corresponding UAL body in saved scenes.
ActorModel = Literal["universal_pro", "male", "female", "universal_male", "universal_female"]


class SeatExit(SceneData):
    """One in-place UAL Pro exit at a fixed mark, in inclusive source frames."""
    clip: str
    first: int = Field(ge=1, strict=True)
    last: int = Field(ge=2, strict=True)
    seat: Slug
    back: Slug
    left_arm: Slug
    right_arm: Slug
    floor: Slug

    def validate_fixed_targets(self, actor_id, plan, tracks=()):
        owned = {actor_id, self.floor, self.seat, self.back, self.left_arm, self.right_arm}
        for group in (tracks, *(event.cues for event in plan.events)):
            for item in group:
                if item.target.startswith(("object:", "joint:")) and item.target.split(":")[1] in owned:
                    raise ValueError(f"Sitting_Exit exige marca fixa em {item.target}.")


class Hemisphere(SceneData):
    sky: Color
    ground: Color
    intensity: Annotated[float, Field(ge=0, le=20)]


class LightSource(SceneData):
    id: Slug
    color: Color
    location: Position
    intensity: Annotated[float, Field(ge=0, le=100000)]


class PointSource(LightSource):
    kind: Literal["point"]
    distance: Annotated[float, Field(gt=.2, le=1000)]


class AimedSource(LightSource):
    target: Position
    cast_shadow: bool = Field(False, strict=True)

    @model_validator(mode="after")
    def direction(self):
        if math.dist(self.location, self.target) < .001:
            raise ValueError("Afaste o alvo da fonte de luz.")
        return self


class SpotSource(AimedSource):
    kind: Literal["spot"]
    distance: Annotated[float, Field(gt=.2, le=1000)]
    angle: Annotated[float, Field(ge=1, le=85, description="Meio ângulo do cone em graus.")]
    penumbra: UnitInterval = .5


class DirectionalSource(AimedSource):
    kind: Literal["directional"]
    shadow_size: Annotated[float, Field(gt=0, le=1000, description="Lado da área de sombra em metros.")] = 12


class LightRig(SceneData):
    """Substitui lighting, sky_color e fog_density enquanto presente. XYZ em metros, Z para cima."""

    sky_color: Color
    fog_color: Color
    fog_density: Annotated[float, Field(ge=0, le=.5)]
    exposure: Annotated[float, Field(gt=0, le=8)] = 1.03
    ambient: Hemisphere
    lights: list[Annotated[PointSource | SpotSource | DirectionalSource, Field(discriminator="kind")]] = Field(
        min_length=1, max_length=12)

    @model_validator(mode="after")
    def budget(self):
        if len({light.id for light in self.lights}) != len(self.lights):
            raise ValueError("Identificadores de luz repetidos.")
        if sum(light.cast_shadow for light in self.lights if isinstance(light, AimedSource)) > 3:
            raise ValueError("Use até três fontes com sombra.")
        return self


class SceneryPart(SceneData):
    """Peça centrada em offset local XYZ. Dimensões totais em metros, cilindro vertical."""

    kind: Literal["box", "cylinder"]
    size: tuple[ScaleAxis, ScaleAxis, ScaleAxis]
    offset: Position = (0, 0, 0)
    rotation_z: Angle = 0
    pitch: Angle = 0
    roll: Angle = 0
    color: Color
    roughness: UnitInterval = .72
    metalness: UnitInterval = .04
    unlit: bool = Field(False, strict=True)
    cast_shadow: bool = Field(False, strict=True)


class SceneryGroup(SceneData):
    """Decoração estática, sem vínculos físicos. Cada posição replica todas as peças."""

    id: Slug
    instances: list[Position] = Field(min_length=1, max_length=512)
    parts: list[SceneryPart] = Field(min_length=1, max_length=24)


class Scenery(SceneData):
    groups: list[SceneryGroup] = Field(min_length=1, max_length=64)

    @model_validator(mode="after")
    def budget(self):
        if len({g.id for g in self.groups}) != len(self.groups):
            raise ValueError("Identificadores de cenário repetidos.")
        if (sum(len(g.parts) for g in self.groups) > 256
                or sum(len(g.parts) * len(g.instances) for g in self.groups) > 8192):
            raise ValueError("Use até 256 peças e 8192 instâncias de peças no cenário.")
        return self


class ActorFinish(SceneData):
    """Material do manequim UAL. A cor principal continua em actor.color."""

    joint_color: Color
    roughness: UnitInterval = .75
    metalness: UnitInterval = .03
    smooth: bool = Field(False, strict=True)


class Actor(SceneData):
    finish: ActorFinish | None = Field(None, exclude_if=lambda value: value is None)
    seat_exit: SeatExit | None = Field(None, exclude_if=lambda value: value is None)
    model: ActorModel = "universal_pro"
    color: Color | None = None
    gait: Literal["walk", "run"] = Field("walk", exclude_if=lambda value: value == "walk")
    motion: Annotated[str, Field(pattern=r"^[A-Za-z][A-Za-z0-9_]{0,63}$")] | None = Field(None, exclude_if=lambda value: value is None)
    pose: Literal["standing", "seated", "driving"] = Field("standing", exclude_if=lambda value: value == "standing")
    seated_action: SeatedAction | None = Field(None, exclude_if=lambda value: value is None)


class Vegetation(SceneData):
    species: Literal["broadleaf", "conifer", "palm"] = "broadleaf"
    seed: Annotated[int, Field(ge=0, le=4294967295, strict=True)] = 1
    height: Annotated[float, Field(ge=1, le=24)] = 5
    crown_width: Annotated[float, Field(ge=.5, le=20)] = 3.4
    trunk_radius: Annotated[float, Field(ge=.03, le=1)] = .14

    @model_validator(mode="after")
    def proportions(self):
        low,high={"broadleaf":(.3,1.6),"conifer":(.2,.85),"palm":(.3,1.25)}[self.species]
        if not self.height*low <= self.crown_width <= self.height*high:
            raise ValueError(f"A largura de copa em {self.species} deve ficar entre {low:.0%} e {high:.0%} da altura; modele outra família de forma autoral.")
        if not self.height*.008 <= self.trunk_radius <= min(self.height*.10,self.crown_width*.15):
            raise ValueError("O tronco está desproporcional à altura ou à copa.")
        return self


class MeshPart(SceneData):
    depth_role: Literal["surface", "glass"] = Field("surface", exclude_if=lambda value: value == "surface")
    vertices: list[Position] = Field(min_length=3, max_length=512)
    faces: list[list[Annotated[int, Field(ge=0, strict=True)]]] = Field(min_length=1, max_length=512)
    color: Color | None = None
    roughness: UnitInterval = 0.78
    metalness: UnitInterval = 0
    emissive: Color | None = None
    emissive_strength: Annotated[float, Field(ge=0, le=4)] = 0

    @model_validator(mode="after")
    def usable_faces(self):
        for face in self.faces:
            if not 3 <= len(face) <= 16 or len(face) != len(set(face)) or max(face) >= len(self.vertices):
                raise ValueError("Cada face exige de 3 a 16 índices distintos de vértices da peça.")
        return self


class ProjectAssetVersion(SceneData):
    asset_id: Slug
    version: int = Field(ge=1, strict=True)


class SceneObject(SceneData):
    initial_wheel_distance: float = Field(0, ge=-100000, le=100000, exclude_if=lambda value: not value)
    captured_walk: list[tuple[Annotated[float, Field(ge=0)], bool]] | None = Field(
        None, min_length=1, max_length=240, exclude_if=lambda value: value is None,
        description="Passada capturada por quadro local (distância e estado de movimento). Limpe ao substituir a caminhada.")
    project_asset: ProjectAssetVersion | None = Field(None, exclude_if=lambda value: value is None)

    id: Slug
    kind: Kind
    location: Position = (0, 0, 0)
    scale: tuple[ScaleAxis, ScaleAxis, ScaleAxis] = (1, 1, 1)
    rotation_z: Angle = 0
    pitch: Angle = 0
    roll: Angle = 0
    color: Color | None = None
    appearance: AppearanceMode | None = Field(None, description="Clay ou Color escolhido explicitamente pelo usuário para este item. null segue a cena; num item novo com regra ask, aguarde a resposta. Não deduza a escolha do campo color criado pelo modelo.")
    variant: VehicleVariant | None = None
    library_asset: str | None = Field(None, exclude_if=lambda value: value is None)
    rider: Actor | None = None
    actor: Actor | None = None
    vegetation: Vegetation | None = Field(None, exclude_if=lambda value: value is None)
    articulations: list[Articulation] = Field(default_factory=list, max_length=16, exclude_if=lambda value: not value)
    parts: list[MeshPart] = Field(default_factory=list, max_length=24)
    interpolation: Interpolation = "linear"
    keyframes: list[ObjectKeyframe] = Field(default_factory=list, max_length=240)

    @model_validator(mode="after")
    def ordered_keyframes(self):
        validate_keyframes(self.keyframes)
        if self.kind == "actor" and self.actor is None and not self.project_asset:
            self.actor = Actor()
        if self.captured_walk and (self.kind != "actor" or (self.actor and (
                self.actor.pose != "standing" or self.actor.motion))):
            raise ValueError("A passada capturada requer um ator UAL em pé.")
        if self.rider and self.kind != "motorcycle":
            raise ValueError("O piloto manequim UAL deve estar em um objeto motorcycle.")
        if self.rider and self.rider.seat_exit:
            raise ValueError("Sitting_Exit exige ator livre.")
        if self.rider and self.rider.motion:
            raise ValueError("Movimentos Pro ainda não têm encaixe validado para o piloto da motocicleta.")
        if self.actor and self.actor.seated_action and self.actor.pose != "seated":
            raise ValueError("A atuação com adereço exige um ator sentado.")
        if self.actor and self.actor.motion and (self.actor.pose != "standing" or self.actor.seated_action):
            raise ValueError("Escolha um clipe UAL ou uma pose dirigida com encaixe.")
        if self.actor and self.actor.motion and self.actor.motion not in UNIVERSAL_MOTIONS:
            raise ValueError("Movimento ainda não incluído no MCP; consulte list_low_poly_character_motions.")
        if self.actor and self.kind != "actor":
            raise ValueError("Configure o personagem em um objeto actor.")
        if self.vegetation and (self.kind != "tree" or len(set(self.scale)) != 1):
            raise ValueError("Use vegetation só em kind=tree com escala uniforme, preservando tronco e copa.")
        if (self.kind == "actor" or self.rider) and len(set(self.scale)) != 1:
            raise ValueError("Use escala uniforme para preservar a anatomia do personagem.")
        if (self.kind == "mesh") != bool(self.parts):
            raise ValueError("Liste as peças em parts apenas em objetos do tipo mesh.")
        if self.kind == "library_vehicle":
            if not self.library_asset or not self.library_asset.startswith("vehicle:") or len(self.library_asset) > 110:
                raise ValueError("Informe library_asset com um ID vehicle: do catálogo local.")
            if len(set(self.scale)) != 1:
                raise ValueError("Use escala uniforme para preservar as proporções do veículo da biblioteca.")
        elif self.library_asset:
            raise ValueError("library_asset só é aceito em kind=library_vehicle.")
        if self.articulations:
            indices=[i for joint in self.articulations for i in joint.parts]
            if self.kind!="mesh" or max(indices)>=len(self.parts) or len(set(indices))!=len(indices):
                raise ValueError("Juntas exigem peças existentes de uma malha; cada peça pertence a uma única junta.")
            if len({j.id for j in self.articulations})!=len(self.articulations):
                raise ValueError("Cada junta exige um ID distinto.")
        variants = {"car": {"sedan", "taxi", "utility"}, "truck": {"flatbed"}, "motorcycle": {"amber"}}
        if self.variant and self.variant not in variants.get(self.kind, set()):
            raise ValueError("A variante indicada não pertence a esse veículo.")
        return self


class CameraKeyframe(SceneData):
    frame: SourceFrame
    location: Position
    target: Position
    lens: Lens | None = None
    roll: Angle | None = None
    focus_distance: FocusDistance | None = None
    depth_of_field: UnitInterval | None = None

    @model_validator(mode="after")
    def usable_view(self):
        if self.location == self.target:
            raise ValueError("A câmera precisa de uma posição diferente do ponto de mira.")
        return self


class Camera(SceneData):
    location: Position
    target: Position
    lens: Lens = 32
    roll: Angle = 0
    focus_distance: FocusDistance = 0
    depth_of_field: UnitInterval = 0
    interpolation: Interpolation = "linear"
    keyframes: list[CameraKeyframe] = Field(default_factory=list, max_length=240)

    @model_validator(mode="after")
    def usable_view(self):
        validate_keyframes(self.keyframes)
        if self.location == self.target:
            raise ValueError("A câmera precisa de uma posição diferente do ponto de mira.")
        return self


class EventMove(SceneData):
    """From the event's setup, in screen seconds. Hold the end pose afterwards."""
    event: Slug
    duration_s: Annotated[float, Field(gt=0, le=1800)]


class ParallelMove(EventMove):
    kind: Literal["truck"]
    shift_x: Coordinate


class OpticalMove(EventMove):
    kind: Literal["dolly", "zoom"]
    # Final magnification on the aim plane relative to the initial framing.
    ratio: Annotated[float, Field(gt=1, le=32)]


class NamedCamera(Camera):
    id: Slug
    name: Annotated[str, Field(min_length=1, max_length=80)]
    event_move: ParallelMove | OpticalMove | None = Field(
        None, discriminator="kind", exclude_if=lambda value: value is None)

    @model_validator(mode="after")
    def independent_move(self):
        move = self.event_move
        if not move:
            return self
        if self.keyframes:
            raise ValueError("Movimento de evento e keyframes disputam a câmera.")
        if move.kind == "zoom" and self.lens * move.ratio > 250:
            raise ValueError("Zoom acima de 250 mm.")
        if move.kind == "truck" and any(abs(p[0] + move.shift_x) > 10000 for p in (self.location, self.target)):
            raise ValueError("Saída de câmera fora dos limites da cena.")
        return self


class SpeedWindow(SceneData):
    start: Annotated[float, Field(ge=0)]
    end: Annotated[float, Field(gt=0)]
    rate: Annotated[float, Field(ge=0, le=4)]


class EditorialReverse(SceneData):
    start_frame: Annotated[int, Field(ge=1, le=1800, strict=True)]
    end_frame: Annotated[int, Field(ge=2, le=1800, strict=True)]


AirSpeed = Annotated[float, Field(ge=-20, le=20)]
LaunchSpeed = Annotated[float, Field(ge=-40, le=40)]


class FlightControl(SceneData):
    at: Annotated[float, Field(ge=0, le=120)]
    throttle: UnitInterval = 0
    pitch: Annotated[float, Field(ge=-15, le=20)] = 0
    bank: Annotated[float, Field(ge=-40, le=40)] = 0


RapierState = tuple[float, float, float, float, float, float, float, float, float, float, float, float, float]


class VehicleResume(SceneData):
    """World-space pivot velocity (m/s), angular velocity (rad/s), signed wheel travel (m).

    state, when present, is Rapier's own state saved lead_ticks (240 Hz) before the cut, in engine axes (y up):
    pose x, y, z, qx, qy, qz, qw, then centre-of-mass linvel and angvel. The continuation restarts from it exactly."""
    velocity: tuple[float, float, float]
    spin: tuple[float, float, float]
    wheel_distance: float = Field(0, ge=-100000, le=100000)
    state: RapierState | None = Field(None, exclude_if=lambda value: value is None)
    lead_ticks: float = Field(0, ge=0, le=241, exclude_if=lambda value: not value)

    @model_validator(mode="after")
    def bounded(self):
        if not math.hypot(*self.velocity) <= 150 or not math.hypot(*self.spin) <= 50:
            raise ValueError("Escolha outro quadro. A retomada aceita até 150 m/s e 50 rad/s.")
        if self.state is None and self.lead_ticks:
            raise ValueError("O avanço da retomada exige o estado salvo da simulação.")
        if self.state is not None and (abs(math.hypot(*self.state[3:7]) - 1) > 1e-3
                                       or not math.hypot(*self.state[7:10]) <= 150 or not math.hypot(*self.state[10:]) <= 50):
            raise ValueError("O estado salvo da retomada é inválido. Capture o corte de novo.")
        return self


class FlightResume(SceneData):
    tick_fraction: float = Field(0, ge=0, lt=1, exclude_if=lambda value: not value)
    phase: Literal["runway", "airborne", "rollout", "stopped"]
    command_time: Annotated[float, Field(ge=0, le=120)]
    pitch: Annotated[float, Field(ge=-15, le=20)]
    bank: Annotated[float, Field(ge=-40, le=40)]


class Flight(SceneData):
    """Deterministic Studio flight in authored X/Y/Z coordinates."""

    object_id: Slug
    model: Literal["flight-1", "flight-2"] = "flight-1"
    velocity: tuple[LaunchSpeed, LaunchSpeed, LaunchSpeed] = Field((0, 0, 0), description="Velocidade inicial XYZ em m/s.")
    wind: tuple[AirSpeed, AirSpeed] = Field((0, 0), description="Vento constante XY em m/s. +X sopra para +X.")
    gravity: Annotated[float, Field(ge=1, le=20)] = 9.81
    drag_per_meter: Annotated[float, Field(ge=0, le=.10)] = .02
    lift_per_meter: Annotated[float, Field(ge=0, le=.12)] = 0
    resume: FlightResume | None = Field(None, exclude_if=lambda value: value is None)
    controls: list[FlightControl] = Field(default_factory=list, max_length=64, exclude_if=lambda value: not value)
    thrust: Annotated[float, Field(ge=0, le=20)] | None = Field(None, exclude_if=lambda value: value is None)
    brake: Annotated[float, Field(ge=.5, le=20)] | None = Field(None, exclude_if=lambda value: value is None)

    @model_validator(mode="after")
    def supported_lift(self):
        if self.lift_per_meter and self.drag_per_meter < .005:
            raise ValueError("O planeio precisa de arrasto de pelo menos 0,005 por metro.")
        if self.model == "flight-2":
            if self.drag_per_meter < .005:
                raise ValueError("O voo controlado precisa de arrasto de pelo menos 0,005 por metro.")
            times = [control.at for control in self.controls]
            if not times or times[0] != 0 or any(a >= b for a, b in zip(times, times[1:])):
                raise ValueError("Declare comandos em segundos-fonte crescentes, começando em zero.")
        elif self.resume or self.controls or self.thrust is not None or self.brake is not None:
            raise ValueError("Comandos, propulsão e frenagem exigem o modelo flight-2.")
        return self


PalmStiffness = Annotated[float, Field(ge=250, le=12000)]


class SoftContact(SceneData):
    """Palmas opostas com compressão dirigida no relógio-fonte."""

    actors: tuple[Slug, Slug] = Field(description="IDs dos atores à esquerda e à direita, nessa ordem.")
    activation: tuple[Annotated[float, Field(ge=0, le=1)], Annotated[float, Field(ge=0, le=1)]] | None = Field(
        None, exclude_if=lambda value: value is None,
        description="Piloto bilateral. Ativação dos dois troncos na ordem de actors. Requer supported.")
    body_response: Literal["supported", "balanced", "recovery"] | None = Field(
        None, exclude_if=lambda value: value is None,
        description="Reação amortecida do quadril, coluna e ombros com apoio. balanced estima a carga por pé. recovery permite um passo assistido após a soltura. Requer arm_response spring.")
    arm_response: Literal["spring"] | None = Field(
        None, exclude_if=lambda value: value is None,
        description="Reação angular amortecida dos braços à pressão. Requer palm_stiffness.")
    palm_stiffness: tuple[PalmStiffness, PalmStiffness] | None = Field(
        None, exclude_if=lambda value: value is None,
        description="Piloto de apoio articulado. Rigidez das palmas em N/m, na ordem dos atores. "
                    "Com este campo, compression controla o avanço dirigido de cada braço em frações de 20 mm.")
    captured_seconds: list[Annotated[float, Field(ge=0, le=7200)]] | None = Field(
        None, min_length=1, max_length=240, exclude_if=lambda value: value is None,
        description="Instantes originais das mãos por quadro-fonte da continuação. Uma amostra congela a pose.")
    point: Position = Field(description="Ponto de contato em metros nas coordenadas XYZ da cena.")
    start: Annotated[float, Field(ge=0)]
    touch: Annotated[float, Field(ge=0)]
    release: Annotated[float, Field(ge=0)]
    end: Annotated[float, Field(ge=0)]
    compression: Annotated[float, Field(ge=.05, le=.35)] = Field(
        description="Redução fracionária da espessura das palmas na compressão máxima.")

    @model_validator(mode="after")
    def directed_contact(self):
        if self.activation is not None and self.body_response != "supported":
            raise ValueError("Use body_response supported para o piloto bilateral.")
        if self.body_response == "recovery" and self.end-self.release < 1.2-1e-9:
            raise ValueError("Reserve ao menos 1,2 s entre a soltura e o fim para o passo de recuperação.")
        if self.body_response and not self.arm_response:
            raise ValueError("Use arm_response spring para ativar a reação do tronco.")
        if self.arm_response:
            if not self.palm_stiffness:
                raise ValueError("Informe palm_stiffness para ativar a reação dos braços.")
            if self.release - self.touch > 120:
                raise ValueError("Limite a pressão dinâmica a 120 segundos-fonte.")
        if self.actors[0] == self.actors[1]:
            raise ValueError("Escolha dois atores distintos para o contato entre palmas.")
        if not self.start < self.touch < self.release < self.end:
            raise ValueError("Use tempos-fonte em ordem crescente para início, toque, soltura e fim.")
        return self


class Animation(SceneData):
    frames: Annotated[int, Field(ge=1, le=1_800, strict=True)] = 120
    fps: Annotated[int, Field(ge=1, le=60, strict=True)] = 24
    camera_orbit: Angle = 0
    speed_windows: list[SpeedWindow] = Field(default_factory=list, max_length=60)
    editorial_reverse: EditorialReverse | None = Field(default=None, exclude_if=lambda value: value is None)

    @model_validator(mode="after")
    def ordered_windows(self):
        previous_end = 0
        duration = self.frames / self.fps
        for window in self.speed_windows:
            if window.start < previous_end or not window.start < window.end <= duration:
                raise ValueError("As janelas de velocidade devem estar em ordem, sem sobreposição e dentro da duração.")
            previous_end = window.end
        if (edit := self.editorial_reverse) and not edit.start_frame < edit.end_frame <= self.frames:
            raise ValueError("O reverso editorial precisa de pelo menos dois quadros dentro do take.")
        return self


class Palette(SceneData):
    terrain: Color | None = None
    foliage: Color | None = None
    accent: Color | None = None
    water: Color | None = None


class GroundKeyframe(SceneData):
    frame: SourceFrame
    position: GroundPosition
    # Bézier handles, absolute XY in metres (only with interpolation="bezier"). Segment i runs from position[i]
    # through handle_out[i] and handle_in[i + 1] to position[i + 1]; a missing handle lies on the straight line,
    # one third along the segment (see web/ground-path.js).
    # Omitted from scene.json when empty, so linear paths are written exactly as before Bézier existed.
    handle_in: GroundPosition | None = Field(None, exclude_if=lambda value: value is None)
    handle_out: GroundPosition | None = Field(None, exclude_if=lambda value: value is None)
    node_mode: NodeMode | None = Field(None, exclude_if=lambda value: value is None,
                                       description="smooth mantém as alças alinhadas; corner permite quina.")
    # Camera-only look offsets at this anchor. They are interpolated between anchors and added to the path-wide
    # aim_yaw/aim_pitch. Keeping them on the timed keyframe makes position and directed view one reversible cue.
    look_yaw: LookYaw = Field(0, exclude_if=lambda value: value == 0,
                              description="Giro local da câmera neste ponto, em graus, somado a aim_yaw (exige aim=path).")
    look_pitch: LookPitch = Field(0, exclude_if=lambda value: value == 0,
                                  description="Inclinação local neste ponto, em graus, somada a aim_pitch (exige aim=path).")
    height_offset: HeightOffset = Field(0, exclude_if=lambda value: value == 0,
                                        description="Correção de altura Y da câmera neste ponto, em metros, somada à "
                                                    "altura autoral. Positivo sobe, negativo desce. Vale nos dois modos de olhar.")


class GroundPath(SceneData):
    """XY on the floor, timed in source frames just like the other animation tracks."""

    interpolation: PathInterpolation = Field("linear", exclude_if=lambda value: value == "linear")
    keyframes: list[GroundKeyframe] = Field(min_length=2, max_length=128)
    # Cameras only. keep: the camera keeps its directed view while it travels (the original behaviour).
    # path: it turns to look along the route (its tangent), turned by aim_yaw and tilted by aim_pitch, in degrees.
    aim: PathAim = Field("keep", exclude_if=lambda value: value == "keep")
    aim_yaw: Annotated[float, Field(ge=-180, le=180)] = Field(0, exclude_if=lambda value: value == 0)
    aim_pitch: Annotated[float, Field(ge=-80, le=80)] = Field(0, exclude_if=lambda value: value == 0)

    @model_validator(mode="after")
    def has_travel(self):
        for previous, following in zip(self.keyframes, self.keyframes[1:]):
            if previous.frame >= following.frame or previous.position == following.position:
                raise ValueError("Use pontos consecutivos distintos, em quadros-fonte crescentes.")
        if self.interpolation == "linear" and any(
            key.handle_in is not None or key.handle_out is not None or key.node_mode is not None for key in self.keyframes
        ):
            raise ValueError("Alças e modo de ponto só valem em trajetórias interpolation=bezier.")
        if self.interpolation == "bezier":
            for key in self.keyframes[1:-1]:
                if key.node_mode != "smooth" or key.handle_in is None or key.handle_out is None:
                    continue
                incoming = (key.handle_in[0] - key.position[0], key.handle_in[1] - key.position[1])
                outgoing = (key.handle_out[0] - key.position[0], key.handle_out[1] - key.position[1])
                product = (incoming[0] ** 2 + incoming[1] ** 2) ** .5 * (outgoing[0] ** 2 + outgoing[1] ** 2) ** .5
                cross = incoming[0] * outgoing[1] - incoming[1] * outgoing[0]
                dot = incoming[0] * outgoing[0] + incoming[1] * outgoing[1]
                if product < 1e-12 or abs(cross) > product * 1e-6 or dot >= 0:
                    raise ValueError("Um ponto smooth precisa de alças alinhadas em lados opostos. Use corner para criar uma quina.")
        directed_keys = any(key.look_yaw or key.look_pitch for key in self.keyframes)
        if self.aim == "keep" and (self.aim_yaw or self.aim_pitch or directed_keys):
            raise ValueError("Giro e inclinação do olhar, gerais ou por ponto, só valem com aim=path.")
        return self


class RouteRedirect(SceneData):
    at: SourceFrame
    end: SourceFrame
    points: list[GroundPosition] = Field(min_length=1, max_length=128)

    @model_validator(mode="after")
    def valid_duration(self):
        if not self.end - self.at > 2:  # MIN_OFFSET_SPAN, defined further down: a shorter detour would be a jump
            raise ValueError("O desvio precisa de mais de 2 quadros-fonte depois do quadro inicial; "
                             "escolha um quadro mais cedo ou um take mais longo.")
        return self


def object_path_key(object_id: str) -> str:
    return "object:camera" if object_id == "camera" else object_id


class DepthSettings(SceneData):
    near: Annotated[float, Field(ge=.06, lt=210)] = .06
    far: Annotated[float, Field(gt=.06, le=210)] = 210
    invert: Annotated[bool, Field(strict=True)] = False
    glass: Literal["surface", "ignore"] = "surface"

    @model_validator(mode="after")
    def usable_range(self):
        if self.near>=self.far:raise ValueError("A profundidade exige perto < longe, dentro de 0,06–210 m da câmera.")
        return self


# Envelope the carry pilot is proven to sustain (UAL rig, web/rider.js + web/carry-motion.js). It comes
# from the sweeps recorded with tests/extreme-carry-visual.test.mjs: outside it the hand misses the grip (> 20 mm), the
# box is carried above the head, a leg crosses the support, or the actor steps into the released box.
CARRY_DEFAULT_LIFT = 0.04
CARRY_GRIP_ABOVE_TOP = 0.105   # grip height above the box top (carryHandle)
CARRY_GRIP_RANGE = (1.10, 1.37)  # grip height + lift, in metres
CARRY_BOX_SIZE = {0: (0.24, 0.34), 1: (0.24, 0.34), 2: (0.12, 0.30)}  # box width, depth, height
CARRY_DISTANCE_MAX = 2.0        # longer walks end with the closing step inside the released box (3 of 603 samples at 2.27-2.52 m)
CARRY_SUPPORT_TOP_MIN = 0.78    # lower boxes meet the swinging thigh and knee
CARRY_BOX_DX = (0.0, 0.36)      # box centre ahead of the actor
CARRY_REACH = 0.575             # grip point to actor, in plan (grip = box centre - 0.24 w ahead, + 0.20 d towards the actor)
CARRY_SIDE_CORRIDOR = 0.34      # support face to the walking line
CARRY_LEAD, CARRY_TOE, CARRY_GAP_LIMIT = 0.34, 0.22, -0.08  # carry lead matches web/carry-motion.js


def carry_release_gap(carry, box) -> float:
    """Estimate clearance (m) before adding the release lead from the carry path."""
    span = carry.stop_at - carry.walk_at
    u = max(0.0, min(1.0, (carry.release_at - carry.walk_at) / span))
    speed = carry.distance * 6 * u * (1 - u) / span
    fall = math.sqrt(2 * (box.location[2] + carry.lift) / 9.81)
    advance = speed * fall + speed * speed / (2 * 0.8 * 9.81)
    return CARRY_LEAD - box.scale[0] / 2 + advance - carry.distance * (1 - u * u * (3 - 2 * u)) - CARRY_TOE


def carry_geometry_error(carry, actor, support, box) -> str | None:
    """Why the pilot cannot carry this box, in words that say what to change; None when it is inside the envelope."""
    model = actor.actor.model
    if actor.scale[0] != 1:
        return "Use o manequim UAL na escala original (1, 1, 1) para os pontos de alcance e apoio medidos neste piloto."
    if abs(support.location[2]) > 1e-5:
        return "A base do apoio deve tocar o piso. Use z = 0 e ajuste a altura do apoio pela escala vertical."
    dx, dy = box.location[0] - actor.location[0], box.location[1] - actor.location[1]
    for axis, name in enumerate(("largura", "profundidade", "altura")):
        low, high = CARRY_BOX_SIZE[axis]
        if not low <= box.scale[axis] <= high:
            return f"A {name} da caixa ({box.scale[axis]:.2f} m) precisa ficar entre {low:.2f} e {high:.2f} m para a pega do piloto."
    if carry.distance > CARRY_DISTANCE_MAX:
        return (f"A caminhada de {carry.distance:.2f} m passa do que o piloto sustenta ({CARRY_DISTANCE_MAX:.2f} m): o passo de "
                "fechamento invade a caixa solta. Reduza distance.")
    if box.location[2] < CARRY_SUPPORT_TOP_MIN:
        return (f"O topo do apoio fica a {box.location[2]:.2f} m; abaixo de {CARRY_SUPPORT_TOP_MIN:.2f} m a coxa e o joelho do "
                "passo atravessam a caixa carregada. Levante o apoio.")
    grip = box.location[2] + box.scale[2] + CARRY_GRIP_ABOVE_TOP
    low, high = CARRY_GRIP_RANGE[0], CARRY_GRIP_RANGE[1] - carry.lift
    if not low <= grip <= high:
        return (f"A pega fica a {grip:.2f} m (topo do apoio + altura da caixa + 0,105 m). Para o manequim UAL {model} ela precisa "
                f"ficar entre {low:.2f} e {high:.2f} m: abaixo o braço não alcança, acima a caixa passa da cabeça. "
                "Ajuste a altura do apoio ou da caixa, ou reduza carry.lift.")
    if dy >= 0 or not CARRY_BOX_DX[0] <= dx <= CARRY_BOX_DX[1] or math.hypot(dx - 0.24 * box.scale[0], dy + 0.20 * box.scale[1]) > CARRY_REACH:
        return (f"A caixa está a {dx:.2f} m à frente e {-dy:.2f} m ao lado do ator. O alcance comprovado exige a caixa entre "
                f"{CARRY_BOX_DX[0]:.2f} e {CARRY_BOX_DX[1]:.2f} m à frente, no lado de y menor que o do ator, a pega a no máximo "
                f"{CARRY_REACH:.2f} m dele em planta. Mova o apoio.")
    face = actor.location[1] - support.location[1] - support.scale[1] / 2
    if face < CARRY_SIDE_CORRIDOR:
        return (f"A face do apoio fica a {face:.2f} m do eixo da caminhada, mas o corredor lateral exige {CARRY_SIDE_CORRIDOR:.2f} m. "
                "Afaste o apoio (y menor) ou reduza a profundidade dele.")
    gap = carry_release_gap(carry, box)
    if gap < CARRY_GAP_LIMIT:
        return (f"Na soltura o ator ainda pisaria na caixa (folga estimada {gap:.2f} m, mínimo {CARRY_GAP_LIMIT:.2f} m). "
                "Solte mais perto de stop_at, ou aumente stop_at - walk_at, ou reduza a distância.")
    return None


class PhysicsCarry(SceneData):
    actor: Slug
    support: Slug
    reach_at: Annotated[float, Field(ge=0, le=9)]
    grab_at: Annotated[float, Field(gt=0, le=9)]
    walk_at: Annotated[float, Field(gt=0, le=9)]
    release_at: Annotated[float, Field(gt=0, le=9)]
    stop_at: Annotated[float, Field(gt=0, le=9)]
    distance: Annotated[float, Field(gt=0, le=3)]
    # An absent lift identifies early revisions, whose recorded release used the old path.
    lift: Annotated[float, Field(ge=0.02, le=0.12)] | None = Field(None, exclude_if=lambda value: value is None)

    @model_validator(mode="after")
    def validate_timing(self):
        if not self.reach_at < self.grab_at < self.walk_at < self.release_at < self.stop_at:
            raise ValueError("Ordene alcance, pega, caminhada, soltura e parada.")
        return self


OffsetAxis = Annotated[float, Field(ge=-1000, le=1000, allow_inf_nan=False)]
OffsetXY = tuple[OffsetAxis, OffsetAxis]
MIN_OFFSET_SPAN = 2  # source frames: a shorter correction would be a jump, not a transition
OBJECT_SPEED_MAX_WINDOWS = 12  # individual rhythm: windows per object
OBJECT_SPEED_MAX_OBJECTS = 16  # ... and objects with a rhythm of their own in one scene


class MotionOffset(SceneData):
    """A temporary XY correction of where an object is, in metres, over an interval of SOURCE frames.

    Before start_frame and after end_frame the object is exactly where it was; the engine eases the offset in and out
    (web/scene.js), so a car on the wrong route can be brought back without redrawing its whole path.
    """

    start_frame: SourceFrame
    end_frame: SourceFrame
    offset: OffsetXY

    @model_validator(mode="after")
    def has_span(self):
        if not self.end_frame - self.start_frame > MIN_OFFSET_SPAN:
            raise ValueError(f"O ajuste precisa durar mais de {MIN_OFFSET_SPAN} quadros-fonte para ser uma transição contínua.")
        return self


class PoseEvent(SceneData):
    """An absolute pose for a static piece from this SOURCE frame on: before `at` it is where it was authored, from `at`
    on it holds this pose. The change is an event of the world, not an offset; it replaces nothing before `at`."""

    at: SourceFrame
    location: Position
    rotation_z: Angle = 0


class FallDrive(SceneData):
    arms: float = Field(default=.5, ge=0, le=1)
    legs: float = Field(default=.5, ge=0, le=1)
    trunk: float = Field(default=.5, ge=0, le=1)


class FallTrack(SceneData):
    outcome: Literal["fall","step"] = "fall"
    walk: tuple[float, bool]
    frames: list[Annotated[list[Annotated[float, Field(ge=-2000, le=2000)]], Field(min_length=119, max_length=119)]] = Field(min_length=2, max_length=721)


    @model_validator(mode="after")
    def rotations(self):
        for row in self.frames:
            for i in range(3,119,7):
                if abs(math.hypot(*row[i:i+4])-1) > .001:
                    raise ValueError("Orientação inválida na trilha de queda.")
        return self


class BodyFall(SceneData):
    actor: Slug
    at: float = Field(ge=.05, le=12)
    activation: float = Field(default=.5, ge=0, le=1)
    friction: float = Field(default=.8, ge=0, le=2)
    foot: Literal["L", "R"] = "R"
    drive: FallDrive | None = None
    allow_step: bool = False
    track: FallTrack | None = None
    captured_seconds: list[Annotated[float, Field(ge=0, le=12)]] | None = Field(None,min_length=1,max_length=240)


class PairPoses(SceneData):
    model: ActorModel | None = Field(None, exclude_if=lambda v: v is None)
    frames: list[Annotated[list[Annotated[float, Field(ge=-2000, le=2000)]],
                           Field(min_length=119, max_length=119)]] = Field(min_length=2, max_length=721)

    @model_validator(mode="after")
    def check_rotations(self):
        for row in self.frames:
            for i in range(3, 119, 7):
                if abs(math.hypot(*row[i:i+4]) - 1) > .001:
                    raise ValueError("Orientação inválida na interação corporal.")
        return self


class MultiContact(SceneData):
    stiffness: tuple[Annotated[float, Field(ge=250, le=12000)], Annotated[float, Field(ge=250, le=12000)]] = (2400, 2400)
    damping: UnitInterval = .5
    static_friction: float = Field(.8, ge=0, le=2)
    dynamic_friction: float = Field(.55, ge=0, le=2)
    gesture: Literal["palms", "brace"] = "palms"
    release: float | None = Field(None, gt=0, le=12)

    @model_validator(mode="after")
    def check_friction(self):
        if self.dynamic_friction > self.static_friction:
            raise ValueError("O atrito dinâmico deve ser menor ou igual ao estático.")
        return self


class RegionContact(SceneData):
    model_config = ConfigDict(extra="allow", allow_inf_nan=False)
    id: str
    a: str
    b: str
    point: tuple[float, float, float]
    normal: tuple[float, float, float]
    depth_m: tuple[Annotated[float, Field(ge=0, le=.05)], Annotated[float, Field(ge=0, le=.05)]]
    force_n: float = Field(ge=0)
    tangent_n: float = Field(ge=0)
    state: str


class ContactEvent(SceneData):
    model_config = ConfigDict(extra="allow", allow_inf_nan=False)
    tick: int = Field(ge=0, le=11520)
    id: str
    kind: str


class PairSample(SceneData):
    contacts: list[RegionContact] = Field(default_factory=list, exclude_if=lambda v: not v)
    floor_m: tuple[float, float] = (0, 0)
    palm_force_n: float = Field(0, ge=0)
    palm_m: tuple[Annotated[float, Field(ge=0, le=.004)], Annotated[float, Field(ge=0, le=.004)]] = (0, 0)
    phases: tuple[Literal["support", "step", "fall"], Literal["support", "step", "fall"]]
    force_n: float = Field(ge=0)
    impulse_ns: float  # Signed projection along the pair axis.
    penetration_m: float = Field(ge=0)


class PairTrack(SceneData):
    events: list[ContactEvent] = Field(default_factory=list, exclude_if=lambda v: not v)
    model_config = ConfigDict(serialize_by_alias=True)
    schema_version: Literal[1] = Field(1, alias="schema")
    at: float | None = Field(None, exclude_if=lambda v: v is None)
    push_profile: dict[str, float] = Field(default_factory=dict)
    tick_hz: Literal[240, 480, 960] = 240
    sample_hz: Literal[60] = 60
    point: tuple[float, float, float] = (0, 0, 1.32)
    axis: tuple[float, float, float] = (1, 0, 0)
    tracks: dict[Slug, PairPoses] = Field(min_length=2, max_length=2)
    samples: list[PairSample] = Field(min_length=2, max_length=721)
    metrics: dict = Field(default_factory=dict)
    digest: str = ""


class MovementCue(SceneData):
    actor: Slug
    at: float = Field(gt=0, le=12)


class KneelCue(MovementCue):
    foot: Literal["L", "R"] = "L"


class TripCue(MovementCue):
    foot: Literal["L", "R"]
    duration: float = Field(.18, ge=.03, le=.5)
    force: float = Field(400, ge=50, le=1000)


class Assistance(SceneData):
    helper: Slug
    target: Slug
    gesture: Literal["brace", "grip", "under"] = "brace"
    delay: float = Field(.15, ge=.15, le=3)


class Locomotion(SceneData):
    control: Literal["dynamic", "hybrid"] = Field("dynamic", exclude_if=lambda v: v == "dynamic")
    trip: TripCue | None = None
    assist: Assistance | None = None
    kneel: KneelCue | None = None
    rise: MovementCue | None = None
    resume_route: bool = False


class MotionSample(SceneData):
    authority: Literal["reference", "physics"] | None = Field(None, exclude_if=lambda v: v is None)
    model_config = ConfigDict(extra="allow", allow_inf_nan=False)
    phases: list[Slug]
    floor_m: list[Annotated[float, Field(ge=0)]]
    force_n: float = Field(0, ge=0)
    impulse_ns: float = 0
    penetration_m: float = Field(0, ge=0)


class MotionTrack(SceneData):
    model_config = ConfigDict(extra="allow", allow_inf_nan=False, serialize_by_alias=True)
    schema_version: Literal[2] = Field(alias="schema")
    at: float
    tick_hz: Literal[960]
    sample_hz: Literal[60]
    tracks: dict[Slug, PairPoses] = Field(min_length=1, max_length=2)
    samples: list[MotionSample] = Field(min_length=2, max_length=721)
    events: list[dict] = Field(default_factory=list)
    metrics: dict
    digest: str = ""


class MovingBodies(SceneData):
    actors: list[Slug] = Field(min_length=1, max_length=2)
    locomotion: Locomotion
    at: float = Field(1, gt=0, lt=12)
    friction: float = Field(.8, ge=.1, le=2)
    activation: list[UnitInterval] = Field(default_factory=list, max_length=2)
    allow_step: list[bool] = Field(default_factory=list, max_length=2)
    captured_seconds: list[Annotated[float, Field(ge=0, le=12)]] | None = Field(
        None, min_length=1, max_length=240, exclude_if=lambda v: v is None)
    track: MotionTrack | None = Field(None, exclude_if=lambda v: v is None)

    @model_validator(mode="after")
    def validate_motion(self):
        n = len(self.actors)
        if not self.activation:
            self.activation = [1.] * n
        if not self.allow_step:
            self.allow_step = [True] * n
        if n != len(set(self.actors)) or len(self.activation) != n or len(self.allow_step) != n:
            raise ValueError("Use atores distintos e um valor de activation e allow_step por ator.")
        motion = self.locomotion
        if motion.assist and (n != 2 or {motion.assist.target, motion.assist.helper} != set(self.actors)):
            raise ValueError("O amparo exige dois participantes distintos.")
        if motion.trip and motion.kneel:
            raise ValueError("Escolha tropeço ou ajoelhamento na mesma janela.")
        trigger = motion.trip or motion.kneel
        if motion.rise and (not trigger or motion.rise.at <= trigger.at or motion.rise.actor != trigger.actor):
            raise ValueError("A elevação deve seguir a descida do mesmo ator.")
        if motion.assist and (not trigger or trigger.actor != motion.assist.target):
            raise ValueError("O alvo da ajuda precisa ser quem tropeça ou se ajoelha.")
        for cue in (trigger, motion.rise):
            if cue and (cue.actor not in self.actors or cue.at < self.at):
                raise ValueError("Evento de locomoção fora da janela ou com ator desconhecido.")
        if self.track:
            t = self.track
            if (t.at != self.at or set(t.tracks) != set(self.actors)
                    or any(len(a.frames) != len(t.samples) for a in t.tracks.values())
                    or any(len(s.phases) != n or len(s.floor_m) != n for s in t.samples)):
                raise ValueError("A trilha de locomoção está fora de sincronia.")
            previous = 0
            for event in t.events:
                tick = event.get("tick")
                shared = (motion.control == "hybrid" and event.get("kind") == "physics_start"
                          and "id" not in event)
                if (type(tick) is not int or not previous <= tick <= (len(t.samples)-1)*16
                        or (not shared and event.get("id") not in self.actors) or not isinstance(event.get("kind"), str)):
                    raise ValueError("Evento inválido ou fora da trilha de locomoção.")
                previous = tick
            if motion.control == "hybrid":
                starts = [e["tick"] for e in t.events if e["kind"] == "physics_start"]
                if len(starts) > 1:
                    raise ValueError("A trilha híbrida permite uma única entrada na física.")
                for i, sample in enumerate(t.samples):
                    physical = bool(starts) and i * t.tick_hz >= starts[0] * t.sample_hz
                    if sample.authority != ("physics" if physical else "reference"):
                        raise ValueError("Origem da pose incompatível com a troca de controle.")
        return self


class BodyInteraction(SceneData):
    multicontact: MultiContact | None = Field(None, exclude_if=lambda v: v is None)
    actors: tuple[Slug, Slug]
    at: float = Field(default=1, gt=0, lt=12)
    activation: tuple[UnitInterval, UnitInterval] = (1, .5)
    allow_step: tuple[bool, bool] = (False, True)
    push: float = Field(default=100, ge=0, le=450)
    friction: float = Field(default=.8, ge=.1, le=2)
    captured_seconds: list[Annotated[float, Field(ge=0, le=12)]] | None = Field(
        None, min_length=1, max_length=240, exclude_if=lambda value: value is None)
    track: PairTrack | None = Field(None, exclude_if=lambda value: value is None)


class DirectedCut(SceneData):
    """Flat window into the original performance. No scene or previous cut is embedded."""
    animation: Animation
    frame: Annotated[int, Field(strict=True, ge=1, le=1800)]
    timeline: Literal["video", "scene"]
    mode: Literal["pose", "motion"]
    frames: Annotated[int, Field(strict=True, ge=1, le=1800)]

    @model_validator(mode="before")
    @classmethod
    def numeric_orbit(cls, data):
        animation = data.get("animation") if isinstance(data, dict) else None
        if isinstance(animation, dict) and type(animation.get("camera_orbit", 0)) not in (int, float):
            raise ValueError("A órbita da câmera na origem do recorte precisa ser numérica.")
        return data

    def at(self, frame):
        return self.frame if self.mode == "pose" else self.frame + (frame - 1)


class SceneDirection(Direction):
    continuation: DirectedCut | None = Field(None, exclude_if=lambda value: value is None)

    @model_validator(mode="before")
    @classmethod
    def accept_authored_direction(cls, value):
        # Existing callers can pass the standalone choreography_spec model.
        return value.model_dump() if type(value) is Direction else value


class SceneSpec(SceneData):
    name: Slug
    seed: Annotated[int, Field(ge=0, le=4_294_967_295, strict=True)] = 1
    preset: Preset = "studio"
    width: Width = 960
    height: Height = 540
    lighting: Lighting = "clay"
    light_rig: LightRig | None = Field(None, exclude_if=lambda value: value is None)
    scenery: Scenery | None = Field(None, exclude_if=lambda value: value is None)
    sky_color: Color | None = None
    fog_density: Annotated[float, Field(ge=0, le=0.05)] | None = None
    appearance: AppearanceMode = Field("color", description="Aparência base da cena, independente da iluminação; itens podem manter exceções Clay/Color.")
    insertion_appearance: InsertionAppearance = Field("ask", description="ask pergunta Clay/Color ao inserir cada item. Use clay ou color somente quando o usuário definir uma regra para as próximas inserções.")
    animation: Animation = Field(default_factory=Animation)
    camera: Camera | None = None
    cameras: list[NamedCamera] = Field(default_factory=list, max_length=15)
    active_camera: Slug | None = None
    palette: Palette = Field(default_factory=Palette)
    objects: list[SceneObject] = Field(default_factory=list, max_length=250)
    ground_paths: dict[PathTarget, GroundPath] = Field(default_factory=dict)
    route_redirects: dict[Slug, Annotated[list[RouteRedirect], Field(min_length=1, max_length=16)]] = Field(
        default_factory=dict, exclude_if=lambda value: not value, max_length=64)
    architecture: ArchitectureRecord | None = Field(None, exclude_if=lambda value: value is None)
    crowds: dict[Slug, CrowdRecord] = Field(default_factory=dict, exclude_if=lambda value: not value, max_length=8)
    choreography: ChoreographyRecord | None = Field(None, exclude_if=lambda value: value is None)
    direction: SceneDirection | None = Field(None, exclude_if=lambda value: value is None)
    depth: "DepthSettings | None" = Field(None, exclude_if=lambda value: value is None)
    physics_drop: Slug | None = Field(None, exclude_if=lambda value: value is None, description="ID da caixa na prova de física em estúdio.")
    physics_carry: PhysicsCarry | None = Field(None, exclude_if=lambda value: value is None)
    prop_resume: dict[Slug, VehicleResume] = Field(default_factory=dict, exclude_if=lambda value: not value)
    vehicle_resume: dict[Slug, VehicleResume] = Field(default_factory=dict, exclude_if=lambda value: not value)
    flight: Flight | None = Field(None, exclude_if=lambda value: value is None)
    soft_contact: SoftContact | None = Field(None, exclude_if=lambda value: value is None)
    body_interaction: BodyInteraction | MovingBodies | None = Field(None, exclude_if=lambda value: value is None)
    fall: BodyFall | None = Field(None, exclude_if=lambda value: value is None)
    motion_offsets: dict[Slug, Annotated[list[MotionOffset], Field(min_length=1, max_length=16)]] = Field(
        default_factory=dict, exclude_if=lambda value: not value, max_length=64,
        description="Ajustes temporais de posição por objeto, em quadros-fonte, ordenados e sem sobreposição.")
    pose_events: dict[Slug, Annotated[list[PoseEvent], Field(min_length=1, max_length=16)]] = Field(
        default_factory=dict, exclude_if=lambda value: not value, max_length=64,
        description="Poses absolutas de peças estáticas a partir de um quadro-fonte, em ordem estrita.")
    object_speed_windows: dict[Slug, Annotated[list[SpeedWindow], Field(min_length=1, max_length=OBJECT_SPEED_MAX_WINDOWS)]] = Field(
        default_factory=dict, exclude_if=lambda value: not value, max_length=OBJECT_SPEED_MAX_OBJECTS,
        description="Ritmo individual por objeto: janelas em SEGUNDOS-FONTE globais ((quadro-fonte − 1) / fps), ordenadas e "
                    "sem sobreposição. O relógio local é a mesma integral das janelas globais aplicada ao quadro-fonte global. "
                    "Exceção dirigida: não vale no perfil Realista, que tem relógio comum.")
    # A preference, not a claim about the scene: rearranging the objects leaves it on and merely without effect.
    vehicle_impact_response: bool = Field(
        False, strict=True, exclude_if=lambda value: not value,
        description="Opt-in: depois do contato com um sólido, o carro dirigido passa a seguir a física simulada. "
                    "Numa cena com perfil de mundo ou exceção, é sempre o valor efetivo (derivado, não escolhido aqui).")
    world_profile: WorldProfile = Field(
        "studio", exclude_if=lambda value: value == "studio",
        description="Perfil de mundo: define o padrão das regras. studio, cartoon e fantasy deixam a reação do carro desligada "
                    "e realistic a liga. Sem perfil nem exceção, vale o vehicle_impact_response salvo na cena.")
    world_rule_overrides: WorldRuleOverrides = Field(
        default_factory=dict, exclude_if=lambda value: not value, max_length=1,
        description="Exceções explícitas às regras do perfil. Uma chave ausente segue o perfil; a exceção sempre vence.")

    @model_validator(mode="after")
    def derived_world_rules(self):
        """The legacy flag is what the solver and the monitor read, so a configured scene keeps it equal to the rule
        the profile and the overrides resolve to. An unconfigured scene keeps its own flag untouched."""
        if world_configured(self):
            self.vehicle_impact_response = self.world_rule_overrides.get(
                "vehicle_impact_response", PROFILE_VEHICLE_RESPONSE.get(self.world_profile, False))
        return self

    @model_validator(mode="after")
    def validate_seat_exit(self):
        bindings = [o for o in self.objects if o.actor and o.actor.seat_exit]
        if not bindings:
            return self
        from scripts.ual_seat import VARIANT, read_exit
        if len(bindings) != 1 or self.preset != "studio":
            raise ValueError("Sitting_Exit exige um único vínculo no estúdio.")
        obj = bindings[0]
        actor = obj.actor
        action = actor.seat_exit
        if action.clip != VARIANT:
            raise ValueError("Sitting_Exit exige a origem in_place e o SHA-256 autorizados.")
        if not action.first < action.last <= self.animation.frames or self.animation.speed_windows:
            raise ValueError("Intervalo de Sitting_Exit inválido ou com velocidade alterada.")
        if (actor.model != "universal_pro" or actor.motion or actor.pose != "standing"
                or actor.gait != "walk" or obj.captured_walk or obj.scale != (1, 1, 1)
                or self.body_interaction or self.soft_contact
                or self.physics_carry or self.fall):
            raise ValueError("Sitting_Exit exige universal_pro em escala original e controle exclusivo.")
        parts = {action.seat, action.back, action.left_arm, action.right_arm, action.floor}
        items = {o.id: o for o in self.objects}
        if len(parts) != 5 or any(k not in items or items[k].kind != "cube" for k in parts):
            raise ValueError("Sitting_Exit exige cinco superfícies cúbicas distintas por ID.")
        if self.direction:
            if (self.direction.continuation or any(b.actor == obj.id for b in self.direction.bindings)
                    or any(p.actor == obj.id and hasattr(p, "clip") and
                           (p.channel != "upper_body" or p.interval.first <= action.last)
                           for p in self.direction.performances)):
                raise ValueError("Sitting_Exit só permite atuação superior após a saída.")
        if self.choreography:
            action.validate_fixed_targets(obj.id, self.choreography.plan, self.choreography.tracks)
        for key in parts | {obj.id}:
            item = items[key]
            if self.flight and self.flight.object_id == key:
                raise ValueError("Sitting_Exit não permite voo do ator ou de uma superfície vinculada.")
            if (item.keyframes or item.pitch or item.roll or item.project_asset or key == self.physics_drop
                    or key in self.pose_events or key in self.motion_offsets or key in self.object_speed_windows
                    or key in self.ground_paths or "object:" + key in self.ground_paths):
                raise ValueError(f"Sitting_Exit exige marca estática e horizontal em {key}.")
        floor = items[action.floor]
        if abs(floor.location[2] + floor.scale[2] - obj.location[2]) > 1e-6:
            raise ValueError("Sitting_Exit exige marca na altura do piso.")
        read_exit()
        return self

    @model_validator(mode="after")
    def directed_walks(self, info: ValidationInfo):
        if not self.direction or not self.choreography:
            self.validate_camera_events(None)
        if self.direction is not None:
            # The compiler imports the scene types. Resolve it only for opted-in scenes.
            from choreography import compile_choreography, validate_direction, verify_directed_assets
            if self.choreography is None:
                validate_direction(self, None)
            else:
                record = self.choreography
                compiled = compile_choreography(self, record.plan, record)
                if record.tracks and record.tracks != compiled.tracks:
                    raise ValueError("direction/1 exige trilhas recompiladas a partir dos eventos protegidos.")
                self.choreography = compiled
                verify_directed_assets(self, (info.context or {}).get("verified_clips"))
        return self

    def validate_camera_events(self, plan):
        """Validate the proposed score, never the tracks from a previous revision."""
        for camera in self.cameras:
            move = camera.event_move
            if not move:
                continue
            from paths import round_half_up, source_frame_at
            events = plan.events if plan else []
            event = next((e for e in events if e.id == move.event), None)
            if not self.direction or not event:
                raise ValueError(f"Movimento de {camera.id} exige o evento dirigido {move.event}.")
            key = "camera:" + camera.id
            lock = plan.continuity
            if move.kind == "zoom" and lock.camera == key and lock.fixed_lens is not None:
                raise ValueError("Zoom incompatível com a lente fixa do contrato.")
            if (self.animation.camera_orbit or key in self.ground_paths
                    or camera.keyframes or any(cue.target == key for e in events for cue in e.cues)):
                raise ValueError(f"Controle concorrente da câmera {camera.id}.")
            end = event.setup_at + move.duration_s
            first = 1 + event.setup_at * self.animation.fps
            last = 1 + end * self.animation.fps
            if (end > event.resolve_at + 1e-9 or last > self.animation.frames + 1e-9
                    or round_half_up(source_frame_at(last, self.animation))
                    <= round_half_up(source_frame_at(first, self.animation))):
                raise ValueError(f"Janela de câmera inválida no evento {move.event}.")

    @model_validator(mode="after")
    def unique_objects(self):
        camera_ids = {camera.id for camera in self.cameras}
        if len(camera_ids) != len(self.cameras):
            raise ValueError("Cada câmera adicional precisa de um ID único.")
        if self.active_camera is not None and self.active_camera not in camera_ids:
            raise ValueError("A câmera ativa precisa existir em cameras. Use null para a câmera principal.")
        if len({obj.id for obj in self.objects}) != len(self.objects):
            raise ValueError("Cada objeto precisa de um id único na cena.")
        if sum(len(part.vertices) for obj in self.objects for part in obj.parts) > 64_000:
            raise ValueError("Use até 64.000 vértices somando todas as malhas autorais da cena.")
        objects_by_id = {obj.id: obj for obj in self.objects}
        for key in self.prop_resume:
            obj = objects_by_id.get(key)
            events = self.pose_events.get(key)
            if (not self.vehicle_resume or not obj or obj.kind not in IMPACT_SOLIDS
                    or not events or events[0].at != 1):
                raise ValueError("A peça retomada exige um evento físico no primeiro quadro e um carro retomado.")
        if self.vehicle_resume:
            if (self.preset != "studio" or not self.vehicle_impact_response or self.choreography
                    or self.physics_drop or self.physics_carry or self.flight):
                raise ValueError("Retomar carros exige Estúdio com reação ligada e sem outra simulação.")
            for key in self.vehicle_resume:
                car = objects_by_id.get(key)
                if (not car or car.kind != "car" or car.keyframes or object_path_key(key) in self.ground_paths
                        or key in self.motion_offsets or key in self.route_redirects):
                    raise ValueError("O carro retomado precisa existir sem rota, ajustes ou keyframes.")
                if state := self.vehicle_resume[key].state:
                    # The saved pose, advanced by the lead, is where the car stands in this scene (engine axes: y up).
                    if self.vehicle_resume[key].lead_ticks > 240 / self.animation.fps + 1:
                        raise ValueError("O estado salvo da retomada está mais de um quadro antes do corte.")
                    lead = self.vehicle_resume[key].lead_ticks / 240
                    # Coarse gate (the impact simulation checks frame 1 exactly): speed, spin and up to 200 g over the lead.
                    reach = (math.hypot(*state[7:10]) + 10 * math.hypot(*state[10:])) * lead + 1000 * lead ** 2 + .05
                    if math.dist((state[0], -state[2], state[1]), car.location) > reach:
                        raise ValueError("O estado salvo da retomada não confere com a posição do carro. Capture o corte de novo.")
        if isinstance(self.body_interaction, MovingBodies):
            pair = self.body_interaction
            duration = (self.animation.frames - 1) / self.animation.fps
            if (self.preset != "studio" or set(pair.actors) != set(objects_by_id)
                    or self.soft_contact or self.fall or self.flight or self.physics_drop or self.physics_carry
                    or self.choreography or self.object_speed_windows or self.architecture or self.crowds
                    or self.pose_events or self.motion_offsets or self.route_redirects):
                raise ValueError("Use somente os participantes da locomoção no Estúdio.")
            for obj in self.objects:
                if (obj.kind != "actor" or not obj.actor
                        or obj.actor.pose != "standing" or obj.actor.motion or obj.actor.seated_action
                        or obj.captured_walk or object_path_key(obj.id) in self.ground_paths
                        or obj.pitch or obj.roll or obj.location[2] or obj.scale != (1, 1, 1)
                        or obj.interpolation != "linear" or len(obj.keyframes) > 1
                        or any(k.location[2] or k.pitch or k.roll or k.rotation_z not in (None, obj.rotation_z)
                               for k in obj.keyframes)):
                    raise ValueError("Use manequim UAL no piso com uma trajetória linear e orientação fixa.")
                if pair.track and pair.track.tracks[obj.id].model != obj.actor.model:
                    raise ValueError("Modelo incompatível com a trilha de locomoção.")
            if pair.captured_seconds:
                if (not pair.track or len(pair.captured_seconds) not in (1, self.animation.frames)
                        or max(pair.captured_seconds) > pair.at + (len(pair.track.samples)-1)/60 + 1e-6):
                    raise ValueError("A continuação exige a trilha e o relógio originais.")
            elif not pair.at < duration <= 12 or any(c and c.at >= duration for c in
                    (pair.locomotion.trip, pair.locomotion.kneel, pair.locomotion.rise)):
                raise ValueError("Use até 12 segundos e inicie cada evento antes do fim da cena.")
        elif pair := self.body_interaction:
            if (self.preset != "studio" or len(self.objects) != 2 or set(pair.actors) != set(objects_by_id)
                    or len(set(pair.actors)) != 2 or self.soft_contact or self.fall or self.flight
                    or self.physics_drop or self.physics_carry or self.choreography or self.object_speed_windows
                    or self.architecture or self.crowds or self.pose_events or self.motion_offsets or self.route_redirects):
                raise ValueError("A interação corporal exige dois atores distintos no Estúdio, sem outras simulações.")
            for actor_id in pair.actors:
                obj = objects_by_id[actor_id]
                if (obj.kind != "actor" or not obj.actor
                        or obj.actor.pose != "standing" or obj.actor.motion or obj.actor.seated_action
                        or obj.captured_walk or obj.keyframes or object_path_key(actor_id) in self.ground_paths
                        or obj.pitch or obj.roll or obj.location[2] or obj.scale != (1, 1, 1)):
                    raise ValueError("Use dois manequins UAL em pé no piso, sem rotas ou animações individuais.")
            a, b = (objects_by_id[key] for key in pair.actors)
            if (a.rotation_z % 360 or b.rotation_z % 360 != 180 or a.location[1] != b.location[1]
                    or abs(b.location[0] - a.location[0] - .72) > 1e-6):
                raise ValueError("Posicione o par frente a frente em X, a 0,72 m, com rotações 0 e 180 graus.")
            duration = (self.animation.frames - 1) / self.animation.fps
            if pair.track and (
                    pair.track.at is not None and pair.track.at != pair.at
                    or any(t.model and t.model != objects_by_id[key].actor.model
                           for key,t in pair.track.tracks.items() if key in pair.actors)):
                raise ValueError("A trilha da dupla precisa corresponder aos modelos e ao início da interação.")
            if pair.multicontact and pair.multicontact.release is not None and not pair.captured_seconds:
                if not pair.at < pair.multicontact.release <= duration:
                    raise ValueError("A soltura deve ocorrer após o início do contato e dentro da cena.")
            if pair.track:
                ticks = [event.tick for event in pair.track.events]
                if ticks != sorted(ticks) or (ticks and ticks[-1]*60 > (len(pair.track.samples)-1)*pair.track.tick_hz):
                    raise ValueError("Eventos de contato fora da ordem ou duração da trilha.")
                for sample in pair.track.samples:
                    if len({c.id for c in sample.contacts}) != len(sample.contacts):
                        raise ValueError("Contato duplicado na mesma amostra.")
            if pair.push > .9 * pair.friction * 70 * 9.81:
                raise ValueError("A pressão excede o atrito disponível. Reduza push ou aumente friction.")
            if pair.captured_seconds:
                if (not pair.track or len(pair.captured_seconds) not in (1, self.animation.frames)
                        or max(pair.captured_seconds) > pair.at + (len(pair.track.samples)-1)/60 + 1e-6):
                    raise ValueError("A continuação exige os tempos e as duas trilhas originais.")
            elif not pair.at < duration <= 12:
                raise ValueError("Inicie a interação antes do último quadro. A duração máxima é de 12 segundos.")
            if pair.track and (set(pair.track.tracks) != set(pair.actors) or any(
                    len(t.frames) != len(pair.track.samples) for t in pair.track.tracks.values())):
                raise ValueError("As duas trilhas e os contatos precisam estar sincronizados.")
        if fall := self.fall:
            body = objects_by_id.get(fall.actor)
            if (self.preset != "studio" or len(self.objects)!=1 or self.soft_contact or self.flight
                    or self.physics_carry or self.physics_drop or self.choreography or self.object_speed_windows
                    or not body or body.kind!="actor" or not body.actor
                    or body.actor.pose!="standing" or body.actor.motion or body.actor.seated_action):
                raise ValueError("Use um manequim UAL em pé, sozinho no Estúdio para a queda.")
            duration = (self.animation.frames-1)/self.animation.fps
            if fall.captured_seconds:
                if (not fall.track or len(fall.captured_seconds) not in (1,self.animation.frames)
                        or max(fall.captured_seconds)>fall.at+(len(fall.track.frames)-1)/60+1e-6):
                    raise ValueError("A continuação precisa da trilha original da queda.")
            elif not fall.at < duration <= 12:
                raise ValueError("Escolha um instante antes do fim da queda em uma cena de até 12 s.")
        if contact := self.soft_contact:
            self.validate_soft_contact(contact, objects_by_id)
        if flight := self.flight:
            body = objects_by_id.get(flight.object_id)
            if self.preset != "studio" or self.architecture or self.crowds or self.choreography or self.physics_drop or self.physics_carry:
                raise ValueError("O voo piloto usa piso plano no Estúdio, sem outra prova de física ou coreografia.")
            if body is None or body.kind not in {"cube", "sphere", "cylinder", "cone", "mesh"} or body.articulations:
                raise ValueError("Escolha um objeto rígido simples ou uma malha sem juntas para o voo.")
            if any(obj.actor and obj.actor.seated_action and obj.actor.seated_action.prop == body.id for obj in self.objects):
                raise ValueError("A peça em voo não pode ser um adereço preso à mão de um ator.")
            controlled = flight.model == "flight-2"
            height = body.location[2]
            if body.pitch or body.roll or not 0 <= height <= 100 or (height == 0 and not controlled):
                raise ValueError("O voo começa nivelado até 100 m. Apenas flight-2 pode começar no piso.")
            if resume := flight.resume:
                if resume.phase != "airborne" and (height or flight.velocity[2] or resume.pitch or resume.bank):
                    raise ValueError("A retomada no piso exige altura, velocidade vertical e inclinações nulas.")
                if ((resume.phase == "stopped" and any(flight.velocity))
                        or (resume.phase == "rollout" and not any(flight.velocity))):
                    raise ValueError("Confira a velocidade de frenagem ou repouso.")
            elif height == 0 and any(flight.velocity):
                raise ValueError("A corrida de decolagem começa em repouso no piso.")
            if body.parts and min(part.vertices[index][2] for part in body.parts for face in part.faces for index in face) != 0:
                raise ValueError("A base da malha de voo precisa ficar no Z local igual a zero.")
            if body.keyframes or object_path_key(body.id) in self.ground_paths or body.id in self.motion_offsets or body.id in self.pose_events:
                raise ValueError("O objeto de voo usa as forças do ar. Retire os keyframes, trajetos e ajustes desse objeto.")
            if self.object_speed_windows or impact_pair(self):
                raise ValueError("O voo usa o relógio global e o contato com o solo. Retire o ritmo individual e os impactos de veículos.")
            if (source_end(self.animation) - 1) / self.animation.fps > 120:
                raise ValueError("O voo piloto aceita até 120 segundos de simulação.")
        if self.physics_carry and not self.physics_drop:
            raise ValueError("A cena de transporte precisa indicar a caixa em physics_drop.")
        if self.physics_drop is not None:
            box = objects_by_id.get(self.physics_drop)
            expected = 3 if self.physics_carry else 1
            if (self.preset != "studio" or len(self.objects) != expected or box is None or box.kind != "cube"
                    or self.architecture or self.crowds or self.choreography):
                raise ValueError("Use um estúdio com caixa, ou com caixa, apoio e o manequim UAL da ação.")

            if box.keyframes or object_path_key(box.id) in self.ground_paths or box.pitch or box.roll:
                raise ValueError("A caixa da simulação deve começar nivelada e sem trajetória ou keyframes.")
            x, y, z = box.location
            if abs(x) > 60 or abs(y) > 60 or not 0 <= z <= 20 or any(not 0.01 <= size <= 5 for size in box.scale):
                raise ValueError("Posicione a caixa dentro do piso, entre 0 e 20 m de altura, com lados de 0,01 a 5 m.")
        if carry := self.physics_carry:
            actor = objects_by_id.get(carry.actor)
            support = objects_by_id.get(carry.support)
            if (actor is None or actor.kind != "actor" or actor.actor is None
                    or actor.actor.pose != "standing"
                    or actor.actor.motion or actor.location[2] != 0
                    or support is None or support.kind != "cube" or support.id == box.id):
                raise ValueError("A ação requer um manequim UAL em pé e um apoio cúbico separado.")
            if (any(obj.keyframes or obj.pitch or obj.roll or obj.rotation_z
                    or object_path_key(obj.id) in self.ground_paths for obj in (actor, support))
                    or box.rotation_z):
                raise ValueError("A prova de transporte dirige a caminhada e requer caixa e apoio nivelados.")
            if carry.stop_at > (self.animation.frames - 1) / self.animation.fps:
                raise ValueError("A animação precisa conter toda a caminhada.")
            on_top = abs(box.location[2] - (support.location[2] + support.scale[2])) < 1e-5
            fits = all(abs(box.location[i] - support.location[i]) + box.scale[i] / 2 <= support.scale[i] / 2
                       for i in range(2))
            if not on_top or not fits:
                raise ValueError("O fundo da caixa deve começar apoiado sobre o tampo.")
            if carry.lift is not None and (reason := carry_geometry_error(carry, actor, support, box)):
                raise ValueError(reason)
        attached_props = set()
        for obj in self.objects:
            action = obj.actor.seated_action if obj.actor else None
            if action:
                prop = objects_by_id.get(action.prop)
                if prop is None or prop.kind != "mesh" or action.prop in attached_props:
                    raise ValueError("A atuação exige um adereço mesh existente e exclusivo para o ator.")
                attached_props.add(action.prop)
        targets = {"camera", *(object_path_key(obj.id) for obj in self.objects)}
        targets.update(f"camera:{camera.id}" for camera in getattr(self, "cameras", []))
        if self.ground_paths.keys() - targets:
            raise ValueError("A trajetória precisa pertencer a uma câmera ou objeto da cena.")
        if self.route_redirects:
            blocked = redirect_blockers(self)
            last = source_end(self.animation)
            for object_id, redirects in self.route_redirects.items():
                if reason := blocked.get(object_id) or ("Objeto inexistente." if object_id not in objects_by_id else None):
                    raise ValueError(f"O objeto {object_id} não aceita redirecionamento: {reason}")
                if any(a.at >= b.at for a, b in zip(redirects, redirects[1:])):
                    raise ValueError(f"Os redirecionamentos de {object_id} devem estar em ordem estrita de quadro-fonte.")
                if any(item.end > last + 1e-6 for item in redirects):
                    raise ValueError(f"O take de {object_id} ficou mais curto que o desvio salvo (termina no quadro-fonte "
                                     f"{last:g}). Refaça o desvio com a duração atual.")
        if any(path.aim != "keep" and not (key == "camera" or key.startswith("camera:")) for key, path in self.ground_paths.items()):
            raise ValueError("Olhar para o trajeto vale só para câmeras; objetos mantêm a orientação dirigida.")
        if any(
            not (key == "camera" or key.startswith("camera:"))
            and any(point.look_yaw or point.look_pitch or point.height_offset for point in path.keyframes)
            for key, path in self.ground_paths.items()
        ):
            raise ValueError("Pontos de câmera (giro, inclinação e altura Y por ponto) valem só para câmeras.")
        return self

    @model_validator(mode="after")
    def valid_motion_offsets(self):
        if not self.motion_offsets:
            return self
        ids = {obj.id for obj in self.objects}
        blocked = motion_edit_blockers(self)
        for object_id, spans in self.motion_offsets.items():
            if object_id not in ids:
                raise ValueError(f"motion_offsets cita um objeto inexistente: {object_id}.")
            if reason := blocked.get(object_id):
                raise ValueError(f"O objeto {object_id} não aceita ajuste temporal de posição: {reason}")
            for previous, following in zip(spans, spans[1:]):
                if following.start_frame < previous.end_frame:
                    raise ValueError(
                        f"Os ajustes de {object_id} precisam estar em ordem e sem sobreposição "
                        f"({previous.start_frame:g}–{previous.end_frame:g} e {following.start_frame:g}–{following.end_frame:g}).")
        return self

    @model_validator(mode="after")
    def valid_pose_events(self):
        if not self.pose_events:
            return self
        ids = {obj.id for obj in self.objects}
        blocked = pose_edit_blockers(self)
        for object_id, events in self.pose_events.items():
            if object_id not in ids:
                raise ValueError(f"pose_events cita um objeto inexistente: {object_id}.")
            if reason := blocked.get(object_id):
                raise ValueError(f"O objeto {object_id} não aceita evento de pose: {reason}")
            for previous, following in zip(events, events[1:]):
                if not following.at > previous.at:
                    raise ValueError(f"Os eventos de pose de {object_id} precisam estar em ordem estrita de quadro-fonte "
                                     f"({previous.at:g} e {following.at:g}).")
        return self

    @model_validator(mode="after")
    def valid_object_speed_windows(self):
        if not self.object_speed_windows:
            return self
        if self.world_profile == "realistic":
            raise ValueError(realistic_speed_rule(self.object_speed_windows))
        ids = {obj.id for obj in self.objects}
        blocked = object_speed_blockers(self)
        fps = self.animation.fps
        cut = self.direction and self.direction.continuation
        limit = (source_end(cut.animation if cut else self.animation) - 1) / fps
        for object_id, windows in self.object_speed_windows.items():
            if object_id not in ids:
                raise ValueError(f"object_speed_windows cita um objeto inexistente: {object_id}.")
            if reason := blocked.get(object_id):
                raise ValueError(f"O objeto {object_id} não aceita ritmo individual: {reason}")
            previous_end = 0.0
            for window in windows:
                if (window.start < previous_end or window.end - window.start < 1 / fps - 1e-9 or window.end > limit + 1e-9):
                    raise ValueError(
                        f"As janelas de ritmo de {object_id} devem estar em ordem, sem sobreposição, durar ao menos 1 quadro-fonte "
                        f"({1 / fps:.4f} s) e terminar até {limit:g} s do tempo-fonte global, o último instante que o vídeo mostra "
                        f"(a janela {window.start:g}–{window.end:g} s não cabe).")
                previous_end = window.end
        return self


    def validate_soft_contact(self, contact: SoftContact, objects_by_id: dict[str, SceneObject]) -> None:
        if (self.preset != "studio" or self.choreography or self.physics_drop or self.physics_carry
                or self.flight or impact_pair(self)):
            raise ValueError("Use o contato entre palmas no Estúdio, sem outra simulação ou coreografia protegida.")
        if not contact.captured_seconds and 1 + contact.end * self.animation.fps > source_end(self.animation) + 1e-9:
            raise ValueError("O fim do contato deve caber no tempo-fonte visível da cena.")
        actors = []
        for object_id, yaw in zip(contact.actors, (0, 180)):
            obj = objects_by_id.get(object_id)
            actor = obj.actor if obj and obj.kind == "actor" else None
            if (not actor or actor.pose != "standing"
                    or actor.motion or actor.seated_action):
                raise ValueError(f"Use um manequim UAL em pé para {object_id}.")
            if (obj.keyframes or object_path_key(object_id) in self.ground_paths or object_id in self.motion_offsets
                    or object_id in self.pose_events or object_id in self.object_speed_windows):
                raise ValueError(f"Retire movimentos e ajustes de tempo de {object_id} durante o piloto de contato.")
            if obj.location[2] or obj.pitch or obj.roll or obj.rotation_z % 360 != yaw:
                raise ValueError(f"Posicione {object_id} nivelado no piso com orientação de {yaw}° no eixo X.")
            actors.append(obj)
        left, right = actors
        x, _, z = contact.point
        if left.location[1] != right.location[1] or not left.location[0] < x < right.location[0] or z <= 0:
            raise ValueError("Alinhe os atores no eixo X e marque o contato acima do piso entre eles.")


class MultiContactChanges(SceneData):
    # Cross-field constraints are checked on the merged settings in SceneSpec.
    stiffness: tuple[float, float] | None = None
    damping: UnitInterval | None = None
    static_friction: float | None = None
    dynamic_friction: float | None = None
    gesture: Literal["palms", "brace"] | None = None
    release: float | None = None


class PairChanges(SceneData):
    """Only author controls can be edited. Stored poses are managed by the server."""
    locomotion: Locomotion | None = None
    multicontact: MultiContactChanges | None = None
    actors: tuple[Slug, ...] | None = None
    at: float | None = Field(None, gt=0, lt=12)
    activation: tuple[UnitInterval, ...] | None = None
    allow_step: tuple[bool, ...] | None = None
    push: float | None = Field(None, ge=0, le=450)
    friction: float | None = Field(None, ge=.1, le=2)


class SceneChanges(SceneData):
    name: Slug | None = None
    seed: Annotated[int, Field(ge=0, le=4_294_967_295, strict=True)] | None = None
    preset: Preset | None = None
    width: Width | None = None
    height: Height | None = None
    lighting: Lighting | None = None
    light_rig: LightRig | None = None
    scenery: Scenery | None = None
    sky_color: Color | None = None
    fog_density: Annotated[float, Field(ge=0, le=0.05)] | None = None
    appearance: AppearanceMode | None = Field(None, description="Aparência base escolhida para a cena; preserva as exceções dos itens.")
    insertion_appearance: InsertionAppearance | None = Field(None, description="Regra futura escolhida pelo usuário: ask pergunta a cada inserção; clay/color aplicam a escolha persistente.")
    animation: Animation | None = None
    camera: Camera | None = None
    cameras: list[NamedCamera] | None = Field(default=None, max_length=15)
    active_camera: Slug | None = None
    palette: Palette | None = None
    objects: list[SceneObject] | None = Field(default=None, max_length=250)
    ground_paths: dict[PathTarget, GroundPath] | None = None
    route_redirects: dict[Slug, Annotated[list[RouteRedirect], Field(min_length=1, max_length=16)]] | None = Field(
        default=None, max_length=64)
    architecture: ArchitectureRecord | None = None
    crowds: dict[Slug, CrowdRecord] | None = None
    choreography: ChoreographyRecord | None = None
    depth: "DepthSettings | None" = None
    physics_drop: Slug | None = None
    physics_carry: PhysicsCarry | None = None
    flight: Flight | None = None
    soft_contact: SoftContact | None = None
    body_interaction: PairChanges | None = None
    fall: BodyFall | None = None
    motion_offsets: dict[Slug, Annotated[list[MotionOffset], Field(min_length=1, max_length=16)]] | None = Field(
        default=None, max_length=64)
    pose_events: dict[Slug, Annotated[list[PoseEvent], Field(min_length=1, max_length=16)]] | None = Field(
        default=None, max_length=64)
    vehicle_impact_response: bool | None = Field(None, strict=True)
    world_profile: WorldProfile | None = None
    world_rule_overrides: WorldRuleOverrides | None = Field(default=None, max_length=1)


class ObjectChanges(SceneData):
    id: Slug
    captured_walk: None = Field(None, description="Envie null para liberar a passada capturada.")
    kind: Kind | None = None
    location: Position | None = None
    scale: tuple[ScaleAxis, ScaleAxis, ScaleAxis] | None = None
    rotation_z: Angle | None = None
    pitch: Angle | None = None
    roll: Angle | None = None
    color: Color | None = None
    appearance: AppearanceMode | None = Field(None, description="Clay ou Color escolhido pelo usuário. null explícito faz o item seguir a cena; ausência mantém a escolha existente.")
    variant: VehicleVariant | None = None
    library_asset: str | None = None
    rider: Actor | None = None
    actor: Actor | None = None
    vegetation: Vegetation | None = None
    articulations: list[Articulation] | None = Field(default=None, max_length=16)
    parts: list[MeshPart] | None = Field(default=None, max_length=24)
    interpolation: Interpolation | None = None
    keyframes: list[ObjectKeyframe] | None = Field(default=None, max_length=240)


# ------------------------------------------------------------------ what the visual editor may move
VEHICLE_KINDS = frozenset({"car", "motorcycle", "bus", "truck", "library_vehicle"})


def _edit_context(scene: SceneSpec) -> tuple[set[str], dict[str, str]]:
    generated = {key for record in scene.crowds.values() for key in record.object_ids}
    if scene.architecture:
        generated |= set(scene.architecture.object_ids)
    sat_props = {obj.actor.seated_action.prop: "É o adereço de um ator sentado e se move com ele."
                 for obj in scene.objects if obj.actor and obj.actor.seated_action}
    for obj in scene.objects:
        if binding := obj.actor and obj.actor.seat_exit:
            for key in (binding.seat, binding.back, binding.left_arm, binding.right_arm, binding.floor):
                sat_props[key] = "Superfície de Sitting_Exit. Revise o encaixe com o ator."
    return generated, sat_props


def _scene_blocker(scene: SceneSpec) -> str | None:
    if scene.physics_drop or scene.physics_carry:
        return "Cenas de física recalculam a queda a partir da posição inicial; use a edição da caixa."
    if scene.choreography:
        return "A cena tem uma coreografia protegida; mover peças exige revisar o contrato."
    return None


def _object_blocker(scene: SceneSpec, obj: SceneObject, generated: set[str], sat_props: dict[str, str], *, moves: bool = False) -> str | None:
    """Why this object cannot be edited. moves=True lets an animated vehicle through (temporal offsets only)."""
    if scene.flight and obj.id == scene.flight.object_id:
        return "O objeto segue a simulação de voo."
    if obj.kind in {"ground", "water"}:
        return "Chão e água ficam fixos na cena."
    if obj.kind == "actor" or obj.actor:
        return "Atores têm movimento e pose próprios."
    if obj.keyframes and not moves:
        return "O objeto tem keyframes; mover só o quadro inicial deformaria o movimento."
    if object_path_key(obj.id) in scene.ground_paths and not moves:
        return "O objeto segue um trajeto desenhado."
    if obj.id in sat_props:
        return sat_props[obj.id]
    if obj.articulations:
        return "O objeto tem peças articuladas."
    if obj.id in generated:
        return "O objeto vem de uma receita (multidão ou arquitetura); mude a receita."
    return None


def _travels(scene: SceneSpec, obj: SceneObject) -> bool:
    """A route, or keyframes that change where the object is (not only how it faces)."""
    if object_path_key(obj.id) in scene.ground_paths:
        return True
    points = [tuple(obj.location[:2])] + [tuple(key.location[:2]) for key in obj.keyframes]
    return any(a != b for a, b in zip(points, points[1:]))


def prop_edit_blockers(scene: SceneSpec) -> dict[str, str]:
    """Why each object cannot be moved as a static prop, in words the panel can show. Absent ids are editable.

    First cut of the visual editor: only a piece that is placed once for the whole take can be moved or turned,
    because its pose is the same at every frame. Anything whose pose depends on time or on another object is refused.
    """
    if reason := _scene_blocker(scene):
        return {obj.id: reason for obj in scene.objects}
    generated, sat_props = _edit_context(scene)
    blocked = {}
    for obj in scene.objects:
        if reason := _object_blocker(scene, obj, generated, sat_props):
            blocked[obj.id] = reason
        elif obj.id in scene.motion_offsets:
            blocked[obj.id] = ("O objeto tem ajustes temporais de posição, então sua pose depende do tempo; "
                               "remova o ajuste antes de mover a peça inteira.")
        elif obj.id in scene.pose_events:
            blocked[obj.id] = ("O objeto tem eventos de pose no tempo, então sua pose depende do quadro; "
                               "mover a peça inteira não os desfaz.")
    return blocked


def motion_edit_blockers(scene: SceneSpec) -> dict[str, str]:
    """Why each object cannot take a temporal position offset. The static pieces a prop edit may move qualify, and
    so do vehicles (car, motorcycle, bus, truck, library vehicle) that follow a route or travel between keyframes."""
    if reason := _scene_blocker(scene):
        return {obj.id: reason for obj in scene.objects}
    generated, sat_props = _edit_context(scene)
    blocked = {}
    for obj in scene.objects:
        moves = obj.kind in VEHICLE_KINDS and _travels(scene, obj)
        if reason := _object_blocker(scene, obj, generated, sat_props, moves=moves):
            blocked[obj.id] = reason
        elif obj.id in scene.pose_events:
            blocked[obj.id] = "O objeto tem eventos de pose no tempo; remova-os antes de aplicar um ajuste de trecho."
        elif obj.id in scene.route_redirects:
            blocked[obj.id] = "O carro já tem uma continuação dirigida. Use Redirecionar daqui para ajustar o trecho."
        elif obj.id in scene.object_speed_windows:
            blocked[obj.id] = "O objeto tem ritmo individual, que desloca o relógio dele; remova o ritmo antes de ajustar o trecho."
    return blocked


def pose_edit_blockers(scene: SceneSpec) -> dict[str, str]:
    """Why each object cannot take a pose event. Only a free static piece can, and not one that already has temporal
    position offsets. Pieces that already have pose events stay eligible so the panel can add or replace more."""
    if reason := _scene_blocker(scene):
        return {obj.id: reason for obj in scene.objects}
    generated, sat_props = _edit_context(scene)
    blocked = {}
    for obj in scene.objects:
        if reason := _object_blocker(scene, obj, generated, sat_props):
            blocked[obj.id] = reason
        elif obj.id in scene.motion_offsets:
            blocked[obj.id] = "O objeto tem ajustes temporais de posição; remova-os antes de criar eventos de pose."
    return blocked


def editable_prop_ids(scene: SceneSpec) -> list[str]:
    """Ids the panel may move as static props, in scene order."""
    blocked = prop_edit_blockers(scene)
    return [obj.id for obj in scene.objects if obj.id not in blocked]


def editable_motion_ids(scene: SceneSpec) -> list[str]:
    """Ids the panel may correct over a time interval, in scene order."""
    blocked = motion_edit_blockers(scene)
    return [obj.id for obj in scene.objects if obj.id not in blocked]


def editable_pose_ids(scene: SceneSpec) -> list[str]:
    """Ids the panel may give a pose event, in scene order (those that already have events included)."""
    blocked = pose_edit_blockers(scene)
    return [obj.id for obj in scene.objects if obj.id not in blocked]


def world_configured(scene) -> bool:
    """A scene with a profile other than the studio, or with an explicit exception, resolves its rules from them."""
    return scene.world_profile != "studio" or bool(scene.world_rule_overrides)


def local_source_frame(frame: float, fps: int, windows) -> float:
    """sourceFrameAt (web/motion-offsets.js) bit for bit: a frame, the speed windows that stretch it and the fps. Applied to a
    screen frame with the global windows it is the source frame; applied to that source frame with the windows of one object
    (object_speed_windows) it is the object's own clock."""
    seconds = (frame - 1) / fps
    source = frame
    for window in windows:
        source += fps * max(0, min(seconds, window.end) - window.start) * (window.rate - 1)
    return max(1, source)


def source_end(animation: Animation) -> float:
    """Source frame shown on the last screen frame. Same arithmetic as sourceFrameAt in web/motion-offsets.js."""
    scaled = local_source_frame(animation.frames, animation.fps, animation.speed_windows) * 1e9  # Math.round(x * 1e9) / 1e9: halves go up
    floor = math.floor(scaled)
    return (floor + 1 if scaled - floor >= 0.5 else floor) / 1e9


def redirect_blockers(scene: SceneSpec) -> dict[str, str]:
    """Why each object cannot be redirected from a frame. Only a driven procedural car can, in an ordinary scene,
    and not one that already has temporal offsets or pose events (a redirect rewrites where the car goes)."""
    if scene.physics_drop or scene.physics_carry:
        reason = "Cenas de física recalculam a queda a partir da posição inicial; não há desvio de carro."
        return {obj.id: reason for obj in scene.objects}
    if scene.choreography:
        reason = "A cena tem uma coreografia protegida; redirecionar o carro exige revisar o contrato."
        return {obj.id: reason for obj in scene.objects}
    blocked = {}
    for obj in scene.objects:
        if obj.kind != "car":
            blocked[obj.id] = "Só carros procedurais podem ser redirecionados."
        elif not _travels(scene, obj):
            blocked[obj.id] = "O carro precisa de um percurso dirigido (rota ou keyframes que o desloquem)."
        elif obj.id in scene.motion_offsets:
            blocked[obj.id] = "O carro tem ajustes temporais de posição; remova-os antes de redirecioná-lo."
        elif obj.id in scene.pose_events:
            blocked[obj.id] = "O objeto tem eventos de pose; remova-os antes de redirecioná-lo."
        elif obj.id in scene.object_speed_windows:
            blocked[obj.id] = "O carro tem ritmo individual; remova o ritmo antes de redirecioná-lo."
    return blocked


def editable_redirect_ids(scene: SceneSpec) -> list[str]:
    blocked = redirect_blockers(scene)
    return [obj.id for obj in scene.objects if obj.id not in blocked]


# ------------------------------------------------------------ physical impacts (shared with the server)
IMPACT_SOLIDS = frozenset({"cone", "cube", "sphere", "cylinder"})


def impact_bodies(spec: SceneSpec) -> set[str]:
    """Basic solids that a pose event has placed: the only things a driven car can knock about."""
    return {obj.id for obj in spec.objects if obj.kind in IMPACT_SOLIDS and obj.id in spec.pose_events}


def driven_cars(spec: SceneSpec) -> set[str]:
    return {obj.id for obj in spec.objects if obj.kind == "car" and (obj.id in spec.vehicle_resume or _travels(spec, obj))}


def vehicle_pair(spec: SceneSpec, cars: set[str]) -> bool:
    return (spec.preset == "studio" and len(cars) >= 2
            and not (spec.choreography or spec.physics_drop or spec.physics_carry))


def impact_pair(spec: SceneSpec) -> bool:
    """Physical impacts between a driven car and an edited solid, or between two opted-in cars in Studio."""
    cars = driven_cars(spec)
    return bool(spec.vehicle_resume) or ((spec.preset == "studio" and bool(cars) and bool(impact_bodies(spec)))
            or (spec.vehicle_impact_response and vehicle_pair(spec, cars)))


# ------------------------------------------------------------ individual rhythm (object_speed_windows)
SPEED_VEHICLE_KINDS = frozenset({"car", "motorcycle", "bus", "truck"})  # procedural: a library vehicle is a local asset


def realistic_speed_rule(object_ids) -> str:
    """The rule of the world matrix: Realista has one clock for the whole scene."""
    return ("O perfil Realista usa um relógio comum para toda a cena: o ritmo individual (object_speed_windows"
            + (f", em {', '.join(sorted(object_ids))}" if object_ids else "") + ") é exceção dirigida dos perfis Cartunesco e Fantástico, "
            "e o Estúdio serve de bancada de prova. Remova as janelas de ritmo ou escolha o perfil Cartunesco ou Fantástico.")


def object_speed_blockers(scene: SceneSpec) -> dict[str, str]:
    """Why each object cannot have a clock of its own, in words the panel can show. Absent ids are editable.

    First proof of the individual rhythm: a procedural vehicle or a standing actor with distance-driven gait that travels along a route
    or between keyframes, in a scene whose clock is only the global one (no protected choreography, no box physics, no
    simulated impacts). The proof is the contact audit (check-contacts) covering every object with a local clock; it makes
    no claim about physics under several clocks."""
    if scene.world_profile == "realistic":
        return {obj.id: realistic_speed_rule([]) for obj in scene.objects}
    if scene.physics_drop or scene.physics_carry or scene.flight or scene.body_interaction:
        reason = "Cenas de física usam o relógio global; não há ritmo individual."
        return {obj.id: reason for obj in scene.objects}
    if scene.choreography:
        reason = "A cena tem uma coreografia protegida; o ritmo individual exige revisar o contrato."
        return {obj.id: reason for obj in scene.objects}
    if impact_pair(scene) or scene.route_redirects:
        reason = ("A cena gera física de impactos, que usa um relógio único; o ritmo individual só vale em cenas sem ela "
                  "(desligue a reação do carro, ou remova o sólido reposicionado ou o desvio de rota).")
        return {obj.id: reason for obj in scene.objects}
    generated, sat_props = _edit_context(scene)
    blocked = {}
    for obj in scene.objects:
        if obj.id in sat_props:
            blocked[obj.id] = sat_props[obj.id]
        elif obj.id in generated:
            blocked[obj.id] = "O objeto vem de uma receita (multidão ou arquitetura); mude a receita."
        elif obj.kind == "actor" or obj.actor:
            actor = obj.actor or Actor()
            if actor.pose != "standing" or actor.seated_action:
                blocked[obj.id] = "Só atores em pé aceitam ritmo individual; sentado ou ao volante o ator se move com o veículo ou o adereço."
            elif actor.motion:
                blocked[obj.id] = "Use a passada automática do manequim UAL para editar o ritmo individual."
        elif obj.kind == "library_vehicle":
            blocked[obj.id] = "Veículos da biblioteca têm rig próprio; só veículos procedurais aceitam ritmo individual."
        elif obj.kind not in SPEED_VEHICLE_KINDS:
            blocked[obj.id] = "Só veículos procedurais e atores em pé aceitam ritmo individual."
        elif obj.rider:
            blocked[obj.id] = "A moto leva um piloto acoplado; o conjunto ainda não aceita ritmo individual."
        elif obj.articulations:
            blocked[obj.id] = "O objeto tem peças articuladas."
        if obj.id in blocked:
            continue
        if not _travels(scene, obj):
            blocked[obj.id] = "O objeto precisa de um percurso dirigido (rota ou keyframes que o desloquem)."
        elif obj.id in scene.motion_offsets:
            blocked[obj.id] = "O objeto tem ajustes temporais de posição; remova-os antes de dar um ritmo individual."
        elif obj.id in scene.pose_events:
            blocked[obj.id] = "O objeto tem eventos de pose; remova-os antes de dar um ritmo individual."
    return blocked


def editable_object_speed_ids(scene: SceneSpec) -> list[str]:
    """Ids the panel may give a rhythm of their own, in scene order (those that already have one included)."""
    blocked = object_speed_blockers(scene)
    return [obj.id for obj in scene.objects if obj.id not in blocked]
