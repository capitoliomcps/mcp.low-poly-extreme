"""Hollow architectural shells with actual apertures, returns, glazing and floor thickness."""

def volumetric_building(volume,p,random,budget,mesh,palette):
    w,d,h=volume.dimensions;t=p.wall_thickness
    colors,trim,glass=palette
    body=colors[int(random.value()*len(colors))]
    floor=min(.16,t)
    mesh.box(0,0,0,w,d,floor,trim)
    mesh.box(0,0,h-t,w,d,t,trim)
    levels=max(1,min(24,int((h-t)/p.floor_height)))
    for level in range(1,levels):
        mesh.box(0,0,level*p.floor_height,w-2*t,d-2*t,floor,trim)

    # Coordinates on each facade: u across it, v positive outwards, z vertical.
    def point(side,u,v,z):
        if side==0:return (u,-d/2-v,z)
        if side==1:return (-w/2-v,u,z)
        if side==2:return (u,d/2+v,z)
        return (w/2+v,u,z)

    def rectangle(side,a,b,z0,z1,v,color,role="surface",emissive=None):
        mesh.face([point(side,a,v,z0),point(side,b,v,z0),point(side,b,v,z1),point(side,a,v,z1)],
                  [[0,1,2,3]],color,emissive,depth_role=role)

    def strip_box(side,u,z,width,height,thickness,offset,color):
        center=point(side,u,offset,z)
        mesh.box(*center,width if side%2==0 else thickness,thickness if side%2==0 else width,height,color)

    for side in range(4):
        span=w if side%2==0 else d
        side_budget=max(1,budget//4)
        minimum_rows=min(levels,4,side_budget)
        columns=max(1,min(7,int((span-.8)/p.window_spacing),side_budget//minimum_rows))
        rows=max(1,min(levels,side_budget//columns))
        openings=[]
        if side=={"front":0,"left":1,"back":2,"right":3}[volume.entrance_side]:
            dw=min(1.3,span*.22);dh=min(2.1,h-t-.2)
            openings.append({"a":-dw/2,"b":dw/2,"z0":floor,"z1":floor+dh,"kind":"door"})
        for row in range(rows):
            level=round(row*(levels-1)/max(1,rows-1))
            z=level*p.floor_height+.65
            wh=min(1.45,p.floor_height*.5,h-t-.15-z)
            if wh<=.3:continue
            for col in range(columns):
                across=-span/2+(col+.5)*span/columns;ww=min(.85,span/columns*.56)
                hole={"a":across-ww/2,"b":across+ww/2,"z0":z,"z1":z+wh,"kind":"window"}
                if any(hole["a"]<o["b"]+p.frame_width and hole["b"]>o["a"]-p.frame_width
                       and hole["z0"]<o["z1"]+p.frame_width and hole["z1"]>o["z0"]-p.frame_width for o in openings):continue
                openings.append(hole)
        # Two real wall surfaces. Splitting only horizontal bands avoids a dense rectangular grid.
        zs=sorted({0,h,*[o[key] for o in openings for key in ("z0","z1")]})
        for z0,z1 in zip(zs,zs[1:]):
            active=sorted((o for o in openings if o["z0"]<(z0+z1)/2<o["z1"]),key=lambda o:o["a"])
            start=-span/2
            for end in [*[o["a"] for o in active],span/2]:
                if end>start:
                    rectangle(side,start,end,z0,z1,0,body)
                    rectangle(side,start,end,z0,z1,-t,body)
                if end!=span/2:start=next(o["b"] for o in active if o["a"]==end)
        for o in openings:
            a,b,z0,z1=(o[key] for key in ("a","b","z0","z1"))
            # Full-thickness reveals connect the outer and inner shell around the empty opening.
            for edges in [((a,z0),(a,z1)),((b,z1),(b,z0)),((a,z1),(b,z1)),((b,z0),(a,z0))]:
                (u0,v0),(u1,v1)=edges
                mesh.face([point(side,u0,0,v0),point(side,u1,0,v1),point(side,u1,-t,v1),point(side,u0,-t,v0)],[[0,1,2,3]],trim)
            f=p.frame_width
            for u in (a-f/2,b+f/2):strip_box(side,u,z0,f,z1-z0,.06,.03,trim)
            strip_box(side,(a+b)/2,z1,b-a+2*f,f,.06,.03,trim)
            if o["kind"]=="window":
                strip_box(side,(a+b)/2,z0-f,b-a+2*f,f,.17,.075,trim)
                if p.window_glass=="recessed":
                    lit=random.value()<p.lit_window_fraction
                    rectangle(side,a,b,z0,z1,-p.reveal_depth,"#c49a56" if lit else glass,"glass","#ba8136" if lit else None)
            elif p.door_state=="closed":
                # An actual thin leaf behind the exterior face, with interior space beyond it.
                strip_box(side,(a+b)/2,z0,b-a,z1-z0,.045,-p.reveal_depth,glass)
    # Cornices and edge piers protrude as solids; their dimensions remain independent of shading.
    mesh.box(0,0,h,w+.32,d+.32,.18,trim)
    for x in (-w/2+.12,w/2-.12):
        for y in (-d/2-.025,d/2+.025):mesh.box(x,y,floor,.12,.12,h-floor,trim)
    if volume.roof=="gable":
        rise=min(w*.32,3.5)
        mesh.face([(-w/2-.2,-d/2-.2,h+.18),(w/2+.2,-d/2-.2,h+.18),(0,-d/2-.2,h+.18+rise),
                   (-w/2-.2,d/2+.2,h+.18),(w/2+.2,d/2+.2,h+.18),(0,d/2+.2,h+.18+rise)],
                  [[0,1,2],[3,5,4],[0,3,4,1],[0,2,5,3],[1,4,5,2]],"#9c5939")
        mesh.box(0,0,h+.18+rise,.17,d+.5,.13,"#b5734b")
    else:
        for level in range(volume.setbacks):
            z=h+.18+level*p.floor_height*.7;ratio=.76**(level+1)
            mesh.box(0,0,z,w*ratio,d*ratio,p.floor_height*.7,body)
            mesh.box(0,0,z+p.floor_height*.7,w*ratio+.18,d*ratio+.18,.15,trim)
    return mesh
