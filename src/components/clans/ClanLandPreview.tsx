// Isolated visual prototype for #653; deliberately not imported by the live app.
const labels = {
  lab_north: { ru: 'Северная застава', en: 'Northern outpost' },
  lab_pass: { ru: 'Горный перевал', en: 'Mountain pass' },
  lab_watch: { ru: 'Дозорная башня', en: 'Watchtower' },
} as const;
type Region = keyof typeof labels;
type Language = 'ru' | 'en';
type Status = 'neutral' | 'own' | 'other' | 'unavailable';
type Protection = 'none' | 'active' | 'expired';
type Land = { region_id: Region; revision: number; status: Status; owner_name: string | null; owner_tag: string | null; protection: Protection; protected_until_ms: number | null };
const text = {
  ru: { title: 'Клановые владения', preview: 'Тестовая карта · только просмотр', neutral: 'Свободная земля', own: 'Наш клан', other: 'Другой клан', unavailable: 'Владение недоступно', error: 'Данные владений недоступны', shield: 'Защита активна до', expired: 'Защита истекла · для спора нужна война' },
  en: { title: 'Clan lands', preview: 'Test map · read only', neutral: 'Neutral land', own: 'Our clan', other: 'Another clan', unavailable: 'Ownership unavailable', error: 'Ownership data unavailable', shield: 'Protected until', expired: 'Protection expired · war required' },
} as const;
const tones: Record<Status, string> = {
  neutral: 'border-amber-500/50 text-amber-100',
  own: 'border-emerald-500/60 text-emerald-200',
  other: 'border-sky-500/60 text-sky-200',
  unavailable: 'border-slate-500/50 text-slate-300',
};

// Reject partial, duplicate, unknown and inconsistent snapshots as a whole.
// In particular, malformed data must never appear as a vacant land.
export function parseClanLandPreview(value: unknown): Land[] | null {
  if (!Array.isArray(value) || value.length !== Object.keys(labels).length) return null;
  const result: Land[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const r = raw as Record<string, unknown>;
    const { region_id, revision, status, owner_name, owner_tag, protection, protected_until_ms } = r;
    if (typeof region_id !== 'string' || !Object.prototype.hasOwnProperty.call(labels, region_id) || seen.has(region_id)) return null;
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) return null;
    if (status !== 'neutral' && status !== 'own' && status !== 'other' && status !== 'unavailable') return null;
    if (status === 'neutral' ? revision !== 0 : revision === 0) return null;
    if (status === 'own' || status === 'other') {
      if (typeof owner_name !== 'string' || !owner_name.trim() || owner_name.length > 100 ||
          typeof owner_tag !== 'string' || !owner_tag.trim() || owner_tag.length > 20) return null;
    } else if (owner_name !== null || owner_tag !== null) return null;
    if (status === 'own' || status === 'other') {
      if ((protection !== 'active' && protection !== 'expired') || typeof protected_until_ms !== 'number' ||
        !Number.isSafeInteger(protected_until_ms) || protected_until_ms <= 0 || protected_until_ms > 8640000000000000) return null;
    } else if (protection !== 'none' || protected_until_ms !== null) return null;
    seen.add(region_id);
    result.push({ region_id: region_id as Region, revision, status, owner_name, owner_tag, protection, protected_until_ms } as Land);
  }
  return result.sort((a, b) => a.region_id.localeCompare(b.region_id, 'en'));
}

export function ClanLandPreview({ snapshot, language }: { snapshot: unknown; language: Language }) {
  const lands = parseClanLandPreview(snapshot);
  const t = text[language];
  return (
    <section aria-label={t.title} className="rounded-xl border border-amber-800/60 bg-slate-950 p-3 text-amber-50">
      <h2 className="text-base font-bold">{t.title}</h2>
      <p className="mt-1 text-xs text-amber-100/80">{t.preview}</p>
      {lands ? (
        <ul className="mt-3 grid gap-2 sm:grid-cols-3">
          {lands.map(land => (
            <li key={land.region_id} className={'min-w-0 rounded-lg border bg-slate-900 p-3 ' + tones[land.status]}>
              <h3 className="text-sm font-bold">{labels[land.region_id][language]}</h3>
              <p className="mt-1 text-xs">{t[land.status]}</p>
              {land.owner_name !== null && <p className="mt-2 break-words text-sm">{land.owner_name} [{land.owner_tag}]</p>}
              {land.protection === 'active' && land.protected_until_ms !== null && (
                <p className="mt-2 text-xs">{t.shield} {new Intl.DateTimeFormat(language === 'ru' ? 'ru-RU' : 'en-GB', {
                  timeZone: 'UTC', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
                }).format(land.protected_until_ms)} UTC</p>
              )}
              {land.protection === 'expired' && <p className="mt-2 text-xs">{t.expired}</p>}
            </li>
          ))}
        </ul>
      ) : <p role="status" className="mt-3 text-sm">{t.error}</p>}
    </section>
  );
}

type ContestState = 'pending' | 'bound' | 'expired' | 'settled' | 'cancelled';
type ContestOutcome = 'captured' | 'defended' | 'draw' | 'stale' | 'orphan' | 'cancelled';
type ContestRow = { id: string; region_id: Region; side: 'attacker' | 'defender'; state: ContestState; accepted: boolean;
  opponent_name: string | null; opponent_tag: string | null; outcome: ContestOutcome | null; opened_ms: number };
