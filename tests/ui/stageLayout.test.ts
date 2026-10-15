import { describe, expect, it } from 'vitest';
import { cellAt, cellRect, computeLayout, type StageBox } from '../../src/ui/stage/layout';
import { INITIAL_VIEW } from '../../src/state/store';
import { warp } from '../../src/engine/effects';

/** The cursor probe and its overlays under the CRT curvature (display effects, ALGORITHM §10). */
describe('stage layout with curvature', () => {
  const box: StageBox = { width: 1104, height: 780, area: { x: 28, y: 24, width: 1048, height: 700 }, dpr: 2, pad: 32 };
  const grid = { cols: 160, rows: 45 };
  const geometry = { cellW: 8, cellH: 16, fontSize: 13.3, baseline: 12, fontFamily: '"Geist Mono"', advanceEm: 0.6 };
  const curve = { k: 0.12, corner: 25 };
  const flat = computeLayout(box, grid, geometry, INITIAL_VIEW);
  const bent = computeLayout(box, grid, geometry, INITIAL_VIEW, false, curve);

  it('picks the cell the display pass shows under the pointer', () => {
    // Near a corner the screen shows a cell nearer the edge than the flat grid has there.
    const x = bent.x + 40 * bent.zoom;
    const y = bent.y + 30 * bent.zoom;
    const [qx, qy] = warp(40, 30, { width: 1280, height: 720 }, curve.k);
    expect(cellAt(bent, x, y)).toEqual({ col: Math.floor(qx / 8), row: Math.floor(qy / 16) });
    expect(cellAt(flat, x, y)).toEqual({ col: 5, row: 1 });
    // The centre is where it was.
    expect(cellAt(bent, bent.x + 640 * bent.zoom + 0.1, bent.y + 360 * bent.zoom + 0.1)).toEqual({ col: 80, row: 22 });
    // Outside the rounded screen (the frame's corner) there is no cell.
    expect(cellAt(bent, bent.x + 1, bent.y + 1)).toBeNull();
    expect(cellAt(flat, flat.x + 1, flat.y + 1)).toEqual({ col: 0, row: 0 });
  });

  it('outlines a cell where it is drawn, around the pointer that found it', () => {
    for (const [fx, fy] of [[60, 50], [1000, 600], [640, 20], [300, 700]]) {
      const x = bent.x + fx * bent.zoom;
      const y = bent.y + fy * bent.zoom;
      const cell = cellAt(bent, x, y)!;
      const r = cellRect(bent, cell.col, cell.row);
      expect(x).toBeGreaterThanOrEqual(r.x - 0.5);
      expect(x).toBeLessThanOrEqual(r.x + r.width + 0.5);
      expect(y).toBeGreaterThanOrEqual(r.y - 0.5);
      expect(y).toBeLessThanOrEqual(r.y + r.height + 0.5);
    }
    expect(cellRect(flat, 3, 4)).toEqual({ x: flat.x + 3 * flat.cellW, y: flat.y + 4 * flat.cellH, width: flat.cellW, height: flat.cellH });
  });

  it('leaves the source flat: in the Source view, and left of a split', () => {
    expect(computeLayout(box, grid, geometry, { ...INITIAL_VIEW, mode: 'source' }, false, curve).curve).toBeNull();
    const split = computeLayout(box, grid, geometry, { ...INITIAL_VIEW, mode: 'split', split: 0.5 }, false, curve);
    const left = { x: split.x + 30 * split.zoom, y: split.y + 25 * split.zoom };
    expect(cellAt(split, left.x, left.y)).toEqual(cellAt(flat, left.x, left.y));
    const right = { x: split.x + 1250 * split.zoom, y: split.y + 25 * split.zoom };
    expect(cellAt(split, right.x, right.y)).toEqual(cellAt(bent, right.x, right.y));
  });
});
