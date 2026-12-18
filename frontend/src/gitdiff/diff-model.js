const MAX_INLINE_DIFF_LENGTH = 1200;
const MAX_INLINE_DP_TOKENS = 260;

function tokenizeForInlineDiff(text) {
  return String(text || '').match(/[A-Za-z0-9_]+|[ \t]+|./gu) || [];
}

function mergeSegments(segments) {
  const merged = [];
  for (const seg of segments) {
    if (!seg.text) continue;
    const prev = merged[merged.length - 1];
    if (prev && prev.changed === seg.changed) prev.text += seg.text;
    else merged.push({ text: seg.text, changed: Boolean(seg.changed) });
  }
  return merged;
}

export function computeInlineDiff(oldText = '', newText = '') {
  const leftStr = String(oldText ?? '');
  const rightStr = String(newText ?? '');
  if (leftStr === rightStr) {
    return {
      left: leftStr ? [{ text: leftStr, changed: false }] : [],
      right: rightStr ? [{ text: rightStr, changed: false }] : [],
    };
  }
  if (!leftStr || !rightStr || leftStr.length > MAX_INLINE_DIFF_LENGTH || rightStr.length > MAX_INLINE_DIFF_LENGTH) {
    return {
      left: leftStr ? [{ text: leftStr, changed: true }] : [],
      right: rightStr ? [{ text: rightStr, changed: true }] : [],
    };
  }

  const a = tokenizeForInlineDiff(leftStr);
  const b = tokenizeForInlineDiff(rightStr);
  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) prefix++;

  let suffix = 0;
  while (suffix < minLen - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) {
    suffix++;
  }

  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);
  const prefixText = a.slice(0, prefix).join('');
  const suffixText = suffix > 0 ? a.slice(a.length - suffix).join('') : '';

  if (!midA.length || !midB.length) {
    return {
      left: mergeSegments([
        { text: prefixText, changed: false },
        { text: midA.join(''), changed: true },
        { text: suffixText, changed: false },
      ]),
      right: mergeSegments([
        { text: prefixText, changed: false },
        { text: midB.join(''), changed: true },
        { text: suffixText, changed: false },
      ]),
    };
  }

  if (midA.length > MAX_INLINE_DP_TOKENS || midB.length > MAX_INLINE_DP_TOKENS) {
    return {
      left: mergeSegments([
        { text: prefixText, changed: false },
        { text: midA.join(''), changed: true },
        { text: suffixText, changed: false },
      ]),
      right: mergeSegments([
        { text: prefixText, changed: false },
        { text: midB.join(''), changed: true },
        { text: suffixText, changed: false },
      ]),
    };
  }

  const m = midA.length;
  const n = midB.length;
  const stride = n + 1;
  const dp = new Uint16Array((m + 1) * stride);
  for (let i = m - 1; i >= 0; i--) {
    const rowOff = i * stride;
    const nextOff = (i + 1) * stride;
    for (let j = n - 1; j >= 0; j--) {
      if (midA[i] === midB[j]) dp[rowOff + j] = dp[nextOff + j + 1] + 1;
      else dp[rowOff + j] = dp[nextOff + j] >= dp[rowOff + j + 1] ? dp[nextOff + j] : dp[rowOff + j + 1];
    }
  }

  const leftSegs = [{ text: prefixText, changed: false }];
  const rightSegs = [{ text: prefixText, changed: false }];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (midA[i] === midB[j]) {
      leftSegs.push({ text: midA[i], changed: false });
      rightSegs.push({ text: midB[j], changed: false });
      i++;
      j++;
    } else if (dp[(i + 1) * stride + j] >= dp[i * stride + j + 1]) {
      leftSegs.push({ text: midA[i], changed: true });
      i++;
    } else {
      rightSegs.push({ text: midB[j], changed: true });
      j++;
    }
  }
  while (i < m) leftSegs.push({ text: midA[i++], changed: true });
  while (j < n) rightSegs.push({ text: midB[j++], changed: true });

  leftSegs.push({ text: suffixText, changed: false });
  rightSegs.push({ text: suffixText, changed: false });
  return {
    left: mergeSegments(leftSegs),
    right: mergeSegments(rightSegs),
  };
}

