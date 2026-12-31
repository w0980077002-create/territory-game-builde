import { useEffect, useRef, useState, useCallback } from 'react';
import { Snowflake, Shield, Swords, Check, X, Users } from 'lucide-react';
import { useLanguage } from '@/game/i18n';
import { requestPass, type Action, type Snapshot, type Hit } from './status';
import './midnight.css';

const art = import.meta.env.BASE_URL + 'assets/territory/';
const plaque = { '--ice-plaque': 'url(' + art + 'ui/wooden-plaque.webp)' } as React.CSSProperties;
const remaining = (ms: number) => {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(n => String(n).padStart(2,'0')).join(':');
};

function Battle({ hits, frame, en }: { hits: Hit[]; frame: number; en: boolean }) {
  const hp = { hero: 100, enemy: 100 };
  for (const hit of hits.slice(0, frame)) hp[hit.actor === 'hero' ? 'enemy' : 'hero'] -= hit.damage;
  const last = hits[frame - 1];
  return <div className="ice-scene">
    {(['hero','enemy'] as const).map(side => {
      const hero = side === 'hero';
      const pose = !hp[side] ? 'death' : !last ? 'idle' : last.actor === side ? 'attack' : 'hit';
      return <div key={side} className="ice-actor">
        <div><span>{hero ? (en ? 'Guard' : 'Дозорный') : (en ? 'Frost wolf' : 'Ледяной волк')}</span> <b>{hp[side]}</b></div>
        <meter min="0" max="100" value={hp[side]} aria-label={hero ? (en ? 'Guard HP' : 'Здоровье стража') : (en ? 'Wolf HP' : 'Здоровье волка')}/>
        <img src={art + 'characters/' + (hero ? 'heroes/male_viking/' : 'enemies/wolf/') + pose + '.webp'} alt=""/>
        {last && last.actor !== side && <strong key={frame}>−{last.damage}</strong>}
      </div>;
    })}
  </div>;
}

