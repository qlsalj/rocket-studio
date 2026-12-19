import { parse as parseYaml } from 'yaml';
import { chainLandingProviderName, resolveExitRefName } from '../compile/names';
import { decodeMetaHeader } from '../meta';
import { generateUuid } from '../model/defaults';
import { findIdenticalGroups } from '../model/groupMerge';
import type {
  Chain,
  CompileTarget,
  ExitRef,
  ImportFinding,
  ImportResult,
  Policy,
  Project,
  RouteMatch,
} from '../model/types';
import { sanitizeNodeName } from '../node-parser';
import { parseShadowrocketConf } from '../parser';
import { mihomoProxyToUri } from '../subscription/parse';
import { detectConfigFormat } from './detect';
import { importMihomoYaml } from './mihomo';
import {
  importShadowrocketConf,
  shadowrocketProxyLineToManualNodeData,
} from './shadowrocket';

export { detectConfigFormat } from './detect';
export { importMihomoYaml } from './mihomo';
export { importShadowrocketConf } from './shadowrocket';

function cloneProject(project: Project): Project {
  return JSON.parse(JSON.stringify(project)) as Project;
}

function asRecord(val: unknown): Record<string, unknown> | null {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return null;
  return val as Record<string, unknown>;
}

/**
 * Recover secrets (subscription URLs & manual node URIs) from Mihomo YAML body
 * when restoring a project from verified metadata (Section 8.4).
 */
function recoverSecretsFromMihomoBody(project: Project, bodyText: string): Record<string, string> {
  const secrets: Record<string, string> = {};
  let parsed: unknown;
  try {
    parsed = parseYaml(bodyText.replace(/^\uFEFF/, ''));
  } catch {
    return secrets;
  }
  const doc = asRecord(parsed);
  if (!doc) return secrets;

  const subByName = new Map(project.subscriptions.map((s) => [s.name, s]));
  const subById = new Map(project.subscriptions.map((s) => [s.id, s]));
  const chainByLandingProvName = new Map(
    project.chains.map((c) => [chainLandingProviderName(c.name), c]),
  );
  const chainById = new Map(project.chains.map((c) => [c.id, c]));

  const rawProviders = asRecord(doc['proxy-providers']);
  if (rawProviders) {
    for (const [provName, rawVal] of Object.entries(rawProviders)) {
      const prov = asRecord(rawVal);
      if (!prov || typeof prov.url !== 'string' || !prov.url.trim()) continue;
      const url = prov.url.trim();
      const pathStr = typeof prov.path === 'string' ? prov.path.trim() : '';

      // 1. Direct subscription match by provider name
      const directSub = subByName.get(provName);
      if (directSub) {
        secrets[directSub.urlSecretRef] = url;
        continue;
      }

      // 2. Chain landing provider match by "<chain.name> · 落地"
      const chainByName = chainByLandingProvName.get(provName);
      if (chainByName && chainByName.landing.kind === 'sub') {
        const sub = subById.get(chainByName.landing.subscriptionId);
        if (sub) {
          secrets[sub.urlSecretRef] = url;
          continue;
        }
      }

      // 3. Fallback match by provider path `./providers/<id>.yaml`
      const pathMatch = pathStr.match(/^\.\/providers\/([^/]+)\.yaml$/);
      if (pathMatch) {
        const idPart = pathMatch[1];
        const subFromPath = subById.get(idPart);
        if (subFromPath) {
          secrets[subFromPath.urlSecretRef] = url;
          continue;
        }
        const chainFromPath = chainById.get(idPart);
        if (chainFromPath && chainFromPath.landing.kind === 'sub') {
          const sub = subById.get(chainFromPath.landing.subscriptionId);
          if (sub) {
            secrets[sub.urlSecretRef] = url;
          }
        }
      }
    }
  }

  // Recover manual node URIs from `proxies:`
  const manualByName = new Map(project.manualNodes.map((m) => [m.name, m]));
  if (Array.isArray(doc.proxies)) {
    for (const item of doc.proxies) {
      const proxy = asRecord(item);
      if (!proxy || typeof proxy.name !== 'string') continue;
      const mn = manualByName.get(proxy.name.trim()) ?? manualByName.get(sanitizeNodeName(proxy.name));
      if (!mn) continue;
      try {
        secrets[mn.uriSecretRef] = mihomoProxyToUri(proxy);
      } catch {
        // ignore unsupported protocols
      }
    }
  }

  return secrets;
}

