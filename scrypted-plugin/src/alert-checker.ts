// The camera alert checker: a small model per camera that learns from the answers people give in the alert review, proves itself on new visits before it is
// allowed to hold anything back, and drops back the moment it holds back a real animal.
//
// The first half of this file is pure maths and rules (no I/O, no clock): vector checks, the ridge fit, the date split, the threshold and the trial's verdict.
// The second half, AlertChecker, runs them against the store: it decides at save time, learns in the background and keeps each camera's state.
// Everything here talks to the store through the methods of KestrelStore and imports nothing else of Kestrel's, so the unit tests load it as it is.
import { randomUUID } from 'node:crypto';
import { setImmediate as yieldToLoop } from 'node:timers/promises';
import type { CheckerBackfillRow, CheckerOutcome, CheckerResultRow, KestrelStore, SeenAlert } from './store';

// ---- Vectors ---------------------------------------------------------------------------------------------------------------------

// The only embedding the checker knows: the local CLIP image model's 512 little-endian float32 numbers. A different model or size is a different
// version, and a model built on one version never sees another's vectors.
export const EMBEDDING_VERSION = 'clip-512-f32le';
export const VECTOR_DIM = 512;

// Accepts only exactly VECTOR_DIM finite float32 values (little-endian) that are not all zero; anything else is no vector.
export function parseVector(bytes: Uint8Array | null | undefined, dim = VECTOR_DIM): Float32Array | null {
    if (!bytes || bytes.byteLength !== dim * Float32Array.BYTES_PER_ELEMENT) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const vector = new Float32Array(dim);
    let squares = 0;
    for (let i = 0; i < dim; i++) {
        const value = view.getFloat32(i * Float32Array.BYTES_PER_ELEMENT, true);
        if (!Number.isFinite(value)) return null;
        vector[i] = value;
        squares += value * value;
    }
    return squares > 0 && Number.isFinite(squares) ? vector : null;
}

export function encodeVector(vector: ArrayLike<number>): Buffer {
    const bytes = Buffer.alloc(vector.length * Float32Array.BYTES_PER_ELEMENT);
    for (let i = 0; i < vector.length; i++) bytes.writeFloatLE(vector[i], i * Float32Array.BYTES_PER_ELEMENT);
    return bytes;
}

// ---- The fit ---------------------------------------------------------------------------------------------------------------------

export const RIDGE_LAMBDA = 1;
export interface RidgeModel { dim: number; mean: number[]; weights: number[]; bias: number }

// Subtract the training mean, then scale to length 1 (a vector with nothing left after the mean is all zeros).
function prepare(raw: ArrayLike<number>, mean: ArrayLike<number>): Float64Array {
    const out = new Float64Array(raw.length);
    let squares = 0;
    for (let i = 0; i < raw.length; i++) {
        const value = raw[i] - mean[i];
        out[i] = value;
        squares += value * value;
    }
    const length = Math.sqrt(squares);
    if (length > 1e-12) for (let i = 0; i < out.length; i++) out[i] /= length;
    else out.fill(0);
    return out;
}

// Lower-triangular L with L L^T = A (row-major n x n), or null when A is not positive definite.
function cholesky(a: Float64Array, n: number): Float64Array | null {
    const l = new Float64Array(n * n);
    for (let i = 0; i < n; i++) {
        for (let j = 0; j <= i; j++) {
            let sum = a[i * n + j];
            for (let k = 0; k < j; k++) sum -= l[i * n + k] * l[j * n + k];
            if (i === j) {
                if (!(sum > 1e-12)) return null;
                l[i * n + i] = Math.sqrt(sum);
            } else l[i * n + j] = sum / l[j * n + j];
        }
    }
    return l;
}

function choleskySolve(l: Float64Array, n: number, b: ArrayLike<number>): Float64Array {
    const y = new Float64Array(n);
    for (let i = 0; i < n; i++) {
        let sum = b[i];
        for (let k = 0; k < i; k++) sum -= l[i * n + k] * y[k];
        y[i] = sum / l[i * n + i];
    }
    const x = new Float64Array(n);
    for (let i = n - 1; i >= 0; i--) {
        let sum = y[i];
        for (let k = i + 1; k < n; k++) sum -= l[k * n + i] * x[k];
        x[i] = sum / l[i * n + i];
    }
    return x;
}

