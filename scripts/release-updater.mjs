// CI only. No signing secrets are needed to configure or check the public feed.
import { readFileSync, writeFileSync } from 'node:fs';
import { strict as assert } from 'node:assert';

const path = 'src-tauri/tauri.conf.json';
const config = JSON.parse(readFileSync(path, 'utf8'));
const tag = process.env.GITHUB_REF_TYPE === 'tag' ? process.env.GITHUB_REF_NAME : 'v' + config.version;
assert.equal(tag, 'v' + config.version, 'Tag and app version must match');

if (process.argv[2] === 'configure') {
  const pubkey = process.env.ROCKET_UPDATER_PUBLIC_KEY?.trim();
  assert(pubkey && /^[A-Za-z0-9+/]+=*$/.test(pubkey), 'Expected a Tauri .pub file in ROCKET_UPDATER_PUBLIC_KEY');
  const [comment, key] = Buffer.from(pubkey, 'base64').toString('utf8').trim().split(/\r?\n/);
  assert(/public key/i.test(comment) && key && Buffer.from(key, 'base64').length === 42,
    'Expected the encoded updater public key');
  assert.equal(config.plugins.updater.requireSignedVersion, true);
  assert.equal(config.plugins.updater.allowDowngrades, false);
  config.plugins.updater.pubkey = pubkey;
  config.bundle.createUpdaterArtifacts = true;
  // Sign both slices and resources, including Intel, even without a Developer ID.
  if (process.platform === 'darwin') config.bundle.macOS = { signingIdentity: '-', ...config.bundle.macOS };
  writeFileSync(path, JSON.stringify(config, null, 2) + '\n');
} else if (process.argv[2] === 'check') {
  const manifest = JSON.parse(readFileSync(process.argv[3], 'utf8'));
  assert.equal(manifest.version.replace(/^v/, ''), config.version);
  const prefix = 'https://github.com/qlsalj/rocket-studio/releases/download/' + tag + '/';
  for (const platform of ['darwin-aarch64', 'darwin-x86_64', 'windows-x86_64', 'linux-x86_64']) {
    const entry = manifest.platforms[platform];
    assert(entry?.url.startsWith(prefix), 'Missing or unexpected release URL for ' + platform);
    const signature = Buffer.from(entry.signature.trim(), 'base64').toString('utf8');
    const trusted = signature.split(/\r?\n/).find(line => line.startsWith('trusted comment: '));
    // Metadata check only. The app verifies the actual signature and version before installing.
    assert(trusted?.split('\t').includes('version:' + config.version), 'Missing signed version for ' + platform);
  }
} else {
  throw new Error('Use configure or check <latest.json>');
}
