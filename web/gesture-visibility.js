// Read a rendered pose. No draw, matrix update, material swap or GL state change.
// The depth and ownership masks sample pixel centres before photographic effects.
import { Matrix4, Vector3, DoubleSide, FrontSide } from 'three';
import { owner } from './ual-rig.js';

export const VISIBILITY_VERSION = 'gesture-visibility/1';
const regions = {
  head: ['Head', /^Head$/], neck: ['neck_01', /^neck_01$/],
  body: ['pelvis', /./], object: [null, null],
};
for (const [name, s] of [['left','l'], ['right','r']]) {
  regions[name+'_hand'] = ['hand_'+s, new RegExp('^(hand|(?:thumb|index|middle|ring|pinky)_.*)_'+s+'$')];
  regions[name+'_thumb_tip'] = ['thumb_03_'+s, new RegExp('^thumb_03_'+s+'$')];
  regions[name+'_forearm'] = ['lowerarm_'+s, new RegExp('^lowerarm_'+s+'$')];
  regions[name+'_foot'] = ['foot_'+s, new RegExp('^(foot|ball)_'+s+'$')];
  regions[name+'_shoulder'] = ['clavicle_'+s, new RegExp('^clavicle_'+s+'$')];
}

// Pixel floors are absolute delivery limits. The two portrait paths have the
// same requirements. A crop may remove pixels, but never lowers the floor.
export function visibilityLimits(anchor, width, height) {
  if (!Object.hasOwn(regions, anchor)) return null;
  const family = anchor.replace(/^(left|right)_/, '');
  const pixels = { thumb_tip:12, hand:64, forearm:64, foot:48, shoulder:48,
    neck:32, head:144, body:400, object:64 };
  return { format: width < height ? 'portrait' : 'landscape', min_pixels:pixels[family],
    min_inside:.95, min_visible:.5, min_contrast:10, min_margin:Math.ceil(Math.min(width,height)*.01) };
}

function clip(points, z, sign) {
  const result = [];
  let a = points.at(-1);
  for (const b of points) {
    const inside = sign * (b.z-z) >= 0;
    if (inside !== (sign * (a.z-z) >= 0)) result.push(a.clone().lerp(b, (z-a.z)/(b.z-a.z)));
    if (inside) result.push(b);
    a = b;
  }
  return result;
}

// Inverse axial depth interpolates linearly across the screen. Only the
// isolated region extends past the viewport, to measure clipping separately.
function triangle(a,b,c,side,object,targets,buffer) {
  const {width,height,depth,ids} = buffer;
  const bx=b.x-a.x, by=b.y-a.y, cx=c.x-a.x, cy=c.y-a.y, det=bx*cy-by*cx;
  if (!det || (side !== DoubleSide && (side === FrontSide) !== (det < 0))) return;
  let left=Math.ceil(Math.min(a.x,b.x,c.x)-.5), right=Math.floor(Math.max(a.x,b.x,c.x)-.5);
  let top=Math.ceil(Math.min(a.y,b.y,c.y)-.5), bottom=Math.floor(Math.max(a.y,b.y,c.y)-.5);
  // Bound extreme off-screen projections independently of the crop's short edge.
  const maxSpan=2*Math.max(width,height);
  if (targets.length && (right-left>maxSpan || bottom-top>maxSpan)) {
    for (const target of targets) target.error='projection_limit';
    targets=[];
  }
  if (!targets.length) {
    left=Math.max(left,0); top=Math.max(top,0);
    right=Math.min(right,width-1); bottom=Math.min(bottom,height-1);
  }
  for (let y=top; y<=bottom; ++y) for (let x=left; x<=right; ++x) {
    const dx=x+.5-a.x, dy=y+.5-a.y;
    const u=(dx*cy-dy*cx)/det, v=(bx*dy-by*dx)/det;
    if (u<0 || v<0 || u+v>1) continue;
    const d=a.z+u*(b.z-a.z)+v*(c.z-a.z);
    const index=y*width+x, inside=x>=0 && x<width && y>=0 && y<height;
    if (inside) {
      // Mesh traversal order does not establish the GPU winner on coplanar
      // surfaces. Mark only ties at the nearest depth, never hidden ties.
      const front=depth[index];
      if (Math.abs(d-front)<=1e-12*Math.max(d,front)) {
        if (ids[index]!==object) ids[index]=-1;
        depth[index]=Math.max(front,d);
      } else if (d>front) {
        depth[index]=d;
        ids[index]=object;
      }
    }
    for (const t of targets) {
      if (t.error) continue;
      if (t.out.size+t.isolated.size>=2_000_000) { t.error='projection_limit'; continue; }
      if (!inside) t.out.add(x+','+y);
      else if (d>(t.isolated.get(index) ?? 0)) t.isolated.set(index,d);
    }
  }
}

