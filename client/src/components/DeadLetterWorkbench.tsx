import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ChevronDown, ChevronRight, Download, FileUp, Inbox } from 'lucide-react';
import {
  importSampleDeadLetters,
  markBackedUp,
  setSelection,
  setView,
  subscribeWorkspace,
  workspaceState,
} from '../local/deadLetterWorkspace.js';
import { sampleDeadLetters } from '../local/sampleDeadLetters.js';
import {
  filterRecords,
  groupRecords,
  searchText,
  toReplayCsv,
  toReplayEventsJson,
  type ErrorGroup,
  type GroupBy,
} from '../utils/deadLetters.js';
import { downloadText } from '../utils/download.js';
import { formatClock } from '../utils/format.js';
import { formatCount } from '../utils/pluralize.js';
import { IssueList } from './WorkspaceBar.js';

const GROUP_PAGE = 100;
const EVENT_PAGE = 50;
const EXAMPLE_LENGTH = 140;

const GROUP_OPTIONS: Array<{ value: GroupBy; label: string; detail: string }> = [
  { value: 'error', label: 'Error', detail: 'Similar messages together' },
  { value: 'type', label: 'Event type', detail: 'One group per type' },
  { value: 'aggregate', label: 'Aggregate', detail: 'One group per order or entity' },
];

const clip = (text: string) => (text.length > EXAMPLE_LENGTH ? `${text.slice(0, EXAMPLE_LENGTH - 3)}...` : text);

function attemptsText(group: ErrorGroup): string {
  return group.minAttempts === group.maxAttempts ? `${group.minAttempts}` : `${group.minAttempts} to ${group.maxAttempts}`;
}

function groupDetail(group: ErrorGroup, by: GroupBy): string {
  const parts = [formatCount(group.records.length, 'event')];
  if (by !== 'type') parts.push(group.types.join(', '));
  if (by !== 'error') parts.push(formatCount(group.errorKinds, 'kind of error', 'kinds of error'));
  parts.push(`attempts ${attemptsText(group)}`);
  return parts.join(', ');
}

interface GroupRowProps {
  group: ErrorGroup;
  by: GroupBy;
  selected: ReadonlySet<string>;
  expanded: boolean;
  eventLimit: number;
  onToggleGroup: (group: ErrorGroup) => void;
  onToggleEvent: (id: string) => void;
  onExpand: (key: string) => void;
  onMore: (key: string) => void;
}

