import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
    AlertChecker, DEBOUNCE_MS, EMBEDDING_VERSION, MAX_EXAMPLES, TRIAL_MAX_AGE_MS, VECTOR_DIM,
    buildCandidate, chooseExamples, dateKey, encodeVector, fitRidge, judgeTrial, parseVector, scoreVector, tallyTrial,
} from '../src/alert-checker.ts';
import { KestrelStore } from '../src/store.ts';

const DAY = 86_400_000;
const HOUR = 3_600_000;
// A moment exactly at noon UTC: where a "date" begins.
const NOON = Math.ceil((1_800_000_000_000 - 12 * HOUR) / DAY) * DAY + 12 * HOUR;
const CAMERA = '88';

// --- Synthetic vectors: real animals light up the first half of the 512 numbers, everything else the second half -------------------------------
function rng(seed) {
    let state = seed >>> 0;
    return () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 2 ** 32; };
}
const gauss = next => Math.sqrt(-2 * Math.log(1 - next())) * Math.cos(2 * Math.PI * next());
function sampleVector(next, real, noise = 0.3) {
    const vector = new Float32Array(VECTOR_DIM);
    for (let i = 0; i < VECTOR_DIM; i++) vector[i] = ((i < 256) === real ? 1 : 0) + noise * gauss(next);
    return vector;
}
function makeExamples(next, days, perClass, noise = 0.3) {
    const examples = [];
    for (let d = 0; d < days; d++) for (let i = 0; i < perClass; i++) for (const real of [true, false]) {
        examples.push({ id: `e${d}-${i}-${real ? 1 : 0}`, at: NOON - (days - d) * DAY + i * 60_000, positive: real, vector: sampleVector(next, real, noise) });
    }
    return examples;
}

// ------------------------------------------------------------------------------------------------------------------------------------------
// The maths
// ------------------------------------------------------------------------------------------------------------------------------------------

test('the ridge fit gives the hand-worked answer on two points', () => {
    // (1,0) is +1 and (0,1) is -1: centred and scaled they are (0.707,-0.707) and its opposite; the weights are (sqrt2/3, -sqrt2/3), the intercept 0.
    const model = fitRidge([[1, 0], [0, 1]], [true, false]);
    assert.ok(model);
    assert.ok(Math.abs(model.weights[0] - Math.SQRT2 / 3) < 1e-9);
    assert.ok(Math.abs(model.weights[1] + Math.SQRT2 / 3) < 1e-9);
    assert.ok(Math.abs(model.bias) < 1e-9);
    assert.ok(Math.abs(scoreVector(model, [1, 0]) - 2 / 3) < 1e-9);
    assert.ok(Math.abs(scoreVector(model, [0, 1]) + 2 / 3) < 1e-9);
});

test('a fit needs both classes, and a vector of the wrong size scores nothing', () => {
    assert.equal(fitRidge([[1, 0], [0, 1]], [true, true]), null);
    assert.equal(fitRidge([], []), null);
    const model = fitRidge([[1, 0], [0, 1]], [true, false]);
    assert.equal(scoreVector(model, [1, 0, 0]), null);
    // A vector equal to the training mean has nothing left after centring: it scores the intercept, not NaN.
    assert.equal(scoreVector(model, [0.5, 0.5]), model.bias);
});

test('only an exact 512 x float32 little-endian vector with real numbers in it is a vector', () => {
    const good = encodeVector(new Float32Array(VECTOR_DIM).fill(0.25));
    assert.equal(parseVector(good)?.length, VECTOR_DIM);
    assert.equal(parseVector(good.subarray(0, good.length - 4)), null);
    assert.equal(parseVector(Buffer.concat([good, Buffer.alloc(4)])), null);
    assert.equal(parseVector(new Uint8Array(VECTOR_DIM * 4)), null, 'all zeros');
    const nan = Buffer.from(good); nan.writeFloatLE(NaN, 8);
    assert.equal(parseVector(nan), null);
    const infinite = Buffer.from(good); infinite.writeFloatLE(Infinity, 8);
    assert.equal(parseVector(infinite), null);
    assert.equal(parseVector(undefined), null);
    // A view into the middle of a bigger buffer reads at its own offset.
    const padded = Buffer.concat([Buffer.from([1, 2, 3]), good]);
    assert.equal(parseVector(padded.subarray(3))?.[5], 0.25);
});

test('a date runs from noon UTC to the next noon UTC, and a date keeps at most 4 of each class, 192 overall', () => {
    assert.equal(dateKey(NOON), dateKey(NOON + DAY - 1));
    assert.equal(dateKey(NOON - 1) + 1, dateKey(NOON));
    const next = rng(3);
    const crowded = Array.from({ length: 10 }, (_, i) => ({ id: `c${i}`, at: NOON + i * 1000, positive: true, vector: sampleVector(next, true) }));
    assert.deepEqual(chooseExamples(crowded).map(example => example.id), ['c9', 'c8', 'c7', 'c6'], 'the newest four of the date');
    const many = makeExamples(next, 60, 4);
    assert.equal(many.length, 480);
    const kept = chooseExamples(many);
    assert.equal(kept.length, MAX_EXAMPLES);
    assert.equal(kept[0].at >= kept[kept.length - 1].at, true);
});

