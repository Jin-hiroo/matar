/**
 * The demo's settings in the URL (demo/settings.ts): the recommended
 * defaults, `?fast`, `?plain`, explicit flags on top, and the URL written
 * back reading to the same settings.
 */
import { describe, expect, it } from 'vitest';
import {
  changeText,
  flagsText,
  needsRestart,
  parseSettings,
  PLAIN,
  presetMatching,
  RECOMMENDED,
  writeSettings,
  type DemoSettings,
} from '../../demo/settings.js';

const parse = (q: string) => parseSettings(new URLSearchParams(q));

describe('parseSettings', () => {
  it('starts from the recommended set', () => {
    expect(parse('')).toEqual({ preset: 'recommended', settings: RECOMMENDED });
    expect(parse('?debug&bg=live').settings).toEqual(RECOMMENDED);
    expect(RECOMMENDED).toMatchObject({
      roi: true,
      quickPan: false,
      gyro: true,
      gravity: true,
      exposureMs: 4,
      carryMs: 150,
    });
  });

  it('?fast is the recommended set; ?plain the old baseline', () => {
    expect(parse('?fast').settings).toEqual(RECOMMENDED);
    expect(parse('?plain')).toEqual({ preset: 'plain', settings: PLAIN });
    expect(PLAIN).toMatchObject({
      roi: false,
      quickPan: false,
      gyro: false,
      gravity: false,
      exposureMs: null,
      carryMs: 80,
    });
    expect(parse('?plain=0').preset).toBe('recommended');
    expect(parse('?fast=0&plain').preset).toBe('plain');
  });

  it('the later of ?plain and ?fast wins', () => {
    expect(parse('?plain&fast').preset).toBe('recommended');
    expect(parse('?fast&plain').preset).toBe('plain');
  });

  it('explicit flags override either preset', () => {
    expect(parse('?roi=0&exposure=8&carry=80').settings).toEqual({
      ...RECOMMENDED,
      roi: false,
      exposureMs: 8,
      carryMs: 80,
    });
    expect(parse('?plain&roi&gyro&exposure=4').settings).toEqual({
      ...PLAIN,
      roi: true,
      gyro: true,
      exposureMs: 4,
    });
    expect(parse('?fast&quickpan').settings).toEqual({ ...RECOMMENDED, quickPan: true });
    expect(parse('?gravity=off&gyro=false').settings).toMatchObject({
      gravity: false,
      gyro: false,
    });
  });

  it('a switch value that does not parse leaves the preset (review finding 9)', () => {
    expect(parse('?plain&gyro=abc&roi=maybe').settings).toEqual(PLAIN);
    expect(parse('?roi=maybe&gravity=nope').settings).toEqual(RECOMMENDED);
    expect(parse('?plain&quickpan=fast').settings).toEqual(PLAIN);
    expect(parse('?plain&gyro=-5').settings).toEqual(PLAIN);
    expect(parse('?plain=abc').preset).toBe('recommended');
    expect(parse('?plain&fast=abc').preset).toBe('plain');
    // every documented spelling still works
    for (const on of ['', '1', 'on', 'true', 'yes', 'ON', ' Yes ']) {
      expect(parse(`?plain&roi=${on}`).settings.roi, on).toBe(true);
    }
    for (const off of ['0', 'off', 'false', 'no', 'OFF']) {
      expect(parse(`?roi=${off}`).settings.roi, off).toBe(false);
    }
    // a positive number turns quickpan and gyro on; at or below 1 ms it sets no number
    expect(parse('?plain&quickpan=0.5').settings).toEqual({ ...PLAIN, quickPan: true });
    expect(parse('?plain&gyro=120').settings).toEqual({ ...PLAIN, gyro: true, maxCarryMs: 120 });
  });

  it('numbers on quickpan and gyro set the deadline and the carry', () => {
    expect(parse('?quickpan=20').settings).toMatchObject({
      quickPan: true,
      quickPanDeadlineMs: 20,
    });
    expect(parse('?quickpan=1').settings).toMatchObject({
      quickPan: true,
      quickPanDeadlineMs: null,
    });
    expect(parse('?gyro=120').settings).toMatchObject({ gyro: true, maxCarryMs: 120 });
    expect(parse('?plain&gyro=0').settings).toMatchObject({ gyro: false, maxCarryMs: null });
  });

  it('exposure: auto, off and 0 mean the camera’s own; nonsense keeps the preset', () => {
    for (const v of ['auto', 'off', '0', 'AUTO']) {
      expect(parse(`?exposure=${v}`).settings.exposureMs, v).toBeNull();
    }
    expect(parse('?exposure=2.5').settings.exposureMs).toBe(2.5);
    for (const v of ['', 'x', '-3', 'Infinity']) {
      expect(parse(`?exposure=${v}`).settings.exposureMs, v).toBe(4);
      expect(parse(`?plain&exposure=${v}`).settings.exposureMs, v).toBeNull();
    }
  });

  it('carry: 0 and up; nonsense keeps the preset', () => {
    expect(parse('?carry=0').settings.carryMs).toBe(0);
    expect(parse('?carry=300').settings.carryMs).toBe(300);
    for (const v of ['', 'x', '-1']) expect(parse(`?carry=${v}`).settings.carryMs, v).toBe(150);
  });
});

