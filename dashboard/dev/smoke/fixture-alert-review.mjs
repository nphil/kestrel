#!/usr/bin/env node
// "Review camera alerts" (AI check-up): per-camera alert numbers, then the card queue by keyboard, tap and swipe, Change species, Undo, a save that
// fails (the card must stay), a visit with no picture, the skipped and the empty queue.
//   taskset -c 0-4,8-12 nice -n 15 node dev/smoke/fixture-alert-review.mjs [--size 390x844] [--theme flat-light]
// Needs `node dev/build.mjs` first. Screenshots go to /tmp/kestrel-alerts (OUT=... changes it). The visits come from dev/harness.ts (fx-alert-*).
process.env.OUT ??= "/tmp/kestrel-alerts";
const { runSmoke } = await import("./lib/fixture.mjs");

/** What the review card shows right now. */
const readCard = (deep) => {
  const root = window.__panelRoot();
  const card = deep(root, "kestrel-alert-review").find((el) => window.__shown(el));
  if (!card) return null;
  const inside = card.shadowRoot;
  const text = (node) => (node?.textContent ?? "").replace(/\s+/g, " ").trim();
  const label = (el) => el.label ?? el.getAttribute("label") ?? "";
  return {
    who: text(inside.querySelector(".who strong")),
    where: text(inside.querySelector(".who span")),
    buttons: [...inside.querySelectorAll("kestrel-lu-button")].map(label),
    chips: [...inside.querySelectorAll("kestrel-lu-chip")].map(label),
    state: (() => { const st = inside.querySelector("kestrel-lu-state"); return st ? `${st.heading ?? st.getAttribute("heading") ?? ""} ${st.message ?? st.getAttribute("message") ?? ""} ${text(st)}`.replace(/\s+/g, " ").trim() : ""; })(),
    overflow: document.documentElement.scrollWidth - innerWidth,
  };
};
const readSummary = (deep) => {
  const root = window.__panelRoot();
  return [...deep(root, ".alert-list li")].filter((el) => window.__shown(el)).map((el) => (el.textContent ?? "").replace(/\s+/g, " ").trim());
};

