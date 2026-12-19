import { shortcut } from '@/lib/display';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Eye,
  EyeOff,
  Loader2,
  Plug,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import {
  mcpClientInstall,
  mcpClientsStatus,
  mcpClientUninstall,
  mcpSetEnabled,
  mcpStatus,
  type McpClientId,
  type McpClientInfo,
  type McpStatus,
} from '@/lib/mcp';
import { showToast } from '@/lib/projectStore';
import { isTauriRuntime, toTauriCommandError } from '@/lib/tauri';

export interface AgentAccessModalProps {
  open: boolean;
  onClose: () => void;
}

const BTN_BASE =
  'inline-flex h-7 items-center gap-1 rounded-md px-2.5 text-[11px] font-medium transition-colors disabled:opacity-50';
const BTN_PRIMARY = `${BTN_BASE} bg-[var(--accent)] text-white hover:opacity-90`;
const BTN_SECONDARY = `${BTN_BASE} border border-[var(--border-subtle)] text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]`;
const BTN_DANGER_GHOST = `${BTN_BASE} border border-[var(--border-subtle)] text-[var(--text-muted)] hover:text-[var(--danger)]`;
const BTN_ICON_DANGER =
  'inline-flex h-7 w-7 items-center justify-center rounded-md border border-[var(--border-subtle)] text-[var(--text-muted)] transition-colors hover:text-[var(--danger)] disabled:opacity-50';

type BadgeTone = 'success' | 'warning' | 'danger' | 'neutral';

/** Status pill in the app's own tokens (no raw palette colours, so it follows light/dark like the rest). */
const Badge: React.FC<{ tone: BadgeTone; icon?: React.ReactNode; children: React.ReactNode }> = ({ tone, icon, children }) => {
  const color = tone === 'neutral' ? 'var(--text-muted)' : `var(--${tone})`;
  const background =
    tone === 'neutral' ? 'var(--bg-subtle)' : `color-mix(in srgb, var(--${tone}) 12%, transparent)`;
  return (
    <span
      className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium"
      style={{ color, backgroundColor: background }}
    >
      {icon}
      {children}
    </span>
  );
};

export function clientReloadHint(client: Pick<McpClientInfo, 'id' | 'reloadHint'>): string {
  return client.id === 'claude-desktop'
    ? `完全退出（${shortcut('Q')}）并重新打开 Claude 桌面版即可生效`
    : client.reloadHint;
}