test('a candidate is fitted on the older dates and its threshold is the lowest real score on the held-out newest dates', () => {
    const next = rng(11);
    const examples = makeExamples(next, 20, 3);
    const built = buildCandidate(examples);
    assert.ok('candidate' in built);
    const { candidate } = built;
    assert.equal(candidate.calibration.dates, 5, 'a quarter of 20 dates');
    assert.equal(candidate.fit.dates, 15);
    const newestDates = new Set([...new Set(examples.map(example => dateKey(example.at)))].sort((a, b) => a - b).slice(-5));
    const heldOut = examples.filter(example => newestDates.has(dateKey(example.at)));
    const realScores = heldOut.filter(example => example.positive).map(example => scoreVector(candidate.model, example.vector));
    assert.equal(candidate.threshold, Math.min(...realScores));
    assert.equal(candidate.calibration.real, 15);
    assert.equal(candidate.calibration.notAnimal, 15);
    assert.equal(heldOut.filter(example => example.positive).every(example => !(scoreVector(candidate.model, example.vector) < candidate.threshold)), true, 'nothing real in the held-out dates is held back');
    assert.ok(candidate.calibration.heldShare >= 0.3);
});

test('a candidate is refused when there is too little, too few dates, a tiny held-out cohort, or no way to hold enough', () => {
    const next = rng(5);
    assert.equal(buildCandidate([]).skip, 'too_few_dates');
    assert.equal(buildCandidate(makeExamples(next, 6, 4)).skip, 'too_few_dates');
    assert.equal(buildCandidate(makeExamples(next, 12, 1)).skip, 'too_few_examples');
    const oneClass = makeExamples(next, 20, 3).filter(example => example.positive);
    assert.equal(buildCandidate(oneClass).skip, 'too_few_examples');
    // 12 dates: 9 to fit with 3 of each class, 3 held out with only 2 of each class (< 10).
    const thin = makeExamples(next, 12, 3).filter(example => dateKey(example.at) < dateKey(NOON) - 3 || example.id.split('-')[1] !== '2');
    assert.equal(buildCandidate(thin).skip, 'tiny_calibration');
    // Pictures that say nothing about the label: a threshold that lets every real one through holds back almost nothing.
    const noise = makeExamples(next, 20, 3).map(example => ({ ...example, vector: sampleVector(next, true, 1) }));
    assert.equal(buildCandidate(noise).skip, 'cannot_hold_enough');
});

test('a trial passes on 30 + 30 answers over 10 dates with no miss and 30% held, fails on one miss, and expires after 60 days', () => {
    const sample = (day, real, held) => ({ at: NOON + day * DAY, real, held });
    const good = [];
    for (let i = 0; i < 30; i++) { good.push(sample(i % 10, true, false)); good.push(sample(i % 10, false, i % 2 === 0)); }
    const tally = tallyTrial(good);
    assert.deepEqual({ real: tally.real, notAnimal: tally.notAnimal, dates: tally.dates, misses: tally.misses, heldFalse: tally.heldFalse }, { real: 30, notAnimal: 30, dates: 10, misses: 0, heldFalse: 15 });
    assert.equal(judgeTrial(tally, NOON, NOON + 11 * DAY), 'pass');
    assert.equal(judgeTrial(tallyTrial([...good, sample(3, true, true)]), NOON, NOON + 11 * DAY), 'fail', 'one real animal held back ends it');
    assert.equal(judgeTrial(tallyTrial(good.slice(2)), NOON, NOON + 11 * DAY), 'wait', '29 of one class');
    assert.equal(judgeTrial(tallyTrial(good.map(item => ({ ...item, at: NOON + (item.at - NOON) % (9 * DAY) }))), NOON, NOON + 11 * DAY), 'wait', 'only 9 dates');
    assert.equal(judgeTrial(tallyTrial(good.map(item => ({ ...item, held: false }))), NOON, NOON + 11 * DAY), 'wait', 'nothing held back is worthless');
    assert.equal(judgeTrial(tallyTrial(good.slice(2)), NOON, NOON + TRIAL_MAX_AGE_MS), 'expired');
});

// ------------------------------------------------------------------------------------------------------------------------------------------
// The checker against a real store
// ------------------------------------------------------------------------------------------------------------------------------------------

function visit(id, at, extra = {}) {
    return {
        id, camera: { id: CAMERA, name: 'Backyard' }, kind: 'seen', startedAt: at, species: 'Raccoon', grp: 'mammal', status: 'auto', score: 0.8,
        snapshot: `media/snap/${id}.jpg`, crop: `media/crop/${id}.jpg`, clip: { state: 'none', expectedReadyAt: null }, heard: null, audio: null, suggestions: [],
        firstEver: false, muted: false, notify: true, seenAlert: { allowed: true, reason: 'allowed' }, ...extra,
    };
}
const files = id => ({ snapshotFile: `/m/snap/${id}.jpg`, cropFile: `/m/crop/${id}.jpg` });