function rasterize(view,spec,targets,width,height) {
  const {camera,scene} = view;
  const buffer={width,height, depth:new Float64Array(width*height), ids:new Int32Array(width*height)};
  const objects=[{id:null,kind:'environment'},...(spec.objects ?? [])];
  const roots=new Map(objects.slice(1).map((item,i)=>[view.getSceneObject(item.id),i+1]));
  function project(p) {
    const inv=-1/p.z;
    p.applyMatrix4(camera.projectionMatrix);
    return p.set((p.x+1)*width/2, (1-p.y)*height/2, inv);
  }
  scene.traverseVisible(mesh=>{
    if (!mesh.layers.test(camera.layers)) return;
    if (!mesh.isMesh) {
      if (mesh.isSprite || mesh.isPoints || mesh.isLine) buffer.error='unsupported_geometry';
      return;
    }
    let root=mesh;
    while (root && !roots.has(root)) root=root.parent;
    const id=roots.get(root) ?? 0;
    const material=mesh.material;
    if (material.visible===false) return;
    // Only native static scenery uses positive, rigid instance transforms.
    // Project every copy as environment so a foreground copy can hide a target.
    const scenery = !root && mesh.userData.sceneryPart === true && !mesh.morphTexture;
    if ((mesh.isInstancedMesh && !scenery) || mesh.isBatchedMesh || Array.isArray(material) || material.transparent ||
        material.alphaTest || material.isShaderMaterial || material.displacementMap || !material.depthWrite) {
      buffer.error='unsupported_geometry';
      return;
    }
    if (mesh.matrixWorld.determinant()<0 && material.side!==DoubleSide) {
      buffer.error='unsupported_geometry';
      return;
    }
    const local=targets.filter(t=>t.root===root && root && !t.error);
    const matrix=camera.matrixWorldInverse.clone().multiply(mesh.matrixWorld);
    if (!mesh.isInstancedMesh) return projectMesh(mesh,matrix,id,local);
    const instance=new Matrix4();
    for (let i=0;i<mesh.count;i++) {
      mesh.getMatrixAt(i,instance);
      projectMesh(mesh,instance.premultiply(matrix),id,local);
    }
  });
  function projectMesh(mesh,matrix,id,local) {
    const g=mesh.geometry;
    const count=g.attributes.position.count, side=mesh.material.side;
    const vertices=[], screen=[];
    for (let i=0;i<count;i++) {
      const p=mesh.getVertexPosition(i,new Vector3()).applyMatrix4(matrix);
      if (!Number.isFinite(p.x+p.y+p.z)) { buffer.error='invalid_projection'; return; }
      vertices.push(p);
      screen.push(-p.z>=camera.near && -p.z<=camera.far ? project(p.clone()) : null);
    }
    // Majority of the three dominant joint labels, with fully blended positions.
    const subsets=local.map(t=>{
      if (t.anchor==='object') return null;
      const labels=new Uint8Array(count);
      if (mesh.isSkinnedMesh) for (let i=0;i<count;i++) labels[i]=+t.region.test(owner(mesh,i));
      return labels;
    });
    const index=g.index?.array;
    const end=Math.min(index?.length ?? count, g.drawRange.start+g.drawRange.count);
    const active=[];
    for (let k=g.drawRange.start;k+2<end;k+=3) {
      const i=index?.[k] ?? k, j=index?.[k+1] ?? k+1, l=index?.[k+2] ?? k+2;
      active.length=0;
      for (let n=0;n<local.length;n++) {
        const w=subsets[n];
        if (!w || w[i]+w[j]+w[l]>=2) active.push(local[n]);
      }
      if (screen[i] && screen[j] && screen[l]) {
        triangle(screen[i],screen[j],screen[l],side,id,active,buffer);
      } else {
        for (const t of active) t.error='depth_clipping';
        const polygon=clip(clip([vertices[i],vertices[j],vertices[l]],-camera.near,-1),-camera.far,1).map(p=>project(p.clone()));
        for (let n=2;n<polygon.length;n++) triangle(polygon[0],polygon[n-1],polygon[n],side,id,[],buffer);
      }
    }
  }
  return {...buffer,objects,project};
}

