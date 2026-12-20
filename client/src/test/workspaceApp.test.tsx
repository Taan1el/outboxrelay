import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { IDBFactory } from 'fake-indexeddb';
import mixedCsv from '../samples/dead-letters-mixed.csv?raw';
import malformedCsv from '../samples/dead-letters-malformed.csv?raw';
import jsonSample from '../samples/dead-letters.json?raw';
import { axe } from './axe.js';

// jsdom's Blob has no text(); browsers do. Read through FileReader, which jsdom implements.
if (typeof Blob.prototype.text !== 'function') {
  Blob.prototype.text = function text(this: Blob) {
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsText(this);
    });
  };
}

let downloads: Array<{ name: string; text: Promise<string> }>;
let revoked: string[];

type Store = typeof import('../local/deadLetterWorkspace.js');

// Every copy of the store listens on a channel shared by the whole process, so each test stops the copies it created.
const stores: Store[] = [];

async function openApp() {
  vi.resetModules();
  vi.stubEnv('VITE_DEMO_MODE', 'true');
  const store: Store = await import('../local/deadLetterWorkspace.js');
  stores.push(store);
  const { default: App } = await import('../App.js');
  const user = userEvent.setup();
  const view = render(<App />);
  await screen.findByLabelText('Data source');
  return { user, store, ...view };
}

const csvFile = (text: string, name = 'dead.csv') => new File([text], name, { type: 'text/csv' });

async function enterWorkspace(user: ReturnType<typeof userEvent.setup>) {
  await user.selectOptions(screen.getByLabelText('Data source'), 'workspace');
  await screen.findByRole('heading', { name: 'Dead letters' });
}

async function importFile(user: ReturnType<typeof userEvent.setup>, file: File) {
  await user.click(screen.getByRole('button', { name: 'Import dead letters' }));
  await user.upload(importInput(), file);
}

/** The import panel's file field; the sample demo's own inspector has one with the same name. */
const importInput = () => within(screen.getByRole('group', { name: 'Import dead letters' })).getByLabelText('Dead-letter file');

beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  downloads = [];
  revoked = [];
  let pending: Blob | null = null;
  URL.createObjectURL = vi.fn((blob: Blob) => {
    pending = blob;
    return `blob:test/${downloads.length}`;
  });
  URL.revokeObjectURL = vi.fn((url: string) => {
    revoked.push(url);
  });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    downloads.push({ name: this.download, text: pending!.text() });
  });
});

