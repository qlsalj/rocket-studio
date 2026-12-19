import { describe, expect, it } from 'vitest';
import { createSandboxBoard, commitOnBoard, projectForBoard } from '../model/layerDraft';
import { createEmptyProject } from '../model/defaults';
import { addChain, addManualNode, addPolicy, addRoute, addRouteException, addSubscription, setFinalExit } from '../model/ops';
import type { Project } from '../model/types';
import { handleMcpMessage, type McpSession } from '../mcp/protocol';
import type { TextCache } from '../analysis/tester';

function makeProject(): Project {
  let p = createEmptyProject('MCP');
  p = addSubscription(p, {
    id: 'sub-a',
    name: 'Airport',
    kind: 'airport',
    urlSecretRef: 'sec-sub-a',
    cache: {
      fetchedAt: '2026-01-01T00:00:00Z',
      nodes: [
        { name: 'JP 01', type: 'trojan', server: 'jp1.example.net', port: 443, region: 'JP' },
        { name: 'JP 02', type: 'trojan', server: 'jp2.example.net', port: 443, region: 'JP' },
        { name: 'HK 01', type: 'ss', server: 'hk1.example.net', port: 8388, region: 'HK' },
      ],
    },
  });
  p = addPolicy(p, {
    id: 'pol-hk',
    name: '香港',
    type: 'select',
    members: [{ kind: 'filter', filter: { subscriptionIds: ['sub-a'], keywordGroups: [['HK']], excludeKeywords: [] } }],
  });
  p.settings.ruleSets = [{ id: 'rs-big', name: 'Big', shadowrocketUrl: 'https://example.com/big.list' }];
  p = addRoute(p, {
    id: 'r-big',
    name: 'Big',
    matches: [{ kind: 'ruleset', ruleSetId: 'rs-big' }],
    target: { kind: 'builtin', name: 'PROXY' },
    enabled: true,
  });
  return p;
}

function session(project: Project, cache: TextCache = {}) {
  const state = { project, commits: [] as string[] };
  const s: McpSession = {
    version: 'test',
    context: () => ({ project: state.project, target: 'shadowrocket', cache }),
    host: {
      ensureRuleSets: async () => ({}),
      addSubscription: async () => 'added',
      refreshSubscription: async () => 'refreshed',
    },
    commit: ({ next, summary }, base) => {
      if (base !== state.project) return false;
      state.project = next;
      state.commits.push(summary);
      return true;
    },
  };
  let id = 0;
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = (await handleMcpMessage(
      { jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } },
      s,
    )) as {
      result: { content: { text: string }[]; isError?: boolean };
    };
    const text = res.result.content[0].text;
    return { isError: !!res.result.isError, text, json: () => JSON.parse(text) };
  };
  return { state, s, call };
}

const cache: TextCache = {
  'https://example.com/big.list': { text: 'DOMAIN-SUFFIX,example.com\nDOMAIN-SUFFIX,example.org\n' },
};

describe('MCP protocol', () => {
  it('adds readable exception labels to list_routes and explain without replacing stored names', async () => {
    const project = addRouteException(makeProject(), {
      id: 'exc', name: 'Big 下载直连', parentRouteId: 'r-big',
      matches: [{ kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'download.example.com' }],
      target: { kind: 'builtin', name: 'DIRECT' },
    });
    const { call } = session(project, cache);
    const { routes } = (await call('list_routes')).json();
    expect(routes[0]).toMatchObject({ id: 'exc', position: 1, name: 'Big 下载直连', exceptionOf: 'Big', displayName: 'Big 的例外' });
    expect(routes[1]).not.toHaveProperty('displayName');
    expect((await call('explain', { query: 'download.example.com' })).json()).toMatchObject({
      route: 'Big 下载直连', exceptionOf: 'Big', displayName: 'Big 的例外',
    });
    expect((await call('explain', { query: 'example.com' })).json()).not.toHaveProperty('displayName');
  });

  it('initializes and lists tools', async () => {
    const { s } = session(makeProject());
    const init = (await handleMcpMessage(
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {} } },
      s,
    )) as { result: { protocolVersion: string; serverInfo: { name: string } } };
    expect(init.result.protocolVersion).toBe('2025-03-26');
    expect(init.result.serverInfo.name).toBe('rocket-studio');
    expect(await handleMcpMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }, s)).toBeNull();
    const list = (await handleMcpMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, s)) as {
      result: { tools: { name: string }[] };
    };
    expect(list.result.tools.map((t) => t.name)).toContain('add_route');
  });

  it('never shows servers or links', async () => {
    const { call } = session(makeProject());
    const nodes = await call('list_nodes', { query: 'jp' });
    expect(nodes.json().total).toBe(2);
    expect(nodes.text).not.toContain('example.net');
    const exported = await call('export_config', { target: 'shadowrocket' });
    expect(exported.isError).toBe(false);
    expect(exported.text).not.toContain('policy-path=');
    expect(exported.text).toContain('use=true');
    expect(exported.json().manualSteps.join()).toContain('Airport');
    expect(exported.json().warnings.join()).not.toContain('sec-sub-a');
  });
});

describe('MCP tools change the project as single steps', () => {
  it('adds a batch route by exit name and places it above the rule set that would swallow it', async () => {
    const { state, call } = session(makeProject(), cache);
    const res = await call('add_route', {
      matches: ['img.example.com', 'cdn.example.org'],
      exit: 'direct',
      name: '直连图',
    });
    expect(res.isError).toBe(false);
    expect(res.json().placement).toContain('Big');
    expect(state.project.routes.map((r) => r.name)).toEqual(['直连图', 'Big']);
    expect(state.commits).toEqual(['新建分流「直连图」：直连']);
  });

  it('adds a library rule set and an exception, and explains a host', async () => {
    const { state, call } = session(makeProject(), cache);
    expect(
      (
        await call('add_route', {
          matches: [
            'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/Twitter/Twitter.list',
          ],
          exit: 'PROXY',
        })
      ).isError,
    ).toBe(false);
    const tw = state.project.routes.at(-1)!;
    expect(state.project.settings.ruleSets.some((r) => r.id === 'bm7-twitter')).toBe(true);
    const exc = await call('add_exception', { route: tw.name, rules: ['twimg.com'], exit: '香港' });
    expect(exc.isError).toBe(false);
    const order = state.project.routes.map((r) => r.name);
    expect(order.indexOf(tw.name) - order.indexOf(exc.json().exception.name)).toBe(1);
    const why = (await call('explain', { query: 'pbs.twimg.com' })).json();
    expect(why.route).toBe(exc.json().exception.name);
    expect(why.exit).toContain('香港');
  });

  it('updates, moves and deletes routes; explains ambiguity instead of guessing', async () => {
    const { state, call } = session(makeProject(), cache);
    await call('add_route', { matches: ['a.example.net'], exit: 'JP 01', name: 'A' });
    expect((await call('update_route', { route: 'A', exit: '香港' })).isError).toBe(false);
    expect(state.project.routes.find((r) => r.name === 'A')!.target).toEqual({ kind: 'policy', policyId: 'pol-hk' });
    expect((await call('move_route', { route: 'A', position: 1 })).isError).toBe(false);
    expect(state.project.routes[0].name).toBe('A');
    const bad = await call('update_route', { route: 'A', exit: '日本' });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain('找不到');
    expect(
      (
        await call('create_policy_group', { name: '日本', type: 'url-test', subscriptions: ['Airport'], include: 'JP' })
      ).json().matchedNodes,
    ).toBe(2);
    expect((await call('update_route', { route: 'A', exit: '日本' })).isError).toBe(false);
    expect((await call('delete_route', { route: 'A' })).isError).toBe(false);
    expect(state.project.routes.some((r) => r.name === 'A')).toBe(false);
    expect(state.commits).toHaveLength(6);
  });

  it('refuses to apply a change when the user edited the project meanwhile', async () => {
    const { state, s } = session(makeProject(), cache);
    const stale = state.project;
    const s2: McpSession = { ...s, context: () => ({ project: stale, target: 'shadowrocket', cache }) };
    state.project = { ...state.project, name: 'edited by user' };
    const res = (await handleMcpMessage(
      { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'delete_route', arguments: { route: 'Big' } } },
      s2,
    )) as { result: { isError?: boolean } };
    expect(res.result.isError).toBe(true);
    expect(state.project.routes).toHaveLength(1);
  });
});

describe('MCP 图层 tools', () => {
  it('creates, fills, renames and deletes layers without touching the config', async () => {
    const { state, call } = session(makeProject());
    const config = JSON.stringify({ ...state.project, layout: undefined, updatedAt: '' });

    const created = await call('create_layer', { name: '流媒体', cards: ['香港', 'proxy'] });
    expect(created.isError).toBe(false);
    expect(created.json().layer).toMatchObject({ name: '流媒体', cards: ['香港', 'PROXY'], current: false });
    expect(state.commits.at(-1)).toBe('新建图层「流媒体」（2 张卡片）');

    // Same name again: kept apart
    expect((await call('create_layer', { name: '流媒体' })).json().layer.name).toBe('流媒体 2');

    const added = await call('add_to_layer', { layer: '流媒体', cards: ['DIRECT', 'Airport'] });
    expect(added.json().layer.cards).toEqual(['香港', 'PROXY', 'DIRECT', 'Airport']);
    expect((await call('add_to_layer', { layer: '流媒体', cards: ['DIRECT'] })).json().note).toContain('已经在');

    const removed = await call('remove_from_layer', { layer: '流媒体', cards: ['PROXY'] });
    expect(removed.json().layer.cards).toEqual(['香港', 'DIRECT', 'Airport']);

    expect((await call('rename_layer', { layer: '流媒体 2', name: '流媒体' })).isError).toBe(true);
    expect((await call('rename_layer', { layer: '流媒体 2', name: '工作' })).json().layer.name).toBe('工作');

    const listed = (await call('list_layers')).json();
    expect(listed.current).toBe('全部');
    expect(listed.layers.map((l: { name: string }) => l.name)).toEqual(['流媒体', '工作']);
    expect(listed.cards.map((c: { name: string }) => c.name)).toEqual(
      expect.arrayContaining(['香港', 'DIRECT', 'Airport']),
    );

    expect((await call('delete_layer', { layer: '工作' })).json().deleted).toBe('工作');
    expect((await call('add_to_layer', { layer: '全部', cards: ['DIRECT'] })).text).toContain('「全部」');
    const unknown = await call('add_to_layer', { layer: '流媒体', cards: ['不存在的组'] });
    expect(unknown.isError).toBe(true);
    expect(unknown.text).toContain('找不到卡片');

    expect(JSON.stringify({ ...state.project, layout: undefined, updatedAt: '' })).toBe(config);
  });
});

