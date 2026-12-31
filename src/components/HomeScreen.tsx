import './home/cityCharacterMotion.css';
import './home/cityVisualClarity.css';
import { lazy, Suspense, useState, type ReactNode } from 'react';
import { ChevronRight, Repeat, Crown, Lock } from 'lucide-react';
import { useStore } from '@/game/store';
import { selectedFollower } from '@/game/followers';
import { useGame, useArena, useAccount } from '@/game/actions';
import { generateChapter, getComputedStats, HERO_MAX_LEVEL } from '@/game/engine';
import { beltContext } from '@/game/belt';
import { getAppearanceIcon } from '@/game/appearance';
import { MAIL, blessingReady, claimBlessing, dailyStatus } from '@/game/progression';
import type { AuthUser } from '@/game/auth';
import type { QuestAlerts } from '@/game/questAttention';
import { useLive } from '@/game/live';
import type { BattleView } from '@/components/BattleScreen';
import { EquipCells } from '@/components/ui/EquipCells';
import { BeltCells } from '@/components/ui/BeltCells';
import { Currency, formatAmount } from '@/components/ui/Currency';
import { DailySheet, SettingsSheet, StonesSheet, type SaveStatus } from '@/components/home/HomeSheets';
import { LiveCityBackdrop, CITY_MOTION_KEY, CITY_BACKGROUND_KEY, initialCityMotion, initialCityBackground, type CityBackground } from '@/components/home/LiveCityBackdrop';
import { CityLivingHero } from '@/components/home/CityLivingHero';
import { CityLivingFollower } from '@/components/home/CityLivingFollower';
import { CityLivingEnemy } from '@/components/home/CityLivingEnemy';
import { WinterMarathonShortcut } from '@/components/home/WinterMarathonShortcut';
import { MortarionCityShortcut } from '@/components/home/MortarionCityShortcut';
import { useLanguage, localizeText } from '@/game/i18n';
import { SHOW_TOP_LEADERBOARD_SHORTCUT } from '@/game/uiFeatureFlags';
import { getHeroPathDestination, getNextStarterMilestone, getStarterMilestones, shouldShowStarterJourney } from '@/game/starterJourney';
import { lockedMessage, lockedSections, type GatedSection } from '@/game/sectionUnlocks';

export type HomeTarget = 'vip' | 'shop' | 'forge' | 'arena' | 'quests' | 'hero' | 'leaderboard' | 'professions' | 'auction' | 'friends' | 'messages' | 'events' | 'mortarion' | 'winter-marathon';
// All five follower images use 512x512 canvases but have different amounts of
// transparent space above the character. Normalize visible silhouettes in the
// home city without changing original artwork, combat sprites or player saves.
const HOME_FOLLOWER_ART_SCALE: Readonly<Record<string, number>> = {
  follower_1: 1.00, // Loyal shield: tall silhouette
  follower_2: 1.42, // Northern warrior: short wide silhouette
  follower_3: 1.40, // Forest healer: extra transparent top
  follower_4: 1.14, // Moon hunter: taller silhouette
  follower_5: 1.48, // Rune mage: most top padding
};


interface Props {
  user: AuthUser;
  saveStatus: SaveStatus;
  questAlerts: QuestAlerts;
  onOpen: (to: HomeTarget) => void;
  onBattle: (view: BattleView, autoStart?: boolean) => void;
  onInventory: (tab: 'items' | 'equipment') => void;
  notify: (text: string) => void;
  onLocked: (section: GatedSection, text: string) => void;
}

type Sheet = 'daily' | 'settings' | 'stones' | null;

function SideButton({ icon, label, onClick, badge, locked }: { icon: string; label: string; onClick: () => void; badge?: boolean; locked?: string }) {
  const isVikingFeatureIcon = /\/ic-(?:auction|professions|arena)-viking\.webp$/.test(icon);
  return (
    <button onClick={onClick} className="home-side group" aria-label={locked ?? label} data-locked={locked ? 'true' : undefined}>
      <img src={icon} alt="" draggable={false} className={`${isVikingFeatureIcon ? 'w-[90%] max-h-[60%]' : 'w-[80%] max-h-[54%]'} object-contain drop-shadow-[0_2px_4px_rgba(0,0,0,0.85)] saturate-125 transition-transform duration-200 group-hover:scale-110`} />
      <span className="text-[clamp(8px,2.4vw,10px)] leading-[1.04] font-extrabold tracking-[-0.02em] text-amber-50 text-center whitespace-normal break-words hyphens-auto line-clamp-2 max-w-full px-px [text-shadow:0_1px_2px_#000,0_0_4px_rgba(0,0,0,0.95)]">{label}</span>
      {locked
        ? <span aria-hidden="true" className="section-lock"><Lock className="w-2.5 h-2.5" strokeWidth={3} /></span>
        : badge && <span className="absolute top-0.5 right-0.5 w-2.5 h-2.5 rounded-full bg-red-500 border border-black animate-pulse" />}
    </button>
  );
}

