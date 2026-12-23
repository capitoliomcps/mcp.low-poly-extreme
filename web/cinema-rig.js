// Hybrid test track. The production scene graph and saved SceneSpec remain untouched.
import * as THREE from 'three';
import { buildCar } from './vehicles.js';
import { driveAt } from './vehicle-prototype.js';
import { attentionAt, focusAt, focusDepth, lensForGate, motionAt, progressAt } from './optics-prototype.js';

export const FPS = 24, FRAMES = 48, END = (FRAMES-1)/FPS;
const RAD = Math.PI/180;
const sign = [1.95,-4.3,1.24];
const track = [{t:0,p:[5,-8,2.15]}, {t:1,p:[12,-4,2.85]}, {t:END,p:[16,7,2.12]}];
const world = ([x,y,z]) => [x,z,-y];

export function createRig() {
  const car = buildCar('#e65420');
  const { axles } = car.userData;
  const wheels = new Set(axles.map(({group}) => group));
  const body = new THREE.Group();
  for (const child of [...car.children]) if (!wheels.has(child)) body.add(child);
  car.add(body);
  const geometry = {
    rearAxle:axles[0].group.position.x, frontAxle:axles[1].group.position.x,
    halfTrack:Math.abs(axles[0].group.position.z), wheelRadius:axles[0].radius,
    // The sedan has only 8 mm of clearance between tyre and arch.
    rollPerG:.6, pitchPerG:.25,
  };
  const camera = new THREE.PerspectiveCamera(42,16/9,.1,140);
  function pose(seconds, { hybrid=true, rate=1, lens=32, lead=.15 }={}) {
    const drive = driveAt(seconds,{...geometry,rate});
    const {location, rotation_z, velocity, distance} = drive;
    const yaw = hybrid ? rotation_z*RAD : Math.atan2(velocity[1],velocity[0]);
    car.position.set(...world(location));
    car.rotation.y = yaw;
    body.rotation.set(hybrid ? drive.body.roll*RAD : 0, 0, hybrid ? drive.body.pitch*RAD : 0,'YZX');
    axles.forEach(({group,radius},i) => {
      const w = drive.wheels[i];
      group.rotation.set(0,hybrid ? w.steer*RAD : 0,hybrid ? w.spin*RAD : -distance/radius);
    });

    const eye = motionAt(track,seconds).p;
    const subject = [location[0],location[1],.78];
    const pan = progressAt(seconds,.02,.48);
    const pull = progressAt(seconds+lead,.02,.48);
    const { target } = attentionAt(eye,sign,subject,pan,pull);
    camera.position.set(...world(eye));
    camera.lookAt(...world(target));
    camera.setFocalLength(hybrid ? lensForGate(lens,camera.aspect,{fit:'horizontal'}) : lens);
    const depth = p => Math.max(camera.near,focusDepth(eye,target,p));
    // A subject behind the camera is irrelevant once its weight is zero.
    const focus = focusAt(depth(sign),depth(subject),pull);
    camera.updateMatrixWorld();
    car.updateMatrixWorld();
    return {drive,focus,yaw,pan,pull,eye,target};
  }
  return {car,body,camera,pose,geometry};
}

export function testTrack(rig) {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#c6dde2');
  scene.fog = new THREE.Fog('#c6dde2',21,74);
  const materials = new Map();
  function mesh(shape,color,x,y,z) {
    if (!materials.has(color)) materials.set(color,new THREE.MeshStandardMaterial({color,flatShading:true}));
    const node = new THREE.Mesh(shape,materials.get(color));
    node.position.set(...world([x,y,z]));
    node.receiveShadow = true;
    scene.add(node);
    return node;
  }
  const unit = new THREE.BoxGeometry();
  function box(x,y,z,w,d,h,color,angle=0) {
    const node=mesh(unit,color,x,y,z);
    node.scale.set(w,h,d);
    node.rotation.y=angle;
    node.castShadow=true;
    return node;
  }
  const cx=rig.geometry.rearAxle, cy=Math.sqrt(100-cx*cx);
  const ring=(r,w,y,color)=>{
    const strip=mesh(new THREE.RingGeometry(r-w/2,r+w/2,160),color,cx,cy,y);
    strip.rotation.x=-Math.PI/2;
  };
  box(0,0,-.17,160,160,.3,'#b9a78a');
  ring(10,5.8,0,'#474f57');
  for (const radius of [7.45,12.55]) ring(radius,.085,.006,'#fff0ca');
  const curb=new THREE.RingGeometry(6.85,7.15,4,1,0,Math.PI/24);
  for(let k=0;k<48;k++){
    const tile=mesh(curb,k%2 ? '#d25432' : '#f5ece0',cx,cy,.01);
    tile.rotation.x=-Math.PI/2;
    tile.rotation.z=k*Math.PI/24;
  }
  for(let i=0;i<40;i++) {
    const a=i*Math.PI/20;
    const r=28+7*Math.sin(2.7*i), h=4+2*Math.cos(1.6*i);
    box(cx+r*Math.cos(a),cy+r*Math.sin(a),h/2,4+i%3,5,h,i%2?'#b9a891':'#d1c0a8',a);
    // Secondary roof line and a deep fascia to read the scale of the curve.
    box(cx+r*Math.cos(a),cy+r*Math.sin(a),h-.55,4.05+i%3,5.05,.27,'#795f50',a);
    if(i%2) {
      const x=cx+23*Math.cos(a),y=cy+23*Math.sin(a);
      box(x,y,1,.2,.2,2,'#584e48');
      const tree=mesh(new THREE.ConeGeometry(1,3+i%3,6),'#456961',x,y,2.3);
      tree.castShadow=true;
    }
  }
  const [x,y,z]=sign, angle=.66;
  box(x,y,z/2,.08,.08,z,'#42454a');
  box(x,y,z,.82,.08,.82,'#312e28',angle);
  box(x+.04,y-.05,z,.74,.04,.74,'#ffb629',angle);
  for(const side of [-1,1]) {
    const arm=box(x+.09,y-.105,z+.104*side,.36,.038,.105,'#242833',angle);
    arm.rotateZ(-side*.7);
  }
  const sun=new THREE.DirectionalLight('#fff1d6',3.2);
  sun.position.set(4,16,9);
  sun.target.position.set(4,0,-5);
  sun.castShadow=true;
  Object.assign(sun.shadow.camera,{left:-15,right:15,top:15,bottom:-15,near:.2,far:55});
  sun.shadow.camera.updateProjectionMatrix();
  sun.shadow.mapSize.set(1024,1024);
  sun.shadow.normalBias=.012;
  scene.add(sun,sun.target,new THREE.HemisphereLight('#e5f3ff','#d6c1af',1.75),rig.car);
  rig.car.traverse(node=>{if(node.isMesh) node.castShadow=node.receiveShadow=true;});
  return scene;
}
