import type { HassConnection, HomeAssistant as LuHomeAssistant } from "lucent-ha";

export type CameraHealth = "ok" | "unstable" | "offline";
export type VisitKind = "seen" | "heard";
export type VisitStatus = "auto" | "learned" | "corrected" | "confirmed" | "not_animal" | "unknown";
export type Group = "bird" | "mammal" | "other" | "unknown";
export type ClipState = "pending" | "ready" | "none" | "deleted";

/** A camera's most recent visit. `kind` and `grp` are optional until the plugin sends them. */
export interface CameraDetection {
  species: string;
  at: string | number;
  visitId: string;
  kind?: VisitKind;
  grp?: Group;
}

export interface Camera {
  id: string | number;
  name: string;
  nvrCardId: string | number | null;
  online: boolean;
  health: CameraHealth;
  drops1h: number;
  wildlife: boolean;
  /** The link to a current picture of the camera (signed by the integration), refreshed by the panel while it is shown. */
  picture?: string | null;
  lastDetection: CameraDetection | null;
}

export interface VisitSuggestion {
  species: string;
  why: "model" | "heard" | "usual";
}

/** One species the second listen (Perch, in the audio service) hears more strongly than the one the microphone's detector named. */
export interface AudioAlternative {
  species: string;
  scientific?: string | null;
  /** 0 to 1: how likely it is, if the sound can only be one of the species that live here. */
  score: number;
  /** Persistence: how many half-second steps in a row held at least 90% of the best score. */
  windowsHigh?: number | null;
  /** Where in the original clip it is strongest (the best five seconds), in seconds. */
  window?: { start: number; end: number } | null;
}

/** The bird-call preview service's report on one recording. `segment` is the matched moment, in seconds
 * from the start of the original clip. */
export interface AudioInfo {
  state: "pending" | "ready" | "failed";
  segment?: { start: number; end: number } | null;
  cleaned?: boolean;
  method?: string;
  /** How sure Perch is of the detector's species on the matched moment, as it was heard and as it was shipped. */
  scores?: { original: number | null; preview: number | null } | null;
  /** "Could also be": species Perch hears more strongly than the detector's, strongest first. `[]` = nothing stronger; absent = not looked at. */
  alternatives?: AudioAlternative[];
  /** Perch's own view of the species the detector named; `rank` 1 = the one it hears most strongly. */
  announced?: (AudioAlternative & { rank?: number | null }) | null;
}

/** How sure a heard visit is: a confident call, one kept quietly, one a person should look at. */
export type Tier = "likely" | "possible" | "check";
export type TierWhy = "strong" | "repeated" | "models_agree" | "models_disagree" | "second_opinion_only" | "weak" | "rare_here" | "new_here" | "birdnet_unlikely";
/** One listening model's answer for a recording. `named` named the visit's species, `agree` said the same, `other` named a different species. */
export interface ModelCall {
  model: string;
  label: string;
  species: string;
  score: number | null;
  role: "named" | "agree" | "other";
}

/** The camera alert decision Kestrel made when a new camera visit was created; absent on older visits and on heard ones. */
export interface SeenAlert { allowed: boolean; reason: "allowed" | "muted" | "camera_off" | "unnamed" | "checker" }

