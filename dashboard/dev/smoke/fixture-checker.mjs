#!/usr/bin/env node
// The alert checker in the panel: what the camera-alerts check-up says about it per camera, the per-camera Auto / Off setting (saved, kept, and put back
// when a save fails), an older plugin that has none (no control, no line), and an answer about a picture that was replaced meanwhile (refused, the card
// is refreshed, the second answer is saved).
//   taskset -c 0-4,8-12 nice -n 15 node dev/smoke/fixture-checker.mjs [--size 390x844] [--theme flat-light]
// Needs `node dev/build.mjs` first. Screenshots go to /tmp/kestrel-checker (OUT=... changes it). The health, settings and visits come from dev/harness.ts.
process.env.OUT ??= "/tmp/kestrel-checker";
const { runSmoke } = await import("./lib/fixture.mjs");

const readRows = (deep) => [...deep(window.__panelRoot(), ".alert-list li")].filter((el) => window.__shown(el)).map((el) => (el.textContent ?? "").replace(/\s+/g, " ").trim());
const readCheckerLines = (deep) => [...deep(window.__panelRoot(), ".alert-list .checker")].filter((el) => window.__shown(el)).map((el) => `${el.dataset.state}: ${(el.textContent ?? "").replace(/\s+/g, " ").trim()}`);
/** The sheet's checker controls: one radio group per camera, the checked option and the text under it. */
const readControls = (deep) => deep(window.__panelRoot(), "kestrel-lu-segmented")
  .filter((el) => /alert checker$/.test(el.label ?? "") && window.__shown(el))
  .map((el) => ({ label: el.label, value: el.value, about: (el.nextElementSibling?.textContent ?? "").replace(/\s+/g, " ").trim() }));
const readToast = (deep) => deep(document, "kestrel-lu-toast, [role=status]").map((el) => (el.textContent ?? "").replace(/\s+/g, " ").trim()).join(" | ");
const readCard = (deep) => {
  const card = deep(window.__panelRoot(), "kestrel-alert-review").find((el) => window.__shown(el));
  return card ? (card.shadowRoot.querySelector(".who strong")?.textContent ?? "").replace(/\s+/g, " ").trim() : null;
};

