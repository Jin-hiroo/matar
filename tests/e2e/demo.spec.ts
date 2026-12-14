/**
 * The demo with Chromium's fake camera (TASKS.md C5, I2). The fake video is
 * the S2 render of the demo board along a known camera path; each frame
 * carries its index, so every pose is compared with the ground truth of the
 * frame it was computed from.
 */
import { readFileSync, statSync } from 'node:fs';
import { expect, test, type Page, type Request } from '@playwright/test';
import { isRecording } from '../../demo/recording.js';
import { analyse, formatSummary, recordedView } from '../replay/analyse.js';
import { poseDifference, replay } from '../replay/replay.js';

interface DebugEvent {
  frameId: number;
  t: number;
  index: number | null;
  tags: number;
  pose: number[] | null;
  worker: string;
  w: number;
  h: number;
  fx: number;
  cx: number;
  cy: number;
}
interface DebugState {
  events: DebugEvent[];
  errors: string[];
  states: string[];
}

const truth = JSON.parse(readFileSync('tests/out/fake-camera.json', 'utf8')) as {
  width: number;
  height: number;
  frames: number;
  boardFromCamera: number[][];
};

async function startDemo(
  page: Page,
  query: string,
  beforeStart?: () => Promise<void>,
): Promise<Request[]> {
  const requests: Request[] = [];
  page.on('request', (r) => requests.push(r));
  await page.goto(`/?debug${query}`);
  await beforeStart?.();
  await page.getByRole('button', { name: 'Start' }).click();
  return requests;
}

async function waitForEvents(page: Page, n: number): Promise<DebugState> {
  await page.waitForFunction(
    (count) =>
      ((window as unknown as { __matar?: DebugState }).__matar?.events.length ?? 0) >= count,
    n,
    { timeout: 60_000 },
  );
  return page.evaluate(() => (window as unknown as { __matar: DebugState }).__matar);
}

/** Camera position error (mm) and rotation error (degrees), column-major 4 × 4. */
function poseError(a: number[], b: number[]): { mm: number; deg: number } {
  const mm = Math.hypot(a[12]! - b[12]!, a[13]! - b[13]!, a[14]! - b[14]!);
  let tr = 0;
  for (let c = 0; c < 3; c++) for (let r = 0; r < 3; r++) tr += a[c * 4 + r]! * b[c * 4 + r]!;
  return { mm, deg: (Math.acos(Math.min(1, Math.max(-1, (tr - 1) / 2))) * 180) / Math.PI };
}

function checkPrivacy(requests: Request[], origin: string): void {
  const foreign = requests.filter(
    (r) =>
      new URL(r.url()).origin !== origin &&
      !r.url().startsWith('data:') &&
      !r.url().startsWith('blob:'),
  );
  expect(foreign.map((r) => r.url())).toEqual([]);
  const withBody = requests.filter((r) => r.postDataBuffer() !== null);
  expect(withBody.map((r) => `${r.method()} ${r.url()}`)).toEqual([]);
}

test('tracks the fake camera with the module worker; poses match the ground truth (I2)', async ({
  page,
  baseURL,
}) => {
  const requests = await startDemo(page, '');
  const state = await waitForEvents(page, 75);
  expect(state.errors).toEqual([]);
  expect(state.states).toContain('running');
  const events = state.events;
  expect(events.every((e) => e.worker === 'module')).toBe(true);
  expect(events[0]!.w).toBe(truth.width);
  expect(events[0]!.h).toBe(truth.height);

  // the frame path works end to end: the test video's frame index comes through
  const indices = events.map((e) => e.index).filter((i): i is number => i !== null);
  expect(indices.length).toBeGreaterThan(events.length * 0.9);
  expect(new Set(indices).size).toBeGreaterThan(30);

  // I2: after the first second, every pose within 2 mm / 0.5° of its frame's truth
  const t0 = events[0]!.t;
  const late = events.filter((e) => e.t - t0 > 1000 && e.index !== null && e.index < truth.frames);
  const withPose = late.filter((e) => e.pose);
  expect(withPose.length).toBeGreaterThan(late.length * 0.95);
  let worstMm = 0;
  let worstDeg = 0;
  for (const e of withPose) {
    const err = poseError(e.pose!, truth.boardFromCamera[e.index!]!);
    worstMm = Math.max(worstMm, err.mm);
    worstDeg = Math.max(worstDeg, err.deg);
  }
  console.log(
    `e2e: ${withPose.length}/${late.length} late frames with a pose, worst ${worstMm.toFixed(2)} mm / ${worstDeg.toFixed(3)}°, f ${events.at(-1)!.fx.toFixed(1)} px`,
  );
  expect(worstMm).toBeLessThan(2);
  expect(worstDeg).toBeLessThan(0.5);

  checkPrivacy(requests, new URL(baseURL!).origin);
});

test('runs inline on request', async ({ page, baseURL }) => {
  const requests = await startDemo(page, '&inline');
  const state = await waitForEvents(page, 20);
  expect(state.errors).toEqual([]);
  expect(state.events.every((e) => e.worker === 'inline')).toBe(true);
  expect(state.events.filter((e) => e.pose).length).toBeGreaterThan(10);
  checkPrivacy(requests, new URL(baseURL!).origin);
});

