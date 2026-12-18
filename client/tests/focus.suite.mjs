// Typing focus: a field must keep focus, caret and selection while the page refreshes its data in the background
// (Buses every 5 s; Routes, Bus stops and Service alerts every 8 s). Real key input in Microsoft Edge, slowly enough to
// span several refreshes. Nothing is saved: forms are only typed into, validated and closed with Escape.
import { check, section, sleep } from "./harness.mjs";

const POLL_MS = { buses: 5000, staff: 8000 };
const state = (p, id) => p.eval(`(() => { const e = document.getElementById(${JSON.stringify(id)}); const a = document.activeElement;
  return { active: a?.id || a?.tagName || null, value: e?.value ?? null, ss: e?.selectionStart ?? null, se: e?.selectionEnd ?? null, modal: !!document.querySelector('.modal') }; })()`);
/** Types one character at a time into whatever has focus (as a person would), `every` ms apart. */
async function slowType(p, text, every) { for (const ch of text) { await p.s("Input.insertText", { text: ch }); await sleep(every); } }
const key = async (p, k, code, vk) => { for (const type of ["keyDown", "keyUp"]) await p.s("Input.dispatchKeyEvent", { type, key: k, code, windowsVirtualKeyCode: vk }); };
const focus = (p, id) => p.eval(`(() => { const e = document.getElementById(${JSON.stringify(id)}); e.focus(); return document.activeElement === e; })()`);
const select = (p, id, a, b) => p.eval(`(() => { const e = document.getElementById(${JSON.stringify(id)}); e.setSelectionRange(${a}, ${b}); return [e.selectionStart, e.selectionEnd]; })()`);

/** Focuses then clicks a button, as a real click or the keyboard does (a script-only click would not move focus to it). */
const press = (p, text) => p.eval(`(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === ${JSON.stringify(text)}); if (!b) return false; b.focus(); b.click(); return true; })()`);
const hasButton = (p, text) => p.waitFor(`[...document.querySelectorAll('button')].some((b) => b.textContent.trim() === ${JSON.stringify(text)})`, 10000);

/** One form dialog: open it, type into a field that is NOT the first one, across refreshes; caret, selection, paste, delete; Escape. */
async function dialogCase(p, { page, open, title, first, field, poll }) {
  section(`${page}: "${title}" dialog keeps typing focus across refreshes`);
  check(`${page}: page opens`, !!(await p.open(page)));
  await hasButton(p, open);
  const opened = !!(await press(p, open)) && !!(await p.waitFor(`!!document.getElementById(${JSON.stringify(field)})`, 5000));
  check(`${page}: "${open}" opens the dialog`, opened);
  if (!opened) return;
  check(`${page}: the dialog starts on its first field (unchanged)`, (await state(p, first)).active === first);
  await focus(p, field);
  const text = "Typing across refreshes";
  await slowType(p, text, Math.ceil((poll * 2.2) / text.length)); // spans at least two refreshes
  let s = await state(p, field);
  check(`${page}: focus stays in the field while typing`, s.active === field, `focus on ${s.active}`);
  check(`${page}: every character lands in that field`, s.value === text, JSON.stringify(s.value));
  check(`${page}: nothing was typed into the first field`, (await state(p, first)).value === "", JSON.stringify((await state(p, first)).value));

  await select(p, field, 6, 6); await sleep(poll + 1200);
  s = await state(p, field);
  check(`${page}: the caret stays where it was placed across a refresh`, s.active === field && s.ss === 6 && s.se === 6, `focus ${s.active}, caret ${s.ss}-${s.se}`);
  await p.s("Input.insertText", { text: "X" });
  let expected = text.slice(0, 6) + "X" + text.slice(6);
  check(`${page}: typing in the middle inserts at the caret`, (await state(p, field)).value === expected, JSON.stringify((await state(p, field)).value));

  await select(p, field, 2, 9); await sleep(poll + 1200);
  s = await state(p, field);
  check(`${page}: a text selection survives a refresh`, s.active === field && s.ss === 2 && s.se === 9, `focus ${s.active}, selection ${s.ss}-${s.se}`);
  await p.s("Input.insertText", { text: "[pasted]" }); // replaces the selection, as a paste does
  expected = expected.slice(0, 2) + "[pasted]" + expected.slice(9);
  check(`${page}: pasting over a selection replaces it`, (await state(p, field)).value === expected, JSON.stringify((await state(p, field)).value));
  for (let i = 0; i < 3; i++) await key(p, "Backspace", "Backspace", 8);
  expected = expected.slice(0, 2 + 8 - 3) + expected.slice(2 + 8);
  s = await state(p, field);
  check(`${page}: Backspace deletes before the caret`, s.value === expected && s.ss === 7, `${JSON.stringify(s.value)}, caret ${s.ss}`);

  await sleep(poll + 600); // Escape must still use the dialog's current close handler after a refresh
  await key(p, "Escape", "Escape", 27);
  check(`${page}: Escape still closes the dialog after refreshes`, !!(await p.waitFor("!document.querySelector('.modal')", 3000)));
  check(`${page}: focus returns to the button that opened the dialog`, !!(await p.waitFor(`document.activeElement?.textContent?.trim() === ${JSON.stringify(open)}`, 2000)),
    await p.eval("document.activeElement?.textContent?.trim() || document.activeElement?.tagName"));
}

