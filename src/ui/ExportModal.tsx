import { formatAppTime } from '@/lib/display';
import { displayNotice } from './displayLabels';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ClipboardCheck,
  Copy,
  ExternalLink,
  FileCode2,
  Info,
  Loader2,
  QrCode,
  ShieldAlert,
  Square,
  Terminal,
  Trash2,
  Wifi,
  X,
} from 'lucide-react';
import QRCode from 'qrcode';
import { stringify as stringifyYaml } from 'yaml';
import { compileMihomo, type MihomoCompileOptions } from '@shared/compile/mihomo';
import { compileShadowrocket } from '@shared/compile/shadowrocket';
import { sha256Hex } from '@shared/meta';
import type { ChecklistItem, CompileTarget, Project } from '@shared/model/types';
import { showToast } from '@/lib/projectStore';
import { MihomoBackupOptions, MihomoRuleOptions, useMihomoBackups } from './MihomoExportOptions';
import { ShadowrocketAuxiliaries } from './ShadowrocketAuxiliaries';
import { ShadowrocketGuide, ShadowrocketGuideDetails, checklistItemKey } from './ShadowrocketGuide';
import { CloudflarePublishPanel } from './CloudflarePublishPanel';
import {
  listLanIps,
  mihomoCheck,
  openExternalUrl,
  pickSavePath,
  publishLanStart,
  publishLanStop,
  publishLoopbackOnce,
  toTauriCommandError,
  writeTextFile,
  type CfStatus,
  type LanIpInfo,
  type MihomoCheckResult,
  type PublishLanResult,
} from '@/lib/tauri';

export interface ExportModalProps {
  open: boolean;
  onClose: () => void;
  project: Project;
  secrets: Record<string, string>;
  initialTarget: CompileTarget;
  ruleSetCache?: MihomoCompileOptions['ruleSetCache'];
  onTargetChange?: (target: CompileTarget) => void;
  sandboxBoardName?: string | null;
}

type ExportPage = 'options' | 'advanced' | 'source' | 'passthrough' | 'publish';
type ExportMethod = 'file' | 'link';

function Choice({ name, value, label, detail, checked, onSelect }: {
  name: string;
  value: string;
  label: string;
  detail: string;
  checked: boolean;
  onSelect: () => void;
}) {
  return (
    <label className={`flex min-h-12 min-w-0 cursor-pointer items-center gap-2.5 rounded-xl border px-3 py-3 transition-colors ${
      checked ? 'border-[var(--accent)] bg-[var(--accent)]/5' :
        'border-[var(--border-subtle)] bg-[var(--bg-card)] hover:bg-[var(--bg-subtle)]'
    }`}>
      <input type="radio" className="size-3.5 shrink-0 accent-[var(--accent)]" name={name}
        value={value} checked={checked} onChange={onSelect} />
      <span className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
        <span className="font-medium">{label}</span>
        <span className="text-xs tabular-nums text-[var(--text-muted)]">{detail}</span>
      </span>
    </label>
  );
}

const quietButton = 'inline-flex items-center justify-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] px-3.5 py-1.5 font-medium hover:bg-[var(--bg-subtle)]';
const primaryButton = 'inline-flex items-center justify-center gap-1.5 rounded-lg bg-[var(--accent)] px-4 py-1.5 font-medium text-[var(--accent-ink)] hover:opacity-90 disabled:opacity-50';

interface DiffLine {
  kind: 'same' | 'add' | 'del';
  text: string;
}

interface ExportDiffSummary {
  added: number;
  removed: number;
  hashChanged: boolean;
  lines: DiffLine[];
}

// In-memory only: previous exported text snapshots for session diff (NEVER stored in localStorage!)
const lastExportTextMemory = new Map<string, string>();

function exportHashStorageKey(projectId: string, target: CompileTarget): string {
  return `rocket-studio:last-export-hash:${projectId}:${target}`;
}

function checklistStorageKey(projectId: string): string {
  return `rocket-studio:checklist:${projectId}`;
}

function readStoredExportHash(projectId: string, target: CompileTarget): string | null {
  try {
    return window.localStorage.getItem(exportHashStorageKey(projectId, target));
  } catch {
    return null;
  }
}

function saveExportRecord(projectId: string, target: CompileTarget, text: string): void {
  const key = `${projectId}:${target}`;
  lastExportTextMemory.set(key, text);
  try {
    window.localStorage.setItem(exportHashStorageKey(projectId, target), sha256Hex(text));
  } catch {
    // ignore storage quota errors
  }
}

function readChecklistState(projectId: string): Record<string, boolean> {
  try {
    const raw = window.localStorage.getItem(checklistStorageKey(projectId));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const clean: Record<string, boolean> = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === 'boolean') clean[k] = v;
      }
      return clean;
    }
  } catch {
    // ignore parse failure
  }
  return {};
}

function saveChecklistState(projectId: string, state: Record<string, boolean>): void {
  try {
    window.localStorage.setItem(checklistStorageKey(projectId), JSON.stringify(state));
  } catch {
    // ignore
  }
}

function computeSimpleLineDiff(prevText: string, nextText: string): DiffLine[] {
  const a = prevText.split('\n');
  const b = nextText.split('\n');

  // Trim common prefix & suffix for fast diff
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA -= 1;
    endB -= 1;
  }

  const midA = a.slice(start, endA + 1);
  const midB = b.slice(start, endB + 1);

  const lines: DiffLine[] = [];
  // Fallback linear diff if middle section is very large
  if (midA.length * midB.length > 250_000) {
    for (const l of midA) lines.push({ kind: 'del', text: l });
    for (const l of midB) lines.push({ kind: 'add', text: l });
    return lines;
  }

  // Standard LCS DP on middle slice
  const m = midA.length;
  const n = midB.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      if (midA[i] === midB[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
  }

  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (midA[i] === midB[j]) {
      lines.push({ kind: 'same', text: midA[i] });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      lines.push({ kind: 'del', text: midA[i] });
      i += 1;
    } else {
      lines.push({ kind: 'add', text: midB[j] });
      j += 1;
    }
  }
  while (i < m) {
    lines.push({ kind: 'del', text: midA[i] });
    i += 1;
  }
  while (j < n) {
    lines.push({ kind: 'add', text: midB[j] });
    j += 1;
  }

  return lines;
}

