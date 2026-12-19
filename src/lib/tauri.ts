import { invoke, isTauri } from '@tauri-apps/api/core';
import { open as dialogOpen } from '@tauri-apps/plugin-dialog';
import { openUrl as openerOpenUrl } from '@tauri-apps/plugin-opener';
import { sha256Hex } from '@shared/meta';
import { isValidHttpUrl } from '@shared/shadowrocket-spec';
import { hasProtocol } from '@shared/subscription/cache';
import { parseFetchedSubscription } from '@shared/subscription/parse';
import { isLocalSubscriptionSource } from '@shared/subscription/source';
import { parseSubscriptionUserinfo } from '@shared/subscription/userinfo';
import type { Project } from '@shared/model/types';
import type { ExitProbeResult } from '@shared/types';

export type { ExitProbeResult };

// ---------- Structured Error & Redaction ----------

export interface TauriAppError {
  code: string;
  message: string;
}

export class TauriCommandError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'TauriCommandError';
    this.code = code;
  }
}

/**
 * Redacts query strings, fragments, and embedded credentials (username/password)
 * from URLs before logging or surfacing in UI errors (Section 11 & 12.1).
 */
export function redactUrl(raw: string): string {
  const trimmed = raw.trim();
  if (isLocalSubscriptionSource(trimmed) || /^file:/i.test(trimmed)) return '本地订阅文件';
  try {
    const parsed = new URL(trimmed);
    const hadQuery = parsed.search.length > 0 || trimmed.includes('?');
    parsed.search = '';
    parsed.hash = '';
    if (parsed.username) {
      parsed.username = '***';
    }
    if (parsed.password) {
      parsed.password = '***';
    }
    const base = parsed.toString();
    return hadQuery ? `${base}?…` : base;
  } catch {
    const noFrag = trimmed.split('#')[0] ?? trimmed;
    const qIdx = noFrag.indexOf('?');
    const withoutQuery = qIdx >= 0 ? `${noFrag.slice(0, qIdx)}?…` : noFrag;
    return withoutQuery.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/i, '$1***@');
  }
}

/**
 * Strips any URLs (including host/path tokens like `/link/<secret>`) from error messages
 * before persisting into `.rsproj.json` (`sub.cache.error`) or returning to MCP agents.
 */
export function stripUrlsFromError(message: string): string {
  return message
    .replace(/[（(]\s*[a-z][a-z0-9+.-]*:\/\/[^\s）)]+\s*[）)]/gi, '')
    .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s）)"'<>]+/gi, '[已隐藏链接]')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export function toTauriCommandError(err: unknown, fallbackCode = 'TAURI_ERROR'): TauriCommandError {
  if (err instanceof TauriCommandError) return err;
  if (err && typeof err === 'object') {
    const maybe = err as { code?: unknown; message?: unknown };
    if (typeof maybe.code === 'string' && typeof maybe.message === 'string') {
      return new TauriCommandError(maybe.code, maybe.message);
    }
    if (typeof maybe.message === 'string') {
      return new TauriCommandError(fallbackCode, maybe.message);
    }
  }
  if (typeof err === 'string') {
    try {
      const parsed = JSON.parse(err) as { code?: unknown; message?: unknown };
      if (typeof parsed.code === 'string' && typeof parsed.message === 'string') {
        return new TauriCommandError(parsed.code, parsed.message);
      }
    } catch {
      // plain string error
    }
    return new TauriCommandError(fallbackCode, err);
  }
  return new TauriCommandError(fallbackCode, String(err));
}

// ---------- Command Argument & Result Types ----------

export interface FetchTextArgs {
  url: string;
  userAgent?: string;
  maxBytes?: number;
  timeoutMs?: number;
}

export interface FetchTextResult {
  status: number;
  text: string;
  subscriptionUserinfo?: string;
}

export interface ResolveDomainArgs {
  host: string;
}

export interface ResolveTestDomainArgs extends ResolveDomainArgs {
  provider: 'cloudflare' | 'alidns' | 'system';
}

export interface ResolveDomainResult {
  ips: string[];
}

export interface ProbeExitIpArgs {
  proxyPort?: number;
}

export interface CredentialStorageStatus {
  mode: 'system' | 'local' | 'unavailable';
  path?: string | null;
  detail?: string | null;
}

