"""Deterministic pedestrian circulation inside declared corridors, with predictive spacing checks."""

import math
from bisect import bisect_right

from architecture import Random, architecture_objects
from crowd_spec import CrowdArea, CrowdParameters, CrowdRecord
from scene_spec import SceneObject, ObjectKeyframe

COLORS=("#D99942","#428ACC","#CA6259","#42A08B","#9272C5")


def path_data(area):
    lengths=[0.0]
    for a,b in zip(area.path,area.path[1:]): lengths.append(lengths[-1]+math.hypot(b[0]-a[0],b[1]-a[1]))
    tangents=[]
    for a,b in zip(area.path,area.path[1:]):
        size=math.hypot(b[0]-a[0],b[1]-a[1]);tangents.append(((b[0]-a[0])/size,(b[1]-a[1])/size))
    normals=[]
    for i in range(len(area.path)):
        x,y=tangents[max(0,i-1)]; xx,yy=tangents[min(i,len(tangents)-1)]
        size=math.hypot(x+xx,y+yy)
        if size<.5:raise ValueError("O corredor retorna bruscamente. Separe-o em dois corredores ou suavize a curva.")
        normals.append((-(y+yy)/size,(x+xx)/size))
    return lengths,normals


def sample_path(area,data,distance,offset):
    lengths,normals=data
    distance=max(0,min(lengths[-1],distance));i=min(len(lengths)-2,max(0,bisect_right(lengths,distance)-1))
    t=(distance-lengths[i])/(lengths[i+1]-lengths[i]);a,b=area.path[i:i+2]
    nx=normals[i][0]*(1-t)+normals[i+1][0]*t;ny=normals[i][1]*(1-t)+normals[i+1][1]*t
    size=math.hypot(nx,ny)
    return (a[0]*(1-t)+b[0]*t+offset*nx/size,a[1]*(1-t)+b[1]*t+offset*ny/size,a[2]*(1-t)+b[2]*t)


def crowd_parameters(scene,parameters=None):
    p=parameters or CrowdParameters()
    if not p.areas:
        if scene.architecture is None:
            raise ValueError("Informe areas: a cena autoral não tem corredores arquitetônicos declarados. Não deduza calçadas pela caixa de toda a malha.")
        paths=architecture_objects(scene.architecture.parameters)[2]
        if not paths:raise ValueError("Esta arquitetura custom precisa de areas explícitas para circulação.")
        data=p.model_dump(mode="json");data["areas"]=[{k:v for k,v in a.items() if k!="units"} for a in paths]
        if parameters is None:
            scale=scene.architecture.parameters.scale
            data.update(scale=scale,speed_range=[.9*scale,1.35*scale],minimum_spacing=.8*scale,edge_clearance=.15*scale)
        p=CrowdParameters.model_validate(data)
    count=p.count
    if count is None:
        count=max(1,int(sum(path_data(a)[0][-1]*a.width for a in p.areas)*p.density)) if p.density else 96
    if count>220:raise ValueError("A densidade pede mais de 220 pessoas. Reduza a densidade ou divida a cena.")
    return p.model_copy(update={"count":count,"density":None})


