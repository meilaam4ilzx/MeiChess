// Manages Polyglot (.bin) opening books inside IndexedDB for MeiChess.

const dropzone = document.getElementById('dropzone');
const fileInput = document.getElementById('fileInput');
const statusMsg = document.getElementById('statusMsg');
const bookList = document.getElementById('bookList');
const modeGroup = document.getElementById('modeGroup');
const fenInput = document.getElementById('fenInput');
const lookupBtn = document.getElementById('lookupBtn');
const testOut = document.getElementById('testOut');
const pgnNameInput = document.getElementById('pgnNameInput');
const pgnTextarea = document.getElementById('pgnTextarea');
const importPgnBtn = document.getElementById('importPgnBtn');

let bookConfig = {
  activeBookId: null,
  polyglotMode: 'best',
  cloudBook: 'off',
};

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function setStatus(text, kind = '') {
  statusMsg.textContent = text;
  statusMsg.className = 'status-msg' + (kind ? ` ${kind}` : '');
}

async function saveConfig() {
  await chrome.storage.local.set({ sfBookConfig: bookConfig });
  chrome.runtime.sendMessage({ type: 'BOOKS_UPDATED' }).catch(() => {});
}

function syncModeButtons() {
  modeGroup.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.val === bookConfig.polyglotMode);
  });
}

async function renderBooks() {
  const items = await globalThis.SF_BOOK_STORE.listBooks();
  bookList.innerHTML = '';

  if (!items.length) {
    bookList.innerHTML = '<div class="empty-books">No custom .bin books imported yet. Upload any Polyglot .bin file above.</div>';
    runLookupTest();
    return;
  }

  for (const item of items) {
    const isActive = item.id === bookConfig.activeBookId;
    const row = document.createElement('div');
    row.className = 'book-item' + (isActive ? ' active' : '');

    const info = document.createElement('div');
    const nameEl = document.createElement('div');
    nameEl.className = 'book-name';
    nameEl.textContent = item.name;
    const metaEl = document.createElement('div');
    metaEl.className = 'book-meta';
    metaEl.textContent = `${item.entriesCount.toLocaleString()} entries · ${formatBytes(item.sizeBytes)}${isActive ? ' · ACTIVE' : ''}`;
    info.appendChild(nameEl);
    info.appendChild(metaEl);

    const actions = document.createElement('div');
    actions.className = 'btn-group';

    const toggleBtn = document.createElement('button');
    toggleBtn.className = isActive ? 'btn' : 'btn primary';
    toggleBtn.textContent = isActive ? 'Disable' : 'Use Book';
    toggleBtn.addEventListener('click', async () => {
      bookConfig.activeBookId = isActive ? null : item.id;
      await saveConfig();
      await renderBooks();
    });

    const delBtn = document.createElement('button');
    delBtn.className = 'btn danger';
    delBtn.textContent = 'Delete';
    delBtn.addEventListener('click', async () => {
      await globalThis.SF_BOOK_STORE.deleteBook(item.id);
      if (bookConfig.activeBookId === item.id) {
        bookConfig.activeBookId = null;
      }
      await saveConfig();
      await renderBooks();
    });

    actions.appendChild(toggleBtn);
    actions.appendChild(delBtn);
    row.appendChild(info);
    row.appendChild(actions);
    bookList.appendChild(row);
  }

  runLookupTest();
}

