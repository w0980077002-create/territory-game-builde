import type { GameState } from './types';
import { saveCloudSave, saveTokens, walletVersions } from './cloud';
import { localSaveChain, type WalletVersion } from './walletVersion';
import { validSaveToken } from './saveToken';
import { validEconomySnapshot } from './economyInvariant';
import { supabase } from './supabase';

/**
 * Legacy Campaign/Trials victory WAL (write-ahead log).
 *
 * This is a local durability checkpoint, NOT a trusted reward ledger. The
 * original battle still resolves locally. Never replay combat, apply a reward
 * twice, or overwrite a newer server revision when recovering.
 */
type VictoryJournal = {
  version: 1;
  playerId: string;
  baseRevision: string;
  // Older journals can still be acknowledged by exact server readback.
  baseWallet?: { gold: number; gems: number };
  snapshot: GameState;
};
type StoredJournal = { journal: VictoryJournal; serialized: string };
type RecoveryProfile = {
  state: GameState;
  saveRevision: string;
  savedGameState: unknown;
  walletGold: number;
  walletGems: number;
};
const stagedChains = new WeakMap<object, { serialized: string; beforeReward: WalletVersion }>();
const PREFIX = 'territory:pve-victory-wal:v1:';
const PROBE = 'territory:pve-victory-wal:probe';
const ARCHIVE_PREFIX = 'territory:pve-victory-unresolved:v1:';
const MAX_ARCHIVED_CHECKPOINTS = 16;

/**
 * Last-resort, player-initiated recovery of an inaccessible account.
 * Never trust or apply the local victory to the server and never discard its
 * evidence. Copy the exact WAL bytes into a separate verified local archive
 * before releasing the blocking checkpoint. The cloud player remains canonical
 * until a support reconciliation establishes whether any rewards are missing.
 *
 * Caller must first successfully authenticate and load the latest cloud row;
 * this is NOT an automatic resolution of a save conflict.
 */
export function archiveUnresolvedPveVictoryForCloudEntry(playerId: string): boolean {
  if (!playerId.trim() || !validSaveToken(saveTokens.get(playerId))) return false;
  const sourceKey = key(playerId);
  try {
    const original = localStorage.getItem(sourceKey);
    if (original === null) return false;
    let destination: string | null = null;
    for (let i = 0; i < MAX_ARCHIVED_CHECKPOINTS; i++) {
      const candidate = ARCHIVE_PREFIX + playerId + ':' + i;
      const saved = localStorage.getItem(candidate);
      if (saved === original || saved === null) {
        destination = candidate;
        if (saved === null) localStorage.setItem(candidate, original);
        break;
      }
    }
    // Archive storage missing, full, or externally changed: keep WAL and block.
    if (!destination || localStorage.getItem(destination) !== original
      || localStorage.getItem(sourceKey) !== original) return false;
    localStorage.removeItem(sourceKey);
    return localStorage.getItem(sourceKey) === null
      && localStorage.getItem(destination) === original;
  } catch {
    return false;
  }
}

export function hasUnresolvedPveVictoryArchive(playerId: string): boolean {
  if (!playerId.trim()) return false;
  try {
    for (let i = 0; i < MAX_ARCHIVED_CHECKPOINTS; i++) {
      if (localStorage.getItem(ARCHIVE_PREFIX + playerId + ':' + i) !== null) return true;
    }
  } catch {
    // Never claim a clean reconciliation when local storage cannot be read.
    return true;
  }
  return false;
}


function key(playerId: string): string {
  return PREFIX + playerId;
}

/** Compare JSON values regardless of postgres jsonb key ordering. */
function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length
      && a.every((value, index) => sameJson(value, b[index]));
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  const others = Object.keys(right);
  return keys.length === others.length && keys.every(k => Object.prototype.hasOwnProperty.call(right, k)
    && sameJson(left[k], right[k]));
}

/**
 * PostgreSQL's territory_normalize_state_v4 rewrites derived baseline stats,
 * balanceVersion and normalized equipment *stat fields* during each save.
 * These deterministic server-only transformations do NOT change rewarded
 * equipment identity, level, quantity, currency, XP, materials or chest state.
 * Compare every other field exactly so missing loot or an unrelated write can
 * never silently confirm a victory.
 */