test('?fast is the recommended set; ?plain the old baseline; flags go on top', async ({
  page,
  baseURL,
}) => {
  const requests = await startDemo(page, '&fast');
  const state = await waitForEvents(page, 20);
  expect(state.errors).toEqual([]);
  expect(state.events.filter((e) => e.worker === 'module' && e.pose).length).toBeGreaterThan(10);
  await expect(page.locator('#hud')).toContainText(
    'flags   roi gyro gravity · hold 150 ms (recommended)',
  );
  // the exposure cap is on by default (the fake camera can't take it)
  await expect(page.locator('#hud')).toContainText(/exposure .*NOT SHORT \(unsupported\)/);

  requests.push(...(await startDemo(page, '&plain&quickpan=20')));
  await waitForEvents(page, 20);
  await expect(page.locator('#hud')).toContainText(
    'flags   quickpan=20 · hold 80 ms (custom from plain)',
  );
  await expect(page.locator('#hud')).not.toContainText('exposure');
  checkPrivacy(requests, new URL(baseURL!).origin);
});

test('the settings panel changes the tracking while it runs and keeps the URL in step', async ({
  page,
  baseURL,
}) => {
  test.setTimeout(90_000); // three restarts of the tracker
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const requests = await startDemo(page, '');
  await waitForEvents(page, 30);
  await page.getByRole('button', { name: 'Settings' }).click();
  const panel = page.getByRole('region', { name: 'Settings panel' });
  await expect(panel).toBeVisible();
  await expect(panel).toContainText('recommended');
  // it sits in the lower half of the screen: the board in the middle stays in view
  const box = (await panel.boundingBox())!; // `!`: visible
  const view = page.viewportSize()!; // `!`: Desktop Chrome has one
  expect(box.y).toBeGreaterThanOrEqual(view.height / 2 - 1);

  // the hold: at once, no restart
  const hold = panel.getByRole('slider', { name: 'Hold', exact: true });
  await hold.evaluate((el: HTMLInputElement) => {
    el.value = '300';
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await expect(panel).toContainText('300 ms');
  await expect(page).toHaveURL(/[?&]carry=300(&|$)/);
  await expect(page.locator('#hud')).toContainText('hold 300 ms (custom from recommended)');

  // ROI off: the tracker is made again on the same camera, and goes on tracking
  await panel.getByLabel('ROI search').uncheck();
  await expect(page).toHaveURL(/[?&]roi=0(&|$)/);
  await expect(page.locator('#hud')).toContainText('flags   gyro gravity · hold 300 ms');
  // a second tracker started (the first one stopped)
  const runningCount = (n: number) =>
    page.waitForFunction(
      (count) =>
        (window as unknown as { __matar: DebugState }).__matar.states.filter((x) => x === 'running')
          .length >= count,
      n,
      { timeout: 20_000 },
    );
  await runningCount(2);
  const restarted = await page.evaluate(
    () => (window as unknown as { __matar: DebugState }).__matar.events.length,
  );
  const after = await waitForEvents(page, restarted + 30);
  const late = after.events.slice(-20);
  expect(late.filter((e) => e.pose).length).toBeGreaterThan(10);
  // frame IDs keep growing across the restart
  const ids = after.events.map((e) => e.frameId);
  expect(ids.every((id, i) => i === 0 || id > ids[i - 1]!)).toBe(true); // `!`: i > 0
  expect(after.errors).toEqual([]);

  // the recording has both settings and replays to the same poses across the restart
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Save recording' }).click(),
  ]);
  const rec: unknown = JSON.parse(readFileSync(await download.path(), 'utf8'));
  expect(isRecording(rec)).toBe(true);
  if (!isRecording(rec)) return;
  expect(rec.options).toMatchObject({ roi: true, gyro: true, gravity: true, carryMs: 150 });
  expect(rec.settings?.map((x) => [x.roi, x.carryMs, x.restart])).toEqual([
    [true, 150, false],
    [true, 300, false],
    [false, 300, true],
  ]);
  expect(rec.page).toMatch(/roi=0/);
  expect(rec.history).toMatch(/settings hold 300 ms .* settings roi off/);
  const restartAt = rec.settings![2]!.fromId; // `!`: three entries
  expect(rec.frames.some((f) => f.id >= restartAt && f.pose)).toBe(true);
  const recorded = recordedView(rec);
  let compared = 0;
  replay(rec).forEach((f, i) => {
    const r = recorded[i]!; // `!`: one per frame
    expect(f.pose === null, `frame ${f.id}`).toBe(r.pose === null);
    if (!f.pose || !r.pose) return;
    const d = poseDifference(f.pose.boardFromCamera, r.pose);
    expect(d.mm, `frame ${f.id}`).toBeLessThan(0.05);
    compared++;
  });
  expect(compared).toBeGreaterThan(0.9 * rec.frames.length);

  // back to the recommended set: the URL loses its settings again
  await panel.getByRole('button', { name: 'Reset to recommended' }).click();
  await expect(page).not.toHaveURL(/roi=|carry=/);
  await expect(page.locator('#hud')).toContainText('roi gyro gravity · hold 150 ms (recommended)');
  await runningCount(3);
  // and the plain baseline
  await panel.getByRole('button', { name: 'Plain baseline' }).click();
  await expect(page).toHaveURL(/[?&]plain=?(&|$)/);
  await expect(page.locator('#hud')).toContainText('hold 80 ms (plain)');
  await runningCount(4);
  const restartedAgain = await page.evaluate(
    () => (window as unknown as { __matar: DebugState }).__matar.events.length,
  );
  const end = await waitForEvents(page, restartedAgain + 20);
  expect(end.events.slice(-10).some((e) => e.pose)).toBe(true);
  expect(end.errors).toEqual([]);
  expect(errors).toEqual([]);
  checkPrivacy(requests, new URL(baseURL!).origin);
});

