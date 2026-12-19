import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import fixture from '../__golden__/vps-airport.project.json';
import secrets from '../__golden__/vps-airport.secrets.json';
import { compileMihomo } from '../compile/mihomo';
import { compileShadowrocket } from '../compile/shadowrocket';
import { decodeMetaHeader, encodeMetaHeader } from '../meta';
import { createSandboxBoard } from '../model/layerDraft';
import type { Project } from '../model/types';

function project() {
  return structuredClone(fixture) as unknown as Project;
}

describe('compiled notes', () => {
  it('places a single comment before each group, chain and first rule without changing YAML data', () => {
    const p = project();
    const before = parseYaml(compileMihomo(p, secrets).yaml);
    p.policies[0].note = '台湾中转';
    p.chains[0].note = '住宅出口';
    p.routes[0].note = '本地直连\n- 仅局域网';
    const { conf } = compileShadowrocket(p, secrets);
    const { yaml } = compileMihomo(p, secrets);
    expect(conf).toContain('# 台湾中转\nTW 前置 = fallback,');
    expect(conf).toContain('# 住宅出口\nTW 出口 = select,');
    expect(conf).toContain('# 局域网\n# 本地直连 - 仅局域网\nIP-CIDR,');
    expect(yaml).toContain('  # 台湾中转\n  - name: "TW 前置"');
    expect(yaml).toContain('  # 住宅出口\n  - name: "TW 出口"');
    expect(yaml).toContain('  # 本地直连 - 仅局域网\n  - "IP-CIDR,');
    expect(parseYaml(yaml)).toEqual(before);
    for (const text of [conf, yaml]) {
      expect(text.match(/本地直连/g)).toHaveLength(1);
      expect(decodeMetaHeader(text)?.hashMatches).toBe(true);
    }
  });

  it('skips disabled or empty routes without passing their notes to the following rule', () => {
    const p = project();
    p.routes[0].enabled = false;
    p.routes[0].note = '已禁用';
    p.routes[1].matches = [];
    p.routes[1].note = '空分流';
    p.routes[2].note = '应显示';
    for (const text of [compileMihomo(p, secrets).yaml, compileShadowrocket(p, secrets).conf]) {
      expect(text).not.toMatch(/已禁用|空分流/);
      expect(text).toContain('# 应显示');
    }
  });

  it('preserves safe formatting and source mappings for policies named note', () => {
    const p = project();
    p.routes[0].note = '第一行\n第二行';
    p.policies[0].name = 'note';
    const id = '12345678-1234-1234-1234-123456789012';
    const { line } = encodeMetaHeader(p, 'test', new Map([['note', id]]));
    const decoded = decodeMetaHeader(line + '\ntest');
    expect(decoded?.policySources?.note).toBe(id);
    expect(decoded?.project.routes[0].note).toBe(p.routes[0].note);
  });

  it('omits sensitive notes from both comments and encoded metadata, including inactive drafts', () => {
    const p = createSandboxBoard(project(), { id: 'demo', name: '草稿' });
    p.policies[0].note = '订阅 https://hidden.invalid/secret';
    p.chains[0].note = 'password = hidden1';
    p.routes[0].note = 'token: hidden2';
    p.layout!.overview!.boards![0].draft!.routes.push({ ...p.routes[1], note: 'ss://hidden3' });
    const snapshot = structuredClone(p);
    for (const text of [compileMihomo(p, secrets).yaml, compileShadowrocket(p, secrets).conf]) {
      const decoded = decodeMetaHeader(text);
      expect(decoded?.hashMatches).toBe(true);
      expect(decoded?.bodyText).not.toMatch(/hidden(?:\.invalid|\d)/);
      expect(JSON.stringify(decoded?.project)).not.toMatch(/hidden(?:\.invalid|\d)/);
    }
    expect(p).toEqual(snapshot);
  });
});
