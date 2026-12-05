// Same-moment grouping for "seen" (camera) visits, plus the clip-start tolerance that lets a merged
// visit still find its Events Recorder clip, and that lookup itself. It depends on no Scrypted code
// on purpose (Node's own path helper aside, the imports below are types only, which are erased):
// main.ts imports it, and the unit tests import it directly without the Scrypted SDK, driving these
// same functions against a store.
//
// Why this exists: one animal can be reported at the same instant as two detections with different
// tracker ids and different labels (a raccoon scored "Common Raccoon" 0.84 and, 0.75 s later,
// "Southern Flying Squirrel" 0.82). The per-species cooldown treats those as two species, so Kestrel
// made two visits -- and the Events Recorder clip, which began between the two start times, linked
// to only one of them. Detections of one animal at one moment are one visit, whatever they are
// labelled; the loser's label is kept as a suggestion.

import { join } from 'node:path';
import type { FoundClip } from './clips';
import type { SeenAlert, SeenMergeUpdate, Visit, VisitGroup } from './store';

export const SAME_MOMENT_WINDOW_MS = 5_000;
// Events Recorder starts a clip a moment AFTER the detection that triggered it (555 ms in the
// raccoon incident), so a clip that begins shortly after the visit's start still covers it.
export const CLIP_START_TOLERANCE_MS = 5_000;
export const UNIDENTIFIED_ANIMAL = 'Unidentified animal';

export type Suggestion = { species: string; why: 'model' | 'heard' | 'usual' };
export type MergeStatus = 'auto' | 'learned' | 'corrected' | 'confirmed' | 'not_animal' | 'unknown';

export interface ExistingSeen {
    species: string;
    score: number | null;
    // The wildlife classifier's confidence in the label (0-1), when it is known.
    labelScore?: number | null;
    startedAt: number;
    status: MergeStatus;
    suggestions: Suggestion[];
}

export interface IncomingSeen {
    species: string;
    score: number | null;
    labelScore?: number | null;
    startedAt: number;
    status: 'auto' | 'learned';
    detectionLabel: string;
}

export interface SeenMergePlan {
    // False when merging teaches the visit nothing (the caller then leaves it alone, no event).
    changed: boolean;
    // The incoming detection supplies the visit's score (and photo); see replaceMedia.
    incomingWins: boolean;
    // Overwrite the visit's snapshot + crop with the incoming capture (it has the higher score).
    replaceMedia: boolean;
    speciesChanged: boolean;
    species: string;
    score: number | null;
    labelScore: number | null;
    status: MergeStatus;
    // The earliest detection of the merged group.
    startedAt: number;
    // New raw model label when the species changed, otherwise null (keep the stored one).
    detectionLabel: string | null;
    // 'model'/'heard'/'usual' suggestions after the merge; never contains `species`. When the
    // species changed the caller replaces the 'usual' ones and re-links 'heard' ones.
    suggestions: Suggestion[];
}

const USER_DECIDED: ReadonlySet<string> = new Set(['corrected', 'confirmed', 'not_animal', 'unknown']);

function rank(score: number | null): number {
    return score ?? Number.NEGATIVE_INFINITY;
}

// Puts `species` in the list as a 'model' suggestion (the other label the detector produced),
// removing any other entry for it and anything equal to the visit's own species.
function addModelSuggestion(list: Suggestion[], species: string, own: string): Suggestion[] {
    const rest = list.filter(item => item.species !== species && item.species !== own);
    if (species === own || species === UNIDENTIFIED_ANIMAL)
        return list.filter(item => item.species !== own);
    return [
        ...rest.filter(item => item.why === 'model'),
        { species, why: 'model' },
        ...rest.filter(item => item.why !== 'model'),
    ];
}

function sameSuggestions(a: Suggestion[], b: Suggestion[]): boolean {
    return a.length === b.length && a.every((item, index) => item.species === b[index].species && item.why === b[index].why);
}

