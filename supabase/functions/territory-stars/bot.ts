/**
 * Commands of @TeritoryGameBot. The Stars webhook is the bot's only webhook,
 * so ordinary private-chat commands arrive here too. Nothing in this module
 * touches player data or currency: it only answers with a button that opens
 * the Mini App, keeping a valid referral code as the start parameter.
 */
type Telegram = (method: string, args: Record<string, unknown>) => Promise<unknown>;
const object = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
const REFERRAL = /^ref_[a-f0-9]{14}$/;
const USERNAME = /^[A-Za-z0-9_]{5,32}$/;
export const SUPPORT_CHAT = 'https://t.me/Territory_Chat';

const TEXT = {
  ru: {
    start: '⚔️ <b>TERRITORY</b>\n\nСобери героя, захвати территории и сражайся на Арене с живыми игроками. Тёмная пещера, кланы и ежедневные награды ждут.',
    invited: '\n\n🤝 Тебя пригласил друг. Открой игру этой кнопкой, чтобы приглашение засчиталось.',
    play: '▶️ Играть',
    help: 'Команды:\n/start — открыть игру\n/paysupport — помощь с оплатой Stars\n/terms — условия покупок',
    paysupport: 'Помощь с покупками за Telegram Stars: напишите в чат поддержки и укажите дату покупки. Мы ответим и при необходимости вернём Stars.',
    terms: 'Покупки за Telegram Stars дают только внутриигровые предметы. Купленное нельзя обменять на деньги. Если товар не был выдан, Stars возвращаются через поддержку.',
    support: '💬 Поддержка',
  },
  en: {
    start: '⚔️ <b>TERRITORY</b>\n\nBuild your hero, capture territories and fight real players in the Arena. The Dark Cave, clans and daily rewards are waiting.',
    invited: '\n\n🤝 A friend invited you. Open the game with this button so the invite counts.',
    play: '▶️ Play',
    help: 'Commands:\n/start — open the game\n/paysupport — help with Stars payments\n/terms — purchase terms',
    paysupport: 'Help with Telegram Stars purchases: write to the support chat with the purchase date. We will reply and refund Stars if needed.',
    terms: 'Telegram Stars purchases give in-game items only and cannot be exchanged for money. If an item was not delivered, Stars are refunded through support.',
    support: '💬 Support',
  },
} as const;

export function createBotCommands(telegram: Telegram) {
  let username: string | null = null;
  const botUsername = async () => {
    if (username) return username;
    const me = object(await telegram('getMe', {}));
    if (typeof me?.username !== 'string' || !USERNAME.test(me.username)) throw new Error('bot_username_unavailable');
    return (username = me.username);
  };
  /** Returns true when the message was a command this bot answers. Never throws. */
  return async (message: Record<string, unknown>): Promise<boolean> => {
    const chat = object(message.chat), from = object(message.from);
    if (chat?.type !== 'private' || typeof chat.id !== 'number' || !Number.isSafeInteger(chat.id)) return false;
    if (from?.is_bot === true || typeof message.text !== 'string') return false;
    const match = message.text.trim().match(/^\/([a-z]+)(?:@([A-Za-z0-9_]{5,32}))?(?:\s+(\S+))?/);
    if (!match) return false;
    const [, command, mention, argument] = match;
    const t = typeof from?.language_code === 'string' && /^(ru|uk|be|kk)/.test(from.language_code) ? TEXT.ru : TEXT.en;
    try {
      if (mention && mention.toLowerCase() !== (await botUsername()).toLowerCase()) return false;
      const send = (text: string, button: { text: string; url: string }) => telegram('sendMessage', {
        chat_id: chat.id, text, parse_mode: 'HTML', link_preview_options: { is_disabled: true },
        reply_markup: { inline_keyboard: [[button]] },
      });
      if (command === 'start' || command === 'game') {
        const referral = argument && REFERRAL.test(argument) ? argument : null;
        const link = `https://t.me/${await botUsername()}?startapp=${referral ?? 'bot'}`;
        await send(t.start + (referral ? t.invited : ''), { text: t.play, url: link });
        return true;
      }
      if (command === 'help') {
        await send(t.help, { text: t.play, url: `https://t.me/${await botUsername()}?startapp=bot` });
        return true;
      }
      if (command === 'paysupport' || command === 'terms') {
        await send(command === 'terms' ? t.terms : t.paysupport, { text: t.support, url: SUPPORT_CHAT });
        return true;
      }
    } catch {
      // A failed reply is never retried: Telegram would resend the update forever.
      return false;
    }
    return false;
  };
}