/** How many trackers reached `running` (one per Start or restart). */
function runningCount(page: Page, n: number, timeout = 20_000) {
  return page.waitForFunction(
    (count) =>
      (window as unknown as { __matar: DebugState }).__matar.states.filter((x) => x === 'running')
        .length >= count,
    n,
    { timeout },
  );
}

async function saveRecording(page: Page) {
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Save recording' }).click(),
  ]);
  const rec: unknown = JSON.parse(readFileSync(await download.path(), 'utf8'));
  expect(isRecording(rec)).toBe(true);
  if (!isRecording(rec)) throw new Error('not a recording');
  return rec;
}

test('a second restart before the new tracker’s first pose keeps the measured focal length', async ({
  page,
}) => {
  test.setTimeout(90_000);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  // ?fov=60: the prior is 554 px, the fake camera's true focal length 474.4 px, so a tracker
  // that falls back to the prior shows it (with the 68° default prior the two are equal)
  await startDemo(page, '&fov=60');
  await expect(page.locator('#hud')).toContainText('(estimated', { timeout: 30_000 });
  // a phone's camera takes a while to open: each restart's camera comes 800 ms late
  await page.evaluate(() => {
    const md = navigator.mediaDevices;
    const open = md.getUserMedia.bind(md);
    md.getUserMedia = (c) => new Promise((r) => setTimeout(r, 800)).then(() => open(c));
  });
  await page.getByRole('button', { name: 'Settings' }).click();
  const panel = page.getByRole('region', { name: 'Settings panel' });
  await panel.getByLabel('ROI search').uncheck();
  await runningCount(page, 1);
  // the first restart happens 300 ms later; the second change comes while its camera opens
  await page.waitForTimeout(600);
  await panel.getByLabel('Gyro').uncheck();
  // the second tracker is stopped while its camera opens: the third is the next to run
  await runningCount(page, 2, 30_000);
  await expect(panel.locator('.status')).toHaveText('', { timeout: 20_000 });
  const n = await page.evaluate(
    () => (window as unknown as { __matar: DebugState }).__matar.events.length,
  );
  await waitForEvents(page, n + 20);
  const rec = await saveRecording(page);
  const restarts = rec.settings!.filter((x) => x.restart); // `!`: the demo records them
  expect(restarts.map((x) => [x.roi, x.gyro])).toEqual([
    [false, true],
    [false, false],
  ]);
  // the case of the review: the second tracker had no pose before it was stopped
  const [second, last] = [restarts[0]!.fromId, restarts[1]!.fromId]; // `!`: two restarts
  expect(rec.frames.filter((f) => f.id >= second && f.id < last)).toEqual([]);
  const third = rec.frames.filter((f) => f.id >= last);
  expect(third.length).toBeGreaterThan(10);
  // every frame of the third tracker starts from the measured focal length, not the prior
  expect(third.filter((f) => f.src === 'prior').length).toBe(0);
  for (const f of third) expect(Math.abs(f.k[0] / ((474.4 * f.w) / 640) - 1)).toBeLessThan(0.03);
  expect(errors).toEqual([]);
});

