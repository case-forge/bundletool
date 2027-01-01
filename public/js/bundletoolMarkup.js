/**
 * BundleTool
 * Copyright (c) 2026 CaseForge
 *
 * bundletoolMarkup.js
 * Pen and highlighter marks on a PDF's pages. A mark is drawn on top of the page as a line, so the page's own text stays
 * sharp and searchable. The highlighter multiplies its colour with what is under it, as ink does, so black text stays black.
 */
import { pdflib } from './bundletoolPdfLib.js';
import { loadPdf } from './bundletoolPdfLoad.js';

/** Colours as red, green and blue from 0 to 1, and how thick each line is as a share of the page's width. */
export const TOOLS = {
  highlighter: { colour: [1, 0.875, 0.125], width: 0.022 },
  pen: { colour: [0.906, 0, 0.043], width: 0.004 },
};

/** @typedef {{tool: 'pen'|'highlighter', points: [number, number][]}} Mark */

/**
 * A highlighter line drawn nearly level is made level: nobody drags a mouse straight along a line of text. A line that
 * wanders by more than its own thickness is kept as it was drawn.
 *
 * @param {[number, number][]} points - in any unit
 * @param {number} thickness - in the same unit
 */
export function levelled(points, thickness) {
  const ys = points.map(([, y]) => y), xs = points.map(([x]) => x);
  const [low, high] = [Math.min(...ys), Math.max(...ys)], [left, right] = [Math.min(...xs), Math.max(...xs)];
  if (high - low > thickness || right - left < 2 * (high - low)) return points;
  const y = (low + high) / 2;
  return [[left, y], [right, y]];
}

/**
 * @param {Uint8Array} bytes
 * @param {Map<number, Array<Mark & {width: number}>>} marks - by page number from 1; points and width in the page's own PDF units
 * @returns {Promise<Uint8Array>}
 */
export async function drawMarks(bytes, marks) {
  const { doc } = await loadPdf(bytes);
  const { pushGraphicsState, popGraphicsState, setGraphicsState, setStrokingRgbColor, setLineWidth, setLineCap, setLineJoin, setDashPattern, moveTo, lineTo, stroke, LineCapStyle, LineJoinStyle } = pdflib;
  let multiply = null;
  for (const [pageNum, list] of marks) {
    if (!list.length) continue;
    const page = doc.getPage(pageNum - 1);
    let ink = null;
    for (const { tool, points, width } of list) {
      const [first, ...rest] = points;
      const operators = [pushGraphicsState()];
      if (tool === 'highlighter') {
        multiply ??= doc.context.register(doc.context.obj({ Type: 'ExtGState', BM: 'Multiply' }));
        ink ??= page.node.newExtGState('Mark', multiply);
        operators.push(setGraphicsState(ink));
      }
      operators.push(
        setStrokingRgbColor(...TOOLS[tool].colour), setLineWidth(width), setLineCap(LineCapStyle.Round), setLineJoin(LineJoinStyle.Round), setDashPattern([], 0),
        moveTo(...first),
        // A single press is a dot: a line of no length with round ends.
        ...(rest.length ? rest : [first]).map(([x, y]) => lineTo(x, y)),
        stroke(), popGraphicsState(),
      );
      page.pushOperators(...operators);
    }
  }
  return doc.save();
}