await runSmoke("fixture-alert-review", async (fx) => {
  const { page } = fx;
  const card = () => fx.ev(readCard);
  const waitWho = (who) => fx.poll(async () => { const c = await card(); return c && c.who === who ? c : null; }, { timeout: 6000 });
  const press = (name) => page.getByRole("button", { name }).first().click({ timeout: 5000 });
  const toast = () => fx.ev((deep) => deep(document, "kestrel-lu-toast, [role=status]").map((el) => (el.textContent ?? "").replace(/\s+/g, " ").trim()).join(" | "));
  const openReview = async (query = "") => {
    await fx.open(`/kestrel/insights${query}`);
    await fx.poll(() => fx.ev((deep) => deep(window.__panelRoot(), "kestrel-lu-button").some((b) => (b.label ?? "") === "Review camera alerts" && window.__shown(b))), { timeout: 12000 });
  };

  // ---- (1) the per-camera numbers --------------------------------------------------------------------------------------------------------
  await openReview();
  const rows = await fx.poll(async () => { const r = await fx.ev(readSummary); return r.length >= 2 ? r : null; }, { timeout: 8000 }) ?? [];
  await fx.check("(1) the camera with reviews says 'Of 12 reviewed alerts, 5 weren't animals'", rows.some((r) => r.includes("41 allowed · 17 held") && r.includes("Of 12 reviewed alerts, 5 weren't animals") && r.includes("2 marked can't tell") && r.includes("3 held visits were confirmed as animals")), rows[0]);
  await fx.check("(1) no definite verdict: 'Not enough reviews', never 0%", rows.some((r) => r.includes("9 allowed · 0 held") && r.includes("Not enough reviews") && !/0%/.test(r)), rows[1]);
  await fx.check("(1) a camera with no alert numbers (older server) has no row", rows.length === 2, String(rows.length));
  await fx.shot("summary");

  // ---- (2) the queue ---------------------------------------------------------------------------------------------------------------------
  await press("Review camera alerts");
  let c = await waitWho("Eastern Gray Squirrel");
  await fx.check("(2) the first card is the newest visit, allowed, 5 to go", !!c && c.chips.includes("Alert allowed") && c.chips.includes("5 to go"), JSON.stringify(c?.chips));
  await fx.check("(2) all five answers are offered, plus Skip and Open visit", !!c && ["Species is right", "Change species", "Animal, species unknown", "Not an animal", "Can't tell", "Skip", "Open visit"].every((b) => c.buttons.includes(b)), JSON.stringify(c?.buttons));
  await fx.check("(2) the page does not scroll sideways", c.overflow <= 0, `${c.overflow}px`);
  await fx.shot("card");

  // Change species by keyboard: C opens the picker, a row there answers for the card, not for the visit page.
  await page.keyboard.press("c");
  await fx.settle(500);
  await fx.check("(2) C opens the species picker", await fx.panel.layerOpen("wrong-picker"));
  await page.getByText("Common Raccoon").last().click({ timeout: 5000 });
  c = await waitWho("Unidentified animal");
  await fx.check("(2) the answer saved, so the next card (held, unnamed) is shown, 4 to go", !!c && c.chips.includes("Held back") && c.chips.includes("4 to go"), JSON.stringify(c?.chips));
  await fx.check("(2) an unidentified animal cannot be 'Species is right'", !c.buttons.includes("Species is right"), JSON.stringify(c.buttons));
  const said = await toast();
  await fx.check("(2) the toast says what was saved", /Changed to Common Raccoon/.test(said), said);

  // Undo brings the first card back.
  await page.getByRole("button", { name: "Undo" }).first().click({ timeout: 5000 });
  c = await waitWho("Eastern Gray Squirrel");
  await fx.check("(2) Undo puts the answered card back in front", !!c && c.chips.includes("5 to go"), JSON.stringify(c?.chips));

  // Arrow right = Species is right.
  await page.keyboard.press("ArrowRight");
  c = await waitWho("Unidentified animal");
  await fx.check("(2) → confirms and moves on", !!c && c.chips.includes("4 to go"), JSON.stringify(c?.chips));
  // On an unidentified animal → means Animal, species unknown (a positive presence), still advancing.
  await page.keyboard.press("ArrowRight");
  c = await waitWho("Common Raccoon");
  await fx.check("(2) → on an unidentified animal answers 'Animal, species unknown' and moves on", !!c && c.where.startsWith("Front Door"), c?.where);

  // Swipe left = Not an animal (pointer drag on the picture).
  const box = await page.locator("kestrel-alert-review .picture").first().boundingBox().catch(() => null);
  const area = box ?? (await fx.ev((deep) => { const r = deep(window.__panelRoot(), "kestrel-alert-review")[0].shadowRoot.querySelector(".picture").getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; }));
  await page.mouse.move(area.x + area.width / 2, area.y + area.height / 2);
  await page.mouse.down();
  await page.mouse.move(area.x + area.width / 2 - 60, area.y + area.height / 2, { steps: 4 });
  await page.mouse.move(area.x + area.width / 2 - 160, area.y + area.height / 2 + 4, { steps: 4 });
  await fx.shot("swipe");
  await page.mouse.up();
  c = await waitWho("No species yet");
  await fx.check("(2) a swipe left answers 'Not an animal' and moves on to the visit with no species", !!c && c.chips.includes("2 to go"), JSON.stringify(c?.chips));
  await fx.check("(2) a visit with only a sentinel species cannot be confirmed", !c.buttons.includes("Species is right"), JSON.stringify(c.buttons));

  // Tap Can't tell.
  await press("Can't tell");
  c = await waitWho("White-tailed Deer");
  await fx.check("(2) tapping Can't tell moves on", !!c, c?.who);
  await fx.check("(2) no picture: only Open visit and Skip, no verdict buttons", !!c && c.buttons.includes("Skip") && c.buttons.includes("Open visit") && !c.buttons.includes("Not an animal"), JSON.stringify(c?.buttons));
  await fx.shot("no-picture");
  await page.keyboard.press("s");
  await fx.poll(async () => (await card())?.state.includes("Only skipped visits are left"), { timeout: 4000 });
  c = await card();
  await fx.check("(2) skipping writes nothing and leaves the skipped list", !!c && c.state.includes("Only skipped visits are left") && c.buttons.includes("Show skipped"), c?.state);
  await press("Show skipped");
  c = await waitWho("White-tailed Deer");
  await fx.check("(2) Show skipped brings it back", !!c);

  // ---- (3) a save that fails: the card stays -----------------------------------------------------------------------------------------------
  await openReview("?fail=alertsave");
  await press("Review camera alerts");
  await waitWho("Eastern Gray Squirrel");
  await page.keyboard.press("n");
  await fx.settle(900);
  c = await card();
  const failed = await toast();
  await fx.check("(3) a failed save keeps the same card and says so", !!c && c.who === "Eastern Gray Squirrel" && c.chips.includes("5 to go") && /wasn't saved/.test(failed), `${c?.who} | ${failed}`);

  // ---- (4) nothing to review -----------------------------------------------------------------------------------------------------------------
  await openReview("?alerts=empty");
  await press("Review camera alerts");
  await fx.poll(async () => (await card())?.state.includes("All caught up"), { timeout: 6000 });
  c = await card();
  await fx.check("(4) an empty queue says 'All caught up'", !!c && c.state.includes("All caught up"), c?.state);
  await fx.shot("empty");
  await press("Done");
  await fx.settle(400);
  await fx.check("(4) Done returns to the check-up", (await card()) === null);
});
