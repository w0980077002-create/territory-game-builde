import { memo, useEffect, useRef, useState } from 'react';
import { CalendarDays, Check, Gift, LockKeyhole, Sparkles, X } from 'lucide-react';
import { WINTER_ATTENDANCE, WINTER_DAILY, type WinterLoot, type WinterRaid } from '@/game/winterMarathon';
import { asset, collectiveWinterLoot, isRareWinterLoot, rankedWinterLoot, winterLootDisplay, WINTER_CHESTS } from '@/game/winterMarathonLoot';
import { WinterSwitch } from './WinterRankings';

export type GiftPreview = {
  title: string;
  art: string;
  loot: WinterLoot[];
  state: 'locked' | 'available' | 'claimed' | 'info' | 'opened';
  reason?: string;
  treasury?: boolean;
};

type TrackGift = Omit<GiftPreview, 'state'> & { source: string; label: string };

export function WinterLootGrid({ loot, en, full = false }: { loot: WinterLoot[]; en: boolean; full?: boolean }) {
  const format = new Intl.NumberFormat(en ? 'en' : 'ru');
  return <ul className={'winter-loot'+(full ? ' winter-loot--full' : '')}>
    {loot.map(item => {
      const { icon, name } = winterLootDisplay(item, en);
      return <li key={item.id} data-rare={isRareWinterLoot(item.id)} title={name+' · '+format.format(item.quantity)}>
        <img src={icon} alt="" width="35" height="35" loading="lazy" />
        <strong aria-label={name+' '+format.format(item.quantity)}>{format.format(item.quantity)}</strong>
        {full && <span>{name}</span>}
      </li>;
    })}
  </ul>;
}

