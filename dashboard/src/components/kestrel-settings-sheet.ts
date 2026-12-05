import { BASE_CSS, type LuCloseDetail } from "lucent-ha";
import { LitElement, css, html, nothing, type PropertyValues } from "lit";
import { api } from "../api.ts";
import { birdnetFailure } from "../format.ts";
import type { Camera, HomeAssistant, RangeFilter, SeenAlertMode, SeenCheckerMode } from "../types.ts";
import "./kestrel-clip-storage.ts";
import "./kestrel-recording-retention.ts";

/** The named steps of BirdNET-Go's local species filter. `threshold` is how likely a species has to be here, at this time of year. */
const STEPS = [
  { threshold: 0.01, label: "Loose", about: "Lets in almost everything that could possibly turn up, rare visitors included." },
  { threshold: 0.03, label: "Balanced", about: "Skips the long shots but keeps the species that plausibly pass through." },
  { threshold: 0.05, label: "Strict", about: "Mostly the species you would expect here. Fewer wrong guesses." },
  { threshold: 0.1, label: "Very strict", about: "Only the most expected species. Rare visitors may be missed." },
] as const;
const OPTIONS = STEPS.map((step) => ({ value: String(step.threshold), label: step.label }));
/** BirdNET-Go rebuilds its list in the background; while it has not finished, look again every few seconds, a few times. */
const RECHECK_MS = 3000;
const RECHECKS = 5;

const ALERT_OPTIONS: { value: SeenAlertMode; label: string }[] = [
  { value: "all", label: "All" },
  { value: "named", label: "Named only" },
  { value: "off", label: "Off" },
];
const ALERT_ABOUT: Record<SeenAlertMode, string> = {
  all: "Every new animal visit can notify.",
  named: "Only visits Kestrel could name. Unidentified animals are recorded but stay quiet.",
  off: "Visits are recorded, but this camera never notifies.",
};
const CHECKER_OPTIONS: { value: SeenCheckerMode; label: string }[] = [
  { value: "auto", label: "Auto" },
  { value: "off", label: "Off" },
];
const CHECKER_ABOUT: Record<SeenCheckerMode, string> = {
  auto: "Kestrel learns from your answers which alerts on this camera are false alarms, tests itself on new alerts, and only then holds them back. Held alerts stay in the check-up, and it switches itself off if it ever holds back a real animal.",
  off: "Nothing is held back by the checker on this camera.",
};

const percent = (threshold: number): string => `${Math.round(threshold * 1000) / 10}%`;

/** Kestrel's settings: how strict BirdNET-Go's local species filter is (with how many species it lets through), how long its bird recordings are kept
 * (`kestrel-recording-retention`), and the saved camera clips (`kestrel-clip-storage`).
 * Kestrel glue over the toolkit's sheet and segmented control. `open` shows it; fires `close` ({ reason }) after the exit motion. */
export class KestrelSettingsSheet extends LitElement {
  static properties = {
    hass: { attribute: false },
    open: { type: Boolean },
    history: { type: Boolean },
    _filter: { state: true },
    _loading: { state: true },
    _loadError: { state: true },
    _saving: { state: true },
    _saveError: { state: true },
    cameras: { attribute: false },
    _modes: { state: true },
    _modesError: { state: true },
    _modesSaving: { state: true },
    _checkerModes: { state: true },
  };

  declare hass: HomeAssistant | undefined;
  declare open: boolean;
  /** Add a history entry while open, so Back closes it (a panel does; a card must not). */
  declare history: boolean;
  declare _filter: RangeFilter | null;
  declare _loading: boolean;
  declare _loadError: string;
  /** The threshold being saved, or null. */
  declare _saving: number | null;
  declare _saveError: string;
  /** The wildlife cameras the alert preference is offered for. */
  declare cameras: Camera[];
  /** Saved per-camera alert modes; null until read (or when the plugin predates the setting). */
  declare _modes: Record<string, SeenAlertMode> | null;
  declare _modesError: string;
  declare _modesSaving: boolean;
  /** Saved per-camera alert checker modes; null until read (or when the plugin predates the checker, which then has no control to show). */
  declare _checkerModes: Record<string, SeenCheckerMode> | null;

  private _recheckTimer = 0;
  private _generation = 0;

