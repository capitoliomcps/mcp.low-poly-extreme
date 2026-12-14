import asyncio
import json
import subprocess

import pytest
import server


def call(name, **args):
    result = asyncio.run(server.mcp.call_tool(name, args))
    return result.structured_content or json.loads(result.content[0].text)


def test_timeline(tmp_path, monkeypatch):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR",str(tmp_path))
    def create(name):
        src = call("create_low_poly_scene",scene=dict(name=name, width=320,height=180,
            animation=dict(frames=15,fps=24),insertion_appearance="color",
            camera=dict(location=[0,-4,2],target=[0,0,0]),
            cameras=[dict(id="side",name="Side",location=[4,0,2],target=[0,0,0])],
            objects=[dict(id="block",kind="cube",location=[1,0,0],color="#aa3311")]))
        return dict(scene_id=src["scene_id"],revision=src["revision"])
    a,b=create("one"),create("two")
    clips=[dict(**a,first=2,last=4),dict(**a,first=5,last=7,camera_id="side"),dict(**b,first=8,last=9)]
    def save(items,version=0):
        return call("save_low_poly_timeline",clips=items,expected_version=version)
    with pytest.raises(Exception,match="câmera"):
        save([dict(clips[0],camera_id="bad")])
    assert save(clips)["frames"]==8
    assert save(clips,1)["version"]==1
    with pytest.raises(Exception,match="Outra edição"):
        save([])
    call("revise_low_poly_scene",scene_id=a["scene_id"],base_revision=a["revision"],changes={"sky_color":"#aaaaee"})
    pinned=call("get_low_poly_timeline_source",**a)["scene"]
    assert pinned.get("sky_color") != "#aaaaee"
    assert pinned["cameras"][0]["id"] == "side"
    saved=call("get_low_poly_timeline")
    assert [c["source_changed"] for c in saved["clips"]]==[True,True,False]
    assert [c["start_frame"] for c in saved["clips"]]==[1,4,7]
    output=call("export_low_poly_timeline",expected_version=1)
    raw=subprocess.check_output(["ffmpeg","-v","error","-i",output["file"],"-pix_fmt","gray","-f","rawvideo","-"])
    n=320*180
    assert len(raw)==8*n
    def delta(i,j):
        return sum(abs(x-y) for x,y in zip(raw[i*n:(i+1)*n],raw[j*n:(j+1)*n]))/n
    assert delta(0,3)>1 and delta(0,6)<.5
    with pytest.raises(Exception,match="reduza"):
        save([clips[0],dict(clips[1],transition="black",transition_frames=3)],1)
    with pytest.raises(Exception,match="reduza"):
        save([clips[0],dict(clips[1],transition="white",transition_frames=2),
              dict(clips[2],transition="black",transition_frames=1)],1)
    mixed = save([clips[0],dict(clips[1],transition="dissolve",transition_frames=1),
                  dict(clips[2],transition="black",transition_frames=1)],1)
    assert mixed["frames"] == 6
    output=call("export_low_poly_timeline",expected_version=2)
    result=subprocess.check_output(["ffmpeg","-v","error","-i",output["file"],"-pix_fmt","gray","-f","rawvideo","-"])
    assert len(result)==6*n
    assert sum(result[4*n:5*n])/n < 3
    assert sum(abs(v-(a+b)/2) for v,a,b in zip(result[2*n:3*n],raw[:n],raw[3*n:4*n]))/n < 3
    from pathlib import Path
    pack = call("export_low_poly_timeline_guides",expected_version=2)
    root = Path(pack["folder"])
    info = json.loads((root/"index.json").read_text())
    assert [f["frames"] for f in info["files"]] == [3,3,2,6]
    for item in info["files"]:
        raw = subprocess.check_output(["ffmpeg","-v","error","-i",str(root/item["video"]),"-pix_fmt","gray","-f","rawvideo","-"])
        assert len(raw)==item["frames"]*n
        if item["video"]=="scene.mp4":
            assert sum(raw[4*n:5*n])/n < 3
    text = (root/"scene-motion.txt").read_text()
    assert "@Video1" in text and "Cross-dissolve" in text and "Fade through black" in text
    assert "Match camera side" in (root/"shot-002-combined.txt").read_text()
    assert "Cross-dissolve" not in (root/"shot-002-motion.txt").read_text()
    assert "@Video" not in (root/"scene-context.txt").read_text()


def test_guide_timing():
    from scene_spec import Animation
    from timeline_guides import timing
    animation = Animation(frames=24,fps=10,editorial_reverse=dict(start_frame=3,end_frame=7),
                          speed_windows=[dict(start=.3,end=.5,rate=0)])
    clock,runs = timing(animation,2,8)
    assert clock == [2,5,4,4,4,3,6]
    assert [r["rate"] for r in runs] == [None,-1,0,-1,None]
