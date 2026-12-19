import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { createEmptyProject } from '@shared/model/defaults';
import { addSubscription } from '@shared/model/ops';
import { readProjectCredentials } from '@/lib/projectStore';
import { StorageSummary } from '../CredentialStorage';

type MockHost = { __TAURI_MOCK__?: unknown };
const host = globalThis as MockHost;
const project = addSubscription(createEmptyProject(), {
  id: 's', name: 'TestAir', kind: 'airport', urlSecretRef: 'link',
});

describe('opening projects without Secret Service', () => {
  afterEach(() => { delete host.__TAURI_MOCK__; });

  it('opens even if the unlock prompt was cancelled and hides errors outside details', async () => {
    host.__TAURI_MOCK__ = {
      secretGetMany: () => { throw new Error('DBus error: unlock cancelled https://example.org/topsecret?x=42'); },
    };
    const { values, status } = await readProjectCredentials(project);
    expect(values).toEqual({});
    expect(status.mode).toEqual('unavailable');
    const html = renderToStaticMarkup(<StorageSummary status={status} />);
    expect(html).toContain('请解锁系统钥匙串');
    expect(html).not.toContain('topsecret');
    expect(html.replace(/<details.*?<\/details>/s, '')).not.toContain('DBus');
    expect(html).toContain('unlock cancelled');
  });

  it('returns available links and the location, then reflects a successful retry', async () => {
    const link = 'https://example.org/sub?token=xxx';
    host.__TAURI_MOCK__ = {
      secretGetMany: () => ({ link }),
      secretStorageStatus: () => ({ mode: 'local', path: '/app/subscriptions.v1.enc', detail: 'DBus error' }),
    };
    const { values, status } = await readProjectCredentials(project);
    expect(values.link).toBe(link);
    const html = renderToStaticMarkup(<StorageSummary status={status} />);
    expect(html).toContain('/app/subscriptions.v1.enc');
    expect(html).not.toContain('token');
    expect(html).toContain('恢复后会自动迁回');
    host.__TAURI_MOCK__ = { secretGetMany: () => ({ link }) };
    expect(await readProjectCredentials(project)).toEqual({ values, status: { mode: 'system' } });
    expect(JSON.stringify(project)).not.toContain('token');
  });
});