export interface SecretSetArgs {
  projectId: string;
  key: string;
  value: string;
}

export interface SecretGetArgs {
  projectId: string;
  key: string;
}

export interface SecretDeleteArgs {
  projectId: string;
  key: string;
}

export interface SecretGetManyArgs {
  projectId: string;
  keys: string[];
}

export interface ProjectSummary {
  id: string;
  name: string;
  updatedAt: string;
  path: string;
}

export interface ImportedFile {
  path: string;
  text: string;
}

export interface RecentDownloadFile {
  name: string;
  path: string;
  sizeBytes: number;
  modifiedAtMs: number;
}

export interface ProjectExportArgs {
  project: Project;
  path?: string;
}

export interface ProjectImportFileArgs {
  path?: string;
}

export interface PickSavePathArgs {
  defaultName?: string;
  filterName?: string;
  extensions?: string[];
}

export interface WriteTextFileArgs {
  path: string;
  text: string;
}

export interface LanIpInfo {
  name: string;
  ip: string;
}

export interface PublishLanStartArgs {
  text: string;
  fileName: string;
  ttlSec?: number;
  bindIp: string;
}

export interface PublishLanResult {
  url: string;
  expiresAt: string;
}

export interface PublishLoopbackOnceArgs {
  text: string;
  fileName: string;
  ttlSec?: number;
}

export interface PublishOnceResult {
  url: string;
}

export interface RulesetFetchArgs {
  url: string;
  force?: boolean;
}

export interface RulesetFetchResult {
  text: string;
  sha256: string;
  fetchedAt: string;
  changed: boolean;
}

export interface GitHubResolveCommitArgs {
  owner: string;
  repo: string;
  ref: string;
  path: string;
}

export interface GitHubCommitResult {
  sha: string;
}

export interface MihomoCheckArgs {
  yaml: string;
}

export interface MihomoCheckResult {
  ok: boolean;
  output: string;
}

export interface OpenFileDialogFilter {
  name: string;
  extensions: string[];
}

export interface OpenFileDialogOptions {
  title?: string;
  defaultPath?: string;
  filters?: OpenFileDialogFilter[];
}

// ---------- Playwright / Test Mock Hook (Section 16 M3) ----------

export interface TauriMockRegistry {
  /** Generic catch-all invoke override keyed by Rust snake_case command name */
  invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> | unknown;
  /** Per-command overrides keyed by Rust snake_case command name */
  commands?: Record<string, (args?: Record<string, unknown>) => Promise<unknown> | unknown>;
  /** Typed per-wrapper overrides */
  fetchText?: (args: FetchTextArgs) => Promise<FetchTextResult> | FetchTextResult;
  resolveTestDomain?: (args: ResolveTestDomainArgs) => Promise<ResolveDomainResult> | ResolveDomainResult;
  resolveDomain?: (args: ResolveDomainArgs) => Promise<ResolveDomainResult> | ResolveDomainResult;
  probeExitIp?: (args?: ProbeExitIpArgs) => Promise<ExitProbeResult> | ExitProbeResult;
  secretStorageStatus?: () => Promise<CredentialStorageStatus> | CredentialStorageStatus;
  secretSet?: (args: SecretSetArgs) => Promise<void> | void;
  secretGet?: (args: SecretGetArgs) => Promise<string | null> | string | null;
  secretDelete?: (args: SecretDeleteArgs) => Promise<void> | void;
  secretGetMany?: (args: SecretGetManyArgs) => Promise<Record<string, string>> | Record<string, string>;
  projectList?: () => Promise<ProjectSummary[]> | ProjectSummary[];
  projectLoad?: (id: string) => Promise<Project> | Project;
  projectSave?: (project: Project) => Promise<ProjectSummary> | ProjectSummary;
  projectDelete?: (id: string) => Promise<void> | void;
  projectExport?: (args: ProjectExportArgs) => Promise<string | null> | string | null;
  projectImportFile?: (args?: ProjectImportFileArgs) => Promise<ImportedFile | null> | ImportedFile | null;
  listRecentDownloads?: (limit?: number) => Promise<RecentDownloadFile[]> | RecentDownloadFile[];
  pickSavePath?: (args?: PickSavePathArgs) => Promise<string | null> | string | null;
  writeTextFile?: (args: WriteTextFileArgs) => Promise<void> | void;
  listLanIps?: () => Promise<LanIpInfo[]> | LanIpInfo[];
  publishLanStart?: (args: PublishLanStartArgs) => Promise<PublishLanResult> | PublishLanResult;
  publishLanStop?: () => Promise<void> | void;
  publishLoopbackOnce?: (args: PublishLoopbackOnceArgs) => Promise<PublishOnceResult> | PublishOnceResult;
  rulesetFetch?: (args: RulesetFetchArgs) => Promise<RulesetFetchResult> | RulesetFetchResult;
  githubResolveCommit?: (args: GitHubResolveCommitArgs) => Promise<GitHubCommitResult> | GitHubCommitResult;
  mihomoCheck?: (args: MihomoCheckArgs) => Promise<MihomoCheckResult> | MihomoCheckResult;
  openFileDialog?: (options?: OpenFileDialogOptions) => Promise<string | null> | string | null;
  openExternalUrl?: (url: string) => Promise<void> | void;
}

