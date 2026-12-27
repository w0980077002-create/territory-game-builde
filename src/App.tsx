import { refreshGoose } from '@/game/goose/api';
import { refreshFortuneVip } from '@/game/fortuneVip';
import { captureGameEvent, noteStarterProgress } from '@/game/analytics';
import { getFunnelDoneIds } from '@/game/starterJourney';
import { lockedMessage, lockedSections, openedMessage, type GatedSection } from '@/game/sectionUnlocks';
import { Suspense, lazy, useState, useEffect, useCallback, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useAuth, type AuthUser } from '@/game/auth';
import { useGame, useArena, useAccount, applyTimeEffects } from '@/game/actions';
import { reconcileLockedBelt } from '@/game/belt';
import { loadCloudSave, saveCloudSave } from '@/game/cloud';
import { pendingPveVictoryJournal, recoverPveVictoryOnBoot, continuePveVictoryFromCloud } from '@/game/pveVictoryRecovery';
import { pveVictorySaveState, subscribePveVictorySave } from '@/game/pveVictorySaveFence';
import { readPumpkinWitchEntitlement, installVerifiedPumpkinWitch } from '@/game/halloweenCompanion2026';
import { watchPumpkinEntitlement } from '@/game/halloweenCompanionRefresh';
import { restoreAdventureSaveFence, restoreAdventureStartFence } from '@/game/combatV1/receiptAdapter';
import { createImmediateSaveController } from '@/game/immediateSave';
import { HomeScreen } from '@/components/HomeScreen';
import { InventoryScreen } from '@/components/InventoryScreen';
import { ProfileScreen } from '@/components/ProfileScreen';
import { GamesScreen } from '@/components/GamesScreen';
import { ClanScreen } from '@/components/ClanScreen';
import type { BattleView } from '@/components/BattleScreen';
import { DailySheet, type SaveStatus } from '@/components/home/HomeSheets';
import { SectionErrorBoundary } from '@/components/SectionErrorBoundary';
import { MapScreen } from '@/components/MapScreen';











import type { HallGame } from '@/game/gameHall';




import { MaintenanceScreen, BannedScreen } from '@/components/ServiceScreens';
import { useLive, useLiveSync, fetchMaintenance } from '@/game/live';
import { useStore } from '@/game/store';
import { isVerifiedAdmin } from '@/admin/api';
import { ChevronLeft, Send, Wrench, Smartphone, BellRing, Lock } from 'lucide-react';
import { useLanguage } from '@/game/i18n';
import { getTelegramInitData } from '@/game/telegram';
import { WoodenPlaque } from '@/components/ui/WoodenPlaque';
import { useGatherReady } from '@/game/gatherNotice';
import { forgeCost } from '@/game/forge';
import { socialStatus, type SocialStatus } from '@/game/socialQuests';
import { getQuestAlerts, readSeenQuests, rememberSeenQuests } from '@/game/questAttention';

// The bottom navigation is part of the application shell. Its lightweight
// screens and CSS must be ready at login, including on low-memory WebViews
// where speculative imports are deliberately disabled. Keep combat and
// secondary destinations split so they do not delay the first City paint.

const BattleScreen = lazy(() => import('@/components/BattleScreen').then(m => ({ default: m.BattleScreen })));
const ShopScreen = lazy(() => import('@/components/ShopScreen').then(m => ({ default: m.ShopScreen })));
const QuestsScreen = lazy(() => import('@/components/QuestsScreen').then(m => ({ default: m.QuestsScreen })));
const VipMobileShowcase = lazy(() => import('@/components/VipMobileShowcase').then(m => ({ default: m.VipMobileShowcase })));
const RuneScreen = lazy(() => import('@/components/builds/ServerRuneBook').then(m => ({ default: m.ServerRuneBook })));
const ArenaScreen = lazy(() => import('@/components/ArenaScreen').then(m => ({ default: m.ArenaScreen })));
const ForgeScreen = lazy(() => import('@/components/ForgeScreen').then(m => ({ default: m.ForgeScreen })));
const LeaderboardScreen = lazy(() => import('@/components/LeaderboardScreen').then(m => ({ default: m.LeaderboardScreen })));
const HallPlayScreen = lazy(() => import('@/components/HallPlayScreen').then(m => ({ default: m.HallPlayScreen })));
const ProfessionsScreen = lazy(() => import('@/components/ProfessionsScreen').then(m => ({ default: m.ProfessionsScreen })));
// OFF by default. Client opt-in never overrides the server-side stage8 release gate.
const Stage8ProfessionsScreen = lazy(() => import('@/components/ProfessionsStage8Screen').then(m => ({ default: m.ProfessionsStage8Screen })));
// Owner-approved TERRITORY 1.0 professions cutover, 2026-10-25.
// Emergency stop is still possible with VITE_TERRITORY_PROFESSIONS_STAGE8=false.
const STAGE8_CLIENT_OPT_IN = import.meta.env.VITE_TERRITORY_PROFESSIONS_STAGE8 !== 'false';
const AuctionScreen = lazy(() => import('@/components/AuctionScreen').then(m => ({ default: m.AuctionScreen })));
const FriendsScreen = lazy(() => import('@/components/FriendsScreen').then(m => ({ default: m.FriendsScreen })));
const MessagesScreen = lazy(() => import('@/components/MessagesScreen').then(m => ({ default: m.MessagesScreen })));
const EventsScreen = lazy(() => import('@/components/EventsScreen').then(m => ({ default: m.EventsScreen })));
const MortarionBossScreen = lazy(() => import('@/components/MortarionBossScreen').then(m => ({ default: m.MortarionBossScreen })));

const WinterMarathonScreen = lazy(() => import('@/components/WinterMarathonScreen').then(m => ({ default: m.WinterMarathonScreen })));

type NavId = 'city' | 'inventory' | 'hero' | 'battle' | 'map' | 'games' | 'clan';
type SubScreen = 'vip' | 'runes' | 'shop' | 'forge' | 'arena' | 'leaderboard' | 'quests' | 'hall-play' | 'professions' | 'auction' | 'friends' | 'messages' | 'events' | 'mortarion' | 'winter-marathon';
type Screen = NavId | SubScreen;

/** Visual-only scope for the approved old-oak finish.
 * Leave the painted City/Map, Shop, Arena, battle modes, VIP art,
 * and all fullscreen minigames untouched until the owner sees the result. */
const OAK_HERITAGE_SCREENS = new Set<Screen>([
  'inventory', 'hero', 'runes', 'forge', 'leaderboard',
  'quests', 'professions', 'auction', 'friends', 'messages',
  'events', 'clan', 'games',
]);

/** Warm only the navigation chunks people are most likely to open.
 * React.lazy and these import() calls share the same browser module cache.
 * No server requests, game state writes, or speculative mini-game sessions.
 */