test('a change waiting for its restart is shown as pending, not as running', async ({ page }) => {
  test.setTimeout(90_000);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await startDemo(page, '&clip');
  await waitForEvents(page, 30);
  await page.getByRole('button', { name: 'Settings' }).click();
  const panel = page.getByRole('region', { name: 'Settings panel' });
  const hud = page.locator('#hud');
  const setHold = (ms: number) =>
    panel.getByRole('slider', { name: 'Hold', exact: true }).evaluate((el: HTMLInputElement, v) => {
      el.value = String(v);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }, ms);

  // during a clip a restart waits until it is saved: the HUD keeps the running switches
  const clipSaved = page.waitForEvent('download', { timeout: 30_000 });
  await page.getByRole('button', { name: 'Clip' }).click();
  await panel.getByLabel('Gravity').uncheck();
  await setHold(200);
  await expect(panel).toContainText('pending until the clip is saved: gravity off');
  await expect(hud).toContainText('flags   roi gyro gravity · hold 200 ms (custom from recommended)'); // prettier-ignore
  // turned back on before the clip ends: nothing left to restart
  await panel.getByLabel('Gravity').check();
  await expect(panel).not.toContainText('pending');
  await clipSaved;
  await page.waitForTimeout(1000);
  expect(
    await page.evaluate(
      () => (window as unknown as { __matar: DebugState }).__matar.states.filter((x) => x === 'running').length, // prettier-ignore
    ),
  ).toBe(1);

  // Gravity off and the hold at 300 ms at once (one task: well inside the 300 ms the
  // restart waits): the hold entry has gravity still on
  await panel.evaluate((root) => {
    const gravity = [...root.querySelectorAll('label')]
      .find((l) => l.textContent?.trim() === 'Gravity')
      ?.querySelector('input');
    const hold = root.querySelector<HTMLInputElement>('input[aria-label="Hold"]');
    if (!gravity || !hold) throw new Error('no Gravity or Hold control');
    gravity.click();
    hold.value = '300';
    hold.dispatchEvent(new Event('input', { bubbles: true }));
    hold.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await expect(panel).toContainText('pending: gravity off');
  await runningCount(page, 2);
  await expect(hud).toContainText('flags   roi gyro · hold 300 ms');
  const n = await page.evaluate(
    () => (window as unknown as { __matar: DebugState }).__matar.events.length,
  );
  await waitForEvents(page, n + 10);
  const rec = await saveRecording(page);
  expect(rec.settings?.map((x) => [x.gravity, x.carryMs, x.restart])).toEqual([
    [true, 150, false],
    [true, 200, false],
    [true, 300, false],
    [false, 300, true],
  ]);
  expect(errors).toEqual([]);
});

test('the settings panel stays above the bar and shows three rows on small screens', async ({
  page,
}) => {
  for (const size of [
    { width: 375, height: 667 },
    { width: 320, height: 568 },
    { width: 667, height: 375 },
  ]) {
    await page.setViewportSize(size);
    await page.goto('/?debug&clip');
    // opened before Start: the bar grows to more rows at Start, without a resize
    await page.getByRole('button', { name: 'Settings' }).click();
    const panel = page.getByRole('region', { name: 'Settings panel' });
    await expect(panel).toBeVisible();
    await page.getByRole('button', { name: 'Start' }).click();
    await waitForEvents(page, 3);
    const bar = page.locator('#bar');
    await expect
      .poll(async () => {
        const p = (await panel.boundingBox())!; // `!`: visible
        const b = (await bar.boundingBox())!; // `!`: visible
        // below the middle unless that leaves under 150 px; then about three rows (150 px)
        return (
          p.y + p.height <= b.y + 0.5 &&
          p.y >= Math.min(size.height / 2, b.y - 154) - 0.5 &&
          p.height >= 149.5
        );
      }, `${size.width}×${size.height}`)
      .toBe(true);
    // touch targets of about 44 px
    const hold = (await panel.getByRole('slider', { name: 'Hold', exact: true }).boundingBox())!; // `!`: rendered
    expect(hold.height).toBeGreaterThanOrEqual(43.5);
    const row = (await panel.locator('.toggles label').first().boundingBox())!; // `!`: rendered
    expect(row.height).toBeGreaterThanOrEqual(43.5);
  }
});

test('the live background runs too', async ({ page, baseURL }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const requests = await startDemo(page, '&bg=live');
  const state = await waitForEvents(page, 20);
  expect(state.errors).toEqual([]);
  expect(errors).toEqual([]);
  expect(state.events.filter((e) => e.pose).length).toBeGreaterThan(10);
  await expect(page.locator('#hud')).toContainText('bg live');
  checkPrivacy(requests, new URL(baseURL!).origin);
});

test('the report finds the fake camera’s focal length from a wrong prior (?fov=40)', async ({
  page,
  context,
  baseURL,
}) => {
  // the fake video: 640 × 480, 68° along the width, f = 474.4 px, tilted 34–45°;
  // ?fov=40 puts f in use at 879 px, so the truth is 0.54 × it
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseURL });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const requests = await startDemo(page, '&fov=40');
  await waitForEvents(page, 40);
  await page.getByRole('button', { name: 'Copy report' }).click();
  await expect(page.getByRole('button', { name: 'Copied' })).toBeVisible();
  const report = await page.evaluate(() => navigator.clipboard.readText());
  const fit =
    /fit {6}(\d+) px best \((\d+)–(\d+) over (\d+) tilted frames; long-side FOV ([\d.]+)°, \?fov=[\d.]+\), err ([\d.]+) px with it, ([\d.]+) px with the f in use/.exec(
      report,
    );
  expect(fit, report).not.toBeNull();
  console.log(`e2e focal fit: ${fit![0]}`);
  expect(Math.abs(Number(fit![1]) / 474.4 - 1), report).toBeLessThan(0.02);
  expect(Math.abs(Number(fit![5]) - 68), report).toBeLessThan(1.5);
  expect(Number(fit![6]), report).toBeLessThan(0.5);
  // the fake video is tilted 34–45°, noise-free: every keyframe candidate fits well
  const calib =
    /calib {4}(\d+) frames with ≥ 6 tags at ≥ 20° tilt \(homography fit [\d.]+ \/ [\d.]+ px, [\d.]+ \/ [\d.]+ mm on the paper\), (\d+) of them under 1 px or 1 mm, from (\d+) directions ≥ 10° apart \((\d+) since Start; it needs 3\)/.exec(
      report,
    );
  expect(calib, report).not.toBeNull();
  expect(Number(calib![1])).toBeGreaterThan(20);
  expect(Number(calib![2])).toBe(Number(calib![1]));
  expect(Number(calib![3])).toBeGreaterThanOrEqual(1);
  expect(Number(calib![4])).toBeGreaterThanOrEqual(Number(calib![3]));
  console.log(`e2e ${/calib {4}.*/.exec(report)![0]}`); // `!`: matched above
  // split by board speed: noise-free frames give the truth alone, at any speed
  const bands = [
    ...report.matchAll(/(?:< 100 px\/s|100–300|≥ 300) ([\d.]+) px, f (\d+) \((\d+)\)/g),
  ];
  expect(bands.length, report).toBeGreaterThanOrEqual(1);
  for (const b of bands) expect(Math.abs(Number(b[2]) / 474.4 - 1), b[0]).toBeLessThan(0.02);
  // the timeline: the camera and the 40° prior at the first frame (the truth is
  // outside the self-calibration's window from it, so no estimate follows)
  const history = /history {2}(.*)/.exec(report);
  expect(history, report).not.toBeNull();
  expect(history![1]).toMatch(/^0\.0 s (camera|f )/);
  expect(history![1]).toMatch(/ s camera /);
  expect(history![1]).toMatch(/ s f 879\.\d px \(prior\)/);
  console.log(`e2e history: ${history![0]}`);
  // one frame's corners, every tag as `id: TL TR BR BL` inside the 640 × 480 frame
  const corners =
    /corners {2}-?[\d.]+ s, outer corners \d+ px\/s, tilt \d+°, 640×480 fx 879\.\d fy 879\.\d cx [\d.]+ cy [\d.]+; id: TL TR BR BL px \(\* not used\) · (.*)/.exec(
      report,
    );
  expect(corners, report).not.toBeNull();
  const tags = corners![1]!.split(' · ');
  expect(tags.length).toBeGreaterThanOrEqual(6);
  for (const tag of tags) {
    const m = /^\d+\*?: (.*)$/.exec(tag);
    expect(m, tag).not.toBeNull();
    const pts = m![1]!.split(' ').map((p) => p.split(',').map(Number));
    expect(pts.length, tag).toBe(4);
    for (const [u, v] of pts) {
      expect(u! >= -0.5 && u! <= 639.5 && v! >= -0.5 && v! <= 479.5, tag).toBe(true);
    }
  }
  console.log(`e2e ${corners![0]}`);
  // rendered with the detector's tone curve (gamma 2.2): the tags come out at
  // their printed size, against the board's spacing
  const edges =
    /edges {4}tags ([+−][\d.]+) px bigger than printed vs the fit \(10–90 %: [+−][\d.]+ to [+−][\d.]+ over (\d+) frames; .*\), \d+ % of tags smaller; edgeGamma default \(\?edgeGamma=\)/.exec(
      report,
    );
  expect(edges, report).not.toBeNull();
  expect(Math.abs(Number(edges![1]!.replace('−', '-')))).toBeLessThan(0.2);
  expect(Number(edges![2])).toBeGreaterThan(20);
  console.log(`e2e ${edges![0]}`);
  // seen from the bottom edge of the page, so the paper recedes towards the top
  // of the image; the fake camera's lens centre is the image centre
  const centre =
    /centre {3}one-frame f by the image edge the paper recedes towards, since Start: top (\d+) \((\d+)\), bottom - \(0\), left - \(0\), right - \(0\); lens centre not fitted/.exec(
      report,
    );
  expect(centre, report).not.toBeNull();
  expect(Math.abs(Number(centre![1]) / 474.4 - 1), report).toBeLessThan(0.02);
  expect(Number(centre![2])).toBeGreaterThan(20);
  console.log(`e2e ${centre![0]}`);
  expect(errors).toEqual([]);
  checkPrivacy(requests, new URL(baseURL!).origin);
});

