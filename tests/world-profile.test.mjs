import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import {
  choiceToOverrides,
  overrideToChoice,
  summarizeVehicleRule,
} from '../web/world-profile-controls.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const PUBLISHED = '123456789abc';
const EXTERNAL_REV = 'aaaabbbbcccc';
const REALISTIC_REV = 'abcdef012345';
const CARTOON_REV = 'fedcba987654';
const INELIGIBLE_REV = '001122334455';
const INELIGIBLE_REALISTIC_REV = '66778899aabb';
const LEGACY_ON_REV = '778899aabbcc';
const LEGACY_ALIGNED_REV = '8899aabbccdd';

test('world profile helper mappings and vehicle rule summaries', () => {
  assert.equal(overrideToChoice(undefined), 'inherit');
  assert.equal(overrideToChoice({}), 'inherit');
  assert.equal(overrideToChoice({ vehicle_impact_response: true }), 'on');
  assert.equal(overrideToChoice({ vehicle_impact_response: false }), 'off');

  assert.deepEqual(choiceToOverrides('inherit'), {});
  assert.deepEqual(choiceToOverrides('on'), { vehicle_impact_response: true });
  assert.deepEqual(choiceToOverrides('off'), { vehicle_impact_response: false });

  assert.match(
    summarizeVehicleRule({
      worldRules: {
        profile: 'studio',
        rules: {
          vehicle_impact_response: {
            effective: true,
            source: 'legacy',
            profile_default: false,
            eligible: true,
            reason: null,
          },
        },
      },
      profile: 'studio',
      choice: 'inherit',
      publishedProfile: 'studio',
      publishedChoice: 'inherit',
    }),
    /legado do Estúdio.*padrão do Estúdio é desligada/,
  );

  assert.match(
    summarizeVehicleRule({
      worldRules: {
        profile: 'studio',
        rules: {
          vehicle_impact_response: {
            effective: true,
            source: 'legacy',
            profile_default: false,
            eligible: true,
            reason: null,
          },
        },
      },
      profile: 'cartoon',
      choice: 'inherit',
      publishedProfile: 'studio',
      publishedChoice: 'inherit',
    }),
    /desliga a reação do carro que estava ligada/,
  );

  assert.match(
    summarizeVehicleRule({
      worldRules: {
        profile: 'studio',
        rules: {
          vehicle_impact_response: {
            effective: false,
            source: 'profile',
            profile_default: false,
            eligible: false,
            reason: 'a cena não tem carros dirigidos em rota.',
          },
        },
      },
      profile: 'realistic',
      choice: 'inherit',
      publishedProfile: 'studio',
      publishedChoice: 'inherit',
    }),
    /sem efeito nesta cena: a cena não tem carros dirigidos em rota\./,
  );

  assert.match(
    summarizeVehicleRule({
      worldRules: {
        profile: 'studio',
        rules: {
          vehicle_impact_response: {
            effective: false,
            source: 'profile',
            profile_default: false,
            eligible: false,
            reason: 'a cena não tem carros dirigidos em rota.',
          },
        },
      },
      profile: 'studio',
      choice: 'on',
      publishedProfile: 'studio',
      publishedChoice: 'inherit',
    }),
    /Não é possível ligar por exceção nesta cena: a cena não tem carros dirigidos em rota\./,
  );

  assert.match(
    summarizeVehicleRule({
      worldRules: {
        profile: 'realistic',
        rules: {
          vehicle_impact_response: {
            effective: true,
            source: 'profile',
            profile_default: true,
            eligible: false,
            reason: 'a cena não tem carros dirigidos em rota.',
          },
        },
      },
      profile: 'studio',
      choice: 'on',
      publishedProfile: 'realistic',
      publishedChoice: 'inherit',
    }),
    /Reação do carro ligada por exceção, sem efeito nesta cena: a cena não tem carros dirigidos em rota\./,
  );
});

