// Offline capture of private previews built by build-preview.mjs.
import { chromium } from 'playwright';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, writeFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.argv[2];
const groups = JSON.parse(await readFile(join(root,'samples.json'), 'utf8'));
const total = groups.reduce((sum,g) => sum + g.samples.length, 0);
const executablePath = process.env.LOW_POLY_CHROMIUM_PATH || [chromium.executablePath(),
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome','/usr/bin/chromium','/usr/bin/google-chrome']
  .find(path => existsSync(path));
const browser = await chromium.launch({ executablePath,
  args:['--enable-unsafe-swiftshader','--disable-dev-shm-usage'] });
let count = 0, bytes = 0;
try {
  for (const [index, group] of groups.entries()) {
    const page = await browser.newPage({offline:true});
    await page.goto(pathToFileURL(join(root,String(index),'scene.html')).href + '#capture');
    await page.waitForFunction(() => window.lowPolyReady || window.lowPolyError);
    const spec = await page.evaluate(() => JSON.parse(document.querySelector('#scene-spec').textContent));
    const expected = JSON.parse(await readFile(join(root,String(index),'scene.json'),'utf8'));
    if (JSON.stringify(expected) !== JSON.stringify(spec)) throw Error('A base renderizada divergiu.');
    for (const sample of group.samples) {
      const {png,...info} = await page.evaluate(s => window.lowPolyTakeSample(s), sample);
      const image = Buffer.from(png.split(',')[1],'base64');
      bytes += image.length;
      if (bytes > 256*1024*1024) throw Error('Limite de capturas temporárias.');
      const sha256 = createHash('sha256').update(image).digest('hex');
      const file = join(root,sample.artifact_id);
      await writeFile(file+'.png', image, {flag:'wx'});
      await writeFile(file+'.json', JSON.stringify({...info,sha256,binding:sample.binding}), {flag:'wx'});
      count++;
      await writeFile(join(root,'progress.tmp'), JSON.stringify({phase:'rendering',frame:count,
        total_frames:total,percent:Math.min(99,Math.floor(100*count/total))}));
      await rename(join(root,'progress.tmp'),join(root,'progress.json'));
    }
    await page.close();
  }
} finally {
  await browser.close();
}
