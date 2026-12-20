/**
 * Secondary on-device archive for unresolved PvE checkpoints. LocalStorage can
 * be full even when IndexedDB is usable. This is evidence only, never replayed
 * as a reward. The caller may release its WAL only after a separate readback
 * verifies the committed record byte-for-byte.
 */
const DATABASE = 'territory-pve-victory-archive-v1';
const STORE = 'checkpoints';
const TIMEOUT_MS = 8000;

export function backupPveVictoryJournal(playerId: string, raw: string): Promise<boolean> {
  return new Promise(resolve => {
    if (typeof indexedDB === 'undefined') { resolve(false); return; }
    let db: IDBDatabase | undefined;
    let finished = false;
    const finish = (ok: boolean) => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      db?.close();
      resolve(ok);
    };
    const timeout = setTimeout(() => finish(false), TIMEOUT_MS);
    try {
      const open = indexedDB.open(DATABASE, 1);
      open.onblocked = () => finish(false);
      open.onerror = () => finish(false);
      open.onupgradeneeded = () => {
        if (!open.result.objectStoreNames.contains(STORE))
          open.result.createObjectStore(STORE, {autoIncrement: true});
      };
      open.onsuccess = () => {
        db = open.result;
        if (finished) { db.close(); return; }
        try {
          let write: IDBTransaction;
          try { write = db.transaction(STORE, 'readwrite', {durability: 'strict'}); }
          catch { write = db.transaction(STORE, 'readwrite'); }
          const add = write.objectStore(STORE).add({playerId, raw, archivedAt: Date.now()});
          write.onerror = write.onabort = () => finish(false);
          write.oncomplete = () => {
            if (finished || !db) return;
            try {
              const read = db.transaction(STORE, 'readonly');
              const get = read.objectStore(STORE).get(add.result);
              read.onerror = read.onabort = () => finish(false);
              read.oncomplete = () => finish(get.result?.playerId === playerId && get.result?.raw === raw);
            } catch { finish(false); }
          };
        } catch { finish(false); }
      };
    } catch { finish(false); }
  });
}