function contrast(mask,rgba,width,height) {
  if (!rgba || rgba.length!==width*height*4) return null;
  const luma=i=>.2126*rgba[4*i]+.7152*rgba[4*i+1]+.0722*rgba[4*i+2];
  let sum=0, n=0;
  for (let i=0;i<mask.length;i++) if (mask[i]===1) {
    const x=i%width;
    for (const j of [x>=2?i-2:-1,x<width-2?i+2:-1,i-2*width,i+2*width]) {
      if (mask[j]===0) { sum+=Math.abs(luma(i)-luma(j)); n++; }
    }
  }
  return n ? sum/n : null;
}

function evaluate(target,buffer,rgba,meta,keepMasks) {
  const {width,height,objects,ids,depth}=buffer;
  const {rule,isolated,out,bone}=target;
  const limits=visibilityLimits(rule.anchor,width,height);
  const record={...structuredClone(rule),...meta,limits,status:'inconclusive',reasons:[]};
  const missing=target.error ?? buffer.error;
  if (missing) return {...record,reasons:[missing]};
  const total=isolated.size+out.size;
  if (!total) return {...record,reasons:['degenerate_projection']};
  const mask=new Uint8Array(width*height), blockers=new Map();
  let visible=0, self=0, other=0, prop=0, environment=0, ambiguous=0;
  let near=Infinity, far=0, gap=0, margin=Infinity;
  for (const [i,d] of isolated) {
    const x=i%width,y=Math.floor(i/width);
    near=Math.min(near,1/d); far=Math.max(far,1/d);
    margin=Math.min(margin,x,y,width-1-x,height-1-y);
    if (ids[i]===-1) { ambiguous++; mask[i]=6; continue; }
    if (d===depth[i] && objects[ids[i]].id===target.id) { visible++; mask[i]=1; continue; }
    const blocker=objects[ids[i]];
    blockers.set(blocker.id,(blockers.get(blocker.id) ?? 0)+1);
    gap+=1/d-1/depth[i];
    if (blocker.id===target.id) { self++; mask[i]=2; }
    else if (blocker.kind==='actor') { other++; mask[i]=3; }
    else if (blocker.id!==null) { prop++; mask[i]=4; }
    else { environment++; mask[i]=5; }
  }
  function point(node) {
    return buffer.project(new Vector3().setFromMatrixPosition(node.matrixWorld).applyMatrix4(target.camera.matrixWorldInverse));
  }
  const p=point(bone);
  if (!Number.isFinite(p.x+p.y+p.z) || p.z<=0) return {...record,reasons:['invalid_projection']};
  // Screen-space shoulder axis and head offset. Neither represents eye gaze.
  let screen;
  if (rule.actor) {
    const joints=['upperarm_l','upperarm_r','Head'].map(name=>target.root.getObjectByName(name));
    if (joints.every(Boolean)) {
      const [l,r,h]=joints.map(point);
      screen={shoulder_dx:(l.x-r.x)/width, shoulder_dy:(l.y-r.y)/height,
        head_dx:(h.x-(l.x+r.x)/2)/width, head_dy:(h.y-(l.y+r.y)/2)/height};
    }
  }
  if (ambiguous) return {...record,reasons:['ambiguous_depth'],
    point:{x:p.x/width,y:p.y/height,depth_m:1/p.z},depth_m:[near,far],
    pixels:{total,inside:isolated.size,visible,self,other,prop,environment,ambiguous},
    ...(keepMasks?{mask}:{})};
  const inside=isolated.size/total, fraction=isolated.size ? visible/isolated.size : null;
  const edge=contrast(mask,rgba,width,height);
  const reasons=record.reasons;
  if (inside<limits.min_inside || p.x<0 || p.x>=width || p.y<0 || p.y>=height) reasons.push('out_of_frame');
  else if (margin<limits.min_margin) reasons.push('edge');
  if (fraction!==null && fraction<limits.min_visible) {
    if (self) reasons.push('self_occlusion');
    if (other) reasons.push('actor_occlusion');
    if (prop) reasons.push('prop_occlusion');
    if (environment) reasons.push('environment_occlusion');
  }
  if (total<limits.min_pixels || (!reasons.length && visible<limits.min_pixels)) reasons.push('too_small');
  if (edge!==null && edge<limits.min_contrast) reasons.push('low_contrast');
  record.status=reasons.length?'failed':'passed';
  if (edge===null && visible) {
    reasons.push('missing_contrast');
    if (record.status==='passed') record.status='inconclusive';
  }
  if (!rgba || rgba.length!==width*height*4) {
    reasons.push('missing_image');
    record.status='inconclusive';
  }
  return {...record,screen,point:{x:p.x/width,y:p.y/height,depth_m:1/p.z},
    pixels:{total,inside:isolated.size,visible,self,other,prop,environment},
    blockers:[...blockers].map(([id,pixels])=>({id,pixels})),
    depth_m:isolated.size?[near,far]:null,mean_gap_m:visible<isolated.size?gap/(isolated.size-visible):null,
    inside_fraction:inside,visible_fraction:fraction,margin_px:isolated.size?margin:null,contrast:edge,
    ...(keepMasks?{mask}:{})};
}

