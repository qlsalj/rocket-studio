import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { compileMihomo } from '../compile/mihomo';
import { compileShadowrocket } from '../compile/shadowrocket';
import { importMihomoYaml } from '../import/mihomo';
import { importShadowrocketConf } from '../import/shadowrocket';
import { findTool, type ToolHost } from '../mcp/tools';
import { createEmptyProject, DEFAULT_HEALTH_CHECK } from '../model/defaults';
import { parseShadowrocketConf } from '../parser';

const probe = { url: 'https://probe.example.org/status', interval: 120, timeout: 4000 };
const members = ['DIRECT', 'PROXY'];
function session() {
  let project = createEmptyProject();
  const host: ToolHost = {
    ensureRuleSets: async () => ({}),
    addSubscription: async () => { throw new Error('unexpected subscription'); },
    refreshSubscription: async () => { throw new Error('unexpected refresh'); },
  };
  const run = async (tool: string, args: Record<string, unknown>) => {
    const result = await findTool(tool)!.run(args, { project, target: 'shadowrocket', cache: {} }, host);
    if (result.next) project = result.next;
    return result;
  };
  return { run, state: () => project };
}

describe('MCP group checks and client formats', () => {
  it('respects the project defaults and allows a single setting to change without replacing the others', async () => {
    const { run, state } = session();
    state().settings.defaultHealthCheck = { ...DEFAULT_HEALTH_CHECK, intervalSec: 900, lazy: false };
    const added = await run('create_policy_group', { name: 'hinet', type: 'fallback', members });
    expect(added.result).toMatchObject({ url: DEFAULT_HEALTH_CHECK.url, interval: 900, timeout: 5000 });
    expect(added.result).not.toHaveProperty('tolerance');
    const changed = await run('update_policy_group', { group: 'hinet', interval: 120 });
    expect(changed.summary).toContain('每 120 秒检测一次');
    expect(state().policies[0].healthCheck).toEqual({ ...state().settings.defaultHealthCheck, intervalSec: 120 });
    expect((await run('list_exits', { group: 'hinet' })).result).toMatchObject({
      policyGroup: { interval: 120, timeout: 5000 },
    });
    await run('create_policy_group', { name: 'AI', type: 'fallback', members });
    expect((await run('list_exits', {})).result).toMatchObject({ policyGroups: [{ interval: 120 }, { interval: 900 }] });
    const converted = await run('update_policy_group', { group: 'hinet', type: 'url-test', tolerance: 0 });
    expect(converted.result).toMatchObject({ interval: 120, tolerance: 0 });
  });

  it('uses seconds for Shadowrocket timeouts, milliseconds for Mihomo and omits tolerance in fallback', async () => {
    const { run, state } = session();
    await run('create_policy_group', { name: 'hinet', type: 'fallback', members, ...probe });
    await run('create_policy_group', { name: '香港', type: 'url-test', members, ...probe, tolerance: 30 });
    const { conf } = compileShadowrocket(state(), {});
    const { yaml } = compileMihomo(state(), {});
    const sr = parseShadowrocketConf(conf).proxyGroups;
    const mh = parse(yaml)['proxy-groups'];
    for (const [groups, timeout] of [[sr, 4], [mh, 4000]] as const) {
      const fallback = groups.find((g: { name: string }) => g.name === 'hinet');
      const fastest = groups.find((g: { name: string }) => g.name === '香港');
      expect(fallback).toMatchObject({ ...probe, timeout });
      expect(fallback).not.toHaveProperty('tolerance');
      expect(fastest).toMatchObject({ ...probe, timeout, tolerance: 30 });
    }
    for (const imported of [importMihomoYaml(yaml), importShadowrocketConf(conf)]) {
      for (const group of state().policies) {
        expect(imported.project.policies.find(g => g.name === group.name)?.healthCheck).toEqual(group.healthCheck);
      }
    }
    await run('update_policy_group', { group: 'hinet', timeout: 2500 });
    expect(compileShadowrocket(state(), {}).conf).toContain('timeout=3');
    expect(compileMihomo(state(), {}).yaml).toContain('timeout: 2500');
  });

  it('rejects malformed or incompatible settings before committing, and masks private probe parameters', async () => {
    const { run, state } = session();
    await expect(run('create_policy_group', { name: '手动', type: 'select', members, interval: 30 })).rejects.toThrow('自动测速');
    await run('create_policy_group', { name: 'AI', type: 'fallback', members });
    const original = state();
    for (const patch of [{ interval: 9 }, { interval: 10.2 }, { interval: '120' }, { timeout: -1 }, { timeout: null },
      { tolerance: 20 }, { type: 'url-test', tolerance: -1 }, { url: 'file:///tmp/x' },
      { url: 'https://example.org/,interval=3' }, { url: 'https://user:pass@example.org/' }]) {
      await expect(run('update_policy_group', { group: 'AI', ...patch })).rejects.toThrow();
      expect(state()).toBe(original);
    }
    const changed = await run('update_policy_group', { group: 'AI', url: probe.url + '?auth=CANARY_PARAM' });
    expect(changed.summary).toContain('更新检测地址');
    expect(JSON.stringify([changed.result, (await run('list_exits', {})).result, changed.summary])).not.toContain('CANARY_PARAM');
  });
});
