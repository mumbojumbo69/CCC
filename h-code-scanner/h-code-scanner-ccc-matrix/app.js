(() => {
  'use strict';

  const STORAGE_KEY = 'chemScanList';
  const OCR_WHITELIST = 'H0123456789DdFfIiMmTtBbCc ';
  const H_CODE_REGEX = /H\s?\d{3}[A-Za-z]{0,3}/gi;

  const $ = id => document.getElementById(id);
  const el = (tag, props = {}, ...kids) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === 'class') e.className = v;
      else if (k === 'on') for (const [ev, fn] of Object.entries(v)) e.addEventListener(ev, fn);
      else e.setAttribute(k, v);
    }
    for (const kid of kids) e.append(kid);
    return e;
  };

  let hazardData = { classes: [], hCodes: {}, maxHazards: 20 };
  let hazardDataReady = null;
  let list = [];
  let draft = null;
  let ocrWorker = null;
  let activeScanId = 0;
  let isScanning = false;
  let currentPdf = null;
  let currentPdfDetectedName = '';
  let currentPdfDetectedCas = '';
  let currentPdfDetectedCorrosive = '';
  let currentPdfSection = null;
  let pdfPhraseData = [];
  let pdfPhraseDataReady = null;
  let cccData = null;
  let lastGridResult = null;

  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
    if (Array.isArray(saved)) {
      list = saved.map(x => ({
        name: String(x.name || ''),
        cas: String(x.cas || ''),
        codes: Array.isArray(x.codes) ? x.codes.map(String) : [],
        cls: String(x.cls || ''),
        corrosiveType: x.corrosiveType === 'acid' || x.corrosiveType === 'alkaline' ? x.corrosiveType : '',
        isGas: Boolean(x.isGas)
      }));
    }
  } catch (e) {
    list = [];
  }

  function persist() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(list));
    } catch (e) {}
  }

  function loadHazardData() {
    if (!hazardDataReady) {
      hazardDataReady = fetch('./src/hazard-data.json')
        .then(r => {
          if (!r.ok) throw new Error('Failed to load hazard-data.json');
          return r.json();
        })
        .then(data => {
          hazardData = data;
          return data;
        });
    }
    return hazardDataReady;
  }

  function normalizeClassKey(s) {
    return String(s || '').trim().toUpperCase().replace(/[\u2013\u2014-]/g, '-').replace(/\s+/g, ' ');
  }

  function findClassIndex(token) {
    const norm = normalizeClassKey(token);
    if (!norm) return -1;
    return hazardData.classes.findIndex(c => normalizeClassKey(c) === norm);
  }

  function lookupCccAlias(token) {
    if (!window.CCCMatrix || !cccData) return null;
    const compact = String(token || '').replace(/\s+/g, '').trim();
    if (cccData.matrixChart && cccData.matrixChart.matrix && cccData.matrixChart.matrix[compact]) {
      return compact;
    }
    return window.CCCMatrix.lookupClassAlias ? window.CCCMatrix.lookupClassAlias(token, cccData) : null;
  }

  function canonicalizeToken(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return '';
    const compact = trimmed.replace(/\s+/g, '');
    const hMatch = compact.match(/^H\d{3}[A-Za-z]{0,3}$/i);
    if (hMatch) {
      const up = compact.toUpperCase();
      return hazardData.hCodes[up] ? hazardData.hCodes[up].code : up;
    }
    const clsIdx = findClassIndex(trimmed);
    if (clsIdx >= 0) return hazardData.classes[clsIdx];
    const cccAlias = lookupCccAlias(trimmed);
    if (cccAlias) return trimmed;
    return trimmed;
  }

  function classify(codes) {
    let best = null;
    const unknown = [];
    for (const c of codes) {
      const up = c.replace(/\s+/g, '').toUpperCase();
      let idx = null;
      if (hazardData.hCodes[up]) {
        idx = hazardData.hCodes[up].classIndex;
      } else {
        const clsIdx = findClassIndex(c);
        if (clsIdx >= 0) idx = clsIdx;
        else if (lookupCccAlias(c)) idx = null; // recognized by CCCMatrix
        else {
          unknown.push(c);
          continue;
        }
      }
      if (idx !== null && (best === null || idx < best)) best = idx;
    }
    return { cls: best === null ? '' : hazardData.classes[best], unknown };
  }

  function extractFromText(rawText) {
    const found = [];
    const text = String(rawText || '');

    // 1. Extract H-codes (e.g. H225, H 314, H350i, H360FD)
    const matches = text.match(H_CODE_REGEX) || [];
    for (const m of matches) {
      const canon = canonicalizeToken(m);
      if (canon && !found.includes(canon)) found.push(canon);
    }

    // 2. Match any Hazard_Classes names appearing in the text
    const normText = normalizeClassKey(text);
    for (const clsName of hazardData.classes) {
      const normCls = normalizeClassKey(clsName);
      if (normCls && normText.includes(normCls) && !found.includes(clsName)) {
        found.push(clsName);
      }
    }

    return found.slice(0, hazardData.maxHazards || 20);
  }

  function cleanDetectedName(raw) {
    let val = String(raw || '')
      // Strip trailing secondary table columns commonly found in SDS Section 1
      .replace(/\s+(?:product\s+code|cas[- ]?no\.?|ec[- ]?no\.?|index[- ]?no\.?|catalogue\s+no\.?|catalog\s+no\.?|synonyms?|recommended\s+use|formula|molecular\s+weight)\b\s*[:\-–]?.*$/i, '')
      .replace(/^[\s:\-–;|"'`]+/, '')
      .replace(/[\s:;|"'`]+$/, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!val || val.length < 2 || !/[A-Za-z0-9]/.test(val)) return '';
    if (/^(?:n\/?a|none|unknown|not\s+applicable|not\s+available|see\s+section\s+\d+)$/i.test(val)) return '';
    return val.slice(0, 120).trim();
  }

  function extractProductName(rawText) {
    const lines = String(rawText || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const labelPrefixRe = /^(?:product\s+name|product\s+identifier|chemical\s+name|substance\s+name|trade\s+name|material\s+name)\b/i;
    const sameLineRe = /^(?:product\s+name|product\s+identifier|chemical\s+name|substance\s+name|trade\s+name|material\s+name)\s*(?:[:\-–;]\s*|\s+)(.+)$/i;
    const labelOnlyRe = /^(?:product\s+name|product\s+identifier|chemical\s+name|substance\s+name|trade\s+name|material\s+name)\s*[:\-–;]?\s*$/i;
    const otherHeaderRe = /^(?:section\s+\d+|product\s+code|cas[- ]?no\.?|ec[- ]?no\.?|synonyms?|recommended\s+use|supplier|manufacturer|company|emergency)/i;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!labelPrefixRe.test(line)) continue;

      const sameMatch = line.match(sameLineRe);
      if (sameMatch) {
        const cleaned = cleanDetectedName(sameMatch[1]);
        if (cleaned) return cleaned;
      }

      if (labelOnlyRe.test(line) && i + 1 < lines.length) {
        const nextLine = lines[i + 1];
        if (!otherHeaderRe.test(nextLine)) {
          const cleaned = cleanDetectedName(nextLine);
          if (cleaned) return cleaned;
        }
      }
    }
    return '';
  }

  function parseManualInput(text) {
    const parts = String(text || '').split(/[;,]+/).map(s => s.trim()).filter(Boolean);
    const out = [];
    for (const part of parts) {
      // If part contains multiple space-separated H-codes, split them; otherwise keep class phrases intact
      const hMatches = part.match(H_CODE_REGEX);
      if (hMatches && part.replace(H_CODE_REGEX, '').trim() === '') {
        for (const m of hMatches) {
          const canon = canonicalizeToken(m);
          if (canon && !out.includes(canon)) out.push(canon);
        }
      } else {
        const canon = canonicalizeToken(part);
        if (canon && !out.includes(canon)) out.push(canon);
      }
    }
    return out;
  }

  function addCodesToDraft(tokens) {
    if (!draft) return;
    const maxCap = (hazardData.maxHazards || 20) + 5;
    for (const t of tokens) {
      if (t && !draft.codes.includes(t) && draft.codes.length < maxCap) {
        draft.codes.push(t);
      }
    }
  }

  function problems(d) {
    const p = [];
    if (!d.name.trim()) p.push('Enter a name.');
    if (!d.codes.length) p.push('Add at least one hazard code.');
    const maxH = hazardData.maxHazards || 20;
    if (d.codes.length > maxH) p.push(`The workbook allows up to ${maxH} codes per chemical.`);
    const { unknown } = classify(d.codes);
    if (unknown.length) p.push('Not recognized: ' + unknown.join(', ') + '. Remove or correct them.');
    if (list.some(x => x.name.trim().toLowerCase() === d.name.trim().toLowerCase())) {
      p.push('A chemical with this name is already saved.');
    }
    return p;
  }

  function setMsg(node, text, isErr) {
    node.textContent = text || '';
    node.classList.toggle('hidden', !text);
    node.classList.toggle('err', !!isErr);
  }

  function setScanningUI(active, progressText = '') {
    isScanning = active;
    $('scanBtn').disabled = active;
    $('galleryBtn').disabled = active;
    $('progressRow').classList.toggle('hidden', !active);
    if (active) {
      $('scanProgress').textContent = progressText || 'Reading label…';
      $('scanMsg').classList.add('hidden');
    }
  }

  function renderDraft() {
    $('draftBox').classList.toggle('hidden', !draft);
    if (!draft) return;
    $('dName').value = draft.name;
    if ($('dCas')) $('dCas').value = draft.cas || '';
    $('dChips').replaceChildren(...draft.codes.map((c, i) => {
      const bad = classify([c]).unknown.length > 0;
      return el('span', { class: 'chip' + (bad ? ' bad' : '') }, c,
        el('button', {
          type: 'button',
          'aria-label': 'Remove ' + c,
          on: { click: () => { draft.codes.splice(i, 1); renderDraft(); } }
        }, '×'));
    }));
    const { cls } = classify(draft.codes);
    if (window.CCCMatrix && cccData) {
      const res = window.CCCMatrix.resolveChemicalClass(draft, cccData);
      if ($('dCorrosiveRow')) {
        $('dCorrosiveRow').classList.toggle('hidden', !res.hasCorrosiveCode);
        $('dCorrosive').value = draft.corrosiveType || '';
      }
      if ($('dGasRow')) {
        $('dGasRow').classList.toggle('hidden', !res.hasGasConditionalCode);
        $('dIsGas').checked = Boolean(draft.isGas);
      }
      if (res.hasMappableClass) {
        const clsLabel = res.needsCorrosiveType ? '8.x (choose Acid or Alkaline)' : res.effectiveClass;
        $('dClass').textContent = `Effective CCC class: ${clsLabel} (from ${res.winningCode})`;
      } else {
        $('dClass').textContent = 'Effective CCC class: None (excluded from matrix)';
      }
    } else {
      $('dClass').textContent = 'Storage class: ' + (cls || '—');
    }

    const raw = (draft.rawText || '').trim();
    $('ocrRawBox').classList.toggle('hidden', !raw && !draft.fromOcr);
    $('ocrRawText').textContent = raw || '(no text recognized)';

    const p = problems(draft);
    setMsg($('dMsg'), p.join(' '), true);
    $('dSave').disabled = p.length > 0;
  }

  function renderList() {
    $('count').textContent = list.length;
    $('empty').classList.toggle('hidden', list.length > 0);
    $('copyBtn').disabled = list.length === 0;
    $('matrixBtn').disabled = list.length === 0;
    $('items').replaceChildren(...list.map((x, i) => {
      let classLine = 'Storage class: ' + (x.cls || '—');
      if (window.CCCMatrix && cccData) {
        const res = window.CCCMatrix.resolveChemicalClass(x, cccData);
        if (res.hasMappableClass) {
          const cText = res.needsCorrosiveType ? '8.x (needs Acid/Alkaline)' : res.effectiveClass;
          classLine = `CCC class: ${cText} (from ${res.winningCode})`;
        } else {
          classLine = 'CCC class: None (excluded from matrix)';
        }
      }
      const metaParts = [];
      if (x.cas) metaParts.push('CAS ' + x.cas);
      if (x.corrosiveType) metaParts.push(x.corrosiveType === 'acid' ? 'Acid (8.2)' : 'Alkaline (8.1)');
      if (x.isGas) metaParts.push('Gas (2.3)');
      return el('div', { class: 'item' },
        el('div', { class: 'name' }, x.name + (metaParts.length ? ` (${metaParts.join(', ')})` : '')),
        el('div', { class: 'meta' }, x.codes.join('; ')),
        el('div', { class: 'meta' }, classLine),
        el('button', {
          class: 'secondary',
          type: 'button',
          on: {
            click: () => {
              if (confirm('Remove ' + x.name + '?')) {
                list.splice(i, 1);
                persist();
                renderList();
              }
            }
          }
        }, 'Remove')
      );
    }));
  }

  /**
   * Preprocess label photo in one tunable function:
   * 1) Resize longest side into 1600-2000 px range (target 1800 px if outside)
   * 2) Convert to grayscale
   * 3) Stretch & boost contrast using 2nd-98th percentile luminance
   */
  function preprocessImage(file) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      const url = URL.createObjectURL(file);
      img.onload = () => {
        try {
          const maxDim = Math.max(img.width, img.height);
          const targetMax = maxDim > 2000 ? 1800 : (maxDim < 1600 ? 1600 : maxDim);
          const scale = targetMax / maxDim;
          const w = Math.max(1, Math.round(img.width * scale));
          const h = Math.max(1, Math.round(img.height * scale));

          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d', { willReadFrequently: true });
          ctx.drawImage(img, 0, 0, w, h);
          URL.revokeObjectURL(url);

          const imgData = ctx.getImageData(0, 0, w, h);
          const data = imgData.data;
          const hist = new Uint32Array(256);
          const gray = new Uint8Array(w * h);

          for (let i = 0, p = 0; i < data.length; i += 4, p++) {
            const lum = Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]);
            gray[p] = lum;
            hist[lum]++;
          }

          // Percentile stretch (0.2%..99.5%) so sparse dark text is preserved + contrast boost
          const total = w * h;
          const lowCut = Math.floor(total * 0.002);
          const highCut = Math.floor(total * 0.995);
          let acc = 0, lo = 0, hi = 255;
          for (let v = 0; v < 256; v++) {
            acc += hist[v];
            if (acc >= lowCut) { lo = v; break; }
          }
          acc = 0;
          for (let v = 255; v >= 0; v--) {
            acc += hist[v];
            if (acc >= total - highCut) { hi = v; break; }
          }
          const span = Math.max(16, hi - lo);
          const contrast = 1.35;

          for (let i = 0, p = 0; i < data.length; i += 4, p++) {
            let val = ((gray[p] - lo) * 255) / span;
            val = (val - 128) * contrast + 128;
            const clamped = val < 0 ? 0 : (val > 255 ? 255 : Math.round(val));
            data[i] = clamped;
            data[i + 1] = clamped;
            data[i + 2] = clamped;
            data[i + 3] = 255;
          }

          ctx.putImageData(imgData, 0, 0);
          canvas.toBlob(
            blob => (blob ? resolve(blob) : reject(new Error('Could not prepare photo.'))),
            'image/png'
          );
        } catch (err) {
          URL.revokeObjectURL(url);
          reject(err);
        }
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('Could not open that photo.'));
      };
      img.src = url;
    });
  }

  async function terminateWorker() {
    if (ocrWorker) {
      const w = ocrWorker;
      ocrWorker = null;
      try { await w.terminate(); } catch (e) {}
    }
  }

  async function getOcrWorker(scanId) {
    if (ocrWorker) return ocrWorker;
    if (typeof window.Tesseract === 'undefined') {
      throw new Error('Offline OCR engine not loaded.');
    }
    const worker = await window.Tesseract.createWorker('eng', 1, {
      workerPath: './vendor/tesseract/worker.min.js',
      corePath: './vendor/tesseract/tesseract-core-lstm.wasm.js',
      langPath: './vendor/tessdata',
      workerBlobURL: false,
      logger: m => {
        if (scanId !== activeScanId || !isScanning) return;
        if (m && m.status === 'recognizing text' && typeof m.progress === 'number') {
          const pct = Math.round(m.progress * 100);
          $('scanProgress').textContent = `Reading label… ${pct}%`;
        } else if (m && m.status) {
          $('scanProgress').textContent = 'Preparing offline OCR…';
        }
      }
    });
    if (scanId !== activeScanId) {
      try { await worker.terminate(); } catch (e) {}
      return null;
    }
    await worker.setParameters({
      tessedit_char_whitelist: OCR_WHITELIST,
      tessedit_pageseg_mode: window.Tesseract.PSM.SPARSE_TEXT
    });
    ocrWorker = worker;
    return worker;
  }

  async function handlePhotoFile(file) {
    if (!file) return;
    const scanId = ++activeScanId;
    setScanningUI(true, 'Preparing photo…');

    try {
      await loadHazardData();
      const processedBlob = await preprocessImage(file);
      if (scanId !== activeScanId) return;

      setScanningUI(true, 'Reading label… 0%');
      const worker = await getOcrWorker(scanId);
      if (!worker || scanId !== activeScanId) return;

      await worker.setParameters({
        tessedit_char_whitelist: OCR_WHITELIST,
        tessedit_pageseg_mode: window.Tesseract.PSM.SPARSE_TEXT
      });
      const result = await worker.recognize(processedBlob);
      if (scanId !== activeScanId) return;

      const hcodeRawText = (result && result.data && result.data.text) || '';
      const extracted = extractFromText(hcodeRawText);

      let textRawText = '';
      let detectedName = '';
      try {
        setScanningUI(true, 'Reading product name…');
        await worker.setParameters({
          tessedit_char_whitelist: '',
          tessedit_pageseg_mode: window.Tesseract.PSM.AUTO
        });
        const nameResult = await worker.recognize(processedBlob);
        if (scanId !== activeScanId) return;
        textRawText = (nameResult && nameResult.data && nameResult.data.text) || '';
        detectedName = extractProductName(textRawText);
      } finally {
        if (ocrWorker === worker) {
          await worker.setParameters({
            tessedit_char_whitelist: OCR_WHITELIST,
            tessedit_pageseg_mode: window.Tesseract.PSM.SPARSE_TEXT
          }).catch(() => {});
        }
      }

      const rawText = textRawText || hcodeRawText;
      const detectedCas = window.CCCMatrix ? window.CCCMatrix.extractCasNumber(rawText) : '';
      const detectedCorrosive = window.CCCMatrix ? window.CCCMatrix.detectCorrosiveType(rawText) : '';
      draft = {
        name: detectedName,
        cas: detectedCas,
        codes: extracted,
        rawText,
        fromOcr: true,
        corrosiveType: detectedCorrosive,
        isGas: false
      };

      setScanningUI(false);
      if (extracted.length > 0 && detectedName) {
        setMsg($('scanMsg'), 'Check the detected name and codes, then save.');
      } else if (extracted.length > 0) {
        setMsg($('scanMsg'), 'Check the detected codes, enter the chemical name, then save.');
      } else if (detectedName) {
        setMsg($('scanMsg'), 'Detected product name, but no hazard codes found. Add codes manually, then save.');
      } else {
        setMsg($('scanMsg'), 'No hazard codes detected. Enter the name and codes manually.');
      }
      renderDraft();
    } catch (err) {
      if (scanId !== activeScanId) return;
      setScanningUI(false);
      draft = { name: '', codes: [], rawText: '', fromOcr: true };
      setMsg($('scanMsg'), 'Could not read the label. Enter the details manually.');
      renderDraft();
    }
  }


  // PDF text extraction is separate from image OCR: scanned/image-only PDFs are intentionally unsupported.
  function normalizePdfLines(items) {
    const lines = [];
    let currentY = null, current = '';
    for (const item of items) {
      if (!item.str) continue;
      const y = item.transform ? Math.round(item.transform[5]) : 0;
      if (currentY !== null && Math.abs(y - currentY) > 3) {
        if (current.trim()) lines.push(current.trim());
        current = '';
      }
      currentY = y;
      current += (current && !current.endsWith(' ') ? ' ' : '') + item.str;
    }
    if (current.trim()) lines.push(current.trim());
    return lines.join('\n');
  }

  function isSectionHeading(line, number) {
    const t = String(line || '').trim();
    const n = String(number);
    const re = new RegExp('^(?:SECTION\\s+)?' + n + '\\s*[.):-]?\\s*(?:[A-Z][A-Z /,&()\\-]{2,})?$', 'i');
    return re.test(t) || new RegExp('^' + n + '\\s*[.):-]\\s*(?:HAZARD IDENTIFICATION|COMPOSITION|FIRST[- ]AID)', 'i').test(t);
  }

  function section2Start(text) {
    const lines = text.split(/\r?\n/);
    return lines.findIndex(line => /^(?:SECTION\s+)?2\s*[.):-]?\s*HAZARD\s+IDENTIFICATION\b/i.test(line.trim()) || /^2\s*[.):-]\s*HAZARD\s+IDENTIFICATION\b/i.test(line.trim()));
  }

  function section3Start(text) {
    const lines = text.split(/\r?\n/);
    return lines.findIndex(line => /^(?:SECTION\s+)?3\s*[.):-]?\s*(?:COMPOSITION|INFORMATION ON INGREDIENTS)\b/i.test(line.trim()) || /^3\s*[.):-]\s*[A-Z]/.test(line.trim()));
  }

  function hCodesOnly(text) {
    const matches = String(text || '').match(/\bH\s?\d{3}[A-Za-z]{0,3}\b/gi) || [];
    const out = [];
    for (const m of matches) {
      const code = m.replace(/\s+/g, '').toUpperCase();
      const canonical = hazardData.hCodes[code] ? hazardData.hCodes[code].code : code;
      if (!out.includes(canonical)) out.push(canonical);
    }
    return out;
  }

  // Match hazard-statement phrases inside extracted SDS Section 2 text.
  // This is a local reference lookup, not AI inference; environmental hazards are excluded.
  function loadPdfPhraseData() {
    if (!pdfPhraseDataReady) {
      pdfPhraseDataReady = fetch('./src/pdf-hazard-phrases.json')
        .then(r => { if (!r.ok) throw new Error('Could not load the PDF hazard phrase reference.'); return r.json(); })
        .then(data => { pdfPhraseData = Array.isArray(data.hazards) ? data.hazards : []; return pdfPhraseData; });
    }
    return pdfPhraseDataReady;
  }

  function normalizeHazardPhrase(value) {
    return String(value || '').toLowerCase()
      .replace(/[’']/g, '')
      .replace(/[^a-z0-9]+/g, ' ')
      .trim().replace(/\s+/g, ' ');
  }

  function findPhraseMatches(text) {
    const source = normalizeHazardPhrase(text);
    const matches = [];
    for (const item of pdfPhraseData) {
      const phrases = [item.statement, ...(item.aliases || [])];
      const foundPhrase = phrases.find(phrase => {
        const normalized = normalizeHazardPhrase(phrase);
        return normalized.length >= 8 && (` ${source} `).includes(` ${normalized} `);
      });
      if (foundPhrase) matches.push({ code: item.code, statement: item.statement, matchedPhrase: foundPhrase, group: item.group });
    }
    return matches;
  }

  function renderPdfPhraseMatches(matches) {
    const target = $('pdfPhraseMatches');
    if (!target) return;
    target.replaceChildren();
    if (!matches.length) {
      target.append(el('p', { class: 'muted' }, 'No matching hazard phrases from the built-in physical/health reference were found. Review the extracted text; wording differences may prevent a match.'));
      return;
    }
    for (const match of matches) {
      target.append(el('div', { class: 'phrase-match' },
        el('div', {}, el('strong', {}, match.code), ' · ' + match.group),
        el('div', { class: 'meta' }, 'Matched PDF wording: “' + match.matchedPhrase + '”'),
        el('div', { class: 'meta' }, 'Reference: ' + match.statement)
      ));
    }
  }

  function allPdfDetectedCodes(text) {
    const explicit = hCodesOnly(text);
    const phraseCodes = findPhraseMatches(text).map(x => x.code);
    return [...new Set([...explicit, ...phraseCodes])];
  }

  function showPdfSection(text, pages, manual, detectedName = '') {
    currentPdfSection = { text, pages, manual, detectedName };
    const phraseMatches = findPhraseMatches(text);
    const codes = allPdfDetectedCodes(text);
    if ($('pdfDetectedName')) {
      $('pdfDetectedName').textContent = detectedName
        ? 'Detected product name: ' + detectedName
        : 'Detected product name: (not found — enter manually below)';
    }
    $('pdfPages').textContent = 'Source pages: ' + pages + (manual ? ' (selected manually)' : ' (detected automatically)');
    $('pdfCodes').replaceChildren(...codes.map(c => el('span', { class: 'chip' }, c)));
    renderPdfPhraseMatches(phraseMatches);
    $('pdfText').value = text;
    $('pdfReview').classList.remove('hidden');
    setMsg($('pdfStatus'), `Found ${codes.length} unique H-code(s): ${phraseMatches.length} matched from hazard phrases and ${hCodesOnly(text).length} read directly as codes. Verify every result against the PDF.`);
  }

  async function extractPdfPages(pdf, start, end) {
    const chunks = [];
    for (let pageNo = start; pageNo <= end; pageNo++) {
      const page = await pdf.getPage(pageNo);
      const content = await page.getTextContent();
      chunks.push({ pageNo, text: normalizePdfLines(content.items) });
    }
    return chunks;
  }

  async function handlePdf(file) {
    if (!file) return;
    $('pdfReview').classList.add('hidden');
    $('pdfManual').classList.add('hidden');
    currentPdf = null;
    currentPdfDetectedName = '';
    currentPdfDetectedCas = '';
    currentPdfDetectedCorrosive = '';
    setMsg($('pdfStatus'), 'Opening PDF and reading selectable text…');
    try {
      await loadHazardData();
      await loadPdfPhraseData();
      if (!window.pdfjsLib) throw new Error('PDF reader library did not load. Connect to the internet, refresh once, and try again.');
      window.pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
      const bytes = await file.arrayBuffer();
      const pdf = await window.pdfjsLib.getDocument({ data: bytes }).promise;
      currentPdf = pdf;
      const pages = await extractPdfPages(pdf, 1, pdf.numPages);
      const allText = pages.map(x => x.text).join('\n');
      if (allText.replace(/\s/g, '').length < 20) {
        throw new Error('No selectable text was found. This appears to be a scanned/image-only PDF, which this PDF feature does not support.');
      }
      currentPdfDetectedCorrosive = window.CCCMatrix ? window.CCCMatrix.detectCorrosiveType(allText) : '';
      const startIndex = section2Start(allText);
      if (startIndex < 0) {
        const firstTwo = pages.slice(0, 2).map(p => p.text).join('\n');
        currentPdfDetectedName = extractProductName(firstTwo);
        currentPdfDetectedCas = window.CCCMatrix ? window.CCCMatrix.extractCasNumber(firstTwo) : '';
        $('pdfStart').value = 1;
        $('pdfEnd').value = pdf.numPages;
        $('pdfStart').max = pdf.numPages;
        $('pdfEnd').max = pdf.numPages;
        $('pdfManual').classList.remove('hidden');
        setMsg($('pdfStatus'), `Could not confidently detect Section 2 in this ${pdf.numPages}-page PDF. Select the page range manually.`);
        return;
      }
      let startPageIndex = 0, charCount = 0;
      for (let i = 0; i < pages.length; i++) {
        if (startIndex < charCount + pages[i].text.length + 1) { startPageIndex = i; break; }
        charCount += pages[i].text.length + 1;
      }
      const section1Text = allText.slice(0, startIndex);
      currentPdfDetectedName = extractProductName(section1Text);
      currentPdfDetectedCas = window.CCCMatrix ? window.CCCMatrix.extractCasNumber(section1Text) : '';
      const fromStart = allText.slice(startIndex);
      const endIndex = section3Start(fromStart);
      const sectionText = (endIndex >= 0 ? fromStart.slice(0, endIndex) : fromStart).trim();
      const pageList = pages.filter(p => {
        const globalStart = allText.indexOf(p.text);
        const globalEnd = globalStart + p.text.length;
        return globalEnd >= startIndex && (endIndex < 0 || globalStart <= startIndex + endIndex);
      }).map(p => p.pageNo);
      showPdfSection(sectionText, pageList.length ? pageList.join(', ') : String(startPageIndex + 1), false, currentPdfDetectedName);
      if (endIndex < 0) setMsg($('pdfStatus'), 'Section 2 was found, but a clear Section 3 heading was not detected. Review the extracted text carefully; it may include following content.');
    } catch (err) {
      console.error(err);
      setMsg($('pdfStatus'), err.message || 'Could not read this PDF. Make sure it is a valid digital PDF.');
    }
  }

  $('pdfFile').addEventListener('change', e => {
    const f = e.target.files[0];
    e.target.value = '';
    handlePdf(f);
  });

  $('pdfManualExtract').addEventListener('click', async () => {
    if (!currentPdf) return;
    const start = Number($('pdfStart').value), end = Number($('pdfEnd').value);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start || end > currentPdf.numPages) {
      setMsg($('pdfStatus'), `Enter a valid page range from 1 to ${currentPdf.numPages}.`, true);
      return;
    }
    try {
      const pages = await extractPdfPages(currentPdf, start, end);
      showPdfSection(pages.map(p => p.text).join('\n\n'), pages.map(p => p.pageNo).join(', '), true, currentPdfDetectedName);
    } catch (err) { setMsg($('pdfStatus'), 'Could not extract the selected pages.', true); }
  });

  $('pdfUseCodes').addEventListener('click', async () => {
    if (!currentPdfSection) return;
    const codes = allPdfDetectedCodes(currentPdfSection.text);
    const detectedName = currentPdfSection.detectedName || '';
    draft = {
      name: detectedName,
      cas: currentPdfDetectedCas || '',
      codes,
      rawText: currentPdfSection.text,
      fromOcr: false,
      corrosiveType: currentPdfDetectedCorrosive || '',
      isGas: false
    };
    setMsg(
      $('scanMsg'),
      detectedName
        ? 'Verify the detected chemical name and extracted H-codes, then save.'
        : 'Enter the chemical/SDS name, verify the extracted H-codes and save.'
    );
    renderDraft();
    $('draftBox').scrollIntoView({ behavior: 'smooth', block: 'start' });
  });


  $('scanBtn').addEventListener('click', () => $('photo').click());
  $('galleryBtn').addEventListener('click', () => $('gallery').click());

  $('manualBtn').addEventListener('click', async () => {
    await loadHazardData().catch(() => {});
    draft = { name: '', cas: '', codes: [], rawText: '', fromOcr: false, corrosiveType: '', isGas: false };
    setMsg($('scanMsg'), 'Type the name and codes, then save.');
    renderDraft();
  });

  $('cancelScanBtn').addEventListener('click', async () => {
    activeScanId++;
    setScanningUI(false);
    setMsg($('scanMsg'), 'Scan cancelled.');
    await terminateWorker();
  });


  // Desktop browsers can paste a screenshot directly; file upload remains the fallback on mobile.
  window.addEventListener('paste', event => {
    const items = Array.from(event.clipboardData && event.clipboardData.items || []);
    const imageItem = items.find(item => item.type && item.type.startsWith('image/'));
    if (!imageItem) return;
    const file = imageItem.getAsFile();
    if (file) handlePhotoFile(file);
  });

  $('photo').addEventListener('change', e => {
    const f = e.target.files[0];
    e.target.value = '';
    handlePhotoFile(f);
  });

  $('gallery').addEventListener('change', e => {
    const f = e.target.files[0];
    e.target.value = '';
    handlePhotoFile(f);
  });

  $('dName').addEventListener('input', e => {
    if (!draft) return;
    draft.name = e.target.value;
    renderDraft();
  });

  if ($('dCas')) {
    $('dCas').addEventListener('input', e => {
      if (!draft) return;
      draft.cas = e.target.value;
    });
  }
  if ($('dCorrosive')) {
    $('dCorrosive').addEventListener('change', e => {
      if (!draft) return;
      draft.corrosiveType = e.target.value;
      renderDraft();
    });
  }
  if ($('dIsGas')) {
    $('dIsGas').addEventListener('change', e => {
      if (!draft) return;
      draft.isGas = e.target.checked;
      renderDraft();
    });
  }

  $('dAdd').addEventListener('click', () => {
    if (!draft) return;
    const v = $('dCode').value;
    if (!v.trim()) return;
    addCodesToDraft(parseManualInput(v));
    $('dCode').value = '';
    renderDraft();
    $('dCode').focus();
  });

  $('dCode').addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      e.preventDefault();
      $('dAdd').click();
    }
  });

  $('dSave').addEventListener('click', () => {
    if (!draft || problems(draft).length) return;
    const { cls } = classify(draft.codes);
    list.push({
      name: draft.name.trim(),
      cas: (draft.cas || '').trim(),
      codes: draft.codes.slice(),
      cls,
      corrosiveType: draft.corrosiveType || '',
      isGas: Boolean(draft.isGas)
    });
    persist();
    draft = null;
    $('scanMsg').classList.add('hidden');
    renderDraft();
    renderList();
    setMsg($('listMsg'), 'Saved.');
  });

  $('dCancel').addEventListener('click', () => {
    draft = null;
    $('scanMsg').classList.add('hidden');
    renderDraft();
  });

  $('copyBtn').addEventListener('click', async () => {
    const tsv = list.map(x => [x.name, x.codes.join('; ')].join('\t')).join('\n');
    try {
      await navigator.clipboard.writeText(tsv);
      setMsg($('listMsg'), 'Copied. In Excel, select the first empty row in column A of Chemical_List and paste.');
    } catch (e) {
      setMsg($('listMsg'), 'Copy failed. Use Download CSV, or try again.', true);
    }
  });

  async function renderCccMatrix() {
    if (!window.CCCMatrix) return;
    cccData = await window.CCCMatrix.loadMatrixData();
    const grid = window.CCCMatrix.buildCompatibilityGrid(list, cccData);
    const card = $('matrixCard');
    const warn = $('matrixWarn');
    const promptBox = $('matrixCorrosivePrompt');
    const output = $('matrixOutput');
    card.classList.remove('hidden');
    output.classList.add('hidden');
    promptBox.classList.add('hidden');
    promptBox.replaceChildren();

    const warnMsgs = [];
    if (grid.unmappable && grid.unmappable.length) {
      warnMsgs.push('Excluded (no mappable hazard class): ' + grid.unmappable.map(u => u.item.name).join(', ') + '.');
    }
    if (grid.error) {
      warnMsgs.push(grid.error);
      setMsg(warn, warnMsgs.join(' '), true);
      card.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }

    if (grid.needsCorrosiveInput) {
      warnMsgs.push('Select Acid (8.2) or Alkaline (8.1) for the corrosive chemical(s) below to complete the matrix:');
      setMsg(warn, warnMsgs.join(' '), false);
      promptBox.classList.remove('hidden');
      for (const entry of grid.unresolvedCorrosives) {
        const sel = el('select', {
          on: {
            change: e => {
              entry.item.corrosiveType = e.target.value;
              persist();
              renderList();
              renderCccMatrix();
            }
          }
        },
        el('option', { value: '' }, 'Choose Acid / Alkaline…'),
        el('option', { value: 'acid' }, 'Acid (Class 8.2)'),
        el('option', { value: 'alkaline' }, 'Alkaline (Class 8.1)'));
        promptBox.append(el('div', { class: 'ccc-prompt-row' },
          el('strong', {}, entry.item.name),
          sel
        ));
      }
      card.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }

    setMsg(warn, warnMsgs.join(' '), false);
    lastGridResult = grid;

    // Legend
    $('matrixLegend').replaceChildren(...['N', 'S', 'K', 'I'].map(code => {
      const info = grid.legend[code];
      return el('span', { class: 'ccc-' + code }, `${info.short}: ${info.label}`);
    }));

    // Table
    const table = $('matrixTable');
    const thead = el('thead', {},
      el('tr', {},
        el('th', {}, 'Chemical (Class)'),
        ...grid.mappable.map(m => el('th', {}, `${m.item.name} (${m.res.effectiveClass})`))
      )
    );
    const tbody = el('tbody', {},
      ...grid.mappable.map((m, i) =>
        el('tr', {},
          el('th', { class: 'row-hdr' }, `${m.item.name} (${m.res.effectiveClass})`),
          ...grid.rows[i].map(code =>
            code === 'D'
              ? el('td', { class: 'ccc-diag' }, '')
              : el('td', { class: 'ccc-' + code }, grid.legend[code].short)
          )
        )
      )
    );
    table.replaceChildren(thead, tbody);
    output.classList.remove('hidden');
    card.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  $('matrixBtn').addEventListener('click', () => {
    renderCccMatrix().catch(err => {
      setMsg($('listMsg'), err.message || 'Could not generate CCC matrix.', true);
    });
  });

  $('matrixPngBtn').addEventListener('click', () => {
    if (!lastGridResult || !cccData) return;
    window.CCCMatrix.exportMatrixPng(lastGridResult, cccData)
      .then(() => setMsg($('listMsg'), 'PNG downloaded.'))
      .catch(err => setMsg($('listMsg'), err.message || 'PNG export failed.', true));
  });

  $('matrixPdfBtn').addEventListener('click', () => {
    if (!lastGridResult) return;
    window.CCCMatrix.exportMatrixPdf();
  });

  $('matrixXlsxBtn').addEventListener('click', () => {
    if (!lastGridResult) return;
    window.CCCMatrix.exportMatrixXlsx(lastGridResult);
    setMsg($('listMsg'), 'Excel (.xlsx) downloaded.');
  });

  $('clearBtn').addEventListener('click', () => {
    if (!list.length) return;
    if (confirm('Clear all saved chemicals from this phone?')) {
      list = [];
      persist();
      renderList();
      if ($('matrixCard')) $('matrixCard').classList.add('hidden');
      setMsg($('listMsg'), 'List cleared.');
    }
  });

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    });
  }

  loadHazardData().catch(() => {});
  if (window.CCCMatrix) {
    window.CCCMatrix.loadMatrixData().then(d => {
      cccData = d;
      renderList();
      if (draft) renderDraft();
    }).catch(() => {});
  }
  renderList();
})();