describe('MCP exit resolution with same-named nodes', () => {
  it('refuses an ambiguous node name and accepts 「订阅名 / 节点名」', async () => {
    const { resolveExit } = await import('../mcp/resolve');
    let p = createEmptyProject('t');
    p = addSubscription(p, { id: 'sa', name: '机场A', kind: 'airport', urlSecretRef: 'x' });
    p = addSubscription(p, { id: 'sb', name: '机场B', kind: 'airport', urlSecretRef: 'y' });
    p = {
      ...p,
      subscriptions: p.subscriptions.map((s) => ({
        ...s,
        cache: { fetchedAt: '2026-01-01T00:00:00Z', nodes: [{ name: 'HK 01', type: 'ss' }, ...(s.id === 'sa' ? [{ name: 'JP 01', type: 'ss' }] : [])] },
      })),
    };
    expect(() => resolveExit(p, 'HK 01')).toThrow(/机场A \/ HK 01.*机场B \/ HK 01/);
    expect(resolveExit(p, '机场B / HK 01')).toEqual({ kind: 'node', node: { kind: 'sub', subscriptionId: 'sb', nodeName: 'HK 01' } });
    expect(resolveExit(p, 'JP 01')).toEqual({ kind: 'node', node: { kind: 'sub', subscriptionId: 'sa', nodeName: 'JP 01' } });
  });
});

describe('MCP export_config', () => {
  it('distinguishes an imported placeholder from a linked home subscription before its first refresh', async () => {
    const { importConfig } = await import('../import');
    const { project } = importConfig('[Proxy Group]\n海外 = select, HK 01, HK 02\n[Rule]\nFINAL,海外');
    const { call, s } = session(project);
    expect((await call('export_config')).json().auxiliaryGroupCount).toBe(0);
    const saved = s.context;
    s.context = () => ({ ...saved()!, secretPresence: { [project.subscriptions[0].urlSecretRef]: 'present' } });
    const linked = (await call('export_config')).json();
    expect(linked.auxiliaryGroupCount).toBe(2);
    expect(linked.text).not.toContain('policy-path=');
    expect(linked.text.match(/use=true/g)).toHaveLength(2);
    expect(linked.text).not.toContain('present');
  });

  it('redacts imported and generated credentials throughout both MCP previews only', async () => {
    let p = makeProject();
    const url = 'https://user:CANARY_SECRET@example.org/sub/CANARY_PATH?custom=CANARY_QUERY';
    p.passthrough = {
      shadowrocket: {
        general: [{ key: 'update-url', value: url }],
        sections: [{ name: 'Script', lines: ['helper = type=http-response,script-path=' + url, 'policy-path = ' + url] }],
      },
      mihomo: { extra: [{ url, headers: { Authorization: 'Bearer CANARY_AUTH', Cookie: 'CANARY_COOKIE' } }] },
    };
    p.settings.ruleSets[0].shadowrocketUrl = 'https://example.com/big.list?anything=CANARY_RULE';
    p = addSubscription(p, { name: 'VPS', id: 'vps', kind: 'landing', urlSecretRef: 'x' });
    p = addChain(p, { name: 'Exit', landing: { kind: 'sub', subscriptionId: 'vps', nodeName: 'Landing' },
      via: { kind: 'policy', policyId: 'pol-hk' } });
    const { call } = session(p);
    for (const target of ['shadowrocket', 'mihomo']) {
      const res = await call('export_config', { target });
      expect(res.isError).toBe(false);
      expect(res.text).not.toContain('CANARY');
      if (target === 'shadowrocket') {
        expect(res.json().manualSteps.join(' ')).toMatch(/VPS.*Landing.*代理通过.*香港/);
        expect(res.json().text).not.toMatch(/^\s*update-url\s*=/im);
      }
    }
    const { compileShadowrocket } = await import('../compile/shadowrocket');
    expect(compileShadowrocket(p, {}).conf).toContain(url);
  });

  it('returns no rocket-studio-meta line, so manual node servers stay out', async () => {
    const { TOOLS } = await import('../mcp/tools');
    const { META_HEADER_PREFIX } = await import('../meta');
    const { addManualNode } = await import('../model/ops');
    let p = createEmptyProject('t');
    p = addManualNode(p, {
      id: 'm1',
      name: 'MyVPS',
      uriSecretRef: 'sec-m1',
      meta: { name: 'MyVPS', type: 'ss', server: 'vps.example.org', port: 8388 },
    });
    const tool = TOOLS.find((t) => t.name === 'export_config')!;
    for (const target of ['mihomo', 'shadowrocket']) {
      const res = tool.run({ target }, { project: p, target: 'mihomo', cache: {} as TextCache }, {} as never) as {
        result: { text: string };
      };
      expect(res.result.text.startsWith(META_HEADER_PREFIX)).toBe(false);
      expect(res.result.text).not.toContain('vps.example.org');
    }
  });
});

describe('MCP security, validation, exception/move edge cases, and stacked layers', () => {
  it('redacts URLs and proxy URIs from subscription errors and unexpected host errors', async () => {
    const p = makeProject();
    p.subscriptions[0].cache = {
      ...p.subscriptions[0].cache!,
      error: '拉取 https://airport.secret.example/link/SUPER_SECRET_TOKEN?foo=bar 失败：HTTP 502',
    };
    const { s, call } = session(p);
    const subs = await call('list_subscriptions');
    expect(subs.isError).toBe(false);
    expect(subs.text).not.toContain('SUPER_SECRET_TOKEN');
    expect(subs.text).not.toContain('airport.secret.example');
    expect(subs.text).toContain('[已隐藏链接]');

    const leakySession: McpSession = {
      ...s,
      host: {
        ...s.host,
        refreshSubscription: async () => {
          throw new Error('failed on trojan://mysecretpass@1.2.3.4:443 and https://sub.example.net/secret/tok');
        },
      },
    };
    const errRes = (await handleMcpMessage(
      { jsonrpc: '2.0', id: 77, method: 'tools/call', params: { name: 'refresh_subscription', arguments: { subscription: 'Airport' } } },
      leakySession,
    )) as { result: { content: { text: string }[]; isError?: boolean } };
    expect(errRes.result.isError).toBe(true);
    expect(errRes.result.content[0].text).not.toContain('mysecretpass');
    expect(errRes.result.content[0].text).not.toContain('sub.example.net');
  });

  it('rejects malformed params/arguments, bad limits, invalid names, and whitespace queries', async () => {
    const { s, call } = session(makeProject());
    const badArgs = (await handleMcpMessage(
      { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'list_routes', arguments: ['not-an-object'] } },
      s,
    )) as { error?: { code: number } };
    expect(badArgs.error?.code).toBe(-32602);

    expect((await call('list_nodes', { limit: -1 })).isError).toBe(true);
    expect((await call('list_nodes', { limit: Number.NaN })).isError).toBe(true);
    expect((await call('list_nodes', { limit: 0 })).json().nodes).toEqual([]);
    expect((await call('move_route', { route: 'Big', position: Number.NaN })).isError).toBe(true);
    expect((await call('update_route', { route: 'Big', name: '   ' })).isError).toBe(true);
    expect((await call('update_route', { route: 'Big', enabled: 'false' })).isError).toBe(true);
    expect((await call('update_route', { route: '   ', exit: 'DIRECT' })).isError).toBe(true);
    expect((await call('create_policy_group', { name: 'Bad,Name', type: 'select', members: ['DIRECT'] })).isError).toBe(true);
    expect((await call('create_policy_group', { name: 'NoSub', type: 'select', include: 'JP', members: ['DIRECT'] })).isError).toBe(true);
    expect((await call('add_subscription', { url: 'https://' })).isError).toBe(true);
    expect((await call('create_layer', { name: '全部' })).isError).toBe(true);
    expect((await call('create_layer', { name: 'ALL' })).isError).toBe(true);
  });

  it('merges repeated add_exception calls, preserves exception blocks on add_route/move_route, and fetches rulesets on update_route', async () => {
    const p = makeProject();
    let ensuredCount = 0;
    const state = { project: p };
    const s: McpSession = {
      version: 'test',
      context: () => ({ project: state.project, target: 'shadowrocket', cache }),
      host: {
        ensureRuleSets: async (entries) => {
          ensuredCount += entries.length;
          return {};
        },
        addSubscription: async () => 'ok',
        refreshSubscription: async () => 'ok',
      },
      commit: ({ next }, base) => {
        if (base !== state.project) return false;
        state.project = next;
        return true;
      },
    };
    let id = 0;
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const res = (await handleMcpMessage(
        { jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } },
        s,
      )) as { result: { content: { text: string }[]; isError?: boolean } };
      return { isError: !!res.result.isError, text: res.result.content[0].text, json: () => JSON.parse(res.result.content[0].text) };
    };

    // Two exceptions for same parent & same exit must merge without failing
    const e1 = await call('add_exception', { route: 'Big', rules: ['a.example.com'], exit: '香港' });
    expect(e1.isError).toBe(false);
    const e2 = await call('add_exception', { route: 'Big', rules: ['b.example.com'], exit: '香港' });
    expect(e2.isError).toBe(false);
    expect(e2.json().exception.id).toBe(e1.json().exception.id);
    expect(e2.json().exception.matches).toHaveLength(2);
    // Cannot nest exception on an exception
    expect((await call('add_exception', { route: e1.json().exception.id, rules: ['c.example.com'], exit: 'DIRECT' })).isError).toBe(true);

    // Adding a route `before: 'Big'` must insert BEFORE Big's exception block, never splitting them
    const added = await call('add_route', { matches: ['top.test'], exit: 'DIRECT', name: 'Top', before: 'Big' });
    expect(added.isError).toBe(false);
    expect(state.project.routes.map((r) => r.name)).toEqual(['Top', 'Big 例外', 'Big']);

    // Add a middle route and move Top DOWN `before: 'Big'` -> must sit right before `Big 例外`, NOT after `Big`
    await call('add_route', { matches: ['mid.test'], exit: 'DIRECT', name: 'Mid', before: 'Big' });
    expect(state.project.routes.map((r) => r.name)).toEqual(['Top', 'Mid', 'Big 例外', 'Big']);
    const moved = await call('move_route', { route: 'Top', before: 'Big' });
    expect(moved.isError).toBe(false);
    expect(state.project.routes.map((r) => r.name)).toEqual(['Mid', 'Top', 'Big 例外', 'Big']);

    // update_route adding a ruleset calls ensureRuleSets and rejects partially unknown removeMatches
    const updBad = await call('update_route', { route: 'Top', removeMatches: ['DOMAIN-SUFFIX,top.test', 'DOMAIN-SUFFIX,nope.test'] });
    expect(updBad.isError).toBe(true);
    const updOk = await call('update_route', { route: 'Top', addMatches: ['https://example.net/extra.yaml?token=1'] });
    expect(updOk.isError).toBe(false);
    expect(ensuredCount).toBe(1);

    // search_rulesets finds Mihomo-only rulesets by mihomo.url
    const found = (await call('search_rulesets', { query: 'extra.yaml' })).json();
    expect(found.inProject).toHaveLength(1);
  });

  it('explain includes Mihomo GEOSITE/PROCESS-NAME uncertain rules above the match and check_conflicts skips .mrs in notDownloaded', async () => {
    let p = makeProject();
    p.settings.ruleSets.push({
      id: 'rs-mrs',
      name: 'GeoMrs',
      mihomo: { url: 'https://example.com/geo.mrs?sig=1', behavior: 'domain', format: 'mrs' },
    });
    p = addRoute(p, {
      id: 'r-geosite',
      name: 'GeoSite',
      matches: [{ kind: 'rule', type: 'GEOSITE', value: 'cn' }],
      target: { kind: 'builtin', name: 'DIRECT' },
      enabled: true,
    });
    p = addRoute(p, {
      id: 'r-target',
      name: 'Target',
      matches: [{ kind: 'rule', type: 'DOMAIN', value: 'check.test' }],
      target: { kind: 'builtin', name: 'PROXY' },
      enabled: true,
    });
    const mihomoSession: McpSession = {
      version: 'test',
      context: () => ({ project: p, target: 'mihomo', cache }),
      host: { ensureRuleSets: async () => ({}), addSubscription: async () => 'ok', refreshSubscription: async () => 'ok' },
      commit: () => true,
    };
    const explainRes = (await handleMcpMessage(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'explain', arguments: { query: 'check.test' } } },
      mihomoSession,
    )) as { result: { content: { text: string }[] } };
    const explained = JSON.parse(explainRes.result.content[0].text);
    expect(explained.route).toBe('Target');
    expect(explained.uncertainAbove?.some((s: string) => s.includes('GEOSITE,cn'))).toBe(true);

    const conflictsRes = (await handleMcpMessage(
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'check_conflicts', arguments: {} } },
      mihomoSession,
    )) as { result: { content: { text: string }[] } };
    const conflicts = JSON.parse(conflictsRes.result.content[0].text);
    expect(conflicts.notDownloaded ?? []).not.toContain('GeoMrs');
  });

  it('resolveCards accepts stacked card titles from list_layers and partial queries matching one stack without ambiguity', async () => {
    let p = makeProject();
    p = addPolicy(p, { id: 'pol-s1', name: 'StreamA', type: 'select', members: [{ kind: 'builtin', name: 'PROXY' }] });
    p = addPolicy(p, { id: 'pol-s2', name: 'StreamB', type: 'select', members: [{ kind: 'builtin', name: 'PROXY' }] });
    p = addRoute(p, { id: 'r1', name: 'R1', matches: [{ kind: 'rule', type: 'DOMAIN', value: 'a.test' }], target: { kind: 'policy', policyId: 'pol-s1' }, enabled: true });
    p = addRoute(p, { id: 'r2', name: 'R2', matches: [{ kind: 'rule', type: 'DOMAIN', value: 'b.test' }], target: { kind: 'policy', policyId: 'pol-s2' }, enabled: true });
    const { call } = session(p);

    const listed = (await call('list_layers')).json();
    const stackTitle = listed.cards.find((c: { name: string }) => c.name.includes('StreamA'))?.name;
    expect(stackTitle).toBe('StreamA、StreamB');

    // Using the exact title returned by list_layers works
    const created = await call('create_layer', { name: 'Media', cards: [stackTitle] });
    expect(created.isError).toBe(false);
    expect(created.json().layer.cards).toEqual(['StreamA、StreamB']);

    // Partial match hitting both StreamA and StreamB on the SAME stacked card resolves cleanly
    const created2 = await call('create_layer', { name: 'Media2', cards: ['Stream'] });
    expect(created2.isError).toBe(false);
    expect(created2.json().layer.cards).toEqual(['StreamA、StreamB']);

    // Case-insensitive duplicate layer names are kept apart
    expect((await call('create_layer', { name: 'media' })).json().layer.name).toBe('media 2');
  });
});

