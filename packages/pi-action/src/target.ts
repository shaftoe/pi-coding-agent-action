/**
 * @file Explicit run-target resolution (`pr_number` / `issue_number` inputs).
 *
 * Pure, side-effect-free helpers so the target-selection logic can be unit
 * tested without booting the whole action runtime (`run()` auto-executes at
 * module load and pulls in the full SDK surface).
 */

import type { PiConfig } from '@alexanderfortin/pi-orchestrator';

/**
 * The resolved run target: the issue/PR number all downstream operations use,
 * plus the event payload adjusted for the explicit target (if any).
 */
export interface RunTarget {
  /** Issue/PR number the run is targeted at (falls back to the event number). */
  issueNumber: number;
  /** Event payload, adjusted so context tools identify the explicit target. */
  payload: Record<string, unknown>;
}

/**
 * Resolve the explicit run target from the action inputs.
 *
 * Explicit target inputs override the issue number from the triggering event.
 * `pr_number` takes precedence if both inputs are set.
 *
 * The returned payload injects a `pull_request` stub when `pr_number` is set
 * so that `isPR()` and `getContextType()` work without event-specific context.
 * For explicitly-targeted issues, an event PR marker is cleared and the issue
 * stub injected so prompt enrichment and context tools identify the issue.
 *
 * @param eventPayload - The raw event payload from the GitHub context.
 * @param eventIssueNumber - The issue number derived from the triggering event.
 * @param config - The action config (uses `prNumber` and `issueNumber`).
 * @returns The resolved target number and adjusted payload.
 */
export function resolveRunTarget(
  eventPayload: Record<string, unknown>,
  eventIssueNumber: number,
  config: Pick<PiConfig, 'prNumber' | 'issueNumber'>
): RunTarget {
  // Explicit target inputs override the issue number from the triggering event.
  // pr_number takes precedence if both inputs are set.
  const prNumber = config.prNumber;
  const issueNumber = prNumber ?? config.issueNumber ?? eventIssueNumber;

  // Build the payload, injecting a pull_request stub when pr_number is set
  // so that isPR() and getContextType() work without event-specific context.
  // For explicitly-targeted issues, clear an event PR marker and inject
  // the issue stub so prompt enrichment and context tools identify the issue.
  const payload = { ...eventPayload };
  if (prNumber) {
    payload.pull_request = payload.pull_request ?? { number: prNumber };
  } else if (config.issueNumber) {
    delete payload.pull_request;
    payload.issue = payload.issue ?? { number: config.issueNumber };
  }

  return { issueNumber, payload };
}
