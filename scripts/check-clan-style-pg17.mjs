// Exact two-connection races; must use the dedicated local PostgreSQL 17 CI database.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
const url=process.env.CLAN_STYLE_TEST_DATABASE_URL;
if(!url)throw Error('Dedicated local CI database required');
const parsed=new URL(url);
if(!['127.0.0.1','localhost'].includes(parsed.hostname)||parsed.pathname!=='/territory_clan_style_ci')throw Error('Refusing non-lab database');
const clients=Array.from({length:3},()=>new pg.Client({connectionString:url}));
const [admin,first,second]=clients;
const [a,b,ca,cb]=Array.from({length:4},()=>randomUUID());
const lab='territory_clan_style_lab';
const q=(c,s,p=[])=>c.query(s,p).then(r=>r.rows);
const pause=ms=>new Promise(r=>setTimeout(r,ms));
const settle=p=>p.then(value=>({value}),error=>({error}));
async function begin(c,role,uid){
 await c.query('BEGIN');
 await c.query('SET LOCAL ROLE '+role);
 await q(c,"SELECT set_config('test.uid',$1,true)",[uid??'']);
}
async function call(c,fn,args){
 return (await q(c,'SELECT '+lab+'.'+fn+'('+args.map((_,i)=>'$'+(i+1)).join(',')+') AS r',args))[0].r;
}
async function actor(c,role,uid,fn,args){
 await begin(c,role,uid);
 const r=await settle(call(c,fn,args));
 await c.query(r.error?'ROLLBACK':'COMMIT');
 return r;
}
function failed(r,re){assert.ok(r.error,'Expected rejection');assert.match(r.error.message,re);}
try{
 await Promise.all(clients.map(c=>c.connect()));
 for(const c of clients)await c.query("SET statement_timeout='10s'");
 assert.equal((await q(admin,'SELECT current_database() AS db'))[0].db,'territory_clan_style_ci');
 assert.equal(Number((await q(admin,'SHOW server_version_num'))[0].server_version_num)>=170000,true);
 await admin.query(`
 CREATE SCHEMA auth; CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
 GRANT USAGE ON SCHEMA auth TO anon,authenticated,service_role;
 CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT nullif(current_setting('test.uid',true),'')::uuid $$;
 CREATE TABLE public.players(id uuid PRIMARY KEY,telegram_id bigint,banned boolean NOT NULL DEFAULT false,last_seen_at timestamptz DEFAULT now(),gold bigint NOT NULL DEFAULT 700);
 CREATE TABLE public.clans(id uuid PRIMARY KEY,emblem int NOT NULL DEFAULT 4,treasury_gold int DEFAULT 500);
 CREATE TABLE public.clan_members(clan_id uuid,player_id uuid PRIMARY KEY,role text);
 INSERT INTO public.players(id,telegram_id) VALUES ('${a}',11),('${b}',22);
 INSERT INTO public.clans(id) VALUES ('${ca}'),('${cb}');
 INSERT INTO public.clan_members VALUES ('${ca}','${a}','leader'),('${cb}','${b}','leader');
 `);
 await admin.query(readFileSync('supabase/staged/territory_clan_style_lab.sql','utf8'));
 await admin.query(`GRANT USAGE ON SCHEMA ${lab} TO authenticated,service_role;
 GRANT EXECUTE ON FUNCTION ${lab}.snapshot(),${lab}.select_style(uuid,text,text,bigint),${lab}.create_order(uuid,text) TO authenticated;
 GRANT EXECUTE ON FUNCTION ${lab}.precheckout(uuid,bigint,text,int),${lab}.fulfill(uuid,bigint,text,int,text),${lab}.refund(text,bigint,text,int) TO service_role;
 UPDATE ${lab}.settings SET sales_enabled=true;`);
 const stablePlayers=await q(admin,'SELECT * FROM public.players ORDER BY id'),stableClans=await q(admin,'SELECT * FROM public.clans ORDER BY id');
 // Legacy role changes can lock only clan_members, not the clan row. Fail
 // fast during concurrent demotion; never grant or save from stale authority.
 await admin.query('BEGIN');
 await admin.query("UPDATE public.clan_members SET role='member' WHERE player_id=$1",[a]);
 failed(await actor(second,'authenticated',a,'select_style',[randomUUID(),'crest','crest_iron',0]),/could not obtain lock/);
 failed(await actor(second,'authenticated',a,'create_order',[randomUUID(),'banner_sun']),/could not obtain lock/);
 await admin.query('ROLLBACK');
 assert.equal((await q(admin,`SELECT count(*)::int n FROM ${lab}.orders`))[0].n,0);
 // Competing orders for the same clan/SKU serialize; one pending order.
 await begin(first,'authenticated',a);
 const aOrder=await call(first,'create_order',[randomUUID(),'banner_sun']);
 let next=actor(second,'authenticated',a,'create_order',[randomUUID(),'banner_sun']);
 await waitLock();
 await first.query('COMMIT');
 assert.equal((await next).value.order_id,aOrder.order_id);
 assert.equal((await q(admin,`SELECT count(*)::int n FROM ${lab}.orders WHERE clan_id=$1 AND sku='banner_sun'`,[ca]))[0].n,1);
 // Same operation in two sessions gives the same CAS receipt, not a second mutation.
 const op=randomUUID();
 await begin(first,'authenticated',a);
 assert.equal(Number(await call(first,'select_style',[op,'crest','crest_iron',0])),1);
 next=actor(second,'authenticated',a,'select_style',[op,'crest','crest_iron',0]);
 await waitLock();
 await first.query('COMMIT');
 assert.equal(Number((await next).value),1);
 assert.equal((await q(admin,`SELECT count(*)::int AS n FROM ${lab}.selection_receipts`))[0].n,1);
 const bOrder=(await actor(first,'authenticated',b,'create_order',[randomUUID(),'banner_sun'])).value;
 await admin.query('BEGIN');
 await admin.query("UPDATE public.clan_members SET role='member' WHERE player_id=$1",[a]);
 failed(await actor(second,'service_role',null,'precheckout',[aOrder.order_id,11,'XTR',100]),/could not obtain lock/);
 await admin.query('ROLLBACK');
 for(const [id,tg] of [[aOrder.order_id,11],[bOrder.order_id,22]])assert.equal((await actor(first,'service_role',null,'precheckout',[id,tg,'XTR',100])).value,true);
 await admin.query('BEGIN');
 await admin.query("UPDATE public.clan_members SET role='member' WHERE player_id=$1",[a]);
 failed(await actor(second,'service_role',null,'fulfill',[aOrder.order_id,11,'XTR',100,'race-charge']),/could not obtain lock/);
 await admin.query('ROLLBACK');
 // Different clans use different locks: the global charge uniqueness still prevents duplication.
 await begin(first,'service_role',null);
 assert.equal(await call(first,'fulfill',[aOrder.order_id,11,'XTR',100,'race-charge']),'paid');
 next=actor(second,'service_role',null,'fulfill',[bOrder.order_id,22,'XTR',100,'race-charge']);
 await waitLock();
 await first.query('COMMIT');
 failed(await next,/duplicate key|style_charge_reused/);
 assert.equal((await q(admin,`SELECT count(*)::int AS n FROM ${lab}.orders WHERE state='paid'`))[0].n,1);
 assert.equal(Number((await actor(first,'authenticated',a,'select_style',[randomUUID(),'banner','banner_sun',1])).value),2);
 // Refund holds the clan lock; concurrent selection cannot re-equip the revoked entitlement.
 await begin(first,'service_role',null);
 assert.equal(await call(first,'refund',['race-charge',11,'XTR',100]),'refunded');
 next=actor(second,'authenticated',a,'select_style',[randomUUID(),'banner','banner_sun',2]);
 await waitLock();
 await first.query('COMMIT');
 failed(await next,/style_not_owned/);
 const final=(await actor(first,'authenticated',a,'snapshot',[])).value;
 assert.deepEqual(final.appearance,{revision:3,crest:'crest_iron',banner:null,capital:null});
 assert.equal(final.items.find(i=>i.sku==='banner_sun').owned,false);
 assert.deepEqual(await q(admin,'SELECT * FROM public.players ORDER BY id'),stablePlayers);
 assert.deepEqual(await q(admin,'SELECT * FROM public.clans ORDER BY id'),stableClans);
 // Receipt-first vs replacement-first after expiry, both serialized by the clan row.
 const lateFirst=(await actor(first,'authenticated',a,'create_order',[randomUUID(),'banner_sun'])).value;
 assert.equal((await actor(first,'service_role',null,'precheckout',[lateFirst.order_id,11,'XTR',100])).value,true);
 await q(admin,`UPDATE ${lab}.orders SET expires_at=clock_timestamp()-interval '1 minute' WHERE id=$1`,[lateFirst.order_id]);
 await begin(first,'service_role',null);
 assert.equal(await call(first,'fulfill',[lateFirst.order_id,11,'XTR',100,'late-first-charge']),'paid');
 next=actor(second,'authenticated',a,'create_order',[randomUUID(),'banner_sun']);
 await waitLock();await first.query('COMMIT');
 failed(await next,/style_order_exists/);
 assert.equal((await q(admin,`SELECT count(*)::int n FROM ${lab}.orders WHERE clan_id=$1 AND sku='banner_sun' AND state='paid'`,[ca]))[0].n,1);
 const oldB=(await actor(first,'authenticated',b,'create_order',[randomUUID(),'capital_citadel'])).value;
 assert.equal((await actor(first,'service_role',null,'precheckout',[oldB.order_id,22,'XTR',200])).value,true);
 await q(admin,`UPDATE ${lab}.orders SET expires_at=clock_timestamp()-interval '1 minute' WHERE id=$1`,[oldB.order_id]);
 await begin(first,'authenticated',b);
 const newB=await call(first,'create_order',[randomUUID(),'capital_citadel']);
 assert.notEqual(newB.order_id,oldB.order_id);
 next=actor(second,'service_role',null,'fulfill',[oldB.order_id,22,'XTR',200,'replacement-first-charge']);
 await waitLock();await first.query('COMMIT');
 assert.equal((await next).value,'review');
 assert.equal((await q(admin,`SELECT count(*)::int n FROM ${lab}.orders WHERE clan_id=$1 AND sku='capital_citadel' AND state='paid'`,[cb]))[0].n,0);
 assert.equal((await actor(first,'service_role',null,'precheckout',[newB.order_id,22,'XTR',200])).value,false);
 assert.deepEqual(await q(admin,'SELECT * FROM public.players ORDER BY id'),stablePlayers);
 assert.deepEqual(await q(admin,'SELECT * FROM public.clans ORDER BY id'),stableClans);
 console.log('PG17 PASS: concurrent same-SKU orders, CAS replay, cross-clan charge uniqueness, refund vs selection, late receipt vs replacement and no live writes');

 // Real legacy ledger + bridge in the SAME PG17 database, not a mocked charge table.
 await admin.query('CREATE SCHEMA territory_private; GRANT USAGE ON SCHEMA territory_private TO authenticated,service_role');
 const stones=readFileSync('supabase/staged/territory_dark_stones_20261030.sql','utf8');
 await admin.query(stones.slice(0,stones.indexOf('-- The player')));
 await admin.query(readFileSync('supabase/staged/territory_stars_v1.sql','utf8'));
 await admin.query(readFileSync('supabase/staged/territory_clan_style_stars_bridge_lab.sql','utf8'));
 await admin.query(`GRANT EXECUTE ON FUNCTION public.territory_clan_style_order_v1(text,uuid,uuid) TO authenticated;
 GRANT EXECUTE ON FUNCTION public.territory_clan_style_precheckout_v1(uuid,bigint,text,int,text),
 public.territory_stars_dispatch_payment_v2(text,uuid,bigint,text,int,text),
 public.territory_stars_dispatch_refund_v2(text,bigint,text,int,text) TO service_role;
 UPDATE territory_private.stars_catalog_v1 SET active=true;`);
 const publicCall=async(c,fn,args)=>(await q(c,'SELECT public.'+fn+'('+args.map((_,i)=>'$'+(i+1)).join(',')+') AS r',args))[0].r;
 const publicActor=async(c,role,uid,fn,args)=>{
  await begin(c,role,uid);const r=await settle(publicCall(c,fn,args));await c.query(r.error?'ROLLBACK':'COMMIT');return r;
 };
 const style=(sku)=>publicActor(first,'authenticated',a,'territory_clan_style_order_v1',[sku,randomUUID(),ca]);
 const legacy=()=>publicActor(first,'authenticated',b,'territory_stars_order_v1',['stones_10',randomUUID()]);
 const dispatch=(c,product,id,tg,amount,charge)=>publicActor(c,'service_role',null,'territory_stars_dispatch_payment_v2',[product,id,tg,'XTR',amount,charge]);
 const s1=(await style('crest_royal')).value,l1=(await legacy()).value;
 assert.equal((await publicActor(first,'service_role',null,'territory_clan_style_precheckout_v1',[s1.orderId,11,'XTR',150,'pg-q1'])).value,true);
 await begin(first,'service_role',null);
 assert.deepEqual(await publicCall(first,'territory_stars_dispatch_payment_v2',['clan_style',s1.orderId,11,'XTR',150,'cross-one']),{state:'paid'});
 next=publicActor(second,'service_role',null,'territory_stars_fulfill_v1',[l1.orderId,22,'XTR',150,'cross-one']);
 await waitLock();await first.query('COMMIT');
 failed(await next,/style_cross_product_charge/);
 assert.equal((await q(admin,'SELECT state FROM territory_private.stars_orders_v1 WHERE id=$1',[l1.orderId]))[0].state,'created');
 assert.equal((await q(admin,'SELECT count(*)::int n FROM territory_private.dark_stones_v1'))[0].n,0);
 assert.deepEqual((await dispatch(first,'stones',l1.orderId,22,150,'cross-one')).value,{state:'review'});
 // Legacy wins another shared charge; style waits and enters durable review, no entitlement.
 const s2=(await style('capital_citadel')).value;
 assert.equal((await publicActor(first,'service_role',null,'territory_clan_style_precheckout_v1',[s2.orderId,11,'XTR',200,'pg-q2'])).value,true);
 await begin(first,'service_role',null);
 assert.deepEqual(await publicCall(first,'territory_stars_fulfill_v1',[l1.orderId,22,'XTR',150,'cross-two']),{state:'paid'});
 next=dispatch(second,'clan_style',s2.orderId,11,200,'cross-two');
 await waitLock();await first.query('COMMIT');
 assert.deepEqual((await next).value,{state:'review'});
 assert.equal((await q(admin,`SELECT state FROM ${lab}.orders WHERE id=$1`,[s2.orderId]))[0].state,'approved');
 assert.equal((await q(admin,`SELECT count(*)::int n FROM ${lab}.payment_review`))[0].n,2);
 const oldBalance=await q(admin,'SELECT * FROM territory_private.dark_stones_v1');
 assert.deepEqual((await publicActor(first,'service_role',null,'territory_stars_dispatch_refund_v2',['cross-one',11,'XTR',150,null])).value,{state:'refunded'});
 assert.deepEqual(await q(admin,'SELECT * FROM territory_private.dark_stones_v1'),oldBalance);
 assert.deepEqual(await q(admin,'SELECT * FROM public.players ORDER BY id'),stablePlayers);
 assert.deepEqual(await q(admin,'SELECT * FROM public.clans ORDER BY id'),stableClans);
 console.log('PG17 PASS: shared charge races in both directions across real legacy and cosmetics ledgers; refund dispatch isolates old balance');
 async function waitLock(){
  for(let i=0;i<50;i++){const [s]=await q(admin,'SELECT wait_event_type FROM pg_stat_activity WHERE pid=$1',[second.processID]);if(s?.wait_event_type==='Lock')return;await pause(20);}
  throw Error('Expected waiter on PostgreSQL lock');
 }
}finally{await Promise.allSettled(clients.map(c=>c.end()));}
