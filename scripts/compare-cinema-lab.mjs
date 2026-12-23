// Render the real stop-frame controls at every Q, without touching the user's projects.
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FRAMES,FPS } from '../web/cinema-rig.js';

const out=process.argv[2];
if (!out?.endsWith('.mp4')) throw Error('Indique um arquivo .mp4 novo.');
const html=execFileSync(process.execPath,[fileURLToPath(new URL('build-cinema-lab.mjs',import.meta.url))],
  {encoding:'utf8',maxBuffer:4*1024*1024});
const dir=await mkdtemp(join(tmpdir(),'extreme-optics-'));
let browser;
try {
  const executablePath=process.env.LOW_POLY_CHROMIUM_PATH || (process.platform==='darwin'
    ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined);
  browser=await chromium.launch({executablePath,args:['--enable-unsafe-swiftshader']});
  const page=await browser.newPage();
  await page.setContent(html);
  for(let q=1;q<=FRAMES;q++) {
    const png=await page.evaluate(q=>{
      const el=id=>document.getElementById('cinema-'+id);
      const board=document.createElement('canvas');
      board.width=1304; board.height=460;
      const ctx=board.getContext('2d');
      ctx.fillStyle='#14181a';ctx.fillRect(0,0,board.width,board.height);
      el('frame').value=q;
      for(const [id,x,title] of [['a',8,'A    Referência'],['b',656,'B    Híbrido']]){
        el(id).click();
        if(!el('error').hidden) throw Error(el('error').innerText);
        ctx.fillStyle=id==='a'?'#d0d4d2':'#ffad72';
        ctx.font='600 21px Helvetica, sans-serif';
        ctx.fillText(title,x+8,33);
        ctx.drawImage(el('screen'),x,50);
        ctx.font='14px monospace';
        ctx.fillText(el('data').textContent.replaceAll(/ +/g,' '),x+8,440);
        ctx.font='15px monospace';
        ctx.textAlign='right';
        ctx.fillText(id==='a'?'Rodas paralelas    ·    0°':'Esterço individual    ·    180°',x+630,32);
        ctx.textAlign='left';
      }
      ctx.fillStyle='#14181a';ctx.fillRect(606,56,36,23);
      ctx.fillStyle='#fff';ctx.fillText('Q'+String(q).padStart(2,'0'),610,73);
      return board.toDataURL('image/png').split(',')[1];
    },q);
    await writeFile(join(dir,q+'.png'),Buffer.from(png,'base64'));
  }
  execFileSync('ffmpeg',['-loglevel','error','-n','-framerate',String(FPS),'-start_number','1',
    '-i',join(dir,'%d.png'),'-vf','scale=out_color_matrix=bt709','-pix_fmt','yuv420p','-c:v','libx264',
    '-crf','15','-colorspace','bt709','-color_trc','bt709','-color_primaries','bt709','-movflags','+faststart',out]);
  console.log(FRAMES,'quadros comparados a',FPS,'fps.');
} finally {
  await browser?.close();
  await rm(dir,{recursive:true,force:true});
}
