import { DEFAULT_PLANNER_SETTINGS, validatePlannerSettings, type PlannerSettings } from '../../../shared/retry-planner.js';
import type { DeadLetterRecord, GroupBy, ImportIssue, ImportReport } from '../utils/deadLetters.js';
import {
  clearWorkspace,
  loadMode,
  loadWorkspace,
  saveMode,
  saveWorkspace,
  SavedWorkspaceError,
  subscribeToOtherTabs,
  WorkspaceConflictError,
  type WorkspaceMode,
} from './workspace.js';

export type { WorkspaceMode } from './workspace.js';

export interface ViewSettings {
  groupBy: GroupBy;
  /** Words to search for; empty shows everything. */
  search: string;
  /** Only this event type; empty shows all types. */
  type: string;
}

export const DEFAULT_VIEW: Readonly<ViewSettings> = Object.freeze({ groupBy: 'error', search: '', type: '' });

/** Where the saved dead letters came from and what the import skipped. */
export interface ImportSummary {
  fileName: string;
  format: 'csv' | 'json' | 'sample';
  importedAt: string;
  totalRows: number;
  skipped: number;
  issues: ImportIssue[];
  issuesHidden: number;
  ignoredColumns: string[];
}

/**
 * What is saved: the dead letters, the groups view, the selection and the planner settings.
 * `backup` records the selection and the planner settings as they were at the last export
 * or import, so the reminder can tell when they differ.
 */
interface StoredWorkspace {
  version: 1;
  source: ImportSummary | null;
  records: DeadLetterRecord[];
  selected: string[];
  view: ViewSettings;
  planner: PlannerSettings;
  backup: BackupMark;
}

/** The selection and planner settings at the moment they were last written to a file. */
interface BackupMark {
  selection: string;
  planner: string;
}

export interface WorkspaceState {
  ready: boolean;
  mode: WorkspaceMode;
  /** True once something is saved in this browser. */
  hasWorkspace: boolean;
  source: ImportSummary | null;
  records: DeadLetterRecord[];
  selected: ReadonlySet<string>;
  view: ViewSettings;
  planner: PlannerSettings;
  /** True while the selection differs from the last replay list that was exported. */
  unbackedSelection: boolean;
  /** True while the planner settings differ from the last policy that was exported. */
  unbackedPlanner: boolean;
  /** Set when another tab saved the workspace and this tab picked up the change. */
  notice: string;
  /** Set when saved data exists but cannot be read; Clear workspace is offered. */
  readError: string;
  /** Set when browser storage failed, so changes may not be kept. */
  saveError: string;
  /** Whether the browser agreed to keep the saved workspace when it runs low on space; unknown until the first save. */
  persistence: 'unknown' | 'granted' | 'denied' | 'unsupported';
}

const SAVE_DELAY_MS = 400;

const selectionMark = (selected: Iterable<string>): string => JSON.stringify([...selected].sort());
// Keys are sorted so the mark does not depend on the order a settings object was built in.
const plannerMark = (planner: PlannerSettings): string => JSON.stringify(Object.entries(planner).sort(([a], [b]) => a.localeCompare(b)));
const markOf = (selected: Iterable<string>, planner: PlannerSettings): BackupMark => ({ selection: selectionMark(selected), planner: plannerMark(planner) });

const START_MARK: BackupMark = markOf([], DEFAULT_PLANNER_SETTINGS);

let state: WorkspaceState = {
  ready: false,
  mode: 'sample',
  hasWorkspace: false,
  source: null,
  records: [],
  selected: new Set(),
  view: { ...DEFAULT_VIEW },
  planner: { ...DEFAULT_PLANNER_SETTINGS },
  unbackedSelection: false,
  unbackedPlanner: false,
  notice: '',
  readError: '',
  saveError: '',
  persistence: 'unknown',
};
let persistenceAsked = false;
let backup: BackupMark = START_MARK;
let revision = 0;
let ready: Promise<void> | undefined;
let stopListening: (() => void) | undefined;
let saveTimer: ReturnType<typeof setTimeout> | undefined;
let unsaved = false;
let saving: Promise<void> = Promise.resolve();
const listeners = new Set<() => void>();

