// SPDX-License-Identifier: CC0-1.0
// From ScanText (https://scantext.crispsuite.com), browser-local OCR and PDF-to-Markdown by CrispSuite.
/**
 * ScanText structure reconstruction engine (pure TypeScript, no DOM, no dependencies).
 *
 * Input: positioned text from either a native PDF (pdf.js text items) or OCR (word bounding boxes), normalised to
 * top-left page coordinates with y growing downward. Output: headings (H1-H3), bullet/numbered lists, paragraphs and
 * column-aligned tables, rendered as LLM-ready Markdown, RFC 4180 CSV, structured JSON or plain text.
 *
 * Pipeline: items -> lines (vertical-centre clustering) -> segments (large horizontal gaps) -> table runs (consecutive
 * multi-segment lines, columns from merged x-intervals) -> lists (bullet / number markers + indented continuations)
 * -> headings (font size vs the document body size, ranked into H1-H3; short ALL-CAPS lines -> H3) -> paragraphs
 * (line-pitch gaps, de-hyphenation).
 */

export type Source = 'pdf' | 'ocr';

/** One positioned run of text. x/y = top-left corner, w/h = box size, all in page units (PDF points or image pixels). */
export interface TextItem {
  str: string;
  x: number;
  y: number;
  w: number;
  h: number;
  bold?: boolean;
}

export interface PageInput {
  width: number;
  height: number;
  items: TextItem[];
  source: Source;
}

export interface Segment {
  text: string;
  x0: number;
  x1: number;
}

export interface Line {
  items: TextItem[];
  text: string;
  x0: number;
  x1: number;
  top: number;
  bottom: number;
  /** Representative text size (PDF font size; OCR tallest word box). */
  size: number;
  bold: boolean;
  segments: Segment[];
}

export type Block =
  | { type: 'heading'; level: 1 | 2 | 3; text: string }
  | { type: 'paragraph'; text: string }
  | { type: 'list'; ordered: boolean; start: number; items: string[] }
  | { type: 'table'; table: number; rows: string[][] };

export interface ReconstructedPage {
  page: number;
  width: number;
  height: number;
  source: Source;
  blocks: Block[];
}

export interface ExtractedTable {
  id: number;
  page: number;
  rows: string[][];
}

export interface Reconstruction {
  pages: ReconstructedPage[];
  tables: ExtractedTable[];
  bodySize: number;
}

export interface ReconstructOptions {
  /** Horizontal gap (in multiples of the text size) that splits a line into separate cells. Default 1.5. */
  columnGap?: number;
  /** Minimum size ratio over the body size for a line to be a heading. Default 1.15 (PDF) / 1.3 (OCR). */
  headingRatio?: number;
}

// ---------------------------------------------------------------------------------------------------------------
// Small helpers

export function median(xs: number[]): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

const BULLET_RE = /^\s*([•●▪◦‣∙·○■□➢►▶✓✔*+\-–—])\s+(.*)$/;
const NUMBERED_RE = /^\s*(\d{1,3}|[a-zA-Z])([.)])\s+(.*)$/;

export interface ListMarker {
  ordered: boolean;
  number: number;
  text: string;
}

/** Detects a list marker at the start of a line ("• item", "- item", "3. item", "b) item"). */
export function parseListMarker(text: string): ListMarker | null {
  const b = BULLET_RE.exec(text);
  if (b && b[2].trim()) return { ordered: false, number: 0, text: b[2].trim() };
  const n = NUMBERED_RE.exec(text);
  if (n && n[3].trim()) {
    const raw = n[1];
    // A single letter only counts as a marker when followed by ")" or when lowercase with "." (avoid "A. Smith").
    if (/^[a-zA-Z]$/.test(raw)) {
      if (n[2] !== ')' && !/^[a-z]$/.test(raw)) return null;
      return { ordered: true, number: raw.toLowerCase().charCodeAt(0) - 96, text: n[3].trim() };
    }
    // "2024. Revenue" style years are not list numbers.
    if (raw.length > 2) return null;
    return { ordered: true, number: Number(raw), text: n[3].trim() };
  }
  return null;
}

const NUMERIC_CELL_RE = /^[(+\-−]?\s?(?:[A-Z]{0,3}\$|[€£¥])?\s?\d[\d,\s]*(?:\.\d+)?\s?%?\)?$/;