// Ridge regression on labels +1 (a real animal) and -1 (not an animal), solved in its dual form (the cost grows with the number of examples, not the 512
// numbers of a vector), with an intercept that is not penalised. Only the collapsed weight vector, the training mean and the intercept are kept.
// null when there is nothing to fit (one class only, or numbers that cannot be solved).
export function fitRidge(vectors: readonly ArrayLike<number>[], positive: readonly boolean[], lambda = RIDGE_LAMBDA): RidgeModel | null {
    const n = vectors.length;
    if (!n || positive.length !== n || !positive.some(Boolean) || positive.every(Boolean)) return null;
    const dim = vectors[0].length;
    const mean = new Float64Array(dim);
    for (const vector of vectors) for (let i = 0; i < dim; i++) mean[i] += vector[i] / n;
    const x = vectors.map(vector => prepare(vector, mean));
    const a = new Float64Array(n * n);
    for (let i = 0; i < n; i++) {
        for (let j = 0; j <= i; j++) {
            let dot = 0;
            for (let k = 0; k < dim; k++) dot += x[i][k] * x[j][k];
            a[i * n + j] = a[j * n + i] = dot + (i === j ? lambda : 0);
        }
    }
    const l = cholesky(a, n);
    if (!l) return null;
    const u = choleskySolve(l, n, positive.map(flag => flag ? 1 : -1));
    const v = choleskySolve(l, n, new Float64Array(n).fill(1));
    let sumU = 0;
    let sumV = 0;
    for (let i = 0; i < n; i++) { sumU += u[i]; sumV += v[i]; }
    const bias = sumU / sumV;
    const weights = new Array<number>(dim).fill(0);
    for (let i = 0; i < n; i++) {
        const alpha = u[i] - bias * v[i];
        for (let k = 0; k < dim; k++) weights[k] += alpha * x[i][k];
    }
    if (!Number.isFinite(bias) || !weights.every(Number.isFinite)) return null;
    return { dim, mean: Array.from(mean), weights, bias };
}

// Higher means more like a real animal. null when the vector is not the model's size.
export function scoreVector(model: RidgeModel, raw: ArrayLike<number>): number | null {
    if (raw.length !== model.dim) return null;
    const x = prepare(raw, model.mean);
    let score = model.bias;
    for (let i = 0; i < model.dim; i++) score += model.weights[i] * x[i];
    return Number.isFinite(score) ? score : null;
}

// ---- Examples, the date split and the threshold ----------------------------------------------------------------------------------

export const MAX_EXAMPLES = 192;
export const PER_CLASS_PER_DATE = 4;
export const FIT_MIN_PER_CLASS = 20;
export const CALIBRATION_MIN_PER_CLASS = 10;
export const MIN_DATES_PER_PARTITION = 3;
export const CALIBRATION_SHARE = 0.25;
export const MIN_HELD_SHARE = 0.3;

export interface Example { id: string; at: number; positive: boolean; vector: Float32Array }

// A "date" runs from noon UTC to the next noon UTC, so a night's visits stay on one date.
export const dateKey = (at: number): number => Math.floor((at - 12 * 3_600_000) / 86_400_000);

// At most the newest 4 of each class per date, and at most the newest MAX_EXAMPLES overall.
export function chooseExamples(examples: readonly Example[]): Example[] {
    const newestFirst = [...examples].sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1));
    const taken = new Map<string, number>();
    const kept: Example[] = [];
    for (const example of newestFirst) {
        const key = `${dateKey(example.at)}:${example.positive ? 1 : 0}`;
        const count = taken.get(key) ?? 0;
        if (count >= PER_CLASS_PER_DATE) continue;
        taken.set(key, count + 1);
        kept.push(example);
        if (kept.length >= MAX_EXAMPLES) break;
    }
    return kept;
}

export type SkipReason = 'too_few_examples' | 'too_few_dates' | 'tiny_calibration' | 'cannot_hold_enough';