describe('MCP update_policy_group', () => {
  it('adds, puts first, removes, retypes and renames, one undo step each', async () => {
    const { state, call } = session(makeProject());
    expect((await call('create_policy_group', { name: 'AI', type: 'select', members: ['PROXY', '香港'] })).isError).toBe(false);

    const added = await call('update_policy_group', { group: 'AI', add: ['DIRECT', 'JP 01'], position: 'first' });
    expect(added.isError).toBe(false);
    expect(added.json().members).toEqual(['DIRECT', 'JP 01', 'PROXY', '香港']);

    const first = await call('update_policy_group', { group: 'AI', first: '香港', remove: ['DIRECT'] });
    expect(first.json().members).toEqual(['香港', 'JP 01', 'PROXY']);

    const renamed = await call('update_policy_group', { group: 'AI', name: 'AI 服务组', type: 'fallback' });
    expect(renamed.json()).toMatchObject({ name: 'AI 服务组', type: 'fallback' });
    expect(state.project.policies.find((p) => p.name === 'AI 服务组')?.members).toHaveLength(3);
  });

  it('refuses what would break the config', async () => {
    const { state, call } = session(makeProject());
    await call('create_policy_group', { name: 'Outer', type: 'select', members: ['香港'] });
    const before = state.project;
    expect((await call('update_policy_group', { group: '香港', add: ['Outer'] })).isError).toBe(true); // cycle
    expect((await call('update_policy_group', { group: 'Outer', add: ['Outer'] })).isError).toBe(true); // itself
    expect((await call('update_policy_group', { group: 'Outer', remove: ['香港'] })).isError).toBe(true); // empty
    expect((await call('update_policy_group', { group: 'Outer', remove: ['PROXY'] })).isError).toBe(true); // not in it
    expect((await call('update_policy_group', { group: 'Outer', name: '香港' })).isError).toBe(true); // name taken
    expect((await call('update_policy_group', { group: 'Outer' })).isError).toBe(true); // nothing to do
    expect((await call('update_policy_group', { group: 'DIRECT', add: ['PROXY'] })).isError).toBe(true); // not a group
    expect(state.project).toBe(before);
  });
});

describe('MCP update_policy_group: what makes the config worse', () => {
  it('refuses a name that is a node or subscription name', async () => {
    const { call } = session(makeProject());
    await call('create_policy_group', { name: 'G', type: 'select', members: ['DIRECT'] });
    expect((await call('update_policy_group', { group: 'G', name: 'JP 01' })).isError).toBe(true);
    expect((await call('update_policy_group', { group: 'G', name: 'Airport' })).isError).toBe(true);
  });

  it('refuses swapping one existing cycle for a new one', async () => {
    const p = makeProject();
    const mk = (id: string, members: Project['policies'][number]['members']) =>
      ({ id, name: id, type: 'select' as const, members, healthCheck: p.policies[0].healthCheck });
    const cyclic: Project = {
      ...p,
      policies: [
        ...p.policies,
        mk('A', [{ kind: 'policy', policyId: 'B' }]),
        mk('B', [{ kind: 'policy', policyId: 'A' }]),
        mk('C', [{ kind: 'policy', policyId: 'A' }]),
      ],
    };
    const { call } = session(cyclic);
    expect((await call('update_policy_group', { group: 'A', remove: ['B'], add: ['C'] })).isError).toBe(true);
  });
});

describe('MCP II.1: update_policy_group keyword filters & clearFilters', () => {
  it('updates include/exclude in place, replaces filters via subscriptions, adds filters, and clears filters', async () => {
    const { state, call } = session(makeProject());
    // Add a non-filter member alongside the existing HK filter
    expect((await call('update_policy_group', { group: '香港', add: ['DIRECT'] })).isError).toBe(false);

    // Edit include without repeating subscriptions -> inherits sub-a and keeps DIRECT in order
    const edited = await call('update_policy_group', { group: '香港', include: 'JP', exclude: '02' });
    expect(edited.isError).toBe(false);
    expect(edited.json().matchedNodes).toBe(1);
    const hkPol = state.project.policies.find((p) => p.id === 'pol-hk')!;
    expect(hkPol.members).toEqual([
      { kind: 'filter', filter: { subscriptionIds: ['sub-a'], keywordGroups: [['JP']], excludeKeywords: ['02'] } },
      { kind: 'builtin', name: 'DIRECT' },
    ]);

    // Clear exclude via empty string while keeping include
    const clearedEx = await call('update_policy_group', { group: '香港', exclude: '' });
    expect(clearedEx.isError).toBe(false);
    expect(clearedEx.json().matchedNodes).toBe(2);

    // Replace filter with subscriptions (resets previous include/exclude cleanly)
    const replaced = await call('update_policy_group', { group: '香港', subscriptions: ['Airport'], include: 'HK' });
    expect(replaced.isError).toBe(false);
    expect(replaced.json().matchedNodes).toBe(1);
    expect(state.project.policies.find((p) => p.id === 'pol-hk')!.members[1]).toEqual({ kind: 'builtin', name: 'DIRECT' });

    // clearFilters removes filter while keeping DIRECT
    const cleared = await call('update_policy_group', { group: '香港', clearFilters: true });
    expect(cleared.isError).toBe(false);
    expect(cleared.json().matchedNodes).toBeUndefined();
    expect(state.project.policies.find((p) => p.id === 'pol-hk')!.members).toEqual([{ kind: 'builtin', name: 'DIRECT' }]);

    // Adding filter to a group without existing filter requires subscriptions
    expect((await call('update_policy_group', { group: '香港', include: 'JP' })).isError).toBe(true);
    const reAdded = await call('update_policy_group', {
      group: '香港',
      subscriptions: ['Airport'],
      include: 'JP|HK',
      position: 'first',
    });
    expect(reAdded.isError).toBe(false);
    expect(reAdded.json().matchedNodes).toBe(3);
    expect(state.project.policies.find((p) => p.id === 'pol-hk')!.members[0].kind).toBe('filter');

    // clearFilters + add in one step works even when filter was the only member
    await call('create_policy_group', { name: 'OnlyFilter', type: 'url-test', subscriptions: ['Airport'], include: 'JP' });
    expect((await call('update_policy_group', { group: 'OnlyFilter', clearFilters: true })).isError).toBe(true); // would be empty
    expect((await call('update_policy_group', { group: 'OnlyFilter', clearFilters: true, include: 'HK' })).isError).toBe(true); // conflict
    const swapped = await call('update_policy_group', { group: 'OnlyFilter', clearFilters: true, add: ['JP 01'] });
    expect(swapped.isError).toBe(false);
    expect(state.project.policies.find((p) => p.name === 'OnlyFilter')!.members).toEqual([
      { kind: 'node', node: { kind: 'sub', subscriptionId: 'sub-a', nodeName: 'JP 01' } },
    ]);
  });

  it('enforces BUILTIN_POLICY_SET, raw-rule refs on rename, and filter-induced chain cycle guard', async () => {
    let p = makeProject();
    p = addSubscription(p, {
      id: 'sub-vps',
      name: 'VPS',
      kind: 'landing',
      urlSecretRef: 'sec-vps',
      cache: { fetchedAt: '2026-01-01T00:00:00Z', nodes: [{ name: 'HiNet 01', type: 'hy2' }] },
    });
    p = addChain(p, {
      id: 'ch-1',
      name: 'HiNet 出口',
      landing: { kind: 'sub', subscriptionId: 'sub-vps', nodeName: 'HiNet 01' },
      via: { kind: 'policy', policyId: 'pol-hk' },
    });
    p = addRoute(p, {
      id: 'r-raw',
      name: 'RawRoute',
      matches: [{ kind: 'raw', target: 'shadowrocket', line: 'DOMAIN,special.test,香港' }],
      target: { kind: 'builtin', name: 'DIRECT' },
      enabled: true,
    });
    const { state, call } = session(p);
    const before = state.project;

    // Builtin collision (REJECT-DROP)
    expect((await call('update_policy_group', { group: '香港', name: 'REJECT-DROP' })).isError).toBe(true);
    // Raw rule references 「香港」 -> refuse rename (Codex Playbook #4)
    const rawRename = await call('update_policy_group', { group: '香港', name: '香港新名' });
    expect(rawRename.isError).toBe(true);
    expect(rawRename.text).toContain('原样保留的规则');
    // Updating filter to match ch-1's landing node creates CHAIN_CYCLE -> refuse!
    const cycleRes = await call('update_policy_group', {
      group: '香港',
      subscriptions: ['VPS'],
      include: 'HiNet',
    });
    expect(cycleRes.isError).toBe(true);
    expect(cycleRes.text).toContain('循环引用');
    expect(state.project).toBe(before);
  });
});

