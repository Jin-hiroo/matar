/**
 * The demo's version picker. `build.ts` bundles it (IIFE) into
 * `/versions/picker.js` and adds it to every version's page, old ones
 * included, so it relies only on what every version's `index.html` has.
 *
 * - A small button above the bottom bar names this version; it opens the list
 *   of all versions (versions.json, newest first, by day). Picking one opens it
 *   with the same URL flags (`?exposure=4&outline` …).
 * - A copied report starts with a `version` line naming this build, so reports
 *   pasted from several versions stay apart.
 * - Every version is on the same origin: the camera permission and the saved
 *   calibration (`localStorage` `matar-demo-calibration`, the same format in
 *   every version since it was added) carry over.
 *
 * Paths: the version with `ref: null` at `/`, the others at `/v/<id>/`.
 */
import list from './versions.json';

interface DemoVersion {
  id: string;
  ref: string | null;
  /** deployed, JST: `YYYY-MM-DD HH:MM` */
  when: string;
  title: string;
  note: string;
}

const versions: readonly DemoVersion[] = list.versions;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function pathOf(v: DemoVersion): string {
  return v.ref === null ? '/' : `/v/${v.id}/`;
}

function thisVersion(): DemoVersion | undefined {
  const id = /^\/v\/([^/]+)(?:\/|$)/.exec(location.pathname)?.[1];
  return versions.find((v) => (id === undefined ? v.ref === null : v.id === id));
}

/** `2026-10-30 14:02` → `Oct 30` */
function day(when: string): string {
  return `${MONTHS[Number(when.slice(5, 7)) - 1] ?? when.slice(5, 7)} ${Number(when.slice(8, 10))}`;
}

const CSS = `
#mv-open { position: fixed; right: 8px; bottom: calc(max(12px, env(safe-area-inset-bottom)) + 62px);
  z-index: 5; padding: 6px 10px; border: 1px solid #555; border-radius: 6px;
  background: rgba(0, 0, 0, 0.65); color: #eee; font: 12px/1.3 ui-monospace, Menlo, monospace; }
#mv-sheet { position: fixed; inset: 0; z-index: 10; display: none; align-items: flex-end;
  justify-content: center; background: rgba(0, 0, 0, 0.55); }
#mv-sheet.mv-shown { display: flex; }
#mv-panel { box-sizing: border-box; width: min(560px, 100%); max-height: 85vh; overflow: auto;
  padding: 12px 12px max(12px, env(safe-area-inset-bottom)); border-radius: 12px 12px 0 0;
  background: #1b1b1b; color: #eee; font: 13px/1.35 ui-monospace, Menlo, monospace; }
#mv-panel h2 { margin: 2px 4px 6px; font-size: 14px; font-weight: 600; }
#mv-panel p { margin: 0 4px 10px; color: #aaa; font-size: 12px; }
#mv-panel h3 { margin: 14px 4px 6px; color: #8fd18f; font-size: 13px; font-weight: 600; }
#mv-panel .mv-item { display: block; width: 100%; margin: 0 0 6px; padding: 8px 10px;
  border: 0; border-radius: 8px; background: #2a2a2a; color: #eee; font: inherit;
  text-align: left; white-space: normal; }
#mv-panel .mv-item[aria-current='page'] { outline: 2px solid #8fd18f; outline-offset: -2px; }
#mv-panel .mv-item small { display: block; margin-top: 3px; color: #aaa; font-size: 12px; }
#mv-panel .mv-close { width: 100%; margin-top: 8px; font-size: 14px; }
`;

function install(): void {
  const here = thisVersion();
  if (!here) return; // a path the site doesn't list: leave the page alone

  const style = document.createElement('style');
  style.textContent = CSS;
  document.head.appendChild(style);

  const open = document.createElement('button');
  open.id = 'mv-open';
  open.type = 'button';
  open.textContent = `${here.ref === null ? 'latest · ' : ''}${here.when.slice(5)} ▾`;
  open.title = 'Demo version';
  open.setAttribute('aria-haspopup', 'dialog');
  document.body.appendChild(open);

  const sheet = document.createElement('div');
  sheet.id = 'mv-sheet';
  const panel = document.createElement('div');
  panel.id = 'mv-panel';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', 'Demo version');
  const heading = document.createElement('h2');
  heading.textContent = `Demo version (${versions.length})`;
  const intro = document.createElement('p');
  intro.textContent =
    'Every build deployed to this site, newest first (JST). The URL flags are kept.';
  panel.append(heading, intro);
  let lastDay = '';
  for (const v of versions) {
    if (day(v.when) !== lastDay) {
      lastDay = day(v.when);
      const h = document.createElement('h3');
      h.textContent = lastDay;
      panel.appendChild(h);
    }
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'mv-item';
    item.dataset.version = v.id;
    if (v === here) item.setAttribute('aria-current', 'page');
    item.append(`${v.when.slice(11)}  ${v.title}${v === here ? ' (this one)' : ''}`);
    const small = document.createElement('small');
    small.textContent = v.note;
    item.appendChild(small);
    item.addEventListener('click', () => {
      if (v === here) close();
      else location.assign(pathOf(v) + location.search + location.hash);
    });
    panel.appendChild(item);
  }
  const closeButton = document.createElement('button');
  closeButton.type = 'button';
  closeButton.className = 'mv-close';
  closeButton.textContent = 'Close';
  closeButton.addEventListener('click', () => close());
  panel.appendChild(closeButton);
  sheet.appendChild(panel);
  document.body.appendChild(sheet);

  function close(): void {
    sheet.classList.remove('mv-shown');
  }
  open.addEventListener('click', () => {
    sheet.classList.add('mv-shown');
    panel.querySelector('[aria-current]')?.scrollIntoView({ block: 'center' });
  });
  sheet.addEventListener('click', (e) => {
    if (e.target === sheet) close();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') close();
  });

  // Copy report: every version copies with navigator.clipboard.writeText and
  // first puts the same text in #report (shown when the copy fails).
  const clipboard = navigator.clipboard as Clipboard | undefined;
  if (clipboard) {
    const write = clipboard.writeText.bind(clipboard);
    const line = `version  ${here.when} JST, ${here.ref ?? 'latest'}: ${here.title}\n`;
    clipboard.writeText = (text: string) => {
      const box = document.getElementById('report');
      if (box instanceof HTMLTextAreaElement && box.value === text) box.value = line + text;
      return write(line + text);
    };
  }
}

install();