declare global {
  interface Window {
    __TAURI_MOCK__?: TauriMockRegistry;
  }
}

function getTauriMock(): TauriMockRegistry | undefined {
  if (typeof globalThis === 'undefined') return undefined;
  const w = (globalThis as { window?: Window }).window ?? (globalThis as unknown as Window);
  return w?.__TAURI_MOCK__;
}

/**
 * Returns true when running inside the Tauri v2 desktop webview.
 */
export function isTauriRuntime(): boolean {
  try {
    if (isTauri()) return true;
  } catch {
    // ignore in non-browser runtimes
  }
  return (
    typeof window !== 'undefined' &&
    typeof (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ !== 'undefined'
  );
}

// ---------- In-Memory Browser Preview Fallback State ----------
// Secrets are strictly held in memory — NEVER written to localStorage or sessionStorage.

const browserSecrets = new Map<string, string>();
const browserProjects = new Map<string, Project>();
const browserAllowedSavePaths = new Set<string>();
const browserVirtualFiles = new Map<string, string>();
const browserRulesetCache = new Map<string, { text: string; sha256: string; fetchedAt: string }>();
let browserLanActive = false;

export function resetBrowserMockState(): void {
  browserSecrets.clear();
  browserProjects.clear();
  browserAllowedSavePaths.clear();
  browserVirtualFiles.clear();
  browserRulesetCache.clear();
  browserLanActive = false;
}

function makeSecretAccount(projectId: string, key: string): string {
  const pid = projectId.trim();
  const k = key.trim();
  if (!pid || !k || pid.includes('/') || pid.includes('\0') || k.includes('\0')) {
    throw new TauriCommandError('INVALID_SECRET_KEY', '缺少项目 ID 或钥匙串条目名称，请重新打开项目。');
  }
  return `${pid}/${k}`;
}

function validateExternalUrl(raw: string): string {
  const trimmed = raw.trim();
  if (/[\r\n\0]/.test(trimmed)) {
    throw new TauriCommandError('DISALLOWED_URL', '链接含有无效字符，请重新粘贴。');
  }
  if (/^clash:\/\//i.test(trimmed)) {
    return trimmed;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new TauriCommandError('DISALLOWED_URL', `无法识别链接，请检查格式。`);
  }
  if (parsed.protocol === 'https:' && parsed.hostname === 'github.com') {
    return trimmed;
  }
  throw new TauriCommandError(
    'DISALLOWED_URL',
    `仅支持打开 clash:// 或 https://github.com/ 链接。`,
  );
}

function triggerBrowserDownload(fileName: string, content: string): void {
  if (typeof document === 'undefined' || typeof Blob === 'undefined' || typeof URL === 'undefined') {
    return;
  }
  if (typeof URL.createObjectURL !== 'function') return;
  try {
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName.split(/[/\\]/).pop() || 'export.txt';
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch {
    // Ignore in headless/non-DOM environments
  }
}

function promptBrowserFileImport(): Promise<ImportedFile | null> {
  if (typeof document === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json,.conf,.yaml,.yml,.txt';
    input.style.display = 'none';

    let settled = false;
    const finish = (value: ImportedFile | null) => {
      if (settled) return;
      settled = true;
      input.remove();
      resolve(value);
    };

    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) {
        finish(null);
        return;
      }
      try {
        const text = await file.text();
        finish({ path: file.name, text });
      } catch {
        finish(null);
      }
    };

    input.addEventListener('cancel', () => finish(null));
    document.body.appendChild(input);
    input.click();
  });
}

