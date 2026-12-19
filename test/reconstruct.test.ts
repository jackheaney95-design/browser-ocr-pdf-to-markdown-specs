// SPDX-License-Identifier: CC0-1.0
import { describe, expect, test } from 'bun:test';
import {
  blocksToMarkdown,
  bodySizeOf,
  buildTable,
  csvField,
  estimateTokens,
  groupLines,
  isAllCapsLabel,
  isNumericCell,
  median,
  mergeIntervals,
  normalizeItems,
  parseListMarker,
  reconstruct,
  safeCsvValue,
  tableToMarkdown,
  tablesToCsv,
  toCsv,
  toJson,
  toMarkdown,
  toPlainText,
  type Block,
} from '../src/reconstruct';
import { ocrWordsToItems } from '../src/ocrItems';
import type { PageInput, TextItem } from '../src/reconstruct';

/** A PDF-style text run: approx Helvetica width (0.5 em per char). */
function t(str: string, x: number, y: number, size = 11, extra: Partial<TextItem> = {}): TextItem {
  return { str, x, y, w: str.length * size * 0.5, h: size, ...extra };
}

/** OCR-style word boxes for a sentence starting at x (pixel units, ~0.55 em per char, 0.3 em word gap). */
function words(text: string, x: number, y: number, h = 30, jitter = 0): TextItem[] {
  const out: TextItem[] = [];
  let cx = x;
  text.split(' ').forEach((w, i) => {
    const width = w.length * h * 0.55;
    out.push({ str: w, x: cx, y: y + (i % 2 ? jitter : -jitter), w: width, h });
    cx += width + h * 0.3;
  });
  return out;
}

/** Right-aligned OCR word(s) ending at x1. */
function wordsRight(text: string, x1: number, y: number, h = 30): TextItem[] {
  const width = text.length * h * 0.55 + (text.split(' ').length - 1) * h * 0.3;
  return words(text, x1 - width, y, h);
}

const pdfPage = (items: TextItem[], width = 595, height = 842): PageInput => ({ width, height, items, source: 'pdf' });
const ocrPage = (items: TextItem[], width = 1240, height = 1754): PageInput => ({ width, height, items, source: 'ocr' });

const kinds = (blocks: Block[]) => blocks.map((b) => (b.type === 'heading' ? `h${b.level}` : b.type));

describe('helpers', () => {
  test('median', () => {
    expect(median([])).toBe(0);
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 2, 3])).toBe(2.5);
  });

  test('list markers: bullets, numbers, letters; rejects years and initials', () => {
    expect(parseListMarker('• Annual plans grew')).toEqual({ ordered: false, number: 0, text: 'Annual plans grew' });
    expect(parseListMarker('- dash item')?.ordered).toBe(false);
    expect(parseListMarker('– en dash item')?.text).toBe('en dash item');
    expect(parseListMarker('3. Third step')).toEqual({ ordered: true, number: 3, text: 'Third step' });
    expect(parseListMarker('12) Twelfth')).toEqual({ ordered: true, number: 12, text: 'Twelfth' });
    expect(parseListMarker('b) second')).toEqual({ ordered: true, number: 2, text: 'second' });
    expect(parseListMarker('A. Smith wrote this')).toBeNull();
    expect(parseListMarker('2024. Revenue rose')).toBeNull();
    expect(parseListMarker('Plain sentence.')).toBeNull();
    expect(parseListMarker('• ')).toBeNull();
  });

  test('numeric cells', () => {
    for (const v of ['412', '$2,029.80', 'A$29.00', '-12.50', '(1,200)', '15%', '€ 9.99', '1 200']) expect(isNumericCell(v)).toBe(true);
    for (const v of ['Team', '10 GB', '', 'Q1', '1 TB storage']) expect(isNumericCell(v)).toBe(false);
  });

  test('ALL CAPS labels', () => {
    expect(isAllCapsLabel('TAX INVOICE')).toBe(true);
    expect(isAllCapsLabel('HARBOURSIDE STATIONERY')).toBe(true);
    expect(isAllCapsLabel('Tax Invoice')).toBe(false);
    expect(isAllCapsLabel('ABN 12 345')).toBe(false);
    expect(isAllCapsLabel('THIS IS A VERY LONG SHOUTY SENTENCE WITH TOO MANY WORDS IN IT')).toBe(false);
    expect(isAllCapsLabel('NOTE.')).toBe(false);
  });

  test('normalizeItems drops blanks, fills sizes and splits wide space runs into cells', () => {
    const out = normalizeItems([
      { str: '   ', x: 0, y: 0, w: 5, h: 10 },
      { str: 'Plan    Seats   Price', x: 100, y: 0, w: 210, h: 10 },
      { str: 'two  spaces ok', x: 0, y: 20, w: 140, h: 10 },
      { str: 'nan', x: NaN, y: 0, w: 1, h: 1 },
    ]);
    expect(out.map((o) => o.str)).toEqual(['Plan', 'Seats', 'Price', 'two spaces ok']);
    expect(out[1].x).toBeCloseTo(100 + 8 * 10, 5);
    expect(out[2].x).toBeGreaterThan(out[1].x);
  });

  test('mergeIntervals merges overlaps with tolerance', () => {
    expect(mergeIntervals([{ x0: 50, x1: 60 }, { x0: 0, x1: 10 }, { x0: 8, x1: 20 }])).toEqual([
      { x0: 0, x1: 20 },
      { x0: 50, x1: 60 },
    ]);
    expect(mergeIntervals([{ x0: 0, x1: 10 }, { x0: 12, x1: 20 }], 3)).toEqual([{ x0: 0, x1: 20 }]);
  });
});