/**
 * Recover secrets (subscription URLs & manual node URIs) from Shadowrocket `.conf` body
 * when restoring a project from verified metadata (Section 8.4).
 */
function recoverSecretsFromShadowrocketBody(
  project: Project,
  bodyText: string,
  policySources?: Record<string, string>,
): Record<string, string> {
  const secrets: Record<string, string> = {};
  const parsed = parseShadowrocketConf(bodyText, project.name);

  const subByName = new Map(project.subscriptions.map((s) => [s.name, s]));
  const subById = new Map(project.subscriptions.map((s) => [s.id, s]));
  const policyByName = new Map(project.policies.map((p) => [p.name, p]));
  // Longest policy names first so "<Policy.name> · <Sub.name>" splits accurately even when
  // either name contains " · " or a collision suffix (" 2", " 3") was appended.
  const policiesLongestFirst = [...project.policies].sort((a, b) => b.name.length - a.name.length);

  for (const g of parsed.proxyGroups) {
    if (!g.policyPath || !g.policyPath.trim()) continue;
    const url = g.policyPath.trim();
    const gName = g.name.trim();
    // Current exports carry source ids. Older headers need the name heuristics below.
    const source = policySources && subById.get(policySources[gName]);
    if (source) {
      secrets[source.urlSecretRef] = url;
      continue;
    }

    // 1. Subgroup form "<Policy.name> · <Sub.name>[ <n>]"
    let matchedSub = false;
    for (const pol of policiesLongestFirst) {
      const prefix = `${pol.name} · `;
      if (!gName.startsWith(prefix)) continue;
      const suffix = gName.slice(prefix.length).trim();
      const sub = subByName.get(suffix) ?? subByName.get(suffix.replace(/ \d+$/, '').trim());
      if (sub) {
        secrets[sub.urlSecretRef] = url;
        matchedSub = true;
        break;
      }
    }
    if (matchedSub) continue;

    const sepIdx = gName.lastIndexOf(' · ');
    if (sepIdx > 0) {
      const subName = gName.slice(sepIdx + ' · '.length).trim();
      const sub = subByName.get(subName) ?? subByName.get(subName.replace(/ \d+$/, '').trim());
      if (sub) {
        secrets[sub.urlSecretRef] = url;
        continue;
      }
    }

    // 2. Direct single-subscription Policy match
    const policy = policyByName.get(gName);
    if (policy) {
      for (const m of policy.members) {
        if (m.kind !== 'filter') continue;
        const policyPathSubs = m.filter.subscriptionIds
          .map((id) => subById.get(id))
          .filter((s): s is NonNullable<typeof s> => Boolean(s && s.shadowrocketMode === 'policy-path'));
        if (policyPathSubs.length === 1) {
          secrets[policyPathSubs[0].urlSecretRef] = url;
          break;
        }
        if (m.filter.subscriptionIds.length === 1) {
          const onlySub = subById.get(m.filter.subscriptionIds[0]);
          if (onlySub) {
            secrets[onlySub.urlSecretRef] = url;
            break;
          }
        }
      }
    }
  }

  // Recover manual node URIs from `[Proxy]` section
  const manualByNameUpper = new Map(project.manualNodes.map((m) => [m.name.toUpperCase(), m]));
  for (const sec of parsed.extraSections) {
    if (sec.name.trim().toLowerCase() !== 'proxy') continue;
    for (const rawLine of sec.lines) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';') || trimmed.startsWith('//')) {
        continue;
      }
      // Keep trailing whitespace intact so credentials with trailing spaces survive recovery
      const data = shadowrocketProxyLineToManualNodeData(rawLine.replace(/^\s+/, '').replace(/\r$/, ''));
      if (!data) continue;
      const mn = manualByNameUpper.get(data.name.toUpperCase());
      if (mn) {
        secrets[mn.uriSecretRef] = data.uri;
      }
    }
  }

  return secrets;
}