async function runCommand<T>(
  cmd: string,
  invokeArgs: Record<string, unknown> | undefined,
  mockFn: (() => Promise<T> | T) | undefined,
  browserFallback: () => Promise<T> | T,
): Promise<T> {
  try {
    if (mockFn) {
      return await mockFn();
    }
    const mock = getTauriMock();
    if (mock?.commands && typeof mock.commands[cmd] === 'function') {
      return (await mock.commands[cmd](invokeArgs)) as T;
    }
    if (mock?.invoke) {
      return (await mock.invoke(cmd, invokeArgs)) as T;
    }
    if (isTauriRuntime()) {
      return await invoke<T>(cmd, invokeArgs);
    }
    return await browserFallback();
  } catch (err) {
    throw toTauriCommandError(err);
  }
}

// ---------- Network Commands ----------

/**
 * Fetch a subscription or config by URL. An HTTP error (401, 429, 503, ...) is thrown
 * like any other failure, so callers never parse an error page as content and the
 * last good subscription cache is kept.
 */
export async function fetchText(args: FetchTextArgs): Promise<FetchTextResult> {
  const res = await fetchTextRaw(args);
  if (typeof res.status === 'number' && (res.status < 200 || res.status >= 300)) {
    throw new TauriCommandError('HTTP_STATUS', `服务器返回 HTTP ${res.status}（${redactUrl(args.url)}）`);
  }
  return res;
}

// Local files are never sent to fetch_text or used as generic import sources.
// Both the MCP add flow and the app's manual/automatic refresh return only node metadata.
export async function fetchSubscription({ url, userAgent }: Pick<FetchTextArgs, 'url' | 'userAgent'>) {
  if (isValidHttpUrl(url)) {
    const res = await fetchText({ url, userAgent });
    return {
      nodes: parseFetchedSubscription(res.text),
      userInfo: res.subscriptionUserinfo ? parseSubscriptionUserinfo(res.subscriptionUserinfo) : undefined,
    };
  }
  if (!isLocalSubscriptionSource(url)) {
    throw new TauriCommandError('INVALID_SUB_SOURCE', '请使用 HTTP(S) 订阅链接或本地订阅文件');
  }
  let text: string;
  try {
    text = await runCommand<string>('read_subscription_file', { source: url }, undefined, () => {
      throw new TauriCommandError('BROWSER_PREVIEW_UNSUPPORTED', '本地订阅仅支持桌面版');
    });
  } catch (err) {
    // Filesystem errors can include the full path or OS account name.
    const code = toTauriCommandError(err).code;
    if (code === 'BROWSER_PREVIEW_UNSUPPORTED') throw new TauriCommandError(code, '本地订阅仅支持桌面版');
    throw new TauriCommandError('SUB_FILE_READ_FAILED', '无法读取本地订阅，请检查文件、大小和格式');
  }
  try {
    // The generic importer also accepts bare text as node names. Never copy
    // unrelated file lines into the project cache or list_nodes.
    const nodes = parseFetchedSubscription(text).filter(hasProtocol);
    return { nodes, userInfo: undefined };
  } catch {
    throw new TauriCommandError('INVALID_SUB_FILE', '本地订阅中没有可识别的节点');
  }
}

async function fetchTextRaw(args: FetchTextArgs): Promise<FetchTextResult> {
  const mock = getTauriMock();
  return runCommand(
    'fetch_text',
    {
      url: args.url,
      userAgent: args.userAgent,
      maxBytes: args.maxBytes,
      timeoutMs: args.timeoutMs,
    },
    mock?.fetchText ? () => mock.fetchText!(args) : undefined,
    () => {
      throw new TauriCommandError(
        'BROWSER_PREVIEW_UNSUPPORTED',
        `浏览器预览无法下载此链接，请在 Rocket Studio 桌面版中重试。`,
      );
    },
  );
}

