import { displayNotice } from './displayLabels';
import { applySandboxToMain, previewApplySandbox } from '@shared/model/layerDraft';
import { missingForTest, possibleCnDirect } from '@shared/analysis/tester';
import { DomainChecks, DownloadMissing } from './DomainChecks';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  CheckCircle2,
  ExternalLink,
  FlaskConical,
  Globe,
  HelpCircle,
  Loader2,
  Play,
  Radar,
  Search,
  ShieldAlert,
  X,
} from 'lucide-react';
import { buildTesterContext } from '@shared/analysis/tester';
import { parseTestQuery } from '@shared/matcher';
import type {
  CompileTarget,
  ExitRef,
  Project,
  Route,
  RuleSetEntry,
} from '@shared/model/types';
import type { ExitProbeResult, NodePoolItem, UncertainRuleNote } from '@shared/types';
import type { RuleSetCacheMap } from '@/lib/projectStore';
import { probeExitIp, toTauriCommandError } from '@/lib/tauri';
import type { RuleSetBrowserTarget, SelectedObject } from './types';
import { splitSameRouteHits } from './testerShadow';
import { hitReason, ruleSetSource } from './testerPresentation';
import { pathVerdict, trafficPath } from './trafficPath';
import { NoteIcon } from './Notes';
import { TrafficPathBar } from './TrafficPathBar';
import { withFlags } from './trafficFlags';
import { getDnsProvider, setDnsProvider, type DnsProvider } from '@/lib/testDns';
import { DnsFailure, useTestAnswer } from './TesterDns';

