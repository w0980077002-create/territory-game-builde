// End-to-end synthetic HTTP → real SQL, isolated PGlite. Zero real Telegram calls.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {PGlite} from '@electric-sql/pglite';
import {build} from 'esbuild';
import {inspectClanStyleCharge} from './clan-style-review-report.mjs';
const entry=new URL('../supabase/functions/territory-stars/handler.ts',import.meta.url);
const {outputFiles}=await build({entryPoints:[entry.pathname],write:false,format:'esm',bundle:true});
const {createStarsHandler}=await import('data:text/javascript;base64,'+Buffer.from(outputFiles[0].contents).toString('base64'));
const db=new PGlite();const [a,b,ca,cb]=Array.from({length:4},()=>randomUUID());
await db.exec(`
 CREATE SCHEMA territory_private; CREATE SCHEMA auth; CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
 GRANT USAGE ON SCHEMA auth,territory_private TO anon,authenticated,service_role;
 CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT nullif(current_setting('test.uid',true),'')::uuid $$;
 CREATE TABLE public.players(id uuid PRIMARY KEY,telegram_id bigint,banned boolean DEFAULT false,last_seen_at timestamptz DEFAULT now(),gold bigint DEFAULT 700);
 CREATE TABLE public.clans(id uuid PRIMARY KEY,emblem int DEFAULT 4,treasury_gold int DEFAULT 500);
 CREATE TABLE public.clan_members(clan_id uuid,player_id uuid PRIMARY KEY,role text);
 INSERT INTO public.players(id,telegram_id) VALUES ('${a}',11),('${b}',22);
 INSERT INTO public.clans(id) VALUES ('${ca}'),('${cb}');
 INSERT INTO public.clan_members VALUES ('${ca}','${a}','leader'),('${cb}','${b}','leader');
`);
const stones=readFileSync('supabase/staged/territory_dark_stones_20261030.sql','utf8');
await db.exec(stones.slice(0,stones.indexOf('-- The player')));
const release=process.argv.includes('--release');
const apply=f=>db.exec(readFileSync('supabase/staged/'+f,'utf8'));
await apply('territory_stars_v1.sql');
if(release)await apply('territory_clan_style_release_prepare_v1.sql');
else for(const f of ['territory_clan_style_lab.sql','territory_clan_style_stars_bridge_lab.sql'])await apply(f);
const q=(s,p=[])=>db.query(s,p).then(r=>r.rows);
const lab=release?'territory_clan_style_v1':'territory_clan_style_lab';
async function rpc(role,uid,name,args={}){
 await db.exec('SET ROLE '+role);await db.query("SELECT set_config('test.uid',$1,false)",[uid??'']);
 try{const keys=Object.keys(args);return (await q('SELECT public.'+name+'('+keys.map((k,i)=>k+' => $'+(i+1)).join(',')+') r',keys.map(k=>args[k])))[0].r;}
 finally{await db.exec('RESET ROLE');}
}
const secret='synthetic_'+randomUUID().replaceAll('-','');const calls=[],tg=[];
const deps={webhookSecret:secret,newPurchasesEnabled:true,clanStyleRoutingEnabled:true,clanStylePurchasesEnabled:true,
 authenticate:async user=>user===a||user===b,
 callerRpc:async(uid,name,args)=>{calls.push(name);return rpc('authenticated',uid,name,args);},
 serverRpc:async(name,args)=>{calls.push(name);return rpc('service_role',null,name,args);},
 telegram:async(method,args)=>{tg.push({method,args});return method==='createInvoiceLink'?'https://t.me/$LAB_TEST':true;}};