function HudIcon({ icon, label, onClick, badge }: { icon: string; label: string; onClick: () => void; badge?: number }) {
  return (
    <button onClick={onClick} aria-label={label} className="hud-utility-button relative w-8 h-8 rounded-lg border border-amber-300/55 bg-gradient-to-b from-[#3d3019]/90 to-[#080b11]/95 backdrop-blur-sm flex items-center justify-center active:scale-90 transition-transform">
      <img src={icon} alt="" className="w-6 h-6 object-contain" />
      {!!badge && <span className="absolute -top-1 -right-1 min-w-4 h-4 px-1 rounded-full bg-red-500 text-[9px] font-bold text-white flex items-center justify-center">{badge}</span>}
    </button>
  );
}

function Orb({ tone, value, label }: { tone: 'hp' | 'energy'; value: string; label: string }) {
  const fill = tone === 'hp' ? 'from-red-400 via-red-600 to-red-950' : 'from-sky-300 via-blue-600 to-blue-950';
  return (
    <div className="relative w-[52px] h-[52px] shrink-0 rounded-full p-[3px] bg-gradient-to-b from-amber-300 via-amber-700 to-amber-950 shadow-[0_3px_8px_rgba(0,0,0,0.6)]">
      <div className={`w-full h-full rounded-full bg-gradient-to-b ${fill} flex flex-col items-center justify-center overflow-hidden relative`}>
        <span className="absolute top-1 left-2 w-4 h-2 rounded-full bg-white/35 blur-[1px]" />
        <span className="text-[10px] font-bold text-white tabular-nums leading-none [text-shadow:0_1px_2px_#000]">{value}</span>
        <span className="text-[8px] font-semibold text-white/80 leading-tight">{label}</span>
      </div>
    </div>
  );
}

function ControlButton({ active, label, onClick, children, className = '' }: { active?: boolean; label: string; onClick: () => void; children: ReactNode; className?: string }) {
  return (
    <button
      onClick={onClick}
      aria-label={label}
      aria-pressed={active}
      className={`${className} relative w-10 h-10 shrink-0 rounded-xl border flex items-center justify-center font-bold text-sm transition-all active:scale-90 ${
        active ? 'border-amber-300 bg-gradient-to-b from-amber-500/50 to-amber-800/60 text-white shadow-[0_0_10px_rgba(251,191,36,0.35)]' : 'border-amber-400/25 bg-black/60 text-amber-100/80'
      }`}
    >
      {children}
    </button>
  );
}

const Midnight = typeof import.meta.env === 'undefined' ? null : import.meta.env.VITE_MIDNIGHT_2027 === 'preview'
  ? lazy(() => import('./midnight/Midnight')) : null;