export interface Calibration { real: number; notAnimal: number; dates: number; heldShare: number }
export interface Candidate { model: RidgeModel; threshold: number; fit: { real: number; notAnimal: number; dates: number }; calibration: Calibration }

const countClasses = (examples: readonly Example[]): { real: number; notAnimal: number } => {
    const real = examples.filter(example => example.positive).length;
    return { real, notAnimal: examples.length - real };
};

// Builds a candidate from the labelled pictures: whole dates are split by time, the newest quarter of the dates (never fewer than 3, and 3 are left to fit)
// is held out, the model is fitted on the older dates only, and the threshold is the lowest score a real animal got among the held-out dates, so that
// nothing real in them would have been held back. Held back means strictly below the threshold; a tie is let through. A candidate that would not have held
// back at least 30% of the held-out not-animals is not worth a trial.
export function buildCandidate(all: readonly Example[]): { candidate: Candidate } | { skip: SkipReason } {
    const examples = chooseExamples(all);
    const byDate = new Map<number, Example[]>();
    for (const example of examples) {
        const key = dateKey(example.at);
        byDate.set(key, [...(byDate.get(key) ?? []), example]);
    }
    const dates = [...byDate.keys()].sort((a, b) => a - b);
    const calibrationDates = Math.ceil(dates.length * CALIBRATION_SHARE);
    if (calibrationDates < MIN_DATES_PER_PARTITION || dates.length - calibrationDates < MIN_DATES_PER_PARTITION) return { skip: 'too_few_dates' };
    const fitDates = dates.slice(0, dates.length - calibrationDates);
    const fit = fitDates.flatMap(key => byDate.get(key) ?? []);
    const calibration = dates.slice(dates.length - calibrationDates).flatMap(key => byDate.get(key) ?? []);
    const fitCounts = countClasses(fit);
    if (fitCounts.real < FIT_MIN_PER_CLASS || fitCounts.notAnimal < FIT_MIN_PER_CLASS) return { skip: 'too_few_examples' };
    const calibrationCounts = countClasses(calibration);
    if (calibrationCounts.real < CALIBRATION_MIN_PER_CLASS || calibrationCounts.notAnimal < CALIBRATION_MIN_PER_CLASS) return { skip: 'tiny_calibration' };
    const model = fitRidge(fit.map(example => example.vector), fit.map(example => example.positive));
    if (!model) return { skip: 'too_few_examples' };
    const scores = calibration.map(example => scoreVector(model, example.vector) as number);
    const realScores = scores.filter((_, i) => calibration[i].positive);
    const notAnimalScores = scores.filter((_, i) => !calibration[i].positive);
    const threshold = Math.min(...realScores);
    const heldShare = notAnimalScores.filter(score => score < threshold).length / notAnimalScores.length;
    if (!Number.isFinite(threshold) || heldShare < MIN_HELD_SHARE) return { skip: 'cannot_hold_enough' };
    return {
        candidate: {
            model, threshold, fit: { ...fitCounts, dates: fitDates.length },
            calibration: { ...calibrationCounts, dates: calibrationDates, heldShare },
        },
    };
}

// ---- The trial -------------------------------------------------------------------------------------------------------------------

export const TRIAL_MIN_PER_CLASS = 30;
export const TRIAL_MIN_DATES = 10;
export const TRIAL_MAX_AGE_MS = 60 * 86_400_000;

// What people said about the new visits a frozen model scored: `real` is their verdict (an animal), `held` is whether the model would have held the alert back.
export interface TrialSample { at: number; real: boolean; held: boolean }
export interface TrialTally { real: number; notAnimal: number; dates: number; misses: number; heldFalse: number; heldShare: number | null }

export function tallyTrial(samples: readonly TrialSample[]): TrialTally {
    const dates = new Set<number>();
    let real = 0;
    let notAnimal = 0;
    let misses = 0;
    let heldFalse = 0;
    for (const sample of samples) {
        dates.add(dateKey(sample.at));
        if (sample.real) { real++; if (sample.held) misses++; }
        else { notAnimal++; if (sample.held) heldFalse++; }
    }
    return { real, notAnimal, dates: dates.size, misses, heldFalse, heldShare: notAnimal ? heldFalse / notAnimal : null };
}