export interface Visit {
  id: string;
  camera: { id: string | number; name: string };
  kind: VisitKind;
  startedAt: string | number;
  species: string;
  grp: Group;
  status: VisitStatus;
  score: number;
  snapshot?: string | null;
  crop?: string | null;
  clip: { state: ClipState; expectedReadyAt?: string | number | null; url?: string | null; media?: string | null; /** `"user"` when somebody deleted it from Kestrel, `"retention"` when Kestrel removed it after 90 days because the visit was never confirmed (both as opposed to the file having gone missing). */ deletedBy?: string | null };
  heard?: { visitId: string; species: string; hasAudio: boolean; audio_url?: string | null; audio?: string | null; audioOriginal?: string | null; audioInfo?: AudioInfo | null } | null;
  suggestions: VisitSuggestion[];
  firstEver: boolean;
  muted: boolean;
  seenAlert?: SeenAlert;
  /** A camera visit's picture revision: it moves on whenever a better detection replaces the photo. An answer names the revision it was given about, so it is not taken for a picture the person never saw. Absent from an older plugin and on heard visits. */
  cropRevision?: number;
  audio?: string | null;
  /** The untouched recording, when `audio` is a cleaned preview of it. */
  audioOriginal?: string | null;
  /** How `audio` was prepared. While `state` is pending, `audio` is still the original. */
  audioInfo?: AudioInfo | null;
  /** Heard visits recorded after the upgrade: how sure the call is. Never on a camera ("seen") visit. */
  tier?: Tier;
  /** Why that tier, most important reason first. */
  tierWhy?: TierWhy[];
  /** 0..1: how likely this species is here this week (BirdNET-Go). Informational. */
  occurrence?: number | null;
  /** Other calls of the same species on the same microphone within 5 minutes. */
  repeats?: number;
  /** What each listening model said. */
  models?: ModelCall[];
  /** BirdNET-Go's own "this may not be a real call" tag, kept while every call of the visit carries it. Such a visit is never Likely. */
  unlikely?: boolean;
  /** Seen visits: the wildlife classifier's confidence (0..1) in the label, for the saved crop. Null or absent = unknown. */
  labelScore?: number | null;
  /** Seen visits, only on the answer for one visit and only while its clip is ready: what the detector drew around the animal while the clip was recorded. */
  detections?: VisitDetections;
}

/** One box the detector drew, as a share (0..1, top-left origin) of the frame the clip shows. `score` is how sure the detector is that something is there,
 * not how sure it is of the species; `id` is its own name for the animal, the same on every frame for as long as it follows it; `label` is the wildlife
 * classifier's species, only on a frame where it had one, and `labelScore` its confidence, which is almost never passed on. */
export interface DetectionBox { x: number; y: number; w: number; h: number; className: string; score: number; id?: string; label?: string; labelScore?: number }

/** Everything the detector saw at one moment: `t` is that detection event's own time (wall-clock ms) and every box is an animal in the same picture. */
export interface DetectionFrame { t: number; boxes: DetectionBox[] }

/** The detector's track for a visit's clip, oldest frame first. A frame's moment in the video is `t + offsetMs - clipStartAt` ms from the clip's first frame
 * (`clipStartAt`, wall-clock ms): a positive `offsetMs` means the video runs behind the detector. */
export interface VisitDetections { clipStartAt: number; offsetMs: number; frames: DetectionFrame[] }

export interface Species {
  species: string;
  grp: Group;
  seen: boolean;
  heard: boolean;
  first: string | null;
  last: string | null;
  count30d: number;
  hasPhoto: boolean;
  cameras: Record<string, number>;
  hours: number[];
  newThisYear: boolean;
  /** Latin name ("Thryothorus ludovicianus"); null or absent while Home Assistant does not know it yet. */
  scientific?: string | null;
  /** Per-kind evidence, 30-day counts and latest times. Optional until the plugin sends them. */
  seenCount30d?: number;
  heardCount30d?: number;
  lastSeenAt?: string | number | null;
  lastHeardAt?: string | number | null;
  lastSeenCamera?: string | number | null;
  lastHeardCamera?: string | number | null;
  photo?: string | null;
  image?: string | null;
  photo_url?: string | null;
  referenceImage?: string | null;
  referenceImageInfoUrl?: string | null;
  /** The window the list was asked for (`kestrel/species` with `period`): visits in it, and how many of those were seen on camera and heard. */
  periodCount?: number;
  periodSeen?: number;
  periodHeard?: number;
}

/** Who took a species' reference photo and under which licence (`referenceImageInfoUrl`). Any part may be "", `page` is an https link or "". */
export interface PhotoCredit { source: string; credit: string; licence: string; page: string }

/** One camera's alerts over the last `days` days. `reviewedAllowed` counts definite verdicts (animal or not) on allowed visits; unknown is apart. Reviewed samples, not a rate over all visits. */
export interface AlertReviewStats { days: number; allowed: number; held: number; reviewedAllowed: number; notAnimalAllowed: number; unknownAllowed: number; confirmedHeld: number }