export function HomeScreen({ user, saveStatus, questAlerts, onOpen, onBattle, onInventory, notify, onLocked }: Props) {
  const state = useStore(useGame);
  const arena = useStore(useArena);
  const account = useStore(useAccount);
  const remainingVip = Math.max(0,account.vipRemaining-(performance.now()-account.vipCheckedAt));
  const vip = Math.max(account.permanentVip,remainingVip>0?account.vip:0);
  const [sheet, setSheet] = useState<Sheet>(null);
  const [cityMotion, setCityMotion] = useState(initialCityMotion);
  const [cityBackground, setCityBackground] = useState(initialCityBackground);
  const { language, setLanguage, t } = useLanguage();

  const { player } = state;
  const chapter = generateChapter(state.currentChapter);
  const wins = Math.min(state.chapterWins, chapter.winsNeeded);
  const bossReady = wins >= chapter.winsNeeded;
  const nextEnemy = bossReady ? chapter.boss : chapter.enemies[wins];
  const stats = getComputedStats(state);
  const follower = selectedFollower(state);
  // A first-time hero needs one unmistakable action, not an intrusive tour.
  // Already active players never see onboarding overlays.
  const firstFightHelp = state.totalBattlesWon === 0;
  const atMaxLevel = player.level >= HERO_MAX_LEVEL;
  const xpPct = atMaxLevel ? 100 : Math.min(100, (player.xp / Math.max(1, player.xpToNext)) * 100);
  const adminMail = useStore(useLive).mail.length;
  const unreadMail = MAIL.filter((l) => !state.mailClaimed.includes(l.id)).length + adminMail;
  const blessReady = blessingReady(state);
  const quest = state.quests.find((q) => !q.claimed && q.current >= q.target) ?? state.quests.find((q) => !q.claimed);
  // A saved-progress guide appears in the existing quest strip, not as a new overlay.
  // Keep veterans' city unchanged and never issue tutorial rewards in the client.
  const starterSteps = shouldShowStarterJourney(state) ? getStarterMilestones(state) : [];
  const starterDone = starterSteps.filter(step => step.done).length;
  const starterNext = getNextStarterMilestone(starterSteps);
  const heroPathDestination = getHeroPathDestination(starterNext, questAlerts.readyCount);
  // Newcomers get one large "what to do now" button. After three wins it also
  // points to the EXISTING daily gift, then to tomorrow's one.
  const daily = dailyStatus(state);
  const giftUnlocked = !!starterNext && state.totalBattlesWon >= 3;
  const giftNow = giftUnlocked && !daily.claimedToday && questAlerts.readyCount === 0;
  const giftTomorrow = giftUnlocked && daily.claimedToday;
  const en = language === 'en';
  const pathTitle = questAlerts.readyCount > 0 ? (en ? 'Claim quest rewards' : 'Забери награду за задание')
    : giftNow ? (en ? 'Collect your daily gift' : 'Забери подарок дня')
      : starterNext ? (en ? starterNext.titleEn : starterNext.titleRu) : '';
  const pathAction = questAlerts.readyCount > 0 || giftNow ? (en ? 'Claim' : 'Забрать')
    : heroPathDestination === 'inventory' ? (en ? 'Equip' : 'Надеть')
      : heroPathDestination === 'shop' ? (en ? 'Shop' : 'В лавку') : (en ? 'Fight' : 'В бой');
  const locked = lockedSections(state, arena);
  const lockText = (section: GatedSection) => locked[section] ? lockedMessage(section, locked[section], en) : undefined;
  /** A closed section explains itself instead of opening. */
  const gated = (section: GatedSection, open: () => void) => () => {
    const text = lockText(section);
    if (text) onLocked(section, text); else open();
  };

  const setSettings = (patch: Partial<typeof state.settings>) => useGame.set((s) => ({ ...s, settings: { ...s.settings, ...patch } }));
  const toggleCityMotion = () => setCityMotion((previous) => {
    const next = !previous;
    try { window.localStorage.setItem(CITY_MOTION_KEY, next ? 'on' : 'off'); } catch { /* storage may be disabled */ }
    return next;
  });
  const chooseCityBackground = (background: CityBackground) => {
    setCityBackground(background);
    try { window.localStorage.setItem(CITY_BACKGROUND_KEY, background); } catch { /* optional device preference */ }
  };

  const bless = () => {
    const next = claimBlessing(useGame.get());
    if (next) {
      useGame.set(next);
      notify(`Благословение: +50% золота в ${next.blessing.charges} боях похода`);
    } else {
      notify(state.blessing.charges > 0 ? `Благословение активно: осталось ${state.blessing.charges}` : 'Благословение уже получено сегодня');
    }
  };

  return (
    <div className="home-game-scene relative h-full w-full overflow-hidden select-none animate-fade-in">
      <LiveCityBackdrop animated={cityMotion} background={cityBackground} />
      <div className="absolute inset-0 pointer-events-none bg-gradient-to-b from-sky-500/[0.05] via-transparent to-amber-500/[0.04]" />
      <div className="absolute inset-x-0 top-0 h-32 bg-gradient-to-b from-black/45 to-transparent pointer-events-none" />
      <div className="absolute inset-x-0 bottom-0 h-[230px] bg-gradient-to-t from-[#0c1d30]/85 via-[#0c1d30]/35 to-transparent pointer-events-none" />

      <div className="home-top-hud absolute inset-x-0 z-20 px-2 flex items-start gap-2">
        <div className="home-profile-chip flex items-center gap-1.5 min-w-0 shrink-0 rounded-2xl border border-amber-300/55 bg-gradient-to-br from-[#17202b]/90 via-[#090d12]/90 to-[#241706]/90 backdrop-blur-sm p-1 pr-2">
          <button type="button" onClick={() => onOpen('hero')}
            className="relative w-11 h-11 rounded-xl overflow-hidden border-2 border-amber-300/90 bg-[#1b1a16] shadow-[0_0_9px_rgba(245,158,11,0.24)] shrink-0 active:scale-95"
            aria-label={t('profile')}>
            <img src={getAppearanceIcon(state.appearance)} alt="" className="w-full h-full object-contain object-top" />
          </button>
          <div className="flex flex-col items-start min-w-0 w-[clamp(74px,23vw,96px)]">
            <button type="button" onClick={() => onOpen('hero')}
              className="block text-[12px] font-bold text-white truncate w-full text-left leading-tight active:text-amber-200"
              title={player.name}>{player.name}</button>
            <div className="flex flex-nowrap items-center gap-1 text-[10px] leading-tight whitespace-nowrap">
              <span className="text-amber-200 font-semibold shrink-0 whitespace-nowrap">{t('level')} {player.level}</span>
              <button type="button" onClick={() => onOpen('vip')} data-testid="city-vip-shortcut"
                aria-label={language === 'en' ? 'Open VIP directly' : 'Открыть VIP сразу'}
                className="inline-flex min-h-7 shrink-0 items-center gap-0.5 px-1.5 rounded-md border border-[#fff2a3] bg-gradient-to-b from-[#ffe7a4] via-[#e7ae4a] to-[#9b581a] text-[#27140a] font-black text-[10px] shadow-[0_2px_0_#422309,inset_0_1px_0_#fffad7] active:scale-95">
                <Crown className="h-3 w-3" strokeWidth={2.8} />VIP {vip}
              </button>
            </div>
          </div>
        </div>

        <div className="home-hud-actions flex-1 min-w-0 flex flex-col items-end gap-1.5">
          <div className="home-wallet-row flex items-center gap-1 w-full justify-end">
            <span className="hud-chip min-w-0"><Currency kind="gold" value={formatAmount(player.gold)} size={20} className="text-[11px] text-white" /></span>
            <span className="hud-chip min-w-0"><Currency kind="gems" value={formatAmount(player.gems)} size={20} className="text-[11px] text-white" /></span>
            <span className="hud-chip min-w-0"><Currency kind="redGems" value={formatAmount(player.redGems)} size={20} className="text-[11px] text-white" /></span>
          </div>
          <div className="flex items-center gap-1.5">
            {SHOW_TOP_LEADERBOARD_SHORTCUT && <HudIcon icon="/ic-trophy.webp" label={t('leaderboard')} onClick={() => onOpen('leaderboard')} />}
            <HudIcon icon="/ic-mail.webp" label={t('messages')} badge={unreadMail} onClick={() => onOpen('messages')} />
            <HudIcon icon="/ic-settings.webp" label={t('settings')} onClick={() => setSheet('settings')} />
            <button type="button" onClick={() => setLanguage(language === 'ru' ? 'en' : 'ru')} aria-label={t('language')} className="h-8 min-w-8 px-1.5 rounded-lg border border-sky-200/65 bg-gradient-to-b from-[#173a54]/95 to-[#08111d]/95 text-[10px] font-black text-sky-100 shadow-[0_0_9px_rgba(56,189,248,0.18)] active:scale-90">{language.toUpperCase()}</button>
          </div>
        </div>
      </div>

      {Midnight && <Suspense fallback={null}><Midnight key={user.id} owner={user.id}/></Suspense>}
      <div className="home-brand-plaque absolute left-1/2 z-10 -translate-x-1/2 pointer-events-none" role="img" aria-label="TERRITORY">
        <img
          className="home-brand-plaque__image"
          src={`${import.meta.env.BASE_URL}assets/territory/ui/city/golden-title-approved.webp`}
          alt=""
          draggable={false}
          decoding="async"
        />
      </div>

      <button
        onClick={() => onBattle('campaign')}
        className="home-chapter absolute z-10 left-1/2 -translate-x-1/2 max-w-[calc(100%-112px)] h-5 flex items-center gap-1.5 rounded-full border border-amber-500/50 bg-gradient-to-b from-[#5a3a1c]/90 to-[#2a1a0c]/90 pl-2 pr-1 shadow-[0_2px_6px_rgba(0,0,0,0.6)] active:scale-95 transition-transform"
        aria-label={language === 'en' ? 'Open campaign' : 'Открыть поход'}
      >
        <span className="shrink-0 text-[9px] font-semibold text-amber-300 leading-none">{language === 'en' ? 'Ch.' : 'Гл.'} {chapter.number}</span>
        <span className="min-w-0 truncate text-[10px] font-bold text-amber-50 leading-none">{localizeText(chapter.title, language)}</span>
        <span className="shrink-0 flex items-center gap-0.5">
          {chapter.enemies.map((e, i) => (
            <span key={e.id} className={`w-1.5 h-1.5 rounded-full border ${i < wins ? 'bg-amber-400 border-amber-200' : 'bg-black/60 border-amber-200/30'}`} />
          ))}
          <img src={chapter.boss.art} alt={language === 'en' ? 'Boss' : 'Босс'} className={`w-3.5 h-3.5 rounded-full object-cover object-top border ${bossReady ? 'border-red-400 animate-pulse' : 'border-white/20 grayscale opacity-70'}`} />
        </span>
      </button>

      {!locked.events && <>
      <WinterMarathonShortcut onOpen={() => onOpen('winter-marathon')} />
      <MortarionCityShortcut onOpen={() => onOpen('mortarion')} />
      </>}

      <div className="home-side-stack absolute z-10 left-1.5 w-[48px] flex flex-col gap-1">
        <SideButton icon="/ic-events.webp" label={t('events')} badge={questAlerts.readyCount > 0} locked={lockText('events')} onClick={gated('events', () => onOpen('events'))} />
        <SideButton icon="/ic-quests.webp" label={t('quests')} badge={questAlerts.count > 0} locked={lockText('quests')} onClick={gated('quests', () => onOpen('quests'))} />
        <SideButton icon="/ic-invite.webp" label={t('friends')} locked={lockText('friends')} onClick={gated('friends', () => onOpen('friends'))} />
      </div>
      <div className="home-side-stack home-side-stack-right absolute z-10 right-1.5 w-[48px] flex flex-col gap-1">
        <SideButton icon="/ic-shop.webp" label={t('shop')} locked={lockText('shop')} onClick={gated('shop', () => onOpen('shop'))} />
        <SideButton icon="/ic-trials.webp" label={t('trials')} locked={lockText('trials')} onClick={gated('trials', () => onBattle('trial'))} />
        <SideButton icon="/ic-arena-viking.webp" label={t('arena')} locked={lockText('arena')} onClick={gated('arena', () => onOpen('arena'))} />
      </div>

      <div className="home-character-stage absolute z-0 left-[14px] right-[14px] flex items-end justify-between gap-2 pointer-events-none">
        <div data-testid="city-follower-slot" className="home-follower-figure home-character-slot relative h-[70%] w-[30%] shrink-0 flex items-end justify-center">
          {follower && (
            <>
              <span aria-hidden="true" className="home-follower-ground-shadow absolute bottom-0 w-[78%] h-[10px] rounded-[50%] bg-black/70 blur-[4px]" />
              <span
                className="home-follower-art-frame absolute inset-x-0 bottom-0 flex items-end justify-center"
                style={{ transform: `scale(${HOME_FOLLOWER_ART_SCALE[follower.id] ?? 1})` }}
              >
                <CityLivingFollower id={follower.id} name={follower.name} />
              </span>
            </>
          )}
        </div>
        <div data-testid="city-hero-slot" className="home-hero-figure home-character-slot relative h-[84%] w-[32%] shrink-0 flex items-end justify-center">
          <span aria-hidden="true" className="absolute bottom-0 w-[85%] h-3 rounded-[50%] bg-black/65 blur-[3px]" />
          <CityLivingHero appearance={state.appearance} name={player.name} />
        </div>
        <button
          onClick={() => onBattle('campaign', true)}
          data-testid="city-enemy-slot"
          className="home-enemy-figure home-character-slot relative h-[68%] w-[26%] shrink-0 flex flex-col items-center justify-end pointer-events-auto group"
          aria-label={`${t('fight')}: ${nextEnemy.name}`}
        >
          {firstFightHelp && (
            <span data-testid="city-first-fight-hint" className="mb-1 mr-9 w-max max-w-[140px] self-end rounded-lg border border-amber-200 bg-amber-500 px-2 py-1 text-center text-[10px] font-black leading-tight text-black shadow-lg shadow-amber-400/40 ring-2 ring-amber-200/50">
              {/* Opaque, wider to the left and clear of the side buttons: the old pulse
                  dropped to 50% opacity and the 26% enemy column split it into three
                  lines under the Arena button. */}
              {language === 'en' ? 'TAP ENEMY — FIRST FIGHT' : 'НАЖМИ НА ВРАГА — ПЕРВЫЙ БОЙ'}
            </span>
          )}
          <span className="home-enemy-name mb-1 rounded-md bg-black/70 border border-red-500/40 px-1.5 py-1 text-[9px] font-bold text-red-100 text-center">
            {nextEnemy.isBoss ? `${t('boss')} · ` : ''}{localizeText(nextEnemy.name, language)}
          </span>
          <span className="absolute bottom-0 w-[80%] h-2.5 rounded-[50%] bg-black/50 blur-[3px]" />
          <CityLivingEnemy art={nextEnemy.art} name={nextEnemy.name} />
        </button>
      </div>

      <div className="home-bottom-controls absolute z-20 inset-x-0 bottom-0 px-2 pb-1.5 flex flex-col gap-1.5">
        <div className="flex items-center gap-1.5">
          <div className="relative flex-1 h-5 rounded-full border border-amber-400/30 bg-black/70 overflow-hidden">
            <span className="absolute inset-y-0 left-0 bg-gradient-to-r from-emerald-500 to-lime-400 transition-[width] duration-500" style={{ width: `${xpPct}%` }} />
            <span className="absolute left-1.5 inset-y-0 flex items-center text-[9px] font-black text-amber-200 [text-shadow:0_1px_2px_#000]">EXP</span>
            <span className="relative flex h-full items-center justify-center text-[10px] font-bold text-white tabular-nums [text-shadow:0_1px_2px_#000]">
              {atMaxLevel ? 'MAX' : `${player.xp.toLocaleString()} / ${player.xpToNext.toLocaleString()}`}
            </span>
          </div>
          <span className="h-5 px-2 rounded-full border border-amber-400/30 bg-black/70 text-[10px] font-bold text-amber-100 flex items-center">{t('level')} {player.level}</span>
        </div>

        <div className="flex items-center gap-1.5">
          <Orb tone="hp" value={formatAmount(stats.maxHp)} label="HP" />
          <div className="flex-1 min-w-0">
            <BeltCells belt={state.belt} ctx={beltContext(state, arena.wins)} onTap={() => onInventory('items')} />
          </div>
          <Orb tone="energy" value={`${player.energy}/${player.maxEnergy}`} label={t('energy')} />
        </div>

        <EquipCells equipped={player.equipped} onTap={() => onInventory('equipment')} />

        <div className={`flex items-center gap-1.5 ${starterNext ? 'home-next-step-row' : ''}`}>
          <button
            onClick={() => {
              // The visible objective must open the matching EXISTING playable section.
              // Claimable quest rewards take precedence, with no automatic battle debit.
              if (giftNow) setSheet('daily');
              else if (heroPathDestination === 'inventory') onInventory('equipment');
              else if (heroPathDestination === 'battle') onBattle('campaign');
              else if (heroPathDestination === 'shop') onOpen('shop');
              else if (heroPathDestination === 'arena') onOpen('arena');
              else onOpen('quests');
            }}
            data-testid="home-hero-path"
            aria-label={starterNext ? (en ? 'What to do now: ' : 'Что делать сейчас: ') + pathTitle : t('quests')}
            className={starterNext ? 'home-next-step relative flex-1 min-w-0 flex items-center gap-1.5 active:scale-[0.98] transition-transform' : `relative flex-1 min-w-0 h-10 flex items-center gap-1.5 rounded-xl border bg-gradient-to-r from-[#3a2a16]/95 to-[#1a130a]/95 pl-1 pr-1.5 active:scale-[0.98] transition-transform ${questAlerts.count ? 'border-red-400/80 shadow-[0_0_12px_rgba(239,68,68,0.25)]' : 'border-amber-500/40'}`}
          >
            {starterNext ? <>
              <span className="flex-1 min-w-0 text-left">
                <span className="home-next-step__kicker">
                  {giftTomorrow ? (en ? 'Tomorrow: a gift' : 'Завтра: подарок') : (en ? 'What to do now' : 'Что делать сейчас')}
                  {' · '}{starterDone}/4
                </span>
                <strong className="home-next-step__title">{pathTitle}</strong>
              </span>
              <span className="home-next-step__action">{pathAction}</span>
            </> : <>
            <img src="/ic-quests.webp" alt="" className="w-8 h-8 object-contain shrink-0" />
            {questAlerts.count > 0 && <span aria-label={language === 'en' ? 'Quests need attention' : 'Есть новые задания или награды'} className="absolute -top-1 -left-1 rounded-full bg-red-600 border border-white/80 text-white text-[9px] font-black min-w-4 h-4 px-0.5 flex items-center justify-center shadow-[0_0_8px_rgba(239,68,68,0.7)] animate-pulse">{questAlerts.count > 9 ? '9+' : questAlerts.count}</span>}
            <span className="flex-1 min-w-0 text-left">
              <span className="block text-[10px] font-semibold text-amber-50 truncate leading-tight">{questAlerts.readyCount > 0 ? (language === 'en' ? 'Claim quest rewards!' : 'Забери награды!') : quest ? quest.title : questAlerts.newCount > 0 ? (language === 'en' ? 'New quests available!' : 'Новые задания!') : t('allQuestsDone')}</span>
              {quest && (
                <span className="flex items-center gap-1 mt-0.5">
                  <span className="flex-1 h-1.5 rounded-full bg-black/60 overflow-hidden">
                    <span className="block h-full bg-emerald-500" style={{ width: `${Math.min(100, (quest.current / Math.max(1, quest.target)) * 100)}%` }} />
                  </span>
                  <span className="text-[9px] text-gray-300 tabular-nums">{Math.min(quest.current, quest.target)}/{quest.target}</span>
                </span>
              )}
            </span>
            <ChevronRight className="w-4 h-4 text-amber-300 shrink-0" />
            </>}
          </button>
          <button
            onClick={() => setSheet('stones')}
            aria-label={t('battleStones')}
            className={`h-10 shrink-0 flex items-center gap-1 rounded-xl border bg-black/60 pl-1 pr-2 active:scale-90 transition-transform ${state.battleStones > 0 ? 'border-amber-400/25' : 'border-red-500/60'}`}
          >
            <img src="/battle-stone.webp" alt="" className="w-7 h-7 object-contain" />
            <span className={`text-xs font-bold tabular-nums ${state.battleStones > 0 ? 'text-white' : 'text-red-300'}`}>{state.battleStones}</span>
          </button>
          {/* The newcomer goal was cut to "Пу…" at 320px and "Win your first fi…" at
              390px. While the starter path is shown, speed (also in Settings) and
              auto (also in battle) yield their room to it. */}
          <ControlButton className={starterNext ? 'hidden' : ''} label={t('battleSpeed')} active={state.settings.speed === 2} onClick={() => setSettings({ speed: state.settings.speed === 2 ? 1 : 2 })}>
            x2
          </ControlButton>
          <ControlButton className={starterNext ? 'hidden' : ''} label={t('autoBattle')} active={state.settings.auto} onClick={() => setSettings({ auto: !state.settings.auto })}>
            <Repeat className="w-4 h-4" />
          </ControlButton>
          <ControlButton label={t('blessing')} active={state.blessing.charges > 0} onClick={bless}>
            <img src="/ic-blessing.webp" alt="" className="w-7 h-7 object-contain" />
            {blessReady && <span className="absolute -top-1 -right-1 w-2.5 h-2.5 rounded-full bg-red-500 border border-black animate-pulse" />}
            {state.blessing.charges > 0 && <span className="absolute -bottom-1 -right-1 rounded-full bg-amber-400 text-black text-[9px] font-bold px-1">{state.blessing.charges}</span>}
          </ControlButton>
        </div>
      </div>

      {sheet === 'daily' && <DailySheet onClose={() => setSheet(null)} notify={notify} />}
      {sheet === 'settings' && <SettingsSheet onClose={() => setSheet(null)} saveStatus={saveStatus} cityMotion={cityMotion} onToggleCityMotion={toggleCityMotion} cityBackground={cityBackground} onCityBackgroundChange={chooseCityBackground} />}
      {sheet === 'stones' && (
        <StonesSheet
          onClose={() => setSheet(null)}
          onShop={() => onOpen('shop')}
          onDaily={() => setSheet('daily')}
        />
      )}
    </div>
  );
}
