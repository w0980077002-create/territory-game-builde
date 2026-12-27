import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import '@/components/shopStars.css';
import { enPlural, ruPlural } from '@/game/plural';
import { starsCatalog, type StarsItem } from '@/game/starsApi';
import { askForTerms, buyStars, checkoutBusy, checkoutState, openCheckoutPanel, type CheckoutMode } from '@/game/starsCheckout';
import { useTelegramReady } from '@/game/telegramReady';

const termsKey = 'territory_stars_terms_v1';
function termsAccepted() { try { return localStorage.getItem(termsKey) === '1'; } catch { return false; } }

/** Purchase flow shared by the Cave and the shop. The server alone lists packs and credits stones. */
export function useStarsPacks(en: boolean, refresh: () => void) {
  const [items, setItems] = useState<StarsItem[]>([]);
  const telegram = useTelegramReady();
  // A saved order belongs to a Telegram account, so it is looked for again once the account is known.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- a new subscription is the point
  const openPanel = useCallback((update: () => void) => openCheckoutPanel(update), [telegram]);
  const { mode, gained } = useSyncExternalStore(openPanel, checkoutState);
  const [agreed, setAgreed] = useState(termsAccepted);
  const live = useRef(false);
  const t = (ru: string, english: string) => en ? english : ru;
  const stones = (n: number) => en ? `${n} Dark ${enPlural(n, 'Stone', 'Stones')}` : `${n} ${ruPlural(n, 'Тёмный камень', 'Тёмных камня', 'Тёмных камней')}`;

  const load = () => starsCatalog().then(list => { if (live.current) setItems(list.filter(item => item.available)); }).catch(() => {});
  useEffect(() => {
    live.current = true;
    if (telegram && window.Telegram?.WebApp?.openInvoice) void load();
    return () => { live.current = false; };
  }, [telegram]);
  useEffect(() => {
    if (mode !== 'paid') return;
    refresh();
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per settled purchase
  }, [mode]);

  function agree(value: boolean) {
    setAgreed(value);
    try { if (value) localStorage.setItem(termsKey, '1'); else localStorage.removeItem(termsKey); } catch { /* Asked again next time. */ }
    if (value) askForTerms(false);
  }
  const buy = (item: StarsItem) => agreed ? void buyStars(item) : askForTerms(true);

  const messages: Record<Exclude<CheckoutMode, 'idle'>, string> = {
    opening: t('Открываем оплату…', 'Opening payment…'),
    checking: t('Проверяем оплату…', 'Checking payment…'),
    paid: t(`Оплата прошла: +${stones(gained)}.`, `Payment complete: +${stones(gained)}.`),
    terms: t('Сначала отметь, что согласен с условиями покупки.', 'First confirm that you agree to the purchase terms.'),
    pending: t('Платёж обрабатывается. Камни придут после подтверждения, раздел можно закрыть. Не плати второй раз. Если камней долго нет — команда /paysupport в боте.', 'Your payment is being processed. Stones arrive once it is confirmed; you can close this panel. Do not pay again. If they do not arrive, send /paysupport to the bot.'),
    review: t('Платёж на проверке. Не плати второй раз: отправь боту команду /paysupport.', 'Your payment is under review. Do not pay again: send /paysupport to the bot.'),
    refunded: t('Эта покупка отменена, звёзды возвращены.', 'This purchase was cancelled and the Stars were refunded.'),
    failed: t('Оплата не прошла. Звёзды не списаны.', 'Payment failed. No Stars were charged.'),
  };
  return {
    items, buy, stones, t, agreed, agree,
    busy: checkoutBusy(mode),
    hidden: !items.length && mode === 'idle',
    message: mode === 'idle' ? null : messages[mode],
    starter: (item: StarsItem) => item.sku === 'starter_stones',
  };
}

/** Explicit consent before the first purchase. Same wording as the bot's /terms. */
function StarsTerms({ packs }: { packs: ReturnType<typeof useStarsPacks> }) {
  const { t } = packs;
  if (!packs.items.length) return null;
  return <div className="stars-terms">
    <label><input type="checkbox" checked={packs.agreed} onChange={event => packs.agree(event.target.checked)} />
      <span>{t('Согласен с условиями покупки', 'I agree to the purchase terms')}</span></label>
    <details><summary>{t('Условия', 'Terms')}</summary>
      <p>{t('Покупки за Telegram Stars дают только внутриигровые предметы. Купленное нельзя обменять на деньги. Если товар не был выдан, Stars возвращаются через поддержку: команда /paysupport в боте.',
        'Telegram Stars purchases give in-game items only and cannot be exchanged for money. If an item was not delivered, Stars are refunded through support: send /paysupport to the bot.')}</p></details>
  </div>;
}

/** Dark Stones for Telegram Stars. Hidden unless the server lists an active pack. */
export function CaveStars({ en, refresh }: { en: boolean; refresh: () => void }) {
  const packs = useStarsPacks(en, refresh);
  const { t } = packs;
  if (packs.hidden) return null;
  return <div className="cx-stars">
    <h2>{t('Купить за Telegram Stars', 'Buy with Telegram Stars')}</h2>
    {packs.items.map(item => <button key={item.sku} className="cx-primary" type="button" disabled={packs.busy} onClick={() => packs.buy(item)}>
      {packs.starter(item) ? t('Стартовый набор', 'Starter pack') + ' · ' : ''}{packs.stones(item.darkStones)} · {item.amount} ⭐
    </button>)}
    <StarsTerms packs={packs} />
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
      onClick={() => packs.buy(item)}>
      <span>{packs.starter(item) && <em>{t('Стартовый · один раз', 'Starter · once')}</em>}{packs.stones(item.darkStones)}</span>
      <b>{item.amount} ⭐</b>
    </button>)}
    <StarsTerms packs={packs} />
    {packs.message && <p role="status">{packs.message}</p>}
  </section>;
}
