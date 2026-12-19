import { exceptionLabel } from '@shared/model/routeException';
import { trafficPath } from './trafficPath';
import { withFlags } from './trafficFlags';
import { TrafficTooltip } from './TrafficTooltip';
import { DnsFailure, needsTestLookup } from './TesterDns';
import { testWithDns } from '@shared/analysis/testDns';
import type { MatchTraceResult } from '@shared/types';
import { resolveTestHost, type DnsProvider } from '@/lib/testDns';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import './domainChecks.css';
import { Star } from 'lucide-react';
import { missingForTest, possibleCnDirect, type buildTesterContext } from '@shared/analysis/tester';
import { testRuleMatch } from '@shared/matcher';
import { primaryPath } from '@shared/model/routing';
import type { Project } from '@shared/model/types';

const domains: Record<string, string[]> = {
  '常用': ['chatgpt.com', 'claude.ai', 'gemini.google.com', 'cloudcode-pa.googleapis.com', 'www.google.com', 'www.youtube.com', 'github.com', 'raw.githubusercontent.com', 'pages.github.io', 'x.com', 'pbs.twimg.com', 'www.bilibili.com'],
  'AI': ['chatgpt.com', 'openai.com', 'sora.com', 'anthropic.com', 'api.openai.com', 'auth.openai.com', 'cdn.oaistatic.com', 'claude.ai', 'api.anthropic.com', 'api2.cursor.sh', 'api.githubcopilot.com', 'www.perplexity.ai', 'grok.com', 'openrouter.ai', 'chat.deepseek.com'],
  'Gemini / AGY': ['gemini.google.com', 'aistudio.google.com', 'generativelanguage.googleapis.com', 'geminiweb-pa.clients6.google.com', 'antigravity.google', 'antigravity-pa.googleapis.com', 'antigravity-unleash.goog', 'cloudcode-pa.googleapis.com', 'daily-cloudcode-pa.googleapis.com', 'daily-cloudcode-pa.sandbox.googleapis.com', 'cloudaicompanion.googleapis.com', 'notebooklm.google.com', 'accounts.google.com', 'oauth2.googleapis.com'],
  '开发': ['github.com', 'api.github.com', 'raw.githubusercontent.com', 'pages.github.io', 'objects.githubusercontent.com', 'registry.npmjs.org', 'pypi.org', 'registry-1.docker.io', 'dash.cloudflare.com', 'vercel.com', 'stackoverflow.com'],
  '社交': ['x.com', 'pbs.twimg.com', 'video.twimg.com', 't.me', 'web.telegram.org', 'discord.com', 'signal.org', 'medium.com', 'quora.com', 'cdn.discordapp.com', 'www.instagram.com', 'www.reddit.com', 'web.whatsapp.com'],
  '影音': ['www.youtube.com', 'i.ytimg.com', 'redirector.googlevideo.com', 'www.netflix.com', 'www.disneyplus.com', 'open.spotify.com', 'www.twitch.tv', 'www.tiktok.com', 'www.bilibili.com'],
  '加密货币': ['coinbase.com', 'www.okx.com', 'binance.com', 'crypto.com'],
  '其他': ['www.google.com', 'www.bing.com', 'bing.com', 'www.apple.com', 'icloud.com', 'login.microsoftonline.com', 'www.paypal.com', 'store.steampowered.com', 'www.baidu.com', 'baidu.com', 'www.taobao.com', 'www.qq.com', '192.168.1.1', '1.1.1.1'],
};
const categoryByDomain = new Map(Object.entries(domains)
  .flatMap(([name, list]) => list.map(domain => [domain, name] as const)));
const categories = ['全部', ...Object.keys(domains), '已保存'];
const accents: Record<string, string> = {
  AI: '#e44e60', 'Gemini / AGY': '#4087ee', '社交': '#a762d5', '开发': '#0e9987',
  '影音': '#dd6c30', '加密货币': '#c28a12',
};
type Context = ReturnType<typeof buildTesterContext>;

