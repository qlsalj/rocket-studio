import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProject } from '@shared/model/defaults';
import type { Project } from '@shared/model/types';
import {
  createProjectSaveController,
  createWindowCloseController,
  type SaveStatus,
} from '../projectStore';
import type { ProjectSummary } from '../tauri';

function makeSummary(project: Project): ProjectSummary {
  return {
    id: project.id,
    name: project.name,
    updatedAt: project.updatedAt,
    path: `/tmp/${project.id}.rsproj.json`,
  };
}

function deferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('createProjectSaveController', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not create a file on a timer, return or close for an untouched new project', async () => {
    vi.useFakeTimers();
    const blank = createEmptyProject();
    const save = vi.fn(async (p: Project) => makeSummary(p));
    const onStatusChange = vi.fn();
    const controller = createProjectSaveController({ getProject: () => blank, save, onStatusChange });
    controller.resetSession({ hasProject: true, deferFirstSave: true });
    expect(onStatusChange).toHaveBeenLastCalledWith('temporary', null);
    await vi.advanceTimersByTimeAsync(5000);
    expect(controller.hasUnsavedChanges()).toBe(false);
    await expect(controller.flush()).resolves.toBe(true);
    controller.resetSession({ hasProject: false });
    expect(save).not.toHaveBeenCalled();
  });

  it('keeps an explicitly saved blank and treats an existing empty project as saved', async () => {
    const blank = createEmptyProject();
    const save = vi.fn(async (p: Project) => makeSummary(p));
    const onStatusChange = vi.fn();
    const controller = createProjectSaveController({ getProject: () => blank, save, onStatusChange });
    controller.resetSession({ hasProject: true, deferFirstSave: true });
    await expect(controller.flush({ force: true })).resolves.toBe(true);
    expect(onStatusChange).toHaveBeenLastCalledWith('saved', null);
    controller.resetSession({ hasProject: true });
    expect(onStatusChange).toHaveBeenLastCalledWith('saved', null);
    await controller.flush();
    expect(save).toHaveBeenCalledExactlyOnceWith(blank);
  });

  it.each(['timer', 'return'])('saves the first rename of a new project on %s', async (trigger) => {
    vi.useFakeTimers();
    let current = createEmptyProject();
    const save = vi.fn(async (p: Project) => makeSummary(p));
    const controller = createProjectSaveController({ getProject: () => current, save });
    controller.resetSession({ hasProject: true, deferFirstSave: true });
    current = { ...current, name: 'Office' };
    controller.markDirty();
    expect(controller.hasUnsavedChanges()).toBe(true);
    if (trigger === 'return') await controller.flush();
    await vi.advanceTimersByTimeAsync(1000);
    expect(save).toHaveBeenCalledExactlyOnceWith(current);
    expect(controller.hasUnsavedChanges()).toBe(false);
  });

  it('flushes dirty edits immediately before debounce fires and clears unsaved state', async () => {
    vi.useFakeTimers();
    let current: Project | null = createEmptyProject('Demo');
    const savedNames: string[] = [];
    const statuses: SaveStatus[] = [];

    const controller = createProjectSaveController({
      debounceMs: 800,
      getProject: () => current,
      save: async (proj) => {
        savedNames.push(proj.name);
        return makeSummary(proj);
      },
      onStatusChange: (status) => statuses.push(status),
    });

    controller.resetSession({ hasProject: true, markDirty: false });
    expect(controller.hasUnsavedChanges()).toBe(false);

    current = { ...current, name: 'Edited Before Close' };
    controller.markDirty();
    expect(controller.hasUnsavedChanges()).toBe(true);

    // Flush immediately within the 800ms debounce window
    const ok = await controller.flush();
    expect(ok).toBe(true);
    expect(savedNames).toEqual(['Edited Before Close']);
    expect(controller.hasUnsavedChanges()).toBe(false);
    expect(statuses.at(-1)).toBe('saved');

    // Advancing past the original debounce must not trigger a duplicate write
    await vi.advanceTimersByTimeAsync(1000);
    expect(savedNames).toEqual(['Edited Before Close']);
  });

  it('skips redundant disk writes when clean unless force is true', async () => {
    const current = createEmptyProject('Clean');
    const saveSpy = vi.fn(async (proj: Project) => makeSummary(proj));

    const controller = createProjectSaveController({
      getProject: () => current,
      save: saveSpy,
    });
    controller.resetSession({ hasProject: true, markDirty: false });

    expect(await controller.flush()).toBe(true);
    expect(saveSpy).toHaveBeenCalledTimes(0);

    expect(await controller.flush({ force: true })).toBe(true);
    expect(saveSpy).toHaveBeenCalledTimes(1);
  });

  it('serializes overlapping writes and loops when edits arrive mid-save', async () => {
    let current = createEmptyProject('V1');
    const firstWrite = deferred<ProjectSummary>();
    const secondWrite = deferred<ProjectSummary>();
    let activeWrites = 0;
    let maxConcurrency = 0;
    const writtenNames: string[] = [];

    const controller = createProjectSaveController({
      debounceMs: 800,
      getProject: () => current,
      save: async (proj) => {
        activeWrites += 1;
        maxConcurrency = Math.max(maxConcurrency, activeWrites);
        writtenNames.push(proj.name);
        try {
          return writtenNames.length === 1 ? await firstWrite.promise : await secondWrite.promise;
        } finally {
          activeWrites -= 1;
        }
      },
    });

    controller.resetSession({ hasProject: true, markDirty: false });
    current = { ...current, name: 'V2' };
    controller.markDirty();

    const flushPromise = controller.flush();
    await Promise.resolve();
    expect(writtenNames).toEqual(['V2']);

    // New edit lands while V2 is still being written to disk
    current = { ...current, name: 'V3' };
    controller.markDirty();
    expect(controller.hasUnsavedChanges()).toBe(true);

    // Finish V2 write -> controller must automatically write V3 before flush() resolves
    firstWrite.resolve(makeSummary({ ...current, name: 'V2' }));
    await Promise.resolve();
    await Promise.resolve();
    expect(writtenNames).toEqual(['V2', 'V3']);
    expect(maxConcurrency).toBe(1);

    secondWrite.resolve(makeSummary(current));
    await expect(flushPromise).resolves.toBe(true);
    expect(controller.hasUnsavedChanges()).toBe(false);
  });

  it('reports error status on save failure, stays dirty, and retries cleanly', async () => {
    const current = createEmptyProject('RetryMe');
    let failNext = true;
    const errors: Array<string | null> = [];

    const controller = createProjectSaveController({
      getProject: () => current,
      save: async (proj) => {
        if (failNext) {
          failNext = false;
          throw new Error('disk full');
        }
        return makeSummary(proj);
      },
      onStatusChange: (_status, error) => errors.push(error),
    });

    controller.resetSession({ hasProject: true, markDirty: true });
    expect(await controller.flush()).toBe(false);
    expect(controller.hasUnsavedChanges()).toBe(true);
    expect(errors.at(-1)).toContain('disk full');

    expect(await controller.flush()).toBe(true);
    expect(controller.hasUnsavedChanges()).toBe(false);
    expect(errors.at(-1)).toBeNull();
  });

  it('isolates an in-flight save from a newly opened session', async () => {
    let current = createEmptyProject('Project A');
    const writeA = deferred<ProjectSummary>();
    const statuses: SaveStatus[] = [];

    const controller = createProjectSaveController({
      getProject: () => current,
      save: async () => writeA.promise,
      onStatusChange: (status) => statuses.push(status),
    });

    controller.resetSession({ hasProject: true, markDirty: true });
    const flushA = controller.flush();
    await Promise.resolve();

    // Switch to Project B before Project A's disk write fails
    current = createEmptyProject('Project B');
    controller.resetSession({ hasProject: true, markDirty: false });
    expect(statuses.at(-1)).toBe('saved');

    writeA.reject(new Error('stale write failure'));
    await expect(flushA).resolves.toBe(false);
    // Project B must remain cleanly 'saved', unaffected by Project A's stale error
    expect(statuses.at(-1)).toBe('saved');
    expect(controller.hasUnsavedChanges()).toBe(false);
  });
});

