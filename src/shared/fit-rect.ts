// Geometry that keeps windows and desktop widgets on screen when the desktop changes size
// (a smaller browser window, a layout with a header, the dock taking space). Pure functions,
// unit-tested in fit-rect.test.ts.

export type Rect = { left: number; top: number; width: number; height: number };
export type Size = { width: number; height: number };

const clamp = (n: number, min: number, max: number) => Math.min(Math.max(n, min), Math.max(min, max));
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** A box kept inside an area (both in the same coordinates): shrunk to fit, then moved in. */
export const fitRect = (box: Rect, area: Rect): Rect => {
  const width = Math.min(box.width, area.width);
  const height = Math.min(box.height, area.height);
  return {
    left: clamp(box.left, area.left, area.left + area.width - width),
    top: clamp(box.top, area.top, area.top + area.height - height),
    width,
    height,
  };
};

/** True when two boxes are the same to within a pixel. */
export const sameRect = (a: Rect, b: Rect) =>
  Math.abs(a.left - b.left) < 1 && Math.abs(a.top - b.top) < 1
  && Math.abs(a.width - b.width) < 1 && Math.abs(a.height - b.height) < 1;

/** A saved Rect (from a data attribute), or null. */
export const parseRect = (text: string | undefined | null): Rect | null => {
  if (!text) return null;
  try {
    const r = JSON.parse(text);
    return r && finite(r.left) && finite(r.top) && finite(r.width) && finite(r.height) && r.width > 0 && r.height > 0
      ? { left: r.left, top: r.top, width: r.width, height: r.height } : null;
  } catch (_) { return null; }
};

// ── Desktop widgets ──────────────────────────────────────────────────────────
// A widget's position is kept from the edges nearest to it: one near the right edge stays that
// far from the right edge whatever the screen width, one near the bottom stays near the bottom.
// Older saved positions ({ top, left }) are the top-left case.

export type AnchoredPosition = { left?: number; right?: number; top?: number; bottom?: number };

/** The anchored form of a widget's box inside the widget area (box relative to the area). */
export const anchorPosition = (box: Rect, area: Size): AnchoredPosition => {
  const out: AnchoredPosition = {};
  if (box.left + box.width / 2 > area.width / 2) out.right = Math.round(Math.max(0, area.width - box.left - box.width));
  else out.left = Math.round(Math.max(0, box.left));
  if (box.top + box.height / 2 > area.height / 2) out.bottom = Math.round(Math.max(0, area.height - box.top - box.height));
  else out.top = Math.round(Math.max(0, box.top));
  return out;
};

/** Where a widget of this size goes for an anchored position: always inside the area. */
export const placeAnchored = (pos: AnchoredPosition, size: Size, area: Size): { left: number; top: number } => {
  const left = finite(pos.right) ? area.width - size.width - pos.right : (finite(pos.left) ? pos.left : 0);
  const top = finite(pos.bottom) ? area.height - size.height - pos.bottom : (finite(pos.top) ? pos.top : 0);
  return {
    left: Math.round(clamp(left, 0, area.width - size.width)),
    top: Math.round(clamp(top, 0, area.height - size.height)),
  };
};

/** A saved position read from the vfs, or null: finite numbers only, one side per axis. */
export const sanitizeAnchored = (value: unknown): AnchoredPosition | null => {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  const out: AnchoredPosition = {};
  if (finite(v.right)) out.right = v.right; else if (finite(v.left)) out.left = v.left;
  if (finite(v.bottom)) out.bottom = v.bottom; else if (finite(v.top)) out.top = v.top;
  return Object.keys(out).length ? out : null;
};