export function simulate(project: Project, ctx: Context, domain: string,
  hit = testRuleMatch(ctx.parsedConfig, domain, ctx.lineCache, {}, undefined, false)) {
  const possible = possibleCnDirect(ctx, hit);
  if (possible) return {
    path: possible.label, route: possible.route, hops: [],
    summary: { label: '可能直连', via: '' }, missing: missingForTest(ctx.ruleMetas, hit.uncertainRules),
  };
  const index = hit.matchedRuleIndex ?? Infinity;
  const meta = ctx.ruleMetas[index - 1];
  const matched = project.routes.find(r => r.id === meta?.routeId);
  const ref = meta?.isFinal ? project.final : matched?.target;
  const steps = ref ? primaryPath(project, ref) : [];
  const path = steps.map(s => s.label + (s.dynamic ? '（' + (s.note ?? '动态') + '）' : '')).join(' → ') || hit.policyChain.join(' → ') || '未命中';
  const exception = matched?.exceptionOf ? exceptionLabel(matched, project.routes.find(r => r.id === matched.exceptionOf)) : undefined;
  const route = meta?.isFinal ? '其他' : [exception?.fullName ?? meta?.routeName, meta?.ruleSetName].filter(Boolean).join(' · ');
  // Keep saved paths stable when only the presentation changes.
  const hops = ref ? trafficPath(project, ref) : [];
  const summary = {
    label: hops.at(-1)?.label ?? '无法确定线路',
    via: hops.slice(0, -1).map(s => s.label).join(' → '),
  };
  return { path, route, hops, summary, missing: missingForTest(ctx.ruleMetas, hit.uncertainRules) };
}

type Saved = Record<string, string>;
function readSaved(key: string): Saved {
  try {
    const data = JSON.parse(localStorage.getItem(key) ?? '{}');
    return Object.fromEntries(Object.entries(data).filter(([host, value]) => /^[a-z0-9._:-]+$/i.test(host) && typeof value === 'string')) as Saved;
  } catch { return {}; }
}

export function DownloadMissing({ files, download }: {
  files: ReturnType<typeof missingForTest>;
  download?: (url: string) => Promise<unknown>;
}) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(0);
  if (!files.length) return null;
  const unique = [...new Map(files.map(f => [f.url, f])).values()];
  const names = unique.map(f => f.name);
  return <div role="status" className="flex items-center justify-between gap-3 rounded-lg border border-[var(--warning)]/30 bg-[var(--warning)]/5 px-3 py-2 text-xs">
    <div className="min-w-0" title={names.join('、')}>
      <div className="font-medium">规则集未下载，可能命中「{names.slice(0, 2).join('」、「')}」{names.length > 2 ? '等 ' + names.length + ' 个规则集' : ''}</div>
      <div className="mt-1 text-[var(--text-muted)]">{failed ? failed + ' 个下载失败，可重试。' : '下载后自动重新判断分流。'}</div>
    </div>
    {download && <button type="button" className="shrink-0 rounded-md bg-[var(--accent)] px-3 py-1.5 text-white disabled:opacity-60"
      disabled={busy} onClick={async () => {
        setBusy(true);
        setFailed(0);
        const results = await Promise.allSettled(unique.map(f => download(f.url)));
        setFailed(results.filter(r => r.status === 'rejected').length);
        setBusy(false);
      }}>{busy ? '下载中…' : failed ? '重试下载' : '一键下载'}</button>}
  </div>;
}

type DomainResult = ReturnType<typeof simulate> & { pending?: boolean; dnsError?: string; dnsReason?: string };

