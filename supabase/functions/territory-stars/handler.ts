import { createBotCommands } from './bot.ts';
/** Pure HTTP handler; all reward state transitions are one database transaction. */
export interface StarsDependencies {
  webhookSecret: string;
  /** The only address `connect_bot` may register with Telegram. */
  webhookUrl: string;
  /** The project's own retired bot handler: the only other host `connect_bot` may take over from. */
  retiredWebhookHost: string;
  /** Emergency pause for new invoices; receipt delivery remains available when sales pause. */
  newPurchasesEnabled: boolean;
  authenticate(bearer: string): Promise<boolean>;
  callerRpc(bearer: string, name: string, args: Record<string, unknown>): Promise<unknown>;
  serverRpc(name: string, args: Record<string, unknown>): Promise<unknown>;
  telegram(method: string, args: Record<string, unknown>): Promise<unknown>;
}
const uuid = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const object = (v: unknown): Record<string, unknown> | null => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
const validInt = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const validAmount = (v: unknown) => validInt(v) && Number(v) <= 2_147_483_647;
const validSecret = (v: string) => /^[A-Za-z0-9_-]{32,256}$/.test(v);
/** Temporary 1-Star pack for a real payment test. The database checks the exact order price and allows it once per account. */
const testPack = 'test_stone';
function equalSecret(a: string, b: string) {
  if (!validSecret(a) || !validSecret(b)) return false;
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}
function orderFromPayload(payload: unknown) {
  if (typeof payload !== 'string' || !payload.startsWith('territory:')) return null;
  const id = payload.slice(10); return uuid.test(id) ? id : null;
}
async function boundedBody(request: Request): Promise<string> {
  const advertised = request.headers.get('content-length');
  if (advertised && Number(advertised) > 65536) throw new RangeError('body_too_large');
  const reader = request.body?.getReader();
  if (!reader) return '';
  let size = 0, text = '';
  const decoder = new TextDecoder();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 65536) { await reader.cancel(); throw new RangeError('body_too_large'); }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally { reader.releaseLock(); }
}
/**
 * Sales are opened per pack in the server catalog (`active`, false by default): an order and the final Telegram
 * check both require it. The environment flag is only an emergency pause: anything set other than `true` stops sales.
 */
export const purchasesEnabled = (flag: string | undefined) => flag === undefined || flag.trim() === '' || flag.trim() === 'true';
type BotConnection = { webhook: 'connected' } | { webhook: 'occupied'; host: string };
/** Only the host is reported: the path of a webhook may hold a secret. */
const hostOf = (url: string) => { try { return new URL(url).host; } catch { return 'unknown'; } };
/**
 * Registers the payment webhook from the server, so nobody has to handle the bot token by hand. Safe to call by anyone:
 * the address and the secret are fixed, a webhook of another service is never replaced, and Telegram is asked at most once a minute.
 */
