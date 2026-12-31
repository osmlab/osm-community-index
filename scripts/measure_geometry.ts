import GeoJSONReader from 'jsts/org/locationtech/jts/io/GeoJSONReader.js';
import GeometryFactory from 'jsts/org/locationtech/jts/geom/GeometryFactory.js';
import type { Polygon, MultiPolygon, Position } from 'geojson';


const EARTH_RADIUS = 6371007.1809;   // authalic radius (a sphere with the same area as the Earth), in meters
const TO_RADIANS = Math.PI / 180;

const reader = new GeoJSONReader(new GeometryFactory());


/**
 * Calculates the area of a geometry on a sphere.
 *
 * @param   geometry - The geometry to measure (not modified)
 * @returns Area in square meters
 */
export function getArea(geometry: Polygon | MultiPolygon): number {
  const projected: Polygon | MultiPolygon = geometry.type === 'Polygon'
    ? { type: 'Polygon', coordinates: geometry.coordinates.map(projectRing) }
    : { type: 'MultiPolygon', coordinates: geometry.coordinates.map(rings => rings.map(projectRing)) };

  return reader.read(projected).getArea() * EARTH_RADIUS ** 2;
}


/**
 * Finds the center of the bounding box of a geometry.
 *
 * @param   geometry - The geometry to measure (not modified)
 * @returns The center, as [lon, lat]
 */
export function getCenter(geometry: Polygon | MultiPolygon): [number, number] {
  const envelope = reader.read(geometry).getEnvelopeInternal();
  return [
    (envelope.getMinX() + envelope.getMaxX()) / 2,
    (envelope.getMinY() + envelope.getMaxY()) / 2
  ];
}


// Projects to [lon in radians, sin(lat)]. This is an equal-area projection,
// so a planar area in these coordinates is a solid angle in steradians.
function projectRing(ring: Position[]): Position[] {
  return ring.map(([lon = NaN, lat = NaN]) => [lon * TO_RADIANS, Math.sin(lat * TO_RADIANS)]);
}
