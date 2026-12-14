/**
 * The demo's settings panel: a **Settings** button in the bottom bar opens a
 * small sheet just above the bar, in the lower half of the screen, so the
 * board in the middle of the view stays visible while the phone points at
 * it. Toggles for the tracking switches and the view, sliders (with the
 * value shown) for the exposure cap, the hold and the quick-pan deadline,
 * and the two presets.
 *
 * This module is DOM only: it reports what was asked for (`onChange`) and the
 * demo decides how to apply it (demo/main.ts). Nothing here runs per frame:
 * the panel is touched only when it is used or the settings change.
 */
import {
  DEFAULT_QUICKPAN_DEADLINE_MS,
  PLAIN,
  presetMatching,
  RANGES,
  RECOMMENDED,
  type DemoSettings,
  type PresetName,
} from './settings.js';

/** Everything the panel shows. */
export interface PanelState {
  preset: PresetName;
  settings: DemoSettings;
  /** `?debug`: frame index and gray thumbnail */
  debug: boolean;
  /** `?outline`: the tags' outlines on the paper */
  outline: boolean;
}

/**
 * `live`: a slider is still moving (only the hold is applied then; the rest
 * waits for the release, so a camera restart happens once).
 */
export type PanelChange = (next: PanelState, live: boolean) => void;

type Toggle = 'roi' | 'quickPan' | 'gyro' | 'gravity' | 'debug' | 'outline';
type Slider = 'exposureMs' | 'carryMs' | 'quickPanDeadlineMs';

const TOGGLES: { key: Toggle; label: string; title: string }[] = [
  { key: 'roi', label: 'ROI search', title: 'search predicted tag edges first (module worker)' },
  { key: 'gyro', label: 'Gyro', title: 'carry the pose through brief losses with the gyro' },
  { key: 'gravity', label: 'Gravity', title: 'resolve flips on a flat, face-up mat' },
  { key: 'quickPan', label: 'Quick pan', title: 'recover from blurred outlines (module worker)' },
  { key: 'outline', label: 'Tag outlines', title: 'draw each tag outline on the paper' },
  { key: 'debug', label: 'Debug', title: 'frame index and gray thumbnail' },
];

const SLIDERS: { key: Slider; label: string; title: string }[] = [
  { key: 'exposureMs', label: 'Max exposure', title: 'camera.maxExposureMs; 0: automatic' },
  { key: 'carryMs', label: 'Hold', title: 'content stays drawn this long into a tracking gap' },
  {
    key: 'quickPanDeadlineMs',
    label: 'Quick pan deadline',
    title: 'quick pan time budget per frame',
  },
];

export class SettingsPanel {
  private state: PanelState;
  private readonly toggles = new Map<Toggle, HTMLInputElement>();
  private readonly sliders = new Map<Slider, { input: HTMLInputElement; value: HTMLElement }>();
  private readonly presetLabel: HTMLElement;
  private readonly statusLine: HTMLElement;

  constructor(
    private readonly root: HTMLElement,
    private readonly button: HTMLButtonElement,
    private readonly bar: HTMLElement,
    state: PanelState,
    private readonly onChange: PanelChange,
    /** the module worker runs (ROI search and quick pan need it) */
    private moduleWorker: boolean,
  ) {
    this.state = clone(state);
    const head = el('div', 'head');
    const title = el('strong');
    title.textContent = 'Settings';
    this.presetLabel = el('span', 'preset');
    head.append(title, this.presetLabel);

    const grid = el('div', 'toggles');
    for (const t of TOGGLES) {
      const label = el('label');
      label.title = t.title;
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.addEventListener('change', () => this.toggle(t.key, input.checked));
      label.append(input, document.createTextNode(` ${t.label}`));
      grid.append(label);
      this.toggles.set(t.key, input);
    }

    const sliders = el('div', 'sliders');
    for (const s of SLIDERS) {
      const row = el('label', 'slider');
      row.title = s.title;
      const name = el('span');
      name.textContent = s.label;
      const value = el('output');
      const input = document.createElement('input');
      input.type = 'range';
      const r = RANGES[s.key];
      input.min = String(r.min);
      input.max = String(r.max);
      input.step = String(r.step);
      input.setAttribute('aria-label', s.label);
      // the value follows the thumb; the hold applies at once, the rest on release
      input.addEventListener('input', () => this.slide(s.key, Number(input.value), true));
      input.addEventListener('change', () => this.slide(s.key, Number(input.value), false));
      const top = el('span', 'row');
      top.append(name, value);
      row.append(top, input);
      sliders.append(row);
      this.sliders.set(s.key, { input, value });
    }

    const presets = el('div', 'presets');
    const reset = document.createElement('button');
    reset.type = 'button';
    reset.textContent = 'Reset to recommended';
    reset.addEventListener('click', () => this.pick('recommended'));
    const plain = document.createElement('button');
    plain.type = 'button';
    plain.textContent = 'Plain baseline';
    plain.title = 'every switch off, automatic exposure, 80 ms hold (as before)';
    plain.addEventListener('click', () => this.pick('plain'));
    presets.append(reset, plain);

    this.statusLine = el('div', 'status');
    root.append(head, grid, sliders, presets, this.statusLine);
    root.hidden = true;
    button.addEventListener('click', () => this.open(root.hidden));
    const replace = () => {
      if (!root.hidden) this.place();
    };
    window.addEventListener('resize', replace);
    // the bar grows at Start (Mode, Copy report, Save recording, Clip) without a resize
    if (typeof ResizeObserver !== 'undefined') new ResizeObserver(replace).observe(bar);
    this.render();
  }

