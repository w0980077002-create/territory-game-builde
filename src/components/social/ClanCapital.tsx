import { useState } from 'react';
import { useLanguage } from '@/game/i18n';
import { getBuildingPlan, getUpgradeBlock, type ClanBuilding, type UpgradeBlock } from '@/game/clanCapital';

const icons: Record<string, string> = { hall: '🏰', forge: '⚒️', library: '📚', treasury: '💰', tower: '🗼', heroes: '🗿' };

// Six buildings fill a phone screen, so bring the opened card into view once.
const reveal = (node: HTMLElement | null) => node?.scrollIntoView({ block: 'center' });

const blockText = (block: UpgradeBlock, en: boolean) => {
  if (block.reason === 'clan-level') return en ? `Clan level ${block.need} required.` : `Нужен ${block.need} уровень клана.`;
  if (block.reason === 'hall-level') return en ? `Upgrade the Hall to level ${block.need} first.` : `Сначала улучши Зал до ${block.need} уровня.`;
  const missing = [block.gold > 0 && `${block.gold} ${en ? 'gold' : 'золота'}`, block.points > 0 && `${block.points} ${en ? 'points' : 'очков'}`]
    .filter(Boolean).join(' · ');
  return en ? `The treasury is short of ${missing}.` : `В казне не хватает: ${missing}.`;
};

export function ClanCapital({ buildings, clan, role, busy, onUpgrade, onCollect, theme }: {
  buildings: Record<string, ClanBuilding>; clan: Parameters<typeof getUpgradeBlock>[2]; role: string; busy: boolean;
  onUpgrade: (key: string) => void; onCollect: () => void;
  theme?: {color:string;label:string;motif:string};
}) {
  const { language, t } = useLanguage();
  const en = language === 'en';
  const [selected, setSelected] = useState<string | null>(null);
  const plan = selected && buildings[selected] ? getBuildingPlan(selected, buildings[selected], role) : null;
  const block = selected && plan?.canRequest ? getUpgradeBlock(selected, buildings, clan) : null;
  const pending = Object.values(buildings).filter(b => b.until != null).length;
  const label = (key: string) => t(`clanB_${key}`) || key;
  return (
    <section id="clan-capital" data-testid="clan-capital" style={theme?{borderColor:theme.color,backgroundColor:theme.color+'10'}:undefined} className="rounded-2xl border border-amber-500/30 bg-white/[0.04] p-3">
      <h3 className="text-sm font-bold text-white">{en ? 'Clan capital' : 'Столица клана'}</h3>
      {theme&&<p data-testid="clan-applied-capital" className="mt-1 text-xs font-bold" style={{color:theme.color}}>{theme.motif} {theme.label}</p>}
      <p className="mb-3 text-xs text-gray-300">{en ? 'Buildings under upgrade:' : 'Зданий на улучшении:'} {pending}</p>
      <div className="grid grid-cols-2 gap-2">
        {Object.entries(buildings).map(([key, b]) => {
          const status = getBuildingPlan(key, b, role);
          return (
            <div key={key} className="min-w-0 rounded-xl border border-white/10 bg-black/30 p-2">
              <p className="text-lg" aria-hidden="true">{icons[key] || '🏗️'}</p>
              <p className="break-words text-xs font-bold text-white">{label(key)}</p>
              <p className="text-xs font-bold text-amber-300">{t('clanLvl')} {b.lvl}</p>
              {status.pending ? (
                <div className="mt-1 text-[11px] text-amber-100">
                  <p>{en ? 'Upgrade started' : 'Улучшение запущено'}</p>
                  {status.finishTime !== null ? <p className="break-words">{en ? 'Ends:' : 'Окончание:'} {new Date(status.finishTime).toLocaleString(en ? 'en-GB' : 'ru-RU', { dateStyle: 'short', timeStyle: 'short' })}</p>
                    : <p>{en ? 'Refresh status' : 'Обнови статус'}</p>}
                </div>
              ) : status.maxed ? (
                <p className="mt-1 text-[11px] text-emerald-300">{en ? 'Maximum level' : 'Максимальный уровень'}</p>
              ) : status.canRequest ? (
                <button type="button" disabled={busy || selected !== null} onClick={() => setSelected(key)}
                  className="mt-2 min-h-11 w-full rounded-lg border border-amber-400/40 bg-amber-500/15 px-1 py-1 text-xs font-bold text-amber-100 disabled:opacity-40"
                  aria-label={en ? `Upgrade ${label(key)}` : `Улучшить: ${label(key)}`}>
                  {en ? 'Upgrade' : 'Улучшить'}
                </button>
              ) : null}
            </div>
          );
        })}
      </div>
      {role !== 'leader' && role !== 'deputy' && <p className="mt-2 text-xs text-gray-300">
        {en ? 'Only the leader or deputy can request an upgrade.' : 'Улучшения запускают глава или заместитель.'}
      </p>}
      {selected !== null && plan?.canRequest && (
        <div ref={reveal} role="dialog" aria-label={en ? 'Confirm building upgrade' : 'Подтверждение улучшения'} className="mt-3 rounded-xl border border-amber-400/50 bg-black/30 p-3">
          <p className="text-sm font-bold text-amber-100">{label(selected)} · {t('clanLvl')} {plan.next}</p>
          <p className="mt-1 text-xs text-gray-200">{en ? 'Estimated clan treasury cost:' : 'Расчётная стоимость из казны:'} {plan.gold} {en ? 'gold' : 'золота'} · {plan.points} {en ? 'points' : 'очков'} · {plan.minutes} {en ? 'min' : 'мин'}</p>
          {block && <p role="status" className="mt-1 text-xs font-bold text-amber-300">{blockText(block, en)}</p>}
          <p className="mt-1 text-xs text-gray-300">{en ? 'The server checks eligibility and resources.' : 'Условия и ресурсы проверяет сервер.'}</p>
          <div className="mt-2 flex gap-2">
            <button type="button" disabled={busy} onClick={() => setSelected(null)} className="min-h-11 flex-1 rounded-lg border border-white/20 px-2 text-xs font-bold text-white">{en ? 'Cancel' : 'Отмена'}</button>
            <button type="button" disabled={busy || block !== null} onClick={() => { const key = selected; setSelected(null); onUpgrade(key); }} className="min-h-11 flex-1 rounded-lg bg-amber-500/30 px-2 text-xs font-bold text-amber-100 disabled:opacity-40">{en ? 'Confirm' : 'Подтвердить'}</button>
          </div>
        </div>
      )}
      <button type="button" disabled={busy} onClick={onCollect}
        className="mt-3 min-h-11 w-full rounded-xl border border-emerald-400/40 bg-emerald-500/20 px-2 py-2 text-xs font-bold text-emerald-200 disabled:opacity-40">
        {en ? 'Check completed upgrades' : 'Проверить завершение улучшений'}
      </button>
    </section>
  );
}
