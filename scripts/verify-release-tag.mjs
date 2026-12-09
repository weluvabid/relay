import { readFile } from 'node:fs/promises';

const tag = process.argv[2];

if (!tag) {
  console.error('Usage: node scripts/verify-release-tag.mjs <vMAJOR.MINOR.PATCH>');
  process.exit(2);
}

const semverTag = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/;

if (!semverTag.test(tag)) {
  console.error(`Invalid release tag: ${tag}. Expected a SemVer tag beginning with v.`);
  process.exit(1);
}

const version = tag.slice(1);

if (version.length > 128) {
  console.error('Release version exceeds the 128-character Docker tag limit.');
  process.exit(1);
}

const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

if (packageJson.version !== version) {
  console.error(`Release tag ${tag} does not match package.json version ${packageJson.version}.`);
  process.exit(1);
}

process.stdout.write(`${version}\n`);
