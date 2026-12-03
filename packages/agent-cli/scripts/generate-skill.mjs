import { readFileSync, writeFileSync } from 'node:fs';
const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
const content = readFileSync('SKILL.md', 'utf8');
if (!content.includes(`  version: "${version}"`))
  throw new Error('Skill version differs from CLI');
const target = 'src/core/skill-content.ts';
const output = `// Generated from SKILL.md and package.json.\nexport const cliVersion=${JSON.stringify(version)};\nexport const skillContent=${JSON.stringify(content)};\n`;
let existing = '';
try {
  existing = readFileSync(target, 'utf8');
} catch {
  /* missing */
}
if (existing !== output) writeFileSync(target, output);