// Decides what happens when a detection arrives for a moment an existing seen visit already
// covers. Higher score keeps the species (ties go to the earlier detection); the other label
// becomes a 'model' suggestion; a better score also supplies the photo. An "Unidentified animal"
// never beats a real label and is never offered as a suggestion. A visit a person has already
// corrected/confirmed is left exactly as they decided.
export function planSeenMerge(existing: ExistingSeen, incoming: IncomingSeen): SeenMergePlan {
    const startedAt = Math.min(existing.startedAt, incoming.startedAt);
    const base = existing.suggestions.filter(item => item.species !== existing.species);
    const keep: SeenMergePlan = {
        changed: startedAt !== existing.startedAt,
        incomingWins: false, replaceMedia: false, speciesChanged: false,
        species: existing.species, score: existing.score, labelScore: existing.labelScore ?? null, status: existing.status, startedAt,
        detectionLabel: null, suggestions: base,
    };
    if (USER_DECIDED.has(existing.status))
        return { ...keep, changed: false, startedAt: existing.startedAt, suggestions: existing.suggestions };

    // Two detections are compared by the classifier's confidence in its label when both have one, and by the camera's
    // box score otherwise: they measure different things and are never mixed.
    const labelled = typeof existing.labelScore === 'number' && typeof incoming.labelScore === 'number';
    const incomingScore = rank((labelled ? incoming.labelScore : incoming.score) ?? null);
    const existingScore = rank((labelled ? existing.labelScore : existing.score) ?? null);
    const higher = incomingScore > existingScore;
    const tieEarlier = incomingScore === existingScore && incoming.startedAt < existing.startedAt;
    const incomingLabeled = incoming.species !== UNIDENTIFIED_ANIMAL;
    const existingLabeled = existing.species !== UNIDENTIFIED_ANIMAL;

    // Same species (or two unidentified): nothing to relabel; a better score upgrades the photo.
    if (incoming.species === existing.species || (!incomingLabeled && !existingLabeled)) {
        if (higher) return { ...keep, changed: true, incomingWins: true, replaceMedia: true, score: incoming.score, labelScore: incoming.labelScore ?? null };
        // A label score the visit lacks (the classifier could not be asked before) is kept when it arrives.
        if (incomingLabeled && existing.labelScore == null && incoming.labelScore != null) return { ...keep, changed: true, labelScore: incoming.labelScore };
        return keep;
    }
    // An unidentified detection has no label to contribute to a labelled visit.
    if (!incomingLabeled) return keep;

    const incomingWins = !existingLabeled || higher || tieEarlier;
    if (incomingWins) {
        return {
            changed: true, incomingWins: true, replaceMedia: true, speciesChanged: true,
            species: incoming.species, score: incoming.score, labelScore: incoming.labelScore ?? null, status: incoming.status, startedAt,
            detectionLabel: incoming.detectionLabel,
            suggestions: addModelSuggestion(base.filter(item => item.species !== incoming.species), existing.species, incoming.species),
        };
    }
    const suggestions = addModelSuggestion(base, incoming.species, existing.species);
    return { ...keep, changed: keep.changed || !sameSuggestions(base, suggestions), suggestions };
}

// Remembers, per camera, which seen visit an animal is currently "inside" so label flips
// during a long stay fold into it. The window slides: every animal detection near the visit
// extends it, but never past `maxSpanMs` from the visit's start (the species cooldown takes over
// after that, exactly as before). One entry per camera, so it cannot grow.
export class SameMomentTracker {
    private readonly active = new Map<string, { visitId: string; firstAt: number; lastAt: number }>();

    private readonly windowMs: number;

    constructor(windowMs: number = SAME_MOMENT_WINDOW_MS) {
        this.windowMs = windowMs;
    }

