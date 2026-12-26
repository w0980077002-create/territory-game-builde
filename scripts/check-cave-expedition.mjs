import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { readFileSync, readdirSync } from 'node:fs';
const result = await build({entryPoints:['src/game/cavePreviewWorld/engine.ts'],bundle:true,write:false,format:'esm',platform:'node'});
const { createWorld: newWorld, start: newStart, update, choosePortal, skill, skillBlock, collectRune, MAX_HP, TRAVEL, isBraced } = await import('data:text/javascript;base64,'+Buffer.from(result.outputFiles[0].text).toString('base64'));
// Preserve regression coverage for already-saved three-room attempts.
const createWorld=()=>({...newWorld(),rules:1});
const start=w=>{w.rules=1;newStart(w)};
function step(w, seconds) { for(let t=0;t<seconds;t+=.025)update(w,.025); }
function until(w, predicate, limit=300) { for(let t=0;t<limit&&!predicate(w);t+=.025)update(w,.025);assert.ok(predicate(w),`Stuck in ${w.phase}, HP ${w.hp}, time ${w.time}`); }
const moving=createWorld(); start(moving);step(moving,2);assert.equal(moving.phase,'RUN_RIGHT');assert.ok(moving.heroX>250);assert.ok(moving.cameraX>30);
const charge=moving.energy;assert.ok(collectRune(moving));assert.ok(moving.energy>charge);assert.equal(collectRune(moving),false);
const before=moving.heroX;moving.paused=true;step(moving,5);assert.equal(moving.heroX,before);moving.paused=false;update(moving,100);assert.ok(moving.heroX-before<=TRAVEL.run*.05+.01,'Clamp a long resumed frame');assert.equal(moving.kills,0);assert.equal(moving.hp,MAX_HP);
until(moving,w=>w.phase==='APPROACH');assert.ok(moving.time<5,'First meaningful encounter in 3–5 seconds');
for(const first of [0,1])for(const second of [0,1]){
 const w=createWorld();start(w);w.auto=true;
 until(w,x=>x.phase==='PORTAL_CHOICE');assert.equal(w.kills,6);assert.equal(w.room,0);assert.equal(w.wave,2);step(w,1.5);assert.deepEqual(w.followerPose,['idle','idle'],'Living companions rest at the portal instead of freezing mid-attack');
 const frozen=w.heroX;step(w,4);assert.equal(w.heroX,frozen,'Choice waits for actual touch');assert.equal(w.kills,6);assert.equal(choosePortal(w,99),false);assert.equal(choosePortal(w,first),true);assert.equal(choosePortal(w,1-first),false);
 const x=w.heroX;step(w,.5);assert.ok(w.heroX>x,'Physical approach to selected arch');
 until(w,x=>x.room===1);assert.equal(w.biome,first?'ember':'spore');
 until(w,x=>x.phase==='PORTAL_CHOICE');assert.equal(w.kills,12);choosePortal(w,second);until(w,x=>x.room===2);assert.equal(w.biome,second?'forge':'astral');
 until(w,x=>x.phase==='BOSS');assert.ok(w.enemies.some(e=>e.species==='boss'&&e.hp===e.maxHp));
 if (first===0 && second===0) { const splash=structuredClone(w); splash.auto=false; splash.followerHp=[1,1]; step(splash,10); assert.deepEqual(splash.followerHp,[0,0]); assert.deepEqual(splash.followerPose,['death','death']); assert.equal(splash.kills,15,'Follower death does not count as enemy death'); }
 until(w,x=>x.phase==='VICTORY');assert.equal(w.kills,16);assert.equal(w.route.length,3);assert.ok(w.hp>0);const kills=w.kills;step(w,10);assert.equal(w.kills,kills,'No repeated loot or deaths after result');
 start(w);assert.equal(w.kills,0);assert.equal(w.hp,MAX_HP);assert.equal(w.route.length,1);assert.equal(w.enemies.length,0);
 console.log(`✓ complete 3-room route ${first}/${second}, 16 deaths, boss, restart`);
}