export type TrialCall = 'pass' | 'fail' | 'expired' | 'wait';

// A single real animal that the model would have held back ends the trial. It passes with 30 real and 30 not-animal answers from 10 different dates, no miss, and
// at least 30% of the false alarms held back. Without enough evidence after 60 days it is dropped (and tried again only once there are new answers).
export function judgeTrial(tally: TrialTally, startedAt: number, now: number): TrialCall {
    if (tally.misses > 0) return 'fail';
    if (tally.real >= TRIAL_MIN_PER_CLASS && tally.notAnimal >= TRIAL_MIN_PER_CLASS && tally.dates >= TRIAL_MIN_DATES && (tally.heldShare ?? 0) >= MIN_HELD_SHARE) return 'pass';
    return now - startedAt >= TRIAL_MAX_AGE_MS ? 'expired' : 'wait';
}

// ---- Running it --------------------------------------------------------------------------------------------------------------------

export type CheckerMode = 'auto' | 'off';
export const isCheckerMode = (value: unknown): value is CheckerMode => value === 'auto' || value === 'off';

export const DEBOUNCE_MS = 10_000;
const MAX_EMBEDS_PER_TICK = 6;
const BACKFILL_PAGE = 40;
const EXAMPLE_FETCH_LIMIT = 1500;
const DEGRADED_BACKOFF_MS = 60_000;
const MAX_UNREADABLE = 5_000;

interface ModelRecord { id: string; threshold: number; model: RidgeModel; trainedAt: number; fit: Candidate['fit']; calibration: Calibration }
export type TrialRecord = ModelRecord & { startedAt: number };
export type ActiveRecord = ModelRecord & { startedAt: number; since: number; passed: TrialTally; replaced: boolean };

export interface CheckerState {
    version: string;
    trial?: TrialRecord;
    active?: ActiveRecord;
    // The active model was dropped because it held back an alert that a person then said was a real animal. The model is kept only so that undoing that
    // answer can put it back.
    dropped?: { at: number; reason: 'real_miss'; visitId: string; correctionId: number | null; model: ActiveRecord };
    // The last trial that ended without passing.
    ended?: { at: number; reason: 'real_miss' | 'expired' };
    // The last fit that found no candidate.
    skipped?: { at: number; reason: SkipReason };
    // New answers came in while a trial was running: fit again when it is over.
    refit?: boolean;
}

// What the plugin tells Home Assistant (and anyone else who reads the event feed) when a camera's checker changes what it does.
export interface CheckerNotice {
    kind: 'activated' | 'dropped_back' | 'cleared';
    eventId: string;
    camera: { id: string; name: string };
    at: number;
    replaced?: boolean;
    passed?: { real: number; notAnimal: number; dates: number; held: number };
    reason?: 'real_miss';
    visitId?: string;
}

export interface CheckerDecision {
    hold: boolean;
    // One entry per model that looked at the visit (the active one and a trial), for record().
    results: { modelId: string; outcome: CheckerOutcome; score: number | null; held: boolean }[];
    // The picture's vector was a good one: it is kept for the visit.
    valid: boolean;
}

export interface CheckerSummary {
    mode: CheckerMode;
    state: 'off' | 'learning' | 'trial' | 'active';
    learning: { real: number; notAnimal: number; need: number };
    trial?: { startedAt: number; real: number; notAnimal: number; dates: number; held: number; needReal: number; needNotAnimal: number; needDates: number };
    activeSince?: number;
    passedOn?: { real: number; notAnimal: number; dates: number; held: number };
    droppedBack?: { at: number; reason: 'real_miss' };
    lastTrialEnded?: { at: number; reason: 'real_miss' | 'expired' };
}

export interface CheckerPorts {
    store: KestrelStore;
    mode(cameraId: string): CheckerMode;
    cameraName(cameraId: string): string;
    // The picture file's embedding. null: there is no such picture (any more); undefined: the model could not answer.
    embed(cropFile: string): Promise<Uint8Array | null | undefined>;
    publish(notice: CheckerNotice): void;
    warn(message: string): void;
}