describe('MCP II.2: delete_policy_group and create/update/delete_chain', () => {
  it('lists delete_policy_group and delete_chain with destructiveHint=true', async () => {
    const { s } = session(makeProject());
    const list = (await handleMcpMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, s)) as {
      result: { tools: { name: string; annotations?: { destructiveHint?: boolean } }[] };
    };
    const byName = new Map(list.result.tools.map((t) => [t.name, t]));
    expect(byName.get('delete_policy_group')?.annotations?.destructiveHint).toBe(true);
    expect(byName.get('delete_chain')?.annotations?.destructiveHint).toBe(true);
    expect(byName.get('create_chain')?.annotations?.destructiveHint).toBe(false);
    expect(byName.get('update_chain')?.annotations?.destructiveHint).toBe(false);
  });

  it('deletes unused policy group, refuses referenced group listing all refs, and safely reassigns', async () => {
    let p = makeProject();
    p = addSubscription(p, {
      id: 'sub-vps',
      name: 'VPS',
      kind: 'landing',
      urlSecretRef: 'sec-vps',
      cache: { fetchedAt: '2026-01-01T00:00:00Z', nodes: [{ name: 'VPS-1', type: 'hy2' }] },
    });
    p = addPolicy(p, { id: 'pol-unused', name: 'Unused', type: 'select', members: [{ kind: 'builtin', name: 'DIRECT' }] });
    p = addPolicy(p, {
      id: 'pol-parent',
      name: 'Parent',
      type: 'select',
      members: [{ kind: 'policy', policyId: 'pol-hk' }, { kind: 'builtin', name: 'DIRECT' }],
    });
    p = addChain(p, {
      id: 'ch-vps',
      name: 'VPS 出口',
      landing: { kind: 'sub', subscriptionId: 'sub-vps', nodeName: 'VPS-1' },
      via: { kind: 'policy', policyId: 'pol-hk' },
    });
    p = addRoute(p, {
      id: 'r-hk',
      name: 'HKRoute',
      matches: [{ kind: 'rule', type: 'DOMAIN', value: 'hk.test' }],
      target: { kind: 'policy', policyId: 'pol-hk' },
      enabled: true,
    });
    p = setFinalExit(p, { kind: 'policy', policyId: 'pol-hk' });

    const { state, call } = session(p);

    // Unused deletes cleanly in 1 step
    expect((await call('delete_policy_group', { group: 'Unused' })).isError).toBe(false);
    expect(state.project.policies.some((x) => x.id === 'pol-unused')).toBe(false);

    // Referenced without reassignTo refuses with every ref named
    const refused = await call('delete_policy_group', { group: '香港' });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('HKRoute');
    expect(refused.text).toContain('FINAL');
    expect(refused.text).toContain('VPS 出口');
    expect(refused.text).toContain('Parent');

    // Refuses reassignTo = self, REJECT (chain uses it as via), or cycle (reassigning front to the chain itself!)
    expect((await call('delete_policy_group', { group: '香港', reassignTo: '香港' })).isError).toBe(true);
    expect((await call('delete_policy_group', { group: '香港', reassignTo: 'REJECT' })).isError).toBe(true);
    expect((await call('delete_policy_group', { group: '香港', reassignTo: 'VPS 出口' })).isError).toBe(true);

    // Reassign to DIRECT works atomically in 1 step, deduplicating Parent's [DIRECT, DIRECT] -> [DIRECT]
    const commitsBefore = state.commits.length;
    const deleted = await call('delete_policy_group', { group: '香港', reassignTo: 'DIRECT' });
    expect(deleted.isError).toBe(false);
    expect(deleted.json().reassigned).toEqual({ routes: 1, final: true, chains: 1, policyGroups: 1 });
    expect(state.commits.length).toBe(commitsBefore + 1);
    expect(state.project.policies.some((x) => x.id === 'pol-hk')).toBe(false);
    expect(state.project.routes.find((r) => r.id === 'r-hk')!.target).toEqual({ kind: 'builtin', name: 'DIRECT' });
    expect(state.project.final).toEqual({ kind: 'builtin', name: 'DIRECT' });
    expect(state.project.chains.find((c) => c.id === 'ch-vps')!.via).toEqual({ kind: 'builtin', name: 'DIRECT' });
    expect(state.project.policies.find((x) => x.id === 'pol-parent')!.members).toEqual([{ kind: 'builtin', name: 'DIRECT' }]);
  });

  it('refuses delete_policy_group when raw rules embed its name, without false-matching keyword values or inline comments', async () => {
    let p = makeProject();
    p = addPolicy(p, { id: 'pol-kw', name: 'google', type: 'select', members: [{ kind: 'builtin', name: 'PROXY' }] });
    p = addPolicy(p, { id: 'pol-ai', name: 'AI', type: 'select', members: [{ kind: 'builtin', name: 'PROXY' }] });
    p = addRoute(p, {
      id: 'r-raw-val',
      name: 'RawKeywordVal',
      matches: [
        { kind: 'raw', target: 'shadowrocket', line: 'DOMAIN-KEYWORD,google,PROXY' },
        { kind: 'raw', target: 'shadowrocket', line: 'DOMAIN-SUFFIX,example.com,DIRECT # fallback, AI' },
      ],
      target: { kind: 'builtin', name: 'PROXY' },
      enabled: true,
    });
    p = addRoute(p, {
      id: 'r-raw-target',
      name: 'RawTarget',
      matches: [{ kind: 'raw', target: 'shadowrocket', line: 'AND,((DOMAIN,a.com),(DEST-PORT,443)),香港' }],
      target: { kind: 'builtin', name: 'DIRECT' },
      enabled: true,
    });
    const { call } = session(p);
    // `DOMAIN-KEYWORD,google,PROXY` mentions `google` as match value, NOT policy target -> deletion succeeds!
    expect((await call('delete_policy_group', { group: 'google' })).isError).toBe(false);
    // Inline `# fallback, AI` comment containing a comma must NOT falsely block renaming or deleting `AI`!
    expect((await call('update_policy_group', { group: 'AI', name: 'AI-Renamed' })).isError).toBe(false);
    expect((await call('delete_policy_group', { group: 'AI-Renamed' })).isError).toBe(false);
    // `AND,(...),香港` embeds `香港` as policy target -> refuses both with and without reassignTo!
    expect((await call('delete_policy_group', { group: '香港' })).isError).toBe(true);
    const withReassign = await call('delete_policy_group', { group: '香港', reassignTo: 'DIRECT' });
    expect(withReassign.isError).toBe(true);
    expect(withReassign.text).toContain('RawTarget');
  });

  it('creates, updates, and deletes chains with unambiguous node resolution, cross-namespace & cycle checks', async () => {
    let p = makeProject();
    p = addSubscription(p, {
      id: 'sub-vps1',
      name: 'HiNet-A',
      kind: 'landing',
      urlSecretRef: 'sec-v1',
      cache: {
        fetchedAt: '2026-01-01T00:00:00Z',
        nodes: [
          { name: 'TW 01', type: 'hy2' },
          { name: 'SharedNode', type: 'hy2' },
        ],
      },
    });
    p = addSubscription(p, {
      id: 'sub-vps2',
      name: 'HiNet-B',
      kind: 'landing',
      urlSecretRef: 'sec-v2',
      cache: {
        fetchedAt: '2026-01-01T00:00:00Z',
        nodes: [{ name: 'SharedNode', type: 'hy2' }],
      },
    });
    p = addManualNode(p, {
      id: 'mn-1',
      name: 'TW 01',
      uriSecretRef: 'sec-mn-1',
      meta: { name: 'TW 01', type: 'ss', server: '1.1.1.1', port: 443 },
    });
    p = addPolicy(p, { id: 'pol-jp', name: '日本', type: 'select', members: [{ kind: 'builtin', name: 'DIRECT' }] });

    const { state, call } = session(p);

    // Ambiguous node across two subs -> refused!
    const ambSub = await call('create_chain', { landing: 'SharedNode', via: '香港' });
    expect(ambSub.isError).toBe(true);
    expect(ambSub.text).toContain('HiNet-A / SharedNode');
    expect(ambSub.text).toContain('HiNet-B / SharedNode');

    // Ambiguous node between subscription and manual node -> refused!
    const ambMan = await call('create_chain', { landing: 'TW 01', via: '香港' });
    expect(ambMan.isError).toBe(true);
    expect(ambMan.text).toContain('HiNet-A / TW 01');
    expect(ambMan.text).toContain('手动 / TW 01');

    // Cross-namespace name collisions refused (builtin, policy, subscription, node)
    expect((await call('create_chain', { name: 'DIRECT', landing: 'HiNet-A / TW 01', via: '香港' })).isError).toBe(true);
    expect((await call('create_chain', { name: '香港', landing: 'HiNet-A / TW 01', via: '香港' })).isError).toBe(true);
    expect((await call('create_chain', { name: 'Airport', landing: 'HiNet-A / TW 01', via: '香港' })).isError).toBe(true);
    expect((await call('create_chain', { name: 'JP 01', landing: 'HiNet-A / TW 01', via: '香港' })).isError).toBe(true);

    // Cycle refused (landing node == via node, or via policy matching landing node)
    expect((await call('create_chain', { landing: 'HiNet-A / TW 01', via: 'HiNet-A / TW 01' })).isError).toBe(true);
    expect((await call('create_chain', { landing: 'HK 01', via: '香港' })).isError).toBe(true);

    // Auto-suggested name works with qualified node name
    const created1 = await call('create_chain', { landing: 'HiNet-A / TW 01', via: '香港' });
    expect(created1.isError).toBe(false);
    expect(created1.json().name).toBe('TW 01 出口');
    expect(created1.json().via).toBe('香港');

    // Second chain on manual node auto-dedupes name
    const created2 = await call('create_chain', { landing: '手动 / TW 01', via: 'DIRECT' });
    expect(created2.isError).toBe(false);
    expect(created2.json().name).toBe('TW 01 出口 2');

    // update_chain: change front via, rename, refuse cycle (ch2 -> ch1 while ch1 -> ch2)
    expect((await call('update_chain', { chain: 'TW 01 出口', via: '日本', name: '台湾出口' })).isError).toBe(false);
    expect(state.project.chains.find((c) => c.id === created1.json().id)?.via).toEqual({ kind: 'policy', policyId: 'pol-jp' });
    expect((await call('update_chain', { chain: 'TW 01 出口 2', via: '台湾出口' })).isError).toBe(false);
    expect((await call('update_chain', { chain: '台湾出口', via: 'TW 01 出口 2' })).isError).toBe(true); // cycle!

    // delete_chain refuses while referenced by chain2, policy, and route
    await call('update_policy_group', { group: '香港', add: ['台湾出口'] });
    await call('add_route', { matches: ['tw.test'], exit: '台湾出口', name: 'TWRoute' });
    const delRefused = await call('delete_chain', { chain: '台湾出口' });
    expect(delRefused.isError).toBe(true);
    expect(delRefused.text).toContain('TWRoute');
    expect(delRefused.text).toContain('TW 01 出口 2');
    expect(delRefused.text).toContain('香港');

    // delete_chain with reassignTo='日本' succeeds in 1 step
    const delOk = await call('delete_chain', { chain: '台湾出口', reassignTo: '日本' });
    expect(delOk.isError).toBe(false);
    expect(delOk.json().reassigned).toEqual({ routes: 1, final: false, chains: 1, policyGroups: 1 });
    expect(state.project.chains.some((c) => c.id === created1.json().id)).toBe(false);
    expect(state.project.chains.find((c) => c.id === created2.json().id)?.via).toEqual({ kind: 'policy', policyId: 'pol-jp' });
  });
});

