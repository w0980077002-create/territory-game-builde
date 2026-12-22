import { useLanguage } from '@/game/i18n';
import { getClanDailyProgress, getClanNextStep, type ClanProgress } from '@/game/clanDaily';
import { Gift, ScrollText, Send, Swords } from 'lucide-react';


export function ClanNextStep({ state, onJump }: { state: ClanProgress; onJump: (target: ReturnType<typeof getClanNextStep>['target']) => void }) {
  const { language } = useLanguage();
  const en = language === 'en';
  const step = getClanNextStep(state);
  const progress = getClanDailyProgress(state);
  const Icon = step.icon === 'gift' ? Gift : step.icon === 'quest' ? ScrollText : step.icon === 'boss' ? Swords : Send;
  return (
    <section data-testid="clan-next-step" className="rounded-2xl border-2 border-amber-400/60 bg-gradient-to-br from-[#704326] via-[#4b2c19] to-[#25180e] p-3 shadow-[inset_0_1px_0_#ffe4a955,0_4px_12px_#10080366]">
      <div className="flex min-w-0 items-center gap-2.5">
        <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-amber-300/60 bg-amber-950/50"><Icon className="h-6 w-6 text-amber-200" /></div>
        <div className="min-w-0 flex-1">
          <p className="text-[11px] font-bold uppercase tracking-wide text-amber-200/85">{en ? 'Next clan action' : 'Следующее дело клана'}</p>
          <p className="text-sm font-black leading-snug text-white">{en ? step.en : step.ru}</p>
        </div>
      </div>
      <dl className="mt-3 space-y-1 rounded-xl bg-black/25 p-2 text-xs text-amber-100" data-testid="clan-daily-progress">
        <div className="flex flex-wrap justify-between gap-x-2">
          <dt>{en ? 'Quest rewards claimed' : 'Награды заданий получены'}</dt>
          <dd className="font-bold tabular-nums">{progress.claimed}/{progress.total}</dd>
        </div>
        {progress.ready > 0 && <div className="flex flex-wrap justify-between gap-x-2">
          <dt>{en ? 'Rewards ready' : 'Награды готовы'}</dt>
          <dd className="font-bold text-green-300">{progress.ready}</dd>
        </div>}
        {progress.bossAttacks !== null && <div className="flex flex-wrap justify-between gap-x-2">
          <dt>{en ? 'Boss attacks left' : 'Атак на босса осталось'}</dt>
          <dd className="font-bold tabular-nums">{progress.bossAttacks}</dd>
        </div>}
        {progress.warStrikes !== null && <div className="flex flex-wrap justify-between gap-x-2">
          <dt>{en ? 'War strikes left' : 'Ударов в войне осталось'}</dt>
          <dd className="font-bold tabular-nums">{progress.warStrikes}/5</dd>
        </div>}
      </dl>
      <button type="button" onClick={() => onJump(step.target)}
        className="mt-2.5 flex min-h-11 w-full items-center justify-center rounded-xl border border-yellow-100/75 bg-gradient-to-b from-yellow-300 to-amber-600 px-3 py-2 text-sm font-black text-[#40220c] active:scale-[0.99]">
        {en ? step.actionEn : step.actionRu}
      </button>
    </section>
  );
}
