import { useEffect, useRef, useState } from 'react';
import { enPlural, ruPlural } from '@/game/plural';
import { captureGameEvent } from '@/game/analytics';
import { starsCatalog, starsInvoice, starsStatus, type StarsItem } from '@/game/starsApi';

let buying = false;
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Dark Stones for Telegram Stars. Hidden unless the server lists an active pack. */
export function CaveStars({ en, refresh }: { en: boolean; refresh: () => void }) {
  const [items, setItems] = useState<StarsItem[]>([]);
  const [mode, setMode] = useState<'idle' | 'opening' | 'checking' | 'paid' | 'pending' | 'failed'>('idle');
  const [gained, setGained] = useState(0);
  const live = useRef(false);
  const t = (ru: string, english: string) => en ? english : ru;
  const stones = (n: number) => en ? `${n} Dark ${enPlural(n, 'Stone', 'Stones')}` : `${n} ${ruPlural(n, 'Тёмный камень', 'Тёмных камня', 'Тёмных камней')}`;

  const load = () => starsCatalog().then(list => { if (live.current) setItems(list.filter(item => item.available)); }).catch(() => {});
  useEffect(() => {
    live.current = true;
    if (window.Telegram?.WebApp?.initData && window.Telegram.WebApp.openInvoice) void load();
    return () => { live.current = false; };
  }, []);

  async function buy(item: StarsItem) {
    const open = window.Telegram?.WebApp?.openInvoice;
    if (buying || !open) return;
    buying = true;
    setMode('opening');
    try {
      const { orderId, invoiceLink } = await starsInvoice(item.sku, crypto.randomUUID());
      const outcome = await new Promise<string>(resolve => open(invoiceLink, resolve));
      if (!live.current) return;
      if (outcome === 'cancelled') return setMode('idle');
      if (outcome === 'failed') {
        captureGameEvent('territory_stars_checkout', { mode: 'stars-pack', outcome: 'error' });
        return setMode('failed');
      }
      setMode('checking');
      // Telegram confirms payment before the bot receives it; the server alone credits.
      for (const delay of [0, 1000, 2000, 4000, 8000]) {
        await wait(delay);
        if (!live.current) return;
        const state = await starsStatus(orderId).catch(() => 'pending');
        if (state === 'paid') {
          captureGameEvent('territory_stars_checkout', { mode: 'stars-pack', outcome: 'success' });
          setGained(item.darkStones);
          setMode('paid');
          refresh();
          void load();
          return;
        }
        if (state !== 'pending') break;
      }
      setMode('pending');
    } catch {
      if (live.current) setMode('failed');
    } finally {
      buying = false;
    }
  }

  if (!items.length && mode === 'idle') return null;
  const messages = {
    opening: t('Открываем оплату…', 'Opening payment…'),
    checking: t('Проверяем оплату…', 'Checking payment…'),
    paid: t(`Оплата прошла: +${stones(gained)}.`, `Payment complete: +${stones(gained)}.`),
    pending: t('Оплата получена. Камни поступят в течение минуты — откройте раздел снова.', 'Payment received. Stones arrive within a minute — reopen this panel.'),
    failed: t('Оплата не прошла. Звёзды не списаны.', 'Payment failed. No Stars were charged.'),
  };
  return <div className="cx-stars">
    <h2>{t('Купить за Telegram Stars', 'Buy with Telegram Stars')}</h2>
    {items.map(item => <button key={item.sku} className="cx-primary" type="button" disabled={mode === 'opening' || mode === 'checking'} onClick={() => void buy(item)}>
      {item.sku === 'starter_stones' ? t('Стартовый набор', 'Starter pack') + ' · ' : ''}{stones(item.darkStones)} · {item.amount} ⭐
    </button>)}
    {mode !== 'idle' && <p role="status">{messages[mode]}</p>}
  </div>;
}
