import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
const skill = readFileSync('SKILL.md', 'utf8');
writeFileSync(
  'SKILL.md',
  skill
    .replace(/(metadata:\n  version: )"[^"]+"/, `$1"${version}"`)
    .replace(/("version":")\d+\.\d+\.\d+(")/g, `$1${version}$2`),
);
if (existsSync('README.md')) {
  const pkgReadme = readFileSync('README.md', 'utf8');
  writeFileSync(
    'README.md',
    pkgReadme.replace(
      /(The current release is `)\d+\.\d+\.\d+(`)/,
      `$1${version}$2`,
    ),
  );
}
if (existsSync('../../README.md')) {
  const rootReadme = readFileSync('../../README.md', 'utf8');
  writeFileSync(
    '../../README.md',
    rootReadme.replace(
      /(The current `@bloxwap\/agent-cli` version is `)\d+\.\d+\.\d+(`)/,
      `$1${version}$2`,
    ),
  );
}
