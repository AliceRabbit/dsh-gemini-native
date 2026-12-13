import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { parseMarketIndex, marketInstallTarget } from '@deepseek-ai/dsh-plugin-market-index';
import semver from 'semver';

const repository = 'https://github.com/AliceRabbit/dsh-gemini-native';
const source = `git+${repository}.git`;
const name = 'dsh-gemini-native';

export function updateIndex(index, { tag, publishedAt, commit, manifest }) {
  if (manifest.name !== name || !manifest.dsh?.bundle?.patch || !manifest.engines?.dsh ||
      !semver.valid(manifest.version) || tag !== `v${manifest.version}` || semver.prerelease(manifest.version)) {
    throw new Error(`Expected a stable ${name} bundle matching ${tag} with engines.dsh`);
  }
  const plugin = index.plugins.find(entry => entry.name === name);
  const existing = plugin.versions.find(entry => entry.version === manifest.version);
  if (existing && existing.source.commit !== commit) throw new Error(`Refusing to move ${tag} to another commit`);
  const version = {
    version: manifest.version,
    publishTimestamp: Math.floor(Date.parse(publishedAt) / 1000),
    source: { type: 'git', url: repository, commit },
    engines: { dsh: manifest.engines.dsh },
  };
  plugin.versions = [version, ...plugin.versions.filter(entry => entry !== existing)]
    .sort((a, b) => semver.rcompare(a.version, b.version));
  const parsed = parseMarketIndex(index, source).plugins.find(entry => entry.name === name);
  for (const entry of parsed.versions) {
    if (marketInstallTarget(name, entry).spec !== `${source}#${entry.source.commit}`) {
      throw new Error(`Unexpected Git source for ${entry.version}`);
    }
  }
  return index;
}

if (import.meta.main) {
  const [tag, publishedAt] = process.argv.slice(2);
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error('Expected a release tag like v2.2.0');
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  // Peel annotated tags as well as lightweight ones. Never use the current branch's manifest.
  const commit = git('rev-parse', '--verify', `refs/tags/${tag}^{commit}`);
  const manifest = JSON.parse(git('show', `${commit}:package.json`));
  const index = JSON.parse(readFileSync('index.json', 'utf8'));
  updateIndex(index, { tag, publishedAt, commit, manifest });
  writeFileSync('index.json', `${JSON.stringify(index, null, 2)}\n`);
  console.log(`${tag}: ${source}#${commit}`);
}
