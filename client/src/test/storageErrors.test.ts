// @vitest-environment node
import { IDBFactory } from 'fake-indexeddb';
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import mixedCsv from '../samples/dead-letters-mixed.csv?raw';
import { importDeadLetterFile } from '../utils/deadLetters.js';

const records = importDeadLetterFile('dead-letters-mixed.csv', mixedCsv).records;
const FULL = 'Browser storage is full, so this change was not saved. What is on this page is unchanged. Export a backup, free up space in your browser, then try again.';

/** Makes the next writes fail the way a browser does when the quota is used up. */
function fillDisk() {
  return vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(() => {
    throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
  });
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
  vi.stubGlobal('indexedDB', new IDBFactory());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('storage that is full', () => {
  it('rejects a save with a message that says to export a backup and free space', async () => {
    const storage = await import('../local/workspace.js');
    expect(await storage.saveWorkspace({ n: 1 })).toBe(1);
    const spy = fillDisk();
    const failure = await storage.saveWorkspace({ n: 2 }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(storage.StorageFullError);
    expect((failure as Error).message).toBe(FULL);
    expect(await storage.saveMode('workspace').catch((error: Error) => error.message)).toBe(FULL);
    expect(await storage.clearWorkspace().catch((error: Error) => error.message)).toBe(FULL);

    spy.mockRestore();
    expect(await storage.loadWorkspace()).toEqual({ data: { n: 1 }, revision: 1 });
    expect(await storage.saveWorkspace({ n: 3 })).toBe(2);
  });

  it('recognises the quota error by name, by code and by the Firefox name', async () => {
    const { describeStorageFailure, StorageFullError } = await import('../local/workspace.js');
    for (const error of [new DOMException('x', 'QuotaExceededError'), { name: 'Anything', code: 22 }, { name: 'NS_ERROR_DOM_QUOTA_REACHED' }]) {
      expect(describeStorageFailure(error)).toBeInstanceOf(StorageFullError);
    }
  });

  it('names any other failure and still says to export', async () => {
    const storage = await import('../local/workspace.js');
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(() => {
      throw new DOMException('Data could not be cloned.', 'DataCloneError');
    });
    const message = await storage.saveWorkspace({ n: 1 }).catch((error: Error) => error.message);
    expect(message).toBe('Browser storage could not save this change (Data could not be cloned). What is on this page is unchanged. Export a backup to keep your work, then try again.');
  });

  it('keeps the selection in memory, reports the full storage, and saves again once there is room', async () => {
    const store = await import('../local/deadLetterWorkspace.js');
    await store.importSampleDeadLetters(records);
    const spy = fillDisk();
    store.setSelection(['evt_1001']);
    await store.flushWorkspace();
    expect(store.workspaceState().saveError).toBe(FULL);
    expect([...store.workspaceState().selected]).toEqual(['evt_1001']);
    expect(store.workspaceState().records).toEqual(records);

    spy.mockRestore();
    store.setSelection(['evt_1001', 'evt_1002']);
    await store.flushWorkspace();
    expect(store.workspaceState().saveError).toBe('');
    store.stopWorkspaceListening();

    vi.resetModules();
    const reopened = await import('../local/deadLetterWorkspace.js');
    await reopened.initializeWorkspace();
    expect([...reopened.workspaceState().selected]).toEqual(['evt_1001', 'evt_1002']);
    reopened.stopWorkspaceListening();
  });

  it('refuses an import it cannot store, changes nothing and says why', async () => {
    const store = await import('../local/deadLetterWorkspace.js');
    await store.initializeWorkspace();
    fillDisk();
    const message = await store.importSampleDeadLetters(records).catch((error: Error) => error.message);
    expect(message).toBe(FULL);
    expect(store.workspaceState().records).toEqual([]);
    expect(store.workspaceState().hasWorkspace).toBe(false);
    store.stopWorkspaceListening();
  });
});

describe('storage shared with other tabs', () => {
  it('closes this tab\'s connection when another tab upgrades the database, so the upgrade is not blocked', async () => {
    const storage = await import('../local/workspace.js');
    await storage.saveWorkspace({ n: 1 });

    const upgrade = indexedDB.open('outboxrelay-local', 2);
    let blocked = false;
    upgrade.onblocked = () => { blocked = true; };
    upgrade.onupgradeneeded = () => {};
    await new Promise<void>((resolve, reject) => {
      upgrade.onsuccess = () => { upgrade.result.close(); resolve(); };
      upgrade.onerror = () => reject(upgrade.error);
    });
    expect(blocked).toBe(false);
  });

  it('tells the user a newer version is in charge instead of failing with a version number', async () => {
    const storage = await import('../local/workspace.js');
    await storage.saveWorkspace({ n: 1 });
    const upgrade = indexedDB.open('outboxrelay-local', 2);
    await new Promise<void>((resolve) => { upgrade.onsuccess = () => { upgrade.result.close(); resolve(); }; });

    const message = await storage.saveWorkspace({ n: 2 }).catch((error: Error) => error.message);
    expect(message).toBe('Browser storage was updated by a newer version of OutboxRelay in another tab. Reload this page to continue.');
  });

  it('shows a message when a newer tab holds the old connection open and the upgrade is blocked', async () => {
    vi.stubGlobal('indexedDB', {
      open: () => {
        const request: { onblocked?: () => void } = {};
        queueMicrotask(() => request.onblocked?.());
        return request;
      },
    });
    const storage = await import('../local/workspace.js');
    expect(await storage.loadWorkspace().catch((error: Error) => error.message)).toBe('Close other OutboxRelay tabs to update browser storage.');
  });

  it('puts that message where the workspace status is shown', async () => {
    vi.stubGlobal('indexedDB', {
      open: () => {
        const request: { onblocked?: () => void } = {};
        queueMicrotask(() => request.onblocked?.());
        return request;
      },
    });
    const store = await import('../local/deadLetterWorkspace.js');
    await store.initializeWorkspace().catch(() => undefined);
    expect(store.workspaceState().saveError).toBe('Close other OutboxRelay tabs to update browser storage.');
  });
});