  constructor() {
    super();
    this.open = false;
    this.history = false;
    this._filter = null;
    this._loading = false;
    this._loadError = "";
    this._saving = null;
    this._saveError = "";
    this.cameras = [];
    this._modes = null;
    this._checkerModes = null;
    this._modesError = "";
    this._modesSaving = false;
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    this._stopRechecking();
  }

  protected willUpdate(changed: PropertyValues<this>): void {
    if (changed.has("open") && this.open) void this._load();
    if (changed.has("open") && !this.open) this._stopRechecking();
  }

  private _stopRechecking(): void {
    window.clearTimeout(this._recheckTimer);
    this._generation++;
  }

  private async _load(): Promise<void> {
    const hass = this.hass;
    if (!hass) return;
    const generation = ++this._generation;
    this._loading = true;
    this._loadError = "";
    this._saveError = "";
    void this._loadModes(hass, generation);
    try {
      const filter = await api.rangeFilter(hass);
      if (generation !== this._generation) return;
      this._filter = filter;
      this._recheckWhileRebuilding(filter, 0);
    } catch (error) {
      if (generation === this._generation) this._loadError = birdnetFailure(error);
    } finally {
      if (generation === this._generation) this._loading = false;
    }
  }

  private async _loadModes(hass: HomeAssistant, generation: number): Promise<void> {
    try {
      const settings = await api.settings(hass);
      if (generation === this._generation) { this._modes = settings.seenAlertModes ?? {}; this._checkerModes = settings.seenCheckerModes ?? null; this._modesError = ""; }
    } catch {
      if (generation === this._generation) this._modesError = "Kestrel couldn't read the camera alert settings.";
    }
  }

  private async _chooseMode(cameraId: string, event: CustomEvent<{ value: string }>): Promise<void> {
    event.stopPropagation();
    const hass = this.hass;
    const before = this._modes;
    const mode = event.detail.value as SeenAlertMode;
    if (!hass || !before || this._modesSaving || !ALERT_OPTIONS.some((option) => option.value === mode)) return;
    if ((before[cameraId] ?? "all") === mode) return;
    const next = { ...before, [cameraId]: mode };
    this._modes = next;
    this._modesSaving = true;
    this._modesError = "";
    try {
      const saved = await api.setSettings(hass, { seenAlertModes: next });
      this._modes = saved.seenAlertModes ?? next;
    } catch {
      this._modes = before;
      this._modesError = "The alert setting couldn't be saved. Nothing was changed.";
    } finally { this._modesSaving = false; }
  }

  private async _chooseChecker(cameraId: string, event: CustomEvent<{ value: string }>): Promise<void> {
    event.stopPropagation();
    const hass = this.hass;
    const before = this._checkerModes;
    const mode = event.detail.value as SeenCheckerMode;
    if (!hass || !before || this._modesSaving || !CHECKER_OPTIONS.some((option) => option.value === mode)) return;
    if ((before[cameraId] ?? "auto") === mode) return;
    const next = { ...before, [cameraId]: mode };
    this._checkerModes = next;
    this._modesSaving = true;
    this._modesError = "";
    try {
      const saved = await api.setSettings(hass, { seenCheckerModes: next });
      this._checkerModes = saved.seenCheckerModes ?? next;
    } catch {
      this._checkerModes = before;
      this._modesError = "The alert checker setting couldn't be saved. Nothing was changed.";
    } finally { this._modesSaving = false; }
  }

