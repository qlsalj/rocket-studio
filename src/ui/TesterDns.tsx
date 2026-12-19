import { useEffect, useMemo, useState } from 'react';
import { dnsReason, isPublicTestHost, needsGeoLookup, testWithDns } from '@shared/analysis/testDns';
import type { TesterContext } from '@shared/analysis/tester';
import { testRuleMatch } from '@shared/matcher';
import type { MatchTraceResult } from '@shared/types';
import { resolveTestHost, type DnsProvider } from '@/lib/testDns';

export function needsTestLookup(ctx: TesterContext, initial: MatchTraceResult): boolean {
  if (initial.queryType !== 'domain') return needsGeoLookup(initial);
  return isPublicTestHost(initial.query) && !/\.[a-z]$/i.test(initial.query) && Boolean(dnsReason(ctx, initial));
}

export type TestAnswer = Awaited<ReturnType<typeof testWithDns>>;

export function useTestAnswer(ctx: TesterContext, query: string, provider: DnsProvider) {
  const initial = useMemo(() => query ? testRuleMatch(ctx.parsedConfig, query, ctx.lineCache, {}) : null, [ctx, query]);
  const [retry, setRetry] = useState<{ initial: MatchTraceResult | null }>();
  const task = useMemo(() => initial && needsTestLookup(ctx, initial)
    ? { initial, provider, retry: retry?.initial === initial } : null, [ctx, initial, provider, retry]);
  const [result, setResult] = useState<{ task: typeof task; answer: TestAnswer }>();
  useEffect(() => {
    if (!task) return;
    let active = true;
    // Never send every intermediate keystroke to DNS. Keep showing the local match
    // while the user is typing or a request for the current query is in flight.
    const timer = window.setTimeout(async () => {
      const answer = await testWithDns(ctx, query, resolveTestHost, { initial: task.initial, retry: task.retry });
      if (active) setResult({ task, answer });
    }, task.retry || task.initial.queryType !== 'domain' ? 0 : 550);
    return () => { active = false; window.clearTimeout(timer); };
  }, [ctx, query, task]);
  const answer = result?.task === task ? result?.answer : undefined;
  return {
    hit: answer?.hit ?? initial, pending: !!task && !answer,
    dnsError: answer?.dnsError, dnsReason: answer?.dnsReason,
    retry: () => setRetry({ initial }),
  };
}

export function DnsFailure({ reason, error, onRetry }: { reason?: string; error: string; onRetry: () => void }) {
  return <details className="text-xs text-[var(--warning)]" onClick={e => e.stopPropagation()}>
    <summary className="cursor-pointer" title={reason}>待确认</summary>
    <div className="mt-1 space-y-1">
      {reason && <p>{reason}</p>}
      <p>{error}</p>
      <button type="button" className="font-medium text-[var(--accent)] hover:underline" onClick={onRetry}>重试</button>
    </div>
  </details>;
}