function comparableStoredVictory(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const copy = JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
  delete copy.balanceVersion; // normalized to 4 by the live trigger
  delete copy.saveWriteId; // #466 per-request write marker, not progress
  // The permanent-material trigger replaces the legacy material lots with a
  // single 9999-expiring mirror on every server save. This is not loot: the
  // authoritative quantity is forgeMaterials, compared exactly below.
  delete copy.forgeMaterialBatches;
  // The live BEFORE UPDATE trigger territory_normalize_state_v4 also calls
  // territory_normalize_gear_v4 for equipped, inventory and belt gear. Derived
  // stats/base fields can change during an otherwise correctly persisted win.
  // Keep item identity, slot, name, rarity, LEVEL, quantity and every other
  // field exact: accepting missing/extra loot or a different item is unsafe.
  const normalizeGearForReadback = (gear: unknown): void => {
    if (!gear || typeof gear !== 'object' || Array.isArray(gear)) return;
    const record = gear as Record<string, unknown>;
    for (const field of ['attack', 'defense', 'hp', 'critChance', 'baseStats', 'baseLevel', 'upgradeCount']) {
      delete record[field];
    }
  };
  if (copy.player && typeof copy.player === 'object' && !Array.isArray(copy.player)) {
    const player = copy.player as Record<string, unknown>;
    const existing = player.stats;
    if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
      const stats = existing as Record<string, unknown>;
      for (const field of ['maxHp','hp','attack','defense','critChance','critDamage']) delete stats[field];
      player.stats = stats;
    } else {
      player.stats = {};
    }
    if (player.equipped && typeof player.equipped === 'object' && !Array.isArray(player.equipped)) {
      for (const equipped of Object.values(player.equipped)) normalizeGearForReadback(equipped);
    }
  }
  for (const group of ['inventory', 'belt'] as const) {
    const items = copy[group];
    if (Array.isArray(items)) {
      for (const item of items) {
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          normalizeGearForReadback((item as Record<string, unknown>).equipment);
        }
      }
    }
  }
  return copy;
}
function samePersistedVictory(a: unknown, b: unknown): boolean {
  // Accept the server's cosmetic/material expiry normalization ONLY when the
  // raw server record contains the exact canonical mirror of its material
  // balance. A missing or extra forge material is still an unconfirmed win.
  // serverHasExactVictory passes the cloud row FIRST, journaled snapshot second.
  if (a && typeof a === 'object' && !Array.isArray(a)) {
    const server = a as Record<string, unknown>;
    if (Object.prototype.hasOwnProperty.call(server, 'forgeMaterialBatches')) {
      const balance = server.forgeMaterials;
      if (!Number.isSafeInteger(balance) || (balance as number) < 0) return false;
      const canonical = (balance as number) > 0
        ? [{ qty: balance, expiresAt: '9999-12-31T23:59:59.000Z' }] : [];
      if (!sameJson(server.forgeMaterialBatches, canonical)) return false;
    }
  }
  return sameJson(comparableStoredVictory(a), comparableStoredVictory(b));
}

function readJournal(playerId: string): StoredJournal | null | 'invalid' {
  if (!playerId) return 'invalid';
  try {
    const serialized = localStorage.getItem(key(playerId));
    if (serialized === null) return null;
    const record: unknown = JSON.parse(serialized);
    if (!record || typeof record !== 'object' || Array.isArray(record)) return 'invalid';
    const journal = record as VictoryJournal;
    if (journal.version !== 1 || journal.playerId !== playerId
      || !validSaveToken(journal.baseRevision) || !validEconomySnapshot(journal.snapshot)) return 'invalid';
    return { journal, serialized };
  } catch {
    // Unreadable or corrupt storage must fail closed, never erase a marker.
    return 'invalid';
  }
}

/** Fail closed before charging battle stones if persistent storage is disabled. */
export function canJournalPveVictory(): boolean {
  try {
    localStorage.setItem(PROBE, '1');
    const ok = localStorage.getItem(PROBE) === '1';
    localStorage.removeItem(PROBE);
    return ok;
  } catch {
    return false;
  }
}

export function pendingPveVictoryJournal(playerId: string): boolean {
  return readJournal(playerId) !== null;
}

/**
 * Call synchronously BEFORE updating the in-memory player state on victory.
 * Do not replace an unresolved checkpoint with a second victory.
 */
