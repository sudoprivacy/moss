import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export type Point = [number, number]
type Polygon = Point[][]
type Area = { city: string; polygon: Polygon; bounds: number[] }

function ringContains(ring: Point[], [lon, lat]: Point): 'inside' | 'outside' | 'edge' {
  let inside = false
  for (let index = 1; index < ring.length; index++) {
    const [fromX, fromY] = ring[index - 1]!
    const [toX, toY] = ring[index]!
    const cross = (lon - fromX) * (toY - fromY) - (lat - fromY) * (toX - fromX)
    if (Math.abs(cross) <= 1e-12 && lon >= Math.min(fromX, toX) && lon <= Math.max(fromX, toX) &&
        lat >= Math.min(fromY, toY) && lat <= Math.max(fromY, toY)) return 'edge'
    if ((fromY > lat) !== (toY > lat) && lon < (toX - fromX) * (lat - fromY) / (toY - fromY) + fromX) inside = !inside
  }
  return inside ? 'inside' : 'outside'
}

export function loadFlightGeography(directory = 'deploy/flight-geography'): (point: Point) => string | undefined {
  const raw = readFileSync(join(directory, 'cities.geojson'))
  const manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8'))
  if (createHash('sha256').update(raw).digest('hex') !== manifest.sha256) throw new Error('Flight boundary checksum mismatch')
  const areas: Area[] = []
  for (const feature of JSON.parse(raw.toString('utf8')).features) {
    const geometry = feature.geometry
    const polygons: Polygon[] = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates
    for (const polygon of polygons) {
      const bounds = [Infinity, Infinity, -Infinity, -Infinity]
      for (const [lon, lat] of polygon[0]!) {
        bounds[0] = Math.min(bounds[0]!, lon); bounds[1] = Math.min(bounds[1]!, lat)
        bounds[2] = Math.max(bounds[2]!, lon); bounds[3] = Math.max(bounds[3]!, lat)
      }
      areas.push({ city: feature.properties.city, polygon, bounds })
    }
  }
  return point => {
    const cities = new Set<string>()
    for (const { city, polygon, bounds } of areas) {
      if (point[0] < bounds[0]! || point[0] > bounds[2]! || point[1] < bounds[1]! || point[1] > bounds[3]!) continue
      if (ringContains(polygon[0]!, point) === 'outside') continue
      if (!polygon.slice(1).some(hole => ringContains(hole, point) === 'inside')) cities.add(city)
    }
    return cities.size > 1 ? [...cities].join('和') + '交界附近' : [...cities][0]
  }
}