describe('MCP II.3: get_overview count parity, refresh_rulesets, and downloadMissing', () => {
  it('matches get_overview error/warning/problem counts exactly with check_conflicts and warns about uncached rulesets', async () => {
    let p = makeProject();
    // Add an info-only target rule (must NOT inflate problems) + an error (empty policy) + a warning (unused policy)
    p = addRoute(p, {
      id: 'r-mh-only',
      name: 'MihomoOnly',
      matches: [{ kind: 'rule', type: 'GEOSITE', value: 'cn' }],
      target: { kind: 'builtin', name: 'DIRECT' },
      enabled: true,
    });
    p = addPolicy(p, { id: 'pol-empty', name: 'EmptyGroup', type: 'select', members: [] });
    // Note: pol-hk is also unused -> warning; EmptyGroup has POLICY_EMPTY (error) + UNUSED_POLICY (warning)
    const { call } = session(p, {}); // rs-big NOT cached

    const ov = (await call('get_overview')).json();
    const cc = (await call('check_conflicts')).json();

    expect(ov.errors).toBe(cc.errors);
    expect(ov.warnings).toBe(cc.warnings);
    expect(ov.problems).toBe(ov.errors + ov.warnings);
    expect(ov.problems).toBe(cc.problems.length);
    expect(ov.errors).toBeGreaterThanOrEqual(1);
    expect(ov.warnings).toBeGreaterThanOrEqual(1);
    expect(ov.notDownloadedRuleSets).toBe(1);
    expect(ov.note).toContain('refresh_rulesets');
    expect(ov.note).toContain('downloadMissing');
  });

  it('refresh_rulesets fetches missing rule sets, honors force & ruleSets filter, and redacts query strings on errors', async () => {
    const p = makeProject();
    p.settings.ruleSets.push(
      { id: 'rs-ok', name: 'CachedOne', shadowrocketUrl: 'https://example.com/cached.list' },
      { id: 'rs-bad', name: 'BrokenOne', shadowrocketUrl: 'https://example.com/broken.list?token=SECRET123' },
    );
    const fetchedCalls: { ids: string[]; force?: boolean }[] = [];
    const liveCache: TextCache = {
      'https://example.com/cached.list': { text: 'DOMAIN-SUFFIX,cached.test\n' },
    };
    const s: McpSession = {
      version: 'test',
      context: () => ({ project: p, target: 'shadowrocket', cache: liveCache }),
      host: {
        ensureRuleSets: async (entries, opts) => {
          fetchedCalls.push({ ids: entries.map((e) => e.id), force: opts?.force });
          const out: TextCache = {};
          for (const e of entries) {
            if (e.id === 'rs-big') {
              out[e.shadowrocketUrl!] = { text: 'DOMAIN-SUFFIX,example.com\n' };
            } else if (e.id === 'rs-ok') {
              out[e.shadowrocketUrl!] = { text: 'DOMAIN-SUFFIX,cached-v2.test\n' };
            } else if (e.id === 'rs-bad') {
              out[e.shadowrocketUrl!] = {
                error: 'HTTP 500 fetching https://example.com/broken.list?token=SECRET123 (?api_key=LEAK)',
              };
            }
          }
          Object.assign(liveCache, out);
          return out;
        },
        addSubscription: async () => 'ok',
        refreshSubscription: async () => 'ok',
      },
      commit: () => true,
    };
    const run = async (name: string, args: Record<string, unknown> = {}) => {
      const res = (await handleMcpMessage(
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
        s,
      )) as { result: { content: { text: string }[]; isError?: boolean } };
      return { isError: !!res.result.isError, text: res.result.content[0].text, json: () => JSON.parse(res.result.content[0].text) };
    };

    const res1 = await run('refresh_rulesets');
    expect(res1.isError).toBe(false);
    expect(res1.json()).toEqual({
      layer: { id: null, name: '全部', mode: 'all' },
      refreshed: 1,
      failed: [{ name: 'BrokenOne', error: expect.any(String) }],
      alreadyCached: 1,
      total: 3,
    });
    expect(res1.text).not.toContain('SECRET123');
    expect(res1.text).not.toContain('LEAK');
    expect(fetchedCalls[0]).toEqual({ ids: ['rs-big', 'rs-bad'], force: false });

    // force: true re-downloads even CachedOne when explicitly requested
    const res2 = await run('refresh_rulesets', { ruleSets: ['CachedOne'], force: true });
    expect(res2.isError).toBe(false);
    expect(res2.json()).toEqual({ layer: res1.json().layer, refreshed: 1, failed: [], alreadyCached: 0, total: 1 });
    expect(fetchedCalls[1]).toEqual({ ids: ['rs-ok'], force: true });
  });

  it('check_conflicts and explain support downloadMissing=true to fetch uncached rulesets on demand', async () => {
    let p = makeProject();
    // Add a route below Big that is shadowed by Big's rule set (`DOMAIN-SUFFIX,example.com`)
    p = addRoute(p, {
      id: 'r-shadowed',
      name: 'ShadowedExample',
      matches: [{ kind: 'rule', type: 'DOMAIN', value: 'sub.example.com' }],
      target: { kind: 'builtin', name: 'DIRECT' },
      enabled: true,
    });
    let fetches = 0;
    const s: McpSession = {
      version: 'test',
      context: () => ({ project: p, target: 'shadowrocket', cache: {} }),
      host: {
        ensureRuleSets: async () => {
          fetches += 1;
          return { 'https://example.com/big.list': { text: 'DOMAIN-SUFFIX,example.com\n' } };
        },
        addSubscription: async () => 'ok',
        refreshSubscription: async () => 'ok',
      },
      commit: () => true,
    };
    const run = async (name: string, args: Record<string, unknown> = {}) => {
      const res = (await handleMcpMessage(
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
        s,
      )) as { result: { content: { text: string }[]; isError?: boolean } };
      return JSON.parse(res.result.content[0].text);
    };

    // Without downloadMissing: Big is uncached, so sub.example.com isn't seen inside Big
    const ccOffline = await run('check_conflicts');
    expect(ccOffline.notDownloaded).toEqual(['Big']);
    const expOffline = await run('explain', { query: 'api.example.com' });
    expect(expOffline.route).toBe('FINAL');

    // With downloadMissing: true -> fetches Big, detects shadowed route and explains api.example.com hitting Big!
    const ccOnline = await run('check_conflicts', { downloadMissing: true });
    expect(ccOnline.notDownloaded).toBeUndefined();
    expect(ccOnline.problems.some((x: { code: string }) => x.code === 'RULE_SHADOWED' || x.code === 'ROUTE_UNREACHABLE')).toBe(true);

    const expOnline = await run('explain', { query: 'api.example.com', downloadMissing: true });
    expect(expOnline.route).toBe('Big');
    expect(expOnline.ruleSet).toBe('Big');
    expect(fetches).toBe(2);
  });
});

