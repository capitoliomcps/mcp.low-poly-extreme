import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pilotHashes } from '../web/ual-pilot.js';

const assets = new URL('../web/assets/', import.meta.url);
const digest = data => createHash('sha256').update(data).digest('hex');

export async function readPilot() {
  const manifest = await readFile(new URL('ual-pilot.json', assets));
  if (digest(manifest) !== 'f5652c8a78605836280828d2ebd036b799ee1fa3598a4debdef5ba210681b521') {
    throw Error('Manifesto ou autorização de distribuição local divergente');
  }
  const data = await readFile(new URL(JSON.parse(manifest).file, assets));
  if (digest(data) !== pilotHashes.pilot) throw Error('SHA-256 divergente no pacote do piloto');
  return data;
}
