const GOOSE_SUBJECT = 'ПОСТАНОВЛЕНИЕ ВЕРХОВНОГО СУДА TERRITORY №5000';
import { Check, ChevronDown, ChevronRight, Cloud, CloudOff } from 'lucide-react';
import { useStore } from '@/game/store';
import { useGame } from '@/game/actions';
import { DAILY_REWARDS, MAIL, claimDaily, claimMail, dailyStatus, type Reward } from '@/game/progression';
import { Modal } from '@/components/ui/Modal';
import { Currency } from '@/components/ui/Currency';
import { RewardLootStrip } from '@/components/ui/RewardLootStrip';
import { useLive, claimMailGrant, getClaimedMailHistory, getUnseenHalloweenFinalMail, acknowledgeHalloweenFinalMail, type ClaimedMailGrant } from '@/game/live';
import './mailVisuals.css';
import { mailRewardVisuals } from '@/game/mailRewardVisuals';
import { MortarionOwnerTestChestPreview, MORTARION_OWNER_TEST_MAIL_ID } from '@/components/MortarionOwnerTestChestPreview';
import { HALLOWEEN_FINAL_SUBJECT, localizedHalloweenMail } from '@/game/halloweenMailLocalization';
import { getFollowerArt } from '@/game/combatArt';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useLanguage } from '@/game/i18n';
import { CITY_BACKGROUND_KEY, initialCityBackground, type CityBackground } from '@/components/home/LiveCityBackdrop';
import { hapticsEnabled, setHapticsEnabled } from '@/game/hapticPreference';
import './settingsJourney.css';
import { BotRemindersToggle } from '@/components/home/BotRemindersToggle';

export type SaveStatus = 'saved' | 'saving' | 'error';

function RewardLine({ reward, size = 16 }: { reward: Reward; size?: number }) {
  const { language } = useLanguage();
  return <span className="territory-reward-line" data-icon-size={size}>
    <RewardLootStrip reward={reward} language={language}/>
  </span>;
}

export function DailySheet({ onClose, notify }: { onClose: () => void; notify: (t: string) => void }) {
  const { t, language } = useLanguage();
  const state = useStore(useGame);
  const { claimedToday, dayIndex } = dailyStatus(state);
  const todayReward = DAILY_REWARDS[dayIndex];

  const claim = () => {
    const next = claimDaily(useGame.get());
    if (!next) return;
    useGame.set(next);
    notify(language === 'en' ? 'Daily reward claimed' : 'Ежедневная награда получена');
  };

  return (
    <Modal title={t('dailyRewards')} icon="/ic-daily.webp" onClose={onClose}>
      <section className="territory-daily-feature" data-testid="daily-current-reward" aria-label={language === 'en' ? 'Today’s reward' : 'Сегодняшняя награда'}>
        <img src={import.meta.env.BASE_URL + 'ic-daily.webp'} alt="" className="territory-daily-feature__art" />
        <div className="territory-daily-feature__content">
          <span className="territory-daily-feature__kicker">{language === 'en' ? 'YOUR HERO’S DAILY GIFT' : 'ПОДАРОК ТВОЕМУ ГЕРОЮ'}</span>
          <strong>{language === 'en' ? `Day ${dayIndex + 1} of 7` : `День ${dayIndex + 1} из 7`}</strong>
          <RewardLootStrip reward={todayReward} language={language}/>
          <p>{claimedToday ? (language === 'en' ? 'Already collected today' : 'Сегодня уже получено') : (language === 'en' ? 'Available to collect now' : 'Можно получить сейчас')}</p>
        </div>
      </section>
      <p className="text-xs text-gray-300 mb-3 leading-relaxed">{t('dailyRewardsHint')}</p>
      <div className="territory-daily-rewards grid grid-cols-4 gap-2 mb-4" aria-label={language === 'en' ? 'Seven-day gift calendar' : 'Календарь подарков на семь дней'}>
        {DAILY_REWARDS.map((r, i) => {
          const done = claimedToday ? i <= dayIndex : i < dayIndex;
          const current = i === dayIndex && !claimedToday;
          return (
            <div
              key={i}
              className={`territory-daily-card relative rounded-xl border p-1.5 flex flex-col items-center gap-1 min-h-[76px] ${
                i === 6 ? 'col-span-2' : ''
              } ${current ? 'border-amber-400/80 bg-amber-500/10 shadow-[0_0_12px_rgba(251,191,36,0.25)]' : done ? 'border-emerald-500/30 bg-emerald-500/5' : 'border-white/10 bg-black/30'}`}
            >
              <span className="territory-daily-card__day text-[10px] font-bold text-gray-300">{t('day')} {i + 1}</span>
              <RewardLine reward={r} size={14} />
              {done && (
                <span className="absolute top-1 right-1 w-4 h-4 rounded-full bg-emerald-500 flex items-center justify-center">
                  <Check className="w-3 h-3 text-white" />
                </span>
              )}
            </div>
          );
        })}
      </div>
      <button onClick={claim} disabled={claimedToday} className="btn-primary w-full disabled:opacity-50 disabled:cursor-not-allowed">
        {claimedToday ? t('alreadyClaimedToday') : `${t('claimDayReward')} ${dayIndex + 1}`}
      </button>
    </Modal>
  );
}