export function isNumericCell(s: string): boolean {
  const t = s.trim();
  return t.length > 0 && t.length < 24 && NUMERIC_CELL_RE.test(t);
}

/** Letters-only ALL CAPS check used for short section labels. */
export function isAllCapsLabel(text: string): boolean {
  const t = text.trim();
  if (t.length < 4 || t.length > 60 || /[.,;]$/.test(t)) return false;
  const letters = t.replace(/[^A-Za-z]/g, '');
  if (letters.length < 4 || letters.length / t.replace(/\s/g, '').length < 0.7) return false;
  if (t.split(/\s+/).length > 8) return false;
  return letters === letters.toUpperCase();
}

// ---------------------------------------------------------------------------------------------------------------
// Items -> lines -> segments

/** Drops empty items and splits items whose text contains wide space runs ("Plan    Seats") into separate cells. */
export function normalizeItems(items: TextItem[]): TextItem[] {
  const out: TextItem[] = [];
  for (const it of items) {
    if (!it || typeof it.str !== 'string' || !it.str.trim()) continue;
    if (!Number.isFinite(it.x) || !Number.isFinite(it.y)) continue;
    const h = it.h > 0 ? it.h : 10;
    const w = it.w > 0 ? it.w : it.str.length * h * 0.5;
    if (/\S\s{3,}\S/.test(it.str)) {
      const cw = w / it.str.length;
      const re = /\S+(?:\s{1,2}\S+)*/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(it.str))) out.push({ ...it, str: m[0], x: it.x + m.index * cw, w: m[0].length * cw, h });
    } else {
      out.push({ ...it, str: it.str.replace(/\s+/g, ' '), w, h });
    }
  }
  return out;
}

function joinItems(items: TextItem[], source: Source): string {
  let text = '';
  let prev: TextItem | null = null;
  for (const it of items) {
    const s = it.str;
    if (!prev) text = s;
    else {
      const gap = it.x - (prev.x + prev.w);
      const ref = Math.min(prev.h, it.h);
      const needSpace = source === 'ocr' || gap > ref * 0.18;
      if (text.endsWith(' ') || s.startsWith(' ') || !needSpace) text += s;
      else text += ' ' + s;
    }
    prev = it;
  }
  return text.replace(/\s+/g, ' ').trim();
}

/** Clusters items into lines by vertical centre, then splits each line into cells at gaps wider than `columnGap` x size. */
export function groupLines(rawItems: TextItem[], source: Source, columnGap = 1.5): Line[] {
  const items = normalizeItems(rawItems).sort((a, b) => a.y + a.h / 2 - (b.y + b.h / 2) || a.x - b.x);
  const groups: { items: TextItem[]; cy: number; h: number }[] = [];
  for (const it of items) {
    const cy = it.y + it.h / 2;
    let target: (typeof groups)[number] | null = null;
    for (let i = groups.length - 1; i >= Math.max(0, groups.length - 3); i--) {
      const g = groups[i];
      if (Math.abs(g.cy - cy) <= Math.min(g.h, it.h) * 0.5) {
        target = g;
        break;
      }
    }
    if (target) {
      const n = target.items.length;
      target.items.push(it);
      target.cy = (target.cy * n + cy) / (n + 1);
      target.h = Math.max(target.h, it.h);
    } else groups.push({ items: [it], cy, h: it.h });
  }
  const lines = groups.map((g) => {
    const its = g.items.sort((a, b) => a.x - b.x);
    const heights = its.map((i) => i.h);
    const size = source === 'ocr' ? Math.max(...heights) : median(heights);
    const segments: Segment[] = [];
    let cur: TextItem[] = [];
    for (const it of its) {
      const prev = cur[cur.length - 1];
      if (prev && it.x - (prev.x + prev.w) > Math.max(size * columnGap, 1)) {
        segments.push({ text: joinItems(cur, source), x0: cur[0].x, x1: Math.max(...cur.map((c) => c.x + c.w)) });
        cur = [];
      }
      cur.push(it);
    }
    if (cur.length) segments.push({ text: joinItems(cur, source), x0: cur[0].x, x1: Math.max(...cur.map((c) => c.x + c.w)) });
    const line: Line = {
      items: its,
      text: segments.map((s) => s.text).join(' '),
      x0: Math.min(...its.map((i) => i.x)),
      x1: Math.max(...its.map((i) => i.x + i.w)),
      top: Math.min(...its.map((i) => i.y)),
      bottom: Math.max(...its.map((i) => i.y + i.h)),
      size,
      bold: its.every((i) => i.bold),
      segments,
    };
    return line;
  });
  return lines.filter((l) => l.text).sort((a, b) => a.top - b.top || a.x0 - b.x0);
}