function appendPairedChangeRows(rows, delItems, addItems, hunkIndex, markStart) {
  const pairCount = Math.min(delItems.length, addItems.length);
  let started = markStart;
  for (let i = 0; i < pairCount; i++) {
    const inline = computeInlineDiff(delItems[i].text, addItems[i].text);
    rows.push({
      kind: 'line',
      changeType: 'modify',
      hunkIndex,
      isHunkStart: started,
      left: { line: delItems[i].line, text: delItems[i].text, segments: inline.left },
      right: { line: addItems[i].line, text: addItems[i].text, segments: inline.right },
    });
    started = false;
  }
  for (let i = pairCount; i < delItems.length; i++) {
    rows.push({
      kind: 'line',
      changeType: 'delete',
      hunkIndex,
      isHunkStart: started,
      left: { line: delItems[i].line, text: delItems[i].text },
      right: null,
    });
    started = false;
  }
  for (let i = pairCount; i < addItems.length; i++) {
    rows.push({
      kind: 'line',
      changeType: 'add',
      hunkIndex,
      isHunkStart: started,
      left: null,
      right: { line: addItems[i].line, text: addItems[i].text },
    });
    started = false;
  }
}

function emitUnchangedSpan(rows, oldLines, newLines, oldStart, newStart, count, opts) {
  if (count <= 0) return;
  const { collapseUnchanged, contextLines, expandedBlocks, hasBefore, hasAfter } = opts;
  const emitEqualRange = (offsetStart, offsetEnd) => {
    for (let k = offsetStart; k < offsetEnd; k++) {
      const oldNo = oldStart + k;
      const newNo = newStart + k;
      rows.push({
        kind: 'line',
        changeType: 'equal',
        hunkIndex: -1,
        isHunkStart: false,
        left: { line: oldNo, text: oldLines[oldNo - 1] ?? '' },
        right: { line: newNo, text: newLines[newNo - 1] ?? '' },
      });
    }
  };

  if (!collapseUnchanged || (!hasBefore && !hasAfter)) {
    emitEqualRange(0, count);
    return;
  }

  const keepTop = hasBefore ? Math.min(contextLines, count) : 0;
  const keepBottom = hasAfter ? Math.min(contextLines, Math.max(0, count - keepTop)) : 0;
  const hiddenCount = count - keepTop - keepBottom;
  const blockId = `gap:${oldStart + keepTop}:${newStart + keepTop}:${hiddenCount}`;

  if (hiddenCount < 2 || expandedBlocks.has(blockId)) {
    emitEqualRange(0, count);
    return;
  }

  emitEqualRange(0, keepTop);
  rows.push({
    kind: 'collapsed',
    id: blockId,
    count: hiddenCount,
    oldStart: oldStart + keepTop,
    oldEnd: oldStart + keepTop + hiddenCount - 1,
    newStart: newStart + keepTop,
    newEnd: newStart + keepTop + hiddenCount - 1,
  });
  emitEqualRange(count - keepBottom, count);
}

function buildFullFileModel(diffResult, options) {
  const oldLines = Array.isArray(diffResult.oldLines) ? diffResult.oldLines : [];
  const newLines = Array.isArray(diffResult.newLines) ? diffResult.newLines : [];
  const hunks = Array.isArray(diffResult.hunks) ? diffResult.hunks : [];
  const rows = [];

  if (hunks.length === 0) {
    const count = Math.max(oldLines.length, newLines.length);
    for (let i = 1; i <= count; i++) {
      rows.push({
        kind: 'line',
        changeType: 'equal',
        hunkIndex: -1,
        isHunkStart: false,
        left: i <= oldLines.length ? { line: i, text: oldLines[i - 1] } : null,
        right: i <= newLines.length ? { line: i, text: newLines[i - 1] } : null,
      });
    }
    return { rows, totalHunks: 0 };
  }

  let oldCursor = 1;
  let newCursor = 1;
  hunks.forEach((hunk, hunkIndex) => {
    const oldCount = Number(hunk.oldCount) || 0;
    const newCount = Number(hunk.newCount) || 0;
    const hunkOldBegin = oldCount > 0 ? hunk.oldStart : (hunk.oldStart || 0) + 1;
    const hunkNewBegin = newCount > 0 ? hunk.newStart : (hunk.newStart || 0) + 1;

    const gapOld = Math.max(0, hunkOldBegin - oldCursor);
    const gapNew = Math.max(0, hunkNewBegin - newCursor);
    const syncedGap = Math.min(gapOld, gapNew);
    emitUnchangedSpan(rows, oldLines, newLines, oldCursor, newCursor, syncedGap, {
      ...options,
      hasBefore: hunkIndex > 0,
      hasAfter: true,
    });
    oldCursor += syncedGap;
    newCursor += syncedGap;

    // Defensive alignment if counts ever diverged.
    while (oldCursor < hunkOldBegin) {
      rows.push({
        kind: 'line',
        changeType: 'delete',
        hunkIndex: -1,
        isHunkStart: false,
        left: { line: oldCursor, text: oldLines[oldCursor - 1] ?? '' },
        right: null,
      });
      oldCursor++;
    }
    while (newCursor < hunkNewBegin) {
      rows.push({
        kind: 'line',
        changeType: 'add',
        hunkIndex: -1,
        isHunkStart: false,
        left: null,
        right: { line: newCursor, text: newLines[newCursor - 1] ?? '' },
      });
      newCursor++;
    }

    const delItems = [];
    for (let k = 0; k < oldCount; k++) {
      const lineNo = hunkOldBegin + k;
      delItems.push({ line: lineNo, text: oldLines[lineNo - 1] ?? '' });
    }
    const addItems = [];
    for (let k = 0; k < newCount; k++) {
      const lineNo = hunkNewBegin + k;
      addItems.push({ line: lineNo, text: newLines[lineNo - 1] ?? '' });
    }
    appendPairedChangeRows(rows, delItems, addItems, hunkIndex, true);
    oldCursor = hunkOldBegin + oldCount;
    newCursor = hunkNewBegin + newCount;
  });

  const remOld = Math.max(0, oldLines.length - oldCursor + 1);
  const remNew = Math.max(0, newLines.length - newCursor + 1);
  const tailCount = Math.min(remOld, remNew);
  emitUnchangedSpan(rows, oldLines, newLines, oldCursor, newCursor, tailCount, {
    ...options,
    hasBefore: true,
    hasAfter: false,
  });

  return { rows, totalHunks: hunks.length };
}