const quote = (path: string) => (/[\s"]/.test(path) ? JSON.stringify(path) : path);

/** 「Agent 接入」: one-click MCP setup for Antigravity, Claude, Codex, Cursor, and HTTP (DESIGN §19). */
export const AgentAccessModal: React.FC<AgentAccessModalProps> = ({ open, onClose }) => {
  const [status, setStatus] = useState<McpStatus | null>(null);
  const [clients, setClients] = useState<McpClientInfo[]>([]);
  const [loadingClients, setLoadingClients] = useState(false);
  const [busy, setBusy] = useState(false);
  const [busyClientId, setBusyClientId] = useState<McpClientId | null>(null);
  const [justInstalledId, setJustInstalledId] = useState<McpClientId | null>(null);
  const [showManual, setShowManual] = useState(() => !isTauriRuntime());
  const [showToken, setShowToken] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);

  const loadClients = useCallback(async () => {
    if (!isTauriRuntime()) {
      setClients([]);
      return;
    }
    setLoadingClients(true);
    try {
      setClients(await mcpClientsStatus());
    } catch {
      setClients([]);
    } finally {
      setLoadingClients(false);
    }
  }, []);

  useEffect(() => {
    if (!open) {
      setShowToken(false);
      setJustInstalledId(null);
      return;
    }
    let cancelled = false;
    mcpStatus().then(
      (s) => {
        if (!cancelled) setStatus(s);
      },
      () => {
        if (!cancelled) setStatus({ enabled: false, executable: '' });
      },
    );
    void loadClients();
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => {
      cancelled = true;
      window.removeEventListener('keydown', onKey);
    };
  }, [open, onClose, loadClients]);

  const sortedClients = useMemo(() => {
    // Keep detected or already-configured clients at the top while preserving native order (Antigravity first).
    return [...clients].sort((a, b) => {
      const aActive = a.detected || a.state !== 'not_installed' ? 0 : 1;
      const bActive = b.detected || b.state !== 'not_installed' ? 0 : 1;
      return aActive - bActive;
    });
  }, [clients]);

  if (!open) return null;

  const apply = async (enabled: boolean, resetToken = false) => {
    setBusy(true);
    try {
      setStatus(await mcpSetEnabled(enabled, resetToken));
      if (resetToken) showToast({ message: '令牌已重置。请为通过 HTTP 连接的 Agent 更新令牌。', variant: 'info' });
    } catch (err) {
      showToast({ message: `操作失败：${toTauriCommandError(err).message}`, variant: 'error' });
    } finally {
      setBusy(false);
    }
  };

  const handleInstallClient = async (client: McpClientInfo) => {
    setBusyClientId(client.id);
    try {
      // One click from zero: automatically turn on the MCP server if it isn't running yet.
      if (!status?.enabled) {
        const nextStatus = await mcpSetEnabled(true);
        setStatus(nextStatus);
      }
      const updated = await mcpClientInstall(client.id);
      setClients((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
      setJustInstalledId(updated.id);
      showToast({
        message: `已接入 ${updated.name}：${clientReloadHint(updated)}`,
        variant: 'success',
      });
    } catch (err) {
      showToast({
        message: `接入 ${client.name} 失败：${toTauriCommandError(err).message}`,
        variant: 'error',
      });
    } finally {
      setBusyClientId(null);
    }
  };

  const handleUninstallClient = async (client: McpClientInfo) => {
    setBusyClientId(client.id);
    try {
      const updated = await mcpClientUninstall(client.id);
      setClients((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
      setJustInstalledId((cur) => (cur === updated.id ? null : cur));
      showToast({
        message: `已从 ${updated.name} 移除 rocket-studio 配置`,
        variant: 'info',
      });
    } catch (err) {
      showToast({
        message: `移除 ${client.name} 失败：${toTauriCommandError(err).message}`,
        variant: 'error',
      });
    } finally {
      setBusyClientId(null);
    }
  };

  const copy = (key: string, text: string) => {
    void navigator.clipboard
      .writeText(text)
      .then(() => {
        setCopied(key);
        setTimeout(() => setCopied((c) => (c === key ? null : c)), 1500);
      })
      .catch(() => {
        showToast({ message: '复制失败，请手动选中复制', variant: 'error' });
      });
  };

  const rawExe = status?.executable || 'rocket-studio';
  const exe = quote(rawExe);
  const token = status?.token ?? '';
  const url = status?.url ?? 'http://127.0.0.1:47830/mcp';
  const masked = showToken ? token : token ? `${token.slice(0, 4)}…${token.slice(-4)}` : '';
  const snippets: { key: string; title: string; hint: string; text: string; secret?: boolean }[] = [
    {
      key: 'antigravity',
      title: 'Antigravity',
      hint: '加到 ~/.gemini/config/mcp_config.json 的 mcpServers：',
      text: `"rocket-studio": {\n  "command": ${JSON.stringify(rawExe)},\n  "args": ["mcp"]\n}`,
    },
    {
      key: 'claude-code',
      title: 'Claude Code',
      hint: '在终端运行一次（全局生效）：',
      text: `claude mcp add -s user rocket-studio -- ${exe} mcp`,
    },
    {
      key: 'codex',
      title: 'Codex',
      hint: '加到 ~/.codex/config.toml：',
      text: `[mcp_servers.rocket-studio]\ncommand = ${JSON.stringify(rawExe)}\nargs = ["mcp"]`,
    },
    {
      key: 'claude-desktop',
      title: 'Claude 桌面版',
      hint: '设置 → 开发者 → 编辑配置，在 mcpServers 里加入：',
      text: `"rocket-studio": {\n  "command": ${JSON.stringify(rawExe)},\n  "args": ["mcp"]\n}`,
    },
    {
      key: 'cursor',
      title: 'Cursor',
      hint: '加到 ~/.cursor/mcp.json 的 mcpServers：',
      text: `"rocket-studio": {\n  "command": ${JSON.stringify(rawExe)},\n  "args": ["mcp"]\n}`,
    },
    {
      key: 'http',
      title: '其他（Streamable HTTP）',
      hint: '支持 Streamable HTTP 的客户端可直接连本机地址，请求头带上令牌：',
      text: `claude mcp add -s user --transport http rocket-studio ${url} --header "Authorization: Bearer ${token || '<令牌>'}"`,
      secret: true,
    },
  ];

  const renderClientBadge = (c: McpClientInfo) => {
    switch (c.state) {
      case 'installed':
        return (
          <Badge tone="success" icon={<CheckCircle2 className="h-3 w-3" />}>
            已接入
          </Badge>
        );
      case 'outdated_path':
        return (
          <Badge tone="warning" icon={<AlertTriangle className="h-3 w-3" />}>
            路径已变更
          </Badge>
        );
      case 'custom_config':
        return <Badge tone="warning">已有自定义配置</Badge>;
      case 'config_error':
        return (
          <Badge tone="danger" icon={<AlertTriangle className="h-3 w-3" />}>
            配置有误
          </Badge>
        );
      default:
        return <Badge tone="neutral">{c.detected ? '已检测到' : '未检测到'}</Badge>;
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 backdrop-blur-[1px]"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Agent 接入"
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[85vh] w-full max-w-xl flex-col overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] shadow-2xl"
      >
        <div className="flex shrink-0 items-center gap-2 border-b border-[var(--border-subtle)] px-5 py-3">
          <Bot className="h-4 w-4 text-[var(--accent)]" />
          <h2 className="flex-1 text-sm font-semibold text-[var(--text-primary)]">Agent 接入</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭"
            className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-4 overflow-y-auto px-5 py-4 text-xs text-[var(--text-muted)]">
          <p className="leading-relaxed">
            连接后，Claude、Codex 等 Agent 可以读取和修改当前项目。你可以让 Agent 检查某个域名走哪条线路，或把 Netflix 改到日本节点。
            修改时会显示提示，可以撤销。仅接受本机带令牌的连接，订阅链接和节点密码不会直接提供给 Agent。
          </p>

          <label className="flex cursor-pointer items-center justify-between gap-3 rounded-lg border border-[var(--border-subtle)] px-3 py-2.5">
            <span className="min-w-0">
              <span className="block text-xs font-semibold text-[var(--text-primary)]">允许 Agent 访问当前项目</span>
              <span className="mt-0.5 block truncate text-[11px]">
                {status?.enabled ? `运行中 · ${url}` : '未开启，连接下方客户端时会自动开启'}
              </span>
            </span>
            <input
              type="checkbox"
              role="switch"
              aria-label="允许 Agent 访问当前项目"
              checked={!!status?.enabled}
              disabled={busy || !status}
              onChange={(e) => void apply(e.target.checked)}
              className="h-4 w-4 shrink-0 accent-[var(--accent)]"
            />
          </label>

          {isTauriRuntime() && (
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-[var(--text-primary)]">选择要连接的客户端</span>
                <button
                  type="button"
                  disabled={loadingClients || busyClientId !== null}
                  onClick={() => void loadClients()}
                  className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] disabled:opacity-50"
                >
                  <RefreshCw className={`h-3 w-3 ${loadingClients ? 'animate-spin' : ''}`} />
                  重新检测
                </button>
              </div>

              <div className="divide-y divide-[var(--border-subtle)] rounded-lg border border-[var(--border-subtle)]">
                {sortedClients.length === 0 && (
                  <div className="px-3 py-3 text-[11px]">{loadingClients ? '正在检测本机客户端…' : '没有检测到可接入的客户端。'}</div>
                )}
                {sortedClients.map((client) => {
                  const isWorking = busyClientId === client.id;
                  const anyWorking = busy || busyClientId !== null;
                  const spinner = <Loader2 className="h-3 w-3 animate-spin" />;
                  return (
                    <div key={client.id} className="px-3 py-2.5">
                      <div className="flex items-center justify-between gap-3">
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-xs font-semibold text-[var(--text-primary)]">{client.name}</span>
                            {renderClientBadge(client)}
                          </div>
                          <div className="mt-0.5 truncate font-mono text-[11px]" title={client.configPath}>
                            {client.configPath}
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-1.5">
                          {client.state === 'installed' && (
                            <button
                              type="button"
                              disabled={anyWorking}
                              onClick={() => void handleUninstallClient(client)}
                              className={BTN_DANGER_GHOST}
                            >
                              {isWorking ? spinner : <Trash2 className="h-3 w-3" />}
                              移除
                            </button>
                          )}

                          {(client.state === 'outdated_path' || client.state === 'custom_config') && (
                            <>
                              <button
                                type="button"
                                disabled={anyWorking}
                                onClick={() => void handleInstallClient(client)}
                                className={client.state === 'outdated_path' ? BTN_PRIMARY : BTN_SECONDARY}
                              >
                                {isWorking ? (
                                  spinner
                                ) : client.state === 'outdated_path' ? (
                                  <RefreshCw className="h-3 w-3" />
                                ) : (
                                  <Plug className="h-3 w-3" />
                                )}
                                {client.state === 'outdated_path' ? '更新路径' : '改用本机命令连接'}
                              </button>
                              <button
                                type="button"
                                disabled={anyWorking}
                                onClick={() => void handleUninstallClient(client)}
                                aria-label={`移除 ${client.name} 配置`}
                                title="移除"
                                className={BTN_ICON_DANGER}
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </>
                          )}

                          {client.state === 'config_error' && (
                            <span className="text-[11px] text-[var(--danger)]">请先修复原文件</span>
                          )}

                          {client.state === 'not_installed' && (
                            <button
                              type="button"
                              disabled={anyWorking}
                              onClick={() => void handleInstallClient(client)}
                              className={client.detected ? BTN_PRIMARY : BTN_SECONDARY}
                            >
                              {isWorking ? spinner : <Plug className="h-3 w-3" />}
                              {client.detected ? '一键接入' : '创建并接入'}
                            </button>
                          )}
                        </div>
                      </div>

                      {client.state === 'outdated_path' && client.configuredCommand && (
                        <div className="mt-1.5 truncate text-[11px] text-[var(--warning)]" title={client.configuredCommand}>
                          旧路径：{client.configuredCommand}
                        </div>
                      )}
                      {client.state === 'config_error' && client.error && (
                        <div className="mt-1.5 text-[11px] text-[var(--danger)]">{client.error}</div>
                      )}
                      {justInstalledId === client.id && client.state === 'installed' && (
                        <div
                          className="mt-1.5 rounded-md px-2.5 py-1.5 text-[11px] text-[var(--success)]"
                          style={{ backgroundColor: 'color-mix(in srgb, var(--success) 10%, transparent)' }}
                        >
                          已写入配置：{clientReloadHint(client)}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              <p className="text-[11px] leading-relaxed">
                使用时请保持 Rocket Studio 打开。一键接入会把本机命令 <code className="font-mono">rocket-studio mcp</code> 写入客户端配置。令牌或端口变更后无需重新设置。
              </p>
            </div>
          )}

          <div className="border-t border-[var(--border-subtle)] pt-3">
            <button
              type="button"
              onClick={() => setShowManual((v) => !v)}
              className="flex w-full items-center gap-1.5 text-left text-xs font-medium hover:text-[var(--text-primary)]"
            >
              {showManual ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
              手动配置与其他客户端（JSON / TOML / Streamable HTTP）
            </button>

            {showManual && (
              <div className="mt-3 space-y-3">
                {snippets.map((s) => (
                  <div key={s.key} className="space-y-1">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                      <span className="font-medium text-[var(--text-primary)]">{s.title}</span>
                      <span>{s.hint}</span>
                    </div>
                    <div className="relative">
                      <pre className="whitespace-pre-wrap break-all rounded-lg bg-[var(--bg-subtle)] px-3 py-2 pr-9 font-mono text-[11px] text-[var(--text-primary)]">
                        {s.secret && !showToken ? s.text.replace(token, masked) : s.text}
                      </pre>
                      <button
                        type="button"
                        aria-label={`复制 ${s.title} 配置`}
                        onClick={() => copy(s.key, s.text)}
                        className="absolute right-2 top-2 hover:text-[var(--text-primary)]"
                      >
                        {copied === s.key ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                      </button>
                    </div>
                  </div>
                ))}

                {status?.enabled && (
                  <div className="flex items-center gap-2 border-t border-[var(--border-subtle)] pt-3">
                    <span className="text-[var(--text-primary)]">HTTP 令牌</span>
                    <code className="flex-1 truncate font-mono text-[11px] text-[var(--text-primary)]">{masked}</code>
                    <button
                      type="button"
                      onClick={() => setShowToken((v) => !v)}
                      className="inline-flex items-center gap-1 hover:text-[var(--text-primary)]"
                    >
                      {showToken ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                      {showToken ? '隐藏' : '显示'}
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void apply(true, true)}
                      className="inline-flex items-center gap-1 hover:text-[var(--text-primary)] disabled:opacity-50"
                      title="重置后旧令牌立即失效。一键接入和命令行会自动更新，HTTP 连接需手动更换令牌。"
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                      重置令牌
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
