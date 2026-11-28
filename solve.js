// solve.js — a faster drop-in for makefun-diff 1.0.0.
//
// The same answers, byte for byte: the same line splitting (cut after every
// "\n"; a "\r" is part of its line; a last line with no "\n" is a line too),
// the same Myers greedy search with make.fun's deletion-wins tie-break, no
// edge-diagonal pruning, every equal run followed as far as it goes, and the
// same patch layout (3 kept lines of context, change runs at most 6 kept
// lines apart share a hunk, "%" after a line with no newline).
//
// Faster because it never builds the reference's per-step path objects:
// lines are interned to small integer ids once (one integer compare per
// line), and the search keeps, for each depth, one furthest-x integer per
// diagonal in a plain row — the script is rebuilt by walking those rows
// backwards. No state is kept between cases: everything is local to run().

const KEEP = 0;
const DEL = 1;
const INS = 2;
const CTX = 3;

/** How many lines a text holds: one per "\n", plus one more when it does not end in one (none when empty). */
function lineCount(text) {
  const len = text.length;
  if (len === 0) return 0;
  let n = 0;
  let at = -1;
  while ((at = text.indexOf('\n', at + 1)) !== -1) n++;
  if (text.charCodeAt(len - 1) !== 10) n++;
  return n;
}

/**
 * A text's lines as integer ids. The same line string in both texts gets
 * the same id (one shared Map), so line equality is one integer compare.
 * `pool` maps an id back to its line string for the patch output.
 */
function internLines(text, intern, pool, out) {
  const len = text.length;
  let n = 0;
  let from = 0;
  while (from < len) {
    const nl = text.indexOf('\n', from);
    const to = nl === -1 ? len : nl + 1;
    const line = text.slice(from, to);
    let id = intern.get(line);
    if (id === undefined) {
      id = pool.length;
      intern.set(line, id);
      pool.push(line);
    }
    out[n++] = id;
    from = to;
  }
  return n;
}

/** Merge a run into a run list, joining it with the previous run when it is of the same kind. */
function addRun(runs, kind, count) {
  if (count <= 0) return;
  const last = runs[runs.length - 1];
  if (last !== undefined && last[0] === kind) last[1] += count;
  else runs.push([kind, count]);
}

/**
 * The edit script of id-array a into id-array b as runs [kind, count], by
 * the reference's rule: Myers's greedy search, furthest into the old text
 * on each diagonal, deletion when a deletion and an insertion reach the
 * same point, no move past either text's end, no edge pruning, every equal
 * run followed as far as it goes, the first path to reach both ends.
 *
 * The forward pass keeps one row per depth: rows[d] is an Int32Array of
 * length 2d+1 holding, for diagonal k = -d + 2j, the furthest x reached
 * (old lines consumed, -1 = no path on that diagonal). The script is then
 * rebuilt by walking the rows backwards, recomputing each step's move
 * from the same row d-1 values the forward pass used, so the tie-break
 * comes out identical.
 */
function diffRuns(a, b) {
  const n = a.length;
  const m = b.length;
  const kf = n - m;
  const rows = [];
  let prev = new Int32Array(1);
  let x = 0;
  const firstLim = n < m ? n : m;
  while (x < firstLim && a[x] === b[x]) x++;
  prev[0] = x;
  rows.push(prev);
  if (kf === 0 && x === n) {
    const runs = [];
    addRun(runs, KEEP, n);
    return runs;
  }
  let D = -1;
  for (let d = 1; D < 0; d++) {
    const row = new Int32Array(2 * d + 1).fill(-1);
    for (let j = 0, k = -d; j <= d; j++, k += 2) {
      const remX = j > 0 ? prev[j - 1] : -1;
      const addX = j < d ? prev[j] : -1;
      const canDel = remX >= 0 && remX < n;
      const canIns = addX >= 0 && addX - k - 1 < m;
      let xx;
      if (canDel && (!canIns || remX >= addX - 1)) xx = remX + 1;
      else if (canIns) xx = addX;
      else continue;
      const xLim = n < m + k ? n : m + k;
      let y = xx - k;
      while (xx < xLim && a[xx] === b[y]) {
        xx++;
        y++;
      }
      row[j] = xx;
      if (k === kf && xx === n) {
        D = d;
        break;
      }
    }
    rows.push(row);
    prev = row;
  }

  // Walk back from (D, kf): each step recomputes its move from row d - 1.
  const rev = [];
  x = n;
  let k = kf;
  for (let d = D; d >= 1; d--) {
    const before = rows[d - 1];
    const j = (k + d) / 2;
    const remX = j > 0 ? before[j - 1] : -1;
    const addX = j < d ? before[j] : -1;
    const canDel = remX >= 0 && remX < n;
    const canIns = addX >= 0 && addX - k - 1 < m;
    let isDel;
    let snake;
    if (canDel && (!canIns || remX >= addX - 1)) {
      isDel = true;
      snake = x - (remX + 1);
      x = remX;
      k = k - 1;
    } else if (canIns) {
      isDel = false;
      snake = x - addX;
      x = addX;
      k = k + 1;
    } else {
      throw new Error('solve.js: backtrack found a diagonal with no path');
    }
    if (snake > 0) rev.push([KEEP, snake]);
    rev.push([isDel ? DEL : INS, 1]);
  }
  if (x > 0) rev.push([KEEP, x]);
  rev.reverse();
  const runs = [];
  for (const r of rev) addRun(runs, r[0], r[1]);
  return runs;
}

/** One patch line: its op, the line itself, and "%" on a line of its own when the line had no newline. */
function patchLine(out, op, line) {
  if (line.charCodeAt(line.length - 1) === 10) out.push(op, line);
  else out.push(op, line, '\n%\n');
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  const intern = new Map();
  const pool = [];
  const n0 = lineCount(input.old);
  const m0 = lineCount(input.new);
  const Ids = n0 + m0 < 65534 ? Uint16Array : Int32Array;
  const aIds = new Ids(n0);
  const bIds = new Ids(m0);
  const n = internLines(input.old, intern, pool, aIds);
  const m = internLines(input.new, intern, pool, bIds);

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && aIds[prefix] === bIds[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && aIds[n - 1 - suffix] === bIds[m - 1 - suffix]) suffix++;

  const runs = [];
  if (prefix > 0) addRun(runs, KEEP, prefix);
  for (const r of diffRuns(aIds.subarray(prefix, n - suffix), bIds.subarray(prefix, m - suffix))) {
    addRun(runs, r[0], r[1]);
  }
  if (suffix > 0) addRun(runs, KEEP, suffix);

  // The change runs: each a stretch of deletions and insertions between two kept lines.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r[0] === KEEP) {
      o += r[1];
      p += r[1];
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r[0] === DEL) {
      c.dels += r[1];
      o += r[1];
      deleted += r[1];
    } else {
      c.ins += r[1];
      p += r[1];
      inserted += r[1];
    }
  }

  // The hunks: change runs at most 2 * CTX kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CTX) h.push(c);
    else hunks.push([c]);
  }

  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CTX);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CTX, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) patchLine(out, '=', pool[aIds[at]]);
      for (let i = 0; i < c.dels; i++) patchLine(out, '-', pool[aIds[c.o + i]]);
      for (let i = 0; i < c.ins; i++) patchLine(out, '+', pool[bIds[c.p + i]]);
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) patchLine(out, '=', pool[aIds[at]]);
  }
  return out.join('');
}