/** What one camera's alert checker is doing: learning from answers, testing itself on new alerts, or holding back what looks like a false alarm. */
export type SeenCheckerMode = "auto" | "off";
export interface CheckerSummary {
  mode: SeenCheckerMode;
  state: "off" | "learning" | "trial" | "active";
  /** Answers it can learn from on this camera, and how many of each kind it needs before it tests itself. */
  learning: { real: number; notAnimal: number; need: number };
  trial?: { startedAt: number; real: number; notAnimal: number; dates: number; held: number; needReal: number; needNotAnimal: number; needDates: number };
  activeSince?: number;
  passedOn?: { real: number; notAnimal: number; dates: number; held: number };
  droppedBack?: { at: number; reason: "real_miss" };
  lastTrialEnded?: { at: number; reason: "real_miss" | "expired" };
}

export interface Health {
  detector: { name: string; provider: string; avgMs: number | null; checksToday: number };
  gpu: { usedMiB: number; totalMiB: number; util: number };
  cameras: Array<{ id: string | number; checksToday: number; emptyChecksToday: number; visitsToday: number; /** Absent from a plugin that predates the alert review. */ alerts?: AlertReviewStats; /** Absent from a plugin that predates the alert checker. */ checker?: CheckerSummary }>;
  storage: { dbMB: number; mediaMB: number; budgetMB: number };
  /** The camera clips Kestrel keeps for people. They live on the NAS, outside the working space that `storage` measures, and nothing deletes them by itself. */
  clips?: { stored: { count: number; bytes: number } };
  birdnet: { online: boolean; lastHeardAt: string | number | null } | null;
  birdnetLink?: string | null;
  corrections: { total: number; sinceRetrain: number };
}

/** What a camera's new animal visits may notify: every one, only those with a species name, or none. A camera with no entry is "all". */
export type SeenAlertMode = "all" | "named" | "off";

export interface Settings {
  mutedSpecies: string[];
  heardNotify: "new_only" | "never";
  /** Per camera id; absent from a plugin that predates the setting. */
  seenAlertModes?: Record<string, SeenAlertMode>;
  /** Per camera id (a camera with no entry is "auto"); absent from a plugin that predates the alert checker. */
  seenCheckerModes?: Record<string, SeenCheckerMode>;
}

/** BirdNET-Go's local species filter: how strict it is, and how many species that lets through where the microphone is. */
export interface RangeFilter {
  /** 0.01 is 1%: a species must be at least that likely at this place and time of year. */
  threshold: number;
  speciesCount: number;
  latitude: number | null;
  longitude: number | null;
  /** When BirdNET-Go last rebuilt its species list; it changes once a new threshold has taken effect. */
  updatedAt: string | null;
  /** BirdNET-Go is still rebuilding its species list; `speciesCount` may be the old one. */
  rebuilding: boolean;
  /** Only a Home Assistant administrator can change it. */
  canChange: boolean;
}

/** Whether a heard recording is exempt from BirdNET-Go's age clean-up (`kestrel/recording/keep/get` and `/set`). */
export interface KeptRecording {
  /** BirdNET-Go has a saved recording for it that can be locked. False hides the control: nothing can be kept. */
  keepable: boolean;
  kept: boolean;
  /** Only a Home Assistant administrator can change it. */
  canChange: boolean;
}

/** How Kestrel offers to keep BirdNET-Go's bird recordings: for that many days, or (`"space"`) until the disk they are saved to runs low on room. */
export type RetentionChoice = "30" | "60" | "90" | "space";

/** The disk BirdNET-Go saves its recordings to. */
export interface RetentionStorage { usedBytes: number; totalBytes: number }

/** How long BirdNET-Go keeps its recordings and how full their disk is (`kestrel/recording_retention/get` and `/set`). */
export interface RecordingRetention {
  /** How BirdNET-Go is set now. `"off"`: it removes nothing. `"other"`: a rule set in BirdNET-Go that Kestrel does not offer, such as 45 days. */
  keep: RetentionChoice | "off" | "other";
  /** The age at which BirdNET-Go removes a recording, when it goes by age and the age is a whole number of days. */
  days: number | null;
  /** Going by space: how full the disk may get, in percent, before the oldest recordings are removed. */
  spacePercent: number;
  /** From this fullness, in percent, Kestrel switches a time limit to "until space runs low" by itself, and refuses to set one. */
  guardPercent: number;
  /** Null when neither Home Assistant nor BirdNET-Go could say. */
  storage: RetentionStorage | null;
  /** Recordings that are kept for good, which no clean-up removes. Null when BirdNET-Go could not say. */
  kept: number | null;
  /** BirdNET-Go always leaves at least this many recordings of each species. */
  minClips: number | null;
  /** BirdNET-Go tidies up this often. */
  checkMinutes: number | null;
  /** Only a Home Assistant administrator can change it. */
  canChange: boolean;
}