function createBotConnection(deps: StarsDependencies) {
  let last: { at: number; result: Promise<BotConnection> } | null = null;
  const connect = async (): Promise<BotConnection> => {
    const info = object(await deps.telegram('getWebhookInfo', {}));
    if (typeof info?.url !== 'string') throw new Error('webhook_unknown');
    const host = hostOf(info.url);
    if (info.url !== '' && info.url !== deps.webhookUrl && host !== deps.retiredWebhookHost) return { webhook: 'occupied', host };
    if (await deps.telegram('setWebhook', { url: deps.webhookUrl, secret_token: deps.webhookSecret,
      allowed_updates: ['message', 'pre_checkout_query'] }) !== true) throw new Error('webhook_refused');
    const after = object(await deps.telegram('getWebhookInfo', {}));
    if (after?.url !== deps.webhookUrl) throw new Error('webhook_unconfirmed');
    return { webhook: 'connected' };
  };
  return () => {
    if (!last || Date.now() - last.at >= 60_000) last = { at: Date.now(), result: connect() };
    return last.result;
  };
}
export function createStarsHandler(deps: StarsDependencies) {
  const connectBot = createBotConnection(deps);
  const botCommand = createBotCommands(deps.telegram);
  return async (request: Request): Promise<Response> => {
    const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: {
      'content-type': 'application/json', 'cache-control': 'no-store', 'access-control-allow-origin': '*',
      'access-control-allow-headers': 'authorization,apikey,content-type,x-client-info', 'access-control-allow-methods': 'POST,OPTIONS',
    } });
    if (request.method === 'OPTIONS') return reply({});
    if (request.method !== 'POST') return reply({ error: 'method_not_allowed' }, 405);
    const pathname = new URL(request.url).pathname;
    const isWebhook = pathname.endsWith('/territory-stars/webhook');
    if (!isWebhook && !pathname.endsWith('/territory-stars')) return reply({ error: 'not_found' }, 404);
    if (!validSecret(deps.webhookSecret)) return reply({ error: 'stars_not_configured' }, 503);
    if (isWebhook && !equalSecret(request.headers.get('X-Telegram-Bot-Api-Secret-Token') ?? '', deps.webhookSecret)) return reply({ error: 'unauthorized' }, 401);
    try {
      let body: Record<string, unknown> | null;
      try { body = object(JSON.parse(await boundedBody(request))); }
      catch (error) { return reply({ error: error instanceof RangeError ? 'body_too_large' : 'invalid_request' }, error instanceof RangeError ? 413 : 400); }
      if (!body) return reply({ error: 'invalid_request' }, 400);
      if (isWebhook) {
        const query = object(body.pre_checkout_query);
        if (query) {
          const from = object(query.from), id = orderFromPayload(query.invoice_payload);
          const queryId = typeof query.id === 'string' && query.id.length > 0 && query.id.length <= 256 ? query.id : '';
          if (!queryId) return reply({ error: 'invalid_precheckout' }, 400);
          let accepted = false;
          if (deps.newPurchasesEnabled && id && validInt(from?.id) && query.currency === 'XTR' && validAmount(query.total_amount) && (Number(query.total_amount) >= 100 || query.total_amount === 1)) {
            try {
              accepted = await deps.serverRpc('territory_stars_precheckout_v1', { p_order: id, p_telegram: from!.id,
                p_currency: query.currency, p_amount: query.total_amount, p_query: queryId }) === true;
            } catch { accepted = false; }
          }
          await deps.telegram('answerPreCheckoutQuery', { pre_checkout_query_id: queryId, ok: accepted,
            ...(!accepted ? { error_message: 'Purchase unavailable. Please reopen the shop.' } : {}) });
          return reply({ ok: true });
        }
        const message = object(body.message), payment = object(message?.successful_payment);
        if (payment) {
          const from = object(message?.from), id = orderFromPayload(payment.invoice_payload);
          if (!id || !validInt(from?.id) || payment.currency !== 'XTR' || !validAmount(payment.total_amount) ||
              typeof payment.telegram_payment_charge_id !== 'string' || !payment.telegram_payment_charge_id || payment.telegram_payment_charge_id.length > 256) return reply({ error: 'invalid_payment' }, 400);
          const receipt = object(await deps.serverRpc('territory_stars_fulfill_v1', { p_order: id, p_telegram: from!.id,
            p_currency: payment.currency, p_amount: payment.total_amount, p_charge: payment.telegram_payment_charge_id }));
          if (receipt?.state !== 'paid' && receipt?.state !== 'review' && receipt?.state !== 'refunded') throw new Error('unconfirmed_payment');
          return reply({ ok: true });
        }
        // Refunds are recorded once and take back unspent Dark Stones (territory_stars_refund_v1).
        const refund = object(message?.refunded_payment);
        if (refund) {
          const from = object(message?.from);
          if (!validInt(from?.id) || refund.currency !== 'XTR' || !validAmount(refund.total_amount) ||
              typeof refund.telegram_payment_charge_id !== 'string' || !refund.telegram_payment_charge_id ||
              refund.telegram_payment_charge_id.length > 256) return reply({ error: 'invalid_refund' }, 400);
          const result = object(await deps.serverRpc('territory_stars_refund_v1', { p_charge: refund.telegram_payment_charge_id,
            p_telegram: from!.id, p_currency: refund.currency, p_amount: refund.total_amount }));
          if (result?.state !== 'refunded' && result?.state !== 'review') throw new Error('unconfirmed_refund');
          return reply({ ok: true });
        }
        // Private-chat commands (/start, /help, /paysupport, /terms). Always ACK.
        if (message) await botCommand(message);
        return reply({ ok: true });
      }
      if (body.action === 'connect_bot') return reply({ ...await connectBot(), sales: deps.newPurchasesEnabled ? 'catalog' : 'paused' });
      const bearer = request.headers.get('authorization')?.match(/^Bearer (\S+)$/i)?.[1];
      if (!bearer || !await deps.authenticate(bearer)) return reply({ error: 'auth_required' }, 401);
      if (body.action === 'catalog') {
        // A paused shop lists nothing: the client must not show packs that cannot be bought.
        return reply(deps.newPurchasesEnabled ? await deps.callerRpc(bearer, 'territory_stars_catalog_v1', {}) : { items: [] });
      }
      if (body.action === 'status' && typeof body.orderId === 'string' && uuid.test(body.orderId)) {
        return reply(await deps.callerRpc(bearer, 'territory_stars_status_v1', { p_order: body.orderId }));
      }
      if (body.action !== 'invoice' || typeof body.sku !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(body.sku) ||
          typeof body.operationId !== 'string' || !uuid.test(body.operationId)) return reply({ error: 'invalid_request' }, 400);
      if (!deps.newPurchasesEnabled) return reply({ error: 'payments_disabled' }, 503);
      const order = object(await deps.callerRpc(bearer, 'territory_stars_order_v1', { p_sku: body.sku, p_operation: body.operationId }));
      if (!order || order.currency !== 'XTR' || !validAmount(order.amount) || !(Number(order.amount) >= 100 || (body.sku === testPack && order.amount === 1)) || Number(order.amount) > 10000 ||
          typeof order.orderId !== 'string' || !uuid.test(order.orderId) || orderFromPayload(order.payload) !== order.orderId ||
          typeof order.title !== 'string' || order.title.length < 1 || order.title.length > 32 ||
          typeof order.description !== 'string' || order.description.length < 1 || order.description.length > 255) throw new Error('invalid_order');
      const link = await deps.telegram('createInvoiceLink', { title: order.title, description: order.description,
        payload: order.payload, provider_token: '', currency: 'XTR', prices: [{ label: order.title, amount: order.amount }] });
      if (typeof link !== 'string' || !/^https:\/\/t\.me\/\$[A-Za-z0-9_-]+$/.test(link)) throw new Error('invalid_invoice_link');
      return reply({ operationId: body.operationId, orderId: order.orderId, invoiceLink: link });
    } catch {
      // A failed fulfillment returns 503 so Telegram retries. No successful-payment loss.
      return reply({ error: 'stars_unavailable' }, 503);
    }
  };
}
