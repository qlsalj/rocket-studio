import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProject } from '@shared/model/defaults';
import { createSandboxBoard } from '@shared/model/layerDraft';
import { addRoute, addSubscription, updateChain, updatePolicy, updateRoute } from '@shared/model/ops';
import { fetchSubscription, redactUrl } from '../tauri';
import type { Project } from '@shared/model/types';
import { createMcpSession, dispatchMcpRequestBody, type McpHostDeps } from '../mcp';
import {
  clearAllToasts, createInitialHistory, pushProjectHistory, type ProjectHistory,
} from '../projectStore';

type MockHost = { __TAURI_MOCK__?: unknown };

function createStoreHarness(initial: Project) {
  let history: ProjectHistory = createInitialHistory(initial);
  let renderedProject: Project | null = initial;
  const secrets = new Map<string, string>();
  const setSecretSpy = vi.fn(async (key: string, value: string, projectId?: string) => {
    secrets.set(`${projectId ?? ''}:${key}`, value);
  });
  const deleteSecretSpy = vi.fn(async (key: string, projectId?: string) => {
    secrets.delete(`${projectId ?? ''}:${key}`);
  });

  const commitProject = (updater: (prev: Project) => Project): Project | null => {
    const prev = history;
    const next = pushProjectHistory(prev, updater, { touchUpdatedAt: true });
    if (next === prev) return null;
    history = next;
    return next.present;
  };

  const makeDeps = (opts: { provideGetter?: boolean } = {}): McpHostDeps => ({
    project: renderedProject,
    ...(opts.provideGetter !== false ? { getCurrentProject: () => history.present } : {}),
    previewTarget: 'shadowrocket',
    ruleSetCache: {},
    commitProject,
    undo: () => {
      if (history.past.length === 0 || !history.present) return;
      const previous = history.past[history.past.length - 1];
      history = {
        past: history.past.slice(0, -1),
        present: previous,
        future: [history.present, ...history.future],
      };
    },
    fetchRuleSetContent: async () => ({
      text: '',
      sha256: '',
      changed: false,
      fetchedAt: new Date().toISOString(),
    }),
    setSecret: setSecretSpy,
    deleteSecret: deleteSecretSpy,
    refreshSubscription: async () => undefined,
  });

  return {
    getStored: () => history.present,
    setStored: (p: Project | null) => {
      history = createInitialHistory(p);
    },
    setRendered: (p: Project | null) => {
      renderedProject = p;
    },
    commitProject,
    makeDeps,
    secrets,
    setSecretSpy,
    deleteSecretSpy,
  };
}