  private _renderAlerts() {
    const cameras = this.cameras.filter((camera) => camera.wildlife);
    if (!cameras.length) return html`<p class="note">No wildlife cameras yet.</p>`;
    if (!this._modes) return this._modesError ? html`<p class="problem" role="alert"><ha-icon .icon=${"mdi:alert-circle-outline"}></ha-icon><span>${this._modesError}</span></p>` : html`<kestrel-lu-state kind="loading" variant="text" count="2" heading="Reading alert settings"></kestrel-lu-state>`;
    return html`${cameras.map((camera) => {
      const mode = this._modes?.[String(camera.id)] ?? "all";
      const checker = this._checkerModes?.[String(camera.id)] ?? "auto";
      return html`<div class="camera"><span class="name">${camera.name}</span>
        <kestrel-lu-segmented .label=${`${camera.name} alerts`} .options=${ALERT_OPTIONS} .value=${mode} ?disabled=${this._modesSaving} @lu-change=${(event: CustomEvent<{ value: string }>) => this._chooseMode(String(camera.id), event)}></kestrel-lu-segmented>
        <p class="about">${ALERT_ABOUT[mode]}</p>
        ${this._checkerModes ? html`<span class="sub">Alert checker</span>
          <kestrel-lu-segmented .label=${`${camera.name} alert checker`} .options=${CHECKER_OPTIONS} .value=${checker} ?disabled=${this._modesSaving} @lu-change=${(event: CustomEvent<{ value: string }>) => this._chooseChecker(String(camera.id), event)}></kestrel-lu-segmented>
          <p class="about">${CHECKER_ABOUT[checker]}</p>` : nothing}</div>`;
    })}
      ${this._modesError ? html`<p class="problem" role="alert"><ha-icon .icon=${"mdi:alert-circle-outline"}></ha-icon><span>${this._modesError}</span></p>` : nothing}`;
  }

  private _recheckWhileRebuilding(filter: RangeFilter, done: number): void {
    window.clearTimeout(this._recheckTimer);
    if (!filter.rebuilding || done >= RECHECKS) return;
    const generation = this._generation;
    this._recheckTimer = window.setTimeout(async () => {
      const hass = this.hass;
      if (!hass || generation !== this._generation) return;
      try {
        const latest = await api.rangeFilter(hass);
        if (generation !== this._generation) return;
        // The list is newer once BirdNET-Go has finished rebuilding it.
        this._filter = latest;
        this._recheckWhileRebuilding({ ...latest, rebuilding: latest.updatedAt === filter.updatedAt }, done + 1);
      } catch {
        // The next look, or the person pressing a step, will say if BirdNET-Go is really gone.
      }
    }, RECHECK_MS);
  }

  private async _choose(event: CustomEvent<{ value: string }>): Promise<void> {
    event.stopPropagation();
    const hass = this.hass;
    const filter = this._filter;
    const threshold = Number(event.detail.value);
    if (!hass || !filter?.canChange || this._saving !== null || !Number.isFinite(threshold)) return;
    if (Math.abs(threshold - filter.threshold) < 1e-6) return;
    const generation = ++this._generation;
    window.clearTimeout(this._recheckTimer);
    this._saving = threshold;
    this._saveError = "";
    try {
      const saved = await api.setRangeFilter(hass, threshold);
      if (generation !== this._generation) return;
      this._filter = saved;
      this._recheckWhileRebuilding(saved, 0);
    } catch (error) {
      if (generation === this._generation) this._saveError = birdnetFailure(error);
    } finally {
      if (generation === this._generation) this._saving = null;
    }
  }

  private _onClose(event: CustomEvent<LuCloseDetail>): void {
    event.stopPropagation();
    this.dispatchEvent(new CustomEvent("close", { detail: event.detail }));
  }

  private _renderFilter(filter: RangeFilter) {
    const saving = this._saving !== null;
    const shown = this._saving ?? filter.threshold;
    const step = STEPS.find((candidate) => Math.abs(candidate.threshold - shown) < 1e-6);
    const place = filter.latitude !== null && filter.longitude !== null ? ` near ${filter.latitude.toFixed(2)}°, ${filter.longitude.toFixed(2)}°` : "";
    return html`
      <div class="count" role="status">
        <strong>${saving ? "…" : filter.speciesCount}</strong>
        <span>${saving ? "BirdNET-Go is updating its list" : filter.rebuilding ? "species allowed (updating…)" : `species allowed${place}`}</span>
      </div>
      <kestrel-lu-segmented label="Local species filter" .options=${OPTIONS} .value=${step ? String(step.threshold) : ""} ?disabled=${saving || !filter.canChange} @lu-change=${this._choose}></kestrel-lu-segmented>
      <p class="about">${step ? html`<strong>${step.label}.</strong> ${step.about}` : html`<strong>Custom.</strong> Set to ${percent(shown)} in BirdNET-Go.`} Species must be at least ${percent(shown)} likely here.</p>
      ${saving ? html`<p class="note" role="status"><kestrel-lu-chip kind="info" label="Saving…"></kestrel-lu-chip></p>` : nothing}
      ${this._saveError ? html`<p class="problem" role="alert"><ha-icon .icon=${"mdi:alert-circle-outline"}></ha-icon><span>${this._saveError} Nothing was changed.</span></p>` : nothing}
      ${filter.canChange ? nothing : html`<p class="note">Only a Home Assistant administrator can change this.</p>`}`;
  }