export function stagePveVictoryJournal(playerId: string, snapshot: GameState, beforeReward?: WalletVersion): boolean {
  if (!playerId || !validEconomySnapshot(snapshot)) return false;
  const existing = readJournal(playerId);
  if (existing === 'invalid') return false;
  if (existing) return sameJson(existing.journal.snapshot, JSON.parse(JSON.stringify(snapshot)));
  const baseRevision = saveTokens.get(playerId);
  const baseWallet = walletVersions.get(playerId);
  if (!validSaveToken(baseRevision) || !baseWallet) return false;
  const record: VictoryJournal = {
    version: 1, playerId, baseRevision, baseWallet: { ...baseWallet },
    snapshot: JSON.parse(JSON.stringify(snapshot)) as GameState,
  };
  try {
    const serialized = JSON.stringify(record);
    localStorage.setItem(key(playerId), serialized);
    if (localStorage.getItem(key(playerId)) !== serialized) return false;
    // Keep only the two pre-reward amounts in memory. Never restore writer
    // identity or permission to advance a revision from browser storage.
    const { gold, gems } = beforeReward ?? baseWallet;
    stagedChains.set(localSaveChain(baseWallet), { serialized, beforeReward: { gold, gems } });
    return true;
  } catch {
    return false;
  }
}

function clearMatchingJournal(playerId: string, stored: StoredJournal): boolean {
  try {
    if (localStorage.getItem(key(playerId)) !== stored.serialized) return false;
    localStorage.removeItem(key(playerId));
    const loaded = walletVersions.get(playerId);
    if (loaded) stagedChains.delete(localSaveChain(loaded));
    return localStorage.getItem(key(playerId)) === null;
  } catch {
    return false;
  }
}

/** A boolean ACK from a coalescing save queue alone is not proof of this victory. */
async function serverHasExactVictory(playerId: string, snapshot: GameState): Promise<string | null> {
  try {
    const { data, error } = await supabase.from('players')
      .select('game_state,gold,gems,updated_at').eq('id', playerId).maybeSingle();
    return !error && !!data && validSaveToken(data.updated_at)
      && data.gold === snapshot.player.gold && data.gems === snapshot.player.gems
      && samePersistedVictory(data.game_state, snapshot)
      ? data.updated_at : null;
  } catch {
    return null;
  }
}

/**
 * Save only the previously journaled snapshot, then read back the exact
 * owner-scoped cloud state. Never confirm or delete an unverified checkpoint.
 */
export async function persistPveVictoryJournal(playerId: string, snapshot: GameState): Promise<boolean> {
  const stored = readJournal(playerId);
  if (!stored || stored === 'invalid' || !sameJson(stored.journal.snapshot, JSON.parse(JSON.stringify(snapshot)))) return false;
  // A write may have succeeded just before the browser was killed/ACK was lost.
  const existingRevision = await serverHasExactVictory(playerId, snapshot);
  if (existingRevision) {
    // The network ACK may have vanished after DB commit. Until bootstrap
    // reloads its CAS token, the current session must NOT start a new fight.
    return existingRevision === saveTokens.get(playerId) && clearMatchingJournal(playerId, stored);
  }
  // Retry and boot both pass through here. The exact readback above may
  // itself race a profile refresh, so re-check the base before any write.
  const expected = stored.journal.baseWallet;
  const loaded = walletVersions.get(playerId);
  if (!expected || !loaded) return false;
  if (saveTokens.get(playerId) === stored.journal.baseRevision) {
    if (loaded.gold !== expected.gold || loaded.gems !== expected.gems) return false;
  } else {
    // An earlier local purchase may have just committed. Its acknowledgement
    // must match the wallet used to calculate this win, before adding loot.
    const staged = stagedChains.get(localSaveChain(loaded));
    if (!staged || staged.serialized !== stored.serialized
      || loaded.gold !== staged.beforeReward.gold || loaded.gems !== staged.beforeReward.gems) return false;
  }
  if (!await saveCloudSave(playerId, snapshot)) return false;
  const committedRevision = await serverHasExactVictory(playerId, snapshot);
  if (!committedRevision || committedRevision !== saveTokens.get(playerId)) return false;
  return clearMatchingJournal(playerId, stored);
}

/** Retry the exact journaled win, never an unrelated newer local state. */
export async function retryPveVictoryJournal(playerId: string): Promise<boolean> {
  const stored = readJournal(playerId);
  if (!stored || stored === 'invalid') return false;
  return persistPveVictoryJournal(playerId, stored.journal.snapshot);
}

/**
 * A narrow, verifiable reason to release a stale local Trial win. The live
 * server has already committed the EXACT chest receipt for the floor in this
 * WAL and advanced its authoritative Trial progress. The win can then be
 * acknowledged without overwriting newer cloud actions or granting rewards
 * again. Unlike a plain newer revision, an unrelated save is not enough.
 *
 * Keep using the raw owner-scoped cloud JSON, not a default-merged client copy.
 * All checks deliberately fail closed when fields are missing or inconsistent.
 */
