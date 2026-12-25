import type { StrikeEvent } from '@/game/useStrikeQueue';
import './comicCallout.css';

const WORDS = {
  crit: { ru: ['БАМ!', 'ХРЯСЬ!', 'БДЫЩ!'], en: ['BAM!', 'CRACK!', 'BOOM!'] },
  block: { ru: ['БЛОК!'], en: ['BLOCK!'] },
} as const;
const star = (outer: number, inner: number) => Array.from({ length: 24 }, (_, i) => {
  const angle = i * Math.PI / 12, r = i % 2 ? inner : outer;
  return `${(60 + Math.cos(angle) * 58 * r).toFixed(1)},${(36 + Math.sin(angle) * 34 * r).toFixed(1)}`;
}).join(' ');
const BURST = star(.96, .74);
const RAYS = [[4, 8, 16, 16], [116, 8, 104, 16], [2, 62, 15, 55], [118, 62, 105, 55], [60, -4, 60, 1], [60, 76, 60, 71]];

/** Comic plate of an already resolved critical hit or block. Decoration only:
 * it waits for the same contact moment as the damage number and emits nothing. */
export function ComicCallout({ strike, language }: { strike: StrikeEvent; language: string }) {
  if (strike.tone !== 'crit' && strike.tone !== 'block') return null;
  const words = WORDS[strike.tone][language === 'en' ? 'en' : 'ru'];
  const pick = Math.abs(strike.key) % words.length;
  return (
    <span aria-hidden="true" data-testid="comic-callout" className={`comic-callout comic-callout--${strike.tone} comic-callout--${pick}`}>
      <svg viewBox="-2 -6 124 84">
        <g className="comic-callout__rays">{RAYS.map(([x1, y1, x2, y2]) => <line key={`${x1}:${y1}`} x1={x1} y1={y1} x2={x2} y2={y2} />)}</g>
        <polygon className="comic-callout__edge" points={BURST} />
        <polygon className="comic-callout__fill" points={BURST} />
        <text x="60" y="37">{words[pick]}</text>
      </svg>
    </span>
  );
}
