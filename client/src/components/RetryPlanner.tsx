import React, { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { Download, RotateCcw, TriangleAlert } from 'lucide-react';
import { markBackedUp, setPlanner, subscribeWorkspace, workspaceState } from '../local/deadLetterWorkspace.js';
import {
  DEFAULT_PLANNER_SETTINGS,
  JITTER_MODES,
  PLANNER_LIMITS,
  planRetries,
  plannerPolicyJson,
  validatePlannerSettings,
  type JitterMode,
  type PlannerSettings,
} from '../../../shared/retry-planner.js';
import { RETRY_POLICY_LIMITS } from '../../../shared/outbox-logic.js';
import { downloadText } from '../utils/download.js';
import { formatShare, formatWait } from './FaultSimulator.js';

type NumberField = Exclude<keyof PlannerSettings, 'jitter'>;
type Draft = Record<NumberField, string> & { jitter: JitterMode };

interface FieldSpec {
  key: NumberField;
  id: string;
  label: string;
  step: number;
  min: number;
  max: number;
}

const FIELDS: FieldSpec[] = [
  { key: 'maxAttempts', id: 'plan-attempts', label: 'Attempt limit', step: 1, ...RETRY_POLICY_LIMITS.maxAttempts },
  { key: 'backoffBaseMs', id: 'plan-base', label: 'First retry delay (ms)', step: 1, ...RETRY_POLICY_LIMITS.backoffBaseMs },
  { key: 'backoffMultiplier', id: 'plan-multiplier', label: 'Multiplier', step: 0.1, ...PLANNER_LIMITS.backoffMultiplier },
  { key: 'backoffMaxMs', id: 'plan-cap', label: 'Longest delay (ms)', step: 1, ...RETRY_POLICY_LIMITS.backoffMaxMs },
  { key: 'leaseSeconds', id: 'plan-lease', label: 'Lease (seconds)', step: 1, ...PLANNER_LIMITS.leaseSeconds },
  { key: 'brokerLatencyMs', id: 'plan-latency', label: 'Broker latency per delivery (ms)', step: 1, ...PLANNER_LIMITS.brokerLatencyMs },
  { key: 'failureRatePercent', id: 'plan-failure', label: 'Failure rate (%)', step: 0.1, ...PLANNER_LIMITS.failureRatePercent },
  { key: 'batchSize', id: 'plan-batch', label: 'Batch size (events per cycle)', step: 1, ...PLANNER_LIMITS.batchSize },
];

const JITTER_LABEL: Record<JitterMode, string> = {
  none: 'None: wait the whole delay',
  full: 'Full: wait 0 to the delay',
  equal: 'Equal: half the delay plus 0 to half',
};

const toDraft = (settings: PlannerSettings): Draft => {
  const draft = { jitter: settings.jitter } as Draft;
  for (const field of FIELDS) draft[field.key] = String(settings[field.key]);
  return draft;
};

/** Field names in a validation message are replaced by the labels on the form. */
function labelled(message: string): string {
  let text = message;
  for (const field of FIELDS) text = text.split(field.key).join(field.label.replace(/ \(.*\)$/, '').toLowerCase());
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
}

export type DraftResult = { ok: true; settings: PlannerSettings } | { ok: false; message: string };

export function readDraft(draft: Draft): DraftResult {
  const numbers: Record<string, number> = {};
  for (const field of FIELDS) {
    const text = draft[field.key].trim();
    numbers[field.key] = text === '' ? Number.NaN : Number(text);
  }
  try {
    return { ok: true, settings: validatePlannerSettings({ ...numbers, jitter: draft.jitter }) };
  } catch (error) {
    return { ok: false, message: labelled(error instanceof Error ? error.message : 'The settings are not valid') };
  }
}

/** Milliseconds as ms below one second and as seconds, minutes or hours above. */
export function formatMs(ms: number): string {
  if (ms === 0) return '0 s';
  if (ms < 1000) return `${Number(ms.toFixed(1))} ms`;
  return formatWait(ms);
}

const range = (low: number, high: number) => (low === high ? '' : `${formatMs(low)} to ${formatMs(high)}`);

export const RetryPlanner: React.FC = () => {
  const state = useSyncExternalStore(subscribeWorkspace, workspaceState, workspaceState);
  const { planner } = state;
  const [draft, setDraft] = useState<Draft>(() => toDraft(planner));
  const [flash, setFlash] = useState('');

  // Follow the saved settings when they change somewhere else: another tab, a clear or a reset.
  useEffect(() => {
    setDraft((current) => {
      const read = readDraft(current);
      return read.ok && JSON.stringify(Object.entries(read.settings).sort()) === JSON.stringify(Object.entries(planner).sort()) ? current : toDraft(planner);
    });
  }, [planner]);

  const result = useMemo(() => readDraft(draft), [draft]);
  const plan = useMemo(() => (result.ok ? planRetries(result.settings) : null), [result]);

  const change = (patch: Partial<Draft>) => {
    const next = { ...draft, ...patch };
    setDraft(next);
    setFlash('');
    const read = readDraft(next);
    if (read.ok) setPlanner(read.settings);
  };

  const reset = () => {
    setDraft(toDraft(DEFAULT_PLANNER_SETTINGS));
    setFlash('');
    setPlanner({ ...DEFAULT_PLANNER_SETTINGS });
  };

  const exportPolicy = async () => {
    if (!result.ok) return;
    downloadText('retry-plan.json', plannerPolicyJson(result.settings), 'application/json');
    setFlash('Exported the policy to retry-plan.json. Nothing was sent anywhere.');
    await markBackedUp('planner').catch(() => undefined);
  };

  const settings = result.ok ? result.settings : null;
  return (
    <section aria-labelledby="planner-heading" className="inspector planner">
      <h2 id="planner-heading" className="section-heading">
        Retry and lease planner
      </h2>
      <p className="section-description">
        Work out what a retry policy and a lease do before you change a relay. This is arithmetic on the numbers you enter: it does not sit in front of live traffic and never contacts a broker.
      </p>

      <form className="fault-form" aria-labelledby="planner-heading" onSubmit={(e) => e.preventDefault()}>
        <div className="policy-fields planner-fields">
          {FIELDS.map((field) => (
            <div key={field.key} className="field">
              <label className="field-label" htmlFor={field.id}>
                {field.label}
              </label>
              <input
                id={field.id}
                type="number"
                inputMode="decimal"
                required
                min={field.min}
                max={field.max}
                step={field.step}
                value={draft[field.key]}
                onChange={(e) => change({ [field.key]: e.target.value })}
              />
            </div>
          ))}
          <div className="field">
            <label className="field-label" htmlFor="plan-jitter">
              Jitter
            </label>
            <select id="plan-jitter" value={draft.jitter} onChange={(e) => change({ jitter: e.target.value as JitterMode })}>
              {JITTER_MODES.map((mode) => (
                <option key={mode} value={mode}>
                  {JITTER_LABEL[mode]}
                </option>
              ))}
            </select>
          </div>
        </div>
        {!result.ok && (
          <p role="alert" className="alert planner-problem">
            {result.message}
          </p>
        )}
        <div className="policy-actions">
          <button type="button" className="btn btn-primary" onClick={() => void exportPolicy()} disabled={!result.ok}>
            <Download size={16} strokeWidth={1.75} aria-hidden="true" />
            Export policy (JSON)
          </button>
          <button type="button" className="btn btn-secondary" onClick={reset}>
            <RotateCcw size={16} strokeWidth={1.75} aria-hidden="true" />
            Reset to defaults
          </button>
        </div>
        <output className="form-result">{flash}</output>
      </form>

      {plan && settings ? (
        <div className="planner-results">
          <h3 className="panel-heading">Retry schedule</h3>
          {plan.schedule.length === 0 ? (
            <p className="empty-note">No retries: the first failed attempt moves the event to the dead-letter queue.</p>
          ) : (
            <div className="table-wrapper" role="region" aria-label="Retry schedule" tabIndex={0}>
              <table className="data-table">
                <caption className="sr-only">Wait before each retry</caption>
                <thead>
                  <tr>
                    <th scope="col">Retry</th>
                    <th scope="col">Shortest wait</th>
                    <th scope="col">Typical wait</th>
                    <th scope="col">Longest wait</th>
                  </tr>
                </thead>
                <tbody>
                  {plan.schedule.map((step) => (
                    <tr key={step.retry}>
                      <th scope="row">{`Retry ${step.retry} (attempt ${step.retry + 1})`}</th>
                      <td className="mono">{formatMs(step.minMs)}</td>
                      <td className="mono">{formatMs(step.typicalMs)}</td>
                      <td className="mono">{formatMs(step.maxMs)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <h3 className="panel-heading">What happens to events</h3>
          <dl className="result-list preview-list">
            <div>
              <dt>Time to dead-letter</dt>
              <dd>{formatMs(plan.timeToDeadLetter.typicalMs)}</dd>
              {range(plan.timeToDeadLetter.minMs, plan.timeToDeadLetter.maxMs) && <dd className="result-range">{`from ${range(plan.timeToDeadLetter.minMs, plan.timeToDeadLetter.maxMs)}`}</dd>}
            </div>
            <div>
              <dt>Waiting between attempts</dt>
              <dd>{formatMs(plan.waits.typicalMs)}</dd>
              {range(plan.waits.minMs, plan.waits.maxMs) && <dd className="result-range">{`from ${range(plan.waits.minMs, plan.waits.maxMs)}`}</dd>}
            </div>
            <div>
              <dt>{`Dead-lettered at ${settings.failureRatePercent}% failures`}</dt>
              <dd>{formatShare(plan.deadLetterShare)}</dd>
            </div>
            <div>
              <dt>Attempts per event</dt>
              <dd>{String(Number(plan.averageAttempts.toFixed(2)))}</dd>
            </div>
          </dl>
          <p className="section-description">
            Time to dead-letter runs from the start of the first attempt to the end of the last: the waits plus every delivery. Failures are counted as independent; an outage fails them together, so every event that meets one for longer than the waiting time is dead-lettered. Each retry also waits for the next relay cycle after its delay.
          </p>
          {plan.notes.map((note) => (
            <p key={note} className="field-help">
              {note}
            </p>
          ))}

          <h3 className="panel-heading">Lease</h3>
          <dl className="result-list preview-list">
            <div>
              <dt>Lease</dt>
              <dd>{formatMs(plan.lease.leaseMs)}</dd>
            </div>
            <div>
              <dt>Longest single attempt</dt>
              <dd>{formatMs(plan.lease.longestAttemptMs)}</dd>
            </div>
            <div>
              <dt>Margin</dt>
              <dd>{formatMs(plan.lease.marginMs)}</dd>
            </div>
            <div>
              <dt>Shortest lease that clears both checks</dt>
              <dd>{formatMs(plan.lease.recommendedLeaseSeconds * 1000)}</dd>
            </div>
          </dl>
          <div role="status" className="lease-status">
            {plan.lease.warnings.length === 0 ? (
              <p className="field-help">The lease is long enough for one delivery with its margin and for a whole batch delivered one after another.</p>
            ) : (
              plan.lease.warnings.map((warning) => (
                <p key={warning.kind} className="lease-warning">
                  <TriangleAlert size={16} strokeWidth={1.75} aria-hidden="true" />
                  <span>
                    <strong>Lease warning. </strong>
                    {warning.message}
                  </span>
                </p>
              ))
            )}
          </div>
        </div>
      ) : (
        <p className="empty-note">Fix the setting above to see the plan.</p>
      )}
    </section>
  );
};
