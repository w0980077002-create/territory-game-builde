// Candidate boot orchestration for the isolated test only.
import {isDeepStrictEqual} from 'node:util';
import {
  clearConfirmedPredecessor, clearConflictedPredecessor, readBoundPredecessor, withEvidenceLock,
} from './cold-recovery-evidence.mjs';

// Read-only decision model for the cold-start case. The request is captured
// before transport and bound to the exact WAL when the victory is staged.
// Even a match only identifies a predecessor under the existing CAS contract.
export function coldPredecessorMatches(owner, journalText, captured, profile) {
  if (!captured || !profile || !journalText || captured.journalText !== journalText) return false;
  const journal = JSON.parse(journalText);
  const {filters, columns} = captured.request;
  const sentAt = Date.parse(columns.updated_at);
  const currentAt = Date.parse(profile.saveRevision);
  const id = columns.game_state.saveWriteId;
  return journal.playerId === owner && filters.id === owner
    && filters.updated_at === journal.baseRevision
    && filters.gold === journal.baseWallet?.gold && filters.gems === journal.baseWallet?.gems
    && columns.gold === filters.gold && columns.gems === filters.gems
    && typeof id === 'string' && id.length >= 32
    && sentAt > Date.parse(journal.baseRevision) && sentAt === currentAt
    && profile.walletGold === columns.gold && profile.walletGems === columns.gems
    && isDeepStrictEqual(JSON.parse(JSON.stringify(profile.savedGameState ?? null)), columns.game_state);
}

// Use the writer anchored by readProfile. Re-read after either outcome of the
// write, because a lost response can follow a successful commit.
export async function tryColdRecovery({
  locks, disk, owner, journalKey, readProfile, saveVictory, rereadAndRecover, readCurrent,
}) {
  return withEvidenceLock(locks, owner, async () => {
    const journalText = disk.getItem(journalKey);
    const captured = readBoundPredecessor(disk, owner, journalText);
    if (!captured) return false;
    const profile = await readProfile();
    const writeId = captured.request.columns.game_state.saveWriteId;
    if (disk.getItem(journalKey) !== journalText
      || !isDeepStrictEqual(readBoundPredecessor(disk, owner, journalText), captured)) return false;
    if (!coldPredecessorMatches(owner, journalText, captured, profile)) {
      await clearConflictedPredecessor(disk, owner, writeId, journalText, readCurrent);
      return false;
    }
    const snapshot = JSON.parse(journalText).snapshot;
    await saveVictory(snapshot);
    const recovered = await rereadAndRecover(snapshot);
    if (recovered?.recovered === true && disk.getItem(journalKey) === null) {
      await clearConfirmedPredecessor(disk, owner, writeId, journalText, () => true);
      return recovered;
    }
    await clearConflictedPredecessor(disk, owner, writeId, journalText, readCurrent);
    return false;
  });
}