const send=async(body,{hook=false,uid=a,config=deps,key=secret}={})=>{
 const r=await createStarsHandler(config)(new Request('https://test.invalid/territory-stars'+(hook?'/webhook':''),{method:'POST',headers:{authorization:'Bearer '+uid,'X-Telegram-Bot-Api-Secret-Token':key},body:JSON.stringify(body)}));
 return {status:r.status,body:await r.json()};
};
const raw=(fn,args)=>rpc('service_role',null,fn,args);
const invoice=async(sku,uid=a,style=true,config=deps)=>send({action:style?'clan_style_invoice':'invoice',sku,clanId:uid===a?ca:cb,operationId:randomUUID(),amount:1},{uid,config});
const payload=()=>tg.filter(x=>x.method==='createInvoiceLink').at(-1).args.payload;
const pre=async(p,tgId,amount,id='q-'+randomUUID(),config=deps)=>{
 const r=await send({pre_checkout_query:{id,from:{id:tgId},currency:'XTR',total_amount:amount,invoice_payload:p}},{hook:true,config});
 assert.equal(r.status,200);return tg.at(-1).args.ok;
};
const payment=(p,tgId,amount,charge,config=deps)=>send({message:{from:{id:tgId},successful_payment:{currency:'XTR',total_amount:amount,invoice_payload:p,telegram_payment_charge_id:charge}}},{hook:true,config});
const refund=(p,tgId,amount,charge,config=deps)=>send({message:{from:{id:tgId},refunded_payment:{currency:'XTR',total_amount:amount,...(p===null?{}:{invoice_payload:p}),telegram_payment_charge_id:charge}}},{hook:true,config});
const catalog=async(uid=a)=>(await send({action:'clan_style_catalog'},{uid})).body;
const status=async(id,uid=a)=>(await send({action:'clan_style_status',orderId:id},{uid})).body.state;
try{
 if(release){
  // Phase A has no legacy trigger, no receipt route and no sales capability.
  assert.equal((await q("SELECT count(*)::int n FROM pg_trigger WHERE tgname='style_guard_stones_charge'"))[0].n,0);
  assert.equal((await rpc('authenticated',b,'territory_clan_style_snapshot_v1')).sales_enabled,false);
  await assert.rejects(rpc('anon',a,'territory_clan_style_snapshot_v1'),/permission denied/);
  await assert.rejects(rpc('authenticated',b,'territory_clan_style_order_v1',{p_sku:'banner_sun',p_operation:randomUUID(),p_clan:cb}),/does not exist/);
  await assert.rejects(db.exec(`UPDATE ${lab}.settings SET sales_enabled=true`),/check constraint/);
  const selection=await rpc('authenticated',b,'territory_clan_style_select_v1',{p_clan:cb,p_operation:randomUUID(),p_slot:'crest',p_sku:'crest_iron',p_revision:0});
  assert.equal(selection.appearance.crest,'crest_iron');
  await apply('territory_clan_style_release_route_v1.sql');
  assert.equal((await q("SELECT count(*)::int n FROM pg_trigger WHERE tgname='style_guard_stones_charge'"))[0].n,1);
  assert.equal((await q(`SELECT routing_ready,sales_enabled FROM ${lab}.settings`))[0].routing_ready,true);
  assert.equal((await catalog()).sales_enabled,false);
  await assert.rejects(rpc('authenticated',a,'territory_stars_dispatch_refund_v2',{p_charge:'x',p_telegram:11,p_currency:'XTR',p_amount:100,p_payload:null}),/permission denied/);
  await assert.rejects(rpc('anon',a,'territory_clan_style_select_v1',{p_clan:ca,p_operation:randomUUID(),p_slot:'crest',p_sku:'crest_iron',p_revision:0}),/permission denied/);
 }else{
 await assert.rejects(rpc('authenticated',a,'territory_clan_style_snapshot_v1'),/permission denied/);
 await assert.rejects(rpc('authenticated',a,'territory_clan_style_select_v1',{p_clan:ca,p_operation:randomUUID(),p_slot:'crest',p_sku:'crest_iron',p_revision:0}),/permission denied/);
 await assert.rejects(raw('territory_stars_dispatch_refund_v2',{p_charge:'x',p_telegram:11,p_currency:'XTR',p_amount:100,p_payload:null}),/permission denied/);
 await db.exec(`GRANT EXECUTE ON FUNCTION public.territory_clan_style_snapshot_v1(),public.territory_clan_style_order_v1(text,uuid,uuid),public.territory_clan_style_select_v1(uuid,uuid,text,text,bigint),public.territory_clan_style_status_v1(uuid) TO authenticated;
 GRANT EXECUTE ON FUNCTION public.territory_clan_style_precheckout_v1(uuid,bigint,text,int,text),public.territory_stars_dispatch_payment_v2(text,uuid,bigint,text,int,text),public.territory_stars_dispatch_refund_v2(text,bigint,text,int,text) TO service_role;`);
 }
 const players=await q('SELECT * FROM public.players ORDER BY id'),clans=await q('SELECT * FROM public.clans ORDER BY id');
 assert.equal((await invoice('banner_sun')).status,503);
 if(release)await apply('territory_clan_style_release_enable_v1.sql');
 else await db.exec(`UPDATE ${lab}.settings SET sales_enabled=true`);
 await db.exec('UPDATE territory_private.stars_catalog_v1 SET active=true;');
 const routeOff={...deps,clanStyleRoutingEnabled:false},salesOff={...deps,clanStylePurchasesEnabled:false};
 assert.equal((await invoice('banner_sun',a,true,routeOff)).status,503);
 assert.equal((await invoice('banner_sun',a,true,salesOff)).status,503);
 assert.equal((await catalog()).clan_id,ca);
 assert.equal((await send({action:'clan_style_invoice',sku:'banner_sun',clanId:cb,operationId:randomUUID()})).status,503);
 assert.equal((await send({action:'clan_style_select',clanId:cb,slot:'crest',sku:'crest_iron',revision:0,operationId:randomUUID()})).status,503);
 const select=(sku,revision,operationId=randomUUID())=>send({action:'clan_style_select',clanId:ca,slot:'banner',sku,revision,operationId});
 assert.equal((await select('banner_sun',0)).status,503);
 // Cancel/reopen from a new operation must keep one unpaid invoice.
 const st=await invoice('banner_sun');assert.equal(st.status,200);
 const reopened=await invoice('banner_sun');assert.equal(reopened.status,200);
 assert.equal(reopened.body.orderId,st.body.orderId);
 assert.equal((await q(`SELECT count(*)::int n FROM ${lab}.orders WHERE clan_id=$1 AND sku='banner_sun'`,[ca]))[0].n,1);
 // Abandoned approved reservation: new invoice after expiry, delayed old receipt stays in review.
 const abandoned=await invoice('crest_royal',b);assert.equal(abandoned.status,200);
 const abandonedPayload=payload();assert.equal(await pre(abandonedPayload,22,150,'abandoned-query'),true);
 await db.query(`UPDATE ${lab}.orders SET expires_at=clock_timestamp()-interval '1 minute' WHERE id=$1`,[abandoned.body.orderId]);
 const replacement=await invoice('crest_royal',b);assert.equal(replacement.status,200);
 assert.notEqual(replacement.body.orderId,abandoned.body.orderId);
 assert.equal((await payment(abandonedPayload,22,150,'abandoned-late')).status,200);
 assert.equal(await status(abandoned.body.orderId,b),'review');
 assert.equal((await catalog(b)).items.find(i=>i.sku==='crest_royal').owned,false);
 // Restore payload ordering for the existing assertions below.
 assert.equal((await invoice('banner_sun')).body.orderId,st.body.orderId);
 const p=payload();assert.equal(p,'clan-style-v1:'+st.body.orderId);
 assert.equal(tg.at(-1).args.prices[0].amount,100);
 assert.equal(await status(st.body.orderId,b),'unknown');
 assert.equal(await pre(p,22,100),false);
 assert.equal(await pre(p,11,99),false);
 assert.equal(await pre(p,11,100,'query1',salesOff),false);
 assert.equal(await pre(p,11,100,'query1'),true);
 assert.equal(await pre(p,11,100,'query1'),true);
 assert.equal(await pre(p,11,100,'query2'),false);
 if(release){
  await apply('territory_clan_style_release_pause_v1.sql');
  assert.equal((await catalog()).sales_enabled,false);
  assert.equal((await invoice('capital_citadel')).status,503);
 }
 // Telegram already approved/paid; a 503 can delay the trusted webhook past the reservation.
 const beforeLateReview=(await q(`SELECT count(*)::int n FROM ${lab}.payment_review`))[0].n;
 assert.equal((await payment(p,11,100,'style-charge',routeOff)).status,503);
 await db.query(`UPDATE ${lab}.orders SET expires_at=clock_timestamp()-interval '1 minute' WHERE id=$1`,[st.body.orderId]);
 assert.equal((await q(`SELECT state,charge FROM ${lab}.orders WHERE id=$1`,[st.body.orderId]))[0].state,'approved');
 assert.equal((await catalog()).items.find(i=>i.sku==='banner_sun').owned,false);
 assert.equal((await payment(p,11,100,'style-charge',salesOff)).status,200);
 assert.equal((await q(`SELECT count(*)::int n FROM ${lab}.payment_review`))[0].n,beforeLateReview);
 assert.equal((await payment(p,11,100,'style-charge',salesOff)).status,200);
 assert.equal(await status(st.body.orderId),'paid');
 assert.equal((await q(`SELECT count(*)::int n FROM ${lab}.orders WHERE clan_id=$1 AND sku='banner_sun' AND state='paid'`,[ca]))[0].n,1);
 if(release)await apply('territory_clan_style_release_enable_v1.sql');
 assert.equal((await catalog()).items.find(i=>i.sku==='banner_sun').owned,true);
 assert.equal((await catalog(b)).items.find(i=>i.sku==='banner_sun').owned,false);
 const opSelect=randomUUID();
 assert.equal((await select('banner_sun',0,opSelect)).body.appearance.banner,'banner_sun');
 assert.equal((await select('banner_sun',0,opSelect)).body.appearance.revision,1);
 assert.equal((await select(null,0)).status,503);
 assert.equal((await catalog()).appearance.revision,1);
 // A reused charge must never grant the other product, even with the old legacy RPC.
 const stone=await invoice('stones_10',a,false);assert.equal(stone.status,200);const lp=payload();
 assert.equal(await pre(lp,11,150),true);
 assert.equal((await payment(lp,11,150,'style-charge')).status,200);
 assert.equal((await q('SELECT state FROM territory_private.stars_orders_v1 WHERE id=$1',[stone.body.orderId]))[0].state,'created');
 await assert.rejects(raw('territory_stars_fulfill_v1',{p_order:stone.body.orderId,p_telegram:11,p_currency:'XTR',p_amount:150,p_charge:'style-charge'}),/style_cross_product_charge/);
 assert.equal((await payment(lp,11,150,'stone-charge')).status,200);
 assert.equal((await q('SELECT state FROM territory_private.stars_orders_v1 WHERE id=$1',[stone.body.orderId]))[0].state,'paid');
 assert.equal((await payment(lp,11,150,'stone-charge')).status,200);
 const beforeStone=await q('SELECT * FROM territory_private.dark_stones_v1');
 const other=await invoice('crest_royal');const op=payload();assert.equal(await pre(op,11,150),true);
 assert.equal((await payment(op,11,150,'stone-charge')).status,200);
 assert.equal(await status(other.body.orderId),'pending');
 assert.deepEqual(await q('SELECT * FROM territory_private.dark_stones_v1'),beforeStone);
 // Refund with no payload finds the correct ledger by charge, and works while sales are off.
 assert.equal((await refund(null,11,100,'style-charge',salesOff)).status,200);
 assert.equal(await status(st.body.orderId),'refunded');
 assert.equal((await catalog()).items.find(i=>i.sku==='banner_sun').owned,false);
 assert.equal((await refund(null,11,100,'style-charge',salesOff)).status,200);
 assert.deepEqual(await q('SELECT * FROM territory_private.dark_stones_v1'),beforeStone);
 // Refund before payment, unknown order, and receipt mismatch are durably queued.
 const late=await invoice('capital_citadel');const latep=payload();assert.equal(await pre(latep,11,200),true);
 assert.equal((await refund(latep,11,200,'early-refund')).status,200);
 assert.equal((await payment(latep,11,200,'early-refund')).status,200);
 assert.equal(await status(late.body.orderId),'review');
 assert.equal((await catalog()).items.find(i=>i.sku==='capital_citadel').owned,false);
 assert.equal((await payment('clan-style-v1:'+randomUUID(),11,100,'unknown-order')).status,200);
 assert.ok((await q(`SELECT count(*)::int n FROM ${lab}.payment_review`))[0].n>=5);
 assert.equal((await refund(lp,11,150,'stone-charge')).status,200);
 assert.equal((await q('SELECT state FROM territory_private.stars_orders_v1 WHERE id=$1',[stone.body.orderId]))[0].state,'refunded');
 // Support report: no grants, no real data, no mutation, no payment RPC calls.
 const probe=charge=>inspectClanStyleCharge(db,lab,charge);
 // A clean isolated receipt serves as a control; diagnostics never issue or refund.
 const clean=await invoice('banner_sun',b);assert.equal(clean.status,200);
 const cleanPayload=payload();assert.equal(await pre(cleanPayload,22,100),true);
 assert.equal((await payment(cleanPayload,22,100,'support-clean')).status,200);
 assert.equal((await probe('support-clean')).classification,'ledger_paid');
 assert.equal((await refund(cleanPayload,22,100,'support-clean')).status,200);
 assert.equal((await probe('support-clean')).classification,'ledger_refunded');
 const fixtureSnapshot=async()=>({
  style:await q(`SELECT * FROM ${lab}.orders ORDER BY id`),
  review:await q(`SELECT * FROM ${lab}.payment_review ORDER BY kind,charge,payload,reason`),
  legacy:await q('SELECT * FROM territory_private.stars_orders_v1 ORDER BY id'),
  unmatched:await q('SELECT * FROM territory_private.stars_unmatched_v1 ORDER BY charge_id'),
  balances:await q('SELECT * FROM territory_private.dark_stones_v1')
 });
 const savedBefore=await fixtureSnapshot(),callsBefore=calls.length,tgBefore=tg.length;
 await db.exec('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
 try{
  const disputed=await probe('abandoned-late');
  assert.equal(disputed.classification,'manual_review');
  assert.equal(disputed.style_state,'review');
  assert.ok(disputed.payment_reviews>=1);
  const crossStyle=await probe('style-charge');
  assert.equal(crossStyle.classification,'manual_review');
  assert.equal(crossStyle.style_state,'refunded');
  assert.equal(crossStyle.cross_product_review,true);
  assert.equal(crossStyle.other_legacy_order,true);
  const crossLegacy=await probe('stone-charge');
  assert.equal(crossLegacy.classification,'manual_review');
  assert.equal(crossLegacy.legacy_state,'refunded');
  assert.equal(crossLegacy.other_style_order,true);
  const refundFirst=await probe('early-refund');
  assert.equal(refundFirst.classification,'manual_review');
  assert.ok(refundFirst.refund_reviews>0);
  const orphan=await probe('unknown-order');
  assert.equal(orphan.classification,'manual_review');
  assert.equal(orphan.style_state,null);
  assert.equal((await probe('no-such-receipt')).classification,'no_evidence');
  for(const result of [disputed,crossStyle,crossLegacy,refundFirst,orphan]){
   assert.equal(result.action,'none');
   assert.ok(!Object.keys(result).some(key=>['charge','payload','telegram_id','amount','id','payer','clan_id'].includes(key)));
  }
 }finally{await db.exec('ROLLBACK');}
 // Read-only branch does not open a new RPC or access any ledger for API roles.
 for(const role of ['anon','authenticated','service_role']){
  await db.exec('SET ROLE '+role);
  try{await assert.rejects(probe('early-refund'),/permission denied/);}
  finally{await db.exec('RESET ROLE');}
 }
 await assert.rejects(inspectClanStyleCharge(db,'untrusted_schema','receipt'),/Unsupported/);
 await assert.rejects(probe(''),/Invalid receipt/);
 assert.deepEqual(await fixtureSnapshot(),savedBefore);
 assert.equal(calls.length,callsBefore);assert.equal(tg.length,tgBefore);
 assert.deepEqual(await q('SELECT * FROM public.players ORDER BY id'),players);
 assert.deepEqual(await q('SELECT * FROM public.clans ORDER BY id'),clans);
 console.log((release?'Production release candidate':'Clan Stars bridge')+' PASS: HTTP+SQL, disabled paths, query binding, legacy/appearance charge isolation, durable review, read-only support, out-of-order refund and no legacy player/clan changes');
}finally{await db.close();}