export async function resolveDomain(args: ResolveDomainArgs): Promise<ResolveDomainResult> {
  const mock = getTauriMock();
  return runCommand(
    'resolve_domain',
    { host: args.host },
    mock?.resolveDomain ? () => mock.resolveDomain!(args) : undefined,
    () => ({ ips: ['93.184.216.34'] }),
  );
}

export async function resolveTestDomain(args: ResolveTestDomainArgs): Promise<ResolveDomainResult> {
  const mock = getTauriMock();
  return runCommand(
    'resolve_test_domain',
    { host: args.host, provider: args.provider },
    mock?.resolveTestDomain ? () => mock.resolveTestDomain!(args) : undefined,
    () => {
      throw new TauriCommandError('BROWSER_PREVIEW_UNSUPPORTED', '请在桌面版中测试 DNS。');
    },
  );
}

export async function probeExitIp(args?: ProbeExitIpArgs): Promise<ExitProbeResult> {
  const mock = getTauriMock();
  return runCommand(
    'probe_exit_ip',
    { proxyPort: args?.proxyPort ?? null },
    mock?.probeExitIp ? () => mock.probeExitIp!(args) : undefined,
    () => ({
      ok: false,
      viaProxy: args?.proxyPort ? `127.0.0.1:${args.proxyPort}` : '浏览器预览模式',
      probedAt: new Date().toISOString(),
      error: '浏览器预览模式不支持出口 IP 探测，请在桌面端运行',
    }),
  );
}

// ---------- Secret / Keychain Commands ----------

export async function secretStorageStatus(): Promise<CredentialStorageStatus> {
  return runCommand<CredentialStorageStatus>(
    'secret_storage_status', {}, getTauriMock()?.secretStorageStatus, () => ({ mode: 'system' }),
  );
}

export async function secretSet(args: SecretSetArgs): Promise<void> {
  const mock = getTauriMock();
  return runCommand(
    'secret_set',
    { projectId: args.projectId, key: args.key, value: args.value },
    mock?.secretSet ? () => mock.secretSet!(args) : undefined,
    () => {
      const account = makeSecretAccount(args.projectId, args.key);
      browserSecrets.set(account, args.value);
    },
  );
}

export async function secretGet(args: SecretGetArgs): Promise<string | null> {
  const mock = getTauriMock();
  return runCommand(
    'secret_get',
    { projectId: args.projectId, key: args.key },
    mock?.secretGet ? () => mock.secretGet!(args) : undefined,
    () => {
      const account = makeSecretAccount(args.projectId, args.key);
      return browserSecrets.get(account) ?? null;
    },
  );
}

export async function secretDelete(args: SecretDeleteArgs): Promise<void> {
  const mock = getTauriMock();
  return runCommand(
    'secret_delete',
    { projectId: args.projectId, key: args.key },
    mock?.secretDelete ? () => mock.secretDelete!(args) : undefined,
    () => {
      const account = makeSecretAccount(args.projectId, args.key);
      browserSecrets.delete(account);
    },
  );
}

export async function secretGetMany(args: SecretGetManyArgs): Promise<Record<string, string>> {
  const mock = getTauriMock();
  return runCommand(
    'secret_get_many',
    { projectId: args.projectId, keys: args.keys },
    mock?.secretGetMany ? () => mock.secretGetMany!(args) : undefined,
    () => {
      const out: Record<string, string> = {};
      for (const key of args.keys) {
        const account = makeSecretAccount(args.projectId, key);
        const val = browserSecrets.get(account);
        if (val !== undefined) {
          out[key] = val;
        }
      }
      return out;
    },
  );
}

// ---------- Project Storage & File Commands ----------

export async function projectList(): Promise<ProjectSummary[]> {
  const mock = getTauriMock();
  return runCommand(
    'project_list',
    undefined,
    mock?.projectList ? () => mock.projectList!() : undefined,
    () =>
      [...browserProjects.values()]
        .map((p) => ({
          id: p.id,
          name: p.name,
          updatedAt: p.updatedAt,
          path: `memory://${p.id}.rsproj.json`,
        }))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
  );
}

export async function projectLoad(id: string): Promise<Project> {
  const mock = getTauriMock();
  return runCommand(
    'project_load',
    { id },
    mock?.projectLoad ? () => mock.projectLoad!(id) : undefined,
    () => {
      const found = browserProjects.get(id);
      if (!found) {
        throw new TauriCommandError('PROJECT_NOT_FOUND', `找不到项目「${id}」，请刷新项目列表。`);
      }
      return structuredClone(found);
    },
  );
}

