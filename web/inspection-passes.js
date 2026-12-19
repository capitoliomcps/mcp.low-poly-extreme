import { RIG_BONES } from './body-state.js';
import * as THREE from 'three';
import { SEGMENTS } from './body-segments.js';

const segmentOf = new Map(SEGMENTS.flatMap((s,i) => s.bones.map(b => [b,i+1])));

// Reserve black for the environment. A permutation spreads adjacent IDs over RGB.
function color(index) {
  return (index * 0x9e3779) & 0xffffff;
}

export function inspectionPasses(view, spec, renderer) {
  const roots = new Map();
  for (const [i, entry] of (spec.objects ?? []).entries()) {
    const root = view.getSceneObject(entry.id);
    if (root) roots.set(root, {base:(i+1)*32, id:entry.id});
  }
  const materials = new Map();
  function material(key, options) {
    if (!materials.has(key)) materials.set(key, new THREE.MeshBasicMaterial({
      side:THREE.DoubleSide, fog:false, toneMapped:false, ...options,
    }));
    return materials.get(key);
  }
  function render(mode, beauty) {
    const undo = [];
    const legend = {};
    function set(obj,key,value) {
      const old = obj[key];
      undo.push(() => { obj[key] = old; });
      obj[key] = value;
    }
    try {
      if (mode === 'clean') {
        for (const node of roots.keys()) set(node,'visible',false);
        beauty();
        return;
      }
      set(view.scene,'background',new THREE.Color(0));
      set(renderer.shadowMap,'enabled',false);
      view.scene.traverse(mesh => {
        if (!mesh.isMesh) {
          if (mesh.isLine || mesh.isSprite || mesh.isPoints) set(mesh,'visible',false);
          return;
        }
        if (mesh.instanceColor) set(mesh,'instanceColor',null);
        if (mode === 'wire') {
          set(mesh,'material',material('wire',{wireframe:true}));
          return;
        }
        let parent = mesh;
        while (parent && !roots.has(parent)) parent = parent.parent;
        const owner = roots.get(parent);
        function label(segment) {
          if (!owner) return 0;
          const rgb = color(owner.base + segment);
          legend['#'+rgb.toString(16).padStart(6,'0')] = {object:owner.id, segment:SEGMENTS[segment-1]?.name};
          return rgb;
        }
        const attrs = mesh.geometry.attributes;
        if (mode === 'regions' && owner && mesh.isSkinnedMesh && attrs.skinIndex && mesh.skeleton.bones.length === RIG_BONES) {
          const palette = mesh.skeleton.bones.map(b => new THREE.Color(label(segmentOf.get(b.name) ?? 0)));
          // Read the original rig's single bone directly. Never replace shared
          // geometry attributes while the contact solver updates the mesh.
          const key = 'rig:' + owner.base;
          if (!materials.has(key)) {
            materials.set(key, new THREE.ShaderMaterial({
              side: THREE.DoubleSide,
              uniforms: { palette: {value:palette} },
              vertexShader: `
                #include <common>
                #include <skinning_pars_vertex>
                uniform vec3 palette[${RIG_BONES}];
                flat varying vec3 maskColor;
                void main() {
                  #include <skinbase_vertex>
                  #include <begin_vertex>
                  #include <skinning_vertex>
                  #include <project_vertex>
                  int dominant = 0;
                  for (int k = 1; k < 4; k++) if (skinWeight[k] > skinWeight[dominant]) dominant = k;
                  maskColor = palette[int(skinIndex[dominant])];
                }`,
              fragmentShader: `
                flat varying vec3 maskColor;
                void main() {
                  gl_FragColor = vec4(maskColor, 1.0);
                  #include <colorspace_fragment>
                }`,
            }));
          }
          set(mesh,'material',materials.get(key));
        } else {
          const rgb = label(0);
          set(mesh,'material',material(rgb,{color:rgb}));
        }
      });
      renderer.render(view.scene,view.camera);
      return legend;
    } finally {
      for (const restore of undo.reverse()) restore();
    }
  }
  return {render, dispose() { for (const m of materials.values()) m.dispose(); }};
}
