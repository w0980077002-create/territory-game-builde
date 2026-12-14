import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);
const compile=async entry=>{
  const result=await build({entryPoints:[entry],bundle:true,write:false,platform:'node',format:'cjs',logLevel:'silent',define:{'import.meta.env':'{}'},
    plugins:[{name:'offline-supabase',setup(b){
      b.onResolve({filter:/supabase$/},()=>({path:'fixture',namespace:'offline'}));
      b.onLoad({filter:/.*/,namespace:'offline'},()=>({contents:`export const supabase={from:()=>({select:()=>({eq:()=>({maybeSingle:async()=>({data:globalThis.__stage8Row,error:null})})})})};`}));
    }}]});
  const module={exports:{}};new Function('require','module','exports',result.outputFiles[0].text)(require,module,module.exports);
  return module.exports;
};
const cloud=await compile('src/game/cloud.ts');
const actions=await compile('src/game/actions.ts');
const engine=await compile('src/game/engine.ts');
const gear={id:'stage8_70000000-0000-4000-8000-000000000061',slot:'weapon',name:'Героический меч',
  rarity:'epic',level:61,baseLevel:5,upgradeCount:56,baseStats:{attack:99},attack:999};
const item={id:gear.id,qty:1,type:'equipment',name:gear.name,rarity:gear.rarity,equipment:gear};
const raw={balanceVersion:0,player:{name:'Fixture',level:1,gold:100,equipped:{}},inventory:[item],belt:[]};
globalThis.__stage8Row={game_state:raw,gold:100,gems:0,arena_rating:1000,arena_wins:0,arena_losses:0,
  updated_at:'2026-11-16T00:00:00.000Z',display_name:'Fixture',vip_level:0,photo_url:null};
const profile=await cloud.loadCloudSave('10000000-0000-4000-8000-000000000001','Fixture');
assert.deepEqual(profile.state.inventory[0].equipment,gear,'Real cloud load preserves mirror before old balance migration');
assert.deepEqual(raw.inventory[0],item);
assert.strictEqual(actions.equipItem(profile.state,item),profile.state,'Level-1 owner cannot equip level-61 gear');
const {findHeroGearOpportunity}=await compile('src/game/heroGearOpportunity.ts');
const {getNextStarterMilestone,getStarterMilestones}=await compile('src/game/starterJourney.ts');
const firstWin={...profile.state,totalBattlesWon:1};
assert.equal(findHeroGearOpportunity(firstWin.inventory,firstWin.player.equipped,firstWin.player.level),null,
  'Do not suggest level-61 equipment to its level-1 owner');
assert.equal(getNextStarterMilestone(getStarterMilestones(firstWin)).id,'three-fights');
assert.equal(findHeroGearOpportunity(firstWin.inventory,{},61)?.item,firstWin.inventory[0]);
assert.deepEqual(raw.inventory,[item]);
const strong={...profile.state,player:{...profile.state.player,level:100}};
const lowGear={...gear,level:1,baseLevel:1,upgradeCount:0};
const lowItem={...item,equipment:lowGear};
assert.deepEqual(actions.equipItem({...profile.state,inventory:[lowItem]},lowItem).player.equipped.weapon,lowGear,
  'Equipping a certified low-level item must not apply a shop-template stat curve');
const equipped=actions.equipItem(strong,item);
assert.deepEqual(equipped.player.equipped.weapon,gear);
assert.equal(equipped.inventory.length,0);
const unequipped=actions.unequipItem(equipped,'weapon');
assert.equal(unequipped.inventory[0].id,gear.id,'Unequip preserves outer and inner UUID');
assert.deepEqual(unequipped.inventory[0].equipment,gear);
const other={...item,id:'ordinary',equipment:{...gear,id:'ordinary',level:1}};
const replaced=actions.equipItem({...equipped,inventory:[other]},other);
assert.equal(replaced.inventory[0].id,gear.id,'Replacing equipped gear also preserves UUID');
// An outer inventory ID is not unique across legacy rows. Equip exactly
// one owned item and never discard another lot when swapping equipment.
const material={id:other.id,type:'material',name:'Iron',qty:9};
const potion={id:other.id,type:'potion',name:'Health',effect:{stat:'hp',value:10},qty:4};
const collision={...equipped,inventory:[material,other,potion]};
const original=structuredClone(collision.inventory);
const swapped=actions.equipItem(collision,structuredClone(other));
assert.deepEqual(swapped.inventory,[material,potion,replaced.inventory[0]],'Equip must preserve other rows sharing the outer ID');
assert.deepEqual(swapped.player.equipped,replaced.player.equipped);
assert.deepEqual(collision.inventory,original);
globalThis.__stage8Row.game_state=JSON.parse(JSON.stringify(swapped));
const restored=(await cloud.loadCloudSave('10000000-0000-4000-8000-000000000001','Fixture')).state;
assert.deepEqual(restored.inventory.filter(row=>row.id===other.id),[material,potion]);
assert.deepEqual(restored.inventory.find(row=>row.id===gear.id)?.equipment,gear);
console.log('PASS #136 equip and reload preserve same-ID material, potion and previously worn gear');
assert.equal(actions.equipItem(collision,{...other,equipment:{...other.equipment,attack:99999}}).player.equipped.weapon.attack,
  replaced.player.equipped.weapon.attack,'Use saved gear stats');
