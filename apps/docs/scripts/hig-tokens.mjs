// Verifies the HIG registry install: exact dependencies and lockfile integrity match the reviewed release,
// installed packages are the same version, and app/global.css reads HIG
// values through --hig-* roles instead of copying token numbers or bridging font families.
import { readFile, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { tokens } from '@bloxwap/hig/tokens';
import { ogFonts } from '@bloxwap/hig/og-fonts';
import { readOgFont } from '@bloxwap/hig/og-fonts/node';
import { assertNoCopiedHigTokens } from './hig-css-guard.mjs';

const root = new URL('../../../', import.meta.url);
const docs = new URL('../', import.meta.url);
const provenance = JSON.parse(await readFile(new URL('hig-release.json', docs), 'utf8'));
const manifest = JSON.parse(await readFile(new URL('package.json', docs), 'utf8'));
const workspace = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));
function parseJsonc(source) {
  let noComments = '';
  let inString = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (inString) {
      noComments += ch;
      if (ch === '\\' && i + 1 < source.length) {
        noComments += source[++i];
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      noComments += ch;
    } else if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') i++;
      if (i < source.length) noComments += '\n';
    } else if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      if (end === -1) throw new SyntaxError('Unterminated JSONC block comment');
      i = end + 1;
    } else {
      noComments += ch;
    }
  }
  let cleaned = '';
  inString = false;
  for (let i = 0; i < noComments.length; i++) {
    const ch = noComments[i];
    if (inString) {
      cleaned += ch;
      if (ch === '\\' && i + 1 < noComments.length) {
        cleaned += noComments[++i];
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
    } else if (ch === ',') {
      let j = i + 1;
      while (j < noComments.length && /\s/.test(noComments[j])) j++;
      if (noComments[j] !== '}' && noComments[j] !== ']') cleaned += ch;
    } else {
      cleaned += ch;
    }
  }
  return JSON.parse(cleaned);
}

const bunLock = parseJsonc(await readFile(new URL('bun.lock', root), 'utf8'));
/** npm workspaces install a package in apps/docs/node_modules or hoist it to the root. */
async function installedManifest(name) {
  for (const base of [docs, root]) {
    try { return JSON.parse(await readFile(new URL(`node_modules/${name}/package.json`, base), 'utf8')); } catch { /* try the next location */ }
  }
  throw new Error(`${name} is not installed; run bun install --frozen-lockfile`);
}

for (const { package: name, tarball, integrity } of provenance.artifacts) {
  const spec = manifest.dependencies[name] ?? manifest.devDependencies?.[name];
  assert.equal(spec, provenance.version, `${name} must pin the reviewed registry version`);
  if (name in (workspace.overrides ?? {})) {
    assert.equal(workspace.overrides[name], provenance.version, `${name} override must pin the reviewed registry version`);
  }
  const entry = bunLock.packages[name];
  assert.ok(entry, `${name} must be recorded in bun.lock`);
  const lockedId = entry[0];
  const lockedVersion = lockedId.slice(lockedId.lastIndexOf('@') + 1);
  const lockedResolved = entry[1] || tarball;
  const lockedIntegrity = [...entry].reverse().find((value) => typeof value === 'string' && value.startsWith('sha'));
  assert.equal(lockedVersion, provenance.version, `${name}: lockfile version differs from reviewed release`);
  assert.equal(lockedResolved || tarball, tarball, `${name}: lockfile must resolve the reviewed registry tarball`);
  assert.equal(lockedIntegrity, integrity, `${name}: lockfile integrity differs from reviewed release`);
  const installed = await installedManifest(name);
  assert.equal(installed.version, provenance.version, `${name}: installed ${installed.version}, reviewed ${provenance.version}; run bun install --frozen-lockfile`);
}
// The npm package is 0.2.0; tokens.version is the catalog inside that package (0.1.1), not the package version.
assert.equal(tokens.version, provenance.tokensVersion, 'installed HIG token catalog version differs from the reviewed release');
const retired = ['@bloxwap/hig-tokens', '@bloxwap/hig-contracts', '@bloxwap/hig-react', '@bloxwap/hig-native', '@bloxwap/hig-native-fonts', '@bloxwap/hig-og-fonts', '@bloxwap/hig-chart', '@bloxwap/hig-feedback'];
for (const name of retired) {
  assert.ok(!(name in (manifest.dependencies ?? {})) && !(name in (manifest.devDependencies ?? {})), `${name} is retired; depend on @bloxwap/hig and import its subpath`);
}
await assert.rejects(stat(new URL('vendor/bloxwap-hig', root)), 'Install HIG from npm; do not restore vendored candidates');
assert.equal(provenance.ogFonts.length, 2, 'The renderer uses only the approved Bold and Black faces');
for (const face of provenance.ogFonts) {
  const descriptor = ogFonts.find(font => font.asset === face.asset);
  assert.ok(descriptor, `${face.asset} must be a packaged OG face`);
  for (const key of ['name', 'weight', 'style', 'sha256']) assert.equal(descriptor[key], face[key], `${face.asset}: ${key} must preserve the approved card face`);
  const data = await readOgFont(face.asset);
  assert.equal(data.length, face.bytes, `${face.asset}: approved byte length changed`);
  assert.equal(createHash('sha256').update(data).digest('hex'), face.sha256, `${face.asset}: approved font bytes changed`);
}

const css = await readFile(new URL('app/global.css', docs), 'utf8');
// Radius, motion, type, density and font families are CSS roles in @bloxwap/hig/tokens/css; a host copy would drift.
assertNoCopiedHigTokens(css);
assert.ok(!/var\(--font-bloxwap-(?:sans|mono)\)/.test(css), 'app/global.css must read fonts through --hig-font-sans/--hig-font-mono');
assert.ok(!/\.hig-(?:button|number)[^{]*\{[^}]*font-family/.test(css), 'HIG controls resolve the font roles themselves; no font-family bridge');
const roles = ['--hig-radius-xl', '--hig-motion-duration-fast', '--hig-type-body-size', '--hig-density-compact-control', '--hig-font-sans'];
const tokenCss = await readFile(new URL(import.meta.resolve('@bloxwap/hig/tokens/css')), 'utf8');
for (const role of roles) assert.ok(tokenCss.includes(`${role}:`), `installed @bloxwap/hig/tokens/css must define ${role}`);
// Every role the host reads must exist in the installed HIG CSS, so a renamed or misspelled role fails here, not visually.
const reactCss = await readFile(new URL(import.meta.resolve('@bloxwap/hig/react/css')), 'utf8');
for (const [, role] of css.matchAll(/var\((--hig-[\w-]+)/g)) {
  assert.ok(tokenCss.includes(`${role}:`) || reactCss.includes(`${role}:`), `app/global.css reads ${role}, which HIG does not define`);
}

// The copied HIG folder, alias layer and committed fonts must not come back.
for (const path of ['vendor/hig', 'styles', 'fonts']) {
  await assert.rejects(stat(new URL(path, docs)), `apps/docs/${path} must not exist; use the HIG packages`);
}
assert.ok(!/--bloxwap-[\w-]+\s*:/.test(css), 'app/global.css must not define --bloxwap-* aliases; use --hig-* roles');
console.log(`HIG ${provenance.version}: ${provenance.artifacts.length} registry packages, lockfile integrity, exact OG faces and HIG role usage verified.`);
