/**
 * Tests for run.ts action wiring (explicit issue/PR targets).
 *
 * `run.ts` auto-executes `run()` at module load, so these tests import it
 * dynamically and let the top-level invocation run to completion. All side
 * effect boundaries are mocked (`@actions/core`, `@actions/github`, the Pi
 * SDK compat modules) and `ActionOrchestrator.execute()` is stubbed out; the
 * captured orchestrator constructor args expose the resolved config and
 * platform context, which is what the target-resolution wiring feeds.
 *
 * `vi.resetModules()` + a fresh dynamic import per test re-runs the module
 * (and thus `run()`) with that test's input/context overrides.
 */

import { describe, expect, test, beforeAll, afterAll, vi } from 'vitest';
import { coreMock } from '../../pi-orchestrator/tests/helpers/core-mock';

// ---------------------------------------------------------------------------
// Mocks (hoisted so factories can reference them)
// ---------------------------------------------------------------------------

const { setBedrockProviderModule, bedrockProviderModule } = vi.hoisted(() => ({
  setBedrockProviderModule: vi.fn(),
  bedrockProviderModule: { __bedrockProviderModule: true },
}));

const githubMock = vi.hoisted(() => ({
  context: {
    repo: { owner: 'test-owner', repo: 'test-repo' },
    issue: { number: 7 },
    eventName: 'workflow_dispatch',
    payload: {} as Record<string, unknown>,
    serverUrl: 'https://github.com',
    runId: 123456789,
    runNumber: 1,
  },
  getOctokit: vi.fn(() => ({ rest: {} })),
}));

const orchestratorMock = vi.hoisted(() => {
  const instances: unknown[][] = [];
  class ActionOrchestrator {
    constructor(...args: unknown[]) {
      instances.push(args);
    }
    async execute(): Promise<void> {
      /* stubbed: the flow under test is run()'s wiring, not the orchestrator */
    }
  }
  return { instances, ActionOrchestrator };
});

vi.mock('@earendil-works/pi-ai/compat', () => ({ setBedrockProviderModule }));
vi.mock('@earendil-works/pi-ai/bedrock-provider', () => ({ bedrockProviderModule }));
vi.mock('@actions/github', () => githubMock);
vi.mock('@actions/core', () => coreMock);

// Replace only ActionOrchestrator — everything else (createGitHubPlatformProvider,
// parsePlatformType, config gathering, adapters) stays real so the wiring under
// test is exercised end-to-end.
vi.mock('@alexanderfortin/pi-orchestrator', async importOriginal => {
  const actual = await importOriginal<typeof import('@alexanderfortin/pi-orchestrator')>();
  return { ...actual, ActionOrchestrator: orchestratorMock.ActionOrchestrator };
});

// Silence run()'s safety-net console.error in case a run rejects.
const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface CapturedContext {
  issue: { number: number };
  payload: Record<string, unknown>;
}

interface CapturedRun {
  config: Record<string, unknown>;
  getContext: () => CapturedContext;
}

/**
 * Configure inputs/context and re-import `run.ts` so its top-level `run()`
 * executes with the given settings. Resolves once the orchestrator was built.
 */
async function runAction(options: {
  inputs?: Record<string, string>;
  eventIssueNumber?: number;
  eventPayload?: Record<string, unknown>;
}): Promise<CapturedRun> {
  const inputs: Record<string, string> = {
    provider: 'anthropic',
    model: 'claude-sonnet-4-6',
    token: 'test-token',
    ...options.inputs,
  };
  coreMock.getInput.mockImplementation((name: string) => inputs[name] ?? '');

  githubMock.context.issue.number = options.eventIssueNumber ?? 7;
  githubMock.context.payload = options.eventPayload ?? {};
  orchestratorMock.instances.length = 0;

  vi.resetModules();
  await import('../src/run');

  await vi.waitFor(() => {
    expect(orchestratorMock.instances.length).toBeGreaterThan(0);
  });

  const args = orchestratorMock.instances[0];
  if (!args) {
    throw new Error('ActionOrchestrator was not constructed');
  }
  const provider = args[5] as { getContext: () => CapturedContext };
  return {
    config: args[0] as Record<string, unknown>,
    getContext: () => provider.getContext(),
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('run() explicit target wiring', () => {
  let savedPkgDir: string | undefined;

  beforeAll(() => {
    savedPkgDir = process.env.PI_PACKAGE_DIR;
  });

  afterAll(() => {
    consoleErrorSpy.mockRestore();
    if (savedPkgDir === undefined) {
      delete process.env.PI_PACKAGE_DIR;
    } else {
      process.env.PI_PACKAGE_DIR = savedPkgDir;
    }
  });

  test('registers the bedrock provider and package dir override', async () => {
    await runAction({});
    expect(setBedrockProviderModule).toHaveBeenCalledWith(bedrockProviderModule);
    expect(process.env.PI_PACKAGE_DIR).toContain('pi-sdk');
  });

  test('issue_number clears any event PR marker and keeps the event issue payload', async () => {
    const run = await runAction({
      inputs: { issue_number: '200' },
      eventIssueNumber: 7,
      eventPayload: { pull_request: { number: 55 }, issue: { number: 7, title: 'Event issue' } },
    });

    expect(run.config.issueNumber).toBe(200);
    const context = run.getContext();
    expect(context.issue.number).toBe(200);
    // The event issue payload is kept as-is; only the PR marker is cleared.
    expect(context.payload.issue).toEqual({ number: 7, title: 'Event issue' });
    expect(context.payload.pull_request).toBeUndefined();
  });

  test('issue_number injects an issue stub when the event payload has none', async () => {
    const run = await runAction({
      inputs: { issue_number: '200' },
      eventIssueNumber: 7,
      eventPayload: { action: 'workflow_dispatch' },
    });

    const context = run.getContext();
    expect(context.issue.number).toBe(200);
    expect(context.payload.issue).toEqual({ number: 200 });
    expect(context.payload.action).toBe('workflow_dispatch');
  });

  test('pr_number takes precedence over issue_number', async () => {
    const run = await runAction({
      inputs: { pr_number: '100', issue_number: '200' },
      eventIssueNumber: 7,
    });

    expect(run.config.prNumber).toBe(100);
    expect(run.config.issueNumber).toBe(200);
    const context = run.getContext();
    expect(context.issue.number).toBe(100);
    expect(context.payload.pull_request).toEqual({ number: 100 });
  });

  test('without target inputs the event issue number is used and payload is untouched', async () => {
    const eventPayload = { action: 'created', issue: { number: 7 } };
    const run = await runAction({ eventIssueNumber: 7, eventPayload });

    const context = run.getContext();
    expect(context.issue.number).toBe(7);
    expect(context.payload).toEqual(eventPayload);
    expect(context.payload.pull_request).toBeUndefined();
  });

  test('pr_number injects a pull_request stub for context tools', async () => {
    const run = await runAction({
      inputs: { pr_number: '100' },
      eventIssueNumber: 7,
    });

    const context = run.getContext();
    expect(context.issue.number).toBe(100);
    expect(context.payload.pull_request).toEqual({ number: 100 });
  });
});
