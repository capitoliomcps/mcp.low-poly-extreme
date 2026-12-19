// Only the directed resource layer accepts qualified IDs. The legacy player
// continues to see exactly the same map of 24 short names, even after preload.
import included from './assets/universal-motions.json' with { type: 'json' };

const libraries = {
  ual1: {
    names: included.filter(name => !['Walk_Formal_Loop', 'Crawl_Fwd_Loop'].includes(name)),
    source: 'd1cb4537efa4c06a953ca951e5935062f88c2580ac68e45045592d587bddb43d',
  },
  ual2: {
    names: ['Idle_No_Loop', 'Idle_Rail_Call', 'Idle_Rail_Loop', 'Yes'],
    source: '8cee20ab1bc55130092447e810e26df22dd2803eccc54f52137a7d54d7ab88a8',
  },
};

export const pilotHashes = {
  pilot: 'f3416775194328817f245de9158ca27dc291fbcc4d9c3931db73bdff5a975527',
  mannequin: 'a4862f4bcdf6471730efc89aaa489cd7d69098361e3568eb320138dc3b296760',
  female: '2ee6cc3fe888d9b144afa8cc4b2ab7bfc5d13a0d5b7548df777f61f64ad65fa6',
};

export function directedMotion(id, model = 'universal_pro') {
  const match = typeof id === 'string' && /^(ual[12])\/(\w+)(?::in_place:([a-f0-9]{64}))?$/.exec(id);
  if (!match || !libraries[match[1]].names.includes(match[2])
      || (match[3] && libraries[match[1]].source !== match[3])
      || !['male', 'universal_male', 'universal_pro', 'female', 'universal_female'].includes(model)) {
    throw Error(`Clipe dirigido indisponível: ${id} (${model})`);
  }
  return { name: match[2], pilot: match[1] === 'ual2' };
}
