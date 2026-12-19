import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  autoChecksEnabled, createAppInstaller, githubCliEnabled, openReleases, reserveDailyCheck, setAutoChecks, setGithubCli,
} from '../appUpdates';
import { appUpdatesAvailable, checkAppUpdate, type AppUpdate } from '../tauri';

const update: AppUpdate = { currentVersion: '0.1.2', version: '0.1.3', canInstall: true, notes: null, reason: null };
const install = vi.fn();
function mock() {
  const values = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value),
  });
  const check = vi.fn().mockResolvedValue(update);
  const open = vi.fn();
  vi.stubGlobal('__TAURI_MOCK__', {
    commands: { check_app_update: check, install_app_update: install }, openExternalUrl: open,
  });
  return { check, open };
}

function setup() {
  mock();
  const store = {
    getCurrentProject: vi.fn(() => ({ id: 'project' })),
    hasUnsavedChanges: vi.fn(() => false),
    saveNow: vi.fn(async () => true),
    refreshing: vi.fn(() => false),
  };
  return { ...createAppInstaller(store), store };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe('installed app updates', () => {
  it('restricts automatic checks to once per day and keeps private repository access opt-in', async () => {
    const { check, open } = mock();
    expect(appUpdatesAvailable()).toBe(true);
    expect(autoChecksEnabled()).toBe(true);
    expect(githubCliEnabled()).toBe(false);
    const now = Date.now();
    expect(reserveDailyCheck(now)).toBe(true);
    expect(reserveDailyCheck(now + 86_399_999)).toBe(false);
    expect(reserveDailyCheck(now + 86_400_000)).toBe(true);
    setAutoChecks(false);
    expect(reserveDailyCheck(now + 172_800_000)).toBe(false);
    await checkAppUpdate(githubCliEnabled());
    expect(check).toHaveBeenLastCalledWith({ useGithubCli: false });
    setGithubCli(true);
    await checkAppUpdate(githubCliEnabled());
    expect(check).toHaveBeenLastCalledWith({ useGithubCli: true });
    setGithubCli(false);
    expect(githubCliEnabled()).toBe(false);
    await openReleases();
    expect(open).toHaveBeenCalledWith('https://github.com/qlsalj/rocket-studio/releases/latest');
    expect(install).not.toHaveBeenCalled();
  });

  it('does not contact GitHub automatically when storage is unavailable', () => {
    vi.stubGlobal('localStorage', undefined);
    expect(reserveDailyCheck()).toBe(false);
    expect(githubCliEnabled()).toBe(false);
  });

  it('waits for the save and blocks repeat installs, then passes only the confirmed version', async () => {
    const gate = setup();
    let finish!: (ok: boolean) => void;
    gate.store.saveNow.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const installing = gate.install(update);
    expect(gate.busy()).toBe(true);
    expect(install).not.toHaveBeenCalled();
    await expect(gate.install(update)).rejects.toThrow();
    finish(true);
    await installing;
    expect(install).toHaveBeenCalledTimes(1);
    expect(install).toHaveBeenCalledWith({ version: '0.1.3' });
    expect(gate.busy()).toBe(false);
  });

  it('keeps the application open on an unsaved project, refresh, switch, install error or missing package', async () => {
    const gate = setup();
    await expect(gate.install({ ...update, version: null })).rejects.toThrow();
    await expect(gate.install({ ...update, canInstall: false })).rejects.toThrow();
    gate.store.refreshing.mockReturnValueOnce(true);
    await expect(gate.install(update)).rejects.toThrow('刷新');
    gate.store.saveNow.mockResolvedValueOnce(false);
    await expect(gate.install(update)).rejects.toThrow('保存失败');
    gate.store.hasUnsavedChanges.mockReturnValueOnce(true);
    await expect(gate.install(update)).rejects.toThrow('已变动');
    gate.store.getCurrentProject.mockReturnValueOnce({ id: 'previous' });
    await expect(gate.install(update)).rejects.toThrow('已变动');
    expect(install).not.toHaveBeenCalled();
    install.mockRejectedValueOnce('签名校验失败');
    await expect(gate.install(update)).rejects.toThrow('签名校验失败');
    expect(gate.busy()).toBe(false);
  });
});
