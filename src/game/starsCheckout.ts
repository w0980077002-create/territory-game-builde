import { captureGameEvent } from '@/game/analytics';
import { starsInvoice, starsStatus, type StarsItem } from '@/game/starsApi';

/**
 * One Stars purchase at a time for the whole app. The state lives here, not in a shop panel, so closing
 * or reopening a panel can neither lose a payment nor offer a second one while the first is unsettled.
 */
export type CheckoutMode = 'idle' | 'terms' | 'opening' | 'checking' | 'paid' | 'pending' | 'review' | 'refunded' | 'failed';
type Checkout = { mode: CheckoutMode; gained: number };
/**
 * `confirmed`: Telegram or the server reported a payment. `quiet`: the server answered that an unconfirmed
 * order is unpaid, so it no longer blocks the shop, but a late receipt is still looked for until `until`.
 */
type Order = { orderId: string; darkStones: number; confirmed: boolean; quiet?: boolean; until: number };

const MINUTE = 60_000;
const FIRST_CHECKS = [0, 1000, 2000, 4000, 8000];
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const orderKey = () => `territory_stars_order_v1:${window.Telegram?.WebApp?.initDataUnsafe?.user?.id ?? 0}`;

let checkout: Checkout = { mode: 'idle', gained: 0 };
let current: Order | null = null;
let run = 0;
let purchase = 0;
let settledOrder = '';
const panels = new Set<() => void>();

function show(mode: CheckoutMode, gained = 0) {
  checkout = { mode, gained };
  panels.forEach(update => update());
}

function remember(order: Order | null) {
  current = order;
  try {
    if (order) localStorage.setItem(orderKey(), JSON.stringify(order));
    else localStorage.removeItem(orderKey());
  } catch { /* Storage may be blocked: the order is still kept in memory. */ }
}

function openOrder(): Order | null {
  if (!current) {
    try {
      const saved = JSON.parse(localStorage.getItem(orderKey()) ?? 'null') as Order | null;
      if (saved && typeof saved.orderId === 'string' && Number.isSafeInteger(saved.darkStones) && Number.isFinite(saved.until)) current = saved;
    } catch { /* Unreadable storage holds no order. */ }
  }
  if (current && Date.now() > current.until) remember(null);
  return current;
}

/** Asks the server until the order is settled. Stops while no shop panel is open; an opened panel asks again at once. */
async function track() {
  const mine = ++run;
  for (let check = 0; ; check++) {
    await wait(FIRST_CHECKS[check] ?? 15_000);
    if (!panels.size || mine !== run) return;
    const order = openOrder();
    if (!order) return checkoutBusy(checkout.mode) ? show('idle') : undefined;
    const state = await starsStatus(order.orderId).catch(() => 'offline' as const);
    // Another check has already settled this order.
    if (current?.orderId !== order.orderId) return;
    if (state === 'paid' || state === 'refunded') {
      run++;
      if (state === 'paid') captureGameEvent('territory_stars_checkout', { mode: 'stars-pack', outcome: 'success' });
      settledOrder = order.orderId;
      remember(null);
      return show(state, order.darkStones);
    }
    if (mine !== run) return;
    if (state === 'review') {
      if (!order.confirmed) remember({ ...order, confirmed: true, quiet: false, until: Date.now() + 24 * 60 * MINUTE });
      show('review');
    } else if (check >= FIRST_CHECKS.length - 1 && checkout.mode !== 'opening' && !order.quiet) {
      if (order.confirmed) show(checkout.mode === 'review' && state === 'offline' ? 'review' : 'pending');
      // Only a real answer proves that the invoice was abandoned; a lost connection proves nothing.
      else if (state !== 'offline') { remember({ ...order, quiet: true }); show('idle'); }
    }
  }
}

export const checkoutState = () => checkout;
export const checkoutBusy = (mode: CheckoutMode) => mode === 'opening' || mode === 'checking' || mode === 'pending' || mode === 'review';

export function openCheckoutPanel(update: () => void) {
  panels.add(update);
  const known = current !== null;
  const order = openOrder();
  if (order) {
    if (!order.quiet && !checkoutBusy(checkout.mode)) show('checking');
    // An earlier unpaid order must not answer for the purchase that is being opened now.
    if (!order.quiet || checkout.mode !== 'opening') void track();
  } else if (checkoutBusy(checkout.mode) && (known || checkout.mode !== 'opening')) show('idle'); // The order expired.
  return () => {
    panels.delete(update);
    // A result already seen is not repeated; one that arrives after closing waits for the next panel.
    if (!panels.size && !checkoutBusy(checkout.mode)) checkout = { mode: 'idle', gained: 0 };
  };
}

export const askForTerms = (missing: boolean) => {
  if (!checkoutBusy(checkout.mode) && (missing || checkout.mode === 'terms')) show(missing ? 'terms' : 'idle');
};

export async function buyStars(item: StarsItem) {
  const app = window.Telegram?.WebApp;
  if (!app?.openInvoice || checkoutBusy(checkout.mode)) return;
  const earlier = openOrder();
  if (earlier && !earlier.quiet) { show('checking'); return void track(); }
  run++;
  const mine = ++purchase;
  let orderId = '';
  show('opening');
  try {
    const invoice = await starsInvoice(item.sku, crypto.randomUUID());
    orderId = invoice.orderId;
    // Saved before the invoice opens: the game may be closed right after the payment.
    remember({ orderId, darkStones: item.darkStones, confirmed: false, until: Date.now() + 30 * MINUTE });
    // Telegram may never answer, so the server is asked meanwhile.
    void track();
    const outcome = await new Promise<string>(resolve => app.openInvoice!(invoice.invoiceLink, resolve));
    // The server may have answered first. An order that merely expired under a long-open invoice is still ours.
    if (mine !== purchase || settledOrder === orderId || current?.confirmed) return;
    if (outcome === 'cancelled' || outcome === 'failed') {
      run++;
      remember(null);
      if (outcome === 'failed') captureGameEvent('territory_stars_checkout', { mode: 'stars-pack', outcome: 'error' });
      return show(outcome === 'failed' ? 'failed' : 'idle');
    }
    remember({ orderId, darkStones: item.darkStones, confirmed: true, until: Date.now() + (outcome === 'paid' ? 24 * 60 : 60) * MINUTE });
    show('checking');
    void track();
  } catch {
    if (current?.orderId === orderId) remember(null);
    show('failed');
    if (current) void track(); // No new order was made, so the earlier one is followed again.
  }
}
