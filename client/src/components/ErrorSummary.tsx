import React, { useEffect, useRef } from 'react';

/** One thing that went wrong in a form. `field` is the id of the input to fix; leave it out when no single input is to blame. */
export interface FormProblem {
  field?: string;
  message: string;
}

interface ErrorSummaryProps {
  problems: FormProblem[];
  /** Id for the heading, so the summary has an accessible name. */
  titleId: string;
}

/**
 * Lists what stopped a form from being saved. It takes focus when problems appear, so the
 * reader hears them first, and each one that names a field links to that field.
 */
export const ErrorSummary: React.FC<ErrorSummaryProps> = ({ problems, titleId }) => {
  const box = useRef<HTMLDivElement>(null);

  // A new list of problems, even with the same text, is a new failed attempt and takes focus again.
  useEffect(() => {
    if (problems.length > 0) box.current?.focus();
  }, [problems]);

  if (problems.length === 0) return null;
  return (
    <div ref={box} tabIndex={-1} className="problem-box error-summary" role="group" aria-labelledby={titleId}>
      <h4 id={titleId} className="field-label">
        There is a problem
      </h4>
      <ul className="error-summary-list">
        {problems.map((problem) => (
          <li key={`${problem.field ?? ''}:${problem.message}`}>
            {problem.field ? (
              <a
                href={`#${problem.field}`}
                onClick={(event) => {
                  event.preventDefault();
                  document.getElementById(problem.field as string)?.focus();
                }}
              >
                {problem.message}
              </a>
            ) : (
              <span className="text-bad">{problem.message}</span>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
};

/** The same text again beside the field, hidden prefix first so a screen reader says it is an error. */
export const FieldError: React.FC<{ id: string; message: string | undefined }> = ({ id, message }) =>
  message ? (
    <p id={id} className="field-error">
      <span className="sr-only">Error: </span>
      {message}
    </p>
  ) : null;
