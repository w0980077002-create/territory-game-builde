import { memo, useEffect, useRef, useState, type CSSProperties } from 'react';
import { WINTER_ART } from '@/game/winterMarathon';
import { asset, WINTER_CHESTS } from '@/game/winterMarathonLoot';

const scenePath = 'assets/territory/events/';
const snow = Array.from({ length: 16 }, (_, i) => ({
  '--x': `${(i*37)%100}%`, '--d': `${7+i%6}s`, '--delay': `-${i*.74}s`, '--size': `${2+i%3}px`,
}) as CSSProperties);
const shards = Array.from({ length: 9 }, (_, i) => ({
  '--angle': `${i*40}deg`, '--travel': `${66+(i*17)%76}px`, '--tilt': `${i*29}deg`, '--size': `${9+i%3*4}px`,
}) as CSSProperties);
const cracks = [0, 1, 2, 3, 4, 5];

export type WinterImpact = { id: number; damage: number };

/** Independently composited stage, actor, armor, atmosphere and contact flash. */
export const WinterTitanScene = memo(function WinterTitanScene({ hp, maxHp, impact, suspended, readyArt, en }: {
  hp: number; maxHp: number; impact: WinterImpact | null; suspended: boolean; readyArt: boolean; en: boolean;
}) {
  const scene = useRef<HTMLDivElement>(null);
  const [inView, setInView] = useState(true);
  const [lite, setLite] = useState(() => {
    const device = navigator as Navigator & { deviceMemory?: number };
    return (device.deviceMemory ?? 8)<=2;
  });
  useEffect(() => {
    const element = scene.current;
    if (!element || !('IntersectionObserver' in window)) return;
    const observer = new IntersectionObserver(([entry]) => setInView(entry.isIntersecting));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  // Sample once per visible interval. Reduce decorative layers if most frames
  // already fall below 30 FPS, without running a permanent profiling loop.
  const paused = suspended || !inView;
  useEffect(() => {
    if (paused || lite || !readyArt || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    let frame: number;
    let previous = 0;
    let samples = 0;
    let slow = 0;
    const sample = (now: number) => {
      if (samples>=5 && now-previous>34) slow++;
      if (++samples===28) {
        if (slow>=14) setLite(true);
        return;
      }
      previous = now;
      frame = requestAnimationFrame(sample);
    };
    frame = requestAnimationFrame(sample);
    return () => cancelAnimationFrame(frame);
  }, [lite, paused, readyArt]);
  const fraction = hp/maxHp;
  const phase = fraction === 0 ? 'fallen' : fraction < .25 ? 'shattered' : fraction <= .5 ? 'fractured' : fraction <= .75 ? 'cracked' : 'whole';
  return <div ref={scene} className="winter-scene" data-phase={phase} data-suspended={paused} data-detail={lite ? 'lite' : 'full'}
    data-layered={readyArt} role="img"
    aria-label={en ? 'Frost Titan and the frozen citadel' : 'Морозный титан у заснеженной крепости'}>
    <div className="winter-scene__recoil" key={impact?.id ?? 0} data-impact={!!impact}>
      <img className="winter-scene__fallback" src={WINTER_ART} alt="" decoding="async" />
      <img className="winter-scene__castle" src={asset(scenePath+'winter-citadel.webp')} alt="" decoding="async" />
      <div className="winter-scene__aurora" />
      <div className="winter-scene__actor">
        <div className="winter-scene__breath">
          <img className="winter-scene__body" src={asset(scenePath+'winter-titan-body.webp')} alt="" decoding="async" />
          {phase === 'shattered' && <img className="winter-scene__armor-chip" src={asset(scenePath+'winter-titan-body.webp')} alt="" />}
          <img className="winter-scene__crown" src={asset(scenePath+'winter-titan-head.webp')} alt="" decoding="async" />
          <img className="winter-scene__axe" src={asset(scenePath+'winter-titan-axe.webp')} alt="" decoding="async" />
          <div className="winter-scene__eyes" />
          <div className="winter-scene__spark" />
          <div className="winter-scene__axe-glow" />
          <div className="winter-scene__cracks">{cracks.map(i => <i key={i} />)}</div>
        </div>
      </div>
      <div className="winter-scene__mist" />
      <div className="winter-scene__snow">{snow.map((style, i) => <i key={i} style={style} />)}</div>
      {phase === 'fallen' && <div className="winter-scene__death">
        <div className="winter-scene__death-flash" />
        <div className="winter-scene__fragments">{shards.map((style,i) => <i key={i} style={style} />)}</div>
        <img src={asset(WINTER_CHESTS[9])} alt="" />
      </div>}
      {impact && <div className="winter-scene__hit">
        <div className="winter-scene__flash" />
        <div className="winter-scene__fragments">{shards.map((style,i) => <i key={i} style={style} />)}</div>
        <strong className="winter-scene__damage">−{impact.damage.toLocaleString(en ? 'en' : 'ru')}</strong>
      </div>}
    </div>
  </div>;
});