    remember(cameraId: string, visitId: string, startedAt: number, at: number = startedAt): void {
        const current = this.active.get(cameraId);
        if (current && current.visitId === visitId) {
            current.firstAt = Math.min(current.firstAt, startedAt);
            current.lastAt = Math.max(current.lastAt, at);
            return;
        }
        this.active.set(cameraId, { visitId, firstAt: startedAt, lastAt: Math.max(startedAt, at) });
    }

    touch(cameraId: string, at: number, maxSpanMs: number): void {
        const current = this.active.get(cameraId);
        if (!current || !this.covers(current, at)) return;
        if (at - current.firstAt <= maxSpanMs) current.lastAt = Math.max(current.lastAt, at);
    }

    find(cameraId: string, at: number): string | undefined {
        const current = this.active.get(cameraId);
        return current && this.covers(current, at) ? current.visitId : undefined;
    }

    // The last animal detection folded into `visitId`, while it is still this camera's current visit (undefined once another visit
    // took the camera over, and after a restart): the closest thing there is to "when the visit ended".
    lastSeen(cameraId: string, visitId: string): number | undefined {
        const current = this.active.get(cameraId);
        return current && current.visitId === visitId ? current.lastAt : undefined;
    }

    private covers(entry: { firstAt: number; lastAt: number }, at: number): boolean {
        return at >= entry.firstAt - this.windowMs && at <= entry.lastAt + this.windowMs;
    }
}

// Does a recorded clip cover the moment a visit started? The clip may begin up to
// CLIP_START_TOLERANCE_MS after the visit's start and still be its clip.
export function clipCoversVisitStart(clipStart: number, clipEnd: number, visitStartedAt: number): boolean {
    return clipStart <= visitStartedAt + CLIP_START_TOLERANCE_MS && clipEnd >= visitStartedAt;
}

// --- Finding the Events Recorder's clip --------------------------------------------------------
// The Events Recorder lists its clips through the camera (`getVideoClips`) and keeps them in
// `/NVR/clips/<camera>/videoclips/<startMs>_<endMs>_<flags>.mp4`: the name's numbers are when its ffmpeg was started and when it was
// stopped. main.ts runs the lookup below over the real camera and folder; the unit tests run it over fakes of both.

// A time as milliseconds: some sources give epoch seconds.
export function normalizedTime(value: number): number {
    return value > 0 && value < 100_000_000_000 ? value * 1000 : value;
}

// What the lookup reads of a clip the camera lists (Scrypted's VideoClip, as far as it matters here): `duration` is in ms, like the
// times.
export interface ListedClip { startTime: number; duration?: number; resources?: { video?: { file?: string } } }

// A clip listed without a duration is taken to last this long, the longest an event is recorded for.
const LISTED_CLIP_MS = 60_000;

// When a listed clip's recording began and stopped, as wall-clock ms (a camera that gives times in epoch seconds gives the duration in
// seconds too, which the sum below turns into ms along with the start).
function listedRecording(clip: ListedClip): { startAt: number; endAt: number } {
    return { startAt: normalizedTime(clip.startTime), endAt: normalizedTime(clip.startTime + (clip.duration ?? LISTED_CLIP_MS)) };
}

export interface EventsLookupPorts {
    // The clips the camera lists in the range ([] when it cannot list any).
    videoClips(range: { startTime: number; endTime: number; count: number }): Promise<ListedClip[]>;
    exists(file: string): boolean;
    // The file names in a folder ([] when it cannot be read).
    files(directory: string): Promise<string[]>;
}

