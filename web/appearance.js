import * as THREE from 'three';

const converted = new WeakSet();

function luminance(color) {
  return 0.2126 * color.r + 0.7152 * color.g + 0.0722 * color.b;
}

// Retain a restrained range of value differences so joints, openings and facets stay readable.
export function clayColor(color, target = new THREE.Color()) {
  const value = 0.07 + 0.45 * Math.sqrt(THREE.MathUtils.clamp(luminance(color), 0, 1));
  return target.setRGB(value, value, value);
}

export function neutralColor(color) {
  const value = luminance(color);
  return color.setRGB(value, value, value);
}

export function applyAppearance(root, appearance) {
  if (appearance !== 'clay') return;
  const materials = new Map();
  root.traverse((object) => {
    if (!object.isMesh || converted.has(object)) return;
    const instances = object.isInstancedMesh && object.instanceColor;
    const original = Array.isArray(object.material) ? object.material : [object.material];
    const replacements = original.map((source) => {
      if (!materials.has(source)) materials.set(source, new Map());
      const variants = materials.get(source);
      const key = Boolean(instances);
      if (!variants.has(key)) {
        const material = source.clone();
        if (material.color) {
          if (instances) material.color.setRGB(1, 1, 1);
          else clayColor(source.color, material.color);
        }
        for (const map of ['map', 'emissiveMap', 'metalnessMap', 'roughnessMap', 'envMap']) {
          if (map in material) material[map] = null;
        }
        if ('roughness' in material) material.roughness = 0.94;
        for (const property of ['metalness', 'emissiveIntensity', 'clearcoat', 'transmission', 'sheen', 'iridescence']) {
          if (property in material) material[property] = 0;
        }
        material.emissive?.setRGB(0, 0, 0);
        variants.set(key, material);
      }
      return variants.get(key);
    });
    if (instances) {
      const colors = instances.clone();
      const color = new THREE.Color();
      const base = original[0].color ?? new THREE.Color(1, 1, 1);
      for (let index = 0; index < colors.count; index += 1) {
        color.fromBufferAttribute(instances, index).multiply(base);
        clayColor(color, color);
        colors.setXYZ(index, color.r, color.g, color.b);
      }
      colors.needsUpdate = true;
      object.instanceColor = colors;
    }
    object.material = Array.isArray(object.material) ? replacements : replacements[0];
    converted.add(object);
  });
}