  /** Shows `state` (after the demo applied or adjusted it). */
  set(state: PanelState): void {
    this.state = clone(state);
    this.render();
  }

  /** The worker kind is known (the first pose event): grey out what the inline path lacks. */
  setModuleWorker(on: boolean): void {
    if (on === this.moduleWorker) return;
    this.moduleWorker = on;
    this.render();
  }

  /** A short line under the controls (e.g. "restarting the camera…"); '' clears it. */
  status(text: string): void {
    if (this.statusLine.textContent !== text) this.statusLine.textContent = text;
  }

  private open(show: boolean): void {
    this.root.hidden = !show;
    this.button.setAttribute('aria-expanded', String(show));
    if (show) this.place();
  }

  /**
   * Just above the bar, its top never above the middle of the visible view
   * (8 px below it): `dvh` where the browser has it (iOS Safari's `vh` is
   * the view with its toolbar hidden, so 50vh reaches above the middle while
   * the toolbar shows), `vh` before. On a short screen it may reach above
   * the middle, to a floor of about three rows (150 px, less only when the
   * whole view above the bar is shorter); past that the panel scrolls (and
   * lays out in two columns in landscape, index.html).
   */
  private place(): void {
    const barH = this.bar.offsetHeight;
    const h = (vh: string): string =>
      `max(min(150px, 100${vh} - ${barH + 16}px), 50${vh} - ${barH + 12}px)`;
    this.root.style.bottom = `${barH + 4}px`;
    this.root.style.maxHeight = h('vh');
    this.root.style.maxHeight = h('dvh'); // left as before where dvh is unknown
  }

  private toggle(key: Toggle, on: boolean): void {
    const next = clone(this.state);
    if (key === 'debug' || key === 'outline') next[key] = on;
    else next.settings[key] = on;
    this.emit(next, false);
  }

  private slide(key: Slider, v: number, live: boolean): void {
    const next = clone(this.state);
    if (key === 'exposureMs') next.settings.exposureMs = v > 0 ? v : null;
    else if (key === 'carryMs') next.settings.carryMs = v;
    else next.settings.quickPanDeadlineMs = v;
    this.showValue(key, next.settings);
    // while the thumb moves only the hold is worth applying (no restart for it)
    if (live && key !== 'carryMs') return;
    this.emit(next, live);
  }

  private pick(preset: PresetName): void {
    this.emit(
      {
        ...clone(this.state),
        preset,
        settings: { ...(preset === 'plain' ? PLAIN : RECOMMENDED) },
      },
      false,
    );
  }

  private emit(next: PanelState, live: boolean): void {
    this.state = next;
    this.render();
    this.onChange(clone(next), live);
  }

  private render(): void {
    const { settings: s } = this.state;
    for (const [key, input] of this.toggles) {
      input.checked = key === 'debug' || key === 'outline' ? this.state[key] : s[key];
      const needsModule = key === 'roi' || key === 'quickPan';
      input.disabled = needsModule && !this.moduleWorker;
    }
    for (const [key, { input }] of this.sliders) {
      const v =
        key === 'exposureMs'
          ? (s.exposureMs ?? 0)
          : key === 'carryMs'
            ? s.carryMs
            : (s.quickPanDeadlineMs ?? DEFAULT_QUICKPAN_DEADLINE_MS);
      input.value = String(v);
      if (key === 'quickPanDeadlineMs') input.disabled = !s.quickPan || !this.moduleWorker;
      this.showValue(key, s);
    }
    const match = presetMatching(s);
    this.presetLabel.textContent = match ?? `custom (from ${this.state.preset})`;
  }

  private showValue(key: Slider, s: DemoSettings): void {
    const out = this.sliders.get(key)?.value;
    if (!out) return;
    out.textContent =
      key === 'exposureMs'
        ? s.exposureMs === null
          ? 'auto'
          : `${s.exposureMs} ms`
        : key === 'carryMs'
          ? `${s.carryMs} ms`
          : s.quickPanDeadlineMs === null
            ? `${DEFAULT_QUICKPAN_DEADLINE_MS} ms (default)`
            : `${s.quickPanDeadlineMs} ms`;
  }
}

function clone(s: PanelState): PanelState {
  return { ...s, settings: { ...s.settings } };
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (className) e.className = className;
  return e;
}
