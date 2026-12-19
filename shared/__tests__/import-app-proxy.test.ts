import { describe, expect, it } from 'vitest';
import { compileMihomo } from '../compile/mihomo';
import { compileShadowrocket } from '../compile/shadowrocket';
import { importConfig } from '../import/index';
import { validateProject } from '../model/validate';

// A config that only names nodes from a subscription added inside the Shadowrocket
// App, and uses Shadowrocket's built-in PROXY policy.
const CONF = `[General]
ipv6 = false

[Proxy Group]
AI = select,PROXY,Auto,🇭🇰 Hong Kong 01,🇭🇰 Hong Kong 02
Apple = select,DIRECT,PROXY,AUTO,🇭🇰 HONG KONG 01,🇭🇰 HONG KONG 02
Auto = url-test,🇭🇰 Hong Kong 01,🇭🇰 Hong Kong 02,url=http://www.gstatic.com/generate_204,interval=600,tolerance=50,timeout=5

[Rule]
DOMAIN-SUFFIX,github.io,🇭🇰 HONG KONG 01
DOMAIN-SUFFIX,example.net,PROXY
DOMAIN-SUFFIX,apple.com,APPLE
DOMAIN-SUFFIX,openai.com,AI
FINAL,PROXY
`;

describe('Shadowrocket import: App subscription nodes and built-in PROXY', () => {
  const res = importConfig(CONF, { name: 't' });
  const p = res.project;
  const appSub = p.subscriptions.find((s) => s.shadowrocketMode === 'app')!;

  it('maps PROXY to the built-in, not to an App node', () => {
    // "HONG KONG 01" is the spelling used in [Rule]; the Apple group spells it the same
    // way, so its spelling of the other nodes ("HONG KONG 02") wins too.
    expect(appSub.cache?.nodes.map((n) => n.name)).toEqual(['🇭🇰 HONG KONG 01', '🇭🇰 HONG KONG 02']);
    expect(p.final).toEqual({ kind: 'builtin', name: 'PROXY' });
    const ai = p.policies.find((x) => x.name === 'AI')!;
    expect(ai.members[0]).toEqual({ kind: 'builtin', name: 'PROXY' });
    const route = p.routes.find((r) => r.target.kind === 'builtin' && r.target.name === 'PROXY');
    expect(route).toBeDefined();
  });

  it('marks the App subscription as an airport when no node looks like a chain exit', () => {
    expect(appSub.kind).toBe('airport');
  });

  it('merges node names that differ only in case', () => {
    const apple = p.policies.find((x) => x.name === 'Apple')!;
    const names = apple.members.flatMap((m) =>
      m.kind === 'node' && m.node.kind === 'sub' ? [m.node.nodeName] : [],
    );
    expect(names).toEqual(['🇭🇰 HONG KONG 01', '🇭🇰 HONG KONG 02']);
  });

  it('treats a missing App subscription link as a Mihomo-only warning', () => {
    const issues = validateProject(p, {}).filter((i) => i.code === 'SUB_NO_SECRET');
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ severity: 'warning', target: 'mihomo' });
  });

  it('compiles PROXY back to PROXY for Shadowrocket', () => {
    const { conf } = compileShadowrocket(p, {});
    expect(conf).toMatch(/^DOMAIN-SUFFIX,example\.net,PROXY$/m);
    expect(conf).toMatch(/^FINAL,PROXY$/m);
    expect(conf).toMatch(/^AI = select,PROXY,Auto,/m);
    expect(conf).toMatch(/^DOMAIN-SUFFIX,github\.io,🇭🇰 HONG KONG 01$/m);
    expect(conf).not.toContain('辅助 · 单节点');
  });

  it('synthesizes a PROXY select group for Mihomo', () => {
    const secrets = { [appSub.urlSecretRef]: 'https://example.com/sub' };
    const { yaml } = compileMihomo(p, secrets);
    expect(yaml).toMatch(/- name: "PROXY"\n\s+type: select\n\s+use:\n\s+- "App 内订阅"/);
    expect(yaml).toMatch(/MATCH,PROXY/);
    // A rule pointing at one provider node gets a same-named wrapper group
    expect(yaml).toMatch(/- name: "🇭🇰 HONG KONG 01"\n\s+type: select\n\s+use:\n\s+- "App 内订阅"\n\s+filter: "\^🇭🇰 HONG KONG 01\$"/);
  });
});