describe('MCP Part 1 upgrades (compact exits, listChanged, conflict details, info/region, sub health, selection)', () => {
  it('1. list_exits merges identical ordered groups, collapses subscription node batches, and expands a single group via `group`', async () => {
    let p = createEmptyProject('CompactExits');
    const subNodes = Array.from({ length: 8 }, (_, idx) => ({
      name: `HK ${String(idx + 1).padStart(2, '0')}`,
      type: 'trojan',
      region: 'HK',
    }));
    p = addSubscription(p, {
      id: 'sub-main',
      name: 'sub.airport.example',
      kind: 'airport',
      urlSecretRef: 'sec-main',
      cache: {
        fetchedAt: '2026-06-01T00:00:00Z',
        nodes: [...subNodes, { name: '剩余流量 1988G', type: 'ss' }],
      },
    });
    const allNodeMembers = subNodes.map((n) => ({
      kind: 'node' as const,
      node: { kind: 'sub' as const, subscriptionId: 'sub-main', nodeName: n.name },
    }));
    const sevenNodeMembers = allNodeMembers.slice(0, 7);

    // 3 groups with identical type + ordered members -> merged into 1 entry
    p = addPolicy(p, {
      id: 'pol-apple',
      name: 'Apple',
      type: 'select',
      members: [{ kind: 'builtin', name: 'DIRECT' }, { kind: 'builtin', name: 'PROXY' }, ...allNodeMembers],
    });
    p = addPolicy(p, {
      id: 'pol-ms',
      name: 'Microsoft',
      type: 'select',
      members: [{ kind: 'builtin', name: 'DIRECT' }, { kind: 'builtin', name: 'PROXY' }, ...allNodeMembers],
    });
    p = addPolicy(p, {
      id: 'pol-paypal',
      name: 'PayPal',
      type: 'select',
      members: [{ kind: 'builtin', name: 'DIRECT' }, { kind: 'builtin', name: 'PROXY' }, ...allNodeMembers],
    });
    // Same members in DIFFERENT order -> must NOT merge with Apple/Microsoft/PayPal!
    p = addPolicy(p, {
      id: 'pol-steam',
      name: 'Steam',
      type: 'select',
      members: [{ kind: 'builtin', name: 'PROXY' }, { kind: 'builtin', name: 'DIRECT' }, ...allNodeMembers],
    });
    // Partial batch of 7 nodes (> 5) -> truncated with count
    p = addPolicy(p, {
      id: 'pol-partial',
      name: 'Partial7',
      type: 'fallback',
      members: sevenNodeMembers,
    });

    const { call } = session(p);
    const exits = (await call('list_exits')).json();

    expect(exits.policyGroups).toHaveLength(3);
    const merged = exits.policyGroups[0];
    expect(merged.summary).toBe('Apple、Microsoft 等 3 个组：成员相同');
    expect(merged.groups).toEqual(['Apple', 'Microsoft', 'PayPal']);
    expect(merged.members).toEqual(['DIRECT', 'PROXY', 'sub.airport.example 全部 8 个']);
    expect(merged.memberCount).toBe(10);

    const steam = exits.policyGroups[1];
    expect(steam.name).toBe('Steam');
    expect(steam.members).toEqual(['PROXY', 'DIRECT', 'sub.airport.example 全部 8 个']);

    const partial = exits.policyGroups[2];
    expect(partial.name).toBe('Partial7');
    expect(partial.members).toEqual([
      'sub.airport.example 中 7 个：HK 01、HK 02、HK 03、HK 04、HK 05 等（共 7 个）',
    ]);

    // `group` param returns complete untruncated members for one group
    const single = (await call('list_exits', { group: 'Partial7' })).json();
    expect(single.policyGroup.name).toBe('Partial7');
    expect(single.policyGroup.members).toHaveLength(7);
    expect(single.policyGroup.members[6]).toBe('HK 07');
  });

  it('2. advertises tools.listChanged=true, exposes TOOLS_VERSION/notification, and aligns error params with inputSchema', async () => {
    const { TOOLS_VERSION, buildToolsListChangedNotification } = await import('../mcp/protocol');
    const { s, call } = session(makeProject());

    const init = (await handleMcpMessage(
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } },
      s,
    )) as { result: { capabilities: { tools: { listChanged: boolean } } } };
    expect(init.result.capabilities.tools.listChanged).toBe(true);
    expect(TOOLS_VERSION).toMatch(/^[0-9a-f]{16}$/);
    expect(buildToolsListChangedNotification()).toEqual({
      jsonrpc: '2.0',
      method: 'notifications/tools/list_changed',
    });

    const list = (await handleMcpMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, s)) as {
      result: { tools: { name: string; inputSchema: { properties?: Record<string, unknown> } }[] };
    };
    const updTool = list.result.tools.find((t) => t.name === 'update_policy_group')!;
    const schemaKeys = new Set(Object.keys(updTool.inputSchema.properties ?? {}));

    const noopErr = await call('update_policy_group', { group: '香港' });
    expect(noopErr.isError).toBe(true);
    const mentioned = noopErr.text.match(/[a-zA-Z][a-zA-Z0-9]*/g) ?? [];
    expect(mentioned.length).toBeGreaterThan(0);
    for (const token of mentioned) {
      expect(schemaKeys.has(token)).toBe(true);
    }
  });

  it('3. check_conflicts gives 5 RULE_SHADOWED samples (full on route), supports set_shadow_accepted mark/undo, and merges RULESET_UNSUPPORTED_LINES', async () => {
    let p = createEmptyProject('ConflictDetails');
    p.settings.ruleSets = [
      { id: 'rs-gem', name: 'Gemini', shadowrocketUrl: 'https://example.com/gemini.list' },
      { id: 'rs-ai', name: 'AI', shadowrocketUrl: 'https://example.com/ai.list' },
      { id: 'rs-extra', name: 'Extra', shadowrocketUrl: 'https://example.com/extra.list' },
    ];
    p = addRoute(p, {
      id: 'r-gem',
      name: 'Gemini',
      matches: [{ kind: 'ruleset', ruleSetId: 'rs-gem' }],
      target: { kind: 'builtin', name: 'DIRECT' },
      enabled: true,
    });
    p = addRoute(p, {
      id: 'r-ai',
      name: 'AI 服务',
      matches: [{ kind: 'ruleset', ruleSetId: 'rs-ai' }],
      target: { kind: 'builtin', name: 'PROXY' },
      enabled: true,
    });
    p = addRoute(p, {
      id: 'r-extra',
      name: 'ExtraRoute',
      matches: [{ kind: 'ruleset', ruleSetId: 'rs-extra' }],
      target: { kind: 'builtin', name: 'PROXY' },
      enabled: true,
    });

    // 55 overlapping domains (more than default 50 cap!) + 1 unique AI domain so AI isn't unreachable
    const overlapLines = Array.from({ length: 55 }, (_, i) => `DOMAIN,gem${i + 1}.ai.test`);
    const testCache: TextCache = {
      'https://example.com/gemini.list': {
        text: [...overlapLines, 'PROCESS-NAME,GeminiApp'].join('\n'),
      },
      'https://example.com/ai.list': {
        text: [...overlapLines, 'DOMAIN,claude.ai.test', 'PROCESS-NAME,ClaudeApp', 'PROCESS-NAME,ChatGPT'].join('\n'),
      },
      'https://example.com/extra.list': {
        text: ['DOMAIN,extra.test', 'PROCESS-NAME,ExtraApp'].join('\n'),
      },
    };

    const { state, call } = session(p, testCache);

    // Summary check_conflicts: 5 samples + totalShadowed=55 + moreCount=50; 3 rulesets' unsupported lines merged into 1!
    const cc = (await call('check_conflicts')).json();
    const shadowed = cc.problems.find((x: { code: string }) => x.code === 'RULE_SHADOWED');
    expect(shadowed).toBeDefined();
    expect(shadowed.route).toBe('AI 服务');
    expect(shadowed.byRoute).toBe('Gemini');
    expect(shadowed.totalShadowed).toBe(55);
    expect(shadowed.samples).toHaveLength(5);
    expect(shadowed.moreCount).toBe(50);
    expect(shadowed.samples[0]).toEqual({
      rule: 'DOMAIN,gem1.ai.test',
      ruleSet: 'AI',
      shadowedBy: 'DOMAIN,gem1.ai.test',
      shadowedByRuleSet: 'Gemini',
    });

    const unsupported = cc.problems.filter((x: { code: string }) => x.code === 'RULESET_UNSUPPORTED_LINES');
    expect(unsupported).toHaveLength(1);
    expect(unsupported[0].message).toContain('3 个规则集共 4 条 PROCESS-NAME 规则在小火箭里会被忽略');
    expect(unsupported[0].totalLines).toBe(4);
    expect(unsupported[0].ruleSets).toHaveLength(3);

    // Route-scoped check_conflicts: returns ALL 55 shadowed entries with zero truncation
    const ccAi = (await call('check_conflicts', { route: 'AI 服务' })).json();
    const shadowedAi = ccAi.problems.find((x: { code: string }) => x.code === 'RULE_SHADOWED');
    expect(shadowedAi.totalShadowed).toBe(55);
    expect(shadowedAi.samples).toHaveLength(55);
    expect(shadowedAi.moreCount).toBeUndefined();

    // Mark shadow as intentional (有意为之) -> persisted in route.acceptedShadows & disappears from problems
    const mark = await call('set_shadow_accepted', { route: 'AI 服务', byRoute: 'Gemini' });
    expect(mark.isError).toBe(false);
    expect(mark.json()).toMatchObject({ route: 'AI 服务', byRoute: 'Gemini', accepted: true, totalShadowed: 55 });
    expect(state.project.routes.find((r) => r.id === 'r-ai')?.acceptedShadows).toHaveLength(1);

    const ccAfter = (await call('check_conflicts')).json();
    expect(ccAfter.problems.some((x: { code: string }) => x.code === 'RULE_SHADOWED')).toBe(false);
    expect(ccAfter.acceptedShadows).toEqual([{ route: 'AI 服务', byRoute: 'Gemini', totalShadowed: 55 }]);

    // Undo intentional shadow mark -> warning comes back
    const unmark = await call('set_shadow_accepted', { route: 'AI 服务', byRoute: 'Gemini', accepted: false });
    expect(unmark.isError).toBe(false);
    expect(state.project.routes.find((r) => r.id === 'r-ai')?.acceptedShadows).toBeUndefined();
    const ccRestored = (await call('check_conflicts')).json();
    expect(ccRestored.problems.some((x: { code: string }) => x.code === 'RULE_SHADOWED')).toBe(true);
  });

  it('4. list_nodes filters info nodes by default (never counting them in total) and recomputes flag-first regions live', async () => {
    let p = createEmptyProject('NodesInfoAndRegion');
    p = addSubscription(p, {
      id: 'sub-hinet',
      name: 'hinet-edge',
      kind: 'landing',
      urlSecretRef: 'sec-hinet',
      cache: {
        fetchedAt: '2026-06-01T00:00:00Z',
        nodes: [
          // Stale cached region 'HK', but flag emoji is 🇹🇼 -> must recompute to 'TW' live!
          { name: '🇹🇼 HiNet 香港中转', type: 'hy2', region: 'HK' },
          { name: '🇺🇸 AT&T 美西', type: 'hy2', region: 'US' },
          { name: '剩余流量 1988G', type: 'ss', region: 'OTHER' },
          { name: '到期 2027-01-10', type: 'ss', region: 'OTHER' },
        ],
      },
    });
    const { call } = session(p);

    const defaultRes = (await call('list_nodes')).json();
    expect(defaultRes.total).toBe(2);
    expect(defaultRes.hiddenInfoNodes).toBe(2);
    expect(defaultRes.nodes.map((n: { name: string }) => n.name)).toEqual([
      '🇹🇼 HiNet 香港中转',
      '🇺🇸 AT&T 美西',
    ]);
    expect(defaultRes.nodes[0].region).toBe('TW');

    // Querying by live region 'TW' finds it despite stale 'HK' cache!
    const twRes = (await call('list_nodes', { query: 'TW' })).json();
    expect(twRes.total).toBe(1);
    expect(twRes.nodes[0].name).toBe('🇹🇼 HiNet 香港中转');
    expect(twRes.nodes[0].region).toBe('TW');

    // includeInfo: true includes info entries tagged with info: true, without inflating total
    const withInfo = (await call('list_nodes', { includeInfo: true })).json();
    expect(withInfo.total).toBe(2);
    expect(withInfo.infoNodes).toBe(2);
    expect(withInfo.nodes).toHaveLength(4);
    expect(withInfo.nodes.filter((n: { info?: boolean }) => n.info)).toHaveLength(2);

    // list_subscriptions also excludes info nodes from `nodes`
    const subs = (await call('list_subscriptions')).json();
    expect(subs[0].nodes).toBe(2);
    expect(subs[0].infoNodes).toBe(2);
  });

  it('5 & 6. get_overview reports subscription kind/time/errors in problems and get_selection returns live UI state', async () => {
    let p = makeProject();
    p = addSubscription(p, {
      id: 'sub-vps',
      name: 'hinet-edge',
      kind: 'landing',
      urlSecretRef: 'sec-vps',
      cache: {
        fetchedAt: '2026-06-01T12:00:00Z',
        nodes: [{ name: '🇹🇼 HiNet 直连', type: 'hy2', region: 'TW' }],
      },
    });
    // Mark Airport subscription as failing with HTTP 403 containing a secret URL
    p.subscriptions[0].cache = {
      ...p.subscriptions[0].cache!,
      nodes: [...p.subscriptions[0].cache!.nodes, { name: '剩余流量 1988G', type: 'ss' }],
      error: '拉取失败：https://sub.airport.example/sub?token=TOPSECRET 返回 HTTP 403',
    };
    const boardId = 'board-work';
    p = createSandboxBoard(p, { id: boardId, name: 'AI 调试' });
    p = commitOnBoard(p, boardId, (draft) => ({ ...draft, policies: p.policies }));

    const s: McpSession = {
      version: 'test',
      context: () => ({
        project: p,
        target: 'shadowrocket',
        cache,
        activeLayer: boardId,
        selection: { kind: 'policy', id: 'pol-hk' },
      }),
      host: {
        ensureRuleSets: async () => ({}),
        addSubscription: async () => 'ok',
        refreshSubscription: async () => 'ok',
      },
      commit: () => true,
    };
    const run = async (name: string, args: Record<string, unknown> = {}) => {
      const res = (await handleMcpMessage(
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
        s,
      )) as { result: { content: { text: string }[]; isError?: boolean } };
      return { text: res.result.content[0].text, json: () => JSON.parse(res.result.content[0].text) };
    };

    const ovRes = await run('get_overview');
    const ov = ovRes.json();
    const cc = (await run('check_conflicts')).json();

    expect(ovRes.text).not.toContain('TOPSECRET');
    expect(ov.subscriptions).toEqual([
      {
        id: 'sub-a',
        name: 'Airport',
        kind: 'airport',
        kindLabel: '机场',
        nodes: 3, // info node excluded!
        fetchedAt: '2026-01-01T00:00:00Z',
        lastSuccessAt: '2026-01-01T00:00:00Z',
        error: expect.stringContaining('HTTP 403'),
      },
      {
        id: 'sub-vps',
        name: 'hinet-edge',
        kind: 'landing',
        kindLabel: '落地',
        nodes: 1,
        fetchedAt: '2026-06-01T12:00:00Z',
        lastSuccessAt: '2026-06-01T12:00:00Z',
      },
    ]);
    expect(ov.subscriptionErrors).toHaveLength(1);
    expect(cc.problems.some((x: { code: string }) => x.code === 'SUB_FETCH_ERROR')).toBe(true);
    expect(ov.errors).toBe(cc.errors);
    expect(ov.warnings).toBe(cc.warnings);
    expect(ov.problems).toBe(cc.problems.length);

    expect(ov.selection).toEqual({ kind: 'policy', kindLabel: '策略组', id: 'pol-hk', name: '香港' });
    expect(ov.activeLayer).toEqual({ id: boardId, name: 'AI 调试', mode: 'sandbox' });
    expect(ov.target).toBe('shadowrocket');

    const sel = (await run('get_selection')).json();
    expect(sel).toEqual({
      selection: { kind: 'policy', kindLabel: '策略组', id: 'pol-hk', name: '香港' },
      activeLayer: { id: boardId, name: 'AI 调试', mode: 'sandbox' },
      target: 'shadowrocket',
    });
  });
});

