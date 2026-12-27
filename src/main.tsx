import { StrictMode, Suspense, lazy } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import './index.css';
import './components/ui/vikingScreenSkin.css';
import './components/ui/territoryOakUnified.css';
import './components/ui/oakScreens.css';
import { LanguageProvider } from '@/game/i18n';
import { captureGameOpen, captureGameEvent } from '@/game/analytics';
import { getTelegramInitData, initTelegramWebApp } from '@/game/telegram';
import { telegramSdkSettled } from '@/game/telegramStart';

const AdminApp = lazy(() => import('@/admin/AdminApp').then((m) => ({ default: m.AdminApp })));
const isAdminRoute =
  window.location.pathname.replace(/\/+$/, '') === '/admin' ||
  window.location.hash === '#admin' ||
  new URLSearchParams(window.location.search).has('admin');

function start() {
  if (!isAdminRoute) {
    // Signed Telegram initData; only an enumerated channel leaves the device.
    let startParam: string | null = null;
    try { startParam = new URLSearchParams(getTelegramInitData()).get('start_param'); } catch { /* No Telegram. */ }
    captureGameOpen(startParam);
    // One generic, anonymous failure signal per session view. Never send
    // exception text, stack traces, URLs, session data or player identifiers.
    let errorCaptured = false;
    const noteError = () => {
      if (errorCaptured) return;
      errorCaptured = true;
      captureGameEvent('territory_client_error');
    };
    window.addEventListener('error', noteError);
    window.addEventListener('unhandledrejection', noteError);
  }

  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      {isAdminRoute ? (
        <Suspense fallback={<div className="min-h-screen bg-slate-950" />}>
          <AdminApp />
        </Suspense>
      ) : (
        <LanguageProvider><App /></LanguageProvider>
      )}
    </StrictMode>
  );
}

// The admin page never asks for fullscreen; it only re-measures the Telegram header on resize.
void telegramSdkSettled(isAdminRoute ? () => window.dispatchEvent(new Event('resize')) : initTelegramWebApp).then(start);