describe('writeSettings', () => {
  const roundTrip = (preset: 'recommended' | 'plain', s: DemoSettings, query = '') => {
    const params = new URLSearchParams(query);
    writeSettings(params, preset, s);
    return { query: params.toString(), back: parseSettings(params) };
  };

  it('writes nothing for the recommended set and keeps other keys', () => {
    const { query, back } = roundTrip('recommended', RECOMMENDED, 'debug&fast&roi=1&bg=live');
    expect(query).toBe('debug=&bg=live');
    expect(back).toEqual({ preset: 'recommended', settings: RECOMMENDED });
  });

  it('writes the preset and each difference, which read back the same', () => {
    const cases: ['recommended' | 'plain', DemoSettings][] = [
      ['plain', PLAIN],
      ['recommended', { ...RECOMMENDED, roi: false, exposureMs: null, carryMs: 220 }],
      ['recommended', { ...RECOMMENDED, quickPan: true, quickPanDeadlineMs: 25 }],
      ['recommended', { ...RECOMMENDED, quickPan: true }],
      ['recommended', { ...RECOMMENDED, gyro: true, maxCarryMs: 200 }],
      ['plain', { ...PLAIN, gravity: true, exposureMs: 6.5 }],
      ['plain', { ...PLAIN, gyro: true, maxCarryMs: 120, carryMs: 0 }],
    ];
    for (const [preset, s] of cases) {
      const { query, back } = roundTrip(preset, s);
      expect(back, query).toEqual({ preset, settings: s });
    }
    expect(roundTrip('plain', PLAIN).query).toBe('plain=');
    expect(roundTrip('recommended', { ...RECOMMENDED, roi: false, carryMs: 220 }).query).toBe(
      'roi=0&carry=220',
    );
    expect(roundTrip('recommended', { ...RECOMMENDED, exposureMs: null }).query).toBe(
      'exposure=auto',
    );
  });
});

describe('helpers', () => {
  it('only the hold changes without a restart', () => {
    expect(needsRestart(RECOMMENDED, { ...RECOMMENDED, carryMs: 300 })).toBe(false);
    // quick pan on, so its deadline counts too
    const base: DemoSettings = { ...RECOMMENDED, quickPan: true };
    for (const k of Object.keys(base) as (keyof DemoSettings)[]) {
      if (k === 'carryMs') continue;
      const v = base[k];
      const other = typeof v === 'boolean' ? !v : v === null ? 7 : null;
      expect(needsRestart(base, { ...base, [k]: other }), k).toBe(true);
    }
  });

  it('a number kept for a switch that is off changes nothing', () => {
    // the panel keeps the deadline when quick pan goes off; the URL (and so a reload) drops it
    const off: DemoSettings = { ...RECOMMENDED, quickPanDeadlineMs: 20 };
    expect(needsRestart(RECOMMENDED, off)).toBe(false);
    expect(presetMatching(off)).toBe('recommended');
    const params = new URLSearchParams();
    writeSettings(params, 'recommended', off);
    expect(params.toString()).toBe('');
    const noGyro: DemoSettings = { ...PLAIN, maxCarryMs: 120 };
    expect(presetMatching(noGyro)).toBe('plain');
    expect(needsRestart(PLAIN, noGyro)).toBe(false);
  });

  it('names the presets, the flags and the changes', () => {
    expect(presetMatching({ ...RECOMMENDED })).toBe('recommended');
    expect(presetMatching({ ...PLAIN })).toBe('plain');
    expect(presetMatching({ ...PLAIN, roi: true })).toBeNull();
    expect(flagsText(RECOMMENDED, 'module')).toBe('roi gyro gravity');
    expect(flagsText({ ...RECOMMENDED, quickPan: true, quickPanDeadlineMs: 20 }, 'inline')).toBe(
      'gyro gravity',
    );
    expect(flagsText(PLAIN, 'module')).toBe('');
    expect(changeText(RECOMMENDED, { ...RECOMMENDED, roi: false, exposureMs: null })).toBe(
      'roi off, exposure auto',
    );
    expect(changeText(PLAIN, { ...PLAIN, carryMs: 150, quickPanDeadlineMs: 20 })).toBe(
      'quickpan deadline 20 ms, hold 150 ms',
    );
  });
});
