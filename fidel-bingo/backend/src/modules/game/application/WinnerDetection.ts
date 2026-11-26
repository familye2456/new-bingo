/**
 * Detects winning patterns on a 5x5 bingo cartela.
 * Numbers stored as flat array (row-major), index = row*5+col.
 *
 * Patterns:
 *   line1          — at least 1 line (row/col/diagonal/corners)
 *   line2          — at least 2 lines
 *   line3          — at least 3 lines
 *   fullhouse      — all 25 cells marked
 *   fourCorners    — four corners (0,4,20,24)
 *   X              — both diagonals
 *   plus           — middle row + middle column
 *   T              — top row + middle column
 *   L              — left column + bottom row
 *   frame          — all 16 outer edge cells
 *   roundFree      — 8 cells surrounding the free center space
 *   centerDiamond  — 4 diagonal neighbors of center (indices 6,8,16,18)
 *   centerCross    — 4 orthogonal neighbors of center (indices 7,11,13,17)
 *   topLeft2x2     — top-left 2×2 block (B+I cols, rows 1+2): indices 0,1,5,6
 *   topRight2x2    — top-right 2×2 block (G+O cols, rows 1+2): indices 3,4,8,9
 *   bottomLeft2x2  — bottom-left 2×2 block (B+I cols, rows 4+5): indices 15,16,20,21
 *   bottomRight2x2 — bottom-right 2×2 block (G+O cols, rows 4+5): indices 18,19,23,24
 */
export class WinnerDetection {

  /** Returns how many distinct lines are complete on this mask.
   *  @param allowedPatterns  When provided, special patterns not in this list are skipped.
   *                          Pass null/undefined to use the default (all special patterns count).
   */
  countLines(mask: boolean[], allowedPatterns?: string[] | null): number {
    const allows = (p: string) => !allowedPatterns || allowedPatterns.includes(p);

    let count = 0;
    // Rows
    for (let r = 0; r < 5; r++) {
      if ([0,1,2,3,4].every(c => mask[r*5+c])) count++;
    }
    // Columns
    for (let c = 0; c < 5; c++) {
      if ([0,1,2,3,4].every(r => mask[r*5+c])) count++;
    }
    // Main diagonals (always count — not configurable)
    if ([0,6,12,18,24].every(i => mask[i])) count++;
    if ([4,8,12,16,20].every(i => mask[i])) count++;
    // Special patterns — configurable per user
    if (allows('fourCorners')    && mask[0] && mask[4] && mask[20] && mask[24]) count++;
    if (allows('roundFree')      && [6,7,8,11,13,16,17,18].every(i => mask[i])) count++;
    if (allows('centerDiamond')  && mask[6] && mask[8] && mask[16] && mask[18]) count++;
    if (allows('centerCross')    && mask[7] && mask[11] && mask[13] && mask[17]) count++;
    if (allows('topLeft2x2')     && mask[0] && mask[1] && mask[5] && mask[6]) count++;
    if (allows('topRight2x2')    && mask[3] && mask[4] && mask[8] && mask[9]) count++;
    if (allows('bottomLeft2x2')  && mask[15] && mask[16] && mask[20] && mask[21]) count++;
    if (allows('bottomRight2x2') && mask[18] && mask[19] && mask[23] && mask[24]) count++;
    return count;
  }

  checkWin(mask: boolean[], pattern: string = 'line1', allowedPatterns?: string[] | null): boolean {
    switch (pattern) {
      case 'line1':      return this.countLines(mask, allowedPatterns) >= 1;
      case 'line2':      return this.countLines(mask, allowedPatterns) >= 2;
      case 'line3':      return this.countLines(mask, allowedPatterns) >= 3;
      case 'fullhouse':
      case 'blackout':   return mask.every(Boolean);
      case 'fourCorners': return mask[0] && mask[4] && mask[20] && mask[24];
      // X — both diagonals
      case 'X':          return [0,6,12,18,24].every(i => mask[i]) && [4,8,12,16,20].every(i => mask[i]);
      // Plus — middle row (row 2) + middle column (col 2)
      case 'plus':       return [10,11,12,13,14].every(i => mask[i]) && [2,7,12,17,22].every(i => mask[i]);
      // T — top row + middle column
      case 'T':          return [0,1,2,3,4].every(i => mask[i]) && [2,7,12,17,22].every(i => mask[i]);
      // L — left column + bottom row
      case 'L':          return [0,5,10,15,20].every(i => mask[i]) && [20,21,22,23,24].every(i => mask[i]);
      // Frame — all 16 outer edge cells
      case 'frame':      return [0,1,2,3,4,5,9,10,14,15,19,20,21,22,23,24].every(i => mask[i]);
      // Round Free — 8 cells surrounding the free center (index 12)
      case 'roundFree':  return [6,7,8,11,13,16,17,18].every(i => mask[i]);
      // Center Diamond — 4 diagonal neighbors of center
      case 'centerDiamond': return mask[6] && mask[8] && mask[16] && mask[18];
      // Center Cross — 4 orthogonal neighbors of center
      case 'centerCross': return mask[7] && mask[11] && mask[13] && mask[17];
      // 2×2 corner blocks
      case 'topLeft2x2':     return mask[0] && mask[1] && mask[5] && mask[6];
      case 'topRight2x2':    return mask[3] && mask[4] && mask[8] && mask[9];
      case 'bottomLeft2x2':  return mask[15] && mask[16] && mask[20] && mask[21];
      case 'bottomRight2x2': return mask[18] && mask[19] && mask[23] && mask[24];
      // legacy aliases
      case 'any':        return this.countLines(mask) >= 1;
      case 'row':        return [0,1,2,3,4].some(r => [0,1,2,3,4].every(c => mask[r*5+c]));
      case 'column':     return [0,1,2,3,4].some(c => [0,1,2,3,4].every(r => mask[r*5+c]));
      case 'diagonal':   return [0,6,12,18,24].every(i => mask[i]) || [4,8,12,16,20].every(i => mask[i]);
      default:           return this.countLines(mask) >= 1;
    }
  }

  /** Returns a human-readable label for the best completed pattern */
  getWinPattern(mask: boolean[]): string | null {
    if (mask.every(Boolean)) return 'fullhouse';
    if (this.checkWin(mask, 'frame')) return 'frame';
    if (this.checkWin(mask, 'X')) return 'X';
    if (this.checkWin(mask, 'plus')) return 'plus';
    if (this.checkWin(mask, 'T')) return 'T';
    if (this.checkWin(mask, 'L')) return 'L';
    if (this.checkWin(mask, 'roundFree')) return 'roundFree';
    if (this.checkWin(mask, 'centerDiamond')) return 'centerDiamond';
    if (this.checkWin(mask, 'centerCross')) return 'centerCross';
    if (this.checkWin(mask, 'fourCorners')) return 'fourCorners';
    if (this.checkWin(mask, 'topLeft2x2')) return 'topLeft2x2';
    if (this.checkWin(mask, 'topRight2x2')) return 'topRight2x2';
    if (this.checkWin(mask, 'bottomLeft2x2')) return 'bottomLeft2x2';
    if (this.checkWin(mask, 'bottomRight2x2')) return 'bottomRight2x2';
    const lines = this.countLines(mask);
    if (lines === 0) return null;
    if (lines >= 3) return 'line3';
    if (lines >= 2) return 'line2';
    return 'line1';
  }
}