describe('PDF coordinate clustering', () => {
  test('items on the same baseline (small y jitter, any order) become one left-to-right line', () => {
    const lines = groupLines([t('world', 90, 101), t('Hello', 56, 100), t('Next line', 56, 118)], 'pdf');
    expect(lines.map((l) => l.text)).toEqual(['Hello world', 'Next line']);
    expect(lines[0].segments).toHaveLength(1);
  });

  test('adjacent runs without a gap are concatenated (no stray spaces inside words)', () => {
    const lines = groupLines([t('Recon', 56, 100), { str: 'struct', x: 56 + 27.5, y: 100, w: 33, h: 11 }], 'pdf');
    expect(lines[0].text).toBe('Reconstruct');
  });

  test('wide horizontal gaps split a line into cells', () => {
    const lines = groupLines([t('Plan', 56, 100), t('Seats', 210, 100), t('Price', 300, 100)], 'pdf');
    expect(lines[0].segments.map((s) => s.text)).toEqual(['Plan', 'Seats', 'Price']);
  });

  test('body size is the size carrying the most text', () => {
    const lines = groupLines([t('Title', 56, 40, 22), t('Body text that is long enough to dominate', 56, 80), t('More body text here', 56, 96)], 'pdf');
    expect(bodySizeOf(lines, 'pdf')).toBe(11);
  });

  test('headings ranked by size into H1-H3; ALL CAPS short line -> H3', () => {
    const rec = reconstruct([
      pdfPage([
        t('Annual Report', 56, 40, 24),
        t('Overview', 56, 90, 16),
        t('Some body text for the overview section that runs on.', 56, 115),
        t('Details', 56, 150, 13),
        t('More body text in the details section of the report.', 56, 172),
        t('KEY RISKS', 56, 205),
        t('Risk text paragraph sits here with ordinary words.', 56, 222),
      ]),
    ]);
    const b = rec.pages[0].blocks;
    expect(kinds(b)).toEqual(['h1', 'h2', 'paragraph', 'h3', 'paragraph', 'h3', 'paragraph']);
    expect(b[0]).toEqual({ type: 'heading', level: 1, text: 'Annual Report' });
    expect(b[1]).toEqual({ type: 'heading', level: 2, text: 'Overview' });
    expect(b.find((x) => x.type === 'heading' && x.text === 'Details')).toEqual({ type: 'heading', level: 3, text: 'Details' });
    expect(b.find((x) => x.type === 'heading' && x.text === 'KEY RISKS')).toEqual({ type: 'heading', level: 3, text: 'KEY RISKS' });
  });

  test('bold body-size short line becomes a heading', () => {
    const rec = reconstruct([pdfPage([t('Summary', 56, 40, 11, { bold: true }), t('A normal sentence follows the bold label here.', 56, 58)])]);
    expect(rec.pages[0].blocks[0]).toEqual({ type: 'heading', level: 3, text: 'Summary' });
  });

  test('a heading wrapped over two lines is merged', () => {
    const rec = reconstruct([
      pdfPage([
        t('A very long report title that', 56, 40, 20),
        t('wraps onto a second line', 56, 64, 20),
        t('Body text of an ordinary paragraph, long enough to be the body size.', 56, 110),
        t('It continues on a second line with more ordinary words.', 56, 125),
      ]),
    ]);
    expect(rec.pages[0].blocks[0]).toEqual({ type: 'heading', level: 1, text: 'A very long report title that wraps onto a second line' });
  });

  test('paragraph lines merge, hyphenation is repaired, and a large gap starts a new paragraph', () => {
    const rec = reconstruct([
      pdfPage([
        t('The structure engine recon-', 56, 100),
        t('structs paragraphs from line', 56, 115),
        t('pitch and spacing.', 56, 130),
        t('A second paragraph starts after a gap.', 56, 170),
        t('It continues here.', 56, 185),
      ]),
    ]);
    expect(rec.pages[0].blocks).toEqual([
      { type: 'paragraph', text: 'The structure engine reconstructs paragraphs from line pitch and spacing.' },
      { type: 'paragraph', text: 'A second paragraph starts after a gap. It continues here.' },
    ]);
  });

  test('bullet list with an indented continuation line, then a numbered list', () => {
    const rec = reconstruct([
      pdfPage([
        t('Intro paragraph text that is long enough to be body.', 56, 60),
        t('•  First point', 64, 90),
        t('•  Second point that wraps onto', 64, 106),
        t('the next line', 76, 122),
        t('1.  Step one', 64, 160),
        t('2.  Step two', 64, 176),
      ]),
    ]);
    const lists = rec.pages[0].blocks.filter((b) => b.type === 'list');
    expect(lists).toEqual([
      { type: 'list', ordered: false, start: 1, items: ['First point', 'Second point that wraps onto the next line'] },
      { type: 'list', ordered: true, start: 1, items: ['Step one', 'Step two'] },
    ]);
  });
});

