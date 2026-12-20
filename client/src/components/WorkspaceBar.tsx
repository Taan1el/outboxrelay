import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Trash2, Upload } from 'lucide-react';
import {
  chooseWorkspaceMode,
  dismissNotice,
  importDeadLetters,
  initializeWorkspace,
  removeWorkspace,
  subscribeWorkspace,
  workspaceState,
  type WorkspaceMode,
} from '../local/deadLetterWorkspace.js';
import {
  DeadLetterParseError,
  fileSizeProblem,
  importDeadLetterFile,
  type ImportIssue,
  type ImportReport,
} from '../utils/deadLetters.js';
import { formatCount } from '../utils/pluralize.js';

interface WorkspaceBarProps {
  importOpen: boolean;
  onImportOpenChange: (open: boolean) => void;
}

interface Problem {
  message: string;
  issues: ImportIssue[];
}

interface ImportPanelProps {
  savedEvents: number;
  savedSelected: number;
  unreadable: boolean;
  onClose: () => void;
  onImported: (report: ImportReport) => void;
}

/** Reads a file, checks it completely, and says what it will replace before anything is saved. */
const ImportPanel: React.FC<ImportPanelProps> = ({ savedEvents, savedSelected, unreadable, onClose, onImported }) => {
  const fileInput = useRef<HTMLInputElement>(null);
  const [fileName, setFileName] = useState('');
  const [report, setReport] = useState<ImportReport | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    fileInput.current?.focus();
  }, []);

  const choose = async (file: File | undefined) => {
    setReport(null);
    setProblem(null);
    setError('');
    setFileName(file?.name ?? '');
    if (!file) return;
    const tooBig = fileSizeProblem(file.name, file.size);
    if (tooBig) {
      setProblem({ message: tooBig, issues: [] });
      return;
    }
    try {
      setReport(importDeadLetterFile(file.name, await file.text()));
    } catch (err) {
      setProblem(
        err instanceof DeadLetterParseError
          ? { message: err.message, issues: err.issues.filter((issue) => issue.scope === 'row' || issue.partial) }
          : { message: `${file.name} could not be read.`, issues: [] },
      );
    }
  };

  const confirm = async () => {
    if (!report) return;
    setBusy(true);
    setError('');
    try {
      await importDeadLetters(report);
      onImported(report);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The dead letters could not be saved. Your saved workspace was kept.');
    } finally {
      setBusy(false);
    }
  };

  const replaces = savedEvents > 0 || unreadable;
  return (
    <div className="import-panel" role="group" aria-labelledby="import-title">
      <p id="import-title" className="panel-title">Import dead letters</p>
      <p className="section-description">
        Choose a CSV with the header <code>id,type,payload,retry_count,last_error</code> (and optionally <code>created_at</code> and{' '}
        <code>aggregate_id</code>) or a JSON array of events, up to 5 MB and 10,000 rows. The whole file is checked before anything is saved.
      </p>
      <div className="field">
        <label className="field-label" htmlFor="import-file">Dead-letter file</label>
        <input
          id="import-file"
          ref={fileInput}
          type="file"
          accept=".json,.csv,application/json,text/csv"
          className="file-plain"
          disabled={busy}
          onChange={(e) => {
            const file = e.target.files?.[0];
            void choose(file);
            // Choosing the same file again after a fix reads it again.
            e.target.value = '';
          }}
        />
      </div>

      <div role="status" className="import-result">
        {report && (
          <>
            <p>
              <strong>{fileName}</strong>
              {` has ${formatCount(report.records.length, 'event')} that passed every check, from ${formatCount(report.totalRows, 'row')}.`}
              {report.skipped > 0 && ` ${formatCount(report.skipped, 'row')} will be skipped.`}
            </p>
            {report.ignoredColumns.length > 0 && (
              <p className="field-help">{`Columns that are not read: ${report.ignoredColumns.join(', ')}.`}</p>
            )}
            <p>
              {replaces
                ? unreadable
                  ? 'Importing replaces the saved workspace, which could not be read. Planner settings are reset.'
                  : `Importing replaces your saved ${formatCount(savedEvents, 'event')}${savedSelected > 0 ? ` and ${savedSelected} selected` : ''} with these. Planner settings are kept. Export what you need first.`
                : 'Importing creates your workspace from these events.'}
            </p>
          </>
        )}
      </div>
      {report && report.issues.length > 0 && (
        <IssueList title={`Skipped rows in ${fileName}`} issues={report.issues} hidden={report.issuesHidden} />
      )}
      {problem && (
        <div role="alert" className="problem-box">
          <p>
            <strong>{problem.message}</strong> Nothing was changed.
          </p>
          {problem.issues.length > 0 && <IssueList title={`Problems in ${fileName}`} issues={problem.issues} hidden={0} />}
        </div>
      )}
      {error && (
        <p role="alert" className="text-bad">
          {error}
        </p>
      )}

      <div className="replay-confirm-actions">
        <button type="button" className="btn btn-primary" onClick={() => void confirm()} disabled={!report || busy}>
          {busy ? 'Saving' : replaces ? 'Replace workspace' : 'Import into workspace'}
        </button>
        <button type="button" className="btn btn-secondary" onClick={onClose} disabled={busy}>
          Cancel
        </button>
      </div>
    </div>
  );
};