// The Events Recorder's clip for a visit that started at `startedAt` on `cameraId`, with the moment its recording stopped and how long
// it says it lasted, or undefined when it has none yet. In this order: a clip the camera lists whose file exists, the clip in the
// folder that starts closest to the visit (the end is the second number of its file name), and a listed clip whose file is named
// without its folder. Where the clip's first frame is follows from the end and the video in the file (see eventsClipStart in clips.ts).
export async function findEventsRecorderClip(ports: EventsLookupPorts, cameraId: string, startedAt: number): Promise<FoundClip | undefined> {
    const clips = await ports.videoClips({ startTime: startedAt - 90_000, endTime: startedAt + 90_000, count: 50 });
    const overlapping = clips.map(clip => ({ clip, ...listedRecording(clip) }))
        .filter(({ startAt, endAt }) => clipCoversVisitStart(startAt, endAt, startedAt))
        .sort((a, b) => Math.abs(a.clip.startTime - startedAt) - Math.abs(b.clip.startTime - startedAt));
    for (const { clip, startAt, endAt } of overlapping) {
        const resource = clip.resources?.video?.file;
        if (resource && ports.exists(resource)) return { file: resource, endAt, spanMs: endAt - startAt };
    }
    const directory = `/NVR/clips/${cameraId}/videoclips`;
    let best: (FoundClip & { gap: number }) | undefined;
    for (const file of await ports.files(directory)) {
        const match = file.match(/^(\d+(?:\.\d+)?)_(\d+(?:\.\d+)?)(?:_[^/]*)?\.mp4$/i);
        if (!match) continue;
        const start = normalizedTime(Number(match[1]));
        const end = normalizedTime(Number(match[2]));
        if (clipCoversVisitStart(start, end, startedAt)) {
            const gap = Math.abs(start - startedAt);
            if (!best || gap < best.gap) best = { file: join(directory, file), endAt: end, spanMs: end - start, gap };
        }
    }
    if (best && ports.exists(best.file)) return { file: best.file, endAt: best.endAt, spanMs: best.spanMs };
    for (const { clip, startAt, endAt } of overlapping) {
        const file = clip.resources?.video?.file;
        if (file) {
            const candidate = file.startsWith('/') ? file : join(directory, file);
            if (ports.exists(candidate)) return { file: candidate, endAt, spanMs: endAt - startAt };
        }
    }
    return undefined;
}

// --- The camera alert decision ------------------------------------------------------------------
export type SeenAlertMode = 'all' | 'named' | 'off';
export const isSeenAlertMode = (value: unknown): value is SeenAlertMode => value === 'all' || value === 'named' || value === 'off';

// Made once for a new seen visit. Precedence: muted species, camera off, Named-only with an unidentified animal, then allowed.
export function decideSeenAlert(mode: SeenAlertMode, muted: boolean, species: string): SeenAlert {
    if (muted) return { allowed: false, reason: 'muted' };
    if (mode === 'off') return { allowed: false, reason: 'camera_off' };
    if (mode === 'named' && species === UNIDENTIFIED_ANIMAL) return { allowed: false, reason: 'unnamed' };
    return { allowed: true, reason: 'allowed' };
}

// --- Committing a detection -------------------------------------------------------------------
// main.ts runs decideSeenCommit and then mergeSeenDetection for every animal detection that has a
// label (or has waited out the unidentified grace period). The unit tests call these same
// functions, so the order of the checks below is tested rather than copied.

// What the decision reads from the store; KestrelStore satisfies it as is.
export interface SeenLookup {
    getVisit(id: string): Visit | undefined;
    findSeenNear(cameraId: string, at: number, windowMs: number): Visit | undefined;
    findRecentSeenVisit(cameraId: string, species: string, since: number): Visit | undefined;
}

export type SeenCommitDecision =
    // The same animal at the same moment: fold the detection into this visit.
    | { action: 'merge'; target: Visit }
    // The species was already SEEN on this camera inside the cooldown: nothing to do. (A call that
    // was only heard does not count; the seen visit is created and linked to it.)
    | { action: 'skip' }
    // A genuinely new visit.
    | { action: 'create' };

