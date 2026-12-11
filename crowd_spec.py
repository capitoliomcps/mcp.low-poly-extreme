"""Crowd recipes use world metres and the scene's source-frame clock."""

import math
from typing import Annotated, Literal
from pydantic import BaseModel, ConfigDict, Field, model_validator

Number = Annotated[float, Field(ge=-10000, le=10000, allow_inf_nan=False)]
Name = Annotated[str, Field(pattern=r"^[a-z0-9][a-z0-9_-]{0,19}$")]


class CrowdData(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)


class CrowdArea(CrowdData):
    id: Name
    path: list[tuple[Number, Number, Number]] = Field(min_length=2,max_length=16)
    width: Annotated[float, Field(ge=.5,le=100)]
    lanes: Annotated[int, Field(ge=1,le=4,strict=True)] = 2
    direction: Literal["both","forward","reverse"] = "both"

    @model_validator(mode="after")
    def usable(self):
        for a,b in zip(self.path,self.path[1:]):
            if math.hypot(b[0]-a[0],b[1]-a[1])<.01:
                raise ValueError("O corredor exige pontos consecutivos distintos no chão.")
        if self.direction=="both" and self.lanes<2:
            raise ValueError("Dois sentidos exigem ao menos duas faixas.")
        return self


class CrowdObstacle(CrowdData):
    id: Name
    center: tuple[Number,Number]
    radius: Annotated[float, Field(gt=0,le=100)]


class CrowdParameters(CrowdData):
    id: Name = "crowd"
    count: Annotated[int, Field(ge=1,le=220,strict=True)] | None = None
    density: Annotated[float, Field(gt=0,le=2)] | None = None
    seed: Annotated[int, Field(ge=0,le=4294967295,strict=True)] = 1
    areas: list[CrowdArea] = Field(default_factory=list,max_length=16)
    obstacles: list[CrowdObstacle] = Field(default_factory=list,max_length=64)
    speed_range: tuple[Annotated[float, Field(gt=0,le=4)],Annotated[float, Field(gt=0,le=4)]] = (.9,1.35)
    scale: Annotated[float, Field(ge=.1,le=3)] = 1
    scale_variation: Annotated[float, Field(ge=0,le=.12)] = .06
    minimum_spacing: Annotated[float, Field(ge=.2,le=5)] = .8
    edge_clearance: Annotated[float, Field(ge=0,le=2)] = .15
    female_fraction: Annotated[float, Field(ge=0,le=1)] = .5
    departure_spread: Annotated[float, Field(ge=0,le=5)] = .4

    @model_validator(mode="after")
    def coherent(self):
        if self.count is not None and self.density is not None:
            raise ValueError("Informe count ou density, não ambos.")
        if self.speed_range[0]>self.speed_range[1]:
            raise ValueError("Use velocidades em ordem crescente, em metros por segundo.")
        ids=[a.id for a in self.areas]
        if len(ids)!=len(set(ids)):
            raise ValueError("Cada corredor precisa de um ID distinto.")
        return self


class CrowdRecord(CrowdData):
    algorithm: Literal["crowd/1"] = "crowd/1"
    parameters: CrowdParameters
    object_ids: list[Annotated[str, Field(pattern=r"^[a-z0-9][a-z0-9_-]{0,47}$")]] = Field(max_length=220)
    minimum_sampled_distance: float | None = None
    frames_checked: Annotated[int, Field(ge=1,le=1800)]
