"""Deterministic walls with real openings, clear jambs and an optional hinged leaf.

Coordinates are local metres, X along the wall, Y through it, Z up. Appearance is
left to the existing insertion policy. Portal metadata describes geometry rather
than promising navigation or collision-free passage through the rest of a scene.
"""

import math
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from scene_spec import SceneObject


Dimension = Annotated[float, Field(gt=0, le=100, allow_inf_nan=False)]
Coordinate = Annotated[float, Field(ge=-10000, le=10000, allow_inf_nan=False)]


class OpeningParameters(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)

    id: Annotated[str, Field(pattern=r"^[a-z0-9][a-z0-9_-]{0,47}$")] = "opening"
    kind: Literal["door", "window", "passage"] = "door"
    wall_width: Dimension = 4
    wall_height: Dimension = 3
    wall_depth: Annotated[float, Field(ge=.05, le=3)] = .22
    opening_width: Dimension = 1
    opening_height: Dimension = 2.1
    sill: Annotated[float, Field(ge=0, le=40)] = 0
    offset_x: Annotated[float, Field(ge=-50, le=50)] = 0
    location: tuple[Coordinate, Coordinate, Coordinate] = (0, 0, 0)
    rotation_z: Annotated[float, Field(ge=-360, le=360)] = 0
    scale: Annotated[float, Field(ge=.05, le=10)] = 1
    frame_width: Annotated[float, Field(ge=0, le=.5)] = .08
    hinge: bool = Field(False, strict=True)
    open_angle: Annotated[float, Field(ge=-120, le=120)] = 0

    @model_validator(mode="after")
    def usable(self):
        margin = max(.08, self.frame_width)
        left = self.offset_x - self.opening_width / 2 + self.wall_width / 2
        right = self.wall_width / 2 - self.offset_x - self.opening_width / 2
        lintel = self.wall_height - self.sill - self.opening_height
        if min(left, right, lintel) < margin - 1e-9:
            raise ValueError("O vão e o marco precisam caber na parede, com batentes e cabeceira de ao menos 8 cm.")
        if 0 < self.sill < margin - 1e-9:
            raise ValueError("Uma soleira elevada precisa ter espessura suficiente para o marco, ao menos 8 cm.")
        if self.kind == "window" and self.sill < margin:
            raise ValueError("A janela exige sill acima do chão; informe uma altura de peitoril de ao menos 8 cm.")
        if not self.hinge and self.open_angle:
            raise ValueError("open_angle só se aplica a um vão com hinge=true.")
        if self.kind == "passage" and self.hinge:
            raise ValueError("passage representa um vão livre; use door ou window para uma folha articulada.")
        return self


def _box(center, dimensions, color):
    x, y, z = center
    w, d, h = dimensions
    return {
        "vertices": [
            [x-w/2, y-d/2, z], [x+w/2, y-d/2, z],
            [x+w/2, y+d/2, z], [x-w/2, y+d/2, z],
            [x-w/2, y-d/2, z+h], [x+w/2, y-d/2, z+h],
            [x+w/2, y+d/2, z+h], [x-w/2, y+d/2, z+h],
        ],
        "faces": [[0,3,2,1], [0,1,5,4], [1,2,6,5], [2,3,7,6], [3,0,4,7], [4,5,6,7]],
        "color": color,
        "roughness": .84,
    }


