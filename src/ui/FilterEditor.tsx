import { hasProtocol, usableNodeCount, usableNodes } from '@shared/subscription/cache';
import React, { useMemo, useState } from 'react';
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  Plus,
  Search,
  Sparkles,
  X,
} from 'lucide-react';
import {
  appendExactExcludesToRegex,
  compileNodeFilter,
  isRe2Compatible,
  matchNodesByFilter,
  tryDecompileFilterRegex,
} from '@shared/compile/filters';
import { compileShadowrocketRegex } from '@shared/shadowrocket-spec';
import type { CachedNode, NodeFilter, NodeRef, Project } from '@shared/model/types';
import { LANDING_FRONT_REGIONS } from '@shared/model/landingSetup';
import { showToast } from '@/lib/projectStore';

const REGION_CHIP_KEYWORDS = new Map<string, readonly string[]>(
  LANDING_FRONT_REGIONS.map((r) => [r.label, r.keywords]),
);

/** 芯片实际写入的关键词：地区芯片展开为别名集合，其余原样。 */
export function chipKeywords(chip: string): string[] {
  const aliases = REGION_CHIP_KEYWORDS.get(chip);
  if (!aliases) return [chip];
  return aliases.includes(chip) ? [...aliases] : [chip, ...aliases];
}

export interface FilterEditorProps {
  project: Project;
  filter: NodeFilter;
  onChange: (next: NodeFilter) => void;
  onAddSingleNode?: (node: NodeRef) => void;
  compact?: boolean;
}

const PRESET_CHIPS: readonly string[] = [
  '香港',
  '台湾',
  '日本',
  '新加坡',
  '美国',
  '专线',
  'IPLC',
  'IEPL',
];

const MAX_GROUPS = 3;

interface PooledNode extends CachedNode {
  subscriptionId: string;
  subscriptionName: string;
}

function validateRegexPattern(pattern: string): {
  jsError?: string;
  notRe2?: boolean;
  hasComma?: boolean;
} {
  const trimmed = pattern.trim();
  if (!trimmed) return {};
  let jsError: string | undefined;
  try {
    compileShadowrocketRegex(trimmed);
  } catch (err) {
    jsError = err instanceof Error ? err.message : '正则语法无效';
  }
  const notRe2 = !isRe2Compatible(trimmed);
  const hasComma = trimmed.includes(',');
  return { jsError, notRe2, hasComma };
}

