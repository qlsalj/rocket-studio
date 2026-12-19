// CI workers exchange files only. A single Linux job owns the updater feed.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const { version } = JSON.parse(readFileSync('src-tauri/tauri.conf.json'));
const tag = 'v' + version;
const rehearsal = process.env.GITHUB_REF_TYPE !== 'tag';
if (!rehearsal) assert.equal(process.env.GITHUB_REF_NAME, tag);
const base = 'https://github.com/qlsalj/rocket-studio/releases/download/' + tag + '/';
const assets = {
  macos: {
    '.dmg': [],
    '.app.tar.gz': ['darwin-aarch64', 'darwin-x86_64', 'darwin-aarch64-app', 'darwin-x86_64-app'],
  },
  windows: {
    '.msi': ['windows-x86_64', 'windows-x86_64-msi'],
    '-setup.exe': ['windows-x86_64-nsis'],
  },
  linux: {
    '.AppImage': ['linux-x86_64', 'linux-x86_64-appimage'],
    '.deb': ['linux-x86_64-deb'],
    '.rpm': ['linux-x86_64-rpm'],
  },
};

function singleFile(dir, suffix) {
  const matches = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(f => f.isFile() && /^Rocket[ .]Studio[._-]/.test(f.name) && f.name.endsWith(suffix));
  assert.equal(matches.length, 1, 'Expected one ' + suffix + ' in ' + dir);
  return join(matches[0].parentPath, matches[0].name);
}

function collect(os) {
  const dir = os === 'macos' ? 'src-tauri/target/universal-apple-darwin/release/bundle' : 'src-tauri/target/release/bundle';
  mkdirSync('packages');
  for (const [suffix, platforms] of Object.entries(assets[os])) {
    // Tauri also stores the Linux packaging tools as AppImages under bundle/.
    const src = platforms.length ? singleFile(dir, suffix + '.sig').slice(0, -4) : singleFile(dir, suffix);
    // The CLI emits an unqualified .app.tar.gz. Keep the public universal name.
    const name = suffix === '.app.tar.gz' ? 'Rocket.Studio_universal.app.tar.gz' : basename(src).replaceAll(' ', '.');
    const dest = join('packages', name);
    copyFileSync(src, dest);
    if (platforms.length) copyFileSync(src + '.sig', dest + '.sig');
  }
  if (rehearsal) copyFileSync(join(process.env.RUNNER_TEMP, 'test.key.pub'), 'packages/test.pub');
}

function assemble() {
  mkdirSync('release');
  const platforms = {};
  for (const [os, formats] of Object.entries(assets)) {
    const dir = 'incoming/desktop-' + os;
    const key = rehearsal ? readFileSync(join(dir, 'test.pub'), 'utf8') : process.env.ROCKET_UPDATER_PUBLIC_KEY;
    assert(key?.trim(), 'Missing verification key');
    for (const [suffix, targets] of Object.entries(formats)) {
      const src = singleFile(dir, suffix);
      const name = basename(src);
      assert(/^Rocket\.Studio[-_][A-Za-z0-9._-]+$/.test(name), 'Unexpected asset ' + name);
      const dest = join('release', name);
      copyFileSync(src, dest);
      if (!targets.length) continue;
      copyFileSync(src + '.sig', dest + '.sig');
      execFileSync('scripts/verify-update/target/debug/verify-update', [version, dest], {
        stdio: 'inherit', env: { ...process.env, ROCKET_UPDATER_PUBLIC_KEY: key },
      });
      const signature = readFileSync(dest + '.sig', 'utf8').trim();
      for (const target of targets) platforms[target] = { signature, url: base + name };
    }
  }
  const manifest = { version, pub_date: new Date().toISOString(), platforms };
  writeFileSync('release/latest.json', JSON.stringify(manifest, null, 2) + '\n');
  const sums = readdirSync('release').sort().map(name => {
    const hash = createHash('sha256').update(readFileSync(join('release', name))).digest('hex');
    return hash + '  ' + name + '\n';
  });
  writeFileSync('release/SHA256SUMS', sums.join(''));
}

if (process.argv[2] === 'collect') collect(process.argv[3]);
else if (process.argv[2] === 'assemble') assemble();
else throw new Error('Expected collect <os> or assemble');
