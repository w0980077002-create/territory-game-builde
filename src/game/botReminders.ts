import { supabase } from './supabase';

export type ReminderState = 'on' | 'off' | 'blocked' | 'unavailable';

/** The server owns consent; any failure reads as "unavailable" and hides or keeps the switch. */
export async function botReminders(action: 'status' | 'on' | 'off', lang: 'ru' | 'en'): Promise<ReminderState> {
  try {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) return 'unavailable';
    const { data, error } = await supabase.functions.invoke('bot-reminders', {
      body: { owner: session.user.id, action, lang, offset: -new Date().getTimezoneOffset() },
    });
    return !error && ['on', 'off', 'blocked'].includes(data?.state) ? data.state : 'unavailable';
  } catch { return 'unavailable'; }
}

/** Telegram's own permission dialog. Old clients rely on the server check instead. */
export function askWriteAccess(): Promise<boolean> {
  const tg = window.Telegram?.WebApp;
  if (!tg?.requestWriteAccess || !tg.isVersionAtLeast?.('6.9')) return Promise.resolve(true);
  return new Promise(resolve => {
    try { tg.requestWriteAccess!(granted => resolve(granted)); } catch { resolve(true); }
  });
}
