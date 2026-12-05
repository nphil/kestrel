// A visit's picture keeps one link from response to response (src/urls.ts), except when the server replaced the picture
// (its `cropRevision` moved on): then the next response's link must be used, or the old photo stays on screen.
//   cd dashboard && npm test
import assert from "node:assert/strict";
import { test } from "node:test";
import { asVisit, isStalePicture } from "../src/api.ts";
import { forgetStableUrls } from "../src/urls.ts";

const visit = (revision, sig, extra = {}) => ({ id: "v-1", snapshot: `/api/kestrel/media/snapshot/v-1?authSig=${sig}`, crop: `/api/kestrel/media/crop/v-1?authSig=${sig}`, clip: { state: "none" }, cropRevision: revision, ...extra });

test("an unchanged picture keeps the link first seen, so the browser does not fetch it again", () => {
  forgetStableUrls();
  assert.equal(asVisit(visit(1, "a")).crop, "/api/kestrel/media/crop/v-1?authSig=a");
  assert.equal(asVisit(visit(1, "b")).crop, "/api/kestrel/media/crop/v-1?authSig=a");
});

test("a replaced picture takes the new response's links, and later responses keep those", () => {
  forgetStableUrls();
  asVisit(visit(1, "a"));
  const replaced = asVisit(visit(2, "b"));
  assert.equal(replaced.crop, "/api/kestrel/media/crop/v-1?authSig=b");
  assert.equal(replaced.snapshot, "/api/kestrel/media/snapshot/v-1?authSig=b");
  assert.equal(asVisit(visit(2, "c")).crop, "/api/kestrel/media/crop/v-1?authSig=b");
});

test("a server that sends no revision (an older plugin) behaves as before", () => {
  forgetStableUrls();
  asVisit(visit(undefined, "a"));
  assert.equal(asVisit(visit(undefined, "b")).crop, "/api/kestrel/media/crop/v-1?authSig=a");
});

test("only the server's conflict answer is taken for a changed picture", () => {
  assert.equal(isStalePicture(Object.assign(new Error("Kestrel returned HTTP 409"), { code: "conflict" })), true);
  for (const error of [new Error("x"), Object.assign(new Error("x"), { code: "not_found" }), null, undefined, "conflict", { code: "conflicts" }]) assert.equal(isStalePicture(error), false, String(error));
});
