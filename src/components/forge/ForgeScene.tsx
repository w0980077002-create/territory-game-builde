import { useEffect, useRef, type CSSProperties } from 'react';
import { ArrowRight } from 'lucide-react';
import { IosGamePortal } from '../ui/Modal';
import { ItemArt } from '../ui/ItemArt';
import { localizeText, useLanguage } from '@/game/i18n';
import { PROFESSION_ART } from '@/game/art';
import { rarityColor } from '@/game/ui';
import type { Equipment, InventoryItem } from '@/game/types';
import './forgeScene.css';

/** What the forge has already confirmed. The scene never decides, rolls or predicts anything. */
export interface ForgeResult { item: InventoryItem; before: Equipment; after: Equipment; upgraded: boolean; cost: { gold: number; materials: number } }

const art = `${import.meta.env.BASE_URL}assets/territory/forge/`;
const masterPortrait = PROFESSION_ART.smith;
const picture = (name: string, className: string) => <img className={className} src={`${art}${name}.webp`} alt="" draggable={false} decoding="async" />;

const sparks = (count: number) => Array.from({ length: count }, (_, i) => {
  // Fixed fan of directions: no randomness, so a re-render never makes the sparks jump.
  const angle = 190 + 160 * ((i * 7) % count) / Math.max(1, count - 1);
  return <i key={i} style={{ '--angle': `${angle}deg`, '--reach': `${44 + (i * 23) % 62}px`, '--delay': `${(i % 4) * .02}s` } as CSSProperties} />;
});

/** Rendered smithy, its firelight, the simulated fire and the master smith, all inside one frame. */
export function ForgeHearth({ title }: { title: string }) {
  // The first strike must not wait for its anvil and hammer.
  useEffect(() => { for (const name of ['anvil', 'hammer']) new Image().src = `${art}${name}.webp`; }, []);
  return <div className="forge-hearth" data-testid="forge-hearth">
    <div className="forge-hearth__fx" aria-hidden="true">
      {picture('smithy-dim', 'forge-hearth__room')}
      {picture('smithy-lit', 'forge-hearth__room forge-hearth__light')}
      <span className="forge-hearth__fire"><span>{picture('fire', '')}</span></span>
      {Array.from({ length: 12 }, (_, i) => <b key={i} className="forge-hearth__ember" style={{ '--x': `${31 + (i * 17) % 19}%`, '--drift': `${((i * 13) % 46) - 16}px`, '--delay': `${-(i * .61)}s`, '--life': `${2.6 + (i % 4) * .7}s` } as CSSProperties} />)}
      <span className="forge-hearth__smith">
        <img src={masterPortrait} alt="" draggable={false} decoding="async" />
        <img className="forge-hearth__light" src={masterPortrait} alt="" draggable={false} decoding="async" />
      </span>
    </div>
    <h2 className="sr-only">{title}</h2>
  </div>;
}

/** Covers the item sheet while an attempt is being confirmed; it says nothing about the outcome. */
export function ForgeStrike({ item, label }: { item: InventoryItem; label: string }) {
  return <div className="forge-strike" data-testid="forge-strike" role="status">
    <div className="forge-strike__stage" aria-hidden="true">
      {picture('smithy-lit', 'forge-stage__room')}
      <div className="forge-strike__item"><ItemArt item={item} size={84} /></div>
      {picture('anvil', 'forge-anvil')}
      {picture('hammer', 'forge-strike__hammer')}
      <span className="forge-strike__flash" />
      <span className="forge-strike__sparks">{sparks(10)}</span>
    </div>
    <p>{label}</p>
  </div>;
}

/** Shown strictly after the server confirmed the attempt. */
export function ForgeResultDialog({ result, onAgain, onClose }: { result: ForgeResult; onAgain?: () => void; onClose: () => void }) {
  const { t, language } = useLanguage();
  const en = language === 'en', { item, before, after, upgraded, cost } = result;
  const panel = useRef<HTMLDivElement>(null), done = useRef<HTMLButtonElement>(null);
  useEffect(() => { done.current?.focus({ preventScroll: true }); }, []);
  const stats = ([['attack', t('attack')], ['defense', t('defense')], ['hp', t('health')], ['critChance', t('critChance')]] as const)
    .filter(([key]) => (before[key] ?? 0) !== (after[key] ?? 0));
  const number = (n: number) => n.toLocaleString(en ? 'en-US' : 'ru-RU');
  return <IosGamePortal>
    <div className="forge-upgrade-overlay fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm" onClick={onClose}>
      <div ref={panel} className={`forge-result ${upgraded ? 'is-success' : 'is-failed'}`} data-testid="forge-result" role="dialog" aria-modal="true" aria-labelledby="forge-result-title"
        onClick={event => event.stopPropagation()}
        onKeyDown={event => {
          if (event.key === 'Escape') { event.stopPropagation(); onClose(); return; }
          if (event.key !== 'Tab' || !panel.current) return;
          const buttons = Array.from(panel.current.querySelectorAll('button')), first = buttons[0], last = buttons[buttons.length - 1];
          if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
          else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
        }}>
        <div className="forge-result__stage" aria-hidden="true">
          {picture(upgraded ? 'smithy-lit' : 'smithy-dim', 'forge-stage__room')}
          <span className="forge-result__rays" />
          <div className="forge-result__item"><ItemArt item={{ ...item, equipment: after }} size={104} /></div>
          {upgraded ? <span className="forge-strike__sparks">{sparks(16)}</span> : <><span className="forge-smoke" /><span className="forge-smoke" /></>}
        </div>
        <h2 id="forge-result-title">{upgraded ? (en ? 'Forged!' : 'Улучшено!') : (en ? 'The metal did not yield' : 'Металл не поддался')}</h2>
        <p className="forge-result__name" style={{ color: rarityColor(item.rarity) }}>{localizeText(item.name, language)}</p>
        {upgraded
          ? <><p className="forge-result__level">{t('level')} {before.level}<ArrowRight aria-hidden="true" /><b>{after.level}</b></p>
            {stats.length > 0 && <dl>{stats.map(([key, label]) => <div key={key}><dt>{label}</dt><dd>{number(before[key] ?? 0)} → <b>{number(after[key] ?? 0)}{key === 'critChance' ? '%' : ''}</b></dd></div>)}</dl>}</>
          : <p className="forge-result__note">{en ? `The item is intact, level ${after.level} is kept.` : `Вещь цела, уровень ${after.level} сохранён.`}</p>}
        <p className="forge-result__cost">{en ? 'Spent' : 'Потрачено'}: 🪙 {number(cost.gold)} · 🔩 {number(cost.materials)}</p>
        <div className="forge-result__actions">
          {onAgain && <button type="button" onClick={onAgain}>{en ? 'To this item' : 'К этой вещи'}</button>}
          <button ref={done} type="button" className="is-primary" onClick={onClose}>{en ? 'Done' : 'Готово'}</button>
        </div>
      </div>
    </div>
  </IosGamePortal>;
}
