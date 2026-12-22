import { describe, expect, it } from 'vitest';
import { anchorPosition, fitRect, parseRect, placeAnchored, sameRect, sanitizeAnchored } from './fit-rect';

describe('fitRect', () => {
  const area = { left: 0, top: 0, width: 1000, height: 700 };

  it('leaves a box that fits alone', () => {
    expect(fitRect({ left: 100, top: 50, width: 400, height: 300 }, area)).toEqual({ left: 100, top: 50, width: 400, height: 300 });
  });

  it('moves a box back in from the right and the bottom', () => {
    expect(fitRect({ left: 900, top: 600, width: 400, height: 300 }, area)).toEqual({ left: 600, top: 400, width: 400, height: 300 });
  });

  it('moves a box back in from the left and the top', () => {
    expect(fitRect({ left: -300, top: -20, width: 400, height: 300 }, area)).toEqual({ left: 0, top: 0, width: 400, height: 300 });
  });

  it('shrinks a box bigger than the area to the area', () => {
    expect(fitRect({ left: 200, top: 100, width: 1400, height: 900 }, area)).toEqual({ left: 0, top: 0, width: 1000, height: 700 });
  });

  it('works in an area that does not start at 0, 0', () => {
    expect(fitRect({ left: 0, top: 0, width: 200, height: 100 }, { left: 60, top: 40, width: 500, height: 300 })).toEqual({ left: 60, top: 40, width: 200, height: 100 });
  });
});

describe('sameRect / parseRect', () => {
  it('ignores sub-pixel differences', () => {
    expect(sameRect({ left: 1, top: 2, width: 3, height: 4 }, { left: 1.4, top: 2.2, width: 3.9, height: 4 })).toBe(true);
    expect(sameRect({ left: 1, top: 2, width: 3, height: 4 }, { left: 3, top: 2, width: 3, height: 4 })).toBe(false);
  });

  it('reads only complete, finite, positive rects', () => {
    expect(parseRect('{"left":1,"top":2,"width":30,"height":40}')).toEqual({ left: 1, top: 2, width: 30, height: 40 });
    expect(parseRect('{"left":1,"top":2,"width":0,"height":40}')).toBeNull();
    expect(parseRect('{"left":"1","top":2,"width":30,"height":40}')).toBeNull();
    expect(parseRect('not json')).toBeNull();
    expect(parseRect(undefined)).toBeNull();
  });
});

describe('widget positions', () => {
  const area = { width: 1200, height: 800 };
  const size = { width: 160, height: 80 };

  it('anchors a widget to the nearer edges', () => {
    expect(anchorPosition({ left: 1000, top: 20, ...size }, area)).toEqual({ right: 40, top: 20 });
    expect(anchorPosition({ left: 30, top: 700, ...size }, area)).toEqual({ left: 30, bottom: 20 });
  });

  it('keeps a right-anchored widget at its distance from the right edge on a narrower screen', () => {
    const pos = anchorPosition({ left: 1000, top: 20, ...size }, area);
    expect(placeAnchored(pos, size, { width: 700, height: 800 })).toEqual({ left: 500, top: 20 });
  });

  it('keeps a bottom-anchored widget near the bottom on a shorter screen', () => {
    const pos = anchorPosition({ left: 30, top: 700, ...size }, area);
    expect(placeAnchored(pos, size, { width: 1200, height: 500 })).toEqual({ left: 30, top: 400 });
  });

  it('puts an old top-left position that is off screen back inside', () => {
    expect(placeAnchored({ left: 1100, top: 900 }, size, { width: 800, height: 600 })).toEqual({ left: 640, top: 520 });
  });

  it('pins a widget wider than the area to the top-left', () => {
    expect(placeAnchored({ right: 0, top: 10 }, { width: 400, height: 80 }, { width: 300, height: 600 })).toEqual({ left: 0, top: 10 });
  });

  it('reads saved positions safely', () => {
    expect(sanitizeAnchored({ top: 10, left: 20 })).toEqual({ top: 10, left: 20 });
    expect(sanitizeAnchored({ right: 5, left: 20, bottom: 3, top: 9 })).toEqual({ right: 5, bottom: 3 });
    expect(sanitizeAnchored({ top: 'x', left: Infinity })).toBeNull();
    expect(sanitizeAnchored(null)).toBeNull();
    expect(sanitizeAnchored('10,20')).toBeNull();
  });
});
