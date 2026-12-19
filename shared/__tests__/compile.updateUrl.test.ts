import { describe, expect, it } from 'vitest';
import { compileMihomo } from '../compile/mihomo';
import { compileShadowrocket } from '../compile/shadowrocket';
import { importConfig } from '../import';
import { decodeMetaHeader } from '../meta';
import { createEmptyProject } from '../model/defaults';
import { parseShadowrocketConf } from '../parser';

const source = 'https://provider.invalid/profile/old-configuration';
const subscription = 'https://provider.invalid/nodes';

describe('inherited Shadowrocket update addresses', () => {
  it('omits a provider config address and references its Home subscription while preserving other settings', () => {
    const { project, secrets } = importConfig(`[General]
dns-server = tls://dns.example.org
UpDaTe-URL = ${source}
ipv6 = false
[Proxy Group]
海外 = select,policy-path=${subscription}
[Rule]
FINAL,海外`);
    const before = structuredClone(project);
    expect(project.settings.shadowrocket.generalOverrides['UpDaTe-URL']).toBe(source);
    const { conf } = compileShadowrocket(project, secrets);
    const parsed = parseShadowrocketConf(conf);
    expect(parsed.general.map(entry => entry.key)).toEqual(['dns-server', 'ipv6']);
    expect(parsed.proxyGroups[0].policyPath).toBeUndefined();
    expect(parsed.proxyGroups[0].extraParams.use).toBe('true');
    expect(conf).not.toContain(subscription);
    expect(conf).not.toContain(source);
    const restored = importConfig(conf);
    expect(JSON.stringify(restored.project)).not.toContain(source);
    expect(compileShadowrocket(restored.project, restored.secrets).conf).not.toMatch(/^\s*update-url\s*=/im);
    expect(project).toEqual(before);
  });

  it('strips legacy and mixed-case overrides from both metadata formats without removing unrelated URLs', () => {
    const p = createEmptyProject();
    const test = 'https://test.invalid/check';
    p.settings.shadowrocket.generalOverrides = { ' UPDATE-URL ': source, 'test-url': test };
    p.passthrough.shadowrocket = { general: [
      { key: ' update-url ', value: source }, { key: 'test-url', value: test },
    ] };
    const before = structuredClone(p);
    const { conf } = compileShadowrocket(p, {});
    expect(conf).not.toMatch(/^\s*update-url\s*=/im);
    expect(conf).toContain(test);
    for (const text of [conf, compileMihomo(p, {}).yaml]) {
      const metadata = decodeMetaHeader(text)!;
      expect(metadata.hashMatches).toBe(true);
      expect(JSON.stringify(metadata.project)).not.toContain(source);
      expect(metadata.project.settings.shadowrocket.generalOverrides).toEqual({ 'test-url': test });
      expect(metadata.project.passthrough.shadowrocket?.general).toEqual([{ key: 'test-url', value: test }]);
    }
    expect(p).toEqual(before);
  });
});