for (const qty of [0,2]) {
  const malformed={...equipped,inventory:[{...other,qty}]};
  assert.strictEqual(actions.equipItem(malformed,other),malformed);
}
const duplicate={...other,equipment:{...other.equipment,id:'different'}};
for (const inventory of [[other,duplicate],[duplicate,other],[other,other],[material,potion],[duplicate]]) {
  const ambiguous={...equipped,inventory};
  assert.strictEqual(actions.equipItem(ambiguous,other),ambiguous,'Ambiguous or missing gear must not change the save');
}
// #136. The first-win CTA must point to gear equipItem can actually resolve.
const hint=inventory=>findHeroGearOpportunity(inventory,{},firstWin.player.level)?.item;
const step=inventory=>getNextStarterMilestone(getStarterMilestones({...firstWin,inventory})).id;
for (const inventory of [[{...other,qty:2}],[{...other,qty:0.5}],[other,duplicate],
    [other,{...duplicate,qty:0}],[other,{...duplicate,equipment:gear}],
    [{...other,id:''}],[{...other,equipment:{...other.equipment,id:''}}]]) {
  const hero={...firstWin,inventory};
  assert.strictEqual(actions.equipItem(hero,inventory[0]),hero);
  assert.equal(hint(inventory),undefined,'Refused equipment was recommended');
  assert.equal(step(inventory),'three-fights');
  assert.equal(hint([...inventory,lowItem]),lowItem,'Unusable rows hid a valid item');
}
const owned=[material,other,potion];
assert.equal(hint(owned),other);
assert.equal(step(owned),'first-equipment');
const improved=actions.equipItem({...firstWin,inventory:owned},hint(owned));
assert.equal(improved.player.equipped.weapon.id,other.equipment.id);
assert.deepEqual(improved.inventory,[material,potion]);
assert.equal(getNextStarterMilestone(getStarterMilestones(improved)).id,'three-fights');
console.log('PASS #136 first win: eligible unique gear, same-ID materials preserved, next fight after equip');
const amulet={id:'stage8_70000000-0000-4000-8000-000000000063',slot:'amulet',
  name:'Амулет ворона мастера · мастерская',rarity:'rare',level:3,baseLevel:3,upgradeCount:0,
  baseStats:{attack:9,critChance:5},attack:9,critChance:5,qualityVersion:'mastery-v2',masteryQualityPct:50};
const amuletItem={id:amulet.id,qty:1,type:'equipment',name:amulet.name,rarity:amulet.rarity,equipment:amulet};
const hero={...strong,inventory:[amuletItem]};
const before=engine.getComputedStats(hero);
const checkBonus=(state)=>{
  const stats=engine.getComputedStats(state);
  assert.equal(stats.attack-before.attack,9);
  assert.equal(stats.critChance-before.critChance,5);
};
const withAmulet=actions.equipItem(hero,amuletItem);
checkBonus(withAmulet);
globalThis.__stage8Row.game_state=JSON.parse(JSON.stringify(withAmulet));
const afterReload=(await cloud.loadCloudSave('10000000-0000-4000-8000-000000000001','Fixture')).state;
checkBonus(afterReload);
const withoutAmulet=actions.unequipItem(afterReload,'amulet');
assert.deepEqual(engine.getComputedStats(withoutAmulet),before);
checkBonus(actions.equipItem(withoutAmulet,withoutAmulet.inventory.find(x=>x.id===amulet.id)));
delete globalThis.__stage8Row;
console.log('PASS #366 client: real cloud load, old migration, equip denial, unequip/swap UUID');
