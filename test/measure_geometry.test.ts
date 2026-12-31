import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { getArea, getCenter } from '../scripts/measure_geometry.ts';


const EARTH_AREA = 4 * Math.PI * 6371007.1809 ** 2;

function assertClose(actual: number, expected: number): void {
  assert.ok(Math.abs(actual - expected) < expected * 1e-9, `${actual} is not close to ${expected}`);
}


describe('getArea', () => {
  const octant = [[0, 0], [0, 90], [90, 90], [90, 0], [0, 0]];
  const opposite = [[-180, -90], [-180, 0], [-90, 0], [-90, -90], [-180, -90]];

  it('measures a Polygon', () => {
    assertClose(getArea({ type: 'Polygon', coordinates: [octant] }), EARTH_AREA / 8);
  });

  it('adds the parts of a MultiPolygon', () => {
    assertClose(getArea({ type: 'MultiPolygon', coordinates: [[octant], [opposite]] }), EARTH_AREA / 4);
  });

  it('subtracts holes', () => {
    const hole = [[30, 0], [60, 0], [60, 30], [30, 30], [30, 0]];   // 1/12 of the longitudes, 1/4 of the sin(lat) range
    assertClose(getArea({ type: 'Polygon', coordinates: [octant, hole] }), EARTH_AREA / 8 - EARTH_AREA / 48);
  });
});


describe('getCenter', () => {
  it('returns the center of the bounding box', () => {
    const ring = [[0, 0], [0, 6], [4, 0], [0, 0]];
    assert.deepEqual(getCenter({ type: 'Polygon', coordinates: [ring] }), [2, 3]);
  });

  it('covers every part of a MultiPolygon', () => {
    const a = [[0, 0], [0, 1], [1, 1], [1, 0], [0, 0]];
    const b = [[9, -5], [9, -4], [10, -4], [10, -5], [9, -5]];
    assert.deepEqual(getCenter({ type: 'MultiPolygon', coordinates: [[a], [b]] }), [5, -2]);
  });
});
