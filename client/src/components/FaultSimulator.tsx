import React, { useEffect, useState } from 'react';
import type { BrokerFaultConfig, OutboxEvent, PollCycleResult, RetryPolicy } from '../../../shared/types.js';
import {
  PARTIAL_FAILURE_PERCENT,
  RETRY_POLICY_LIMITS,
  applyRetryPolicy,
  retryOutcome,
  retrySchedule,
  validateRetryPolicy,
} from '../../../shared/outbox-logic.js';
import { resetRetryPolicy, updateBrokerFault, updateRetryPolicy } from '../services/index.js';
import { formatClock } from '../utils/format.js';
import { ErrorSummary, FieldError, type FormProblem } from './ErrorSummary.js';

type Mode = BrokerFaultConfig['mode'];

interface FaultSimulatorProps {
  currentMode: Mode;
  /** Share of deliveries the broker fails now; read as the starting value while in partial-failure mode. */
  currentFailureRate: number;
  lastCycle: PollCycleResult | null;
  retrying: OutboxEvent[];
  retryPolicy: RetryPolicy;
  onConfigChanged: () => void;
}

const POLICY_FIELDS: Array<{ key: keyof RetryPolicy; id: string; label: string }> = [
  { key: 'maxAttempts', id: 'policy-attempts', label: 'Attempt limit' },
  { key: 'backoffBaseMs', id: 'policy-base', label: 'First retry delay (ms)' },
  { key: 'backoffMaxMs', id: 'policy-max', label: 'Longest delay (ms)' },
];

function formatSeconds(ms: number): string {
  return `${Number((ms / 1000).toFixed(1))} s`;
}

/** One sentence describing what happens after each failure under the policy. */
export function describeRetryPolicy(policy: RetryPolicy): string {
  if (policy.maxAttempts === 1) {
    return 'A failed delivery is not retried: the first failure moves the event to the dead-letter queue.';
  }
  const schedule = retrySchedule(policy).map(formatSeconds).join(', ');
  return `A failed delivery is retried after ${schedule} (starting at ${formatSeconds(policy.backoffBaseMs)}, doubling each time, at most ${formatSeconds(policy.backoffMaxMs)}). Failure number ${policy.maxAttempts} moves the event to the dead-letter queue.`;
}

type PolicyDraft = Record<keyof RetryPolicy, string>;

/** The policy the form would save, or null while a field is empty, out of range or the cap is below the first delay. */
export function draftPolicy(draft: PolicyDraft, saved: RetryPolicy): RetryPolicy | null {
  try {
    const patch = validateRetryPolicy({
      maxAttempts: Number(draft.maxAttempts),
      backoffBaseMs: Number(draft.backoffBaseMs),
      backoffMaxMs: Number(draft.backoffMaxMs),
    });
    return applyRetryPolicy(saved, patch);
  } catch {
    return null;
  }
}

/** A wait in seconds below two minutes, in minutes below two hours, in hours above. */
export function formatWait(ms: number): string {
  const seconds = ms / 1000;
  if (seconds < 120) return `${Number(seconds.toFixed(1))} s`;
  if (seconds < 7200) return `${Number((seconds / 60).toFixed(1))} min`;
  return `${Number((seconds / 3600).toFixed(1))} h`;
}

/** A share of events as a percentage with one decimal; a tiny nonzero share is not shown as 0%. */
export function formatShare(share: number): string {
  if (share > 0 && share < 0.0005) return '< 0.1%';
  return `${Number((share * 100).toFixed(1))}%`;
}

/** A failure rate typed into the form: a whole number from 0 to 100, or null when it is empty or out of range. */
export function parseFailureRate(text: string): number | null {
  if (!/^\d{1,3}$/.test(text.trim())) return null;
  const rate = Number(text);
  return rate <= 100 ? rate : null;
}

/** What is wrong with each retry-policy field, in words that say how to fix it. Empty when every field can be sent. */
export function policyProblems(draft: PolicyDraft): Array<FormProblem & { field: string }> {
  const problems: Array<FormProblem & { field: string }> = [];
  for (const { key, id, label } of POLICY_FIELDS) {
    const { min, max } = RETRY_POLICY_LIMITS[key];
    const text = draft[key].trim();
    if (text === '') {
      problems.push({ field: id, message: `${label} is empty. Enter a whole number from ${min} to ${max}.` });
    } else if (!/^\d+$/.test(text) || Number(text) < min || Number(text) > max) {
      problems.push({ field: id, message: `${label} must be a whole number from ${min} to ${max}. Change it and apply again.` });
    }
  }
  return problems;
}

