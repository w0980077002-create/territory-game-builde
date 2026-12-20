import type { GameState } from './types';
import { movedPast, observeSaveSend, saveCloudSave, saveTokens, unconfirmedSave, walletVersions } from './cloud';
import { localSaveChain, type WalletVersion } from './walletVersion';
import { validSaveToken } from './saveToken';
import { validEconomySnapshot } from './economyInvariant';
import { supabase } from './supabase';
import { backupPveVictoryJournal } from './pveVictoryArchive';
import { sameJson, samePersistedState as samePersistedVictory } from './persistedState';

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
 * #466 cold recovery. An ordinary save may be on the wire, or its reply lost,
 * when a victory is staged on top of it. If the app is killed, the next boot
 * sees a newer revision than the WAL base. That revision is ours only when it
 * moved past the base and holds our unique write ID, wallet and full state
 * (#639). This record keeps exactly that request, bound to the exact WAL bytes.
 * It is evidence only: never a reward, and never written to the server.
 */
type SentSave = { expected: string; writeId: string; gold: number; gems: number; state: GameState };
type PredecessorEvidence = {
  version: 1; playerId: string; journal: string;
  beforeReward: { gold: number; gems: number }; save: SentSave;
};
const EVIDENCE_PREFIX = 'territory:pve-victory-predecessor:v1:';
const stagedBases = new Map<string, { serialized: string; beforeReward: WalletVersion }>();

function evidenceKey(playerId: string): string {
  return EVIDENCE_PREFIX + playerId;
}

function readEvidence(playerId: string): { raw: string; entry: PredecessorEvidence } | null {
  try {
    const raw = localStorage.getItem(evidenceKey(playerId));
    if (raw === null) return null;
    const entry = JSON.parse(raw) as PredecessorEvidence;
    const save = entry?.save;
    if (entry?.version !== 1 || entry.playerId !== playerId || typeof entry.journal !== 'string'
      || !save || !validSaveToken(save.expected) || typeof save.writeId !== 'string' || save.writeId.length < 32
      || !Number.isSafeInteger(save.gold) || !Number.isSafeInteger(save.gems)
      || !entry.beforeReward || entry.beforeReward.gold !== save.gold || entry.beforeReward.gems !== save.gems
      || !save.state || typeof save.state !== 'object') return null;
    return { raw, entry };
  } catch {
    return null;
  }
}

/** Bind a sent ordinary save to the staged WAL whose base it shares. */
function bindPredecessor(playerId: string, save: Readonly<SentSave>): boolean {
  const staged = stagedBases.get(playerId);
  const stored = readJournal(playerId);
  if (!staged || !stored || stored === 'invalid' || stored.serialized !== staged.serialized) return false;
  // The victory's own write is proven by the exact readback, not by this record.
  if (save.expected !== stored.journal.baseRevision || samePersistedVictory(save.state, stored.journal.snapshot)
    || save.gold !== staged.beforeReward.gold || save.gems !== staged.beforeReward.gems
    || typeof save.writeId !== 'string' || save.writeId.length < 32) return false;
  try {
    const entry: PredecessorEvidence = {
      version: 1, playerId, journal: stored.serialized,
      beforeReward: { gold: staged.beforeReward.gold, gems: staged.beforeReward.gems },
      save: JSON.parse(JSON.stringify(save)) as SentSave,
    };
    const raw = JSON.stringify(entry);
    localStorage.setItem(evidenceKey(playerId), raw);
    return localStorage.getItem(evidenceKey(playerId)) === raw;
  } catch {
    return false;
  }
}

observeSaveSend((playerId, save) => { bindPredecessor(playerId, save); });

function removeEvidence(playerId: string, raw: string): void {
  try {
    if (localStorage.getItem(evidenceKey(playerId)) === raw) localStorage.removeItem(evidenceKey(playerId));
  } catch {
    // A stale record is harmless: it only ever matches its own exact WAL.
  }
}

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
    // #466: crash evidence bound to these exact WAL bytes has no further use.
    const evidence = readEvidence(playerId);
    if (evidence?.entry.journal === original) removeEvidence(playerId, evidence.raw);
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
    stagedBases.set(playerId, { serialized, beforeReward: { gold, gems } });
    // #466: an earlier save may be on the wire now. Keep its crash evidence.
    const sent = unconfirmedSave(playerId);
    if (sent) bindPredecessor(playerId, sent);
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
    if (stagedBases.get(playerId)?.serialized === stored.serialized) stagedBases.delete(playerId);
    const evidence = readEvidence(playerId);
    if (evidence?.entry.journal === stored.serialized) removeEvidence(playerId, evidence.raw);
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
    if (Date.parse(profile.saveRevision) > Date.parse(stored.journal.baseRevision)
      && cloudProvesTrialVictory(playerId, stored, profile)) {
      return archiveUnresolvedPveVictoryForCloudEntry(playerId) ? { state: profile.state, recovered: true } : null;
    }
    return recoverOwnPredecessor(playerId, stored, profile);
  }
  // A wallet RPC can commit without moving updated_at. Boot has just loaded
  // its new balance into the writer. Keep the original CAS wallet bound to
  // this journal so recovery cannot undo that RPC using the refreshed token.
  const expected = stored.journal.baseWallet;
  if (!expected || expected.gold !== profile.walletGold || expected.gems !== profile.walletGems) return null;
  if (!await persistPveVictoryJournal(playerId, snapshot)) return null;
  return { state: snapshot, recovered: true };
}

/**
 * Explicit cloud continuation after the player has accepted the recovery notice.
 * The caller must have freshly loaded an EXISTING authenticated player row.
 * This path is read-only on the server: do not try another victory write before
 * entry, since it may hang or conflict again. Preserve any unresolved WAL.
 */