export function DomainChecks({ project, ctx, query, host, onPick, target, download, provider, activeHit, pending }: {
  provider: DnsProvider; activeHit: MatchTraceResult | null; pending: boolean;
  download?: (url: string) => Promise<unknown>;
  target: string; project: Project; ctx: Context; query: string; host: string | null; onPick: (value: string) => void;
}) {
  const key = 'rocket.domainChecks.' + project.id + '.' + target;
  const [category, setCategory] = useState('常用');
  const [saved, setSaved] = useState(() => readSaved(key));
  const [storageError, setStorageError] = useState(false);
  const [batchResults, setResults] = useState<Record<string, DomainResult>>({});
  const retryBatch = useRef<(domain: string) => void>(() => {});
  const list = useMemo(() => {
    if (category === '已保存') return Object.keys(saved);
    if (category === '全部') return [...new Set([...categoryByDomain.keys(), ...Object.keys(saved)])];
    return domains[category];
  }, [category, saved]);
  const candidate = host ?? query;
  const custom = /^[a-z0-9._:-]+$/i.test(candidate) && /[.:]/.test(candidate) ? candidate : null;
  // A single test already runs in the parent. Never resolve hidden or saved rows
  // in the background, and save the exact displayed verdict after DNS completes.
  const results = useMemo<Record<string, DomainResult>>(() => custom && activeHit
    ? { [custom]: { ...simulate(project, ctx, query, activeHit), pending } }
    : batchResults, [custom, activeHit, project, ctx, query, pending, batchResults]);
  useEffect(() => {
    if (query) return;
    setResults({});
    let active = true;
    const local = [...list];
    const queue: { domain: string; initial: MatchTraceResult }[] = [];
    function publish(domain: string, result: DomainResult) {
      if (active) setResults(prev => ({ ...prev, [domain]: result }));
    }
    async function resolve(domain: string, initial: MatchTraceResult, retry = false) {
      const { hit, dnsError, dnsReason } = await testWithDns(ctx, domain, resolveTestHost, {
        initial, includeShadowed: false, retry,
      });
      if (active) publish(domain, { ...simulate(project, ctx, domain, hit), dnsError, dnsReason });
    }
    const evaluate = (domain: string, retry = false) => {
      const initial = testRuleMatch(ctx.parsedConfig, domain, ctx.lineCache, {}, undefined, false);
      const pending = needsTestLookup(ctx, initial);
      publish(domain, { ...simulate(project, ctx, domain, initial), pending });
      if (!pending) return;
      if (retry) void resolve(domain, initial, true);
      else queue.push({ domain, initial });
    };
    retryBatch.current = domain => evaluate(domain, true);
    async function worker() {
      while (active && queue.length) {
        const job = queue.shift()!;
        await resolve(job.domain, job.initial);
      }
    }
    let timer: number;
    function fill() {
      const domain = local.shift();
      if (domain) {
        evaluate(domain);
        timer = window.setTimeout(fill, 0);
        return;
      }
      // Let the local table paint and avoid firing a batch while the user is
      // focusing the search box to type a specific name.
      timer = window.setTimeout(() => {
        for (let i = 0; i < 4; i++) void worker();
      }, 400);
    }
    timer = window.setTimeout(fill, 0);
    return () => { active = false; window.clearTimeout(timer); };
  }, [ctx, list, project, provider, query]);

  function bookmark(domain: string, reset = false) {
    const next = { ...saved };
    if (Object.hasOwn(next, domain) && !reset) delete next[domain];
    else if (results[domain] && !results[domain].missing.length) next[domain] = results[domain].path;
    try { localStorage.setItem(key, JSON.stringify(next)); setStorageError(false); }
    catch { setStorageError(true); }
    setSaved(next);
  }
  const star = (domain: string) => {
    const pinned = Object.hasOwn(saved, domain);
    return <button type="button" className="shrink-0 rounded p-1.5 hover:bg-[var(--bg-subtle)] disabled:opacity-40"
      aria-label={(pinned ? '取消保存 ' : '保存 ') + domain}
      title={pinned ? '取消保存' : '保存域名和当前路径，方便以后对比'} aria-pressed={pinned}
      disabled={!pinned && (!results[domain] || results[domain].pending || !!results[domain].missing.length)} onClick={() => bookmark(domain)}>
      <Star size={14} fill={pinned ? 'currentColor' : 'none'} className={pinned ? 'text-[var(--warning)]' : 'text-[var(--text-muted)]'}/>
    </button>;
  };
  const changed = (d: string) => Object.hasOwn(saved, d) && results[d] && !results[d].pending && !results[d].dnsError && !results[d].missing.length && saved[d] !== results[d].path;
  const count = Object.keys(saved).filter(changed).length;
  return <div className="space-y-2">
    {storageError && <p role="alert">本地存储不可用，本次修改仅在当前面板保留。</p>}
    {query ? <div className="flex items-center gap-2">
      <button type="button" className="text-[var(--accent)]" onClick={() => onPick('')}>‹ 返回域名列表</button>
      {custom && <div className="ml-auto flex items-center">{Object.hasOwn(saved, custom) ? '已保存' : '保存路径'}{star(custom)}</div>}
    </div> : <>
      <div className="flex flex-wrap gap-1">{categories.map(c =>
        <button key={c} type="button" aria-pressed={c === category} onClick={() => setCategory(c)}
          className={'rounded-md px-2 py-1.5 font-medium ' + (c === category ? 'bg-[var(--accent-soft)] text-[var(--accent)]' : 'text-[var(--text-muted)] hover:bg-[var(--bg-subtle)]')}>
          {c}{c === '已保存' && count > 0 ? ' · ' + count + ' 变化' : ''}
        </button>)}</div>
      <p className="text-[11px] leading-5 text-[var(--text-muted)]">点击域名查看完整路径。</p>
      <DownloadMissing files={list.flatMap(d => results[d]?.missing ?? [])} download={download} />
      {!list.length ? <p className="p-3 text-center">还没有保存的域名</p> : (
        <div className="domain-results">
          <table aria-label="域名分流预测">
            <colgroup><col style={{ width: '34%' }}/><col style={{ width: '14%' }}/>
              <col style={{ width: '21%' }}/><col style={{ width: '31%' }}/></colgroup>
            <thead><tr><th>域名 · {list.length}</th><th>分类</th><th>命中分流</th><th>预计线路</th></tr></thead>
            <tbody>{list.map(d => {
              const result = results[d];
              const missing = result?.missing[0];
              const tag = categoryByDomain.get(d) ?? '自定义';
              return <tr key={d} onClick={() => onPick(d)}>
                <th scope="row">
                  <div className="flex items-center gap-1">
                    <span onClick={e => e.stopPropagation()}>{star(d)}</span>
                    <button type="button" className="break-all text-left font-semibold" onClick={e => {
                      e.stopPropagation();
                      onPick(d);
                    }}>{d}</button>
                  </div>
                </th>
                <td><span className="domain-category" style={{ '--tag': accents[tag] ?? 'var(--text-muted)' } as React.CSSProperties}>{tag}</span></td>
                <td title={missing ? result.missing.map(f => f.name).join('、') : undefined}>
                  {missing ? <span className="text-[var(--warning)]">规则集未下载</span> : result ? result.route ?? '未命中' : '…'}
                  {!missing && result?.pending && <span className="ml-1 text-[11px] text-[var(--text-muted)]">核对 IP…</span>}
                  {!missing && result?.dnsError && <DnsFailure error={result.dnsError} reason={result.dnsReason}
                    onRetry={() => retryBatch.current(d)} />}
                </td>
                <td>
                  {missing ? <span>可能命中「{missing.route}」{result.missing.length > 1 ? '等' : ''}</span> :
                  <TrafficTooltip hops={result?.hops ?? []}>{withFlags(result?.summary.label ?? '推演中…')}
                    {result?.summary.via && <span className="block text-[11px] text-[var(--text-muted)]">{withFlags(result.summary.via)}</span>}</TrafficTooltip>}
                  {changed(d) && <div className="mt-1 text-[var(--warning)]">
                    原为 {withFlags(saved[d])} <button type="button" onClick={e => {
                      e.stopPropagation();
                      bookmark(d, true);
                    }} className="underline">保存新路径</button>
                  </div>}
                </td>
              </tr>;
            })}</tbody>
          </table>
        </div>
      )}
    </>}
  </div>;
}