function routeMatchesSignature(matches: RouteMatch[]): string {
  return matches
    .map((m) => {
      switch (m.kind) {
        case 'preset':
          return `preset:${m.preset}`;
        case 'ruleset':
          return `rs:${m.ruleSetId}`;
        case 'rule':
          return `rule:${m.type}:${m.value}`;
        case 'raw':
          return `raw:${m.target}:${m.line}`;
      }
    })
    .join('|');
}

function rewritePolicyIdToChainId(project: Project, oldPolicyId: string, newChainId: string): void {
  const mapExitRef = (ref: ExitRef): ExitRef =>
    ref.kind === 'policy' && ref.policyId === oldPolicyId
      ? { kind: 'chain', chainId: newChainId }
      : ref;

  for (const pol of project.policies) {
    pol.members = pol.members.map((m) =>
      m.kind === 'policy' && m.policyId === oldPolicyId
        ? { kind: 'chain', chainId: newChainId }
        : m,
    );
  }
  for (const ch of project.chains) {
    ch.via = mapExitRef(ch.via);
  }
  for (const r of project.routes) {
    r.target = mapExitRef(r.target);
  }
  project.final = mapExitRef(project.final);
}

/**
 * When a config file with metadata has been modified externally (hashMatches === false),
 * enrich the heuristically imported project with chains, subscription kinds/names,
 * route names, and UI positions from the original metadata — while strictly respecting
 * the edited file contents (Section 8.4).
 */
