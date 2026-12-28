import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import semver from 'semver';

const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const lock = JSON.parse(await readFile(new URL('../package-lock.json', import.meta.url), 'utf8'));
// DSH admits prerelease runtime versions when evaluating engines.dsh.
const matches = (version, range) => semver.satisfies(version, range, { includePrerelease: true });
const dshPeers = ['@deepseek-ai/dsh-credentials', '@deepseek-ai/dsh-launch-environment', '@deepseek-ai/dsh-llm'];

test('DSH compatibility keeps 0.2 and 0.3 support and admits 0.4 starting with rc.1', () => {
  const range = manifest.engines.dsh;
  assert.ok(semver.validRange(range));
  for (const version of [
    '0.2.1-rc.3', '0.2.1', '0.2.2-rc.1', '0.2.2-rc.5', '0.2.2', '0.2.99-rc.1', '0.2.99',
    '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0', '0.3.1-rc.1', '0.3.99',
    '0.4.0-rc.1', '0.4.0-rc.2', '0.4.0', '0.4.1-rc.1', '0.4.99',
  ]) {
    assert.ok(matches(version, range), `DSH ${version} must be admitted by the declared range`);
    for (const name of dshPeers) {
      assert.equal(manifest.peerDependencies[name], range, `${name} must stay aligned with engines.dsh`);
      assert.ok(matches(version, manifest.peerDependencies[name]), `${name} must admit ${version}`);
    }
  }
});

test('compatibility excludes older releases, pre-RC minor builds and all 0.5+ builds', () => {
  for (const version of [
    '0.1.99', '0.2.0', '0.2.1-rc.2', '0.3.0-0', '0.3.0-alpha.1', '0.3.0-rc.0',
    '0.4.0-0', '0.4.0-alpha.3', '0.4.0-rc.0', '0.5.0-0', '0.5.0-rc.1', '0.5.0', '1.0.0',
  ]) {
    assert.equal(matches(version, manifest.engines.dsh), false, version);
  }
});

test('fixed development dependencies stay within the runtime and library compatibility ranges', () => {
  for (const name of dshPeers) {
    assert.ok(semver.valid(manifest.devDependencies[name]), `${name} development version must remain reproducible`);
    assert.ok(matches(manifest.devDependencies[name], manifest.engines.dsh), name);
    assert.ok(matches(manifest.devDependencies[name], manifest.peerDependencies[name]), name);
  }
  for (const version of ['3.18.5', '3.19.0', '3.20.0', '3.21.0']) {
    assert.ok(matches(version, manifest.peerDependencies['@deepseek-ai/schemastery']));
  }
  assert.equal(matches('4.0.0', manifest.peerDependencies['@deepseek-ai/schemastery']), false);
});

test('manifest and lockfile retain the same plugin identity, version, and admission ranges', () => {
  assert.equal(manifest.name, 'dsh-gemini-native');
  assert.equal(manifest.private, undefined);
  assert.equal(lock.name, manifest.name);
  assert.equal(lock.packages[''].name, manifest.name);
  assert.equal(lock.version, manifest.version);
  assert.equal(lock.packages[''].version, manifest.version);
  assert.equal(lock.packages[''].engines.dsh, manifest.engines.dsh);
  assert.deepEqual(lock.packages[''].devDependencies, manifest.devDependencies);
  for (const name of [...dshPeers, '@deepseek-ai/schemastery']) {
    assert.equal(lock.packages[''].peerDependencies[name], manifest.peerDependencies[name]);
  }
});