const sectionPreloaders: Partial<Record<Screen, () => Promise<unknown>>> = {
  inventory: () => Promise.resolve(),
  battle: () => import('@/components/BattleScreen'),
  map: () => Promise.resolve(),
  games: () => Promise.resolve(),
  hero: () => Promise.resolve(),
  vip: () => import('@/components/VipMobileShowcase'),
  runes: () => import('@/components/builds/ServerRuneBook'),
  arena: () => import('@/components/ArenaScreen'),
  clan: () => Promise.resolve(),
  shop: () => import('@/components/ShopScreen'),
  forge: () => import('@/components/ForgeScreen'),
  quests: () => import('@/components/QuestsScreen'),
  leaderboard: () => import('@/components/LeaderboardScreen'),
  friends: () => import('@/components/FriendsScreen'),
  messages: () => import('@/components/MessagesScreen'),
  events: () => import('@/components/EventsScreen'),
};

function preloadSection(screen: Screen): Promise<unknown> {
  const load = sectionPreloaders[screen];
  return load ? load().catch(() => undefined) : Promise.resolve();
}

const NAV: { id: NavId; label: string; icon: string; soon?: boolean }[] = [
  { id: 'city', label: 'Город', icon: '/nav-city.webp' },
  { id: 'inventory', label: 'Инвентарь', icon: '/nav-inventory.webp' },
  { id: 'hero', label: 'Герой', icon: '/nav-hero-crown.webp' },
  { id: 'battle', label: 'Бой', icon: '/nav-battle.webp' },
  { id: 'map', label: 'Карта', icon: '/nav-map-parchment.webp' },
  { id: 'games', label: 'Игры', icon: '/nav-games.webp' },
  { id: 'clan', label: 'Клан', icon: '/nav-clan.webp' },
];

const SUB_SCREENS: Partial<Record<SubScreen, { title: string; icon: string }>> = {
  vip: { title: 'VIP', icon: '/nav-hero-crown.webp' },
  runes: { title: 'Руны', icon: '/assets/territory/map/icons/rune-stones-v1.webp' },
  shop: { title: 'Лавка', icon: '/ic-shop.webp' },
  forge: { title: 'Кузница', icon: '/ic-forge.webp' },
  arena: { title: 'Арена', icon: '/ic-arena-viking.webp' },
  leaderboard: { title: 'Топ игроков', icon: '/ic-trophy.webp' },
  quests: { title: 'Задания', icon: '/ic-quests.webp' },
  professions: { title: 'Профессии и ремесло', icon: '/ic-professions-viking.webp' },
  auction: { title: 'Аукцион и чат', icon: '/ic-auction-viking.webp' },
  friends: { title: 'Друзья', icon: '/ic-invite.webp' },
  messages: { title: 'Сообщения', icon: '/ic-mail.webp' },
  events: { title: 'События', icon: '/ic-events.webp' },
  mortarion: { title: 'Мортарион', icon: '/ic-events.webp' },
  'winter-marathon': { title: 'Зимний марафон', icon: '/ic-events.webp' },
};

function Splash({ text, onRetry, retryLabel, onContinue, continueLabel, onContinueConfirmed, confirmLabel, warning, busy }: {
  text: string; onRetry?: () => void; retryLabel?: string; onContinue?: () => void;
  continueLabel?: string; onContinueConfirmed?: () => void; confirmLabel?: string;
  warning?: string; busy?: boolean;
}) {
  return (
    <div className="min-h-screen flex flex-col items-center justify-center px-5 text-center" style={{ background: 'var(--color-bg)' }}>
      <img src={import.meta.env.BASE_URL + 'assets/territory/characters/heroes/male_viking/idle.webp'} alt="" className="w-28 h-28 object-contain mb-4 animate-float" />
      <h1 className="text-2xl font-bold text-white mb-2">Territory</h1>
      <p role="status" className="text-gray-400 text-sm max-w-sm leading-6">{text}</p>
      {onContinueConfirmed && <div className="mt-4 max-w-sm rounded-xl border border-amber-700/50 bg-amber-950/50 p-4 text-sm text-amber-100">
        <p className="leading-6">{warning}</p>
        <button type="button" disabled={busy} onClick={onContinueConfirmed} className="mt-4 w-full min-h-11 rounded-lg border border-amber-500 bg-amber-900/70 font-bold disabled:opacity-50">{confirmLabel}</button>
      </div>}
      {onRetry && <button type="button" disabled={busy} onClick={onRetry} className={onContinueConfirmed ? "mt-3 min-h-11 px-4 text-sm text-gray-300 underline underline-offset-4 disabled:opacity-50" : "mt-6 px-6 py-3 rounded-lg border border-amber-600 bg-amber-900/40 text-amber-100 font-semibold disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-amber-300"}>{retryLabel}</button>}
      {onContinue && <button type="button" disabled={busy} onClick={onContinue} className="mt-3 block mx-auto text-sm text-gray-300 underline underline-offset-4 disabled:opacity-50">{continueLabel}</button>}
    </div>
  );
}

function TelegramPrompt({ error }: { error?: string }) {
  const { language } = useLanguage();
  const en = language === 'en';
  // Already launched from Telegram: "open it in Telegram" would be a dead end.
  const launched = !!getTelegramInitData();
  return (
    <div className="min-h-screen flex items-center justify-center px-6 relative overflow-hidden" style={{ background: 'var(--color-bg)' }}>
      <div className="absolute inset-0 bg-gradient-to-b from-teal-900/20 via-transparent to-amber-900/10 pointer-events-none" />
      <div className="relative w-full max-w-sm card text-center py-8 animate-fade-in">
        <div className="w-16 h-16 mx-auto rounded-2xl bg-gradient-to-br from-teal-400 to-teal-700 flex items-center justify-center mb-4 animate-float">
          <Send className="w-8 h-8 text-white" />
        </div>
        <h1 className="text-3xl font-bold text-white mb-2">Territory</h1>
        {!launched && <p className="text-sm text-gray-400 mb-6">{en ? 'Open the game in Telegram to continue with your hero or create a new one.' : 'Откройте игру через Telegram, чтобы войти в существующего героя или создать нового.'}</p>}
        {error && <p role="alert" className="text-sm text-red-400 mb-3">{en ? 'Could not verify Telegram. Try again, or close the game and reopen it from the bot. Your progress is saved.' : error}</p>}
        {(launched || error) && <button type="button" onClick={() => window.location.reload()} className="mt-3 min-h-11 px-6 py-3 rounded-lg border border-amber-600 bg-amber-900/40 text-amber-100 font-semibold">{en ? 'Try again' : 'Повторить'}</button>}
      </div>
    </div>
  );
}