def generate_crowd(scene,parameters=None):
    p=crowd_parameters(scene,parameters)
    frames,fps=scene.animation.frames,scene.animation.fps
    if frames<2:raise ValueError("A multidão em movimento exige uma cena com mais de um quadro.")
    duration=(frames-1)/fps
    previous=scene.crowds.get(p.id)
    owned=set(previous.object_ids) if previous else set()
    others=[o for o in scene.objects if o.id not in owned]
    if len(others)+p.count>250:raise ValueError("A cena ultrapassaria 250 objetos. Reduza count; nenhum item foi removido.")
    random=Random(p.seed)
    radius=.35*p.scale*(1+p.scale_variation)
    spacing=max(p.minimum_spacing,2*radius)+2*p.speed_range[1]/fps
    areas=[]
    for area in p.areas:
        data=path_data(area);span=area.width-2*(radius+p.edge_clearance)
        if span<0 or (area.lanes>1 and span/(area.lanes-1)<spacing):
            raise ValueError(f"O corredor {area.id} é estreito para {area.lanes} faixas e este afastamento. Alargue-o, reduza as faixas/escala ou aumente o espaço disponível.")
        areas.append((area,data,span))
    # Space-time cells keep the predictive audit bounded for 220 people and 1800 frames.
    occupancy=[{} for _ in range(frames)]
    # Reserve conservative swept envelopes of existing native assets. Author meshes still need explicit obstacles:
    # a whole facade/ground mesh's axis-aligned box is not a reliable walking obstacle.
    reserved=[]
    radii={"actor":.45,"car":2.7,"bus":6.5,"truck":5,"motorcycle":1.6,"tree":.7,"library_vehicle":6.5}
    heights={"actor":2,"car":2,"bus":3.4,"truck":3.5,"motorcycle":1.5,"tree":2.5,"library_vehicle":3.5}
    for item in others:
        if item.kind not in radii:continue
        points=[item.location,*[key.location for key in item.keyframes]]
        path=scene.ground_paths.get(item.id)
        if path:
            points += [(key.position[0],key.position[1],item.location[2]) for key in path.keyframes]
            points += [(point[0],point[1],item.location[2]) for key in path.keyframes for point in (key.handle_in,key.handle_out) if point is not None]
        cx=sum(point[0] for point in points)/len(points);cy=sum(point[1] for point in points)/len(points)
        library_name=(item.library_asset or "").casefold() if item.kind=="library_vehicle" else ""
        library_radius=(1.6 if any(word in library_name for word in ("bike", "motorcycle", "scooter")) else
                        5 if any(word in library_name for word in ("truck", "van", "pick up")) else
                        2.7 if any(word in library_name for word in ("car", "taxi", "sedan")) else 6.5)
        library_height=1.5 if library_radius==1.6 else 2 if library_radius==2.7 else 3.5
        asset_radius=(item.vegetation.crown_width*.65 if item.vegetation else
                      library_radius if item.kind=="library_vehicle" else radii[item.kind])*max(item.scale)
        asset_height=(item.vegetation.height*1.05 if item.vegetation else
                      library_height if item.kind=="library_vehicle" else heights[item.kind])*max(item.scale)
        swept=max(math.hypot(point[0]-cx,point[1]-cy) for point in points)+asset_radius
        tilted=bool(item.pitch or item.roll or any(key.pitch or key.roll for key in item.keyframes))
        reserved.append((cx,cy,swept,min(point[2] for point in points)-(asset_radius if tilted else 0),
                         max(point[2] for point in points)+max(asset_height,2*asset_radius if tilted else 0)))
    people=[];minimum=None
    for index in range(p.count):
        identifier=f"{p.id}-p-{index+1:03}"
        if any(o.id==identifier for o in others):raise ValueError(f"ID {identifier} já pertence a outro elemento. Escolha outro id para a multidão.")
        accepted=None
        for attempt in range(180):
            area,data,span=areas[int(random.value()*len(areas))]
            lane=int(random.value()*area.lanes)
            offset=0 if area.lanes==1 else -span/2+lane*span/(area.lanes-1)
            forward=area.direction=="forward" or (area.direction=="both" and lane%2==0)
            sign=1 if forward else -1
            speed=p.speed_range[0]+random.value()*(p.speed_range[1]-p.speed_range[0])
            delay=min(duration*.5,random.value()*p.departure_spread)
            travel=speed*(duration-delay)
            if travel>data[0][-1]:continue
            start=random.value()*(data[0][-1]-travel)+(0 if forward else travel)
            height=p.scale*(1+(random.value()*2-1)*p.scale_variation)
            def at(time): return sample_path(area,data,start+sign*speed*max(0,time-delay),offset)
            # Store enough keys for the actual published path, including the exact departure instant.
            corners=[delay+(distance-start)/(sign*speed) for distance in data[0][1:-1]]
            seconds=sorted({0.0,duration,delay,*[t for t in corners if 0<t<duration],
                            *[min(duration,i*max(.5,duration/190)) for i in range(1,int(duration/max(.5,duration/190))+1)]})
            keys=[]
            heading=0
            for time in seconds:
                point=at(time);a,b=at(max(0,time-.01)),at(min(duration,max(time+.01,delay+.01)))
                if math.hypot(b[0]-a[0],b[1]-a[1])>.000001: heading=math.degrees(math.atan2(b[1]-a[1],b[0]-a[0]))
                if keys:
                    while heading-keys[-1][2]>180: heading-=360
                    while heading-keys[-1][2]<-180: heading+=360
                keys.append((1+time*fps,point,heading))
            sampled=[];near=None;valid=True;cursor=0
            for f in range(1,frames+1):
                while cursor+1<len(keys)-1 and keys[cursor+1][0]<f:cursor+=1
                a,b=keys[cursor:cursor+2];t=(f-a[0])/(b[0]-a[0]);point=tuple(a[1][j]*(1-t)+b[1][j]*t for j in range(3))
                if any(math.hypot(point[0]-o.center[0],point[1]-o.center[1])<o.radius+radius+p.edge_clearance for o in p.obstacles):valid=False;break
                if any(point[2]<zmax and point[2]+1.9*p.scale>zmin and math.hypot(point[0]-x,point[1]-y)<r+radius+p.edge_clearance for x,y,r,zmin,zmax in reserved):valid=False;break
                cell=(math.floor(point[0]/spacing),math.floor(point[1]/spacing))
                for dx in (-1,0,1):
                    for dy in (-1,0,1):
                        for q in occupancy[f-1].get((cell[0]+dx,cell[1]+dy),[]):
                            # Corridors on distinct floors do not collide in plan.
                            if abs(point[2]-q[2])>1.9*p.scale:continue
                            distance=math.hypot(point[0]-q[0],point[1]-q[1])
                            near=distance if near is None else min(near,distance)
                            if distance<spacing:valid=False
                if not valid:break
                sampled.append((cell,point))
            if valid:
                accepted=(keys,sampled,height,near);break
        if accepted is None:
            return {"status":"needs_adjustment","requested":p.count,"fitted":len(people),"parameters":p.model_dump(mode="json"),
                    "message":"A quantidade não cabe nos corredores, obstáculos, velocidades e afastamentos declarados. Reduza count/density, alargue as áreas ou aproxime as velocidades. Nenhuma multidão parcial foi publicada."},None
        keys,sampled,height,near=accepted
        for f,(cell,point) in enumerate(sampled):occupancy[f].setdefault(cell,[]).append(point)
        if near is not None:minimum=near if minimum is None else min(minimum,near)
        model="universal_female" if random.value()<p.female_fraction else "universal_pro"
        color=COLORS[int(random.value()*len(COLORS))]
        people.append(SceneObject(id=identifier,kind="actor",location=keys[0][1],rotation_z=keys[0][2],scale=(height,)*3,
            actor={"model":model,"color":color},keyframes=[ObjectKeyframe(frame=f,location=point,rotation_z=heading) for f,point,heading in keys[1:]]))
    record=CrowdRecord(parameters=p,object_ids=[o.id for o in people],minimum_sampled_distance=minimum,frames_checked=frames)
    return {"status":"ready","requested":p.count,"fitted":len(people),"parameters":p.model_dump(mode="json"),
            "audit":{"frames_checked":frames,"spacing_used":spacing,"minimum_sampled_distance":minimum,
                     "obstacles_checked":len(p.obstacles),"native_assets_reserved":len(reserved),
                     "scope":"Confere corredores e obstáculos declarados, reservando envelopes conservadores de atores/veículos/árvores nativos. Malhas autorais e cenário de presets precisam de obstáculos explícitos; não simula percepção."},
            "record":record.model_dump(mode="json")},people