const modelOk = (model: RidgeModel | undefined): boolean => !!model && model.dim === VECTOR_DIM && model.mean?.length === VECTOR_DIM && model.weights?.length === VECTOR_DIM && Number.isFinite(model.bias);
const recordOk = (record: ModelRecord | undefined): boolean => !!record && typeof record.id === 'string' && Number.isFinite(record.threshold) && modelOk(record.model);

export class AlertChecker {
    private readonly ports: CheckerPorts;
    private readonly states = new Map<string, CheckerState>();
    private readonly unreadable = new Set<string>();
    private degradedUntil = 0;
    private busy = false;

    constructor(ports: CheckerPorts) {
        this.ports = ports;
    }

    // ---- State ------------------------------------------------------------------------------------------------------------------

    private state(cameraId: string): CheckerState {
        const cached = this.states.get(cameraId);
        if (cached) return cached;
        let state: CheckerState = { version: EMBEDDING_VERSION };
        const row = this.ports.store.getCheckerCamera(cameraId);
        if (row) {
            try {
                const parsed = JSON.parse(row.state) as CheckerState;
                if (parsed && typeof parsed === 'object' && parsed.version === EMBEDDING_VERSION) {
                    state = parsed;
                    if (!recordOk(state.trial)) delete state.trial;
                    if (!recordOk(state.active)) delete state.active;
                    if (state.dropped && !recordOk(state.dropped.model)) delete state.dropped;
                }
            } catch { /* a state nobody can read is a state with nothing in it */ }
        }
        this.states.set(cameraId, state);
        return state;
    }

    private save(cameraId: string, state: CheckerState): void {
        this.states.set(cameraId, state);
        this.ports.store.saveCheckerState(cameraId, JSON.stringify(state));
    }

    private notice(kind: CheckerNotice['kind'], cameraId: string, at: number, extra: Partial<CheckerNotice> = {}): CheckerNotice {
        return { kind, eventId: `${kind}:${cameraId}:${at}`, camera: { id: cameraId, name: this.ports.cameraName(cameraId) }, at, ...extra };
    }

    // On start: pictures whose replacement a restart cut short get fresh vectors, a changed embedding version drops every old model and vector, and cameras
    // with labelled pictures that still need work are marked so the background pass picks them up. Whatever was dirty before the restart still is.
    start(now: number): void {
        const store = this.ports.store;
        store.recoverCropReplacements(now);
        store.dropVectorsExcept(EMBEDDING_VERSION);
        for (const row of store.checkerCameras()) {
            let parsed: Partial<CheckerState> = {};
            try { parsed = JSON.parse(row.state) as Partial<CheckerState>; } catch { /* handled below */ }
            if ((parsed.trial || parsed.active || parsed.dropped) && parsed.version !== EMBEDDING_VERSION) {
                store.dropCheckerResultsExcept(row.cameraId, []);
                this.save(row.cameraId, { version: EMBEDDING_VERSION });
                store.markCheckerDirty(row.cameraId, now);
            }
        }
        for (const cameraId of store.checkerLabelledCameras(now)) {
            if (store.checkerBackfill(cameraId, EMBEDDING_VERSION, now, 1).length) store.markCheckerDirty(cameraId, now);
        }
    }

    // ---- At save time -----------------------------------------------------------------------------------------------------------

    // What the checker makes of a new, otherwise-allowed visit's picture. Nothing is written: hold says whether the active model keeps the alert back
    // (never for a camera that is off, never when there is no usable vector), and `results` is what each model said, for record(). `valid` is whether the picture has a usable vector worth keeping.
    evaluate(cameraId: string, picture: Uint8Array | null | undefined): CheckerDecision {
        const vector = parseVector(picture);
        // A camera that is off is never scored, but its pictures still get their vector: the live labeller learns species from it.
        if (this.ports.mode(cameraId) === 'off') return { hold: false, results: [], valid: !!vector };
        const state = this.state(cameraId);
        const models: { record: ModelRecord; active: boolean }[] = [];
        if (state.active) models.push({ record: state.active, active: true });
        if (state.trial) models.push({ record: state.trial, active: false });
        const decision: CheckerDecision = { hold: false, results: [], valid: !!vector };
        for (const { record, active } of models) {
            if (!vector) { decision.results.push({ modelId: record.id, outcome: 'no_vector', score: null, held: false }); continue; }
            let score: number | null = null;
            try { score = scoreVector(record.model, vector); } catch (error) { this.ports.warn(`The alert checker could not score a picture on camera ${cameraId}: ${String(error)}`); }
            if (score === null) { decision.results.push({ modelId: record.id, outcome: 'unchecked', score: null, held: false }); continue; }
            const held = score < record.threshold;
            decision.results.push({ modelId: record.id, outcome: 'scored', score, held });
            if (held && active) decision.hold = true;
        }
        return decision;
    }