function cloudProvesTrialVictory(
  playerId: string,
  stored: StoredJournal,
  profile: RecoveryProfile,
): boolean {
  const recorded = stored.journal.snapshot;
  const raw = profile.savedGameState;
  if (!validSaveToken(profile.saveRevision)
    || saveTokens.get(playerId) !== profile.saveRevision
    || !validEconomySnapshot(profile.state)
    || !raw || typeof raw !== 'object' || Array.isArray(raw)
    || !validEconomySnapshot(raw as GameState)
    || profile.walletGold !== profile.state.player.gold
    || profile.walletGems !== profile.state.player.gems) return false;
  const server = raw as GameState;
  if (server.player.gold !== profile.walletGold
    || server.player.gems !== profile.walletGems) return false;

  const floor = recorded.trialLevel - 1;
  // The last-trial-chest receipt proves the *same* rolled chest was saved.
  // Do not use a bare level/win count or an unrelated later save as proof.
  if (!Number.isSafeInteger(floor) || floor < 1
    || !Number.isSafeInteger(server.trialLevel)
    || server.trialLevel !== recorded.trialLevel
    || !Array.isArray(recorded.trialChestClaims)
    || !recorded.trialChestClaims.includes(floor)
    || !Array.isArray(server.trialChestClaims)
    || !server.trialChestClaims.includes(floor)
    || !Number.isSafeInteger(recorded.totalBattlesWon)
    || !Number.isSafeInteger(server.totalBattlesWon)
    || server.totalBattlesWon < recorded.totalBattlesWon) return false;
  // Old victories used a fully credited lastTrialChest receipt.
  // New wins persist an *unopened* floor and only the server pays out later.
  // A later opened-floor receipt proves the saved victory without recreating
  // the chest, while any unrelated save remains insufficient evidence.
  const legacyPaid = !!recorded.lastTrialChest && !!server.lastTrialChest
    && recorded.lastTrialChest.floor === floor
    && sameJson(recorded.lastTrialChest, server.lastTrialChest);
  const sealedConfirmed = Array.isArray(recorded.trialChestUnopenedFloors)
    && recorded.trialChestUnopenedFloors.includes(floor)
    && ((Array.isArray(server.trialChestUnopenedFloors)
        && server.trialChestUnopenedFloors.includes(floor))
      || (Array.isArray(server.trialChestOpenedFloors)
        && server.trialChestOpenedFloors.includes(floor)));
  if (!legacyPaid && !sealedConfirmed) return false;
  return true;
}

/**
 * Runs after authenticated cloud load but BEFORE hydrating useGame or starting
 * autosaves. On mismatched revisions, preserve the local WAL for manual
 * reconciliation; never restore a local snapshot on top of newer cloud data.
 */
export async function recoverPveVictoryOnBoot(
  playerId: string,
  profile: RecoveryProfile,
): Promise<{ state: GameState; recovered: boolean } | null> {
  const stored = readJournal(playerId);
  if (stored === null) return { state: profile.state, recovered: false };
  if (stored === 'invalid') return null;
  const snapshot = stored.journal.snapshot;
  if (samePersistedVictory(profile.savedGameState, snapshot)
    && profile.walletGold === snapshot.player.gold && profile.walletGems === snapshot.player.gems) {
    if (!clearMatchingJournal(playerId, stored)) return null;
    return { state: profile.state, recovered: true };
  }
  if (profile.saveRevision !== stored.journal.baseRevision) {
    // E.g. a confirmed Trial 7 chest is in the server row, but the local WAL
    // predates subsequent player actions. Preserve the WAL evidence verbatim
    // before letting the player in with the newer authoritative cloud hero.
    // Never use this path if the receipt is absent or mismatched.
    if (Date.parse(profile.saveRevision) <= Date.parse(stored.journal.baseRevision)
      || !cloudProvesTrialVictory(playerId, stored, profile)
      || !archiveUnresolvedPveVictoryForCloudEntry(playerId)) return null;
    return { state: profile.state, recovered: true };
  }
  // A wallet RPC can commit without moving updated_at. Boot has just loaded
  // its new balance into the writer. Keep the original CAS wallet bound to
  // this journal so recovery cannot undo that RPC using the refreshed token.
  const expected = stored.journal.baseWallet;
  if (!expected || expected.gold !== profile.walletGold || expected.gems !== profile.walletGems) return null;
  if (!await persistPveVictoryJournal(playerId, snapshot)) return null;
  return { state: snapshot, recovered: true };
}
