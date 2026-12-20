import { supabase } from './supabase';
import { ensurePlayerSession } from './auth';
import type { GameState } from './types';
import { createInitialGame, getComputedStats, xpForLevel } from './engine';
import { EQUIPMENT_BALANCE_VERSION, migrateGameStateBalance, capEquipmentToHeroLevel } from './equipmentBalance';
import { createCoalescingWriter } from './saveQueue';
import { reconcileFollowers } from './followers';
import { nextSaveTimestamp, validSaveToken } from './saveToken';
import { acknowledgeLocalSave, safeWalletVersion, walletMatchesVersion, type WalletVersion } from './walletVersion';
import { validEconomySnapshot } from './economyInvariant';
import { getPlayableAppearance } from './appearance';
import { samePersistedState } from './persistedState';

export interface CloudProfile {
  state: GameState;
  arenaRating: number;
  arenaWins: number;
  arenaLosses: number;
  vip: number;
  photoUrl: string | null;
  /** Raw server snapshot and revision, before local migrations or daily effects. */
  saveRevision: string;
  savedGameState: unknown;
  walletGold: number;
  walletGems: number;
  balanceMigrated?: boolean;
  rosterMigrated?: boolean;
}

function mergeWithDefaults(saved: Partial<GameState> | null, name: string): GameState {
  const defaults = createInitialGame();
  if (!saved) return { ...defaults, player: { ...defaults.player, name } };
  const migrated = migrateGameStateBalance(saved);
  const heroLevel = migrated.player?.level ?? defaults.player.level;
  // Stage8 is a registry mirror: loading it cannot certify or rewrite its stats.
  // Legacy gear retains the established normalization path.
  const equipped = Object.fromEntries(Object.entries(migrated.player?.equipped ?? {}).map(
    ([slot, eq]) => [slot, eq && !eq.id.startsWith('stage8_') ? capEquipmentToHeroLevel(eq, heroLevel) : eq],
  )) as GameState['player']['equipped'];
  const inventory = migrated.inventory?.map((item) => item.equipment
    ? { ...item, equipment: item.equipment.id.startsWith('stage8_')
      ? item.equipment : capEquipmentToHeroLevel(item.equipment, heroLevel) } : item);
  const belt = migrated.belt?.map((item) => item?.equipment
    ? { ...item, equipment: item.equipment.id.startsWith('stage8_')
      ? item.equipment : capEquipmentToHeroLevel(item.equipment, heroLevel) } : item);
  return {
    ...defaults,
    ...migrated,
    player: {
      ...defaults.player,
      ...migrated.player,
      stats: { ...defaults.player.stats, ...migrated.player?.stats },
      // Older isolated test adapters stub the engine without xpForLevel.
      xpToNext: typeof xpForLevel === 'function'
        ? xpForLevel(heroLevel)
        : (migrated.player?.xpToNext ?? defaults.player.xpToNext),
      equipped,
    },
    quests: migrated.quests?.length ? migrated.quests : defaults.quests,
    achievements: migrated.achievements?.length ? migrated.achievements : defaults.achievements,
    inventory: inventory ?? defaults.inventory,
    followers: reconcileFollowers(migrated.followers, heroLevel),
    // Ignore client-persisted reward claims until the authenticated RPC verifies them.
    halloweenCompanionVerified: false,
    gooseCompanionVerified: false,
    gooseCompanionTitle: undefined,
    activeFollowerId: migrated.activeFollowerId ?? null,
    belt: Array.from({ length: 7 }, (_, i) => belt?.[i] ?? null),
    activeDays: migrated.activeDays ?? 1,
    battleStones: migrated.battleStones ?? defaults.battleStones,
    settings: { ...defaults.settings, ...migrated.settings },
    blessing: migrated.blessing ?? defaults.blessing,
    dailyReward: migrated.dailyReward ?? defaults.dailyReward,
    mailClaimed: migrated.mailClaimed ?? [],
    trialLevel: migrated.trialLevel ?? 1,
    appearance: getPlayableAppearance(migrated.appearance),
    dailyStonesBought: migrated.dailyStonesBought ?? 0,
    dailyStonesDate: migrated.dailyStonesDate ?? defaults.dailyStonesDate,
  };
}

