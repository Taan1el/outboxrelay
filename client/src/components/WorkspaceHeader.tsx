import React, { useMemo } from 'react';
import type { WorkspaceState } from '../local/deadLetterWorkspace.js';
import { groupByError } from '../utils/deadLetters.js';
import { formatCount } from '../utils/pluralize.js';

interface WorkspaceHeaderProps {
  state: WorkspaceState;
}

/** The masthead for Your workspace: the same wordmark and ledger as the demo, counted from the saved dead letters. */
export const WorkspaceHeader: React.FC<WorkspaceHeaderProps> = ({ state }) => {
  const { records, selected, source } = state;
  const groups = useMemo(() => groupByError(records), [records]);
  const types = useMemo(() => new Set(records.map((record) => record.type)).size, [records]);
  return (
    <header className="app-header">
      <div className="masthead">
        <h1 className="brand-name">OutboxRelay</h1>
        <p className="brand-subtitle">
          Reads a file of dead-lettered events, groups them by what went wrong, and plans the retry and lease settings that would have handled them. Everything stays in this browser.
        </p>
      </div>
      <dl className="tally">
        <div className="tally-row">
          <dt>Dead letters</dt>
          <dd className="tally-value">{records.length}</dd>
          <dd className="tally-note">{source ? `from ${source.fileName}` : 'none imported yet'}</dd>
        </div>
        <div className="tally-row">
          <dt>Error groups</dt>
          <dd className="tally-value">{groups.length}</dd>
          <dd className="tally-note">{formatCount(types, 'event type')}</dd>
        </div>
        <div className="tally-row">
          <dt>Selected</dt>
          <dd className="tally-value">{selected.size}</dd>
          <dd className="tally-note">for the replay list</dd>
        </div>
      </dl>
    </header>
  );
};
