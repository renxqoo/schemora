// Zero-dependency SourceMap v3 (VLQ) generator for in-file AOT transforms.
// Accurately maps transformed line/column coordinates back to original user source lines.

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function encodeVlq(value: number): string {
  let vlq = value < 0 ? (-value << 1) + 1 : value << 1;
  let out = "";
  do {
    let digit = vlq & 31;
    vlq >>>= 5;
    if (vlq > 0) digit |= 32;
    out += B64[digit]!;
  } while (vlq > 0);
  return out;
}

export interface TextEdit {
  readonly start: number;
  readonly end: number;
  readonly code: string;
}

export interface SourceMapV3 {
  readonly version: 3;
  readonly file: string;
  readonly sources: readonly string[];
  readonly sourcesContent: readonly string[];
  readonly names: readonly string[];
  readonly mappings: string;
}

function buildLineStarts(src: string): number[] {
  const starts = [0];
  for (let i = 0; i < src.length; i++) {
    if (src.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function offsetToLineCol(starts: readonly number[], offset: number): { line: number; col: number } {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid]! <= offset) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo, col: offset - starts[lo]! };
}

function countNewlines(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) n++;
  }
  return n;
}

/**
 * Generates an accurate SourceMap v3 from the original source and an ordered, non-overlapping
 * list of text edits (including the injected AOT preamble and every replaced compile call site).
 */
export function generateSourceMap(
  original: string,
  edits: readonly TextEdit[],
  filePath: string,
): SourceMapV3 {
  const sorted = [...edits].sort((a, b) => a.start - b.start || a.end - b.end);
  const origStarts = buildLineStarts(original);

  // Build segments per generated line: map each unchanged original line start & post-edit resumption point
  const lineSegments: [number, number, number, number][][] = [[]];
  let genLine = 0;
  let genCol = 0;
  let origPos = 0;

  const ensureLine = (l: number): [number, number, number, number][] => {
    while (lineSegments.length <= l) lineSegments.push([]);
    return lineSegments[l]!;
  };

  const advanceUnchanged = (targetOrigPos: number): void => {
    if (targetOrigPos <= origPos) return;
    let cursor = origPos;
    while (cursor < targetOrigPos) {
      const nl = original.indexOf("\n", cursor);
      const { line, col } = offsetToLineCol(origStarts, cursor);
      ensureLine(genLine).push([genCol, 0, line, col]);
      if (nl !== -1 && nl < targetOrigPos) {
        genLine++;
        genCol = 0;
        cursor = nl + 1;
      } else {
        genCol += targetOrigPos - cursor;
        cursor = targetOrigPos;
      }
    }
    origPos = targetOrigPos;
  };

  for (const edit of sorted) {
    advanceUnchanged(edit.start);
    // Map start of replaced call site back to original call site
    const { line: origLine, col: origCol } = offsetToLineCol(origStarts, edit.start);
    if (edit.end > edit.start) {
      ensureLine(genLine).push([genCol, 0, origLine, origCol]);
    }
    const nlCount = countNewlines(edit.code);
    if (nlCount === 0) {
      genCol += edit.code.length;
    } else {
      genLine += nlCount;
      const lastNl = edit.code.lastIndexOf("\n");
      genCol = edit.code.length - lastNl - 1;
    }
    origPos = edit.end;
  }

  advanceUnchanged(original.length);

  // Encode VLQ mappings string
  let prevSrcIdx = 0;
  let prevOrigLine = 0;
  let prevOrigCol = 0;
  const encodedLines: string[] = [];

  for (const segs of lineSegments) {
    let prevGenCol = 0;
    const parts: string[] = [];
    for (const [gCol, sIdx, oLine, oCol] of segs) {
      parts.push(
        encodeVlq(gCol - prevGenCol) +
          encodeVlq(sIdx - prevSrcIdx) +
          encodeVlq(oLine - prevOrigLine) +
          encodeVlq(oCol - prevOrigCol),
      );
      prevGenCol = gCol;
      prevSrcIdx = sIdx;
      prevOrigLine = oLine;
      prevOrigCol = oCol;
    }
    encodedLines.push(parts.join(","));
  }

  return {
    version: 3,
    file: filePath,
    sources: [filePath],
    sourcesContent: [original],
    names: [],
    mappings: encodedLines.join(";"),
  };
}