test('a measured focal length is saved and the next Start begins from it; ?fresh forgets it', async ({
  page,
  context,
  baseURL,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseURL });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const copyReport = async () => {
    await page.getByRole('button', { name: 'Copy report' }).click();
    await expect(page.getByRole('button', { name: 'Copied' })).toBeVisible();
    return page.evaluate(() => navigator.clipboard.readText());
  };
  // a wrong prior, so the measured value differs from it
  const savedFx = async () => {
    const saved = await page.evaluate(() => localStorage.getItem('matar-demo-calibration'));
    return (JSON.parse(saved!) as { intrinsics: { fx: number } }).intrinsics.fx;
  };
  const requests = await startDemo(page, '&fov=60');
  await expect(page.locator('#hud')).toContainText('(estimated', { timeout: 20_000 });
  expect(Math.abs((await savedFx()) / 474.4 - 1)).toBeLessThan(0.02);
  // the 60° prior is 17 % long: the jump rule replaces it from the first frames it is offered
  const measured = await copyReport();
  const firstEstimate = /first estimate ([\d.]+) s after the first frame it could use/.exec(
    measured,
  );
  expect(firstEstimate).not.toBeNull();
  // the timeline has the prior and the estimates that replaced it
  expect(measured).toMatch(
    /history .*0\.0 s f 554\.\d px \(prior\) · .*s f 4\d\d\.\d px \(estimated/,
  );
  // The fake camera never holds still (its corners move at 65–78 px/s in a 640 px
  // frame, mostly by turning), so no frame is offered until the tags' motion has
  // shown that there is no rolling shutter to skew it (ARCHITECTURE.md §5.7 step
  // 6): 2.5–3.6 s here. A camera held still is offered its first frames.
  expect(Number(firstEstimate![1])).toBeLessThan(8);
  console.log(`e2e ${firstEstimate![0]}`);

  // refinements keep saving until the page goes: read what the next load starts from
  let fx = 0;
  requests.push(...(await startDemo(page, '', async () => void (fx = await savedFx()))));
  expect(Math.abs(fx / 474.4 - 1)).toBeLessThan(0.02);
  await waitForEvents(page, 20);
  const first = await page.evaluate(
    () => (window as unknown as { __matar: DebugState }).__matar.events[0]!.fx,
  );
  expect(first).toBeCloseTo(fx, 6); // not the 68° prior's 474.4 px exactly
  const report = await copyReport();
  expect(report).toMatch(/focal {4}[\d.]+ px \((provided|estimated)/);
  expect(report).toMatch(/started from (the one saved for|a saved one)/);

  // ?centre= moves the saved calibration's lens centre; the next load without it is back at the image centre
  const [cx0, cy0] = [(truth.width - 1) / 2, (truth.height - 1) / 2];
  requests.push(...(await startDemo(page, '&centre=-2,19')));
  const shifted = (await waitForEvents(page, 5)).events[0]!;
  expect([shifted.cx, shifted.cy]).toEqual([cx0 - 2, cy0 + 19]);
  expect(await copyReport()).toMatch(
    /lens centre x −2, y \+19 px from the image centre \(\?centre=\)/,
  );
  requests.push(...(await startDemo(page, '')));
  const plain = (await waitForEvents(page, 5)).events[0]!;
  expect([plain.cx, plain.cy]).toEqual([cx0, cy0]);
  // a link cut at the comma: said so, and the image centre used
  requests.push(...(await startDemo(page, '&centre=-2')));
  const cut = (await waitForEvents(page, 5)).events[0]!;
  expect([cut.cx, cut.cy]).toEqual([cx0, cy0]);
  expect(await copyReport()).toMatch(/\?centre=-2 not used: give it as dx,dy px/);

  requests.push(
    ...(await startDemo(page, '&fresh', async () => {
      expect(await page.evaluate(() => localStorage.getItem('matar-demo-calibration'))).toBeNull();
    })),
  );
  // Calibration may save again after Start; the first frame must use the default prior.
  const fresh = await waitForEvents(page, 5);
  const priorFx = Math.max(truth.width, truth.height) / 2 / Math.tan((68 * Math.PI) / 360);
  expect(fresh.events[0]?.fx).toBeCloseTo(priorFx, 6);
  expect(await copyReport()).toMatch(/; (nothing saved used|measured one saved for )/);
  expect(errors).toEqual([]);
  checkPrivacy(requests, new URL(baseURL!).origin);
});

test('the saved calibration is used when camera names are listed only after a permission prompt', async ({
  page,
  context,
  baseURL,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseURL });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const requests = await startDemo(page, '&fov=60');
  await expect(page.locator('#hud')).toContainText('(estimated', { timeout: 20_000 });
  // the next load as after a one-time grant: no names (or IDs) until getUserMedia
  await page.addInitScript(() => {
    const md = navigator.mediaDevices;
    const enumerate = md.enumerateDevices.bind(md);
    const open = md.getUserMedia.bind(md);
    let granted = false;
    md.getUserMedia = (c) =>
      open(c).then((s) => {
        granted = true;
        return s;
      });
    md.enumerateDevices = () =>
      enumerate().then((ds) =>
        granted
          ? ds
          : ds.map((d) => ({ ...d.toJSON(), label: '', deviceId: '' }) as MediaDeviceInfo),
      );
  });
  let fx = 0;
  requests.push(
    ...(await startDemo(page, '', async () => {
      const saved = await page.evaluate(() => localStorage.getItem('matar-demo-calibration'));
      fx = (JSON.parse(saved!) as { intrinsics: { fx: number } }).intrinsics.fx;
    })),
  );
  const state = await waitForEvents(page, 10);
  expect(state.events[0]!.fx).toBeCloseTo(fx, 6);
  await page.getByRole('button', { name: 'Copy report' }).click();
  await expect(page.getByRole('button', { name: 'Copied' })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toMatch(
    /started from the one saved for .* px, camera names listed after a permission prompt\)/,
  );
  expect(errors).toEqual([]);
  checkPrivacy(requests, new URL(baseURL!).origin);
});