describe('table column alignment', () => {
  const header = [t('Plan', 56, 300, 10.5), t('Seats', 210, 300, 10.5), t('Monthly', 300, 300, 10.5), t('Annual', 400, 300, 10.5)];
  const rows = [
    ['Starter', '1', '$12.00', '$122.40'],
    ['Team', '5', '$49.00', '$499.80'],
    ['Business', '25', '$199.00', '$2,029.80'],
  ].map((r, i) => r.map((c, j) => t(c, [56, 210, 300, 400][j], 318 + i * 18, 10.5)));

  test('aligned rows become a grid with the header first', () => {
    const rec = reconstruct([pdfPage([t('Plan pricing', 56, 260, 15), ...header, ...rows.flat()])]);
    expect(rec.tables).toHaveLength(1);
    expect(rec.tables[0].rows).toEqual([
      ['Plan', 'Seats', 'Monthly', 'Annual'],
      ['Starter', '1', '$12.00', '$122.40'],
      ['Team', '5', '$49.00', '$499.80'],
      ['Business', '25', '$199.00', '$2,029.80'],
    ]);
    expect(kinds(rec.pages[0].blocks)).toEqual(['h1', 'table']);
  });

  test('right-aligned numbers overlap their header band and a short total row lands in the right columns', () => {
    const lines = groupLines(
      [
        t('Item', 56, 100),
        t('Amount', 400, 100),
        t('Qty', 250, 100),
        t('Coffee beans', 56, 118),
        t('2', 262, 118),
        t('$1,240.00', 396, 118),
        t('Tea', 56, 136),
        t('10', 258, 136),
        t('$9.50', 410, 136),
        t('Total', 56, 154),
        t('$1,249.50', 396, 154),
      ],
      'pdf',
    );
    expect(buildTable(lines)).toEqual([
      ['Item', 'Qty', 'Amount'],
      ['Coffee beans', '2', '$1,240.00'],
      ['Tea', '10', '$9.50'],
      ['Total', '', '$1,249.50'],
    ]);
  });

  test('a wide label in a partial row does not collapse columns', () => {
    const lines = groupLines(
      [
        t('A', 56, 100),
        t('B', 200, 100),
        t('C', 300, 100),
        t('a1', 56, 118),
        t('b1', 200, 118),
        t('c1', 300, 118),
        t('Total of everything above here', 56, 136),
        t('99', 300, 136),
      ],
      'pdf',
    );
    const grid = buildTable(lines)!;
    expect(grid[0]).toEqual(['A', 'B', 'C']);
    expect(grid[2][0]).toBe('Total of everything above here');
    expect(grid[2][2]).toBe('99');
    expect(grid.every((r) => r.length === 3)).toBe(true);
  });

  test('a single multi-cell line is not a table', () => {
    const rec = reconstruct([pdfPage([t('Left', 56, 100), t('Right', 400, 100), t('Plain paragraph below it, nothing tabular here.', 56, 140)])]);
    expect(rec.tables).toHaveLength(0);
  });

  test('two long text columns are read as paragraphs (left then right), not a table', () => {
    const left = ['This is a long sentence in the left column of a', 'magazine layout that continues downward and on.'];
    const right = ['The right column carries a different article with', 'its own long sentences that should stay together.'];
    const items = [...left.map((s, i) => t(s, 40, 100 + i * 14, 9)), ...right.map((s, i) => t(s, 320, 100 + i * 14, 9))];
    const rec = reconstruct([pdfPage(items)]);
    expect(rec.tables).toHaveLength(0);
    expect(rec.pages[0].blocks).toEqual([
      { type: 'paragraph', text: left.join(' ') },
      { type: 'paragraph', text: right.join(' ') },
    ]);
  });

  test('tables are numbered across pages', () => {
    const page = () => pdfPage([...header, ...rows.flat()]);
    const rec = reconstruct([page(), page()]);
    expect(rec.tables.map((x) => [x.id, x.page])).toEqual([
      [1, 1],
      [2, 2],
    ]);
  });
});