describe('MCP session commit synchronization', () => {
  afterEach(() => {
    clearAllToasts();
    vi.useRealTimers();
    delete (globalThis as MockHost).__TAURI_MOCK__;
  });

  describe('grouped agent changes', () => {
    function setup(initial = createEmptyProject('Original'), activeLayer: string | null = null) {
      const store = createStoreHarness(initial);
      const session = createMcpSession(() => ({ ...store.makeDeps(), activeLayer }));
      let id = 0;
      async function call(name: string, args: Record<string, unknown> = {}, expectError = false) {
        const reply = await dispatchMcpRequestBody(JSON.stringify({
          jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args },
        }), session) as { result: { content: { text: string }[]; isError?: boolean } };
        const text = reply.result.content[0].text;
        expect(Boolean(reply.result.isError), text).toBe(expectError);
        return text;
      }
      return {
        ...store, call, changes: session.changes,
        groups: () => session.changes.snapshot().groups,
        project: () => store.getStored()!,
      };
    }

    const title = '视频线路';
    const intent = '视频服务可手动切换到直连';
    const policy = { name: '视频', type: 'select', members: ['PROXY', 'DIRECT'] };
    const route = (name: string, exit = 'DIRECT') => ({ name, matches: [name + '.example.org'], exit });

    it('reassigns all 16 routes and FINAL to the exact legacy group instead of the PROXY alias', async () => {
      const { call, project, setStored } = setup();
      await call('create_policy_group', { ...policy, name: '旧线路' });
      const group = JSON.parse(await call('create_policy_group', { ...policy, name: '海外' }));
      for (let i = 0; i < 16; i++) await call('add_route', route('app' + i, '旧线路'));
      await call('set_final_exit', { exit: '旧线路' });
      setStored(updatePolicy(project(), group.id, { name: '代理' }));
      const result = JSON.parse(await call('delete_policy_group', { group: '旧线路', reassignTo: ' 代理 ' }));
      expect(result).toMatchObject({ reassignedTo: '代理', reassigned: { routes: 16, final: true } });
      const expected = { kind: 'policy', policyId: group.id };
      expect(project().routes.map(r => r.target)).toEqual(Array(16).fill(expected));
      expect(project().final).toEqual(expected);
      await call('update_policy_group', { group: '代理', name: '海外' });
      expect(project().final).toEqual(expected);
      await call('set_final_exit', { exit: '代理' });
      expect(project().final).toEqual({ kind: 'builtin', name: 'PROXY' });
    });

    it('refuses reserved aliases on group creation or rename without changing the project', async () => {
      const { call, project } = setup();
      await call('create_policy_group', policy);
      const initial = project();
      for (const name of [' 代理 ', '直连', '拒绝', '拦截', 'pRoXy', 'DIRECT', 'REJECT']) {
        expect(await call('create_policy_group', { ...policy, name }, true)).toContain('内置');
        expect(await call('update_policy_group', { group: policy.name, name }, true)).toContain('内置');
      }
      expect(project()).toBe(initial);
      await call('create_policy_group', { ...policy, name: '海外代理' });
      await call('set_final_exit', { exit: '代理' });
      expect(project().final).toEqual({ kind: 'builtin', name: 'PROXY' });
      await call('set_final_exit', { exit: '拦截' });
      expect(project().final).toEqual({ kind: 'builtin', name: 'REJECT' });
    });

    it('prefers an exact node or legacy chain, rejects cross-kind ambiguity and suggests safe names', async () => {
      const p = addSubscription(createEmptyProject(), {
        name: '机房', kind: 'landing', urlSecretRef: 'source',
        cache: { fetchedAt: '2026-01-01', nodes: ['代理', 'DIRECT', '东京'].map(name => ({ name, type: 'ss' })) },
      });
      const { call, setStored, project } = setup(p);
      for (const exit of ['代理', 'DIRECT']) {
        await call('set_final_exit', { exit });
        expect(project().final).toMatchObject({ kind: 'node', node: { nodeName: exit } });
      }
      const chain = { name: '东京中转', landing: '东京', via: 'PROXY' };
      expect(await call('create_chain', { ...chain, name: '代理' }, true)).toContain('海外代理');
      const created = JSON.parse(await call('create_chain', chain));
      expect(await call('update_chain', { chain: chain.name, name: '拦截' }, true)).toContain('广告拦截');
      setStored(updateChain(project(), created.id, { name: '直连' }));
      await call('set_final_exit', { exit: '直连' });
      expect(project().final.kind).toBe('chain');
      setStored(updateChain(project(), created.id, { name: '代理' }));
      const prev = project();
      expect(await call('set_final_exit', { exit: '代理' }, true)).toMatch(/链路「代理」.*机房 \/ 代理/);
      expect(project()).toBe(prev);
      await call('set_final_exit', { exit: '机房 / 代理' });
      expect(project().final.kind).toBe('node');
    });

    it('warns when the target differs and never relabels affected routes with a bulk operation', async () => {
      const { call, project } = setup();
      await call('create_policy_group', policy);
      await call('add_route', { ...route('video', policy.name), intent });
      const args = { from: policy.name, to: '直连', intent: '整理引用' };
      for (const apply of [false, true]) {
        const result = JSON.parse(await call('replace_exit_references', { ...args, apply }));
        expect(result.warning).toMatch(/直连.*DIRECT/);
        expect(project().routes[0].note).toBe(intent);
      }
      await call('set_final_exit', { exit: policy.name });
      const deleted = JSON.parse(await call('delete_policy_group', { group: policy.name, reassignTo: '代理' }));
      expect(deleted.warning).toMatch(/代理.*PROXY/);
    });

    it('keeps unlinked home names in the redacted MCP export', async () => {
      const { importConfig } = await import('@shared/import');
      const names = Array.from({ length: 62 }, (_, i) => 'HK ' + (i + 1));
      const { project } = importConfig('[Proxy Group]\n海外 = select, DIRECT, ' + names.join(', ') + '\n[Rule]\nFINAL,海外');
      const { call } = setup(project);
      const result = JSON.parse(await call('export_config', { target: 'shadowrocket' }));
      expect(result.auxiliaryGroupCount).toBe(0);
      expect(result.text).not.toContain('policy-path=');
      expect(result.text).toContain('HK 62');
    });

    it('appends the provider, preserves mixed replacements and reports explicit changes in history and results', async () => {
      const p = addSubscription(createEmptyProject(), {
        name: '机场', kind: 'airport', urlSecretRef: 'source',
        cache: { fetchedAt: '2026-01-01', nodes: [{ name: '香港一号', type: 'ss' }] },
      });
      const { call, groups } = setup(p);
      await call('create_policy_group', { ...policy, name: 'hinet' });
      const group = '海外';
      const members = ['hinet', 'PROXY'];
      const subscriptions = ['机场'];
      await call('create_policy_group', { ...policy, name: group, members });
      const update = async (args: object) => JSON.parse(await call('update_policy_group', { group, ...args, intent }));
      for (const args of [{ subscriptions }, { members, subscriptions }, { members }]) {
        const result = await update(args);
        expect(result.members).toEqual([...members, '筛选 机场（1 个节点）']);
        expect(result.defaultChanges).toBeUndefined();
      }
      for (const args of [{ subscriptions, position: 'first' }, { first: true }]) {
        const changes = (await update(args)).defaultChanges;
        expect(changes[0]).toContain('默认项由 hinet 改为 机场的「香港一号」');
        expect(groups()[0].steps.at(-1)?.summary).toContain(changes[0]);
        expect((await update({ first: 'hinet' })).defaultChanges[0]).toContain('改为 hinet');
      }
      const del = JSON.parse(await call('delete_policy_group', { group: 'hinet', reassignTo: 'DIRECT', intent }));
      expect(del.defaultChanges[0]).toContain('默认项由 hinet 改为 直连');
    });

    it('keeps route notes on rename, reorder, a repeated exit and shadow bookkeeping', async () => {
      const { call, project, groups } = setup();
      const original = '百度、淘宝等 6 个广告域名不再被直连规则放行';
      await call('add_route', { ...route('Netflix', 'REJECT'), matches: ['ads.example.org'] });
      await call('begin_change', { title, intent: original });
      await call('add_route', { ...route('ads'), before: 'Netflix' });
      await call('end_change');
      await call('begin_change', { title: '整理', intent: '分流名字和实际内容对上' });
      const name = '广告与隐私';
      const renamed = JSON.parse(await call('update_route', { route: 'ads', name }));
      expect(renamed.route.note).toBe(original);
      const moved = JSON.parse(await call('move_route', { route: name, position: 2, intent: '调整顺序' }));
      expect(moved.route.note).toBe(original);
      const same = JSON.parse(await call('update_route', { route: name, exit: '直连', intent: '保持现状' }));
      expect(same.route.note).toBe(original);
      for (const accepted of [true, false]) {
        const shadow = JSON.parse(await call('set_shadow_accepted', { route: name, byRoute: 'Netflix', accepted }));
        expect(shadow.note).toBe(original);
      }
      expect(project().routes[1]).toMatchObject({ note: original, noteSource: 'group' });
      const noNote = JSON.parse(await call('update_route', { route: 'Netflix', name: 'PikPak' }));
      expect(noNote.route.note).toBeUndefined();
      await call('end_change');
      expect(groups()[0].intent).toBe('分流名字和实际内容对上');
      expect(groups()[0].steps).toHaveLength(6);
      await call('begin_change', { title, intent: '新增一条广告规则' });
      const rules = JSON.parse(await call('update_route', { route: name, addMatches: ['tracker.example.net'] }));
      expect(rules.route.note).toBe('新增一条广告规则');
      await call('end_change');
      const changed = JSON.parse(await call('update_route', { route: name, exit: 'REJECT', name: '广告', intent: '拦截广告请求' }));
      expect(changed.route.note).toBe('拦截广告请求');
      expect(JSON.parse(await call('list_routes')).routes[1]).toEqual(changed.route);
    });

    it('distinguishes sorting routes from changing the actual order of fallback members', async () => {
      const { call, project } = setup();
      const origin = '优先使用客户端节点';
      await call('create_policy_group', { ...policy, type: 'fallback', intent: origin });
      await call('begin_change', { title, intent: '整理名称' });
      const renamed = JSON.parse(await call('update_policy_group', { group: policy.name, name: '海外', intent: '改名' }));
      expect(renamed.note).toBe(origin);
      const same = JSON.parse(await call('update_policy_group', { group: '海外', first: 'PROXY', intent: '保持' }));
      expect(same.note).toBe(origin);
      await call('update_policy_group', { group: '海外', first: 'DIRECT', intent: '优先直连' });
      expect(project().policies[0].note).toBe('优先直连');
      await call('end_change');
    });

    it('returns the saved per-call purpose in writes, list and tests while retaining the group purpose', async () => {
      const { call, groups, project } = setup();
      await call('begin_change', { title, intent });
      const added = JSON.parse(await call('add_route', route('media')));
      expect(added.route.note).toBe(intent);
      const reason = '会员服务走当前节点';
      const changed = JSON.parse(await call('update_route', { route: 'media', exit: 'PROXY', intent: reason }));
      expect(changed.route).toEqual(JSON.parse(await call('list_routes')).routes[0]);
      expect(changed.route.note).toBe(reason);
      expect(project().routes[0].note).toBe(reason);
      expect(JSON.parse(await call('explain', { query: 'media.example.org' })).routeNote).toBe(reason);
      const exception = JSON.parse(await call('add_exception', {
        route: 'media', rules: ['cdn.media.example.org'], name: '下载直连', exit: 'DIRECT',
      }));
      expect(exception.exception).toEqual(JSON.parse(await call('list_routes')).routes[0]);
      expect(exception.exception.note).toBe(intent);
      await call('end_change');
      expect(groups()[0].intent).toBe(intent);
      expect(groups()[0].steps.map(s => s.summary)).toEqual([
        '新建分流「media」：直连',
        '修改分流「media」：改走「客户端当前节点」',
        '新建「media」的例外「下载直连」：直连',
      ]);
    });

    it('uses the group purpose only where a route has no separate explanation', async () => {
      const { call, project, setStored, groups } = setup();
      const detail = '对话服务走美国住宅';
      const group = '对话服务走美国住宅，Gemini 走新加坡';
      await call('begin_change', { title, intent: group });
      await call('add_route', { ...route('chat'), intent: detail });
      await call('add_route', route('gemini'));
      setStored(JSON.parse(JSON.stringify(project())));
      const changed = JSON.parse(await call('update_route', { route: 'chat', addMatches: ['claude.ai'] }));
      expect(changed.route.note).toBe(detail);
      expect(changed.noteKept).toBeUndefined();
      expect(JSON.parse(await call('explain', { query: 'claude.ai' })).routeNote).toBe(detail);
      expect(JSON.parse(await call('explain', { query: 'gemini.example.org' })).routeNote).toBe(group);
      const updated = JSON.parse(await call('update_route', { route: 'gemini', intent: 'Gemini 单独选择线路' }));
      expect(updated.route.note).toBe('Gemini 单独选择线路');
      expect(JSON.parse(await call('list_routes')).routes).toContainEqual(updated.route);
      await call('end_change');
      expect(groups()[0].intent).toBe(group);
      expect(groups()[0].steps.at(-1)?.summary).toBe('修改分流「gemini」：更新说明');
    });

    it('shows concise exception and default steps and returns the final merged exception', async () => {
      const { call, groups } = setup();
      await call('begin_change', { title, intent });
      await call('add_route', route('Steam', 'PROXY'));
      const first = { route: 'Steam', rules: ['steamcontent.com'], exit: 'DIRECT', name: 'Steam 下载直连' };
      await call('add_exception', first);
      const merged = JSON.parse(await call('add_exception', {
        ...first, rules: ['steamserver.net'], intent: '下载不占用代理流量',
      }));
      expect(merged.exception.note).toBe('下载不占用代理流量');
      expect(merged.exception.matches).toHaveLength(2);
      expect(merged.exception).toEqual(JSON.parse(await call('list_routes')).routes[0]);
      await call('set_final_exit', { exit: 'PROXY' });
      await call('end_change');
      expect(groups()[0].steps.map(s => s.summary)).toEqual([
        '新建分流「Steam」：走「客户端当前节点」',
        '新建「Steam」的例外「下载直连」：直连',
        '修改「Steam」的例外「下载直连」：补充规则，直连',
        '设置默认线路：走「客户端当前节点」',
      ]);
    });

    it('retains manual text and explicit clears across reload, but ordinary edits keep the note managed', async () => {
      const { call, commitProject, project, setStored } = setup();
      await call('add_route', { ...route('media'), intent });
      const id = project().routes[0].id;
      commitProject(p => updateRoute(p, id, { enabled: false, note: p.routes[0].note }));
      const first = JSON.parse(await call('update_route', { route: 'media', enabled: true, intent: '允许视频直连' }));
      expect(first.route.note).toBe('允许视频直连');
      expect(first.noteKept).toBeUndefined();
      for (const note of ['家庭账号\n单独访问', undefined]) {
        commitProject(p => updateRoute(p, id, { note }));
        setStored(JSON.parse(JSON.stringify(project())));
        const changed = JSON.parse(await call('update_route', { route: 'media', exit: 'PROXY', intent }));
        const retained = JSON.parse(await call('update_route', { route: 'media', intent }));
        expect(retained.noteKept).toBe('user-edited');
        expect(retained.route).toEqual(changed.route);
        expect(changed.noteKept).toBe('user-edited');
        expect(changed.route.note).toBe(note);
        expect(project().routes[0].note).toBe(note);
        expect(changed.route).toEqual(JSON.parse(await call('list_routes')).routes[0]);
      }
    });

    it('uses a readable two-provider activity summary and keeps exact keywords in the details', async () => {
      let p = createEmptyProject();
      for (const [i, name] of ['云帆', '蜗牛'].entries()) {
        p = addSubscription(p, {
          name, kind: 'airport', urlSecretRef: 'link' + i,
          cache: { fetchedAt: p.createdAt, nodes: [
            'HK 01', '香港 02', i ? '香港 03' : '日本', '香港 2x', '香港 3x', '香港 剩余流量 1G',
          ].map(name => ({ name, type: 'ss' })) },
        });
      }
      const { call, groups, commitProject } = setup(p);
      const created = JSON.parse(await call('create_policy_group', {
        name: '香港', subscriptions: ['云帆', '蜗牛'], include: '香港|HK', exclude: '2x|3x', type: 'url-test', intent,
      }));
      expect(created.note).toBe(intent);
      const [step] = groups()[0].steps;
      expect(step.summary).toBe('新建线路「香港」：从两家机场选出 5 个香港节点，排除 2x、3x 高倍率，自动选最快');
      expect(step.details).toContain('包含 · 香港、HK');
      expect(step.details).toContain('排除 · 2x、3x');
      const reply = JSON.parse(await call('update_policy_group', { group: '香港', type: 'fallback', intent: '优先可用' }));
      expect(reply.note).toBe('优先可用');
      expect(JSON.parse(await call('list_exits', { group: '香港' })).policyGroup.note).toBe(reply.note);
      commitProject(p => updatePolicy(p, created.id, { note: undefined }));
      const kept = JSON.parse(await call('update_policy_group', { group: '香港', type: 'select', intent }));
      expect(kept.noteKept).toBe('user-edited');
      expect(kept.note).toBeUndefined();
      for (const g of groups()) {
        expect(JSON.stringify(g.steps.map(({ summary, details }) => [summary, details]))).not.toMatch(/\||select|fallback|url-test|load-balance|[a-f0-9]{8}-/);
      }
    });

    it('refreshes the chain note and uses the final front and landing names in the card', async () => {
      const p = addSubscription(createEmptyProject(), {
        name: '海外', kind: 'landing', urlSecretRef: 'vps', cache: { fetchedAt: '2026-01-01T00:00:00Z',
          nodes: [{ name: '大阪 | 01 | Reality', type: 'ss' }] },
      });
      const { call, groups, commitProject } = setup(p);
      await call('create_policy_group', policy);
      const result = JSON.parse(await call('create_chain', { name: '日本', landing: '大阪 | 01 | Reality', via: '视频', intent }));
      expect(result.note).toBe(intent);
      expect(groups()[0].steps[0].summary).toBe('新建链路「日本」：经「视频」访问「大阪、01」');
      const changed = JSON.parse(await call('update_chain', { chain: '日本', via: 'DIRECT', intent: '直接访问大阪' }));
      expect(changed.note).toBe('直接访问大阪');
      expect(JSON.parse(await call('list_exits')).chains[0].note).toBe(changed.note);
      commitProject(p => updateChain(p, result.id, { note: '不要修改' }));
      const kept = JSON.parse(await call('update_chain', { chain: '日本', name: '日本出口', intent }));
      expect(kept).toMatchObject({ name: '日本出口', noteKept: 'user-edited', note: '不要修改' });
    });

    it('groups dependent tool calls, annotates both objects and preserves intervening user edits', async () => {
      const { call, changes, groups, project, commitProject } = setup();
      await call('begin_change', { title, intent });
      await call('create_policy_group', policy);
      expect(groups()[0]).toMatchObject({ title, intent, explicit: true, open: true });
      expect(changes.reverse(groups()[0]).error).toBeTruthy();
      commitProject(p => addRoute(p, {
        name: '手工分流', enabled: true, matches: [{ kind: 'rule', type: 'DOMAIN', value: 'manual.example.org' }],
        target: { kind: 'builtin', name: 'DIRECT' },
      }));
      const manual = project().routes[0];
      await call('add_route', route('video', policy.name));
      expect(JSON.parse(await call('end_change'))).toEqual({ changes: 2 });
      expect(groups()).toHaveLength(1);
      expect(groups()[0].open).toBe(false);
      expect(groups()[0].steps).toHaveLength(2);
      const edited = project();
      expect(edited.policies[0].note).toBe(intent);
      expect(edited.routes[1]).toMatchObject({ note: intent, target: { policyId: edited.policies[0].id } });
      expect(changes.reverse(groups()[0])).toEqual({});
      expect(project().policies).toEqual([]);
      expect(project().routes).toEqual([manual]);
      expect(groups()[0].undone).toBe(true);
      expect(changes.reverse(groups()[0])).toEqual({});
      expect(project().policies).toEqual(edited.policies);
      expect(project().routes).toEqual(edited.routes);
      expect(groups()[0].undone).toBe(false);
    });

    it('merges consecutive identical intents but starts a new group after a user edit or a changed purpose', async () => {
      const { call, groups, commitProject } = setup();
      await call('create_policy_group', { ...policy, intent });
      await call('add_route', { ...route('one', policy.name), intent });
      expect(groups()).toHaveLength(1);
      expect(groups()[0].steps).toHaveLength(2);
      commitProject(p => ({ ...p, name: '手工改名' }));
      await call('add_route', { ...route('two'), intent });
      await call('add_route', { ...route('three'), intent: '内部服务走直连' });
      expect(groups().map(g => g.steps.length)).toEqual([1, 1, 2]);
      expect(groups().map(g => g.intent)).toEqual(['内部服务走直连', intent, intent]);
    });

    it('coalesces nearby legacy calls without adding a note and splits them after inactivity', async () => {
      vi.useFakeTimers();
      const { call, groups, project } = setup();
      await call('add_route', route('one'));
      vi.advanceTimersByTime(1000);
      await call('add_route', route('two'));
      vi.advanceTimersByTime(9000);
      await call('add_route', route('three'));
      expect(groups().map(g => g.steps.length)).toEqual([1, 2]);
      expect(groups().every(g => !g.intent)).toBe(true);
      expect(project().routes.every(r => r.note === undefined)).toBe(true);
    });

    it('retains only the latest five groups and rejects stale undo actions after eviction or a project switch', async () => {
      const { call, changes, groups, project, setStored } = setup();
      await call('add_route', { ...route('first'), intent: '最初的调整' });
      const first = groups()[0];
      for (let i = 1; i <= 5; i++) {
        await call('add_route', { ...route('next' + i), intent: '调整' + i });
      }
      expect(groups().map(g => g.intent)).toEqual(['调整5', '调整4', '调整3', '调整2', '调整1']);
      expect(changes.reverse(first).error).toBeTruthy();
      expect(project().routes).toHaveLength(6);
      const latest = groups()[0];
      const other = createEmptyProject('Other');
      setStored(other);
      await call('get_overview');
      expect(groups()).toEqual([]);
      expect(changes.reverse(latest).error).toBeTruthy();
      expect(project()).toBe(other);
    });

    it('checks the 40 character limit before opening a group or committing an edit', async () => {
      const { call, groups, project } = setup();
      const limit = '视'.repeat(39) + '🌐';
      const over = limit + '频';
      expect(await call('begin_change', { title: over, intent }, true)).toContain('40');
      expect(await call('begin_change', { title, intent: over }, true)).toContain('40');
      expect(await call('add_route', { ...route('long'), intent: over }, true)).toContain('40');
      await call('add_route', { ...route('secret'), intent: 'token=sample' }, true);
      expect(groups()).toEqual([]);
      expect(project().routes).toEqual([]);
      await call('begin_change', { title, intent: limit });
      await call('add_route', route('ok'));
      await call('end_change');
      expect(project().routes[0].note).toBe(limit);
    });

    it('requires fresh confirmation for a manually edited object and redoes the confirmed version', async () => {
      const { call, changes, groups, project, commitProject } = setup();
      await call('add_route', { ...route('video'), intent });
      commitProject(p => updateRoute(p, p.routes[0].id, { name: '手工改名' }));
      const modified = project();
      const first = changes.reverse(groups()[0]);
      expect(first.warnings?.join(' ')).toContain('手工改名');
      expect(first.expected).toBe(modified);
      expect(project()).toBe(modified);
      commitProject(p => ({ ...p, name: '保留这个项目名' }));
      const refreshed = changes.reverse(groups()[0], first.expected);
      expect(refreshed.expected).toBe(project());
      expect(refreshed.warnings?.length).toBeGreaterThan(0);
      expect(changes.reverse(groups()[0], refreshed.expected)).toEqual({});
      expect(project().routes).toEqual([]);
      expect(changes.reverse(groups()[0])).toEqual({});
      expect(project().routes).toEqual(modified.routes);
      expect(project().name).toBe('保留这个项目名');
    });

    it('keeps a grouped edit, its notes and undo/redo entirely inside the active sandbox', async () => {
      const initial = createSandboxBoard(createEmptyProject(), { id: 'test', name: '草稿' });
      const { call, changes, groups, project } = setup(initial, 'test');
      const board = () => project().layout!.overview!.boards![0];
      await call('begin_change', { title, intent });
      await call('create_policy_group', policy);
      const saved = JSON.parse(await call('add_route', route('video', policy.name)));
      expect(saved.route).toEqual(JSON.parse(await call('list_routes')).routes[0]);
      expect(saved.route.note).toBe(intent);
      await call('end_change');
      const edited = board();
      expect(edited.draft?.policies[0].note).toBe(intent);
      expect(edited.draft?.routes[0].note).toBe(intent);
      expect(project().policies).toEqual([]);
      expect(project().routes).toEqual([]);
      expect(changes.reverse(groups()[0])).toEqual({});
      expect(board()).toEqual(initial.layout!.overview!.boards![0]);
      expect(changes.reverse(groups()[0])).toEqual({});
      expect(board()).toEqual(edited);
      expect(project().policies).toEqual([]);
      expect(project().routes).toEqual([]);
    });
  });

  it('commits two back-to-back MCP tool edits before React rerenders without dropping the second edit', async () => {
    const initial = createEmptyProject('TwoBackToBack');
    const harness = createStoreHarness(initial);
    // Intentionally keep renderedProject stuck on `initial` (no React rerender between calls)
    const session = createMcpSession(() => harness.makeDeps());

    const req1 = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'add_route',
        arguments: { name: 'RouteOne', matches: ['example.com'], exit: 'DIRECT' },
      },
    });
    const req2 = JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'add_route',
        arguments: { name: 'RouteTwo', matches: ['openai.com'], exit: 'PROXY' },
      },
    });

    const res1 = (await dispatchMcpRequestBody(req1, session)) as {
      result?: { isError?: boolean };
    };
    const res2 = (await dispatchMcpRequestBody(req2, session)) as {
      result?: { isError?: boolean };
    };

    expect(res1.result?.isError).not.toBe(true);
    expect(res2.result?.isError).not.toBe(true);

    const stored = harness.getStored()!;
    expect(stored.routes.map((r) => r.name)).toEqual(['RouteOne', 'RouteTwo']);
  });

  it('does not rewind to an intermediate commit when React flushes late without getCurrentProject', async () => {
    const initial = createEmptyProject('NoRewind');
    const harness = createStoreHarness(initial);
    const session = createMcpSession(() => harness.makeDeps({ provideGetter: false }));

    const base0 = session.context()!.project;
    const p1Proposed = addRoute(base0, {
      name: 'First',
      matches: [{ kind: 'rule', type: 'DOMAIN', value: 'first.example.com' }],
      target: { kind: 'builtin', name: 'DIRECT' },
      enabled: true,
    });
    expect(session.commit({ next: p1Proposed, summary: 'add First' }, base0)).toBe(true);
    const stored1 = harness.getStored()!;

    const base1 = session.context()!.project;
    expect(base1).toBe(stored1);
    const p2Proposed = addRoute(base1, {
      name: 'Second',
      matches: [{ kind: 'rule', type: 'DOMAIN', value: 'second.example.com' }],
      target: { kind: 'builtin', name: 'PROXY' },
      enabled: true,
    });
    expect(session.commit({ next: p2Proposed, summary: 'add Second' }, base1)).toBe(true);
    const stored2 = harness.getStored()!;

    // React now flushes the older commit `stored1` while `stored2` is already committed in the store
    harness.setRendered(stored1);

    // Must NOT rewind to stored1
    const base2 = session.context()!.project;
    expect(base2).toBe(stored2);

    const p3Proposed = addRoute(base2, {
      name: 'Third',
      matches: [{ kind: 'rule', type: 'DOMAIN', value: 'third.example.com' }],
      target: { kind: 'builtin', name: 'REJECT' },
      enabled: true,
    });
    expect(session.commit({ next: p3Proposed, summary: 'add Third' }, base2)).toBe(true);
    expect(harness.getStored()!.routes.map((r) => r.name)).toEqual(['First', 'Second', 'Third']);
  });

  it('rejects an MCP commit when the user modified the project concurrently', () => {
    const initial = createEmptyProject('ConcurrentUserEdit');
    const harness = createStoreHarness(initial);
    const session = createMcpSession(() => harness.makeDeps());

    const base = session.context()!.project;
    const mcpProposed = addRoute(base, {
      name: 'FromAgent',
      matches: [{ kind: 'rule', type: 'DOMAIN', value: 'agent.example.com' }],
      target: { kind: 'builtin', name: 'PROXY' },
      enabled: true,
    });

    // User makes a concurrent edit before MCP commits
    harness.commitProject((prev) =>
      addRoute(prev, {
        name: 'FromUser',
        matches: [{ kind: 'rule', type: 'DOMAIN', value: 'user.example.com' }],
        target: { kind: 'builtin', name: 'DIRECT' },
        enabled: true,
      }),
    );

    const ok = session.commit({ next: mcpProposed, summary: 'agent edit' }, base);
    expect(ok).toBe(false);
    expect(harness.getStored()!.routes.map((r) => r.name)).toEqual(['FromUser']);
  });

  it('aborts addSubscription if the active project switches during fetch', async () => {
    const projectA = createEmptyProject('ProjectA');
    const projectB = createEmptyProject('ProjectB');
    const harness = createStoreHarness(projectA);
    const session = createMcpSession(() => harness.makeDeps());

    (globalThis as MockHost).__TAURI_MOCK__ = {
      fetchText: async () => {
        // User switches to Project B while fetch is in flight
        harness.setStored(projectB);
        harness.setRendered(projectB);
        return { status: 200, text: 'ss://YWVzLTI1Ni1nY206cGFzcw@1.2.3.4:8388#HK-01' };
      },
    };

    await expect(
      session.host!.addSubscription!({
        url: 'https://airport.example.com/link/top-secret-token',
        kind: 'airport',
        name: 'Airport',
      }),
    ).rejects.toThrow(/项目已切换或关闭/);

    expect(harness.setSecretSpy).not.toHaveBeenCalled();
    expect(harness.getStored()!.id).toBe(projectB.id);
    expect(harness.getStored()!.subscriptions).toHaveLength(0);
  });

  it('rolls back keychain secret if addSubscription commit fails due to a concurrent edit', async () => {
    const projectA = createEmptyProject('RollbackTest');
    const harness = createStoreHarness(projectA);

    const baseDeps = harness.makeDeps();
    let rejectNextCommit = true;
    const session = createMcpSession(() => ({
      ...baseDeps,
      getCurrentProject: () => harness.getStored(),
      commitProject: (updater) => {
        if (rejectNextCommit) {
          rejectNextCommit = false;
          return null;
        }
        return harness.commitProject(updater);
      },
    }));

    (globalThis as MockHost).__TAURI_MOCK__ = {
      fetchText: async () => ({
        status: 200,
        text: 'ss://YWVzLTI1Ni1nY206cGFzcw@1.2.3.4:8388#HK-01',
      }),
    };

    await expect(
      session.host!.addSubscription!({
        url: 'https://airport.example.com/link/super-secret',
        kind: 'airport',
        name: 'Airport',
      }),
    ).rejects.toThrow(/订阅未添加/);

    expect(harness.setSecretSpy).toHaveBeenCalledTimes(1);
    expect(harness.deleteSecretSpy).toHaveBeenCalledTimes(1);
    expect(harness.secrets.size).toBe(0);
  });

  it.each(['/tmp/private-folder/local.txt', 'file:///tmp/private-folder/local%20list.yaml'])(
    'reads local subscriptions through their own command and keeps paths out of MCP and the project (%s)', async (url) => {
      const harness = createStoreHarness(createEmptyProject('Local'));
      const session = createMcpSession(() => harness.makeDeps());
      const fetchText = vi.fn();
      const read = vi.fn().mockResolvedValueOnce([
        'ss://test@example.invalid:443#One',
        'ss://test@example.invalid:443#剩余流量: 10G',
      ].join('\n')).mockResolvedValueOnce('proxies:\n  - { name: Two, type: ss, server: example.invalid, port: 443 }');
      (globalThis as MockHost).__TAURI_MOCK__ = { fetchText, commands: { read_subscription_file: read } };
      const reply = await dispatchMcpRequestBody(JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'add_subscription', arguments: { url } },
      }), session);
      const sub = harness.getStored()!.subscriptions[0];
      expect(JSON.stringify(reply)).toContain('1 个节点');
      const summary = session.changes.snapshot().active?.steps[0].summary;
      expect(summary).toMatch(/^添加订阅「.+」：共 1 个节点$/);
      expect(summary).not.toContain('private-folder');
      expect(JSON.stringify([reply, harness.getStored(), redactUrl(url)])).not.toContain('private-folder');
      expect(sub.cache?.nodes.map(n => n.name)).toEqual(['One', '剩余流量: 10G']);
      expect(harness.setSecretSpy).toHaveBeenCalledWith(sub.urlSecretRef, url, harness.getStored()!.id);
      expect(await session.host!.refreshSubscription!(sub.id)).toContain('1 个节点');
      const refreshed = await fetchSubscription({ url });
      expect(refreshed.nodes.map(n => n.name)).toEqual(['Two']);
      expect(read).toHaveBeenCalledWith({ source: url });
      expect(fetchText).not.toHaveBeenCalled();
    },
  );

  it('rejects remote file URLs, UNC paths and unreadable files without leaking paths or saving placeholders', async () => {
    const harness = createStoreHarness(createEmptyProject('LocalErrors'));
    const session = createMcpSession(() => harness.makeDeps());
    const fetchText = vi.fn();
    const read = vi.fn().mockRejectedValueOnce(new Error('cannot read /tmp/private-folder/file.txt'))
      .mockResolvedValueOnce('private-folder');
    (globalThis as MockHost).__TAURI_MOCK__ = { fetchText, commands: { read_subscription_file: read } };
    for (const url of ['file://private-folder/1', '//private-folder/1', '\\\\private-folder\\file', 'private-folder/file',
        'file:////private-folder/file', 'file:///%2fprivate-folder/file', 'file:///private-folder?token=value',
        '/tmp/private-folder/file.txt', '/tmp/private-folder/invalid.txt']) {
      const reply = await dispatchMcpRequestBody(JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'add_subscription', arguments: { url } },
      }), session);
      expect(reply).toMatchObject({ result: { isError: true } });
      expect(JSON.stringify(reply)).not.toContain('private-folder');
    }
    expect(read).toHaveBeenCalledTimes(2);
    expect(fetchText).not.toHaveBeenCalled();
    expect(harness.setSecretSpy).not.toHaveBeenCalled();
    expect(harness.getStored()!.subscriptions).toHaveLength(0);
  });

  it('never leaks subscription URLs or path tokens into sub.cache.error or tool reply on fetch failure', async () => {
    const projectA = createEmptyProject('SecretIsolation');
    const harness = createStoreHarness(projectA);
    const session = createMcpSession(() => harness.makeDeps());

    const secretUrl = 'https://secret-airport.example.net/link/mySecretToken123?flag=clash';
    (globalThis as MockHost).__TAURI_MOCK__ = {
      fetchText: async () => {
        throw new Error(`HTTP 503 for ${secretUrl}`);
      },
    };

    const reply = await session.host!.addSubscription!({
      url: secretUrl,
      kind: 'airport',
      name: 'MyAirport',
    });

    const sub = harness.getStored()!.subscriptions[0];
    expect(sub).toBeDefined();
    expect(sub.cache?.error).toBeTruthy();
    expect(sub.cache?.error).not.toContain('secret-airport.example.net');
    expect(sub.cache?.error).not.toContain('mySecretToken123');
    expect(reply).not.toContain('secret-airport.example.net');
    expect(reply).not.toContain('mySecretToken123');
  });

  it('distinguishes JSON parse errors (-32700) from runtime internal errors (-32603, preserving id)', async () => {
    const initial = createEmptyProject('RpcErrors');
    const harness = createStoreHarness(initial);
    const session = createMcpSession(() => harness.makeDeps());

    const parseErr = (await dispatchMcpRequestBody('{not valid json', session)) as {
      id: unknown;
      error?: { code: number };
    };
    expect(parseErr.id).toBeNull();
    expect(parseErr.error?.code).toBe(-32700);

    const brokenSession = {
      ...session,
      context: () => {
        throw new Error('boom https://secret.example.com/token/abc');
      },
    };
    const internalErr = (await dispatchMcpRequestBody(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'req-42',
        method: 'tools/call',
        params: { name: 'get_overview', arguments: {} },
      }),
      brokenSession,
    )) as { id: unknown; error?: { code: number; message: string } };
    expect(internalErr.id).toBe('req-42');
    expect(internalErr.error?.code).toBe(-32603);
    expect(internalErr.error?.message).not.toContain('secret.example.com');
    expect(internalErr.error?.message).not.toContain('abc');
  });

  it('refresh_rulesets populates session cache immediately before React rerender and aborts on project switch', async () => {
    const projectA = createEmptyProject('ProjectA');
    projectA.settings.ruleSets = [
      { id: 'rs-1', name: 'RuleOne', shadowrocketUrl: 'https://rules.example.com/one.list' },
      { id: 'rs-2', name: 'RuleTwo', shadowrocketUrl: 'https://rules.example.com/two.list?sig=secret99' },
    ];
    projectA.routes = [
      {
        id: 'r1',
        name: 'One',
        matches: [{ kind: 'ruleset', ruleSetId: 'rs-1' }],
        target: { kind: 'builtin', name: 'PROXY' },
        enabled: true,
      },
    ];
    const harness = createStoreHarness(projectA);
    const fetchCalls: { url: string; force?: boolean }[] = [];
    const baseDeps = harness.makeDeps();
    const session = createMcpSession(() => ({
      ...baseDeps,
      project: harness.getStored(),
      getCurrentProject: () => harness.getStored(),
      // Intentionally keep React's ruleSetCache empty to verify immediate local mirror sync
      ruleSetCache: {},
      fetchRuleSetContent: async (url, force) => {
        fetchCalls.push({ url, force });
        if (url.includes('two.list')) {
          throw new Error(`HTTP 403 for ${url}`);
        }
        return {
          text: 'DOMAIN-SUFFIX,fresh.example.com\n',
          sha256: 'abc',
          changed: true,
          fetchedAt: new Date().toISOString(),
        };
      },
    }));

    const refreshRes = (await dispatchMcpRequestBody(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'refresh_rulesets', arguments: {} },
      }),
      session,
    )) as { result: { content: { text: string }[]; isError?: boolean } };
    expect(refreshRes.result.isError).not.toBe(true);
    const summary = JSON.parse(refreshRes.result.content[0].text);
    expect(summary.refreshed).toBe(1);
    expect(summary.failed).toHaveLength(1);
    expect(summary.failed[0].error).not.toContain('secret99');
    expect(summary.failed[0].error).not.toContain('rules.example.com');

    // Immediate explain before React rerenders must already see RuleOne's freshly fetched text!
    const explainRes = (await dispatchMcpRequestBody(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'explain', arguments: { query: 'api.fresh.example.com' } },
      }),
      session,
    )) as { result: { content: { text: string }[] } };
    expect(JSON.parse(explainRes.result.content[0].text).route).toBe('One');

    // Now test project switch mid-fetch: must abort and NOT pollute Project B's cache!
    const projectB = createEmptyProject('ProjectB');
    projectB.settings.ruleSets = [
      { id: 'rs-b', name: 'RuleOne', shadowrocketUrl: 'https://rules.example.com/one.list' },
    ];
    const switchHarness = createStoreHarness(projectA);
    const switchDeps = switchHarness.makeDeps();
    const switchSession = createMcpSession(() => ({
      ...switchDeps,
      project: switchHarness.getStored(),
      getCurrentProject: () => switchHarness.getStored(),
      ruleSetCache: {},
      fetchRuleSetContent: async () => {
        // User switches to Project B while fetch is in flight
        switchHarness.setStored(projectB);
        switchHarness.setRendered(projectB);
        return {
          text: 'DOMAIN-SUFFIX,leaked.example.com\n',
          sha256: 'def',
          changed: true,
          fetchedAt: new Date().toISOString(),
        };
      },
    }));

    const abortedRes = (await dispatchMcpRequestBody(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'refresh_rulesets', arguments: { ruleSets: ['RuleOne'] } },
      }),
      switchSession,
    )) as { result: { content: { text: string }[]; isError?: boolean } };
    expect(abortedRes.result.isError).toBe(true);
    expect(abortedRes.result.content[0].text).toContain('项目已切换或关闭');
    // Project B's context cache must stay completely clean (unpolluted by Project A's fetch)
    expect(switchSession.context()?.project.id).toBe(projectB.id);
    expect(switchSession.context()?.cache).toEqual({});

    // Same-millisecond fetchedAt on refresh_rulesets({ force: true }) must NOT evict fresh local mirror
    // in favor of stale deps.ruleSetCache before React commits setRuleSetCache!
    const sameTs = '2026-06-01T00:00:00.000Z';
    const forceHarness = createStoreHarness(projectA);
    const forceDeps = forceHarness.makeDeps();
    const staleCache = {
      'https://rules.example.com/one.list': {
        text: 'DOMAIN-SUFFIX,stale.example.com\n',
        sha256: 'old',
        fetchedAt: sameTs,
      },
    };
    const forceSession = createMcpSession(() => ({
      ...forceDeps,
      project: forceHarness.getStored(),
      getCurrentProject: () => forceHarness.getStored(),
      ruleSetCache: staleCache,
      fetchRuleSetContent: async () => ({
        text: 'DOMAIN-SUFFIX,updated-same-ms.example.com\n',
        sha256: 'new',
        changed: true,
        fetchedAt: sameTs,
      }),
    }));
    const forced = (await dispatchMcpRequestBody(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'refresh_rulesets', arguments: { ruleSets: ['RuleOne'], force: true } },
      }),
      forceSession,
    )) as { result: { content: { text: string }[]; isError?: boolean } };
    expect(forced.result.isError).not.toBe(true);
    expect(forceSession.context()?.cache['https://rules.example.com/one.list']?.text).toBe(
      'DOMAIN-SUFFIX,updated-same-ms.example.com\n',
    );
  });

  it('forwards live UI selection into get_selection and normalizes legacy cached node regions on project load', async () => {
    const { addPolicy, addSubscription } = await import('@shared/model/ops');
    const { normalizeProjectCachedNodeRegions } = await import('../projectStore');

    let proj = createEmptyProject('SelectionAndRegions');
    proj = addSubscription(proj, {
      id: 'sub-hinet',
      name: 'hinet-edge',
      kind: 'landing',
      urlSecretRef: 'sec-hinet',
      cache: {
        fetchedAt: '2026-06-01T00:00:00Z',
        nodes: [{ name: '🇹🇼 HiNet 香港中转', type: 'hy2', region: 'HK' }],
      },
    });
    proj = addPolicy(proj, {
      id: 'pol-ai',
      name: 'AI',
      type: 'select',
      members: [{ kind: 'builtin', name: 'PROXY' }],
    });

    const normalized = normalizeProjectCachedNodeRegions(proj);
    expect(normalized.subscriptions[0].cache?.nodes[0].region).toBe('TW');
    // Idempotent: second call returns the exact same reference
    expect(normalizeProjectCachedNodeRegions(normalized)).toBe(normalized);

    const harness = createStoreHarness(normalized);
    const session = createMcpSession(() => ({
      ...harness.makeDeps(),
      selected: { kind: 'policy', id: 'pol-ai' },
    }));
    const res = (await dispatchMcpRequestBody(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: { name: 'get_selection', arguments: {} },
      }),
      session,
    )) as { result: { content: { text: string }[]; isError?: boolean } };
    expect(res.result.isError).not.toBe(true);
    expect(JSON.parse(res.result.content[0].text)).toEqual({
      selection: { kind: 'policy', kindLabel: '策略组', id: 'pol-ai', name: 'AI' },
      activeLayer: { id: null, name: '全部', mode: 'all' },
      target: 'shadowrocket',
    });
  });
});
