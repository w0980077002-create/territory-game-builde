import { useCallback, useEffect, useRef, useState } from 'react';
import { CalendarClock, CircleHelp, Gift, Hourglass, Swords } from 'lucide-react';
import { useLanguage } from '@/game/i18n';
import { claimWinterRaid, getWinterRaid, hitWinterRaid, keepWinterStrike, readWinterStrike, WINTER_BOSS_NAME, type WinterRaid } from '@/game/winterMarathon';
import { asset, WINTER_CHESTS } from '@/game/winterMarathonLoot';
import { WinterTitanScene, type WinterImpact } from './winter/WinterTitanScene';
import { WinterRankings } from './winter/WinterRankings';
import { WinterGiftDialog, WinterGiftTracks, WinterPrizeCards, type GiftPreview } from './winter/WinterGifts';
import './winterMarathon.css';
import './winter/winterTitan.css';

function timeLeft(at: string | null, now: number) {
  return at ? Math.max(0, Math.ceil((Date.parse(at)-now)/1000)) : 0;
}

function compactClock(seconds: number) {
  const hours = Math.floor(seconds/3600);
  return [
    ...(hours ? [String(hours)] : []),
    String(Math.floor(seconds/60)%60).padStart(2,'0'),
    String(seconds%60).padStart(2,'0'),
  ].join(':');
}

function eventClock(seconds: number, en: boolean) {
  const days = Math.floor(seconds/86400);
  const hours = Math.floor(seconds/3600)%24;
  const minutes = Math.floor(seconds/60)%60;
  return en ? `${days} d ${hours} h ${minutes} min` : `${days} д. ${hours} ч. ${minutes} мин.`;
}

function strikeUnit(value: number, en: boolean) {
  if (en) return value===1 ? 'strike' : 'strikes';
  const last = value%10;
  const tens = value%100;
  return tens>=11 && tens<=14 ? 'ударов' : last===1 ? 'удар' : last>=2 && last<=4 ? 'удара' : 'ударов';
}

function WinterBattleControls({ raid, en, busy, strikePending, clock, strike, collect }: {
  raid: WinterRaid; en: boolean; busy: boolean; strikePending: boolean; clock: number; strike: () => void; collect: () => void;
}) {
  const active = raid.active && timeLeft(raid.endsAt,clock)>0;
  const next = timeLeft(raid.nextHitAt,clock);
  const resetTimes = raid.hitResets.map(Date.parse).filter(reset => reset>clock);
  const available = Math.max(0, 5-resetTimes.length);
  const refill = resetTimes.length ? compactClock(Math.ceil((Math.min(...resetTimes)-clock)/1000)) : null;
  const localClose = new Intl.DateTimeFormat(en ? 'en' : 'ru', {
    hour: '2-digit', minute: '2-digit', timeZoneName: 'short',
  }).format(new Date(raid.nextDayAt));
  const format = new Intl.NumberFormat(en ? 'en' : 'ru');
  return <div className="winter-battle-console">
    <div className="winter-combat-readout">
      <dl>
        <div><dt>{en ? 'Daily damage' : 'Урон за сутки'}</dt><dd>{format.format(raid.dayDamage)}</dd>
          <small>{raid.dayHits} {strikeUnit(raid.dayHits,en)}</small></div>
        <div><dt>{en ? 'Event damage' : 'Урон за марафон'}</dt><dd>{format.format(raid.totalDamage)}</dd>
          <small>{raid.totalHits} {strikeUnit(raid.totalHits,en)}</small></div>
        <div><dt>{en ? 'Strikes left' : 'Доступно ударов'}</dt><dd>{available}<em>/5</em></dd>
          <small>{refill ? (en ? 'Next slot · ' : 'Пополнение · ')+refill : en ? 'All slots ready' : 'Полный запас'}</small></div>
      </dl>
    </div>
    {active && <>
      <button className="winter-gold-button winter-action" disabled={busy || strikePending || next>0 || available===0} onClick={strike}>
        <Swords aria-hidden />{en ? 'Strike the Titan' : 'Ударить титана'}
      </button>
      <div className="winter-combat-clocks">
        <span><Hourglass aria-hidden />{available===0 ? (en ? 'Hourly limit' : 'Лимит за час') : (en ? 'Next strike' : 'Следующий удар')} <b>{next ? compactClock(next) : en ? 'Ready' : 'Готов'}</b></span>
        <span><CalendarClock aria-hidden />{en ? 'Daily reset' : 'Смена суток'} <b>{compactClock(timeLeft(raid.nextDayAt,clock))}</b></span>
      </div>
      <p className="winter-hint">{en ? `Daily gifts: 5 strikes and day close (${localClose} your time).` :
        `Суточные подарки: 5 ударов и закрытие суток (${localClose} по вашему времени).`}</p>
    </>}
    {raid.pending.length>0 && <button className="winter-claim" disabled={busy} onClick={collect}>
      <Gift aria-hidden />{en ? 'Collect gifts' : 'Забрать подарки'} <b>{raid.pending.length}</b>
    </button>}
  </div>;
}