export const FilterEditor: React.FC<FilterEditorProps> = ({
  project,
  filter,
  onChange,
  onAddSingleNode,
  compact = false,
}) => {
  const isAdvanced =
    (filter.includeRegex !== undefined && filter.includeRegex.trim() !== '') ||
    (filter.excludeRegex !== undefined && filter.excludeRegex.trim() !== '');

  const [manualAdvanced, setManualAdvanced] = useState<boolean>(isAdvanced);
  const showAdvanced = manualAdvanced || isAdvanced;

  const [activeGroupIdx, setActiveGroupIdx] = useState<number>(0);
  const [groupDrafts, setGroupDrafts] = useState<Record<number, string>>({});
  const [excludeDraft, setExcludeDraft] = useState<string>('');
  const [showUnmatched, setShowUnmatched] = useState<boolean>(false);
  const [unmatchedQuery, setUnmatchedQuery] = useState<string>('');
  const [previewExpanded, setPreviewExpanded] = useState<boolean>(!compact);

  // Ensure at least 1 group is displayed in builder mode
  const displayGroups: string[][] =
    filter.keywordGroups.length > 0 ? filter.keywordGroups : [[]];
  const safeActiveGroup = Math.min(activeGroupIdx, displayGroups.length - 1);

  const compiled = useMemo(() => compileNodeFilter(filter), [filter]);

  const includeValidation = useMemo(
    () => (showAdvanced ? validateRegexPattern(filter.includeRegex ?? compiled.include) : {}),
    [showAdvanced, filter.includeRegex, compiled.include],
  );

  const excludeValidation = useMemo(
    () =>
      showAdvanced && (filter.excludeRegex ?? compiled.exclude)
        ? validateRegexPattern(filter.excludeRegex ?? compiled.exclude ?? '')
        : {},
    [showAdvanced, filter.excludeRegex, compiled.exclude],
  );

  // Collect cached nodes from selected subscriptions
  const { poolNodes, selectedSubCount, uncachedSubNames } = useMemo(() => {
    const selectedSet = new Set(filter.subscriptionIds);
    const pool: PooledNode[] = [];
    const uncached: string[] = [];
    let count = 0;

    for (const sub of project.subscriptions) {
      if (!selectedSet.has(sub.id)) continue;
      count += 1;
      const nodes = usableNodes(sub.cache?.nodes);
      if (nodes.length === 0) {
        uncached.push(sub.name);
      } else {
        for (const n of nodes) {
          pool.push({
            ...n,
            subscriptionId: sub.id,
            subscriptionName: sub.name,
          });
        }
      }
    }
    return { poolNodes: pool, selectedSubCount: count, uncachedSubNames: uncached };
  }, [project.subscriptions, filter.subscriptionIds]);

  const { matchedNodes, unmatchedNodes } = useMemo(() => {
    if (poolNodes.length === 0) {
      return { matchedNodes: [] as PooledNode[], unmatchedNodes: [] as PooledNode[] };
    }
    const matched = matchNodesByFilter(poolNodes, filter) as PooledNode[];
    const matchedSet = new Set(matched);
    const unmatched = poolNodes.filter((n) => !matchedSet.has(n));
    return { matchedNodes: matched, unmatchedNodes: unmatched };
  }, [poolNodes, filter]);

  const filteredUnmatchedNodes = useMemo(() => {
    if (unmatchedNodes.length <= 8) return unmatchedNodes;
    const q = unmatchedQuery.trim().toLowerCase();
    if (!q) return unmatchedNodes;
    return unmatchedNodes.filter(
      (n) =>
        n.name.toLowerCase().includes(q) || n.subscriptionName.toLowerCase().includes(q),
    );
  }, [unmatchedNodes, unmatchedQuery]);

  const handleExcludeMatchedNode = (node: PooledNode) => {
    const hasCustomInclude = Boolean(filter.includeRegex && filter.includeRegex.trim() !== '');
    const hasCustomExclude = Boolean(filter.excludeRegex && filter.excludeRegex.trim() !== '');
    const nextFilter: NodeFilter = {
      ...filter,
      keywordGroups: filter.keywordGroups.map((g) => [...g]),
      excludeKeywords: [...filter.excludeKeywords],
    };

    const nonEmptyIndices = nextFilter.keywordGroups
      .map((g, idx) => (g.some((k) => k.length > 0) ? idx : -1))
      .filter((idx) => idx >= 0);

    if (!hasCustomInclude && !showAdvanced && nonEmptyIndices.length === 1) {
      const onlyIdx = nonEmptyIndices[0];
      const activeKws = nextFilter.keywordGroups[onlyIdx].filter((k) => k.length > 0);
      if (activeKws.includes(node.name) && activeKws.length > 1) {
        nextFilter.keywordGroups[onlyIdx] = nextFilter.keywordGroups[onlyIdx].filter(
          (k) => k !== node.name,
        );
      }
    }

    if (matchNodesByFilter([node], nextFilter).length > 0) {
      if (hasCustomExclude || showAdvanced) {
        nextFilter.excludeRegex = appendExactExcludesToRegex(
          nextFilter.excludeRegex?.trim() || compiled.exclude,
          [node.name],
          { exactCaseOnly: true },
        );
        nextFilter.excludeKeywords = [];
      } else if (!nextFilter.excludeKeywords.includes(node.name)) {
        nextFilter.excludeKeywords.push(node.name);
      }
    }

    onChange(nextFilter);
  };

  const handleIncludeUnmatchedNode = (node: PooledNode) => {
    const hasCustomInclude = Boolean(filter.includeRegex && filter.includeRegex.trim() !== '');
    const hasCustomExclude = Boolean(filter.excludeRegex && filter.excludeRegex.trim() !== '');
    const nextFilter: NodeFilter = {
      ...filter,
      keywordGroups: filter.keywordGroups.map((g) => [...g]),
      excludeKeywords: [...filter.excludeKeywords],
    };

    // 1. Remove exact node.name from excludeKeywords first
    if (!hasCustomExclude && !showAdvanced && nextFilter.excludeKeywords.includes(node.name)) {
      nextFilter.excludeKeywords = nextFilter.excludeKeywords.filter((k) => k !== node.name);
      if (matchNodesByFilter([node], nextFilter).length > 0) {
        onChange(nextFilter);
        return;
      }
    }

    const nonEmptyIndices = nextFilter.keywordGroups
      .map((g, idx) => (g.some((k) => k.length > 0) ? idx : -1))
      .filter((idx) => idx >= 0);

    // 2. Single/empty active keyword group builder mode: add node.name to the active group
    if (!hasCustomInclude && !showAdvanced && nonEmptyIndices.length <= 1) {
      const targetIdx = nonEmptyIndices.length === 1 ? nonEmptyIndices[0] : 0;
      const candidateGroups =
        nextFilter.keywordGroups.length === 0
          ? [[node.name]]
          : nextFilter.keywordGroups.map((g, idx) =>
              idx === targetIdx ? (g.includes(node.name) ? [...g] : [...g, node.name]) : [...g],
            );
      const candidate: NodeFilter = {
        ...nextFilter,
        keywordGroups: candidateGroups,
      };

      if (matchNodesByFilter([node], candidate).length > 0) {
        onChange(candidate);
        return;
      }

      // Still blocked by a broader exclude keyword or custom excludeRegex
      if (onAddSingleNode) {
        onAddSingleNode({
          kind: 'sub',
          subscriptionId: node.subscriptionId,
          nodeName: node.name,
        });
        return;
      }

      const blockingKw = !hasCustomExclude
        ? nextFilter.excludeKeywords.find((kw) => {
            if (!kw) return false;
            const singleExcl: NodeFilter = {
              subscriptionIds: [],
              keywordGroups: [],
              excludeKeywords: [kw],
            };
            return matchNodesByFilter([node], singleExcl).length === 0;
          })
        : undefined;
      showToast({
        variant: 'info',
        message: blockingKw
          ? `节点「${node.name}」被排除词「${blockingKw}」拦截，请先移除对应排除词`
          : `节点「${node.name}」被当前排除规则拦截，请调整排除条件`,
      });
      return;
    }

    // 3. Multi-group AND or custom/advanced regex -> fall back to adding as explicit single node
    if (onAddSingleNode) {
      onAddSingleNode({
        kind: 'sub',
        subscriptionId: node.subscriptionId,
        nodeName: node.name,
      });
      return;
    }

    showToast({
      variant: 'info',
      message: `请先保存筛选条件，再添加节点。`,
    });
  };

  const toggleSubscription = (subId: string) => {
    const exists = filter.subscriptionIds.includes(subId);
    const nextIds = exists
      ? filter.subscriptionIds.filter((id) => id !== subId)
      : [...filter.subscriptionIds, subId];
    onChange({ ...filter, subscriptionIds: nextIds });
  };

  const updateKeywordGroups = (nextGroups: string[][]) => {
    const cleaned = nextGroups.slice(0, MAX_GROUPS);
    onChange({
      ...filter,
      keywordGroups: cleaned,
      includeRegex: undefined,
    });
  };

  const addKeywordToGroup = (groupIdx: number, raw: string) => {
    const tokens = raw
      .split(/[,，\n]/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (tokens.length === 0) return;

    const next = displayGroups.map((g) => [...g]);
    while (next.length <= groupIdx) next.push([]);
    for (const token of tokens) {
      if (!next[groupIdx].includes(token)) {
        next[groupIdx].push(token);
      }
    }
    updateKeywordGroups(next);
    setGroupDrafts((prev) => ({ ...prev, [groupIdx]: '' }));
  };

  const removeKeywordFromGroup = (groupIdx: number, keyword: string) => {
    const next = displayGroups.map((g, idx) =>
      idx === groupIdx ? g.filter((k) => k !== keyword) : [...g],
    );
    updateKeywordGroups(next);
  };

  const togglePresetChip = (chip: string) => {
    const next = displayGroups.map((g) => [...g]);
    const current = next[safeActiveGroup] ?? [];
    // 地区芯片加入整组别名（美国 → 美国/美國/US/United States/🇺🇸），
    // 与落地向导一致，免得「🇺🇸 US 01」这类节点名匹配不到。
    const words = chipKeywords(chip);
    if (current.includes(chip)) {
      next[safeActiveGroup] = current.filter((k) => !words.includes(k));
    } else {
      next[safeActiveGroup] = [...current, ...words.filter((w) => !current.includes(w))];
    }
    updateKeywordGroups(next);
  };

  const addGroup = () => {
    if (displayGroups.length >= MAX_GROUPS) return;
    const next = [...displayGroups.map((g) => [...g]), []];
    updateKeywordGroups(next);
    setActiveGroupIdx(next.length - 1);
  };

  const removeGroup = (groupIdx: number) => {
    if (displayGroups.length <= 1) {
      updateKeywordGroups([[]]);
      setActiveGroupIdx(0);
      return;
    }
    const next = displayGroups.filter((_, idx) => idx !== groupIdx);
    updateKeywordGroups(next);
    setActiveGroupIdx(Math.max(0, Math.min(safeActiveGroup, next.length - 1)));
  };

  const addExcludeKeyword = (raw: string) => {
    const tokens = raw
      .split(/[,，\n]/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (tokens.length === 0) return;
    const next = [...filter.excludeKeywords];
    for (const token of tokens) {
      if (!next.includes(token)) next.push(token);
    }
    onChange({ ...filter, excludeKeywords: next, excludeRegex: undefined });
    setExcludeDraft('');
  };

  const removeExcludeKeyword = (keyword: string) => {
    onChange({
      ...filter,
      excludeKeywords: filter.excludeKeywords.filter((k) => k !== keyword),
      excludeRegex: undefined,
    });
  };

  const handleToggleAdvanced = () => {
    if (!showAdvanced) {
      setManualAdvanced(true);
      onChange({
        ...filter,
        includeRegex: filter.includeRegex?.trim() || compiled.include,
        excludeRegex: filter.excludeRegex?.trim() || compiled.exclude || '',
      });
    } else {
      setManualAdvanced(false);
      // Try decompiling regexes back to keywordGroups / excludeKeywords if possible
      const decompiled = tryDecompileFilterRegex(filter.includeRegex, filter.excludeRegex);
      const nextGroups =
        decompiled.keywordGroups && decompiled.keywordGroups.length > 0
          ? decompiled.keywordGroups
          : filter.keywordGroups;
      const nextExclude =
        decompiled.excludeKeywords && decompiled.excludeKeywords.length > 0
          ? decompiled.excludeKeywords
          : filter.excludeKeywords;

      onChange({
        ...filter,
        keywordGroups: nextGroups,
        excludeKeywords: nextExclude,
        includeRegex: undefined,
        excludeRegex: undefined,
      });
    }
  };

  return (
    <div className="space-y-3 text-xs">
      {/* 1. Multi-select subscriptions */}
      <div>
        <div className="mb-1.5 flex items-center justify-between">
          <span className="font-medium text-[var(--text-primary)]">来源订阅（可多选）</span>
          <span className="text-xs text-[var(--text-muted)]">
            已选 {selectedSubCount} / {project.subscriptions.length}
          </span>
        </div>

        {project.subscriptions.length === 0 ? (
          <div className="rounded-lg border border-dashed border-[var(--border-subtle)] bg-[var(--bg-subtle)]/50 px-2.5 py-2 text-xs text-[var(--text-muted)]">
            暂无订阅，请先在左栏添加机场或落地订阅。
          </div>
        ) : (
          <div className="flex flex-wrap gap-1.5">
            {project.subscriptions.map((sub) => {
              const checked = filter.subscriptionIds.includes(sub.id);
              const nodeCount = usableNodeCount(sub.cache?.nodes);
              return (
                <button
                  key={sub.id}
                  type="button"
                  onClick={() => toggleSubscription(sub.id)}
                  className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs transition-colors ${
                    checked
                      ? 'border-[var(--text-muted)]/50 bg-[var(--bg-subtle)] text-[var(--text-primary)] font-medium'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <span
                    className={`flex h-3.5 w-3.5 items-center justify-center rounded border ${
                      checked
                        ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]'
                        : 'border-[var(--border-subtle)] bg-transparent'
                    }`}
                  >
                    {checked && <Check className="h-2.5 w-2.5" />}
                  </span>
                  <span className="max-w-[120px] truncate">{sub.name}</span>
                  <span className="rounded bg-[var(--bg-subtle)] px-1 text-xs text-[var(--text-muted)]">
                    {sub.kind === 'landing' ? '落地' : '机场'} · {nodeCount}
                  </span>
                </button>
              );
            })}
          </div>
        )}
        {selectedSubCount > 0 && (
          <p className="mt-1.5 text-[11px] text-[var(--text-muted)]">
            Shadowrocket 只筛选首页同名订阅中的节点。
          </p>
        )}
        {selectedSubCount === 0 && project.subscriptions.length > 0 && (
          <p className="mt-1 flex items-center gap-1 text-xs text-[var(--warning)]">
            <AlertCircle className="h-3 w-3 shrink-0" />
            请至少选择一个订阅。
          </p>
        )}
      </div>

      {/* Mode toggle bar */}
      <div className="flex items-center justify-between border-t border-[var(--border-subtle)] pt-2.5">
        <span className="font-medium text-[var(--text-primary)]">
          {showAdvanced ? '手写正则表达式' : '节点关键词筛选'}
        </span>
        <button
          type="button"
          onClick={handleToggleAdvanced}
          className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-xs transition-colors ${
            showAdvanced
              ? 'border-[var(--text-muted)]/50 bg-[var(--bg-subtle)] text-[var(--text-primary)] font-medium'
              : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)] hover:text-[var(--text-primary)]'
          }`}
        >
          <Code2 className="h-3 w-3" />
          高级：手写正则
        </button>
      </div>

      {/* 2. Keyword Groups Builder OR Advanced Regex Editor */}
      {!showAdvanced ? (
        <div className="space-y-2.5">
          {/* Preset chips */}
          <div>
            <div className="mb-1 flex items-center gap-1 text-xs text-[var(--text-muted)]">
              <Sparkles className="h-3 w-3" />
              常用关键词 · 第 {safeActiveGroup + 1} 组
            </div>
            <div className="flex flex-wrap gap-1">
              {PRESET_CHIPS.map((chip) => {
                const active = (displayGroups[safeActiveGroup] ?? []).includes(chip);
                return (
                  <button
                    key={chip}
                    type="button"
                    onClick={() => togglePresetChip(chip)}
                    className={`rounded-full border px-2 py-0.5 text-xs transition-colors ${
                      active
                        ? 'border-[var(--text-muted)]/50 bg-[var(--bg-subtle)] text-[var(--text-primary)] font-medium'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)] hover:border-[var(--accent)]/50 hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {active ? '✓ ' : '+ '}
                    {chip}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Keyword groups joined by 且 */}
          <div className="space-y-1.5">
            {displayGroups.map((group, idx) => {
              const isSelectedGroup = idx === safeActiveGroup;
              const draft = groupDrafts[idx] ?? '';
              return (
                <React.Fragment key={idx}>
                  {idx > 0 && (
                    <div className="flex items-center gap-2 py-0.5">
                      <div className="h-px flex-1 bg-[var(--border-subtle)]" />
                      <span className="rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-xs font-semibold text-[var(--accent)]">
                        且
                      </span>
                      <div className="h-px flex-1 bg-[var(--border-subtle)]" />
                    </div>
                  )}
                  <div
                    onClick={() => setActiveGroupIdx(idx)}
                    className={`rounded-lg border p-2 transition-colors ${
                      isSelectedGroup
                        ? 'border-[var(--accent)]/70 bg-[var(--bg-surface)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-subtle)]/40'
                    }`}
                  >
                    <div className="mb-1.5 flex items-center justify-between">
                      <span className="text-xs text-[var(--text-muted)]">
                        第 {idx + 1} 组 · 包含任一词即可，忽略大小写
                      </span>
                      {(displayGroups.length > 1 || group.length > 0) && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            removeGroup(idx);
                          }}
                          className="text-xs text-[var(--text-muted)] hover:text-[var(--danger)]"
                          title={displayGroups.length > 1 ? '删除该组' : '清空该组'}
                        >
                          {displayGroups.length > 1 ? '移除' : '清空'}
                        </button>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-1">
                      {group.map((kw) => (
                        <span
                          key={kw}
                          className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-xs text-[var(--text-primary)]"
                        >
                          <span>{kw}</span>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              removeKeywordFromGroup(idx, kw);
                            }}
                            className="text-[var(--text-muted)] hover:text-[var(--danger)]"
                            aria-label={`移除 ${kw}`}
                          >
                            <X className="h-2.5 w-2.5" />
                          </button>
                        </span>
                      ))}
                      <input
                        type="text"
                        value={draft}
                        onFocus={() => setActiveGroupIdx(idx)}
                        onChange={(e) =>
                          setGroupDrafts((prev) => ({ ...prev, [idx]: e.target.value }))
                        }
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ',') {
                            e.preventDefault();
                            addKeywordToGroup(idx, draft);
                          } else if (e.key === 'Backspace' && !draft && group.length > 0) {
                            removeKeywordFromGroup(idx, group[group.length - 1]);
                          }
                        }}
                        onBlur={() => {
                          if (draft.trim()) addKeywordToGroup(idx, draft);
                        }}
                        placeholder={group.length === 0 ? '输入关键词回车添加…' : '添加…'}
                        className="min-w-[110px] flex-1 bg-transparent px-1 py-0.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
                      />
                    </div>
                  </div>
                </React.Fragment>
              );
            })}

            {displayGroups.length < MAX_GROUPS && (
              <button
                type="button"
                onClick={addGroup}
                className="inline-flex items-center gap-1 rounded-md border border-dashed border-[var(--border-subtle)] px-2 py-1 text-xs text-[var(--text-muted)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
              >
                <Plus className="h-3 w-3" />
                再加一组，需同时满足（最多 {MAX_GROUPS} 组）
              </button>
            )}
          </div>

          {/* 3. Exclude keywords */}
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2">
            <div className="mb-1 text-xs text-[var(--text-muted)]">
              排除含以下任一关键词的节点
            </div>
            <div className="flex flex-wrap items-center gap-1">
              {filter.excludeKeywords.map((kw) => (
                <span
                  key={kw}
                  className="inline-flex items-center gap-1 rounded-md border border-[var(--danger)]/30 bg-[var(--danger)]/10 px-1.5 py-0.5 text-xs text-[var(--danger)]"
                >
                  <span>! {kw}</span>
                  <button
                    type="button"
                    onClick={() => removeExcludeKeyword(kw)}
                    className="hover:opacity-70"
                    aria-label={`移除排除词 ${kw}`}
                  >
                    <X className="h-2.5 w-2.5" />
                  </button>
                </span>
              ))}
              <input
                type="text"
                value={excludeDraft}
                onChange={(e) => setExcludeDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ',') {
                    e.preventDefault();
                    addExcludeKeyword(excludeDraft);
                  } else if (
                    e.key === 'Backspace' &&
                    !excludeDraft &&
                    filter.excludeKeywords.length > 0
                  ) {
                    removeExcludeKeyword(
                      filter.excludeKeywords[filter.excludeKeywords.length - 1],
                    );
                  }
                }}
                onBlur={() => {
                  if (excludeDraft.trim()) addExcludeKeyword(excludeDraft);
                }}
                placeholder="例如：倍率、到期、剩余、官网…"
                className="min-w-[120px] flex-1 bg-transparent px-1 py-0.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
              />
            </div>
          </div>
        </div>
      ) : (
        <div className="space-y-2">
          <div>
            <label className="mb-1 block text-xs text-[var(--text-muted)]">
              保留匹配此表达式的节点（RE2，不含英文逗号）
            </label>
            <input
              type="text"
              value={filter.includeRegex ?? compiled.include}
              onChange={(e) => onChange({ ...filter, includeRegex: e.target.value })}
              placeholder="(?i)(?:港|HK|日本|JP)"
              className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1.5 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
            />
            {includeValidation.jsError && (
              <p className="mt-1 text-xs text-[var(--danger)]">
                语法错误：{includeValidation.jsError}
              </p>
            )}
            {includeValidation.notRe2 && (
              <p className="mt-1 text-xs text-[var(--warning)]">
                提示：包含 Mihomo (RE2) 不支持的语法（如前瞻/后顾/反向引用）。
              </p>
            )}
            {includeValidation.hasComma && (
              <p className="mt-1 text-xs text-[var(--danger)]">
                Shadowrocket 筛选条件不支持英文逗号。
              </p>
            )}
          </div>

          <div>
            <label className="mb-1 block text-xs text-[var(--text-muted)]">
              排除匹配此表达式的节点（可选）
            </label>
            <input
              type="text"
              value={filter.excludeRegex ?? ''}
              onChange={(e) => onChange({ ...filter, excludeRegex: e.target.value })}
              placeholder="(?i)(?:到期|剩余|倍率)"
              className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1.5 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
            />
            {excludeValidation.jsError && (
              <p className="mt-1 text-xs text-[var(--danger)]">
                语法错误：{excludeValidation.jsError}
              </p>
            )}
            {excludeValidation.notRe2 && (
              <p className="mt-1 text-xs text-[var(--warning)]">
                提示：排除正则包含 Mihomo (RE2) 不支持的语法。
              </p>
            )}
            {excludeValidation.hasComma && (
              <p className="mt-1 text-xs text-[var(--danger)]">
                Shadowrocket 筛选条件不支持英文逗号。
              </p>
            )}
          </div>
        </div>
      )}

      {!showAdvanced && (
        <details className="text-xs text-[var(--text-muted)]">
          <summary className="cursor-pointer">查看生成的正则</summary>
          <code className="mt-2 block break-all">{compiled.include}</code>
          {compiled.exclude && <code className="mt-1 block break-all">{compiled.exclude}</code>}
        </details>
      )}

      {/* 4. Live node preview */}
      <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
        <button
          type="button"
          onClick={() => setPreviewExpanded((v) => !v)}
          className="flex w-full items-center justify-between px-2.5 py-1.5 text-left"
        >
          <span className="inline-flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
            {previewExpanded ? (
              <ChevronDown className="h-3.5 w-3.5 text-[var(--text-muted)]" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5 text-[var(--text-muted)]" />
            )}
            <Search className="h-3 w-3 text-[var(--text-muted)]" />
            实时节点预览
          </span>
          <span
            className={`rounded-full px-2 py-0.5 text-xs font-medium ${
              poolNodes.length === 0
                ? 'bg-[var(--bg-subtle)] text-[var(--text-muted)]'
                : matchedNodes.length === 0
                  ? 'bg-[var(--danger)]/10 text-[var(--danger)]'
                  : 'bg-[var(--success)]/10 text-[var(--success)]'
            }`}
          >
            匹配 {matchedNodes.length} / {poolNodes.length}
          </span>
        </button>

        {previewExpanded && (
          <div className="border-t border-[var(--border-subtle)] px-2.5 py-2">
            {uncachedSubNames.length > 0 && (
              <p className="mb-1.5 text-xs text-[var(--warning)]">
                订阅「{uncachedSubNames.join('、')}」还没有节点列表，请刷新订阅后再预览。
              </p>
            )}

            {poolNodes.length === 0 ? (
              <p className="text-xs text-[var(--text-muted)]">当前所选订阅无缓存节点。</p>
            ) : (
              <div className="space-y-1.5">
                {matchedNodes.length === 0 ? (
                  <p className="text-xs text-[var(--danger)]">
                    没有匹配到任何节点，请放宽关键词或检查所选订阅。
                  </p>
                ) : (
                  <div className="max-h-36 space-y-1 overflow-y-auto pr-0.5">
                    {matchedNodes.map((n, idx) => (
                      <div
                        key={`${n.subscriptionId}:${n.name}:${idx}`}
                        className="flex items-center justify-between gap-1.5 rounded bg-[var(--bg-subtle)]/60 px-2 py-1 text-xs"
                      >
                        <span className="min-w-0 truncate text-[var(--text-primary)]" title={n.name}>
                          {n.name}
                        </span>
                        <span className="flex shrink-0 items-center gap-1 text-xs text-[var(--text-muted)]">
                          <span className="uppercase">{hasProtocol(n) ? n.type : '协议待获取'}</span>
                          {selectedSubCount > 1 && <span>· {n.subscriptionName}</span>}
                          <button
                            type="button"
                            onClick={() => handleExcludeMatchedNode(n)}
                            title="排除此节点"
                            aria-label={`排除 ${n.name}`}
                            className="ml-0.5 rounded p-0.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--danger)]/15 hover:text-[var(--danger)]"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </span>
                      </div>
                    ))}
                  </div>
                )}

                {unmatchedNodes.length > 0 && (
                  <div className="pt-1">
                    <button
                      type="button"
                      onClick={() => setShowUnmatched((v) => !v)}
                      className="inline-flex items-center gap-1 text-xs text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    >
                      {showUnmatched ? (
                        <ChevronDown className="h-3 w-3" />
                      ) : (
                        <ChevronRight className="h-3 w-3" />
                      )}
                      未匹配节点（{unmatchedNodes.length} 个）
                    </button>
                    {showUnmatched && (
                      <div className="mt-1.5 space-y-1">
                        {unmatchedNodes.length > 8 && (
                          <div className="relative">
                            <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-[var(--text-muted)]" />
                            <input
                              type="text"
                              value={unmatchedQuery}
                              onChange={(e) => setUnmatchedQuery(e.target.value)}
                              placeholder="搜索未匹配节点…"
                              className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] py-1 pl-6 pr-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
                            />
                          </div>
                        )}
                        <div className="max-h-32 space-y-0.5 overflow-y-auto pr-0.5">
                          {filteredUnmatchedNodes.length === 0 ? (
                            <p className="px-2 py-1 text-xs text-[var(--text-muted)]">
                              没有符合搜索条件的未匹配节点
                            </p>
                          ) : (
                            filteredUnmatchedNodes.map((n, idx) => (
                              <div
                                key={`u:${n.subscriptionId}:${n.name}:${idx}`}
                                className="flex items-center justify-between gap-1.5 rounded px-2 py-0.5 text-xs text-[var(--text-muted)] hover:bg-[var(--bg-subtle)]/50"
                              >
                                <span className="min-w-0 truncate opacity-75" title={n.name}>
                                  {n.name}
                                </span>
                                <span className="flex shrink-0 items-center gap-1.5">
                                  <span className="text-xs uppercase opacity-65">{hasProtocol(n) ? n.type : '协议待获取'}</span>
                                  <button
                                    type="button"
                                    onClick={() => handleIncludeUnmatchedNode(n)}
                                    title="将此节点加入筛选"
                                    className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-xs font-medium text-[var(--accent)] transition-colors hover:bg-[var(--accent-soft)]"
                                  >
                                    <Plus className="h-2.5 w-2.5" />
                                    加入
                                  </button>
                                </span>
                              </div>
                            ))
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
