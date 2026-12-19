import { installAppUpdate, openExternalUrl, type AppUpdate } from './tauri';

const preference = 'rocket-studio.auto-check-updates';
const lastCheck = 'rocket-studio.last-update-check';
const cliPreference = 'rocket-studio.update-via-github-cli';
const day = 86_400_000;

export function githubCliEnabled() {
  try { return localStorage.getItem(cliPreference) === 'on'; }
  catch { return false; }
}

export function setGithubCli(enabled: boolean) {
  localStorage.setItem(cliPreference, enabled ? 'on' : 'off');
}

export function autoChecksEnabled() {
  try { return localStorage.getItem(preference) !== 'off'; }
  catch { return false; }
}

export function setAutoChecks(enabled: boolean) {
  localStorage.setItem(preference, enabled ? 'on' : 'off');
}

// Reserve the daily check before connecting. Failures must not trigger a retry
// on every launch. Explicit checks always work, even with storage disabled.
export function reserveDailyCheck(now = Date.now()) {
  if (!autoChecksEnabled()) return false;
  try {
    const last = Number(localStorage.getItem(lastCheck));
    if (last > 0 && last <= now && now - last < day) return false;
    localStorage.setItem(lastCheck, String(now));
    return true;
  } catch { return false; }
}

export function openReleases() {
  return openExternalUrl('https://github.com/qlsalj/rocket-studio/releases/latest');
}

export function createAppInstaller(store: {
  getCurrentProject: () => { id: string } | null;
  hasUnsavedChanges: () => boolean;
  saveNow: () => Promise<boolean>;
  refreshing: () => boolean;
}) {
  let busy = false;
  return {
    busy: () => busy,
    async install(update: AppUpdate) {
      if (busy || !update.version || !update.canInstall) throw new Error('暂时无法安装此版本。');
      if (store.refreshing()) throw new Error('订阅正在刷新，请稍后再安装。');
      busy = true;
      try {
        const id = store.getCurrentProject()?.id;
        if (id && !(await store.saveNow())) throw new Error('当前项目保存失败，请先保存后再安装。');
        if (id !== store.getCurrentProject()?.id || store.hasUnsavedChanges()) {
          throw new Error('当前项目已变动，请确认已保存后再安装。');
        }
        await installAppUpdate(update.version);
      } finally {
        busy = false;
      }
    },
  };
}
