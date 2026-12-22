import assert from 'node:assert/strict';

export function parseJsonc(source) {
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

export function verifyReleaseMetadata({
  manifest,
  skill,
  changelog,
  tag,
  changesets = [],
  lockVersion,
}) {
  assert.equal(
    manifest.name,
    '@bloxwap/agent-cli',
    'Unexpected release package',
  );
  assert.match(
    manifest.version,
    /^\d+\.\d+\.\d+$/,
    'Only stable semver releases are supported',
  );
  assert.notEqual(manifest.private, true, 'Release package must be public');
  assert.equal(
    lockVersion,
    manifest.version,
    'Lockfile version differs from CLI',
  );
  assert.equal(
    manifest.repository?.url,
    'git+https://github.com/bloxwap/agent-cli.git',
    'Repository metadata must identify the provenance source',
  );
  assert.ok(
    skill.includes(`metadata:\n  version: "${manifest.version}"`),
    'Skill version differs from CLI',
  );
  assert.ok(
    changelog.split('\n').some((line) => line === `## ${manifest.version}`),
    'Package version is missing from CHANGELOG.md',
  );
  if (tag !== undefined) {
    assert.equal(tag, `v${manifest.version}`, 'Tag/version mismatch');
    assert.deepEqual(
      changesets,
      [],
      'Version the pending changesets before tagging a release',
    );
  }
  return { name: manifest.name, version: manifest.version, tag: tag ?? null };
}
