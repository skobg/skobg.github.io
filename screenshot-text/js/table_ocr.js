// Table from screenshot (SFM-503, Mini Tools): a picture of a table (e.g. a screenshot of a PDF made with LaTeX) ->
// rows, columns and merged cells -> an Excel file / a table on the clipboard. Everything runs in this browser; the
// words and their boxes come from Tesseract (mini_tools.js), the ruling lines from the picture's pixels.
// User, 2026-12-21: "i want paste the screenshot of a table (its from a pdf made by latex) it shall then create an excel
// table" -- decided: a Text / Table switch in Text from screenshot (also in the public standalone page), an editable
// grid + .xlsx + Copy for Excel, text spanning several columns merged.
// How a table is read (keep the rules -- tests/browser/test_browser_table_ocr.py has the cases):
// - ruling lines: a pixel row with a dark run over half the inked width = a horizontal rule; a pixel column with a dark
//   run over half the inked height = a vertical rule. Short rules (booktabs \cmidrule) are no row separators.
// - rows: words grouped into text lines by height overlap. When most neighbouring lines have a rule between them (a
//   fully ruled table) the lines between two rules are one row (a cell wrapped over several lines); otherwise every
//   line is a row, and a line whose first column is empty is joined to the row above (a wrapped LaTeX p{} cell) --
//   switchable, it can be wrong for a table that leaves first cells empty on purpose.
// - columns: the vertical rules when there are at least two; otherwise the x ranges where text stands in more than
//   one line (a table of 6+ lines) -- a header spanning two columns stands in one line only, so it can't fill the gap.
// - merged cells: with vertical rules, a rule missing in a row (\multicolumn); otherwise a phrase covering half of
//   two or more columns.
// - .xlsx: a value becomes a number only when that is lossless (1.25 yes, 1.0 / 007 / 1e3 stay text).
(function (root) {
    'use strict';
    const DARK = 150;                              // luminance below = ink (text)
    const RULE_DARK = 190;                         // rules are often drawn grey (anti-aliased over two pixels)
    const RULE_MAX = 10;                           // px: thicker is no rule (a shaded row, a bar) -- never painted white

    // ---- the picture -------------------------------------------------------------------------------------------
    function inkMap(img, dark = DARK) {
        const {width: W, height: H, data} = img;
        const ink = new Uint8Array(W * H);
        let x0 = W, x1 = -1, y0 = H, y1 = -1;
        for (let y = 0; y < H; y++) {
            for (let x = 0; x < W; x++) {
                const i = (y * W + x) * 4;
                const lum = data[i + 3] < 128 ? 255 : (data[i] * 299 + data[i + 1] * 587 + data[i + 2] * 114) / 1000;
                if (lum < dark) {
                    ink[y * W + x] = 1;
                    if (x < x0) x0 = x;
                    if (x > x1) x1 = x;
                    if (y < y0) y0 = y;
                    if (y > y1) y1 = y;
                }
            }
        }
        return {ink, W, H, box: x1 < 0 ? null : {x0, x1, y0, y1}};
    }

    // the longest inked run, jumping gaps up to `gap` px (where rules meet, rasterisers leave a white pixel)
    function longestRun(get, from, to, gap = 0) {
        let start = -1, last = -1, best = 0, bestStart = 0;
        for (let k = from; k <= to; k++) {
            if (!get(k)) continue;
            if (start < 0 || k - last - 1 > gap) start = k;
            last = k;
            if (last - start + 1 > best) { best = last - start + 1; bestStart = start; }
        }
        return {len: best, start: bestStart};
    }

    // consecutive pixel rows / columns -> one rule each
    function group(hits, key) {
        const out = [];
        for (const h of hits) {
            const last = out[out.length - 1];
            if (last && h[key] - last.b <= 1) { last.b = h[key]; last.from = Math.min(last.from, h.from); last.to = Math.max(last.to, h.to); }
            else out.push({a: h[key], b: h[key], from: h.from, to: h.to});
        }
        return out;
    }

    function findRules(img, {gap = 2} = {}) {
        const map = inkMap(img, RULE_DARK);
        const {ink, W, box} = map;
        if (!box) return {h: [], v: [], map};
        const bw = box.x1 - box.x0 + 1, bh = box.y1 - box.y0 + 1;
        const rows = [], cols = [];
        for (let y = box.y0; y <= box.y1; y++) {
            const r = longestRun(x => ink[y * W + x], box.x0, box.x1, gap);
            if (r.len >= 0.5 * bw) rows.push({y, from: r.start, to: r.start + r.len - 1});
        }
        for (let x = box.x0; x <= box.x1; x++) {
            const r = longestRun(y => ink[y * W + x], box.y0, box.y1, gap);
            if (r.len >= 0.5 * bh) cols.push({x, from: r.start, to: r.start + r.len - 1});
        }
        const thin = r => r.b - r.a + 1 <= RULE_MAX;
        return {h: group(rows, 'y').filter(thin), v: group(cols, 'x').filter(thin), map};
    }

    // a vertical rule present between y0 and y1 (most of that height inked)?
    function ruleIn(map, rule, y0, y1) {
        const {ink, W} = map;
        const lo = Math.ceil(y0) + 2, hi = Math.floor(y1) - 2;
        if (hi <= lo) return true;
        let n = 0;
        for (let y = lo; y <= hi; y++) {
            for (let x = rule.a; x <= rule.b; x++) if (ink[y * W + x]) { n++; break; }
        }
        return n >= 0.7 * (hi - lo + 1);
    }

    // the picture with the rules painted white (Tesseract reads the words better without them)
    function eraseRules(img, rules) {
        const {width: W, height: H, data} = img;
        const white = (x, y) => { if (x < 0 || y < 0 || x >= W || y >= H) return; const i = (y * W + x) * 4; data[i] = data[i + 1] = data[i + 2] = 255; data[i + 3] = 255; };
        for (const r of rules.h) for (let y = r.a - 1; y <= r.b + 1; y++) for (let x = r.from; x <= r.to; x++) white(x, y);
        for (const r of rules.v) for (let x = r.a - 1; x <= r.b + 1; x++) for (let y = r.from; y <= r.to; y++) white(x, y);
        return img;
    }

    // light backgrounds (\rowcolor shading, a viewer's grey page) to white, so Tesseract sees black on white; after the
    // rules are found -- rules are often light grey themselves
    const LIGHT = 205;                             // 175 thinned small letters ("QM" read "OM" at 96 dpi)
    function whiten(img, limit = LIGHT) {
        const d = img.data;
        for (let i = 0; i < d.length; i += 4) {
            if ((d[i] * 299 + d[i + 1] * 587 + d[i + 2] * 114) / 1000 > limit) d[i] = d[i + 1] = d[i + 2] = 255;
        }
        return img;
    }

    // how much to enlarge the picture before Tesseract reads it: text lines ~32 px high (small screenshots lost digits --
    // "1.25" read as "25" at 100 %). Line height = the inked bands between blank pixel rows, rules left out.
    const TARGET_LINE = 32;
    function textScale(img) {
        const rules = findRules(img), {ink, W, box} = rules.map;
        if (!box) return 1;
        const inRule = new Uint8Array(W);
        for (const r of rules.v) for (let x = r.a - 1; x <= r.b + 1; x++) if (x >= 0 && x < W) inRule[x] = 1;
        const hRow = y => rules.h.some(r => y >= r.a - 1 && y <= r.b + 1);
        const bands = [];
        let run = 0;
        for (let y = box.y0; y <= box.y1 + 1; y++) {
            let on = false;
            if (y <= box.y1 && !hRow(y)) for (let x = box.x0; x <= box.x1; x++) if (ink[y * W + x] && !inRule[x]) { on = true; break; }
            if (on) run++;
            else { if (run > 3) bands.push(run); run = 0; }
        }
        const h = median(bands);
        return h ? Math.min(4, Math.max(1, Math.round(TARGET_LINE / h))) : 2;
    }

    // ---- words -> table ----------------------------------------------------------------------------------------
    const median = xs => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : 0; };
    const NOISE = /^[|_~\u2014\u2013-]{0,3}$|^[|_~]+$/;

    function cleanWords(words) {
        return (words || []).map(w => ({text: String(w.text || '').trim(), x0: w.bbox.x0, y0: w.bbox.y0, x1: w.bbox.x1, y1: w.bbox.y1}))
            .filter(w => w.text && !(/^[|_~]+$/.test(w.text)) && !(w.text.length <= 3 && NOISE.test(w.text) && (w.y1 - w.y0) > 3 * (w.x1 - w.x0)));
    }

    // a word joins the line whose middle is nearest to its own, within half a text height -- by middles, so one tall
    // box (descenders, a misread) can't stretch a line over the next one
    function textLines(words) {
        const medH = median(words.map(w => w.y1 - w.y0)) || 10;
        const lines = [];
        for (const w of [...words].sort((a, b) => (a.y0 + a.y1) - (b.y0 + b.y1))) {
            const cy = (w.y0 + w.y1) / 2;
            let line = null, best = 0.5 * medH;
            for (const l of lines) { const d = Math.abs(l.cy - cy); if (d <= best) { best = d; line = l; } }
            if (line) {
                line.words.push(w);
                line.cy = line.words.reduce((a, x) => a + (x.y0 + x.y1) / 2, 0) / line.words.length;
                line.y0 = Math.min(line.y0, w.y0); line.y1 = Math.max(line.y1, w.y1);
            } else lines.push({words: [w], y0: w.y0, y1: w.y1, cy});
        }
        lines.sort((a, b) => a.y0 - b.y0);
        for (const l of lines) l.words.sort((a, b) => a.x0 - b.x0);
        return lines;
    }

    function phrases(line, gap) {
        const out = [];
        for (const w of line.words) {
            const last = out[out.length - 1];
            if (last && w.x0 - last.x1 < gap) { last.words.push(w); last.x1 = Math.max(last.x1, w.x1); }
            else out.push({words: [w], x0: w.x0, x1: w.x1});
        }
        for (const p of out) p.text = p.words.map(w => w.text).join(' ');
        return out;
    }

    // columns from the text itself: x ranges inked in more than `t` lines, gaps narrower than minGap ignored
    function projectedColumns(lines, minGap) {
        const xs = lines.flatMap(l => l.words.flatMap(w => [w.x0, w.x1]));
        const lo = Math.floor(Math.min(...xs)), hi = Math.ceil(Math.max(...xs));
        const count = new Uint16Array(hi - lo + 2);
        for (const l of lines) {
            const seen = new Uint8Array(hi - lo + 2);
            for (const w of l.words) for (let x = Math.floor(w.x0); x <= Math.ceil(w.x1); x++) seen[x - lo] = 1;
            for (let i = 0; i < seen.length; i++) count[i] += seen[i];
        }
        const t = lines.length >= 6 ? 1 : 0;
        const cols = [];
        let start = -1;
        for (let i = 0; i <= hi - lo + 1; i++) {
            const on = i <= hi - lo && count[i] > t;
            if (on && start < 0) start = i;
            if (!on && start >= 0) {
                const last = cols[cols.length - 1];
                if (last && lo + start - last.x1 < minGap) last.x1 = lo + i - 1;
                else cols.push({x0: lo + start, x1: lo + i - 1});
                start = -1;
            }
        }
        return cols;
    }

    function overlap(a0, a1, b0, b1) { return Math.max(0, Math.min(a1, b1) - Math.max(a0, b0)); }

    function joinText(a, b) {
        if (!a) return b;
        if (!b) return a;
        if (/[a-zäöüß]-$/.test(a) && /^[a-zäöüß]/.test(b)) return a.slice(0, -1) + b;      // a word broken at the line end
        return a + ' ' + b;
    }

    // words: Tesseract's data.words; rules: findRules() of the same picture; opts.joinWrapped (default true)
    function buildTable(words, rules, opts = {}) {
        const joinWrapped = opts.joinWrapped !== false;
        const ws = cleanWords(words);
        if (!ws.length) return {rows: [], cols: 0, merged: 0, ruled: false};
        const lines = textLines(ws);
        const medH = median(ws.map(w => w.y1 - w.y0)) || 10;
        const hRules = (rules && rules.h) || [], vRules = (rules && rules.v) || [];
        const ruleBetween = (a, b) => hRules.some(r => r.a > a.y1 - 1 && r.b < b.y0 + 1);
        let between = 0;
        for (let i = 1; i < lines.length; i++) if (ruleBetween(lines[i - 1], lines[i])) between++;
        const ruled = lines.length > 2 && between >= 0.5 * (lines.length - 1);
        // rows: groups of lines
        const rowLines = [];
        for (let i = 0; i < lines.length; i++) {
            if (i && ruled && !ruleBetween(lines[i - 1], lines[i])) rowLines[rowLines.length - 1].push(lines[i]);
            else rowLines.push([lines[i]]);
        }
        // columns
        const byRules = vRules.length >= 2;
        let cols;
        if (byRules) {
            const xs = vRules.map(r => (r.a + r.b) / 2).sort((a, b) => a - b);
            const cx = ws.map(w => (w.x0 + w.x1) / 2);
            if (cx.some(x => x < xs[0])) xs.unshift(-Infinity);
            if (cx.some(x => x > xs[xs.length - 1])) xs.push(Infinity);
            cols = xs.slice(1).map((x, i) => ({x0: xs[i], x1: x}));
        } else {
            cols = projectedColumns(lines, 0.9 * medH);
        }
        const n = cols.length;
        const covers = p => {
            if (byRules) {
                const c = (p.x0 + p.x1) / 2;
                const k = cols.findIndex(col => c > col.x0 && c <= col.x1);
                return k < 0 ? [] : [k];
            }
            const out = [];
            cols.forEach((col, k) => {
                const o = overlap(p.x0, p.x1, col.x0, col.x1);
                if (o > 0 && o >= 0.5 * Math.min(col.x1 - col.x0, p.x1 - p.x0)) out.push(k);
            });
            return out;
        };
        const nearest = p => {
            const c = (p.x0 + p.x1) / 2;
            let best = 0, dist = Infinity;
            cols.forEach((col, k) => { const d = c < col.x0 ? col.x0 - c : c > col.x1 ? c - col.x1 : 0; if (d < dist) { dist = d; best = k; } });
            return best;
        };
        let rows = rowLines.map(group => {
            const cells = Array.from({length: n}, () => ({t: '', span: 1}));
            const spans = [];
            for (const line of group) {
                for (const p of phrases(line, byRules ? Infinity : 0.6 * medH)) {
                    const parts = byRules ? phrasesOf(line, cols, p) : [p];
                    for (const q of parts) {
                        const k = covers(q);
                        const first = k.length ? k[0] : nearest(q);
                        cells[first].t = joinText(cells[first].t, q.text);
                        if (k.length > 1) spans.push({c: first, span: k[k.length - 1] - first + 1});
                    }
                }
            }
            for (const s of spans) {                         // a span only over empty cells (else two texts collide)
                let free = true;
                for (let c = s.c + 1; c < s.c + s.span; c++) if (cells[c].t) free = false;
                if (free) cells[s.c].span = Math.max(cells[s.c].span, s.span);
            }
            if (byRules) {                                   // \multicolumn: a vertical rule missing in this row
                const y0 = Math.min(...group.map(l => l.y0)), y1 = Math.max(...group.map(l => l.y1));
                const owner = cells.map((_, k) => k);
                vRules.forEach(r => {
                    const x = (r.a + r.b) / 2, right = cols.findIndex(col => col.x0 === x);
                    if (right < 1 || ruleIn(rules.map, r, y0, y1)) return;
                    const o = owner[right - 1];
                    cells[o].t = joinText(cells[o].t, cells[right].t);
                    cells[o].span += 1;
                    cells[right].t = '';
                    owner[right] = o;
                });
            }
            return finish(cells);
        });
        // a wrapped cell: a line with an empty first column belongs to the row above
        if (!ruled && joinWrapped) {
            const out = [];
            for (const row of rows) {
                const last = out[out.length - 1];
                if (last && row[0] && !row[0].t && row.some(c => c && c.t) && !spansDiffer(last, row)) {
                    row.forEach((cell, k) => { if (cell && cell.t) { const o = ownerOf(last, k); last[o].t = joinText(last[o].t, cell.t); } });
                } else out.push(row);
            }
            rows = out;
        }
        const merged = rows.reduce((m, r) => m + r.filter(c => c && c.span > 1).length, 0);
        return {rows, cols: n, merged, ruled};
    }

    // with vertical rules a "phrase" never crosses a rule: split the line's words by column
    function phrasesOf(line, cols, p) {
        const out = [];
        for (const w of p.words) {
            const c = (w.x0 + w.x1) / 2;
            const k = cols.findIndex(col => c > col.x0 && c <= col.x1);
            const last = out[out.length - 1];
            if (last && last.k === k) { last.words.push(w); last.x1 = w.x1; last.text += ' ' + w.text; }
            else out.push({k, words: [w], x0: w.x0, x1: w.x1, text: w.text});
        }
        return out;
    }

    // cells -> the row as stored: a merged cell followed by null for every column it covers
    function finish(cells) {
        const row = cells.map(c => ({t: c.t, span: c.span}));
        for (let c = 0; c < row.length; c++) {
            if (!row[c]) continue;
            const span = Math.min(row[c].span, row.length - c);
            row[c].span = span;
            for (let k = c + 1; k < c + span; k++) {
                if (row[k] && row[k].t) row[c].t = joinText(row[c].t, row[k].t);
                row[k] = null;
            }
        }
        return row;
    }

    function ownerOf(row, k) { while (k > 0 && row[k] === null) k--; return k; }
    function spansDiffer(a, b) { return a.length !== b.length; }

    // two readings of the same picture: sparse text (layout 11) reads tables best but drops lone characters (an ASIL
    // "C", a severity "3") -- the block reading (layout 6) catches those; its words fill in only where the first found
    // nothing (no overlap with any of its boxes)
    function mergeWords(first, second) {
        const hit = (a, b) => Math.min(a.x1, b.x1) > Math.max(a.x0, b.x0) && Math.min(a.y1, b.y1) > Math.max(a.y0, b.y0);
        const real = w => String(w.text || '').trim();
        const medH = median((first || []).filter(real).map(w => w.bbox.y1 - w.bbox.y0)) || Infinity;
        const tall = w => w.bbox.y1 - w.bbox.y0 > 1.6 * medH;    // a box over two lines: two cells read as one word
        const out = (first || []).filter(w => !tall(w));
        for (const w of second || []) {
            if (!real(w) || tall(w)) continue;
            if (!out.some(o => hit(o.bbox, w.bbox))) out.push(w);
        }
        return out;
    }

    // ---- values, clipboard, .xlsx ------------------------------------------------------------------------------
    // a number only when nothing is lost: "1.25" -> 1.25, "1,5" -> 1.5; "1.0", "007", "1e3", "2.50" stay text
    function numberOf(t) {
        const s = String(t).trim();
        if (/^-?(0|[1-9]\d*)(\.\d+)?$/.test(s) && String(Number(s)) === s) return Number(s);
        if (/^-?(0|[1-9]\d*),\d+$/.test(s)) { const n = Number(s.replace(',', '.')); if (String(n).replace('.', ',') === s) return n; }
        return null;
    }

    const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const xmlText = s => esc(String(s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, ''));

    function toHtml(table) {
        const body = table.rows.map(r => '<tr>' + r.map(c => {
            if (c === null) return '';
            const span = c.span > 1 ? ` colspan="${c.span}"` : '';
            const text = numberOf(c.t) === null ? ` style="mso-number-format:'\\@'"` : '';   // Excel keeps it text
            return `<td${span}${text}>${esc(c.t)}</td>`;
        }).join('') + '</tr>').join('');
        return `<table>${body}</table>`;
    }

    function toTsv(table) {
        return table.rows.map(r => r.map(c => (c === null ? '' : String(c.t).replace(/[\t\r\n]+/g, ' '))).join('\t')).join('\r\n');
    }

    function colName(i) { let s = ''; i++; while (i) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); } return s; }

    function sheetXml(table) {
        const widths = [];
        table.rows.forEach(r => r.forEach((c, k) => { if (c && c.span === 1) widths[k] = Math.max(widths[k] || 8, Math.min(60, String(c.t).length + 2)); }));
        const cols = widths.length ? '<cols>' + widths.map((w, k) => `<col min="${k + 1}" max="${k + 1}" width="${w || 8}" customWidth="1"/>`).join('') + '</cols>' : '';
        const merges = [];
        const rows = table.rows.map((r, i) => {
            const cells = r.map((c, k) => {
                if (c === null) return '';
                const ref = colName(k) + (i + 1);
                if (c.span > 1) merges.push(`${ref}:${colName(k + c.span - 1)}${i + 1}`);
                if (c.t === '') return '';
                const n = numberOf(c.t);
                return n !== null ? `<c r="${ref}"><v>${n}</v></c>`
                                  : `<c r="${ref}" t="inlineStr" s="1"><is><t xml:space="preserve">${xmlText(c.t)}</t></is></c>`;
            }).join('');
            return `<row r="${i + 1}">${cells}</row>`;
        }).join('');
        const mergeXml = merges.length ? `<mergeCells count="${merges.length}">${merges.map(m => `<mergeCell ref="${m}"/>`).join('')}</mergeCells>` : '';
        return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
            `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${cols}<sheetData>${rows}</sheetData>${mergeXml}</worksheet>`;
    }

    const XLSX_PARTS = {
        '[Content_Types].xml': '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>',
        '_rels/.rels': '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
        'xl/workbook.xml': '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Table" sheetId="1" r:id="rId1"/></sheets></workbook>',
        'xl/_rels/workbook.xml.rels': '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>',
        // xf 0 = default, xf 1 = text format "@" (Excel keeps an edited "1.0" as text)
        'xl/styles.xml': '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs></styleSheet>',
    };

    let CRC = null;
    function crc32(bytes) {
        if (!CRC) { CRC = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; CRC[n] = c >>> 0; } }
        let c = 0xFFFFFFFF;
        for (let i = 0; i < bytes.length; i++) c = CRC[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
        return (c ^ 0xFFFFFFFF) >>> 0;
    }

    // a ZIP with stored (uncompressed) entries -- all an .xlsx needs
    function zip(files) {
        const enc = new TextEncoder(), parts = [], central = [];
        let offset = 0;
        for (const [name, text] of Object.entries(files)) {
            const nameB = enc.encode(name), data = enc.encode(text), crc = crc32(data);
            const head = new DataView(new ArrayBuffer(30));
            head.setUint32(0, 0x04034b50, true); head.setUint16(4, 20, true); head.setUint16(6, 0x0800, true);   // UTF-8 names
            head.setUint16(8, 0, true); head.setUint16(10, 0, true); head.setUint16(12, 0x21, true);           // 1980-01-01
            head.setUint32(14, crc, true); head.setUint32(18, data.length, true); head.setUint32(22, data.length, true);
            head.setUint16(26, nameB.length, true); head.setUint16(28, 0, true);
            parts.push(new Uint8Array(head.buffer), nameB, data);
            const cen = new DataView(new ArrayBuffer(46));
            cen.setUint32(0, 0x02014b50, true); cen.setUint16(4, 20, true); cen.setUint16(6, 20, true); cen.setUint16(8, 0x0800, true);
            cen.setUint16(10, 0, true); cen.setUint16(12, 0, true); cen.setUint16(14, 0x21, true);
            cen.setUint32(16, crc, true); cen.setUint32(20, data.length, true); cen.setUint32(24, data.length, true);
            cen.setUint16(28, nameB.length, true); cen.setUint32(42, offset, true);
            central.push(new Uint8Array(cen.buffer), nameB);
            offset += 30 + nameB.length + data.length;
        }
        const size = central.reduce((s, p) => s + p.length, 0);
        const end = new DataView(new ArrayBuffer(22));
        const count = Object.keys(files).length;
        end.setUint32(0, 0x06054b50, true); end.setUint16(8, count, true); end.setUint16(10, count, true);
        end.setUint32(12, size, true); end.setUint32(16, offset, true);
        return new Blob([...parts, ...central, new Uint8Array(end.buffer)],
                        {type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'});
    }

    function toXlsx(table) {
        return zip({...XLSX_PARTS, 'xl/worksheets/sheet1.xml': sheetXml(table)});
    }

    // ---- editing the grid (rows of cells, null = covered by a merged cell to its left) -------------------------
    function ownerCol(row, c) { return ownerOf(row, c); }

    function addRow(table, after) {
        const n = table.cols;
        table.rows.splice(after + 1, 0, Array.from({length: n}, () => ({t: '', span: 1})));
    }
    function deleteRow(table, r) { if (table.rows.length > 1) table.rows.splice(r, 1); }
    function addCol(table, after) {
        for (const row of table.rows) {
            const o = ownerCol(row, after);
            if (row[o] && o + row[o].span - 1 > after) { row[o].span++; row.splice(after + 1, 0, null); }
            else row.splice(after + 1, 0, {t: '', span: 1});
        }
        table.cols++;
    }
    function deleteCol(table, c) {
        if (table.cols < 2) return;
        for (const row of table.rows) {
            const cell = row[c];
            if (cell === null) row[ownerCol(row, c)].span--;
            else if (cell.span > 1) row[c + 1] = {t: cell.t, span: cell.span - 1};
            row.splice(c, 1);
        }
        table.cols--;
    }
    function mergeRight(table, r, c) {
        const row = table.rows[r], o = ownerCol(row, c), next = o + row[o].span;
        if (next >= row.length) return false;
        row[o].t = joinText(row[o].t, row[next].t);
        row[o].span += row[next].span;
        for (let k = next; k < o + row[o].span; k++) row[k] = null;
        return true;
    }
    function split(table, r, c) {
        const row = table.rows[r], o = ownerCol(row, c);
        for (let k = o + 1; k < o + row[o].span; k++) row[k] = {t: '', span: 1};
        row[o].span = 1;
    }

    root.TableOcr = {findRules, eraseRules, whiten, textScale, mergeWords, buildTable, numberOf, toHtml, toTsv, toXlsx, sheetXml, crc32,
                     addRow, deleteRow, addCol, deleteCol, mergeRight, split, ownerCol, colName};
})(window);