function buildHunkOnlyModel(diffResult) {
  const hunks = Array.isArray(diffResult.hunks) ? diffResult.hunks : [];
  const rows = [];
  hunks.forEach((hunk, hunkIndex) => {
    rows.push({
      kind: 'hunk-header',
      hunkIndex,
      text: `@@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@${hunk.header ? ' ' + hunk.header : ''}`,
    });
    const lines = Array.isArray(hunk.lines) ? hunk.lines : [];
    let i = 0;
    let markedStart = false;
    while (i < lines.length) {
      const line = lines[i];
      if (line.kind === 'context') {
        rows.push({
          kind: 'line',
          changeType: 'equal',
          hunkIndex: -1,
          isHunkStart: false,
          left: { line: line.oldLine, text: line.text },
          right: { line: line.newLine, text: line.text },
        });
        i++;
        continue;
      }
      const delItems = [];
      const addItems = [];
      while (i < lines.length && lines[i].kind === 'delete') {
        delItems.push({ line: lines[i].oldLine, text: lines[i].text });
        i++;
      }
      while (i < lines.length && lines[i].kind === 'add') {
        addItems.push({ line: lines[i].newLine, text: lines[i].text });
        i++;
      }
      appendPairedChangeRows(rows, delItems, addItems, hunkIndex, !markedStart);
      markedStart = true;
    }
  });
  return { rows, totalHunks: hunks.length };
}

export function buildDiffViewModel(diffResult, options = {}) {
  if (!diffResult) return { rows: [], totalHunks: 0 };
  const normalized = {
    collapseUnchanged: options.collapseUnchanged !== false,
    contextLines: Number.isFinite(options.contextLines) ? options.contextLines : 3,
    expandedBlocks: options.expandedBlocks instanceof Set ? options.expandedBlocks : new Set(),
  };
  if (diffResult.fullFile) return buildFullFileModel(diffResult, normalized);
  return buildHunkOnlyModel(diffResult);
}