describe('OCR word boxes -> structure', () => {
  // A synthetic receipt at ~34px text, words as Tesseract would box them, with +-2px baseline jitter.
  function receipt() {
    const items = [
      ...words('HARBOURSIDE STATIONERY', 80, 80, 44, 1),
      ...words('12 Wharf Lane, Brisbane QLD 4000', 80, 154, 26, 1),
      ...words('Receipt 004182, 19/12/2026 10:42', 80, 220, 26, 2),
    ];
    const rowY = [352, 418, 484, 550, 616];
    const data = [
      ['Item', 'Qty', 'Price', 'Amount'],
      ['A4 Copy Paper', '2', '8.50', '17.00'],
      ['Gel Pens Blue', '3', '4.20', '12.60'],
      ['Desk Organiser', '1', '24.95', '24.95'],
      ['Sticky Notes', '4', '2.75', '11.00'],
    ];
    data.forEach((r, i) => {
      items.push(...words(r[0], 80, rowY[i], 28, 2));
      items.push(...wordsRight(r[1], 700, rowY[i] + 1, 28));
      items.push(...wordsRight(r[2], 920, rowY[i] - 1, 28));
      items.push(...wordsRight(r[3], 1160, rowY[i], 28));
    });
    items.push(...words('Subtotal', 80, 748, 28), ...wordsRight('65.55', 1160, 748, 28));
    items.push(...words('Card Payment', 80, 814, 28), ...wordsRight('65.55', 1160, 815, 28));
    items.push(...words('Sample receipt for demonstration only', 80, 880, 26));
    return items;
  }

  test('receipt: title heading, text lines, one expense table including totals', () => {
    const rec = reconstruct([ocrPage(receipt())]);
    const b = rec.pages[0].blocks;
    expect(b[0]).toEqual({ type: 'heading', level: 1, text: 'HARBOURSIDE STATIONERY' });
    expect(rec.tables).toHaveLength(1);
    expect(rec.tables[0].rows).toEqual([
      ['Item', 'Qty', 'Price', 'Amount'],
      ['A4 Copy Paper', '2', '8.50', '17.00'],
      ['Gel Pens Blue', '3', '4.20', '12.60'],
      ['Desk Organiser', '1', '24.95', '24.95'],
      ['Sticky Notes', '4', '2.75', '11.00'],
      ['Subtotal', '', '', '65.55'],
      ['Card Payment', '', '', '65.55'],
    ]);
    const md = toMarkdown(rec);
    expect(md).toContain('# HARBOURSIDE STATIONERY');
    expect(md).toContain('| Item | Qty | Price | Amount |');
    expect(md).toContain('| --- | ---: | ---: | ---: |');
    expect(md).toContain('| Subtotal |   |   | 65.55 |');
    expect(md).toContain('Sample receipt for demonstration only');
    expect(tablesToCsv(rec.tables).split('\r\n')[1]).toBe('A4 Copy Paper,2,8.50,17.00');
  });

  test('OCR words are always space-separated', () => {
    const lines = groupLines(words('tight words here', 0, 0, 30), 'ocr');
    expect(lines[0].text).toBe('tight words here');
  });

  test('ocrWordsToItems flattens Tesseract blocks and drops low-confidence / empty words', () => {
    const blocks = [
      {
        paragraphs: [
          {
            lines: [
              {
                words: [
                  { text: 'Total', confidence: 91, bbox: { x0: 10, y0: 20, x1: 90, y1: 50 } },
                  { text: ' ', confidence: 95, bbox: { x0: 95, y0: 20, x1: 100, y1: 50 } },
                  { text: '~~', confidence: 12, bbox: { x0: 110, y0: 20, x1: 130, y1: 50 } },
                  { text: '65.55', confidence: 88, bbox: { x0: 400, y0: 21, x1: 480, y1: 50 } },
                ],
              },
            ],
          },
        ],
      },
    ];
    expect(ocrWordsToItems(blocks)).toEqual([
      { str: 'Total', x: 10, y: 20, w: 80, h: 30 },
      { str: '65.55', x: 400, y: 21, w: 80, h: 29 },
    ]);
    expect(ocrWordsToItems(null)).toEqual([]);
  });
});

