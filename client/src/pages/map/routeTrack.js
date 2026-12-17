// Geometry for drawing buses along the road route on the Live Map (client side only).
// The server sends a bus's position every 2 seconds but no compass heading. These helpers let the map
// move the bus icon ALONG the road line between two reports (instead of cutting across corners) and
// point it the way the road runs in the direction the bus is travelling.
// Distances use a flat local projection in metres, which is accurate to well under 1% across the service area.

const M_PER_DEG_LAT = 110540;
const toRad = (x) => (x * Math.PI) / 180;

/** Compass bearing in degrees (0 = north, 90 = east) from point a to point b, both [lat, lng]. */
export function bearing(a, b) {
  const k = Math.cos(toRad((a[0] + b[0]) / 2));
  const dx = (b[1] - a[1]) * k, dy = b[0] - a[0];
  return ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360;
}

/** Straight-line distance in metres between two nearby [lat, lng] points. */
export function metres(a, b) {
  const k = Math.cos(toRad((a[0] + b[0]) / 2)) * 111320;
  return Math.hypot((b[1] - a[1]) * k, (b[0] - a[0]) * M_PER_DEG_LAT);
}

/** The signed smallest turn (degrees, -180..180) from angle `from` to angle `to`. */
export const turn = (from, to) => ((((to - from) % 360) + 540) % 360) - 180;

/**
 * Prepares a road polyline ([[lat, lng], ...] in travel order) for tracking. Returns null for an unusable path.
 *   project(p)        -> { d, off }: metres along the line of the closest point, and how far p is from the line
 *   at(d)             -> [lat, lng] at d metres along the line (clamped to its ends)
 *   headingAt(d, dir) -> the road's bearing at d when driving towards the end (dir > 0) or the start (dir < 0)
 */
export function makeTrack(path) {
  if (!Array.isArray(path) || path.length < 2) return null;
  const lat0 = path[0][0], lng0 = path[0][1];
  const kx = Math.cos(toRad(lat0)) * 111320;
  const xy = path.map(([la, ln]) => [(ln - lng0) * kx, (la - lat0) * M_PER_DEG_LAT]);
  const cum = [0];
  for (let i = 1; i < xy.length; i++) cum.push(cum[i - 1] + Math.hypot(xy[i][0] - xy[i - 1][0], xy[i][1] - xy[i - 1][1]));
  const total = cum.at(-1);
  if (!(total > 0)) return null;

  function project([la, ln]) {
    const px = (ln - lng0) * kx, py = (la - lat0) * M_PER_DEG_LAT;
    let best = { d: 0, off: Infinity };
    for (let i = 0; i < xy.length - 1; i++) {
      const [ax, ay] = xy[i], [bx, by] = xy[i + 1];
      const vx = bx - ax, vy = by - ay, len2 = vx * vx + vy * vy;
      const t = len2 ? Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / len2)) : 0;
      const off = Math.hypot(px - (ax + t * vx), py - (ay + t * vy));
      if (off < best.off) best = { d: cum[i] + t * (cum[i + 1] - cum[i]), off };
    }
    return best;
  }

  function at(d) {
    if (d <= 0) return [path[0][0], path[0][1]];
    if (d >= total) return [path.at(-1)[0], path.at(-1)[1]];
    let lo = 0, hi = cum.length - 1; // the segment [lo, lo + 1] that contains d
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (cum[mid] <= d) lo = mid; else hi = mid; }
    const seg = cum[lo + 1] - cum[lo], t = seg ? (d - cum[lo]) / seg : 0;
    return [path[lo][0] + t * (path[lo + 1][0] - path[lo][0]), path[lo][1] + t * (path[lo + 1][1] - path[lo][1])];
  }

  // Looking a short way ahead along the road (not at one tiny segment) keeps the icon steady through
  // the very short, zig-zagging segments that road geometry often contains.
  const LOOK = 15;
  function headingAt(d, dir) {
    const s = dir < 0 ? -1 : 1;
    let a = d, b = d + s * LOOK;
    if (b < 0 || b > total) { b = d; a = d - s * LOOK; } // at either end of the line, look behind instead
    return bearing(at(a), at(b));
  }

  return { total, project, at, headingAt };
}