// Counts the turns the event loop gets: it only turns when the code under test hands control back.
function spinLoop() {
    let turns = 0;
    let running = true;
    const spin = () => { turns++; if (running) setImmediate(spin); };
    setImmediate(spin);
    return { stop: () => { running = false; return turns; } };
}

// A person's answer on a visit: the visit row takes the verdict and the correction row records which picture revision they looked at.
function label(store, id, real, revision = 0, species = 'Raccoon') {
    const current = store.getVisit(id);
    const updated = { ...current, status: real ? 'confirmed' : 'not_animal', species: real ? species : 'not_animal' };
    const raw = store.getRawVisit(id);
    const correctionId = store.recordCorrection(updated, 'Raccoon', updated.species, false, raw.snapshot_file, raw.crop_file, revision);
    store.saveVisit(updated, { lastCorrectionId: correctionId });
    return correctionId;
}

function addLabelled(store, { id, at, real, vector, revision = 0, camera = CAMERA }) {
    store.saveVisit(visit(id, at, { camera: { id: camera, name: 'Backyard' } }), files(id));
    const correctionId = label(store, id, real, revision);
    if (vector) store.putVector(id, EMBEDDING_VERSION, 0, encodeVector(vector), at);
    return correctionId;
}

async function withChecker(run) {
    const directory = await mkdtemp(join(tmpdir(), 'kestrel-checker-test-'));
    const path = join(directory, 'kestrel.sqlite');
    const store = new KestrelStore(path);
    const ctx = { store, path, modes: {}, published: [], embedCalls: [], warnings: [], embedder: async () => undefined, now: NOON };
    ctx.build = target => new AlertChecker({
        store: target, mode: id => ctx.modes[id] ?? 'auto', cameraName: id => `Camera ${id}`, warn: message => ctx.warnings.push(message),
        embed: async file => { ctx.embedCalls.push(file); return ctx.embedder(file); }, publish: notice => ctx.published.push(notice),
    });
    ctx.checker = ctx.build(store);
    try { await run(ctx); } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
}

// 30 days of labelled history (3 real + 3 not-animal a day) -> a trial -> 12 days of new answers scored by the trial -> an active model.
async function activate(ctx, { camera = CAMERA, trialDays = 12 } = {}) {
    const { store, checker } = ctx;
    const next = rng(21);
    for (let d = 1; d <= 30; d++) for (let i = 0; i < 3; i++) for (const real of [true, false]) {
        addLabelled(store, { id: `h${d}-${i}-${real ? 1 : 0}`, at: NOON - d * DAY + i * 60_000, real, vector: sampleVector(next, real), camera });
    }
    store.markCheckerDirty(camera, NOON - 31 * DAY);
    await checker.tick(NOON);
    assert.equal(checker.summary(camera, NOON).state, 'trial');
    let last = NOON;
    for (let d = 1; d <= trialDays; d++) for (let i = 0; i < 3; i++) for (const real of [true, false]) {
        const at = NOON + d * DAY + i * 60_000;
        let vector = sampleVector(next, real);
        let picture = encodeVector(vector);
        // A real animal the frozen model would have held back is a miss; keep drawing until it is not one (the trial's job is to find these).
        while (real && checker.evaluate(camera, picture).results[0].held) { vector = sampleVector(next, real); picture = encodeVector(vector); }
        const id = `t${d}-${i}-${real ? 1 : 0}`;
        ingest(ctx, { id, at, picture, camera });
        label(store, id, real);
        checker.afterVerdict(id, camera, 1, at + 5_000);
        last = at + 5_000;
    }
    ctx.now = last + 2 * DEBOUNCE_MS;
    await checker.tick(ctx.now);
}

// What main.ts does for a new visit: decide, save, record.
function ingest(ctx, { id, at, picture, camera = CAMERA, alert = { allowed: true, reason: 'allowed' } }) {
    const { alert: final, decision } = ctx.checker.decide(alert, camera, picture);
    ctx.store.saveVisit(visit(id, at, { camera: { id: camera, name: 'Backyard' }, seenAlert: final, notify: final.allowed }), files(id));
    ctx.checker.record(id, camera, at, decision, picture, at);
    return { final, decision };
}