describe('MCP sandbox isolation', () => {
  function setup() {
    const main = addChain(makeProject(), {
      id: 'relay', name: 'Relay',
      landing: { kind: 'sub', subscriptionId: 'sub-a', nodeName: 'JP 01' },
      via: { kind: 'policy', policyId: 'pol-hk' },
    });
    const board = createSandboxBoard(main, { id: 'sb', name: '草稿 1' });
    const project = commitOnBoard(board, 'sb', (p) => {
      const next = addPolicy(p, {
        id: 'draft-policy', name: '草稿前置', type: 'fallback', members: [{ kind: 'builtin', name: 'DIRECT' }],
      });
      const chained = addChain(next, { ...main.chains[0], via: { kind: 'policy', policyId: 'draft-policy' } });
      return addRoute(chained, {
        id: 'draft-route', name: '草稿分流', enabled: true,
        matches: [{ kind: 'rule', type: 'DOMAIN-SUFFIX', value: 'draft.example' }],
        target: { kind: 'chain', chainId: 'relay' },
      });
    });
    const harness = session(project);
    let activeLayer: string | null = 'sb';
    harness.s.context = () => ({ project: harness.state.project, target: 'shadowrocket', cache, activeLayer });
    return { ...harness, main, switchToMain: () => { activeLayer = null; } };
  }

  it('resolves exits, routes, matches and diagnostics in the displayed draft, with explicit main reads', async () => {
    const { call, switchToMain } = setup();
    const layer = { id: 'sb', name: '草稿 1', mode: 'sandbox' };
    const exits = (await call('list_exits')).json();
    expect(exits.layer).toEqual(layer);
    const subscriptions = (await call('list_subscriptions')).json();
    expect(Array.isArray(subscriptions)).toBe(true);
    expect(subscriptions[0].layer).toEqual(layer);
    expect(exits.chains[0].via).toBe('草稿前置');
    expect(exits.policyGroups[0].name).toBe('草稿前置');
    expect((await call('list_routes')).json().routes[0].name).toBe('草稿分流');
    expect((await call('explain', { query: 'draft.example' })).json()).toMatchObject({ route: '草稿分流', layer });
    const overview = (await call('get_overview')).json();
    expect((await call('check_conflicts')).json()).toMatchObject({ layer, errors: overview.errors, warnings: overview.warnings });
    const original = (await call('list_exits', { layer: 'main' })).json();
    expect(original.chains[0].via).toBe('香港');
    expect(original.layer.mode).toBe('all');
    switchToMain();
    expect((await call('list_exits')).json()).toEqual(original);
    expect((await call('list_exits', { layer: '草稿 1' })).json()).toEqual(exits);
  });

  it('stores edits only in the draft and rejects invalid via, unknown layers and main writes', async () => {
    const { call, state, main, switchToMain } = setup();
    for (const args of [{ via: '' }, { via: null }, { via: 'DIRECT', layer: 'missing' }, { via: 'DIRECT', layer: 'main' }]) {
      expect((await call('update_chain', { chain: 'relay', ...args })).isError).toBe(true);
    }
    expect((await call('refresh_subscription', { subscription: 'Airport' })).isError).toBe(true);
    expect(state.commits).toHaveLength(0);
    expect((await call('update_chain', { chain: 'relay', via: 'DIRECT' })).json().layer.id).toBe('sb');
    expect((await call('update_policy_group', { group: '草稿前置', name: '新前置' })).isError).toBe(false);
    switchToMain();
    expect((await call('update_chain', { chain: 'relay', via: '新前置', layer: 'sb' })).isError).toBe(false);
    const projected = projectForBoard(state.project, 'sb');
    expect(projected.policies[0].name).toBe('新前置');
    expect(projected.chains[0].via).toEqual({ kind: 'policy', policyId: 'draft-policy' });
    expect(state.commits).toHaveLength(3);
    for (const key of ['policies', 'chains', 'routes', 'settings', 'final'] as const) {
      expect(state.project[key]).toBe(main[key]);
    }
  });

  it('discards a pending write if the active layer changed before commit', async () => {
    const { call, state, switchToMain } = setup();
    const pending = call('update_chain', { chain: 'relay', via: 'DIRECT' });
    switchToMain();
    expect((await pending).isError).toBe(true);
    expect(state.commits).toHaveLength(0);
  });
});

