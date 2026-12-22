import { timingSafeEqual } from 'node:crypto';

/**
 * Opt-in reminders of @TeritoryGameBot. A player gets nothing until they turn
 * the switch on in the game settings; the database holds the sending limits.
 */
const headers = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Cache-Control': 'no-store',
};
const reply = (data: unknown, status = 200) => Response.json(data, { headers, status });
const BATCH = 20;

const TEXT = {
  ru: {
    energy: '⚡ Энергия восстановлена! Герой готов к новым боям.',
    gift: '🎁 Ежедневный подарок ждёт тебя в городе.',
    play: '▶️ Играть', off: '\n\nОтключить напоминания: Настройки в игре.',
  },
  en: {
    energy: '⚡ Energy restored! Your hero is ready for new fights.',
    gift: '🎁 Your daily gift is waiting in the city.',
    play: '▶️ Play', off: '\n\nTurn reminders off in the game Settings.',
  },
} as const;

export class TelegramError extends Error {
  constructor(readonly code: number) { super('telegram_request_failed'); }
}
interface Reminder { account: string; telegram_id: number; lang: 'ru' | 'en'; kind: 'energy' | 'gift' }
interface Settings {
  enabled: boolean;
  secret: string;
  identify: (token: string) => Promise<string | null>;
  setting: (args: { action: string; account: string; p_lang: string | null; p_offset: number | null }) =>
    Promise<{ state: string; telegram_id?: number }>;
  claim: (limit: number) => Promise<Reminder[]>;
  telegram: (method: string, args: Record<string, unknown>) => Promise<unknown>;
}

function matches(value: string | null, expected: string) {
  const encoder = new TextEncoder();
  const a = encoder.encode(value ?? ''), b = encoder.encode(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
/** The player blocked the bot, never allowed it to write, or the chat is gone. */
const unreachable = (error: unknown) => error instanceof TelegramError && (error.code === 403 || error.code === 400);

export async function handleReminders(req: Request, api: Settings): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response(null, { headers });
  const off = { state: 'unavailable' };
  if (!api.enabled || api.secret.length < 32) return reply(off, 503);
  if (req.method !== 'POST') return reply(off, 405);
  const turnOff = (account: string) => api.setting({ action: 'off', account, p_lang: null, p_offset: null });
  try {
    if (new URL(req.url).pathname.endsWith('/tick')) {
      if (!matches(req.headers.get('x-reminders-key'), api.secret)) return reply(off, 403);
      const me = await api.telegram('getMe', {}) as { username?: string };
      if (!/^[A-Za-z0-9_]{5,32}$/.test(me?.username ?? '')) throw new Error('bot_username_unavailable');
      let sent = 0, failed = 0;
      for (const item of await api.claim(BATCH)) {
        const t = TEXT[item.lang];
        try {
          await api.telegram('sendMessage', {
            chat_id: item.telegram_id, text: t[item.kind] + t.off, disable_notification: true,
            reply_markup: { inline_keyboard: [[{ text: t.play, url: `https://t.me/${me.username}?startapp=reminder` }]] },
          });
          sent++;
        } catch (error) {
          failed++;
          if (unreachable(error)) await turnOff(item.account).catch(() => {});
          else if (error instanceof TelegramError && error.code === 429) break;
        }
      }
      return reply({ sent, failed });
    }
    const token = req.headers.get('Authorization')?.match(/^Bearer (\S+)$/i)?.[1];
    const account = token && await api.identify(token);
    if (!account) return reply(off, 401);
    const body = await req.json().catch(() => null);
    if (!body || body.owner !== account || !['status', 'on', 'off'].includes(body.action)) return reply(off, 403);
    if (body.action !== 'on') return reply({ state: (await api.setting({ action: body.action, account, p_lang: null, p_offset: null })).state });
    if (!['ru', 'en'].includes(body.lang) || !Number.isInteger(body.offset) || body.offset < -720 || body.offset > 840) return reply(off, 400);
    const saved = await api.setting({ action: 'on', account, p_lang: body.lang, p_offset: body.offset });
    if (saved.state !== 'on') return reply({ state: saved.state });
    // "typing" is invisible afterwards and proves that the bot may write.
    try { await api.telegram('sendChatAction', { chat_id: saved.telegram_id, action: 'typing' }); }
    catch (error) {
      await turnOff(account);
      return reply({ state: unreachable(error) ? 'blocked' : 'unavailable' });
    }
    return reply({ state: 'on' });
  } catch {
    return reply(off, 503);
  }
}