const historyText = {
  ru: { title:'История борьбы за земли', empty:'Нет заявок и войн', error:'История недоступна', pending:'Ожидает подтверждения', ready:'Обе стороны подтвердили', bound:'Война идёт', expired:'Резерв истёк', settled:'Завершено', cancelled:'Отменено', captured:'Земля перешла претенденту', defended:'Владелец отстоял землю', draw:'Ничья', stale:'Владение изменилось', orphan:'Клан недоступен', attacker:'Мы претенденты', defender:'Мы защищаемся', unknown:'Клан недоступен' },
  en: { title:'Land contest history', empty:'No requests or wars', error:'History unavailable', pending:'Awaiting consent', ready:'Both sides accepted', bound:'War in progress', expired:'Reservation expired', settled:'Completed', cancelled:'Cancelled', captured:'Land captured by challenger', defended:'Owner held the land', draw:'Draw', stale:'Ownership changed', orphan:'Clan unavailable', attacker:'We challenge', defender:'We defend', unknown:'Clan unavailable' },
} as const;
export function parseContestHistory(value: unknown): ContestRow[] | null {
  if (!Array.isArray(value) || value.length > 20) return null;
  const seen = new Set<string>(), result: ContestRow[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const {id,region_id,side,state,accepted,opponent_name,opponent_tag,outcome,opened_ms} = raw as Record<string,unknown>;
    if (typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) || seen.has(id)) return null;
    if (typeof region_id !== 'string' || !Object.prototype.hasOwnProperty.call(labels,region_id) ||
      (side !== 'attacker' && side !== 'defender') || typeof accepted !== 'boolean') return null;
    if (state !== 'pending' && state !== 'bound' && state !== 'expired' && state !== 'settled' && state !== 'cancelled') return null;
    if ((state === 'bound' || state === 'settled') && !accepted) return null;
    if (state === 'settled') {
      if (outcome !== 'captured' && outcome !== 'defended' && outcome !== 'draw' && outcome !== 'stale' && outcome !== 'orphan') return null;
    } else if (state === 'cancelled' ? outcome !== 'cancelled' : outcome !== null) return null;
    if (opponent_name === null ? opponent_tag !== null : typeof opponent_name !== 'string' || !opponent_name.trim() ||
      opponent_name.length > 100 || typeof opponent_tag !== 'string' || !opponent_tag.trim() || opponent_tag.length > 20) return null;
    if (typeof opened_ms !== 'number' || !Number.isSafeInteger(opened_ms) || opened_ms <= 0 || opened_ms > 8640000000000000) return null;
    seen.add(id);
    result.push({id,region_id,side,state,accepted,opponent_name,opponent_tag,outcome,opened_ms} as ContestRow);
  }
  return result;
}
// Read-only prototype: no game import, no fake action buttons.
export function ClanContestHistory({snapshot,language}:{snapshot:unknown;language:Language}) {
  const rows=parseContestHistory(snapshot), t=historyText[language];
  return <section aria-label={t.title} className="rounded-xl border border-amber-800/60 bg-slate-950 p-3 text-amber-50">
    <h2 className="text-base font-bold">{t.title}</h2>
    {rows === null ? <p role="status" className="mt-2 text-sm">{t.error}</p> : rows.length===0 ? <p className="mt-2 text-sm">{t.empty}</p> :
      <ul className="mt-2 grid gap-2">{rows.map(row=><li key={row.id} className="min-w-0 rounded-lg border border-amber-800/60 bg-slate-900 p-3">
        <h3 className="text-sm font-bold">{labels[row.region_id][language]}</h3>
        <p className="mt-1 text-xs">{t[row.side]} · {row.state==='pending' && row.accepted ? t.ready : t[row.state]}</p>
        <p className="mt-1 break-words text-sm">{row.opponent_name===null ? t.unknown : row.opponent_name+' ['+row.opponent_tag+']'}</p>
        {row.outcome !== null && <p className="mt-1 text-sm text-amber-100">{t[row.outcome]}</p>}
      </li>)}</ul>}
  </section>;
}

// Schematic of the three lab-only lands. Not the approved world map or live coordinates.
export function ClanStrategyMap({snapshot,language}:{snapshot:unknown;language:Language}) {
  const lands=parseClanLandPreview(snapshot),t=text[language];
  const title=language==='ru'?'Стратегическая карта':'Strategic map';
  const order=['lab_north','lab_pass','lab_watch'] as const;
  return <section aria-label={title} className="rounded-xl border border-amber-800/60 bg-slate-950 p-3 text-amber-50">
    <h2 className="font-bold">{title}</h2>
    <p className="mt-1 text-xs text-amber-100/80">{language==='ru'?'Схема тестовых владений · не игровая карта':'Lab schematic · not the live world map'}</p>
    {lands===null?<p role="status" className="mt-3 text-sm">{t.error}</p>:
      <div className="mt-3 grid grid-cols-2 gap-2 rounded-lg border border-slate-700 bg-slate-900 p-2">
        {order.map((id,index)=>{const land=lands.find(l=>l.region_id===id)!;
          return <div key={id} className={(index===0?'col-span-2 ':'')+'min-w-0 rounded-lg border p-2 '+tones[land.status]}>
            <p className="text-xs font-bold">{labels[id][language]}</p>
            <p className="mt-1 text-xs">{t[land.status]}</p>
            {land.owner_name!==null&&<p className="mt-1 break-words text-xs">{land.owner_name} [{land.owner_tag}]</p>}
            {land.protection==='active'&&<p className="mt-1 text-xs">{language==='ru'?'Под защитой':'Protected'}</p>}
          </div>;})}
      </div>}
  </section>;
}
