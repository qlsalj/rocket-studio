import { exitNameWarning } from '@shared/model/exitNames';
import { displayNotice } from './displayLabels';
import { useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, X } from 'lucide-react';
import { generateUuid } from '@shared/model/defaults';
import { addPolicy } from '@shared/model/ops';
import { references, replaceReferences } from '@shared/model/routing';
import { validateProject } from '@shared/model/validate';
import type { ExitRef, Project } from '@shared/model/types';
import { buildExitChoices } from './AddRouteModal';
import { getLandingNodesUsedByChains, landingNotice } from './policy/memberOps';

const proxy: ExitRef = { kind: 'builtin', name: 'PROXY' };
type Entry = ReturnType<typeof buildExitChoices>[number];

export function AggregateDialog({
  project,
  sandbox,
  close,
  save,
}: {
  project: Project;
  sandbox: boolean;
  close: () => void;
  save: (id: string, update: (p: Project) => Project, takeover: boolean) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  const [name, setName] = useState('');
  const [query, setQuery] = useState('');
  const [keys, setKeys] = useState<string[]>([]);
  const [takeover, setTakeover] = useState(false);

  const [error, setError] = useState('');
  const used = getLandingNodesUsedByChains(project);
  const choices = buildExitChoices(project).filter(({ ref }) => {
    if (ref.kind === 'node') {
      if (landingNotice(used, ref.node)) return false;
      const node = ref.node;
      return (
        node.kind === 'manual' ||
        project.subscriptions.some((s) => s.id === node.subscriptionId && s.kind === 'landing')
      );
    }
    return ref.kind === 'chain';
  });
  const items = keys.map((k) => choices.find((c) => c.key === k)).filter((v): v is Entry => !!v);
  const visible = choices.filter((c) => c.label.toLowerCase().includes(query.trim().toLowerCase()));
  const fronts = new Set<string>();
  function markFront(ref: ExitRef) {
    if (ref.kind !== 'policy' || fronts.has(ref.policyId)) return;
    fronts.add(ref.policyId);
    for (const m of project.policies.find((g) => g.id === ref.policyId)?.members ?? []) {
      if (m.kind === 'policy') markFront(m);
    }
  }
  project.chains.forEach((c) => markFront(c.via));
  project.policies
    .filter((p) => p.role === 'front')
    .forEach((p) => markFront({ kind: 'policy', policyId: p.id }));
  const usages = references(project, proxy).filter(
    (r) => !r.special && r.kind !== 'via' && !fronts.has(r.key.slice('policy:'.length)),
  );
  const [excluded, setExcluded] = useState<string[]>(() =>
    usages
      .filter((r) =>
        /(?:^|[^a-z])(?:ai|openai|chatgpt|claude|gemini|antigravity)(?:[^a-z]|$)/i.test(r.label),
      )
      .map((r) => r.key),
  );
  const selected = usages.filter((r) => !excluded.includes(r.key));
  const seed = items[0]?.label.replace(/^[^\p{L}\p{N}]+/u, '').split(/\s+/)[0];
  const suggestion = seed && items.every((c) => c.label.includes(seed)) ? seed + ' 自动' : '聚合出口';
  function move(i: number, offset: number) {
    const next = [...keys];
    [next[i], next[i + offset]] = [next[i + offset], next[i]];
    setKeys(next);
  }
  function submit() {
    const warning = exitNameWarning(name.trim() || suggestion);
    if (warning) return setError(warning);
    const id = generateUuid();
    const update = (p: Project) => {
      const next = addPolicy(p, {
        id,
        name: name.trim() || suggestion,
        type: 'fallback',
        role: 'exit',
        members: items.map((c) => c.ref),
      });
      const issue = validateProject(next).find((i) => i.ref.id === id && i.severity === 'error');
      if (issue) throw new Error(issue.message);
      return takeover && !sandbox
        ? replaceReferences(
            next,
            proxy,
            { kind: 'policy', policyId: id },
            selected.map((r) => r.key),
          )
        : next;
    };
    try {
      update(project);
      save(id, update, takeover);
      close();
    } catch (e) {
      setError((e as Error).message);
    }
  }
  return (
    <dialog
      ref={ref}
      role="dialog"
      aria-label="设置主备线路"
      onCancel={close}
      className="m-auto w-[720px] max-w-[94vw] rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[13px] text-[var(--text-primary)] shadow-2xl backdrop:bg-black/30"
    >
      <div className="flex max-h-[88vh] flex-col gap-4 overflow-y-auto p-5 accent-[var(--accent)]">
        <header className="flex items-center justify-between">
          <strong className="text-base">设置主备线路</strong>
          <button aria-label="关闭" onClick={close}>
            <X size={17} />
          </button>
        </header>
        <label className="flex items-center gap-3">
          卡片名称
          <input
            className="rw-select flex-1"
            placeholder={suggestion}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <div className="grid grid-cols-2 gap-5">
          <div>
            <input
              placeholder="搜索线路或落地节点"
              className="rw-select mb-2 w-full"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <div className="h-64 overflow-auto">
              {!visible.length && <p className="mt-3 text-[var(--text-muted)]">没有可用的线路或落地节点</p>}
              {visible.map((c) => (
                <label
                  key={c.key}
                  className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-2 hover:bg-[var(--bg-subtle)]"
                >
                  <input
                    type="checkbox"
                    checked={keys.includes(c.key)}
                    onChange={(e) =>
                      setKeys(e.target.checked ? [...keys, c.key] : keys.filter((k) => k !== c.key))
                    }
                  />
                  <span className="truncate" title={c.label}>
                    {c.label}
                  </span>
                  <span className="ml-auto shrink-0 text-xs text-[var(--text-muted)]">
                    {c.ref.kind === 'chain' ? '中转线路' : '直连'}
                  </span>
                </label>
              ))}
            </div>
          </div>
          <div className="min-w-0 rounded-lg bg-[var(--bg-app)] p-3">
            <strong>故障转移 · {items.length}</strong>
            <p className="mb-2 mt-1 text-xs text-[var(--text-muted)]">
              首项主用，连接失败时按顺序切换。
            </p>
            <div className="max-h-56 overflow-auto">
              {items.map((c, i) => (
                <div
                  key={c.key}
                  className="flex items-center gap-2 border-b border-[var(--border-subtle)] py-2"
                >
                  <span className="text-xs text-[var(--accent)]">{i + 1}</span>
                  <span className="min-w-0 flex-1 truncate" title={c.label}>
                    {c.label}
                  </span>
                  <button
                    title="上移"
                    disabled={!i}
                    className="disabled:opacity-25"
                    onClick={() => move(i, -1)}
                  >
                    <ArrowUp size={14} />
                  </button>
                  <button
                    title="下移"
                    disabled={i === items.length - 1}
                    className="disabled:opacity-25"
                    onClick={() => move(i, 1)}
                  >
                    <ArrowDown size={14} />
                  </button>
                  <button title="移除" onClick={() => setKeys(keys.filter((k) => k !== c.key))}>
                    <X size={14} />
                  </button>
                </div>
              ))}
            </div>
          </div>
        </div>
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={takeover}
            disabled={!sandbox && !usages.length}
            onChange={(e) => setTakeover(e.target.checked)}
          />
          {sandbox
            ? '设为默认线路，应用草稿后生效'
            : usages.length
              ? '设为默认线路 · 已选 ' + selected.length + ' 处'
              : '暂无可替换的线路'}
        </label>
        {takeover && !sandbox && (
          <div className="grid max-h-32 shrink-0 grid-cols-2 gap-2 overflow-y-auto rounded-lg bg-[var(--bg-app)] p-3 text-xs">
            {usages.map((r) => (
              <label className="flex items-center gap-2" key={r.key}>
                <input
                  type="checkbox"
                  checked={!excluded.includes(r.key)}
                  onChange={(e) =>
                    setExcluded(
                      e.target.checked ? excluded.filter((k) => k !== r.key) : [...excluded, r.key],
                    )
                  }
                />
                <span className="truncate">
                  {r.kind === 'final' ? '其他' : r.label} ·{' '}
                  {{ first: '首选', other: '备选', route: '分流', final: 'FINAL', via: '前置' }[r.kind]}
                </span>
              </label>
            ))}
          </div>
        )}
        {error && (
          <p role="alert" className="text-[var(--danger)]">
            {displayNotice(error)}
          </p>
        )}
        <footer className="flex items-center justify-end gap-4 border-t border-[var(--border-subtle)] pt-4">
          {items.length < 2 && (
            <span className="mr-auto text-xs text-[var(--text-muted)]">至少勾选两条线路</span>
          )}
          <button onClick={close}>取消</button>
          <button
            className="ld-primary"
            disabled={
              items.length < 2 || items.length !== keys.length || (takeover && !sandbox && !selected.length)
            }
            onClick={submit}
          >
            创建主备线路
          </button>
        </footer>
      </div>
    </dialog>
  );
}
