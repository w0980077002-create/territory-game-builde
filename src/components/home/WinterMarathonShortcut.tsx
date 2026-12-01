import { useEffect, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { useLanguage } from '@/game/i18n';
import { getWinterRaid, WINTER_ART, type WinterRaid } from '@/game/winterMarathon';
import '../winterMarathon.css';

export function WinterMarathonShortcut({ onOpen }: { onOpen: () => void }) {
  const { language } = useLanguage();
  const en = language === 'en';
  const [raid, setRaid] = useState<WinterRaid | null>(null);

  useEffect(() => {
    let mounted = true;
    let pending = false;
    let timer: number;
    const refresh = async () => {
      if (pending || document.visibilityState === 'hidden') return;
      pending = true;
      try {
        const result = await getWinterRaid();
        if (mounted) setRaid(result);
        if (mounted && (result?.active || (!result && Date.now()<Date.parse('2026-12-15T00:00:00+02:00')))) {
          window.clearTimeout(timer);
          timer = window.setTimeout(refresh, 45_000);
        }
      } catch {
        // Leaving the shortcut hidden lets City render when the raid is unavailable.
      } finally {
        pending = false;
      }
    };
    void refresh();
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('online', refresh);
    return () => {
      mounted = false;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('online', refresh);
    };
  }, []);

  if (!raid || (!raid.active && !raid.pending.length && Date.parse(raid.serverNow)-Date.parse(raid.endsAt)>7*86_400_000)) return null;
  return (
    <button type="button" className="winter-entry" onClick={onOpen} data-testid="city-winter-marathon">
      <img src={WINTER_ART} alt="" width="160" height="96" decoding="async" />
      <span>
        <strong>{en ? 'Great Winter Marathon' : 'Великий зимний марафон'}</strong>
        <small>{raid.pending.length ? (en ? 'Gifts to collect' : 'Есть подарки') :
          raid.active ? (en ? 'World boss · Frost Titan' : 'Мировой босс · Морозный титан') :
            (en ? 'Marathon results' : 'Итоги марафона')}</small>
      </span>
      <ChevronRight size={18} aria-hidden />
    </button>
  );
}
