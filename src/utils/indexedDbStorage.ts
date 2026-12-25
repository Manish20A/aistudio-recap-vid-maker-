import { RecapProject } from '../types/recap';

const DB_NAME = 'MangaRecapStudioDB';
// A previous crash left the DB at version 1 with no object store. Opening at the
// same version never fires `onupgradeneeded`, so every save failed silently.
// Version 2 guarantees the store exists and restores persistence.
const DB_VERSION = 2;
const STORE_NAME = 'projects';
const CURRENT_PROJECT_KEY = 'active_project';

function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof window === 'undefined' || !window.indexedDB) {
      reject(new Error('IndexedDB is not supported'));
      return;
    }

    const request = window.indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = (event) => {
      const db = (event.target as IDBOpenDBRequest).result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };

    request.onsuccess = () => {
      resolve(request.result);
    };

    request.onerror = () => {
      reject(request.error);
    };
  });
}

export async function saveProjectToIDB(project: RecapProject): Promise<void> {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const req = store.put(project, CURRENT_PROJECT_KEY);

      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  } catch (err) {
    console.warn('IndexedDB save failed:', err);
  }
}

export async function loadProjectFromIDB(): Promise<RecapProject | null> {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(CURRENT_PROJECT_KEY);

      req.onsuccess = () => {
        resolve(req.result || null);
      };
      req.onerror = () => reject(req.error);
    });
  } catch (err) {
    console.warn('IndexedDB load failed:', err);
    return null;
  }
}

/**
 * Deletes the active project from IndexedDB. A server restart (tsx-watch) can
 * leave the React root empty and rehydrate a stale, empty record; without this
 * the only way to recover was a full re-import.
 */
export async function clearProjectFromIDB(): Promise<void> {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const req = store.delete(CURRENT_PROJECT_KEY);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  } catch (err) {
    console.warn('IndexedDB clear failed:', err);
  }
}

/**
 * Lists every project key in the store, so a recovery screen can offer the
 * user their real work instead of a blank slate.
 */
export async function listProjectKeys(): Promise<string[]> {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.getAllKeys();
      req.onsuccess = () => resolve((req.result as any[]).map((k) => String(k)));
      req.onerror = () => reject(req.error);
    });
  } catch (err) {
    console.warn('IndexedDB list failed:', err);
    return [];
  }
}
