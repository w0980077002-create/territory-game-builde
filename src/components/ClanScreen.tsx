import { useEffect, useState, useCallback, useRef } from 'react';
import {
  fetchClanDirectory, fetchClanState, fetchClanRankings,
  createClan, claimClanBoss, claimClanQuest,
  CLAN_CREATION_RED_GEMS_COST,
  clanApply, clanCancelApplication, clanAcceptInvite, clanDeclineInvite,
  clanLeave, clanKick, clanSetRole, clanTransfer,
  clanAcceptApp, clanRejectApp, clanInvitePlayer, clanInviteCandidates, clanChatSend, clanChatMute,
  clanBuildingUpgrade, clanBuildingCollect, clanBossAttack, clanBossSync,
  clanWarSignup, clanWarStrike,
  type ClanDirectory, type ClanState, type SimpleResult, type WalletReceipt,
} from '@/game/clanApi';import { unblockSave } from '@/game/cloudInt';
import { useGame } from '@/game/actions';
import { filterClanCatalog, getClanAccess } from '@/game/clanDiscovery';
import { useStore } from '@/game/store';
import { validEconomySnapshot } from '@/game/economyInvariant';
import { Swords, Crown, Shield, Coins, ChevronLeft, Send, Gem } from 'lucide-react';
import { useLanguage } from '@/game/i18n';
import { SocialTrail, type SocialDestination } from './social/SocialTrail';
import { ClanNextStep } from './social/ClanNextStep';
import { ClanCapital } from './social/ClanCapital';
import { ClanStyleLive } from './clans/ClanStyleLive';
import { cosmetics, type Appearance } from './clans/ClanStylePreview';
import './clanVisualFinish.css';

const CLAN_COLORS = ['#eab308', '#ef4444', '#22c55e', '#3b82f6', '#f97316', '#ec4899', '#14b8a6', '#a3e635'];
const EMBLEMS = ['🐺', '🦁', '🐉', '🦅', '🐻', '🐺', '⚔️', '🛡️', '🔥', '🌊', '⚡', '🌟'];

type Props = { userId: string; notify: (text: string) => void; onNavigate: (destination: SocialDestination) => void };

function errKey(error: string): string {
  const key = error.split('\n')[0].trim();
  if (/clan_not_enough_red_gems/.test(key)) return 'clanErrRedGems';
  if (/clan_not_enough_gold/.test(key)) return 'clanErrGold';
  if (/clan_bad_name/.test(key)) return 'clanErrName';
  if (/clan_bad_tag/.test(key)) return 'clanErrTag';
  if (/clan_bad_color/.test(key)) return 'clanErrColor';
  if (/clan_duplicate/.test(key)) return 'clanErrDuplicate';
  if (/clan_already_member/.test(key)) return 'clanErrAlreadyMember';
  if (/clan_no_permission/.test(key)) return 'clanErrPermission';
  if (/clan_full/.test(key)) return 'clanErrFull';
  if (/clan_level_required/.test(key)) return 'clanErrLevel';
  if (/clan_materials_expired|clan_invalid_materials/.test(key)) return 'clanErrReload';
  if (/clan_reload_save/.test(key)) return 'clanErrReload';
  if (/clan_chat_slow/.test(key)) return 'clanErrChatSlow';
  if (/clan_quest_locked/.test(key)) return 'clanErrQuestLocked';
  if (/clan_boss_claimed|no_damage/.test(key)) return 'clanErrBossClaimed';
  if (/clan_treasury_low/.test(key)) return 'clanErrTreasury';
  if (/clan_building_locked/.test(key)) return 'clanErrBuildingLocked';
  if (/clan_building_(busy|max)/.test(key)) return 'clanErrBuildingBusy';
  if (/clan_leader_must_transfer/.test(key)) return 'clanErrTransfer';
  if (/clan_rewards_pending/.test(key)) return 'clan_rewards_pending';
  if (/clan_war_active/.test(key)) return 'clan_war_active';
  if (/clan_login_required/.test(key)) return 'clanErrReload';
  if (/clan_invalid_wallet|clan_invalid_receipt/.test(key)) return 'clanErrReload';
  if (/row-level security|permission denied/.test(key)) return 'clanErrPermission';
  return 'clanErrGeneric';
}

function isStateShaped(v: unknown): v is ClanState {
  return !!v && typeof v === 'object' && 'clan' in (v as object) && 'members' in (v as object);
}

function Emblem({ emblem, color1, color2, size = 40, frame }: { emblem: number; color1: string; color2: string; size?: number; frame?: string }) {
  return (
    <div
      className="flex items-center justify-center rounded-xl border-2 shrink-0"
      style={{ width: size, height: size, background: `linear-gradient(135deg, ${color1}, ${color2})`, borderColor: frame ?? color1, boxShadow: frame ? '0 0 0 2px '+frame+'66' : undefined, fontSize: size * 0.5 }}
    >
      <span>{EMBLEMS[(emblem - 1 + EMBLEMS.length) % EMBLEMS.length]}</span>
    </div>
  );
}

function ApplyButton({ onResult, children, className }: { onResult: () => Promise<SimpleResult>; children: React.ReactNode; className?: string }) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      disabled={busy}
      className={className ?? 'rounded-xl border border-amber-400/40 bg-amber-500/15 px-4 py-2 text-sm font-bold text-amber-100 active:scale-95 transition-transform disabled:opacity-50'}
      onClick={async () => { setBusy(true); const r = await onResult(); setBusy(false); return r; }}
    >
      {children}
    </button>
  );
}

