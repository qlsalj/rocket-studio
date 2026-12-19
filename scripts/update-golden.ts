/**
 * Regenerate the compiled golden outputs from vps-airport.project.json + secrets.
 *
 *   npm run golden:update
 *
 * Only run this after an intentional compiler change, then review the git diff of
 * shared/__golden__/ by hand: the golden files are the acceptance spec (docs/DESIGN.md §7).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileMihomo } from '../shared/compile/mihomo';
import { compileShadowrocket } from '../shared/compile/shadowrocket';
import type { Project } from '../shared/model/types';

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../shared/__golden__');
const read = (f: string) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));

const project = read('vps-airport.project.json') as Project;
const secrets = read('vps-airport.secrets.json') as Record<string, string>;

const mihomo = compileMihomo(project, secrets);
const sr = compileShadowrocket(project, secrets);

fs.writeFileSync(path.join(dir, 'vps-airport.mihomo.yaml'), mihomo.yaml);
fs.writeFileSync(path.join(dir, 'vps-airport.shadowrocket.conf'), sr.conf);

const warnings = [...mihomo.warnings, ...sr.warnings];
console.log(`golden updated (${warnings.length} compile warnings)`);
for (const w of warnings) console.log(' -', JSON.stringify(w));