export function WinterMarathonScreen({ playerId }: { playerId: string }) {
  const { language } = useLanguage();
  const en = language==='en';
  const format = new Intl.NumberFormat(en ? 'en' : 'ru');
  const [snapshot,setSnapshot] = useState<{ raid: WinterRaid | null; receivedAt: number; serverAt: number }>();
  const [clock,setClock] = useState(() => performance.now());
  const [suspended,setSuspended] = useState(() => document.visibilityState==='hidden');
  const [readyArt,setReadyArt] = useState(false);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const [readError,setReadError] = useState(false);
  const [impact,setImpact] = useState<WinterImpact | null>(null);
  const [gift,setGift] = useState<GiftPreview | null>(null);
  const [showRules,setShowRules] = useState(false);
  const working = useRef(false);
  const request = useRef(0);
  const serverClock = useRef<{ receivedAt: number; serverAt: number }>();
  const [unconfirmedHit,setUnconfirmedHit] = useState(() => readWinterStrike(playerId));

  const refresh = useCallback(async () => {
    const sequence = ++request.current;
    try {
      const raid = await getWinterRaid(true);
      if (sequence!==request.current) return null;
      const receivedAt = performance.now();
      const previous = serverClock.current;
      const serverAt = raid ? Math.max(Date.parse(raid.serverNow),
        previous ? previous.serverAt+Math.max(0,receivedAt-previous.receivedAt) : 0) : 0;
      serverClock.current = raid ? { receivedAt, serverAt } : undefined;
      setSnapshot({ raid, receivedAt, serverAt });
      setClock(receivedAt);
      setReadError(false);
      return raid;
    } catch {
      if (sequence===request.current) setReadError(true);
      return null;
    }
  }, []);

  const invalidate = useCallback(() => { request.current++; }, []);
  const closeGift = useCallback(() => setGift(null), []);
  useEffect(() => {
    let mounted = true;
    void Promise.all(['winter-citadel','winter-titan-body','winter-titan-head','winter-titan-axe'].map(name => {
      const art = new Image();
      art.src = asset('assets/territory/events/'+name+'.webp');
      return art.decode();
    })).then(() => { if (mounted) setReadyArt(true); }).catch(() => {});
    return () => { mounted = false; };
  }, []);

  useEffect(() => {
    void refresh();
    const resume = () => {
      const hidden = document.visibilityState==='hidden';
      setSuspended(hidden);
      if (!hidden && !working.current) {
        setClock(performance.now());
        setUnconfirmedHit(previous => readWinterStrike(playerId) ?? previous);
        void refresh();
      }
    };
    const tick = window.setInterval(() => { if (document.visibilityState!=='hidden') setClock(performance.now()); },1000);
    const poll = window.setInterval(() => { if (!working.current && document.visibilityState!=='hidden') void refresh(); },15000);
    document.addEventListener('visibilitychange',resume);
    window.addEventListener('online',resume);
    window.addEventListener('pageshow',resume);
    return () => {
      invalidate();
      window.clearInterval(tick);
      window.clearInterval(poll);
      document.removeEventListener('visibilitychange',resume);
      window.removeEventListener('online',resume);
      window.removeEventListener('pageshow',resume);
    };
  }, [invalidate,playerId,refresh]);

  const run = async (action: 'hit' | 'claim') => {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError('');
    invalidate();
    let strikeId: string | null = null;
    try {
      if (action==='hit') {
        strikeId = unconfirmedHit ?? readWinterStrike(playerId) ?? crypto.randomUUID();
        keepWinterStrike(playerId,strikeId,true);
        const damage = await hitWinterRaid(playerId,strikeId);
        keepWinterStrike(playerId,strikeId,false);
        setUnconfirmedHit(null);
        setImpact(previous => ({ id: (previous?.id ?? 0)+1, damage }));
        await refresh();
      } else {
        const receipt = await claimWinterRaid(playerId);
        const latest = await refresh();
        if (receipt.count>0) {
          const treasury = !!(latest?.claimedSources?.includes('collective:100') &&
            !snapshot?.raid?.claimedSources?.includes('collective:100')) ||
            !!snapshot?.raid?.pending.includes('collective:100');
          setGift({ state:'opened', art:WINTER_CHESTS[treasury ? 9 : 7], treasury, loot:receipt.loot,
            title: treasury ? (en ? 'Great Winter Treasury' : 'Великая зимняя сокровищница') :
              (en ? 'Gifts received' : 'Подарки получены') });
        } else {
          setGift(null);
          setError(en ? 'Gifts already collected' : 'Подарки уже получены');
        }
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : '';
      const unknownStrike = strikeId && /hit_unconfirmed|auth_required/.test(reason);
      if (strikeId) {
        if (!unknownStrike) keepWinterStrike(playerId,strikeId,false);
        setUnconfirmedHit(unknownStrike ? strikeId : null);
      }
      setError(unknownStrike ? (en ? 'Strike response lost. Confirm the same strike when online.' :
        'Ответ на удар потерян. Подтвердите тот же удар после восстановления связи.') :
        /reload_required|claim_unconfirmed/.test(reason) ? (en ? 'Reopen the game to sync your inventory, then collect gifts.' :
          'Откройте игру заново, чтобы синхронизировать инвентарь, затем заберите подарки.') :
        /hourly_limit|cooldown/.test(reason) ? (en ? 'Wait until the next strike.' : 'Дождитесь следующего удара.') :
        /closed/.test(reason) ? (en ? 'The marathon has ended.' : 'Марафон завершён.') :
          (en ? 'Could not confirm. Refresh and try again.' : 'Не удалось подтвердить действие. Обновите данные.'));
      await refresh();
    } finally {
      working.current = false;
      setBusy(false);
    }
  };

  if (!snapshot?.raid) return <section className="winter-screen"><div className="winter-panel winter-load">
    <p role="status">{readError ? (en ? 'Could not load the marathon.' : 'Не удалось загрузить марафон.') :
      snapshot ? (en ? 'The marathon is unavailable.' : 'Марафон пока недоступен.') : (en ? 'Loading…' : 'Загрузка…')}</p>
    {(readError || snapshot) && <button className="winter-claim" onClick={refresh}>{en ? 'Refresh' : 'Обновить'}</button>}
  </div></section>;

  const { raid, receivedAt, serverAt } = snapshot;
  const now = serverAt+Math.max(0,clock-receivedAt);
  const percent = 100*(raid.maxHp-raid.hp)/raid.maxHp;
  const health = 100*raid.hp/raid.maxHp;
  const precise = new Intl.NumberFormat(en ? 'en' : 'ru',{ maximumFractionDigits:4 });
  const endSeconds = timeLeft(raid.endsAt,now);

  return <section className="winter-screen" data-testid="winter-marathon" data-suspended={suspended}>
    <section className="winter-hero">
      <WinterTitanScene hp={raid.hp} maxHp={raid.maxHp} impact={impact} suspended={suspended || !!gift} readyArt={readyArt} en={en} />
      <div className="winter-hero__crest">
        <span>{en ? 'Great Winter Marathon' : 'Великий зимний марафон'}</span>
        <strong>TERRITORY</strong>
      </div>
      <button className="winter-help" onClick={() => setShowRules(value => !value)} aria-expanded={showRules}
        aria-label={en ? 'Raid rules' : 'Правила рейда'}><CircleHelp aria-hidden /></button>
      {showRules && <p className="winter-rules">{en ? 'Up to five strikes in any 60 minutes, at least 60 seconds apart. Each slot returns one hour after its strike. A new game day begins when the Daily reset timer reaches zero.' :
        'До пяти ударов за любые 60 минут, с интервалом от 60 секунд. Каждый удар восстанавливается через час после использования. Новые игровые сутки начинаются, когда таймер «Смена суток» доходит до нуля.'}</p>}
      <div className="winter-hero__title">
        <h1>{en ? 'Frost Titan — Lord of Winter' : WINTER_BOSS_NAME}</h1>
        <div className="winter-countdown"><Hourglass aria-hidden /><span>{raid.hp===0 ? (en ? 'Titan defeated' : 'Титан повержен') :
          !raid.active || endSeconds===0 ? (en ? 'Marathon ended' : 'Марафон завершён') : eventClock(endSeconds,en)}</span></div>
      </div>
    </section>
    <div className="winter-health-hud">
      <div className="winter-health-label"><strong>{format.format(raid.hp)} / {format.format(raid.maxHp)} HP</strong>
        <span>{precise.format(percent)}% {en ? 'dealt' : 'снято'}</span></div>
      <div className="winter-health" role="progressbar" aria-label={en ? 'Boss health' : 'Здоровье босса'}
        aria-valuenow={Math.round(health*10000)/10000}>
        <span style={{ width:health+'%' }} />
      </div>
    </div>
    <WinterBattleControls raid={raid} en={en} busy={busy || readError} strikePending={!!unconfirmedHit} clock={now} strike={() => void run('hit')} collect={() => void run('claim')} />
    <span className="sr-only" role="status">{impact ? (en ? 'Damage ' : 'Урон ')+format.format(impact.damage) : ''}</span>
    {error && <p className="winter-hint winter-action-error" role="status">{error}</p>}
    {unconfirmedHit && <button className="winter-claim" disabled={busy} onClick={() => void run('hit')}>
      {en ? 'Confirm strike' : 'Подтвердить удар'}
    </button>}
    {readError && <button className="winter-claim" onClick={refresh}>{en ? 'Refresh raid data' : 'Обновить данные'}</button>}
    <WinterRankings raid={raid} en={en} />
    <WinterGiftTracks raid={raid} en={en} done={percent} show={setGift} />
    <WinterPrizeCards en={en} show={setGift} />
    {gift && <WinterGiftDialog gift={gift} en={en} busy={busy} close={closeGift} collect={() => void run('claim')} />}
  </section>;
}
