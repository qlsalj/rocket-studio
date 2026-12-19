import { describe, expect, it } from 'vitest';
import { analyzeRoutes, type RuleSetContentMap } from '../analysis';
import { createEmptyProject } from '../model/defaults';
import type { RuleSetEntry } from '../model/types';

/**
 * Section 10.1.4 & 14.1 Performance Benchmark:
 * 200,000 entries must complete under 1s on a typical laptop (5s CI threshold).
 */
describe('analyzeRoutes — 200,000-entry performance benchmark', () => {
  it('analyzes 200,000 mixed rules (DOMAIN, SUFFIX, KEYWORD>500 AC, IPv4 & IPv6 CIDRs) within 5s CI threshold', () => {
    // Build 4 realistic large rulesets totaling 200,000 entries:
    // 1) Top AI / Special list: 10,000 entries (domains, suffixes, 600 keywords -> Aho-Corasick, CIDRs)
    const rs1Lines: string[] = [];
    for (let i = 0; i < 4000; i += 1) {
      rs1Lines.push(`DOMAIN-SUFFIX,ai-svc-${i}.example.com`);
    }
    for (let i = 0; i < 3400; i += 1) {
      rs1Lines.push(`DOMAIN,api-${i}.openai.example.org`);
    }
    for (let i = 0; i < 600; i += 1) {
      rs1Lines.push(`DOMAIN-KEYWORD,specialkw${i}xyz`);
    }
    for (let i = 0; i < 1500; i += 1) {
      const a = 11 + (i >> 8);
      const b = i & 0xff;
      rs1Lines.push(`IP-CIDR,${a}.${b}.0.0/16`);
    }
    for (let i = 0; i < 500; i += 1) {
      rs1Lines.push(`IP-CIDR6,2001:db8:${i.toString(16)}::/48`);
    }

    // 2) Large Domain list: 80,000 DOMAIN-SUFFIX entries (with 200 overlapping rs1)
    const rs2Lines: string[] = [];
    for (let i = 0; i < 200; i += 1) {
      rs2Lines.push(`DOMAIN-SUFFIX,sub.ai-svc-${i}.example.com`);
    }
    for (let i = 0; i < 79800; i += 1) {
      rs2Lines.push(`DOMAIN-SUFFIX,site-${i}.tld${i % 25}.net`);
    }

    // 3) Large Exact Domain list: 60,000 DOMAIN entries (with 300 overlapping rs1/rs2)
    const rs3Lines: string[] = [];
    for (let i = 0; i < 150; i += 1) {
      rs3Lines.push(`DOMAIN,chat.ai-svc-${i}.example.com`);
    }
    for (let i = 0; i < 150; i += 1) {
      rs3Lines.push(`DOMAIN,host.specialkw${i}xyz.io`);
    }
    for (let i = 0; i < 59700; i += 1) {
      rs3Lines.push(`DOMAIN,node-${i}.cdn${i % 40}.org`);
    }

    // 4) Large CIDR list: 50,000 IPv4 + IPv6 CIDRs (with 100 overlapping rs1)
    const rs4Lines: string[] = [];
    for (let i = 0; i < 100; i += 1) {
      const a = 11 + (i >> 8);
      const b = i & 0xff;
      rs4Lines.push(`IP-CIDR,${a}.${b}.1.0/24`);
    }
    for (let i = 0; i < 40000; i += 1) {
      const a = 40 + Math.floor(i / 65536);
      const b = (i >>> 8) & 0xff;
      const c = i & 0xff;
      rs4Lines.push(`IP-CIDR,${a}.${b}.${c}.0/24`);
    }
    for (let i = 0; i < 9900; i += 1) {
      rs4Lines.push(`IP-CIDR6,2400:${(i >>> 8).toString(16)}:${(i & 0xff).toString(16)}::/48`);
    }

    const totalGenerated = rs1Lines.length + rs2Lines.length + rs3Lines.length + rs4Lines.length;
    expect(totalGenerated).toBe(200_000);

    const ruleSets: RuleSetEntry[] = [
      { id: 'bench-1', name: 'BenchAI', mihomo: { url: 'https://bench/1.list', behavior: 'classical', format: 'text' } },
      { id: 'bench-2', name: 'BenchSuffixes', mihomo: { url: 'https://bench/2.list', behavior: 'classical', format: 'text' } },
      { id: 'bench-3', name: 'BenchDomains', mihomo: { url: 'https://bench/3.list', behavior: 'classical', format: 'text' } },
      { id: 'bench-4', name: 'BenchCidrs', mihomo: { url: 'https://bench/4.list', behavior: 'classical', format: 'text' } },
    ];

    const project = createEmptyProject('Bench 200k');
    project.settings.ruleSets = ruleSets;
    project.routes = [
      {
        id: 'route-1',
        name: 'AI',
        matches: [{ kind: 'ruleset', ruleSetId: 'bench-1' }],
        target: { kind: 'chain', chainId: 'chain-usw' },
        enabled: true,
      },
      {
        id: 'route-2',
        name: 'Global Suffixes',
        matches: [{ kind: 'ruleset', ruleSetId: 'bench-2' }],
        target: { kind: 'builtin', name: 'DIRECT' },
        enabled: true,
      },
      {
        id: 'route-3',
        name: 'CDN Domains',
        matches: [{ kind: 'ruleset', ruleSetId: 'bench-3' }],
        target: { kind: 'builtin', name: 'REJECT' },
        enabled: true,
      },
      {
        id: 'route-4',
        name: 'IP Blocks',
        matches: [{ kind: 'ruleset', ruleSetId: 'bench-4' }],
        target: { kind: 'builtin', name: 'DIRECT' },
        enabled: true,
      },
    ];

    const contents: RuleSetContentMap = {
      'bench-1': rs1Lines.join('\n'),
      'bench-2': rs2Lines.join('\n'),
      'bench-3': rs3Lines.join('\n'),
      'bench-4': rs4Lines.join('\n'),
    };

    const start = performance.now();
    const result = analyzeRoutes(project, 'mihomo', contents);
    const elapsedMs = performance.now() - start;

    // Report timing in test stdout
    console.info(`[analysis.bench] 200,000 entries analyzed in ${elapsedMs.toFixed(1)} ms`);

    expect(result.totalAnalyzedEntries).toBe(200_000);
    // Verify real overlaps were found across all lower routes
    const shadow2 = result.issues.find((i) => i.code === 'RULE_SHADOWED' && i.ref.id === 'route-2');
    const shadow3 = result.issues.find((i) => i.code === 'RULE_SHADOWED' && i.ref.id === 'route-3');
    const shadow4 = result.issues.find((i) => i.code === 'RULE_SHADOWED' && i.ref.id === 'route-4');
    expect(shadow2?.fullCount).toBe(200);
    expect(shadow3?.fullCount).toBe(300);
    expect(shadow4?.fullCount).toBe(100);
    expect(shadow2?.samples?.length).toBe(50); // capped at 50 samples

    // CI threshold: 5000ms (Section 10.1.4)
    expect(elapsedMs).toBeLessThan(5000);
  });
});