/** How many camera clips Kestrel keeps for some set of visits, and the space they take. */
export interface ClipTotals { count: number; bytes: number }
/** `kestrel/clips/storage`. With an age limit, `count` / `bytes` are only the clips from before it (what deleting them would remove). */
export interface ClipStorage extends ClipTotals {
  /** When the oldest kept clip's visit started, in milliseconds. */
  oldestAt: number | null;
  /** `notAnimal` also holds the visits marked "Can't tell". */
  byReason: { notAnimal: ClipTotals; unconfirmed: ClipTotals };
  /** Only a Home Assistant administrator can delete clips. */
  canDelete: boolean;
}
export interface ClipDeleteResult { deleted: number; freedBytes: number }
/** Which clips to delete: exactly one of these. */
export type ClipChoice = { visit_ids: string[] } | { older_than: number } | { reason: "notAnimal" };

export interface VisitPage { items: Visit[]; next?: string | null; }
export interface SpeciesDetail {
  species?: Species;
  visits?: Visit[];
  recentVisits?: Visit[];
  calls?: Visit[];
  [key: string]: unknown;
}

/** One reference recording of a species: a clip from a public sound library (never one of the user's own recordings), played through a signed Home Assistant link. */
export interface ReferenceClip {
  /** Opaque: `xc-694038` or `inat-1944677`. */
  id: string;
  kind: "song" | "call" | "other";
  /** What to call it: "Song", "Call", "Recording" (a lone iNaturalist clip), "Clip 1", "Clip 2", "Clip 3" (several). Shown as it comes. */
  label: string;
  source: "xeno-canto" | "inaturalist";
  /** The source's name for people: "Xeno-canto" or "iNaturalist". */
  sourceName: string;
  /** The recordist or observer; "" when unknown. */
  credit: string;
  /** "CC BY-NC-SA 4.0", "All rights reserved"...; "" when unknown. */
  licence: string;
  /** "A" to "E" (Xeno-canto only). */
  quality: string | null;
  seconds: number | null;
  /** The page about this recording at its source. */
  page: string;
  /** The signed Home Assistant media link; valid for 12 hours, like every media link. */
  url: string;
}

/** What the server says about the reference recordings of one species. `ready` carries 1 to 3 clips; `none` is a stable "no reference recording exists";
 * `unavailable` is "could not look it up right now, try again". */
export interface ReferenceSounds {
  species: string;
  scientific: string | null;
  state: "ready" | "none" | "unavailable";
  clips: ReferenceClip[];
}
/** What Home Assistant hands the panel: the toolkit's slice of it, with the calls Kestrel makes typed more strictly. */
export interface HomeAssistant extends LuHomeAssistant {
  callWS<T = unknown>(message: Record<string, unknown>): Promise<T>;
  connection: HassConnection & {
    /** `resubscribe: false`: after a reconnect the panel subscribes again itself (and can retry), instead of the library doing it once. */
    subscribeMessage<T>(callback: (message: T) => void, message: Record<string, unknown>, options?: { resubscribe?: boolean }): Promise<() => Promise<void>>;
  };
  user?: NonNullable<LuHomeAssistant["user"]> & { id?: string };
}
export interface KestrelCardConfig { type?: string; view?: "live" | "visit" | "wildlife" | "insights"; }
export interface KestrelPush {
  type?: "event";
  event?: { type: "visit_new" | "visit_updated" | "visit_deleted" | "camera" | "checker"; data: unknown };
}
export interface VisitQuery {
  camera?: string;
  species?: string;
  kind?: VisitKind;
  status?: VisitStatus;
  before?: string;
  limit?: number;
}