// Living travel: the party covers real world distance, foes wait ahead on the road, nothing is rewound.
{
 const w=createWorld();start(w);w.auto=true;let lastX=w.heroX,lastCam=w.cameraX,maxStep=0,maxCam=0,sawWaiting=false,stops=0,wasMoving=false,rooms=[w.roomX];
 for(let i=0;i<40000&&w.phase!=='VICTORY';i++){
  if(w.phase==='PORTAL_CHOICE')choosePortal(w,i%2);
  const room=w.room;update(w,.025);
  if(w.room===room){assert.ok(w.heroX>=lastX-1e-9,'Hero never slides backwards');maxStep=Math.max(maxStep,w.heroX-lastX);maxCam=Math.max(maxCam,Math.abs(w.cameraX-lastCam));}
  else{assert.ok(w.roomX>rooms.at(-1)+1500,'A new hall continues the same world further right');rooms.push(w.roomX);assert.ok(w.heroX>lastX,'World coordinates keep growing through the arch');}
  if(w.phase==='RUN_RIGHT'&&w.enemies.some(e=>e.hp>0)){sawWaiting=true;assert.ok(w.enemies.every(e=>e.pose==='idle'&&e.worldX>w.heroX+100),'Foes wait ahead in the world; the hero walks to them');}
  if(['FIGHT','BOSS'].includes(w.phase))for(const e of w.enemies)if(e.hp>0)assert.ok(e.worldX-w.heroX>60,'The hero brakes before contact instead of walking through a foe');
  if(wasMoving&&w.heroV===0)stops++;wasMoving=w.heroV>0;
  assert.ok(w.followerHp[0]<=0||w.heroX-w.followerX[0]>70,'Companion keeps its place behind the hero');
  assert.ok(w.cameraX>=w.roomX&&(['PORTAL_ENTER','NEXT_ROOM'].includes(w.phase)||w.heroX-w.cameraX>80&&w.heroX-w.cameraX<300),`Camera keeps the hero framed (${w.phase} ${w.heroX-w.cameraX})`);
  lastX=w.heroX;lastCam=w.cameraX;
 }
 assert.equal(w.phase,'VICTORY');assert.ok(sawWaiting);assert.equal(rooms.length,3);
 assert.ok(maxStep<=150*.025+1e-6,`No teleporting inside a hall (${maxStep})`);assert.ok(maxCam<8,`Camera eases, never snaps inside a hall (${maxCam})`);
 assert.ok(w.distance>3800,`Real travelled distance, got ${w.distance}`);assert.ok(stops>=9,'The road stops for every pack, the crossroads and the Cathedral');
 const frozen=createWorld();start(frozen);for(let t=0;t<1.5;t+=.025)update(frozen,.025);frozen.paused=true;const snap=JSON.stringify(frozen);for(let t=0;t<5;t+=.025)update(frozen,.025);assert.equal(JSON.stringify(frozen),snap,'Pause freezes hero, camera, companions, energy and timers');
 console.log(`✓ living travel: ${Math.round(w.distance)} world units walked, ${stops} real stops, foes waiting ahead, monotonic coordinates, eased camera, frozen pause`);
}
const manual=createWorld();start(manual);until(manual,w=>w.phase==='FIGHT');const energy=manual.energy;assert.ok(skill(manual,'cleave'));assert.ok(manual.energy<energy);assert.equal(skill(manual,'cleave'),false,'Cooldown prevents repeat');manual.hp=300;manual.energy=100;assert.ok(skill(manual,'heal'));assert.equal(manual.hp,580);manual.energy=100;assert.ok(skill(manual,'ward'));const hp=manual.hp;step(manual,.5);assert.ok(manual.hp>=hp-10,'Ward reduces incoming damage');
// HUD availability and authoritative input must agree at every rejection boundary.
for (const [key, reason, setup] of [
 ['ward', 'not-fighting', w => { w.phase = 'PORTAL_CHOICE'; }],
 ['ward', 'paused', w => { w.paused = true; }],
 ['ward', 'cooldown', w => { w.cooldown.ward = w.time + .01; }],
 ['ward', 'energy', w => { w.energy = 21; }],
 ['cleave', 'no-target', w => { w.enemies = []; }],
 ['heal', 'full-health', w => { w.hp = MAX_HP; w.followerHp = [260, 220]; }],
]) {
 const w = createWorld(); start(w); until(w, x => x.phase === 'FIGHT'); setup(w);
 const before = structuredClone(w);
 assert.equal(skillBlock(w, key), reason);
 assert.equal(skill(w, key), false);
 assert.deepEqual(w, before, 'Unavailable skills must not spend energy or alter combat');
}
const exact = createWorld(); start(exact); until(exact, w => w.phase === 'FIGHT');
exact.energy = 22; exact.cooldown.ward = exact.time;
assert.equal(skillBlock(exact, 'ward'), null);
assert.ok(skill(exact, 'ward')); assert.equal(exact.energy, 0);
// #490: the floor master answers the player's habits, inside the existing heavy slot.
{
 const arena=()=>{const w=newWorld();newStart(w);Object.assign(w,{phase:'BOSS',time:10,phaseAt:10,portalX:0,stars:[1,1,1,1],bossSpawned:true,hp:MAX_HP,energy:100,followerHp:[0,0],critChance:0});
  w.enemies=[{id:1,species:'boss',worldX:w.heroX+170,hp:90000,maxHp:90000,pose:'idle',poseUntil:0,ready:0,impact:0,deathAt:0,lane:0,attacks:0,heavy:false}];return w;};
 const fight=(style,count=15)=>{const w=arena(),moves=[];let seen=0,ticks=0;
  while(moves.length<count&&ticks++<9000){const b=w.enemies[0];w.hp=MAX_HP;w.energy=100;style(w,b);update(w,.025);if(b.attacks!==seen){seen=b.attacks;moves.push(b.move??(b.heavy?'heavy':'strike'));}}
  assert.equal(moves.length,count);return moves;};
 const soon=(w,b)=>b.heavy&&b.impact>w.time&&b.impact-w.time<.5;
 const guard=fight((w,b)=>{if(soon(w,b)&&w.shieldUntil<=w.time)skill(w,'ward');});
 const attack=fight(()=>{});
 const heavies=list=>list.filter((_,i)=>(i+1)%3===0);
 assert.equal(guard.filter(m=>m==='strike').length,10,'Answers never add blows');assert.equal(attack.filter(m=>m==='strike').length,10);
 assert.equal(guard[2],'heavy','The first heavy blow is always plain');assert.equal(attack[2],'heavy');
 assert.ok(heavies(guard).includes('breaker')&&!guard.includes('shove'),`Guarding is answered by a breaker: ${guard}`);
 assert.ok(heavies(attack).includes('shove')&&!attack.includes('breaker'),`Pure attack is answered by a shove: ${attack}`);
 for(const list of [guard,attack])heavies(list).forEach((m,i,all)=>assert.ok(m==='heavy'||m!==all[i-1],'No answer twice in a row'));
 const blow=(move,defence)=>{const w=arena(),b=w.enemies[0];Object.assign(b,{heavy:true,move,attacks:6,pose:'attack',impact:w.time+.2,poseUntil:w.time+.5,ready:w.time+3});w.heroReady=100;
  if(defence)assert.ok(skill(w,defence));step(w,.3);return w;};
 const lost=(...a)=>MAX_HP-blow(...a).hp;
 assert.ok(lost('shove')<lost(undefined),'A shove hurts less than a plain heavy blow');
 assert.equal(lost('breaker'),lost(undefined),'An unanswered breaker is no stronger than a plain heavy blow');
 assert.ok(lost('breaker','ward')>lost(undefined,'ward')*3&&lost('breaker','ward')<lost('breaker'),'Ward still helps against a breaker, but less');
 for(const m of [undefined,'shove','breaker'])assert.equal(lost(m,'dodge'),0,'A timed evade beats every heavy blow');
 const open=blow('breaker','dodge');assert.ok(open.bossOpenUntil>open.time);assert.equal(blow('breaker','ward').bossOpenUntil,0);
 const hit=w=>{w.heroReady=0;w.poseUntil=0;const hp=w.enemies[0].hp;while(w.enemies[0].hp===hp)update(w,.025);return hp-w.enemies[0].hp;};
 const plain=arena();plain.enemies[0].ready=100;assert.ok(hit(open)>hit(plain),'An evaded breaker leaves the boss open');
 const old=arena();old.rules=1;Object.assign(old,{bossBlocks:9,bossStrikes:9});old.enemies[0].attacks=5;update(old,.025);assert.equal(old.enemies[0].heavy,true);assert.equal(old.enemies[0].move,undefined,'Old three-room attempts keep their rules');
 // A run saved before this change must resume, and a mid-answer save must round-trip.
 const cp=await build({entryPoints:['src/game/cavePreviewWorld/checkpoint.ts'],bundle:true,write:false,format:'esm',platform:'node'});
 const {decodeCheckpoint}=await import('data:text/javascript;base64,'+Buffer.from(cp.outputFiles[0].text).toString('base64'));
 const saved=newWorld();newStart(saved);const pack=w=>JSON.stringify({version:1,runId:'r1',world:w});
 const before=JSON.parse(JSON.stringify(saved));for(const k of ['bossBlocks','bossStrikes','bossAnswer','bossOpenUntil'])delete before[k];
 assert.equal(decodeCheckpoint(pack(before))?.world.bossBlocks,0,'Older checkpoint resumes');
 saved.enemies=[{...arena().enemies[0],move:'breaker'}];assert.equal(decodeCheckpoint(pack(saved)).world.enemies[0].move,'breaker');
 saved.enemies[0].move='nuke';assert.equal(decodeCheckpoint(pack(saved)),null);
 console.log(`✓ boss answers the player's style: guard → ${heavies(guard).join('/')}, attack → ${heavies(attack).join('/')}; counters, opening, old saves`);
}
// #490: phases 2 and 3 change the move, not the power.
{
 const arena=(phase,extra={})=>{const w=newWorld();newStart(w);Object.assign(w,{phase:'BOSS',time:10,phaseAt:10,portalX:0,stars:[1,1,1,1],bossSpawned:true,hp:MAX_HP,energy:100,followerHp:[0,0],critChance:0,heroReady:100});
  const max=90000,hp=max*{1:.9,2:.5,3:.2}[phase];w.enemies=[{id:1,species:'boss',worldX:w.heroX+170,hp,maxHp:max,pose:'idle',poseUntil:0,ready:0,impact:0,deathAt:0,lane:0,attacks:2,heavy:false}];return Object.assign(w,extra);};
 const run=(phase,act=()=>{},extra)=>{const w=arena(phase,extra);update(w,.025);const b=w.enemies[0],from=w.time,ready=b.ready;let hits=0,last=w.hp,end=0,min=MAX_HP;while(w.time<from+3.3){act(w,b);update(w,.025);if(w.hp!==last){hits++;last=w.hp;end=w.time-from;}min=Math.min(min,w.hp);}return {w,b,hits,end,rest:ready-from,lost:MAX_HP-min,move:b.move};};
 const before=(w,b,s)=>b.impact>w.time&&b.impact-w.time<s;
 const plain=run(1),echo=run(2),channel=run(3);
 assert.deepEqual([plain.move,echo.move,channel.move],[undefined,'echo','channel']);assert.deepEqual([plain.hits,echo.hits,channel.hits],[1,2,1]);
 const flat=phase=>run(phase,()=>{},{rules:1}).lost;
 assert.ok(Math.abs(echo.lost-flat(2))<=2,`Two halves cost one blow: ${echo.lost} vs ${flat(2)}`);assert.ok(Math.abs(channel.lost-flat(3))<=1,`Same power: ${channel.lost} vs ${flat(3)}`);
 assert.ok(echo.end-1.45>.7&&channel.end>2.1,'The second half and the channel are seen in advance');
 assert.ok(echo.rest-echo.end>=plain.rest-plain.end-.35&&channel.rest-channel.end>=plain.rest-plain.end-.35,'The rest after a blow is kept');
 const ward=run(2,(w,b)=>{if(b.move==='echo'&&!b.echoed&&before(w,b,.5))skill(w,'ward');});assert.ok(ward.lost<echo.lost*.2,'One Ward outlasts both halves');assert.equal(ward.w.bossBlocks,1,'A double blow is one habit');
 const evade=run(2,(w,b)=>{if(b.move==='echo'&&!b.echoed&&before(w,b,.3))skill(w,'dodge');});assert.equal(evade.hits,1);assert.ok(evade.lost>echo.lost*.4&&evade.lost<echo.lost*.6,'One evade beats one half');
 const cleave=run(3,(w,b)=>{if(before(w,b,1.4))skill(w,'cleave');});assert.equal(cleave.lost,0,'Cleave breaks the channel');assert.ok(cleave.w.bossOpenUntil>10);assert.equal(cleave.b.attacks,3,'A broken channel brings no earlier blow');
 const slow=run(3,(w,b)=>{if(before(w,b,.2))skill(w,'cleave');});assert.equal(slow.lost,channel.lost,'A late Cleave is too late');assert.equal(slow.w.bossOpenUntil,0);
 for(const s of ['ward','dodge'])assert.ok(run(3,(w,b)=>{if(before(w,b,.4))skill(w,s);}).lost<channel.lost*.2,'Defence still works');
 for(const p of [2,3])assert.equal(run(p,()=>{},{rules:1}).move,undefined,'Old attempts keep their rules');
 const auto=run(3,()=>{},{auto:true});assert.equal(auto.lost,0,'Auto breaks the channel too');
 const cp=await build({entryPoints:['src/game/cavePreviewWorld/checkpoint.ts'],bundle:true,write:false,format:'esm',platform:'node'});
 const {decodeCheckpoint}=await import('data:text/javascript;base64,'+Buffer.from(cp.outputFiles[0].text).toString('base64'));
 const mid=arena(2);while(!mid.enemies[0].echoed)update(mid,.025);const back=newWorld();newStart(back);back.enemies=mid.enemies;
 const saved=decodeCheckpoint(JSON.stringify({version:1,runId:'r1',world:back}));assert.equal(saved.world.enemies[0].echoed,true);assert.equal(saved.world.enemies[0].move,'echo');
 console.log(`✓ boss phases: collapse ${plain.lost}, echo ${echo.lost} in two halves, channel ${channel.lost} broken by Cleave`);
}
// Companions (#490 §3): the whole party stays in the picture and reads the heavy blow like the player does.
{
 const arena=(extra={})=>{const w=newWorld();newStart(w);Object.assign(w,{phase:'BOSS',time:10,phaseAt:10,portalX:0,stars:[1,1,1,1],bossSpawned:true,hp:MAX_HP,energy:100,critChance:0,heroReady:100,followerReady:[100,100]});
  w.enemies=[{id:1,species:'boss',worldX:w.heroX+170,hp:1e6,maxHp:1e6,pose:'idle',poseUntil:0,ready:10,impact:0,deathAt:0,lane:0,attacks:2,heavy:false,...extra}];return w;};
 const w=arena();while(!w.enemies[0].impact)update(w,.025);while(w.enemies[0].impact-w.time>.3)update(w,.025);
 assert.deepEqual(w.followerPose,['block','block'],'Both cover while the heavy blow is coming');
 assert.ok(w.followerX.every(x=>x-w.cameraX>=25),`Both stand inside the picture: ${w.followerX.map(x=>Math.round(x-w.cameraX))}`);
 assert.ok(w.heroX-w.followerX[0]>70&&w.followerX[0]-w.followerX[1]>30,'Nobody stands inside another');
 const hp=[...w.followerHp];while(w.enemies[0].impact)update(w,.025);const covered=hp.map((h,i)=>h-w.followerHp[i]);
 const caught=arena();while(!caught.enemies[0].impact)update(caught,.025);while(caught.enemies[0].impact-caught.time>.03)update(caught,.025);caught.followerPose=['attack','attack'];caught.followerUntil=[caught.time+.5,caught.time+.5];
 const was=[...caught.followerHp];while(caught.enemies[0].impact)update(caught,.025);const open=was.map((h,i)=>h-caught.followerHp[i]);
 assert.ok(covered.every((n,i)=>n>0&&n<open[i]),`Cover softens the blow, never cancels it: ${covered} vs ${open}`);
 const busy=arena({ready:10.2});busy.followerReady=[0,0];update(busy,.025);const at=busy.followerImpact[0];assert.ok(at>busy.time);while(busy.time<at+.05)update(busy,.025);assert.equal(busy.enemies[0].maxHp-busy.enemies[0].hp,15,'A blow already started is finished');
 const calm=arena({attacks:0});while(!calm.enemies[0].impact)update(calm,.025);step(calm,.2);assert.ok(!calm.followerPose.includes('block'),'Ordinary blows are not covered from');
 const after=arena();step(after,1);after.enemies[0].hp=0;const x=[...after.followerX];step(after,1);assert.equal(after.phase,'CLEAR');assert.ok(after.followerX.every((n,i)=>n>=x[i]),'Nobody backs away after the fight');
 console.log(`✓ companions: in the picture at ${w.followerX.map(n=>Math.round(n-w.cameraX))}, cover ${covered} vs ${open}`);
}
// #490: a champion closes every hall without changing the wave's count or total health.
{
 const w=newWorld();newStart(w);w.auto=true;w.autoPotions=true;const halls=new Set(),seen=new Set();let bosses=0;
 for(let i=0;i<60000&&w.phase!=='VICTORY';i++){
  if(w.phase==='PORTAL_CHOICE')choosePortal(w,i%3);
  update(w,.025);assert.notEqual(w.phase,'DEFEAT');
  const elites=w.enemies.filter(e=>e.elite);assert.ok(elites.length<=1);
  if(elites.length){assert.equal(w.wave,2);halls.add(w.room);if(!seen.has(elites[0].id)){seen.add(elites[0].id);
   const raw=w.enemies.reduce((n,e)=>n+Math.round({shardling:115,moth:100,eel:145}[e.species]*[1,1.12,1.25][w.stars.at(-1)-1]),0);
   assert.equal(w.enemies.reduce((n,e)=>n+e.maxHp,0),raw,'Champion health is moved from the pack, not added');assert.ok(w.enemies.every(e=>e.maxHp>0));assert.equal(elites[0],w.enemies.at(-1));}}
  if(w.enemies.some(e=>e.species==='boss')){bosses=1;assert.equal(elites.length,0);}
 }
 assert.equal(w.phase,'VICTORY');assert.equal(halls.size,4);assert.equal(seen.size,4);assert.ok(bosses);
 assert.equal(w.kills,w.stars.reduce((n,s)=>n+8+s,1),'Kill count formula is unchanged');
 const duo=(species,extra={})=>{const d=newWorld();newStart(d);Object.assign(d,{phase:'FIGHT',time:10,phaseAt:10,portalX:0,stars:[1],energy:100,followerHp:[0,0],critChance:0});d.enemies=[{id:1,species,elite:true,worldX:d.heroX+80,hp:9000,maxHp:9000,pose:'idle',poseUntil:0,ready:100,impact:0,deathAt:0,lane:0,attacks:0,heavy:false,...extra}];return d;};
 // Charge: every third blow, long windup, evade leaves it open, and the rest pays for the power.
 const c=duo('eel',{ready:0});const marks=[];let n=0;while(marks.length<6){c.hp=MAX_HP;update(c,.025);if(c.enemies[0].attacks!==n){n=c.enemies[0].attacks;marks.push([c.enemies[0].heavy,c.enemies[0].impact-c.time,c.enemies[0].ready-c.time]);}}
 assert.deepEqual(marks.map(m=>m[0]),[false,false,true,false,false,true]);assert.ok(marks[2][1]>.95&&marks[0][1]<.55&&marks[2][2]>marks[0][2]*1.9);
 const rush=d=>{const x=duo('eel',{heavy:true,attacks:3,pose:'attack',impact:10.2,poseUntil:10.5});x.heroReady=100;if(d)assert.ok(skill(x,d));step(x,.3);return x;};
 assert.ok(rush('dodge').hp===MAX_HP&&rush('dodge').enemies[0].openUntil>10.3);assert.ok(rush().hp<rush('ward').hp);assert.equal(rush('ward').enemies[0].openUntil,undefined);
 // Guard: a flurry raises it, basic strikes are halved, Cleave breaks it, and it expires alone.
 const g=duo('moth');for(let i=0;i<400&&!isBraced(g,g.enemies[0]);i++)update(g,.025);assert.ok(isBraced(g,g.enemies[0]));assert.equal(9000-g.enemies[0].hp,90);
 const soft=structuredClone(g),hp=soft.enemies[0].hp;while(soft.enemies[0].hp===hp)update(soft,.025);assert.equal(hp-soft.enemies[0].hp,15);
 const broken=structuredClone(g);assert.ok(skill(broken,'cleave'));step(broken,.4);assert.equal(isBraced(broken,broken.enemies[0]),false);assert.equal(g.enemies[0].hp-broken.enemies[0].hp,105,'Cleave lands in full');
 step(g,2);assert.equal(isBraced(g,g.enemies[0]),false);
 console.log('✓ hall champions: four per floor, conserved wave health and kills, charge/evade/open, guard/cleave');
}
// #490: common foes react once per life and never hit harder or more often.
{
 const foe=(species,extra={},rules=2)=>{const d=newWorld();newStart(d);Object.assign(d,{rules,phase:'FIGHT',time:10,phaseAt:10,portalX:0,stars:[1],energy:100,followerHp:[0,0],critChance:0});d.enemies=[{id:1,species,worldX:d.heroX+80,hp:900,maxHp:900,pose:'idle',poseUntil:0,ready:100,impact:0,deathAt:0,lane:0,attacks:0,heavy:false,...extra}];return d;};
 const raid=foe('shardling',{hp:470});while(!raid.enemies[0].reacted&&raid.time<20)update(raid,.025);const r=raid.enemies[0],from=r.worldX;assert.equal(r.pose,'dodge');step(raid,.4);assert.ok(r.worldX-from>50&&r.worldX-from<90,`Hop distance ${r.worldX-from}`);
 let hops=0;for(let i=0;i<400;i++){const was=r.hopUntil;update(raid,.025);if(r.hopUntil!==was)hops++;}assert.equal(hops,0,'One hop per life');assert.ok(r.hp<440||r.hp===0,'The hero catches up and keeps striking');
 const mage=foe('moth',{pose:'attack',impact:10.1,poseUntil:10.4,ready:12.4,attacks:1});mage.heroReady=100;assert.ok(skill(mage,'ward'));step(mage,.2);const m=mage.enemies[0];assert.equal(m.feint,true);
 while(!m.impact)update(mage,.025);assert.ok(m.impact-mage.time>.9,'The blow after a guard is delayed');mage.hp=MAX_HP;step(mage,1.1);assert.equal(mage.hp,MAX_HP-15,'Same damage');assert.equal(m.feint,undefined);while(!m.impact)update(mage,.025);assert.ok(m.impact-mage.time<.55,'Then the usual rhythm');
 const boar=foe('eel');boar.heroReady=100;assert.ok(skill(boar,'cleave'));step(boar,.4);assert.equal(boar.enemies[0].hp,795,'Cleave itself lands in full');assert.ok(isBraced(boar,boar.enemies[0]));step(boar,1.4);assert.equal(isBraced(boar,boar.enemies[0]),false);
 for(const species of ['shardling','moth','eel']){const old=foe(species,{hp:400},1);skill(old,'cleave');step(old,3);assert.equal(old.enemies[0].reacted,undefined,'Old attempts keep their rules');}
 console.log('✓ common foes: hop, delayed blow after a guard, dug-in after Cleave; once per life');
}
const lost=createWorld();start(lost);until(lost,w=>w.phase==='FIGHT');lost.hp=1;until(lost,w=>w.phase==='DEFEAT');assert.equal(lost.pose,'death');start(lost);assert.equal(lost.hp,MAX_HP);assert.equal(lost.phase,'ENTER');
for (const manual of [false,true]) {
 const w=createWorld();start(w);const phases=new Set();let camera=0;
 for(let i=0;i<20000&&!['VICTORY','DEFEAT'].includes(w.phase);i++) {
   if(w.phase==='PORTAL_CHOICE')choosePortal(w,0);
   if(manual){const boss=w.enemies.find(e=>e.species==='boss'&&e.hp>0);if(boss&&boss.heavy&&boss.impact>w.time&&boss.impact-w.time<.7&&w.shieldUntil<=w.time)skill(w,'ward');if(w.hp<600)skill(w,'heal');if(w.enemies.filter(e=>e.hp>0).length>1&&w.energy>=54)skill(w,'cleave');}
   update(w,.025);if(w.phase==='BOSS')phases.add(w.bossPhase);camera=Math.max(camera,w.cameraX);
 }
 assert.equal(w.phase,manual?'VICTORY':'DEFEAT','Manual decisions change the outcome');
 if(manual){assert.deepEqual([...phases],[1,2,3]);assert.ok(w.blocks>0);assert.ok(w.energy<70);}
 assert.ok(camera>720,'Continuous travel crosses two ground segments during encounters');
}
const strike=createWorld();start(strike);strike.auto=true;until(strike,w=>w.phase==='PORTAL_CHOICE');choosePortal(strike,0);until(strike,w=>w.phase==='PORTAL_CHOICE');choosePortal(strike,0);until(strike,w=>w.phase==='BOSS');strike.auto=false;until(strike,w=>w.enemies.some(e=>e.heavy&&e.impact>w.time));
const protectedWorld=structuredClone(strike);strike.hp=900;protectedWorld.hp=900;protectedWorld.energy=100;assert.ok(skill(protectedWorld,'ward'));step(strike,1.6);step(protectedWorld,1.6);assert.ok(protectedWorld.hp-strike.hp>100,'Ward genuinely counters a telegraphed collapse');
// A timed evade avoids the actual incoming hit; pressing after contact cannot undo it.
const duel = createWorld(); start(duel); duel.phase = 'FIGHT'; duel.time = 10;
duel.heroReady = 100; duel.followerHp = [0, 0]; duel.poseUntil = 100;
duel.enemies = [{id:1,species:'shardling',worldX:duel.heroX+80,hp:1000,maxHp:1000,pose:'attack',poseUntil:11,ready:100,impact:10.2,deathAt:0,lane:0,attacks:1,heavy:false}];
const evade = structuredClone(duel); assert.ok(skill(evade, 'dodge'));
step(duel,.3); step(evade,.3);
assert.equal(duel.hp,MAX_HP-13); assert.equal(evade.hp,MAX_HP); assert.equal(evade.dodges,1);
const late = structuredClone(duel); assert.ok(skill(late, 'dodge')); assert.equal(late.hp,duel.hp);
const expired = structuredClone(evade); expired.enemies[0].impact = expired.time + 1; expired.enemies[0].poseUntil = expired.time + 2; step(expired,1.1);
assert.equal(expired.hp,MAX_HP-13,'Evade is a short window, not permanent invulnerability');
// Melee and projectile attacks schedule one hit at contact, not at windup.
for (const companion of [0,1]) {
 const w = structuredClone(duel); w.hp = MAX_HP; w.enemies[0].impact = 0;
 w.followerHp[companion] = companion ? 220 : 260; w.followerReady = [100,100]; w.followerReady[companion] = 0;
 update(w,.025); assert.equal(w.enemies[0].hp,1000);
 assert.ok(w.followerImpact[companion] > w.time);
 const at = w.followerImpact[companion];
 while(w.time < at + .06) update(w,.025);
 assert.equal(w.enemies[0].hp,1000-(companion?12:15)); assert.equal(w.followerImpact[companion],0);
}
const cleave = structuredClone(duel); cleave.enemies[0].impact = 0;
assert.ok(skill(cleave,'cleave')); assert.equal(cleave.enemies[0].hp,1000);
step(cleave,.4); assert.equal(cleave.enemies[0].hp,895);
console.log('✓ timed evade, expiry, no retroactive healing, contact-synced cleave and companion attacks');
console.log('✓ manual vs idle outcomes, 3 boss phases, heavy strike counterplay, meaningful energy, two segment crossings');
const sourceDirs=['src/game/cavePreviewWorld','src/components/pve/cavePreview'];const files=sourceDirs.flatMap(d=>readdirSync(d).filter(f=>/\.(ts|tsx)$/.test(f)).map(f=>`${d}/${f}`));files.push('src/components/pve/CaveExpeditionPreview.tsx');for(const file of files){const s=readFileSync(file,'utf8');assert.ok(file.endsWith('/checkpoint.ts') || !/localStorage/.test(s), `Storage is restricted to checkpoint: ${file}`);assert.ok(!/supabase|sessionStorage|fetch\s*\(|territory-combat|\/game\/actions/.test(s),`Isolated module ${file}`);}
const component=readFileSync(files.at(-1),'utf8');assert.match(component,/cancelAnimationFrame/);assert.match(component,/removeEventListener\('visibilitychange'/);assert.match(component,/document.hidden/);
console.log('✓ movement, range, impacts, manual skills, pause, delta clamp, defeat, isolation and lifecycle');

const checkpoint=readFileSync('src/game/cavePreviewWorld/checkpoint.ts','utf8'); assert.match(checkpoint,/territory_cave_playtest_checkpoint_v1/); assert.equal((checkpoint.match(/localStorage\./g)||[]).length,2);