// Each rule is a direction/1 coverage window or an audit-only {object,anchor:'object'}.
// Camera is the actually photographed view. Never silently credit a different view.
export function measureGestures(view,spec,rules,{frame,camera,rgba,keepMasks=false,format='native'}={}) {
  const {width,height}=view;
  const meta={frame,camera,format,width,height,source_frame:view.getCameraPose()?.source_frame,
    version:VISIBILITY_VERSION,artistic:'pending'};
  const targets=rules.map(rule=>{
    const {anchor,interval}=rule, id=rule.actor ?? rule.object;
    const root=view.getSceneObject(id);
    const known=Object.hasOwn(regions,anchor);
    const [joint,region]=known?regions[anchor]:[];
    const bone=joint ? root?.getObjectByName(joint) : root;
    let error;
    if (!known || !root || !bone || (anchor==='object')!==!!rule.object || (rule.actor && rule.object)) error='missing_region';
    else if (!rule.event || !Number.isInteger(frame) || !Number.isInteger(interval?.first) ||
        !Number.isInteger(interval.last) || interval.first<1 || interval.last>view.frames ||
        frame<interval.first || frame>interval.last) error='invalid_window';
    else if (!camera || camera!==rule.camera) error='wrong_camera';
    return {rule,anchor,root,id,bone,region,error,isolated:new Map(),out:new Set(),camera:view.camera};
  });
  if (!targets.length) return [];
  const buffer=rasterize(view,spec,targets,width,height);
  return targets.map(t=>evaluate(t,buffer,rgba,meta,keepMasks));
}

// One inclusive result per obligation. An edit resolves the camera for each
// frame; a deliberate omission is contextual information, never a waiver.
export function summarizeVisibility(rule,records,{format='native',cameraAt=()=>rule.camera,delayedFrom=1,delayedUntil}={}) {
  const {first,last}=rule.interval;
  if (!Number.isInteger(first) || !Number.isInteger(last) || first<1 || last<first || last>7200) throw RangeError('Janela inválida.');
  // Match the obligation before selecting individual frames. A subwindow
  // can use a containing capture, but never patch holes in an exact match.
  const candidates=records.filter(r=>r.format===format && r.actor===rule.actor && r.object===rule.object &&
    r.anchor===rule.anchor && r.event===rule.event && r.visibility===rule.visibility &&
    r.interval?.first<=first && r.interval.last>=last);
  const exact=new Set(candidates.filter(r=>r.interval.first===first && r.interval.last===last).map(r=>r.camera));
  const frames=[];
  for (let frame=first;frame<=last;frame++) {
    const camera=cameraAt(frame);
    const found=candidates.filter(r=>r.frame===frame && r.camera===camera &&
      (!exact.has(camera) || (r.interval.first===first && r.interval.last===last)));
    const sample=found.length===1?found[0]:null;
    const status=found.length===0?'not_run':sample?.status ?? 'inconclusive';
    frames.push({frame,camera,status,point:sample?.point,source_frame:sample?.source_frame,reasons:sample?.reasons ?? [found.length?'ambiguous_sample':'missing_sample'],
      intentional_delay:frame>=delayedFrom && frame<=delayedUntil && status==='failed'});
  }
  const status=frames.some(f=>f.status==='failed') ? 'failed'
    : frames.every(f=>f.status==='not_run') ? 'not_run'
    : frames.every(f=>f.status==='passed') ? 'passed' : 'inconclusive';
  return structuredClone({...rule,format,status,frames,artistic:'pending',blocking:rule.visibility==='required' && status!=='passed'});
}

