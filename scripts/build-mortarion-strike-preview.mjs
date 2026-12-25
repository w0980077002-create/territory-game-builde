// Real MortarionBossScreen against an offline raid server: no Supabase, no real strike.
// Page for check-mortarion-strike-browser.py.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import postcss from 'postcss';
import tailwindcss from 'tailwindcss';
import autoprefixer from 'autoprefixer';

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
writeFileSync('/tmp/territory-mortarion-strike.html', html);
