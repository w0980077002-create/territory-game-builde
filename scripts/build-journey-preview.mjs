// Offline BattleScreen fixture. Combat and server transport are intentionally stubbed.
import { build } from 'esbuild';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import postcss from 'postcss';
import tailwindcss from 'tailwindcss';
import autoprefixer from 'autoprefixer';
const entry=`
import React from 'react';
import {createRoot} from 'react-dom/client';
import {LanguageProvider} from './src/game/i18n';
import {BattleScreen} from './src/components/BattleScreen';
import {InventoryScreen} from './src/components/InventoryScreen';
import GameApp from './src/App';
import {useGame} from './src/game/actions';
import {createInitialGame, generateChapter, getComputedStats, PVE_STONE_COST} from './src/game/engine';

const seed=createInitialGame();
if(location.search.startsWith('?boss')) seed.chapterWins=5;
if(location.search==='?boss-auto') seed.settings.auto=true;
window.__journeyState=()=>useGame.get();
const firstSession=location.search==='?first-session';
if(firstSession){
  window.__journey=()=>{
    const state=useGame.get();
    return {
      stones:state.battleStones, cost:PVE_STONE_COST, wins:state.chapterWins,
      next:generateChapter(state.currentChapter).enemies[state.chapterWins]?.id,
      attack:getComputedStats(state).attack, weapon:state.player.equipped.weapon?.id,
      inBag:state.inventory.filter(item=>item.id==='fixture-sword').length,
    };
  };
}
useGame.set(seed);

function App(){
  const [view,setView]=React.useState('campaign');
  const [equipment,setEquipment]=React.useState(false);
  return <div className="territory-shell" style={{height:'100dvh',overflow:'auto',padding:12}}>
    {equipment
      ? <InventoryScreen userId="fixture" initialTab="equipment" returnBattleView={view}
          onBattle={()=>setEquipment(false)}/>
      : <BattleScreen userId="fixture" view={view} onView={setView} autoStart={false}
          onAutoStartHandled={()=>{}} onEquipment={()=>setEquipment(true)}
          onShop={()=>{window.__route='shop'}} onQuests={()=>{window.__route='quests'}}/>}
  </div>
}
createRoot(document.getElementById('root')).render(<LanguageProvider>{firstSession ? <GameApp/> : <App/>}</LanguageProvider>);`;
const fixture=`
import React from 'react';
import {create} from './src/game/store';
function unavailable(){throw Error('Unexpected offline inventory operation')}
export {unavailable as readGearBatchQuote, unavailable as recycleCloudEquipment,
  unavailable as recycleCloudEquipmentBatch, unavailable as fetchCraftResources,
  unavailable as mirrorCraftResources, unavailable as FollowersPanel,
  unavailable as CompactWarehouse, unavailable as InventoryChestShelf};
export async function readForgeRefundQuote(){return null}
import {useGame} from './src/game/actions';
export function useAuth(){return {authState:{status:'authenticated',user:{id:'fixture',displayName:'Fixture'}}}}
export async function loadCloudSave(){
  return {state:useGame.get(),arenaRating:1000,arenaWins:0,arenaLosses:0,vip:false};
}
export function useLiveSync(){}
export function WinterMarathonShortcut(){return null}
export function MortarionCityShortcut(){return null}
export function useGatherReady(){return false}
export function watchPumpkinEntitlement(){return ()=>{}}
export function restoreAdventureSaveFence(){}
export function restoreAdventureStartFence(){}
export async function socialStatus(){return null}
export async function refreshFortuneVip(){}
export async function refreshGoose(){}
export async function fetchMaintenance(){return false}
export async function isVerifiedAdmin(){return false}
export async function getUnseenHalloweenFinalMail(){return null}
export {unavailable as ProfileScreen, unavailable as GamesScreen, unavailable as ClanScreen,
  unavailable as MapScreen, unavailable as claimMailGrant, unavailable as getClaimedMailHistory,
  unavailable as acknowledgeHalloweenFinalMail};
function simulateFirstWin(){
  const sword={id:'fixture-sword',name:'Test sword',icon:'⚔️',rarity:'rare',level:1};
  const drop={...sword,type:'equipment',qty:1,description:'',equipment:{...sword,slot:'weapon',attack:7}};
  useGame.set(state=>({...state,chapterWins:1,totalBattlesWon:1,inventory:[...state.inventory,drop]}));
}
export function PveFight({kind,enemy,onExit}){
  if(location.search==='?first-session' && useGame.get().chapterWins===0){
    return React.createElement('button',{'data-testid':'fixture-first-fight','data-enemy':enemy.id,
      onClick:()=>{simulateFirstWin();onExit()}},kind);
  }
  return React.createElement('button',{'data-testid':'fixture-fight','data-enemy':enemy.id,onClick:onExit},kind)
}
export const useLive=create({mail:[]});export const saveBlocked=new Set();export const walletVersions=new Map();export const saveTokens=new Map([['fixture','2026-11-04T06:00:00.000Z']]);export const supabase = new Proxy({}, {get(){throw Error('Offline journey fixture must never call Supabase')}});export async function saveCloudSave(){return true;}export const movedPast=(a,b)=>typeof a==='string'&&a!==b&&Date.parse(a)>=Date.parse(b);export function observeSaveSend(){}export function unconfirmedSave(){return null;}export function getTelegramInitData(){return ''}export function hapticImpact(){}export function captureGameEvent(){}export function noteStarterProgress(){}export function ServerAdventureScreen(){return React.createElement('div',{'data-testid':'fixture-cave'},'Cave transport stub')}export async function ensurePlayerSession(){return true;}let caveState={completed_stage:0,unlocked_stage:1,dark_stones:5,active_run_id:null,active_floor:null,legacy_active_session_id:null};export async function caveVideo(){throw Error('offline');}export async function getCavePveStatus(){return caveState;}export async function startCavePveRun(id,floor){if(caveState.active_run_id&&caveState.active_run_id!==id)throw Error('cave_run_in_progress');if(!caveState.active_run_id){if(floor!==caveState.unlocked_stage||caveState.dark_stones<1)throw Error('cave_locked');caveState={...caveState,active_run_id:id,active_floor:floor,dark_stones:caveState.dark_stones-1};}return caveState;}export async function finishCavePveRun(id,won){if(caveState.active_run_id!==id)throw Error('cave_unknown_run');caveState={...caveState,completed_stage:won?caveState.active_floor:caveState.completed_stage,unlocked_stage:won?Math.min(100,caveState.active_floor+1):caveState.unlocked_stage,dark_stones:won?caveState.dark_stones:caveState.dark_stones+1,active_run_id:null,active_floor:null,run_status:won?'won':'lost'};return caveState;}export function DailyShareCard(){return null}`;
const out=await build({stdin:{contents:entry,resolveDir:resolve('.'),loader:'tsx'},bundle:true,write:false,outdir:'/tmp/journey-fixture',format:'iife',jsx:'automatic',alias:{'@':resolve('src')},define:{'import.meta.env.VITE_TERRITORY_PROFESSIONS_STAGE8':'undefined','import.meta.env.VITE_CAVE_VIDEO':'"false"','import.meta.env.BASE_URL':JSON.stringify('/'),'process.env.NODE_ENV':'"production"'},plugins:[{name:'offline',setup(b){
  // Keep App's real routing. Exclude unrelated lazy destinations and external services.
  const stub={path:'fixture',namespace:'fixture'};
  b.onResolve({filter:/^@\/components\//},args=>{
    if(args.kind==='dynamic-import' && args.importer===resolve('src/App.tsx') &&
       args.path!=='@/components/BattleScreen') return stub;
  });
  b.onResolve({filter:/^@\/(admin\/api|components\/(home\/(WinterMarathonShortcut|MortarionCityShortcut)|ProfileScreen|GamesScreen|ClanScreen|MapScreen)|game\/(goose\/api|fortuneVip|gatherNotice|socialQuests|halloweenCompanionRefresh|combatV1\/receiptAdapter))$/},()=>stub);
  b.onResolve({filter:/(?:\/game\/|^\.\/)(craftApi|FollowersPanel|CompactWarehouse|InventoryChestShelf|live|telegram|analytics|cloud|supabase|auth|caveCloudPve|DailyShareCard)$|\/pve\/(PveFight|ServerAdventureScreen)$/},()=>({path:'fixture',namespace:'fixture'}));b.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:fixture,loader:'jsx',resolveDir:resolve('.')}));}}]});
const css=(await postcss([tailwindcss(),autoprefixer()]).process(readFileSync('src/index.css','utf8'),{from:'src/index.css'})).css+(out.outputFiles.find(f=>f.path.endsWith('.css'))?.text||'');
const js=out.outputFiles.find(f=>f.path.endsWith('.js')).text;
writeFileSync(process.argv[2]||'/tmp/territory-journey-after.html',`<!doctype html><html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style><div id="root"></div><script>${js.replace(/<\/script/gi,'<\\/script')}</script></html>`);