test('world profile UI replaces legacy reaction control, rehearses, handles CAS, legacy studio alignment, ineligible Realistic, Cartoon off, and 430px layout', async t => {
  let browser;
  for (const executablePath of [process.env.LOW_POLY_CHROMIUM_PATH, undefined,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium']) {
    try {
      browser = await chromium.launch({ executablePath, headless: true });
      break;
    } catch { /* use another installed Chromium */ }
  }
  if (!browser) { t.skip('Chromium indisponível'); return; }
  t.after(() => browser.close());

  const baseScene = {
    name: 'perfis', preset: 'studio', width: 640, height: 360, animation: { frames: 96, fps: 24 },
    camera: { location: [0, -14, 9], target: [0, 0, 0], lens: 35 },
    objects: [
      { id: 'cubo', kind: 'cube', location: [3, 0, 0] },
      { id: 'carro', kind: 'car', location: [-5, 0, 0], keyframes: [{ frame: 96, location: [5, 0, 0] }] },
    ],
    pose_events: { cubo: [{ at: 8, location: [2, 0, 0], rotation_z: 0 }] },
  };
  const impacts = {
    schema: 1, engine: 'mock', hz: 240,
    tracks: { cubo: [{ at: 8, hz: 240, impact_at: 40, car_id: 'carro', poses: [[2, 0, 0, 0, 0, 0, 1]] }] },
    vehicle_tracks: { carro: { at: 12, hz: 240, poses: [[-4, 0, 4, 0, 0, 0, 1]] } },
  };
  const makeRules = (profile, overrides = {}, { effective = false, source, eligible = true, reason = null } = {}) => {
    const profileDefault = profile === 'realistic';
    const hasOverride = Object.hasOwn(overrides, 'vehicle_impact_response');
    const resolvedSource = source ?? (hasOverride ? 'override' : 'profile');
    return {
      profile,
      configured: profile !== 'studio' || hasOverride,
      overrides,
      rules: {
        vehicle_impact_response: {
          effective,
          source: resolvedSource,
          profile_default: profileDefault,
          eligible,
          reason,
          applies: effective && eligible,
        },
      },
    };
  };

  const state = {
    project: 'test',
    scene_id: 'perfis',
    revision: PUBLISHED,
    scene: baseScene,
    vehicle_response_available: true,
    world_rules: makeRules('studio', {}, { effective: false, eligible: true }),
    references: [],
    project_location: { configured: true, has_content: true, display_folder: '/tmp/test' },
  };

  const host = `export class App {
    constructor() {
      window.mockApp = this;
      window.mockCalls = [];
      window.mockState = ${JSON.stringify(state)};
      window.mockNext = {};
    }
    connect() { setTimeout(() => this.ontoolresult({ structuredContent: mockState }), 20); return Promise.resolve(); }
    getHostCapabilities() { return {}; }
    updateModelContext() { return Promise.resolve({}); }
    async callServerTool({ name, arguments: args }) {
      if (!name.endsWith('_world_profile')) return { structuredContent: structuredClone(mockState) };
      mockCalls.push({ name, args });
      if (mockNext.error) {
        const text = mockNext.error;
        delete mockNext.error;
        return { isError: true, content: [{ type: 'text', text }] };
      }
      const prevRules = mockState.world_rules;
      const prevEffective = Boolean(prevRules?.rules?.vehicle_impact_response?.effective);
      const eligible = Boolean(prevRules?.rules?.vehicle_impact_response?.eligible);
      const reason = prevRules?.rules?.vehicle_impact_response?.reason ?? null;
      const profile = args.profile ?? 'studio';
      const overrides = args.overrides ?? {};
      const profileDefault = profile === 'realistic';
      const hasOverride = Object.hasOwn(overrides, 'vehicle_impact_response');
      const nextEffective = hasOverride ? Boolean(overrides.vehicle_impact_response) : profileDefault;
      const nextSource = hasOverride ? 'override' : 'profile';
      const nextRules = {
        profile,
        configured: profile !== 'studio' || hasOverride,
        overrides,
        rules: {
          vehicle_impact_response: {
            effective: nextEffective,
            source: nextSource,
            profile_default: profileDefault,
            eligible,
            reason,
            applies: nextEffective && eligible,
          },
        },
      };
      const ruleChanges = prevEffective !== nextEffective
        ? { vehicle_impact_response: [prevEffective, nextEffective] }
        : {};
      const nextScene = structuredClone(mockState.scene);
      delete nextScene.impact_poses;
      if (profile === 'studio') delete nextScene.world_profile;
      else nextScene.world_profile = profile;
      if (hasOverride) nextScene.world_rule_overrides = overrides;
      else delete nextScene.world_rule_overrides;
      if (nextEffective) nextScene.vehicle_impact_response = true;
      else delete nextScene.vehicle_impact_response;
      if (eligible) {
        const poses = ${JSON.stringify(impacts)};
        if (!nextEffective || mockNext.noHandover) delete poses.vehicle_tracks;
        nextScene.impact_poses = poses;
      }
      if (name.startsWith('rehearse')) {
        return {
          structuredContent: {
            scene: nextScene,
            contacts: { contacts: [] },
            world_rules: nextRules,
            rule_changes: ruleChanges,
          },
        };
      }
      mockState.scene = nextScene;
      mockState.world_rules = nextRules;
      mockState.vehicle_response_available = nextEffective || eligible;
      mockState.revision = !eligible
        ? '${INELIGIBLE_REALISTIC_REV}'
        : profile === 'realistic'
          ? '${REALISTIC_REV}'
          : profile === 'studio'
            ? '${LEGACY_ALIGNED_REV}'
            : '${CARTOON_REV}';
      return { structuredContent: structuredClone(mockState) };
    }
  }`;

  const [template, css, bundle] = await Promise.all([
    readFile(new URL('../web/director-app.html', import.meta.url), 'utf8'),
    readFile(new URL('../web/director-app.css', import.meta.url), 'utf8'),
    build({
      entryPoints: [join(root, 'web/director-app.js')],
      bundle: true,
      write: false,
      format: 'iife',
      loader: { '.glb': 'binary' },
      logLevel: 'silent',
      plugins: [{
        name: 'host-fixture',
        setup(buildPlugin) {
          buildPlugin.onResolve({ filter: /^@modelcontextprotocol\/ext-apps$/ }, () => ({ path: 'mcp', namespace: 'fixture' }));
          buildPlugin.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: host, loader: 'js' }));
        },
      }],
    }),
  ]);

  const page = await browser.newPage({ viewport: { width: 1280, height: 1080 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.setContent('<style>body{margin:0}iframe{border:0;width:100vw;height:100vh}</style><iframe id="app"></iframe>');
  const html = template
    .replace('<!-- DIRECTOR_CSS -->', () => css)
    .replace('<!-- DIRECTOR_JS -->', () => bundle.outputFiles[0].text.replace(/<\/script/gi, '<\\/script'));
  await page.locator('#app').evaluate((node, content) => { node.srcdoc = content; }, html);

  const frame = page.frameLocator('#app');
  const el = id => frame.locator('#' + id);
  const toggle = el('world-profile-toggle');
  const legacyToggle = el('vehicle-response-toggle');
  const panel = el('world-profile-controls');
  const profileSelect = el('world-profile-select');
  const reactionSelect = el('world-profile-vehicle-response');
  const summary = el('world-profile-rule-summary');
  const scope = el('world-profile-scope');
  const rehearse = el('world-profile-rehearse');
  const apply = el('world-profile-apply');
  const cancel = el('world-profile-cancel');
  const status = el('world-profile-status');

  const calls = () => frame.locator('body').evaluate(() => mockCalls);
  const mock = patch => frame.locator('body').evaluate((_, p) => Object.assign(mockNext, p), patch);
  const push = patch => frame.locator('body').evaluate((_, p) => {
    Object.assign(mockState, p);
    mockApp.ontoolresult({ structuredContent: structuredClone(mockState) });
  }, patch);
  async function pixelsAt(value) {
    if (await el('play').getAttribute('data-playing') === 'true') await el('play').click();
    await el('scrubber').evaluate((slider, val) => {
      slider.value = val;
      slider.dispatchEvent(new Event('input', { bubbles: true }));
    }, String(value));
    return frame.locator('#stage > canvas:not(#path-canvas)').evaluate(node => node.toDataURL());
  }
  const until = (locator, text) => locator.filter({ hasText: text }).waitFor();

  await el('revision').and(frame.locator(`[title="${PUBLISHED}"]`)).waitFor();
  assert.equal(await toggle.isHidden(), false, 'world profile toggle is visible when world_rules is present');
  assert.equal(await legacyToggle.isHidden(), true, 'legacy reaction button stays hidden to avoid duplicate controls');
  const publishedPixels = await pixelsAt(60);

  await toggle.click();
  assert.equal(await panel.isHidden(), false);
  assert.equal(await profileSelect.inputValue(), 'studio');
  assert.equal(await reactionSelect.inputValue(), 'inherit');
  assert.match(await scope.textContent(), /Nesta versão, os perfis ajustam a reação do carro após o impacto\./);
  assert.equal(await rehearse.isDisabled(), true, 'cannot rehearse unchanged profile/overrides');
  assert.equal(await apply.isDisabled(), true);
  assert.equal(await el('export-mp4').isDisabled(), true);
  assert.equal(await el('prop-toggle').isDisabled(), true);

  await profileSelect.selectOption('realistic');
  assert.equal(await rehearse.isDisabled(), false);
  assert.equal(await apply.isDisabled(), true, 'cannot save before rehearsing');
  assert.match(await summary.textContent(), /perfil Realista liga a reação do carro/);

  await mock({ error: 'Error executing tool rehearse_low_poly_world_profile: Não é possível ligar a reação do carro: cena sem suporte.' });
  await reactionSelect.selectOption('on');
  await rehearse.click();
  await until(status, 'Não é possível ligar a reação do carro: cena sem suporte.');
  assert.doesNotMatch(await status.textContent(), /Error executing tool/);
  assert.equal(await status.getAttribute('data-error'), 'true');
  assert.equal(await apply.isDisabled(), true);

  await reactionSelect.selectOption('inherit');
  await rehearse.click();
  await until(status, 'passa a reagir');
  assert.notEqual(await pixelsAt(60), publishedPixels, 'rehearsal shows vehicle physics on screen');
  assert.equal(await apply.isDisabled(), false);
  assert.deepEqual((await calls()).at(-1), {
    name: 'rehearse_low_poly_world_profile',
    args: { project: 'test', scene_id: 'perfis', base_revision: PUBLISHED, profile: 'realistic', overrides: {} },
  });

  await profileSelect.selectOption('cartoon');
  assert.equal(await pixelsAt(60), publishedPixels, 'changing dropdown discards rehearsal');
  assert.equal(await apply.isDisabled(), true);

  await profileSelect.selectOption('realistic');
  await rehearse.click();
  await until(status, 'passa a reagir');
  await cancel.click();
  assert.equal(await panel.isHidden(), true);
  assert.equal(await pixelsAt(60), publishedPixels, 'cancel restores published scene');
  assert.equal(await el('export-mp4').isDisabled(), false);
  assert.ok((await calls()).every(call => call.name.startsWith('rehearse')), 'nothing applied before confirmar');

  // External revision closes the rehearsal panel cleanly (CAS).
  await toggle.click();
  await profileSelect.selectOption('realistic');
  await rehearse.click();
  await until(status, 'passa a reagir');
  await push({ revision: EXTERNAL_REV });
  await panel.waitFor({ state: 'hidden' });
  assert.equal(await pixelsAt(60), publishedPixels);

  // Stale revision error keeps panel open so retry succeeds with updated base_revision.
  await toggle.click();
  await profileSelect.selectOption('realistic');
  await rehearse.click();
  await until(status, 'passa a reagir');
  await mock({ error: 'A cena recebeu outra revisão. Atualize o painel antes de mudar o perfil de mundo.' });
  await apply.click();
  await until(status, 'outra revisão');
  assert.equal(await panel.isHidden(), false);
  await apply.click();
  await el('revision').and(frame.locator(`[title="${REALISTIC_REV}"]`)).waitFor();
  assert.equal(await panel.isHidden(), true);
  assert.deepEqual((await calls()).at(-1), {
    name: 'apply_low_poly_world_profile',
    args: { project: 'test', scene_id: 'perfis', base_revision: EXTERNAL_REV, profile: 'realistic', overrides: {} },
  });
  assert.notEqual(await pixelsAt(60), publishedPixels, 'applied realistic reaction stays on screen');

  // Switching to Cartoon warns and turns OFF the reaction that was enabled.
  await toggle.click();
  assert.equal(await profileSelect.inputValue(), 'realistic');
  assert.equal(await reactionSelect.inputValue(), 'inherit');
  await profileSelect.selectOption('cartoon');
  assert.match(await summary.textContent(), /desliga a reação do carro que estava ligada/);
  await rehearse.click();
  await until(status, 'segue o percurso dirigido, sem reação física.');
  assert.doesNotMatch(await status.textContent(), /após o impacto/);
  assert.equal(await pixelsAt(60), publishedPixels);
  await apply.click();
  await el('revision').and(frame.locator(`[title="${CARTOON_REV}"]`)).waitFor();
  assert.deepEqual((await calls()).at(-1), {
    name: 'apply_low_poly_world_profile',
    args: { project: 'test', scene_id: 'perfis', base_revision: REALISTIC_REV, profile: 'cartoon', overrides: {} },
  });

  // Legacy scene with reaction ON: user can rehearse and apply Estúdio + Seguir o perfil to align to Studio default (off).
  await push({
    revision: LEGACY_ON_REV,
    scene: { ...baseScene, vehicle_impact_response: true, impact_poses: impacts },
    vehicle_response_available: true,
    world_rules: makeRules('studio', {}, { effective: true, source: 'legacy', eligible: true }),
  });
  await el('revision').and(frame.locator(`[title="${LEGACY_ON_REV}"]`)).waitFor();
  await toggle.click();
  assert.equal(await profileSelect.inputValue(), 'studio');
  assert.equal(await reactionSelect.inputValue(), 'inherit');
  assert.equal(await rehearse.isDisabled(), false, 'legacy scene with reaction ON can align to Studio default');
  await rehearse.click();
  await until(status, 'segue o percurso dirigido, sem reação física.');
  assert.equal(await pixelsAt(60), publishedPixels);
  await apply.click();
  await el('revision').and(frame.locator(`[title="${LEGACY_ALIGNED_REV}"]`)).waitFor();
  assert.deepEqual((await calls()).at(-1), {
    name: 'apply_low_poly_world_profile',
    args: { project: 'test', scene_id: 'perfis', base_revision: LEGACY_ON_REV, profile: 'studio', overrides: {} },
  });

  // Ineligible scene with reaction OFF: choosing "Ligada" is blocked with reason; Realistic remains allowed.
  await push({
    revision: INELIGIBLE_REV,
    scene: { name: 'estatica', preset: 'studio', width: 640, height: 360, animation: { frames: 24, fps: 24 }, objects: [] },
    vehicle_response_available: false,
    world_rules: makeRules('studio', {}, {
      effective: false,
      eligible: false,
      reason: 'a cena não tem carros dirigidos em rota.',
    }),
  });
  await el('revision').and(frame.locator(`[title="${INELIGIBLE_REV}"]`)).waitFor();
  assert.equal(await toggle.isHidden(), false);
  await toggle.click();
  await reactionSelect.selectOption('on');
  assert.match(await summary.textContent(), /Não é possível ligar por exceção nesta cena: a cena não tem carros dirigidos em rota\./);
  assert.equal(await rehearse.isDisabled(), true, 'cannot rehearse override ON on ineligible scene when reaction is OFF');
  assert.equal(await apply.isDisabled(), true);

  await reactionSelect.selectOption('inherit');
  await profileSelect.selectOption('realistic');
  assert.equal(await rehearse.isDisabled(), false);
  assert.match(await summary.textContent(), /sem efeito nesta cena: a cena não tem carros dirigidos em rota\./);
  await rehearse.click();
  await until(status, 'sem efeito nesta cena: a cena não tem carros dirigidos em rota.');
  assert.equal(await apply.isDisabled(), false);
  await apply.click();
  await el('revision').and(frame.locator(`[title="${INELIGIBLE_REALISTIC_REV}"]`)).waitFor();

  // Ineligible scene where reaction is already ON (e.g. after Realistic): choosing "Ligado" override remains allowed.
  await toggle.click();
  await profileSelect.selectOption('studio');
  await reactionSelect.selectOption('on');
  assert.equal(await rehearse.isDisabled(), false, 'override ON remains enabled when ineligible scene already has reaction ON');
  assert.match(await summary.textContent(), /Reação do carro ligada por exceção, sem efeito nesta cena: a cena não tem carros dirigidos em rota\./);
  await cancel.click();

  // 430px mobile layout must fit without horizontal overflow.
  await page.setViewportSize({ width: 430, height: 1000 });
  await toggle.click();
  const size = await el('director-shell').evaluate(node => ({ viewport: node.clientWidth, content: node.scrollWidth }));
  assert.ok(size.content <= size.viewport, JSON.stringify(size));
  assert.deepEqual(errors, []);
});
