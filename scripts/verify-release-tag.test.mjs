import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const verifierPath = fileURLToPath(new URL('./verify-release-tag.mjs', import.meta.url));
const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const packageVersion = packageJson.version;
const mismatchVersion = packageVersion === '0.0.0' ? '0.0.1' : '0.0.0';

function verifyTag(tag) {
  return spawnSync(process.execPath, [verifierPath, tag], {
    encoding: 'utf8',
  });
}

test('accepts the package version with a v prefix', () => {
  const result = verifyTag(`v${packageVersion}`);

  assert.equal(result.status, 0);
  assert.equal(result.stdout, `${packageVersion}\n`);
});

test('rejects a tag that does not match package.json', () => {
  const result = verifyTag(`v${mismatchVersion}`);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /does not match package.json version/);
});

test('rejects tags that are not SemVer release tags', () => {
  const result = verifyTag('release-0.1.0');

  assert.equal(result.status, 1);
  assert.match(result.stderr, /Invalid release tag/);
});

test('rejects build metadata that cannot be represented in a container tag', () => {
  const result = verifyTag('v0.1.0+build.1');

  assert.equal(result.status, 1);
  assert.match(result.stderr, /Invalid release tag/);
});

test('rejects versions longer than the Docker tag limit', () => {
  const result = verifyTag(`v1.0.0-${'a'.repeat(130)}`);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /128-character Docker tag limit/);
});
