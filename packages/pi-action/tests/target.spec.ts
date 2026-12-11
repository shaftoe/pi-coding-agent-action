/**
 * Tests for explicit run-target resolution (pr_number / issue_number inputs).
 *
 * Covers the precedence chain and payload shaping that `run()` delegates to
 * `resolveRunTarget()`: pr_number wins over issue_number, explicit targets
 * win over the triggering event, and the payload carries the right stub for
 * downstream context tools (isPR / getContextType).
 */

import { describe, expect, test } from 'vitest';

import { resolveRunTarget } from '../src/target';

describe('resolveRunTarget', () => {
  describe('issue number precedence', () => {
    test('uses prNumber over issueNumber and the event number', () => {
      const { issueNumber } = resolveRunTarget({}, 7, { prNumber: 100, issueNumber: 200 });
      expect(issueNumber).toBe(100);
    });

    test('uses issueNumber when no prNumber is set', () => {
      const { issueNumber } = resolveRunTarget({}, 7, { issueNumber: 200 });
      expect(issueNumber).toBe(200);
    });

    test('falls back to the event issue number when no target inputs are set', () => {
      const { issueNumber } = resolveRunTarget({}, 7, {});
      expect(issueNumber).toBe(7);
    });

    test('keeps a zero event issue number when no target inputs are set', () => {
      // `github.context.issue.number` reports 0 when the event carries none.
      const { issueNumber } = resolveRunTarget({}, 0, {});
      expect(issueNumber).toBe(0);
    });
  });

  describe('payload shaping for pr_number', () => {
    test('injects a pull_request stub so isPR() identifies the target', () => {
      const { payload } = resolveRunTarget({}, 7, { prNumber: 100 });
      expect(payload.pull_request).toEqual({ number: 100 });
    });

    test('keeps an existing event pull_request payload', () => {
      const eventPr = { number: 100, title: 'Fix bug' };
      const { payload } = resolveRunTarget({ pull_request: eventPr }, 7, { prNumber: 100 });
      expect(payload.pull_request).toBe(eventPr);
    });
  });

  describe('payload shaping for issue_number', () => {
    test('injects an issue stub so context tools identify the target issue', () => {
      const { payload } = resolveRunTarget({}, 7, { issueNumber: 200 });
      expect(payload.issue).toEqual({ number: 200 });
    });

    test('keeps an existing event issue payload', () => {
      const eventIssue = { number: 200, title: 'Test Issue' };
      const { payload } = resolveRunTarget({ issue: eventIssue }, 7, { issueNumber: 200 });
      expect(payload.issue).toBe(eventIssue);
    });

    test('clears an event pull_request marker so the run is not treated as a PR', () => {
      const { payload } = resolveRunTarget({ pull_request: { number: 55 } }, 7, {
        issueNumber: 200,
      });
      expect(payload.pull_request).toBeUndefined();
      expect(payload.issue).toEqual({ number: 200 });
    });

    test('does not touch the payload when issue target is ignored (pr_number set)', () => {
      const eventPayload = { pull_request: { number: 55 }, issue: { number: 55 } };
      const { payload } = resolveRunTarget(eventPayload, 7, {
        prNumber: 100,
        issueNumber: 200,
      });
      // pr_number takes precedence: the event PR marker is left alone.
      expect(payload.pull_request).toEqual({ number: 55 });
      expect(payload.issue).toEqual({ number: 55 });
    });
  });

  describe('payload without explicit targets', () => {
    test('returns the event payload unchanged', () => {
      const eventPayload = { action: 'created', issue: { number: 7 } };
      const { payload } = resolveRunTarget(eventPayload, 7, {});
      expect(payload).toEqual(eventPayload);
    });

    test('does not mutate the event payload object', () => {
      const eventPayload: Record<string, unknown> = {};
      const { payload } = resolveRunTarget(eventPayload, 7, { issueNumber: 200 });
      expect(payload).not.toBe(eventPayload);
      expect(eventPayload.issue).toBeUndefined();
    });
  });
});
