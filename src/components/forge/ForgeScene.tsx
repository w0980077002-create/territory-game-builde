import { useEffect, useRef, type CSSProperties } from 'react';
import { ArrowRight, Hammer } from 'lucide-react';
import { IosGamePortal } from '../ui/Modal';
import { ItemArt } from '../ui/ItemArt';
import { localizeText, useLanguage } from '@/game/i18n';
import { rarityColor } from '@/game/ui';
import type { Equipment, InventoryItem } from '@/game/types';
import './forgeScene.css';

/** What the forge has already confirmed. The scene never decides, rolls or predicts anything. */
export interface ForgeResult { item: InventoryItem; before: Equipment; after: Equipment; upgraded: boolean; cost: { gold: number; materials: number } }

const sparks = (count: number) => Array.from({ length: count }, (_, i) => {
  // Fixed fan of directions: no randomness, so a re-render never makes the sparks jump.
  const angle = Math.PI * (1.08 + .84 * ((i * 7) % count) / Math.max(1, count - 1)), reach = 38 + (i * 23) % 46;
  return <i key={i} style={{ '--dx': `${Math.round(Math.cos(angle) * reach)}px`, '--dy': `${Math.round(Math.sin(angle) * reach)}px`, '--delay': `${(i % 4) * .02}s` } as CSSProperties} />;
});

function Anvil() {
  return <svg className="forge-anvil" viewBox="0 0 140 56" aria-hidden="true">
    <defs><linearGradient id="forge-steel" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#c9c3b8" /><stop offset=".14" stopColor="#6f6b67" /><stop offset="1" stopColor="#262325" /></linearGradient></defs>
    <path d="M4 8h22l6-4h92l12 4v9c-18 1-30 6-36 15l10 10 8 2v10H28V44l8-2 10-10C40 22 24 18 4 14z" fill="url(#forge-steel)" stroke="#120d0b" strokeWidth="2" strokeLinejoin="round" />
    <path d="M32 5.5h91" stroke="#fff0d0" strokeOpacity=".55" strokeWidth="1.6" />
  </svg>;
}

/** Layered hearth: masonry, coals, flame tongues, embers and smoke, all inside its own frame. */
export function ForgeHearth({ title }: { title: string }) {
  return <div className="forge-hearth" data-testid="forge-hearth">
    <div className="forge-hearth__fx" aria-hidden="true">
      <span className="forge-hearth__glow" />
      <span className="forge-hearth__smoke" /><span className="forge-hearth__smoke" />
      <span className="forge-hearth__mouth">
        <span className="forge-hearth__flame" /><span className="forge-hearth__flame" /><span className="forge-hearth__flame" />
        <span className="forge-hearth__coals" />
      </span>
      {Array.from({ length: 9 }, (_, i) => <b key={i} className="forge-hearth__ember" style={{ '--x': `${31 + (i * 17) % 40}%`, '--drift': `${((i * 13) % 34) - 17}px`, '--delay': `${-(i * .61)}s`, '--life': `${2.9 + (i % 3) * .8}s` } as CSSProperties} />)}
      <Anvil />
    </div>
    <h2><Hammer aria-hidden="true" />{title}</h2>
  </div>;
}

/** Covers the item sheet while an attempt is being confirmed; it says nothing about the outcome. */
export function ForgeStrike({ item, label }: { item: InventoryItem; label: string }) {
  return <div className="forge-strike" data-testid="forge-strike" role="status">
    <div className="forge-strike__stage" aria-hidden="true">
      <span className="forge-strike__heat" />
      <div className="forge-strike__item"><ItemArt item={item} size={84} /></div>
      <Anvil />
      <svg className="forge-strike__hammer" viewBox="0 0 90 60"><path d="M34 26 86 20v8L35 36z" fill="#8a5528" stroke="#24130a" strokeWidth="2" /><path d="M8 12h28l4 5v26l-4 5H8l-4-5V17z" fill="#77716c" stroke="#171311" strokeWidth="2.4" /><path d="M9 15h26" stroke="#e9dfcd" strokeWidth="2.4" /></svg>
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
          <span className="forge-result__rays" />
          <div className="forge-result__item"><ItemArt item={{ ...item, equipment: after }} size={104} /></div>
          {upgraded ? <span className="forge-strike__sparks">{sparks(16)}</span> : <><span className="forge-hearth__smoke" /><span className="forge-hearth__smoke" /></>}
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