describe('createWindowCloseController', () => {
  it('flushes dirty edits before allowing the desktop window to close', async () => {
    let dirty = true;
    const saveNow = vi.fn(async () => {
      dirty = false;
      return true;
    });
    const destroyWindow = vi.fn();
    const onSaveFailed = vi.fn();

    const controller = createWindowCloseController({
      hasProject: () => true,
      hasUnsavedChanges: () => dirty,
      saveNow,
      destroyWindow,
      onSaveFailed,
    });

    const preventDefault = vi.fn();
    const outcome = await controller.handleCloseRequested({ preventDefault });

    expect(outcome).toBe('allow');
    expect(saveNow).toHaveBeenCalledTimes(1);
    expect(preventDefault).not.toHaveBeenCalled();
    expect(onSaveFailed).not.toHaveBeenCalled();
  });

  it('keeps the window open on save failure and supports explicit force-close', async () => {
    const saveNow = vi.fn(async () => false);
    const destroyWindow = vi.fn();
    let capturedForceClose: (() => void) | null = null;

    const controller = createWindowCloseController({
      hasProject: () => true,
      hasUnsavedChanges: () => true,
      saveNow,
      destroyWindow,
      onSaveFailed: (forceClose) => {
        capturedForceClose = forceClose;
      },
    });

    const preventDefault = vi.fn();
    const outcome = await controller.handleCloseRequested({ preventDefault });

    expect(outcome).toBe('prevented');
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(destroyWindow).not.toHaveBeenCalled();
    expect(capturedForceClose).toBeTypeOf('function');

    // User chooses "不保存关闭"
    capturedForceClose!();
    expect(destroyWindow).toHaveBeenCalledTimes(1);

    // Any follow-up close event during force-close is allowed immediately
    const preventDefault2 = vi.fn();
    await expect(
      controller.handleCloseRequested({ preventDefault: preventDefault2 }),
    ).resolves.toBe('allow');
    expect(preventDefault2).not.toHaveBeenCalled();
  });

  it('blocks re-entrant close clicks while a save flush is already in flight', async () => {
    let dirty = true;
    const gate = deferred<boolean>();
    const saveNow = vi.fn(async () => {
      const ok = await gate.promise;
      if (ok) dirty = false;
      return ok;
    });

    const controller = createWindowCloseController({
      hasProject: () => true,
      hasUnsavedChanges: () => dirty,
      saveNow,
      destroyWindow: vi.fn(),
      onSaveFailed: vi.fn(),
    });

    const prevent1 = vi.fn();
    const prevent2 = vi.fn();

    const first = controller.handleCloseRequested({ preventDefault: prevent1 });
    expect(controller.isClosing()).toBe(true);

    // Rapid 2nd click on window close / Cmd+Q must be prevented without starting a 2nd save
    const second = await controller.handleCloseRequested({ preventDefault: prevent2 });
    expect(second).toBe('prevented');
    expect(prevent2).toHaveBeenCalledTimes(1);
    expect(saveNow).toHaveBeenCalledTimes(1);

    gate.resolve(true);
    await expect(first).resolves.toBe('allow');
    expect(prevent1).not.toHaveBeenCalled();
    expect(controller.isClosing()).toBe(false);
  });

  it('allows immediate close without saving when the project has no unsaved changes', async () => {
    const saveNow = vi.fn(async () => true);
    const controller = createWindowCloseController({
      hasProject: () => true,
      hasUnsavedChanges: () => false,
      saveNow,
      destroyWindow: vi.fn(),
      onSaveFailed: vi.fn(),
    });

    const preventDefault = vi.fn();
    await expect(controller.handleCloseRequested({ preventDefault })).resolves.toBe('allow');
    expect(saveNow).not.toHaveBeenCalled();
    expect(preventDefault).not.toHaveBeenCalled();
  });
});
