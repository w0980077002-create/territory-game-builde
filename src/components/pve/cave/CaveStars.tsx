import { useEffect, useRef, useState } from 'react';
import { enPlural, ruPlural } from '@/game/plural';
import { captureGameEvent } from '@/game/analytics';
import { starsCatalog, starsInvoice, starsStatus, type StarsItem } from '@/game/starsApi';

let buying = false;
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Purchase flow shared by the Cave and the shop. The server alone lists packs and credits stones. */
export function useStarsPacks(en: boolean, refresh: () => void) {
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

  const messages: Record<Exclude<typeof mode, 'idle'>, string> = {
    opening: t('Открываем оплату…', 'Opening payment…'),
    checking: t('Проверяем оплату…', 'Checking payment…'),
    paid: t(`Оплата прошла: +${stones(gained)}.`, `Payment complete: +${stones(gained)}.`),
    pending: t('Оплата получена. Камни поступят в течение минуты — откройте раздел снова.', 'Payment received. Stones arrive within a minute — reopen this panel.'),
    failed: t('Оплата не прошла. Звёзды не списаны.', 'Payment failed. No Stars were charged.'),
  };
  return {
    items, buy, stones, t,
    busy: mode === 'opening' || mode === 'checking',
    hidden: !items.length && mode === 'idle',
    message: mode === 'idle' ? null : messages[mode],
    starter: (item: StarsItem) => item.sku === 'starter_stones',
  };
}

/** Dark Stones for Telegram Stars. Hidden unless the server lists an active pack. */
export function CaveStars({ en, refresh }: { en: boolean; refresh: () => void }) {
  const packs = useStarsPacks(en, refresh);
  const { t } = packs;
  if (packs.hidden) return null;
  return <div className="cx-stars">
    <h2>{t('Купить за Telegram Stars', 'Buy with Telegram Stars')}</h2>
    {packs.items.map(item => <button key={item.sku} className="cx-primary" type="button" disabled={packs.busy} onClick={() => void packs.buy(item)}>
      {packs.starter(item) ? t('Стартовый набор', 'Starter pack') + ' · ' : ''}{packs.stones(item.darkStones)} · {item.amount} ⭐
    </button>)}
    {packs.message && <p role="status">{packs.message}</p>}
  </div>;
}

const noop = () => {};

/** Shop shelf: the same server packs, with the one-time starter pack first. */
export function ShopStarsShelf({ en }: { en: boolean }) {
  const packs = useStarsPacks(en, noop);
  const { t } = packs;
  if (packs.hidden) return null;
  const ordered = [...packs.items].sort((a, b) => Number(packs.starter(b)) - Number(packs.starter(a)) || a.amount - b.amount);
  return <section className="territory-shop-stars" aria-label={t('Тёмные камни за Telegram Stars', 'Dark Stones for Telegram Stars')}>
    <h3>{t('Тёмные камни · Telegram Stars', 'Dark Stones · Telegram Stars')}</h3>
    <p>{t('Камни нужны для походов в Тёмную пещеру.', 'Stones are spent on Dark Cave runs.')}</p>
    {ordered.map(item => <button key={item.sku} type="button" disabled={packs.busy}
      className={'territory-shop-stars__pack' + (packs.starter(item) ? ' territory-shop-stars__pack--starter' : '')}
      onClick={() => void packs.buy(item)}>
      <span>{packs.starter(item) && <em>{t('Стартовый · один раз', 'Starter · once')}</em>}{packs.stones(item.darkStones)}</span>
      <b>{item.amount} ⭐</b>
    </button>)}
    {packs.message && <p role="status">{packs.message}</p>}
  </section>;
}