    // The alert a new visit goes out with: the one the camera's own settings gave it, unless that let it through and the active model keeps it back. The checker
    // only ever adds a hold: an Off camera, a muted species or an unnamed animal stay held without it being asked, and nothing is scored for them.
    decide(alert: SeenAlert, cameraId: string, picture: Uint8Array | null | undefined): { alert: SeenAlert; decision: CheckerDecision } {
        if (!alert.allowed) return { alert, decision: { hold: false, results: [], valid: !!parseVector(picture) } };
        const decision = this.evaluate(cameraId, picture);
        return { alert: decision.hold ? { allowed: false, reason: 'checker' } : alert, decision };
    }

    // Keeps what evaluate() found, once the visit row exists: the picture's vector (for revision 0, the one a new visit starts with) and each model's result.
    record(visitId: string, cameraId: string, startedAt: number, decision: CheckerDecision, picture: Uint8Array | null | undefined, now: number): void {
        const store = this.ports.store;
        if (decision.valid && picture) store.putVector(visitId, EMBEDDING_VERSION, 0, picture, now);
        if (decision.results.length) store.putCheckerResults(decision.results.map((result): CheckerResultRow => ({ ...result, visitId, cameraId, cropRevision: 0, at: startedAt })));
    }

    // ---- After an answer -------------------------------------------------------------------------------------------------------------

    // A person has just answered on a visit (the answer is already saved). The camera has something new to learn from, and an animal the active model held back
    // takes it off duty at once. Meant to run in the same transaction as the answer; returns the notice to publish afterwards.
    afterVerdict(visitId: string, cameraId: string, correctionId: number, now: number): CheckerNotice | undefined {
        const store = this.ports.store;
        store.markCheckerDirty(cameraId, now);
        const state = this.state(cameraId);
        const active = state.active;
        if (!active || store.currentVerdict(visitId) !== 'animal' || !store.checkerHeld(visitId, active.id)) return undefined;
        state.dropped = { at: now, reason: 'real_miss', visitId, correctionId, model: active };
        delete state.active;
        this.save(cameraId, state);
        return this.notice('dropped_back', cameraId, now, { reason: 'real_miss', visitId });
    }

    // An answer was undone. If that answer is what took the model off duty, the model goes back on.
    afterUndo(cameraId: string, correctionId: number, now: number): CheckerNotice | undefined {
        this.ports.store.markCheckerDirty(cameraId, now);
        const state = this.state(cameraId);
        const dropped = state.dropped;
        if (!dropped || dropped.correctionId !== correctionId || state.active) return undefined;
        state.active = dropped.model;
        delete state.dropped;
        this.save(cameraId, state);
        return this.notice('cleared', cameraId, now);
    }

    // A camera set to Off holds nothing back and learns nothing new: whatever it had is dropped.
    reconcileModes(now: number): CheckerNotice[] {
        const notices: CheckerNotice[] = [];
        for (const row of this.ports.store.checkerCameras()) {
            if (this.ports.mode(row.cameraId) !== 'off') continue;
            const state = this.state(row.cameraId);
            if (!state.trial && !state.active && !state.dropped) continue;
            const wasOn = !!state.active || !!state.dropped;
            this.ports.store.dropCheckerResultsExcept(row.cameraId, []);
            this.save(row.cameraId, { version: EMBEDDING_VERSION });
            if (wasOn) notices.push(this.notice('cleared', row.cameraId, now));
        }
        return notices;
    }