export async function projectSave(project: Project): Promise<ProjectSummary> {
  const mock = getTauriMock();
  return runCommand(
    'project_save',
    { project },
    mock?.projectSave ? () => mock.projectSave!(project) : undefined,
    () => {
      if (project.schemaVersion !== 1) {
        throw new TauriCommandError(
          'INVALID_SCHEMA_VERSION',
          `项目格式版本为 ${String(project.schemaVersion)}，当前仅支持版本 1。`,
        );
      }
      const cloned = structuredClone(project);
      browserProjects.set(cloned.id, cloned);
      return {
        id: cloned.id,
        name: cloned.name,
        updatedAt: cloned.updatedAt,
        path: `memory://${cloned.id}.rsproj.json`,
      };
    },
  );
}

export async function projectDelete(id: string): Promise<void> {
  const mock = getTauriMock();
  return runCommand(
    'project_delete',
    { id },
    mock?.projectDelete ? () => mock.projectDelete!(id) : undefined,
    () => {
      browserProjects.delete(id);
    },
  );
}

export async function projectExport(args: ProjectExportArgs): Promise<string | null> {
  const mock = getTauriMock();
  return runCommand(
    'project_export',
    { project: args.project, path: args.path },
    mock?.projectExport ? () => mock.projectExport!(args) : undefined,
    () => {
      const target = args.path?.trim() || `${args.project.name.trim() || 'project'}.rsproj.json`;
      const serialized = JSON.stringify(args.project, null, 2);
      browserVirtualFiles.set(target, serialized);
      triggerBrowserDownload(target, serialized);
      return target;
    },
  );
}

export async function projectImportFile(args?: ProjectImportFileArgs): Promise<ImportedFile | null> {
  const mock = getTauriMock();
  return runCommand(
    'project_import_file',
    { path: args?.path },
    mock?.projectImportFile ? () => mock.projectImportFile!(args) : undefined,
    async () => {
      if (args?.path) {
        const text = browserVirtualFiles.get(args.path);
        if (text === undefined) {
          throw new TauriCommandError('IO_ERROR', `浏览器预览找不到文件「${args.path}」。`);
        }
        return { path: args.path, text };
      }
      return promptBrowserFileImport();
    },
  );
}

export async function listRecentDownloads(limit = 8): Promise<RecentDownloadFile[]> {
  const mock = getTauriMock();
  return runCommand(
    'list_recent_downloads',
    { limit },
    mock?.listRecentDownloads ? () => mock.listRecentDownloads!(limit) : undefined,
    () => [],
  );
}

export async function pickSavePath(args?: PickSavePathArgs): Promise<string | null> {
  const mock = getTauriMock();
  return runCommand(
    'pick_save_path',
    {
      defaultName: args?.defaultName,
      filterName: args?.filterName,
      extensions: args?.extensions,
    },
    mock?.pickSavePath ? () => mock.pickSavePath!(args) : undefined,
    () => {
      const name = args?.defaultName?.trim() || 'rocket-studio-export.txt';
      browserAllowedSavePaths.add(name);
      return name;
    },
  );
}

export async function writeTextFile(args: WriteTextFileArgs): Promise<void> {
  const mock = getTauriMock();
  return runCommand(
    'write_text_file',
    { path: args.path, text: args.text },
    mock?.writeTextFile ? () => mock.writeTextFile!(args) : undefined,
    () => {
      const trimmed = args.path.trim();
      if (!trimmed || !browserAllowedSavePaths.has(trimmed)) {
        throw new TauriCommandError(
          'PATH_NOT_ALLOWED',
          '请在「保存」窗口中重新选择文件位置。',
        );
      }
      browserAllowedSavePaths.delete(trimmed);
      browserVirtualFiles.set(trimmed, args.text);
      triggerBrowserDownload(trimmed, args.text);
    },
  );
}

// ---------- LAN & Loopback Publish Commands ----------

export async function listLanIps(): Promise<LanIpInfo[]> {
  const mock = getTauriMock();
  return runCommand(
    'list_lan_ips',
    undefined,
    mock?.listLanIps ? () => mock.listLanIps!() : undefined,
    () => [{ name: 'en0', ip: '192.168.1.100' }],
  );
}