test('a picture replacement moves the revision on, drops the old vector, learned example and scores, and keeps the old answer from counting', async () => {
    await withChecker(async ({ store }) => {
        const next = rng(1);
        const id = 'v1';
        const correctionId = addLabelled(store, { id, at: NOON - DAY, real: true, vector: sampleVector(next, true) });
        store.addEmbedding(correctionId, CAMERA, 'Raccoon', 'Raccoon', Buffer.from([1, 2, 3, 4]));
        store.putCheckerResults([{ visitId: id, modelId: 'm1', cameraId: CAMERA, outcome: 'scored', score: 0.5, held: false, cropRevision: 0, at: NOON }]);
        assert.equal(store.checkerExamples(CAMERA, EMBEDDING_VERSION, NOON, 10).length, 1);

        const revision = store.beginCropReplacement(id, NOON);
        assert.equal(revision, 1);
        assert.deepEqual(store.cropState(id), { revision: 1, pending: true });
        assert.equal(store.getVector(id, EMBEDDING_VERSION), undefined);
        assert.equal(store.learningExamples(CAMERA, 'Raccoon').length, 0);
        assert.equal(store.checkerResultsFor(id)[0].outcome, 'changed_photo');
        assert.equal(store.getCheckerCamera(CAMERA).dirtyRevision > 0, true);
        assert.equal(store.checkerExamples(CAMERA, EMBEDDING_VERSION, NOON, 10).length, 0);

        // While it is pending nothing new is kept for the visit; once it is finished the new picture's own vector is.
        assert.equal(store.putVector(id, EMBEDDING_VERSION, 1, encodeVector(sampleVector(next, true)), NOON), false);
        store.finishCropReplacement(id, 1, NOON, { version: EMBEDDING_VERSION, vector: encodeVector(sampleVector(next, true)) });
        assert.deepEqual(store.cropState(id), { revision: 1, pending: false });
        assert.equal(store.getVector(id, EMBEDDING_VERSION).revision, 1);
        // The old answer was given on revision 0: it still does not count for revision 1.
        assert.equal(store.checkerExamples(CAMERA, EMBEDDING_VERSION, NOON, 10).length, 0);
        label(store, id, true, 1);
        assert.equal(store.checkerExamples(CAMERA, EMBEDDING_VERSION, NOON, 10).length, 1, 'an answer on the new picture does');
    });
});

test('a vector made from a picture that was replaced while the model was working is thrown away', async () => {
    await withChecker(async ctx => {
        const { store, checker } = ctx;
        addLabelled(store, { id: 'v1', at: NOON - DAY, real: true });
        store.markCheckerDirty(CAMERA, NOON - DAY);
        ctx.embedder = async () => {
            store.beginCropReplacement('v1', NOON);
            return encodeVector(sampleVector(rng(2), true));
        };
        await checker.tick(NOON);
        assert.equal(ctx.embedCalls.length, 1);
        assert.equal(store.getVector('v1', EMBEDDING_VERSION), undefined, 'the old picture\'s vector is not stored for the new revision');
        assert.deepEqual(store.cropState('v1'), { revision: 1, pending: true });
    });
});

test('a replacement cut short by a restart is settled on start: not pending, a new revision, dirty, and the vector is made again from the file', async () => {
    await withChecker(async ctx => {
        const { store } = ctx;
        addLabelled(store, { id: 'v1', at: NOON - DAY, real: true, vector: sampleVector(rng(4), true) });
        store.beginCropReplacement('v1', NOON - 1000);
        label(store, 'v1', true, 1);
        assert.equal(store.checkerBackfill(CAMERA, EMBEDDING_VERSION, NOON, 10).length, 0, 'not while pending');
        const restarted = ctx.build(store);
        restarted.start(NOON);
        assert.deepEqual(store.cropState('v1'), { revision: 1, pending: false });
        assert.equal(store.checkerBackfill(CAMERA, EMBEDDING_VERSION, NOON, 10)[0].needsVector, true);
        ctx.embedder = async () => encodeVector(sampleVector(rng(5), true));
        await restarted.tick(NOON + DEBOUNCE_MS + 1);
        assert.equal(store.getVector('v1', EMBEDDING_VERSION).revision, 1);
        assert.equal(store.checkerExamples(CAMERA, EMBEDDING_VERSION, NOON, 10).length, 1);
    });
});

test('what counts as a labelled example: the latest answer, on the revision it was given on, same camera and same version', async () => {
    await withChecker(async ({ store }) => {
        const next = rng(8);
        const vector = () => sampleVector(next, true);
        const examples = () => store.checkerExamples(CAMERA, EMBEDDING_VERSION, NOON, 50).map(example => [example.id, example.real]);
        addLabelled(store, { id: 'twice', at: NOON - DAY, real: true, vector: vector() });
        const second = label(store, 'twice', false);
        assert.deepEqual(examples(), [['twice', false]], 'the latest answer, once');
        // Undo: the second answer goes and the visit returns to the first.
        store.deleteCorrection(second);
        store.saveVisit({ ...store.getVisit('twice'), status: 'confirmed', species: 'Raccoon' });
        assert.deepEqual(examples(), [['twice', true]]);

        addLabelled(store, { id: 'unbound', at: NOON - 2 * DAY, real: true, vector: vector(), revision: -1 });
        addLabelled(store, { id: 'stale', at: NOON - 3 * DAY, real: true, vector: vector(), revision: 4 });
        const historical = addLabelled(store, { id: 'historical', at: NOON - 4 * DAY, real: true, vector: vector() });
        store.db.prepare('UPDATE corrections SET crop_revision=NULL WHERE id=?').run(historical);
        addLabelled(store, { id: 'elsewhere', at: NOON - 5 * DAY, real: true, vector: vector(), camera: '104' });
        addLabelled(store, { id: 'no-vector', at: NOON - 6 * DAY, real: true });
        store.saveVisit(visit('unjudged', NOON - 7 * DAY), files('unjudged'));
        store.putVector('unjudged', EMBEDDING_VERSION, 0, encodeVector(vector()), NOON);
        store.saveVisit(visit('no-crop', NOON - 8 * DAY), { snapshotFile: '/s.jpg' });
        const ids = examples().map(([id]) => id).sort();
        assert.deepEqual(ids, ['historical', 'twice'], 'only the answer given on the picture\'s own revision, and one from before revisions existed');
        assert.equal(store.checkerExamples(CAMERA, 'another-version', NOON, 50).length, 0);
        assert.equal(store.checkerExamples('104', EMBEDDING_VERSION, NOON, 50).length, 1);
        assert.equal(store.checkerExamples(CAMERA, EMBEDDING_VERSION, NOON + 100 * DAY, 50).length, 0, 'older than 90 days');
    });
});

