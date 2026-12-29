(() => {
  'use strict';

  const MAX_MATRIX_CHEMICALS = 40;
  let dataReady = null;
  let cachedData = null;

  async function loadMatrixData() {
    if (cachedData) return cachedData;
    if (!dataReady) {
      dataReady = Promise.all([
        fetch('./data/hcode-classes.json').then(r => {
          if (!r.ok) throw new Error('Could not load data/hcode-classes.json');
          return r.json();
        }),
        fetch('./data/matrix.json').then(r => {
          if (!r.ok) throw new Error('Could not load data/matrix.json');
          return r.json();
        })
      ]).then(([hcodeClasses, matrixChart]) => {
        cachedData = { hcodeClasses, matrixChart };
        return cachedData;
      });
    }
    return dataReady;
  }

  function normalizeHCodeKey(raw) {
    return String(raw || '').replace(/\s+/g, '').trim();
  }

  function normalizeAliasKey(raw) {
    return String(raw || '')
      .trim()
      .toLowerCase()
      .replace(/[\u2013\u2014]/g, '-')
      .replace(/\s+/g, ' ');
  }

  function lookupClassAlias(rawToken, data) {
    const aliases = (data && data.hcodeClasses && data.hcodeClasses.classAliases) || {};
    const norm = normalizeAliasKey(rawToken);
    if (!norm) return null;
    if (aliases[norm]) return aliases[norm];
    // Substring match for phrases like "heating may cause a fire" or "self-heating substance"
    for (const [alias, cls] of Object.entries(aliases)) {
      if (alias.includes(' ') || alias.includes('-')) {
        if (norm.includes(alias)) return cls;
      }
    }
    return null;
  }

  function lookupHCodeEntry(rawCode, hcodeMap) {
    const compact = normalizeHCodeKey(rawCode);
    if (!compact) return null;
    if (hcodeMap[compact]) return { code: compact, entry: hcodeMap[compact] };
    const up = compact.toUpperCase();
    for (const key of Object.keys(hcodeMap)) {
      if (key.toUpperCase() === up) return { code: key, entry: hcodeMap[key] };
    }
    // Wildcard support for H360* / H361* variants if not explicitly listed
    const base = up.slice(0, 4);
    if ((base === 'H360' || base === 'H361') && hcodeMap[base]) {
      return { code: up, entry: hcodeMap[base] };
    }
    return null;
  }

  function rowRestrictivenessScore(cls, matrix) {
    const row = matrix && matrix[cls];
    if (!row) return [0, 0, 0, 0];
    let iCount = 0, sCount = 0, kCount = 0;
    for (const val of Object.values(row)) {
      if (val === 'I') iCount++;
      else if (val === 'S') sCount++;
      else if (val === 'K') kCount++;
    }
    return [iCount + sCount + kCount, iCount, sCount, kCount];
  }

  function isStricterClass(candidateCls, currentCls, matrix) {
    if (!currentCls) return true;
    if (candidateCls === currentCls) return false;
    const a = rowRestrictivenessScore(candidateCls, matrix);
    const b = rowRestrictivenessScore(currentCls, matrix);
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return a[i] > b[i];
    }
    return false;
  }

  /**
   * Resolves a chemical's effective CCC class from its H-codes, corrosiveType ('acid'|'alkaline'|''),
   * and isGas flag (for H330/H331 -> 2.3 vs 6.0).
   */
  function resolveChemicalClass(item, data) {
    const hcodeMap = data.hcodeClasses.codes || {};
    const matrix = data.matrixChart.matrix || {};
    const codes = Array.isArray(item && item.codes) ? item.codes : [];
    const corrosiveType = item && (item.corrosiveType === 'acid' || item.corrosiveType === 'alkaline')
      ? item.corrosiveType
      : '';
    const isGas = Boolean(item && item.isGas);

    const candidates = [];
    const unmappedCodes = [];
    let hasCorrosiveCode = false;
    let hasGasConditionalCode = false;

    for (const rawCode of codes) {
      const hit = lookupHCodeEntry(rawCode, hcodeMap);
      if (!hit) {
        // Also allow direct 13-class codes or unambiguous class aliases if entered manually
        const direct = normalizeHCodeKey(rawCode);
        const aliasCls = !matrix[direct] ? lookupClassAlias(rawCode, data) : null;
        const resolvedDirect = matrix[direct] ? direct : (aliasCls && matrix[aliasCls] ? aliasCls : '');
        if (resolvedDirect) {
          const fam = data.hcodeClasses.families.find(f => f.classes.includes(resolvedDirect));
          candidates.push({
            code: String(rawCode || '').trim(),
            cls: resolvedDirect,
            family: fam ? fam.priority : 99
          });
        } else {
          unmappedCodes.push(rawCode);
        }
        continue;
      }

      const { code, entry } = hit;
      if (entry.unmapped) {
        unmappedCodes.push(code);
        continue;
      }

      if (entry.corrosive) {
        hasCorrosiveCode = true;
        const cls = corrosiveType === 'alkaline' ? '8.1' : (corrosiveType === 'acid' ? '8.2' : '8.x');
        candidates.push({ code, cls, family: entry.family, corrosivePending: !corrosiveType });
        continue;
      }

      if (entry.gasConditional) {
        hasGasConditionalCode = true;
        candidates.push({
          code,
          cls: isGas ? entry.gasClass : entry.class,
          family: isGas ? entry.gasFamily : entry.family
        });
        continue;
      }

      candidates.push({ code, cls: entry.class, family: entry.family });
    }

    if (!candidates.length) {
      return {
        effectiveClass: '',
        family: null,
        winningCode: '',
        unmappedCodes,
        hasCorrosiveCode,
        hasGasConditionalCode,
        needsCorrosiveType: false,
        hasMappableClass: false
      };
    }

    const minFamily = Math.min(...candidates.map(c => c.family));
    const topCandidates = candidates.filter(c => c.family === minFamily);

    let winner = topCandidates[0];
    for (let i = 1; i < topCandidates.length; i++) {
      const cand = topCandidates[i];
      if (!winner.corrosivePending && !cand.corrosivePending && isStricterClass(cand.cls, winner.cls, matrix)) {
        winner = cand;
      }
    }

    const needsCorrosiveType = Boolean(winner.corrosivePending);
    return {
      effectiveClass: winner.cls,
      family: winner.family,
      winningCode: winner.code,
      unmappedCodes,
      hasCorrosiveCode,
      hasGasConditionalCode,
      needsCorrosiveType,
      hasMappableClass: true
    };
  }

  /**
   * Auto-detects corrosive type ('acid' | 'alkaline' | '') from SDS Section 9 pH or wording.
   */
  function detectCorrosiveType(fullText) {
    const text = String(fullText || '');
    if (!text) return '';

    // Prefer Section 9 slice if present
    const sec9Match = text.match(/(?:^|\n)\s*(?:SECTION\s+)?9\b[^\n]*(?:PHYSICAL|CHEMICAL)[\s\S]*/i);
    const searchSlice = sec9Match ? sec9Match[0].slice(0, 4000) : text;

    // Look for numeric pH values like "pH: 1.5", "pH 12.0", "pH value: < 2", "pH = 11 - 13"
    const phMatches = searchSlice.matchAll(/\bpH(?:\s*(?:value|range|@|\([^)]*\)))?\s*[:=]?\s*([<>~]?\s*\d+(?:\.\d+)?)(?:\s*[-–to]+\s*(\d+(?:\.\d+)?))?/gi);
    for (const m of phMatches) {
      const rawLow = m[1].replace(/[<>~\s]/g, '');
      const low = parseFloat(rawLow);
      const high = m[2] ? parseFloat(m[2]) : low;
      if (!Number.isNaN(low) && low >= 0 && low <= 14 && !Number.isNaN(high) && high >= 0 && high <= 14) {
        const avg = (low + high) / 2;
        if (avg < 6.5) return 'acid';
        if (avg > 7.5) return 'alkaline';
        if (low < 7 && high <= 7) return 'acid';
        if (low >= 7 && high > 7) return 'alkaline';
      }
    }

    // Wording fallback
    const lower = text.toLowerCase();
    const acidHints = /\b(?:acidic|strong acid|mineral acid|sulfuric acid|hydrochloric acid|nitric acid|acetic acid|phosphoric acid)\b/.test(lower);
    const alkHints = /\b(?:alkaline|alkali|caustic|basic solution|sodium hydroxide|potassium hydroxide|ammonia|ammonium hydroxide)\b/.test(lower);
    if (acidHints && !alkHints) return 'acid';
    if (alkHints && !acidHints) return 'alkaline';

    return '';
  }

  /**
   * Extracts CAS number (e.g. 67-64-1) from SDS Section 1 or OCR text when labeled.
   */
  function extractCasNumber(rawText) {
    const text = String(rawText || '');
    const labeled = text.match(/\bCAS(?:\s*[-]?\s*(?:No\.?|Number|#))?\s*[:\-–]?\s*(\d{2,7}-\d{2}-\d)\b/i);
    if (labeled) return labeled[1];
    return '';
  }

  function buildCompatibilityGrid(items, data) {
    const matrix = data.matrixChart.matrix;
    const legend = data.matrixChart.legend;
    const resolved = items.map(item => ({
      item,
      res: resolveChemicalClass(item, data)
    }));

    const mappable = resolved.filter(r => r.res.hasMappableClass);
    const unmappable = resolved.filter(r => !r.res.hasMappableClass);
    const unresolvedCorrosives = mappable.filter(r => r.res.needsCorrosiveType);

    if (mappable.length > MAX_MATRIX_CHEMICALS) {
      return {
        error: `Too many mappable chemicals (${mappable.length}). Maximum allowed is ${MAX_MATRIX_CHEMICALS}.`,
        mappable,
        unmappable,
        unresolvedCorrosives
      };
    }

    if (mappable.length < 2) {
      return {
        error: 'Add at least 2 chemicals with mappable hazard classes to generate a compatibility matrix.',
        mappable,
        unmappable,
        unresolvedCorrosives
      };
    }

    if (unresolvedCorrosives.length > 0) {
      return {
        needsCorrosiveInput: true,
        mappable,
        unmappable,
        unresolvedCorrosives
      };
    }

    const rows = mappable.map((rowEntry, i) =>
      mappable.map((colEntry, j) => {
        if (i === j) return 'D';
        const cA = rowEntry.res.effectiveClass;
        const cB = colEntry.res.effectiveClass;
        return (matrix[cA] && matrix[cA][cB]) || 'K';
      })
    );

    return {
      error: '',
      needsCorrosiveInput: false,
      mappable,
      unmappable,
      unresolvedCorrosives: [],
      rows,
      legend
    };
  }

  function triggerDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function exportMatrixPng(gridResult, data) {
    const { mappable, rows, legend } = gridResult;
    const n = mappable.length;
    const pad = 28;
    const titleH = 56;
    const legendH = 38;
    const labelColW = n > 15 ? 160 : 190;
    const cellW = n > 20 ? 58 : (n > 10 ? 74 : 92);
    const cellH = n > 20 ? 34 : 42;
    const headerH = 54;

    const width = pad * 2 + labelColW + n * cellW;
    const height = pad * 2 + titleH + legendH + headerH + n * cellH + 20;

    const canvas = document.createElement('canvas');
    const scale = 2;
    canvas.width = width * scale;
    canvas.height = height * scale;
    const ctx = canvas.getContext('2d');
    ctx.scale(scale, scale);

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);

    ctx.fillStyle = '#1d2330';
    ctx.font = 'bold 18px system-ui, -apple-system, Segoe UI, Roboto, sans-serif';
    ctx.fillText('Chemical Compatibility Chart (CCC Matrix)', pad, pad + 20);
    ctx.fillStyle = '#5b6475';
    ctx.font = '12px system-ui, -apple-system, Segoe UI, Roboto, sans-serif';
    ctx.fillText(`Generated ${new Date().toLocaleDateString()} • ${n} chemical(s)`, pad, pad + 40);

    // Legend
    let lx = pad;
    const ly = pad + titleH;
    for (const code of ['N', 'S', 'K', 'I']) {
      const info = legend[code];
      ctx.fillStyle = info.bg;
      ctx.fillRect(lx, ly, 16, 16);
      ctx.strokeStyle = '#c8ced8';
      ctx.strokeRect(lx, ly, 16, 16);
      ctx.fillStyle = info.fg;
      ctx.font = 'bold 11px system-ui, sans-serif';
      const label = `${info.short}: ${info.label}`;
      ctx.fillText(label, lx + 22, ly + 12);
      lx += ctx.measureText(label).width + 38;
    }

    const startX = pad;
    const startY = pad + titleH + legendH;

    // Top-left corner
    ctx.fillStyle = '#1f4e78';
    ctx.fillRect(startX, startY, labelColW, headerH);
    ctx.strokeStyle = '#d9dde5';
    ctx.strokeRect(startX, startY, labelColW, headerH);
    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 12px system-ui, sans-serif';
    ctx.fillText('Chemical (Class)', startX + 8, startY + 32);

    const truncate = (str, maxW) => {
      let s = String(str || '');
      if (ctx.measureText(s).width <= maxW) return s;
      while (s.length > 1 && ctx.measureText(s + '…').width > maxW) s = s.slice(0, -1);
      return s + '…';
    };

    // Column headers
    for (let j = 0; j < n; j++) {
      const x = startX + labelColW + j * cellW;
      ctx.fillStyle = '#1f4e78';
      ctx.fillRect(x, startY, cellW, headerH);
      ctx.strokeStyle = '#d9dde5';
      ctx.strokeRect(x, startY, cellW, headerH);
      ctx.fillStyle = '#ffffff';
      ctx.font = 'bold 11px system-ui, sans-serif';
      ctx.fillText(truncate(mappable[j].item.name, cellW - 10), x + 5, startY + 22);
      ctx.font = '10px system-ui, sans-serif';
      ctx.fillStyle = '#dce8f5';
      ctx.fillText(`Class ${mappable[j].res.effectiveClass}`, x + 5, startY + 39);
    }

    // Rows
    for (let i = 0; i < n; i++) {
      const y = startY + headerH + i * cellH;
      ctx.fillStyle = '#eef2f7';
      ctx.fillRect(startX, y, labelColW, cellH);
      ctx.strokeStyle = '#d9dde5';
      ctx.strokeRect(startX, y, labelColW, cellH);
      ctx.fillStyle = '#1d2330';
      ctx.font = 'bold 11px system-ui, sans-serif';
      ctx.fillText(truncate(mappable[i].item.name, labelColW - 12), startX + 8, y + Math.round(cellH * 0.45));
      ctx.fillStyle = '#5b6475';
      ctx.font = '10px system-ui, sans-serif';
      ctx.fillText(`Class ${mappable[i].res.effectiveClass} (${mappable[i].res.winningCode})`, startX + 8, y + Math.round(cellH * 0.8));

      for (let j = 0; j < n; j++) {
        const x = startX + labelColW + j * cellW;
        const code = rows[i][j];
        if (code === 'D') {
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(x, y, cellW, cellH);
          ctx.strokeStyle = '#d9dde5';
          ctx.strokeRect(x, y, cellW, cellH);
          continue;
        }
        const info = legend[code];
        ctx.fillStyle = info.bg;
        ctx.fillRect(x, y, cellW, cellH);
        ctx.strokeStyle = '#d9dde5';
        ctx.strokeRect(x, y, cellW, cellH);
        ctx.fillStyle = info.fg;
        ctx.font = 'bold 11px system-ui, sans-serif';
        const tw = ctx.measureText(info.short).width;
        ctx.fillText(info.short, x + Math.max(4, (cellW - tw) / 2), y + Math.round(cellH * 0.6));
      }
    }

    return new Promise((resolve, reject) => {
      canvas.toBlob(blob => {
        if (!blob) return reject(new Error('Could not create PNG image.'));
        triggerDownload(blob, 'ccc-matrix.png');
        resolve(blob);
      }, 'image/png');
    });
  }

  function exportMatrixPdf() {
    window.print();
  }

  // --- Lightweight zero-dependency OOXML (.xlsx) builder with coloured cells ---
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      t[i] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  function buildZipStore(files) {
    const enc = new TextEncoder();
    const localParts = [];
    const centralParts = [];
    let offset = 0;

    for (const f of files) {
      const nameBytes = enc.encode(f.name);
      const data = typeof f.content === 'string' ? enc.encode(f.content) : f.content;
      const crc = crc32(data);

      const lh = new Uint8Array(30 + nameBytes.length);
      const lv = new DataView(lh.buffer);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint16(4, 20, true);
      lv.setUint16(8, 0, true); // store (no compression)
      lv.setUint32(14, crc, true);
      lv.setUint32(18, data.length, true);
      lv.setUint32(22, data.length, true);
      lv.setUint16(26, nameBytes.length, true);
      lh.set(nameBytes, 30);

      localParts.push(lh, data);

      const ch = new Uint8Array(46 + nameBytes.length);
      const cv = new DataView(ch.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint16(10, 0, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, data.length, true);
      cv.setUint32(24, data.length, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint32(42, offset, true);
      ch.set(nameBytes, 46);

      centralParts.push(ch);
      offset += lh.length + data.length;
    }

    const centralSize = centralParts.reduce((s, p) => s + p.length, 0);
    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(8, files.length, true);
    ev.setUint16(10, files.length, true);
    ev.setUint32(12, centralSize, true);
    ev.setUint32(16, offset, true);

    return new Blob([...localParts, ...centralParts, eocd], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    });
  }

  function xmlEsc(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function colLetter(idx) {
    let s = '';
    let n = idx + 1;
    while (n > 0) {
      const m = (n - 1) % 26;
      s = String.fromCharCode(65 + m) + s;
      n = Math.floor((n - 1) / 26);
    }
    return s;
  }

  function cellXml(colIdx, rowNum, val, styleIdx = 0) {
    const ref = `${colLetter(colIdx)}${rowNum}`;
    return `<c r="${ref}" t="inlineStr" s="${styleIdx}"><is><t>${xmlEsc(val)}</t></is></c>`;
  }

  function buildMatrixXlsxBlob(gridResult) {
    const { mappable, rows, legend } = gridResult;
    const styleByCode = { N: 2, S: 3, K: 4, I: 5, D: 7 };

    // Sheet 1: CCC_Matrix
    const sheet1Rows = [];
    const headerCells = [cellXml(0, 1, 'Chemical (Effective Class)', 1)];
    mappable.forEach((m, j) => {
      headerCells.push(cellXml(j + 1, 1, `${m.item.name} (${m.res.effectiveClass})`, 1));
    });
    sheet1Rows.push(`<row r="1">${headerCells.join('')}</row>`);

    mappable.forEach((m, i) => {
      const rNum = i + 2;
      const cells = [cellXml(0, rNum, `${m.item.name} (${m.res.effectiveClass})`, 6)];
      mappable.forEach((_, j) => {
        const code = rows[i][j];
        const label = code === 'D' ? '' : legend[code].short;
        cells.push(cellXml(j + 1, rNum, label, styleByCode[code] || 0));
      });
      sheet1Rows.push(`<row r="${rNum}">${cells.join('')}</row>`);
    });

    const sheet1Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<sheetData>${sheet1Rows.join('')}</sheetData>
</worksheet>`;

    // Sheet 2: Chemical_Summary
    const sheet2Rows = [];
    const sumHeaders = ['Chemical Name', 'CAS No.', 'H-Codes', 'Effective Class', 'Winning H-Code', 'Corrosive Type', 'Gas (H330/H331)'];
    sheet2Rows.push(`<row r="1">${sumHeaders.map((h, idx) => cellXml(idx, 1, h, 1)).join('')}</row>`);
    mappable.forEach((m, i) => {
      const rNum = i + 2;
      const vals = [
        m.item.name,
        m.item.cas || '',
        (m.item.codes || []).join('; '),
        m.res.effectiveClass,
        m.res.winningCode,
        m.item.corrosiveType || '',
        m.item.isGas ? 'Yes' : ''
      ];
      sheet2Rows.push(`<row r="${rNum}">${vals.map((v, idx) => cellXml(idx, rNum, v, 0)).join('')}</row>`);
    });

    const sheet2Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<sheetData>${sheet2Rows.join('')}</sheetData>
</worksheet>`;

    const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<fonts count="7">
  <font><sz val="11"/><name val="Calibri"/></font>
  <font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>
  <font><b/><sz val="11"/><color rgb="FF1D7A3E"/><name val="Calibri"/></font>
  <font><b/><sz val="11"/><color rgb="FF0F5298"/><name val="Calibri"/></font>
  <font><b/><sz val="11"/><color rgb="FFB35C00"/><name val="Calibri"/></font>
  <font><b/><sz val="11"/><color rgb="FFB3261E"/><name val="Calibri"/></font>
  <font><b/><sz val="11"/><color rgb="FF1D2330"/><name val="Calibri"/></font>
</fonts>
<fills count="9">
  <fill><patternFill patternType="none"/></fill>
  <fill><patternFill patternType="gray125"/></fill>
  <fill><patternFill patternType="solid"><fgColor rgb="FF1F4E78"/></patternFill></fill>
  <fill><patternFill patternType="solid"><fgColor rgb="FFD9F2E1"/></patternFill></fill>
  <fill><patternFill patternType="solid"><fgColor rgb="FFD9ECFF"/></patternFill></fill>
  <fill><patternFill patternType="solid"><fgColor rgb="FFFFE7CC"/></patternFill></fill>
  <fill><patternFill patternType="solid"><fgColor rgb="FFFFD9D9"/></patternFill></fill>
  <fill><patternFill patternType="solid"><fgColor rgb="FFEEF2F7"/></patternFill></fill>
  <fill><patternFill patternType="solid"><fgColor rgb="FFFFFFFF"/></patternFill></fill>
</fills>
<borders count="2">
  <border><left/><right/><top/><bottom/><diagonal/></border>
  <border>
    <left style="thin"><color rgb="FFD9DDE5"/></left>
    <right style="thin"><color rgb="FFD9DDE5"/></right>
    <top style="thin"><color rgb="FFD9DDE5"/></top>
    <bottom style="thin"><color rgb="FFD9DDE5"/></bottom>
    <diagonal/></border>
</borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="8">
  <xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0"/>
  <xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>
  <xf numFmtId="0" fontId="2" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"><alignment horizontal="center"/></xf>
  <xf numFmtId="0" fontId="3" fillId="4" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"><alignment horizontal="center"/></xf>
  <xf numFmtId="0" fontId="4" fillId="5" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"><alignment horizontal="center"/></xf>
  <xf numFmtId="0" fontId="5" fillId="6" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"><alignment horizontal="center"/></xf>
  <xf numFmtId="0" fontId="6" fillId="7" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>
  <xf numFmtId="0" fontId="0" fillId="8" borderId="1" xfId="0" applyFill="1" applyBorder="1"><alignment horizontal="center"/></xf>
</cellXfs>
</styleSheet>`;

    const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`;

    const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

    const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="CCC_Matrix" sheetId="1" r:id="rId1"/>
    <sheet name="Chemical_Summary" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>`;

    const wbRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

    return buildZipStore([
      { name: '[Content_Types].xml', content: contentTypesXml },
      { name: '_rels/.rels', content: rootRelsXml },
      { name: 'xl/workbook.xml', content: workbookXml },
      { name: 'xl/_rels/workbook.xml.rels', content: wbRelsXml },
      { name: 'xl/styles.xml', content: stylesXml },
      { name: 'xl/worksheets/sheet1.xml', content: sheet1Xml },
      { name: 'xl/worksheets/sheet2.xml', content: sheet2Xml }
    ]);
  }

  function exportMatrixXlsx(gridResult) {
    const blob = buildMatrixXlsxBlob(gridResult);
    triggerDownload(blob, 'ccc-matrix.xlsx');
    return blob;
  }

  window.CCCMatrix = {
    MAX_MATRIX_CHEMICALS,
    loadMatrixData,
    normalizeAliasKey,
    lookupClassAlias,
    resolveChemicalClass,
    detectCorrosiveType,
    extractCasNumber,
    buildCompatibilityGrid,
    exportMatrixPng,
    exportMatrixPdf,
    buildMatrixXlsxBlob,
    exportMatrixXlsx
  };
})();
