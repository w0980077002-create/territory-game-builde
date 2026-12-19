import { useEffect, useState } from 'react';
import { Star } from 'lucide-react';
import { adminCall } from '@/admin/api';
import { Empty, ErrorLine, Loading, Panel } from '@/admin/ui';

export interface StarsSummary {
  days: number;
  ordersCreated: number;
  purchases: number;
  buyers: number;
  starsGross: number;
  refunds: number;
  starsRefunded: number;
  review: number;
  activePlayers: number;
  byDay: { day: string; purchases: number; stars: number }[];
  byPack: { sku: string; purchases: number; stars: number }[];
}
// Telegram's developer reward rate when withdrawing via Fragment; an estimate only.
const USD_PER_STAR = 0.013;
const PACKS: Record<string, string> = { starter_stones: 'Стартовый набор', stones_10: '10 Тёмных камней', stones_30: '30 Тёмных камней' };

export function StarsRevenueView({ summary }: { summary: StarsSummary }) {
  const net = Number(summary.starsGross) - Number(summary.starsRefunded);
  const conversion = summary.activePlayers ? (summary.buyers / summary.activePlayers) * 100 : 0;
  const tiles: [string, string, string?][] = [
    ['Выручка, ⭐', net.toLocaleString('ru-RU'), `≈ $${(net * USD_PER_STAR).toFixed(2)} при выводе`],
    ['Покупки', String(summary.purchases), `${summary.buyers} покупателей`],
    ['Конверсия', `${conversion.toFixed(1)}%`, `из ${summary.activePlayers} активных`],
    ['Возвраты', String(summary.refunds), `${Number(summary.starsRefunded)} ⭐`],
  ];
  return <div className="space-y-3" data-testid="stars-revenue">
    <div className="grid grid-cols-2 gap-2">
      {tiles.map(([label, value, hint]) => <div key={label} className="rounded-lg bg-slate-800/60 p-2">
        <div className="text-[11px] text-slate-400">{label}</div>
        <div className="text-lg font-semibold text-amber-200">{value}</div>
        {hint && <div className="text-[10px] text-slate-500">{hint}</div>}
      </div>)}
    </div>
    {summary.review > 0 && <p className="text-xs text-rose-300">Требуют проверки поддержкой: {summary.review} (оплата без совпадения или повтор).</p>}
    {summary.byPack.length > 0 && <table className="w-full text-xs">
      <thead><tr className="text-left text-slate-400 border-b border-slate-800"><th className="py-1">Пакет</th><th className="py-1 text-right">Покупок</th><th className="py-1 text-right">⭐</th></tr></thead>
      <tbody>{summary.byPack.map(p => <tr key={p.sku} className="border-b border-slate-800/60"><td className="py-1">{PACKS[p.sku] ?? p.sku}</td><td className="py-1 text-right">{p.purchases}</td><td className="py-1 text-right">{Number(p.stars)}</td></tr>)}</tbody>
    </table>}
    {summary.byDay.length > 0 && <table className="w-full text-xs">
      <thead><tr className="text-left text-slate-400 border-b border-slate-800"><th className="py-1">День (UTC)</th><th className="py-1 text-right">Покупок</th><th className="py-1 text-right">⭐</th></tr></thead>
      <tbody>{summary.byDay.slice(0, 14).map(d => <tr key={d.day} className="border-b border-slate-800/60"><td className="py-1">{d.day}</td><td className="py-1 text-right">{d.purchases}</td><td className="py-1 text-right">{Number(d.stars)}</td></tr>)}</tbody>
    </table>}
    <p className="text-[10px] text-slate-500">За {summary.days} дней. Заказов создано: {summary.ordersCreated}. Доход от рекламы — в кабинете Monetag.</p>
  </div>;
}

export function StarsRevenuePanel() {
  const [state, setState] = useState<{ available: boolean; summary?: StarsSummary } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    adminCall<{ available: boolean; summary?: StarsSummary }>('stars_summary', { days: 30 }).then(setState).catch((e: Error) => setError(e.message));
  }, []);
  return <Panel title="Telegram Stars · 30 дней" icon={<Star className="w-4 h-4" />}>
    <ErrorLine text={error} />
    {!state && !error ? <Loading /> : state && !state.available ? <Empty text="Продажи за Stars ещё не запущены на сервере." />
      : state?.summary ? (state.summary.purchases === 0 && state.summary.ordersCreated === 0
        ? <Empty text="Покупок за Stars пока нет." /> : <StarsRevenueView summary={state.summary} />) : null}
  </Panel>;
}