export function ClanScreen({ userId, notify, onNavigate }: Props) {
  const { language, t } = useLanguage();
  const [dir, setDir] = useState<ClanDirectory | null>(null);
  const [clanId, setClanId] = useState<string | null>(null);
  const [state, setState] = useState<ClanState | null>(null);
  const [styleState, setStyleState] = useState<{userId:string;clanId:string;appearance:Appearance}|null>(null);
  const appearance = styleState && styleState.userId===userId && styleState.clanId===state?.clan.id ? styleState.appearance : null;
  const frame=cosmetics.find(c=>c.slot==='crest'&&c.sku===appearance?.crest);
  const banner=cosmetics.find(c=>c.slot==='banner'&&c.sku===appearance?.banner);
  const capitalTheme=cosmetics.find(c=>c.slot==='capital'&&c.sku===appearance?.capital);
  const [rankings, setRankings] = useState<Awaited<ReturnType<typeof fetchClanRankings>> | null>(null);
  const [view, setView] = useState<'home' | 'browse' | 'create' | 'detail' | 'rankings'>('home');
  const [search, setSearch] = useState('');
  const [availableOnly, setAvailableOnly] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [chatDraft, setChatDraft] = useState('');
  const [invitePlayer, setInvitePlayer] = useState('');
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [transferPlayerId, setTransferPlayerId] = useState<string | null>(null);
  const transferDialog = useRef<HTMLDialogElement>(null);
  const transferPlayer = view === 'detail' && state?.my_role === 'leader'
    ? state.members.find(m => m.player_id === transferPlayerId && m.player_id !== userId && m.role !== 'leader')
    : undefined;
  const [inviteCandidates, setInviteCandidates] = useState<Awaited<ReturnType<typeof clanInviteCandidates>>>([]);

  useEffect(() => {
    if (!transferPlayer) return;
    const dialog = transferDialog.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, [transferPlayer]);

  // create form
  const [form, setForm] = useState({ name: '', tag: '', emblem: 1, color1: CLAN_COLORS[0], color2: '#1e293b', description: '', joinMode: 'apply', minLevel: 1 });

  const applyState = useCallback((receipt: WalletReceipt) => {
    if (validEconomySnapshot(receipt.state)) {
      useGame.set(receipt.state);
    } else {
      unblockSave(userId);
    }
  }, [userId]);

  const run = useCallback(async (fn: () => Promise<void>) => {
    setBusy(true); setError(null);
    try { await fn(); } catch (e) { setError(errKey(e instanceof Error ? e.message : 'clan_error')); } finally { setBusy(false); }
  }, []);

  // One server-changing clan action at a time, including before React renders
  // disabled buttons. On an ambiguous result, hide stale actionable receipts
  // until the player explicitly reloads the authoritative server state.
  const mutationLock = useRef(false);
  const runMutation = useCallback(async (fn: () => Promise<void>) => {
    if (mutationLock.current) return;
    mutationLock.current = true;
    setBusy(true); setError(null);
    try {
      await fn();
    } catch (e) {
      setState(null);
      setDir(null);
      setError(errKey(e instanceof Error ? e.message : 'clan_error'));
    } finally {
      mutationLock.current = false;
      setBusy(false);
    }
  }, []);

  const loadDirectory = useCallback(async (query = '') => {
    const d = await fetchClanDirectory(query);
    setDir(d);
    if (d.my_clan_id) { setClanId(d.my_clan_id); setView('detail'); }
  }, []);

  useEffect(() => { void run(() => loadDirectory('')); }, [run, loadDirectory]);

  const loadState = useCallback(async (id: string) => {
    setState(null);
    setTransferPlayerId(null);
    const s = await fetchClanState(id, userId);
    if (isStateShaped(s)) setState(s);
    else throw new Error('clan_error');
  }, [userId]);

  useEffect(() => {
    if (clanId && view === 'detail') { void run(() => loadState(clanId)); }
  }, [clanId, view, run, loadState]);

  const loadRankings = useCallback(async () => {
    const r = await fetchClanRankings();
    setRankings(r);
  }, []);

  useEffect(() => { if (view === 'rankings') void run(loadRankings); }, [view, run, loadRankings]);

  // Refresh only read-only clan state after returning from another Telegram
  // screen/device. Never replay contributions, claims or other mutations.
  const lastResumeCheck = useRef(Date.now());
  useEffect(() => {
    const refreshOnReturn = () => {
      if (document.visibilityState !== 'visible' || mutationLock.current || busy) return;
      const now = Date.now();
      if (now - lastResumeCheck.current < 45_000) return;
      lastResumeCheck.current = now;
      if (view === 'detail' && clanId) {
        void run(async () => {
          const directory = await fetchClanDirectory('');
          setDir(directory);
          if (directory.my_clan_id === clanId) {
            await loadState(clanId);
          } else if (directory.my_clan_id) {
            setClanId(directory.my_clan_id);
            setView('detail');
          } else {
            setClanId(null);
            setState(null);
            setView('home');
          }
        });
      } else if (view === 'rankings') {
        void run(loadRankings);
      } else {
        void run(() => loadDirectory(view === 'browse' ? search : ''));
      }
    };
    document.addEventListener('visibilitychange', refreshOnReturn);
    window.addEventListener('focus', refreshOnReturn);
    window.addEventListener('online', refreshOnReturn);
    return () => {
      document.removeEventListener('visibilitychange', refreshOnReturn);
      window.removeEventListener('focus', refreshOnReturn);
      window.removeEventListener('online', refreshOnReturn);
    };
  }, [busy, clanId, view, search, run, loadState, loadRankings, loadDirectory]);

  const openBrowse = () => { setView('browse'); void run(() => loadDirectory(search)); };

  const doCreate = () => runMutation(async () => {
    const receipt = await createClan(userId, {
      name: form.name.trim(), tag: form.tag.trim(), emblem: form.emblem,
      color1: form.color1, color2: form.color2, description: form.description,
      joinMode: form.joinMode, minLevel: form.minLevel,
    });
    applyState(receipt);
    setClanId(receipt.clan_id);
    setView('detail');
    notify(t('clanCreated'));
  });

  const doBossClaim = (bossNo?: number) => runMutation(async () => {
    if (!clanId) return;
    const receipt = await claimClanBoss(userId, clanId, bossNo);
    applyState(receipt);
    await loadState(clanId);
    notify(t('clanRewardClaimed'));
  });

  const doQuestClaim = (questId: string) => runMutation(async () => {
    if (!clanId) return;
    const receipt = await claimClanQuest(userId, clanId, questId);
    applyState(receipt);
    await loadState(clanId);
    notify(t('clanRewardClaimed'));
  });

  const simple = (fn: () => Promise<SimpleResult>, after?: () => Promise<void>) => runMutation(async () => {
    const r = await fn();
    if (!r.ok) throw new Error(r.error);
    if (after) await after();
  });

  // A refused upgrade is ordinary: say why and keep the clan on screen.
  const doUpgrade = (key: string) => runMutation(async () => {
    if (!clanId) return;
    const r = await clanBuildingUpgrade(clanId, key);
    await loadState(clanId);
    if (!r.ok) setError(errKey(r.error));
  });

  const doTransfer = () => {
    if (busy || !clanId || !transferPlayer) return;
    void simple(() => {
      setTransferPlayerId(null);
      return clanTransfer(transferPlayer.player_id);
    }, () => loadState(clanId));
  };

  const doSendChat = () => runMutation(async () => {
    if (!clanId || !chatDraft.trim()) return;
    const body = chatDraft.trim().slice(0, 300);
    const r = await clanChatSend(clanId, body);
    if (!r.ok) throw new Error(r.error);
    setChatDraft('');
    await loadState(clanId);
  });

  const doLeave = () => runMutation(async () => {
    const r = await clanLeave();
    if (!r.ok) throw new Error(r.error);
    setConfirmLeave(false);
    setClanId(null); setState(null); setView('home');
    await loadDirectory('');
  });

  const player = useStore(useGame).player;
  const redGems = player.redGems;
  const visibleClans = dir ? filterClanCatalog(dir.clans, dir.my_applications, player.level, availableOnly) : [];
  if (busy && !state && !dir) {
    return <div className="py-16 text-center text-sm text-gray-400">{t('loadingHero')}</div>;
  }

  return (
    <div className="viking-screen viking-screen--clan space-y-3 pb-4" data-testid="clan-social-screen">
      <SocialTrail active="clan" onNavigate={onNavigate}
        detail={state
          ? (language === 'en' ? `${state.clan.members} clan members · level ${state.clan.level}` : `${state.clan.members} участников · уровень ${state.clan.level}`)
          : dir?.my_invites.length
            ? (language === 'en' ? `${dir.my_invites.length} clan invitations` : `Приглашений в клан: ${dir.my_invites.length}`)
            : undefined} />
      {error && (
        <div role="alert" className="mb-3 rounded-xl border border-red-500/40 bg-red-950/60 px-3 py-2 text-xs font-semibold text-red-100" onClick={() => setError(null)}>
          {error === 'clan_rewards_pending'
            ? (language === 'en' ? 'Claim earned boss rewards before disbanding the clan.' : 'Забери заработанные награды босса перед роспуском клана.')
            : error === 'clan_war_active'
              ? (language === 'en' ? 'Finish the active clan war before disbanding.' : 'Дождись окончания клановой войны перед роспуском.')
              : t(error)}
        </div>
      )}

      {view === 'home' && (
        <div className="space-y-3">
          {!dir && !busy && <div role="status" className="rounded-xl border border-amber-400/50 bg-[#39251a] p-3 text-center">
            <p className="mb-2 text-xs text-amber-100">{language === 'en' ? 'Clan directory is unavailable. Your clan progress is safe.' : 'Список кланов недоступен. Прогресс клана сохранён.'}</p>
            <button type="button" onClick={() => void run(() => loadDirectory(''))} className="min-h-11 w-full rounded-xl border border-amber-300/70 bg-amber-900/50 text-sm font-bold text-amber-100">
              {language === 'en' ? 'Retry clan directory' : 'Повторить загрузку кланов'}
            </button>
          </div>}
          <div className="clan-fortress-hero text-center" style={{
            backgroundImage: `linear-gradient(180deg,rgba(18,14,11,.26),rgba(23,13,8,.9) 77%),url("${import.meta.env.BASE_URL}assets/territory/scenes/winter-cliff-approved.webp")`,
          }}>
            <div className="clan-fortress-hero__crest" aria-hidden="true">
              <img src={import.meta.env.BASE_URL + 'nav-clan.webp'} alt="" draggable={false} />
            </div>
            <h2 className="text-lg font-bold text-white mb-1">{t('clanTitle')}</h2>
            <p className="text-xs text-gray-400 leading-relaxed mb-4">{t('clanIntro')}</p>
            <div className="clan-fortress-hero__actions">
              <ApplyButton onResult={async () => { openBrowse(); return { ok: true }; }} className="rounded-xl bg-gradient-to-b from-amber-400 to-amber-600 px-4 py-2.5 text-sm font-extrabold text-black shadow-lg active:scale-95 transition-transform">
                {t('clanFind')}
              </ApplyButton>
              <ApplyButton onResult={async () => { setView('create'); return { ok: true }; }} className="rounded-xl border border-white/15 bg-white/5 px-4 py-2.5 text-sm font-bold text-white active:scale-95 transition-transform">
                {t('clanCreate')}
              </ApplyButton>
            </div>
          </div>
          {dir?.my_clan_id && <button onClick={() => { setClanId(dir.my_clan_id); setView('detail'); }} className="w-full rounded-xl border border-amber-400/40 py-3 text-amber-200">{t('clanTitle')} →</button>}
          <button onClick={() => setView('rankings')} className="w-full rounded-xl border border-white/15 py-3 text-sm font-bold text-amber-200">{t('clanRankings')}</button>
          {dir && dir.my_invites.length > 0 && (
            <div id="clan-invites" className="rounded-2xl border border-sky-500/30 bg-sky-950/30 p-3">
              <h3 className="mb-2 flex items-center gap-1.5 text-sm font-bold text-sky-200"><Gem className="w-4 h-4" /> {t('clanInvites')}</h3>
              {dir.my_invites.map((inv) => (
                <div key={inv.id} className="mb-2 flex flex-wrap items-center gap-2 rounded-xl bg-black/30 p-2 last:mb-0">
                  <Emblem emblem={inv.emblem} color1={inv.color1} color2={inv.color2} size={32} />
                  {/* Name gets its own line on phones; actions wrap below instead of squeezing it. */}
                  <div className="min-w-0 flex-1 basis-[calc(100%-44px)]">
                    <p className="truncate text-sm font-bold text-white">{inv.name} <span className="text-amber-300">[{inv.tag}]</span></p>
                    <p className="text-[10px] text-gray-400">{inv.members} {t('clanMembersShort')}</p>
                  </div>
                  <div className="ml-auto flex gap-2">
                  <button onClick={() => void simple(() => clanAcceptInvite(inv.clan_id), () => loadDirectory(''))} className="rounded-lg bg-emerald-500/20 border border-emerald-400/40 px-2.5 py-1.5 text-xs font-bold text-emerald-200">{t('clanAccept')}</button>
                  <button onClick={() => void simple(() => clanDeclineInvite(inv.clan_id), () => loadDirectory(''))} className="rounded-lg bg-white/5 border border-white/10 px-2.5 py-1.5 text-xs font-bold text-gray-300">{t('clanDecline')}</button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {view === 'browse' && (
        <div className="space-y-3">
          <div className="flex items-center gap-2">
            <button onClick={() => setView('home')} className="rounded-xl border border-white/10 bg-white/5 p-2 text-gray-300"><ChevronLeft className="w-4 h-4" /></button>
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') void run(() => loadDirectory(search)); }}
              placeholder={t('clanSearch')}
              className="min-w-0 flex-1 rounded-xl border border-white/10 bg-black/40 px-3 py-2 text-sm text-white placeholder:text-gray-500 focus:border-amber-400/50 focus:outline-none"
            />
            <button onClick={() => void run(() => loadDirectory(search))} className="rounded-xl bg-amber-500/20 border border-amber-400/40 px-3 py-2 text-xs font-bold text-amber-200">{t('clanSearchBtn')}</button>
          </div>
          {!dir && (busy
            ? <p className="py-8 text-center text-sm text-gray-400">{t('loadingHero')}</p>
            : <button type="button" onClick={() => void run(() => loadDirectory(search))}
                className="min-h-11 w-full rounded-xl border border-amber-400/60 bg-amber-900/40 px-3 py-2 text-sm font-bold text-amber-100">
                {language === 'en' ? 'Retry clan search' : 'Повторить поиск кланов'}
              </button>)}
          {dir && (
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" aria-pressed={availableOnly} onClick={() => setAvailableOnly(value => !value)}
                className={`min-h-11 rounded-xl border px-3 py-2 text-xs font-bold ${availableOnly ? 'border-amber-400 bg-amber-500/20 text-amber-100' : 'border-white/15 bg-white/5 text-gray-300'}`}>
                {language === 'en' ? 'Suitable level & space' : 'Подходят по уровню и местам'}
              </button>
              <p className="text-xs text-gray-400">{visibleClans.length}/{dir.clans.length} {language === 'en' ? 'search results' : 'результатов поиска'}</p>
            </div>
          )}
          {dir && dir.clans.length === 0 && <p className="py-8 text-center text-sm text-gray-400">{t('clanNone')}</p>}
          {dir && dir.clans.length > 0 && visibleClans.length === 0 && <p className="py-6 text-center text-sm text-gray-400">
            {language === 'en' ? 'No matching clans in these results. Turn off the filter or try another search.' : 'В этих результатах нет подходящих кланов. Отключи фильтр или измени поиск.'}
          </p>}
          {dir && visibleClans.map((c) => {
            const applied = dir.my_applications.includes(c.id);
            const { full, levelTooLow } = getClanAccess(c, player.level);
            return (
              <div key={c.id} className="rounded-2xl border border-white/10 bg-white/[0.04] p-3">
                <div className="flex items-center gap-2.5">
                  <Emblem emblem={c.emblem} color1={c.color1} color2={c.color2} />
                  <div className="flex-1 min-w-0">
                    <p className="truncate text-sm font-bold text-white">{c.name} <span style={{ color: c.color1 }}>[{c.tag}]</span></p>
                    <p className="text-[11px] text-gray-400">
                      {t('clanLevelShort')} {c.level} · {c.members}/{c.capacity} {t('clanMembersShort')}
                    </p>
                    {typeof c.online === 'number' && <p className={`text-[11px] ${c.online > 0 ? 'text-emerald-300' : 'text-gray-400'}`}>
                      {language === 'en' ? 'Active in last 5 min:' : 'Активны за 5 мин:'} {c.online}
                    </p>}
                  </div>
                  <div className="text-right">
                    <p className="text-xs font-bold text-amber-300">{c.rating}</p>
                    <p className="text-[9px] text-gray-500">{t('clanRating')}</p>
                  </div>
                </div>
                {c.description && <p className="mt-2 line-clamp-2 text-[11px] leading-relaxed text-gray-400">{c.description}</p>}
                {(full || levelTooLow) && <p className="mt-2 text-xs text-amber-200">
                  {full && (language === 'en' ? 'No free places.' : 'Нет свободных мест.')}
                  {full && levelTooLow && ' '}
                  {levelTooLow && (language === 'en' ? `Level ${c.min_level} required to join.` : `Для вступления нужен уровень ${c.min_level}.`)}
                </p>}
                <div className="mt-2.5 flex flex-wrap items-center gap-2">
                  {applied ? (
                    <button disabled={busy} onClick={() => void simple(() => clanCancelApplication(c.id), () => loadDirectory(search))} className="rounded-xl border border-white/15 bg-white/5 px-3.5 py-1.5 text-xs font-bold text-gray-300 disabled:opacity-40">{t('clanCancelApp')}</button>
                  ) : c.join_mode === 'open' ? (
                    <button
                      disabled={busy || full}
                      onClick={() => void simple(() => clanApply(c.id), () => loadDirectory(search))}
                      className="rounded-xl bg-emerald-500/20 border border-emerald-400/40 px-3.5 py-1.5 text-xs font-bold text-emerald-200 active:scale-95 transition-transform disabled:opacity-40"
                    >
                      {t('clanJoin')}
                    </button>
                  ) : c.join_mode === 'apply' ? (
                    <button
                      disabled={busy || full}
                      onClick={() => void simple(() => clanApply(c.id), () => loadDirectory(search))}
                      className="rounded-xl bg-amber-500/20 border border-amber-400/40 px-3.5 py-1.5 text-xs font-bold text-amber-200 active:scale-95 transition-transform disabled:opacity-40"
                    >
                      {t('clanApply')}
                    </button>
                  ) : (
                    <span className="text-[11px] font-semibold text-gray-500">{t('clanClosed')}</span>
                  )}
                  <span className="text-[10px] text-gray-500">
                    {c.join_mode === 'open' ? t('clanModeOpen') : c.join_mode === 'apply' ? t('clanModeApply') : ''} · {t('clanMinLevel')} {c.min_level}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {view === 'create' && (
        <div className="space-y-3">
          <div className="flex items-center gap-2">
            <button onClick={() => setView('home')} className="rounded-xl border border-white/10 bg-white/5 p-2 text-gray-300"><ChevronLeft className="w-4 h-4" /></button>
            <h2 className="text-base font-bold text-white">{t('clanCreate')}</h2>
          </div>
          <div className="rounded-2xl border border-white/10 bg-white/[0.04] p-4 space-y-3">
            <div>
              <label className="mb-1 block text-[11px] font-bold text-gray-300">{t('clanName')}</label>
              <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value.slice(0, 20) })} className="w-full rounded-xl border border-white/10 bg-black/40 px-3 py-2 text-sm text-white focus:border-amber-400/50 focus:outline-none" placeholder={t('clanNamePh')} />
            </div>
            <div>
              <label className="mb-1 block text-[11px] font-bold text-gray-300">{t('clanTag')}</label>
              <input value={form.tag} onChange={(e) => setForm({ ...form, tag: e.target.value.toUpperCase().slice(0, 5) })} className="w-full rounded-xl border border-white/10 bg-black/40 px-3 py-2 text-sm text-white uppercase focus:border-amber-400/50 focus:outline-none" placeholder={t('clanTagPh')} />
            </div>
            <div>
              <label className="mb-1 block text-[11px] font-bold text-gray-300">{t('clanEmblem')}</label>
              <div className="grid grid-cols-6 gap-1.5">
                {EMBLEMS.map((em, i) => (
                  <button key={i} onClick={() => setForm({ ...form, emblem: i + 1 })} className={`aspect-square rounded-xl border-2 text-lg ${form.emblem === i + 1 ? 'border-amber-400 bg-amber-500/15' : 'border-white/10 bg-black/30'}`}>{em}</button>
                ))}
              </div>
            </div>
            <div>
              <label className="mb-1 block text-[11px] font-bold text-gray-300">{t('clanColors')}</label>
              <div className="flex gap-1.5">
                {CLAN_COLORS.map((c) => (
                  <button key={c} onClick={() => setForm({ ...form, color1: c })} className={`h-7 w-7 rounded-lg border-2 ${form.color1 === c ? 'border-white' : 'border-transparent'}`} style={{ background: c }} aria-label={c} />
                ))}
              </div>
            </div>
            <div>
              <label className="mb-1 block text-[11px] font-bold text-gray-300">{t('clanDesc')}</label>
              <textarea value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value.slice(0, 500) })} rows={2} className="w-full rounded-xl border border-white/10 bg-black/40 px-3 py-2 text-sm text-white focus:border-amber-400/50 focus:outline-none resize-none" placeholder={t('clanDescPh')} />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="mb-1 block text-[11px] font-bold text-gray-300">{t('clanJoinMode')}</label>
                <select value={form.joinMode} onChange={(e) => setForm({ ...form, joinMode: e.target.value })} className="w-full rounded-xl border border-white/10 bg-black/40 px-2 py-2 text-sm text-white focus:outline-none">
                  <option value="open">{t('clanModeOpen')}</option>
                  <option value="apply">{t('clanModeApply')}</option>
                  <option value="closed">{t('clanModeClosed')}</option>
                </select>
              </div>
              <div>
                <label className="mb-1 block text-[11px] font-bold text-gray-300">{t('clanMinLevel')}</label>
                <select value={form.minLevel} onChange={(e) => setForm({ ...form, minLevel: Number(e.target.value) })} className="w-full rounded-xl border border-white/10 bg-black/40 px-2 py-2 text-sm text-white focus:outline-none">
                  {Array.from({ length: 30 }, (_, i) => i + 1).map((lv) => <option key={lv} value={lv}>{lv}</option>)}
                </select>
              </div>
            </div>
            <p className="flex items-center gap-1.5 text-[11px] font-semibold text-amber-300">
              <Gem className="w-3.5 h-3.5 text-red-400" /> {CLAN_CREATION_RED_GEMS_COST} — {t('clanCost')} ({t('clanYourRedGems')}: {redGems.toLocaleString()})
            </p>
            {player.level < 15 && <p className="text-xs text-amber-200">{language === 'en' ? 'Clan creation unlocks at level 15.' : 'Создание клана доступно с 15 уровня.'}</p>}
            <button
              disabled={busy || player.level < 15 || form.name.trim().length < 3 || form.tag.trim().length < 2 || redGems < CLAN_CREATION_RED_GEMS_COST}
              onClick={doCreate}
              className="w-full rounded-xl bg-gradient-to-b from-amber-400 to-amber-600 py-2.5 text-sm font-extrabold text-black shadow-lg active:scale-95 transition-transform disabled:opacity-40"
            >
              {t('clanCreateConfirm')}
            </button>
          </div>
        </div>
      )}

      {view === 'detail' && state && (
        <div className="space-y-3">
          <div className="flex items-center gap-2">
            <button onClick={() => { setView('home'); setClanId(null); setState(null); }} className="rounded-xl border border-white/10 bg-white/5 p-2 text-gray-300"><ChevronLeft className="w-4 h-4" /></button>
            <h2 className="min-w-0 flex-1 truncate text-base font-bold text-white">{state.clan.name} <span style={{ color: state.clan.color1 }}>[{state.clan.tag}]</span></h2>
            <button disabled={busy} onClick={() => void run(() => loadState(clanId!))} aria-label={language === 'en' ? 'Refresh clan' : 'Обновить клан'} className="rounded-xl border border-white/10 px-3 py-2 text-amber-200 disabled:opacity-40">↻</button>
          </div>

          <ClanNextStep state={state} onJump={(target) => document.getElementById(target)?.scrollIntoView({ behavior: 'smooth', block: 'start' })} />
          <div className="rounded-2xl border border-amber-500/25 bg-gradient-to-b from-[#1a1610] to-[#0e0c08] p-3">
            <div className="flex items-center gap-2.5">
              <Emblem emblem={state.clan.emblem} color1={state.clan.color1} color2={state.clan.color2} size={48} frame={frame?.color} />
              <div className="flex-1">
                <p className="text-sm font-bold text-white">{t('clanLevelShort')} {state.clan.level} · {t('clanRating')} {state.clan.rating}</p>
                <p className="text-[11px] text-gray-400">{state.clan.members}/{state.clan.capacity} {t('clanMembersShort')} · {t('clanMedals')}: {state.clan.season_medal}</p>
              </div>
            </div>
            {banner&&<div data-testid="clan-applied-banner" className="mt-2 rounded-lg border px-2 py-1 text-center text-xs font-bold" style={{borderColor:banner.color,color:banner.color,background:banner.color+'16'}}>{banner.motif} {banner[language==='en'?'en':'ru']}</div>}
            {frame&&<p data-testid="clan-applied-crest" className="mt-1 text-xs" style={{color:frame.color}}>{frame[language==='en'?'en':'ru']}</p>}
            <div className="mt-2 h-2 overflow-hidden rounded-full bg-black/40">
              <div className="h-full rounded-full bg-gradient-to-r from-amber-400 to-amber-600" style={{ width: `${Math.min(100, (state.clan.xp / Math.max(1, state.clan.xp_needed)) * 100)}%` }} />
            </div>
            <p className="mt-1 text-right text-[10px] text-gray-500">{state.clan.xp} / {state.clan.xp_needed}</p>
            <div className="mt-2 grid grid-cols-2 gap-2">
              <div className="rounded-xl bg-black/30 p-2 text-center">
                <p className="flex items-center justify-center gap-1 text-xs font-bold text-amber-300"><Coins className="w-3.5 h-3.5" /> {state.clan.treasury_gold.toLocaleString()}</p>
                <p className="text-[9px] text-gray-500">{t('clanTreasury')}</p>
              </div>
              <div className="rounded-xl bg-black/30 p-2 text-center">
                <p className="flex items-center justify-center gap-1 text-xs font-bold text-sky-300"><Shield className="w-3.5 h-3.5" /> {state.clan.treasury_points}</p>
                <p className="text-[9px] text-gray-500">{t('clanPoints')}</p>
              </div>
            </div>
          </div>

          {state.pending_boss_rewards.length > 0 && <div id="clan-boss-rewards" className="space-y-2 rounded-2xl border border-amber-400/40 bg-amber-950/20 p-3">
            <h3 className="text-sm font-bold text-amber-200">{language === 'en' ? 'Earned boss rewards' : 'Заработанные награды боссов'}</h3>
            {state.pending_boss_rewards.map(reward => <div key={reward.boss_no} className="flex items-center gap-2 rounded-xl bg-black/30 p-2">
              <span className="flex-1 text-xs text-white">{t('clanBoss')} #{reward.boss_no} · {reward.gold.toLocaleString()} 🪙</span>
              <button disabled={busy} onClick={() => void doBossClaim(reward.boss_no)} className="rounded-lg border border-amber-400/40 bg-amber-500/20 px-3 py-2 text-xs font-bold text-amber-200 disabled:opacity-40">{t('clanClaim')}</button>
            </div>)}
          </div>}

          {state.boss && (
            <div id="clan-boss" className="rounded-2xl border border-red-500/30 bg-red-950/20 p-3">
              <div className="mb-1.5 flex items-center justify-between">
                <h3 className="flex items-center gap-1.5 text-sm font-bold text-red-200"><Swords className="w-4 h-4" /> {t('clanBoss')} #{state.boss.boss_no}</h3>
                <span className="text-[10px] text-gray-400">{state.boss_attacks_left} {t('clanAttacksLeft')}</span>
              </div>
              <div className="h-3 overflow-hidden rounded-full bg-black/40">
                <div className="h-full rounded-full bg-gradient-to-r from-red-500 to-orange-500" style={{ width: `${Math.max(0, (state.boss.hp / Math.max(1, state.boss.max_hp)) * 100)}%` }} />
              </div>
              <p className="mt-1 text-[10px] text-gray-400">{state.boss.hp.toLocaleString()} / {state.boss.max_hp.toLocaleString()} HP · {t('clanMyDamage')}: {state.my_boss_damage.toLocaleString()}</p>
              <div className="mt-2 flex gap-2">
                {state.boss.hp > 0 && state.boss_attacks_left > 0 && (
                  <button disabled={busy} onClick={() => void simple(() => clanBossAttack(clanId!), () => loadState(clanId!))} className="flex-1 rounded-xl bg-gradient-to-b from-red-500 to-red-700 py-2 text-xs font-extrabold text-white active:scale-95 transition-transform">{t('clanAttackBoss')}</button>
                )}
                {state.boss.hp <= 0 && !state.boss_claimed && state.my_boss_damage > 0 && (
                  <button disabled={busy} onClick={() => void doBossClaim(state.boss?.boss_no)} className="flex-1 rounded-xl bg-gradient-to-b from-amber-400 to-amber-600 py-2 text-xs font-extrabold text-black active:scale-95 transition-transform">{t('clanClaim')}</button>
                )}
                {state.boss_claimed && <span className="flex-1 py-2 text-center text-xs font-bold text-emerald-400">{t('clanClaimed')}</span>}
              </div>
            </div>
          )}
          {!state.boss && (
            <button disabled={busy} onClick={() => void simple(() => clanBossSync(clanId!), () => loadState(clanId!))} className="w-full rounded-2xl border border-dashed border-red-500/40 bg-red-950/10 py-3 text-xs font-bold text-red-300 active:scale-95 transition-transform">
              {t('clanSpawnBoss')}
            </button>
          )}

          <ClanCapital buildings={state.buildings} clan={state.clan} role={state.my_role} busy={busy}
            theme={capitalTheme?{color:capitalTheme.color,label:capitalTheme[language==='en'?'en':'ru'],motif:capitalTheme.motif}:undefined}
            onUpgrade={(key) => void doUpgrade(key)}
            onCollect={() => void simple(() => clanBuildingCollect(clanId!), () => loadState(clanId!))} />

          <ClanStyleLive key={userId+':'+state.clan.id} clanId={state.clan.id} language={language==='en'?'en':'ru'}
            emblem={EMBLEMS[(state.clan.emblem-1+EMBLEMS.length)%EMBLEMS.length]}
            canManage={state.my_role==='leader'||state.my_role==='deputy'}
            onAppearance={next=>setStyleState(current=>next?{userId,clanId:state.clan.id,appearance:next}:current?.userId===userId&&current.clanId===state.clan.id?null:current)} />

          <div id="clan-quests" className="rounded-2xl border border-white/10 bg-white/[0.04] p-3">
            <h3 className="mb-2 text-sm font-bold text-white">{t('clanQuests')}</h3>
            {state.quests.length === 0 && <p className="text-[11px] text-gray-500">{t('clanNoQuests')}</p>}
            {state.quests.map((q) => (
              <div key={q.id} className="mb-2 flex items-center gap-2 rounded-xl bg-black/30 p-2 last:mb-0">
                <div className="flex-1 min-w-0">
                  <p className="truncate text-xs font-bold text-white">{t(`clanQ_${q.id}`)}</p>
                  <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-white/10">
                    <div className="h-full rounded-full bg-sky-400" style={{ width: `${Math.min(100, (q.progress / Math.max(1, q.target)) * 100)}%` }} />
                  </div>
                </div>
                {q.claimed ? (
                  <span className="text-[10px] font-bold text-emerald-400">{t('clanClaimed')}</span>
                ) : q.progress >= q.target && q.member >= q.member_req ? (
                  <button disabled={busy} onClick={() => doQuestClaim(q.id)} className="rounded-lg bg-amber-500/20 border border-amber-400/40 px-2.5 py-1 text-[11px] font-bold text-amber-200 active:scale-95 transition-transform">{t('clanClaim')}</button>
                ) : (
                  <span className="text-[10px] text-gray-500">{q.progress}/{q.target} · {q.member}/{q.member_req}</span>
                )}
              </div>
            ))}
          </div>

          {state.war && (
            <div id="clan-war" className="rounded-2xl border border-purple-500/30 bg-purple-950/20 p-3">
              <h3 className="mb-2 flex items-center gap-1.5 text-sm font-bold text-purple-200"><Swords className="w-4 h-4" /> {t('clanWar')} — {state.war.enemy_name} [{state.war.enemy_tag}]</h3>
              <div className="flex items-center justify-between text-center">
                <div className="flex-1">
                  <p className="text-lg font-extrabold text-amber-300">{state.war.my_side === 'a' ? state.war.score_a : state.war.score_b}</p>
                  <p className="text-[9px] text-gray-400">{t('clanYourSide')}</p>
                </div>
                <p className="text-xs font-bold text-gray-500">VS</p>
                <div className="flex-1">
                  <p className="text-lg font-extrabold text-red-300">{state.war.my_side === 'a' ? state.war.score_b : state.war.score_a}</p>
                  <p className="text-[9px] text-gray-400">{state.war.enemy_tag}</p>
                </div>
              </div>
              <button disabled={busy || state.my_war_strikes_today >= 5} onClick={() => void simple(() => clanWarStrike(clanId!), () => loadState(clanId!))} className="mt-2 w-full rounded-xl bg-gradient-to-b from-purple-500 to-purple-700 py-2 text-xs font-extrabold text-white active:scale-95 transition-transform disabled:opacity-40">
                {t('clanWarStrike')} ({state.my_war_strikes_today}/5)
              </button>
            </div>
          )}
          {!state.war && state.my_role !== 'member' && (
            <button disabled={busy} onClick={() => void simple(() => clanWarSignup(clanId!), () => loadState(clanId!))} className="w-full rounded-2xl border border-dashed border-purple-500/40 bg-purple-950/10 py-3 text-xs font-bold text-purple-300 active:scale-95 transition-transform">
              {t('clanWarSignup')}
            </button>
          )}

          {['leader', 'deputy', 'officer'].includes(state.my_role) && (
            <div className="space-y-2 rounded-2xl border border-white/10 bg-white/[0.04] p-3">
              <h3 className="text-sm font-bold text-white">{language === 'en' ? 'Applications and invitations' : 'Заявки и приглашения'}</h3>
              {state.applications.map((app) => <div key={app.player_id} className="flex items-center gap-2 rounded-xl bg-black/30 p-2">
                <span className="min-w-0 flex-1 truncate text-xs text-white">{app.name}</span>
                <button disabled={busy} onClick={() => void simple(() => clanAcceptApp(app.player_id), () => loadState(clanId!))} className="rounded-lg bg-emerald-500/20 px-2 py-2 text-xs text-emerald-200">{t('clanAccept')}</button>
                <button disabled={busy} onClick={() => void simple(() => clanRejectApp(app.player_id), () => loadState(clanId!))} className="rounded-lg bg-white/10 px-2 py-2 text-xs text-gray-200">{t('clanDecline')}</button>
              </div>)}
              <div className="flex gap-2">
                <input value={invitePlayer} onChange={(e) => setInvitePlayer(e.target.value.slice(0, 40))} placeholder={language === 'en' ? 'Player name (2+ letters)' : 'Имя игрока (от 2 символов)'} className="min-w-0 flex-1 rounded-xl border border-white/10 bg-black/40 px-3 py-2 text-xs text-white" />
                <button disabled={busy || invitePlayer.trim().length < 2} onClick={() => void run(async () => { setInviteCandidates(await clanInviteCandidates(invitePlayer)); })} className="rounded-xl bg-amber-500/20 px-3 py-2 text-xs font-bold text-amber-200 disabled:opacity-40">{t('clanSearchBtn')}</button>
              </div>
              {inviteCandidates.map(candidate => <div key={candidate.id} className="flex items-center gap-2 rounded-xl bg-black/30 p-2">
                <span className="min-w-0 flex-1 truncate text-xs text-white">{candidate.display_name}</span>
                <button disabled={busy} onClick={() => void simple(() => clanInvitePlayer(candidate.id), async () => { setInviteCandidates(current => current.filter(p => p.id !== candidate.id)); notify(language === 'en' ? 'Invitation sent' : 'Приглашение отправлено'); })} className="rounded-xl bg-amber-500/20 px-3 py-2 text-xs font-bold text-amber-200 disabled:opacity-40">{language === 'en' ? 'Invite' : 'Пригласить'}</button>
              </div>)}
            </div>
          )}

          <div className="rounded-2xl border border-white/10 bg-white/[0.04]">
            <h3 className="border-b border-white/10 p-3 pb-2 text-sm font-bold text-white">{t('clanMembers')} ({state.clan.members})</h3>
            {state.members.map((m) => {
              const canManage = (state.my_role === 'leader' && m.role !== 'leader') || (state.my_role === 'deputy' && ['officer', 'veteran', 'member'].includes(m.role)) || (state.my_role === 'officer' && m.role === 'member');
              const isMe = m.player_id === userId;
              return (
                <div key={m.player_id} className="flex items-center gap-2 border-b border-white/5 p-2.5 last:border-0">
                  <div className="w-7 h-7 rounded-lg bg-gradient-to-br from-slate-600 to-slate-800 flex items-center justify-center text-xs">
                    {m.role === 'leader' ? <Crown className="w-4 h-4 text-amber-400" /> : m.role === 'deputy' ? <Shield className="w-3.5 h-3.5 text-sky-400" /> : '👤'}
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="truncate text-xs font-bold text-white">
                      {m.display_name} {isMe && <span className="text-[9px] text-amber-300">({t('clanYou')})</span>}
                    </p>
                    <p className="text-[10px] text-gray-400">{t(`clanR_${m.role}`)}{isMe ? ` · ${t('clanLevelShort')} ${m.level}` : ''} · {t('clanPower')} {m.power.toLocaleString()}</p>
                    <p className="break-words text-[10px] text-amber-200" data-testid="clan-member-contribution">
                      {language === 'en' ? 'Contribution:' : 'Вклад:'} {m.contributed_gold.toLocaleString()} {language === 'en' ? 'gold' : 'золота'} · {m.contributed_points.toLocaleString()} {language === 'en' ? 'points' : 'очков'}
                    </p>
                  </div>
                  {m.online && <span className="h-2 w-2 rounded-full bg-emerald-400" title={t('clanOnline')} />}
                  {canManage && !isMe && (
                    <div className="flex flex-wrap justify-end gap-1 max-w-[45%]">
                      <button onClick={() => void simple(() => clanKick(m.player_id), () => loadState(clanId!))} className="rounded-lg bg-red-500/15 border border-red-400/30 px-2 py-1 text-[10px] font-bold text-red-300">{t('clanKick')}</button>
                      {state.my_role === 'leader' && (
                        <button type="button" disabled={busy} onClick={() => setTransferPlayerId(m.player_id)} className="rounded-lg bg-amber-500/15 border border-amber-400/30 px-2 py-1 text-[10px] font-bold text-amber-300 disabled:opacity-40">{t('clanTransfer')}</button>
                      )}
                      {(state.my_role === 'leader' || state.my_role === 'deputy') && (
                        <select disabled={busy} value={m.role} aria-label={language === 'en' ? 'Member role' : 'Роль участника'} onChange={(e) => void simple(() => clanSetRole(m.player_id, e.target.value), () => loadState(clanId!))} className="max-w-[110px] rounded-lg bg-slate-900 border border-sky-400/30 px-1 py-1 text-[10px] text-sky-300">
                          {(state.my_role === 'leader' ? ['deputy', 'officer', 'veteran', 'member'] : ['officer', 'veteran', 'member']).map(role => <option key={role} value={role}>{t(`clanR_${role}`)}</option>)}
                        </select>
                      )}
                      {['leader', 'deputy', 'officer'].includes(state.my_role) && (
                        <button onClick={() => void simple(() => clanChatMute(clanId!, m.player_id, 30), () => loadState(clanId!))} className="rounded-lg bg-white/5 border border-white/10 px-2 py-1 text-[10px] font-bold text-gray-300">🔇</button>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
            {state.my_role === 'leader' && state.clan.members > 1 && (
              <p className="mx-3 mt-3 text-xs text-amber-200">
                {language === 'en' ? 'Transfer leadership to a member before leaving.' : 'Перед выходом передай руководство другому участнику.'}
              </p>
            )}
            {confirmLeave && (
              <div role="alertdialog" aria-label={language === 'en' ? 'Confirm leaving clan' : 'Подтверждение выхода из клана'} className="mx-3 mt-3 rounded-xl border border-red-400/40 bg-red-950/30 p-3">
                <p className="mb-3 text-xs leading-relaxed text-red-100">
                  {state.my_role === 'leader' && state.clan.members === 1
                    ? (language === 'en' ? 'You are the last member. Leaving will disband this clan and its treasury. Claim earned rewards first.' : 'Ты последний участник. Выход распустит клан и его казну. Сначала забери заработанные награды.')
                    : (language === 'en' ? 'Leave this clan? Your personal hero progress stays unchanged.' : 'Выйти из клана? Личный прогресс героя не изменится.')}
                </p>
                <div className="flex gap-2">
                  <button type="button" disabled={busy} onClick={() => void doLeave()} className="min-h-10 flex-1 rounded-lg bg-red-600/70 px-2 text-xs font-bold text-white disabled:opacity-40">{language === 'en' ? 'Confirm' : 'Подтвердить'}</button>
                  <button type="button" disabled={busy} onClick={() => setConfirmLeave(false)} className="min-h-10 flex-1 rounded-lg border border-white/20 px-2 text-xs font-bold text-white disabled:opacity-40">{language === 'en' ? 'Cancel' : 'Отмена'}</button>
                </div>
              </div>
            )}
            <button type="button" disabled={busy || confirmLeave || (state.my_role === 'leader' && state.clan.members > 1)} onClick={() => setConfirmLeave(true)} className="m-3 w-[calc(100%-24px)] rounded-xl border border-red-400/40 bg-red-500/10 py-2 text-xs font-bold text-red-300 disabled:opacity-40">{t('clanLeave')}</button>
          </div>

          <div id="clan-chat" className="rounded-2xl border border-white/10 bg-white/[0.04] flex flex-col">
            <h3 className="border-b border-white/10 p-3 pb-2 text-sm font-bold text-white">{t('clanChat')}</h3>
            <div className="max-h-64 space-y-2 overflow-y-auto p-3">
              {state.chat.length === 0 && <p className="text-[11px] text-gray-500">{t('clanNoChat')}</p>}
              {state.chat.map((msg) => (
                <div key={msg.id} className={`rounded-xl p-2 ${msg.kind !== 'chat' ? 'bg-amber-500/10 border border-amber-400/20' : msg.author_id === userId ? 'bg-sky-500/10 border border-sky-400/20' : 'bg-black/30'}`}>
                  <p className="text-[10px] font-bold text-gray-300">
                    {msg.kind !== 'chat' ? `📜 ${t(`clanK_${msg.kind}`) || msg.kind}` : msg.author_name}
                    <span className="ml-1 font-normal text-gray-500">{new Date(msg.created_at).toLocaleTimeString(language === 'en' ? 'en-US' : 'ru-RU', { hour: '2-digit', minute: '2-digit' })}</span>
                  </p>
                  <p className="break-words text-xs leading-relaxed text-white">{msg.body}</p>
                </div>
              ))}
            </div>
            <div className="flex gap-2 border-t border-white/10 p-2">
              <input
                value={chatDraft}
                onChange={(e) => setChatDraft(e.target.value.slice(0, 300))}
                onKeyDown={(e) => { if (e.key === 'Enter') void doSendChat(); }}
                placeholder={t('clanChatPh')}
                className="min-w-0 flex-1 rounded-xl border border-white/10 bg-black/40 px-3 py-2 text-sm text-white placeholder:text-gray-500 focus:border-amber-400/50 focus:outline-none"
              />
              <button disabled={busy || !chatDraft.trim()} onClick={doSendChat} className="rounded-xl bg-amber-500/20 border border-amber-400/40 px-3 text-amber-200 active:scale-95 transition-transform disabled:opacity-40"><Send className="w-4 h-4" /></button>
            </div>
          </div>
        </div>
      )}

      {view === 'detail' && !state && <div className="space-y-2 py-6 text-center text-sm text-amber-100">
        <p>{busy ? t('loadingHero') : (language === 'en' ? 'Clan confirmation is unavailable. Refresh before another action.' : 'Нет подтверждения состояния клана. Обнови данные перед следующим действием.')}</p>
        {!busy && clanId && <button type="button" onClick={() => void run(() => loadState(clanId))} className="min-h-11 w-full rounded-xl border border-amber-400/60 bg-amber-900/40 font-bold">
          {language === 'en' ? 'Retry clan details' : 'Повторить загрузку клана'}
        </button>}
      </div>}

      {view === 'rankings' && !rankings && <div className="space-y-2 py-6 text-center text-sm text-amber-100">
        <p>{busy ? t('loadingHero') : (language === 'en' ? 'Clan rankings are unavailable.' : 'Рейтинг кланов пока недоступен.')}</p>
        {!busy && <button type="button" onClick={() => void run(loadRankings)} className="min-h-11 w-full rounded-xl border border-amber-400/60 bg-amber-900/40 font-bold">
          {language === 'en' ? 'Retry rankings' : 'Обновить рейтинг'}
        </button>}
      </div>}
      {view === 'rankings' && rankings && (
        <div className="space-y-3">
          <div className="flex items-center gap-2">
            <button onClick={() => setView('home')} className="rounded-xl border border-white/10 bg-white/5 p-2 text-gray-300"><ChevronLeft className="w-4 h-4" /></button>
            <h2 className="text-base font-bold text-white">{t('clanRankings')}</h2>
          </div>
          {rankings.clans.map((c, i) => (
            <div key={c.id} className={`flex items-center gap-2.5 rounded-xl border p-2.5 ${c.id === dir?.my_clan_id ? 'border-amber-400/50 bg-amber-500/10' : 'border-white/10 bg-white/[0.04]'}`}>
              <span className={`w-7 text-center text-sm font-extrabold ${i === 0 ? 'text-amber-400' : i === 1 ? 'text-slate-300' : i === 2 ? 'text-orange-400' : 'text-gray-500'}`}>{i + 1}</span>
              <Emblem emblem={c.emblem} color1={c.color1} color2={c.color2} size={30} />
              <div className="flex-1 min-w-0">
                <p className="truncate text-xs font-bold text-white">{c.name} <span style={{ color: c.color1 }}>[{c.tag}]</span></p>
                <p className="text-[10px] text-gray-400">{t('clanLevelShort')} {c.level} · {c.members} {t('clanMembersShort')}</p>
              </div>
              <span className="text-xs font-bold text-amber-300">{c.rating}</span>
            </div>
          ))}
        </div>
      )}

      {transferPlayer && (
        <dialog
          ref={transferDialog}
          aria-labelledby="clan-transfer-title"
          aria-describedby="clan-transfer-description"
          onCancel={event => { event.preventDefault(); setTransferPlayerId(null); }}
          className="fixed inset-0 !m-auto h-fit max-h-[calc(100%-2rem)] w-[calc(100%-2rem)] max-w-sm overflow-y-auto rounded-2xl border border-amber-400/40 bg-slate-950 p-4 text-white backdrop:bg-black/70"
        >
          <h2 id="clan-transfer-title" className="text-base font-bold text-amber-200">{t('clanTransfer')}</h2>
          <p id="clan-transfer-description" className="mt-2 break-words text-sm leading-relaxed text-slate-200">
            {language === 'en'
              ? `Transfer leadership to ${transferPlayer.display_name}? You will become an officer.`
              : `Передать лидерство игроку «${transferPlayer.display_name}»? Ты станешь офицером.`}
          </p>
          <div className="mt-4 grid grid-cols-2 gap-2">
            <button type="button" onClick={() => setTransferPlayerId(null)} className="min-h-11 rounded-lg border border-white/20 px-2 text-sm font-bold text-white">{language === 'en' ? 'Cancel' : 'Отмена'}</button>
            <button type="button" disabled={busy} onClick={doTransfer} className="min-h-11 rounded-lg bg-amber-400 px-2 text-sm font-bold text-slate-950 disabled:opacity-40">{language === 'en' ? 'Confirm' : 'Подтвердить'}</button>
          </div>
        </dialog>
      )}

      {dir && !dir.my_clan_id && view === 'home' && rankings === null && (
        <button onClick={openBrowse} className="sr-only">{t('clanFind')}</button>
      )}

    </div>
  );
}