function ResultDetails({ children }: { children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return <div className="space-y-2">
    <button type="button" aria-expanded={open} onClick={() => setOpen(v => !v)}
      className="inline-flex items-center gap-1 py-1 font-medium text-[var(--text-muted)] hover:text-[var(--accent)]">
      详情 <ChevronDown aria-hidden="true" size={14} className={open ? 'rotate-180' : ''} />
    </button>
    {open && children}
  </div>;
}

export interface DnsLookupState {
  host: string;
  ips: string[];
  error?: string;
}

/**
 * Extracts and normalizes a domain hostname from a rule-tester query using the
 * exact same parser as `testRuleMatch`. Returns `null` for empty inputs or IP literals.
 */
export function extractNormalizedDomainHost(rawQuery: string): string | null {
  const trimmed = rawQuery.trim();
  if (!trimmed) return null;
  const parsed = parseTestQuery(trimmed);
  if (parsed.type !== 'domain' || !parsed.host) return null;
  return parsed.host;
}

export function normalizeDnsHost(rawHost: string): string {
  return rawHost.trim().toLowerCase().replace(/\.+$/, '');
}

/**
 * True only when the query parses as a domain whose normalized host equals `dnsResult.host`
 * exactly (never substring matching like `notexample.com` or URL path containing `example.com`).
 */
export function matchesDnsResultHost(
  rawQuery: string,
  dnsResult: DnsLookupState | null,
): boolean {
  if (!dnsResult) return false;
  const queryHost = extractNormalizedDomainHost(rawQuery);
  const resultHost = normalizeDnsHost(dnsResult.host);
  return Boolean(queryHost && resultHost && queryHost === resultHost);
}

/**
 * Returns cached resolved IPs only when `dnsResult` succeeded with non-empty IPs
 * and its normalized host matches the query's parsed domain host exactly.
 */
export function getReusableDnsIps(
  rawQuery: string,
  dnsResult: DnsLookupState | null,
): string[] | undefined {
  if (!dnsResult || dnsResult.error || dnsResult.ips.length === 0) return undefined;
  return matchesDnsResultHost(rawQuery, dnsResult) ? dnsResult.ips : undefined;
}

export interface RuleTesterPanelProps {
  onDownloadRuleSet?: (url: string) => Promise<unknown>;
  simulation?: { main: Project; boardId: string };
  project: Project;
  secrets: Record<string, string>;
  previewTarget: CompileTarget;
  ruleSetCache: RuleSetCacheMap;
  testerQuery: string;
  onTesterQueryChange: (q: string) => void;
  onSelect: (sel: SelectedObject) => void;
  onOpenRuleSetBrowser: (target: RuleSetBrowserTarget) => void;
  /** When embedded inside TopRuleTester, the top bar already renders the query input. */
  hideInput?: boolean;
}

export const RuleTesterPanel: React.FC<RuleTesterPanelProps> = ({
  project: draftProject,
  simulation,
  onDownloadRuleSet,
  secrets,
  previewTarget,
  ruleSetCache,
  testerQuery,
  onTesterQueryChange,
  onSelect,
  onOpenRuleSetBrowser,
  hideInput = false,
}) => {
  const preference = 'rocket.simulation.' + draftProject.id + '.' + simulation?.boardId;
  const [simulateBoard, setSimulateBoard] = useState<string | null>(() => {
    try { return simulation && localStorage.getItem(preference) === '1' ? simulation.boardId : null; }
    catch { return null; }
  });
  const simulating = !!simulation && simulateBoard === simulation.boardId;
  const [replaceGroups, setReplaceGroups] = useState(() => {
    try { return simulating && localStorage.getItem(preference + '.groups') === '1'; }
    catch { return false; }
  });
  useEffect(() => {
    if (!simulation) return;
    try {
      localStorage.setItem(preference, simulating ? '1' : '0');
      localStorage.setItem(preference + '.groups', simulating && replaceGroups ? '1' : '0');
    } catch { /* preferences only */ }
  }, [simulating, preference, replaceGroups]);
  const takeover = useMemo(() => simulating && simulation
    ? previewApplySandbox(simulation.main, simulation.boardId).proxyTakeover : undefined,
    [simulating, simulation?.main, simulation?.boardId]);
  const project = useMemo(() => simulating && simulation
    ? applySandboxToMain(simulation.main, simulation.boardId, { keepBoard: true, replaceProxyInPolicies: replaceGroups }).project
    : draftProject, [simulating, simulation?.main, simulation?.boardId, draftProject, replaceGroups]);
  const [provider, setProvider] = useState(getDnsProvider);

  // Compact exit IP probe state
  const [probePort, setProbePort] = useState('');
  const [probeLoading, setProbeLoading] = useState(false);
  const [probeResult, setProbeResult] = useState<ExitProbeResult | null>(null);

  // Build compiled Shadowrocket config + ruleSetLineCache + ruleMeta alignment
  const compiledContext = useMemo(
    () => buildTesterContext(project, secrets, previewTarget, ruleSetCache),
    [project, secrets, previewTarget, ruleSetCache],
  );

  const trimmedQuery = testerQuery.trim();
  const currentDomainHost = useMemo(
    () => extractNormalizedDomainHost(trimmedQuery),
    [trimmedQuery],
  );

  const mountedRef = useRef(true);
  const probeReqSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      probeReqSeqRef.current += 1;
    };
  }, []);

  const { hit: matchResult, pending, dnsReason, dnsError, retry } = useTestAnswer(compiledContext, trimmedQuery, provider);

  // Combine matcher uncertainRules + Mihomo GEOSITE/PROCESS-NAME notes that appear above match
  const combinedUncertain = useMemo(() => {
    if (!matchResult) return [] as UncertainRuleNote[];
    const list: UncertainRuleNote[] = [...(matchResult.uncertainRules ?? [])];
    if (previewTarget === 'mihomo') {
      const limitIdx = matchResult.matchedRuleIndex ?? Number.MAX_SAFE_INTEGER;
      for (const extra of compiledContext.mihomoExtraUncertain) {
        if (extra.routeIndex <= limitIdx) {
          list.push({
            ruleId: `mihomo-uncertain-${extra.route.id}-${extra.routeIndex}`,
            index: extra.routeIndex,
            summary: extra.summary,
            reason: extra.reason,
          });
        }
      }
    }
    return list;
  }, [matchResult, previewTarget, compiledContext.mihomoExtraUncertain]);

  const possible = possibleCnDirect(compiledContext, matchResult);
  const missing = missingForTest(compiledContext.ruleMetas, matchResult?.uncertainRules);
  const matchedMeta = useMemo(() => {
    if (!matchResult?.matched || !matchResult.matchedRuleIndex) return null;
    return compiledContext.ruleMetas[matchResult.matchedRuleIndex - 1] ?? null;
  }, [matchResult, compiledContext.ruleMetas]);

  // 同一分流里去向相同的重复命中只是一行说明，不算「被遮蔽」（见 testerShadow.ts）
  const { sameRouteHits, otherShadowed } = useMemo(
    () =>
      splitSameRouteHits(
        matchResult?.shadowed ?? [],
        (i) => compiledContext.ruleMetas[i - 1]?.routeId ?? undefined,
        matchedMeta?.routeId ?? undefined,
        matchResult?.matched ? matchResult.policyChain[0] : undefined,
      ),
    [matchResult, matchedMeta, compiledContext.ruleMetas],
  );

  const matchedRoute = useMemo(() => {
    if (!matchedMeta?.routeId) return null;
    return project.routes.find((r) => r.id === matchedMeta.routeId) ?? null;
  }, [matchedMeta, project.routes]);

  const parent = matchedRoute?.exceptionOf ? project.routes.find(r => r.id === matchedRoute.exceptionOf) : undefined;
  const conflicts = otherShadowed.filter(sh => !parent || compiledContext.ruleMetas[sh.ruleIndex - 1]?.routeId !== parent.id);
  const expectedCount = otherShadowed.length - conflicts.length;
  const destination = matchedRoute?.target ?? (matchedMeta?.isFinal ? project.final : undefined);
  const hops = useMemo(() => destination ? trafficPath(project, destination) : [], [project, destination]);
  const matchedRule = matchResult?.matchedRuleIndex
    ? compiledContext.parsedConfig.rules.filter(r => r.enabled)[matchResult.matchedRuleIndex - 1] : undefined;
  const source = matchedMeta?.ruleSetName ? ruleSetSource(matchedRule?.value) : undefined;


  const handleProbeExitIp = async () => {
    const trimmedPort = probePort.trim();
    let proxyPort: number | undefined;
    if (trimmedPort) {
      const parsedPort = Number(trimmedPort);
      if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
        setProbeResult({
          ok: false,
          probedAt: new Date().toISOString(),
          error: '代理端口必须是 1–65535 之间的整数',
        });
        return;
      }
      proxyPort = parsedPort;
    }
    const reqSeq = ++probeReqSeqRef.current;
    setProbeLoading(true);
    try {
      const res = await probeExitIp(proxyPort !== undefined ? { proxyPort } : undefined);
      if (!mountedRef.current || reqSeq !== probeReqSeqRef.current) return;
      setProbeResult(res);
    } catch (err) {
      if (!mountedRef.current || reqSeq !== probeReqSeqRef.current) return;
      const e = toTauriCommandError(err);
      setProbeResult({
        ok: false,
        probedAt: new Date().toISOString(),
        error: e.message,
      });
    } finally {
      if (mountedRef.current && reqSeq === probeReqSeqRef.current) {
        setProbeLoading(false);
      }
    }
  };

  const openRuleSetForCompiledRule = (
    ruleIndex: number,
    insideLine?: string,
  ): (() => void) | null => {
    const enabledRules = compiledContext.parsedConfig.rules.filter((r) => r.enabled);
    const rule = enabledRules[ruleIndex - 1];
    if (!rule) return null;
    const typeUpper = rule.type.toUpperCase();
    if (typeUpper !== 'RULE-SET' && typeUpper !== 'DOMAIN-SET') return null;

    const meta = compiledContext.ruleMetas[ruleIndex - 1];
    const lookup = compiledContext.ruleSetLineLookup.get(rule.value.trim());
    const ruleSetId = meta?.ruleSetId ?? lookup?.ruleSetId;
    if (!ruleSetId) return null;

    const lineNumber = insideLine
      ? lookup?.lineByRaw.get(insideLine.trim())
      : undefined;

    return () =>
      onOpenRuleSetBrowser({
        ruleSetId,
        routeId: meta?.routeId,
        highlightLine: lineNumber,
      });
  };

  return (
    <div className="space-y-3.5 p-3.5 text-xs">
      {/* Query input */}
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <span className="text-sm font-semibold text-[var(--text-primary)]">分流测试</span>
          <label className="ml-auto mr-2 flex items-center gap-1 text-[var(--text-muted)]">DNS
            <select className="rounded bg-[var(--bg-subtle)] px-1.5 py-1" aria-label="DNS 服务"
              value={provider} onChange={e => {
                const value = e.target.value as DnsProvider;
                setDnsProvider(value);
                setProvider(value);
              }}>
              <option value="cloudflare">Cloudflare</option>
              <option value="alidns">阿里 DNS</option>
              <option value="system">系统 DNS</option>
            </select>
          </label>
          <span className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 text-xs text-[var(--text-muted)]">
            {previewTarget === 'shadowrocket' ? 'Shadowrocket' : 'Mihomo'} · 规则预览
          </span>
        </div>

        {!hideInput && (
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
            <input
              type="text"
              value={testerQuery}
              onChange={(e) => onTesterQueryChange(e.target.value)}
              placeholder="输入域名、URL 或 IP（如 api.openai.com、bing.com）"
              className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] py-1.5 pl-8 pr-2.5 font-mono text-xs text-[var(--text-primary)] placeholder:font-sans placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
            />
          </div>
        )}

        {simulation && (
          <label className="flex items-center gap-2 text-xs text-[var(--text-secondary)]">
            <input type="checkbox" checked={simulating}
              onChange={(e) => {
                setSimulateBoard(e.target.checked ? simulation.boardId : null);
                setReplaceGroups(false);
              }} />
            模拟应用后
            <span className="text-[var(--text-muted)]">
              {simulating ? (takeover ? `原 PROXY → ${takeover.targetName} · 仅模拟` : '仅模拟，不修改主配置') : '仅测试当前草稿'}
            </span>
          </label>
        )}
        {takeover && takeover.affectedPolicyNames.length > 0 && (
          <label className="flex items-center gap-2 text-xs">
            <input type="checkbox" checked={replaceGroups} onChange={(e) => setReplaceGroups(e.target.checked)} />
            同时替换组合线路中的 PROXY（{takeover.affectedPolicyNames.length} 个组）
            <span className="text-[var(--text-muted)]">应用时需在预览中单独勾选</span>
          </label>
        )}
        <DomainChecks download={onDownloadRuleSet} key={project.id + previewTarget} project={project} ctx={compiledContext} target={previewTarget}
          query={trimmedQuery} host={currentDomainHost} onPick={onTesterQueryChange} provider={provider}
          activeHit={matchResult} pending={pending} />
      </div>

      {/* Match Result */}
      {!trimmedQuery ? null : matchResult ? (
        <div className="space-y-3">
          {missing.length > 0 ? <DownloadMissing files={missing} download={onDownloadRuleSet} /> : possible ? (
            <div role="status" className="text-sm text-[var(--warning)]">可能直连，需确认 IP 所在地区</div>
          ) : (
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2">
              <div className="flex items-center gap-2">
                {pending ? <Loader2 className="h-4 w-4 shrink-0 animate-spin text-[var(--text-muted)]" /> :
                  dnsError ? <AlertTriangle className="h-4 w-4 shrink-0 text-[var(--warning)]" /> :
                  <CheckCircle2 className="h-4 w-4 shrink-0 text-[var(--success)]" />}
                <strong className="text-xl text-[var(--text-primary)]">
                  {matchResult.matched ? withFlags(pathVerdict(hops)) : '未命中分流'}
                </strong>
              </div>
              <div className="text-[13px] text-[var(--text-muted)]">
                {matchedRoute ? (
                  <button type="button" disabled={simulating} onClick={() => onSelect({ kind: 'route', id: matchedRoute.id })}
                    className="hover:text-[var(--accent)] hover:underline">
                    {hitReason(matchedRoute, parent)}
                  </button>
                ) : matchedMeta?.isFinal ? '未匹配其他分流，使用默认线路' : matchedMeta?.routeName}
                {matchedMeta?.ruleSetName && <span> · 规则集 {matchedMeta.ruleSetName}{source && '（' + source + '）'}</span>}
              </div>
              {matchedRoute?.note?.trim() && <div className="flex items-start gap-1.5 text-xs leading-5 text-[var(--text-muted)]">
                <span className="mt-0.5"><NoteIcon object={{ kind: 'route', id: matchedRoute.id }} text={matchedRoute.note} /></span>
                <span className="whitespace-pre-wrap [overflow-wrap:anywhere]">{matchedRoute.note}</span>
              </div>}
              {(hops.length > 1 || hops.length === 1 && hops[0].ref.kind !== 'builtin') &&
                <TrafficPathBar hops={hops} onSelect={simulating ? undefined : onSelect} />}
            </div>
          )}

          {pending && <span role="status" className="text-[var(--text-muted)]">
            {currentDomainHost ? '正在核对 IP…' : '正在判断 IP 所在地区…'}
          </span>}
          {dnsError && <DnsFailure error={dnsError} reason={dnsReason} onRetry={retry} />}
          <ResultDetails key={trimmedQuery + '/' + matchResult.matchedRuleIndex}>
            <div className="text-[var(--text-muted)]">
              {matchResult.matchedRuleIndex && '第 ' + matchResult.matchedRuleIndex + ' 条 · '}共检查 {matchResult.checkedCount} 条
            </div>
            {!!matchResult.resolvedIps?.length && (
              <p className="break-all text-[var(--text-muted)]">已按解析 IP {matchResult.resolvedIps.join('、')} 判断</p>
            )}
            {/* Matched rule line + ruleset line jump */}
            {matchResult.matchedRuleSummary && (
              <div className="space-y-1">
                <div className="rounded bg-[var(--bg-subtle)]/70 px-2 py-1 font-mono text-xs text-[var(--text-primary)] break-all">
                  {matchResult.matchedRuleSummary}
                </div>
                {matchResult.matchedInsideRuleSetLine && (
                  <div className="flex items-center justify-between gap-2 rounded border border-[var(--border-subtle)] bg-[var(--bg-app)]/60 px-2 py-1 text-xs">
                    <span className="truncate font-mono text-xs text-[var(--text-primary)]">
                      {matchedMeta?.ruleSetName ? `${matchedMeta.ruleSetName}: ` : ''}
                      {matchResult.matchedInsideRuleSetLine}
                    </span>
                    {matchResult.matchedRuleIndex &&
                      (() => {
                        const jump = openRuleSetForCompiledRule(
                          matchResult.matchedRuleIndex,
                          matchResult.matchedInsideRuleSetLine,
                        );
                        if (!jump) return null;
                        return (
                          <button
                            type="button"
                            onClick={jump}
                            className="inline-flex shrink-0 items-center gap-0.5 text-xs font-medium text-[var(--accent)] hover:underline"
                          >
                            查看原规则
                            <ExternalLink className="h-2.5 w-2.5" />
                          </button>
                        );
                      })()}
                  </div>
                )}
              </div>
            )}

          {/* Shadowed competing matches */}
          {!missing.length && sameRouteHits.length > 0 && (
            <div className="px-1 text-xs text-[var(--text-muted)]">
              同一分流里还有 {sameRouteHits.length} 条规则也命中（
              {[...new Set(sameRouteHits.map((sh) => compiledContext.ruleMetas[sh.ruleIndex - 1]?.ruleSetName ?? `规则 #${sh.ruleIndex}`))].join('、')}
              ），结果相同，不影响。
            </div>
          )}
          {!missing.length && parent && expectedCount > 0 && (
            <div className="rounded-lg bg-[var(--success)]/10 px-3 py-2 text-[var(--success)]">
              这条例外先于
              <button className="underline" disabled={simulating} onClick={() => onSelect({ kind: 'route', id: parent.id })}>{parent.name}</button>
              中的 {expectedCount} 条规则匹配
            </div>
          )}
          {conflicts.length > 0 && (
            <div className="rounded-lg border border-[var(--warning)]/35 bg-[var(--bg-surface)] overflow-hidden">
              <div className="flex items-center gap-1.5 border-b border-[var(--border-subtle)] bg-[var(--warning)]/10 px-3 py-1.5 text-xs font-medium text-[var(--warning)]">
                <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
                也符合条件、但排在后面的规则（{conflicts.length}）
              </div>
              <div className="divide-y divide-[var(--border-subtle)]">
                {conflicts.map((sh) => {
                  const meta = compiledContext.ruleMetas[sh.ruleIndex - 1];
                  const jump = openRuleSetForCompiledRule(sh.ruleIndex, sh.insideRuleSetLine);
                  return (
                    <div
                      key={`${sh.ruleId}:${sh.ruleIndex}`}
                      className="flex items-start justify-between gap-2 px-3 py-2 text-xs"
                    >
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex items-center gap-1.5">
                          {meta?.routeId ? (
                            <button
                              type="button"
                              disabled={simulating} onClick={() => onSelect({ kind: 'route', id: meta.routeId! })}
                              className="font-medium text-[var(--text-primary)] hover:text-[var(--accent)] hover:underline"
                            >
                              {meta.routeName}
                            </button>
                          ) : (
                            <span className="font-medium text-[var(--text-primary)]">
                              规则 #{sh.ruleIndex}
                            </span>
                          )}
                          <span className="text-[var(--text-muted)]">→ {sh.policy}</span>
                        </div>
                        <div className="font-mono text-xs text-[var(--text-muted)] break-all">
                          {sh.insideRuleSetLine
                            ? `${meta?.ruleSetName ? `${meta.ruleSetName}: ` : ''}${sh.insideRuleSetLine}`
                            : sh.ruleSummary}
                        </div>
                      </div>
                      {jump && (
                        <button
                          type="button"
                          onClick={jump}
                          className="inline-flex shrink-0 items-center gap-0.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/50 px-1.5 py-0.5 text-xs text-[var(--accent)] hover:border-[var(--accent)]"
                        >
                          查看
                          <ExternalLink className="h-2.5 w-2.5" />
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Uncertain rules */}
          {combinedUncertain.length > 0 && (
            <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
              <div className="flex items-center gap-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)]/50 px-3 py-1.5 text-xs font-medium text-[var(--text-muted)]">
                <HelpCircle className="h-3.5 w-3.5 shrink-0 text-[var(--warning)]" />
                {combinedUncertain.length} 条规则未能判断
              </div>
              <div className="max-h-40 divide-y divide-[var(--border-subtle)] overflow-y-auto">
                {combinedUncertain.map((u) => (
                  <div key={`${u.ruleId}:${u.index}`} className="px-3 py-1.5 text-xs">
                    <div className="font-mono text-[var(--text-primary)] break-all">
                      #{u.index} {u.summary}
                    </div>
                    <div className="mt-0.5 text-[var(--text-muted)]">{displayNotice(u.reason)}</div>
                  </div>
                ))}
              </div>
            </div>
          )}
          </ResultDetails>
        </div>
      ) : null}

      {/* Compact Exit IP Probe Tool */}
      <div className="border-t border-[var(--border-subtle)] pt-3">
        <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 space-y-2">
          <div className="flex items-center justify-between">
            <span className="inline-flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
              <Radar className="h-3.5 w-3.5 text-[var(--accent)]" />
              查询本机出口 IP
            </span>
            <span className="text-xs text-[var(--text-muted)]">留空则使用系统网络</span>
          </div>

          <div className="flex items-center gap-1.5">
            <input
              type="text"
              inputMode="numeric"
              value={probePort}
              onChange={(e) => setProbePort(e.target.value.replace(/[^\d]/g, ''))}
              placeholder="本机 HTTP 代理端口，如 7890"
              className="min-w-0 flex-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-1 font-mono text-xs text-[var(--text-primary)] placeholder:font-sans focus:border-[var(--accent)] focus:outline-none"
            />
            <button
              type="button"
              disabled={probeLoading}
              onClick={() => void handleProbeExitIp()}
              className="inline-flex shrink-0 items-center gap-1 rounded-md bg-[var(--accent)] px-2.5 py-1 text-xs font-medium text-[var(--accent-ink)] hover:opacity-90 disabled:opacity-50"
            >
              {probeLoading ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <Play className="h-3 w-3" />
              )}
              探测
            </button>
          </div>

          {probeResult && (
            <div
              className={`rounded-md border px-2.5 py-2 text-xs ${
                probeResult.ok
                  ? 'border-[var(--success)]/30 bg-[var(--success)]/5 text-[var(--text-primary)]'
                  : 'border-[var(--warning)]/35 bg-[var(--warning)]/10 text-[var(--warning)]'
              }`}
            >
              {probeResult.ok ? (
                <div className="space-y-0.5">
                  <div className="flex items-center justify-between">
                    <span className="inline-flex items-center gap-1 font-mono font-semibold">
                      <Globe className="h-3 w-3 text-[var(--success)]" />
                      {probeResult.ip}
                    </span>
                    {probeResult.latencyMs !== undefined && (
                      <span className="text-xs text-[var(--text-muted)]">
                        {probeResult.latencyMs} ms
                      </span>
                    )}
                  </div>
                  <div className="text-xs text-[var(--text-muted)]">
                    {[probeResult.country, probeResult.region, probeResult.city, probeResult.isp]
                      .filter(Boolean)
                      .join(' · ') || '位置信息未知'}
                  </div>
                </div>
              ) : (
                <div className="flex items-start gap-1.5">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>{probeResult.error || '探测失败'}</span>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export interface TopRuleTesterProps extends Omit<RuleTesterPanelProps, 'hideInput'> {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/** Compact top-bar rule tester: type a domain/URL/IP right in the workspace bar and inspect hits in a dropdown popover. */
export const TopRuleTester: React.FC<TopRuleTesterProps> = ({
  open,
  onOpenChange,
  testerQuery,
  onTesterQueryChange,
  onSelect,
  onOpenRuleSetBrowser,
  ...rest
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: Event) => {
      if (containerRef.current?.contains(e.target as globalThis.Node)) return;
      onOpenChange(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onOpenChange(false);
        inputRef.current?.blur();
      }
    };
    window.addEventListener('pointerdown', onPointerDown, { capture: true });
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, { capture: true });
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, onOpenChange]);

  return (
    <div ref={containerRef} className="relative min-w-0 w-full">
      <FlaskConical className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
      <input
        ref={inputRef}
        type="text"
        value={testerQuery}
        onFocus={() => onOpenChange(true)}
        onChange={(e) => {
          onTesterQueryChange(e.target.value);
          if (!open) onOpenChange(true);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') onOpenChange(true);
          if (e.key === 'Escape') {
            onOpenChange(false);
            e.currentTarget.blur();
          }
        }}
        placeholder="测试域名或 IP"
        aria-label="测试域名或 IP"
        className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] py-1 pl-8 pr-7 font-mono text-xs text-[var(--text-primary)] placeholder:font-sans placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:bg-[var(--bg-surface)] focus:outline-none"
      />
      {(testerQuery || open) && (
        <button
          type="button"
          title={testerQuery ? '返回常用域名' : '关闭测试器'}
          onClick={() => {
            if (testerQuery) {
              onTesterQueryChange('');
              inputRef.current?.focus();
            } else {
              onOpenChange(false);
            }
          }}
          className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      )}

      {open && (
        <div className="fixed left-1/2 top-14 z-50 mt-1.5 w-[848px] max-w-[88vw] -translate-x-1/2 max-h-[76vh] overflow-y-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)]">
          <RuleTesterPanel
            {...rest}
            hideInput
            testerQuery={testerQuery}
            onTesterQueryChange={onTesterQueryChange}
            onSelect={(sel) => {
              onSelect(sel);
              if (sel) onOpenChange(false);
            }}
            onOpenRuleSetBrowser={(target) => {
              onOpenRuleSetBrowser(target);
              if (target) onOpenChange(false);
            }}
          />
        </div>
      )}
    </div>
  );
};