// ---------------------------------------------------------------------------------------------------------------
// Tables

/** Merges overlapping [x0, x1] intervals (with tolerance) into column bands, left to right. */
export function mergeIntervals(segs: { x0: number; x1: number }[], tol = 0): { x0: number; x1: number }[] {
  const s = [...segs].sort((a, b) => a.x0 - b.x0);
  const out: { x0: number; x1: number }[] = [];
  for (const g of s) {
    const last = out[out.length - 1];
    if (last && g.x0 <= last.x1 + tol) last.x1 = Math.max(last.x1, g.x1);
    else out.push({ x0: g.x0, x1: g.x1 });
  }
  return out;
}

/**
 * Builds a table grid from lines that each have 2+ cells. Column bands come from the rows with the most cells (so a
 * wide "Total" label can't collapse two columns); every cell then goes to the band it overlaps most (or the nearest).
 */
export function buildTable(lines: Line[]): string[][] | null {
  if (lines.length < 2) return null;
  const tol = median(lines.map((l) => l.size)) * 0.3;
  const maxSegs = Math.max(...lines.map((l) => l.segments.length));
  let cols = mergeIntervals(lines.filter((l) => l.segments.length === maxSegs).flatMap((l) => l.segments), tol);
  if (cols.length < 2) cols = mergeIntervals(lines.flatMap((l) => l.segments), tol);
  if (cols.length < 2) return null;
  const rows = lines.map((l) => {
    const cells = new Array<string>(cols.length).fill('');
    for (const s of l.segments) {
      let best = 0;
      let bestScore = -Infinity;
      cols.forEach((c, i) => {
        const overlap = Math.min(c.x1, s.x1) - Math.max(c.x0, s.x0);
        const dist = Math.abs((c.x0 + c.x1) / 2 - (s.x0 + s.x1) / 2);
        const score = overlap > 0 ? overlap : -dist;
        if (score > bestScore) {
          bestScore = score;
          best = i;
        }
      });
      cells[best] = cells[best] ? `${cells[best]} ${s.text}` : s.text;
    }
    return cells;
  });
  // Drop columns that ended up empty in every row.
  const keep = cols.map((_, i) => rows.some((r) => r[i].trim() !== ''));
  const grid = rows.map((r) => r.filter((_, i) => keep[i]));
  return grid[0] && grid[0].length >= 2 ? grid : null;
}

// ---------------------------------------------------------------------------------------------------------------
// Document-level statistics

function bucket(size: number, source: Source): number {
  return source === 'ocr' ? Math.round(size / 2) * 2 : Math.round(size * 2) / 2;
}

/** Body text size: the size bucket carrying the most characters (table cells included). */
export function bodySizeOf(lines: Line[], source: Source): number {
  const weight = new Map<number, number>();
  for (const l of lines) {
    const b = bucket(l.size, source);
    weight.set(b, (weight.get(b) ?? 0) + l.text.length);
  }
  if (!weight.size) return median(lines.map((l) => l.size)) || 10;
  return [...weight.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0][0];
}

// ---------------------------------------------------------------------------------------------------------------
// Page structure

interface DocContext {
  body: number;
  headingSizes: number[];
  ratio: number;
  source: Source;
}

function headingLevel(size: number, ctx: DocContext): 1 | 2 | 3 {
  const b = bucket(size, ctx.source);
  const idx = ctx.headingSizes.findIndex((s) => b >= s);
  return (Math.min(3, (idx < 0 ? ctx.headingSizes.length : idx) + 1) as 1 | 2 | 3);
}

function isHeadingLine(l: Line, ctx: DocContext): boolean {
  if (l.text.length > 120 || l.segments.length > 1) return false;
  if (l.size >= ctx.body * ctx.ratio) return true;
  if (/[.,;]$/.test(l.text)) return false;
  if (l.bold && l.text.length <= 80 && l.text.split(' ').length <= 10) return true;
  return isAllCapsLabel(l.text);
}