export function subscribeWorkspace(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** A new object whenever anything changes, so it can be used with useSyncExternalStore. */
export function workspaceState(): WorkspaceState { return state; }

function publish(patch: Partial<WorkspaceState>): void {
  const next = { ...state, ...patch };
  next.unbackedSelection = selectionMark(next.selected) !== backup.selection;
  next.unbackedPlanner = plannerMark(next.planner) !== backup.planner;
  state = next;
  listeners.forEach((listener) => listener());
}

function unreadable(detail: string): SavedWorkspaceError {
  return new SavedWorkspaceError(`The saved workspace in this browser cannot be read (${detail}). Clear it to start again, or import a dead-letter file to replace it.`);
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function restoreRecords(value: unknown): DeadLetterRecord[] {
  if (!Array.isArray(value)) throw unreadable('the dead letters are missing');
  const ids = new Set<string>();
  value.forEach((item, index) => {
    const ok = isObject(item)
      && typeof item.id === 'string' && item.id !== '' && typeof item.type === 'string'
      && typeof item.retryCount === 'number' && Number.isInteger(item.retryCount) && item.retryCount >= 0
      && typeof item.lastError === 'string'
      && (item.createdAt === undefined || typeof item.createdAt === 'string')
      && (item.aggregateId === undefined || typeof item.aggregateId === 'string');
    if (!ok) throw unreadable(`event ${index + 1} is damaged`);
    const id = (item as { id: string }).id;
    if (ids.has(id)) throw unreadable(`event id ${id} appears twice`);
    ids.add(id);
  });
  return value as DeadLetterRecord[];
}

function restoreView(value: unknown): ViewSettings {
  if (!isObject(value) || !['error', 'type', 'aggregate'].includes(String(value.groupBy)) || typeof value.search !== 'string' || typeof value.type !== 'string') {
    throw unreadable('the view settings are damaged');
  }
  return { groupBy: value.groupBy as GroupBy, search: value.search, type: value.type };
}

function restoreSource(value: unknown): ImportSummary | null {
  if (value === null) return null;
  if (
    !isObject(value) || typeof value.fileName !== 'string' || !['csv', 'json', 'sample'].includes(String(value.format))
    || typeof value.importedAt !== 'string' || typeof value.totalRows !== 'number' || typeof value.skipped !== 'number'
    || !Array.isArray(value.issues) || typeof value.issuesHidden !== 'number' || !Array.isArray(value.ignoredColumns)
  ) {
    throw unreadable('the import details are damaged');
  }
  return value as unknown as ImportSummary;
}

interface Restored {
  source: ImportSummary | null;
  records: DeadLetterRecord[];
  selected: Set<string>;
  view: ViewSettings;
  planner: PlannerSettings;
  backup: BackupMark;
}

function restore(saved: StoredWorkspace): Restored {
  if (!saved || saved.version !== 1) {
    throw new SavedWorkspaceError('The saved workspace in this browser has an unsupported format. Clear it to start again, or import a dead-letter file to replace it.');
  }
  const records = restoreRecords(saved.records);
  const known = new Set(records.map((record) => record.id));
  if (!Array.isArray(saved.selected) || saved.selected.some((id) => typeof id !== 'string')) throw unreadable('the selection is damaged');
  let planner: PlannerSettings;
  try {
    planner = validatePlannerSettings(saved.planner);
  } catch (error) {
    throw unreadable(`planner settings: ${error instanceof Error ? error.message : 'damaged'}`);
  }
  if (!isObject(saved.backup) || typeof saved.backup.selection !== 'string' || typeof saved.backup.planner !== 'string') throw unreadable('the backup mark is damaged');
  return {
    source: restoreSource(saved.source),
    records,
    selected: new Set(saved.selected.filter((id) => known.has(id))),
    view: restoreView(saved.view),
    planner,
    backup: saved.backup,
  };
}

function toStored(): StoredWorkspace {
  return {
    version: 1,
    source: state.source,
    records: state.records,
    selected: [...state.selected],
    view: state.view,
    planner: state.planner,
    backup,
  };
}

async function readAll(): Promise<void> {
  const [mode, saved] = await Promise.all([loadMode(), loadWorkspace<StoredWorkspace>()]);
  if (!saved) {
    revision = 0;
    backup = START_MARK;
    publish({ ready: true, mode, hasWorkspace: false, source: null, records: [], selected: new Set(), view: { ...DEFAULT_VIEW }, planner: { ...DEFAULT_PLANNER_SETTINGS }, readError: '' });
    return;
  }
  try {
    const restored = restore(saved.data);
    revision = saved.revision;
    backup = restored.backup;
    publish({ ready: true, mode, hasWorkspace: true, source: restored.source, records: restored.records, selected: restored.selected, view: restored.view, planner: restored.planner, readError: '' });
  } catch (error) {
    if (!(error instanceof SavedWorkspaceError)) throw error;
    // Keep the revision so Clear workspace and an import can still replace what is stored.
    revision = saved.revision;
    publish({ ready: true, mode, hasWorkspace: true, source: null, records: [], selected: new Set(), readError: error.message });
  }
}

/** Another tab saved the workspace: take its version. Edits made here and not yet written are dropped, and the notice says so. */
async function followOtherTab(announced: number): Promise<void> {
  // A message about a version this tab already holds changes nothing.
  if (announced <= revision) return;
  try {
    clearTimeout(saveTimer);
    unsaved = false;
    const before = revision;
    await readAll();
    if (revision !== before) publish({ notice: 'Another tab changed this workspace. This tab now shows the latest saved version.' });
  } catch {
    // The next explicit read reports the problem.
  }
}

export function initializeWorkspace(): Promise<void> {
  ready ??= (async () => {
    await readAll();
    stopListening ??= subscribeToOtherTabs((announced) => { void followOtherTab(announced); });
    if (typeof window !== 'undefined') window.addEventListener('pagehide', () => { void flushWorkspace(); });
  })().catch((error: unknown) => {
    ready = undefined;
    publish({ ready: true, saveError: error instanceof Error ? error.message : 'Browser storage is unavailable. Check storage permissions and keep exported files.' });
    throw error;
  });
  return ready;
}

export function dismissNotice(): void {
  if (state.notice || state.saveError) publish({ notice: '', saveError: '' });
}

export async function chooseWorkspaceMode(next: WorkspaceMode): Promise<void> {
  await initializeWorkspace();
  await saveMode(next);
  publish({ mode: next, notice: '' });
}

async function conflictFallback(error: unknown): Promise<void> {
  if (error instanceof WorkspaceConflictError) {
    try { await readAll(); } catch { /* the notice below still says what happened */ }
    publish({ notice: 'Another tab changed this workspace, so your last change was not saved. This tab now shows the latest saved version.' });
    return;
  }
  publish({ saveError: error instanceof Error ? error.message : 'The workspace could not be saved. Export your files to keep your work.' });
}

/** After the first successful save, once per page load, asks the browser not to clear the workspace under storage pressure. */
async function askForPersistence(): Promise<void> {
  if (persistenceAsked) return;
  persistenceAsked = true;
  const storage = typeof navigator === 'undefined' ? undefined : navigator.storage;
  if (!storage || typeof storage.persist !== 'function') {
    publish({ persistence: 'unsupported' });
    return;
  }
  try {
    const kept = (typeof storage.persisted === 'function' && (await storage.persisted())) || (await storage.persist());
    publish({ persistence: kept ? 'granted' : 'denied' });
  } catch {
    persistenceAsked = false;
  }
}

async function persist(): Promise<void> {
  try {
    revision = await saveWorkspace(toStored(), { expectedRevision: revision });
    publish({ hasWorkspace: true, saveError: '' });
    void askForPersistence();
  } catch (error) {
    await conflictFallback(error);
  }
}

/** Writes pending selection, view and planner changes now. */
export function flushWorkspace(): Promise<void> {
  clearTimeout(saveTimer);
  if (unsaved) {
    unsaved = false;
    saving = saving.then(persist, persist);
  }
  return saving;
}

function saveSoon(): void {
  unsaved = true;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { void flushWorkspace(); }, SAVE_DELAY_MS);
}

/** Starts or replaces the saved dead letters. The selection is cleared; the planner settings are kept. */
async function replaceRecords(records: DeadLetterRecord[], source: ImportSummary): Promise<void> {
  // An explicit import can replace an unreadable saved workspace.
  await initializeWorkspace().catch(() => undefined);
  clearTimeout(saveTimer);
  unsaved = false;
  await saving;
  const view = { ...state.view, search: '', type: '' };
  const next = { ...state, source, records, selected: new Set<string>(), view };
  // A new file starts with nothing selected; planner settings that were never exported stay unexported.
  backup = { selection: selectionMark([]), planner: backup.planner };
  revision = await saveWorkspace({ version: 1, source, records, selected: [], view, planner: state.planner, backup } satisfies StoredWorkspace, { mode: 'workspace' });
  ready = Promise.resolve();
  publish({ ...next, ready: true, mode: 'workspace', hasWorkspace: true, readError: '', saveError: '', notice: '' });
  void askForPersistence();
}

export function importDeadLetters(report: ImportReport): Promise<void> {
  return replaceRecords(report.records, {
    fileName: report.fileName,
    format: report.format,
    importedAt: new Date().toISOString(),
    totalRows: report.totalRows,
    skipped: report.skipped,
    issues: report.issues,
    issuesHidden: report.issuesHidden,
    ignoredColumns: report.ignoredColumns,
  });
}

/** Copies the bundled sample dead letters into the workspace so they can be explored and exported. */
export function importSampleDeadLetters(records: DeadLetterRecord[]): Promise<void> {
  return replaceRecords(records, {
    fileName: 'sample dead letters',
    format: 'sample',
    importedAt: new Date().toISOString(),
    totalRows: records.length,
    skipped: 0,
    issues: [],
    issuesHidden: 0,
    ignoredColumns: [],
  });
}

export function setSelection(ids: Iterable<string>): void {
  publish({ selected: new Set(ids) });
  saveSoon();
}

export function setView(patch: Partial<ViewSettings>): void {
  publish({ view: { ...state.view, ...patch } });
  saveSoon();
}

export function setPlanner(planner: PlannerSettings): void {
  publish({ planner });
  saveSoon();
}

/** Records that the selection (a replay list) or the planner settings (a policy) were written to a file, so that reminder goes away. */
export async function markBackedUp(what: 'selection' | 'planner'): Promise<void> {
  await initializeWorkspace().catch(() => undefined);
  backup = what === 'selection' ? { ...backup, selection: selectionMark(state.selected) } : { ...backup, planner: plannerMark(state.planner) };
  publish({});
  unsaved = true;
  await flushWorkspace();
}

export async function removeWorkspace(): Promise<void> {
  // A workspace that cannot be read must still be possible to clear.
  await initializeWorkspace().catch(() => undefined);
  clearTimeout(saveTimer);
  unsaved = false;
  await saving;
  revision = await clearWorkspace();
  backup = START_MARK;
  ready = Promise.resolve();
  publish({
    ready: true,
    hasWorkspace: false,
    source: null,
    records: [],
    selected: new Set(),
    view: { ...DEFAULT_VIEW },
    planner: { ...DEFAULT_PLANNER_SETTINGS },
    readError: '',
    saveError: '',
    notice: '',
  });
}

/** Test helper: stops listening to other tabs and drops writes that are still waiting. */
export function stopWorkspaceListening(): void {
  stopListening?.();
  stopListening = undefined;
  clearTimeout(saveTimer);
  unsaved = false;
}
