// Isolated recovery prototype. This storage protocol is exercised by tests only.

// Same JSON-value rules as the victory journal: object keys are unordered,
// array order and all values matter. Inputs are already serialized JSON.
export function sameJson(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length
      && a.every((value, index) => sameJson(value, b[index]));
  }
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length
    && keys.every(key => Object.prototype.hasOwnProperty.call(b, key) && sameJson(a[key], b[key]));
}

// #638/#639: the live economy guard assigns updated_at itself, so the value
// the client proposed proves nothing. Only require that the row moved on.
export function movedPast(observed, base) {
  return typeof observed === 'string' && typeof base === 'string' && observed !== base
    && Number.isFinite(Date.parse(observed)) && Date.parse(observed) >= Date.parse(base);
}
export const evidenceKey = owner => `fixture:predecessor-request:v1:${owner}`;

function read(disk, owner) {
  const raw = disk.getItem(evidenceKey(owner));
  if (raw === null) return null;
  const entry = JSON.parse(raw);
  if (!validEntry(entry, owner)) {
    throw new Error('Unrecognized predecessor evidence');
  }
  return { raw, entry };
}

function validEntry(entry, owner) {
  return entry?.version === 1 && entry.owner === owner && entry.request?.filters?.id === owner
    && typeof entry.request?.columns?.game_state?.saveWriteId === 'string'
    && (entry.journalText === null || typeof entry.journalText === 'string');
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
  return removeVerified(disk, owner, saved.raw);
}

function removeVerified(disk, owner, raw) {
  const key = evidenceKey(owner);
  if (disk.getItem(key) !== raw) return false;
  disk.removeItem(key);
  return disk.getItem(key) === null;
}

// Under the same owner lock, retire only matching evidence after a fresh,
// owner-scoped read proves a conflict. The victory WAL is independent.
export async function clearConflictedPredecessor(disk, owner, writeId, journalText, readCurrent) {
  const saved = read(disk, owner);
  if (!saved || !journalText || saved.entry.journalText !== journalText
    || saved.entry.request.columns.game_state.saveWriteId !== writeId) return false;
  const row = await readCurrent();
  if (row?.id !== owner || !row.game_state || typeof row.game_state !== 'object'
    || Array.isArray(row.game_state)
    || ![row.gold, row.gems].every(n => Number.isSafeInteger(n) && n >= 0)) return false;
  const {filters, columns} = saved.entry.request;
  if (!movedPast(row.updated_at, filters.updated_at)) return false;
  // The row moved on. It is still ours only with our ID, wallet and state.
  const conflict = row.game_state.saveWriteId !== writeId
    || row.gold !== columns.gold || row.gems !== columns.gems
    || !sameJson(JSON.parse(JSON.stringify(row.game_state)), columns.game_state);
  return conflict && removeVerified(disk, owner, saved.raw);
}

// Explicit reset under the owner lock. Preserve valid records and records
// written by an unknown schema version; never delete a separate victory WAL.
export function resetCorruptPredecessor(disk, owner) {
  const raw = disk.getItem(evidenceKey(owner));
  if (raw === null) return false;
  let entry;
  try {
    entry = JSON.parse(raw);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return removeVerified(disk, owner, raw);
  }
  if (entry?.version !== 1 || validEntry(entry, owner)
    || (entry.owner !== undefined && entry.owner !== owner)) return false;
  return removeVerified(disk, owner, raw);
}