function dehyphenJoin(a: string, b: string): string {
  if (/[A-Za-z]-$/.test(a) && /^[a-z]/.test(b)) return a.slice(0, -1) + b;
  return `${a} ${b}`;
}

function structurePage(lines: Line[], ctx: DocContext, nextTable: () => number): { blocks: Block[]; tables: string[][][] } {
  const blocks: Block[] = [];
  const tables: string[][][] = [];
  const gaps: number[] = [];
  for (let i = 1; i < lines.length; i++) {
    const d = lines[i].top - lines[i - 1].top;
    if (d > 0 && d < ctx.body * 3) gaps.push(d);
  }
  const pitch = median(gaps) || ctx.body * 1.4;
  const near = (a: Line, b: Line, f: number) => b.top - a.top <= pitch * f + 0.5;

  let i = 0;
  while (i < lines.length) {
    const l = lines[i];

    // Table run: consecutive lines with 2+ cells.
    if (l.segments.length >= 2) {
      let j = i + 1;
      while (j < lines.length && lines[j].segments.length >= 2 && near(lines[j - 1], lines[j], 2.4)) j++;
      const run = lines.slice(i, j);
      const grid = run.length >= 2 ? buildTable(run) : null;
      if (grid) {
        const cellLens = grid.flat().filter(Boolean).map((c) => c.length);
        if (grid[0].length === 2 && median(cellLens) > 35) {
          // Two text columns (a magazine-style layout), not a table: read the left column, then the right.
          for (let c = 0; c < 2; c++) {
            const text = grid.map((r) => r[c]).filter(Boolean).reduce((acc, t) => (acc ? dehyphenJoin(acc, t) : t), '');
            if (text) blocks.push({ type: 'paragraph', text });
          }
        } else {
          const id = nextTable();
          blocks.push({ type: 'table', table: id, rows: grid });
          tables.push(grid);
        }
        i = j;
        continue;
      }
      // A lone multi-cell line falls through and is treated as text.
    }

    // Lists.
    const marker = parseListMarker(l.text);
    if (marker && !(l.size >= ctx.body * ctx.ratio)) {
      const items: string[] = [marker.text];
      const ordered = marker.ordered;
      const start = marker.number || 1;
      let prev = l;
      let j = i + 1;
      while (j < lines.length) {
        const n = lines[j];
        if (!near(prev, n, 1.6) || n.segments.length > 1) break;
        const m = parseListMarker(n.text);
        if (m && m.ordered === ordered) {
          items.push(m.text);
        } else if (!m && n.x0 > l.x0 + ctx.body * 0.6 && !isHeadingLine(n, ctx)) {
          items[items.length - 1] = dehyphenJoin(items[items.length - 1], n.text);
        } else break;
        prev = n;
        j++;
      }
      blocks.push({ type: 'list', ordered, start, items });
      i = j;
      continue;
    }

    // Headings (consecutive heading lines of the same level merge).
    if (isHeadingLine(l, ctx)) {
      const level = l.size >= ctx.body * ctx.ratio ? headingLevel(l.size, ctx) : 3;
      let text = l.text;
      let j = i + 1;
      while (
        j < lines.length &&
        lines[j].size >= ctx.body * ctx.ratio &&
        Math.abs(lines[j].size - l.size) < 0.5 + l.size * 0.05 &&
        lines[j].top - lines[j - 1].bottom < l.size * 0.6 &&
        text.length + lines[j].text.length < 160
      ) {
        text += ' ' + lines[j].text;
        j++;
      }
      blocks.push({ type: 'heading', level, text });
      i = j;
      continue;
    }

    // Paragraph: following lines within the normal line pitch.
    let text = l.text;
    let j = i + 1;
    while (j < lines.length) {
      const n = lines[j];
      if (!near(lines[j - 1], n, 1.45) || n.segments.length > 1 || parseListMarker(n.text) || isHeadingLine(n, ctx)) break;
      if (Math.abs(n.size - l.size) > Math.max(1, l.size * 0.12)) break;
      text = dehyphenJoin(text, n.text);
      j++;
    }
    blocks.push({ type: 'paragraph', text });
    i = j;
  }
  return { blocks, tables };
}

