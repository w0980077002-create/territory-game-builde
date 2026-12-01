import { useCallback, useEffect, useRef, useState } from 'react';
import { Gift, Swords, Timer, Trophy } from 'lucide-react';
import { useLanguage } from '@/game/i18n';
import { WoodenPlaque } from '@/components/ui/WoodenPlaque';
import { RESOURCE_DEFINITIONS } from '@/game/professions';
import {
  claimWinterRaid, getWinterRaid, hitWinterRaid, WINTER_ART, WINTER_ATTENDANCE,
  WINTER_BOSS_NAME, WINTER_COLLECTIVE, WINTER_DAILY, WINTER_EVENT_NAME, type WinterRaid,
} from '@/game/winterMarathon';
import './winterMarathon.css';

function countdown(at: string | null, now: number) {
  if (!at) return '00:00';
  const seconds = Math.max(0, Math.ceil((Date.parse(at) - now) / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  return [hours ? String(hours) : '', String(minutes).padStart(2, '0'), String(seconds % 60).padStart(2, '0')].filter(Boolean).join(':');
}

export function WinterMarathonScreen({ playerId }: { playerId: string }) {
  const { language } = useLanguage();
  const en = language === 'en';
  const text = (ru: string, english: string) => en ? english : ru;
  const format = new Intl.NumberFormat(en ? 'en' : 'ru');
  const [snapshot, setSnapshot] = useState<{ raid: WinterRaid | null; receivedAt: number }>();
  const [clock, setClock] = useState(() => performance.now());
  const [tab, setTab] = useState<'day' | 'all'>('day');
  const [multiplier, setMultiplier] = useState(1);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [readError, setReadError] = useState(false);
  const working = useRef(false);
  const request = useRef(0);

  const refresh = useCallback(async () => {
    const sequence = ++request.current;
    try {
      const raid = await getWinterRaid();
      if (sequence !== request.current) return;
      const receivedAt = performance.now();
      setSnapshot({ raid, receivedAt });
      setClock(receivedAt);
      setReadError(false);
    } catch {
      if (sequence === request.current) setReadError(true);
    }
  }, []);

  const invalidate = useCallback(() => { request.current++; }, []);

  useEffect(() => {
    void refresh();
    const poll = window.setInterval(() => {
      if (!working.current && document.visibilityState !== 'hidden') void refresh();
    }, 15_000);
    const tick = window.setInterval(() => setClock(performance.now()), 1000);
    const resume = () => {
      if (!working.current && document.visibilityState !== 'hidden') void refresh();
    };
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('online', resume);
    return () => {
      invalidate();
      window.clearInterval(poll);
      window.clearInterval(tick);
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('online', resume);
    };
  }, [invalidate, refresh]);

  const run = async (action: 'hit' | 'claim') => {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setMessage('');
    try {
      if (action === 'hit') {
        const damage = await hitWinterRaid(playerId);
        setMessage(text(`Удар: −${format.format(damage)} HP`, `Strike: −${format.format(damage)} HP`));
      } else {
        const claimed = await claimWinterRaid(playerId);
        setMessage(claimed ? text(`Подарков получено: ${claimed}`, `Gifts collected: ${claimed}`) :
          text('Подарки уже получены', 'Gifts already collected'));
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : '';
      if (/hourly_limit|cooldown/.test(reason)) {
        setMessage(text('Подождите, пока станет доступен следующий удар.', 'Wait until the next strike is available.'));
      } else if (/closed/.test(reason)) {
        setMessage(text('Марафон завершён.', 'The marathon has ended.'));
      } else {
        setMessage(text('Не удалось подтвердить действие. Обновите данные и попробуйте ещё раз.',
          'Could not confirm the action. Refresh and try again.'));
      }
    } finally {
      await refresh();
      working.current = false;
      setBusy(false);
    }
  };

  if (!snapshot?.raid) return <section className="winter-screen winter-panel">
    <p role="status">{readError ? text('Не удалось загрузить марафон.', 'Could not load the marathon.') :
      snapshot ? text('Марафон пока недоступен.', 'The marathon is currently unavailable.') :
        text('Загрузка марафона…', 'Loading marathon…')}</p>
    {(readError || snapshot) && <button className="winter-secondary" onClick={refresh}>{text('Обновить', 'Refresh')}</button>}
  </section>;

  const { raid, receivedAt } = snapshot;
  const now = Date.parse(raid.serverNow) + Math.max(0, clock-receivedAt);
  const active = raid.active && now<Date.parse(raid.endsAt);
  const hpPercent = 100 * raid.hp/raid.maxHp;
  const hitBlocked = raid.nextHitAt !== null && now<Date.parse(raid.nextHitAt);
  const available = 5-raid.hitResets.filter(reset => Date.parse(reset)>now).length;
  const rankings = tab === 'day' ? raid.dailyTop : raid.overallTop;

  return <section className="winter-screen" data-testid="winter-marathon">
    <div className="winter-hero">
      <img src={WINTER_ART} width="1200" height="800" alt={text('Титан в ледяных доспехах у заснеженной крепости', 'An ice-armored titan at a snow-covered fortress')} fetchPriority="high" />
      <div className="winter-hero__copy">
        <WoodenPlaque className="winter-plaque">{text(WINTER_EVENT_NAME, 'TERRITORY Great Winter Marathon')}</WoodenPlaque>
        <h1>{text(WINTER_BOSS_NAME, 'Frost Titan — Lord of Winter')}</h1>
        <div className="winter-health-label"><strong>{format.format(raid.hp)} / {format.format(raid.maxHp)} HP</strong>
          <span>{format.format(Math.floor((raid.maxHp-raid.hp)*1000/raid.maxHp)/10)}% {text('снято', 'dealt')}</span></div>
        <div className="winter-health" role="progressbar" aria-label={text('Здоровье босса', 'Boss health')} aria-valuenow={Math.round(hpPercent)}>
          <span style={{ width: `${hpPercent}%` }} />
        </div>
      </div>
    </div>

    <div className="winter-panel winter-combat">
      <div className="winter-timers">
        <div><Timer size={15} aria-hidden /><span>{text('До нового дня', 'Next Kyiv day')}<strong>{active ? countdown(raid.nextDayAt, now) : '—'}</strong></span></div>
        <div><Timer size={15} aria-hidden /><span>{text('До конца марафона', 'Event ends in')}<strong>{active ? countdown(raid.endsAt, now) : text(raid.hp === 0 ? 'Титан повержен' : 'Завершён', raid.hp === 0 ? 'Titan defeated' : 'Finished')}</strong></span></div>
      </div>
      <button className="winter-action" disabled={!active || hitBlocked || busy} onClick={() => void run('hit')}>
        <Swords size={20} aria-hidden />{text('Ударить титана', 'Strike the Titan')}
      </button>
      {active && <p className="winter-hit-info">
        <span>{text('Доступно', 'Available')} <strong>{available}/5</strong></span>
        <span>{text('Следующий удар', 'Next strike')} <strong>{hitBlocked ? countdown(raid.nextHitAt, now) : text('Готов', 'Ready')}</strong></span>
      </p>}
      <dl className="winter-personal">
        <div><dt>{text('Урон за сутки', 'Daily damage')}</dt><dd>{format.format(raid.dayDamage)}</dd><small>{raid.dayHits} {text('ударов', 'strikes')}</small></div>
        <div><dt>{text('Урон за марафон', 'Event damage')}</dt><dd>{format.format(raid.totalDamage)}</dd><small>{raid.totalHits} {text('ударов', 'strikes')}</small></div>
      </dl>
      {raid.pending.length > 0 && <button className="winter-secondary winter-claim" disabled={busy} onClick={() => void run('claim')}>
        <Gift size={18} aria-hidden />{text('Забрать подарки', 'Collect gifts')} · {raid.pending.length}
      </button>}
      {readError && <button className="winter-secondary" onClick={refresh}>{text('Обновить данные', 'Refresh event data')}</button>}
      {message && <p role="status" className="winter-status">{message}</p>}
    </div>

    <div className="winter-panel">
      <h2><Trophy size={18} aria-hidden />{text('Рейтинг · ТОП-20', 'Leaderboard · Top 20')}</h2>
      <div className="winter-switch" aria-label={text('Период рейтинга', 'Leaderboard period')}>
        <button aria-pressed={tab === 'day'} onClick={() => setTab('day')}>{text('Сутки', 'Daily')}</button>
        <button aria-pressed={tab === 'all'} onClick={() => setTab('all')}>{text('Марафон', 'Overall')}</button>
      </div>
      {rankings.length ? <ol className="winter-ranks">
        {rankings.map(row => <li key={row.rank}><span>{row.rank}</span><b>{row.name}</b><strong>{format.format(row.damage)}</strong></li>)}
      </ol> : <p className="winter-note">{text('Участники появятся после 5 успешных ударов за выбранный период.', 'Players qualify after 5 successful strikes in the selected period.')}</p>}
    </div>

    <details className="winter-panel" open>
      <summary>{text('Коллективные подарки', 'Community gifts')}</summary>
      <p className="winter-note">{text('Нужно 5 ударов к моменту достижения порога. Для сокровищницы нужно 25.', 'Land 5 strikes before a milestone to qualify. The treasury requires 25.')}</p>
      <ul className="winter-milestones">{WINTER_COLLECTIVE.map(([ru, english], index) => {
        const percent = (index+1)*10;
        return <li key={percent} data-earned={raid.milestones.includes(percent)}><strong>{percent}%</strong><span>{text(ru, english)}</span>
          {raid.milestones.includes(percent) && <small>{text('Достигнут', 'Reached')}</small>}</li>;
      })}</ul>
      <p className="winter-note">{text('Сокровищница: 500 000 золота, 1 000 самоцветов, 100 каждого ресурса, 200 эликсиров, 200 боевых камней, 3 фрагмента, 1 камень пробуждения и по одному из трёх редких ингредиентов.',
        'Treasury: 500,000 gold, 1,000 gems, 100 of each resource, 200 elixirs, 200 battle stones, 3 fragments, 1 Awakening Stone and one of each rare ingredient.')}</p>
    </details>

    <details className="winter-panel">
      <summary>{text('Награды за постоянство', 'Attendance rewards')} · {raid.activeDays}/14</summary>
      <p className="winter-note">{text('Активный день — 5 успешных ударов. Сундуки складываются.', 'Land 5 strikes for an active day. Chest rewards are cumulative.')}</p>
      <ul className="winter-milestones">{WINTER_ATTENDANCE.map((days, index) =>
        <li key={days} data-earned={raid.activeDays>=days}><strong>{days} {text('дн.', 'd')}</strong>
          <span>{en ? ['Small', 'Grand', 'Epic', 'Royal', 'Legendary'][index] : ['Малый', 'Большой', 'Эпический', 'Королевский', 'Легендарный'][index]} · ×{days}</span></li>)}</ul>
      <p className="winter-note">{text('Множитель применяется к награде участника за сутки.', 'Each multiplier applies to the standard daily participation gift.')}</p>
    </details>

    <details className="winter-panel">
      <summary>{text('Полная таблица наград', 'Full reward table')}</summary>
      <p className="winter-note">{text('Суточные подарки и призовые места требуют 5 ударов за сутки. Финальные места требуют 5 ударов за марафон.', 'Daily rewards require 5 strikes in the same Kyiv day. Final ranking requires 5 strikes during the event.')}</p>
      <div className="winter-switch">
        <button aria-pressed={multiplier === 1} onClick={() => setMultiplier(1)}>{text('Суточная', 'Daily')}</button>
        <button aria-pressed={multiplier === 3} onClick={() => setMultiplier(3)}>{text('Финальная', 'Final')}</button>
      </div>
      <div className="winter-table-wrap" tabIndex={0} aria-label={text('Таблица с горизонтальной прокруткой', 'Scrollable reward table')}>
        <table className="winter-table">
          <thead><tr>{[
            text('Место', 'Place'), text('Золото', 'Gold'), text('Самоцветы', 'Gems'), text('Эликсиры', 'Elixirs'),
            text('Камни', 'Stones'), text('Каждый ресурс', 'Each resource'), text('Фрагменты', 'Fragments'),
          ].map(label => <th key={label} scope="col">{label}</th>)}</tr></thead>
          <tbody>{WINTER_DAILY.filter(row => multiplier === 1 || row.place !== '21+').map(({ place, amount, fragments }) =>
            <tr key={place}><th scope="row">{place}</th>{[amount*1000, amount*5, amount, amount, amount, fragments]
              .map((value, index) => <td key={index}>{format.format(value*multiplier)}</td>)}</tr>)}</tbody>
        </table>
      </div>
      <p className="winter-note">{text('Ресурсы', 'Resources')}: {en ? 'iron ore, medicinal herb, timber, magic crystal, hide' :
        RESOURCE_DEFINITIONS.map(item => item.name.toLowerCase()).join(', ')}.</p>
      <p className="winter-note">{text('Редкие ингредиенты: Осколок силы Стража, Эссенция Испытаний и Древний механизм.',
        'Rare ingredients: Guardian Power Shard, Trial Essence and Ancient Mechanism.')}</p>
      <p className="winter-note">{text('Финал: титул за первое место, рамка для топ-3, медаль за 5 ударов. За последний удар — суточная награда за первое место.',
        'Final: title for first place, frame for the top three, medal for five strikes. The final strike earns the daily first-place prize.')}</p>
    </details>
  </section>;
}
