import { releaseArtifact, waitForPublication } from './publication.mjs';

const artifact = releaseArtifact(process.argv[2] ?? 'release');
await waitForPublication(artifact.spec, artifact.integrity);
console.log(`PASS: ${artifact.spec} registry integrity`);