export async function publishLanStart(args: PublishLanStartArgs): Promise<PublishLanResult> {
  const mock = getTauriMock();
  return runCommand(
    'publish_lan_start',
    {
      text: args.text,
      fileName: args.fileName,
      ttlSec: args.ttlSec,
      bindIp: args.bindIp,
    },
    mock?.publishLanStart ? () => mock.publishLanStart!(args) : undefined,
    () => {
      browserLanActive = true;
      const ttlMs = (args.ttlSec ?? 600) * 1000;
      const token = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
      return {
        url: `http://${args.bindIp}:18923/${token}/${args.fileName}`,
        expiresAt: new Date(Date.now() + ttlMs).toISOString(),
      };
    },
  );
}

export async function publishLanStop(): Promise<void> {
  const mock = getTauriMock();
  return runCommand(
    'publish_lan_stop',
    undefined,
    mock?.publishLanStop ? () => mock.publishLanStop!() : undefined,
    () => {
      browserLanActive = false;
      void browserLanActive;
    },
  );
}

export async function publishLoopbackOnce(args: PublishLoopbackOnceArgs): Promise<PublishOnceResult> {
  const mock = getTauriMock();
  return runCommand(
    'publish_loopback_once',
    {
      text: args.text,
      fileName: args.fileName,
      ttlSec: args.ttlSec,
    },
    mock?.publishLoopbackOnce ? () => mock.publishLoopbackOnce!(args) : undefined,
    () => {
      const token = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
      return {
        url: `http://127.0.0.1:18924/${token}/${args.fileName}`,
      };
    },
  );
}

// ---------- Cloudflare subscription link ----------
// Workers + KV in the user's own Cloudflare account. The API token goes into the system keychain
// and is never read back into the web view.

export interface CfPublished {
  shadowrocketUrl: string | null;
  mihomoUrl: string | null;
  publishedAt: string;
}

export interface CfStatus {
  configured: boolean;
  /** Last 4 characters of the account ID */
  accountHint: string | null;
  published: CfPublished | null;
  /** Last 4 characters of the account the published link lives in */
  publishedAccountHint: string | null;
  /** The link lives in another account than the saved credentials: update, rotate and stop are refused */
  accountMismatch: boolean;
}

const cfDesktopOnly = (): never => {
  throw { code: 'DESKTOP_ONLY', message: '发布到 Cloudflare 只能在桌面版里用' };
};

export async function cfStatus(projectId: string): Promise<CfStatus> {
  return runCommand('cf_status', { projectId }, undefined, () => ({
    configured: false,
    accountHint: null,
    published: null,
    publishedAccountHint: null,
    accountMismatch: false,
  }));
}

/** Checks the credentials against Cloudflare, saves them if they work, returns `<sub>.workers.dev`. */
export async function cfSetCredentials(accountId: string, apiToken: string): Promise<string> {
  return runCommand('cf_set_credentials', { accountId, apiToken }, undefined, cfDesktopOnly);
}

export async function cfClearCredentials(): Promise<void> {
  return runCommand('cf_clear_credentials', undefined, undefined, cfDesktopOnly);
}

export async function cfPublish(args: {
  projectId: string;
  shadowrocket: string | null;
  mihomo: string | null;
  rotate?: boolean;
}): Promise<CfPublished> {
  return runCommand(
    'cf_publish',
    { projectId: args.projectId, shadowrocket: args.shadowrocket, mihomo: args.mihomo, rotate: Boolean(args.rotate) },
    undefined,
    cfDesktopOnly,
  );
}

export async function cfUnpublish(projectId: string): Promise<void> {
  return runCommand('cf_unpublish', { projectId }, undefined, cfDesktopOnly);
}

/** Forget this project's link on this machine only; Cloudflare is not touched. */
export async function cfForgetPublication(projectId: string): Promise<void> {
  return runCommand('cf_forget_publication', { projectId }, undefined, cfDesktopOnly);
}

// ---------- Rule-set & GitHub Commands ----------

export function rulesetReadCache(url: string): Promise<RulesetFetchResult | null> {
  return runCommand('ruleset_read_cache', { url }, undefined, () => {
    const cached = browserRulesetCache.get(url);
    return cached ? { ...cached, changed: false } : null;
  });
}

