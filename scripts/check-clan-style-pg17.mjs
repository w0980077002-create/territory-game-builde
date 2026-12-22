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
 CREATE TABLE public.players(id uuid PRIMARY KEY,telegram_id bigint,banned boolean NOT NULL DEFAULT false,gold bigint NOT NULL DEFAULT 700);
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
 // Competing orders for the same clan/SKU serialize; one pending order.
 await begin(first,'authenticated',a);
 const aOrder=await call(first,'create_order',[randomUUID(),'banner_sun']);
 let next=actor(second,'authenticated',a,'create_order',[randomUUID(),'banner_sun']);
 await waitLock();
 await first.query('COMMIT');
 failed(await next,/style_order_exists/);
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
 for(const [id,tg] of [[aOrder.order_id,11],[bOrder.order_id,22]])assert.equal((await actor(first,'service_role',null,'precheckout',[id,tg,'XTR',100])).value,true);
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
 console.log('PG17 PASS: concurrent same-SKU orders, CAS replay, cross-clan charge uniqueness, refund vs selection and no live writes');
 async function waitLock(){
  for(let i=0;i<50;i++){const [s]=await q(admin,'SELECT wait_event_type FROM pg_stat_activity WHERE pid=$1',[second.processID]);if(s?.wait_event_type==='Lock')return;await pause(20);}
  throw Error('Expected waiter on PostgreSQL lock');
 }
}finally{await Promise.allSettled(clients.map(c=>c.end()));}