export function WinterGiftDialog({ gift, en, busy, close, collect }: {
  gift: GiftPreview; en: boolean; busy: boolean; close: () => void; collect: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  const opened = gift.state==='opened';
  return <dialog className="winter-gift-dialog" ref={dialog} onClose={close}
    onClick={event => { if (event.target===event.currentTarget) close(); }} aria-labelledby="winter-gift-title">
    <div className="winter-gift-dialog__panel" data-open={opened} data-treasury={!!gift.treasury}>
      <button aria-label={en ? 'Close' : 'Закрыть'} className="winter-gift-dialog__close" onClick={close}><X aria-hidden /></button>
      <div className="winter-gift-dialog__art"><i />
        <img className="winter-gift-dialog__sealed" alt="" src={asset(gift.art)} />
        {opened && <img className="winter-gift-dialog__opened" alt="" src={asset('assets/territory/events/winter-chest-open.webp')} />}
      </div>
      <h2 id="winter-gift-title">{gift.title}</h2>
      {gift.reason && <p className="winter-hint">{gift.reason}</p>}
      {gift.loot.length>0 && <WinterLootGrid loot={gift.loot} en={en} full />}
      {gift.state==='available' && <button className="winter-gold-button winter-gift-dialog__collect" onClick={collect} disabled={busy}>
        <Gift aria-hidden />{en ? 'Collect all available gifts' : 'Забрать все доступные подарки'}
      </button>}
    </div>
  </dialog>;
}

function GiftTrack({ gifts, raid, en, show }: { gifts: TrackGift[]; raid: WinterRaid; en: boolean; show: (gift: GiftPreview) => void }) {
  return <div className="winter-track" data-count={gifts.length}>
    {gifts.map(gift => {
      const state = raid.claimedSources?.includes(gift.source) ? 'claimed' :
        raid.pending.includes(gift.source) ? 'available' : 'locked';
      const label = state==='claimed' ? (en ? 'Collected' : 'Получен') :
        state==='available' ? (en ? 'Available' : 'Доступен') : (en ? 'Locked' : 'Закрыт');
      return <button key={gift.source} type="button" data-state={state} data-treasury={!!gift.treasury}
        className="winter-track__chest" aria-label={gift.title+' · '+label}
        onClick={() => show({ ...gift, state, reason: state==='locked' ? gift.reason : label })}>
        <span className="winter-track__well">
          <img src={asset(gift.art)} alt="" width="55" height="45" loading="lazy" />
          <i>{state==='claimed' ? <Check /> : state==='available' ? <Sparkles /> : <LockKeyhole />}</i>
        </span>
        <strong>{gift.label}</strong>
      </button>;
    })}
  </div>;
}

export const WinterGiftTracks = memo(function WinterGiftTracks({ raid, en, done, show }: {
  raid: WinterRaid; en: boolean; done: number; show: (gift: GiftPreview) => void;
}) {
  const percent = new Intl.NumberFormat(en ? 'en' : 'ru',{ maximumFractionDigits:4 }).format(done);
  const collective: TrackGift[] = collectiveWinterLoot.map((loot,i) => {
    const value = (i+1)*10;
    const treasury = value===100;
    return {
      source: 'collective:'+value, label: value+'%', art: WINTER_CHESTS[i], loot, treasury,
      title: treasury ? (en ? 'Great Winter Treasury' : 'Великая зимняя сокровищница') :
        (en ? 'Community chest · ' : 'Коллективный сундук · ')+value+'%',
      reason: raid.milestones.includes(value) ? (en ? 'Eligibility is set when the threshold is reached.' : 'Право на подарок определяется в момент достижения порога.') :
        treasury ? (en ? 'Defeat the Titan and land 25 strikes.' : 'Победа над Титаном и 25 ударов.') :
          (en ? 'Land 5 strikes before the threshold is reached.' : 'Нужно 5 ударов к моменту достижения порога.'),
    };
  });
  const attendance: TrackGift[] = WINTER_ATTENDANCE.map((days,i) => ({
    source: 'attendance:'+days, label: days+' '+(en ? 'd' : 'дн.'),
    title: (en ? ['Small','Grand','Epic','Royal','Legendary'][i]+' chest' : ['Малый','Большой','Эпический','Королевский','Легендарный'][i]+' сундук'),
    reason: en ? 'An active day requires five successful strikes. Gifts settle at the close of the day.' :
      'Активный день — пять успешных ударов. Сундук начисляется при закрытии дня.',
    art: WINTER_CHESTS[[0,2,4,7,9][i]], loot: rankedWinterLoot(days*10,0),
  }));
  return <>
    <section className="winter-panel">
      <h2><Gift aria-hidden />{en ? 'Community gifts' : 'Коллективные подарки'}<small>{percent}%</small></h2>
      <progress className="winter-track-progress" max={100} value={done} aria-label={en ? 'Community progress' : 'Общий прогресс'} />
      <GiftTrack gifts={collective} raid={raid} en={en} show={show} />
    </section>
    <section className="winter-panel">
      <h2><CalendarDays aria-hidden />{en ? 'Attendance' : 'Постоянство'}<small>{raid.activeDays}/14</small></h2>
      <progress className="winter-track-progress" max={14} value={raid.activeDays} aria-label={en ? 'Active days' : 'Активные дни'} />
      <GiftTrack gifts={attendance} raid={raid} en={en} show={show} />
    </section>
  </>;
});

export const WinterPrizeCards = memo(function WinterPrizeCards({ en, show }: {
  en: boolean; show: (gift: GiftPreview) => void;
}) {
  const [tab,setTab] = useState<0 | 1>(0);
  const multiplier = tab===1 ? 3 : 1;
  return <section className="winter-panel winter-prizes">
    <h2><Gift aria-hidden />{en ? 'Ranking prizes' : 'Призы рейтинга'}</h2>
    <WinterSwitch labels={en ? ['Daily','Final'] : ['Суточные','Финальные']} value={tab} onSelect={setTab} />
    <div className="winter-prizes__grid">
      {WINTER_DAILY.filter(row => !tab || row.place!=='21+').map(({ place, amount, fragments },i) => {
        const title = place==='21+' ? (en ? 'Active participants' : 'Активные участники') : (en ? 'Place ' : 'Место ')+place;
        const loot = rankedWinterLoot(amount*multiplier,fragments*multiplier);
        return <article key={place} data-rank={i+1} className="winter-prize">
          <h3><button onClick={() => show({ title, loot, art: WINTER_CHESTS[Math.max(0, 9-i)], state: 'info' })}>
            <img src={asset(WINTER_CHESTS[Math.max(0, 9-i)])} alt="" width="29" height="24" loading="lazy" />{title}
          </button></h3>
          <WinterLootGrid loot={loot} en={en} />
        </article>;
      })}
    </div>
    <p className="winter-hint">{tab===1 ? (en
      ? 'First place earns a title. Top 3 earn a frame. Five strikes earn a medal. The final strike awards a first-place daily chest.'
      : 'Первое место — титул. ТОП-3 — рамка. Пять ударов за марафон — медаль. Последний удар — суточный сундук первого места.')
      : (en ? 'Five successful strikes qualify for daily rewards.' : 'Для суточных наград нужно пять успешных ударов.')}</p>
  </section>;
});
