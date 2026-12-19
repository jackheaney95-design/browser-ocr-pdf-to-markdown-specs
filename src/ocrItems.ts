// SPDX-License-Identifier: CC0-1.0
// From ScanText (https://scantext.crispsuite.com), browser-local OCR and PDF-to-Markdown by CrispSuite.
/** Flattens Tesseract's blocks -> paragraphs -> lines -> words into engine TextItems (pure; drops empty and low-confidence words). */
import type { TextItem } from './reconstruct';

export interface OcrWord {
  text: string;
  confidence: number;
  bbox: { x0: number; y0: number; x1: number; y1: number };
}

export const MIN_WORD_CONFIDENCE = 30;

export function ocrWordsToItems(blocks: unknown, minConfidence = MIN_WORD_CONFIDENCE): TextItem[] {
  const items: TextItem[] = [];
  for (const b of (blocks as { paragraphs?: { lines?: { words?: OcrWord[] }[] }[] }[] | null) ?? [])
    for (const p of b?.paragraphs ?? [])
      for (const l of p?.lines ?? [])
        for (const w of l?.words ?? []) {
          const text = (w?.text ?? '').trim();
          if (!text || !w.bbox || !(w.confidence >= minConfidence)) continue;
          items.push({ str: text, x: w.bbox.x0, y: w.bbox.y0, w: w.bbox.x1 - w.bbox.x0, h: w.bbox.y1 - w.bbox.y0 });
        }
  return items;
}
