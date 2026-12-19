import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { createEmptyProject } from '@shared/model/defaults';
import { createSandboxBoard } from '@shared/model/layerDraft';
import { addChain, addPolicy, addRoute, addSubscription, updateChain, updatePolicy } from '@shared/model/ops';
import type { ExitRef } from '@shared/model/types';
import { InspectorPanel } from '../InspectorPanel';
import { LineRoutes } from '../LineRoutes';
import { NoteIcon, NoteTooltipContent } from '../Notes';
import { RouteDrawer } from '../RouteDrawer';
import { RuleTesterPanel } from '../RuleTesterPanel';
import { saveDrawerRoute, type DrawerRules } from '../routeDrawerModel';
import { changeStudioProject, studioView } from '../studioDraft';

const noop = () => {};
const direct: ExitRef = { kind: 'builtin', name: 'DIRECT' };
const rules: DrawerRules = {
  matches: [{ kind: 'rule', type: 'DOMAIN', value: 'example.org' }],
  additions: [],
};
function fixture() {
  let p = addSubscription(createEmptyProject(), { id: 'sub', name: 'VPS', kind: 'landing', urlSecretRef: 'ref' });
  p = addPolicy(p, { id: 'g', name: '入口', type: 'fallback', members: [direct] });
  p = addChain(p, { id: 'c', name: '落地', via: { kind: 'policy', policyId: 'g' },
    landing: { kind: 'sub', subscriptionId: 'sub', nodeName: 'VPS' } });
  p = updatePolicy(p, 'g', { note: '故障切换' });
  p = updateChain(p, 'c', { note: '住宅网络' });
  return addRoute(p, { id: 'r', name: '示例', enabled: true, matches: rules.matches, target: direct, note: '下载直连' });
}

describe('user-editable notes', () => {
  it('creates, updates, preserves untouched notes, and explicitly clears an existing note', () => {
    const note = '允许用户编辑超出四十字的说明。'.repeat(4) + '\n第二行';
    const p = saveDrawerRoute(createEmptyProject(), null, '示例', rules, direct, false, note);
    const id = p.routes[0].id;
    expect(p.routes[0].note).toBe(note);
    const renamed = saveDrawerRoute(p, id, '改名', rules, direct);
    expect(renamed.routes[0].note).toBe(note);
    const updated = saveDrawerRoute(renamed, id, '改名', rules, direct, false, '新说明');
    expect(updated.routes[0].note).toBe('新说明');
    expect(saveDrawerRoute(updated, id, '改名', rules, direct, false, '新说明')).toBe(updated);
    expect(saveDrawerRoute(updated, id, '改名', rules, direct, false, '  ').routes[0].note).toBeUndefined();
  });

  it('allows editing in all three inspectors and the drawer, with no forced length limit', () => {
    const project = fixture();
    for (const [kind, id, note] of [['route', 'r', '下载直连'], ['policy', 'g', '故障切换'], ['chain', 'c', '住宅网络']] as const) {
      const html = renderToStaticMarkup(<InspectorPanel project={project} selected={{ kind, id }} secrets={{}}
        onSelect={noop} onSetSecret={async () => {}} onChangeProject={noop} onRequestDeleteChain={noop} />);
      expect(html).toContain('aria-label="说明"');
      expect(html).toContain(note + '</textarea>');
    }
    const drawer = renderToStaticMarkup(<RouteDrawer project={project} routeId="r" cache={{}}
      target="shadowrocket" onChange={noop} onClose={noop} onAdvanced={noop} />);
    expect(drawer).toMatch(/aria-label="说明"[^>]*>下载直连<\/textarea>/);
    expect(drawer).not.toMatch(/<textarea[^>]*maxlength/i);
  });

  it('puts the current note before chip details and keeps the edit icon note-only', () => {
    const note = 'Steam 下载直连\n保留其他例外';
    const details = 'Steam 的例外\n部分规则已被上方规则覆盖\n规则集：Steam';
    const chip = renderToStaticMarkup(<NoteTooltipContent text={note} chipDetails={details} />);
    expect(chip.startsWith(note)).toBe(true);
    expect(chip).toContain(details);
    expect(renderToStaticMarkup(<NoteTooltipContent text={note} />)).toBe(note);
    expect(renderToStaticMarkup(<NoteIcon text=" " chipDetails={details} />)).toBe('');
  });

  it('keeps tooltip text and includes only the matched route note in the verdict', () => {
    expect(renderToStaticMarkup(<NoteIcon text="   " />)).toBe('');
    const project = fixture();
    const table = renderToStaticMarkup(<LineRoutes project={project} main={project} draft={false}
      onChange={noop} onCloseSearch={noop} onEdit={noop} onSelect={noop} />);
    expect(table).toContain('aria-label="编辑说明：下载直连"');
    const verdict = (query: string) => renderToStaticMarkup(<RuleTesterPanel project={project} previewTarget="shadowrocket" secrets={{}}
      ruleSetCache={{}} testerQuery={query} onTesterQueryChange={noop} onOpenRuleSetBrowser={noop} onSelect={noop}/>);
    expect(verdict('example.org')).toMatch(/命中分流「示例」.*>下载直连<\/span>/);
    expect(verdict('example.net')).not.toContain('下载直连');
  });

  it('keeps draft-only note edits separate from main', () => {
    const p = createSandboxBoard(fixture(), { id: 'd', name: '草稿' });
    const next = changeStudioProject(p, 'd', view => saveDrawerRoute(view, 'r', '示例', rules, direct, false, '草稿说明'));
    expect(next.routes[0].note).toBe('下载直连');
    expect(studioView(next, 'd').routes[0].note).toBe('草稿说明');
    const cleared = changeStudioProject(next, 'd', view => saveDrawerRoute(view, 'r', '示例', rules, direct, false, ''));
    expect(studioView(cleared, 'd').routes[0].note).toBeUndefined();
    expect(cleared.routes[0].note).toBe('下载直连');
  });
});
