import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isConfirmableSpecies } from '../src/seen.ts';
import { KestrelStore } from '../src/store.ts';

const NOW = 1_800_000_000_000;
const DAY = 86_400_000;

function visit(id, startedAt, extra = {}) {
    return {
        id, camera: { id: '88', name: 'Backyard' }, kind: 'seen', startedAt, species: 'Raccoon', grp: 'mammal', status: 'auto', score: 0.8,
        snapshot: null, crop: null, clip: { state: 'none', expectedReadyAt: null }, heard: null, audio: null, suggestions: [],
        firstEver: false, muted: false, notify: true, seenAlert: { allowed: true, reason: 'allowed' }, ...extra,
    };
}
const held = { allowed: false, reason: 'camera_off' };
const media = { snapshotFile: '/s.jpg', cropFile: '/c.jpg' };

async function withStore(run) {
    const directory = await mkdtemp(join(tmpdir(), 'kestrel-alert-review-'));
    const store = new KestrelStore(join(directory, 'kestrel.sqlite'));
    try { await run(store); } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
}
const queue = (store, cameraId) => store.listReview({ cameraId, now: NOW }).map(item => item.id);

test('the camera alert queue holds allowed and held visits with a picture, newest first, and nothing a person has judged', async () => {
    await withStore(store => {
        store.saveVisit(visit('allowed', NOW - 1000), media);
        store.saveVisit(visit('held', NOW - 2000, { seenAlert: held, notify: false }), media);
        store.saveVisit(visit('no-picture', NOW - 3000), {});
        store.saveVisit(visit('too-old', NOW - 61 * DAY), media);
        store.saveVisit(visit('legacy', NOW - 4000, { seenAlert: undefined }), { snapshotFile: '/s.jpg' });
        store.saveVisit({ ...visit('heard', NOW - 5000), kind: 'heard' }, media);
        assert.deepEqual(queue(store), ['allowed', 'held', 'legacy']);
        const first = store.listReview({ now: NOW })[0];
        assert.equal(first.crop, 'media/crop/allowed.jpg');
        assert.ok(!JSON.stringify(first).includes('/c.jpg'));
    });
});

test('only a current definite verdict removes a visit from the queue; edits and undo follow the latest status and species', async () => {
    await withStore(store => {
        const save = (id, status, species) => store.saveVisit(visit(id, NOW - 1000, { status, species }), media);
        save('confirmed', 'confirmed', 'Raccoon');
        save('corrected', 'corrected', 'Unidentified animal');
        save('rejected', 'not_animal', 'not_animal');
        save('unsure', 'unknown', 'unknown');
        save('bad-confirm', 'confirmed', 'not_animal');
        save('learned-sentinel', 'learned', 'not_animal');
        save('guess', 'learned', 'Raccoon');
        assert.deepEqual(queue(store).sort(), ['bad-confirm', 'guess', 'learned-sentinel']);
        // the same visit judged twice and then undone follows its latest state
        save('guess', 'confirmed', 'Raccoon');
        save('guess', 'not_animal', 'not_animal');
        assert.ok(!queue(store).includes('guess'));
        save('guess', 'learned', 'Raccoon');
        assert.ok(queue(store).includes('guess'));
    });
});

test('the camera id narrows the queue, the queue is bounded to 20, and the default review list is unchanged', async () => {
    await withStore(store => {
        for (let i = 0; i < 25; i++) store.saveVisit(visit(`b${i}`, NOW - i * 1000), media);
        store.saveVisit(visit('front', NOW - 500, { camera: { id: '104', name: 'Front' } }), media);
        assert.equal(queue(store).length, 20);
        assert.deepEqual(queue(store, '104'), ['front']);
        assert.deepEqual(queue(store, 'nowhere'), []);
        store.saveVisit(visit('flagged', NOW - 9000), { ...media, review: true });
        store.saveVisit(visit('plain', NOW - 9000, { status: 'unknown', species: 'unknown' }), media);
        assert.deepEqual(store.listReview().map(item => item.id).sort(), ['flagged', 'plain']);
    });
});

test('per-camera stats count allowed and held alerts, definite verdicts on allowed ones, and keep unknown apart', async () => {
    await withStore(store => {
        const save = (id, camera, alert, status, species) => store.saveVisit(visit(id, NOW - 1000, { camera: { id: camera, name: camera }, seenAlert: alert, status, species }), media);
        const ok = { allowed: true, reason: 'allowed' };
        save('a1', '88', ok, 'confirmed', 'Raccoon');
        save('a2', '88', ok, 'corrected', 'Unidentified animal');
        save('a3', '88', ok, 'not_animal', 'not_animal');
        save('a4', '88', ok, 'unknown', 'unknown');
        save('a5', '88', ok, 'auto', 'Raccoon');
        save('a6', '88', ok, 'learned', 'not_animal');
        save('h1', '88', held, 'confirmed', 'Raccoon');
        save('h2', '88', held, 'not_animal', 'not_animal');
        save('h3', '88', held, 'auto', 'Raccoon');
        save('other', '104', ok, 'not_animal', 'not_animal');
        store.saveVisit(visit('old', NOW - 31 * DAY, { status: 'not_animal', species: 'not_animal' }), media);
        store.saveVisit(visit('before-modes', NOW - 1000, { seenAlert: undefined, status: 'not_animal', species: 'not_animal' }), media);
        const stats = store.alertReviewStats('88', NOW - 30 * DAY);
        assert.deepEqual({ ...stats, days: 0 }, { days: 0, allowed: 6, held: 3, reviewedAllowed: 3, notAnimalAllowed: 1, unknownAllowed: 1, confirmedHeld: 1 });
        const none = store.alertReviewStats('nowhere', NOW - 30 * DAY);
        assert.equal(none.reviewedAllowed, 0);
    });
});

test('confirming is refused for the two sentinel species only', () => {
    assert.equal(isConfirmableSpecies('not_animal'), false);
    assert.equal(isConfirmableSpecies('unknown'), false);
    assert.equal(isConfirmableSpecies('Unidentified animal'), true);
    assert.equal(isConfirmableSpecies('Raccoon'), true);
});
