import { BASE_CSS, type ToastOptions } from "lucent-ha";
import { LitElement, css, html, nothing, type PropertyValues } from "lit";
import { api, asVisit, isStalePicture, visitCrop, visitPage, visitSnapshot } from "../api.ts";
import { answerForKey, answerForSwipe, canSayRight, isConfirmable, type ReviewAnswer } from "../alert-review.ts";
import { ago } from "../format.ts";
import type { HomeAssistant, Visit } from "../types.ts";

const UNIDENTIFIED = "Unidentified animal";
/** Fetch the next batch while this few cards are left, so the screen never waits at the bottom of the queue. */
const REFILL_AT = 3;

const SAVED: Record<Exclude<ReviewAnswer, "skip" | "change">, string> = { right: "Confirmed", animal: "Marked as an animal", not_animal: "Marked as not an animal", unknown: "Marked as can't tell" };

/** "Review camera alerts": the newest camera visits nobody has judged yet, one at a time with a large picture. A card moves on only after the
 * server has saved the answer; every answer can be undone for 10 seconds. Answers: Species is right, Change species (the host's picker, which
 * calls `pick`), Animal with the species unknown, Not an animal, Can't tell, Skip (writes nothing). Fires `toast` (ToastOptions), `open-visit`
 * ({ id, visit }), `warm-visit`, `change-species` ({ visit }), `saved` and `close`. */
export class KestrelAlertReview extends LitElement {
  static properties = {
    hass: { attribute: false },
    cameraId: { attribute: false },
    /** A sheet (the species picker) is open over this screen: keys belong to it. */
    paused: { type: Boolean },
    _queue: { state: true },
    _skipped: { state: true },
    _phase: { state: true },
    _busy: { state: true },
    _broken: { state: true },
    _drag: { state: true },
  };

  declare hass: HomeAssistant | undefined;
  declare cameraId: string | null;
  declare paused: boolean;
  declare _queue: Visit[];
  declare _skipped: Set<string>;
  declare _phase: "loading" | "ready" | "failed";
  declare _busy: boolean;
  declare _broken: string | null;
  declare _drag: { x: number; y: number } | null;
  private _start: { x: number; y: number; id: number } | null = null;
  private _loadedFor: string | null | undefined = undefined;
  private _refilling = false;

  constructor() {
    super();
    this.cameraId = null;
    this.paused = false;
    this._queue = [];
    this._skipped = new Set();
    this._phase = "loading";
    this._busy = false;
    this._broken = null;
    this._drag = null;
  }

  connectedCallback(): void {
    super.connectedCallback();
    window.addEventListener("keydown", this._onKey);
  }

  disconnectedCallback(): void {
    window.removeEventListener("keydown", this._onKey);
    super.disconnectedCallback();
  }

  protected willUpdate(changed: PropertyValues<this>): void {
    if ((changed.has("hass") || changed.has("cameraId")) && this.hass && this._loadedFor !== this.cameraId) {
      this._loadedFor = this.cameraId;
      void this._load();
    }
  }

  private get _current(): Visit | undefined {
    return this._queue.find((visit) => !this._skipped.has(visit.id));
  }

  private async _fetch(): Promise<Visit[]> {
    return visitPage(await api.review(this.hass as HomeAssistant, { cameraId: this.cameraId })).items;
  }

  private async _load(): Promise<void> {
    this._phase = "loading";
    try { this._queue = await this._fetch(); this._phase = "ready"; }
    catch { this._phase = "failed"; }
  }

  /** The bounded queue is topped up as cards are finished; a failure here keeps what is on screen. */
  private async _refill(): Promise<void> {
    if (this._refilling || !this.hass) return;
    this._refilling = true;
    try {
      const fresh = await this._fetch();
      const have = new Set(this._queue.map((visit) => visit.id));
      this._queue = [...this._queue, ...fresh.filter((visit) => !have.has(visit.id))];
    } catch { /* keep the queue */ }
    finally { this._refilling = false; }
  }