export const IssueList: React.FC<{ title: string; issues: ImportIssue[]; hidden: number }> = ({ title, issues, hidden }) => (
  <div className="issue-block">
    <p className="field-label">{title}</p>
    <ul className="problem-list issue-scroll" tabIndex={0} aria-label={title}>
      {issues.map((issue) => (
        <li key={`${issue.position}-${issue.text}`} className="mono">
          {issue.text}
        </li>
      ))}
    </ul>
    {hidden > 0 && <p className="field-help">{`${formatCount(hidden, 'more problem')} not listed.`}</p>}
  </div>
);

/** Switch between sample data and your own workspace, and import or clear the saved dead letters. */
export const WorkspaceBar: React.FC<WorkspaceBarProps> = ({ importOpen, onImportOpenChange }) => {
  const state = useSyncExternalStore(subscribeWorkspace, workspaceState, workspaceState);
  const importButton = useRef<HTMLButtonElement>(null);
  const modeSelect = useRef<HTMLSelectElement>(null);
  const clearButton = useRef<HTMLButtonElement>(null);
  const confirmClear = useRef<HTMLButtonElement>(null);
  const [clearing, setClearing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [flash, setFlash] = useState('');
  // Dismissing a message removes the button that was focused, so focus moves to the first control instead of the page.
  const dismiss = () => {
    dismissNotice();
    const target = importButton.current && !importButton.current.disabled ? importButton.current : modeSelect.current;
    target?.focus();
  };

  useEffect(() => {
    void initializeWorkspace().catch(() => undefined);
  }, []);

  useEffect(() => {
    if (clearing) confirmClear.current?.focus();
  }, [clearing]);

  // When the import panel or the clear confirmation goes away, focus goes back to a button that is still there.
  const wasImporting = useRef(false);
  useEffect(() => {
    if (wasImporting.current && !importOpen) importButton.current?.focus();
    wasImporting.current = importOpen;
  }, [importOpen]);
  const wasClearing = useRef(false);
  useEffect(() => {
    if (wasClearing.current && !clearing) (clearButton.current ?? importButton.current)?.focus();
    wasClearing.current = clearing;
  }, [clearing]);

  const inWorkspace = state.mode === 'workspace';
  const canClear = state.hasWorkspace || state.readError !== '';

  const run = async (action: () => Promise<void>) => {
    setError('');
    setBusy(true);
    try {
      await action();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'The operation failed. Your data was kept.');
    } finally {
      setBusy(false);
    }
  };

  const closeImport = () => onImportOpenChange(false);
  const cancelClear = () => setClearing(false);

  return (
    <section className="workspace-bar" aria-label="Workspace">
      <div className="workspace-bar-inner">
        <div className="workspace-controls">
          <div className="field workspace-mode">
            <label className="field-label" htmlFor="workspace-data-source">
              Data source
            </label>
            <select
              id="workspace-data-source"
              ref={modeSelect}
              value={state.mode}
              disabled={busy}
              onChange={(e) => void run(() => chooseWorkspaceMode(e.target.value as WorkspaceMode))}
            >
              <option value="sample">Sample data</option>
              <option value="workspace">Your workspace</option>
            </select>
          </div>
          <button
            ref={importButton}
            type="button"
            className="btn btn-secondary"
            disabled={busy || importOpen}
            onClick={() => {
              setError('');
              setFlash('');
              setClearing(false);
              onImportOpenChange(true);
            }}
          >
            <Upload size={16} strokeWidth={1.75} aria-hidden="true" />
            Import dead letters
          </button>
          {canClear && (
            <button
              ref={clearButton}
              type="button"
              className="btn btn-secondary"
              disabled={busy || clearing}
              onClick={() => {
                onImportOpenChange(false);
                setClearing(true);
              }}
            >
              <Trash2 size={16} strokeWidth={1.75} aria-hidden="true" />
              Clear workspace
            </button>
          )}
        </div>

        <p className="workspace-note">
          Your data stays in this browser: files are read here, saved here and never sent anywhere. This page inspects dead-letter files and plans retry and lease settings; it does not connect to a database or a broker, and it replays nothing by itself.
          {!inWorkspace && ' You are looking at sample data. Choose Your workspace to inspect a file of your own.'}
        </p>
        <div role="status" className="workspace-status">
          {flash && <p className="workspace-note">{flash}</p>}
          {inWorkspace && state.hasWorkspace && state.unbackedSelection && (
            <p className="workspace-note">Your selection is saved in this browser only. Export the replay list to keep a copy.</p>
          )}
          {inWorkspace && state.hasWorkspace && state.unbackedPlanner && (
            <p className="workspace-note">Your planner settings are saved in this browser only. Export the policy to keep a copy.</p>
          )}
          {inWorkspace && state.hasWorkspace && state.persistence === 'granted' && (
            <p className="workspace-note">Your browser will keep this workspace when it runs low on space. Clearing site data still removes it.</p>
          )}
          {inWorkspace && state.hasWorkspace && state.persistence === 'denied' && (
            <p className="workspace-note">Your browser may clear this workspace when it runs low on space. Export your files to keep a copy.</p>
          )}
          {state.notice && (
            <p className="workspace-note">
              {state.notice}{' '}
              <button type="button" className="link-btn" onClick={dismiss}>
                Dismiss
              </button>
            </p>
          )}
        </div>
        {state.readError && (
          <p role="alert" className="text-bad workspace-note">
            {state.readError}
          </p>
        )}
        {state.saveError && (
          <p role="alert" className="text-bad workspace-note">
            {state.saveError}{' '}
            <button type="button" className="link-btn" onClick={dismiss}>
              Dismiss
            </button>
          </p>
        )}
        {error && !importOpen && (
          <p role="alert" className="text-bad workspace-note">
            {error}
          </p>
        )}

        {importOpen && (
          <ImportPanel
            savedEvents={state.records.length}
            savedSelected={state.selected.size}
            unreadable={state.readError !== ''}
            onClose={closeImport}
            onImported={(report) => {
              setFlash(`Imported ${formatCount(report.records.length, 'event')} from ${report.fileName} into your workspace.`);
              closeImport();
            }}
          />
        )}
        {clearing && (
          <div className="replay-confirm" role="group" aria-labelledby="clear-text">
            <p id="clear-text">
              {`Clear your workspace? This removes ${formatCount(state.records.length, 'saved event')}, ${state.selected.size} selected and the planner settings from this browser. It cannot be undone.${state.unbackedSelection || state.unbackedPlanner ? ' Some of your changes were not exported.' : ''}`}
            </p>
            <div className="replay-confirm-actions">
              <button
                ref={confirmClear}
                type="button"
                className="btn btn-primary"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    await removeWorkspace();
                    setClearing(false);
                    setFlash('Workspace cleared.');
                  })
                }
              >
                Clear workspace
              </button>
              <button type="button" className="btn btn-secondary" onClick={cancelClear} disabled={busy}>
                Cancel
              </button>
            </div>
          </div>
        )}
      </div>
    </section>
  );
};