export default function Midnight({ owner }: { owner: string }) {
  const en = useLanguage().language === 'en';
  const [data, setData] = useState<Snapshot | null>(null);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [frame, setFrame] = useState(0);
  const [now, setNow] = useState(0);
  const clock = useRef(0);
  const dialog = useRef<HTMLDialogElement>(null);
  const running = useRef(false);
  const access = useRef<'allowed' | 'off' | 'forbidden'>('allowed');
  const title = en ? 'Midnight 2027' : 'Полночь 2027';
  const load = useCallback(async (action: Action = 'status') => {
    if (running.current || access.current === 'forbidden') return;
    running.current = true;
    setBusy(true);
    let timeout: number | undefined;
    try {
      const result = await Promise.race([requestPass(owner, action), new Promise<never>((_,reject) => {
        timeout = window.setTimeout(() => reject(Error('timeout')), 12000);
      })]);
      access.current = result === 'forbidden' ? 'forbidden' : result ? 'allowed' : 'off';
      const snapshot = result === 'forbidden' ? null : result;
      setError(false);
      clock.current = performance.now();
      setNow(snapshot?.now ?? 0);
      setFrame(0);
      setData(snapshot);
      if (!snapshot) setOpen(false);
    } catch { setError(true); }
    finally { window.clearTimeout(timeout); running.current = false; setBusy(false); }
  }, [owner]);
  useEffect(() => {
    const refresh = () => { if (!document.hidden) void load(); };
    const reconnect = () => { if (access.current !== 'off') refresh(); };
    refresh();
    window.addEventListener('online',reconnect);
    document.addEventListener('visibilitychange',refresh);
    return () => {
      window.removeEventListener('online',reconnect);
      document.removeEventListener('visibilitychange',refresh);
    };
  }, [load]);
  useEffect(() => {
    if (error) {
      const retry = window.setInterval(() => { if (!document.hidden) void load(); }, 60000);
      return () => window.clearInterval(retry);
    }
    if (!data) return;
    const boundary = data.now < data.opens ? data.opens : data.closes;
    if (data.now >= boundary) return;
    const timer = window.setTimeout(() => void load(), Math.min(2147483647, boundary - data.now - (performance.now() - clock.current) + 100));
    const ticker = open ? window.setInterval(() => setNow(data.now + performance.now() - clock.current),1000) : undefined;
    return () => { window.clearTimeout(timer); window.clearInterval(ticker); };
  }, [open, data, error, load]);
  useEffect(() => {
    if (open) dialog.current?.showModal();
    else dialog.current?.close();
  }, [open]);
  const hits = data?.hits;
  const playing = !!hits && frame < hits.length;
  useEffect(() => {
    if (!hits || !playing) return;
    if (!open || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setFrame(hits.length); return;
    }
    const step = window.setTimeout(() => setFrame(n => n + 1), 390);
    return () => window.clearTimeout(step);
  }, [playing, frame, hits, open]);
  if (!data || (!open && !data.active && !data.receipt)) return null;
  const done = !!data.receipt && !playing;
  const closed = now >= data.closes || !data.active;
  const lost = !!hits && !playing && !done;
  return <>
    <button type="button" className="ice-entry" style={plaque} onClick={() => { setOpen(true); void load(); }}>
      <Snowflake size={19}/>{title}{done && <Check size={16}/>}
    </button>
    <dialog ref={dialog} className="ice-dialog" style={plaque} aria-label={title} onCancel={() => setOpen(false)}>
      {open && <>
        <header><span>{title}</span><button type="button" aria-label={en ? 'Close' : 'Закрыть'} onClick={() => setOpen(false)}><X/></button></header>
        <div className="ice-art" style={{backgroundImage: 'url(' + art + 'events/winter-citadel.webp)'}}>
          <div className="ice-flakes"/>
          <h2>{en ? 'Ice Apocalypse' : 'Ледяной апокалипсис'}</h2>
          {done ? <div className="ice-trophy"><Shield/><Snowflake/><b>2027</b></div>
            : <Battle hits={hits ?? []} frame={frame} en={en}/>}
        </div>
        <div className="ice-body">
          <div className="ice-phase"><span>{en ? 'I · The mountain pass' : 'I · Горный перевал'}</span>
            <time>{closed ? (en ? 'Ended' : 'Завершено') : error ? '—' : remaining(data.closes - now)}</time></div>
          <div className="ice-goal"><Shield size={18}/>{en ? 'Hold the pass' : 'Отстоять перевал'}<b>{done ? 1 : 0} / 1</b></div>
          <div role="status" aria-live="polite">
            {error ? <p>{en ? 'No confirmation. Check your result before trying again.' : 'Нет подтверждения. Проверь итог перед новой попыткой.'}</p>
              : busy ? <p>{en ? 'Checking the watch…' : 'Сверяем дозор…'}</p>
              : playing ? <p>{en ? 'The guard holds the line…' : 'Дозорный держит оборону…'}</p>
              : done ? <div className="ice-seal"><Check/>{en ? 'Pass defended! Your shield is on the wall.' : 'Перевал защищён! Твой щит на стене.'}</div>
              : closed ? <p>{en ? 'The watch is over.' : 'Дозор окончен.'}</p>
              : <p>{lost ? (en ? 'The wolf broke through. Block its bite with your shield and try again for free.' : 'Волк прорвался. Прикройся щитом от укуса и попробуй снова бесплатно.')
                : (en ? 'The Ice Colossus sent a wolf to the gate. Its bite hits harder than your axe. Choose how the guard will fight.' : 'Ледяной Колосс послал волка к воротам. Его укус сильнее удара топора. Выбери тактику дозорного.')}</p>}
          </div>
          {error ? <button disabled={busy} onClick={() => void load()}>{en ? 'Check result' : 'Проверить итог'}</button>
            : !playing && !done && !closed ? <div className="ice-options">
              <button disabled={busy} onClick={() => void load('guard')}><Shield size={19}/>{en ? 'Defend the lands' : 'Защитить земли'}</button>
              <button disabled={busy} onClick={() => void load('charge')}><Swords size={18}/>{en ? 'Charge without a shield' : 'В атаку без щита'}</button>
            </div> : <button onClick={() => setOpen(false)}>{en ? 'Back to city' : 'В город'}</button>}
          <footer><Users size={16}/>{en ? 'Defenders' : 'Защитники'} · {error ? '—' : data.defenders}</footer>
          <small>{en ? 'Trial watch · No energy or items spent' : 'Пробный дозор · Без затрат энергии и вещей'}</small>
        </div>
      </>}
    </dialog>
  </>;
}
