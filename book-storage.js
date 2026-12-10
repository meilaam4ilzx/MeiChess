// IndexedDB helper for storing Polyglot (.bin) opening books locally in the extension origin.
// Shared cleanly across books.html, popup.html, and offscreen.html.

(() => {
  const DB_NAME = 'MeiChessDB';
  const DB_VERSION = 1;
  const STORE_NAME = 'books';

  function openDb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('Failed to open IndexedDB'));
    });
  }

  async function listBooks() {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.getAll();
      req.onsuccess = () => {
        const items = (req.result || []).map(({ id, name, sizeBytes, entriesCount, addedAt }) => ({
          id,
          name,
          sizeBytes,
          entriesCount,
          addedAt,
        }));
        items.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
        resolve(items);
      };
      req.onerror = () => reject(req.error);
    });
  }

  async function getBook(id) {
    if (!id) return null;
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(id);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  }

  async function saveBook({ id, name, buffer, entriesCount }) {
    const db = await openDb();
    const record = {
      id,
      name,
      sizeBytes: buffer.byteLength,
      entriesCount,
      addedAt: Date.now(),
      buffer,
    };
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const req = tx.objectStore(STORE_NAME).put(record);
      req.onsuccess = () => resolve({
        id: record.id,
        name: record.name,
        sizeBytes: record.sizeBytes,
        entriesCount: record.entriesCount,
        addedAt: record.addedAt,
      });
      req.onerror = () => reject(req.error);
    });
  }

  async function deleteBook(id) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const req = tx.objectStore(STORE_NAME).delete(id);
      req.onsuccess = () => resolve(true);
      req.onerror = () => reject(req.error);
    });
  }

  globalThis.SF_BOOK_STORE = {
    listBooks,
    getBook,
    saveBook,
    deleteBook,
  };
})();