function renderHighlightedLine(line: string, target: CompileTarget): React.ReactNode {
  const trimmed = line.trim();
  if (trimmed.startsWith('#')) {
    return <span style={{ color: 'var(--text-muted)' }}>{line}</span>;
  }
  if (target === 'shadowrocket') {
    if (/^\[[^\]]+\]$/.test(trimmed)) {
      return (
        <span style={{ color: 'var(--accent)' }} className="font-semibold">
          {line}
        </span>
      );
    }
    const eqIdx = line.indexOf('=');
    if (eqIdx > 0 && !trimmed.includes(',')) {
      return (
        <>
          <span style={{ color: 'var(--accent)' }}>{line.slice(0, eqIdx)}</span>
          <span>{line.slice(eqIdx)}</span>
        </>
      );
    }
    const commaIdx = line.indexOf(',');
    if (commaIdx > 0 && /^[A-Z0-9-]+$/.test(line.slice(0, commaIdx).trim())) {
      return (
        <>
          <span style={{ color: 'var(--accent)' }} className="font-medium">
            {line.slice(0, commaIdx)}
          </span>
          <span>{line.slice(commaIdx)}</span>
        </>
      );
    }
    return <span>{line}</span>;
  }

  // Mihomo YAML
  const colonIdx = line.indexOf(':');
  if (colonIdx > 0 && !trimmed.startsWith('-')) {
    const keyPart = line.slice(0, colonIdx);
    const rest = line.slice(colonIdx);
    const isTopLevel = !keyPart.startsWith(' ');
    return (
      <>
        <span
          style={{ color: 'var(--accent)' }}
          className={isTopLevel ? 'font-semibold' : ''}
        >
          {keyPart}
        </span>
        <span>{rest}</span>
      </>
    );
  }
  return <span>{line}</span>;
}

