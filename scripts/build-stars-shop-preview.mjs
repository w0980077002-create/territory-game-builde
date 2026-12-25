// Offline Stars shelf: the real shop component with a synthetic server and Telegram. No payment is possible.
import { build } from 'esbuild';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import postcss from 'postcss';
import tailwindcss from 'tailwindcss';
import autoprefixer from 'autoprefixer';
const entry = `
import React from 'react';
import {createRoot} from 'react-dom/client';
import {ShopStarsShelf, CaveStars} from './src/components/pve/cave/CaveStars';
const query=new URLSearchParams(location.search), en=query.get('lang')==='en';
window.__refresh=0;
function App(){
  const [open,setOpen]=React.useState(true);
  window.__open=setOpen;
  return <main style={{padding:12}}>{open&&(query.has('cave')?<CaveStars en={en} refresh={()=>{window.__refresh++}}/>:<ShopStarsShelf en={en}/>)}</main>;
}
createRoot(document.getElementById('root')).render(<App/>);
`;
// Test controls: __states is the server's answer to each status call, __outcome is Telegram's answer to the invoice.
const server = `
window.__calls=[]; window.__states=['pending']; window.__outcome='paid'; window.__paused=false;
const pack=(sku,amount,darkStones)=>({sku,title:sku,description:sku,amount,currency:'XTR',darkStones,available:true});
window.Telegram={WebApp:{initData:'synthetic',initDataUnsafe:{user:{id:1}},openInvoice:(link,done)=>{window.__calls.push('open');if(window.__hold)window.__done=done;else setTimeout(()=>done(window.__outcome),10);}}};
export const supabase={functions:{async invoke(_name,{body}){
  window.__calls.push(body.action);
  if(body.action==='catalog') return {data:{items:window.__paused?[]:[pack('dark_stones_18',150,18),pack('starter_stones',100,10),pack('dark_stones_50',390,50),...(new URLSearchParams(location.search).has('test')?[pack('test_stone',1,1),pack('cheap',1,1)]:[])]}};
  if(body.action==='invoice'&&window.__invoiceSlow) await new Promise(r=>setTimeout(r,window.__invoiceSlow));
  if(body.action==='invoice'&&window.__invoiceFails) return {error:new Error('offline')};
  if(body.action==='invoice') return {data:{operationId:body.operationId,orderId:crypto.randomUUID(),invoiceLink:'https://t.me/$TEST'}};
  if(window.__slow) await new Promise(r=>setTimeout(r,window.__slow));
  const state=window.__states.length>1?window.__states.shift():window.__states[0];
  return state==='offline'?{error:new Error('offline')}:{data:{state}};
}}};
`;
const css = (await postcss([tailwindcss(), autoprefixer()]).process(readFileSync('src/index.css', 'utf8'), { from: 'src/index.css' })).css;
const out = await build({
  stdin: { contents: entry, resolveDir: resolve('.'), loader: 'tsx' }, bundle: true, write: false, outdir: '/tmp/stars-shop', format: 'iife',
  jsx: 'automatic', minify: true, logLevel: 'error', alias: { '@': resolve('src') },
  define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
  plugins: [{ name: 'offline-stars', setup(b) {
    b.onResolve({ filter: /(?:\/game\/|^\.\/)(supabase|analytics)$/ }, args => ({ path: args.path.endsWith('supabase') ? 'server' : 'analytics', namespace: 'fixture' }));
    b.onLoad({ filter: /.*/, namespace: 'fixture' }, args => ({ contents: args.path === 'server' ? server : 'export function captureGameEvent(){}', loader: 'js' }));
  } }],
});
const sheet = css + '\n' + (out.outputFiles.find(f => f.path.endsWith('.css'))?.text ?? '');
const js = out.outputFiles.find(f => f.path.endsWith('.js')).text.replace(/<\/script/gi, '<\\/script');
writeFileSync('/tmp/territory-stars-shop.html', `<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0;background:#080d22}${sheet}</style><div id="root"></div><script>${js}</script>`);
console.log('Offline Stars shelf: /tmp/territory-stars-shop.html');
