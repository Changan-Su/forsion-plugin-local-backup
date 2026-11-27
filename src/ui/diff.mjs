// Line diff for the "compared with now" preview: common head and tail trimmed, LCS on what is left.
// Returns [{ op: ' ' | '-' | '+', text }], or null when the middle is too big to compare quickly.
export function lineDiff(before, after, { maxCells = 4_000_000 } = {}) {
  const a = before.split('\n'), b = after.split('\n');
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const x = a.slice(head, a.length - tail), y = b.slice(head, b.length - tail);
  if (x.length * y.length > maxCells) return null;
  const n = x.length, m = y.length;
  const w = m + 1;
  const L = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i * w + j] = x[i] === y[j] ? L[(i + 1) * w + j + 1] + 1 : Math.max(L[(i + 1) * w + j], L[i * w + j + 1]);
  const out = a.slice(0, head).map((text) => ({ op: ' ', text }));
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (x[i] === y[j]) { out.push({ op: ' ', text: x[i] }); i++; j++; } else if (L[(i + 1) * w + j] >= L[i * w + j + 1]) out.push({ op: '-', text: x[i++] }); else out.push({ op: '+', text: y[j++] });
  }
  while (i < n) out.push({ op: '-', text: x[i++] });
  while (j < m) out.push({ op: '+', text: y[j++] });
  for (const text of a.slice(a.length - tail)) out.push({ op: ' ', text });
  return out;
}

/** Keep changed lines with `context` lines around them; long unchanged runs become one `…` row. */
export function folded(rows, context = 3) {
  const keep = new Array(rows.length).fill(false);
  rows.forEach((r, k) => { if (r.op !== ' ') for (let d = -context; d <= context; d++) if (rows[k + d]) keep[k + d] = true; });
  const out = [];
  let skipped = 0;
  rows.forEach((r, k) => {
    if (keep[k]) { if (skipped) { out.push({ op: '…', text: String(skipped) }); skipped = 0; } out.push(r); } else skipped++;
  });
  if (skipped && out.length) out.push({ op: '…', text: String(skipped) });
  return out;
}
