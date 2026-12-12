// @vitest-environment node
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import mixedCsv from '../samples/dead-letters-mixed.csv?raw';
import { DEFAULT_PLANNER_SETTINGS } from '../../../shared/retry-planner.js';
import { importDeadLetterFile } from '../utils/deadLetters.js';

type Store = typeof import('../local/deadLetterWorkspace.js');
const stores: Store[] = [];
const records = importDeadLetterFile('dead-letters-mixed.csv', mixedCsv).records;

async function load(): Promise<Store> {
  vi.resetModules();
  const store: Store = await import('../local/deadLetterWorkspace.js');
  stores.push(store);
  return store;
}

beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory());
});

afterEach(() => {
  for (const store of stores.splice(0)) store.stopWorkspaceListening();
  vi.unstubAllGlobals();
});

describe('dead-letter workspace store', () => {
  it('starts with no workspace, in sample mode, with the default planner', async () => {
    const store = await load();
    await store.initializeWorkspace();
    expect(store.workspaceState()).toMatchObject({
      ready: true,
      mode: 'sample',
      hasWorkspace: false,
      records: [],
      planner: DEFAULT_PLANNER_SETTINGS,
      unbackedSelection: false,
      unbackedPlanner: false,
    });
  });

  it('saves the dead letters, the selection, the view and the planner, and reads them back', async () => {
    const first = await load();
    await first.importSampleDeadLetters(records);
    first.setSelection(['evt_1001', 'evt_1002']);
    first.setView({ groupBy: 'type', search: 'timeout', type: 'ORDER_CREATED' });
    first.setPlanner({ ...DEFAULT_PLANNER_SETTINGS, maxAttempts: 6, jitter: 'full' });
    await first.flushWorkspace();
    first.stopWorkspaceListening();

    const second = await load();
    await second.initializeWorkspace();
    const state = second.workspaceState();
    expect(state.mode).toBe('workspace');
    expect(state.records).toEqual(records);
    expect([...state.selected]).toEqual(['evt_1001', 'evt_1002']);
    expect(state.view).toEqual({ groupBy: 'type', search: 'timeout', type: 'ORDER_CREATED' });
    expect(state.planner).toMatchObject({ maxAttempts: 6, jitter: 'full' });
    expect(state.unbackedSelection).toBe(true);
    expect(state.unbackedPlanner).toBe(true);
  });

  it('keeps the planner settings and clears the selection and search when new dead letters are imported', async () => {
    const store = await load();
    await store.importSampleDeadLetters(records);
    store.setSelection(['evt_1001']);
    store.setView({ search: 'x', type: 'ORDER_CREATED' });
    store.setPlanner({ ...DEFAULT_PLANNER_SETTINGS, leaseSeconds: 9 });
    await store.importDeadLetters(importDeadLetterFile('b.csv', 'id,type,payload,retry_count,last_error\nevt_9,T,,1,boom'));
    const state = store.workspaceState();
    expect(state.records.map((record) => record.id)).toEqual(['evt_9']);
    expect(state.selected.size).toBe(0);
    expect(state.view.search).toBe('');
    expect(state.planner.leaseSeconds).toBe(9);
    expect(state.unbackedSelection).toBe(false);
    expect(state.unbackedPlanner).toBe(true);
  });

  it('marks the selection or the planner as backed up on its own', async () => {
    const store = await load();
    await store.importSampleDeadLetters(records);
    store.setSelection(['evt_1001']);
    store.setPlanner({ ...DEFAULT_PLANNER_SETTINGS, batchSize: 5 });
    expect(store.workspaceState()).toMatchObject({ unbackedSelection: true, unbackedPlanner: true });
    await store.markBackedUp('selection');
    expect(store.workspaceState()).toMatchObject({ unbackedSelection: false, unbackedPlanner: true });
    await store.markBackedUp('planner');
    expect(store.workspaceState()).toMatchObject({ unbackedSelection: false, unbackedPlanner: false });
    store.setSelection([]);
    expect(store.workspaceState().unbackedSelection).toBe(true);
  });

  it('drops a saved selection of events that are no longer in the workspace', async () => {
    const store = await load();
    await store.importSampleDeadLetters(records);
    const storage = await import('../local/workspace.js');
    const saved = await storage.loadWorkspace<Record<string, unknown>>();
    await storage.saveWorkspace({ ...saved!.data, selected: ['evt_1001', 'evt_gone'] });
    const reloaded = await load();
    await reloaded.initializeWorkspace();
    expect([...reloaded.workspaceState().selected]).toEqual(['evt_1001']);
  });

  it('reports damaged saved data with the reason and lets Clear workspace and an import recover', async () => {
    const sampleStore = await load();
    const storage = await import('../local/workspace.js');
    await sampleStore.importSampleDeadLetters(records);
    const saved = await storage.loadWorkspace<{ records: Array<Record<string, unknown>> }>();
    const damaged = [
      [{ ...saved!.data, records: [{ id: 'a', type: 'T', retryCount: -1, lastError: '' }] }, 'event 1 is damaged'],
      [{ ...saved!.data, records: [saved!.data.records[0], saved!.data.records[0]] }, 'appears twice'],
      [{ ...saved!.data, planner: { ...DEFAULT_PLANNER_SETTINGS, jitter: 'wild' } }, 'planner settings: jitter must be one of none, full, equal'],
      [{ ...saved!.data, view: { groupBy: 'colour', search: '', type: '' } }, 'the view settings are damaged'],
      [{ ...saved!.data, backup: null }, 'the backup mark is damaged'],
    ] as const;
    for (const [data, reason] of damaged) {
      await storage.saveWorkspace(data);
      const store = await load();
      await store.initializeWorkspace();
      expect(store.workspaceState().readError).toContain(reason);
      expect(store.workspaceState().records).toEqual([]);
    }
    const store = await load();
    await store.removeWorkspace();
    expect(store.workspaceState()).toMatchObject({ readError: '', hasWorkspace: false });
    await store.initializeWorkspace();
    expect(store.workspaceState().readError).toBe('');
  });

  it('shows the latest saved version and says so when another tab saved first', async () => {
    // Without notifications the tab only finds out when its own write is refused.
    vi.stubGlobal('BroadcastChannel', undefined);
    const store = await load();
    await store.importSampleDeadLetters(records);
    const storage = await import('../local/workspace.js');
    const saved = await storage.loadWorkspace<Record<string, unknown>>();
    await storage.saveWorkspace({ ...saved!.data, selected: ['evt_1005'] });

    store.setSelection(['evt_1001']);
    await store.flushWorkspace();
    expect(store.workspaceState().notice).toBe('Another tab changed this workspace, so your last change was not saved. This tab now shows the latest saved version.');
    expect([...store.workspaceState().selected]).toEqual(['evt_1005']);
    store.setSelection(['evt_1001', 'evt_1005']);
    await store.flushWorkspace();
    expect([...(await storage.loadWorkspace<{ selected: string[] }>())!.data.selected]).toEqual(['evt_1001', 'evt_1005']);
  });

  it('keeps edits in memory and reports a storage failure instead of losing them silently', async () => {
    const store = await load();
    await store.importSampleDeadLetters(records);
    const storage = await import('../local/workspace.js');
    vi.spyOn(storage, 'saveWorkspace').mockRejectedValueOnce(new Error('Browser storage is full.'));
    store.setSelection(['evt_1001']);
    await store.flushWorkspace();
    expect(store.workspaceState().saveError).toBe('Browser storage is full.');
    expect(store.workspaceState().selected.size).toBe(1);
  });
});