  private _renderBody() {
    if (this._filter) return this._renderFilter(this._filter);
    if (this._loading) return html`<kestrel-lu-state kind="loading" variant="text" count="3" heading="Asking BirdNET-Go"></kestrel-lu-state>`;
    return html`<kestrel-lu-state kind="error" compact heading="Couldn't read the filter" .message=${this._loadError || "Kestrel couldn't reach BirdNET-Go."} @lu-retry=${() => this._load()}></kestrel-lu-state>`;
  }

  static styles = [BASE_CSS, css`
    :host { display: contents; }
    h3, p { margin: 0; }
    h3 { margin-bottom: var(--lu-space-2); font-size: var(--lu-type-label); font-weight: 600; }
    .intro { margin-bottom: var(--lu-space-4); color: var(--lu-ink-2); font-size: var(--lu-type-label); }
    .count { display: flex; align-items: baseline; flex-wrap: wrap; gap: var(--lu-space-2) var(--lu-space-3); margin-bottom: var(--lu-space-4); }
    .count strong { font-size: var(--lu-type-display); font-weight: 350; font-variant-numeric: tabular-nums; line-height: 1; }
    .count span { color: var(--lu-ink-2); font-size: var(--lu-type-label); }
    .about { margin-top: var(--lu-space-3); color: var(--lu-ink-2); font-size: var(--lu-type-label); }
    .about strong { color: var(--lu-ink); font-weight: 600; }
    .note { margin-top: var(--lu-space-3); color: var(--lu-ink-3); font-size: var(--lu-type-caption); }
    .problem { display: flex; align-items: flex-start; gap: var(--lu-space-2); margin-top: var(--lu-space-3); color: var(--lu-danger); font-size: var(--lu-type-label); }
    .problem ha-icon { flex: none; --mdc-icon-size: 20px; }
    .camera { margin-top: var(--lu-space-4); }
    .name { display: block; margin-bottom: var(--lu-space-2); font-size: var(--lu-type-label); font-weight: 600; }
    .sub { display: block; margin: var(--lu-space-4) 0 var(--lu-space-2); color: var(--lu-ink-2); font-size: var(--lu-type-label); font-weight: 600; }
    .alerts, .recordings, .clips { margin-top: var(--lu-space-6); padding-top: var(--lu-space-5); border-top: 1px solid var(--lu-edge); }
  `];

  render() {
    return html`<kestrel-lu-sheet .open=${this.open} .history=${this.history} engine="native" layer="settings" heading="Settings" subheading="Camera alerts, listening, recordings and saved clips" @lu-close=${this._onClose}>
      <section>
        <h3>Camera alerts</h3>
        <p class="intro">Choose which new animal visits may send a notification. Visits and recordings are always kept, and a visit's alert is decided once when it is first seen.</p>
        ${this._renderAlerts()}
      </section>
      <section class="alerts">
        <h3>Local species filter</h3>
        <p class="intro">BirdNET-Go only reports a sound if that species is likely near you at this time of year. A stricter filter means fewer wrong guesses, but rarer visitors are more likely to be missed.</p>
        ${this._renderBody()}
      </section>
      <section class="recordings">
        <h3>Bird recordings</h3>
        <p class="intro">BirdNET-Go saves a short recording of each bird it hears. Here you choose how long they are kept.</p>
        <kestrel-recording-retention .hass=${this.hass} .active=${this.open}></kestrel-recording-retention>
      </section>
      <section class="clips">
        <h3>Saved clips</h3>
        <p class="intro">Kestrel keeps its own copy of the video from each camera visit. Clips from visits nobody has confirmed are removed after 90 days: confirm a visit to keep its clip. Deleting clips yourself frees space sooner. Photos, species and visits are always kept.</p>
        <kestrel-clip-storage .hass=${this.hass} .active=${this.open}></kestrel-clip-storage>
      </section>
    </kestrel-lu-sheet>`;
  }
}

customElements.define("kestrel-settings-sheet", KestrelSettingsSheet);

declare global { interface HTMLElementTagNameMap { "kestrel-settings-sheet": KestrelSettingsSheet; } }