const GroupRow: React.FC<GroupRowProps> = ({ group, by, selected, expanded, eventLimit, onToggleGroup, onToggleEvent, onExpand, onMore }) => {
  const box = useRef<HTMLInputElement>(null);
  const chosen = group.records.reduce((count, record) => count + (selected.has(record.id) ? 1 : 0), 0);
  const all = chosen === group.records.length;
  const some = chosen > 0 && !all;
  useEffect(() => {
    if (box.current) box.current.indeterminate = some;
  }, [some]);
  const listId = `events-${by}-${group.key.replace(/[^a-zA-Z0-9]/g, '_')}`;
  const shown = group.records.slice(0, eventLimit);
  const eventList = useRef<HTMLUListElement>(null);
  // Where the newly shown events start, so focus can go there when the button that asked for them disappears.
  const revealedFrom = useRef<number | null>(null);
  useEffect(() => {
    const from = revealedFrom.current;
    if (from === null) return;
    revealedFrom.current = null;
    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected) return;
    eventList.current?.querySelectorAll<HTMLElement>('input[type="checkbox"]')[from]?.focus();
  }, [eventLimit]);
  // Raw messages only add something when they differ from the label.
  const examples = group.examples.filter((example) => example !== group.key).map(clip);

  return (
    <li className="error-group">
      <label className={`check-option${all || some ? ' selected' : ''}`}>
        <input ref={box} type="checkbox" checked={all} onChange={() => onToggleGroup(group)} />
        <span className="error-group-text">
          <strong className="mono">{group.key}</strong>
          <small>{`${groupDetail(group, by)}${chosen > 0 ? `, ${chosen} selected` : ''}`}</small>
        </span>
        <span className="error-group-count mono">{group.records.length}</span>
      </label>
      {examples.length > 0 && (
        <p className="error-group-ids mono">
          {by === 'error' ? 'Seen as: ' : 'Errors: '}
          {examples.join(' | ')}
        </p>
      )}
      <button
        type="button"
        className="group-toggle"
        aria-expanded={expanded}
        aria-controls={expanded ? listId : undefined}
        onClick={() => onExpand(group.key)}
      >
        {expanded ? <ChevronDown size={16} strokeWidth={1.75} aria-hidden="true" /> : <ChevronRight size={16} strokeWidth={1.75} aria-hidden="true" />}
        {expanded ? 'Hide events' : `Show events (${group.records.length})`}
        <span className="sr-only">{` in ${group.key}`}</span>
      </button>
      {expanded && (
        <ul id={listId} className="event-rows" ref={eventList}>
          {shown.map((record) => (
            <li key={record.id} className="event-row">
              <label className="check-option event-option">
                <input type="checkbox" checked={selected.has(record.id)} onChange={() => onToggleEvent(record.id)} />
                <span className="error-group-text">
                  <strong className="mono">{record.id}</strong>
                  <small>
                    {[
                      record.type,
                      record.aggregateId ? `aggregate ${record.aggregateId}` : '',
                      `attempts ${record.retryCount}`,
                      record.createdAt ? `created ${record.createdAt}` : '',
                    ]
                      .filter(Boolean)
                      .join(', ')}
                  </small>
                  {by !== 'error' && <small className="mono">{clip(record.lastError || '(no error recorded)')}</small>}
                </span>
              </label>
              <details className="event-payload">
                <summary>{`Payload of ${record.id}`}</summary>
                <pre className="payload-pre mono" role="region" tabIndex={0} aria-label={`Payload for ${record.id}`}>
                  {record.payload === null ? 'null' : typeof record.payload === 'string' ? record.payload : JSON.stringify(record.payload, null, 2)}
                </pre>
              </details>
            </li>
          ))}
          {group.records.length > shown.length && (
            <li>
              <button
                type="button"
                className="btn btn-secondary lane-more"
                onClick={() => {
                  revealedFrom.current = shown.length;
                  onMore(group.key);
                }}
              >
                {`Show ${Math.min(EVENT_PAGE, group.records.length - shown.length)} more of ${group.records.length - shown.length}`}
              </button>
            </li>
          )}
        </ul>
      )}
    </li>
  );
};

interface WorkbenchProps {
  /** Opens the import panel in the workspace bar. */
  onImport: () => void;
}

