import { shortcut } from '@/lib/display';
import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  Download,
  FileDown,
  Home,
  Plug,
  KeyRound,
  Loader2,
  Pencil,
  Redo2,
  ArrowLeft,
  Save,
  Undo2,
  FilePlus2,
} from 'lucide-react';
import type { Project } from '@shared/model/types';
import { CredentialStorageSettings } from './CredentialStorage';
import type { SaveStatus } from '@/lib/projectStore';

const saveLabels: Record<SaveStatus, string> = {
  temporary: '保存项目',
  idle: '待保存',
  saving: '保存中',
  saved: '已保存',
  error: '保存失败',
};

export interface TopBarProps {
  tab: 'routes' | 'topology';
  onTab: (tab: 'routes' | 'topology') => void;
  tester: React.ReactNode;
  onCommands: () => void;
  onOpenMcp: () => void;
  onDraft: () => void;
  project: Project;
  saveStatus: SaveStatus;
  isDraft: boolean;
  saveError: string | null;
  canUndo: boolean;
  canRedo: boolean;
  onBackHome: () => void;
  onRenameProject: (name: string) => void;
  onExportProjectFile: () => void;
  onNewProject: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onSaveNow: () => void;
  onOpenExport: () => void;
}

export const TopBar: React.FC<TopBarProps> = ({
  tab, onTab, tester, onCommands, onDraft, onOpenMcp,
  project,
  saveStatus,
  isDraft,
  saveError,
  canUndo,
  canRedo,
  onBackHome,
  onRenameProject,
  onExportProjectFile,
  onNewProject,
  onUndo,
  onRedo,
  onSaveNow,
  onOpenExport,
}) => {
  const [menuOpen, setMenuOpen] = useState(false);
  const [storageOpen, setStorageOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [draftName, setDraftName] = useState(project.name);
  const menuRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setDraftName(project.name);
  }, [project.name]);

  useEffect(() => {
    if (renaming) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [renaming]);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false);
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  const commitRename = () => {
    const trimmed = draftName.trim();
    if (trimmed && trimmed !== project.name) {
      onRenameProject(trimmed);
    } else {
      setDraftName(project.name);
    }
    setRenaming(false);
  };

  return (
    <header className="studio-top">
      {/* Project menu */}
      <div className="studio-project flex min-w-0 items-center gap-2">
        <button
          type="button"
          onClick={onBackHome}
          aria-label="返回首页"
          title={saveStatus === 'temporary' ? '返回首页，未编辑的空白项目不会保留' : '返回首页'}
          style={{
            backgroundColor: 'var(--accent-soft)',
            color: 'var(--accent)',
          }}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md transition-opacity hover:opacity-85"
        >
          <ArrowLeft className="h-4 w-4" />
        </button>

        <div className="relative min-w-0" ref={menuRef}>
          {renaming ? (
            <div className="flex items-center gap-1">
              <input
                ref={inputRef}
                value={draftName}
                onChange={(e) => setDraftName(e.target.value)}
                onBlur={commitRename}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') commitRename();
                  if (e.key === 'Escape') {
                    setDraftName(project.name);
                    setRenaming(false);
                  }
                }}
                style={{
                  backgroundColor: 'var(--bg-app)',
                  borderColor: 'var(--accent)',
                  color: 'var(--text-primary)',
                }}
                className="w-48 rounded-md border px-2 py-1 text-sm font-semibold outline-none"
              />
              <button
                type="button"
                onMouseDown={(e) => {
                  e.preventDefault();
                  commitRename();
                }}
                style={{ color: 'var(--accent)' }}
                className="rounded p-1 hover:bg-[var(--bg-subtle)]"
                aria-label="确认重命名"
              >
                <Check className="h-3.5 w-3.5" />
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setMenuOpen((v) => !v)}
              style={{ color: 'var(--text-primary)' }}
              className="flex max-w-full items-center gap-1.5 rounded-md px-2 py-1 text-sm font-semibold transition-colors hover:bg-[var(--bg-subtle)]"
            >
              <span className="truncate">{project.name}</span>
              <ChevronDown
                className="h-3.5 w-3.5 shrink-0"
                style={{ color: 'var(--text-muted)' }}
              />
            </button>
          )}

          {menuOpen && (
            <div
              role="menu"
              style={{
                backgroundColor: 'var(--bg-surface)',
                borderColor: 'var(--border-subtle)',
              }}
              className="absolute left-0 top-full z-50 mt-1.5 w-52 rounded-lg border py-1"
            >
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  onBackHome();
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs transition-colors hover:bg-[var(--bg-subtle)]"
              >
                <Home className="h-3.5 w-3.5" style={{ color: 'var(--text-muted)' }} />
                返回首页 / 切换项目
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  setRenaming(true);
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs transition-colors hover:bg-[var(--bg-subtle)]"
              >
                <Pencil className="h-3.5 w-3.5" style={{ color: 'var(--text-muted)' }} />
                重命名项目
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  onOpenMcp();
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs transition-colors hover:bg-[var(--bg-subtle)]"
              >
                <Plug className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                Agent 接入
              </button>
              <button type="button" role="menuitem" onClick={() => {
                setMenuOpen(false);
                setStorageOpen(true);
              }} className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs hover:bg-[var(--bg-subtle)]">
                <KeyRound className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                凭据存储设置
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  onNewProject();
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs transition-colors hover:bg-[var(--bg-subtle)]"
              >
                <FilePlus2 className="h-3.5 w-3.5" style={{ color: 'var(--text-muted)' }} />
                新建项目
              </button>
              <button role="menuitem" disabled={!canUndo} onClick={() => { setMenuOpen(false); onUndo(); }}>
                <Undo2 size={14} />撤销<kbd>{shortcut('Z')}</kbd>
              </button>
              <button role="menuitem" disabled={!canRedo} onClick={() => { setMenuOpen(false); onRedo(); }}>
                <Redo2 size={14} />重做<kbd>{shortcut('Z', { shift: true })}</kbd>
              </button>
              <div
                className="my-1 border-t"
                style={{ borderColor: 'var(--border-subtle)' }}
              />
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  onExportProjectFile();
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs transition-colors hover:bg-[var(--bg-subtle)]"
              >
                <FileDown className="h-3.5 w-3.5" style={{ color: 'var(--text-muted)' }} />
                导出项目备份 (.rsproj.json)
              </button>
            </div>
          )}
        </div>

        {/* Auto-save indicator */}
        <button
          type="button"
          onClick={onSaveNow}
          title={saveError ? `保存失败：${saveError}（点击重试）`
            : saveStatus === 'temporary' ? `编辑后自动保存，也可按 ${shortcut('S')} 保留空白项目` : `点击立即保存 (${shortcut('S')})`}
          style={{
            color:
              saveStatus === 'error'
                ? 'var(--danger)'
                : saveStatus === 'saving'
                  ? 'var(--accent)'
                  : 'var(--text-muted)',
          }}
          className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-xs transition-colors hover:bg-[var(--bg-subtle)]"
        >
          {saveStatus === 'temporary' && <Save className="h-3 w-3" />}
          {saveStatus === 'saving' && <Loader2 className="h-3 w-3 animate-spin" />}
          {saveStatus === 'saved' && <CheckCircle2 className="h-3 w-3 text-[var(--success)]" />}
          {saveStatus === 'error' && <AlertCircle className="h-3 w-3" />}
          <span className="max-w-[13vw] truncate">
            {saveLabels[saveStatus]}
          </span>
        </button>
      </div>
      <div className="studio-tabs" role="tablist" aria-label="视图">
        <button role="tab" aria-selected={tab === 'routes'} onClick={() => onTab('routes')}>分流</button>
        <button role="tab" aria-selected={tab === 'topology'} onClick={() => onTab('topology')}>拓扑</button>
      </div>
      <div className="studio-test">{tester}</div>
      <div className="studio-actions">
        <button onClick={onCommands} aria-label="命令面板" title={`命令面板 (${shortcut('K')})`}>{shortcut('K')}</button>
        <button onClick={onDraft} aria-pressed={isDraft}>{isDraft ? '草稿中' : '草稿'}</button>
        <button className="studio-primary" onClick={onOpenExport}><Download size={15} />导出</button>
      </div>
      <CredentialStorageSettings open={storageOpen} onClose={() => setStorageOpen(false)} />
    </header>
  );
};