describe('sandbox parity with the canvas', () => {
  function draft() {
    const p = makeProject();
    p.final = { kind: 'builtin', name: 'PROXY' };
    for (const name of ['AI', 'Google', 'Video']) {
      p.policies.push({ ...p.policies[0], id: 'group-' + name, name, type: 'select', members: [{ kind: 'builtin', name: 'DIRECT' }] });
      p.routes.push({ id: 'route-' + name, name, enabled: true, matches: [],
        target: { kind: 'policy', policyId: 'group-' + name } });
    }
    const result = session(createSandboxBoard(p, { id: 'd', name: '草稿' }));
    const old = result.s.context;
    result.s.context = () => ({ ...old()!, activeLayer: 'd' });
    return result;
  }

  it('adds individual stacked policies by exact name and id and never commits a no-op', async () => {
    const { state, call } = draft();
    const add = (cards: string[]) => call('add_to_layer', { layer: 'd', cards });
    expect((await add(['AI、Google、Video'])).isError).toBe(true);
    expect((await add(['AI', 'unknown'])).isError).toBe(true);
    expect((await add(['AI', 'group-Google'])).json().added).toEqual(['AI', 'Google']);
    expect((await call('list_layers')).json().layers[0].cards).toEqual(['AI', 'Google']);
    expect((await add(['AI'])).json().note).toContain('已经在');
    expect(state.commits).toHaveLength(1);
    expect(projectForBoard(state.project, 'd').policies.map((p) => p.name)).toEqual(['AI', 'Google']);
  });

  it('keeps PROXY in a Final policy unless explicitly included in simulation', async () => {
    const { state, call } = draft();
    state.project = addPolicy(state.project, { id: 'last', name: 'Final', type: 'select',
      members: [{ kind: 'builtin', name: 'PROXY' }] });
    state.project.final = { kind: 'policy', policyId: 'last' };
    await call('add_to_layer', { layer: 'd', cards: ['香港'] });
    await call('set_proxy_takeover', { enabled: true, exit: '香港' });
    const args = { query: 'unmatched.example', afterApply: true };
    expect((await call('explain', args)).json().exit).toContain('PROXY');
    expect((await call('explain', { ...args, replaceProxyInPolicies: true })).json().exit).toContain('香港');
    expect(state.project.policies.find(p => p.id === 'last')?.members[0]).toEqual({ kind: 'builtin', name: 'PROXY' });
  });

  it('names draft overrides, reports members and simulates takeover without a commit', async () => {
    const { state, call } = draft();
    const made = (await call('create_policy_group', { name: '香港', type: 'select', members: ['DIRECT'] })).json();
    expect(made.members).toEqual(['DIRECT']);
    expect(made.layerWarnings).toBeUndefined();
    expect((await call('list_exits')).json().layerWarnings).toBeUndefined();
    for (const tool of ['get_overview', 'list_layers']) {
      const report = (await call(tool)).json();
      expect(report.layerWarnings[0]).toContain('覆盖');
      expect(report.layerWarnings[0]).toContain(made.id);
    }
    const set = (exit: string) => call('set_proxy_takeover', { enabled: true, exit });
    expect((await set('DIRECT')).isError).toBe(true);
    const result = (await set('香港')).json();
    expect(result.exit.policyId).toBe(made.id);
    expect(result.layer.proxyTakeover.affectsFinal).toBe(true);
    const simulated = (await call('explain', { query: 'unmatched.example', afterApply: true })).json();
    expect(simulated.exit).toContain('香港');
    expect(state.commits).toHaveLength(2);
    expect(state.project.final).toEqual({ kind: 'builtin', name: 'PROXY' });
    expect((await call('set_proxy_takeover', { enabled: false })).json().exit).toBeNull();
    expect((await call('explain', { query: 'unmatched.example', afterApply: true })).json().exit).toContain('PROXY');
  });
});

describe('public rule search', () => {
  it('finds a transposed filename and falls back to a matching rule in a public list without editing', async () => {
    const { call, state, s } = session(makeProject());
    s.host.fetchPublicText = async url => {
      if (url.includes('/git/trees/')) return JSON.stringify({ tree: url.includes('/ACL4SSR/') ? [
        { type: 'blob', path: 'Clash/Ruleset/Gemini.list' }, { type: 'blob', path: 'Clash/Ruleset/AI.list' },
      ] : [] });
      if (url.includes('/commits?')) return '[]';
      return url.endsWith('/AI.list') ? 'DOMAIN,example.org\nDOMAIN-KEYWORD,antigravity' : 'DOMAIN,gemini.google.com';
    };
    const search = async (query: string) => (await call('search_rulesets', { query, online: true })).json().online;
    expect(await search('Gemnii')).toMatchObject([{ name: 'Gemini' }]);
    expect(await search('Antigravity')).toMatchObject([{ name: 'AI', matchedRule: 'DOMAIN-KEYWORD,antigravity' }]);
    expect(state.commits).toHaveLength(0);
  });
  it('stays offline by default and only adds the selected public file in a separate edit', async () => {
    const { call, state, s } = session(makeProject());
    const urls: string[] = [];
    s.host.fetchPublicText = async url => {
      urls.push(url);
      if (url.includes('/git/trees/')) return JSON.stringify({ tree: url.includes('blackmatrix7') ? [
        { type: 'blob', path: 'rule/Shadowrocket/Example/Example.list' },
        { type: 'blob', path: 'rule/Shadowrocket/../ExampleBad.list' },
        { type: 'blob', path: 'rule/Clash/Example/Example.yaml' },
      ] : [] });
      if (url.includes('/commits?')) return '[{"commit":{"committer":{"date":"2026-06-21T01:02:03Z"}}}]';
      return '# ignore this comment\nDOMAIN-SUFFIX,example.org\nDOMAIN,api.example.org';
    };
    const query = 'Example';
    expect((await call('search_rulesets', { query })).json().online).toBeUndefined();
    expect(urls).toHaveLength(0);
    const data = (await call('search_rulesets', { query, online: true })).json();
    expect(data.online).toEqual([{
      name: 'Example', repo: 'blackmatrix7/ios_rule_script',
      url: 'https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/Example/Example.list',
      updatedAt: '2026-06-21T01:02:03.000Z', preview: ['DOMAIN-SUFFIX,example.org', 'DOMAIN,api.example.org'],
    }]);
    expect(state.commits).toHaveLength(0);
    expect(urls).toHaveLength(5);
    const added = await call('add_route', { matches: [data.online[0].url], exit: 'DIRECT' });
    expect(added.isError).toBe(false);
    expect(state.project.settings.ruleSets.some(rs => rs.shadowrocketUrl === data.online[0].url)).toBe(true);
  });
  it('does not reveal the URL of a signed project rule set during local search', async () => {
    const p = makeProject();
    p.settings.ruleSets[0].shadowrocketUrl = 'https://example.org/CANARY/file.list?signature=CANARY';
    const { call } = session(p);
    const response = await call('search_rulesets', { query: 'Big' });
    expect(response.json().inProject[0].id).toBe('rs-big');
    expect(response.text).not.toContain('CANARY');
  });
  it('retains library results if GitHub is unavailable and never echoes network exceptions', async () => {
    const { call, s, state } = session(makeProject());
    s.host.fetchPublicText = async () => { throw new Error('private error'); };
    const response = await call('search_rulesets', { query: 'Gemini', online: true });
    expect(response.json().searchWarnings).toHaveLength(3);
    expect(response.text).not.toContain('private error');
    expect(response.json().library[0].id).toBe('bm7-gemini');
    expect(state.commits).toHaveLength(0);
  });
});

it('preserves public rules, health checks and rewrite targets but redacts secrets at every boundary', async () => {
  const p = makeProject();
  const rules = 'https://raw.githubusercontent.com/owner/repository/main/sub/Public.list';
  const test = 'https://www.gstatic.com/generate_204';
  const rewrite = 'https://target.example.org/new/path';
  p.settings.ruleSets[0].shadowrocketUrl = rules + '?auth=CANARY_RULE';
  p.passthrough = {
    shadowrocket: {
      general: [{ key: 'update-url', value: 'https://example.org/opaque/CANARY_PATH' },
        { key: 'test-url', value: test }],
      sections: [
        { name: 'URL Rewrite', lines: ['^http://old.example.org ' + rewrite + ' 302'] },
        { name: 'Script', lines: [
          'entry = type=http-response,script-path=https://example.org/main.js?x=CANARY_ARG',
          'test = select,policy-path=https://example.org/CANARY_POLICY',
        ] },
      ],
    },
    mihomo: { extra: { test, rewrite, privateUrl: 'https://u:CANARY_PASSWORD@host.net/CANARY_PATH' } },
  };
  const { call } = session(p);
  for (const target of ['shadowrocket', 'mihomo']) {
    const result = await call('export_config', { target });
    expect(result.isError).toBe(false);
    expect(result.text).not.toContain('CANARY');
    const preview = result.json().text;
    expect(preview).toContain(test);
    expect(preview).toContain(rewrite);
    if (target === 'shadowrocket') expect(preview).toContain(rules);
  }
});

it('rejects changing a chain to a group containing it transitively, even in a sandbox', async () => {
  let p = createSandboxBoard(makeProject(), { id: 'sandbox', name: '草稿' });
  p = commitOnBoard(p, 'sandbox', (eff) => {
    let draft = addChain(eff, { id: 'c', name: '出口', via: { kind: 'builtin', name: 'DIRECT' },
      landing: { kind: 'sub', subscriptionId: 'sub-a', nodeName: 'HK 01' } });
    draft = addPolicy(draft, { id: 'g', name: 'hinet', type: 'select', members: [{ kind: 'chain', chainId: 'c' }] });
    return addPolicy(draft, { id: 'g2', name: '上游', type: 'select', members: [{ kind: 'policy', policyId: 'g' }] });
  });
  const { call, state } = session(p);
  for (const via of ['hinet', '上游']) {
    expect((await call('update_chain', { layer: 'sandbox', chain: '出口', via })).text).toContain('循环');
    expect((await call('create_chain', { layer: 'sandbox', landing: 'HK 01', via })).text).toContain('循环');
  }
  expect(state.commits).toHaveLength(0);
});

describe('preset downloads and uncertain GEOIP', () => {
  const url = 'https://raw.githubusercontent.com/ACL4SSR/ACL4SSR/master/Clash/ChinaDomain.list';
  const direct = { kind: 'builtin', name: 'DIRECT' } as const;
  const cn = () => addRoute(setFinalExit(createEmptyProject(), { kind: 'builtin', name: 'PROXY' }), {
    id: 'cn', name: '国内', enabled: true, target: direct, matches: [{ kind: 'preset', preset: 'cn' }],
  });
  it('downloads the implicit list, traces Baidu, and reuses the cache without modifying the project', async () => {
    const p = cn();
    const cache: TextCache = {};
    const { call, s } = session(p, cache);
    const requests: string[] = [];
    s.host.ensureRuleSets = async entries => {
      requests.push(...entries.map(r => r.shadowrocketUrl!));
      return { [url]: { text: '# comment\nDOMAIN-SUFFIX,baidu.com' } };
    };
    expect((await call('refresh_rulesets', { ruleSets: ['ChinaDomain.list'] })).json().refreshed).toBe(1);
    const explain = async () => (await call('explain', { query: 'www.baidu.com', downloadMissing: true })).json();
    expect(await explain()).toMatchObject({ route: '国内', ruleSet: 'ChinaDomain', lineInRuleSet: 'DOMAIN-SUFFIX,baidu.com' });
    cache[url] = { text: 'DOMAIN-SUFFIX,baidu.com' };
    expect((await call('refresh_rulesets')).json()).toMatchObject({ alreadyCached: 1, total: 1 });
    expect((await explain()).route).toBe('国内');
    expect(requests).toEqual([url, url]);
    expect(p.settings.ruleSets).toEqual([]);
    p.settings.ruleSets.push({ id: 'external', name: '其他来源', shadowrocketUrl: url });
    expect((await call('refresh_rulesets')).json().total).toBe(1);
  });

  it('reports an unresolved GEOIP CN direct rule instead of a definitive FINAL', async () => {
    const { call } = session(cn(), { [url]: { text: 'DOMAIN-SUFFIX,baidu.com' } });
    const info = (await call('explain', { query: '223.5.5.5' })).json();
    expect(info).toMatchObject({ matched: false, exit: '可能直连（GEOIP CN）', route: '国内' });
    expect(JSON.stringify(info)).not.toContain('FINAL');
    expect((await call('explain', { query: 'example.org' })).json().route).toBe('FINAL');
  });
});