describe('Markdown output', () => {
  test('GFM table: header, numeric right-align, pipes and backslashes escaped, empty cells padded', () => {
    expect(
      tableToMarkdown([
        ['Name', 'Value'],
        ['a|b', '1'],
        ['c\\d', ''],
      ]),
    ).toBe('| Name | Value |\n| --- | ---: |\n| a\\|b | 1 |\n| c\\\\d |   |');
  });

  test('ragged rows are padded to the widest row', () => {
    expect(tableToMarkdown([['A', 'B', 'C'], ['x']])).toBe('| A | B | C |\n| --- | --- | --- |\n| x |   |   |');
  });

  test('blocks render headings, lists (with start number), paragraphs; markdown-like paragraph starts are escaped', () => {
    const md = blocksToMarkdown([
      { type: 'heading', level: 2, text: 'Next  steps' },
      { type: 'list', ordered: true, start: 3, items: ['c', 'd'] },
      { type: 'list', ordered: false, start: 1, items: ['x'] },
      { type: 'paragraph', text: '# not a heading' },
      { type: 'paragraph', text: '- not a list' },
    ]);
    expect(md).toBe('## Next steps\n\n3. c\n4. d\n\n- x\n\n\\# not a heading\n\n\\- not a list');
  });

  test('page markers for multi-page docs; optional title when there is no H1', () => {
    const rec = reconstruct([pdfPage([t('Page one body text here.', 56, 100)]), pdfPage([t('Page two body text here.', 56, 100)])]);
    const md = toMarkdown(rec, { title: 'My File' });
    expect(md).toBe('# My File\n\n<!-- page 1 -->\n\nPage one body text here.\n\n<!-- page 2 -->\n\nPage two body text here.\n');
    expect(toMarkdown(reconstruct([pdfPage([t('Solo page.', 56, 100)])]))).toBe('Solo page.\n');
    expect(toMarkdown(reconstruct([]))).toBe('');
  });
});