test('?exposure= reports what became of it and keeps tracking', async ({
  page,
  context,
  baseURL,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseURL });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const requests = await startDemo(page, '&exposure=4&edgeGamma=2.4');
  const state = await waitForEvents(page, 20);
  expect(state.events.slice(-10).some((e) => e.pose)).toBe(true);
  const copyReport = async () => {
    await page.getByRole('button', { name: /Copy report|Copied/ }).click();
    return page.evaluate(() => navigator.clipboard.readText());
  };
  // the fake camera has no manual exposure: 'unsupported' once it has settled
  // (EXPOSURE_SETTLE_MS); a phone with it shows "set"
  await expect
    .poll(
      async () =>
        /exposure .*; \?exposure=4 \(camera\.maxExposureMs\): (.*)/.exec(await copyReport())?.[1],
      {
        timeout: 10_000,
      },
    )
    .toBe('no manual exposure with ISO control here');
  // and the HUD says so, so a blur test isn't run without the short exposure
  await expect(page.locator('#hud')).toContainText(/exposure .*: NOT SHORT \(unsupported\)/);
  const report = await copyReport();
  expect(report).toContain('url ?debug&exposure=4&edgeGamma=2.4');
  expect(report).toMatch(/^edges {4}tags .*; edgeGamma 2\.4 \(\?edgeGamma=\)$/m);
  // the timeline has the wait and the outcome, timed from the first frame
  expect(report).toMatch(/history .*\d s exposure pending .* · [\d.]+ s exposure unsupported/);
  expect(errors).toEqual([]);
  checkPrivacy(requests, new URL(baseURL!).origin);
});

