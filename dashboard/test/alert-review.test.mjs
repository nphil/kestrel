// The rules of the camera-alert review (src/alert-review.ts): which keys and swipes mean which answer, when "Species is right" is offered,
// and the words of the per-camera summary. Run with: cd dashboard && npm test
import assert from "node:assert/strict";
import { test } from "node:test";
import { alertSummary, answerForKey, answerForSwipe, canSayRight, isConfirmable } from "../src/alert-review.ts";

test("only a real species can be confirmed as right; the sentinels and an unidentified animal cannot", () => {
  assert.equal(canSayRight({ species: "Raccoon" }), true);
  for (const species of ["not_animal", "unknown", "Unidentified animal", ""]) assert.equal(canSayRight({ species }), false, species);
  assert.equal(isConfirmable("Unidentified animal"), true, "the server accepts it; the screen offers Animal, species unknown instead");
  assert.equal(isConfirmable("not_animal"), false);
});

test("arrow keys mirror the swipes and letters name the rest; modifiers and other keys do nothing", () => {
  assert.deepEqual(["ArrowRight", "ArrowLeft", "ArrowUp", "ArrowDown", "a", "C", "o", "Enter", "1", "Escape"].map(answerForKey),
    ["right", "not_animal", "unknown", "skip", "animal", "change", "open", null, null, null]);
});

test("a swipe needs distance and a clear direction", () => {
  assert.equal(answerForSwipe(120, 10), "right");
  assert.equal(answerForSwipe(-120, -10), "not_animal");
  assert.equal(answerForSwipe(5, -140), "unknown");
  assert.equal(answerForSwipe(0, 140), "skip");
  assert.equal(answerForSwipe(30, 20), null, "too short");
  assert.equal(answerForSwipe(110, 100), null, "too diagonal to be sure");
});

test("the summary counts reviewed samples; zero definite verdicts is 'Not enough reviews', never 0%", () => {
  const base = { days: 30, allowed: 12, held: 5, reviewedAllowed: 0, notAnimalAllowed: 0, unknownAllowed: 0, confirmedHeld: 0 };
  assert.equal(alertSummary(undefined), null, "an older server sends nothing");
  assert.equal(alertSummary({ ...base, allowed: 0, held: 0 }), null);
  const none = alertSummary({ ...base, unknownAllowed: 3 });
  assert.equal(none.reviewed, "Not enough reviews");
  assert.equal(none.totals, "12 allowed · 5 held");
  assert.equal(none.unknown, "3 marked can't tell");
  const some = alertSummary({ ...base, reviewedAllowed: 8, notAnimalAllowed: 3, confirmedHeld: 1 });
  assert.equal(some.reviewed, "Of 8 reviewed alerts, 3 weren't animals");
  assert.equal(some.held, "1 held visit was confirmed as animals");
  assert.equal(alertSummary({ ...base, reviewedAllowed: 1, notAnimalAllowed: 1 }).reviewed, "Of 1 reviewed alert, 1 wasn't an animal");
});
