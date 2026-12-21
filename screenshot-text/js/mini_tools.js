// Mini Tools (SFM-242). Text from screenshot: Tesseract (tesseract.js, vendored in /static/vendor/tesseract/) runs
// in this browser -- the image is never uploaded. One worker is kept per language set and reused.
// SFM-503: Result "Table (for Excel)" -- the picture enlarged to ~32 px text lines, its ruling lines found and painted
// white, the words read as sparse text (layout 11) and laid into rows / columns by table_ocr.js; an editable grid,
// Download .xlsx and Copy for Excel. The mode is kept in localStorage `miniTools.ocrMode`.
(function () {
  const $ = id => document.getElementById(id);
  if (!$('ocr-tool')) return;
  const BASE = window.MINI_TOOLS_TESSERACT || '/static/vendor/tesseract/';     // the standalone page sets its own
  const ui = { lang: $('ocr-lang'), layout: $('ocr-layout'), drop: $('ocr-drop'), file: $('ocr-file'), bar: $('ocr-bar'),
               status: $('ocr-status'), image: $('ocr-image'), text: $('ocr-text'), conf: $('ocr-conf'),
               mode: $('ocr-mode'), textPane: $('ocr-text-pane'), tablePane: $('ocr-table-pane'), grid: $('ocr-grid'),
               joinRows: $('ocr-join-rows'), layoutBox: $('ocr-layout-box') };
  let worker = null, workerLang = '', current = null, busy = false;
  const MODE_KEY = 'miniTools.ocrMode';
  const tableMode = () => ui.mode && ui.mode.value === 'table';
  let read = null, table = null, focus = { r: 0, c: 0 }, edited = false;   // read = {words, rules} of the last table picture

  const status = (msg, progress) => {
    ui.status.textContent = msg;
    if (progress !== undefined) ui.bar.style.width = Math.round(progress * 100) + '%';
  };

  async function getWorker(lang) {
    if (worker && workerLang === lang) return worker;
    if (worker) { await worker.terminate(); worker = null; }
    status('Loading the text recognition (' + lang + ') ...', 0);
    worker = await Tesseract.createWorker(lang.split('+'), 1, {        // 1 = LSTM engine
      workerPath: BASE + 'worker.min.js', corePath: BASE, langPath: BASE + 'lang', gzip: true,
      workerBlobURL: false, cacheMethod: 'none',
      logger: m => { if (m.status === 'recognizing text') status('Recognising ...', m.progress); },
    });
    workerLang = lang;
    return worker;
  }

  async function recognise(image) {
    if (busy) return;
    busy = true;
    current = image;
    ui.image.src = URL.createObjectURL(image);
    ui.image.hidden = false;
    ui.conf.textContent = '';
    if (tableMode()) { try { await recogniseTable(image); } finally { busy = false; } return; }
    try {
      const w = await getWorker(ui.lang.value);
      await w.setParameters({ tessedit_pageseg_mode: ui.layout.value, preserve_interword_spaces: '1' });
      status('Recognising ...', 0);
      const { data } = await w.recognize(image);
      ui.text.value = data.text.replace(/\n{3,}/g, '\n\n').trim();
      ui.conf.textContent = `confidence ${Math.round(data.confidence)} %`;
      status(ui.text.value ? `Done: ${ui.text.value.split(/\s+/).filter(Boolean).length} words.` : 'No text found in the image.', 1);
    } catch (e) {
      status('Text recognition failed: ' + (e && e.message ? e.message : e), 0);
    } finally {
      busy = false;
    }
  }

  // ---- Table (for Excel), SFM-503 ----------------------------------------------------------------------------
  async function pictureCanvas(image) {
    const bmp = await createImageBitmap(image);
    const probe = document.createElement('canvas');
    probe.width = bmp.width; probe.height = bmp.height;
    const pctx = probe.getContext('2d', { willReadFrequently: true });
    pctx.fillStyle = '#fff'; pctx.fillRect(0, 0, bmp.width, bmp.height);
    pctx.drawImage(bmp, 0, 0);
    const scale = TableOcr.textScale(pctx.getImageData(0, 0, bmp.width, bmp.height));
    const c = document.createElement('canvas');
    c.width = bmp.width * scale; c.height = bmp.height * scale;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingQuality = 'high';
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(bmp, 0, 0, c.width, c.height);
    return { c, ctx, scale };
  }

  async function recogniseTable(image) {
    try {
      status('Looking for the table\'s lines ...', 0);
      const { c, ctx, scale } = await pictureCanvas(image);
      const data = ctx.getImageData(0, 0, c.width, c.height);
      const rules = TableOcr.findRules(data, { gap: 2 * scale });
      ctx.putImageData(TableOcr.whiten(TableOcr.eraseRules(data, rules)), 0, 0);   // rules out, shading white
      const w = await getWorker(ui.lang.value);
      await w.setParameters({ tessedit_pageseg_mode: '11', preserve_interword_spaces: '1' });   // sparse text: words anywhere
      status('Recognising ...', 0);
      const { data: res } = await w.recognize(c);
      await w.setParameters({ tessedit_pageseg_mode: '6' });              // second reading: lone characters it dropped
      status('Recognising (second reading) ...', 0.5);
      const { data: res6 } = await w.recognize(c);
      read = { words: TableOcr.mergeWords(res.words, res6.words), rules };
      ui.conf.textContent = `confidence ${Math.round(res.confidence)} %`;
      layOut();
    } catch (e) {
      status('Table recognition failed: ' + (e && e.message ? e.message : e), 0);
    }
  }

  function layOut() {
    table = TableOcr.buildTable(read.words, read.rules, { joinWrapped: ui.joinRows.checked });
    edited = false;
    focus = { r: 0, c: 0 };
    renderGrid();
    status(table.rows.length
      ? `Table: ${table.rows.length} rows x ${table.cols} columns${table.merged ? `, ${table.merged} merged cell(s)` : ''} -- check the cells before you use them.`
      : 'No table found in the image.', 1);
  }

  function renderGrid() {
    const head = '<tr><th></th>' + Array.from({ length: table.cols }, (_, k) => `<th>${TableOcr.colName(k)}</th>`).join('') + '</tr>';
    ui.grid.innerHTML = head + table.rows.map((row, r) => `<tr><th>${r + 1}</th>` + row.map((cell, k) => cell === null ? '' :
      `<td contenteditable="true" spellcheck="false" data-r="${r}" data-c="${k}"${cell.span > 1 ? ` colspan="${cell.span}" class="merged"` : ''}></td>`).join('') + '</tr>').join('');
    ui.grid.querySelectorAll('td').forEach(td => { td.textContent = table.rows[+td.dataset.r][+td.dataset.c].t; });
    ui.tablePane.hidden = !table;
  }

  function cellAt(target) {
    const td = target && target.closest && target.closest('#ocr-grid td');
    return td ? { r: +td.dataset.r, c: +td.dataset.c, td } : null;
  }
  ui.grid.addEventListener('input', e => {
    const at = cellAt(e.target);
    if (!at) return;
    table.rows[at.r][at.c].t = at.td.textContent.replace(/\s*\n\s*/g, ' ');
    edited = true;
  });
  ui.grid.addEventListener('paste', e => {                    // plain text only -- no formatting into a cell
    if (!cellAt(e.target)) return;
    e.preventDefault();
    document.execCommand('insertText', false, (e.clipboardData.getData('text/plain') || '').replace(/\s*\n\s*/g, ' '));
  });
  ui.grid.addEventListener('focusin', e => { const at = cellAt(e.target); if (at) focus = { r: at.r, c: at.c }; });
  ui.grid.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); e.target.blur(); } });
  const edit = (fn) => () => {
    if (!table) return;
    focus.r = Math.min(focus.r, table.rows.length - 1);
    focus.c = TableOcr.ownerCol(table.rows[focus.r], Math.min(focus.c, table.cols - 1));
    fn();
    edited = true;
    renderGrid();
    const td = ui.grid.querySelector(`td[data-r="${focus.r}"][data-c="${TableOcr.ownerCol(table.rows[Math.min(focus.r, table.rows.length - 1)] || [], focus.c)}"]`);
    if (td) td.focus();
  };
  $('ocr-row-add').addEventListener('click', edit(() => { TableOcr.addRow(table, focus.r); focus.r++; }));
  $('ocr-row-del').addEventListener('click', edit(() => { TableOcr.deleteRow(table, focus.r); focus.r = Math.max(0, focus.r - 1); }));
  $('ocr-col-add').addEventListener('click', edit(() => { TableOcr.addCol(table, focus.c); }));
  $('ocr-col-del').addEventListener('click', edit(() => { TableOcr.deleteCol(table, focus.c); focus.c = Math.max(0, focus.c - 1); }));
  $('ocr-merge').addEventListener('click', edit(() => { if (!TableOcr.mergeRight(table, focus.r, focus.c)) status('There is no cell to the right to merge with.'); }));
  $('ocr-split').addEventListener('click', edit(() => { TableOcr.split(table, focus.r, focus.c); }));
  ui.joinRows.addEventListener('change', () => {
    if (!read) return;
    if (edited && !confirm('Lay the table out again? Your changes in the grid are lost.')) { ui.joinRows.checked = !ui.joinRows.checked; return; }
    layOut();
  });
  $('ocr-xlsx').addEventListener('click', () => {
    if (!table) return;
    const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(TableOcr.toXlsx(table)), download: 'table.xlsx' });
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    status('Downloaded table.xlsx.');
  });
  $('ocr-copy-table').addEventListener('click', async () => {
    if (!table) return;
    const html = TableOcr.toHtml(table), tsv = TableOcr.toTsv(table);
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'text/html': new Blob([html], { type: 'text/html' }),
                                                           'text/plain': new Blob([tsv], { type: 'text/plain' }) })]);
      status('Copied -- paste it into an Excel sheet (Ctrl+V).');
    } catch (e) {
      try { await navigator.clipboard.writeText(tsv); status('Copied as plain text (merged cells not kept) -- paste it into Excel.'); }
      catch (e2) { status('The browser did not allow copying; use Download .xlsx.'); }
    }
  });

  function setMode(mode) {
    if (!ui.mode) return;
    ui.mode.value = mode === 'table' ? 'table' : 'text';
    const tbl = tableMode();
    ui.textPane.hidden = tbl;
    ui.tablePane.hidden = !tbl || !table;
    ui.layoutBox.hidden = tbl;                         // a table is always read as sparse text
    try { localStorage.setItem(MODE_KEY, ui.mode.value); } catch (e) { /* private mode */ }
  }
  if (ui.mode) {
    let saved = 'text';
    try { saved = localStorage.getItem(MODE_KEY) || 'text'; } catch (e) { /* private mode */ }
    setMode(saved);
    ui.mode.addEventListener('change', () => { setMode(ui.mode.value); if (current && !busy) recognise(current); });
  }

  const imageOf = items => [...(items || [])].map(i => (i.getAsFile ? i.getAsFile() : i)).find(f => f && f.type && f.type.startsWith('image/'));

  document.addEventListener('paste', e => {
    const t = e.target;
    if (t === ui.text) return;                                    // pasting text into the result: normal
    if (t && t.closest && t.closest('#ocr-grid')) return;          // pasting into a grid cell (SFM-503): normal
    if (t && t.closest && t.closest('#pcc-tool')) return;          // the PDF text cleaner's own box (SFM-290)
    const img = imageOf(e.clipboardData && e.clipboardData.items);
    if (img) { e.preventDefault(); recognise(img); }
  });
  ui.drop.addEventListener('dragover', e => { e.preventDefault(); ui.drop.classList.add('over'); });
  ui.drop.addEventListener('dragleave', () => ui.drop.classList.remove('over'));
  ui.drop.addEventListener('drop', e => {
    e.preventDefault();
    ui.drop.classList.remove('over');
    const img = imageOf(e.dataTransfer && e.dataTransfer.files);
    if (img) recognise(img); else status('That is not an image.');
  });
  ui.drop.addEventListener('click', () => ui.file.click());
  $('ocr-choose').addEventListener('click', () => ui.file.click());
  ui.file.addEventListener('change', () => { if (ui.file.files[0]) recognise(ui.file.files[0]); ui.file.value = ''; });
  $('ocr-again').addEventListener('click', () => { if (current) recognise(current); });
  $('ocr-copy').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(ui.text.value); status('Copied to the clipboard.'); }
    catch (e) { ui.text.select(); document.execCommand('copy'); status('Copied to the clipboard.'); }
  });
  $('ocr-join').addEventListener('click', () => {
    ui.text.value = ui.text.value.split(/\n{2,}/).map(p => p.replace(/-\n(?=[a-zäöü])/g, '').replace(/\s*\n\s*/g, ' ').trim()).join('\n\n');
  });
  window.miniTools = { recognise, table: () => table };          // for the tests
})();