test('labelled pictures get their vector from the crop file, six model calls at a time, and a named species also gets its example', async () => {
    await withChecker(async ctx => {
        const { store, checker } = ctx;
        const next = rng(9);
        for (let i = 0; i < 8; i++) addLabelled(store, { id: `v${i}`, at: NOON - (i + 1) * DAY, real: i % 2 === 0 });
        // One with a vector already but no learned example: needs no model call at all.
        addLabelled(store, { id: 'have', at: NOON - 20 * DAY, real: true, vector: sampleVector(next, true) });
        store.markCheckerDirty(CAMERA, NOON - DAY);
        ctx.embedder = async () => encodeVector(sampleVector(next, true));
        const loop = spinLoop();
        await checker.tick(NOON);
        const turns = loop.stop();
        assert.equal(ctx.embedCalls.length, 6, 'a bounded number of model calls per pass');
        assert.equal(store.getCheckerCamera(CAMERA).processedRevision < store.getCheckerCamera(CAMERA).dirtyRevision, true, 'more to do');
        assert.ok(turns >= 3, 'the event loop got turns while it worked');
        await checker.tick(NOON + 1);
        assert.equal(ctx.embedCalls.length, 8);
        assert.equal(store.checkerBackfill(CAMERA, EMBEDDING_VERSION, NOON, 50).length, 0);
        assert.equal(store.learningExamples(CAMERA, 'Raccoon').length, 5, 'the 4 real ones and the one that already had a vector');
        assert.equal(ctx.embedCalls.every(file => file.startsWith('/m/crop/')), true);
    });
});

test('a camera that is Off still has its named-species pictures made ready for the live labeller, and nothing else is fetched or fitted', async () => {
    await withChecker(async ctx => {
        const { store, checker } = ctx;
        const next = rng(10);
        ctx.modes[CAMERA] = 'off';
        for (let i = 0; i < 6; i++) addLabelled(store, { id: `o${i}`, at: NOON - (i + 1) * DAY, real: i % 2 === 0 });
        store.markCheckerDirty(CAMERA, NOON - DAY);
        ctx.embedder = async () => encodeVector(sampleVector(next, true));
        await checker.tick(NOON);
        assert.equal(ctx.embedCalls.length, 3, 'only the three that name a species');
        assert.equal(store.learningExamples(CAMERA, 'Raccoon').length, 3);
        assert.equal(store.getVector('o1', EMBEDDING_VERSION), undefined, 'a not-an-animal picture is not fetched for a camera that is Off');
        assert.equal(store.getCheckerCamera(CAMERA).processedRevision, store.getCheckerCamera(CAMERA).dirtyRevision);
        assert.equal(checker.summary(CAMERA, NOON).state, 'off');
    });
});

test('a degraded model is left alone for a minute and the camera stays dirty; a picture that is gone is skipped', async () => {
    await withChecker(async ctx => {
        const { store, checker } = ctx;
        addLabelled(store, { id: 'v1', at: NOON - DAY, real: true });
        addLabelled(store, { id: 'v2', at: NOON - 2 * DAY, real: false });
        store.markCheckerDirty(CAMERA, NOON - DAY);
        ctx.embedder = async () => undefined;
        await checker.tick(NOON);
        assert.equal(ctx.embedCalls.length, 1);
        await checker.tick(NOON + 30_000);
        assert.equal(ctx.embedCalls.length, 1, 'not again within the minute');
        assert.equal(store.getCheckerCamera(CAMERA).processedRevision < store.getCheckerCamera(CAMERA).dirtyRevision, true);
        ctx.embedder = async () => { throw new Error('model crashed'); };
        await checker.tick(NOON + 61_000);
        assert.equal(ctx.embedCalls.length, 2);
        ctx.embedder = async file => file.includes('v1') ? null : encodeVector(sampleVector(rng(6), false));
        await checker.tick(NOON + 130_000);
        assert.equal(store.getVector('v2', EMBEDDING_VERSION)?.revision, 0);
        assert.equal(store.getVector('v1', EMBEDDING_VERSION), undefined, 'a missing file has no vector');
        const before = ctx.embedCalls.length;
        store.markCheckerDirty(CAMERA, NOON);
        await checker.tick(NOON + 200_000);
        assert.equal(ctx.embedCalls.length, before, 'and is not asked about again');
        assert.equal(store.getCheckerCamera(CAMERA).processedRevision, store.getCheckerCamera(CAMERA).dirtyRevision);
    });
});

