import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Marker, useMap } from "react-leaflet";
import { busIcon } from "./mapHelpers.js";
import { bearing, metres, turn } from "./routeTrack.js";

// A bus on the Live Map: a top-down bus icon that glides to each new reported position and turns to face
// the way it is driving. Positions still come only from the server (Socket.IO "buses", every 2 seconds);
// this component only animates the icon between two reported positions, it never invents a position ahead of them.
//
// - On the road route (within ON_ROUTE_M of the line), the icon travels ALONG the road between two reports, so it
//   follows bends instead of cutting corners, and it faces the road's direction of travel.
// - Off the route (or with no road route loaded), it moves in a straight line and faces the way it last moved.
// - A big jump (a bus starting again from the end of the route, or a long gap) is shown at once, not animated.
// - With "reduce motion" switched on in the operating system, the icon moves straight to each report.

const ON_ROUTE_M = 60;        // closer than this to the road line: treat the bus as driving on the route
const MAX_GLIDE_M = 1500;     // further than this between two reports: jump instead of animating
const MIN_TURN_MOVE_M = 5;    // off the route, smaller moves than this do not change the heading (GPS jitter)
const TURN_MS = 140;          // time constant for turning the icon to a new heading (smooths sudden flips)
const reducedMotion = () => typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

export function BusMarker({ bus, track, status, mine = false, selected = false, title, zIndexOffset = 0, markerRef, children }) {
  const map = useMap();
  const icon = useMemo(() => busIcon(status, mine, selected), [status, mine, selected]);
  const [initial] = useState(() => bus.pos); // after the first render, the position is set by the animation below
  const leaflet = useRef(null);
  const st = useRef(null);
  if (!st.current) st.current = { shown: bus.pos, d: null, off: [0, 0], sign: bus.dir === -1 ? -1 : 1, heading: null, target: 0, glide: null, raf: 0, lastFrame: 0, lastReport: 0, zooming: false, started: false };

  const outerRef = useRef(markerRef);
  outerRef.current = markerRef;
  const setRef = useCallback((m) => { leaflet.current = m; outerRef.current?.(m); }, []);

  const rotate = () => {
    const el = leaflet.current?.getElement?.()?.querySelector(".bus-pin__body");
    if (el && st.current.heading != null) el.style.transform = `rotate(${st.current.heading.toFixed(1)}deg)`;
  };

  // One animation frame: move along the current glide (if any), then turn towards the target heading.
  const frame = (t) => {
    const s = st.current, g = s.glide;
    if (g) {
      const k = Math.min(1, (t - g.start) / g.dur);
      if (g.road) {
        const d = g.d0 + (g.d1 - g.d0) * k, base = track.at(d);
        s.d = d;
        s.off = [g.off0[0] + (g.off1[0] - g.off0[0]) * k, g.off0[1] + (g.off1[1] - g.off0[1]) * k];
        s.shown = [base[0] + s.off[0], base[1] + s.off[1]];
      } else {
        s.shown = [g.p0[0] + (g.p1[0] - g.p0[0]) * k, g.p0[1] + (g.p1[1] - g.p0[1]) * k];
      }
      if (k >= 1) { s.glide = null; if (!g.road) { s.d = g.endD; s.off = g.endOff; } } // a straight glide that ended on the road follows it again
      if (!s.zooming) leaflet.current?.setLatLng(s.shown);
    }
    if (s.d != null && track) s.target = track.headingAt(s.d, s.sign);
    const dt = s.lastFrame ? Math.min(100, t - s.lastFrame) : 16;
    s.lastFrame = t;
    if (s.heading == null) s.heading = s.target;
    const left = turn(s.heading, s.target);
    s.heading += left * (1 - Math.exp(-dt / TURN_MS));
    rotate();
    if (s.glide || Math.abs(left) > 0.3) s.raf = requestAnimationFrame(frame);
    else { s.raf = 0; s.lastFrame = 0; }
  };
  const run = () => { if (!st.current.raf) st.current.raf = requestAnimationFrame(frame); };

  // A new reported position (or a different road route): plan the movement from where the icon is drawn now.
  const lat = bus.pos[0], lng = bus.pos[1];
  useEffect(() => {
    const s = st.current, pos = [lat, lng], now = performance.now();
    const p = track ? track.project(pos) : null;
    const onRoad = !!p && p.off <= ON_ROUTE_M;
    const base = onRoad ? track.at(p.d) : null;
    const off1 = onRoad ? [lat - base[0], lng - base[1]] : [0, 0];
    const interval = s.lastReport ? now - s.lastReport : 2000;
    s.lastReport = now;
    const jump = metres(s.shown, pos);
    const glide = s.started && !reducedMotion() && !document.hidden && jump > 0.5 && jump < MAX_GLIDE_M;
    const fromRoad = onRoad && s.d != null && s.trackRef === track;

    // Which way along the road the bus is going: from its own movement, else the server's direction, else unchanged.
    if (onRoad) {
      const moved = fromRoad ? p.d - s.d : 0;
      s.sign = moved > 0.5 ? 1 : moved < -0.5 ? -1 : bus.dir === 1 || bus.dir === -1 ? bus.dir : s.sign;
    } else if (jump >= MIN_TURN_MOVE_M) {
      s.target = bearing(s.shown, pos);
    }

    if (glide && fromRoad) {
      s.glide = { road: true, d0: s.d, d1: p.d, off0: s.off, off1, start: now, dur: Math.max(500, Math.min(3000, interval)) };
    } else if (glide) {
      s.glide = { road: false, p0: s.shown, p1: pos, endD: onRoad ? p.d : null, endOff: off1, start: now, dur: Math.max(500, Math.min(3000, interval)) };
      s.d = null; // while gliding straight, face the direction of movement, not the road
    } else {
      s.glide = null;
      s.shown = pos;
      if (!s.zooming) leaflet.current?.setLatLng(pos);
    }
    if (!s.glide) { s.d = onRoad ? p.d : null; s.off = off1; }
    s.trackRef = track;
    s.started = true;
    if (reducedMotion() && onRoad) { s.target = track.headingAt(p.d, s.sign); s.heading = s.target; }
    run();
  }, [lat, lng, track, bus.dir]); // eslint-disable-line react-hooks/exhaustive-deps

  // Leaflet's zoom animation moves markers itself; moving one at the same time makes it jump, so pause meanwhile.
  useEffect(() => {
    const s = st.current;
    const start = () => { s.zooming = true; };
    const end = () => { s.zooming = false; leaflet.current?.setLatLng(s.shown); };
    map.on("zoomstart", start);
    map.on("zoomend", end);
    return () => { map.off("zoomstart", start); map.off("zoomend", end); cancelAnimationFrame(s.raf); s.raf = 0; };
  }, [map]);

  // A new icon (status, "my bus" or selection changed) is a new element: give it the current heading.
  useEffect(rotate, [icon]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <Marker ref={setRef} position={initial} icon={icon} title={title} zIndexOffset={zIndexOffset}>
      {children}
    </Marker>
  );
}
