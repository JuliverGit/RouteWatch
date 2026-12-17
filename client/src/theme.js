import { useLayoutEffect, useState, useCallback, useEffect } from "react";

// Light / dark appearance. The colours themselves are CSS variables in styles.css: `:root` is the light theme and
// `[data-theme="dark"]` overrides them, so switching only changes one attribute on <html>.
//
// Where the choice is kept: this browser's localStorage (like the Live Map's nearby-radius preference), separately for
// each account, so one person's choice is never applied to another account that signs in on the same browser.
// The key holds a short hash of the username, not the name itself. Guests share one "guest" choice.
// The sign-in screen shows the theme last used on this device (index.html applies it before the first paint, so a
// page refresh does not flash the light theme). An account with no saved choice gets the default.

export const THEMES = ["light", "dark"];
export const DEFAULT_THEME = "light";
const DEVICE_KEY = "rw.theme.device";
const valid = (t) => (THEMES.includes(t) ? t : null);

// Small non-cryptographic string hash (53-bit), only to avoid writing usernames into storage keys.
function hash(str) {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) { const c = str.charCodeAt(i); h1 = Math.imul(h1 ^ c, 2654435761); h2 = Math.imul(h2 ^ c, 1597334677); }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}
/** The storage key for one account's choice (guests: one shared key). */
export const themeKey = (account) => `rw.theme.u.${account === null ? "guest" : hash(account)}`;

const read = (key) => { try { return valid(localStorage.getItem(key)); } catch { return null; } };
const write = (key, v) => { try { localStorage.setItem(key, v); } catch { /* storage blocked: the choice lasts for this page only */ } };

/** Shows a theme now (and remembers it as this device's last-used theme, for the sign-in screen). */
export function applyTheme(theme) {
  const t = valid(theme) ?? DEFAULT_THEME, root = document.documentElement;
  root.dataset.theme = t;
  root.style.colorScheme = t; // native controls (scrollbars, select menus, checkboxes) follow the theme
  write(DEVICE_KEY, t);
}

/**
 * The appearance for whoever is signed in. `account` is the username, null for a guest, and undefined while nobody is
 * signed in (then the device's last theme stays on screen). Returns [theme, setTheme].
 */
export function useTheme(account) {
  const key = account === undefined ? null : themeKey(account);
  const [theme, setThemeState] = useState(() => (key ? read(key) ?? DEFAULT_THEME : read(DEVICE_KEY) ?? DEFAULT_THEME));
  // A different account: its own saved choice, or the default. Applied before paint, so the previous account's theme is never shown.
  useLayoutEffect(() => {
    if (!key) return;
    const t = read(key) ?? DEFAULT_THEME;
    setThemeState(t); applyTheme(t);
  }, [key]);
  // The same account changed its theme in another tab: follow it.
  useEffect(() => {
    if (!key) return;
    const onStorage = (e) => { if (e.key === key && valid(e.newValue)) { setThemeState(e.newValue); applyTheme(e.newValue); } };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [key]);
  const setTheme = useCallback((t) => {
    if (!valid(t) || !key) return;
    write(key, t); setThemeState(t); applyTheme(t);
  }, [key]);
  return [theme, setTheme];
}