def opening_objects(parameters: OpeningParameters) -> dict:
    """Return ``object`` (SceneObject), JSON ``portal`` and stable ``part_roles``.

    The opening dimensions are the clear aperture, not the outside of the trim.
    Each authored piece is separate so a caller can audit ``part:<id>:<index>``.
    A leaf is closed in its authored vertices and rotated by its articulation.
    """
    p = parameters
    parts = []
    roles = {}

    def add(role, center, dimensions, color):
        roles[role] = [len(parts)]
        parts.append(_box(center, dimensions, color))

    left = p.offset_x-p.opening_width/2
    right = p.offset_x+p.opening_width/2
    top = p.sill+p.opening_height
    left_width = left+p.wall_width/2
    right_width = p.wall_width/2-right
    add("wall_left", ((-p.wall_width/2+left)/2, 0, 0), (left_width, p.wall_depth, p.wall_height), "#ad9276")
    add("wall_right", ((right+p.wall_width/2)/2, 0, 0), (right_width, p.wall_depth, p.wall_height), "#ad9276")
    add("wall_lintel", (p.offset_x, 0, top), (p.opening_width, p.wall_depth, p.wall_height-top), "#ad9276")
    if p.sill:
        add("wall_sill", (p.offset_x, 0, 0), (p.opening_width, p.wall_depth, p.sill), "#ad9276")

    if p.frame_width:
        f = p.frame_width
        d = p.wall_depth+.06
        add("frame_left", (left-f/2, 0, p.sill), (f, d, p.opening_height), "#71543b")
        add("frame_right", (right+f/2, 0, p.sill), (f, d, p.opening_height), "#71543b")
        add("frame_top", (p.offset_x, 0, top), (p.opening_width+2*f, d, f), "#71543b")
        if p.sill:
            add("frame_sill", (p.offset_x, 0, p.sill-f), (p.opening_width+2*f, d, f), "#71543b")

    articulations = []
    leaf_thickness = .04
    if p.hinge:
        # Place the hinge at the outside face of the trim. A positive 90° turn
        # keeps the leaf inside the aperture rather than burying it in the jamb.
        hinge_y = -(p.wall_depth+(.06 if p.frame_width else 0))/2
        leaf_y = hinge_y-leaf_thickness/2
        add("leaf", (p.offset_x, leaf_y, p.sill), (p.opening_width, leaf_thickness, p.opening_height), "#765238")
        articulations.append({"id": "leaf", "parts": roles["leaf"], "pivot": [left, hinge_y, p.sill],
                              "axis": [0, 0, 1], "angle": p.open_angle, "limits": [-120, 120]})

    data = {"id": p.id, "kind": "mesh", "location": p.location, "rotation_z": p.rotation_z,
            "scale": (p.scale,)*3, "parts": parts}
    if articulations:
        data["articulations"] = articulations
    obj = SceneObject.model_validate(data)

    angle = math.radians(p.rotation_z)
    def world(point):
        x, y, z = (value*p.scale for value in point)
        return [p.location[0]+x*math.cos(angle)-y*math.sin(angle),
                p.location[1]+x*math.sin(angle)+y*math.cos(angle), p.location[2]+z]

    # A conservative clear strip on the latch side of the leaf's projected envelope.
    intrusion = 0
    if p.hinge:
        a = math.radians(p.open_angle)
        intrusion = min(p.opening_width, max(0, p.opening_width*math.cos(a))+leaf_thickness*abs(math.sin(a)))
    free_width = p.opening_width-intrusion
    clear_center = [left+intrusion+free_width/2, 0, p.sill+p.opening_height/2]
    portal = {
        "id": p.id, "kind": p.kind, "object_id": obj.id,
        "center_local": [p.offset_x, 0, p.sill+p.opening_height/2],
        "center": world([p.offset_x, 0, p.sill+p.opening_height/2]),
        "width": p.opening_width*p.scale, "height": p.opening_height*p.scale,
        "depth": p.wall_depth*p.scale, "heading": p.rotation_z, "scale": p.scale,
        "size_local": [p.opening_width, p.wall_depth, p.opening_height],
        "normal": [-math.sin(angle), math.cos(angle), 0], "units": "metres",
        "sill": p.sill*p.scale,
        "leaf_present": p.hinge, "leaf_angle": p.open_angle if p.hinge else None,
        "leaf_target": f"joint:{p.id}:leaf" if p.hinge else None,
        "free_width": free_width*p.scale, "clear_center": world(clear_center),
        "traversable": (not p.hinge or abs(p.open_angle) >= 90) and min(free_width, p.opening_height)*p.scale >= .2,
        "scope": "Vão geométrico e envelope projetado da folha no estado inicial. Traversable indica um vão livre para um ponto de câmera de raio 0,1 m; não certifica navegação, piso, cabeça/pés, obstáculos externos ou o movimento posterior da folha. Confira o percurso e as folgas na cena.",
    }
    return {"object": obj, "portal": portal, "part_roles": roles}
