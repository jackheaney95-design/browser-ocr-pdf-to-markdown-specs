# Browser OCR & PDF-to-Markdown reconstruction (CC0)

Small, dependency-free TypeScript modules from [ScanText](https://scantext.crispsuite.com), CrispSuite's browser-local OCR and PDF-to-Markdown tool. They rebuild document structure (headings, lists, paragraphs and column-aligned tables) from **positioned text**: pdf.js text items from native PDFs, or Tesseract word bounding boxes from scans and photos. The output is LLM-ready Markdown, RFC 4180 CSV, structured JSON or plain text. They're published under CC0 so anyone can read, reuse or improve them. No network calls, no LLMs, no DOM.

**Try it live:** https://scantext.crispsuite.com. Drop in a PDF, scan or photo, or run one of the two built-in samples (a 2-page pricing report PDF and a scanned receipt). OCR runs in your browser and files are never uploaded.

## Files

| File | What it does |
| --- | --- |
| `src/reconstruct.ts` | The structure engine. Clusters items into lines by vertical centre, splits lines into cells at wide gaps, detects table runs and derives column bands from the fullest rows (so a short "Total" row still lands in the right column), finds bullet / numbered lists with wrapped continuations, ranks larger text into H1-H3 (short ALL-CAPS or bold lines become H3), joins paragraphs by line pitch and repairs hyphenation. Renders GFM Markdown (numeric columns right-aligned, pipes escaped, page markers), RFC 4180 CSV (CRLF, quoting, formula-injection guard), JSON, aligned plain text and a token estimate. |
| `src/preprocess.ts` | Image preprocessing on raw RGBA / grayscale buffers: BT.601 grayscale, dark-background inversion, percentile contrast stretch, Otsu and adaptive (Bradley-Roth, integral image) binarisation, projection-profile skew estimate and bilinear rotation for deskew, and an OCR scale helper. |
| `src/ocrItems.ts` | Flattens Tesseract.js `blocks -> paragraphs -> lines -> words` output into engine items, dropping empty and low-confidence words. |
| `test/` | `bun test` suites (48 tests): clustering, headings, lists, paragraphs, table alignment, OCR receipt reconstruction, Markdown / CSV / JSON / text output, token estimate and preprocessing (Otsu, adaptive threshold under a lighting gradient, skew detection and correction). |

## Usage

```ts
import { reconstruct, tablesToCsv, toMarkdown, toJson, estimateTokens, type PageInput } from './src/reconstruct';

// Items use top-left coordinates with y growing downward (PDF points or image pixels).
const page: PageInput = {
  width: 595,
  height: 842,
  source: 'pdf', // or 'ocr' for Tesseract word boxes
  items: [
    { str: 'Plan pricing', x: 56, y: 40, w: 90, h: 15 },
    { str: 'Plan', x: 56, y: 80, w: 22, h: 10.5 },   { str: 'Monthly', x: 300, y: 80, w: 40, h: 10.5 },
    { str: 'Starter', x: 56, y: 98, w: 36, h: 10.5 }, { str: '$12.00', x: 300, y: 98, w: 32, h: 10.5 },
    { str: 'Team', x: 56, y: 116, w: 26, h: 10.5 },    { str: '$49.00', x: 300, y: 116, w: 32, h: 10.5 },
  ],
};

const rec = reconstruct([page]);
toMarkdown(rec);
// # Plan pricing
//
// | Plan | Monthly |
// | --- | ---: |
// | Starter | $12.00 |
// | Team | $49.00 |
tablesToCsv(rec.tables);           // 'Plan,Monthly\r\nStarter,$12.00\r\nTeam,$49.00\r\n'
toJson(rec, { fileName: 'pricing.pdf' });
estimateTokens(toMarkdown(rec));   // { chars, words, tokens: ceil(chars / 4) }
```

### From pdf.js

```ts
const tc = await page.getTextContent();
const vp = page.getViewport({ scale: 1 });
const items = tc.items.filter((i) => 'str' in i && i.str.trim()).map((i) => {
  const size = Math.hypot(i.transform[2], i.transform[3]);
  return { str: i.str, x: i.transform[4], y: vp.height - i.transform[5] - size * 0.8, w: i.width, h: size };
});
```

### From Tesseract.js

```ts
import { ocrWordsToItems } from './src/ocrItems';
const { data } = await worker.recognize(canvas, {}, { blocks: true });
const page = { width: canvas.width, height: canvas.height, source: 'ocr', items: ocrWordsToItems(data.blocks) };
```

## Limits

These are heuristics for printed documents. Merged cells, rotated text, borderless tables with ragged alignment, multi-column magazine layouts with more than two columns, handwriting and maths are out of scope or need cleanup. OCR and reconstruction can be wrong, so check important figures against the original document.

## Run the tests

```sh
bun test
```

## Licence

CC0 1.0 Universal (public domain dedication). See `LICENSE`. Attribution is appreciated but not required.

ScanText and CrispSuite are operated by Jack Heaney Media (Australia). This repository is independent of, and not affiliated with, pdf.js (Mozilla) or Tesseract / Tesseract.js.
