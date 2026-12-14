/**
 * Builds the demo at several versions into one static site, with a version
 * picker on every page (picker.ts), as a Vercel Build Output API directory.
 *
 * - The version in versions.json with `ref: null` is built from `--current`
 *   (default: this checkout, uncommitted changes included) and served at `/`.
 * - Every other version is the demo at its git `ref` (`git archive`, then its
 *   own `pnpm install` and Vite config), built for `/v/<id>/`. Builds are
 *   cached by ID and commit in node_modules/.cache/matar-demo-versions.
 *   The deployed versions that were never committed are kept as commits under
 *   `refs/demo-versions/<id>` (local refs: `git push origin
 *   'refs/demo-versions/*'` shares them), rebuilt from the files uploaded to
 *   Vercel.
 * - `--verify`: each version is also built for `/` and its entry chunk's name
 *   (content-hashed) compared with `deployedIndex`, the one Vercel served.
 *   The same name means the same build.
 * - The picker is bundled to `/versions/picker.js`, and a `<script>` for it is
 *   added to every version's index.html.
 * - THIRD_PARTY_NOTICES.txt, LICENSE.txt and NOTICE.txt (from `--current`) are
 *   placed next to every version's index.html that doesn't have them: old refs
 *   have Vite configs of their own that don't emit them, and their bundles
 *   still contain three.js and the AprilTag table.
 *
 * Usage (from the repo root):
 *   pnpm exec tsx scripts/demo-versions/build.ts [--current <dir>] [--out <dir>] [--verify]
 *   pnpm dlx vercel@latest deploy --prebuilt --prod --yes --scope <team>
 * `--out` defaults to .vercel/output, the directory `deploy --prebuilt`
 * uploads (no remote build). The library itself doesn't use any of this.
 */
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

interface DemoVersion {
  id: string;
  ref: string | null;
  when: string;
  title: string;
  /** the entry chunk Vercel served for this version (`index-<hash>.js`), for `--verify` */
  deployedIndex?: string;
}

const here = fileURLToPath(new URL('.', import.meta.url));
const repo = resolve(here, '../..');
const PICKER_TAG = '<script src="/versions/picker.js" defer></script>';
const CACHE = join(repo, 'node_modules/.cache/matar-demo-versions');
const verify = process.argv.includes('--verify');

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(name);
  const v = i >= 0 ? process.argv[i + 1] : undefined;
  if (i >= 0 && !v) throw new Error(`${name} needs a value`);
  return resolve(v ?? fallback);
}

function run(cmd: string, args: string[], cwd: string): string {
  return execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
}

function viteBuild(cwd: string, base: string, outDir: string): void {
  const args = ['exec', 'vite', 'build', 'demo', '--base', base, '--outDir', outDir];
  run('pnpm', [...args, '--emptyOutDir', '--logLevel', 'warn'], cwd);
}

/** The entry chunk a built index.html loads. */
function entryOf(dir: string): string | undefined {
  return /assets\/(index-[^"]+\.js)/.exec(readFileSync(join(dir, 'index.html'), 'utf8'))?.[1];
}

/** The notice files demo/vite.config.ts emits into the current build, and where they come from. */
const NOTICE_FILES = [
  ['THIRD_PARTY_NOTICES.txt', 'THIRD_PARTY_NOTICES'],
  ['LICENSE.txt', 'LICENSE'],
  ['NOTICE.txt', 'NOTICE'],
] as const;

/** Copies the notice files from the `current` checkout into a built demo that lacks them. */
function addNotices(dir: string): void {
  for (const [name, source] of NOTICE_FILES) {
    if (!existsSync(join(dir, name))) cpSync(join(current, source), join(dir, name));
  }
}

/** Adds the picker's script tag to a built index.html. */
function addPicker(dir: string): void {
  const file = join(dir, 'index.html');
  const html = readFileSync(file, 'utf8');
  if (html.split('</body>').length !== 2) throw new Error(`${file}: expected one </body>`);
  writeFileSync(file, html.replace('</body>', `  ${PICKER_TAG}\n  </body>`));
}

/**
 * The demo at commit `sha` built for each of `bases`, from the cache or built
 * into it (one checkout and install for all).
 */
function buildRef(v: DemoVersion, sha: string, bases: string[]): Map<string, string> {
  const dists = new Map(
    bases.map((b) => [b, join(CACHE, `${v.id}-${sha}${b === '/' ? '-root' : ''}`)]),
  );
  const todo = [...dists].filter(([, d]) => !existsSync(join(d, 'index.html')));
  if (!todo.length) return dists;
  const src = mkdtempSync(join(tmpdir(), `matar-demo-${v.id}-`));
  try {
    const tar = join(src, 'src.tar');
    run('git', ['archive', '--format=tar', `--output=${tar}`, sha], repo);
    run('tar', ['-xf', tar, '-C', src], repo);
    rmSync(tar);
    run('pnpm', ['install', '--frozen-lockfile', '--prefer-offline', '--silent'], src);
    for (const [base, dist] of todo) {
      rmSync(dist, { recursive: true, force: true });
      viteBuild(src, base, dist);
    }
  } finally {
    rmSync(src, { recursive: true, force: true });
  }
  return dists;
}

const current = arg('--current', repo);
const out = arg('--out', join(repo, '.vercel/output'));
const versions = (
  JSON.parse(readFileSync(join(here, 'versions.json'), 'utf8')) as { versions: DemoVersion[] }
).versions;
if (versions.filter((v) => v.ref === null).length !== 1)
  throw new Error('versions.json: exactly one version needs ref: null (served at /)');
if (new Set(versions.map((v) => v.id)).size !== versions.length)
  throw new Error('versions.json: IDs repeat');
// IDs name directories (cache, temp, /v/<id>/) and refs go to git as arguments: nothing that leaves the directory or reads as an option
for (const v of versions) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(v.id) || v.id.includes('..'))
    throw new Error(`versions.json: ID ${JSON.stringify(v.id)} isn't a plain name`);
  if (v.ref !== null && (v.ref.startsWith('-') || !v.ref.length))
    throw new Error(`versions.json: ${v.id}: ref ${JSON.stringify(v.ref)} isn't a git ref`);
}