export async function loadCloudSave(userId: string, displayName: string, existingOnly = false): Promise<CloudProfile> {
  const { data, error } = await supabase
    .from('players')
    .select('game_state, gold, gems, arena_rating, arena_wins, arena_losses, display_name, vip_level, photo_url, updated_at')
    .eq('id', userId)
    .maybeSingle();

  if (error) throw new Error(error.message);

  if (!data) {
    // Recovery must never manufacture a replacement hero if an existing row
    // is unavailable (for example, due to an expired or mismatched session).
    if (existingOnly) throw new Error('Existing cloud save unavailable');
    const state = mergeWithDefaults(null, displayName);
    const { data: inserted, error: insertError } = await supabase
      .from('players')
      .insert({ id: userId, display_name: displayName, ...summaryColumns(state) })
      .select('updated_at,gold,gems')
      .single();
    if (insertError || !validSaveToken(inserted?.updated_at)) throw new Error(insertError?.message || 'Missing save revision');
    saveTokens.set(userId, inserted.updated_at);
    walletVersions.set(userId, safeWalletVersion(inserted, state.player));
    saveBlocked.delete(userId);
    unresolvedSaves.delete(userId);
    return { state, arenaRating: 1000, arenaWins: 0, arenaLosses: 0, vip: 0, photoUrl: null,
      saveRevision: inserted.updated_at, savedGameState: state,
      walletGold: inserted.gold, walletGems: inserted.gems };
  }

  if (!validSaveToken(data.updated_at)) throw new Error('Missing save revision');
  saveTokens.set(userId, data.updated_at);
  walletVersions.set(userId, safeWalletVersion(data, (data.game_state as Partial<GameState> | null)?.player));
  saveBlocked.delete(userId);
  unresolvedSaves.delete(userId);
  const savedState = data.game_state as Partial<GameState> | null;
  const balanceMigrated = !savedState || (savedState.balanceVersion ?? 0) < EQUIPMENT_BALANCE_VERSION;
  return {
    state: mergeWithDefaults(savedState, data.display_name || displayName),
    saveRevision: data.updated_at,
    savedGameState: data.game_state,
    walletGold: data.gold,
    walletGems: data.gems,
    balanceMigrated,
    rosterMigrated: !savedState || !savedState.followers?.some((f) => f.id === 'follower_6'),
    arenaRating: data.arena_rating,
    arenaWins: data.arena_wins,
    arenaLosses: data.arena_losses,
    vip: data.vip_level ?? 0,
    photoUrl: data.photo_url ?? null,
  };
}

function summaryColumns(state: GameState) {
  const stats = getComputedStats(state);
  return {
    level: state.player.level,
    xp: state.player.xp,
    gold: state.player.gold,
    gems: state.player.gems,
    energy: state.player.energy,
    max_energy: state.player.maxEnergy,
    current_chapter: state.currentChapter,
    chapter_wins: state.chapterWins,
    total_battles_won: state.totalBattlesWon,
    total_bosses_defeated: state.totalBossesDefeated,
    forge_materials: state.forgeMaterials,
    attack: stats.attack,
    defense: stats.defense,
    max_hp: stats.maxHp,
    crit_chance: stats.critChance,
    game_state: withoutSaveWriteId(state),
    updated_at: new Date().toISOString(),
  };
}

/** #466: a write marker is attached per request, never carried from a loaded row. */
function withoutSaveWriteId(state: GameState): GameState {
  if (!Object.prototype.hasOwnProperty.call(state, 'saveWriteId')) return state;
  const copy = { ...state };
  delete copy.saveWriteId;
  return copy;
}