function enrichHeuristicImportFromMeta(
  imported: Omit<ImportResult, 'restoredFromMeta'>,
  metaProject: Project,
): Omit<ImportResult, 'restoredFromMeta'> {
  const project = imported.project;
  const findings: ImportFinding[] = [...imported.findings];

  if (metaProject.name && metaProject.name.trim()) {
    project.name = metaProject.name;
  }

  // 1. Enrich subscriptions (kind, userAgent, and landing/app subscription name if unnamed)
  const metaSubByNameUpper = new Map(
    metaProject.subscriptions.map((s) => [s.name.trim().toUpperCase(), s]),
  );
  const metaLandingSubs = metaProject.subscriptions.filter((s) => s.kind === 'landing');
  const existingNamesUpper = new Set<string>([
    ...project.subscriptions.map((s) => s.name.trim().toUpperCase()),
    ...project.policies.map((p) => p.name.trim().toUpperCase()),
    ...project.chains.map((c) => c.name.trim().toUpperCase()),
  ]);

  for (const sub of project.subscriptions) {
    const exactMeta = metaSubByNameUpper.get(sub.name.trim().toUpperCase());
    if (exactMeta) {
      sub.kind = exactMeta.kind;
      if (!sub.userAgent && exactMeta.userAgent) sub.userAgent = exactMeta.userAgent;
      continue;
    }

    // For heuristic landing/app placeholder subscription, enrich name & kind if meta has a unique landing sub
    if (sub.shadowrocketMode === 'app' && metaLandingSubs.length === 1 &&
        (imported.source !== 'shadowrocket' || findings.some(f => f.kind === 'missing-sub-url' && f.ref?.id === sub.id))) {
      const ml = metaLandingSubs[0];
      sub.kind = ml.kind;
      if (!existingNamesUpper.has(ml.name.trim().toUpperCase())) {
        existingNamesUpper.delete(sub.name.trim().toUpperCase());
        sub.name = ml.name;
        existingNamesUpper.add(sub.name.trim().toUpperCase());
      }
      if (!sub.userAgent && ml.userAgent) sub.userAgent = ml.userAgent;
    }
  }

  // 2. Enrich existing Policies (ui, role)
  const metaPolicyByNameUpper = new Map(
    metaProject.policies.map((p) => [p.name.trim().toUpperCase(), p]),
  );
  for (const pol of project.policies) {
    const mp = metaPolicyByNameUpper.get(pol.name.trim().toUpperCase());
    if (mp) {
      if (mp.ui) pol.ui = { ...mp.ui };
      if (mp.role) pol.role = mp.role;
    }
  }

  // 3. Enrich existing Chains (ui)
  const metaChainByNameUpper = new Map(
    metaProject.chains.map((c) => [c.name.trim().toUpperCase(), c]),
  );
  for (const ch of project.chains) {
    const mc = metaChainByNameUpper.get(ch.name.trim().toUpperCase());
    if (mc && mc.ui) {
      ch.ui = { ...mc.ui };
    }
  }

  // 4. For Shadowrocket: upgrade possible-chain select Policies back into Chains when meta confirms them
  if (imported.source === 'shadowrocket' && metaProject.chains.length > 0) {
    const policiesToRemove = new Set<string>();
    const resolvedFindingPolicyIds = new Set<string>();

    const resolveImportedExitByName = (name: string): ExitRef | null => {
      const upper = name.trim().toUpperCase();
      if (upper === 'DIRECT') return { kind: 'builtin', name: 'DIRECT' };
      if (upper === 'REJECT') return { kind: 'builtin', name: 'REJECT' };
      const pol = project.policies.find(
        (p) => !policiesToRemove.has(p.id) && p.name.trim().toUpperCase() === upper,
      );
      if (pol) return { kind: 'policy', policyId: pol.id };
      if (upper === 'PROXY') return { kind: 'builtin', name: 'PROXY' };
      const ch = project.chains.find((c) => c.name.trim().toUpperCase() === upper);
      if (ch) return { kind: 'chain', chainId: ch.id };
      const mn = project.manualNodes.find((m) => m.name.trim().toUpperCase() === upper);
      if (mn) return { kind: 'node', node: { kind: 'manual', manualNodeId: mn.id } };
      return null;
    };

    const candidatePolicies: Policy[] = project.policies.filter(
      (p) => p.type === 'select' && p.members.length === 1 && p.members[0].kind === 'node',
    );

    for (const pol of candidatePolicies) {
      const mc = metaChainByNameUpper.get(pol.name.trim().toUpperCase());
      if (!mc) continue;

      const metaViaName = resolveExitRefName(metaProject, mc.via);
      if (!metaViaName) continue;
      const importedVia = resolveImportedExitByName(metaViaName);
      if (!importedVia) continue;

      const onlyMember = pol.members[0];
      if (onlyMember.kind !== 'node') continue;

      const newChain: Chain = {
        id: generateUuid(),
        name: pol.name,
        landing: onlyMember.node,
        via: importedVia,
        ...(mc.ui ? { ui: { ...mc.ui } } : {}),
      };
      project.chains.push(newChain);
      policiesToRemove.add(pol.id);
      resolvedFindingPolicyIds.add(pol.id);
      rewritePolicyIdToChainId(project, pol.id, newChain.id);
    }

    if (policiesToRemove.size > 0) {
      project.policies = project.policies.filter((p) => !policiesToRemove.has(p.id));
    }

    // Remove possible-chain findings that were upgraded using meta
    for (let i = findings.length - 1; i >= 0; i -= 1) {
      const f = findings[i];
      if (f.kind === 'possible-chain' && f.ref?.kind === 'policy' && resolvedFindingPolicyIds.has(f.ref.id)) {
        findings.splice(i, 1);
      }
    }
  }

  // 5. Enrich route names & notes by matching rule signature
  const metaRoutesBySig = new Map<string, { name: string; note?: string }>();
  for (const mr of metaProject.routes) {
    const sig = routeMatchesSignature(mr.matches);
    if (sig && !metaRoutesBySig.has(sig)) {
      metaRoutesBySig.set(sig, { name: mr.name, note: mr.note });
    }
  }
  for (const route of project.routes) {
    const sig = routeMatchesSignature(route.matches);
    const matched = metaRoutesBySig.get(sig);
    if (matched) {
      route.name = matched.name;
      if (matched.note !== undefined) route.note = matched.note;
    }
  }

  return {
    ...imported,
    project,
    findings,
  };
}

export interface ImportOptions {
  hint?: CompileTarget;
  name?: string;
  ruleSetContents?: Record<string, string>;
}

/**
 * Unified config importer (Section 8.4):
 * - Checks embedded `# rocket-studio-meta: v1 ...` header first.
 * - If bodyHash matches: restores exact Project from metadata and recovers secrets from body.
 * - If metadata exists but bodyHash differs: runs heuristic import on the edited body,
 *   enriches chains/kinds/route names/UI positions from metadata, and emits `meta-modified`.
 * - Otherwise: runs heuristic import directly.
 */