function findSameMomentVisit(lookup: SeenLookup, tracker: SameMomentTracker, cameraId: string, at: number): Visit | undefined {
    const trackedId = tracker.find(cameraId, at);
    const tracked = trackedId ? lookup.getVisit(trackedId) : undefined;
    if (tracked && tracked.kind === 'seen' && tracked.camera.id === cameraId) return tracked;
    return lookup.findSeenNear(cameraId, at, SAME_MOMENT_WINDOW_MS);
}

// The same-moment check comes first: the cooldown is per species, so on its own it calls a second
// label for the same animal a different visit (which is the bug this check exists to prevent).
export function decideSeenCommit(
    lookup: SeenLookup,
    tracker: SameMomentTracker,
    cooldownMs: number,
    detection: { cameraId: string; startedAt: number; species: string },
): SeenCommitDecision {
    const target = findSameMomentVisit(lookup, tracker, detection.cameraId, detection.startedAt);
    if (target) return { action: 'merge', target };
    if (lookup.findRecentSeenVisit(detection.cameraId, detection.species, detection.startedAt - cooldownMs)) return { action: 'skip' };
    return { action: 'create' };
}

// What the merge needs besides the store.
export interface SeenMergePorts {
    store: { applySeenMerge(visitId: string, update: SeenMergeUpdate): Visit | undefined };
    tracker: SameMomentTracker;
    groupFor(species: string): VisitGroup;
    usualSuggestions(cameraId: string, species: string): Suggestion[];
    isMuted(species: string): boolean;
}

export interface SeenMergeResult {
    // The visit after the merge (the target itself when nothing changed).
    visit: Visit;
    plan: SeenMergePlan;
    // True when the stored visit changed. The caller then rewrites the photo if plan.replaceMedia,
    // re-links a heard call if plan.speciesChanged, and publishes visit_updated.
    changed: boolean;
}

export function mergeSeenDetection(ports: SeenMergePorts, target: Visit, incoming: IncomingSeen): SeenMergeResult {
    const plan = planSeenMerge(target, incoming);
    // The animal is still here: later detections of it also belong to this visit.
    ports.tracker.remember(target.camera.id, target.id, Math.min(target.startedAt, incoming.startedAt), incoming.startedAt);
    if (!plan.changed) return { visit: target, plan, changed: false };
    const updated = ports.store.applySeenMerge(target.id, {
        species: plan.species,
        speciesChanged: plan.speciesChanged,
        grp: plan.speciesChanged ? ports.groupFor(plan.species) : target.grp,
        status: plan.status,
        score: plan.score,
        labelScore: plan.labelScore,
        startedAt: plan.startedAt,
        suggestions: plan.suggestions,
        usual: plan.speciesChanged ? ports.usualSuggestions(target.camera.id, plan.species) : [],
        detectionLabel: plan.detectionLabel,
        muted: plan.speciesChanged ? ports.isMuted(plan.species) : target.muted,
        replaceMedia: plan.replaceMedia,
    });
    return updated ? { visit: updated, plan, changed: true } : { visit: target, plan, changed: false };
}

// Runs tasks one at a time per key, in the order they were queued: two detections of the same
// animal on one camera must not both decide "no visit yet" and each create one. A task that fails
// does not block the next, and a key with nothing queued is forgotten, so the map cannot grow.
export class KeyedQueue {
    private readonly tails = new Map<string, Promise<void>>();

    get queuedKeys(): number {
        return this.tails.size;
    }

    run<T>(key: string, task: () => Promise<T>): Promise<T> {
        const previous = this.tails.get(key) ?? Promise.resolve();
        const result = previous.then(task);
        const tail = result.then(() => undefined, () => undefined);
        this.tails.set(key, tail);
        void tail.then(() => { if (this.tails.get(key) === tail) this.tails.delete(key); });
        return result;
    }
}

// Confirming "not an animal" or "unknown" would record a species that does not exist: the reviewer picks a species, or Unidentified animal, instead.
export function isConfirmableSpecies(species: string): boolean {
    return species !== 'not_animal' && species !== 'unknown';
}