export const DeadLetterWorkbench: React.FC<WorkbenchProps> = ({ onImport }) => {
  const state = useSyncExternalStore(subscribeWorkspace, workspaceState, workspaceState);
  const { records, selected, view, source } = state;
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [eventLimits, setEventLimits] = useState<Record<string, number>>({});
  const [groupLimit, setGroupLimit] = useState(GROUP_PAGE);
  const groupList = useRef<HTMLUListElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const groupsRevealedFrom = useRef<number | null>(null);
  useEffect(() => {
    const from = groupsRevealedFrom.current;
    if (from === null) return;
    groupsRevealedFrom.current = null;
    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected) return;
    groupList.current?.querySelectorAll<HTMLElement>('.group-toggle')[from]?.focus();
  }, [groupLimit]);
  const [selectedOnly, setSelectedOnly] = useState(false);
  const [flash, setFlash] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const hasAggregate = useMemo(() => records.some((record) => record.aggregateId !== undefined), [records]);
  const types = useMemo(() => [...new Set(records.map((record) => record.type))].sort(), [records]);
  const groupBy: GroupBy = view.groupBy === 'aggregate' && !hasAggregate ? 'error' : view.groupBy;

  const searching = view.search.trim() !== '';
  const texts = useMemo(
    () => (searching ? new Map(records.map((record) => [record, searchText(record)] as const)) : undefined),
    [records, searching],
  );
  const visible = useMemo(() => {
    const found = filterRecords(records, { search: view.search, type: view.type }, texts);
    return selectedOnly ? found.filter((record) => selected.has(record.id)) : found;
  }, [records, view.search, view.type, texts, selectedOnly, selected]);
  const groups = useMemo(() => groupRecords(visible, groupBy), [visible, groupBy]);
  const chosen = useMemo(() => records.filter((record) => selected.has(record.id)), [records, selected]);
  const hiddenSelected = chosen.length - visible.filter((record) => selected.has(record.id)).length;
  const filtering = searching || view.type !== '' || selectedOnly;

  const changeView = (patch: Partial<typeof view>) => {
    setGroupLimit(GROUP_PAGE);
    setView(patch);
  };

  const toggleGroup = (group: ErrorGroup) => {
    const next = new Set(selected);
    const all = group.records.every((record) => next.has(record.id));
    for (const record of group.records) {
      if (all) next.delete(record.id);
      else next.add(record.id);
    }
    setSelection(next);
  };

  const toggleEvent = (id: string) => {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSelection(next);
  };

  const selectShown = () => setSelection([...selected, ...visible.map((record) => record.id)]);

  const flip = (key: string) =>
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const exportList = async (format: 'json' | 'csv') => {
    const name = `dead-letter-replay.${format}`;
    downloadText(name, format === 'json' ? toReplayEventsJson(chosen) : toReplayCsv(chosen), format === 'json' ? 'application/json' : 'text/csv');
    setFlash(`Exported ${formatCount(chosen.length, 'event')} to ${name}. Nothing was sent anywhere.`);
    await markBackedUp('selection').catch(() => undefined);
  };

  const useSample = async () => {
    setBusy(true);
    setError('');
    try {
      await importSampleDeadLetters(sampleDeadLetters());
      setFlash('');
      // The empty-state buttons are gone now; focus goes to the section heading.
      requestAnimationFrame(() => heading.current?.focus());
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'The sample could not be saved.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-labelledby="workbench-heading" className="inspector">
      <h2 id="workbench-heading" className="section-heading" ref={heading} tabIndex={-1}>
        Dead letters
      </h2>
      <p className="section-description">
        Group the events from your file by error, event type or aggregate, choose the ones you have fixed, and export them as a replay list. The list is a file for you to feed to your own system; nothing is replayed or sent from here.
      </p>

      {state.readError && records.length === 0 && (
        <p className="empty-note">The saved dead letters cannot be shown. Use Clear workspace above, or import a file to replace them.</p>
      )}
      {!state.readError && records.length === 0 && (
        <div className="empty-block">
          <p className="empty-note">Your workspace has no dead letters yet. Import a CSV or JSON file, or start from the bundled sample to see how the tool works.</p>
          <div className="empty-actions">
            <button type="button" className="btn btn-primary" onClick={onImport}>
              <FileUp size={16} strokeWidth={1.75} aria-hidden="true" />
              Import a file
            </button>
            <button type="button" className="btn btn-secondary" onClick={() => void useSample()} disabled={busy}>
              <Inbox size={16} strokeWidth={1.75} aria-hidden="true" />
              Use the sample dead letters
            </button>
          </div>
          {error && (
            <p role="alert" className="text-bad">
              {error}
            </p>
          )}
        </div>
      )}

      {records.length > 0 && source && (
        <>
          <p className="inspector-format">
            {`${source.fileName}: ${formatCount(records.length, 'event')} saved from ${formatCount(source.totalRows, 'row')}, imported ${new Date(source.importedAt).toLocaleDateString('en-CA')} ${formatClock(source.importedAt)}.`}
          </p>
          {source.skipped > 0 && (
            <details className="skipped-details">
              <summary>{`${formatCount(source.skipped, 'row')} skipped on import`}</summary>
              <IssueList title={`Skipped rows in ${source.fileName}`} issues={source.issues} hidden={source.issuesHidden} />
            </details>
          )}

          <div className="workbench-controls">
            <fieldset className="radio-set radio-row">
              <legend className="field-label">Group by</legend>
              {GROUP_OPTIONS.map((option) => {
                const disabled = option.value === 'aggregate' && !hasAggregate;
                return (
                  <label key={option.value} className={`radio-option${groupBy === option.value ? ' selected' : ''}${disabled ? ' disabled' : ''}`}>
                    <input
                      type="radio"
                      name="group-by"
                      value={option.value}
                      checked={groupBy === option.value}
                      disabled={disabled}
                      onChange={() => changeView({ groupBy: option.value })}
                    />
                    <span>
                      <strong>{option.label}</strong>
                      <small>{disabled ? 'No aggregate ids in this file' : option.detail}</small>
                    </span>
                  </label>
                );
              })}
            </fieldset>
            <div className="workbench-filters">
              <div className="field">
                <label className="field-label" htmlFor="dead-letter-search">
                  Search
                </label>
                <input
                  id="dead-letter-search"
                  type="search"
                  placeholder="id, type, aggregate, error or payload"
                  value={view.search}
                  onChange={(e) => changeView({ search: e.target.value })}
                />
              </div>
              <div className="field">
                <label className="field-label" htmlFor="dead-letter-type">
                  Event type
                </label>
                <select id="dead-letter-type" value={view.type} onChange={(e) => changeView({ type: e.target.value })}>
                  <option value="">All types</option>
                  {types.map((type) => (
                    <option key={type} value={type}>
                      {type}
                    </option>
                  ))}
                </select>
              </div>
              <label className={`check-option filter-check${selectedOnly ? ' selected' : ''}`}>
                <input type="checkbox" checked={selectedOnly} onChange={(e) => setSelectedOnly(e.target.checked)} />
                <span className="error-group-text">
                  <strong>Selected only</strong>
                </span>
              </label>
            </div>
          </div>

          <output className="form-result">
            {`Showing ${visible.length} of ${records.length} events in ${formatCount(groups.length, 'group')}.`}
          </output>

          {groups.length === 0 ? (
            <p className="empty-note">{filtering ? 'No event matches the search and filters.' : 'There are no events to show.'}</p>
          ) : (
            <ul className="error-groups" ref={groupList} aria-label={`Groups by ${GROUP_OPTIONS.find((option) => option.value === groupBy)?.label.toLowerCase()}`}>
              {groups.slice(0, groupLimit).map((group) => (
                <GroupRow
                  key={`${groupBy}:${group.key}`}
                  group={group}
                  by={groupBy}
                  selected={selected}
                  expanded={expanded.has(`${groupBy}:${group.key}`)}
                  eventLimit={eventLimits[`${groupBy}:${group.key}`] ?? EVENT_PAGE}
                  onToggleGroup={toggleGroup}
                  onToggleEvent={toggleEvent}
                  onExpand={(key) => flip(`${groupBy}:${key}`)}
                  onMore={(key) => setEventLimits((limits) => ({ ...limits, [`${groupBy}:${key}`]: (limits[`${groupBy}:${key}`] ?? EVENT_PAGE) + EVENT_PAGE }))}
                />
              ))}
            </ul>
          )}
          {groups.length > groupLimit && (
            <button
              type="button"
              className="btn btn-secondary lane-more"
              onClick={() => {
                groupsRevealedFrom.current = groupLimit;
                setGroupLimit((limit) => limit + GROUP_PAGE);
              }}
            >
              {`Show ${Math.min(GROUP_PAGE, groups.length - groupLimit)} more groups`}
            </button>
          )}

          <div className="inspector-actions">
            <span className="inspector-selection mono">{`${chosen.length} of ${records.length} selected`}</span>
            <button type="button" className="btn btn-secondary" onClick={selectShown} disabled={visible.length === 0 || visible.every((record) => selected.has(record.id))}>
              Select all shown
            </button>
            <button type="button" className="btn btn-secondary" onClick={() => setSelection([])} disabled={chosen.length === 0}>
              Clear selection
            </button>
            <button type="button" className="btn btn-primary" onClick={() => void exportList('json')} disabled={chosen.length === 0}>
              <Download size={16} strokeWidth={1.75} aria-hidden="true" />
              Export replay list (JSON)
            </button>
            <button type="button" className="btn btn-secondary" onClick={() => void exportList('csv')} disabled={chosen.length === 0}>
              Export replay list (CSV)
            </button>
          </div>
          {hiddenSelected > 0 && (
            <p className="inspector-format">{`${formatCount(hiddenSelected, 'selected event')} not shown with the current search and filters. Exports include every selected event.`}</p>
          )}
          <output className="form-result">
            {flash}
          </output>
        </>
      )}
    </section>
  );
};
