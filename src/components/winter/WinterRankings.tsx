import { memo, useState } from 'react';
import { Crown, Medal, Trophy } from 'lucide-react';
import { getAppearanceIcon } from '@/game/appearance';
import type { WinterRaid, WinterStanding } from '@/game/winterMarathon';

function RankPortrait({ row }: { row: WinterStanding }) {
  const [failed, setFailed] = useState(false);
  const photo = row.photo && !failed && /^https:\/\//i.test(row.photo);
  return <img className={photo ? 'winter-portrait' : 'winter-portrait winter-portrait--hero'}
    src={photo ? row.photo! : getAppearanceIcon(row.appearance)} onError={() => setFailed(true)}
    alt="" width="64" height="64" loading="lazy" referrerPolicy="no-referrer" />;
}

export function WinterSwitch({ labels, value, onSelect }: {
  labels: [string, string]; value: 0 | 1; onSelect: (value: 0 | 1) => void;
}) {
  return <div className="winter-switch">
    <button type="button" aria-pressed={value===0} onClick={() => onSelect(0)}>{labels[0]}</button>
    <button type="button" aria-pressed={value===1} onClick={() => onSelect(1)}>{labels[1]}</button>
  </div>;
}

export const WinterRankings = memo(function WinterRankings({ raid, en }: { raid: WinterRaid; en: boolean }) {
  const [tab, setTab] = useState<0 | 1>(0);
  const board = tab===0 ? raid.visualDaily : raid.visualOverall;
  const rows: WinterStanding[] = board?.top ?? (tab===0 ? raid.dailyTop : raid.overallTop);
  const testers = tab===0 ? raid.automatedDaily : raid.automatedOverall;
  const format = new Intl.NumberFormat(en ? 'en' : 'ru');
  const rowView = (row: WinterStanding) => <li key={row.rank} data-mine={!!row.mine}>
    <strong className="winter-ladder__place">{row.rank}</strong>
    <RankPortrait row={row} />
    <span className="winter-ladder__name" title={row.name}>{row.name}
      {row.mine && <small>{en ? 'You' : 'Вы'}</small>}
    </span>
    <strong className="winter-ladder__damage">{format.format(row.damage)}</strong>
  </li>;

  return <section className="winter-panel winter-rankings">
    <h2><Trophy aria-hidden />{en ? 'Leaderboard' : 'Рейтинг'}</h2>
    <WinterSwitch labels={en ? ['Daily Top 20','Overall Top 20'] : ['Суточный ТОП-20','Общий ТОП-20']}
      value={tab} onSelect={setTab} />
    {rows.length ? <>
      <div className="winter-podium">
        {[2,1,3].map(rank => {
          const row = rows.find(entry => entry.rank===rank);
          if (!row) return <div className="winter-podium__vacant" key={rank} aria-hidden="true" />;
          return <article key={rank} className="winter-podium__slot" data-rank={rank} data-mine={!!row.mine}>
            <div className="winter-podium__crown">{rank===1 ? <Crown aria-hidden /> : <Medal aria-hidden />}</div>
            <div className="winter-podium__portrait"><RankPortrait row={row} /></div>
            <div className="winter-podium__plinth">
              <span className="winter-podium__rank">{rank}</span>
              <b title={row.name}>{row.name}</b>
              <strong>{format.format(row.damage)}</strong>
              {row.mine && <small>{en ? 'You' : 'Вы'}</small>}
            </div>
          </article>;
        })}
      </div>
      {(rows.length>3 || (board?.mine && board.mine.rank>20)) && <ol className="winter-ladder" start={4}>
        {rows.slice(3).map(rowView)}
        {board?.mine && board.mine.rank>20 && rowView(board.mine)}
      </ol>}
    </> : <p className="winter-hint">{en ? 'The first strike opens the leaderboard.' : 'Первый удар откроет рейтинг.'}</p>}
    {!!testers?.length && <div className="winter-testers">
      <h3>{en ? 'Automated testers · outside the standings' : 'Автоматизированные тестеры · вне зачёта'}</h3>
      <ul className="winter-ladder">{testers.map(tester => <li key={tester.slot}>
        <span aria-hidden="true">◇</span>
        <span className="winter-ladder__name">{tester.name}</span>
        <strong className="winter-ladder__damage">{format.format(tester.damage)}</strong>
      </li>)}</ul>
    </div>}
    {board?.mine && board.mine.eligible===false && <p className="winter-hint">{tab===0
      ? (en ? 'Daily rewards unlock after 5 strikes today.' : 'Для суточной награды нужно 5 ударов за день.')
      : (en ? 'Final rewards unlock after 5 strikes in the marathon.' : 'Для финальной награды нужно 5 ударов за марафон.')}</p>}
  </section>;
});