    // ---- In the background ------------------------------------------------------------------------------------------------------------

    // One bounded pass over the cameras that have something new (and have been quiet for DEBOUNCE_MS, so an undo has had its chance). One model call at a time,
    // at most a few per pass, and the event loop gets a turn between every step. Meant to be called every few seconds; a call while another runs does nothing.
    async tick(now: number): Promise<void> {
        if (this.busy) return;
        this.busy = true;
        try {
            for (const notice of this.reconcileModes(now)) this.ports.publish(notice);
            for (const row of this.ports.store.checkerCameras()) {
                if (row.dirtyRevision <= row.processedRevision || now - row.dirtyAt < DEBOUNCE_MS) continue;
                try {
                    await this.process(row.cameraId, row.dirtyRevision, now);
                } catch (error) {
                    this.ports.warn(`The alert checker could not finish a pass on camera ${row.cameraId}; it will try again: ${String(error)}`);
                }
                await yieldToLoop();
            }
        } finally {
            this.busy = false;
        }
    }

    // Nightly: trials that ran out of time end even when nobody answered anything.
    maintain(now: number): void {
        for (const row of this.ports.store.checkerCameras()) {
            if (this.ports.mode(row.cameraId) === 'off') continue;
            this.settleTrial(row.cameraId, this.state(row.cameraId), now);
        }
    }

    private async process(cameraId: string, revision: number, now: number): Promise<void> {
        const store = this.ports.store;
        const off = this.ports.mode(cameraId) === 'off';
        if (!await this.backfill(cameraId, now, off)) return;
        if (off) { store.markCheckerProcessed(cameraId, revision); return; }
        const state = this.state(cameraId);
        this.settleTrial(cameraId, state, now);
        if (state.trial) {
            if (!state.refit) { state.refit = true; this.save(cameraId, state); }
        } else {
            await yieldToLoop();
            this.fit(cameraId, state, now);
        }
        store.markCheckerProcessed(cameraId, revision);
    }

    // Gives every labelled picture of the camera the vector (and, for a named species, the example for the live labeller) it still lacks. False when it stopped
    // early: the per-pass limit was reached, or the model could not answer (it is left alone for a minute).
    private async backfill(cameraId: string, now: number, speciesOnly: boolean): Promise<boolean> {
        const store = this.ports.store;
        let embeds = 0;
        for (;;) {
            const rows = store.checkerBackfill(cameraId, EMBEDDING_VERSION, now, BACKFILL_PAGE + this.unreadable.size, speciesOnly).filter(row => !this.unreadable.has(`${row.visitId}:${row.revision}`));
            if (!rows.length) return true;
            for (const row of rows) {
                if (row.needsVector) {
                    if (embeds >= MAX_EMBEDS_PER_TICK || now < this.degradedUntil) return false;
                    embeds++;
                    const outcome = await this.embedFor(row, now);
                    if (outcome === 'degraded') { this.degradedUntil = now + DEGRADED_BACKOFF_MS; return false; }
                    if (outcome !== 'stored') { this.skip(row); continue; }
                    await yieldToLoop();
                }
                if (row.speciesVerdict && row.needsEmbedding && !store.addEmbeddingFromVector(row.correctionId, EMBEDDING_VERSION)) this.skip(row);
            }
            await yieldToLoop();
        }
    }

    private skip(row: CheckerBackfillRow): void {
        if (this.unreadable.size >= MAX_UNREADABLE) this.unreadable.clear();
        this.unreadable.add(`${row.visitId}:${row.revision}`);
    }

    // The vector is kept only if the visit still shows the picture it was made from when the model answers (putVector checks that itself).
    private async embedFor(row: CheckerBackfillRow, now: number): Promise<'stored' | 'gone' | 'degraded'> {
        let bytes: Uint8Array | null | undefined;
        try {
            bytes = await this.ports.embed(row.cropFile);
        } catch (error) {
            this.ports.warn(`The alert checker could not get a vector for visit ${row.visitId}: ${String(error)}`);
            return 'degraded';
        }
        if (bytes === undefined) return 'degraded';
        if (bytes === null) return 'gone';
        if (!parseVector(bytes)) {
            this.ports.warn(`The alert checker was given an unusable vector for visit ${row.visitId}; that picture is left out.`);
            return 'gone';
        }
        return this.ports.store.putVector(row.visitId, EMBEDDING_VERSION, row.revision, bytes, now) ? 'stored' : 'gone';
    }