  private _say(toast: ToastOptions): void {
    this.dispatchEvent(new CustomEvent<ToastOptions>("toast", { detail: toast, bubbles: true, composed: true }));
  }

  private _emit(name: string, detail?: unknown): void {
    this.dispatchEvent(new CustomEvent(name, { detail, bubbles: true, composed: true }));
  }

  /** The species picker's answer for the visit it was opened for (`not_animal` and `unknown` are its two footer buttons). */
  pick(visitId: string, species: string): void {
    if (this._current?.id !== visitId) return;
    if (species === "not_animal" || species === "unknown") void this._answer(species);
    else void this._answer("change", species);
  }

  private async _answer(answer: ReviewAnswer, species?: string): Promise<void> {
    const visit = this._current;
    if (!visit || !this.hass || this._busy) return;
    if (answer === "skip") { this._skipped = new Set([...this._skipped, visit.id]); return; }
    if (answer === "change" && !species) { this._emit("change-species", { visit }); return; }
    if (answer === "right" && !canSayRight(visit)) {
      if (visit.species !== UNIDENTIFIED) return;
      answer = "animal";
    }
    this._busy = true;
    try {
      if (answer === "right") await api.confirm(this.hass, visit.id, false, visit.cropRevision);
      else await api.correct(this.hass, visit.id, answer === "animal" ? UNIDENTIFIED : answer === "change" ? (species as string) : answer, visit.cropRevision);
    } catch (error) {
      this._busy = false;
      if (isStalePicture(error)) {
        void this._showAgain(visit.id);
        this._say({ message: "The picture changed while you were answering. It was refreshed, so look and answer again.", kind: "error", durationMs: 6000 });
        return;
      }
      this._say({ message: "That answer wasn't saved. Try again.", kind: "error", durationMs: 5000 });
      return;
    }
    this._queue = this._queue.filter((item) => item.id !== visit.id);
    this._busy = false;
    const message = answer === "change" ? `Changed to ${species}` : SAVED[answer];
    this._say({ message, kind: "success", actionLabel: "Undo", onAction: () => void this._undo(visit), durationMs: 10_000 });
    this._emit("saved");
    if (this._queue.filter((item) => !this._skipped.has(item.id)).length <= REFILL_AT) void this._refill();
  }

  /** The card as the server has it now: the answer was refused because its picture was replaced after it was loaded. */
  private async _showAgain(visitId: string): Promise<void> {
    if (!this.hass) return;
    try {
      const fresh = asVisit(await api.visit(this.hass, visitId));
      if (fresh) this._queue = this._queue.map((item) => item.id === visitId ? { ...fresh, seenAlert: item.seenAlert } : item);
    } catch {
      // The next refill shows the visit as it is by then.
    }
  }

  private async _undo(visit: Visit): Promise<void> {
    if (!this.hass) return;
    try {
      const restored = asVisit(await api.undo(this.hass, visit.id));
      this._queue = [{ ...(restored ?? visit), seenAlert: visit.seenAlert }, ...this._queue.filter((item) => item.id !== visit.id)];
      this._skipped = new Set([...this._skipped].filter((id) => id !== visit.id));
      this._say({ message: "Undone", durationMs: 3500 });
      this._emit("saved");
    } catch {
      this._say({ message: "Undo is no longer available. The visit may have updated.", kind: "error", durationMs: 5000 });
    }
  }

  private _showSkipped(): void { this._skipped = new Set(); void this._refill(); }

  // ---- keyboard and swipe: the same answers as the buttons ----------------------------------------------------------------------

  private _onKey = (event: KeyboardEvent): void => {
    if (this.paused || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || !this.getClientRects().length) return;
    const target = event.composedPath()[0] as HTMLElement | undefined;
    if (target?.matches?.("input, textarea, select, [contenteditable]")) return;
    const answer = answerForKey(event.key);
    if (!answer) return;
    event.preventDefault();
    if (answer === "open") { const visit = this._current; if (visit) this._emit("open-visit", { id: visit.id, visit }); }
    else void this._answer(answer);
  };