describe('CSV (RFC 4180)', () => {
  test('fields with comma, quote, CR or LF are quoted; quotes doubled', () => {
    expect(csvField('plain')).toBe('plain');
    expect(csvField('a,b')).toBe('"a,b"');
    expect(csvField('say "hi"')).toBe('"say ""hi"""');
    expect(csvField('line1\nline2')).toBe('"line1\nline2"');
    expect(csvField('cr\rhere')).toBe('"cr\rhere"');
    expect(csvField('')).toBe('');
  });

  test('CRLF rows, padded width, trailing CRLF', () => {
    expect(toCsv([['A', 'B', 'C'], ['1', '2,5']])).toBe('A,B,C\r\n1,"2,5",\r\n');
    expect(toCsv([])).toBe('');
  });

  test('formula injection neutralised, but plain signed numbers kept', () => {
    expect(safeCsvValue('=SUM(A1:A9)')).toBe("'=SUM(A1:A9)");
    expect(safeCsvValue('@cmd')).toBe("'@cmd");
    expect(safeCsvValue('+61 7 0000')).toBe("'+61 7 0000");
    expect(safeCsvValue('-12.50')).toBe('-12.50');
    expect(safeCsvValue('-$1,200.00')).toBe('-$1,200.00');
    expect(safeCsvValue('+15%')).toBe('+15%');
    expect(csvField('=1+1', false)).toBe('=1+1');
    expect(toCsv([['=HYPERLINK("x")']])).toBe('"\'=HYPERLINK(""x"")"\r\n');
  });

  test('several tables are labelled and separated by a blank line', () => {
    const csv = tablesToCsv([
      { id: 1, page: 1, rows: [['A'], ['1']] },
      { id: 2, page: 2, rows: [['B'], ['2']] },
    ]);
    expect(csv).toBe('Table 1 (page 1)\r\nA\r\n1\r\n\r\nTable 2 (page 2)\r\nB\r\n2\r\n');
    expect(tablesToCsv([])).toBe('');
    expect(tablesToCsv([{ id: 1, page: 1, rows: [['only']] }])).toBe('only\r\n');
  });
});

describe('plain text, JSON and token estimate', () => {
  const rec = reconstruct([
    pdfPage([
      t('Report', 56, 40, 20),
      t('•  one', 64, 80),
      t('Name', 56, 120),
      t('Amount', 300, 120),
      t('Alpha', 56, 138),
      t('1,200.00', 300, 138),
      t('Beta', 56, 156),
      t('5.00', 300, 156),
    ]),
  ]);

  test('plain text aligns table columns (numbers right-aligned)', () => {
    const txt = toPlainText(rec);
    expect(txt).toContain('Report\n\n• one');
    expect(txt).toContain('Name   Amount\nAlpha  1,200.00\nBeta       5.00');
  });

  test('JSON has pages, typed blocks, tables and stats', () => {
    const j = JSON.parse(toJson(rec, { fileName: 'r.pdf', fileType: 'application/pdf', totalPages: 3, processedPages: 1, generatedAt: '2026-12-19T00:00:00.000Z' }));
    expect(j.generator).toBe('ScanText by CrispSuite');
    expect(j.source).toEqual({ fileName: 'r.pdf', fileType: 'application/pdf', totalPages: 3, processedPages: 1 });
    expect(j.pages[0].extraction).toBe('pdf-text');
    expect(j.pages[0].blocks.map((b: Block) => b.type)).toEqual(['heading', 'list', 'table']);
    expect(j.tables[0]).toEqual({ id: 1, page: 1, columns: 2, header: ['Name', 'Amount'], rows: [['Alpha', '1,200.00'], ['Beta', '5.00']] });
    expect(j.stats.tables).toBe(1);
    expect(j.stats.tokens).toBeGreaterThan(0);
  });

  test('token estimate is ceil(chars / 4) with word and char counts', () => {
    expect(estimateTokens('')).toEqual({ chars: 0, words: 0, tokens: 0 });
    expect(estimateTokens('abcd')).toEqual({ chars: 4, words: 1, tokens: 1 });
    expect(estimateTokens('hello world!')).toEqual({ chars: 12, words: 2, tokens: 3 });
    expect(estimateTokens('a'.repeat(4001)).tokens).toBe(1001);
    expect(estimateTokens('  spaced   out \n words ').words).toBe(3);
  });
});
