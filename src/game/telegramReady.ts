import { useSyncExternalStore } from 'react';

const READY = 'territory-telegram-ready';

/** The Telegram SDK arrived after the game had started without it. */
export const announceTelegramReady = () => { window.dispatchEvent(new Event(READY)); };

const insideTelegram = () => !!window.Telegram?.WebApp?.initData;
function subscribe(update: () => void) {
  window.addEventListener(READY, update);
  return () => window.removeEventListener(READY, update);
}

/** True once Telegram features (Stars, videos, reminders) can be used, also when the SDK comes late. */
export const useTelegramReady = () => useSyncExternalStore(subscribe, insideTelegram);