function newSaveWriteId(): string {
  const random = globalThis.crypto?.randomUUID?.();
  if (random) return random;
  const bytes = new Uint8Array(16);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** An ordinary save whose reply was lost: its outcome is unknown until read back. */
interface UnresolvedSave { expected: string; writeId: string; gold: number; gems: number; state: GameState }
const unresolvedSaves = new Map<string, UnresolvedSave>();
// #466: the ordinary save currently on the wire, before its reply arrives.
const inflightSaves = new Map<string, UnresolvedSave>();
type SaveSendObserver = (userId: string, save: Readonly<UnresolvedSave>) => void;
let saveSendObserver: SaveSendObserver | null = null;

/** #466: let the victory journal bind a predecessor request just before it is sent. */
export function observeSaveSend(observer: SaveSendObserver | null): void {
  saveSendObserver = observer;
}

/** #466: the latest ordinary save whose commit is not acknowledged yet, if any. */
export function unconfirmedSave(userId: string): Readonly<UnresolvedSave> | null {
  return inflightSaves.get(userId) ?? unresolvedSaves.get(userId) ?? null;
}

/** The live economy guard assigns its own updated_at (never the client's proposal). */
export function movedPast(a: unknown, expected: string): boolean {
  return validSaveToken(a) && a !== expected && Date.parse(a) >= Date.parse(expected);
}

/**
 * #466: resolve a lost save reply by reading the owner's row once.
 * - 'unchanged': the row is still at the revision we expected; nothing committed.
 * - row data: OUR request committed: the revision moved past the one we expected and
 *   the row holds our unique write ID, our wallet and our full submitted state.
 *   The server assigns updated_at itself (#638), so its exact value proves nothing;
 *   comparing the whole state keeps an RPC that edited game_state from passing.
 * - 'conflict': the row moved and the move is not provably ours.
 * - null: the read itself failed; the outcome stays unknown.
 * Matching content, time or wallet alone never proves authorship (#616).
 */
async function resolveLostSave(userId: string, lost: UnresolvedSave):
  Promise<'unchanged' | 'conflict' | null | { updated_at: string; gold: number; gems: number }> {
  try {
    const { data, error } = await supabase.from('players')
      .select('updated_at,gold,gems,game_state').eq('id', userId).maybeSingle();
    if (error || !data || !validSaveToken(data.updated_at)) return null;
    const state = data.game_state as { saveWriteId?: unknown } | null;
    if (data.updated_at === lost.expected && data.gold === lost.gold && data.gems === lost.gems
      && state?.saveWriteId !== lost.writeId) return 'unchanged';
    if (state?.saveWriteId === lost.writeId && movedPast(data.updated_at, lost.expected)
      && data.gold === lost.gold && data.gems === lost.gems
      && samePersistedState(data.game_state, lost.state)) {
      return { updated_at: data.updated_at, gold: data.gold, gems: data.gems };
    }
    return 'conflict';
  } catch {
    return null;
  }
}

/** Version is anchored to the exact row loaded from Supabase (no schema change).
 * Different devices cannot blindly overwrite a newer server snapshot.
 * This is only a safety net, NOT economic protection from forged API updates.
 */
const saveTokens = new Map<string, string>();
const walletVersions = new Map<string, WalletVersion>();
const saveBlocked = new Set<string>();
// Invalidate queued pre-award saves before installing a server-credited state.
const saveGenerations = new Map<string,number>();

/** Freeze old queued writes while an atomic fortune operation is uncertain. */
export function protectFortuneSave(userId:string):void {
  saveGenerations.set(userId,(saveGenerations.get(userId)??0)+1);
  saveBlocked.add(userId);
}

/** The database definitively rolled back a rejected arena RPC (P0001).
 * Its pre-action CAS save was already acknowledged; only in this specific
 * case may subsequent ordinary saves be re-enabled without a reload.
 * Network timeouts and invalid receipts stay blocked as their outcome is unknown. */
export function releaseArenaRejectedAction(userId: string): void {
  saveBlocked.delete(userId);
}

export { saveTokens, walletVersions, saveBlocked };

/** One coalescing queue per authenticated player within this browser session. */
type PendingSave={columns:ReturnType<typeof summaryColumns>;generation:number};
const saveWriters = new Map<string, (request:PendingSave) => Promise<boolean>>();

export function saveCloudSave(userId: string, state: GameState): Promise<boolean> {
  // The SQL guard rejects malformed/contradictory snapshots. Fail locally first
  // so we never poison a pending save queue with invalid currency values.
  if (!validEconomySnapshot(state)) {
    console.error('Refusing invalid economy snapshot: no cloud write attempted');
    return Promise.resolve(false);
  }
  // Capture an immutable-by-convention snapshot BEFORE the asynchronous queue.
  // Without this, later state mutations can change the contents of a queued save.
  const snapshot:PendingSave={columns:summaryColumns(state),generation:saveGenerations.get(userId)??0};
  let writer = saveWriters.get(userId);
  if (!writer) {
    writer = createCoalescingWriter(async ({columns,generation}:PendingSave) => {
      if (saveBlocked.has(userId)||generation!==(saveGenerations.get(userId)??0)) return false;
      const expected = saveTokens.get(userId);
      const wallet = walletVersions.get(userId);
      if (!validSaveToken(expected) || !wallet) return false;
      // Prevent anonymous 401 writes after iOS Telegram WebView loses the
      // persisted Supabase session; restore only this hero's verified identity.
      if (!await ensurePlayerSession(userId)) {
        console.warn('Save postponed: Telegram session could not be verified');
        return false;
      }
      if (generation!==(saveGenerations.get(userId)??0)) return false;
      // #466: settle an earlier lost reply before sending anything new.
      const lost = unresolvedSaves.get(userId);
      if (lost) {
        // A reload or server receipt has re-anchored the revision since then.
        if (lost.expected !== expected) {
          unresolvedSaves.delete(userId);
          return writeNow(columns, generation);
        }
        const outcome = await resolveLostSave(userId, lost);
        if (generation!==(saveGenerations.get(userId)??0) || saveTokens.get(userId) !== expected) return false;
        if (outcome === null) return false;
        unresolvedSaves.delete(userId);
        if (outcome === 'conflict') {
          saveBlocked.add(userId);
          console.warn('Save conflict: refusing stale snapshot to protect player progress');
          return false;
        }
        if (outcome !== 'unchanged') {
          // Exactly the success path of the lost request, as if its reply had arrived.
          const confirmed = safeWalletVersion(outcome, { gold: lost.gold, gems: lost.gems });
          acknowledgeLocalSave(wallet, confirmed);
          walletVersions.set(userId, confirmed);
          saveTokens.set(userId, outcome.updated_at);
          // The earlier snapshot is committed; continue with this newer one.
          return writeNow(columns, generation);
        }
      }
      return writeNow(columns, generation);
    });
    const writeNow = async (request: PendingSave['columns'], generation: number): Promise<boolean> => {
      const expected = saveTokens.get(userId);
      const wallet = walletVersions.get(userId);
      if (!validSaveToken(expected) || !wallet) return false;
      const token = nextSaveTimestamp(expected);
      const writeId = newSaveWriteId();
      const columns = { ...request, game_state: { ...request.game_state, saveWriteId: writeId } };
      // Guard server-side currency changes that may not bump updated_at.
      // Example: profession RPC spends gems independently of this browser.
      let data: { updated_at?: unknown; gold?: unknown; gems?: unknown } | null = null;
      let error: { message: string } | null = null;
      const sent: UnresolvedSave = { expected, writeId, gold: columns.gold, gems: columns.gems, state: columns.game_state };
      inflightSaves.set(userId, sent);
      try {
        saveSendObserver?.(userId, sent);
      } catch {
        // Optional crash evidence only; never block an ordinary save.
      }
      try {
        ({ data, error } = await supabase.from('players')
          .update({ ...columns, updated_at: token })
          .eq('id', userId)
          .eq('updated_at', expected)
          .eq('gold', wallet.gold)
          .eq('gems', wallet.gems)
          .select('updated_at,gold,gems')
          .maybeSingle());
      } catch (thrown) {
        error = { message: thrown instanceof Error ? thrown.message : String(thrown) };
      }
      if (inflightSaves.get(userId) === sent) inflightSaves.delete(userId);
      if (generation!==(saveGenerations.get(userId)??0)) return false;
      if (error) {
        console.error('Save failed:', error.message);
        // The request may have committed before its reply was lost.
        unresolvedSaves.set(userId, sent);
        return false;
      }
      if (!validSaveToken(data?.updated_at)) {
        // Another device or a background server operation moved the row.
        // Never overwrite it with a stale snapshot. A blind retry is unsafe.
        saveBlocked.add(userId);
        console.warn('Save conflict: refusing stale snapshot to protect player progress');
        return false;
      }
      const nextWallet = safeWalletVersion(data, columns.game_state.player);
      if (!walletMatchesVersion(nextWallet, columns.game_state.player)) {
        saveBlocked.add(userId);
        console.error('Save acknowledgement differs from submitted wallet; reload required');
        return false;
      }
      acknowledgeLocalSave(wallet, nextWallet);
      walletVersions.set(userId, nextWallet);
      saveTokens.set(userId, data.updated_at);
      return true;
    };
    saveWriters.set(userId, writer);
  }
  return writer(snapshot);
}


/** Accept a server-authoritative Monopoly claim without restarting Telegram.
 * Invalidate queued old writes, then install the exact server revision and wallet
 * before subscribers are notified of the new game state. */
export function acceptMonopolyClaimReceipt(userId:string,response:unknown):GameState{
 if(!response||typeof response!=='object')throw new Error('monopoly_invalid_receipt');
 const receipt=response as Record<string,unknown>;
 const state=receipt.game_state as GameState;
 if(receipt.success!==true||!validSaveToken(receipt.updated_at)||
   !validEconomySnapshot(state)||!Array.isArray(state.inventory)||
   !Number.isSafeInteger(state.forgeMaterials))throw new Error('monopoly_invalid_receipt');
 const wallet=safeWalletVersion({gold:receipt.wallet_gold,gems:receipt.wallet_gems},state.player);
 if(!walletMatchesVersion(wallet,state.player))throw new Error('monopoly_invalid_receipt');
 const previous=saveTokens.get(userId);
 if(!validSaveToken(previous)||Date.parse(receipt.updated_at)<Date.parse(previous))throw new Error('monopoly_invalid_receipt');
 saveGenerations.set(userId,(saveGenerations.get(userId)??0)+1);
 saveTokens.set(userId,receipt.updated_at);
 walletVersions.set(userId,wallet);
 saveBlocked.delete(userId);
 return state;
}

/** Consume a confirmed adventure settlement using the existing save fence.
 * A receipt whose token is already loaded is a replay: never replace local
 * state with the old snapshot. Unknown ordering requires a fresh cloud load. */
export function validateAdventureSettlementReceipt(response:unknown,sessionId:string):GameState{
 if(!response || typeof response!=='object' || Array.isArray(response)) throw new Error('adventure_invalid_receipt');
 const receipt=response as Record<string,unknown>;
 const state=receipt.game_state as GameState;
 const reward=receipt.reward as Record<string,unknown> | null;
 const natural=(v:unknown,max=2147483647):v is number=>Number.isSafeInteger(v)&&Number(v)>=0&&Number(v)<=max;
 if(receipt.success!==true || receipt.session_id!==sessionId || !['hero_won','enemy_won','draw'].includes(String(receipt.outcome))
   || !natural(receipt.stage,100) || receipt.stage<1 || !natural(receipt.completed_stage,100)
   || !natural(receipt.unlocked_stage,100) || receipt.unlocked_stage<1
   || receipt.unlocked_stage!==Math.min(100,receipt.completed_stage+1)
   || (receipt.outcome==='hero_won' && receipt.completed_stage<receipt.stage)
   || !reward || typeof reward!=='object' || !natural(reward.gold) || !natural(reward.xp)
   || !Array.isArray(reward.items) || reward.items.length!==0
   || (receipt.outcome!=='hero_won' && (reward.gold!==0 || reward.xp!==0))
   || !validSaveToken(receipt.updated_at) || !validEconomySnapshot(state)
   || !Array.isArray(state.inventory) || !Number.isSafeInteger(state.forgeMaterials))
   throw new Error('adventure_invalid_receipt');
 const wallet=safeWalletVersion({gold:receipt.wallet_gold,gems:receipt.wallet_gems},state.player);
 if(!walletMatchesVersion(wallet,state.player))throw new Error('adventure_invalid_receipt');
 return state;
}
export function acceptAdventureSettlementReceipt(userId:string,response:unknown,sessionId:string):GameState|null{
 const state=validateAdventureSettlementReceipt(response,sessionId);
 const receipt=response as Record<string,unknown> & {updated_at:string};
 const wallet=safeWalletVersion({gold:receipt.wallet_gold,gems:receipt.wallet_gems},state.player);
 const previous=saveTokens.get(userId);
 if(!validSaveToken(previous))throw new Error('adventure_reload_required');
 if(receipt.updated_at===previous) return null;
 // Date.parse has millisecond precision; distinct timestamps within one ms
 // cannot be reliably ordered here and must be reloaded instead of guessed.
 if(Date.parse(receipt.updated_at)<=Date.parse(previous))throw new Error('adventure_reload_required');
 saveGenerations.set(userId,(saveGenerations.get(userId)??0)+1);
 saveTokens.set(userId,receipt.updated_at);
 walletVersions.set(userId,wallet);
 saveBlocked.delete(userId);
 return state;
}

/** Adopt the newest verified, owner-scoped server snapshot when a replayed
 * cave receipt predates other saved activity. No currency is issued.
 * Call only after authenticated server operation and owner-scoped row read.
 */
export function acceptAdventureLatestCloudSnapshot(
  userId: string, source: unknown, receiptUpdatedAt: unknown,
): GameState {
  if (!source || typeof source !== 'object' || Array.isArray(source))
    throw new Error('adventure_invalid_cloud_snapshot');
  const row = source as Record<string, unknown>;
  const state = row.game_state as GameState;
  if (row.id !== userId || !validSaveToken(row.updated_at)
    || !validSaveToken(receiptUpdatedAt) || !validEconomySnapshot(state)
    || !Array.isArray(state.inventory) || !Number.isSafeInteger(state.forgeMaterials))
    throw new Error('adventure_invalid_cloud_snapshot');
  const wallet = safeWalletVersion({ gold: row.gold, gems: row.gems }, state.player);
  if (!walletMatchesVersion(wallet, state.player))
    throw new Error('adventure_invalid_cloud_snapshot');
  const previous = saveTokens.get(userId);
  if ((validSaveToken(previous) && Date.parse(row.updated_at) < Date.parse(previous))
    || Date.parse(row.updated_at) < Date.parse(receiptUpdatedAt))
    throw new Error('adventure_reload_required');
  protectFortuneSave(userId); // invalidate queued older snapshots
  saveTokens.set(userId, row.updated_at);
  walletVersions.set(userId, wallet);
  return state; // caller retains the fence until original operation is resolved
}

/** Install an atomic one-stone PvE start debit from its durable server receipt.
 * A replay must never reapply an older snapshot over newer cloud progress. */
export function validateAdventureStartReceipt(response:unknown,sessionId:string):GameState{
 if(!response || typeof response!=='object' || Array.isArray(response))throw new Error('adventure_invalid_start_receipt');
 const receipt=response as Record<string,unknown>;
 const state=receipt.game_state as GameState;
 if(receipt.success!==true || receipt.session_id!==sessionId
   || !Number.isSafeInteger(receipt.battle_stones) || Number(receipt.battle_stones)<0
   || !validSaveToken(receipt.updated_at) || !validEconomySnapshot(state)
   || !Array.isArray(state.inventory) || !Number.isSafeInteger(state.forgeMaterials)
   || state.battleStones!==receipt.battle_stones)
   throw new Error('adventure_invalid_start_receipt');
 const wallet=safeWalletVersion({gold:receipt.wallet_gold,gems:receipt.wallet_gems},state.player);
 if(!walletMatchesVersion(wallet,state.player))throw new Error('adventure_invalid_start_receipt');
 return state;
}
export function acceptAdventureStartReceipt(userId:string,response:unknown,sessionId:string):GameState|null{
 const state=validateAdventureStartReceipt(response,sessionId);
 const receipt=response as Record<string,unknown> & {updated_at:string};
 const wallet=safeWalletVersion({gold:receipt.wallet_gold,gems:receipt.wallet_gems},state.player);
 const previous=saveTokens.get(userId);
 if(!validSaveToken(previous))throw new Error('adventure_reload_required');
 if(receipt.updated_at===previous)return null;
 if(Date.parse(receipt.updated_at)<=Date.parse(previous))throw new Error('adventure_reload_required');
 saveGenerations.set(userId,(saveGenerations.get(userId)??0)+1);
 saveTokens.set(userId,receipt.updated_at);
 walletVersions.set(userId,wallet);
 saveBlocked.delete(userId);
 return state;
}

/** Adopt a permanent license debit without letting a queued stale cloud save
 * restore the previous red-gem count or overwrite newer server game_state. */
export function acceptMasterLicenseReceipt(userId:string,receipt:{
  redBalance:number;gameState:GameState;updatedAt:string;gold:number;gems:number;
}):GameState{
  const state=receipt.gameState;
  if (!validSaveToken(receipt.updatedAt) || !validEconomySnapshot(state)
    || !Array.isArray(state.inventory) || state.player.redGems!==receipt.redBalance
    || !Number.isSafeInteger(receipt.redBalance) || receipt.redBalance<0)
    throw new Error('master_license_receipt_invalid');
  const wallet=safeWalletVersion({gold:receipt.gold,gems:receipt.gems},state.player);
  if(!walletMatchesVersion(wallet,state.player))throw new Error('master_license_wallet_mismatch');
  const previous=saveTokens.get(userId);
  if(!validSaveToken(previous)||Date.parse(receipt.updatedAt)<Date.parse(previous))
    throw new Error('master_license_reload_required');
  saveGenerations.set(userId,(saveGenerations.get(userId)??0)+1);
  saveTokens.set(userId,receipt.updatedAt);
  walletVersions.set(userId,wallet);
  saveBlocked.delete(userId);
  return state;
}

/** Read verified 65% per-item refund quote from the authenticated server. */
export async function readForgeRefundQuote(itemId: string): Promise<{ itemId: string; spent: number; refund: number } | null> {
  if (!itemId || itemId.length > 150) return null;
  const { data, error } = await supabase.rpc('territory_forge_refund_quote_65_v1', { p_item: itemId });
  if (error || !data || typeof data !== 'object' || data.eligible !== true
    || data.item_id !== itemId || !Number.isSafeInteger(data.spent_verified)
    || data.spent_verified < 1 || !Number.isSafeInteger(data.refund)
    || data.refund < 1 || data.refund !== Math.floor(data.spent_verified * 65 / 100)) return null;
  return { itemId, spent: data.spent_verified, refund: data.refund };
}

export interface GearBatchCandidate {
  itemId: string;
  kind: 'base' | 'refunded';
  awarded: number;
  spent: number;
}

export interface GearBatchQuote {
  eligible: GearBatchCandidate[];
  remainingToday: number;
}

/** Server-owned preview; no client price calculations or speculative legacy refunds. */
export async function readGearBatchQuote(): Promise<GearBatchQuote> {
  const { data, error } = await supabase.rpc('territory_inventory_batch_quote_253');
  if (error) throw new Error(error.message || 'batch_unavailable');
  if (!data || data.ready !== true || !Array.isArray(data.eligible)
    || data.eligible.length > 300
    || !Number.isSafeInteger(data.remaining_today)
    || data.remaining_today < 0 || data.remaining_today > 3) throw new Error('batch_quote_unavailable');
  const eligible: GearBatchCandidate[] = data.eligible.map((e: Record<string, unknown>) => {
    if (!e || typeof e !== 'object' || typeof e.item_id !== 'string'
      || e.item_id.length < 3 || e.item_id.length > 150
      || !['base', 'refunded'].includes(String(e.kind))
      || !Number.isSafeInteger(e.awarded) || (e.awarded as number) < 1
      || !Number.isSafeInteger(e.spent_verified) || (e.spent_verified as number) < 0
      || (e.kind === 'base' && (e.awarded !== 1 || e.spent_verified !== 0))
      || (e.kind === 'refunded' && e.awarded !== Math.floor((e.spent_verified as number) * 65 / 100))
    ) throw new Error('batch_quote_invalid');
    return { itemId: e.item_id, kind: e.kind as GearBatchCandidate['kind'],
      awarded: e.awarded as number, spent: e.spent_verified as number };
  });
  if (new Set(eligible.map((e) => e.itemId)).size !== eligible.length)
    throw new Error('batch_quote_duplicate');
  return { eligible, remainingToday: data.remaining_today };
}

/** Atomic batch settlement using the SAME revision/anti-stale protection as single salvage. */
export async function recycleCloudEquipmentBatch(
  userId: string, ids: string[],
): Promise<{ state: GameState; awarded: number; remainingToday: number }> {
  const revision = saveTokens.get(userId);
  if (!validSaveToken(revision) || saveBlocked.has(userId)
    || ids.length < 1 || ids.length > 10 || new Set(ids).size !== ids.length
    || ids.some((id) => id.length < 3 || id.length > 150)) throw new Error('batch_reload_required');
  const { data, error } = await supabase.rpc('territory_inventory_batch_salvage_253', {
    p_ids: ids, p_expected: revision,
  });
  if (error) throw new Error(error.message || 'batch_unavailable');
  if (!data || data.success !== true || data.action !== 'batch_salvage'
    || !validSaveToken(data.updated_at)
    || !Array.isArray(data.removed) || data.removed.length !== ids.length
    || !Number.isSafeInteger(data.awarded) || data.awarded < 1
    || !Number.isSafeInteger(data.remaining_today)
    || data.remaining_today < 0 || data.remaining_today > 3
    || !validEconomySnapshot(data.game_state as GameState)) throw new Error('batch_invalid_receipt');
  const state = data.game_state as GameState;
  const got = new Set<string>();
  let total = 0;
  for (const r of data.removed as { item_id?: string; awarded?: number; kind?: string; spent_verified?: number }[]) {
    if (!r || typeof r.item_id !== 'string' || !ids.includes(r.item_id)
      || got.has(r.item_id) || !Number.isSafeInteger(r.awarded) || (r.awarded ?? 0) < 1
      || !Number.isSafeInteger(r.spent_verified) || (r.spent_verified ?? 0) < 0
      || !['base', 'refunded'].includes(r.kind ?? '')
      || (r.kind === 'base' && (r.awarded !== 1 || r.spent_verified !== 0))
      || (r.kind === 'refunded' && r.awarded !== Math.floor((r.spent_verified ?? 0) * 65 / 100)))
      throw new Error('batch_invalid_receipt');
    got.add(r.item_id);
    total += r.awarded!;
  }
  if (got.size !== ids.length || total !== data.awarded
    || ids.some((id) => state.inventory.some((item) => item.id === id))) throw new Error('batch_invalid_receipt');
  const wallet = safeWalletVersion({ gold: data.gold, gems: data.gems }, state.player);
  if (!walletMatchesVersion(wallet, state.player)) throw new Error('batch_wallet_mismatch');
  saveGenerations.set(userId, (saveGenerations.get(userId) ?? 0) + 1);
  saveTokens.set(userId, data.updated_at);
  walletVersions.set(userId, wallet);
  saveBlocked.delete(userId);
  return { state, awarded: total, remainingToday: data.remaining_today };
}

/** One verified server-side inventory mutation. Call after awaiting saveCloudSave
 * for the EXACT current state; old snapshots must never resurrect consumed gear. */
export async function recycleCloudEquipment(
  userId: string,
  itemId: string,
  action: 'discard' | 'salvage',
  verifiedRefund = false,
): Promise<{ state: GameState; remainingToday: number; awarded: number }> {
  const revision = saveTokens.get(userId);
  if (!validSaveToken(revision) || saveBlocked.has(userId) || !itemId || itemId.length > 150) {
    throw new Error('recycle_reload_required');
  }
  if (verifiedRefund && action !== 'salvage') throw new Error('refund_invalid_action');
  const { data, error } = verifiedRefund
    ? await supabase.rpc('territory_inventory_recycle_refund_65_v1', { p_item: itemId, p_expected: revision })
    : await supabase.rpc('territory_inventory_recycle_v1', { p_item: itemId, p_action: action, p_expected: revision });
  if (error) throw new Error(error.message || 'recycle_unavailable');
  if (!data || typeof data !== 'object' || data.success !== true
      || data.item_id !== itemId || data.action !== action
      || !validSaveToken(data.updated_at)
      || !Number.isSafeInteger(data.remaining_today)
      || data.remaining_today < 0 || data.remaining_today > 3
      || (verifiedRefund
        ? !Number.isSafeInteger(data.spent_verified) || data.spent_verified < 1
          || !Number.isSafeInteger(data.awarded) || data.awarded < 1
          || data.awarded !== Math.floor(data.spent_verified * 65 / 100)
        : data.awarded !== (action === 'salvage' ? 1 : 0))
      || !validEconomySnapshot(data.game_state as GameState)) {
    throw new Error('recycle_invalid_receipt');
  }
  const state = data.game_state as GameState;
  if (state.inventory.some((item) => item.id === itemId)) throw new Error('recycle_item_still_present');
  const wallet = safeWalletVersion({ gold: data.gold, gems: data.gems }, state.player);
  if (!walletMatchesVersion(wallet, state.player)) throw new Error('recycle_wallet_mismatch');
  // Prevent a queued old snapshot from restoring recycled equipment.
  saveGenerations.set(userId, (saveGenerations.get(userId) ?? 0) + 1);
  // CAS token must follow the server's atomic update, not a guessed timestamp.
  saveTokens.set(userId, data.updated_at);
  walletVersions.set(userId, wallet);
  saveBlocked.delete(userId);
  return { state, remainingToday: data.remaining_today, awarded: data.awarded };
}

/** Server-only Game Hall payouts. Consume the exact cloud revision before
 * reflecting earned gold in local state, so autosaves never mint hall rewards. */
export async function claimHallGoldCloud(userId: string): Promise<{state:GameState;gold:number}> {
 const expected=saveTokens.get(userId);
 if(!validSaveToken(expected) || saveBlocked.has(userId))throw new Error('hall_reload_required');
 const {data,error}=await supabase.rpc('territory_hall_claim_v1',{p_expected:expected});
 if(error)throw new Error(error.message);
 if(!data || data.success!==true || !validSaveToken(data.updated_at) ||
  !Number.isSafeInteger(data.awarded) || data.awarded<1 ||
  !validEconomySnapshot(data.game_state as GameState))throw new Error('hall_invalid_receipt');
 // A verified payout must also invalidate queued pre-payout auto-saves,
 // otherwise an old snapshot could race the newly credited gold.
 const state=acceptMonopolyClaimReceipt(userId,data);
 return {state,gold:data.awarded};
}

/** Referral payouts are accepted only as server-verified, revisioned receipts.
 * All shards and sealed chests live in the private server ledger, not a user-editable save. */
export async function claimReferralCloud(userId: string): Promise<{
  state: GameState;
  receipt: {
    gold:number; gems:number; stones:number; materials:number;
    red_gems:number; welcome_elixirs:number; friends_claimed:number;
  };
}> {
 const expected=saveTokens.get(userId);
 if(!validSaveToken(expected) || saveBlocked.has(userId))throw new Error('referral_reload_required');
 const {data,error}=await supabase.rpc('territory_referral_claim_v1',{p_expected:expected});
 if(error) throw new Error(error.message);
 if(!data || typeof data!=='object' || data.success!==true || !validSaveToken(data.updated_at)
   || !validEconomySnapshot(data.game_state as GameState)) throw new Error('referral_invalid_receipt');
 const keys=['gold','gems','stones','materials','red_gems','welcome_elixirs','friends_claimed'] as const;
 for(const key of keys) {
   if(!Number.isSafeInteger(data[key]) || data[key]<0)throw new Error('referral_invalid_award');
 }
 const wallet=safeWalletVersion({gold:data.wallet_gold,gems:data.wallet_gems},(data.game_state as GameState).player);
 if(!walletMatchesVersion(wallet,(data.game_state as GameState).player))throw new Error('referral_wallet_mismatch');
 saveTokens.set(userId,data.updated_at);
 walletVersions.set(userId,wallet);
 saveBlocked.delete(userId);
 return {state:data.game_state as GameState,receipt:{
  gold:data.gold,gems:data.gems,stones:data.stones,materials:data.materials,
  red_gems:data.red_gems,welcome_elixirs:data.welcome_elixirs,friends_claimed:data.friends_claimed
 }};
}

export interface LeaderRow {
  player_id: string;
  display_name: string;
  level: number;
  arena_rating: number;
  arena_wins: number;
  total_battles_won: number;
  photo_url: string | null;
}

export async function getLeaderboard(limit = 100, orderBy: 'arena_rating' | 'arena_wins' | 'total_battles_won' = 'arena_rating'): Promise<LeaderRow[]> {
  const { data, error } = await supabase
    .from('leaderboard')
    .select('player_id, display_name, level, arena_rating, arena_wins, total_battles_won, photo_url')
    .order(orderBy, { ascending: false })
    .order('arena_rating', { ascending: false })
    .order('player_id', { ascending: true })
    .limit(limit);
  if (error) throw new Error(error.message);
  return (data ?? []) as LeaderRow[];
}

export interface PublicGear {
  slot: string;
  name: string;
  rarity: string;
  level: number;
  attack: number;
  defense: number;
  hp: number;
  critChance: number;
}

export interface PublicProfile {
  id: string;
  name: string;
  photo: string | null;
  level: number;
  vip: number;
  rating: number;
  wins: number;
  losses: number;
  attack: number;
  defense: number;
  maxHp: number;
  critChance: number;
  battlesWon: number;
  bosses: number;
  chapter: number;
  follower: { name: string; level: number } | null;
  equipped: PublicGear[];
}

export async function getPublicProfile(playerId: string): Promise<PublicProfile | null> {
  const { data, error } = await supabase.rpc('public_player_profile', { p_player: playerId });
  if (error) throw new Error(error.message);
  if (!data || typeof data !== 'object' || !('id' in data)) return null;
  const p = data as PublicProfile;
  return { ...p, equipped: Array.isArray(p.equipped) ? p.equipped : [] };
}
