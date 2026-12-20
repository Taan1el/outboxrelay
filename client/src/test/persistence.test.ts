// @vitest-environment node
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import mixedCsv from '../samples/dead-letters-mixed.csv?raw';
import { importDeadLetterFile } from '../utils/deadLetters.js';

type Store = typeof import('../local/deadLetterWorkspace.js');
const records = importDeadLetterFile('dead-letters-mixed.csv', mixedCsv).records;
const stores: Store[] = [];

async function load(): Promise<Store> {
  vi.resetModules();
  const store: Store = await import('../local/deadLetterWorkspace.js');
  stores.push(store);
  return store;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory());
});
afterEach(() => {
  for (const store of stores.splice(0)) store.stopWorkspaceListening();
  vi.unstubAllGlobals();
});

describe('asking the browser to keep the workspace', () => {
  it('asks once, after the first successful save, and records a grant', async () => {
    const persist = vi.fn().mockResolvedValue(true);
    vi.stubGlobal('navigator', { storage: { persist, persisted: vi.fn().mockResolvedValue(false) } });
    const store = await load();
    await store.initializeWorkspace();
    expect(persist).not.toHaveBeenCalled();
    expect(store.workspaceState().persistence).toBe('unknown');

    await store.importSampleDeadLetters(records);
    await settle();
    expect(persist).toHaveBeenCalledTimes(1);
    expect(store.workspaceState().persistence).toBe('granted');

    store.setSelection(['evt_1001']);
    await store.flushWorkspace();
    await settle();
    expect(persist).toHaveBeenCalledTimes(1);
  });

  it('records a refusal so the page can say the data may be cleared', async () => {
    vi.stubGlobal('navigator', { storage: { persist: vi.fn().mockResolvedValue(false), persisted: vi.fn().mockResolvedValue(false) } });
    const store = await load();
    await store.importSampleDeadLetters(records);
    await settle();
    expect(store.workspaceState().persistence).toBe('denied');
  });

  it('does not ask again when the browser already persists this site', async () => {
    const persist = vi.fn().mockResolvedValue(true);
    vi.stubGlobal('navigator', { storage: { persist, persisted: vi.fn().mockResolvedValue(true) } });
    const store = await load();
    await store.importSampleDeadLetters(records);
    await settle();
    expect(persist).not.toHaveBeenCalled();
    expect(store.workspaceState().persistence).toBe('granted');
  });

  it('does nothing in a browser without the Storage API', async () => {
    vi.stubGlobal('navigator', {});
    const store = await load();
    await store.importSampleDeadLetters(records);
    await settle();
    expect(store.workspaceState().persistence).toBe('unsupported');
  });
});