afterEach(() => {
  cleanup();
  for (const store of stores.splice(0)) store.stopWorkspaceListening();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('sample mode', () => {
  it('keeps the demo and says where data stays', async () => {
    await openApp();
    expect(await screen.findByText(/Demo: everything runs in your browser with sample data/)).toBeInTheDocument();
    expect(screen.getByLabelText('Data source')).toHaveValue('sample');
    expect(await screen.findByRole('heading', { name: 'Fault simulator' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Inspect dead letters' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Retry and lease planner' })).not.toBeInTheDocument();
    const note = document.querySelector('.workspace-note')!;
    expect(note).toHaveTextContent('Your data stays in this browser: files are read here, saved here and never sent anywhere.');
    expect(note).toHaveTextContent('does not connect to a database or a broker');
  });

  it('does not touch the saved workspace when the sample demo is reset', async () => {
    const { user, store } = await openApp();
    await enterWorkspace(user);
    await user.click(screen.getByRole('button', { name: 'Use the sample dead letters' }));
    await screen.findByText(/26 events saved from 26 rows/);
    await user.selectOptions(screen.getByLabelText('Data source'), 'sample');
    await screen.findByText(/Demo: everything runs/);
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    await user.click(screen.getByRole('button', { name: 'Reset sample data' }));
    expect(store.workspaceState().records).toHaveLength(26);
    await user.selectOptions(screen.getByLabelText('Data source'), 'workspace');
    expect(await screen.findByText(/26 events saved from 26 rows/)).toBeInTheDocument();
  });
});

describe('your workspace', () => {
  it('starts empty with the planner and two ways to begin', async () => {
    const { user, container } = await openApp();
    await enterWorkspace(user);
    expect(screen.queryByText(/Demo: everything runs/)).not.toBeInTheDocument();
    expect(screen.getByText(/Your workspace has no dead letters yet/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Import a file' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Retry and lease planner' })).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
  });

  it('shows the sample grouped by error, then by type and aggregate, with raw examples', async () => {
    const { user, container } = await openApp();
    await enterWorkspace(user);
    await user.click(screen.getByRole('button', { name: 'Use the sample dead letters' }));
    const groups = await screen.findByRole('list', { name: 'Groups by error' });
    const items = within(groups).getAllByRole('listitem').filter((item) => item.classList.contains('error-group'));
    expect(items).toHaveLength(7);
    expect(items[0]).toHaveTextContent('Broker timeout after <n> ms (ETIMEDOUT)');
    expect(items[0]).toHaveTextContent('Seen as: Broker timeout after 3012 ms (ETIMEDOUT) | Broker timeout after 2990 ms (ETIMEDOUT)');
    expect(screen.getByText('Showing 26 of 26 events in 7 groups.')).toBeInTheDocument();

    await user.click(screen.getByRole('radio', { name: /Event type/ }));
    const byType = await screen.findByRole('list', { name: 'Groups by event type' });
    expect(within(byType).getAllByRole('listitem')[0]).toHaveTextContent('ORDER_CREATED');
    await user.click(screen.getByRole('radio', { name: /Aggregate/ }));
    const byAggregate = await screen.findByRole('list', { name: 'Groups by aggregate' });
    expect(within(byAggregate).getAllByRole('listitem')[0]).toHaveTextContent('ord_2001');
    expect(await axe(container)).toHaveNoViolations();
  });

  it('searches and filters, and selects a group, an event and everything shown', async () => {
    const { user, container } = await openApp();
    await enterWorkspace(user);
    await user.click(screen.getByRole('button', { name: 'Use the sample dead letters' }));
    await screen.findByRole('list', { name: 'Groups by error' });

    await user.type(screen.getByLabelText('Search'), 'econnrefused');
    expect(await screen.findByText('Showing 5 of 26 events in 1 group.')).toBeInTheDocument();
    await user.clear(screen.getByLabelText('Search'));
    await user.selectOptions(screen.getByLabelText('Event type'), 'PAYMENT_CAPTURED');
    expect(await screen.findByText('Showing 5 of 26 events in 2 groups.')).toBeInTheDocument();
    await user.type(screen.getByLabelText('Search'), 'zzz nothing');
    expect(await screen.findByText('No event matches the search and filters.')).toBeInTheDocument();
    await user.clear(screen.getByLabelText('Search'));
    await user.selectOptions(screen.getByLabelText('Event type'), '');

    await user.click(screen.getByRole('checkbox', { name: /Connection refused by <ip>/ }));
    expect(screen.getByText('5 of 26 selected')).toBeInTheDocument();
    await user.click(screen.getAllByRole('button', { name: /Show events/ })[0]);
    const eventBoxes = screen.getAllByRole('checkbox', { name: /evt_1001/ });
    await user.click(eventBoxes[0]);
    expect(screen.getByText('6 of 26 selected')).toBeInTheDocument();
    const timeout = screen.getByRole('checkbox', { name: /Broker timeout after <n> ms/ }) as HTMLInputElement;
    expect(timeout.indeterminate).toBe(true);
    expect(await axe(container)).toHaveNoViolations();

    await user.type(screen.getByLabelText('Search'), 'econnrefused');
    expect(await screen.findByText(/1 selected event not shown with the current search and filters/)).toBeInTheDocument();
    await user.clear(screen.getByLabelText('Search'));
    await user.click(screen.getByLabelText('Selected only'));
    expect(await screen.findByText('Showing 6 of 26 events in 2 groups.')).toBeInTheDocument();
    await user.click(screen.getByLabelText('Selected only'));
    await user.click(screen.getByRole('button', { name: 'Clear selection' }));
    expect(screen.getByText('0 of 26 selected')).toBeInTheDocument();
    await user.type(screen.getByLabelText('Search'), 'econnrefused');
    await user.click(screen.getByRole('button', { name: 'Select all shown' }));
    expect(screen.getByText('5 of 26 selected')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Select all shown' })).toBeDisabled();
  });

  it('exports the selected events as JSON and CSV in the import shape, and says nothing was sent', async () => {
    const { user } = await openApp();
    await enterWorkspace(user);
    await user.click(screen.getByRole('button', { name: 'Use the sample dead letters' }));
    await user.click(await screen.findByRole('checkbox', { name: /Connection refused by <ip>/ }));
    await user.click(screen.getByRole('button', { name: 'Export replay list (JSON)' }));
    expect(downloads[0].name).toBe('dead-letter-replay.json');
    const rows = JSON.parse(await downloads[0].text);
    expect(rows).toHaveLength(5);
    expect(rows[0]).toMatchObject({ id: 'evt_1009', type: 'ORDER_CREATED', retry_count: 3, aggregate_id: 'ord_2101' });
    expect(screen.getByText('Exported 5 events to dead-letter-replay.json. Nothing was sent anywhere.')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Export replay list (CSV)' }));
    expect(downloads[1].name).toBe('dead-letter-replay.csv');
    const csv = await downloads[1].text;
    expect(csv.split('\r\n')[0]).toBe('id,type,payload,retry_count,last_error,created_at,aggregate_id');
    const { importDeadLetterFile } = await import('../utils/deadLetters.js');
    expect(importDeadLetterFile('x.csv', csv).records.map((record) => record.id)).toEqual(rows.map((row: { id: string }) => row.id));
  });

  it('keeps the selection, the view and the planner settings across a reload', async () => {
    const first = await openApp();
    await enterWorkspace(first.user);
    await first.user.click(screen.getByRole('button', { name: 'Use the sample dead letters' }));
    await first.user.click(await screen.findByRole('checkbox', { name: /Broker timeout after <n> ms/ }));
    await first.user.click(screen.getByRole('radio', { name: /Event type/ }));
    await first.user.clear(screen.getByLabelText('Attempt limit'));
    await first.user.type(screen.getByLabelText('Attempt limit'), '5');
    await first.store.flushWorkspace();
    expect(screen.getByText('Your selection is saved in this browser only. Export the replay list to keep a copy.')).toBeInTheDocument();
    expect(screen.getByText('Your planner settings are saved in this browser only. Export the policy to keep a copy.')).toBeInTheDocument();
    first.unmount();

    // A new page load: modules are loaded again and read what is in IndexedDB.
    await openApp();
    expect(await screen.findByText('8 of 26 selected')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /Event type/ })).toBeChecked();
    expect(screen.getByLabelText('Attempt limit')).toHaveValue(5);
    expect(screen.getByLabelText('Data source')).toHaveValue('workspace');
    expect(screen.getByText('Your selection is saved in this browser only. Export the replay list to keep a copy.')).toBeInTheDocument();
  });

  it('stops the selection reminder once the replay list was exported', async () => {
    const { user } = await openApp();
    await enterWorkspace(user);
    await user.click(screen.getByRole('button', { name: 'Use the sample dead letters' }));
    await user.click(await screen.findByRole('checkbox', { name: /Broker timeout after <n> ms/ }));
    await screen.findByText(/Your selection is saved in this browser only/);
    await user.click(screen.getByRole('button', { name: 'Export replay list (JSON)' }));
    await waitFor(() => expect(screen.queryByText(/Your selection is saved in this browser only/)).not.toBeInTheDocument());
  });
});

describe('importing', () => {
  it('reports skipped rows with their lines and imports the rest after confirmation', async () => {
    const { user, container } = await openApp();
    await enterWorkspace(user);
    await importFile(user, csvFile(malformedCsv, 'dead-letters-malformed.csv'));
    const status = await screen.findByText(/have 9 events that passed every check|has 9 events that passed every check/);
    expect(status.closest('p')).toHaveTextContent('from 14 rows. 5 rows will be skipped.');
    expect(screen.getByText('Importing creates your workspace from these events.')).toBeInTheDocument();
    const list = screen.getByRole('list', { name: 'Skipped rows in dead-letters-malformed.csv' });
    expect(within(list).getAllByRole('listitem')[0]).toHaveTextContent('line 5, retry_count: expected a whole number of 0 or more, found "three".');
    expect(within(list).getAllByRole('listitem')[3]).toHaveTextContent('line 14: id already appears at line 3.');
    expect(await axe(container)).toHaveNoViolations();

    await user.click(screen.getByRole('button', { name: 'Import into workspace' }));
    expect(await screen.findByText('Imported 9 events from dead-letters-malformed.csv into your workspace.')).toBeInTheDocument();
    expect(screen.getByText(/dead-letters-malformed.csv: 9 events saved from 14 rows/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Import dead letters' })).toHaveFocus();
    await user.click(screen.getByText('5 rows skipped on import'));
    expect(screen.getByRole('list', { name: 'Skipped rows in dead-letters-malformed.csv' })).toBeInTheDocument();
  });

  it('states what a second import replaces and keeps the saved events when cancelled', async () => {
    const { user, store } = await openApp();
    await enterWorkspace(user);
    await user.click(screen.getByRole('button', { name: 'Use the sample dead letters' }));
    await user.click(await screen.findByRole('checkbox', { name: /Broker timeout after <n> ms/ }));
    await importFile(user, new File([jsonSample], 'dead-letters.json', { type: 'application/json' }));
    expect(await screen.findByText('Importing replaces your saved 26 events and 8 selected with these. Planner settings are kept. Export what you need first.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Replace workspace' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(store.workspaceState().records).toHaveLength(26);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Import dead letters' })).toHaveFocus());

    await importFile(user, new File([jsonSample], 'dead-letters.json', { type: 'application/json' }));
    await user.click(await screen.findByRole('button', { name: 'Replace workspace' }));
    await screen.findByText(/dead-letters.json: 9 events saved from 9 rows/);
    expect(store.workspaceState().selected.size).toBe(0);
  });

  it('rejects a file that is mostly bad, a file that is too big and a file that is empty, changing nothing', async () => {
    const { user, store } = await openApp();
    await enterWorkspace(user);
    await importFile(user, csvFile('id,type,payload,retry_count,last_error\nevt_1,T,,x,a\nevt_2,T,,y,b\nevt_3,T,,1,c', 'half.csv'));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('half.csv: 2 of 3 rows have problems, which is half or more, so nothing was imported.');
    expect(alert).toHaveTextContent('line 2, retry_count: expected a whole number of 0 or more, found "x".');
    expect(screen.getByRole('button', { name: 'Import into workspace' })).toBeDisabled();

    const big = new File(['x'], 'huge.csv', { type: 'text/csv' });
    Object.defineProperty(big, 'size', { value: 6 * 1024 * 1024 });
    await user.upload(importInput(), big);
    expect(await screen.findByRole('alert')).toHaveTextContent('huge.csv is 6.0 MB; the limit is 5 MB. Split the file or remove rows you do not need. Nothing was changed.');

    await user.upload(importInput(), csvFile('  \n', 'empty.csv'));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('empty.csv is empty.'));
    expect(store.workspaceState().records).toHaveLength(0);
    expect(store.workspaceState().hasWorkspace).toBe(false);
  });

  it('puts focus in the file field when the panel opens', async () => {
    const { user } = await openApp();
    await user.click(screen.getByRole('button', { name: 'Import dead letters' }));
    expect(importInput()).toHaveFocus();
  });
});

describe('clearing and unreadable data', () => {
  it('asks before clearing, says what goes, and returns to the empty state', async () => {
    const { user } = await openApp();
    await enterWorkspace(user);
    await user.click(screen.getByRole('button', { name: 'Use the sample dead letters' }));
    await screen.findByRole('list', { name: 'Groups by error' });
    await user.click(screen.getByRole('button', { name: 'Clear workspace' }));
    expect(screen.getByText(/Clear your workspace\? This removes 26 saved events, 0 selected and the planner settings from this browser. It cannot be undone./)).toBeInTheDocument();
    const confirm = screen.getAllByRole('button', { name: 'Clear workspace' }).at(-1)!;
    expect(confirm).toHaveFocus();
    await user.click(confirm);
    expect(await screen.findByText('Workspace cleared.')).toBeInTheDocument();
    expect(screen.getByText(/Your workspace has no dead letters yet/)).toBeInTheDocument();
  });

  it('reports saved data it cannot read and still offers Clear workspace', async () => {
    vi.resetModules();
    const storage = await import('../local/workspace.js');
    await storage.saveWorkspace({ version: 1, records: 'not a list' }, { mode: 'workspace' });
    const { user, store } = await openApp();
    const message = await screen.findByText(/The saved workspace in this browser cannot be read \(the dead letters are missing\)/);
    expect(message).toHaveAttribute('role', 'alert');
    expect(screen.getByText(/The saved dead letters cannot be shown/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Clear workspace' }));
    await user.click(screen.getAllByRole('button', { name: 'Clear workspace' }).at(-1)!);
    expect(await screen.findByText('Workspace cleared.')).toBeInTheDocument();
    expect(store.workspaceState().readError).toBe('');
    expect(screen.getByText(/Your workspace has no dead letters yet/)).toBeInTheDocument();
  });

  it('lets an import replace data that cannot be read', async () => {
    vi.resetModules();
    const storage = await import('../local/workspace.js');
    await storage.saveWorkspace({ version: 2 }, { mode: 'workspace' });
    const { user } = await openApp();
    await screen.findByText(/unsupported format/);
    await importFile(user, csvFile(mixedCsv, 'mixed.csv'));
    expect(await screen.findByText(/Importing replaces the saved workspace, which could not be read/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Replace workspace' }));
    expect(await screen.findByText(/mixed.csv: 26 events saved/)).toBeInTheDocument();
  });
});

describe('another tab', () => {
  it('shows the latest saved version and says so when another tab changed the workspace', async () => {
    const { user, store } = await openApp();
    await enterWorkspace(user);
    await user.click(screen.getByRole('button', { name: 'Use the sample dead letters' }));
    await screen.findByRole('list', { name: 'Groups by error' });
    // The other tab is a second copy of the storage module, with its own tab id, on the same database.
    vi.resetModules();
    const storage = await import('../local/workspace.js');
    const saved = await storage.loadWorkspace<Record<string, unknown>>();
    await act(async () => {
      await storage.saveWorkspace({ ...saved!.data, selected: ['evt_1001', 'evt_1002'] }, { expectedRevision: saved!.revision });
    });
    expect(await screen.findByText('Another tab changed this workspace. This tab now shows the latest saved version.')).toBeInTheDocument();
    expect(store.workspaceState().selected.size).toBe(2);
    expect(screen.getByText('2 of 26 selected')).toBeInTheDocument();
  });
});

describe('storage persistence', () => {
  afterEach(() => {
    delete (navigator as unknown as { storage?: unknown }).storage;
  });

  it.each([
    [true, 'Your browser will keep this workspace when it runs low on space. Clearing site data still removes it.'],
    [false, 'Your browser may clear this workspace when it runs low on space. Export your files to keep a copy.'],
  ])('says plainly what the browser answered (%s)', async (granted, sentence) => {
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: { persist: vi.fn().mockResolvedValue(granted), persisted: vi.fn().mockResolvedValue(false) },
    });
    const { user } = await openApp();
    await enterWorkspace(user);
    expect(screen.queryByText(sentence)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Use the sample dead letters' }));
    expect(await screen.findByText(sentence)).toBeInTheDocument();
  });
});

describe('focus when the control that had it goes away', () => {
  it('moves to the section heading after the sample replaces the empty state', async () => {
    const { user } = await openApp();
    await enterWorkspace(user);
    await user.click(screen.getByRole('button', { name: 'Use the sample dead letters' }));
    await screen.findByRole('list', { name: 'Groups by error' });
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Dead letters' })).toHaveFocus());
  });

  it('moves to the first event that was just revealed when Show more disappears', async () => {
    const { user } = await openApp();
    await enterWorkspace(user);
    const rows = Array.from({ length: 60 }, (_, i) => `evt_${String(i + 1).padStart(3, '0')},ORDER_CREATED,"{}",3,Broker timeout`);
    await importFile(user, csvFile(`id,type,payload,retry_count,last_error\n${rows.join('\n')}`));
    await user.click(await screen.findByRole('button', { name: 'Import into workspace' }));
    await screen.findByRole('list', { name: 'Groups by error' });
    await user.click(screen.getByRole('button', { name: /Show events \(60\)/ }));
    await user.click(screen.getByRole('button', { name: /Show 10 more of 10/ }));
    expect(screen.queryByRole('button', { name: /more of/ })).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('checkbox', { name: /evt_051/ })).toHaveFocus());
  });

  it('moves to the first control when a notice is dismissed', async () => {
    const { user } = await openApp();
    await enterWorkspace(user);
    await user.click(screen.getByRole('button', { name: 'Use the sample dead letters' }));
    await screen.findByRole('list', { name: 'Groups by error' });
    vi.resetModules();
    const storage = await import('../local/workspace.js');
    const saved = await storage.loadWorkspace<Record<string, unknown>>();
    await act(async () => {
      await storage.saveWorkspace({ ...saved!.data, selected: ['evt_1001'] }, { expectedRevision: saved!.revision });
    });
    await screen.findByText(/Another tab changed this workspace/);
    await user.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(/Another tab changed this workspace/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Import dead letters' })).toHaveFocus();
  });
});

describe('retry and lease planner', () => {
  async function openPlanner() {
    const app = await openApp();
    await enterWorkspace(app.user);
    return app;
  }

  it('shows the default policy: waits of 2 s and 4 s, 6.1 s to dead-letter, 0.1% dead-lettered', async () => {
    await openPlanner();
    const table = screen.getByRole('table', { name: 'Wait before each retry' });
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent('Retry 1 (attempt 2)2 s2 s2 s');
    expect(rows[1]).toHaveTextContent('Retry 2 (attempt 3)4 s4 s4 s');
    const outcome = screen.getByText('Time to dead-letter').closest('div')!;
    expect(outcome).toHaveTextContent('6.1 s');
    expect(screen.getByText('Dead-lettered at 10% failures').closest('div')).toHaveTextContent('0.1%');
    expect(screen.getByText('Attempts per event').closest('div')).toHaveTextContent('1.11');
    expect(screen.getByText(/The lease is long enough for one delivery with its margin/)).toBeInTheDocument();
  });

  it('recomputes with jitter and shows the spread', async () => {
    const { user } = await openPlanner();
    await user.selectOptions(screen.getByLabelText('Jitter'), 'full');
    const rows = within(screen.getByRole('table', { name: 'Wait before each retry' })).getAllByRole('row').slice(1);
    expect(rows[1]).toHaveTextContent('Retry 2 (attempt 3)0 s2 s4 s');
    expect(screen.getByText('Time to dead-letter').closest('div')).toHaveTextContent('from 90 ms to 6.1 s');
    expect(screen.getByText(/The relay in this repository adds no jitter/)).toBeInTheDocument();
  });

  it('warns when the lease is shorter than the longest single attempt, and explains it', async () => {
    const { user, container } = await openPlanner();
    const latency = screen.getByLabelText('Broker latency per delivery (ms)');
    await user.clear(latency);
    await user.type(latency, '800');
    const warning = await screen.findByText(/Lease warning/);
    expect(warning.closest('p')).toHaveTextContent('shorter than the longest single attempt (8 s: 10 events delivered one after another at 0.8 s each)');
    expect(screen.getByText('Shortest lease that clears both checks').closest('div')).toHaveTextContent('9 s');
    expect(await axe(container)).toHaveNoViolations();

    const lease = screen.getByLabelText('Lease (seconds)');
    await user.clear(lease);
    await user.type(lease, '9');
    await waitFor(() => expect(screen.queryByText(/Lease warning/)).not.toBeInTheDocument());
  });

  it('warns when the lease is shorter than the latency plus a margin', async () => {
    const { user } = await openPlanner();
    for (const [label, value] of [['Lease (seconds)', '1'], ['Broker latency per delivery (ms)', '900'], ['Batch size (events per cycle)', '1']]) {
      await user.clear(screen.getByLabelText(label));
      await user.type(screen.getByLabelText(label), value);
    }
    expect((await screen.findByText(/Lease warning/)).closest('p')).toHaveTextContent('shorter than one delivery (0.9 s) plus a margin of 0.25 s');
  });

  it('names the setting that is wrong and holds back the plan and the export', async () => {
    const { user } = await openPlanner();
    const cap = screen.getByLabelText('Longest delay (ms)');
    await user.clear(cap);
    await user.type(cap, '1000');
    expect(await screen.findByRole('alert')).toHaveTextContent('Longest delay (1000) must be at least first retry delay (2000).');
    expect(screen.queryByRole('table', { name: 'Wait before each retry' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Export policy (JSON)' })).toBeDisabled();
    await user.clear(screen.getByLabelText('Attempt limit'));
    expect(screen.getByRole('alert')).toHaveTextContent('Attempt limit must be an integer between 1 and 10.');
  });

  it('exports the chosen policy and resets to the defaults', async () => {
    const { user } = await openPlanner();
    const attempts = screen.getByLabelText('Attempt limit');
    await user.clear(attempts);
    await user.type(attempts, '4');
    await user.selectOptions(screen.getByLabelText('Jitter'), 'equal');
    await user.click(screen.getByRole('button', { name: 'Export policy (JSON)' }));
    expect(downloads[0].name).toBe('retry-plan.json');
    expect(JSON.parse(await downloads[0].text)).toMatchObject({
      format: 'outboxrelay-retry-plan',
      retryPolicy: { maxAttempts: 4, backoffBaseMs: 2000, backoffMaxMs: 60000 },
      leaseSeconds: 5,
      planning: { jitter: 'equal', backoffMultiplier: 2, brokerLatencyMs: 30, failureRatePercent: 10, batchSize: 10 },
    });
    expect(screen.getByText('Exported the policy to retry-plan.json. Nothing was sent anywhere.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Reset to defaults' }));
    expect(screen.getByLabelText('Attempt limit')).toHaveValue(3);
    expect(screen.getByLabelText('Jitter')).toHaveValue('none');
  });
});

describe('downloads', () => {
  it('revokes the object URL only after a delay of at least one second', async () => {
    const { user } = await openApp();
    await enterWorkspace(user);
    await user.click(screen.getByRole('button', { name: 'Use the sample dead letters' }));
    await user.click(await screen.findByRole('checkbox', { name: /Broker timeout after <n> ms/ }));
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const { fireEvent } = await import('@testing-library/react');
    fireEvent.click(screen.getByRole('button', { name: 'Export replay list (JSON)' }));
    vi.advanceTimersByTime(999);
    expect(revoked).toEqual([]);
    vi.advanceTimersByTime(600);
    expect(revoked).toHaveLength(1);
  });
});
