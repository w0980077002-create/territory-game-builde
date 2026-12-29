// Isolated preview for #653. Never imported in the live game.
type Lang='ru'|'en';
type Obj=Record<string,unknown>;
const regionNames={
  lab_north:{ru:'Северная застава',en:'Northern outpost'},
  lab_pass:{ru:'Горный перевал',en:'Mountain pass'},
  lab_watch:{ru:'Дозорная башня',en:'Watchtower'},
} as const;
type Region=keyof typeof regionNames;
type AllianceState='pending'|'active'|'rejected'|'expired'|'ended'|'unavailable';
type Alliance={id:string;state:AllianceState;direction:'incoming'|'outgoing';name:string|null;tag:string|null};
type Fort={region_id:Region;revision:number;level:number;build_until_ms:number|null};
type Rank={name:string;tag:string;points:number;captures:number;defenses:number;draws:number};
type Season={id:number;archived:boolean;ends_ms:number};
type Hall={season_id:number;rank:number;name:string;tag:string;points:number};
const targets={points:6,rivals:2,captures:1,defenses:1} as const;
type Goal=keyof typeof targets;
type Goals=Record<Goal,number>;
const titleKeys=['first_capture','first_defense','fortress','season_veteran'] as const;
type Title=typeof titleKeys[number];
type Titles=Record<Title,boolean>;
type Snapshot={goals:Goals|null;titles:Titles;alliances:Alliance[];fortifications:Fort[];season:Season|null;standings:Rank[];hall_of_fame:Hall[]};
const obj=(x:unknown):x is Obj=>!!x&&typeof x==='object'&&!Array.isArray(x);
const integer=(x:unknown,min=0):x is number=>typeof x==='number'&&Number.isSafeInteger(x)&&x>=min;
const millis=(x:unknown):x is number=>integer(x,1)&&x<=8640000000000000;
const name=(x:unknown):x is string=>typeof x==='string'&&!!x.trim()&&x.length<=100;
const tag=(x:unknown):x is string=>typeof x==='string'&&!!x.trim()&&x.length<=20;
const uuid=(x:unknown):x is string=>typeof x==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(x);
const allStates=new Set<unknown>(['pending','active','rejected','expired','ended','unavailable']);
export function parseClanExpansion(value:unknown):Snapshot|null {
  if(!obj(value)||!Array.isArray(value.alliances)||value.alliances.length>20||!Array.isArray(value.fortifications)||
    value.fortifications.length>3||!Array.isArray(value.standings)||value.standings.length>50||!Array.isArray(value.hall_of_fame)||value.hall_of_fame.length>30)return null;
  const alliances:Alliance[]=[],fortifications:Fort[]=[],standings:Rank[]=[];
  const seen=new Set<string>();
  for(const a of value.alliances){
    if(!obj(a)||!uuid(a.id)||seen.has(a.id)||!allStates.has(a.state)||(a.direction!=='incoming'&&a.direction!=='outgoing'))return null;
    if(a.state==='unavailable'?(a.name!==null||a.tag!==null):(!name(a.name)||!tag(a.tag)))return null;
    seen.add(a.id);
    alliances.push({id:a.id,state:a.state as AllianceState,direction:a.direction,name:a.name as string|null,tag:a.tag as string|null});
  }
  seen.clear();
  for(const f of value.fortifications){
    if(!obj(f)||typeof f.region_id!=='string'||!Object.prototype.hasOwnProperty.call(regionNames,f.region_id)||seen.has(f.region_id)||
      !integer(f.revision,1)||!integer(f.level)||f.level>3||(f.build_until_ms!==null&&!millis(f.build_until_ms))||
      (f.level===3&&f.build_until_ms!==null))return null;
    seen.add(f.region_id);
    fortifications.push({region_id:f.region_id as Region,revision:f.revision,level:f.level,build_until_ms:f.build_until_ms as number|null});
  }
  let season:Season|null=null;
  if(value.season!==null){
    const s=value.season;
    if(!obj(s)||!integer(s.id,1)||typeof s.archived!=='boolean'||!millis(s.ends_ms))return null;
    season={id:s.id,archived:s.archived,ends_ms:s.ends_ms};
  }else if(value.standings.length)return null;
  for(const r of value.standings){
    if(!obj(r)||!name(r.name)||!tag(r.tag)||!integer(r.points,1)||!integer(r.captures)||!integer(r.defenses)||!integer(r.draws)||
      r.points!==r.captures*3+r.defenses*2+r.draws)return null;
    standings.push({name:r.name,tag:r.tag,points:r.points,captures:r.captures,defenses:r.defenses,draws:r.draws});
  }
  const hall_of_fame:Hall[]=[];
  seen.clear();
  for(const row of value.hall_of_fame){
    if(!obj(row)||!integer(row.season_id,1)||!integer(row.rank,1)||row.rank>3||!name(row.name)||!tag(row.tag)||!integer(row.points,1))return null;
    const key=row.season_id+':'+row.rank;
    if(seen.has(key))return null;
    seen.add(key);hall_of_fame.push({season_id:row.season_id,rank:row.rank,name:row.name,tag:row.tag,points:row.points});
  }
  let goals:Goals|null=null;
  if(season===null){if(value.goals!==null)return null;}
  else {
    if(!obj(value.goals))return null;
    const g=value.goals;
    if(!(Object.keys(targets) as Goal[]).every(k=>integer(g[k])&&Number(g[k])<=targets[k]))return null;
    goals={points:Number(g.points),rivals:Number(g.rivals),captures:Number(g.captures),defenses:Number(g.defenses)};
  }
  if(!obj(value.titles))return null;
  const tt=value.titles;
  if(!titleKeys.every(k=>typeof tt[k]==='boolean'))return null;
  const titles={first_capture:tt.first_capture as boolean,first_defense:tt.first_defense as boolean,
    fortress:tt.fortress as boolean,season_veteran:tt.season_veteran as boolean};
  return{goals,titles,alliances,fortifications,season,standings,hall_of_fame};
}
const copy={
  ru:{goals:'Цели клана на сезон',titles:'Клановые достижения',locked:'Не получено',achieved:'Достигнуто',rivals:'Разные соперники',first_capture:'Первый завоеватель',first_defense:'Страж рубежей',fortress:'Мастер крепостей',season_veteran:'Ветеран сезона',hall:'Зал славы территорий',hallEmpty:'Нет завершённых сезонов с очками',title:'Клановая дипломатия',forts:'Укрепления земель',season:'Территориальный сезон',preview:'Тестовый режим · только просмотр',error:'Данные недоступны',
    pending:'Ожидает ответа',active:'Союз действует',rejected:'Отклонено',expired:'Срок истёк',ended:'Союз завершён',unavailable:'Клан недоступен',
    incoming:'Входящая',outgoing:'Исходящая',noAllies:'Нет союзов и заявок',noForts:'Нет собственных земель',level:'Уровень',build:'Стройка до',noSeason:'Нет календаря сезона',archive:'Архив',ends:'Окончание',noRank:'Нет очков',points:'Очки',captures:'Захваты',defenses:'Защиты',draws:'Ничьи'},
  en:{goals:'Season clan objectives',titles:'Clan achievements',locked:'Not earned',achieved:'Achieved',rivals:'Distinct rivals',first_capture:'First conqueror',first_defense:'Border guardian',fortress:'Fortress master',season_veteran:'Season veteran',hall:'Territorial hall of fame',hallEmpty:'No archived seasons with points',title:'Clan diplomacy',forts:'Land fortifications',season:'Territorial season',preview:'Test mode · read only',error:'Data unavailable',
    pending:'Awaiting reply',active:'Alliance active',rejected:'Rejected',expired:'Expired',ended:'Alliance ended',unavailable:'Clan unavailable',
    incoming:'Incoming',outgoing:'Outgoing',noAllies:'No alliances or requests',noForts:'No owned lands',level:'Level',build:'Construction until',noSeason:'No season calendar',archive:'Archive',ends:'Ends',noRank:'No points',points:'Points',captures:'Captures',defenses:'Defenses',draws:'Draws'},
} as const;
const titleRequirements={
  ru:{first_capture:'Засчитанный захват в сезоне',first_defense:'Засчитанная защита земли в сезоне',fortress:'Завершить укрепление 3-го уровня',season_veteran:'Набрать 6 очков в одном сезоне'},
  en:{first_capture:'Earn a scored seasonal capture',first_defense:'Earn a scored seasonal defense',fortress:'Complete a level 3 fortification',season_veteran:'Earn 6 points in one season'}
} as const;
const when=(ms:number,language:Lang)=>new Intl.DateTimeFormat(language==='ru'?'ru-RU':'en-GB',{timeZone:'UTC',day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'}).format(ms)+' UTC';
export function ClanExpansionPreview({snapshot,language}:{snapshot:unknown;language:Lang}){
  const data=parseClanExpansion(snapshot),t=copy[language];
  if(!data)return <section className="rounded-xl bg-slate-950 p-3 text-amber-50"><h2>{t.title}</h2><p role="status">{t.error}</p></section>;
  return <section className="grid gap-3 rounded-xl border border-amber-800/60 bg-slate-950 p-3 text-amber-50">
    <div><h2 className="font-bold">{t.title}</h2><p className="text-xs text-amber-100/80">{t.preview}</p></div>
    {data.alliances.length===0?<p className="text-sm">{t.noAllies}</p>:<ul className="grid gap-2">{data.alliances.map(a=><li key={a.id} className="min-w-0 rounded-lg bg-slate-900 p-2">
      <p className="break-words font-bold text-sm">{a.name===null?t.unavailable:a.name+' ['+a.tag+']'}</p><p className="text-xs">{t[a.state]} · {t[a.direction]}</p>
    </li>)}</ul>}
    <h2 className="font-bold">{t.forts}</h2>
    {data.fortifications.length===0?<p className="text-sm">{t.noForts}</p>:<ul className="grid gap-2">{data.fortifications.map(f=><li key={f.region_id} className="rounded-lg bg-slate-900 p-2">
      <p className="text-sm font-bold">{regionNames[f.region_id][language]}</p><p className="text-xs">{t.level} {f.level}/3</p>
      {f.build_until_ms!==null&&<p className="text-xs">{t.build} {when(f.build_until_ms,language)}</p>}
    </li>)}</ul>}
    <h2 className="font-bold">{t.season}</h2>
    {data.season===null?<p className="text-sm">{t.noSeason}</p>:<p className="text-xs">#{data.season.id} · {data.season.archived?t.archive:t.ends+' '+when(data.season.ends_ms,language)}</p>}
    {data.season!==null&&(data.standings.length===0?<p className="text-sm">{t.noRank}</p>:<ol className="grid gap-2">{data.standings.map((r,i)=><li key={i} className="min-w-0 rounded-lg bg-slate-900 p-2">
      <p className="break-words font-bold text-sm">{i+1}. {r.name} [{r.tag}]</p><p className="text-sm text-amber-200">{t.points}: {r.points}</p>
      <p className="text-xs">{t.captures}: {r.captures} · {t.defenses}: {r.defenses} · {t.draws}: {r.draws}</p>
    </li>)}</ol>)}
    <h2 className="font-bold">{t.goals}</h2>
    {data.goals===null?<p className="text-sm">{t.noSeason}</p>:<ul className="grid gap-2">{(Object.keys(targets) as Goal[]).map(k=>{
      const n=data.goals![k],target=targets[k];
      return <li key={k} className="rounded-lg bg-slate-900 p-2">
        <div className="flex flex-wrap justify-between gap-1 text-sm"><span>{t[k]}</span><span className="font-bold tabular-nums">{n}/{target}</span></div>
        <div role="progressbar" aria-label={t[k]} aria-valuemin={0} aria-valuemax={target} aria-valuenow={n} className="mt-2 h-2 overflow-hidden rounded-full bg-slate-700">
          <div className="h-full rounded-full bg-amber-400" style={{width:(n/target)*100+'%'}}/>
        </div>
      </li>;
    })}</ul>}
    <h2 className="font-bold">{t.titles}</h2>
    <ul className="grid gap-2">{titleKeys.map(k=><li key={k} className={'rounded-lg border p-2 '+(data.titles[k]?'border-amber-500 bg-amber-950/40':'border-slate-700 bg-slate-900')}>
      <p className="break-words text-sm font-bold">{t[k]}</p><p className="text-xs text-amber-100/80">{titleRequirements[language][k]}</p><p className="text-xs">{data.titles[k]?t.achieved:t.locked}</p>
    </li>)}</ul>
    <h2 className="font-bold">{t.hall}</h2>
    {data.hall_of_fame.length===0?<p className="text-sm">{t.hallEmpty}</p>:<ol className="grid gap-2">{data.hall_of_fame.map(r=><li key={r.season_id+':'+r.rank} className="min-w-0 rounded-lg border border-amber-700/50 bg-slate-900 p-2">
      <p className="text-xs">{t.season} #{r.season_id} · {r.rank}</p>
      <p className="break-words text-sm font-bold">{r.name} [{r.tag}]</p><p className="text-xs text-amber-200">{t.points}: {r.points}</p>
    </li>)}</ol>}
  </section>;
}
