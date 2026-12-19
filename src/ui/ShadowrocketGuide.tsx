import { Copy } from 'lucide-react';
import type { CompileShadowrocketResult } from '@shared/compile/shadowrocket';
import type { ChecklistItem } from '@shared/model/types';
import { showToast } from '@/lib/projectStore';

type GuideData = Pick<CompileShadowrocketResult, 'checklist'>;
const heading = '需在 Shadowrocket 中完成以下设置';
const reminder = 'Shadowrocket 配置文件不支持写入链式代理，仅需设置一次。';
const hideLinks = (text: string) => text.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s「」]+/gi, '（链接已隐藏）');

export function checklistItemKey(item: ChecklistItem): string {
  if (item.kind === 'add-subscription') return `sub:${item.subscriptionName}`;
  return `via:${item.landingNodeName}=>${item.viaName}`;
}

function manualStep(item: ChecklistItem) {
  if (item.kind === 'add-subscription') return `在首页添加同名订阅「${hideLinks(item.subscriptionName)}」（已有可跳过）`;
  return item.viaName === 'DIRECT'
    ? `${hideLinks(item.landingNodeName)}：清除「代理通过」，使用直连`
    : `${hideLinks(item.landingNodeName)}：代理通过 → ${hideLinks(item.viaName)}`;
}

export function manualStepsText({ checklist }: GuideData): string {
  if (!checklist.length) return '';
  return [
    heading,
    ...checklist.map((item, i) => `${i + 1}. ${manualStep(item)}`),
    ...(checklist.some(item => item.kind === 'proxy-via') ? [reminder] : []),
  ].join('\n');
}

function guideLines({ checklist }: GuideData) {
  const lines: string[] = [];
  if (checklist.some(item => item.kind === 'add-subscription')) {
    lines.push('先在 Shadowrocket 首页添加以下订阅，名称须与项目一致。限时订阅请在开放时添加或刷新。');
  }
  lines.push('在 Shadowrocket 的「配置」页导入并启用配置。');
  if (checklist.some(item => item.kind === 'proxy-via')) {
    lines.push('点首页节点旁的 ⓘ，设置「代理通过」并保存。');
  }
  return lines;
}

function itemLabel(item: ChecklistItem) {
  if (item.kind === 'add-subscription') return item.subscriptionName;
  return item.text || `${item.landingNodeName} → ${item.viaName === 'DIRECT' ? '直连（不设前置）' : item.viaName}`;
}

export function guideText(data: GuideData) {
  return hideLinks(['Shadowrocket 导入指南', ...guideLines(data),
    ...data.checklist.map(item => '· ' + itemLabel(item))].join('\n'));
}

async function copyGuide(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    showToast({ message: '已复制设置步骤，不含订阅链接', variant: 'success' });
  } catch {
    showToast({ message: '复制失败', variant: 'error' });
  }
}

export function ShadowrocketGuide({ data }: { data: GuideData }) {
  if (!data.checklist.length) return null;
  return (
    <section aria-label={heading} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-4 py-3">
      <div className="flex items-center justify-between gap-3">
        <h3 className="font-semibold">{heading}</h3>
        <button type="button" onClick={() => void copyGuide(manualStepsText(data))}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-lg px-1.5 py-1 text-xs text-[var(--accent)] hover:bg-[var(--bg-subtle)]">
          <Copy size={13} />复制
        </button>
      </div>
      <ol className="mt-2 list-decimal space-y-1.5 pl-5 leading-5 [overflow-wrap:anywhere] marker:text-[var(--text-muted)]">
        {data.checklist.map((item, index) => (
          <li className="pl-1" key={checklistItemKey(item) + index}>{manualStep(item)}</li>
        ))}
      </ol>
      {data.checklist.some(item => item.kind === 'proxy-via') && (
        <p className="mt-3 text-xs leading-5 text-[var(--text-muted)]">{reminder}</p>
      )}
    </section>
  );
}

export function ShadowrocketGuideDetails({ data, checked, onToggle, onCopyLink, canCopyLink }: {
  data: GuideData;
  checked: Record<string, boolean>;
  onToggle: (item: ChecklistItem) => void;
  onCopyLink: (name: string) => void;
  canCopyLink: (name: string) => boolean;
}) {
  const total = data.checklist.length;
  const done = data.checklist.filter(item => checked[checklistItemKey(item)]).length;
  return (
    <section className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-3">
      <div className="flex items-center justify-between gap-3">
        <h3 className="font-semibold">导入指南{total > 0 && <span className="ml-2 text-xs font-normal text-[var(--text-muted)]">已完成 {done} / {total}</span>}</h3>
        <button type="button" onClick={() => void copyGuide(guideText(data))}
          className="inline-flex shrink-0 items-center gap-1.5 text-xs text-[var(--accent)]">
          <Copy size={13} />复制指南
        </button>
      </div>
      <div className="space-y-1 text-xs leading-5 text-[var(--text-muted)] [overflow-wrap:anywhere]">
        {guideLines(data).map(line => <p key={line}>{hideLinks(line)}</p>)}
      </div>
      {data.checklist.map((item, index) => {
        const key = checklistItemKey(item);
        return (
          <div key={key + index} className="flex items-center gap-3">
            <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 py-0.5 [overflow-wrap:anywhere]">
              <input type="checkbox" className="size-3.5 shrink-0 accent-[var(--accent)]"
                checked={!!checked[key]} onChange={() => onToggle(item)} />
              <span className={checked[key] ? 'text-[var(--text-muted)] line-through' : ''}>{hideLinks(itemLabel(item))}</span>
            </label>
            {item.kind === 'add-subscription' && canCopyLink(item.subscriptionName) && (
              <button type="button" className="shrink-0 text-xs text-[var(--accent)]"
                onClick={() => onCopyLink(item.subscriptionName)}>复制链接</button>
            )}
          </div>
        );
      })}
    </section>
  );
}
