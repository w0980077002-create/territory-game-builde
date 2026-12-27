import { useEffect, useState } from 'react';
import type { ReminderState } from '@/game/botReminders';
import { useLanguage } from '@/game/i18n';
import { useTelegramReady } from '@/game/telegramReady';

// The server client loads only inside Telegram, where the switch can appear.
const client = () => import('@/game/botReminders');

/** Hidden until the production bot answers, so an undeployed server shows nothing. */
export function BotRemindersToggle() {
  const { language } = useLanguage();
  const en = language === 'en';
  const telegram = useTelegramReady();
  const [state, setState] = useState<ReminderState>('unavailable');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<'denied' | 'failed' | null>(null);

  useEffect(() => {
    if (!telegram) return;
    let live = true;
    void client().then(api => api.botReminders('status', 'ru')).then(next => { if (live) setState(next); }).catch(() => {});
    return () => { live = false; };
  }, [telegram]);

  const toggle = async () => {
    if (busy) return;
    setBusy(true);
    setProblem(null);
    const on = state !== 'on';
    const next = await client().then(async api => on && !await api.askWriteAccess()
      ? 'blocked' as const : api.botReminders(on ? 'on' : 'off', en ? 'en' : 'ru')).catch(() => 'unavailable' as const);
    if (next === 'on' || next === 'off') setState(next);
    else setProblem(next === 'blocked' ? 'denied' : 'failed');
    setBusy(false);
  };

  if (state === 'unavailable') return null;
  const on = state === 'on';
  const hint = problem === 'denied'
    ? (en ? 'Allow the bot to message you, then try again.' : 'Разреши боту писать тебе и попробуй ещё раз.')
    : problem === 'failed'
      ? (en ? 'Could not save. Try again later.' : 'Не удалось сохранить. Попробуй позже.')
      : (en ? 'Energy restored or daily gift waiting. At most one silent message a day.' : 'Энергия восстановлена или ждёт подарок. Не чаще одного тихого сообщения в день.');
  return (
    <button type="button" role="switch" aria-checked={on} aria-busy={busy} disabled={busy} onClick={() => void toggle()}
      data-testid="bot-reminders" className="territory-settings-toggle w-full min-h-11 flex items-center gap-3 rounded-xl border border-white/10 bg-black/30 px-3 py-2.5 text-left disabled:opacity-60">
      <span className="flex-1 min-w-0">
        <span className="block text-sm font-semibold text-white">{en ? 'Bot reminders' : 'Напоминания от бота'}</span>
        <span role="status" className={`block text-[11px] ${problem ? 'text-amber-200' : 'text-gray-400'}`}>{hint}</span>
      </span>
      <span className={`w-11 h-6 shrink-0 rounded-full p-0.5 transition-colors ${on ? 'bg-amber-500' : 'bg-white/15'}`}>
        <span className={`block w-5 h-5 rounded-full bg-white shadow transition-transform ${on ? 'translate-x-5' : ''}`} />
      </span>
    </button>
  );
}