/** Reconstructs every page into structured blocks. Table ids are numbered across the whole document from 1. */
export function reconstruct(pages: PageInput[], opts: ReconstructOptions = {}): Reconstruction {
  const linesPerPage = pages.map((p) => groupLines(p.items, p.source, opts.columnGap ?? 1.5));
  const source: Source = pages.some((p) => p.source === 'pdf') ? 'pdf' : 'ocr';
  const all = linesPerPage.flat();
  const body = bodySizeOf(all, source);
  const ratio = opts.headingRatio ?? (source === 'ocr' ? 1.3 : 1.15);
  const headingSizes = [
    ...new Set(all.filter((l) => l.segments.length === 1 && l.text.length <= 120 && l.size >= body * ratio).map((l) => bucket(l.size, source))),
  ].sort((a, b) => b - a);
  const ctx: DocContext = { body, headingSizes, ratio, source };
  let tableId = 0;
  const out: Reconstruction = { pages: [], tables: [], bodySize: body };
  pages.forEach((p, idx) => {
    const { blocks } = structurePage(linesPerPage[idx], { ...ctx, source: p.source }, () => ++tableId);
    out.pages.push({ page: idx + 1, width: p.width, height: p.height, source: p.source, blocks });
    for (const b of blocks) if (b.type === 'table') out.tables.push({ id: b.table, page: idx + 1, rows: b.rows });
  });
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Output formats

function mdInline(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

function mdParagraph(s: string): string {
  let t = mdInline(s);
  // Escape characters that would otherwise turn a paragraph into a heading, quote or list.
  t = t.replace(/^(#{1,6}\s|>|[-+*]\s|\d+[.)]\s)/, (m) => '\\' + m);
  return t;
}

function mdCell(s: string): string {
  return mdInline(s).replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
}

/** GitHub-flavoured Markdown table. First row is the header; mostly-numeric columns are right-aligned. */
export function tableToMarkdown(rows: string[][]): string {
  if (!rows.length) return '';
  const width = Math.max(...rows.map((r) => r.length));
  const norm = rows.map((r) => Array.from({ length: width }, (_, i) => r[i] ?? ''));
  const body = norm.slice(1);
  const align = Array.from({ length: width }, (_, c) => {
    const vals = body.map((r) => r[c]).filter((v) => v.trim());
    return vals.length > 0 && vals.filter(isNumericCell).length / vals.length >= 0.6 ? '---:' : '---';
  });
  const line = (r: string[]) => `| ${r.map((c) => mdCell(c) || ' ').join(' | ')} |`;
  return [line(norm[0]), `| ${align.join(' | ')} |`, ...body.map(line)].join('\n');
}

export interface MarkdownOptions {
  /** Insert `<!-- page N -->` markers between pages (default true for multi-page documents). */
  pageMarkers?: boolean;
  /** Optional title prepended as an H1 if the document has no H1 of its own. */
  title?: string;
}

export function blocksToMarkdown(blocks: Block[]): string {
  return blocks
    .map((b) => {
      switch (b.type) {
        case 'heading':
          return `${'#'.repeat(b.level)} ${mdInline(b.text)}`;
        case 'paragraph':
          return mdParagraph(b.text);
        case 'list':
          return b.items.map((it, k) => (b.ordered ? `${b.start + k}. ${mdInline(it)}` : `- ${mdInline(it)}`)).join('\n');
        case 'table':
          return tableToMarkdown(b.rows);
      }
    })
    .filter(Boolean)
    .join('\n\n');
}

export function toMarkdown(rec: Reconstruction, opts: MarkdownOptions = {}): string {
  const markers = opts.pageMarkers ?? rec.pages.length > 1;
  const parts: string[] = [];
  const hasH1 = rec.pages.some((p) => p.blocks.some((b) => b.type === 'heading' && b.level === 1));
  if (opts.title && !hasH1) parts.push(`# ${mdInline(opts.title)}`);
  rec.pages.forEach((p) => {
    const md = blocksToMarkdown(p.blocks);
    if (markers) parts.push(`<!-- page ${p.page} -->`);
    if (md) parts.push(md);
  });
  const out = parts.join('\n\n').trim();
  return out ? out + '\n' : '';
}

/** Neutralises spreadsheet formula injection (=, @, and +/- not followed by a plain number). */
export function safeCsvValue(v: string): string {
  if (/^[=@\t\r]/.test(v)) return `'${v}`;
  if (/^[+\-]/.test(v) && !/^[+\-]\s?[$€£]?\d[\d,]*(\.\d+)?%?$/.test(v)) return `'${v}`;
  return v;
}

/** One RFC 4180 field: quoted when it contains a comma, quote, CR or LF; quotes are doubled. */
export function csvField(v: string, protect = true): string {
  const s = protect ? safeCsvValue(v ?? '') : (v ?? '');
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** RFC 4180 CSV: CRLF line endings, rows padded to the same width, trailing CRLF. */
export function toCsv(rows: string[][], protect = true): string {
  if (!rows.length) return '';
  const width = Math.max(...rows.map((r) => r.length));
  return rows.map((r) => Array.from({ length: width }, (_, i) => csvField(r[i] ?? '', protect)).join(',')).join('\r\n') + '\r\n';
}

/** All tables in one CSV. Several tables are separated by a blank line and a "Table N (page P)" label row. */
export function tablesToCsv(tables: ExtractedTable[], protect = true): string {
  if (!tables.length) return '';
  if (tables.length === 1) return toCsv(tables[0].rows, protect);
  return tables.map((t) => toCsv([[`Table ${t.id} (page ${t.page})`], ...t.rows], protect)).join('\r\n');
}

function padTable(rows: string[][]): string {
  const width = Math.max(...rows.map((r) => r.length));
  const w = Array.from({ length: width }, (_, c) => Math.max(...rows.map((r) => (r[c] ?? '').length)));
  return rows.map((r) => w.map((cw, c) => (isNumericCell(r[c] ?? '') ? (r[c] ?? '').padStart(cw) : (r[c] ?? '').padEnd(cw))).join('  ').trimEnd()).join('\n');
}

export function toPlainText(rec: Reconstruction): string {
  const pages = rec.pages.map((p) =>
    p.blocks
      .map((b) => {
        switch (b.type) {
          case 'heading':
            return b.text;
          case 'paragraph':
            return b.text;
          case 'list':
            return b.items.map((it, k) => (b.ordered ? `${b.start + k}. ${it}` : `• ${it}`)).join('\n');
          case 'table':
            return padTable(b.rows);
        }
      })
      .join('\n\n'),
  );
  const out = pages.filter(Boolean).join('\n\n\f');
  return out ? out + '\n' : '';
}

export interface JsonMeta {
  fileName?: string;
  fileType?: string;
  totalPages?: number;
  processedPages?: number;
  generator?: string;
  generatedAt?: string;
}

export function toJson(rec: Reconstruction, meta: JsonMeta = {}): string {
  const md = toMarkdown(rec);
  const doc = {
    generator: meta.generator ?? 'ScanText by CrispSuite',
    generatedAt: meta.generatedAt ?? new Date().toISOString(),
    source: { fileName: meta.fileName ?? null, fileType: meta.fileType ?? null, totalPages: meta.totalPages ?? rec.pages.length, processedPages: meta.processedPages ?? rec.pages.length },
    stats: { blocks: rec.pages.reduce((n, p) => n + p.blocks.length, 0), tables: rec.tables.length, ...estimateTokens(md) },
    pages: rec.pages.map((p) => ({ page: p.page, width: Math.round(p.width), height: Math.round(p.height), extraction: p.source === 'ocr' ? 'ocr' : 'pdf-text', blocks: p.blocks })),
    tables: rec.tables.map((t) => ({ id: t.id, page: t.page, columns: t.rows[0]?.length ?? 0, header: t.rows[0] ?? [], rows: t.rows.slice(1) })),
  };
  return JSON.stringify(doc, null, 2) + '\n';
}

export interface TokenEstimate {
  chars: number;
  words: number;
  /** ~chars / 4, the usual rule of thumb for English with GPT/Claude-style BPE tokenisers. */
  tokens: number;
}

export function estimateTokens(text: string): TokenEstimate {
  const t = text ?? '';
  const words = (t.match(/\S+/g) ?? []).length;
  return { chars: t.length, words, tokens: Math.ceil(t.length / 4) };
}
