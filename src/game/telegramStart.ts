import { getTelegramWebApp } from './telegram';
import { announceTelegramReady } from './telegramReady';

/** Longer than a normal load of the SDK, shorter than a player's patience. */
const SDK_WAIT_MS = 4000;

type NativeBridge = { postEvent?: (event: string, data: string) => void };

/** Without the SDK nobody tells Telegram that the game is on screen. */
function announceWithoutSdk() {
  const bridge = (window as { TelegramWebviewProxy?: NativeBridge }).TelegramWebviewProxy;
  try {
    bridge?.postEvent?.('web_app_ready', '{}');
    bridge?.postEvent?.('web_app_expand', '{}');
  } catch { /* The game works in the unexpanded sheet too. */ }
}

/**
 * Waits for the Telegram SDK, but never lets telegram.org keep the player on an empty screen.
 * `onLate` runs when the SDK arrives after the game has started without it.
 */
export function telegramSdkSettled(onLate?: () => void): Promise<void> {
  const script = document.getElementById('telegram-sdk') as HTMLScriptElement | null;
  if (getTelegramWebApp() || !script) return Promise.resolve();
  return new Promise((resolve) => {
    let started = false;
    const start = () => {
      if (started) return;
      started = true;
      clearTimeout(timer);
      if (!getTelegramWebApp()) announceWithoutSdk();
      resolve();
    };
    const timer = window.setTimeout(start, SDK_WAIT_MS);
    script.addEventListener('error', start);
    script.addEventListener('load', () => {
      if (!started) return start();
      onLate?.();
      announceTelegramReady();
    });
    if (script.dataset.failed) start();
  });
}
