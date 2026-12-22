import {useEffect,useRef,useState} from 'react';
import {ClanStylePreview,cosmetics,parseStyleSnapshot,type Snapshot,type Slot,type Sku,type Appearance} from './ClanStylePreview';
import {fetchClanStyleCatalog,requestClanStyleInvoice,fetchClanStyleStatus,selectClanStyle} from '@/game/clanStyleApi';

// Fail closed: the legacy Edge function does not expose this catalog.
// Never mount a fixture or grant an entitlement in the live client.
export function ClanStyleLive({clanId,language,emblem,canManage,onAppearance}:{clanId:string;language:'ru'|'en';emblem:string;canManage:boolean;onAppearance:(appearance:Appearance|null)=>void}){
 const [snapshot,setSnapshot]=useState<Snapshot|null>(null);
 const [busy,setBusy]=useState(false);
 const [notice,setNotice]=useState('');
 const alive=useRef(false),locked=useRef(false);
 const t=(ru:string,en:string)=>language==='en'?en:ru;
 function accepted(value:unknown){
  if(!value||typeof value!=='object'||!('clan_id' in value)||value.clan_id!==clanId)return null;
  return parseStyleSnapshot(value);
 }
 async function refresh(){
  const data=accepted(await fetchClanStyleCatalog().catch(()=>null));
  if(alive.current){setSnapshot(data);onAppearance(data?.appearance??null);}
  return data;
 }
 useEffect(()=>{
  alive.current=true;
  if(window.Telegram?.WebApp?.initData)void refresh();
  const onVisible=()=>{if(document.visibilityState==='visible'&&!locked.current&&window.Telegram?.WebApp?.initData)void refresh();};
  document.addEventListener('visibilitychange',onVisible);
  return ()=>{alive.current=false;document.removeEventListener('visibilitychange',onVisible);onAppearance(null);};
 // Each clan/player instance is keyed by its parent.
 // eslint-disable-next-line react-hooks/exhaustive-deps
 },[clanId]);
 async function run(task:()=>Promise<void>){
  if(locked.current||!canManage||!alive.current)return;
  locked.current=true;setBusy(true);setNotice('');
  try{await task();}
  catch{if(alive.current){setNotice(t('Действие не подтверждено. Обнови каталог перед повтором.','Action not confirmed. Refresh the catalog before retrying.'));await refresh();}}
  finally{locked.current=false;if(alive.current)setBusy(false);}
 }
 function equip(slot:Slot,sku:Sku|null){
  if(!snapshot)return;
  void run(async()=>{
   const next=accepted(await selectClanStyle(clanId,slot,sku,snapshot.appearance.revision,crypto.randomUUID()));
   if(!next)throw Error('invalid_selection');
   if(alive.current){setSnapshot(next);onAppearance(next.appearance);setNotice(t('Оформление сохранено.','Appearance saved.'));}
  });
 }
 function buy(sku:Sku){
  const webApp=window.Telegram?.WebApp;
  if(!snapshot?.sales_enabled||!webApp?.openInvoice||!webApp.initData)return;
  const open=webApp.openInvoice.bind(webApp);
  void run(async()=>{
   const order=await requestClanStyleInvoice(clanId,sku,crypto.randomUUID());
   if(!alive.current)return;
   const outcome=await new Promise<string>(resolve=>{
    const timer=setTimeout(()=>resolve('unknown'),180000);
    try{open(order.invoiceLink,result=>{clearTimeout(timer);resolve(result);});}
    catch{clearTimeout(timer);resolve('unknown');}
   });
   if(!alive.current)return;
   if(outcome==='cancelled'){await refresh();return;}
   for(const delay of [0,1000,2000,4000,8000]){
    if(delay)await new Promise(resolve=>setTimeout(resolve,delay));
    if(!alive.current)return;
    const status=await fetchClanStyleStatus(order.orderId).catch(()=> 'pending');
    if(status==='paid'){
     const next=await refresh();
     if(alive.current)setNotice(next?.items.some(i=>i.sku===sku&&i.owned)
      ?t('Покупка подтверждена. Можно установить оформление.','Purchase confirmed. You can equip it now.')
      :t('Квитанция подтверждена. Обнови каталог.','Receipt confirmed. Refresh the catalog.'));
     return;
    }
    if(status!=='pending')break;
   }
   if(alive.current){setNotice(t('Статус не подтверждён. Проверь каталог позднее; при списании обратись в /paysupport.','Status not confirmed. Check the catalog later; if charged, contact /paysupport.'));await refresh();}
  });
 }
 if(!snapshot)return null;
 return <div className="grid gap-2">
  <ClanStylePreview snapshot={snapshot} language={language} emblem={emblem} actions={(slot,sku,owned,active)=>{
   if(active)return <p className="text-xs text-emerald-300">{t('Установлено','Equipped')}</p>;
   if(!canManage)return null;
   const price=cosmetics.find(c=>c.sku===sku)?.stars;
   if(!owned&&(!snapshot.sales_enabled||!sku||!price||!window.Telegram?.WebApp?.openInvoice))return null;
   return <button type="button" disabled={busy} className="min-h-11 rounded-lg border border-amber-500/50 bg-amber-950/30 px-2 text-sm font-bold text-amber-100 disabled:opacity-40"
    onClick={()=>owned?equip(slot,sku):sku&&buy(sku)}>{owned?t('Установить','Equip'):t('Купить','Buy')+' · '+price+' Stars'}</button>;
  }}/>
  {!snapshot.sales_enabled&&<p className="text-xs text-amber-200">{t('Новые покупки пока закрыты.','New purchases are currently closed.')}</p>}
  <button type="button" disabled={busy} onClick={()=>void refresh()} className="min-h-11 rounded-lg border border-white/20 text-sm text-white">{t('Обновить каталог','Refresh catalog')}</button>
  {notice&&<p role="status" className="text-sm text-amber-100">{notice}</p>}
 </div>;
}
