import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pilotHashes } from '../web/ual-pilot.js';

const assets = new URL('../web/assets/', import.meta.url);
const digest = data => createHash('sha256').update(data).digest('hex');

export async function readPilot() {
  const manifest = await readFile(new URL('ual-pilot.json', assets));
  if (digest(manifest) !== '3f6663970d5365b92f15f2ad8fd25c1a708a036ab7c2a692a4c879eda8f1a725') {
    throw Error('Manifesto ou autorização de distribuição divergente');
  }
  const data = await readFile(new URL(JSON.parse(manifest).file, assets));
  if (digest(data) !== pilotHashes.pilot) throw Error('SHA-256 divergente no pacote do piloto');
  return data;
}
