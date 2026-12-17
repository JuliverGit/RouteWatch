import L from "leaflet";

// A bus seen from above, drawn pointing north (front at the top): BusMarker rotates `.bus-pin__body` to the heading.
// White body, dark windscreen at the front and a smaller rear window, side windows, and a roof panel in the status colour.
const BUS_SVG = `<svg class="bus-pin__svg" viewBox="0 0 24 48" width="18" height="36" aria-hidden="true" focusable="false">
<rect x="0.6" y="7" width="2.2" height="3.6" rx="1" class="bus-pin__dark"/><rect x="21.2" y="7" width="2.2" height="3.6" rx="1" class="bus-pin__dark"/>
<rect x="2.5" y="1.5" width="19" height="45" rx="5" class="bus-pin__shell"/>
<path d="M6.2 4.6h11.6a2.4 2.4 0 0 1 2.4 2.4v4.2H3.8V7a2.4 2.4 0 0 1 2.4-2.4z" class="bus-pin__dark"/>
<rect x="4.1" y="14" width="1.9" height="25" rx="0.9" class="bus-pin__dark"/><rect x="18" y="14" width="1.9" height="25" rx="0.9" class="bus-pin__dark"/>
<rect x="8" y="14.5" width="8" height="23.5" rx="2" class="bus-pin__roof"/>
<rect x="6.5" y="41.4" width="11" height="2.6" rx="1" class="bus-pin__dark"/>
</svg>`;
// One icon object per look, reused across the 2-second updates, so Leaflet keeps the same element (no flicker, and the
// rotation and movement animation are not reset on every update).
const busIcons = new Map();
export const busIcon = (status, mine = false, selected = false) => {
  const key = `${status}|${mine}|${selected}`;
  if (!busIcons.has(key)) busIcons.set(key, L.divIcon({
    className: "",
    html: `<div class="bus-pin bus-pin--${status}${mine ? " bus-pin--mine" : ""}${selected ? " bus-pin--sel" : ""}"><div class="bus-pin__body">${BUS_SVG}</div></div>${mine ? '<span class="bus-tag">MY BUS</span>' : ""}`,
    iconSize: [44, 44], iconAnchor: [22, 22], popupAnchor: [0, -16],
  }));
  return busIcons.get(key);
};
// The passenger's own position: a blue dot (drawn in CSS), clearly different from the bus icons.
export const meIcon = L.divIcon({ className: "", html: '<div class="me-dot" aria-hidden="true"></div>', iconSize: [22, 22], iconAnchor: [11, 11] });
export const sourceLabel = (src) => (src === "gps" ? "GPS device" : src === "simulation" ? "Simulated GPS (not real)" : "No tracking device");
export const direction = (b) => (b.dir === 1 ? "To CDO" : b.dir === -1 ? "To Villanueva" : "Direction unknown");
export const nextStopOf = (b, stops) => {
  let best = null;
  (b.etas || []).forEach((e, i) => { if (e != null && (!best || e < best.eta)) best = { name: stops[i]?.name, eta: e }; });
  return best;
};
