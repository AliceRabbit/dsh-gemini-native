import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { marketInstallTarget, parseMarketIndex } from '@deepseek-ai/dsh-plugin-market-index';
import { gitMarketIndexSource } from '@deepseek-ai/dsh-plugin-market-index/source';
import { updateIndex } from '../scripts/update-index.mjs';

const repository = 'https://github.com/AliceRabbit/dsh-gemini-native';
const index = JSON.parse(readFileSync(new URL('../index.json', import.meta.url)));
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
const release = {
  tag: 'v99.0.0', publishedAt: '2026-12-13T09:18:14Z', commit: 'a'.repeat(40),
  manifest: { ...manifest, version: '99.0.0', engines: { dsh: '^0.3.0-rc.1' } },
};

test('both Discover source URLs produce exact Git install targets for the same repository', () => {
  for (const url of [gitMarketIndexSource(repository), 'https://raw.githubusercontent.com/AliceRabbit/dsh-gemini-native/main/index.json']) {
    const [plugin] = parseMarketIndex(index, url).plugins;
    assert.equal(plugin.name, manifest.name);
    for (const entry of plugin.versions) {
      assert.match(entry.source.commit, /^[a-f0-9]{40}$/);
      assert.equal(marketInstallTarget(plugin.name, entry).spec, `git+${repository}.git#${entry.source.commit}`);
      assert.ok(entry.engines.dsh);
    }
  }
});

test('index updates use release-specific requirements, preserve history and are idempotent', () => {
  const updated = updateIndex(structuredClone(index), release);
  const [latest, ...history] = updated.plugins[0].versions;
  assert.equal(latest.version, '99.0.0');
  assert.equal(latest.publishTimestamp, 1797153494);
  assert.equal(latest.engines.dsh, release.manifest.engines.dsh);
  assert.deepEqual(history, index.plugins[0].versions);
  assert.deepEqual(updateIndex(structuredClone(updated), release), updated);
  assert.throws(() => updateIndex(updated, { ...release, commit: 'b'.repeat(40) }), /Refusing to move/);
});

test('invalid or mismatched releases never produce an index', () => {
  for (const override of [
    { tag: 'v2.0.0' }, { commit: 'main' }, { publishedAt: 'invalid' },
    { tag: 'v99.0.0-beta.1', manifest: { ...release.manifest, version: '99.0.0-beta.1' } },
    { manifest: { ...release.manifest, name: 'other' } }, { manifest: { ...release.manifest, engines: {} } },
  ]) assert.throws(() => updateIndex(structuredClone(index), { ...release, ...override }));
});