function formatCountdown(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const mm = String(Math.floor(s / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

export const ExportModal: React.FC<ExportModalProps> = ({
  open,
  onClose,
  project,
  secrets,
  initialTarget,
  ruleSetCache,
  onTargetChange,
  sandboxBoardName,
}) => {
  const [tab, setTab] = useState<CompileTarget>(initialTarget);
  const [page, setPage] = useState<ExportPage>('options');
  const [method, setMethod] = useState<ExportMethod | null>(null);
  const [cloudStatus, setCloudStatus] = useState<CfStatus | null>(null);
  const [saving, setSaving] = useState(false);
  const dialog = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const initialTargetRef = useRef(initialTarget);
  initialTargetRef.current = initialTarget;
  const [useHomeSubscriptions, setUseHomeSubscriptions] = useState<boolean | undefined>(undefined);
  const [keepRemoteRules, setKeepRemoteRules] = useState(false);
  const [diffExpanded, setDiffExpanded] = useState(false);
  const [exportVersion, setExportVersion] = useState(0);

  // Clipboard 30s clear prompt state (Section 12.2)
  const [clipboardCountdown, setClipboardCountdown] = useState<number | null>(null);
  const clipboardTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // LAN publish state (Shadowrocket only)
  const [lanIps, setLanIps] = useState<LanIpInfo[]>([]);
  const [selectedBindIp, setSelectedBindIp] = useState('');
  const [lanLoading, setLanLoading] = useState(false);
  const [lanError, setLanError] = useState<string | null>(null);
  const [lanPublish, setLanPublish] = useState<PublishLanResult | null>(null);
  const [lanQrDataUrl, setLanQrDataUrl] = useState<string | null>(null);
  const [lanSecondsLeft, setLanSecondsLeft] = useState<number>(0);

  // Clash Verge Rev one-click import state (Mihomo only)
  const [vergeLoading, setVergeLoading] = useState(false);
  const [vergeStatus, setVergeStatus] = useState<string | null>(null);
  const [vergeError, setVergeError] = useState<string | null>(null);

  // Mihomo -t check state
  const [checkingMihomo, setCheckingMihomo] = useState(false);
  const [mihomoCheckResult, setMihomoCheckResult] = useState<MihomoCheckResult | null>(null);
  const [mihomoCheckError, setMihomoCheckError] = useState<string | null>(null);

  // Checklist state (Section 6.4 - booleans only in localStorage)
  const [checklistChecked, setChecklistChecked] = useState<Record<string, boolean>>({});

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setTab(initialTargetRef.current);
    setPage('options');
    setMethod(null);
    setCloudStatus(null);
    setUseHomeSubscriptions(undefined);
    setKeepRemoteRules(false);
    setDiffExpanded(false);
    setChecklistChecked(readChecklistState(project.id));
    setVergeStatus(null);
    setVergeError(null);
    setMihomoCheckResult(null);
    setMihomoCheckError(null);
    setLanError(null);

    void listLanIps()
      .then((ips) => {
        if (cancelled) return;
        setLanIps(ips);
        if (ips.length > 0) setSelectedBindIp((prev) => prev || ips[0].ip);
      })
      .catch(() => {
        if (!cancelled) setLanIps([]);
      });
    return () => {
      cancelled = true;
    };
  }, [open, project.id]);

  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement;
    return () => {
      if (previous instanceof HTMLElement) previous.focus();
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    scroller.current?.scrollTo(0, 0);
    dialog.current?.focus();
  }, [open, page]);

  // Clipboard countdown timer
  const countdownActive = clipboardCountdown !== null && clipboardCountdown > 0;
  useEffect(() => {
    if (!countdownActive) return;
    const timer = setInterval(() => {
      setClipboardCountdown((prev) => (prev === null ? null : Math.max(0, prev - 1)));
    }, 1000);
    clipboardTimerRef.current = timer;
    return () => {
      clearInterval(timer);
      clipboardTimerRef.current = null;
    };
  }, [countdownActive]);

  // LAN TTL countdown
  useEffect(() => {
    if (!lanPublish) {
      setLanSecondsLeft(0);
      return;
    }
    const updateRemaining = () => {
      const exp = Date.parse(lanPublish.expiresAt);
      const left = Math.max(0, Math.ceil((exp - Date.now()) / 1000));
      setLanSecondsLeft(left);
      if (left <= 0) {
        setLanPublish(null);
        setLanQrDataUrl(null);
      }
    };
    updateRemaining();
    const timer = setInterval(updateRemaining, 1000);
    return () => clearInterval(timer);
  }, [lanPublish]);

  const srResult = useMemo(
    () => (open ? compileShadowrocket(project, secrets, { useHomeSubscriptions }) : null),
    [open, project, secrets, useHomeSubscriptions],
  );
  const mihomoResult = useMemo(
    () => (open ? compileMihomo(project, secrets, { ruleSetCache, keepRemoteRules }) : null),
    [open, project, secrets, ruleSetCache, keepRemoteRules],
  );

  const activeText = tab === 'shadowrocket' ? (srResult?.conf ?? '') : (mihomoResult?.yaml ?? '');
  const activeWarnings = tab === 'shadowrocket' ? (srResult?.warnings ?? []) : (mihomoResult?.warnings ?? []);

  const srContainsSubUrls = useMemo(
    () => /(?:^|,)\s*(?:update-url|policy-path)\s*=\s*https?:\/\//im.test(srResult?.conf ?? '') ||
      project.manualNodes.some(n => Boolean(secrets[n.uriSecretRef]?.trim())),
    [project.manualNodes, secrets, srResult],
  );
  const mihomoContainsSubUrls = useMemo(
    () =>
      project.subscriptions.some((s) => Boolean(secrets[s.urlSecretRef]?.trim())) ||
      project.manualNodes.some((n) => Boolean(secrets[n.uriSecretRef]?.trim())),
    [project.subscriptions, project.manualNodes, secrets],
  );
  const containsSubUrls =
    tab === 'shadowrocket' ? srContainsSubUrls : mihomoContainsSubUrls;

  const diffSummary = useMemo<ExportDiffSummary | null>(() => {
    if (!open || page !== 'source') return null;
    const prevHash = readStoredExportHash(project.id, tab);
    const currentHash = sha256Hex(activeText);
    const prevText = lastExportTextMemory.get(`${project.id}:${tab}`);

    if (!prevHash && !prevText) return null;
    if (prevHash === currentHash) {
      return { added: 0, removed: 0, hashChanged: false, lines: [] };
    }
    if (prevText !== undefined) {
      const diffLines = computeSimpleLineDiff(prevText, activeText);
      let added = 0;
      let removed = 0;
      for (const l of diffLines) {
        if (l.kind === 'add') added += 1;
        if (l.kind === 'del') removed += 1;
      }
      return { added, removed, hashChanged: true, lines: diffLines };
    }
    return { added: 0, removed: 0, hashChanged: true, lines: [] };
  }, [open, page, tab, project.id, activeText, exportVersion]);

  const passthroughMihomoText = useMemo(() => {
    if (!project.passthrough.mihomo || Object.keys(project.passthrough.mihomo).length === 0) {
      return '';
    }
    try {
      return stringifyYaml(project.passthrough.mihomo);
    } catch {
      return JSON.stringify(project.passthrough.mihomo, null, 2);
    }
  }, [project.passthrough.mihomo]);

  const hasPassthrough = Boolean(
    (project.passthrough.shadowrocket?.general?.length ?? 0) > 0 ||
      (project.passthrough.shadowrocket?.sections?.length ?? 0) > 0 ||
      passthroughMihomoText,
  );

  const published = cloudStatus?.published;
  const hasLink = tab === 'shadowrocket' ? published?.shadowrocketUrl : published?.mihomoUrl;
  const updated = hasLink && published?.publishedAt ? new Date(published.publishedAt) : null;
  const linkDetail = updated && Number.isFinite(updated.getTime())
    ? '上次更新 ' + formatAppTime(updated)
    : hasLink ? '已发布' : '尚未发布';
  const activeMethod = method ?? (hasLink ? 'link' : 'file');
  const localMihomo = tab === 'mihomo' && activeMethod === 'file';
  const backups = useMihomoBackups(open && localMihomo, project, secrets);
  useEffect(() => {
    setMihomoCheckResult(null);
    setMihomoCheckError(null);
  }, [mihomoResult?.yaml]);

  if (!open) return null;

  const lines = page === 'source' && activeText ? activeText.split('\n') : [];

  const handleSaveFile = async (target: CompileTarget) => {
    if (backups.blocked) return;
    const attach = target === 'mihomo' && localMihomo && backups.payloads.size > 0;
    setSaving(true);
    const ext = target === 'shadowrocket' ? 'conf' : 'yaml';
    const defaultName = `${project.name || 'rocket-studio'}${attach ? '-含备用节点' : ''}.${ext}`;
    try {
      // Never feed backup credentials to MCP, the clipboard, Cloudflare, or the preview history.
      let text = target === 'shadowrocket' ? (srResult?.conf ?? '') : (mihomoResult?.yaml ?? '');
      if (attach) {
        try {
          text = compileMihomo(project, secrets, { ruleSetCache, keepRemoteRules, providerBackups: backups.payloads }).yaml;
        } catch {
          showToast({ message: '无法写入备用节点。请确认订阅和链路所用的落地节点仍然可用。', variant: 'error' });
          return;
        }
      }
      const path = await pickSavePath({
        defaultName,
        filterName: target === 'shadowrocket' ? 'Shadowrocket Config' : 'Mihomo YAML',
        extensions: target === 'shadowrocket' ? ['conf'] : ['yaml', 'yml'],
      });
      if (!path) return;
      await writeTextFile({ path, text });
      if (!attach) saveExportRecord(project.id, target, text);
      setExportVersion((v) => v + 1);
      showToast({ message: `已保存到 ${path}`, variant: 'success' });
    } catch (err) {
      const tauriErr = toTauriCommandError(err, 'EXPORT_SAVE_FAILED');
      showToast({ message: `保存失败：${tauriErr.message}`, variant: 'error' });
    } finally {
      setSaving(false);
    }
  };

  const handleCopyConfig = async (target: CompileTarget) => {
    const text = target === 'shadowrocket' ? (srResult?.conf ?? '') : (mihomoResult?.yaml ?? '');
    try {
      await navigator.clipboard.writeText(text);
      saveExportRecord(project.id, target, text);
      setExportVersion((v) => v + 1);
      setClipboardCountdown(30);
      showToast({ message: '已复制到剪贴板', variant: 'success' });
    } catch (err) {
      showToast({
        message: `复制失败：${err instanceof Error ? err.message : String(err)}`,
        variant: 'error',
      });
    }
  };

  const handleClearClipboard = async () => {
    try {
      await navigator.clipboard.writeText('');
      setClipboardCountdown(null);
      showToast({ message: '已清空剪贴板', variant: 'info' });
    } catch {
      setClipboardCountdown(null);
    }
  };

  const handleStartLanPublish = async () => {
    if (!srResult) return;
    setLanLoading(true);
    setLanError(null);
    try {
      const bindIp = selectedBindIp || lanIps[0]?.ip || '127.0.0.1';
      const safeName =
        (project.name || '')
          .replace(/[^A-Za-z0-9_-]+/g, '_')
          .replace(/^_+|_+$/g, '') || 'rocket-studio';
      const res = await publishLanStart({
        text: srResult.conf,
        fileName: `${safeName}.conf`,
        ttlSec: 600,
        bindIp,
      });
      const qr = await QRCode.toDataURL(res.url, { width: 176, margin: 1 });
      setLanPublish(res);
      setLanQrDataUrl(qr);
      saveExportRecord(project.id, 'shadowrocket', srResult.conf);
      setExportVersion((v) => v + 1);
    } catch (err) {
      const tauriErr = toTauriCommandError(err, 'LAN_PUBLISH_FAILED');
      setLanError(tauriErr.message);
    } finally {
      setLanLoading(false);
    }
  };

  const handleStopLanPublish = async () => {
    try {
      await publishLanStop();
    } catch {
      // ignore
    } finally {
      setLanPublish(null);
      setLanQrDataUrl(null);
    }
  };

  const handleImportToVerge = async () => {
    if (!mihomoResult) return;
    setVergeLoading(true);
    setVergeError(null);
    setVergeStatus(null);
    try {
      const res = await publishLoopbackOnce({
        text: mihomoResult.yaml,
        fileName: 'rocket-studio.yaml',
        ttlSec: 120,
      });
      const deepLink = `clash://install-config?url=${encodeURIComponent(res.url)}&name=${encodeURIComponent(project.name || 'Rocket Studio')}`;
      await openExternalUrl(deepLink);
      saveExportRecord(project.id, 'mihomo', mihomoResult.yaml);
      setExportVersion((v) => v + 1);
      setVergeStatus(
        '已请求 Clash Verge Rev 导入。本机链接有效期为 2 分钟。',
      );
    } catch (err) {
      const tauriErr = toTauriCommandError(err, 'VERGE_IMPORT_FAILED');
      setVergeError(
        `无法打开 Clash Verge Rev：${tauriErr.message}。可改用本地文件导入。`,
      );
    } finally {
      setVergeLoading(false);
    }
  };

  const handleRunMihomoCheck = async () => {
    if (!mihomoResult) return;
    setCheckingMihomo(true);
    setMihomoCheckError(null);
    setMihomoCheckResult(null);
    try {
      const res = await mihomoCheck({ yaml: mihomoResult.yaml });
      setMihomoCheckResult(res);
    } catch (err) {
      const tauriErr = toTauriCommandError(err, 'MIHOMO_CHECK_FAILED');
      setMihomoCheckError(tauriErr.message);
    } finally {
      setCheckingMihomo(false);
    }
  };

  const handleToggleChecklistItem = (item: ChecklistItem) => {
    const key = checklistItemKey(item);
    setChecklistChecked((prev) => {
      const next = { ...prev, [key]: !prev[key] };
      saveChecklistState(project.id, next);
      return next;
    });
  };

  const subscriptionLink = (name: string) => {
    const sub = project.subscriptions.find(s => s.name === name);
    const url = sub && secrets[sub.urlSecretRef]?.trim();
    return url && /^https?:\/\//i.test(url) ? url : undefined;
  };

  const handleCopySubUrlByName = async (subscriptionName: string) => {
    const secretVal = subscriptionLink(subscriptionName);
    if (!secretVal) {
      showToast({ message: `订阅「${subscriptionName}」尚未配置链接`, variant: 'warning' });
      return;
    }
    try {
      await navigator.clipboard.writeText(secretVal);
      setClipboardCountdown(30);
      showToast({ message: `已复制「${subscriptionName}」的订阅链接`, variant: 'success' });
    } catch {
      showToast({ message: '复制失败', variant: 'error' });
    }
  };

  const heading = {
    options: '导出配置', advanced: '高级选项', source: '配置原文', passthrough: '原样保留', publish: '订阅链接',
  }[page];
  const back = () => setPage(page === 'source' || page === 'passthrough' ? 'advanced' : 'options');
  const chooseTarget = (target: CompileTarget) => {
    setMethod(activeMethod);
    setTab(target);
    setDiffExpanded(false);
    onTargetChange?.(target);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-label={heading} ref={dialog} tabIndex={-1}
        onKeyDown={e => {
          e.stopPropagation();
          if (e.key === 'Escape') {
            e.preventDefault();
            if (page === 'options') onClose();
            else back();
          }
          if (e.key === 'Tab') {
            const controls = [...e.currentTarget.querySelectorAll<HTMLElement>('button, input, select, [tabindex="0"]')]
              .filter(el => el.offsetParent && !el.matches(':disabled, input[type="radio"]:not(:checked)'));
            const first = controls[0];
            const last = controls[controls.length - 1];
            if (e.shiftKey && (e.target === first || e.target === dialog.current)) {
              e.preventDefault();
              last?.focus();
            } else if (!e.shiftKey && e.target === last) {
              e.preventDefault();
              first?.focus();
            }
          }
        }}
        className="flex max-h-[calc(100vh-2rem)] w-full max-w-[580px] flex-col overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[13px] leading-5 text-[var(--text-primary)] outline-none">
        <header className="flex shrink-0 items-center justify-between gap-3 px-6 pb-4 pt-5">
          <div className="flex items-center gap-2">
            {page !== 'options' && (
              <button type="button" onClick={back} aria-label="返回" className="rounded-lg p-1.5 hover:bg-[var(--bg-subtle)]">
                <ArrowLeft size={16} />
              </button>
            )}
            <h2 className="text-base font-semibold">{heading}</h2>
          </div>
          <button type="button" onClick={onClose} aria-label="关闭导出对话框"
            className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)]">
            <X size={16} />
          </button>
        </header>
        <div ref={scroller} className="min-h-0 overflow-y-auto px-6 pb-5">
          {page === 'options' && (
            <div className="space-y-4">
              {sandboxBoardName && (
                <p className="text-xs text-[var(--accent)]">
                  导出主配置 · 不含「{sandboxBoardName}」
                </p>
              )}
              <fieldset>
                <legend className="mb-2 font-medium">格式</legend>
                <div className="grid grid-cols-2 gap-3">
                  <Choice name="export-format" value="shadowrocket" label="Shadowrocket" detail=".conf"
                    checked={tab === 'shadowrocket'} onSelect={() => chooseTarget('shadowrocket')} />
                  <Choice name="export-format" value="mihomo" label="Mihomo" detail=".yaml"
                    checked={tab === 'mihomo'} onSelect={() => chooseTarget('mihomo')} />
                </div>
              </fieldset>
              <fieldset>
                <legend className="mb-2 font-medium">方式</legend>
                <div className="grid grid-cols-2 gap-3">
                  <Choice name="export-method" value="link" label="订阅链接" detail={'· ' + linkDetail}
                    checked={activeMethod === 'link'} onSelect={() => setMethod('link')} />
                  <Choice name="export-method" value="file" label="文件" detail="· 保存到本地"
                    checked={activeMethod === 'file'} onSelect={() => setMethod('file')} />
                </div>
              </fieldset>
              {tab === 'shadowrocket' && srResult && <ShadowrocketAuxiliaries
                groups={srResult.auxiliaryGroups} before={srResult.unmergedAuxiliaryGroupCount}
                pools={srResult.homePools}
                useHomeSubscriptions={useHomeSubscriptions ?? srResult.homePools.some(pool => pool.merged)}
                onUseHomeSubscriptions={setUseHomeSubscriptions} />}
              {tab === 'shadowrocket' && srResult && <ShadowrocketGuide data={srResult} />}
              {tab === 'mihomo' && mihomoResult && <>
                {localMihomo && <MihomoBackupOptions
                  subscriptions={project.subscriptions.filter(s => mihomoResult.providerSubscriptionIds.includes(s.id))}
                  backups={backups} saving={saving} />}
                <MihomoRuleOptions snapshots={mihomoResult.ruleSnapshots} keepRemote={keepRemoteRules}
                  onChange={setKeepRemoteRules} />
              </>}
              {containsSubUrls && (
                <p className="flex items-center gap-1.5 text-xs text-[var(--text-muted)]">
                  <ShieldAlert size={14} className="shrink-0 text-[var(--warning)]" />
                  {tab === 'mihomo' ? '配置可能包含订阅链接或节点凭据，请勿公开分享。' : '配置可能包含节点凭据，请勿公开分享。'}
                </p>
              )}
            </div>
          )}
          <div hidden={page !== 'publish'}>
            <CloudflarePublishPanel
              key={project.id}
              projectId={project.id}
              onStatusChange={setCloudStatus}
              activeTarget={tab}
              shadowrocketText={srResult?.conf ?? null}
              mihomoText={mihomoResult?.yaml ?? null}
              shadowrocketContainsSubUrls={srContainsSubUrls}
              mihomoContainsSubUrls={mihomoContainsSubUrls}
            />
          </div>
          {page === 'advanced' && (
            <div className="space-y-3">
              {backups.payloads.size > 0 && <p className="text-xs text-[var(--warning)]">
                备用节点只随「导出含备用节点的文件」保存。原文、复制、检查和一键导入均不包含备用节点。
              </p>}
              <div className="flex flex-wrap gap-2">
                <button type="button" onClick={() => setPage('source')} className={quietButton}>
                  <FileCode2 size={14} />查看配置原文
                </button>
                <button type="button" onClick={() => setPage('passthrough')} className={quietButton}>
                  原样保留{hasPassthrough ? ' · 有内容' : ''}
                </button>
                <button type="button" onClick={() => void handleCopyConfig(tab)} className={quietButton}>
                  <Copy size={14} />复制配置
                </button>
              </div>
              {tab === 'shadowrocket' && srResult && (
                <ShadowrocketGuideDetails data={srResult} checked={checklistChecked}
                  onToggle={handleToggleChecklistItem} onCopyLink={handleCopySubUrlByName}
                  canCopyLink={name => !!subscriptionLink(name)} />
              )}
              {/* Shadowrocket LAN Publish (Section 11.1 & 13.10) */}
              {tab === 'shadowrocket' && (
                <div
                  style={{
                    backgroundColor: 'var(--bg-app)',
                    borderColor: 'var(--border-subtle)',
                  }}
                  className="space-y-2.5 rounded-xl border p-3"
                >
                  <div className="flex items-center justify-between">
                    <span className="flex items-center gap-1.5 text-xs font-semibold">
                      <Wifi className="h-3.5 w-3.5" style={{ color: 'var(--accent)' }} />
                      局域网分享 · Shadowrocket 扫码下载
                    </span>
                    {lanPublish && (
                      <span
                        style={{ color: 'var(--success)' }}
                        className="font-mono text-xs font-semibold"
                      >
                        {formatCountdown(lanSecondsLeft)}
                      </span>
                    )}
                  </div>

                  <p className="text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                    {srContainsSubUrls && '配置可能包含节点凭据。'}链接有效期内，同一局域网内持链接者均可下载。
                  </p>

                  {!lanPublish ? (
                    <div className="flex items-center gap-2">
                      {lanIps.length > 0 && (
                        <select
                          value={selectedBindIp}
                          onChange={(e) => setSelectedBindIp(e.target.value)}
                          style={{
                            backgroundColor: 'var(--bg-surface)',
                            borderColor: 'var(--border-subtle)',
                          }}
                          className="min-w-0 flex-1 rounded-lg border px-2 py-1.5 text-xs outline-none"
                        >
                          {lanIps.map((ip) => (
                            <option key={`${ip.name}-${ip.ip}`} value={ip.ip}>
                              {ip.ip} ({ip.name})
                            </option>
                          ))}
                        </select>
                      )}
                      <button
                        type="button"
                        disabled={lanLoading}
                        onClick={() => void handleStartLanPublish()}
                        style={{
                          backgroundColor: 'var(--bg-surface)',
                          borderColor: 'var(--accent)',
                          color: 'var(--accent)',
                        }}
                        className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium hover:bg-[var(--accent-soft)] disabled:opacity-50"
                      >
                        {lanLoading ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <QrCode className="h-3.5 w-3.5" />
                        )}
                        分享 10 分钟
                      </button>
                    </div>
                  ) : (
                    <div className="space-y-2.5">
                      {lanQrDataUrl && (
                        <div className="flex justify-center rounded-lg bg-white p-2.5">
                          <img
                            src={lanQrDataUrl}
                            alt="局域网配置下载二维码"
                            className="h-40 w-40"
                          />
                        </div>
                      )}
                      <div className="flex items-center gap-1.5">
                        <code
                          style={{
                            backgroundColor: 'var(--bg-surface)',
                            borderColor: 'var(--border-subtle)',
                          }}
                          className="min-w-0 flex-1 truncate rounded border px-2 py-1 text-xs"
                        >
                          {lanPublish.url}
                        </code>
                        <button
                          type="button"
                          onClick={() => {
                            void navigator.clipboard
                              .writeText(lanPublish.url)
                              .then(() =>
                                showToast({ message: '已复制局域网下载链接', variant: 'info' }),
                              )
                              .catch(() =>
                                showToast({ message: '复制链接失败', variant: 'error' }),
                              );
                          }}
                          style={{ backgroundColor: 'var(--bg-subtle)' }}
                          className="shrink-0 rounded p-1.5"
                          title="复制链接"
                        >
                          <Copy className="h-3 w-3" />
                        </button>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleStopLanPublish()}
                        style={{
                          backgroundColor: 'rgba(220, 38, 38, 0.1)',
                          color: 'var(--danger)',
                        }}
                        className="flex w-full items-center justify-center gap-1.5 rounded-lg py-1.5 text-xs font-medium"
                      >
                        <Square className="h-3 w-3" />
                        停止分享
                      </button>
                    </div>
                  )}

                  {lanError && (
                    <div
                      style={{ color: 'var(--danger)' }}
                      className="flex items-center justify-between text-xs"
                    >
                      <span>{lanError}</span>
                      <button
                        type="button"
                        onClick={() => void handleStartLanPublish()}
                        className="underline"
                      >
                        重试
                      </button>
                    </div>
                  )}
                </div>
              )}

              {/* Mihomo Actions: Clash Verge Rev One-Click + mihomo -t Check */}
              {tab === 'mihomo' && (
                <div className="space-y-2">
                  <button
                    type="button"
                    disabled={vergeLoading}
                    onClick={() => void handleImportToVerge()}
                    style={{
                      backgroundColor: 'var(--accent-soft)',
                      borderColor: 'var(--accent)',
                      color: 'var(--accent)',
                    }}
                    className="flex w-full items-center justify-center gap-1.5 rounded-lg border py-2 text-xs font-semibold transition-opacity hover:opacity-90 disabled:opacity-50"
                  >
                    {vergeLoading ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <ExternalLink className="h-3.5 w-3.5" />
                    )}
                    一键导入 Clash Verge Rev
                  </button>

                  {vergeStatus && (
                    <div
                      style={{
                        backgroundColor: 'rgba(22, 163, 74, 0.08)',
                        borderColor: 'var(--success)',
                      }}
                      className="rounded-lg border p-2.5 text-xs leading-relaxed"
                    >
                      {vergeStatus}
                    </div>
                  )}
                  {vergeError && (
                    <div
                      style={{
                        backgroundColor: 'rgba(220, 38, 38, 0.08)',
                        borderColor: 'var(--danger)',
                        color: 'var(--danger)',
                      }}
                      className="rounded-lg border p-2.5 text-xs leading-relaxed"
                    >
                      {vergeError}
                    </div>
                  )}

                  <button
                    type="button"
                    disabled={checkingMihomo}
                    onClick={() => void handleRunMihomoCheck()}
                    style={{
                      backgroundColor: 'var(--bg-app)',
                      borderColor: 'var(--border-subtle)',
                    }}
                    className="flex w-full items-center justify-center gap-1.5 rounded-lg border py-2 text-xs font-medium hover:bg-[var(--bg-subtle)] disabled:opacity-50"
                  >
                    {checkingMihomo ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Terminal className="h-3.5 w-3.5" />
                    )}
                    检查 Mihomo 配置
                  </button>
                  <p className="text-xs text-[var(--text-muted)]">
                    只检查配置能否加载。通过后，订阅仍可能因限时开放或访问权限不足而无法更新。
                  </p>

                  {mihomoCheckResult && (
                    <div
                      style={{
                        backgroundColor: mihomoCheckResult.ok
                          ? 'rgba(22, 163, 74, 0.08)'
                          : 'rgba(220, 38, 38, 0.08)',
                        borderColor: mihomoCheckResult.ok
                          ? 'var(--success)'
                          : 'var(--danger)',
                      }}
                      className="rounded-lg border p-2.5 text-xs"
                    >
                      <div
                        style={{
                          color: mihomoCheckResult.ok ? 'var(--success)' : 'var(--danger)',
                        }}
                        className="mb-1 flex items-center gap-1 font-semibold"
                      >
                        {mihomoCheckResult.ok ? (
                          <CheckCircle2 className="h-3.5 w-3.5" />
                        ) : (
                          <AlertCircle className="h-3.5 w-3.5" />
                        )}
                        {mihomoCheckResult.ok ? 'Mihomo 内核检查通过' : 'Mihomo 内核检查未通过'}
                      </div>
                      {mihomoCheckResult.output && (
                        <pre className="font-mono max-h-28 overflow-auto whitespace-pre-wrap break-all text-xs opacity-90">
                          {mihomoCheckResult.output}
                        </pre>
                      )}
                    </div>
                  )}

                  {mihomoCheckError && (
                    <div
                      style={{
                        backgroundColor: 'rgba(217, 119, 6, 0.1)',
                        color: 'var(--warning)',
                      }}
                      className="rounded-lg p-2.5 text-xs"
                    >
                      {mihomoCheckError}
                    </div>
                  )}
                </div>
              )}
              {/* Warnings List */}
              <div className="space-y-2">
                <div className="flex items-center justify-between text-xs font-semibold">
                  <span>提示</span>
                  <span style={{ color: 'var(--text-muted)' }}>{activeWarnings.length}</span>
                </div>
                {activeWarnings.length === 0 ? (
                  <div
                    style={{
                      backgroundColor: 'var(--bg-app)',
                      borderColor: 'var(--border-subtle)',
                      color: 'var(--success)',
                    }}
                    className="flex items-center gap-1.5 rounded-lg border px-3 py-2 text-xs"
                  >
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    没有问题
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    {activeWarnings.map((w, idx) => (
                      <div
                        key={`${w.code}-${idx}`}
                        style={{
                          backgroundColor:
                            w.severity === 'error'
                              ? 'rgba(220, 38, 38, 0.08)'
                              : w.severity === 'warning'
                                ? 'rgba(217, 119, 6, 0.08)'
                                : 'var(--bg-app)',
                          borderColor: 'var(--border-subtle)',
                        }}
                        className="flex items-start gap-2 rounded-lg border p-2 text-xs"
                      >
                        {w.severity === 'error' ? (
                          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--danger)]" />
                        ) : w.severity === 'warning' ? (
                          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--warning)]" />
                        ) : (
                          <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                        )}
                        <span className="min-w-0 break-words">{displayNotice(w.message)}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
          {page === 'source' && (
            <div className="min-w-0 overflow-hidden rounded-xl border border-[var(--border-subtle)]">
              {/* Preview Toolbar & Diff Bar */}
              <div
                style={{
                  backgroundColor: 'var(--bg-app)',
                  borderColor: 'var(--border-subtle)',
                }}
                className="flex shrink-0 items-center justify-between gap-2 border-b px-4 py-2 text-xs"
              >
                <div className="flex items-center gap-2">
                  <span className="font-medium">
                    {tab === 'shadowrocket' ? 'Shadowrocket 配置' : 'Mihomo 配置'}
                  </span>
                  <span style={{ color: 'var(--text-muted)' }}>
                    {lines.length} 行
                  </span>
                </div>

                {diffSummary && (
                  <div className="flex items-center gap-2">
                    {!diffSummary.hashChanged ? (
                      <span className="text-xs text-[var(--success)]">
                        与上次导出完全一致
                      </span>
                    ) : diffSummary.lines.length > 0 ? (
                      <button
                        type="button"
                        onClick={() => setDiffExpanded((v) => !v)}
                        style={{
                          backgroundColor: 'var(--bg-surface)',
                          borderColor: 'var(--border-subtle)',
                        }}
                        className="inline-flex items-center gap-1.5 rounded border px-2 py-0.5 text-xs font-medium hover:bg-[var(--bg-subtle)]"
                      >
                        {diffExpanded ? (
                          <ChevronDown className="h-3 w-3" />
                        ) : (
                          <ChevronRight className="h-3 w-3" />
                        )}
                        <span>较上次导出</span>
                        <span className="text-[var(--success)]">+{diffSummary.added}</span>
                        <span className="text-[var(--danger)]">-{diffSummary.removed}</span>
                      </button>
                    ) : (
                      <span className="text-xs" style={{ color: 'var(--warning)' }}>
                        内容与上次导出不同
                      </span>
                    )}
                  </div>
                )}
              </div>

              {/* Expandable Diff View */}
              {diffExpanded && diffSummary && diffSummary.lines.length > 0 && (
                <div
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: 'var(--border-subtle)',
                  }}
                  className="max-h-48 shrink-0 overflow-auto border-b px-3 py-2 font-mono text-xs leading-5"
                >
                  {diffSummary.lines.map((d, idx) => (
                    <div
                      key={idx}
                      style={{
                        backgroundColor:
                          d.kind === 'add'
                            ? 'rgba(22, 163, 74, 0.12)'
                            : d.kind === 'del'
                              ? 'rgba(220, 38, 38, 0.12)'
                              : 'transparent',
                        color:
                          d.kind === 'add'
                            ? 'var(--success)'
                            : d.kind === 'del'
                              ? 'var(--danger)'
                              : 'var(--text-muted)',
                      }}
                      className="whitespace-pre px-1.5"
                    >
                      {d.kind === 'add' ? '+ ' : d.kind === 'del' ? '- ' : '  '}
                      {d.text}
                    </div>
                  ))}
                </div>
              )}

              {/* Line-Numbered Read-Only Code Viewer */}
              <div
                style={{ backgroundColor: 'var(--bg-app)' }}
                className="max-h-[52vh] overflow-auto p-3 font-mono text-xs leading-5"
              >
                <div className="min-w-max">
                  {lines.map((line, idx) => (
                    <div key={idx} className="flex hover:bg-[var(--bg-subtle)]">
                      <span
                        style={{ color: 'var(--text-muted)' }}
                        className="w-10 shrink-0 pr-3 text-right select-none opacity-60"
                      >
                        {idx + 1}
                      </span>
                      <span className="whitespace-pre">
                        {renderHighlightedLine(line, tab)}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}
          {page === 'passthrough' && (
            <div className="min-w-0">
              <div className="mx-auto max-w-4xl space-y-4">
                <div
                  style={{
                    backgroundColor: 'var(--bg-app)',
                    borderColor: 'var(--border-subtle)',
                  }}
                  className="rounded-lg border p-3.5 text-xs"
                >
                  <div className="font-semibold">原样保留的内容</div>
                  <p className="mt-1" style={{ color: 'var(--text-muted)' }}>
                    导出为原格式时保留以下设置。
                  </p>
                </div>

                {!hasPassthrough ? (
                  <div
                    style={{
                      backgroundColor: 'var(--bg-app)',
                      borderColor: 'var(--border-subtle)',
                      color: 'var(--text-muted)',
                    }}
                    className="flex flex-col items-center rounded-xl border border-dashed py-12 text-xs"
                  >
                    <FileCode2 className="mb-2 h-7 w-7" />
                    没有需要原样保留的内容
                  </div>
                ) : (
                  <div className="space-y-4">
                    {(project.passthrough.shadowrocket?.general?.length ?? 0) > 0 && (
                      <div
                        style={{
                          backgroundColor: 'var(--bg-app)',
                          borderColor: 'var(--border-subtle)',
                        }}
                        className="rounded-lg border p-4"
                      >
                        <div className="mb-2 text-xs font-semibold">
                          Shadowrocket [General] 保留项
                        </div>
                        <pre className="font-mono overflow-x-auto text-xs leading-5">
                          {project.passthrough.shadowrocket!.general!
                            .map((g) => `${g.key} = ${g.value}`)
                            .join('\n')}
                        </pre>
                      </div>
                    )}

                    {project.passthrough.shadowrocket?.sections?.map((sec, idx) => (
                      <div
                        key={`${sec.name}-${idx}`}
                        style={{
                          backgroundColor: 'var(--bg-app)',
                          borderColor: 'var(--border-subtle)',
                        }}
                        className="rounded-lg border p-4"
                      >
                        <div className="mb-2 text-xs font-semibold">
                          Shadowrocket [{sec.name}]
                        </div>
                        <pre className="font-mono overflow-x-auto text-xs leading-5">
                          {sec.lines.join('\n')}
                        </pre>
                      </div>
                    ))}

                    {passthroughMihomoText && (
                      <div
                        style={{
                          backgroundColor: 'var(--bg-app)',
                          borderColor: 'var(--border-subtle)',
                        }}
                        className="rounded-lg border p-4"
                      >
                        <div className="mb-2 text-xs font-semibold">Mihomo 保留的配置项</div>
                        <pre className="font-mono overflow-x-auto text-xs leading-5">
                          {passthroughMihomoText}
                        </pre>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}
          {/* Optional 30s Clipboard Clear Prompt (Section 12.2) */}
          {clipboardCountdown !== null && (
            <div
              style={{
                backgroundColor: 'var(--accent-soft)',
                borderColor: 'var(--accent)',
              }}
              className="flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs"
            >
              <span className="flex items-center gap-1.5">
                <ClipboardCheck className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--accent)' }} />
                {clipboardCountdown > 0
                  ? `已复制，${clipboardCountdown} 秒后提醒清空剪贴板`
                  : '配置已复制 30 秒，要清空剪贴板吗？'}
              </span>
              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void handleClearClipboard()}
                  style={{ color: 'var(--accent)' }}
                  className="inline-flex items-center gap-0.5 font-semibold underline"
                >
                  <Trash2 className="h-3 w-3" />
                  清空
                </button>
                <button
                  type="button"
                  onClick={() => setClipboardCountdown(null)}
                  style={{ color: 'var(--text-muted)' }}
                  className="text-xs"
                >
                  保留
                </button>
              </div>
            </div>
          )}
        </div>
        <footer className="flex shrink-0 items-center justify-between gap-2 border-t border-[var(--border-subtle)] px-6 py-4">
          {page === 'options' ? (
            <>
              <button type="button" onClick={() => setPage('advanced')}
                className="inline-flex items-center gap-1.5 text-xs text-[var(--text-muted)] hover:text-[var(--text-primary)]">
                高级选项
                {activeWarnings.length > 0 && <span className="text-[var(--warning)]">· {activeWarnings.length} 条提示</span>}
                <ChevronRight size={14} />
              </button>
              <div className="flex items-center gap-2">
                <button type="button" onClick={onClose} className={quietButton}>取消</button>
                <button type="button" disabled={saving || backups.blocked} className={primaryButton}
                  onClick={() => activeMethod === 'file' ? void handleSaveFile(tab) : setPage('publish')}>
                  {saving && <Loader2 size={14} className="animate-spin" />}{backups.payloads.size ? '导出含备用节点的文件' : '导出'}
                </button>
              </div>
            </>
          ) : (
            <>
              <button type="button" onClick={back} className={quietButton}>
                {page === 'source' || page === 'passthrough' ? '返回高级选项' : '返回导出设置'}
              </button>
              <button type="button" onClick={onClose} className={primaryButton}>完成</button>
            </>
          )}
        </footer>
      </div>
    </div>
  );
};
