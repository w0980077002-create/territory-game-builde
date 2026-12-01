import { useEffect, useRef, useState } from 'react';
import { adminCall } from '@/admin/api';

type Status = { slot: number; enabled: boolean };
const action = 'bots_winter_marathon_auto';

export function WinterTesterControl({ slot }: { slot: number }) {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const flight = useRef(false);

  useEffect(() => {
    let mounted = true;
    void adminCall<Status>(action, { slot }).then(result => {
      if (mounted) setEnabled(result.enabled);
    }).catch((reason: Error) => { if (mounted) setError(reason.message); });
    return () => { mounted = false; };
  }, [slot]);

  async function toggle() {
    if (flight.current) return;
    flight.current = true;
    setBusy(true);
    setError('');
    try {
      if (enabled !== null) await adminCall<Status>(action, { slot, enabled: !enabled });
      setEnabled((await adminCall<Status>(action, { slot })).enabled);
    } catch (reason) {
      setEnabled(null);
      setError((reason as Error).message);
    } finally {
      flight.current = false;
      setBusy(false);
    }
  }

  return <div className="rounded-xl border border-sky-700/50 bg-sky-950/20 p-2 space-y-2" data-testid="winter-auto-participation">
    <h3 className="px-1 text-sm font-semibold text-sky-100" id="winter-tester-auto">Морозный титан — автоучастие</h3>
    <p className="px-1 text-xs text-slate-400">До 5 ударов за час с паузой от 60 секунд. Как с Мортарионом: тестер стоит в общем рейтинге, наград не получает.</p>
    {enabled !== null ? <button type="button" role="switch" aria-labelledby="winter-tester-auto"
      aria-checked={enabled} disabled={busy} onClick={() => void toggle()}
      className="flex min-h-11 w-full items-center justify-between rounded-lg border border-slate-700 px-3 text-sm text-slate-100 disabled:opacity-50">
      <span>{enabled ? 'Включено' : 'Выключено'}</span>
      <span aria-hidden="true" className={`rounded-full px-3 py-1 ${enabled ? 'bg-sky-700' : 'bg-slate-800'}`}>{enabled ? 'ВКЛ' : 'ВЫКЛ'}</span>
    </button> : error ? <button type="button" onClick={() => void toggle()} disabled={busy}
      className="min-h-11 px-2 text-sm text-sky-200">Обновить состояние</button> :
      <p className="px-1 text-xs text-slate-400" role="status">Загрузка состояния…</p>}
    {error && <p className="px-1 text-xs text-red-200" role="alert">{error}</p>}
  </div>;
}