test('a pass waits for the camera to be quiet for ten seconds, so an undo can land first', async () => {
    await withChecker(async ctx => {
        addLabelled(ctx.store, { id: 'v1', at: NOON - DAY, real: true });
        ctx.embedder = async () => encodeVector(sampleVector(rng(2), true));
        ctx.store.markCheckerDirty(CAMERA, NOON);
        await ctx.checker.tick(NOON + DEBOUNCE_MS - 1);
        assert.equal(ctx.embedCalls.length, 0);
        await ctx.checker.tick(NOON + DEBOUNCE_MS);
        assert.equal(ctx.embedCalls.length, 1);
    });
});

test('learning from history starts a trial; passing it turns the checker on once, and from then on it holds back what looks like a false alarm', async () => {
    await withChecker(async ctx => {
        const { checker } = ctx;
        await activate(ctx);
        const summary = checker.summary(CAMERA, ctx.now);
        assert.equal(summary.state, 'active');
        assert.equal(summary.passedOn.real >= 30 && summary.passedOn.notAnimal >= 30 && summary.passedOn.dates >= 10, true);
        assert.deepEqual(ctx.published.map(notice => notice.kind), ['activated'], 'one notice, no repeats');
        assert.equal(ctx.published[0].camera.name, 'Camera 88');
        assert.equal(ctx.published[0].passed.real >= 30, true);

        const next = rng(99);
        const hold = ingest(ctx, { id: 'new-false', at: ctx.now + 1000, picture: encodeVector(sampleVector(next, false)) });
        assert.deepEqual(hold.final, { allowed: false, reason: 'checker' });
        assert.equal(hold.decision.hold, true);
        let allowedCount = 0;
        for (let i = 0; i < 10; i++) {
            const result = ingest(ctx, { id: `new-real-${i}`, at: ctx.now + 2000 + i, picture: encodeVector(sampleVector(next, true)) });
            if (result.final.allowed) allowedCount++;
        }
        assert.ok(allowedCount >= 7, `real animals are mostly let through (${allowedCount}/10)`);
        // What the model said is stored with the visit, for the trial of whatever replaces it and for a later look.
        const stored = ctx.store.checkerResultsFor('new-false');
        assert.equal(stored.some(row => row.outcome === 'scored' && row.held && typeof row.score === 'number'), true);
        assert.equal(ctx.store.getVisit('new-false').seenAlert.reason, 'checker');
        assert.equal(ctx.store.getVisit('new-false').notify, false);
        // Deciding, saving and answering never wait for the model, and never call it: the vector came with the visit's own picture.
        assert.equal(ctx.embedCalls.length, 0);
    });
});

test('Off, a muted species and a camera set to hold everything are never overridden or scored: the checker only ever adds a hold', async () => {
    await withChecker(async ctx => {
        const { checker, store } = ctx;
        await activate(ctx);
        const falseAlarm = encodeVector(sampleVector(rng(5), false));
        const already = ingest(ctx, { id: 'muted', at: ctx.now + 10, picture: falseAlarm, alert: { allowed: false, reason: 'muted' } });
        assert.deepEqual(already.final, { allowed: false, reason: 'muted' });
        assert.deepEqual(already.decision.results, []);
        ctx.modes[CAMERA] = 'off';
        const off = ingest(ctx, { id: 'off', at: ctx.now + 20, picture: falseAlarm });
        assert.deepEqual(off.final, { allowed: true, reason: 'allowed' });
        assert.equal(store.checkerResultsFor('off').length, 0);
        assert.ok(store.getVector('off', EMBEDDING_VERSION), 'the vector is still kept: the live labeller learns species from it');
        // Turning it off drops what it had; the notification Home Assistant shows is cleared.
        const notices = checker.reconcileModes(ctx.now + 30);
        assert.deepEqual(notices.map(notice => notice.kind), ['cleared']);
        assert.equal(checker.summary(CAMERA, ctx.now).state, 'off');
        ctx.modes[CAMERA] = 'auto';
        assert.equal(checker.summary(CAMERA, ctx.now).state, 'learning', 'back on, it has to learn and prove itself again');
        assert.equal(ingest(ctx, { id: 'after', at: ctx.now + 40, picture: falseAlarm }).final.allowed, true);
    });
});