export function buildUnifiedRows(sideBySideRows = []) {
  const out = [];
  let i = 0;
  while (i < sideBySideRows.length) {
    const row = sideBySideRows[i];
    if (row.kind !== 'line') {
      out.push(row);
      i++;
      continue;
    }
    if (row.changeType === 'equal') {
      out.push({
        kind: 'line',
        changeType: 'equal',
        hunkIndex: -1,
        isHunkStart: false,
        oldLine: row.left?.line ?? null,
        newLine: row.right?.line ?? null,
        prefix: ' ',
        text: row.right?.text ?? row.left?.text ?? '',
        segments: null,
      });
      i++;
      continue;
    }
    // Group contiguous changed rows of the same hunk so deletes precede adds cleanly.
    const hunkIndex = row.hunkIndex;
    const dels = [];
    const adds = [];
    let isFirst = row.isHunkStart;
    while (i < sideBySideRows.length && sideBySideRows[i].kind === 'line'
      && sideBySideRows[i].changeType !== 'equal' && sideBySideRows[i].hunkIndex === hunkIndex) {
      const cur = sideBySideRows[i];
      if (cur.left) {
        dels.push({
          kind: 'line',
          changeType: 'delete',
          hunkIndex,
          isHunkStart: false,
          oldLine: cur.left.line,
          newLine: null,
          prefix: '-',
          text: cur.left.text,
          segments: cur.left.segments || null,
        });
      }
      if (cur.right) {
        adds.push({
          kind: 'line',
          changeType: 'add',
          hunkIndex,
          isHunkStart: false,
          oldLine: null,
          newLine: cur.right.line,
          prefix: '+',
          text: cur.right.text,
          segments: cur.right.segments || null,
        });
      }
      i++;
    }
    const combined = [...dels, ...adds];
    if (combined.length > 0 && isFirst) combined[0].isHunkStart = true;
    out.push(...combined);
  }
  return out;
}

function chooseFence(text) {
  let maxTicks = 2;
  for (const match of String(text || '').matchAll(/`+/g)) {
    if (match[0].length > maxTicks) maxTicks = match[0].length;
  }
  return '`'.repeat(maxTicks + 1);
}

export function extractCodeAnchor(diffResult, { side = 'right', startLine, endLine, context = 2 }) {
  if (!diffResult) return '';
  const lo = Math.max(1, Math.min(startLine || 1, endLine || startLine || 1));
  const hi = Math.max(lo, endLine || startLine || 1);
  if (diffResult.fullFile) {
    const source = side === 'left'
      ? (Array.isArray(diffResult.oldLines) ? diffResult.oldLines : [])
      : (Array.isArray(diffResult.newLines) ? diffResult.newLines : []);
    if (!source.length) return '';
    const from = Math.max(1, lo - context);
    const to = Math.min(source.length, hi + context);
    const width = String(to).length;
    const lines = [];
    for (let ln = from; ln <= to; ln++) {
      const marker = ln >= lo && ln <= hi ? '>' : ' ';
      lines.push(`${marker} ${String(ln).padStart(width, ' ')}: ${source[ln - 1] ?? ''}`);
    }
    return lines.join('\n');
  }

  // Fallback for hunk-only large files: extract matching lines from hunks.
  const collected = [];
  for (const hunk of diffResult.hunks || []) {
    for (const line of hunk.lines || []) {
      const ln = side === 'left' ? line.oldLine : line.newLine;
      if (!ln) continue;
      if (ln >= lo - context && ln <= hi + context) {
        const marker = ln >= lo && ln <= hi ? '>' : ' ';
        collected.push(`${marker} ${ln}: ${line.text}`);
      }
    }
  }
  return collected.join('\n');
}

export function formatDiffNotesMarkdown({
  repoRoot = '',
  branch = '',
  headShort = '',
  generalInstruction = '',
  annotations = [],
  now = new Date(),
} = {}) {
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  const lines = [
    '# Diff 修改标注',
    '',
  ];
  if (repoRoot) lines.push(`- 仓库: \`${repoRoot}\``);
  if (headShort || branch) {
    const baseText = headShort ? `HEAD (${headShort})` : 'HEAD';
    lines.push(`- 对比基线: \`${baseText}\`${branch ? ` · 分支 \`${branch}\`` : ''}`);
  }
  lines.push(`- 生成时间: \`${stamp}\``);
  const overall = String(generalInstruction || '').trim();
  if (overall) lines.push(`- 总体要求: ${overall}`);
  lines.push('');

  annotations.forEach((item, index) => {
    const sideLabel = item.side === 'left' ? 'HEAD 基线' : '当前版本';
    const rangeLabel = item.startLine
      ? (item.endLine && item.endLine !== item.startLine ? `L${item.startLine}–L${item.endLine}` : `L${item.startLine}`)
      : '整文件';
    lines.push('---', '');
    lines.push(`## ${index + 1}. \`${item.path}\`（${sideLabel} ${rangeLabel}）`, '');
    lines.push('**修改要求：**');
    lines.push(String(item.note || '').trim(), '');
    const anchor = String(item.snippet || '').trimEnd();
    if (anchor) {
      const fence = chooseFence(anchor);
      lines.push('**代码锚点：**');
      lines.push(fence);
      lines.push(anchor);
      lines.push(fence, '');
    }
  });

  return lines.join('\n').trimEnd() + '\n';
}