await runSmoke("fixture-checker", async (fx) => {
  const { page } = fx;
  const calls = (type) => page.evaluate((wanted) => window.__ha.calls.filter((call) => call.type === wanted).map((call) => call.message), type);
  const openInsights = async (query = "") => {
    await fx.open(`/kestrel/insights${query}`);
    await fx.poll(() => fx.ev((deep) => deep(window.__panelRoot(), "kestrel-lu-button").some((b) => (b.label ?? "") === "Review camera alerts" && window.__shown(b))), { timeout: 12000 });
  };
  const openSettings = async () => {
    await page.getByRole("button", { name: "Settings" }).first().click({ timeout: 8000 });
    return fx.poll(async () => { const c = await fx.ev(readControls); return c.length ? c : null; }, { timeout: 8000 });
  };

  // ---- (1) the check-up says what each checker is doing ------------------------------------------------------------------------------------
  await openInsights();
  const lines = await fx.poll(async () => { const l = await fx.ev(readCheckerLines); return l.length >= 2 ? l : null; }, { timeout: 8000 }) ?? [];
  await fx.check("(1) a camera whose checker is on says what it passed", lines.some((l) => l.startsWith("active: Alert checker is on.") && l.includes("all 34 real animals let through and 19 of 41 false alarms held")), lines[0]);
  await fx.check("(1) a camera still learning says how far it is, never more than it needs", lines.some((l) => l.startsWith("learning: Alert checker is learning.") && l.includes("12 of 30 real and 30 of 30 not-an-animal answers so far")), lines[1]);
  const rows = await fx.ev(readRows);
  await fx.check("(1) a camera whose checker is off and that has no alert numbers has no row", rows.length === 2 && lines.length === 2, `${rows.length} rows, ${lines.length} lines`);
  await fx.shot("checkup");

  // ---- (2) the setting: Auto by default, saved, kept ---------------------------------------------------------------------------------------
  let controls = await openSettings() ?? [];
  const backyard = controls.find((c) => c.label === "Backyard alert checker");
  await fx.check("(2) every camera offers Auto / Off and starts on Auto", controls.length >= 3 && controls.every((c) => c.value === "auto"), JSON.stringify(controls.map((c) => c.value)));
  await fx.check("(2) Auto says it tests itself and tells you before holding anything back", !!backyard && /tests itself on new alerts, and only then holds them back/.test(backyard.about) && /switches itself off if it ever holds back a real animal/.test(backyard.about), backyard?.about);
  await fx.shot("settings");
  await page.getByRole("radiogroup", { name: "Backyard alert checker" }).getByRole("radio", { name: "Off" }).click({ timeout: 5000 });
  controls = await fx.poll(async () => { const c = await fx.ev(readControls); return c.find((x) => x.label === "Backyard alert checker")?.value === "off" ? c : null; }, { timeout: 5000 }) ?? [];
  await fx.poll(() => page.evaluate(() => window.__ha.calls.some((call) => call.type === "kestrel/settings/set" && call.answeredAt)), { timeout: 5000 });
  const saved = (await calls("kestrel/settings/set")).at(-1);
  await fx.check("(2) choosing Off for one camera saves that camera only", JSON.stringify(saved?.settings) === JSON.stringify({ seenCheckerModes: { 88: "off" } }), JSON.stringify(saved));
  await fx.check("(2) Off says nothing is held back, the other cameras stay on Auto", controls.find((c) => c.label === "Backyard alert checker")?.about === "Nothing is held back by the checker on this camera." && controls.filter((c) => c.value === "auto").length === controls.length - 1, JSON.stringify(controls.map((c) => c.value)));
  await openInsights();
  controls = await openSettings() ?? [];
  await fx.check("(2) the choice is still there after a reload", controls.find((c) => c.label === "Backyard alert checker")?.value === "off", JSON.stringify(controls.map((c) => c.value)));

  // ---- (3) a save that fails puts the choice back --------------------------------------------------------------------------------------------
  await openInsights("?fail=settingsave");
  controls = await openSettings() ?? [];
  await page.getByRole("radiogroup", { name: "Back Door alert checker" }).getByRole("radio", { name: "Off" }).click({ timeout: 5000 });
  await fx.settle(900);
  controls = await fx.ev(readControls);
  const problem = await fx.ev((deep) => deep(window.__panelRoot(), ".problem").map((el) => (el.textContent ?? "").replace(/\s+/g, " ").trim()).join(" | "));
  await fx.check("(3) a failed save leaves the choice as it was and says nothing was changed", controls.find((c) => c.label === "Back Door alert checker")?.value === "auto" && /alert checker setting couldn't be saved\. Nothing was changed\./.test(problem), problem);

  // ---- (4) a plugin that predates the checker --------------------------------------------------------------------------------------------------
  await openInsights("?checker=none");
  const none = await fx.ev(readCheckerLines);
  controls = await openSettings() ?? [];
  const settingsText = await fx.ev((deep) => (deep(window.__panelRoot(), "kestrel-settings-sheet")[0]?.shadowRoot?.textContent ?? "").replace(/\s+/g, " "));
  await fx.check("(4) an older plugin gets no checker line and no checker control", none.length === 0 && controls.length === 0 && !/Alert checker/.test(settingsText ?? ""), `${none.length} lines, ${controls.length} controls`);

  // ---- (5) an answer about a picture that was replaced meanwhile --------------------------------------------------------------------------------
  await openInsights();
  await page.getByRole("button", { name: "Review camera alerts" }).first().click({ timeout: 5000 });
  await fx.poll(async () => (await fx.ev(readCard)) === "Eastern Gray Squirrel", { timeout: 6000 });
  await page.keyboard.press("ArrowRight");
  await fx.poll(async () => (await fx.ev(readCard)) === "Unidentified animal", { timeout: 6000 });
  const confirm = (await calls("kestrel/visit/confirm")).at(-1);
  await fx.check("(5) an answer names the picture revision the person looked at", confirm?.visit_id === "fx-alert-1" && confirm?.crop_revision === 1, JSON.stringify(confirm));

  await openInsights("?stale=picture");
  await page.getByRole("button", { name: "Review camera alerts" }).first().click({ timeout: 5000 });
  await fx.poll(async () => (await fx.ev(readCard)) === "Eastern Gray Squirrel", { timeout: 6000 });
  await page.keyboard.press("n");
  await fx.settle(900);
  const refused = await fx.ev(readToast);
  await fx.check("(5) the refused answer keeps the card and says the picture changed", (await fx.ev(readCard)) === "Eastern Gray Squirrel" && /The picture changed while you were answering/.test(refused), refused);
  await fx.shot("picture-changed");
  await page.keyboard.press("n");
  await fx.poll(async () => (await fx.ev(readCard)) === "Unidentified animal", { timeout: 6000 });
  const answers = (await calls("kestrel/visit/correct")).filter((message) => message.visit_id === "fx-alert-1");
  await fx.check("(5) the card was refreshed, so the second answer names the new revision and is saved", answers.length === 2 && answers[0].crop_revision === 1 && answers[1].crop_revision === 2, JSON.stringify(answers.map((a) => a.crop_revision)));
});