test('Mode switches the background without a reload; Copy report copies the timings', async ({
  page,
  context,
  baseURL,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseURL });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const requests = await startDemo(page, '');
  const before = await waitForEvents(page, 20);
  await expect(page.locator('#hud')).toContainText('bg frame');

  await page.getByRole('button', { name: 'Mode: frame' }).click();
  await expect(page.locator('#hud')).toContainText('bg live');
  await expect(page).toHaveURL(/bg=live/);
  const after = await waitForEvents(page, before.events.length + 30);
  expect(after.events.slice(-10).some((e) => e.pose)).toBe(true);

  await page.getByRole('button', { name: 'Copy report' }).click();
  await expect(page.getByRole('button', { name: 'Copied' })).toBeVisible();
  const report = await page.evaluate(() => navigator.clipboard.readText());
  // URLSearchParams writes `debug=`. The Windows clipboard uses CRLF.
  expect(report).toMatch(/mode {5}bg live, pose raw, worker module, url \?debug=?&bg=live\r?\n/);
  const fps = /fps {6}camera ([\d.]+), analysed ([\d.]+)/.exec(report);
  expect(Number(fps?.[1])).toBeGreaterThan(5);
  expect(Number(fps?.[2])).toBeGreaterThan(5);
  expect(report).toMatch(/worker {3}[\d.]+ \/ [\d.]+ ms/);
  expect(report).toMatch(/pose age \d+ \/ \d+ ms/);
  expect(report).toMatch(/interval \d+ \/ \d+ ms between analysed frames/);
  expect(report).toMatch(/no pose {2}\d+ frames in \d+ runs \(longest \d+\)/);
  expect(report).toMatch(/grab {5}[\d.]+ \/ [\d.]+ ms on the main thread/);
  expect(report).toMatch(
    /view {5}\d+ \/ \d+ mm above the paper, tilt \d+ \/ \d+° from straight down/,
  );
  // the error on the paper: the same corners met with the board plane (≈ 1 px per mm for the fake camera)
  const tags =
    /tags {5}\d+ \/ \d+ found, \d+ \/ \d+ used, err ([\d.]+) \/ [\d.]+ px \(([\d.]+) \/ [\d.]+ mm on the paper\)/.exec(
      report,
    );
  expect(tags, report).not.toBeNull();
  console.log(`e2e ${tags![0]}; ${/view .*/.exec(report)?.[0]}`);
  expect(Number(tags![2]), report).toBeGreaterThan(0);
  expect(Number(tags![2]), report).toBeLessThan(3 * Number(tags![1]) + 0.05);
  expect(report).toMatch(/motion {3}board centre \d+ \/ \d+ px\/s in the image/);
  // the fake camera's poses are exact, so the cube top barely jitters against the paper
  const wobble =
    /wobble {3}cube top against the paper, frame to frame beyond steady motion, by board speed: (.*)/.exec(
      report,
    );
  expect(wobble, report).not.toBeNull();
  console.log(`e2e ${wobble![0]}`);
  for (const m of wobble![1]!.matchAll(/([\d.]+) \/ [\d.]+ px \(/g)) {
    expect(Number(m[1]), report).toBeLessThan(1);
  }
  // the fake camera has no rolling shutter: a readout fitted to its moving frames comes out near 0
  const shutter = /shutter {2}(.*)/.exec(report);
  expect(shutter, report).not.toBeNull();
  console.log(`e2e ${shutter![0]}`);
  const readout = /^readout −?([\d.]+) ms/.exec(shutter![1]!);
  if (readout) expect(Number(readout[1]), report).toBeLessThan(3);
  expect(report).toMatch(/exposure \S/);
  // the report reprojects the used corners itself: small errors check its projection
  const rings =
    /err by r centre (\S+) px \((\d+) corners\), middle (\S+) \((\d+)\), edge (\S+) \((\d+)\)/.exec(
      report,
    );
  expect(rings, report).not.toBeNull();
  const corners = [rings![2], rings![4], rings![6]].reduce((a, n) => a + Number(n), 0);
  expect(corners).toBeGreaterThan(0);
  for (const rms of [rings![1], rings![3], rings![5]]) {
    if (rms !== '-') expect(Number(rms), report).toBeLessThan(2);
  }
  expect(errors).toEqual([]);
  checkPrivacy(requests, new URL(baseURL!).origin);
});

test('?outline draws the tags’ outlines on the paper', async ({ page, baseURL }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const requests = await startDemo(page, '&outline');
  const state = await waitForEvents(page, 20);
  expect(state.events.slice(-10).some((e) => e.pose)).toBe(true);
  // the outlines' green (0x00ff66) on screen: nothing else in the scene is that colour
  const png = await page.screenshot({ path: 'tests/out/outline.png' });
  const green = await page.evaluate(async (b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const ctx = new OffscreenCanvas(bmp.width, bmp.height).getContext('2d')!; // `!`: 2d is supported
    ctx.drawImage(bmp, 0, 0);
    const d = ctx.getImageData(0, 0, bmp.width, bmp.height).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) {
      if (d[i]! < 60 && d[i + 1]! > 200 && Math.abs(d[i + 2]! - 102) < 50) n++; // `!`: in range
    }
    return n;
  }, png.toString('base64'));
  expect(green).toBeGreaterThan(200);
  expect(errors).toEqual([]);
  checkPrivacy(requests, new URL(baseURL!).origin);
});

test('?bright= draws the camera picture brighter and keeps tracking', async ({ context }) => {
  /** mean of R, G and B over the screen, 0–255, once the board is tracked */
  const meanOnScreen = async (query: string): Promise<number> => {
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await startDemo(page, query);
    const state = await waitForEvents(page, 20);
    expect(state.events.slice(-10).some((e) => e.pose)).toBe(true);
    // the HUD and the buttons sit over the picture: hide them
    await page.addStyleTag({ content: '#hud, #bar { display: none !important; }' });
    const png = await page.screenshot();
    const mean = await page.evaluate(async (b64) => {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      const ctx = new OffscreenCanvas(bmp.width, bmp.height).getContext('2d')!; // `!`: 2d is supported
      ctx.drawImage(bmp, 0, 0);
      const d = ctx.getImageData(0, 0, bmp.width, bmp.height).data;
      let sum = 0;
      for (let i = 0; i < d.length; i += 4) sum += d[i]! + d[i + 1]! + d[i + 2]!; // `!`: in range
      return sum / ((d.length / 4) * 3);
    }, png.toString('base64'));
    expect(errors).toEqual([]);
    await page.close();
    return mean;
  };
  const plain = await meanOnScreen('&bright=1');
  const bright = await meanOnScreen('&bright=4');
  console.log(
    `e2e: mean on screen with ?bright=1 ${plain.toFixed(1)}, with ?bright=4 ${bright.toFixed(1)}`,
  );
  // × 4 linear light is × 1.88 in sRGB values where nothing clips (white paper clips).
  // The screenshots are of different video frames, whose mean differs by up to 13 %
  // (113–128): a margin well beyond that
  expect(bright).toBeGreaterThan(plain * 1.3);
});