async function saveCompiledBuffer(name, buffer, entriesCount, note = '') {
  const id = `pg_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  await globalThis.SF_BOOK_STORE.saveBook({
    id,
    name,
    buffer,
    entriesCount,
  });
  bookConfig.activeBookId = id;
  await saveConfig();
  setStatus(`Imported "${name}" (${entriesCount.toLocaleString()} entries${note}) and set as active.`, 'ok');
  await renderBooks();
}

async function importFile(file) {
  if (!file) return;
  const lower = file.name.toLowerCase();
  if (!lower.endsWith('.bin') && !lower.endsWith('.pgn')) {
    setStatus('Please choose a valid .bin (Polyglot) or .pgn file.', 'err');
    return;
  }

  setStatus(`Reading ${file.name}...`);
  try {
    if (lower.endsWith('.pgn')) {
      const pgnText = await file.text();
      const compiled = globalThis.SF_POLYGLOT.compilePgnToPolyglot(pgnText, globalThis.Chess);
      await saveCompiledBuffer(
        file.name,
        compiled.buffer,
        compiled.entriesCount,
        ` from ${compiled.parsedMoves} moves`
      );
      return;
    }

    const buffer = await file.arrayBuffer();
    if (!buffer.byteLength || buffer.byteLength % 16 !== 0) {
      setStatus(`Invalid Polyglot format: size (${buffer.byteLength} bytes) is not a multiple of 16 bytes.`, 'err');
      return;
    }

    const entriesCount = buffer.byteLength / 16;
    await saveCompiledBuffer(file.name, buffer, entriesCount);
  } catch (err) {
    setStatus(`Failed to import file: ${err?.message || err}`, 'err');
  }
}

async function importPastedPgn() {
  const text = (pgnTextarea.value || '').trim();
  if (!text) {
    setStatus('Paste a PGN repertoire first.', 'err');
    return;
  }
  const rawName = (pgnNameInput.value || '').trim() || 'Custom PGN Book';
  const name = rawName.toLowerCase().endsWith('.pgn') ? rawName : `${rawName}.pgn`;
  setStatus(`Compiling ${name}...`);
  try {
    const compiled = globalThis.SF_POLYGLOT.compilePgnToPolyglot(text, globalThis.Chess);
    await saveCompiledBuffer(name, compiled.buffer, compiled.entriesCount, ` from ${compiled.parsedMoves} moves`);
  } catch (err) {
    setStatus(`PGN compile failed: ${err?.message || err}`, 'err');
  }
}

async function runLookupTest() {
  const fen = fenInput.value.trim();
  if (!fen) return;

  const key = globalThis.SF_POLYGLOT.hashFen(fen);
  const keyHex = '0x' + key.toString(16).padStart(16, '0');

  if (!bookConfig.activeBookId) {
    testOut.textContent = `Polyglot Key: ${keyHex}\nActive Book : None selected`;
    return;
  }

  const record = await globalThis.SF_BOOK_STORE.getBook(bookConfig.activeBookId);
  if (!record || !(record.buffer instanceof ArrayBuffer)) {
    testOut.textContent = `Polyglot Key: ${keyHex}\nActive Book : Missing from storage`;
    return;
  }

  const moves = globalThis.SF_POLYGLOT.lookup(record.buffer, fen);
  if (!moves.length) {
    testOut.textContent = `Polyglot Key: ${keyHex}\nActive Book : ${record.name}\nResult      : Out of book (no entries for this position)`;
    return;
  }

  const lines = moves.slice(0, 6).map((m, i) => `  ${i + 1}. ${m.uci}  (weight ${m.weight}, ${m.pct}%)`);
  testOut.textContent = `Polyglot Key: ${keyHex}\nActive Book : ${record.name}\nMatches     :\n${lines.join('\n')}`;
}

dropzone.addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', (e) => {
  const f = e.target.files?.[0];
  if (f) importFile(f);
  fileInput.value = '';
});

dropzone.addEventListener('dragover', (e) => {
  e.preventDefault();
  dropzone.classList.add('dragover');
});
dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
dropzone.addEventListener('drop', (e) => {
  e.preventDefault();
  dropzone.classList.remove('dragover');
  const f = e.dataTransfer?.files?.[0];
  if (f) importFile(f);
});

modeGroup.querySelectorAll('.seg-btn').forEach((btn) => {
  btn.addEventListener('click', async () => {
    bookConfig.polyglotMode = btn.dataset.val;
    syncModeButtons();
    await saveConfig();
  });
});

lookupBtn.addEventListener('click', runLookupTest);
importPgnBtn.addEventListener('click', importPastedPgn);
document.querySelectorAll('.preset-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    fenInput.value = btn.dataset.fen;
    runLookupTest();
  });
});

(async () => {
  const res = await chrome.storage.local.get(['sfBookConfig']);
  if (res?.sfBookConfig) {
    bookConfig = { ...bookConfig, ...res.sfBookConfig };
  }
  syncModeButtons();
  await renderBooks();
})();