export async function focusSuite({ browser, accounts }) {
  const p = await browser.open();
  try {
    section("sign-in form: typing focus");
    await p.waitFor("!!document.querySelector('#au-id')");
    await focus(p, "au-id");
    await slowType(p, "slow-typing", 250);
    let s = await state(p, "au-id");
    check("sign-in: focus and text stay in the field", s.active === "au-id" && s.value === "slow-typing", `focus ${s.active}, ${JSON.stringify(s.value)}`);
    check("signs in through the form", !!(await p.signIn(accounts.admin)));

    await dialogCase(p, { page: "Buses", open: "Add bus", title: "Add bus", first: "bf-id", field: "bf-name", poll: POLL_MS.buses });
    await dialogCase(p, { page: "Bus stops", open: "Add stop", title: "Add bus stop", first: "sf-id", field: "sf-name", poll: POLL_MS.staff });
    await dialogCase(p, { page: "Routes", open: "Create route", title: "Create route", first: "rf-id", field: "rf-name", poll: POLL_MS.staff });
    await dialogCase(p, { page: "Service alerts", open: "New alert", title: "New service alert", first: "af-title", field: "af-desc", poll: POLL_MS.staff });

    section("Buses: validation and the edit dialog after refreshes");
    await p.open("Buses"); await hasButton(p, "Add bus");
    await p.clickText("button", "Add bus"); await p.waitFor("!!document.getElementById('bf-name')", 5000);
    await focus(p, "bf-name"); await slowType(p, "Validation bus", 120);
    await sleep(POLL_MS.buses + 1200);
    const posts = () => p.requests.filter((r) => r.method === "POST" && r.url.endsWith("/api/buses")).length;
    const before = posts();
    await p.clickText(".modal button", "Add bus");
    check("validation still runs (missing bus ID)", !!(await p.waitFor("document.querySelector('.modal')?.innerText.includes('Enter a bus ID.')", 3000)));
    check("an invalid form sends nothing", posts() === before);
    check("the typed name is kept after validation", (await state(p, "bf-name")).value === "Validation bus");
    await key(p, "Escape", "Escape", 27); await p.waitFor("!document.querySelector('.modal')", 3000);
    const editable = await p.eval("!!document.querySelector('button[aria-label^=\"Edit \"]')");
    if (editable) {
      await p.click('button[aria-label^="Edit "]'); await p.waitFor("!!document.getElementById('bf-name')", 5000);
      const original = (await state(p, "bf-name")).value;
      await focus(p, "bf-plate"); await select(p, "bf-plate", 0, 0);
      await slowType(p, "AB", Math.ceil((POLL_MS.buses * 1.3) / 2));
      s = await state(p, "bf-plate");
      check("edit dialog: focus stays in a field across a refresh", s.active === "bf-plate" && s.value.startsWith("AB"), `focus ${s.active}, ${JSON.stringify(s.value)}`);
      check("edit dialog: the loaded values are not reset by a refresh", (await state(p, "bf-name")).value === original);
      await key(p, "Escape", "Escape", 27);
      check("edit dialog closes without saving", !!(await p.waitFor("!document.querySelector('.modal')", 3000)));
    } else check("edit dialog (no bus in the local database to edit: skipped)", true, "skipped");

    section("search fields on refreshing pages");
    for (const [page, id, poll] of [["Buses", "bus-search", POLL_MS.buses], ["Bus stops", "stop-search", POLL_MS.staff]]) {
      await p.open(page); await p.waitFor(`!!document.getElementById(${JSON.stringify(id)})`, 10000); await focus(p, id);
      await slowType(p, "zzq", Math.ceil((poll * 1.3) / 3));
      s = await state(p, id);
      check(`${page}: search field keeps focus and text across a refresh`, s.active === id && s.value === "zzq", `focus ${s.active}, ${JSON.stringify(s.value)}`);
      for (let i = 0; i < 3; i++) await key(p, "Backspace", "Backspace", 8);
    }
    check("no script errors in the page", p.errors.length === 0, p.errors.slice(0, 2).join(" | "));
  } finally { await p.close(); }
}