// Compare the two *isolated* silhouettes, including their occluded pixels.
// A crossing is contextual. It never waives a separate required window.
export function silhouetteSeparation(a,b,{allowOverlap=false}={}) {
  const pending={status:'inconclusive',artistic:'pending'};
  if (!a?.mask || !b?.mask || !a.actor || !b.actor || a.actor===b.actor ||
      a.anchor!=='body' || b.anchor!=='body' || ['frame','camera','format','width','height','event']
        .some(key=>a[key]!==b[key]) || [a,b].some(r=>r.mask.length!==a.width*a.height ||
          !['passed','failed'].includes(r.status))) return {...pending,reasons:['missing_silhouette']};
  let overlap=0;
  for (let i=0;i<a.mask.length;i++) if (a.mask[i] && b.mask[i]) overlap++;
  const reasons=new Set();
  for (const r of [a,b]) {
    const partner=r.actor===a.actor ? b.actor : a.actor;
    const shared=allowOverlap ? r.blockers.find(o=>o.id===partner)?.pixels ?? 0 : 0;
    for (const reason of r.reasons) {
      if (shared && (reason==='too_small' || reason.endsWith('_occlusion'))) continue;
      reasons.add(reason);
    }
    if (!shared) continue;
    // Individual warnings change at the fraction threshold. Always test
    // both limits after crediting only the partner's pixels.
    const {visible,inside,self,other,prop,environment}=r.pixels;
    const credited=visible+shared;
    const tooSmall=credited<r.limits.min_pixels;
    const minimum=inside*r.limits.min_visible;
    if (credited<minimum || tooSmall) {
      if (self) reasons.add('self_occlusion');
      if (other>shared) reasons.add('actor_occlusion');
      if (prop) reasons.add('prop_occlusion');
      if (environment) reasons.add('environment_occlusion');
    }
    if (tooSmall) reasons.add('too_small');
  }
  if (overlap && !allowOverlap) reasons.add('overlap');
  return {...pending,status:reasons.size?'failed':'passed',reasons:[...reasons],frame:a.frame,
    camera:a.camera,format:a.format,actors:[a.actor,b.actor],overlap,allowOverlap,dx:a.point.x-b.point.x};
}

// Use the actual composited image for contrast, without rendering another
// frame into the live canvas. A symmetric crop changes only a camera copy.
export function readGestureFrame(view,spec,canvas,rules,{frame,camera,rendered,blur,mode},
    {cropWidth=view.width,format=cropWidth===view.width?'native':'crop',keepMasks=false}={}) {
  const {width,height}=view, x=(width-cropWidth)/2;
  if (!Number.isInteger(x) || x<0 || cropWidth<=0) throw RangeError('Recorte central inválido.');
  const sample={...view,width:cropWidth};
  if (x) {
    sample.camera=view.camera.clone();
    sample.camera.setViewOffset(width,height,x,0,cropWidth,height);
  }
  const selected=rules ?? (spec.direction?.coverage ?? spec.choreography?.plan?.coverage ?? []).filter(r=>
    frame>=r.interval.first && frame<=r.interval.last && r.camera===camera);
  if (!selected.length) return [];
  let rgba;
  if (rendered && canvas.width===width && canvas.height===height) {
    const copy=document.createElement('canvas');
    copy.width=cropWidth; copy.height=height;
    const ctx=copy.getContext('2d');
    ctx.drawImage(canvas,-x,0);
    rgba=ctx.getImageData(0,0,cropWidth,height).data;
  }
  if (!rgba) return selected.map(rule=>({...structuredClone(rule),frame,camera,format,width:cropWidth,height,
    version:VISIBILITY_VERSION,artistic:'pending',status:'inconclusive',reasons:['missing_image']}));
  return measureGestures(sample,spec,selected,{frame,camera,format,rgba,keepMasks})
    .map(r=>({...r,mode,blur,crop_x:x}));
}