export function importConfig(
  text: string,
  hintOrOpts?: CompileTarget | ImportOptions,
): ImportResult {
  const opts: ImportOptions =
    typeof hintOrOpts === 'string' ? { hint: hintOrOpts } : (hintOrOpts ?? {});
  const meta = decodeMetaHeader(text);
  const bodyText = meta ? meta.bodyText : text;

  const detected = detectConfigFormat(bodyText);
  let source: CompileTarget;
  if (detected === 'mihomo' || detected === 'shadowrocket') {
    source = detected;
  } else if (opts.hint) {
    source = opts.hint;
  } else {
    throw new Error('无法识别配置。请检查内容是否完整，或选择小火箭 .conf、Mihomo YAML 文件重新导入。');
  }

  // Case 1: Valid unmodified metadata -> exact restore + secret recovery from body
  if (meta && meta.hashMatches) {
    const project = cloneProject(meta.project);
    const secrets =
      source === 'mihomo'
        ? recoverSecretsFromMihomoBody(project, meta.bodyText)
        : recoverSecretsFromShadowrocketBody(project, meta.bodyText, meta.policySources);

    return {
      project,
      secrets,
      findings: [],
      source,
      restoredFromMeta: true,
    };
  }

  // Run heuristic import
  const heuristicOpts = {
    ...(opts.name ? { name: opts.name } : {}),
    ...(opts.ruleSetContents ? { ruleSetContents: opts.ruleSetContents } : {}),
  };
  const imported =
    source === 'mihomo'
      ? importMihomoYaml(bodyText, heuristicOpts)
      : importShadowrocketConf(bodyText, heuristicOpts);

  // Case 2: Metadata present but body was modified externally
  if (meta && !meta.hashMatches) {
    const enriched = withIdenticalGroupFindings(enrichHeuristicImportFromMeta(imported, meta.project));
    const metaModifiedFinding: ImportFinding = {
      id: generateUuid(),
      kind: 'meta-modified',
      message: '配置在外部被修改过，已按文件内容为准',
      ref: { kind: 'project', id: enriched.project.id },
    };

    return {
      ...enriched,
      findings: [metaModifiedFinding, ...enriched.findings],
      restoredFromMeta: false,
    };
  }

  // Case 3: Plain config without metadata
  return {
    ...withIdenticalGroupFindings(imported),
    restoredFromMeta: false,
  };
}

/** Offer (never apply) merging groups that all list the same nodes, as airport templates do. */
const IDENTICAL_GROUPS_MIN = 3;
function withIdenticalGroupFindings<T extends { project: Project; findings: ImportFinding[] }>(r: T): T {
  // A group still waiting for 「疑似链路出口」 to be confirmed is left out: merging it away would leave
  // that card pointing at nothing
  const pendingChain = new Set(
    r.findings
      .filter((f) => f.kind === 'possible-chain')
      .map((f) => (f.details?.policyId as string | undefined) ?? (f.ref?.kind === 'policy' ? f.ref.id : undefined))
      .filter((id): id is string => Boolean(id)),
  );
  const extra: ImportFinding[] = findIdenticalGroups(r.project)
    .map((g) => {
      const keep = g.policyIds.map((id, i) => ({ id, name: g.names[i] })).filter((x) => !pendingChain.has(x.id));
      return { policyIds: keep.map((x) => x.id), names: keep.map((x) => x.name) };
    })
    .filter((g) => g.policyIds.length >= IDENTICAL_GROUPS_MIN)
    .map((g) => ({
      id: generateUuid(),
      kind: 'identical-groups' as const,
      message: `${g.names.length} 个手动选择组成员完全一样：${g.names.slice(0, 6).join('、')}${g.names.length > 6 ? ` 等` : ''}`,
      ref: { kind: 'policy' as const, id: g.policyIds[0] },
      details: { policyIds: g.policyIds, names: g.names },
    }));
  return extra.length ? { ...r, findings: [...r.findings, ...extra] } : r;
}
