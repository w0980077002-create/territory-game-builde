// Real ForgeScreen and real forgeAttempt; only the cloud transport is a local echo. No player data.
import { build } from 'esbuild';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import postcss from 'postcss';
import tailwindcss from 'tailwindcss';
import autoprefixer from 'autoprefixer';

const stubs = {
  '@/game/cloud': `export async function saveCloudSave(_id,state){window.__saves=(window.__saves||0)+1;await new Promise(r=>setTimeout(r,window.__saveDelay||0));if(window.__failSave)return false;window.__saved=structuredClone(state);return true;}
export function acceptMonopolyClaimReceipt(){throw Error('offline');}`,
  '@/game/supabase': `const row=()=>{const s=window.__saved;return {data:s?{game_state:s,gold:s.player.gold,forge_materials:s.forgeMaterials}:null,error:null};};
const chain=new Proxy(function(){},{get:(_,k)=>k==='then'?(done)=>done(row()):chain,apply:()=>chain});
export const supabase=new Proxy({},{get:(_,k)=>k==='rpc'?async()=>({data:false,error:null}):chain});`,
};
const entry = `
import React from 'react';
import {createRoot} from 'react-dom/client';
import {ForgeScreen} from './src/components/ForgeScreen';
import {useGame} from './src/game/actions';
import {LanguageProvider} from './src/game/i18n';
const gear=(id,name,slot,extra)=>({id,name,icon:'⚔️',slot,rarity:'rare',level:2,...extra});
const base=useGame.get();
useGame.set({...base,forgeMaterials:500,inventory:[{id:'fixture-helmet',name:'Железный шлем',icon:'⛑️',type:'equipment',rarity:'rare',qty:1,description:'',equipment:gear('fixture-helmet-eq','Железный шлем','helmet',{attack:0,defense:6,hp:40})}],
  player:{...base.player,level:10,gold:99999,equipped:{weapon:gear('fixture-sword','Меч викинга','weapon',{attack:14,defense:0,hp:0,critChance:3})}}});
window.__game=()=>useGame.get();
createRoot(document.getElementById('root')).render(<LanguageProvider><div className="territory-shell" style={{height:'100dvh',overflow:'auto',padding:12}}><ForgeScreen userId="forge-scene" onInventory={()=>{}} onMap={()=>{}} onBattle={()=>{}} onProfessions={()=>{}}/></div></LanguageProvider>);
`;
const out = await build({
  stdin: { contents: entry, resolveDir: resolve('.'), loader: 'tsx' },
  bundle: true, write: false, outdir: '/tmp/forge-scene', format: 'iife', jsx: 'automatic', alias: { '@': resolve('src') },
  define: { 'import.meta.env': JSON.stringify({ BASE_URL: '/', MODE: 'production', DEV: false, PROD: true }), 'process.env.NODE_ENV': '"production"' },
  plugins: [{ name: 'forge-scene-stubs', setup(b) {
    b.onResolve({ filter: /^(@\/game|\.)\/(supabase|cloud)$/ }, args => ({ path: `@/game/${args.path.split('/').pop()}`, namespace: 'stub' }));
    b.onLoad({ filter: /.*/, namespace: 'stub' }, args => ({ contents: stubs[args.path], loader: 'js' }));
  } }],
});
const css = (await postcss([tailwindcss(), autoprefixer()]).process(readFileSync('src/index.css', 'utf8'), { from: 'src/index.css' })).css
  + ['vikingScreenSkin', 'oakScreens'].map(name => readFileSync(`src/components/ui/${name}.css`, 'utf8')).join('\n') + (out.outputFiles.find(f => f.path.endsWith('.css'))?.text ?? '');
const js = out.outputFiles.find(f => f.path.endsWith('.js')).text.replace(/<\/script/gi, '<\\/script');
writeFileSync(process.argv[2] || '/tmp/territory-forge-scene.html', `<!doctype html><html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style><div id="root"></div><script>${js}</script></html>`);