/** Compact inbox for the dedicated Messages screen; never overlays the city. */
export function MailInbox({ notify, onCompanions }: { notify: (t: string) => void; onCompanions?: () => void }) {
  const { t, language } = useLanguage();
  const state = useStore(useGame);
  const { mail: adminMail } = useStore(useLive);
  const [claiming, setClaiming] = useState<string | null>(null);
  const [tab, setTab] = useState<'new' | 'received'>('new');
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [history, setHistory] = useState<ClaimedMailGrant[]>([]);
  const [unseenHalloweenFinal, setUnseenHalloweenFinal] = useState<ClaimedMailGrant | null>(null);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [historyError, setHistoryError] = useState(false);
  const [historyHasMore, setHistoryHasMore] = useState(false);
  const historyRequest = useRef(0);
  const failedHistoryOffset = useRef(0);
  const claimInFlight = useRef(false);

  const loadHistory = useCallback(async (offset = 0) => {
    const request = ++historyRequest.current;
    setHistoryLoading(true);
    setHistoryError(false);
    try {
      const result = await getClaimedMailHistory(offset);
      if (request !== historyRequest.current) return;
      setHistory((previous) => offset === 0 ? result.letters : [
        ...previous,
        ...result.letters.filter((letter) => !previous.some((old) => old.id === letter.id)),
      ]);
      setHistoryHasMore(result.hasMore);
    } catch {
      if (request === historyRequest.current) {
        failedHistoryOffset.current = offset;
        setHistoryError(true);
      }
    } finally {
      if (request === historyRequest.current) setHistoryLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadHistory();
    return () => { historyRequest.current += 1; };
  }, [loadHistory]);

  useEffect(() => {
    let active = true;
    void getUnseenHalloweenFinalMail()
      .then((letter) => { if (active) setUnseenHalloweenFinal(letter); })
      .catch(() => { /* Keep the ordinary archive available if final-mail RPC is offline. */ });
    return () => { active = false; };
  }, []);

  /** A previously claimed TOP20 prize should be announced as a NEW letter
   * once, without claiming its valuable payload a second time.
   */
  const acknowledgeFinal = async (id: string) => {
    if (!unseenHalloweenFinal || unseenHalloweenFinal.id !== id || claiming) return;
    setClaiming(id);
    try {
      const ok = await acknowledgeHalloweenFinalMail(id);
      if (!ok) throw new Error('final_mail_not_acknowledged');
      setUnseenHalloweenFinal(null);
      setTab('received');
      setExpandedId(`admin:${id}`);
      void loadHistory();
      notify(language === 'en' ? 'Halloween letter read. Rewards were already credited.' : 'Поздравление прочитано. Награды уже зачислены.');
    } catch {
      notify(language === 'en' ? 'Could not mark letter as read.' : 'Не удалось отметить письмо прочитанным.');
    } finally {
      setClaiming(null);
    }
  };

  const claimAdmin = async (id: string) => {
    if (claimInFlight.current) return;
    claimInFlight.current = true;
    setClaiming(id);
    try {
      const ok = await claimMailGrant(id);
      if (ok) {
        void import('@/game/goose/api').then(({ refreshGoose }) => refreshGoose()).catch(() => {});
        // A not-yet-claimed companion-only finale was already read via the
        // normal claim action; do not show that same letter as New again.
        if (adminMail.some((mail) => mail.id === id && mail.subject === HALLOWEEN_FINAL_SUBJECT)) {
          void acknowledgeHalloweenFinalMail(id).catch(() => {
            /* Claim already succeeded; an ack error must never roll back a prize. */
          });
        }
        setTab('received');
        setExpandedId(`admin:${id}`);
        void loadHistory();
      }
      notify(ok ? t('claimLetterRewardOk') : t('claimLetterRewardFail'));
    } catch {
      notify(t('claimLetterRewardFail'));
    } finally {
      claimInFlight.current = false;
      setClaiming(null);
    }
  };

  const claim = (id: string) => {
    const next = claimMail(useGame.get(), id);
    if (!next) return;
    useGame.set(next);
    setTab('received');
    setExpandedId(`game:${id}`);
    notify(language === 'en' ? 'Mail gift claimed' : 'Подарок из письма получен');
  };

  const received = tab === 'received';
  const shownAdminMail = received
    ? history.filter((m) => m.id !== unseenHalloweenFinal?.id)
    : unseenHalloweenFinal ? [unseenHalloweenFinal, ...adminMail.filter((m) => m.id !== unseenHalloweenFinal.id)] : adminMail;
  const shownGameMail = MAIL.filter((letter) => state.mailClaimed.includes(letter.id) === received);
  const newCount = adminMail.length + (unseenHalloweenFinal ? 1 : 0) + MAIL.filter((letter) => !state.mailClaimed.includes(letter.id)).length;

  return (
    <section className="territory-mail space-y-1.5" aria-label={language === 'en' ? 'Messages' : 'Сообщения'}>
        <div className="territory-mail__tabs flex gap-1.5" role="tablist" aria-label={language === 'en' ? 'Mail folders' : 'Разделы почты'}>
          <button type="button" role="tab" aria-selected={!received} onClick={() => setTab('new')}
            className={`min-h-11 rounded-md border px-3 py-2 text-[11px] font-semibold transition-colors ${!received ? 'border-sky-400/60 bg-sky-500/20 text-sky-100' : 'border-white/10 bg-black/20 text-gray-400'}`}>
            {language === 'en' ? 'New' : 'Новые'} {newCount > 0 ? `(${newCount})` : ''}
          </button>
          <button type="button" role="tab" aria-selected={received} onClick={() => setTab('received')}
            className={`rounded-md border px-2 py-1 text-[11px] font-semibold transition-colors ${received ? 'border-sky-400/60 bg-sky-500/20 text-sky-100' : 'border-white/10 bg-black/20 text-gray-400'}`}>
            {language === 'en' ? 'Received' : 'Полученные'}
          </button>
        </div>
        {received && historyLoading && history.length === 0 && (
          <p className="py-2 text-center text-xs text-gray-400">{t('loading')}</p>
        )}
        {received && historyError && (
          <div className="rounded-md border border-red-400/25 bg-red-500/10 p-2 text-center text-xs text-red-200">
            <p>{language === 'en' ? 'Could not load mail history.' : 'Не удалось загрузить историю писем.'}</p>
            <button type="button" className="mt-2 min-h-11 rounded-lg border border-amber-400/60 bg-amber-500/20 px-4 py-2 font-bold text-amber-100" onClick={() => void loadHistory(failedHistoryOffset.current)}>
              {language === 'en' ? 'Try again' : 'Повторить'}
            </button>
          </div>
        )}
        {shownAdminMail.map((m) => {
          const rewards = mailRewardVisuals(m.payload);
          const copy = localizedHalloweenMail(m, language);
          const expanded = expandedId === `admin:${m.id}`;
          const previouslyClaimedFinal = !received && unseenHalloweenFinal?.id === m.id;
          return (
            <article key={m.id} className={`territory-mail__letter rounded-lg border ${received ? 'border-white/10 bg-black/20' : 'border-sky-400/30 bg-sky-500/5'}`}>
              <button type="button" className="flex min-h-11 w-full items-center gap-2 px-2 py-2 text-left" aria-expanded={expanded} onClick={() => setExpandedId(expanded ? null : `admin:${m.id}`)}>
                <img src={import.meta.env.BASE_URL + 'ic-mail.webp'} alt="" className="h-5 w-5 shrink-0 object-contain" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[11px] font-bold text-white">{copy.subject}</span>
                  <span className="block truncate text-[9px] text-slate-400">{t('administration')}{received ? ` · ${new Date((m as ClaimedMailGrant).claimed_at).toLocaleDateString(language === 'en' ? 'en-US' : 'ru-RU')}` : ''}</span>
                </span>
                {expanded ? <ChevronDown className="h-3.5 w-3.5 text-amber-200" /> : <ChevronRight className="h-3.5 w-3.5 text-slate-400" />}
              </button>
              {expanded && <div className="border-t border-white/10 px-2 pb-2 pt-1.5">
              <p className="text-[11px] text-gray-300 leading-snug mb-2 whitespace-pre-line break-words">{copy.body}</p>
              {m.id === MORTARION_OWNER_TEST_MAIL_ID && <MortarionOwnerTestChestPreview inventory={state.inventory} en={language === 'en'}/>}
              {previouslyClaimedFinal && <p className="mb-1 text-[10px] font-semibold text-emerald-200">
                {language === 'en' ? 'Your rewards are already in your inventory. This is your final celebration letter.' : 'Все награды уже начислены. Это итоговое поздравление — повторно получать подарки не нужно.'}
              </p>}
              {received && <p className="mb-1 text-[9px] text-gray-500">
                {language === 'en' ? 'Claimed' : 'Получено'}: {new Date((m as ClaimedMailGrant).claimed_at).toLocaleDateString(language === 'en' ? 'en-US' : 'ru-RU')}
              </p>}
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                {(rewards.length > 0 || m.subject === HALLOWEEN_FINAL_SUBJECT || m.subject === GOOSE_SUBJECT) && (
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1" aria-label={language === 'en' ? 'Mail rewards' : 'Награды письма'}>
                    {m.subject === HALLOWEEN_FINAL_SUBJECT && (
                      <span className="territory-mail__reward inline-flex shrink-0 items-center gap-0.5 rounded border border-purple-400/35 bg-violet-800/20 px-1 py-0.5 text-[10px] font-bold text-amber-50" title={language === 'en' ? 'Epic Pumpkin Witch · Level 100 — server entitlement' : 'Эпическая Тыквенная ведьма · уровень 100 — серверная награда'} aria-label={language === 'en' ? 'Epic Pumpkin Witch: 1' : 'Эпическая Тыквенная ведьма: 1'}>
                        <img src={getFollowerArt('follower_pumpkin_witch_2026')} alt="" width={20} height={20} className="h-5 w-5 shrink-0 object-contain" />
                        <span>×1</span>
                      </span>
                    )}
                    {m.subject === GOOSE_SUBJECT && <span className="territory-mail__reward text-[10px] text-amber-100"><img className="inline h-7 w-7 object-contain" src={getFollowerArt('follower_goose_obnimus')} alt="" />{language === 'en' ? 'Goose Hugger ×1 · Advocate of 5,000 victories' : 'Гусь-Обнимусь ×1 · Адвокат 5000 побед'}</span>}
                    {rewards.map((reward) => {
                      const name = language === 'en' ? reward.nameEn : reward.name;
                      return (
                        <span
                          key={reward.key}
                          className="territory-mail__reward inline-flex shrink-0 items-center gap-0.5 rounded border border-amber-300/15 bg-black/20 px-1 py-0.5 text-[10px] font-bold text-amber-50 tabular-nums"
                          title={name}
                          aria-label={`${name}: ${reward.amount}`}
                        >
                          <img src={import.meta.env.BASE_URL + reward.image} alt="" width={15} height={15} className="h-[15px] w-[15px] shrink-0 object-contain" />
                          <span>×{reward.amount.toLocaleString(language === 'en' ? 'en-US' : 'ru-RU')}</span>
                        </span>
                      );
                    })}
                  </div>
                )}
                {m.subject === GOOSE_SUBJECT && state.gooseCompanionVerified && onCompanions && <button type="button" className="min-h-11 px-3 rounded-lg bg-amber-600 text-[11px] font-bold" onClick={onCompanions}>{language === 'en' ? 'View companion' : 'Посмотреть спутника'}</button>}
                {received ? (
                  <span className="shrink-0 text-[10px] text-emerald-300">✓ {t('claimed')}</span>
                ) : previouslyClaimedFinal ? (
                  <button type="button" onClick={() => void acknowledgeFinal(m.id)} disabled={claiming === m.id}
                    className="shrink-0 min-h-11 px-3 rounded-lg text-[11px] font-bold bg-amber-400 text-black disabled:opacity-50">
                    {claiming === m.id ? '...' : language === 'en' ? 'Read' : 'Прочитано'}
                  </button>
                ) : (
                  <button
                    onClick={() => void claimAdmin(m.id)}
                    disabled={claiming === m.id}
                    className="shrink-0 min-h-11 px-3 rounded-lg text-[11px] font-bold bg-sky-400 text-black disabled:opacity-50 transition-colors"
                  >
                    {claiming === m.id ? '...' : m.subject === HALLOWEEN_FINAL_SUBJECT && rewards.length === 0 ? (language === 'en' ? 'Acknowledge' : 'Прочитано') : t('claimReward')}
                  </button>
                )}
              </div>
              </div>}
            </article>
          );
        })}
        {shownGameMail.map((l) => {
          const claimed = state.mailClaimed.includes(l.id);
          const expanded = expandedId === `game:${l.id}`;
          return (
            <article key={l.id} className={`territory-mail__letter rounded-lg border ${claimed ? 'border-white/10 bg-black/20' : 'border-amber-500/25 bg-black/30'}`}>
              <button type="button" className="flex min-h-11 w-full items-center gap-2 px-2 py-2 text-left" aria-expanded={expanded} onClick={() => setExpandedId(expanded ? null : `game:${l.id}`)}>
                <img src={import.meta.env.BASE_URL + 'ic-mail.webp'} alt="" className="h-5 w-5 shrink-0 object-contain" />
                <span className="min-w-0 flex-1"><span className="block truncate text-[11px] font-bold text-white">{l.title}</span><span className="block truncate text-[9px] text-slate-400">{l.from}</span></span>
                {expanded ? <ChevronDown className="h-3.5 w-3.5 text-amber-200" /> : <ChevronRight className="h-3.5 w-3.5 text-slate-400" />}
              </button>
              {expanded && <div className="border-t border-white/10 px-2 pb-2 pt-1.5">
              <p className="text-[11px] text-gray-400 leading-snug mb-2">{l.body}</p>
              <div className="flex items-center justify-between gap-1.5">
                <RewardLine reward={l.reward} size={13} />
                <button
                  onClick={() => claim(l.id)}
                  disabled={claimed}
                  className="shrink-0 min-h-11 px-3 rounded-lg text-[11px] font-bold bg-amber-500 text-black disabled:bg-white/10 disabled:text-gray-400 transition-colors"
                >
                  {claimed ? t('claimed') : t('claim')}
                </button>
              </div>
              </div>}
            </article>
          );
        })}
        {received && historyHasMore && !historyLoading && !historyError && (
          <button type="button" className="btn-ghost min-h-11 w-full text-xs" onClick={() => void loadHistory(history.length)}>
            {language === 'en' ? 'Show more letters' : 'Показать ещё письма'}
          </button>
        )}
        {received && historyLoading && history.length > 0 && <p className="text-center text-xs text-gray-400">{t('loading')}</p>}
        {!historyLoading && !historyError && shownAdminMail.length === 0 && shownGameMail.length === 0 && (
          <p className="py-2 text-center text-xs text-gray-400">
            {received
              ? (language === 'en' ? 'No received letters yet.' : 'Полученных писем пока нет.')
              : (language === 'en' ? 'No new letters.' : 'Новых писем нет.')}
          </p>
        )}
    </section>
  );
}

function Toggle({ label, hint, on, onChange }: { label: string; hint: string; on: boolean; onChange: () => void }) {
  return (
    <button type="button" role="switch" aria-checked={on} onClick={onChange} className="territory-settings-toggle w-full min-h-11 flex items-center gap-3 rounded-xl border border-white/10 bg-black/30 px-3 py-2.5 text-left">
      <span className="flex-1 min-w-0">
        <span className="block text-sm font-semibold text-white">{label}</span>
        <span className="block text-[11px] text-gray-400">{hint}</span>
      </span>
      <span className={`w-11 h-6 rounded-full p-0.5 transition-colors ${on ? 'bg-amber-500' : 'bg-white/15'}`}>
        <span className={`block w-5 h-5 rounded-full bg-white shadow transition-transform ${on ? 'translate-x-5' : ''}`} />
      </span>
    </button>
  );
}

export function SettingsSheet({ onClose, saveStatus, cityMotion, onToggleCityMotion, cityBackground, onCityBackgroundChange }: {
  onClose: () => void;
  saveStatus: SaveStatus;
  cityMotion: boolean;
  onToggleCityMotion: () => void;
  cityBackground?: CityBackground;
  onCityBackgroundChange?: (background: CityBackground) => void;
}) {
  const { t, language } = useLanguage();
  const { settings } = useStore(useGame);
  const [vibrationEnabled, setVibrationEnabled] = useState(hapticsEnabled);
  const toggleVibration = () => {
    const next = !vibrationEnabled;
    setHapticsEnabled(next);
    setVibrationEnabled(next);
  };
  const [localBackground, setLocalBackground] = useState<CityBackground>(initialCityBackground);
  const selectedBackground = cityBackground ?? localBackground;
  const update = (patch: Partial<typeof settings>) => useGame.set((s) => ({ ...s, settings: { ...s.settings, ...patch } }));
  const pickBackground = (background: CityBackground) => {
    if (onCityBackgroundChange) onCityBackgroundChange(background);
    else {
      setLocalBackground(background);
      try { window.localStorage.setItem(CITY_BACKGROUND_KEY, background); } catch { /* device settings may be blocked */ }
    }
  };
  const taps = useRef({ count: 0, last: 0 });

  const secretTap = () => {
    const now = Date.now();
    taps.current.count = now - taps.current.last < 600 ? taps.current.count + 1 : 1;
    taps.current.last = now;
    if (taps.current.count >= 5) {
      // GitHub Pages hosts this mini-app under /territory-game-builde/.
      // A root-level /admin path is a GitHub 404. Keep the current path
      // and use the admin hash supported by src/main.tsx instead.
      window.location.hash = 'admin';
      window.location.reload();
    }
  };

  return (
    <Modal title={t('settings')} icon="/ic-settings.webp" onClose={onClose}>
      <div className="territory-settings space-y-3">
        <section className="territory-settings-group" aria-label={language === 'en' ? 'Combat controls' : 'Управление боем'}>
          <h3 className="territory-settings-heading"><img src={import.meta.env.BASE_URL + 'ic-arena-viking.webp'} alt="" />{language === 'en' ? 'Combat controls' : 'Управление боем'}</h3>
        <Toggle label={t('battleSpeed')} hint={t('speedHint')} on={settings.speed === 2} onChange={() => update({ speed: settings.speed === 2 ? 1 : 2 })} />
        <Toggle label={t('autoBattle')} hint={t('autoBattleHint')} on={settings.auto} onChange={() => update({ auto: !settings.auto })} />
        </section>
        <section className="territory-settings-group" aria-label={language === 'en' ? 'Device comfort and scenery' : 'Комфорт и оформление'}>
          <h3 className="territory-settings-heading"><img src={import.meta.env.BASE_URL + 'ic-settings.webp'} alt="" />{language === 'en' ? 'Comfort and scenery' : 'Комфорт и оформление'}</h3>
        <Toggle label={language === 'en' ? 'Telegram vibration' : 'Вибрация Telegram'}
          hint={language === 'en' ? 'Combat hits, crafting feedback and prize wheel ticks. Saved on this device.' : 'Удары, кузница и колесо удачи. Настройка сохраняется на этом устройстве.'}
          on={vibrationEnabled} onChange={toggleVibration} />
        <BotRemindersToggle />
        <Toggle label={language === 'en' ? 'Living city' : 'Живой город'} hint={language === 'en' ? 'Animated ships, waterfalls and fire. Disable to save battery.' : 'Движение кораблей, водопадов и огня. Можно отключить для экономии заряда.'} on={cityMotion} onChange={onToggleCityMotion} />
        <div className="rounded-xl border border-amber-500/25 bg-black/30 p-2.5">
          <p className="mb-1 text-sm font-bold text-amber-100">{language === 'en' ? 'City background' : 'Фон города'}</p>
          <p className="mb-2 text-[11px] text-gray-400">{language === 'en' ? 'Choose your scenery. Your original background remains available.' : 'Выбери фон по вкусу. Наш прежний фон никуда не исчезнет.'}</p>
          <div className="grid grid-cols-2 gap-2">
            {(['winter', 'classic', 'sunlit'] as const).map((background) => {
              const active = selectedBackground === background;
              const title = background === 'winter'
                ? (language === 'en' ? 'Winter peaks' : 'Ледяные вершины')
                : background === 'classic'
                  ? (language === 'en' ? 'Classic harbour' : 'Родная гавань')
                  : (language === 'en' ? 'Sunny coast' : 'Солнечный берег');
              return (
                <button
                  key={background}
                  type="button"
                  onClick={() => pickBackground(background)}
                  aria-pressed={active}
                  className={`relative overflow-hidden rounded-lg border-2 text-left transition-colors active:scale-[0.98] ${active ? 'border-amber-300 bg-amber-500/15' : 'border-white/15 bg-black/30'}`}
                >
                  <img
                    src={`${import.meta.env.BASE_URL}assets/territory/scenes/${background === 'winter' ? 'winter-cliff-approved.webp' : background === 'classic' ? 'live-city-bg.webp' : 'sunlit-harbor.webp'}`}
                    alt=""
                    loading="lazy"
                    className="h-[82px] w-full object-cover object-center"
                  />
                  <span className="flex min-h-8 items-center justify-between gap-1 px-1.5 py-1 text-[11px] font-bold text-amber-50">
                    <span className="truncate">{title}</span>
                    {active && <Check className="h-3.5 w-3.5 shrink-0 text-emerald-300" aria-hidden="true" />}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
        </section>
        <p className="territory-settings-note">{language === 'en' ? 'Combat options use your existing game save. Vibration, city motion and scenery are local to this device.' : 'Настройки боя сохраняются с игрой. Вибрация, движение и фон города — только на этом устройстве.'}</p>
        <div onClick={secretTap} className="flex items-center gap-2 rounded-xl border border-white/10 bg-black/30 px-3 py-2.5 text-sm select-none">
          {saveStatus === 'error' ? <CloudOff className="w-4 h-4 text-red-400" /> : <Cloud className={`w-4 h-4 ${saveStatus === 'saving' ? 'text-gray-400 animate-pulse' : 'text-emerald-400'}`} />}
          <span className="text-gray-300">
            {saveStatus === 'error' ? t('saveRetry') : saveStatus === 'saving' ? t('savingProgress') : t('progressSaved')}
          </span>
        </div>
      </div>
    </Modal>
  );
}

export function StonesSheet({ onClose, onShop, onDaily }: { onClose: () => void; onShop: () => void; onDaily: () => void }) {
  const { t } = useLanguage();
  const stones = useStore(useGame).battleStones;
  return (
    <Modal title={t('battleStones')} icon="/battle-stone.webp" onClose={onClose}>
      <div className="flex items-center justify-center gap-2 mb-3">
        <Currency kind="stones" value={stones} size={36} className="text-2xl text-white" />
      </div>
      <p className="text-xs text-gray-400 leading-relaxed mb-3 text-center">
        {t('stonesExplain')}
      </p>
      <ul className="text-xs text-gray-300 space-y-1.5 mb-4">
        <li className="rounded-lg bg-black/30 border border-white/10 px-3 py-2">{t('dailyLoginReward')}</li>
        <li className="rounded-lg bg-black/30 border border-white/10 px-3 py-2">{t('dailyQuests')}</li>
        <li className="rounded-lg bg-black/30 border border-white/10 px-3 py-2">{t('shopResources')}</li>
      </ul>
      <div className="grid grid-cols-2 gap-2">
        <button onClick={onDaily} className="btn-ghost">{t('dailyRewardButton')}</button>
        <button onClick={onShop} className="btn-primary">{t('toShop')}</button>
      </div>
    </Modal>
  );
}
