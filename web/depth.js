import * as THREE from 'three';
import { clayColor, neutralColor } from './appearance.js';

export const DEFAULT_DEPTH_SETTINGS = Object.freeze({ near: .06, far: 210, invert: false, glass: 'surface' });

export function depthSettings(patch = {}, previous = DEFAULT_DEPTH_SETTINGS) {
  const settings = { ...previous, ...patch };
  if (!Number.isFinite(settings.near) || !Number.isFinite(settings.far) || settings.near < .06 || settings.far > 210 || settings.near >= settings.far) {
    throw new RangeError('Depth exige 0,06 ≤ near < far ≤ 210 metros, com intervalo fixo para a sequência.');
  }
  if (typeof settings.invert !== 'boolean' || !['surface', 'ignore'].includes(settings.glass)) throw new TypeError('Depth exige invert booleano e glass surface ou ignore.');
  return { near: settings.near, far: settings.far, invert: settings.invert, glass: settings.glass };
}

function glassMesh(node) {
  if (node.userData.depthRole) return node.userData.depthRole === 'glass';
  const materials = Array.isArray(node.material) ? node.material : [node.material];
  return materials.length > 0 && materials.every(material => material?.userData.depthRole === 'glass');
}

// The depth vertex path preserves skinning, morphs, instancing and articulated geometry.
export function createDepthPass(renderer, scene, camera, width, height, initial = {}) {
  let settings = depthSettings(initial);
  const uniforms = {
    lowPolyNear: { value: settings.near }, lowPolyFar: { value: settings.far },
    lowPolyInvert: { value: settings.invert ? 1 : 0 }, lowPolyPacked: { value: 0 },
  };
  const material = new THREE.MeshDepthMaterial({ side: THREE.DoubleSide, blending: THREE.NoBlending });
  material.toneMapped = false;
  material.onBeforeCompile = shader => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader.replace('varying vec2 vHighPrecisionZW;', 'varying vec2 vHighPrecisionZW;\nvarying float vLowPolyViewZ;')
      .replace('#include <project_vertex>', '#include <project_vertex>\nvLowPolyViewZ = -mvPosition.z;');
    shader.fragmentShader = `
      uniform float lowPolyNear;
      uniform float lowPolyFar;
      uniform float lowPolyInvert;
      uniform float lowPolyPacked;
      varying float vLowPolyViewZ;
      #include <clipping_planes_pars_fragment>
      void main() {
        #include <clipping_planes_fragment>
        float depth = clamp((vLowPolyViewZ - lowPolyNear) / (lowPolyFar - lowPolyNear), 0.0, 1.0);
        float value = floor(mix(1.0 - depth, depth, lowPolyInvert) * 65535.0 + 0.5);
        if (lowPolyPacked > 0.5) {
          float highByte = floor(value / 256.0);
          gl_FragColor = vec4(highByte / 255.0, mod(value, 256.0) / 255.0, 0.0, 1.0);
        } else {
          gl_FragColor = vec4(vec3(value / 65535.0), 1.0);
        }
      }`;
  };
  material.customProgramCacheKey = () => 'low-poly-linear-view-z-uint16-v1';
  const target = new THREE.WebGLRenderTarget(width, height, { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
    format: THREE.RGBAFormat, type: THREE.UnsignedByteType, depthBuffer: true, stencilBuffer: false, samples: 0 });
  target.texture.colorSpace = THREE.NoColorSpace;
  target.texture.generateMipmaps = false;

  function render(packed = false) {
    const saved = { target: renderer.getRenderTarget(), toneMapping: renderer.toneMapping, outputColorSpace: renderer.outputColorSpace,
      clearColor: renderer.getClearColor(new THREE.Color()), clearAlpha: renderer.getClearAlpha(), autoClear: renderer.autoClear,
      viewport: renderer.getViewport(new THREE.Vector4()), scissor: renderer.getScissor(new THREE.Vector4()),
      scissorTest: renderer.getScissorTest(), shadows: renderer.shadowMap.enabled,
      background: scene.background, fog: scene.fog, overrideMaterial: scene.overrideMaterial };
    const hidden = [];
    try {
      if (settings.glass === 'ignore') scene.traverse(node => { if (node.isMesh && glassMesh(node)) { hidden.push([node, node.visible]); node.visible = false; } });
      scene.background = null; scene.fog = null; scene.overrideMaterial = material;
      renderer.toneMapping = THREE.NoToneMapping; renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
      renderer.autoClear = true; renderer.shadowMap.enabled = false; renderer.setScissorTest(false);
      uniforms.lowPolyNear.value = settings.near; uniforms.lowPolyFar.value = settings.far;
      uniforms.lowPolyInvert.value = settings.invert ? 1 : 0; uniforms.lowPolyPacked.value = packed ? 1 : 0;
      const farValue = settings.invert ? 1 : 0;
      renderer.setClearColor(new THREE.Color().setRGB(farValue, farValue, packed ? 0 : farValue), 1);
      renderer.setRenderTarget(packed ? target : null);
      renderer.render(scene, camera);
    } finally {
      for (const [node, visible] of hidden) node.visible = visible;
      scene.background = saved.background; scene.fog = saved.fog; scene.overrideMaterial = saved.overrideMaterial;
      renderer.setRenderTarget(saved.target); renderer.toneMapping = saved.toneMapping; renderer.outputColorSpace = saved.outputColorSpace;
      renderer.setClearColor(saved.clearColor, saved.clearAlpha); renderer.autoClear = saved.autoClear;
      renderer.shadowMap.enabled = saved.shadows; renderer.setViewport(saved.viewport); renderer.setScissor(saved.scissor); renderer.setScissorTest(saved.scissorTest);
    }
  }
  function metadata() {
    return { width, height, ...settings, bit_depth: 16, encoding: 'linear-view-z-uint16',
      quantization_step_m: (settings.far - settings.near) / 65535,
      camera_clipping: { near: camera.near, far: camera.far },
      camera: { position: camera.getWorldPosition(new THREE.Vector3()).toArray(),
        quaternion: camera.getWorldQuaternion(new THREE.Quaternion()).toArray(),
        projection_matrix: camera.projectionMatrix.toArray(), world_matrix: camera.matrixWorld.toArray(),
        matrix_order: 'column-major', camera_forward: '-Z', units: 'metres' },
      glass_scope: 'Apenas superfícies explicitamente marcadas como glass; nenhuma inferência por cor ou nome.',
      convention: settings.invert ? 'near=0; far e fundo=65535' : 'near=65535; far e fundo=0',
      range_scope: 'Intervalo fixo em metros no eixo Z da câmera. Distâncias fora do intervalo saturam; a câmera conserva seu próprio recorte. Não é luminância nem distância radial.' };
  }
  return {
    render: () => render(false),
    readDepth16() {
      render(true);
      const pixels = new Uint8Array(width * height * 4);
      renderer.readRenderTargetPixels(target, 0, 0, width, height, pixels);
      const values = new Array(width * height);
      // WebGL rows start at the bottom; PNG and the viewer start at the top.
      for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const offset = ((height - 1 - y) * width + x) * 4;
        values[y * width + x] = pixels[offset] * 256 + pixels[offset + 1];
      }
      return { ...metadata(), values };
    },
    setSettings(patch) { settings = depthSettings(patch, settings); return { ...settings }; },
    getSettings: () => ({ ...settings }),
    metadata,
    dispose() { material.dispose(); target.dispose(); },
  };
}