// only ever replace a previous output (or an empty directory)
if (existsSync(out) && readdirSync(out).length && !existsSync(join(out, 'config.json'))) {
  throw new Error(`${out} exists and isn't a previous output of this script; not replacing it`);
}
rmSync(out, { recursive: true, force: true });
const site = join(out, 'static');
const mismatches: string[] = [];
const check = (v: DemoVersion, built: string | undefined) => {
  if (!verify || !v.deployedIndex) return '';
  if (built !== v.deployedIndex)
    mismatches.push(`${v.id}: built ${built}, deployed ${v.deployedIndex}`);
  return built === v.deployedIndex ? ' = deployed' : ` ≠ deployed ${v.deployedIndex}`;
};

for (const v of versions) {
  if (v.ref !== null) continue;
  viteBuild(current, '/', site);
  console.log(`/ <- ${current}: ${entryOf(site)}${check(v, entryOf(site))}`);
  addPicker(site);
  addNotices(site);
}

for (const v of versions) {
  if (v.ref === null) continue;
  const sha = run('git', ['rev-parse', '--verify', `${v.ref}^{commit}`], repo).trim();
  const base = `/v/${v.id}/`;
  const dists = buildRef(v, sha, verify && v.deployedIndex ? [base, '/'] : [base]);
  const root = dists.get('/');
  console.log(
    `${base} <- ${v.ref} (${sha.slice(0, 12)})${root ? `: ${entryOf(root)}${check(v, entryOf(root))}` : ''}`,
  );
  const built = dists.get(base);
  if (!built) throw new Error(`${v.id}: no build for ${base}`);
  const dir = join(site, 'v', v.id);
  mkdirSync(dir, { recursive: true });
  cpSync(built, dir, { recursive: true });
  addPicker(dir);
  addNotices(dir);
}

await build({
  configFile: false,
  logLevel: 'warn',
  build: {
    outDir: join(site, 'versions'),
    emptyOutDir: true,
    target: 'es2022',
    lib: {
      entry: join(here, 'picker.ts'),
      formats: ['iife'],
      name: 'matarDemoVersions',
      fileName: () => 'picker.js',
    },
  },
});

// as vercel.json's headers: hashed assets are immutable, in every version
writeFileSync(
  join(out, 'config.json'),
  `${JSON.stringify(
    {
      version: 3,
      routes: [
        {
          src: '^(?:/v/[^/]+)?/assets/(.*)$',
          headers: { 'Cache-Control': 'public, max-age=31536000, immutable' },
          continue: true,
        },
        { handle: 'filesystem' },
      ],
    },
    null,
    2,
  )}\n`,
);
console.log(`done: ${out} (${versions.length} versions)`);
if (mismatches.length) {
  console.error(
    `--verify: ${mismatches.length} differ from what was deployed:\n${mismatches.join('\n')}`,
  );
  process.exit(1);
}