test('the first confirmed real animal among the held alerts takes the checker off duty at once, and undoing the answer puts it back', async () => {
    await withChecker(async ctx => {
        const { checker, store } = ctx;
        await activate(ctx);
        const picture = encodeVector(sampleVector(rng(77), false));
        const held = ingest(ctx, { id: 'held', at: ctx.now + 1000, picture });
        assert.equal(held.final.reason, 'checker');
        ctx.published.length = 0;
        const answeredAt = ctx.now + 5000;
        const correctionId = label(store, 'held', true);
        const notice = checker.afterVerdict('held', CAMERA, correctionId, answeredAt);
        assert.equal(notice.kind, 'dropped_back');
        assert.equal(notice.visitId, 'held');
        assert.equal(checker.summary(CAMERA, answeredAt).state === 'active', false);
        assert.equal(checker.summary(CAMERA, answeredAt).droppedBack.reason, 'real_miss');
        assert.equal(ingest(ctx, { id: 'next', at: answeredAt + 1000, picture }).final.allowed, true, 'the next one goes through');
        assert.equal(store.getVisit('held').notify, false, 'nothing held back before is sent after the fact');
        assert.deepEqual(ctx.published, [], 'the caller publishes the notice, once');
        assert.equal(ctx.embedCalls.length, 0, 'an answer never waits for the model');

        // Undo: the answer is deleted, the visit is restored, and the same model is on duty again.
        store.deleteCorrection(correctionId);
        store.saveVisit({ ...store.getVisit('held'), status: 'auto', species: 'Raccoon' });
        const restored = checker.afterUndo(CAMERA, correctionId, answeredAt + 3000);
        assert.equal(restored.kind, 'cleared');
        assert.equal(checker.summary(CAMERA, answeredAt).state, 'active');
        assert.equal(ingest(ctx, { id: 'again', at: answeredAt + 4000, picture }).final.reason, 'checker');
        // An unrelated undo changes nothing.
        assert.equal(checker.afterUndo(CAMERA, 12345, answeredAt + 5000), undefined);
    });
});

test('an answer of not-an-animal, or an animal the checker let through, does not take it off duty', async () => {
    await withChecker(async ctx => {
        const { checker, store } = ctx;
        await activate(ctx);
        const next = rng(31);
        ingest(ctx, { id: 'held', at: ctx.now + 1000, picture: encodeVector(sampleVector(next, false)) });
        ingest(ctx, { id: 'through', at: ctx.now + 2000, picture: encodeVector(sampleVector(next, true)) });
        assert.equal(store.getVisit('through').seenAlert.reason, 'allowed');
        assert.equal(checker.afterVerdict('held', CAMERA, label(store, 'held', false), ctx.now + 5000), undefined);
        assert.equal(checker.afterVerdict('through', CAMERA, label(store, 'through', true), ctx.now + 6000), undefined);
        assert.equal(checker.summary(CAMERA, ctx.now).state, 'active');
    });
});

test('a trial that holds back a real animal fails at once, its scores are forgotten, and it is not turned on', async () => {
    await withChecker(async ctx => {
        const { checker, store } = ctx;
        const next = rng(41);
        for (let d = 1; d <= 30; d++) for (let i = 0; i < 3; i++) for (const real of [true, false]) {
            addLabelled(store, { id: `h${d}-${i}-${real ? 1 : 0}`, at: NOON - d * DAY + i * 60_000, real, vector: sampleVector(next, real) });
        }
        store.markCheckerDirty(CAMERA, NOON - 31 * DAY);
        await checker.tick(NOON);
        assert.equal(checker.summary(CAMERA, NOON).state, 'trial');
        const firstTrial = JSON.parse(store.getCheckerCamera(CAMERA).state).trial.id;
        // A real animal that looks like a false alarm to the frozen model.
        const result = ingest(ctx, { id: 'miss', at: NOON + DAY, picture: encodeVector(sampleVector(next, false)) });
        assert.equal(result.final.allowed, true, 'a trial never holds anything');
        assert.equal(store.checkerResultsFor('miss')[0].held, true);
        label(store, 'miss', true);
        checker.afterVerdict('miss', CAMERA, 1, NOON + DAY + 1000);
        await checker.tick(NOON + DAY + 20_000);
        assert.deepEqual(ctx.published, []);
        const summary = checker.summary(CAMERA, NOON + DAY);
        assert.notEqual(summary.state, 'active');
        assert.equal(store.checkerResultsFor('miss').some(row => row.modelId === firstTrial), false, 'what the failed model said is forgotten');
        assert.notEqual(JSON.parse(store.getCheckerCamera(CAMERA).state).trial?.id, firstTrial, 'a failed trial is never continued');
    });
});

test('the 192-example cap holds on 720 labelled pictures; the fit yields to the event loop and the saved state stays small', async () => {
    await withChecker(async ctx => {
        const { store, checker } = ctx;
        const next = rng(51);
        for (let d = 1; d <= 90; d++) for (let i = 0; i < 4; i++) for (const real of [true, false]) {
            addLabelled(store, { id: `h${d}-${i}-${real ? 1 : 0}`, at: NOON - d * DAY + i * 60_000, real, vector: sampleVector(next, real) });
        }
        assert.equal(store.checkerExamples(CAMERA, EMBEDDING_VERSION, NOON, 1500).length, 720);
        store.markCheckerDirty(CAMERA, NOON - 31 * DAY);
        const loop = spinLoop();
        const started = Date.now();
        await checker.tick(NOON);
        const turns = loop.stop();
        assert.ok(Date.now() - started < 20_000, 'a fit on the largest allowed set takes seconds, not minutes');
        const state = JSON.parse(store.getCheckerCamera(CAMERA).state);
        const used = state.trial.fit.real + state.trial.fit.notAnimal + state.trial.calibration.real + state.trial.calibration.notAnimal;
        assert.ok(used <= MAX_EXAMPLES, `${used} examples used`);
        assert.ok(JSON.stringify(state).length < 80_000, 'the state is a few tens of kilobytes');
        assert.ok(turns >= 2, `the event loop got ${turns} turns`);
    });
});

