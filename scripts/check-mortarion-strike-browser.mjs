// Real MortarionBossScreen against an offline raid server. No Supabase, no real strike.
// The comic word appears only after a confirmed hit and never covers the damage number.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import postcss from 'postcss';
import tailwindcss from 'tailwindcss';
import autoprefixer from 'autoprefixer';

const { chromium } = createRequire(import.meta.url)('playwright');
const out = process.env.MORTARION_OUT ?? '/tmp/mortarion-strike';
mkdirSync(out, { recursive: true });
const server = `
let hp = 5e7;
const state = extra => ({active:true,enabled:true,startsAt:'2026-01-01T00:00:00Z',endsAt:'2099-01-01T00:00:00Z',maxHp:1e8,hp,hitsInHour:0,maxHitsInHour:60,nextHitAt:null,serverNow:new Date().toISOString(),top10:[],...extra});
export const getMortarionBossState = async () => state();
export const hitMortarionBoss = async () => {
  if (window.__refuse) throw Error('mortarion_cooldown');
  hp -= 123456; return state({hitDamage:123456});
};
export const getMortarionRewardStatus = async () => ({canClaim:false,claimed:false});
export const claimMortarionReward = async () => { throw Error('offline'); };
export const MortarionRewardPanel = () => null;
`;
const bundle = await build({
  stdin: { resolveDir: resolve('.'), loader: 'tsx', contents: `
import {createRoot} from 'react-dom/client';
import {MortarionBossScreen} from './src/components/MortarionBossScreen';
import {LanguageProvider} from './src/game/i18n';
import {useGame} from './src/game/actions';
import {createInitialGame} from './src/game/engine';
const game=createInitialGame(); game.player.name='Рагнар'; game.appearance='m1'; useGame.set(game);
createRoot(document.getElementById('root')).render(<LanguageProvider><MortarionBossScreen playerId="fixture"/></LanguageProvider>);` },
  bundle: true, write: false, outdir: '/tmp/mortarion-bundle', format: 'iife', jsx: 'automatic', minify: true,
  alias: { '@': resolve('src') },
  define: { 'import.meta.env': '{"BASE_URL":"/","DEV":false,"PROD":false}' },
  loader: { '.webp': 'dataurl', '.png': 'dataurl', '.svg': 'dataurl' },
  plugins: [{ name: 'offline', setup(b) {
    b.onResolve({ filter: /(mortarionBoss|mortarionRewards|MortarionRewardPanel)$/ }, () => ({ path: 'raid', namespace: 'offline' }));
    b.onResolve({ filter: /\/supabase$/ }, () => ({ path: 'supabase', namespace: 'offline' }));
    b.onLoad({ filter: /^raid$/, namespace: 'offline' }, () => ({ contents: server, loader: 'js' }));
    b.onLoad({ filter: /^supabase$/, namespace: 'offline' }, () => ({ contents: 'export const supabase={from(){throw Error("offline")},rpc(){throw Error("offline")}};', loader: 'js' }));
  } }],
});
const js = bundle.outputFiles.find(f => f.path.endsWith('.js')).text;
const css = bundle.outputFiles.filter(f => f.path.endsWith('.css')).map(f => f.text).join('\n');
const shell = (await postcss([tailwindcss(), autoprefixer()]).process(readFileSync('src/index.css', 'utf8'), { from: 'src/index.css' })).css;
const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><style>${shell}\n${css}</style><div id="root"></div><script>${js.replaceAll('</script', '<\\/script')}</script>`;

const browser = await chromium.launch(existsSync('/opt/pw-browsers/chromium') ? { executablePath: '/opt/pw-browsers/chromium' } : {});
try {
  await Promise.all([[320, 'ru'], [360, 'en'], [390, 'ru'], [430, 'en'], [390, 'en', true]].map(async ([width, lang, reduced]) => {
    const page = await browser.newPage({ viewport: { width, height: 760 }, deviceScaleFactor: 2, reducedMotion: reduced ? 'reduce' : 'no-preference' });
    const errors = []; page.on('pageerror', e => errors.push(String(e)));
    // Only the closing timer is stretched, so the frozen contact frame can be photographed.
    await page.addInitScript(l => {
      localStorage.setItem('territory-language', l);
      const real = window.setTimeout.bind(window);
      window.setTimeout = (fn, ms, ...rest) => real(fn, ms === 1560 ? 6000 : ms, ...rest);
    }, lang);
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== 'http://127.0.0.1:4175') return route.abort();
      if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: html });
      const file = resolve('public', '.' + url.pathname);
      return existsSync(file) ? route.fulfill({ path: file }) : route.fulfill({ status: 404, body: '' });
    });
    await page.goto('http://127.0.0.1:4175/');
    const attack = page.locator('.mortarion-raid__attack'), word = page.getByTestId('comic-callout');
    await page.waitForFunction(() => !document.querySelector('.mortarion-raid__attack')?.disabled);
    await page.evaluate(() => { window.__refuse = true; });
    await attack.click(); await page.waitForTimeout(600);
    assert.equal(await word.count(), 0, 'A refused strike shows no word');
    await page.evaluate(() => { window.__refuse = false; });
    await attack.click();
    assert.equal(await word.count(), 0, 'The word waits for contact');
    await page.waitForFunction(() => { const e = document.querySelector('[data-testid=comic-callout]'); if (!e || Number(getComputedStyle(e).opacity) <= .95) return false; document.getAnimations().forEach(a => a.pause()); return true; }, undefined, { timeout: 4000, polling: 'raf' });
    assert.ok((lang === 'ru' ? ['БАМ!', 'ХРЯСЬ!', 'БДЫЩ!'] : ['BAM!', 'CRACK!', 'BOOM!']).includes(await word.textContent()));
    const box = await page.evaluate(() => {
      const r = s => { const b = document.querySelector(s).getBoundingClientRect(); return { left: b.left, right: b.right, top: b.top, bottom: b.bottom }; };
      return { word: r('.comic-callout svg'), damage: r('.mortarion-raid__damage'), arena: r('.mortarion-raid__arena') };
    });
    await page.locator('.mortarion-raid__arena').screenshot({ path: `${out}/${width}-${lang}${reduced ? '-reduced' : ''}.png` });
    const apart = box.word.right <= box.damage.left + 6 || box.word.bottom <= box.damage.top + 6 || box.word.top >= box.damage.bottom - 6;
    assert.ok(apart, `${width}: the word covers the damage ${JSON.stringify(box)}`);
    assert.ok(box.word.left >= box.arena.left && box.word.right <= box.arena.right && box.word.top >= box.arena.top, `${width}: the word is cut ${JSON.stringify(box)}`);
    await page.waitForFunction(() => !document.querySelector('[data-testid=comic-callout]'), undefined, { timeout: 12000 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
    await page.close();
  }));
} finally { await browser.close(); }
console.log('PASS Mortarion strike: comic word only after a confirmed hit, damage readable, 320/360/390/430 RU/EN, reduced motion');
