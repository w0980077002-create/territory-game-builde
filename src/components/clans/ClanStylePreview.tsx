// Shared appearance preview: no network calls; optional actions are supplied by the live adapter.
import {useState, type ReactNode} from 'react';
type Lang='ru'|'en';
export type Slot='crest'|'banner'|'capital';
export const cosmetics=[
 {sku:'crest_iron',slot:'crest',stars:0,ru:'Железная рамка',en:'Iron frame',color:'#a1a1aa',motif:'✦'},
 {sku:'crest_royal',slot:'crest',stars:150,ru:'Королевская рамка',en:'Royal frame',color:'#fbbf24',motif:'✧'},
 {sku:'banner_frontier',slot:'banner',stars:0,ru:'Знамя рубежей',en:'Frontier banner',color:'#64748b',motif:'◆'},
 {sku:'banner_sun',slot:'banner',stars:100,ru:'Солнечное знамя',en:'Sun banner',color:'#f59e0b',motif:'☀'},
 {sku:'capital_stone',slot:'capital',stars:0,ru:'Каменная столица',en:'Stone capital',color:'#94a3b8',motif:'▥'},
 {sku:'capital_citadel',slot:'capital',stars:200,ru:'Золотая цитадель',en:'Golden citadel',color:'#fcd34d',motif:'▥'},
] as const;
export type Sku=typeof cosmetics[number]['sku'];
export type Appearance=Record<Slot,Sku|null>&{revision:number};
export type Snapshot={appearance:Appearance;items:{sku:Sku;slot:Slot;stars:number;owned:boolean}[];sales_enabled:boolean};
const slots=['crest','banner','capital'] as const;
const object=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
export function parseStyleSnapshot(v:unknown):Snapshot|null{
 if(!object(v)||!object(v.appearance)||!Array.isArray(v.items)||v.items.length!==cosmetics.length||typeof v.sales_enabled!=='boolean')return null;
 const a=v.appearance;
 if(typeof a.revision!=='number'||!Number.isSafeInteger(a.revision)||a.revision<0)return null;
 const items:Snapshot['items']=[];const seen=new Set<string>();
 for(const i of v.items){
  if(!object(i)||typeof i.sku!=='string'||seen.has(i.sku))return null;
  const c=cosmetics.find(x=>x.sku===i.sku);
  if(!c||i.slot!==c.slot||i.stars!==c.stars||typeof i.owned!=='boolean'||(c.stars===0&&!i.owned))return null;
  seen.add(c.sku);items.push({sku:c.sku,slot:c.slot,stars:c.stars,owned:i.owned});
 }
 for(const slot of slots)if(a[slot]!==null&&!items.some(i=>i.sku===a[slot]&&i.slot===slot&&i.owned))return null;
 return {appearance:{revision:a.revision,crest:a.crest as Sku|null,banner:a.banner as Sku|null,capital:a.capital as Sku|null},items,sales_enabled:v.sales_enabled};
}
const copy={
 ru:{heading:'Мастерская клана',demo:'Предпросмотр · без покупок и сохранения',crest:'Рамки герба',banner:'Знамёна',capital:'Оформление столицы',free:'Бесплатно',owned:'В коллекции',locked:'Не приобретено',reset:'Вернуть текущее оформление',classic:'Классическое оформление',stars:'Stars',error:'Данные оформления недоступны',preview:'Предпросмотр оформления',closed:'Покупки недоступны в тестовом режиме'},
 en:{heading:'Clan workshop',demo:'Preview · no purchases or saving',crest:'Crest frames',banner:'Banners',capital:'Capital themes',free:'Free',owned:'In collection',locked:'Not owned',reset:'Restore current appearance',classic:'Classic appearance',stars:'Stars',error:'Appearance data unavailable',preview:'Appearance preview',closed:'Purchases unavailable in test mode'}
} as const;
const lookup=(sku:Sku|null)=>cosmetics.find(x=>x.sku===sku);
type ActionRenderer=(slot:Slot,sku:Sku|null,owned:boolean,active:boolean)=>ReactNode;
function Workshop({data,language,emblem,actions}:{data:Snapshot;language:Lang;emblem:string;actions?:ActionRenderer}){
 const t=copy[language];const [selected,setSelected]=useState<Appearance>(data.appearance);
 const frame=lookup(selected.crest),banner=lookup(selected.banner),capital=lookup(selected.capital);
 return <section className="grid gap-3 rounded-xl border border-amber-800 bg-slate-950 p-3 text-amber-50">
  <header><h2 className="text-lg font-bold">{t.heading}</h2><p className="text-xs text-amber-100/80">{actions?(language==='ru'?'Оформление клана · без боевых преимуществ':'Clan appearance · no combat advantage'):t.demo}</p></header>
  <div role="img" aria-label={t.preview} className="relative overflow-hidden rounded-xl border border-slate-600 bg-gradient-to-b from-slate-800 to-slate-950 p-4">
   <div className="mx-auto flex w-32 flex-col items-center rounded-b-[40%] border-2 px-3 pb-6 pt-3" style={{borderColor:banner?.color??'#475569',background:'linear-gradient(145deg,#18243a,'+(banner?.color??'#334155')+')'}}>
    <div className="grid h-16 w-16 place-items-center rounded-full border-4 bg-slate-950 text-3xl shadow-lg" style={{borderColor:frame?.color??'#64748b'}}>{emblem}</div>
    <span aria-hidden="true" className="mt-2 text-xl" style={{color:frame?.color??'#cbd5e1'}}>{banner?.motif??'◆'}</span>
   </div>
   <div aria-hidden="true" className="mx-auto mt-4 flex max-w-52 items-end justify-center gap-1" style={{color:capital?.color??'#94a3b8'}}>
    {[36,64,48,64,36].map((h,i)=><div key={i} className="w-full rounded-t-md border-2 bg-current opacity-90" style={{height:h,borderColor:'currentColor'}}><div className="m-auto mt-3 h-3 w-3 rounded-t-full bg-slate-900"/></div>)}
   </div>
  </div>
  <button type="button" onClick={()=>setSelected(data.appearance)} className="min-h-11 rounded-lg border border-slate-500 p-2 text-sm">{t.reset}</button>
  {slots.map(slot=><div key={slot} className="grid gap-2"><h3 className="font-bold">{t[slot]}</h3>
   <button type="button" aria-pressed={selected[slot]===null} onClick={()=>setSelected(s=>({...s,[slot]:null}))} className="min-h-11 rounded-lg border border-slate-600 p-2 text-left text-sm">{t.classic}</button>
   {actions?.(slot,null,true,data.appearance[slot]===null)}
   {cosmetics.filter(c=>c.slot===slot).map(c=>{const owned=data.items.find(i=>i.sku===c.sku)?.owned===true;const active=selected[slot]===c.sku;
    return <div key={c.sku} className="grid gap-1"><button type="button" aria-pressed={active} onClick={()=>setSelected(s=>({...s,[slot]:c.sku}))} className={'flex w-full min-h-12 items-center gap-2 rounded-lg border p-2 text-left '+(active?'border-amber-400 bg-amber-950/40':'border-slate-700 bg-slate-900')}>
     <span aria-hidden="true" className="grid h-10 w-10 shrink-0 place-items-center rounded-lg border text-xl" style={{borderColor:c.color,color:c.color}}>{c.motif}</span>
     <span className="min-w-0 flex-1"><span className="block break-words text-sm font-bold">{c[language]}</span><span className="block text-xs">{owned?t.owned:t.locked}</span></span>
     <span className="shrink-0 text-xs text-amber-200">{c.stars===0?t.free:c.stars+' '+t.stars}</span>
    </button>{actions?.(slot,c.sku,owned,data.appearance[slot]===c.sku)}</div>;
   })}</div>)}
  {!actions&&<p role="status" className="text-xs text-amber-100/80">{t.closed}</p>}
 </section>;
}
export function ClanStylePreview({snapshot,language,emblem='🦅',actions}:{snapshot:unknown;language:Lang;emblem?:string;actions?:ActionRenderer}){
 const data=parseStyleSnapshot(snapshot),t=copy[language];
 if(!data)return <section className="rounded-lg bg-slate-950 p-3 text-amber-50"><h2>{t.heading}</h2><p role="status">{t.error}</p></section>;
 return <Workshop key={JSON.stringify(data.appearance)} data={data} language={language} emblem={emblem} actions={actions}/>;
}