test('Save recording saves the session frame by frame, and it replays to the same poses', async ({
  page,
  baseURL,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const requests = await startDemo(page, '');
  await waitForEvents(page, 60);
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Save recording' }).click(),
  ]);
  expect(download.suggestedFilename()).toMatch(/^matar-recording-\d{8}-\d{6}\.json$/);
  await expect(page.getByRole('button', { name: /^Saved \d+ frames$/ })).toBeVisible();
  const rec: unknown = JSON.parse(readFileSync(await download.path(), 'utf8'));
  expect(isRecording(rec)).toBe(true);
  if (!isRecording(rec)) return;
  expect(rec.fromStart).toBe(true);
  expect(rec.page).toMatch(/^\/\?debug/);
  expect(rec.board.tags.length).toBe(16);
  expect(rec.options).toMatchObject({
    bg: 'frame',
    pose: 'raw',
    rollingShutter: true,
    // the demo's recommended defaults (demo/settings.ts)
    exposureMs: 4,
    roi: true,
    quickPan: false,
    gyro: true,
    gravity: true,
    carryMs: 150,
  });
  expect(rec.settings?.length).toBe(1);
  expect(rec.settings![0]).toMatchObject({ fromId: 1, restart: false, carryMs: 150 }); // `!`: length 1
  expect(rec.frames.length).toBeGreaterThanOrEqual(60);
  expect(rec.cameraFrames.length).toBeGreaterThanOrEqual(60);
  // no image and nothing but numbers per frame: a tag row is its ID, 4 corners, 2 quality figures
  const tagged = rec.frames.filter((f) => f.tags.length >= 8);
  expect(tagged.length).toBeGreaterThan(0.9 * rec.frames.length);
  expect(tagged[0]!.tags[0]!.length).toBe(11); // `!`: filtered on them
  // each frame's mean gray value, and what the camera reported for its exposure (nothing, for the fake one)
  for (const f of rec.frames) {
    expect(f.lu).toBeGreaterThan(20);
    expect(f.lu).toBeLessThan(235);
  }
  expect(rec.exposures?.length).toBeGreaterThanOrEqual(1);
  expect(rec.exposures![0]!.length).toBe(3); // `!`: length ≥ 1
  expect(rec.frames.filter((f) => f.pose).length).toBeGreaterThan(0.9 * rec.frames.length);
  // the motion clock's interval went through (33 ms for the 30 fps fake camera)
  const dts = rec.frames.map((f) => f.dt).filter((d) => d !== null);
  expect(dts.length).toBeGreaterThan(0.9 * rec.frames.length);
  expect(Math.min(...dts)).toBeGreaterThan(10);
  // what was drawn: every rendered frame's camera, at its own pose here
  const recorded = recordedView(rec);
  const shown = recorded.filter((f) => f.drawn.kind !== 'skipped');
  expect(shown.length).toBeGreaterThan(0.5 * rec.frames.length);
  expect(shown.filter((f) => f.drawn.kind === 'measured').length).toBeGreaterThan(
    0.9 * shown.length,
  );

  // the same corners through the pipeline again, in Node: the same poses
  const replayed = replay(rec);
  let compared = 0;
  replayed.forEach((f, i) => {
    const r = recorded[i]!; // `!`: one per frame
    expect(f.pose === null).toBe(r.pose === null);
    expect(Math.abs(f.intrinsics.fx - r.k.fx)).toBeLessThan(0.05);
    if (!f.pose || !r.pose) return;
    const d = poseDifference(f.pose.boardFromCamera, r.pose);
    expect(d.mm).toBeLessThan(0.05);
    expect(d.rad).toBeLessThan(1e-4);
    compared++;
  });
  expect(compared).toBeGreaterThan(0.9 * rec.frames.length);
  expect(formatSummary(rec, analyse(rec, recorded), 'e2e')).toMatch(/pose {5}\d+\/\d+ frames/);
  expect(errors).toEqual([]);
  checkPrivacy(requests, new URL(baseURL!).origin);
});

test('?clip saves a camera clip to a file and the recording lists it', async ({
  page,
  baseURL,
}) => {
  test.setTimeout(60_000);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const requests = await startDemo(page, '&clip');
  await waitForEvents(page, 10);
  const [clip] = await Promise.all([
    page.waitForEvent('download', { timeout: 30_000 }),
    page.getByRole('button', { name: 'Clip' }).click(),
  ]);
  expect(clip.suggestedFilename()).toMatch(/^matar-clip-\d{8}-\d{6}\.(webm|mp4)$/);
  expect(statSync(await clip.path()).size).toBeGreaterThan(20_000);
  // tracking went on while it recorded
  const state = await waitForEvents(page, 100);
  expect(state.events.slice(-10).some((e) => e.pose)).toBe(true);
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Save recording' }).click(),
  ]);
  const rec: unknown = JSON.parse(readFileSync(await download.path(), 'utf8'));
  expect(isRecording(rec)).toBe(true);
  if (!isRecording(rec)) return;
  expect(rec.clips.length).toBe(1);
  expect(rec.clips[0]!.file).toBe(clip.suggestedFilename()); // `!`: length 1
  const length = rec.clips[0]!.stopAt - rec.clips[0]!.startAt;
  expect(length).toBeGreaterThan(8000);
  expect(length).toBeLessThan(14_000);
  expect(errors).toEqual([]);
  checkPrivacy(requests, new URL(baseURL!).origin);
});

test('without ?clip there is no Clip button', async ({ page }) => {
  await startDemo(page, '');
  await waitForEvents(page, 5);
  await expect(page.getByRole('button', { name: 'Save recording' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Clip' })).toBeHidden();
});