    // Looks at the running trial: it passes, fails or runs out, or carries on.
    private settleTrial(cameraId: string, state: CheckerState, now: number): void {
        const trial = state.trial;
        if (!trial) return;
        const samples = this.ports.store.checkerTrialSamples(cameraId, trial.id);
        const tally = tallyTrial(samples);
        const call = judgeTrial(tally, trial.startedAt, now);
        if (call === 'wait') return;
        delete state.trial;
        if (call === 'pass') {
            const replaced = !!state.active;
            state.active = { ...trial, since: now, passed: tally, replaced };
            delete state.dropped;
            delete state.ended;
            this.ports.store.dropCheckerResultsExcept(cameraId, [trial.id]);
            this.save(cameraId, state);
            this.ports.publish(this.notice('activated', cameraId, now, { replaced, passed: { real: tally.real, notAnimal: tally.notAnimal, dates: tally.dates, held: tally.heldFalse } }));
            return;
        }
        state.ended = { at: now, reason: call === 'fail' ? 'real_miss' : 'expired' };
        this.ports.store.dropCheckerResultsExcept(cameraId, state.active ? [state.active.id] : state.dropped ? [state.dropped.model.id] : []);
        this.save(cameraId, state);
    }

    // Builds a candidate from what has been labelled and starts its trial. Reads the examples and stores the trial without waiting for anything in between.
    private fit(cameraId: string, state: CheckerState, now: number): void {
        const rows = this.ports.store.checkerExamples(cameraId, EMBEDDING_VERSION, now, EXAMPLE_FETCH_LIMIT);
        const examples: Example[] = [];
        for (const row of rows) {
            const vector = parseVector(row.vector);
            if (vector) examples.push({ id: row.id, at: row.at, positive: row.real, vector });
        }
        const built = buildCandidate(examples);
        delete state.refit;
        if ('skip' in built) {
            state.skipped = { at: now, reason: built.skip };
            this.save(cameraId, state);
            return;
        }
        const { candidate } = built;
        delete state.skipped;
        state.trial = { id: randomUUID(), threshold: candidate.threshold, model: candidate.model, trainedAt: now, fit: candidate.fit, calibration: candidate.calibration, startedAt: now };
        this.save(cameraId, state);
    }

    // ---- What the check-up shows --------------------------------------------------------------------------------------------------

    summary(cameraId: string, now: number): CheckerSummary {
        const state = this.state(cameraId);
        const mode = this.ports.mode(cameraId);
        const counts = this.ports.store.checkerLearningCounts(cameraId, EMBEDDING_VERSION, now);
        const summary: CheckerSummary = {
            mode,
            state: mode === 'off' ? 'off' : state.active ? 'active' : state.trial ? 'trial' : 'learning',
            learning: { ...counts, need: FIT_MIN_PER_CLASS + CALIBRATION_MIN_PER_CLASS },
        };
        if (mode === 'off') return summary;
        if (state.trial) {
            const tally = tallyTrial(this.ports.store.checkerTrialSamples(cameraId, state.trial.id));
            summary.trial = { startedAt: state.trial.startedAt, real: tally.real, notAnimal: tally.notAnimal, dates: tally.dates, held: tally.heldFalse, needReal: TRIAL_MIN_PER_CLASS, needNotAnimal: TRIAL_MIN_PER_CLASS, needDates: TRIAL_MIN_DATES };
        }
        if (state.active) {
            summary.activeSince = state.active.since;
            summary.passedOn = { real: state.active.passed.real, notAnimal: state.active.passed.notAnimal, dates: state.active.passed.dates, held: state.active.passed.heldFalse };
        }
        if (state.dropped) summary.droppedBack = { at: state.dropped.at, reason: state.dropped.reason };
        if (state.ended && !state.trial) summary.lastTrialEnded = state.ended;
        return summary;
    }
}