test('vectors and scores are kept for 90 days, go with their visit, and a new embedding version clears every model and old vector', async () => {
    await withChecker(async ctx => {
        const { store, checker } = ctx;
        const next = rng(61);
        addLabelled(store, { id: 'old', at: NOON - 91 * DAY, real: true, vector: sampleVector(next, true) });
        addLabelled(store, { id: 'new', at: NOON - DAY, real: true, vector: sampleVector(next, true) });
        store.putCheckerResults([{ visitId: 'old', modelId: 'm', cameraId: CAMERA, outcome: 'scored', score: 1, held: false, cropRevision: 0, at: NOON - 91 * DAY }]);
        store.pruneChecker(NOON);
        assert.equal(store.getVector('old', EMBEDDING_VERSION), undefined);
        assert.equal(store.checkerResultsFor('old').length, 0);
        assert.ok(store.getVector('new', EMBEDDING_VERSION));
        store.putCheckerResults([{ visitId: 'new', modelId: 'm', cameraId: CAMERA, outcome: 'scored', score: 1, held: false, cropRevision: 0, at: NOON - DAY }]);
        store.deleteVisitRow('new');
        assert.equal(store.getVector('new', EMBEDDING_VERSION), undefined, 'a deleted visit takes its vector with it');
        assert.equal(store.checkerResultsFor('new').length, 0);

        // A model built on another embedding version is dropped on start, with the vectors of that version.
        addLabelled(store, { id: 'other', at: NOON - 2 * DAY, real: true, vector: sampleVector(next, true) });
        store.db.prepare('UPDATE visit_vectors SET version=? WHERE visit_id=?').run('clip-768', 'other');
        store.saveCheckerState(CAMERA, JSON.stringify({ version: 'clip-768', active: { id: 'x' } }));
        checker.start(NOON);
        assert.equal(store.getVector('other', 'clip-768'), undefined);
        assert.equal(JSON.parse(store.getCheckerCamera(CAMERA).state).active, undefined);
    });
});

test('what a camera learned survives a restart: the same model is still on duty and the same trial still runs', async () => {
    await withChecker(async ctx => {
        await activate(ctx);
        const before = JSON.parse(ctx.store.getCheckerCamera(CAMERA).state);
        const restarted = ctx.build(ctx.store);
        restarted.start(ctx.now + 1000);
        assert.equal(restarted.summary(CAMERA, ctx.now).state, 'active');
        const picture = encodeVector(sampleVector(rng(3), false));
        assert.equal(restarted.evaluate(CAMERA, picture).hold, true);
        assert.equal(JSON.parse(ctx.store.getCheckerCamera(CAMERA).state).active.id, before.active.id);
    });
});

test('a score equal to the threshold is let through and only a lower one is held back; no vector means no hold', async () => {
    await withChecker(async ctx => {
        const flat = { dim: VECTOR_DIM, mean: new Array(VECTOR_DIM).fill(0), weights: new Array(VECTOR_DIM).fill(0), bias: 0.5 };
        ctx.store.saveCheckerState(CAMERA, JSON.stringify({ version: EMBEDDING_VERSION, active: { id: 'flat', threshold: 0.5, model: flat, trainedAt: NOON, startedAt: NOON, since: NOON, passed: { real: 30, notAnimal: 30, dates: 10, misses: 0, heldFalse: 20, heldShare: 0.6 }, replaced: false, fit: {}, calibration: {} } }));
        const checker = ctx.build(ctx.store);
        const picture = encodeVector(new Float32Array(VECTOR_DIM).fill(1));
        assert.equal(checker.evaluate(CAMERA, picture).hold, false, 'equal is not below');
        ctx.store.saveCheckerState(CAMERA, JSON.stringify({ version: EMBEDDING_VERSION, active: { id: 'flat', threshold: 0.51, model: flat, trainedAt: NOON, startedAt: NOON, since: NOON, passed: {}, replaced: false, fit: {}, calibration: {} } }));
        assert.equal(ctx.build(ctx.store).evaluate(CAMERA, picture).hold, true);
        const missing = ctx.build(ctx.store).evaluate(CAMERA, undefined);
        assert.equal(missing.hold, false);
        assert.deepEqual(missing.results.map(row => row.outcome), ['no_vector']);
        const broken = ctx.build(ctx.store).evaluate(CAMERA, new Uint8Array(10));
        assert.equal(broken.hold, false);
    });
});

test('a failed or nested transaction leaves nothing half-done', async () => {
    await withChecker(async ({ store }) => {
        addLabelled(store, { id: 'v1', at: NOON - DAY, real: true });
        assert.throws(() => store.transaction(() => {
            store.beginCropReplacement('v1', NOON);
            store.transaction(() => store.markCheckerDirty('other', NOON));
            throw new Error('boom');
        }), /boom/);
        assert.deepEqual(store.cropState('v1'), { revision: 0, pending: false });
        assert.equal(store.getCheckerCamera('other'), undefined);
        assert.equal(store.transaction(() => store.transaction(() => 7)), 7);
    });
});