// Local preview only: the exact original material, light and palette identities survive each render.
export function createClayPreview(scene) {
  const cache = new WeakMap(), instances = new WeakMap(), materials = new Set();
  function clay(source) {
    if (cache.has(source)) return cache.get(source);
    const result = source.clone();
    if (result.color) clayColor(source.color, result.color);
    for (const key of ['map', 'emissiveMap', 'metalnessMap', 'roughnessMap', 'envMap']) if (key in result) result[key] = null;
    if ('roughness' in result) result.roughness = .94;
    for (const key of ['metalness', 'emissiveIntensity', 'clearcoat', 'transmission', 'sheen', 'iridescence']) if (key in result) result[key] = 0;
    result.emissive?.setRGB(0, 0, 0);
    materials.add(result); cache.set(source, result); return result;
  }
  return {
    render(callback) {
      const changed = [], lights = [], background = scene.background, fog = scene.fog;
      try {
        scene.traverse(node => {
          if (node.isLight && node.color) { lights.push([node, node.color.clone()]); neutralColor(node.color); }
          if (!node.isMesh) return;
          changed.push([node, node.material, node.instanceColor]);
          node.material = Array.isArray(node.material) ? node.material.map(clay) : clay(node.material);
          if (node.isInstancedMesh && node.instanceColor) {
            if (!instances.has(node.instanceColor)) {
              const attribute = node.instanceColor.clone(), color = new THREE.Color();
              for (let i = 0; i < attribute.count; i++) { color.fromBufferAttribute(attribute, i); clayColor(color, color); attribute.setXYZ(i, color.r, color.g, color.b); }
              instances.set(node.instanceColor, attribute);
            }
            node.instanceColor = instances.get(node.instanceColor);
          }
        });
        if (background?.isColor) scene.background = neutralColor(background.clone());
        if (fog) { scene.fog = fog.clone(); neutralColor(scene.fog.color); }
        return callback();
      } finally {
        for (const [node, material, instanceColor] of changed) { node.material = material; if (node.isInstancedMesh) node.instanceColor = instanceColor; }
        for (const [node, color] of lights) node.color.copy(color);
        scene.background = background; scene.fog = fog;
      }
    },
    dispose() { for (const material of materials) material.dispose(); },
  };
}