const BROKER_RATE_PROBLEM = 'Failure rate must be a whole number from 0 to 100. Enter a value such as 50.';

const toDraft = (policy: RetryPolicy): PolicyDraft => ({
  maxAttempts: String(policy.maxAttempts),
  backoffBaseMs: String(policy.backoffBaseMs),
  backoffMaxMs: String(policy.backoffMaxMs),
});

const MODES: Array<{ value: Mode; label: string; detail: string }> = [
  { value: 'HEALTHY', label: 'Healthy', detail: 'Every delivery succeeds.' },
  { value: 'PARTIAL_FAILURES', label: 'Partial failures', detail: 'A share of the deliveries time out.' },
  { value: 'FULL_OUTAGE', label: 'Full outage', detail: 'Every delivery is refused.' },
];

export const FaultSimulator: React.FC<FaultSimulatorProps> = ({ currentMode, currentFailureRate, lastCycle, retrying, retryPolicy, onConfigChanged }) => {
  const [selectedMode, setSelectedMode] = useState<Mode>(currentMode);
  const [rateDraft, setRateDraft] = useState(() => String(currentMode === 'PARTIAL_FAILURES' ? currentFailureRate : PARTIAL_FAILURE_PERCENT));
  const [latencyMs, setLatencyMs] = useState(30);
  const [isUpdating, setIsUpdating] = useState(false);
  const [message, setMessage] = useState<{ text: string; failed: boolean } | null>(null);
  const [brokerProblems, setBrokerProblems] = useState<FormProblem[]>([]);

  const [policyDraft, setPolicyDraft] = useState<PolicyDraft>(() => toDraft(retryPolicy));
  const [isSavingPolicy, setIsSavingPolicy] = useState(false);
  const [policyMessage, setPolicyMessage] = useState<{ text: string; failed: boolean } | null>(null);
  const [policyFormProblems, setPolicyFormProblems] = useState<FormProblem[]>([]);
  const { maxAttempts, backoffBaseMs, backoffMaxMs } = retryPolicy;
  const fieldProblem = (id: string) => policyFormProblems.find((problem) => problem.field === id)?.message;
  const rateProblem = brokerProblems.find((problem) => problem.field === 'broker-failure-rate')?.message;
  const previewPolicy = draftPolicy(policyDraft, retryPolicy);
  const parsedRate = parseFailureRate(rateDraft);
  const showRate = selectedMode === 'PARTIAL_FAILURES';
  // The rate field is only on screen for partial failures; otherwise the preview uses the last rate that parsed, or the default.
  const rateInvalid = showRate && parsedRate === null;
  const previewRate = parsedRate ?? PARTIAL_FAILURE_PERCENT;
  const preview = previewPolicy && !rateInvalid ? retryOutcome(previewPolicy, previewRate) : null;

  useEffect(() => {
    setSelectedMode(currentMode);
  }, [currentMode]);

  // While the broker fails some deliveries, show the rate it is really using (after an apply, a demo reset or another client).
  useEffect(() => {
    if (currentMode === 'PARTIAL_FAILURES') setRateDraft(String(currentFailureRate));
  }, [currentMode, currentFailureRate]);

  // Follow the saved policy when it changes (after an apply, a demo reset or another client).
  useEffect(() => {
    setPolicyDraft(toDraft({ maxAttempts, backoffBaseMs, backoffMaxMs }));
  }, [maxAttempts, backoffBaseMs, backoffMaxMs]);

  const handlePolicyApply = async (e: React.FormEvent) => {
    e.preventDefault();
    setPolicyMessage(null);
    const found = policyProblems(policyDraft);
    setPolicyFormProblems(found);
    // The values stay in the fields; nothing is sent until each one can be.
    if (found.length > 0) return;
    setIsSavingPolicy(true);
    try {
      const saved = await updateRetryPolicy({
        maxAttempts: Number(policyDraft.maxAttempts),
        backoffBaseMs: Number(policyDraft.backoffBaseMs),
        backoffMaxMs: Number(policyDraft.backoffMaxMs),
      });
      const attempts = saved.maxAttempts === 1 ? '1 attempt' : `${saved.maxAttempts} attempts`;
      setPolicyMessage({ text: `Retry policy saved: ${attempts} before dead letter. It applies from each event's next failure.`, failed: false });
      onConfigChanged();
    } catch (err) {
      setPolicyFormProblems([{ message: err instanceof Error ? err.message : 'The retry policy could not be changed' }]);
    } finally {
      setIsSavingPolicy(false);
    }
  };

  const handlePolicyReset = async () => {
    setIsSavingPolicy(true);
    setPolicyMessage(null);
    setPolicyFormProblems([]);
    try {
      const restored = await resetRetryPolicy();
      const attempts = restored.maxAttempts === 1 ? '1 attempt' : `${restored.maxAttempts} attempts`;
      setPolicyMessage({ text: `Default retry policy restored: ${attempts} before dead letter.`, failed: false });
      onConfigChanged();
    } catch (err) {
      setPolicyFormProblems([{ message: err instanceof Error ? err.message : 'The retry policy could not be reset' }]);
    } finally {
      setIsSavingPolicy(false);
    }
  };

  const handleApply = async (e: React.FormEvent) => {
    e.preventDefault();
    setMessage(null);
    if (showRate && parsedRate === null) {
      setBrokerProblems([{ field: 'broker-failure-rate', message: BROKER_RATE_PROBLEM }]);
      return;
    }
    setBrokerProblems([]);
    setIsUpdating(true);
    try {
      await updateBrokerFault({ mode: selectedMode, simulatedLatencyMs: latencyMs, ...(showRate ? { failureRatePercent: parsedRate ?? undefined } : {}) });
      const label = MODES.find((m) => m.value === selectedMode)?.label.toLowerCase();
      setMessage({ text: showRate ? `Broker set to ${label}: ${parsedRate}% of deliveries fail.` : `Broker set to ${label}.`, failed: false });
      onConfigChanged();
    } catch (err) {
      setBrokerProblems([{ message: err instanceof Error ? err.message : 'The broker setting could not be changed' }]);
    } finally {
      setIsUpdating(false);
    }
  };

  return (
    <section aria-labelledby="faults-heading">
      <h2 id="faults-heading" className="section-heading">
        Fault simulator
      </h2>
      <div className="fault-layout">
        <form onSubmit={handleApply} className="fault-form" noValidate>
          <ErrorSummary problems={brokerProblems} titleId="broker-problems-title" />
          <fieldset className="radio-set">
            <legend className="field-label">Broker state</legend>
            {MODES.map((m) => (
              <label key={m.value} className={`radio-option${selectedMode === m.value ? ' selected' : ''}`}>
                <input
                  type="radio"
                  name="broker-mode"
                  value={m.value}
                  checked={selectedMode === m.value}
                  onChange={() => setSelectedMode(m.value)}
                  disabled={isUpdating}
                />
                <span>
                  <strong>{m.label}</strong>
                  <small>{m.detail}</small>
                </span>
              </label>
            ))}
          </fieldset>

          {showRate && (
            <div className="field">
              <label className="field-label" htmlFor="broker-failure-rate">
                Failure rate (% of deliveries)
              </label>
              <input
                id="broker-failure-rate"
                type="number"
                inputMode="numeric"
                required
                min={0}
                max={100}
                step={1}
                value={rateDraft}
                onChange={(e) => setRateDraft(e.target.value)}
                disabled={isUpdating}
                aria-invalid={rateProblem ? true : undefined}
                aria-describedby={rateProblem ? 'broker-failure-rate-error' : undefined}
              />
              <FieldError id="broker-failure-rate-error" message={rateProblem} />
            </div>
          )}

          <div className="field">
            <div className="field-row">
              <label className="field-label" htmlFor="broker-latency">
                Delivery latency
              </label>
              <span className="field-value">{`${latencyMs} ms`}</span>
            </div>
            <input
              id="broker-latency"
              type="range"
              min={0}
              max={200}
              step={10}
              value={latencyMs}
              onChange={(e) => setLatencyMs(Number(e.target.value))}
              disabled={isUpdating}
            />
          </div>

          <button type="submit" className="btn btn-primary" disabled={isUpdating}>
            {isUpdating ? 'Applying' : 'Apply broker settings'}
          </button>
          <output className="form-result">{message && <span>{message.text}</span>}</output>
        </form>

        <form onSubmit={handlePolicyApply} className="fault-form" aria-labelledby="retry-policy-heading" noValidate>
          <h3 id="retry-policy-heading" className="panel-heading">
            Retry policy
          </h3>
          <ErrorSummary problems={policyFormProblems} titleId="policy-problems-title" />
          <div className="policy-fields">
            {POLICY_FIELDS.map((field) => (
              <div key={field.key} className="field">
                <label className="field-label" htmlFor={field.id}>
                  {field.label}
                </label>
                <input
                  id={field.id}
                  type="number"
                  inputMode="numeric"
                  required
                  min={RETRY_POLICY_LIMITS[field.key].min}
                  max={RETRY_POLICY_LIMITS[field.key].max}
                  step={1}
                  value={policyDraft[field.key]}
                  onChange={(e) => setPolicyDraft((draft) => ({ ...draft, [field.key]: e.target.value }))}
                  disabled={isSavingPolicy}
                  aria-invalid={fieldProblem(field.id) ? true : undefined}
                  aria-describedby={fieldProblem(field.id) ? `${field.id}-error` : undefined}
                />
                <FieldError id={`${field.id}-error`} message={fieldProblem(field.id)} />
              </div>
            ))}
          </div>
          <div className="policy-preview">
            <h4 className="field-label">What this policy does</h4>
            {preview ? (
              <>
                <dl className="result-list preview-list">
                  <div>
                    <dt>Longest outage an event rides out</dt>
                    <dd>{formatWait(preview.retryWindowMs)}</dd>
                  </div>
                  <div>
                    <dt>{`Dead-lettered when ${previewRate}% of deliveries fail`}</dt>
                    <dd>{formatShare(preview.deadLetterShare)}</dd>
                  </div>
                  <div>
                    <dt>{`Attempts per event when ${previewRate}% fail`}</dt>
                    <dd>{String(Number(preview.averageAttempts.toFixed(2)))}</dd>
                  </div>
                </dl>
                <p className="section-description">
                  An event that first fails at the start of an outage is dead-lettered unless the broker is back within that time. Each retry runs on the first relay cycle after its delay, so real waits are a little longer. Failures are counted as independent.
                </p>
              </>
            ) : rateInvalid && previewPolicy ? (
              <p className="empty-note">Enter a failure rate from 0 to 100 to see what this policy does.</p>
            ) : (
              <p className="empty-note">
                Enter whole numbers within the limits, with the longest delay at least the first, to see what this policy does.
              </p>
            )}
          </div>
          <div className="policy-actions">
            <button type="submit" className="btn btn-secondary" disabled={isSavingPolicy}>
              {isSavingPolicy ? 'Saving' : 'Apply retry policy'}
            </button>
            <button type="button" className="btn btn-secondary" disabled={isSavingPolicy} onClick={handlePolicyReset}>
              Use default policy
            </button>
          </div>
          <output className="form-result">{policyMessage && <span>{policyMessage.text}</span>}</output>
        </form>

        <div className="fault-results">
          <h3 className="panel-heading">Last relay cycle</h3>
          {lastCycle ? (
            <dl className="result-list">
              <div>
                <dt>Leased</dt>
                <dd>{lastCycle.leasedCount}</dd>
              </div>
              <div>
                <dt>Published</dt>
                <dd>{lastCycle.dispatchedCount}</dd>
              </div>
              <div>
                <dt>Failed</dt>
                <dd>{lastCycle.failedCount}</dd>
              </div>
              <div>
                <dt>Dead-lettered</dt>
                <dd>{lastCycle.deadLetterCount}</dd>
              </div>
              <div>
                <dt>Duration</dt>
                <dd>{`${lastCycle.durationMs} ms`}</dd>
              </div>
            </dl>
          ) : (
            <p className="empty-note">No cycle run from this page yet. Use Run relay cycle.</p>
          )}

          <h3 className="panel-heading">Waiting for retry</h3>
          <p className="section-description">
            {describeRetryPolicy(retryPolicy)}
          </p>
          {retrying.length === 0 ? (
            <p className="empty-note">No events are waiting for a retry.</p>
          ) : (
            <ul className="dense-list">
              {retrying.map((evt) => (
                <li key={evt.id} className="dense-item">
                  <span className="mono item-title">{evt.id}</span>
                  <span className="item-meta mono">{`${evt.retryCount} of ${maxAttempts} attempts`}</span>
                  <span className="item-meta mono">{evt.availableAt ? `retry at ${formatClock(evt.availableAt)}` : 'due now'}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </section>
  );
};
