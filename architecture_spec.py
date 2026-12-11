"""Portable architectural recipes. Physical dimensions are metres, Z is up, angles are degrees."""

from typing import Annotated, Literal
from pydantic import BaseModel, ConfigDict, Field, model_validator

Coordinate = Annotated[float, Field(ge=-10000, le=10000, allow_inf_nan=False)]
Positive = Annotated[float, Field(gt=0, le=250, allow_inf_nan=False)]
Identifier = Annotated[str, Field(pattern=r"^[a-z0-9][a-z0-9_-]{0,47}$")]
Style = Literal["masonry", "modern", "rural"]


class ArchitectureData(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)


class ArchitecturalVolume(ArchitectureData):
    id: Annotated[Identifier, Field(max_length=43)]
    location: tuple[Coordinate, Coordinate, Coordinate] = (0, 0, 0)
    dimensions: tuple[Positive, Positive, Positive] = (10, 12, 24)
    rotation_z: Annotated[float, Field(ge=-360, le=360)] = 0
    style: Style = "masonry"
    roof: Literal["flat", "gable"] = "flat"
    setbacks: Annotated[int, Field(ge=0, le=4, strict=True)] = 1
    entrance_side: Literal["front", "left", "back", "right"] = "front"


class ArchitectureParameters(ArchitectureData):
    facade_mode: Literal["volumetric", "legacy"] = "volumetric"
    wall_thickness: Annotated[float, Field(ge=.08, le=1)] = .24
    reveal_depth: Annotated[float, Field(ge=.04, le=.9)] = .16
    frame_width: Annotated[float, Field(ge=.03, le=.2)] = .07
    door_state: Literal["closed", "open"] = "closed"
    window_glass: Literal["recessed", "absent"] = "recessed"
    seed: Annotated[int, Field(ge=0, le=4294967295, strict=True)] = 1
    layout: Literal["street", "courtyard", "custom"] = "street"
    style: Style = "masonry"
    origin: tuple[Coordinate, Coordinate, Coordinate] = (0, 0, 0)
    heading: Annotated[float, Field(ge=-360, le=360)] = 0
    scale: Annotated[float, Field(ge=.05, le=5)] = 1
    scale_basis: Literal["estimated", "measured"] = "estimated"
    scale_reference: Annotated[str, Field(min_length=1, max_length=1200)] | None = None
    length: Annotated[float, Field(ge=15, le=180)] = 84
    width: Annotated[float, Field(ge=4, le=40)] = 14
    sidewalk_width: Annotated[float, Field(ge=1.2, le=8)] = 3
    buildings_per_side: Annotated[int, Field(ge=1, le=10, strict=True)] = 6
    building_depth: Annotated[float, Field(ge=4, le=25)] = 10
    height_range: tuple[Positive, Positive] = (18, 44)
    floor_height: Annotated[float, Field(ge=2, le=6)] = 3
    window_spacing: Annotated[float, Field(ge=1, le=5)] = 2
    lit_window_fraction: Annotated[float, Field(ge=0, le=1)] = .12
    setbacks: Annotated[int, Field(ge=0, le=3, strict=True)] = 1
    roof: Literal["flat", "gable"] = "flat"
    camera_height: Annotated[float, Field(ge=.5, le=50)] = 1.8
    look_height: Annotated[float, Field(ge=0, le=80)] = 7
    lens: Annotated[float, Field(ge=12, le=100)] = 32
    lighting: Literal["clay", "golden_hour", "overcast", "cinematic"] = "golden_hour"
    volumes: list[ArchitecturalVolume] = Field(default_factory=list, max_length=24)
    landmarks: list[ArchitecturalVolume] = Field(default_factory=list, max_length=4)

    @model_validator(mode="after")
    def coherent(self):
        if self.facade_mode=="volumetric":
            if self.reveal_depth>=self.wall_thickness:
                raise ValueError("O recuo do vidro precisa ser menor que a espessura da parede.")
            volumes=[*self.volumes,*self.landmarks]
            if any(min(v.dimensions[:2])<=2*self.wall_thickness+.4 or v.dimensions[2]<=self.wall_thickness+1 for v in volumes):
                raise ValueError("As dimensões do volume precisam comportar paredes e espaço interno.")
            if self.layout!="custom" and (self.height_range[0]<=self.wall_thickness+1
                    or min(self.building_depth,self.length/self.buildings_per_side*.94)<=2*self.wall_thickness+.4):
                raise ValueError("Os lotes e alturas precisam comportar paredes e espaço interno.")
        if self.scale_basis == "measured" and not self.scale_reference:
            raise ValueError("Informe scale_reference para declarar uma escala medida.")
        if not self.height_range[0] <= self.height_range[1] <= 90:
            raise ValueError("Use alturas em ordem crescente, até 90 m.")
        if self.layout == "custom" and not self.volumes:
            raise ValueError("A implantação custom exige ao menos um volume identificado.")
        if self.layout != "custom" and self.volumes:
            raise ValueError("Use layout=custom para posições explícitas, ou landmarks para marcos adicionais.")
        ids = [v.id for v in [*self.volumes, *self.landmarks]]
        if len(ids) != len(set(ids)):
            raise ValueError("Cada volume e marco precisa de um ID distinto.")
        if self.layout != "custom" and self.length / self.buildings_per_side < 4:
            raise ValueError("Os lotes precisam de ao menos 4 m de frente; reduza buildings_per_side.")
        return self


class ArchitectureRecord(ArchitectureData):
    algorithm: Literal["architecture/1", "architecture/2"] = "architecture/2"
    parameters: ArchitectureParameters
    request: Annotated[str, Field(min_length=1, max_length=32000)]
    observed_features: list[Annotated[str, Field(min_length=1, max_length=1200)]] = Field(default_factory=list, max_length=30)
    assumptions: list[Annotated[str, Field(min_length=1, max_length=1200)]] = Field(default_factory=list, max_length=30)
    object_ids: list[Identifier] = Field(max_length=40)
    geometry_hash: Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]

    @model_validator(mode="before")
    @classmethod
    def preserve_legacy_recipe(cls,data):
        if isinstance(data,dict) and data.get("algorithm")=="architecture/1" and isinstance(data.get("parameters"),dict):
            data={**data,"parameters":{"facade_mode":"legacy",**data["parameters"]}}
        return data

    @model_validator(mode="after")
    def consistent_algorithm(self):
        expected="architecture/1" if self.parameters.facade_mode=="legacy" else "architecture/2"
        if self.algorithm!=expected:
            raise ValueError("A versão do algoritmo precisa corresponder ao modo da fachada.")
        return self