export async function rulesetFetch(args: RulesetFetchArgs): Promise<RulesetFetchResult> {
  const mock = getTauriMock();
  return runCommand(
    'ruleset_fetch',
    { url: args.url, force: args.force },
    mock?.rulesetFetch ? () => mock.rulesetFetch!(args) : undefined,
    () => {
      const cached = browserRulesetCache.get(args.url);
      const fetchedAt = new Date().toISOString();
      if (cached && !args.force) {
        return {
          text: cached.text,
          sha256: cached.sha256,
          fetchedAt,
          changed: false,
        };
      }
      const text = cached?.text ?? '';
      const sha256 = sha256Hex(text);
      const changed = cached ? cached.sha256 !== sha256 : true;
      browserRulesetCache.set(args.url, { text, sha256, fetchedAt });
      return { text, sha256, fetchedAt, changed };
    },
  );
}

export async function githubResolveCommit(
  args: GitHubResolveCommitArgs,
): Promise<GitHubCommitResult> {
  const mock = getTauriMock();
  return runCommand(
    'github_resolve_commit',
    {
      owner: args.owner,
      repo: args.repo,
      ref: args.ref,
      path: args.path,
    },
    mock?.githubResolveCommit ? () => mock.githubResolveCommit!(args) : undefined,
    () => ({ sha: '0000000000000000000000000000000000000000' }),
  );
}

// ---------- Mihomo Verification Command ----------

export async function mihomoCheck(args: MihomoCheckArgs): Promise<MihomoCheckResult> {
  const mock = getTauriMock();
  return runCommand(
    'mihomo_check',
    { yaml: args.yaml },
    mock?.mihomoCheck ? () => mock.mihomoCheck!(args) : undefined,
    () => ({
      ok: false,
      output: '请在桌面版中检查 Mihomo 配置。',
    }),
  );
}

// ---------- Dialog & Opener Helpers ----------

export async function openFileDialog(options?: OpenFileDialogOptions): Promise<string | null> {
  try {
    const mock = getTauriMock();
    if (mock?.openFileDialog) {
      return await mock.openFileDialog(options);
    }
    if (mock?.commands?.open_file_dialog) {
      return (await mock.commands.open_file_dialog(options as Record<string, unknown>)) as string | null;
    }
    if (isTauriRuntime()) {
      const selected = await dialogOpen({
        title: options?.title,
        defaultPath: options?.defaultPath,
        filters: options?.filters,
        multiple: false,
        directory: false,
      });
      if (typeof selected === 'string') return selected;
      if (Array.isArray(selected)) return selected[0] ?? null;
      return null;
    }
    return null;
  } catch (err) {
    throw toTauriCommandError(err, 'DIALOG_ERROR');
  }
}

export async function openExternalUrl(url: string): Promise<void> {
  const validated = validateExternalUrl(url);
  try {
    const mock = getTauriMock();
    if (mock?.openExternalUrl) {
      await mock.openExternalUrl(validated);
      return;
    }
    if (mock?.commands?.open_external_url) {
      await mock.commands.open_external_url({ url: validated });
      return;
    }
    if (isTauriRuntime()) {
      await openerOpenUrl(validated);
      return;
    }
    if (validated.startsWith('https://github.com') && typeof window !== 'undefined') {
      window.open(validated, '_blank', 'noopener,noreferrer');
    }
  } catch (err) {
    throw toTauriCommandError(err, 'OPENER_ERROR');
  }
}

// GitHub release metadata and installation are resolved by the native updater.
// The webview confirms a version only. It cannot submit a download URL.
export interface AppUpdate {
  currentVersion: string;
  version: string | null;
  notes: string | null;
  canInstall: boolean;
  reason: string | null;
}

export function appUpdatesAvailable() {
  return isTauriRuntime() || Boolean(getTauriMock()?.commands?.check_app_update);
}

function requireDesktop(): never {
  throw new Error('请在桌面版 Rocket Studio 中检查更新。');
}

export function checkAppUpdate(useGithubCli: boolean) {
  return runCommand<AppUpdate>('check_app_update', { useGithubCli }, undefined, requireDesktop);
}

export function installAppUpdate(version: string) {
  return runCommand<void>('install_app_update', { version }, undefined, requireDesktop);
}
