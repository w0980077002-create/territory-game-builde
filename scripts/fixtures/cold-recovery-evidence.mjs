// Isolated recovery prototype. This storage protocol is exercised by tests only.
export const evidenceKey = owner => `fixture:predecessor-request:v1:${owner}`;

function read(disk, owner) {
  const raw = disk.getItem(evidenceKey(owner));
  if (raw === null) return null;
  const entry = JSON.parse(raw);
  if (entry?.version !== 1 || entry.owner !== owner || entry.request?.filters?.id !== owner
    || typeof entry.request?.columns?.game_state?.saveWriteId !== 'string'
    || (entry.journalText !== null && typeof entry.journalText !== 'string')) {
    throw new Error('Unrecognized predecessor evidence');
  }
  return { raw, entry };
}

function storeVerified(disk, owner, expected, entry) {
  const key = evidenceKey(owner);
  if (disk.getItem(key) !== expected) return false;
  const raw = JSON.stringify(entry);
  disk.setItem(key, raw);
  return disk.getItem(key) === raw;
}

export function capturePredecessor(disk, owner, request) {
  try {
    if (request?.filters?.id !== owner
      || typeof request?.columns?.game_state?.saveWriteId !== 'string') return false;
    return storeVerified(disk, owner, null, {version: 1, owner, request, journalText: null});
  } catch {
    return false;
  }
}

export function bindPredecessor(disk, owner, writeId, journalText) {
  try {
    const saved = read(disk, owner);
    if (!saved || saved.entry.request.columns.game_state.saveWriteId !== writeId) return false;
    const {entry, raw} = saved;
    const journal = JSON.parse(journalText);
    if (journal?.playerId !== owner || journal.baseRevision !== entry.request.filters.updated_at) return false;
    if (entry.journalText !== null) return entry.journalText === journalText;
    return storeVerified(disk, owner, raw, {...entry, journalText});
  } catch {
    return false;
  }
}

export function readBoundPredecessor(disk, owner, journalText) {
  if (typeof journalText !== 'string' || !journalText) return null;
  try {
    const saved = read(disk, owner);
    return saved?.entry.journalText === journalText ? saved.entry : null;
  } catch {
    return null;
  }
}

// All participating tabs must use the same short-lived lock for this owner.
// A busy lock or missing Web Locks support declines the optional recovery path.
export async function withEvidenceLock(locks, owner, operation) {
  if (!locks?.request || !owner) return false;
  try {
    return await locks.request(evidenceKey(owner), {ifAvailable: true, mode: 'exclusive'},
      lock => lock ? operation() : false);
  } catch {
    return false;
  }
}

// Run under withEvidenceLock. The caller provides an exact victory read-back
// result from the recovery path. A conflict or network failure keeps evidence.
export async function clearConfirmedPredecessor(disk, owner, writeId, journalText, confirmVictory) {
  const saved = read(disk, owner);
  if (!saved || !journalText || saved.entry.journalText !== journalText
    || saved.entry.request.columns.game_state.saveWriteId !== writeId) return false;
  if (await confirmVictory() !== true) return false;
  const key = evidenceKey(owner);
  if (disk.getItem(key) !== saved.raw) return false;
  disk.removeItem(key);
  return disk.getItem(key) === null;
}
