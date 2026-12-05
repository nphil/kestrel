// The words and rules of the camera-alert review (the AI check-up's "Review camera alerts"), kept apart from the screen so they can be tested.
import type { AlertReviewStats, Visit } from "./types.ts";

/** What a person can answer about one visit. `species` is the "Change species" picker's answer, which carries the species. */
export type ReviewAnswer = "right" | "change" | "animal" | "not_animal" | "unknown" | "skip";

/** A species name the server will take as "this is right". The server refuses a confirmation of these (400). */
export function isConfirmable(species: string | undefined): boolean {
  return !!species && species !== "not_animal" && species !== "unknown";
}

/** "Species is right" makes sense only for a real species name. */
export function canSayRight(visit: Pick<Visit, "species">): boolean {
  return isConfirmable(visit.species) && visit.species !== "Unidentified animal";
}

/** What each key does. Arrows mirror the swipes: right = right, left = not an animal, up = can't tell, down = skip. */
export function answerForKey(key: string): ReviewAnswer | "open" | null {
  switch (key.length === 1 ? key.toLowerCase() : key) {
    case "ArrowRight": case "y": return "right";
    case "ArrowLeft": case "n": return "not_animal";
    case "ArrowUp": case "t": return "unknown";
    case "ArrowDown": case "s": return "skip";
    case "a": return "animal";
    case "c": return "change";
    case "o": return "open";
    default: return null;
  }
}

/** The swipe a drag of (dx, dy) pixels means, or null while it is short or too diagonal to be sure. */
export function answerForSwipe(dx: number, dy: number, threshold = 80): ReviewAnswer | null {
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  if (Math.max(ax, ay) < threshold || Math.abs(ax - ay) < threshold / 3) return null;
  if (ax > ay) return dx > 0 ? "right" : "not_animal";
  return dy < 0 ? "unknown" : "skip";
}

export interface AlertSummary { totals: string; reviewed: string; unknown: string | null; held: string | null }

const noun = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

/** What the check-up says about one camera's last days of alerts. These are the reviewed samples, not a false-alert rate over every visit; with no
 * definite verdict on an allowed visit there is nothing to say yet. Null when the plugin sent none (an older server) or the camera had no alerts. */
export function alertSummary(stats: AlertReviewStats | undefined | null): AlertSummary | null {
  if (!stats || !(stats.allowed + stats.held > 0)) return null;
  const n = stats.reviewedAllowed;
  return {
    totals: `${stats.allowed} allowed · ${stats.held} held`,
    reviewed: n > 0 ? `Of ${noun(n, "reviewed alert", "reviewed alerts")}, ${stats.notAnimalAllowed} ${stats.notAnimalAllowed === 1 ? "wasn't an animal" : "weren't animals"}` : "Not enough reviews",
    unknown: stats.unknownAllowed > 0 ? `${stats.unknownAllowed} marked can't tell` : null,
    held: stats.confirmedHeld > 0 ? `${noun(stats.confirmedHeld, "held visit was", "held visits were")} confirmed as animals` : null,
  };
}