export async function continuePveVictoryFromCloud(
  playerId: string,
  profile: RecoveryProfile,
): Promise<{ state: GameState; archived: boolean } | null> {
  if (!validSaveToken(profile.saveRevision) || saveTokens.get(playerId) !== profile.saveRevision
    || !validEconomySnapshot(profile.state)
    || !validEconomySnapshot(profile.savedGameState as GameState)
    || profile.state.player.gold !== profile.walletGold
    || profile.state.player.gems !== profile.walletGems) return null;
  const stored = readJournal(playerId);
  if (stored === null) return { state: profile.state, archived: false };
  if (stored !== 'invalid'
    && samePersistedVictory(profile.savedGameState, stored.journal.snapshot)
    && profile.walletGold === stored.journal.snapshot.player.gold
    && profile.walletGems === stored.journal.snapshot.player.gems
    && clearMatchingJournal(playerId, stored)) return { state: profile.state, archived: false };
  if (archiveUnresolvedPveVictoryForCloudEntry(playerId)) return { state: profile.state, archived: true };
  // A full localStorage archive/quota must not strand a verified hero if a
  // separate durable browser store can preserve the exact pending checkpoint.
  // Never discard the WAL on a failed backup, a changed revision or a race.
  const sourceKey = key(playerId);
  try {
    const original = localStorage.getItem(sourceKey);
    if (original === null || !await backupPveVictoryJournal(playerId, original)) return null;
    if (saveTokens.get(playerId) !== profile.saveRevision || localStorage.getItem(sourceKey) !== original) return null;
    localStorage.removeItem(sourceKey);
    const evidence = readEvidence(playerId);
    if (evidence?.entry.journal === original) removeEvidence(playerId, evidence.raw);
    return localStorage.getItem(sourceKey) === null ? { state: profile.state, archived: true } : null;
  } catch { return null; }
}

type LockManagerLike = {
  request(name: string, options: { ifAvailable: boolean; mode: 'exclusive' },
    callback: (lock: unknown) => Promise<unknown>): Promise<unknown>;
};

/**
 * #466: the app closed after sending an ordinary save and staging a victory
 * on top of it. Continue that victory only when the newer cloud revision is
 * provably that very save. Every tab uses one short owner lock; a busy lock
 * or a browser without Web Locks keeps the WAL blocked exactly as before.
 */
async function recoverOwnPredecessor(
  playerId: string, stored: StoredJournal, profile: RecoveryProfile,
): Promise<{ state: GameState; recovered: boolean } | null> {
  const locks = typeof navigator === 'undefined' ? undefined
    : (navigator as { locks?: LockManagerLike }).locks;
  if (!locks?.request) return null;
  try {
    const result = await locks.request(evidenceKey(playerId), { ifAvailable: true, mode: 'exclusive' },
      async lock => lock ? recoverPredecessorLocked(playerId, stored, profile) : null);
    return (result ?? null) as { state: GameState; recovered: boolean } | null;
  } catch {
    return null;
  }
}

function profileHoldsSave(profile: RecoveryProfile, save: SentSave, playerId: string): boolean {
  const raw = profile.savedGameState as { saveWriteId?: unknown } | null;
  return movedPast(profile.saveRevision, save.expected)
    && saveTokens.get(playerId) === profile.saveRevision
    && !!raw && typeof raw === 'object' && raw.saveWriteId === save.writeId
    && profile.walletGold === save.gold && profile.walletGems === save.gems
    && samePersistedVictory(raw, save.state);
}

async function recoverPredecessorLocked(
  playerId: string, stored: StoredJournal, profile: RecoveryProfile,
): Promise<{ state: GameState; recovered: boolean } | null> {
  const evidence = readEvidence(playerId);
  const journal = stored.journal;
  if (!evidence || evidence.entry.journal !== stored.serialized) return null;
  try {
    if (localStorage.getItem(key(playerId)) !== stored.serialized) return null;
  } catch {
    return null;
  }
  const { save } = evidence.entry;
  if (save.expected !== journal.baseRevision || !journal.baseWallet) return null;
  if (!profileHoldsSave(profile, save, playerId)) {
    // The row moved and the move is not ours: retire only this evidence.
    removeEvidence(playerId, evidence.raw);
    return null;
  }
  const snapshot = journal.snapshot;
  // Our predecessor committed and the victory was computed directly on top of
  // it. Save that exact victory by the ordinary CAS from the loaded revision.
  // A second call settles a lost reply by write ID before any new write.
  if (!await saveCloudSave(playerId, snapshot)) await saveCloudSave(playerId, snapshot);
  const committed = await serverHasExactVictory(playerId, snapshot);
  if (committed && committed === saveTokens.get(playerId)) {
    return clearMatchingJournal(playerId, stored) ? { state: snapshot, recovered: true } : null;
  }
  // Retire the evidence only after a fresh owner-scoped read proves that the
  // row left the loaded revision for someone else. Offline keeps it for retry.
  if (!committed && await rowLeftProfile(playerId, profile)) removeEvidence(playerId, evidence.raw);
  return null;
}

async function rowLeftProfile(playerId: string, profile: RecoveryProfile): Promise<boolean> {
  try {
    const { data, error } = await supabase.from('players')
      .select('updated_at,gold,gems').eq('id', playerId).maybeSingle();
    return !error && !!data && validSaveToken(data.updated_at)
      && (data.updated_at !== profile.saveRevision
        || data.gold !== profile.walletGold || data.gems !== profile.walletGems);
  } catch {
    return false;
  }
}