  private _onDown = (event: PointerEvent): void => {
    if (this._busy || event.button > 0 || (event.target as HTMLElement).closest("a, button, kestrel-lu-button")) return;
    this._start = { x: event.clientX, y: event.clientY, id: event.pointerId };
    (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
  };

  private _onMove = (event: PointerEvent): void => {
    if (!this._start || this._start.id !== event.pointerId) return;
    this._drag = { x: event.clientX - this._start.x, y: event.clientY - this._start.y };
  };

  private _onUp = (event: PointerEvent): void => {
    const start = this._start;
    if (!start || start.id !== event.pointerId) return;
    this._start = null;
    this._drag = null;
    const answer = answerForSwipe(event.clientX - start.x, event.clientY - start.y);
    if (answer) void this._answer(answer);
  };

  private _onCancel = (): void => { this._start = null; this._drag = null; };

  // ---- drawing ------------------------------------------------------------------------------------------------------------------

  static styles = [BASE_CSS, css`
    :host { display: block; min-width: 0; }
    h3, p { margin: 0; }
    .head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--lu-space-2) var(--lu-space-3); margin-bottom: var(--lu-space-3); }
    .head h3 { font-size: var(--lu-type-body); font-weight: 620; }
    .head .chips { display: flex; flex-wrap: wrap; align-items: center; gap: var(--lu-space-2); }
    .card { display: grid; gap: var(--lu-space-4); max-width: 40rem; margin-inline: auto; padding: var(--lu-space-4); }
    .picture { position: relative; overflow: hidden; border-radius: var(--lu-radius-card); touch-action: none; user-select: none; cursor: grab; transition: transform var(--lu-motion-press, 160ms) ease; }
    .picture.dragging { cursor: grabbing; transition: none; }
    .picture kestrel-lu-image { --lu-image-radius: var(--lu-radius-card); }
    .who { display: grid; gap: var(--lu-space-1); }
    .who strong { font-size: var(--lu-type-title); font-weight: 620; line-height: 1.2; overflow-wrap: anywhere; }
    .who span { color: var(--lu-ink-2); font-size: var(--lu-type-label); }
    .answers { display: flex; flex-wrap: wrap; gap: var(--lu-space-2); }
    .more { display: flex; flex-wrap: wrap; gap: var(--lu-space-2); }
    .keys { color: var(--lu-ink-3); font-size: var(--lu-type-caption); }
    @media (hover: none) { .keys { display: none; } }
    @media (prefers-reduced-motion: reduce) { .picture { transition: none; } }
  `];

  render() {
    const close = html`<kestrel-lu-button kind="quiet" label="Done" @click=${() => this._emit("close")}></kestrel-lu-button>`;
    if (this._phase === "loading") return html`<section class="sheet card" aria-busy="true"><kestrel-lu-state kind="loading" variant="text" count="3" heading="Loading camera alerts"></kestrel-lu-state></section>`;
    if (this._phase === "failed") {
      return html`<section class="sheet card"><kestrel-lu-state kind="empty" icon="mdi:cloud-alert" heading="Camera alerts didn't load" message="Kestrel couldn't reach the server."><div slot="action" class="more"><kestrel-lu-button kind="secondary" label="Try again" @click=${() => void this._load()}></kestrel-lu-button>${close}</div></kestrel-lu-state></section>`;
    }
    const visit = this._current;
    if (!visit) {
      const skipped = this._queue.length > 0;
      return html`<section class="sheet card"><kestrel-lu-state kind="empty" icon="mdi:check-circle-outline" heading=${skipped ? "Only skipped visits are left" : "All caught up"} message=${skipped ? "Skipped visits stay unanswered." : "No recent camera visits need a verdict."}><div slot="action" class="more">${skipped ? html`<kestrel-lu-button kind="secondary" label="Show skipped" @click=${this._showSkipped}></kestrel-lu-button>` : nothing}${close}</div></kestrel-lu-state></section>`;
    }
    const left = this._queue.filter((item) => !this._skipped.has(item.id)).length;
    const src = visitCrop(visit) ?? visitSnapshot(visit) ?? "";
    const broken = this._broken === visit.id || !src;
    const held = visit.seenAlert ? !visit.seenAlert.allowed : false;
    const shift = this._drag ? `transform: translate(${this._drag.x}px, ${this._drag.y}px) rotate(${this._drag.x / 40}deg)` : "";
    const sentinel = !isConfirmable(visit.species);
    const name = sentinel ? "No species yet" : visit.species || UNIDENTIFIED;
    return html`<section aria-label="Review camera alerts">
      <div class="head"><h3>Review camera alerts</h3><div class="chips">
        ${visit.seenAlert ? html`<kestrel-lu-chip kind=${held ? "neutral" : "info"} label=${held ? "Held back" : "Alert allowed"}></kestrel-lu-chip>` : nothing}
        <kestrel-lu-chip label=${`${left} to go`}></kestrel-lu-chip>${close}</div></div>
      <article class="sheet card" aria-busy=${this._busy ? "true" : "false"}>
        <div class=${`picture${this._drag ? " dragging" : ""}`} style=${shift} @dragstart=${(event: Event) => event.preventDefault()} @pointerdown=${this._onDown} @pointermove=${this._onMove} @pointerup=${this._onUp} @pointercancel=${this._onCancel}>
          ${broken
            ? html`<kestrel-lu-state kind="empty" compact icon="mdi:image-off-outline" heading="No picture" message="Open the visit to see what is left of it."></kestrel-lu-state>`
            : html`<kestrel-lu-image ratio="16/10" fit="contain" .src=${src} alt=${`${name} at ${visit.camera.name}`} @lu-image-error=${() => { this._broken = visit.id; }}></kestrel-lu-image>`}
        </div>
        <div class="who"><strong>${name}</strong><span>${visit.camera.name} · ${ago(visit.startedAt)}</span></div>
        ${broken ? nothing : html`<div class="answers">
          ${canSayRight(visit) ? html`<kestrel-lu-button kind="primary" icon="mdi:check" label="Species is right" ?disabled=${this._busy} @click=${() => this._answer("right")}></kestrel-lu-button>` : nothing}
          <kestrel-lu-button kind="secondary" icon="mdi:swap-horizontal" label="Change species" ?disabled=${this._busy} @click=${() => this._answer("change")}></kestrel-lu-button>
          <kestrel-lu-button kind="secondary" icon="mdi:paw" label="Animal, species unknown" ?disabled=${this._busy} @click=${() => this._answer("animal")}></kestrel-lu-button>
          <kestrel-lu-button kind="secondary" icon="mdi:close" label="Not an animal" ?disabled=${this._busy} @click=${() => this._answer("not_animal")}></kestrel-lu-button>
          <kestrel-lu-button kind="secondary" icon="mdi:help" label="Can't tell" ?disabled=${this._busy} @click=${() => this._answer("unknown")}></kestrel-lu-button>
        </div>`}
        <div class="more">
          <kestrel-lu-button kind="quiet" icon="mdi:skip-next" label="Skip" ?disabled=${this._busy} @click=${() => this._answer("skip")}></kestrel-lu-button>
          <kestrel-lu-button kind="quiet" icon="mdi:open-in-new" label="Open visit" @pointerdown=${() => this._emit("warm-visit", { id: visit.id })} @click=${() => this._emit("open-visit", { id: visit.id, visit })}></kestrel-lu-button>
        </div>
        <p class="keys">→ right · ← not an animal · ↑ can't tell · ↓ skip · A animal · C change · O open</p>
      </article>
    </section>`;
  }
}

customElements.define("kestrel-alert-review", KestrelAlertReview);

declare global { interface HTMLElementTagNameMap { "kestrel-alert-review": KestrelAlertReview } }
