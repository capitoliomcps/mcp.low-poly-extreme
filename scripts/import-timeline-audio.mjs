// Run locally with an authorized WAV on stdin. Only the small project receipt
// goes to stdout. No host filename reaches MCP or the saved edit.
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const [project,sha256,...extra]=process.argv.slice(2);
if (!/^[a-z0-9][a-z0-9_-]{0,47}$/.test(project||'') || !/^[a-f0-9]{64}$/.test(sha256||'') || extra.length)
  throw Error('Uso: node scripts/import-timeline-audio.mjs projeto sha256 < autorizado.wav');
let size=0;
const chunks=[];
for await (const chunk of process.stdin) {
  size+=chunk.length;
  if (size>16*1024*1024) throw Error('WAV acima de 16 MiB.');
  chunks.push(chunk);
}
const bytes=Buffer.concat(chunks);
if (createHash('sha256').update(bytes).digest('hex')!==sha256) throw Error('Hash diferente do WAV autorizado.');
const client=new Client({name:'timeline-audio',version:'1'});
try {
  await client.connect(new StdioClientTransport({
    command:process.env.LOW_POLY_PYTHON||'python3', args:[fileURLToPath(new URL('../server.py',import.meta.url))],
    env:{...process.env,LOW_POLY_UPDATE_CHECK:'0'}
  }));
  const result=await client.callTool({name:'import_low_poly_timeline_audio',
    arguments:{project,sha256,data_base64:bytes.toString('base64')}});
  const audio=result.isError ? null : result.structuredContent ?? JSON.parse(result.content[0].text);
  if(audio?.sha256!==sha256)
    throw Error('Importação recusada. Confira o projeto existente e o formato WAV PCM16 estéreo de 48 kHz.');
  console.log(JSON.stringify({project,bytes:size,audio}));
} finally {
  await client.close();
}
