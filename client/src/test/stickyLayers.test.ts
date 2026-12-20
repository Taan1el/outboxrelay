// @vitest-environment node
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const css = ['../App.css', '../styles/tokens.css']
  .map((file) => readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf8'))
  .join('\n');

describe('focused controls are never hidden behind a bar', () => {
  // The demo bar, the update notice and the header all scroll with the page, so nothing covers a focused control.
  // If a bar is ever made sticky or fixed, scroll-padding must be set to its height in the same change.
  it('has no sticky or fixed layer, or sets scroll-padding when it has one', () => {
    const pinned = /position:\s*(sticky|fixed)/.test(css);
    if (pinned) expect(css).toMatch(/scroll-padding-(top|bottom)\s*:/);
    else expect(pinned).toBe(false);
  });

  it('does not use a toast or other floating notice', () => {
    expect(css).not.toMatch(/toast|snackbar/i);
  });
});