function tNav(translate: (key: string) => string, label: string) {
  const keyByLabel: Record<string, string> = { 'Город': 'city', 'Инвентарь': 'inventory', 'Герой': 'hero', 'Бой': 'battle', 'Карта': 'map', 'Игры': 'games', 'Клан': 'clan' };
  return translate(keyByLabel[label] ?? label);
}

function GameShell({ user, isAdmin }: { user: AuthUser; isAdmin: boolean }) {
  const { language, setLanguage, t: translate } = useLanguage();
  const [isLandscapePhone, setIsLandscapePhone] = useState(false);
  const [screen, setScreen] = useState<Screen>('city');
  const [hallGame, setHallGame] = useState<HallGame>('monopoly');
  const [battleView, setBattleView] = useState<BattleView>('campaign');
  // Only a deliberate battle → equipment trip preserves the selected classic mode.
  const [battlePrepReturn, setBattlePrepReturn] = useState<'campaign' | 'trial' | null>(null);
  const [autoStart, setAutoStart] = useState(false);
  const [inventoryTab, setInventoryTab] = useState<'items' | 'equipment' | 'followers'>('equipment');
  useEffect(() => {
    if (screen !== 'battle' && screen !== 'inventory') setBattlePrepReturn(null);
  }, [screen]);
  const [shopTab, setShopTab] = useState<'potions' | 'equipment'>('potions');
  const [shopCaveFocus, setShopCaveFocus] = useState(false);
  // The cave shortcut scrolls the Shop to its elixir shelf once; any other entry opens the Shop normally.
  useEffect(() => { if (screen !== 'shop') setShopCaveFocus(false); }, [screen]);
  const [heroTrainingOpen, setHeroTrainingOpen] = useState(false);
  const [forgeFocusId, setForgeFocusId] = useState<string | null>(null);
  // Only a victory-to-forge journey remembers the originating classic PvE mode.
  const [forgeReturnBattleView, setForgeReturnBattleView] = useState<'campaign' | 'trial' | null>(null);
  useEffect(() => {
    if (screen !== 'forge') setForgeReturnBattleView(null);
  }, [screen]);
  const [toast, setToast] = useState<{ id: number; text: string } | null>(null);
  const [battleLocked, setBattleLocked] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const gatherReady = useGatherReady(loaded);
  const needsInitialSave = useRef(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadRetry, setLoadRetry] = useState(0);
  const cloudEntryRequested = useRef(false);
  const [recoveryArchived, setRecoveryArchived] = useState(false);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>('saved');
  const live = useStore(useLive);
  const game = useStore(useGame);
  const arenaRecord = useStore(useArena);
  const [socialClaims, setSocialClaims] = useState<SocialStatus | null>(null);
  const [eventDailyOpen, setEventDailyOpen] = useState(false);
  const [leaderboardInitialTab, setLeaderboardInitialTab] = useState<'rating' | 'season'>('rating');
  const [seenQuestKeys, setSeenQuestKeys] = useState<string[]>(() => readSeenQuests(user.id));
  const questAlerts = getQuestAlerts(game, socialClaims, seenQuestKeys);
  // These are genuine, already-calculated gameplay opportunities, not
  // fabricated timers or notifications. Compute only while the map is open.
  const mapForgeReady = screen === 'map' && [
    ...Object.values(game.player.equipped),
    ...game.inventory.map(item => item.equipment),
  ].some(eq => {
    if (!eq || eq.level >= game.player.level) return false;
    const cost = forgeCost(eq.level);
    return game.player.gold >= cost.gold && game.forgeMaterials >= cost.materials;
  });
  const onSocialStatusChange = useCallback((next: SocialStatus) => setSocialClaims(next), []);
  useLiveSync(loaded);
  // Anonymously count successful navigation after the cloud save has loaded.
  // No user ID, character name or gameplay data is sent to analytics.
  useEffect(() => {
    if (!loaded) return;
    captureGameEvent('territory_screen_open', { screen });
    // Session-only anonymous dwell time; no account identity or user actions.
    const opened = performance.now();
    return () => {
      const elapsed = performance.now() - opened;
      if (elapsed < 1000) return; // ignore React StrictMode/re-render noise
      captureGameEvent('territory_screen_dwell', {
        screen,
        duration: elapsed < 10_000 ? 'under_10s' : elapsed < 60_000 ? '10_60s' : 'over_60s',
      });
    };
  }, [loaded, screen]);
  // Newcomer funnel: each read-only starter milestone once per device.
  const starterDone = loaded ? getFunnelDoneIds(game).join(',') : '';
  useEffect(() => {
    if (loaded) noteStarterProgress(starterDone ? starterDone.split(',') : []);
  }, [loaded, starterDone]);

  // Sections open one by one for a new hero. Announce them once the fight is
  // left, never over combat. The loaded save is the silent baseline.
  const lockedNow = loaded ? lockedSections(game, arenaRecord) : {};
  const lockedKey = Object.keys(lockedNow).join(',');
  const lockedBefore = useRef<string | null>(null);
  useEffect(() => {
    if (!loaded || screen === 'battle') return;
    const before = lockedBefore.current;
    lockedBefore.current = lockedKey;
    if (!before || before === lockedKey) return;
    const still = lockedKey.split(',');
    const opened = before.split(',').filter(section => !still.includes(section)) as GatedSection[];
    if (opened.length) setToast({ id: Date.now(), text: openedMessage(opened, language === 'en') });
  }, [loaded, lockedKey, screen, language]);


  // Preload only when the device has spare resources. On budget Telegram
  // WebViews these imports compete with City art and cause visible frame drops.
  useEffect(() => {
    if (!loaded) return;
    const connection = (navigator as Navigator & {
      connection?: { saveData?: boolean; effectiveType?: string };
      deviceMemory?: number;
    });
    if (connection.connection?.saveData || /2g/.test(connection.connection?.effectiveType ?? '')) return;
    const mobile = window.matchMedia('(max-width: 640px)').matches;
    // Telegram's Android WebView often hides deviceMemory; core count alone
    // is not a performance guarantee (budget phones also report 8 cores).
    const lowPower = mobile && (
      (typeof connection.deviceMemory === 'number' && connection.deviceMemory <= 4) ||
      (connection.deviceMemory === undefined && (navigator.hardwareConcurrency ?? 0) <= 8)
    );
    if (lowPower) return; // Sections still load immediately on navigation.
    const fast = !connection.connection?.effectiveType || connection.connection.effectiveType === '4g';
    const screens: Screen[] = mobile
      ? ['battle'] // Leave City rendering and initial image decoding alone.
      : fast ? ['battle', 'inventory', 'games', 'arena', 'hero'] : ['battle', 'inventory'];
    let cancelled = false;
    let timer = 0;
    let nextIndex = 0;
    const warmNext = async () => {
      if (cancelled || nextIndex >= screens.length) return;
      if (document.visibilityState === 'hidden') {
        timer = window.setTimeout(() => { void warmNext(); }, 3_000);
        return;
      }
      await preloadSection(screens[nextIndex++]);
      if (!cancelled) timer = window.setTimeout(() => { void warmNext(); }, 4_000);
    };
    // Avoid the busy login/first-paint window, especially on Telegram Android.
    timer = window.setTimeout(() => { void warmNext(); }, 8_000);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [loaded]);


  // Expiring VIP is refreshed against server time, including WebView resume.
  useEffect(()=>{
    if(!loaded)return;
    const refresh=()=>{if(document.visibilityState!=='hidden')void refreshFortuneVip();};
    const timer=setInterval(refresh,60000);
    document.addEventListener('visibilitychange',refresh);
    return ()=>{clearInterval(timer);document.removeEventListener('visibilitychange',refresh);};
  },[loaded,user.id]);

  // Social rewards are stored on the server, never inferred from local quest progress.
  useEffect(() => {
    if (!loaded) return;
    let active = true;
    socialStatus().then((result) => {
      if (active) setSocialClaims(result);
    }).catch(() => { /* Normal quests still show alerts if Telegram is temporarily unavailable. */ });
    return () => { active = false; };
  }, [loaded, user.id]);

  // A first visit dismisses "new" dots, but earned unclaimed rewards stay highlighted.
  useEffect(() => {
    if (!loaded || screen !== 'quests') return;
    setSeenQuestKeys(rememberSeenQuests(user.id, game, socialClaims));
  // eslint-disable-next-line react-hooks/exhaustive-deps -- only quest fields matter; any other game change must not re-mark quests as seen
  }, [loaded, screen, user.id, game.quests, game.dailyResetDay, game.weeklyResetWeek, socialClaims]);

  useEffect(() => {
    const orientation = window.matchMedia('(orientation: landscape)');
    // Only compact phones need the portrait warning. Tablets and desktop
    // windows must remain usable in landscape even with a touch screen.
    const updateOrientation = () => setIsLandscapePhone(
      orientation.matches && Math.min(window.innerWidth, window.innerHeight) < 520
    );
    updateOrientation();
    orientation.addEventListener?.('change', updateOrientation);
    window.addEventListener('resize', updateOrientation);
    return () => {
      orientation.removeEventListener?.('change', updateOrientation);
      window.removeEventListener('resize', updateOrientation);
    };
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 2400);
    return () => clearTimeout(t);
  }, [toast]);

  const notify = (text: string) => setToast({ id: Date.now(), text });

  useEffect(() => {
    let cancelled = false;
    let removeCompanionOnline = () => {};
    const cloudEntry = cloudEntryRequested.current;
    const existingOnly = cloudEntry || pendingPveVictoryJournal(user.id);
    loadCloudSave(user.id, user.displayName, existingOnly)
      .then(async (profile) => {
        if (cancelled) return;
        // Always restore durable server-adventure fences before any autosave.
        // No marker = no state change; a pending server debit must never be
        // overwritten by a legacy save after a release flag or network change.
        restoreAdventureSaveFence(user.id);
        restoreAdventureStartFence(user.id);
        // Reconcile an interrupted classic victory BEFORE any game hydration,
        // time effects or automatic cloud writes. Never overwrite a newer row.
        // Cloud entry is an explicit, read-only recovery path. It must not
        // repeat the write that failed on the initial safe recovery attempt.
        const recovery = cloudEntry
          ? await continuePveVictoryFromCloud(user.id, profile)
          : await recoverPveVictoryOnBoot(user.id, profile);
        if (cancelled) return;
        if (!recovery) {
          setLoadError(cloudEntry ? 'pve_cloud_entry_failed' : 'pve_recovery_pending');
          return;
        }
        if ('archived' in recovery && recovery.archived) setRecoveryArchived(true);
        const bootState = recovery.state;
        const timedState = applyTimeEffects(bootState);
        // Historic belt slots can become locked by harder win requirements.
        // Return their consumables to the inventory before showing or saving.
        const loadedState = reconcileLockedBelt(timedState, profile.arenaWins);
        const beltReconciled = loadedState !== timedState;
        useGame.set(loadedState);
        const hasNewTimeEffects = loadedState.dailyResetDay !== bootState.dailyResetDay
          || loadedState.weeklyResetWeek !== bootState.weeklyResetWeek
          || loadedState.player.energy !== bootState.player.energy
          || loadedState.inventory !== bootState.inventory
          || loadedState.belt !== bootState.belt
          || loadedState.elixirExpiryStartedAt !== bootState.elixirExpiryStartedAt
          || loadedState.forgeMaterials !== bootState.forgeMaterials
          || loadedState.forgeMaterialBatches !== bootState.forgeMaterialBatches;
        // Start the first migration save through the same tracked autosave queue.
        // A separate fire-and-forget write could collide with iOS gameplay saves.
        needsInitialSave.current = !!(profile.balanceMigrated || profile.rosterMigrated || hasNewTimeEffects || beltReconciled);
        useArena.set({ rating: profile.arenaRating, wins: profile.arenaWins, losses: profile.arenaLosses });
        useAccount.set({ vip: profile.vip, permanentVip:profile.vip, vipUntil:null, vipRemaining:0, vipCheckedAt:performance.now() });
        void refreshFortuneVip();
        setLoaded(true);
        void refreshGoose().catch(() => { /* Old server: never trust persisted ownership. */ });
        // The server owns the deadline; resume events and a server-supplied
        // delay refresh a still-open session without trusting the device clock.
        removeCompanionOnline = watchPumpkinEntitlement(readPumpkinWitchEntitlement, () => {
          if (!cancelled && !useGame.get().halloweenCompanionVerified)
            useGame.set((current) => installVerifiedPumpkinWitch(current));
        });
      })
      .catch(() => !cancelled && setLoadError(cloudEntry ? 'pve_cloud_entry_failed' : existingOnly ? 'pve_recovery_pending' : 'failedLoad'));
    return () => {
      cancelled = true;
      removeCompanionOnline();
    };
  }, [user.id, user.displayName, loadRetry]);

  useEffect(() => {
    if (!loaded) return;
    // Important actions (battle wins, shop purchases, forge upgrades, rewards)
    // start a cloud write immediately. Only one is in flight; newer changes
    // are sent as soon as its confirmed response arrives.
    const controller = createImmediateSaveController(
      // A classic PvE victory WAL must win over background autosaves.
      // Otherwise the coalescing writer could ACK a later snapshot while
      // the victory's exact read-back still remains unconfirmed.
      () => pendingPveVictoryJournal(user.id)
        ? Promise.resolve(false)
        : saveCloudSave(user.id, useGame.get()),
      setSaveStatus,
    );
    const unsubscribe = useGame.subscribe(() => {
      // The PvE victory journal is the exclusive writer until it verifies the
      // committed win. Its pending checkpoint is not an autosave failure.
      if (!pendingPveVictoryJournal(user.id)) controller.changed();
    });
    const unsubscribeVictory = subscribePveVictorySave(user.id, () => {
      // Once the journal is acknowledged, save any changes made while it was
      // pending. Do not leave the false-red autosave banner behind.
      if (pveVictorySaveState(user.id) === 'confirmed') {
        // A verified victory owns the prior write. Immediately resume queued
        // autosaves, rather than showing an old transient warning.
        setSaveStatus('saving');
        controller.changed();
        controller.flush();
      }
    });
    // iOS Telegram WebViews can suspend on close before an old debounce fires.
    const flush = () => controller.flush();
    document.addEventListener('visibilitychange', flush);
    window.addEventListener('pagehide', flush);
    window.addEventListener('pageshow', flush);
    window.addEventListener('online', flush);
    if (needsInitialSave.current) {
      needsInitialSave.current = false;
      controller.changed();
    }
    const tick = setInterval(() => {
      const current = useGame.get();
      const next = applyTimeEffects(current);
      if (next.player.energy !== current.player.energy || next.dailyResetDay !== current.dailyResetDay || next.weeklyResetWeek !== current.weeklyResetWeek
        || next.inventory !== current.inventory || next.belt !== current.belt || next.elixirExpiryStartedAt !== current.elixirExpiryStartedAt
        || next.forgeMaterials !== current.forgeMaterials || next.forgeMaterialBatches !== current.forgeMaterialBatches) {
        useGame.set(next);
      }
    }, 30000);
    return () => {
      unsubscribe();
      document.removeEventListener('visibilitychange', flush);
      window.removeEventListener('pagehide', flush);
      window.removeEventListener('pageshow', flush);
      window.removeEventListener('online', flush);
      clearInterval(tick);
      unsubscribeVictory();
      controller.stop();
    };
  }, [loaded, user.id]);

  if (live.banned) return <BannedScreen />;
  if (live.maintenance && !isAdmin) return <MaintenanceScreen />;
  if (loadError) return <Splash
    onRetry={loadError === 'pve_recovery_pending' || loadError === 'pve_cloud_entry_failed' || loadError === 'failedLoad' ? () => {
      cloudEntryRequested.current = false;
      setLoadError(null);
      setLoadRetry(attempt => attempt + 1);
    } : undefined}
    retryLabel={language === 'en' ? 'Retry safe recovery' : 'Повторить безопасное восстановление'}
    onContinueConfirmed={loadError === 'pve_recovery_pending' || loadError === 'pve_cloud_entry_failed' ? () => {
      cloudEntryRequested.current = true;
      setLoadError(null);
      setLoadRetry(attempt => attempt + 1);
    } : undefined}
    confirmLabel={language === 'en' ? 'Continue from cloud save' : 'Войти с серверного сохранения'}
    warning={language === 'en'
      ? 'You can enter with your confirmed cloud save. An unverified victory is kept on this device for support and its rewards may be missing. Do not clear Telegram data.'
      : 'Можно войти с подтверждённого серверного сохранения. Неподтверждённая победа останется на устройстве для поддержки, но её награда может отсутствовать. Не очищайте данные Telegram.'}
    text={loadError === 'failedLoad' ? translate('failedLoad') : loadError === 'adventure_storage_unavailable' ? (language === 'en' ? 'Cannot safely restore adventure. Reopen Telegram.' : 'Не удалось безопасно восстановить приключение. Перезапусти Telegram.') : loadError === 'pve_cloud_entry_failed' ? (language === 'en' ? 'Could not verify the cloud save or preserve the local record. Try again or contact support; do not clear Telegram data.' : 'Не удалось подтвердить серверное сохранение или создать резервную копию. Повторите попытку или обратитесь в поддержку. Не очищайте данные Telegram.') : loadError === 'pve_recovery_pending' ? (language === 'en' ? 'A previous PvE victory needs safe recovery. Choose cloud entry below or retry the victory.' : 'Предыдущая победа ожидает восстановления. Войдите с серверного сохранения или повторите восстановление победы.') : loadError} />;
  if (!loaded) return <Splash text={loadRetry > 0
    ? (language === 'en' ? 'Checking your save and preserving recovery data…' : 'Проверяем сохранение и сохраняем данные восстановления…')
    : translate('loadingHero')} />;

  const sub = SUB_SCREENS[screen as SubScreen];
  const navActive: NavId = screen === 'runes' ? 'map' : screen === 'hall-play' ? 'games' : screen === 'arena' ? 'battle' : sub ? 'city' : (screen as NavId);
  const slotImmersive = screen === 'hall-play' && hallGame === 'slots';

  const lockText = (id: string) => {
    const missing = lockedNow[id as GatedSection];
    return missing ? lockedMessage(id as GatedSection, missing, language === 'en') : undefined;
  };
  // Which closed section a newcomer reaches for shows what to open earlier.
  const showLocked = (section: string, text: string) => {
    captureGameEvent('territory_section_locked', { screen: section });
    notify(text);
  };
  const goNav = (id: NavId) => {
    const closed = lockText(id);
    if (closed) { showLocked(id, closed); return; }
    if (id === 'battle') setBattleView('campaign');
    if (id === 'hero') setHeroTrainingOpen(false);
    setScreen(id);
  };
  const openForge = (equipmentId?: string, returnBattleView?: 'campaign' | 'trial') => {
    setForgeReturnBattleView(returnBattleView ?? null);
    setForgeFocusId(equipmentId ?? null);
    setScreen('forge');
  };

  return (
    <div
      className={`territory-shell flex flex-col max-w-md mx-auto overflow-hidden relative ${screen === 'hall-play' && hallGame === 'wheel' ? 'territory-wheel-open' : ''} ${slotImmersive ? 'territory-slots-open' : ''} ${screen === 'arena' ? 'territory-arena-theme' : ''} ${OAK_HERITAGE_SCREENS.has(screen) ? 'territory-oak-heritage' : ''}`}
      // Android Chrome/WebView displays the public image URL on long-press.
      // Block native context menus only on game art and controls, never on
      // chat messages, input fields, or other selectable player content.
      onContextMenuCapture={(event) => {
        const target = event.target;
        if (target instanceof Element && target.closest('img, button, [role="button"]')) {
          event.preventDefault();
        }
      }}
      onDragStartCapture={(event) => {
        const target = event.target;
        if (target instanceof Element && target.closest('img')) {
          event.preventDefault();
        }
      }}
      // JS receives the stable viewport from Telegram; CSS falls back to its
      // native variable, then to the browser's dynamic viewport height.
      style={{ background: 'var(--color-bg)', height: 'var(--territory-viewport-height, var(--tg-viewport-stable-height, 100dvh))' }}
    >
      {live.maintenance && (
        <div className="shrink-0 z-40 flex items-center justify-center gap-1.5 bg-amber-500 py-1 text-[11px] font-bold text-black">
          <Wrench className="w-3 h-3" /> {translate('maintenance')}
        </div>
      )}
      {recoveryArchived && (
        <div role="status" className="shrink-0 z-40 flex items-center gap-2 border-b border-amber-700 bg-amber-950 px-3 py-2 text-xs text-amber-100">
          <span className="flex-1">{language === 'en'
            ? 'Cloud save loaded. A local victory was kept for support; report any missing reward.'
            : 'Серверное сохранение загружено. Победа сохранена в резерве: если награды не хватает, обратитесь в поддержку.'}</span>
          <button type="button" onClick={() => setRecoveryArchived(false)} className="min-h-8 px-2 underline">{language === 'en' ? 'OK' : 'Понятно'}</button>
        </div>
      )}
      {saveStatus === 'error' && !pendingPveVictoryJournal(user.id) && (
        <div role="alert" className="shrink-0 z-40 border-b border-red-500/60 bg-red-950 px-2 py-1 text-center text-[10px] font-semibold leading-tight text-red-100">
          {language === 'en'
            ? 'Progress not saved! Stay in the game; check connection.'
            : 'Прогресс не сохранён! Не закрывайте игру, проверьте сеть.'}
        </div>
      )}
      {sub && screen !== 'arena' && screen !== 'vip' && (
        <header className="territory-section-head shrink-0 z-30 h-12 px-2 flex items-center gap-2 border-b border-amber-500/20 bg-[#0c1117]/95">
          <button disabled={battleLocked} onClick={() => setScreen(screen === 'runes' ? 'map' : 'city')} className="h-9 pl-1.5 pr-3 rounded-xl disabled:opacity-40 disabled:cursor-not-allowed flex items-center gap-1 text-sm font-semibold text-amber-100 bg-white/5 border border-white/10 active:scale-95 transition-transform">
            <ChevronLeft className="w-4 h-4" /> {screen === 'runes' ? (language === 'en' ? 'To map' : 'К карте') : translate('cityBack')}
          </button>
          <img src={sub.icon} alt="" className="w-7 h-7 object-contain" />
          <h1 className="viking-title min-w-0 flex-1 text-sm leading-tight">
            {screen === 'forge' ? (
              <WoodenPlaque>{translate('forge')}</WoodenPlaque>
            ) : screen === 'winter-marathon' && language === 'en' ? 'Winter Marathon' : translate(({ shop: 'shop', forge: 'forge', arena: 'arena', leaderboard: 'leaderboard', quests: 'quests', professions: 'professions', auction: 'auction', friends: 'friends', messages: 'messages', events: 'events' } as Record<string, string>)[screen] ?? sub.title)}
          </h1>
        </header>
      )}

      <main className={`territory-screen flex-1 min-h-0 min-w-0 ${screen === 'city' ? 'territory-city-screen overflow-y-auto overflow-x-hidden' : screen === 'inventory' ? 'overflow-hidden px-3 pt-3 pb-1' : screen === 'map' || screen === 'vip' ? 'overflow-y-auto overflow-x-hidden overscroll-contain scrollbar-hide !px-0 !py-0' : screen === 'runes' ? 'overflow-y-auto overflow-x-hidden overscroll-contain !px-1 !py-1' : slotImmersive ? 'overflow-y-auto overflow-x-hidden overscroll-contain scrollbar-hide !px-0 !py-0' : 'overflow-y-auto overflow-x-hidden overscroll-contain scrollbar-hide px-3 py-3'}`}>
        <SectionErrorBoundary key={screen} language={language} onBack={() => setScreen('city')}>
        <Suspense fallback={
          <div role="status" className="territory-section-loading" aria-live="polite">
            <span className="territory-section-loading__sigil" aria-hidden="true">ᛟ</span>
            <strong>{language === 'en' ? 'Opening section…' : 'Открываем раздел…'}</strong>
          </div>
        }>
        {screen === 'city' && (
          <HomeScreen
            user={user}
            saveStatus={saveStatus}
            notify={notify}
            onLocked={showLocked}
            onOpen={(next) => { if (next === 'leaderboard') setLeaderboardInitialTab('rating'); if (next === 'hero') setHeroTrainingOpen(false); if (next === 'shop') setShopTab('potions'); setScreen(next); }}
            questAlerts={questAlerts}
            onBattle={(view, auto) => {
              captureGameEvent('territory_battle_open', { mode: view });
              if (game.player.level <= 2 && game.totalBattlesWon === 0 && view === 'campaign') {
                captureGameEvent('territory_newcomer_fight_click', { mode: 'campaign' });
              }
              setBattleView(view);
              setAutoStart(!!auto);
              setScreen('battle');
            }}
            onInventory={(tab) => {
              setInventoryTab(tab);
              setScreen('inventory');
            }}
          />
        )}
        {screen === 'battle' && (
          <BattleScreen
            userId={user.id}
            view={battleView}
            onView={setBattleView}
            autoStart={autoStart}
            onAutoStartHandled={() => setAutoStart(false)}
            onShop={() => { setShopTab('potions'); setScreen('shop'); }}
            onCaveCity={() => setScreen('city')}
            onCaveShop={() => { setShopTab('potions'); setShopCaveFocus(true); setScreen('shop'); }}
            onQuests={() => setScreen('quests')}
            onForge={() => openForge(undefined, battleView === 'trial' ? 'trial' : 'campaign')}
            onEquipment={() => {
              setBattlePrepReturn(battleView === 'trial' ? 'trial' : 'campaign');
              setInventoryTab('equipment');
              setScreen('inventory');
            }}
            onActiveChange={setBattleLocked}
          />
        )}
        {screen === 'inventory' && <InventoryScreen key={inventoryTab} initialTab={inventoryTab} userId={user.id}
          returnBattleView={battlePrepReturn}
          onForge={openForge} onProfessions={() => setScreen('professions')} onMap={() => setScreen('map')}
           onHero={() => { setHeroTrainingOpen(false); setScreen('hero'); }}
          onBattle={() => {
            setBattleView(battlePrepReturn ?? 'campaign');
            setBattlePrepReturn(null);
            setAutoStart(false);
            setScreen('battle');
          }}
          onArena={() => setScreen('arena')} />}
        {screen === 'hero' && <ProfileScreen key={heroTrainingOpen ? 'runes' : 'hero'} user={user} initialTrainingOpen={heroTrainingOpen}
          onEquipment={() => { setInventoryTab('equipment'); setScreen('inventory'); }}
          onAdventure={() => { setBattleView('campaign'); setAutoStart(false); setScreen('battle'); }}
          onRunes={() => setScreen('runes')}
          onBelt={() => { setInventoryTab('items'); setScreen('inventory'); }}
          onForge={(equipmentId) => openForge(equipmentId)}
          onQuests={() => setScreen('quests')}
           onCompanions={() => { setInventoryTab('followers'); setScreen('inventory'); }} />}
        {screen === 'vip' && <VipMobileShowcase userId={user.id} backToCity onBack={() => setScreen('city')}
          onEquipment={() => { setInventoryTab('equipment'); setScreen('inventory'); }}
          onRunes={() => setScreen('runes')}
          onBelt={() => { setInventoryTab('items'); setScreen('inventory'); }}/>} 
        {screen === 'runes' && <RuneScreen language={language}/>}
        {screen === 'map' && <MapScreen
          attentionPlaces={[
            ...(mapForgeReady ? ['forge' as const] : []),
            ...(questAlerts.readyCount > 0 ? ['quests' as const] : []),
            ...(live.mail.length > 0 ? ['messages' as const] : []),
          ]}
          onNavigate={(route) => {
            if (route === 'battle') { setBattleView('campaign'); setAutoStart(false); }
            if (route === 'hero') setHeroTrainingOpen(false);
            if (route === 'inventory') setInventoryTab('items');
            if (route === 'forge') setForgeFocusId(null);
            setScreen(route);
          }}
          onTrial={() => { setBattleView('trial'); setAutoStart(false); setScreen('battle'); }}
          onCave={() => { setBattleView('cave'); setAutoStart(false); setScreen('battle'); }}
          onCompanions={() => { setInventoryTab('followers'); setScreen('inventory'); }}
          onRunes={() => setScreen('runes')}
        />}
        {screen === 'shop' && <ShopScreen key={shopTab} initialTab={shopTab} focusCave={shopCaveFocus} onInventory={() => { setInventoryTab('equipment'); setScreen('inventory'); }} />}
        {screen === 'forge' && <ForgeScreen focusEquipmentId={forgeFocusId} userId={user.id}
          onInventory={() => { setInventoryTab('equipment'); setScreen('inventory'); }} onMap={() => setScreen('map')}
          onProfessions={() => setScreen('professions')}
          onBattle={() => { setBattleView(forgeReturnBattleView ?? 'campaign'); setForgeReturnBattleView(null); setAutoStart(false); setScreen('battle'); }} />}
        {screen === 'arena' && <ArenaScreen onActiveChange={setBattleLocked} onBack={() => setScreen('city')} backDisabled={battleLocked} onLeaderboard={() => { setLeaderboardInitialTab('rating'); setScreen('leaderboard'); }} onSeason={() => { setLeaderboardInitialTab('season'); setScreen('leaderboard'); }} onMessages={() => { if (!battleLocked) setScreen('messages'); }} saveStatus={saveStatus} />}
        {screen === 'leaderboard' && <LeaderboardScreen key={leaderboardInitialTab} user={user} initialTab={leaderboardInitialTab} onArena={() => setScreen('arena')} onEvents={() => setScreen('events')} onMessages={() => setScreen('messages')} />}
        {screen === 'quests' && <QuestsScreen userId={user.id} onSocialStatusChange={onSocialStatusChange} onSocialNavigate={setScreen} onMail={() => setScreen('messages')} onDaily={() => setEventDailyOpen(true)} onNavigate={(target) => {
          if (target === 'inventory') setInventoryTab('equipment');
          if (target === 'shop') setShopTab('equipment');
          if (target === 'battle') { setBattleView('campaign'); setAutoStart(false); }
          setScreen(target);
        }} />}
        {screen === 'games' && (
          <GamesScreen userId={user.id} onPlay={(gameId) => {
            if (gameId === 'slots' || gameId === 'wheel') return; // Both modes disabled by owner.
            captureGameEvent('territory_hall_game_open', { mode: gameId });
            setHallGame(gameId);
            setScreen('hall-play');
          }} />
        )}
        {screen === 'hall-play' && <HallPlayScreen game={hallGame} userId={user.id} onBack={() => setScreen('games')} />}
        {screen === 'professions' && (STAGE8_CLIENT_OPT_IN ? <Stage8ProfessionsScreen onNavigate={(target, tab) => {
          if (target === 'forge') openForge();
          else if (target === 'inventory') { setInventoryTab(tab ?? 'equipment'); setScreen('inventory'); }
          else setScreen(target);
        }} /> : <ProfessionsScreen onMap={() => setScreen('map')} onInventory={() => { setInventoryTab('items'); setScreen('inventory'); }} onForge={() => openForge()} />)}
        {screen === 'auction' && <AuctionScreen />}
        {screen === 'friends' && <FriendsScreen user={user} onHero={() => setScreen('hero')} onNavigate={setScreen} />}
        {screen === 'messages' && <MessagesScreen notify={notify} onQuests={() => setScreen('quests')} onDaily={() => setEventDailyOpen(true)} onCompanions={() => { setInventoryTab('followers'); setScreen('inventory'); }} />}
        {screen === 'events' && <EventsScreen onNavigate={setScreen} onDaily={() => setEventDailyOpen(true)} onSeason={() => { setLeaderboardInitialTab('season'); setScreen('leaderboard'); }} gatherReady={gatherReady} />}
        {screen === 'mortarion' && <MortarionBossScreen playerId={user.id} />}
        {screen === 'winter-marathon' && <WinterMarathonScreen playerId={user.id} />}
        {screen === 'clan' && <ClanScreen userId={user.id} notify={notify} onNavigate={setScreen} />}
        </Suspense>
        </SectionErrorBoundary>
      </main>

      {eventDailyOpen && <DailySheet onClose={() => setEventDailyOpen(false)} notify={notify} />}

      {/* Computer-only shortcuts: visible without scrolling the city's side
          panels. CSS keeps this entire bar hidden on phones and tablets. */}
      {screen === 'city' && (
        <nav className="territory-desktop-quicknav shrink-0" aria-label={language === 'en' ? 'Quick access' : 'Быстрый доступ'}>
          {[
            { id: 'arena', icon: '/ic-arena-viking.webp', label: translate('arena'), action: () => setScreen('arena') },
            { id: 'trials', icon: '/ic-trials.webp', label: translate('trials'), action: () => { setBattleView('trial'); setAutoStart(false); setScreen('battle'); } },
            { id: 'quests', icon: '/ic-quests.webp', label: translate('quests'), action: () => setScreen('quests') },
            { id: 'shop', icon: '/ic-shop.webp', label: translate('shop'), action: () => setScreen('shop') },
            { id: 'forge', icon: '/ic-forge.webp', label: translate('forge'), action: () => openForge() },
            { id: 'professions', icon: '/ic-professions-viking.webp', label: translate('professions'), action: () => setScreen('professions') },
          ].map((item) => (
            <button type="button" key={item.id} disabled={battleLocked} data-locked={lockText(item.id) ? 'true' : undefined}
              onClick={() => { const closed = lockText(item.id); if (closed) showLocked(item.id, closed); else item.action(); }}
              aria-label={lockText(item.id) ?? item.label} title={item.label}>
              <img src={item.icon} alt="" draggable={false} />
              <span>{item.label}</span>
            </button>
          ))}
        </nav>
      )}

      {!slotImmersive && <nav className="territory-nav shrink-0 z-30 border-t border-amber-500/25 bg-gradient-to-b from-[#161b24] to-[#0a0d12] px-1 pt-1 pb-1">
        <div className="flex items-end gap-0.5 h-[60px]">
          {NAV.map((t) => {
            const active = navActive === t.id;
            const center = t.id === 'battle';
            return (
              <button
                key={t.id}
                disabled={battleLocked}
                onPointerEnter={() => { void preloadSection(t.id); }}
                onPointerDown={() => { void preloadSection(t.id); }}
                onFocus={() => { void preloadSection(t.id); }}
                onClick={() => goNav(t.id)}
                aria-current={active ? 'page' : undefined}
                data-locked={lockText(t.id) ? 'true' : undefined}
                aria-label={lockText(t.id) ? lockText(t.id) : t.id === 'map' && gatherReady ? `${tNav(translate, t.label)} — ${language === 'en' ? 'resources ready' : 'ресурсы готовы'}` : tNav(translate, t.label)}
                className={`nav-btn relative disabled:opacity-40 disabled:cursor-not-allowed ${
                  center
                    ? `-mt-3 h-[70px] ${active ? 'border-sky-300/75 bg-gradient-to-b from-sky-600/60 to-[#0d1a33] ring-2 ring-sky-300/70 shadow-[0_0_14px_rgba(56,189,248,0.35)]' : 'border-amber-700/40 bg-gradient-to-b from-[#644126] to-[#312116] shadow-[inset_0_1px_0_rgba(255,222,157,0.25)]'}`
                    : active
                      ? 'border-amber-400/60 bg-gradient-to-b from-amber-500/25 to-amber-900/20'
                      : 'border-white/5 bg-white/[0.03]'
                }`}
              >
                <img
                  src={t.icon}
                  alt=""
                  draggable={false}
                  className={`object-contain transition-transform duration-200 ${center ? 'w-10 h-10' : t.id === 'hero' || t.id === 'map' ? 'w-9 h-9' : 'w-8 h-8'} ${active ? 'scale-110' : ''} `}
                />
                {lockText(t.id) && <span aria-hidden="true" className="section-lock"><Lock className="w-2.5 h-2.5" strokeWidth={3} /></span>}
                {t.id === 'map' && gatherReady && !lockText(t.id) && (
                  <span aria-hidden="true" className="absolute right-0 top-0 w-4 h-4 rounded-full bg-emerald-500 border border-emerald-200 flex items-center justify-center shadow-[0_0_10px_rgba(52,211,153,0.9)] animate-pulse">
                    <BellRing className="w-2.5 h-2.5 text-white" />
                  </span>
                )}
                <span className={`territory-nav-label text-[9px] tracking-tight font-bold max-w-full ${active ? 'text-white' : 'text-amber-100/75'}`}>{tNav(translate, t.label)}</span>
              </button>
            );
          })}
        </div>
      </nav>}

      {/* The cave is portaled directly to <body>. Keep this warning in <body>
          as well, above every fullscreen game, otherwise cave masks it. */}
      {isLandscapePhone && createPortal(
        <div data-testid="territory-portrait-only-overlay" role="alertdialog" aria-modal="true" className="territory-portrait-only-overlay fixed inset-0 flex items-center justify-center bg-[#070b12]/95 p-6 text-center backdrop-blur-md" style={{ zIndex: 2147483647, paddingTop: 'max(24px, env(safe-area-inset-top))', paddingBottom: 'max(24px, env(safe-area-inset-bottom))' }}>
          <div className="w-full max-w-sm rounded-3xl border border-sky-400/35 bg-gradient-to-b from-[#14283b] to-[#090f18] px-6 py-8 shadow-[0_0_50px_rgba(14,165,233,0.12)]">
            <div className="mx-auto mb-5 flex h-20 w-20 items-center justify-center rounded-2xl border border-sky-300/40 bg-sky-500/10 text-sky-200"><Smartphone className="h-12 w-12 rotate-90" strokeWidth={1.7} /></div>
            <h2 className="mb-3 text-xl font-extrabold leading-tight text-white">{translate('rotateTitle')}</h2>
            <p className="text-sm leading-relaxed text-slate-300">{translate('rotateBody')}</p>
            <div className="mt-5 inline-flex rounded-full border border-white/10 bg-black/30 p-1">
              <button onClick={() => setLanguage('ru')} className={`rounded-full px-4 py-1.5 text-sm font-bold ${language === 'ru' ? 'bg-amber-400 text-black' : 'text-slate-300'}`}>RU</button>
              <button onClick={() => setLanguage('en')} className={`rounded-full px-4 py-1.5 text-sm font-bold ${language === 'en' ? 'bg-amber-400 text-black' : 'text-slate-300'}`}>EN</button>
            </div>
          </div>
        </div>, document.body
      )}

      {toast && (
        <div key={toast.id} className={`pointer-events-none absolute left-1/2 -translate-x-1/2 ${screen === 'city' ? 'bottom-[206px]' : 'bottom-[84px]'} z-[60] w-[calc(100%-32px)] max-w-sm rounded-xl border border-amber-400/40 bg-[#1a1610]/95 px-3 py-2 text-center text-xs font-semibold text-amber-50 shadow-2xl animate-sheet-up`}>
          {toast.text}
        </div>
      )}
    </div>
  );
}

function App() {
  const { authState } = useAuth();
  const { t } = useLanguage();
  const { maintenance } = useStore(useLive);
  const [isAdmin, setIsAdmin] = useState(false);

  useEffect(() => {
    // Owner verification must still happen server-side, but it should not hold
    // the loading screen for ALL players while the admin API is slow.
    // Until verified the client has NO admin privileges, including maintenance
    // bypass. Never infer admin status from a cached token.
    void isVerifiedAdmin().then(setIsAdmin).catch(() => setIsAdmin(false));
    void fetchMaintenance().then((on) => useLive.set((s) => ({ ...s, maintenance: on }))).catch(() => {});
  }, []);

  if (authState.status === 'loading') return <Splash text={t('loadingHero')} />;
  if (maintenance && !isAdmin) return <MaintenanceScreen />;
  if (authState.status === 'guest') return <TelegramPrompt error={authState.error} />;
  return <GameShell key={authState.user.id} user={authState.user} isAdmin={isAdmin} />;
}

export default App;
