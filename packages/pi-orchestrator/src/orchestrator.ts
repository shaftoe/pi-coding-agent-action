/**
 * @file Action orchestrator with testable business logic.
 *
 * Separates orchestration flow (what happens and in what order) from
 * implementation details (how we talk to GitHub, Core, or Pi). This enables
 * comprehensive unit testing of the action's behavior without mocking
 * the external dependencies themselves.
 *
 * Accepts platform-agnostic interfaces ({@link Logger}, {@link OutputSink},
 * {@link PiConfig}) so the same orchestrator can drive any frontend.
 */

import { Temporal } from '@js-temporal/polyfill';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type CommentMetadata,
  type GitAdapter,
  type Logger,
  type OutputSink,
  type PiAgent,
  type PiAgentFactory,
  type PiConfig,
  type SessionStats,
} from './types';
import { buildCollapsedBody, formatCost } from './format';
import type { CreateReactionType, PlatformProvider } from './platform';
import { getActionVersion, formatActionVersion } from './version';
import { MAX_GIST_CONTENT_BYTES, type CreatedGist, type GistProvider } from './share/gist';
import { resolveGistProvider, resolveShareToken } from './share/provider';

/**
 * Build the body of the success comment posted at the end of a run.
 *
 * The agent may produce no text response when it only used tools (e.g.
 * created/updated a PR), so we fall back to a fixed completion message.
 */
export function buildSessionSuccessBody(result: string): string {
  return result || '✅ Agent session completed';
}

/**
 * Build the body of the failure comment posted when the Pi SDK resolves
 * a run with a non-empty `error` field (provider quota, rate limit, etc).
 * When the agent produced a partial result, append it before the error
 * notice so the user sees both.
 */
export function buildSessionErrorBody(result: string, error: string): string {
  return result
    ? `${result}\n\n---\n\n❌ Agent session ended with error: ${error}`
    : `❌ Agent session ended with error: ${error}`;
}

/**
 * Orchestrates the Pi agent execution flow.
 *
 * The orchestrator receives a pre-built configuration, retrieves the prompt,
 * manages the reaction lifecycle, executes the Pi agent, and finalizes the
 * result or error. All platform-specific operations are delegated to the
 * injected adapters.
 */
export class ActionOrchestrator {
  /**
   * Paths session exports were written to during the run.
   *
   * Populated by {@link exportSessionOutput} and surfaced in the
   * post-run summary block (after the banner + token usage).
   */
  private exportPaths: { html?: string; jsonl?: string } = {};

  /**
   * Session-share URLs produced during the run.
   *
   * Populated by {@link createAndSurfaceGist} and surfaced in the
   * post-run summary block so the clickable viewer + gist links appear
   * there instead of as standalone GitHub notice annotations.
   */
  private shareUrls: { shareUrl?: string; gistUrl?: string } = {};

  constructor(
    private readonly config: PiConfig,
    private readonly logger: Logger,
    private readonly outputSink: OutputSink,
    private readonly git: GitAdapter,
    private readonly piAgentFactory: PiAgentFactory,
    private readonly platformProvider: PlatformProvider
  ) {}

  /**
   * Execute the complete action flow.
   *
   * @throws Rethrows any error from the Pi session after reporting it via outputSink.setFailed.
   *         Finalization errors (posting comment, deleting reaction) are caught and logged
   *         so they never prevent setFailed from running.
   */
  // fallow-ignore-next-line complexity
  async execute(): Promise<void> {
    this.logger.info(`running action v${formatActionVersion()}`);
    const startTime = this.git.getStartTime() ?? Temporal.Now.instant();
    let reaction: CreateReactionType | undefined;
    let prompt: string | undefined;
    // Hoisted so the catch block can recover partial usage from a run that
    // threw after consuming tokens. Stays `undefined` until the factory runs.
    let pi: PiAgent | undefined;

    try {
      prompt = await this.git.getPrompt(this.config.promptInput);
      if (!prompt) {
        throw new Error('No prompt found - cannot proceed');
      }

      reaction = await this.addReactionBestEffort();

      pi = this.piAgentFactory(this.config, this.logger, this.platformProvider);
      const { result, messages, sessionStats, error, aborted } = await pi.run(prompt);
      const resultBody = this.buildResultBody(result, messages);

      await this.runSessionExports(pi);
      await this.runSessionShare();

      if (error) {
        await this.handleSessionError(error, resultBody, startTime, reaction, sessionStats);
        return;
      }

      if (aborted) {
        await this.handleAbortedRun(resultBody, startTime, reaction, sessionStats);
        return;
      }

      this.logSessionBanner('✅ Agent session completed');
      const finalBody = buildSessionSuccessBody(resultBody);
      await this.finalize(finalBody, this.config, startTime, reaction, sessionStats, true);
    } catch (e) {
      await this.handleUncaughtError(e, startTime, reaction, pi);
      throw e;
    } finally {
      this.disposeAgentBestEffort(pi);
    }
  }

  /**
   * Dispose the Pi session after all exports, usage collection, and finalization
   * are complete. Disposal closes provider-owned resources such as the OpenAI
   * Codex WebSocket cache, whose five-minute idle timer otherwise keeps a
   * headless Node.js process alive after the review has finished.
   */
  private disposeAgentBestEffort(pi: PiAgent | undefined): void {
    if (!pi) {
      return;
    }

    try {
      pi.dispose();
    } catch (e) {
      const errorMessage = e instanceof Error ? e.message : String(e);
      this.logger.notice(`failed to dispose Pi agent session: ${errorMessage}`);
    }
  }

  /**
   * Add a reaction to the triggering event, logging (not throwing) on failure.
   * Reactions are best-effort: missing permissions on the token shouldn't
   * abort the run.
   */
  private async addReactionBestEffort(): Promise<CreateReactionType | undefined> {
    try {
      return await this.git.addReaction();
    } catch (e) {
      const errorMessage = e instanceof Error ? e.message : String(e);
      this.logger.notice(`failed to add reaction: ${errorMessage}`);
      return undefined;
    }
  }

  /**
   * Run the optional session-export calls (HTML and/or JSONL) in parallel,
   * based on `config.exportSessionHtml` / `config.exportSessionJsonl`.
   */
  private async runSessionExports(pi: PiAgent): Promise<void> {
    const exportPromises: Promise<void>[] = [];
    // Sharing rides on the HTML export (the gist carries its bytes), so
    // share_session implicitly enables it regardless of export_session_html.
    // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing -- intentional ||: boolean flags, must fall through false
    const exportHtml = this.config.exportSessionHtml || this.config.shareSession;
    if (exportHtml) {
      exportPromises.push(this.exportSessionOutput(pi, 'html'));
    } else {
      this.logger.debug('[session-html] export disabled by configuration');
    }
    if (this.config.exportSessionJsonl) {
      exportPromises.push(this.exportSessionOutput(pi, 'jsonl'));
    } else {
      this.logger.debug('[session-jsonl] export disabled by configuration');
    }
    await Promise.all(exportPromises);
  }

  /**
   * Compose the result text that feeds the success/error comment bodies.
   *
   * Without `collapseIntermediateOutput`, completed assistant messages are
   * joined with blank lines. When enabled, intermediate messages fold under a
   * `<details>` block via {@link buildCollapsedBody}. The fallback to
   * `result` keeps the output in the body for a run whose `message_end` events
   * were missed — without it, such a run could post an empty comment.
   */
  private buildResultBody(result: string, messages: string[]): string {
    if (!this.config.collapseIntermediateOutput) {
      return messages.join('\n\n') || result;
    }
    return buildCollapsedBody(messages) || result;
  }

  /**
   * Handle a run that ended because it was aborted (e.g. a cancellation
   * requested mid-run). Such a run may only have partial output, so it is
   * not reported as a success: posts a warning comment with any partial
   * result and marks the action as failed, mirroring {@link handleSessionError}.
   */
  private async handleAbortedRun(
    result: string,
    startTime: Temporal.Instant,
    reaction: CreateReactionType | undefined,
    sessionStats: SessionStats | undefined
  ): Promise<void> {
    const message = 'Agent session was aborted before completing';
    this.logSessionBanner(`⚠️ ${message}`);
    const body = buildSessionErrorBody(result, message);
    await this.finalize(body, this.config, startTime, reaction, sessionStats, false);
    this.outputSink.setFailed(new Error(message));
  }

  /**
   * Handle a session-level error (e.g. provider quota, rate limit). Posts
   * a failure comment, marks the action as failed, and returns. Does NOT
   * re-throw — the caller (`execute`) returns normally after this.
   */
  private async handleSessionError(
    error: string,
    result: string,
    startTime: Temporal.Instant,
    reaction: CreateReactionType | undefined,
    sessionStats: SessionStats | undefined
  ): Promise<void> {
    this.logSessionBanner(`❌ Agent session ended with error: ${error}`);
    const body = buildSessionErrorBody(result, error);
    await this.finalize(body, this.config, startTime, reaction, sessionStats, false);
    this.outputSink.setFailed(new Error(error));
  }

  /**
   * Handle an uncaught error: post the error message as a comment
   * (best-effort), mark the action as failed. The caller still re-throws
   * the original error after this returns.
   *
   * When a `PiAgent` is available (i.e. the failure happened during or after
   * `pi.run()`), partial session usage is recovered so token consumption
   * from a run that threw mid-turn isn't silently lost. The recovered stats
   * flow through {@link finalize}, surfacing in the action outputs, logs, and
   * comment footer just like a successful run.
   */
  // fallow-ignore-next-line complexity
  private async handleUncaughtError(
    e: unknown,
    startTime: Temporal.Instant,
    reaction: CreateReactionType | undefined,
    pi?: PiAgent
  ): Promise<void> {
    const errorMessage = e instanceof Error ? e.message : String(e);

    // Attempt to recover partial session usage even when prompt() rejected,
    // so token consumption from a failed run isn't silently lost.
    let sessionStats: SessionStats | undefined;
    if (pi) {
      try {
        sessionStats = pi.getSessionStats();
      } catch {
        // Stats unavailable — continue without them.
      }
    }

    try {
      await this.finalize(errorMessage, this.config, startTime, reaction, sessionStats, false);
    } catch (finalizeError) {
      const finalizeErrorMessage =
        finalizeError instanceof Error ? finalizeError.message : String(finalizeError);
      this.logger.notice(`failed to finalize after error: ${finalizeErrorMessage}`);
    }

    this.outputSink.setFailed(e instanceof Error ? e : new Error(String(e)));
  }

  /**
   * Log a banner-style message preceded by a visual separator + leading
   * blank line. Used for both success and failure notifications.
   *
   * Only a single top bar is emitted so that follow-up summary lines
   * (token usage, export paths) read as part of the same block rather
   * than being visually separated by a closing bar.
   */
  private logSessionBanner(message: string): void {
    const bar = '════'.repeat(16);
    this.logger.info('');
    this.logger.info(bar);
    this.logger.info(message);
  }

  /**
   * Log the session-export paths collected during the run.
   *
   * Called at the end of {@link finalize} so the export info appears in
   * the summary block (after the banner + token usage) rather than
   * mid-stream during the export itself. No-op when no exports succeeded.
   *
   * Only paths the user *explicitly* requested (via {@link PiConfig.exportSessionHtml}
   * / {@link PiConfig.exportSessionJsonl}) are surfaced. When an HTML export
   * is auto-enabled solely to feed {@link runSessionShare} (i.e. `shareSession`
   * is on but `exportSessionHtml` is off), the throwaway path is hidden from
   * the summary so it doesn't advertise a file the user never asked for.
   */
  private logExportPaths(): void {
    if (this.exportPaths.html && this.config.exportSessionHtml) {
      this.logger.info(`📄 exported session HTML to ${this.exportPaths.html}`);
    }
    if (this.exportPaths.jsonl && this.config.exportSessionJsonl) {
      this.logger.info(`📄 exported session JSONL to ${this.exportPaths.jsonl}`);
    }
  }

  /**
   * Log the session-share URLs collected during the run.
   *
   * Called at the end of {@link finalize} so the clickable viewer and gist
   * links appear in the summary block (after the banner + token usage)
   * instead of as standalone GitHub notice annotations. No-op when sharing
   * didn't run or was skipped.
   */
  private logShareUrls(): void {
    if (this.shareUrls.shareUrl) {
      this.logger.info(`🔗 Session shared: ${this.shareUrls.shareUrl}`);
    }
    if (this.shareUrls.gistUrl) {
      this.logger.info(`🔗 Session gist: ${this.shareUrls.gistUrl}`);
    }
  }

  /**
   * Log a token-usage report to the action logs.
   *
   * The usage is also surfaced as action outputs and (when a comment is
   * posted) in the comment footer. Logging it explicitly guarantees
   * visibility for non-interactive runs where no comment is produced
   * (e.g. agent creates/updates a PR via a tool and returns empty text,
   * or there is no issue/PR context to comment on).
   */
  private logTokenUsageReport(sessionStats: SessionStats): void {
    const parts: string[] = [
      `input ${sessionStats.inputTokens.toLocaleString('en-US')}`,
      `output ${sessionStats.outputTokens.toLocaleString('en-US')}`,
      `total ${sessionStats.totalTokens.toLocaleString('en-US')}`,
    ];
    const cost = formatCost(sessionStats.cost, 4);
    if (cost) {
      parts.push(`cost $${cost}`);
    }
    this.logger.info(`📊 Token usage: ${parts.join(' · ')}`);
  }

  /**
   * Share the session as a secret GitHub Gist (pi `/share` equivalent).
   *
   * Uploads the exported session HTML to a gist and surfaces both the
   * viewer link and the gist URL in the post-run summary block (via
   * {@link logShareUrls}) and the job summary (`appendSummary`).
   * Diagnostic details (gist id, raw URLs) are logged at `debug` level.
   * Also exposes `share_url` / `gist_url` / `gist_id` as action outputs.
   *
   * Runs only when {@link PiConfig.shareSession} is enabled. Reads the
   * HTML file produced by {@link exportSessionOutput}; if the export was
   * disabled or failed (file missing), the content is too large, or the
   * configured `github_token` lacks gist scope (API call fails), the
   * share is skipped with a notice — it never fails the run.
   */
  private async runSessionShare(): Promise<void> {
    if (!this.config.shareSession) {
      this.logger.debug('[session-share] sharing disabled by configuration');
      return;
    }

    const tag = 'session-share';
    const token = resolveShareToken(this.config);
    if (!token) {
      // Branch the hint on the provider so the notice only mentions the
      // credential that can actually authenticate against it. The opengist
      // provider has no github_token fallback (a GitHub token can never
      // authenticate against a self-hosted Opengist instance), so leading
      // with "via github_token" there would be the very crossover this code
      // path is meant to avoid.
      const hint =
        this.config.shareGistProvider === 'opengist'
          ? 'provide an Opengist access token (og_…) via share_gist_token'
          : 'provide a PAT/App token with gist scope via github_token (or share_gist_token)';
      this.logger.notice(`[${tag}] skipped: no share token configured (${hint})`);
      return;
    }

    const provider = resolveGistProvider(this.config);
    // Opengist is self-hosted, so there is no default API endpoint — the
    // operator must point us at their instance. Skip with an actionable
    // notice instead of letting the provider throw deep in the call stack.
    if (provider.name === 'opengist' && !this.config.shareGistApiUrl) {
      this.logger.notice(
        `[${tag}] skipped: opengist provider requires share_gist_api_url ` +
          '(e.g. https://gist.l3x.in/api/gists)'
      );
      return;
    }

    // Reuse the same path exportSessionOutput writes (single source of truth
    // for the filename convention — avoids drifting out of sync).
    const htmlPath = this.sessionExportPath('html');
    const content = this.readShareContent(htmlPath, tag);
    if (content === undefined) {
      return; // skip notice already logged in readShareContent
    }

    await this.createAndSurfaceGist(provider, token, content, tag);
  }

  /**
   * Read the session HTML file for sharing.
   *
   * Returns the content string, or `undefined` when the file is missing,
   * unreadable, or exceeds {@link MAX_GIST_CONTENT_BYTES} (a skip notice is
   * logged in each case).
   */
  private readShareContent(htmlPath: string, tag: string): string | undefined {
    if (!fs.existsSync(htmlPath)) {
      this.logger.notice(`[${tag}] skipped: session HTML export not found at ${htmlPath}`);
      return undefined;
    }

    try {
      // Pre-check the on-disk size before loading the file into memory so a
      // pathological oversized file is rejected without being read.
      const statBytes = fs.statSync(htmlPath).size;
      if (statBytes > MAX_GIST_CONTENT_BYTES) {
        this.logger.notice(
          `[${tag}] skipped: session HTML is ${statBytes} bytes, exceeds ` +
            `${MAX_GIST_CONTENT_BYTES}-byte gist limit`
        );
        return undefined;
      }
      const content = fs.readFileSync(htmlPath, 'utf8');
      const contentBytes = Buffer.byteLength(content, 'utf8');
      if (contentBytes > MAX_GIST_CONTENT_BYTES) {
        this.logger.notice(
          `[${tag}] skipped: session HTML is ${contentBytes} bytes, exceeds ` +
            `${MAX_GIST_CONTENT_BYTES}-byte gist limit`
        );
        return undefined;
      }
      return content;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.logger.notice(`[${tag}] skipped: failed to read session HTML: ${msg}`);
      return undefined;
    }
  }

  /**
   * Create the gist, surface the viewer link, and set action outputs.
   *
   * Gist creation failures are caught and logged as a notice (the run
   * continues). The job-summary write is wrapped separately so a summary
   * failure doesn't produce a misleading "failed to share session" message
   * — by that point the gist exists and the outputs are already set.
   */
  private async createAndSurfaceGist(
    provider: GistProvider,
    token: string,
    content: string,
    tag: string
  ): Promise<void> {
    const description = this.buildShareDescription();

    let gist: CreatedGist;
    try {
      gist = await provider.create({
        token,
        content,
        description,
        ...(this.config.shareGistApiUrl ? { apiUrl: this.config.shareGistApiUrl } : {}),
        ...(this.config.shareGistExpiration ? { expire: this.config.shareGistExpiration } : {}),
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.logger.notice(`[${tag}] failed to share session: ${msg}`);
      return;
    }

    this.logger.debug(`[${tag}] shared session as gist ${gist.id}: ${gist.gistUrl}`);
    this.logger.debug(`[${tag}] view session: ${gist.shareUrl}`);
    this.shareUrls = { shareUrl: gist.shareUrl, gistUrl: gist.gistUrl };
    this.outputSink.setOutput('share_url', gist.shareUrl);
    this.outputSink.setOutput('gist_url', gist.gistUrl);
    this.outputSink.setOutput('gist_id', gist.id);

    // Summary write is non-critical — sharing already succeeded (gist exists,
    // outputs are set). Wrap separately so a summary failure doesn't log a
    // misleading "failed to share session" notice.
    try {
      await this.outputSink.appendSummary?.(
        `🔗 **Session:** ${gist.shareUrl}\n` + `🔗 **Gist:** ${gist.gistUrl}\n`
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.logger.debug(`[${tag}] job summary write skipped: ${msg}`);
    }
  }

  /**
   * Build a gist description enriched with repo/issue/run context for
   * auditability (gists accumulate indefinitely on the bot account).
   * Falls back to a generic label when context is unavailable.
   */
  private buildShareDescription(): string {
    try {
      const ctx = this.platformProvider.getContext();
      const repoPart = `${ctx.repo.owner}/${ctx.repo.repo}#${ctx.issue.number}`;
      const runPart = ctx.runId ? ` (run ${ctx.runId})` : '';
      return `Pi session — ${repoPart}${runPart}`;
    } catch {
      return 'Pi agent session';
    }
  }

  /**
   * Resolve the on-disk path a session export is written to for the given
   * format. Single source of truth for the `session.<format>` naming
   * convention shared by {@link exportSessionOutput} (writes the file) and
   * {@link runSessionShare} (reads it back to upload).
   */
  private sessionExportPath(format: 'html' | 'jsonl'): string {
    return path.join(this.outputSink.getExportDirectory(format), `session.${format}`);
  }

  /**
   * Export session output for a given format (HTML or JSONL).
   *
   * Shared implementation for session exports: creates the export directory
   * via the output sink, calls the appropriate export method on the Pi agent,
   * sets the action output, and logs success/failure.
   */
  private async exportSessionOutput(pi: PiAgent, format: 'html' | 'jsonl'): Promise<void> {
    const tag = `session-${format}`;
    const formatLabel = format.toUpperCase();
    const outputPath = this.sessionExportPath(format);

    try {
      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      const exportFn = format === 'html' ? pi.exportSessionHtml : pi.exportSessionJsonl;
      await exportFn.call(pi, outputPath);
      this.logger.debug(`[${tag}] exported session ${formatLabel} to ${outputPath}`);
      this.exportPaths[format] = outputPath;
      this.outputSink.setOutput(`session_${format}_path`, outputPath);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.logger.notice(`[${tag}] failed to export ${formatLabel}: ${msg}`);
    }
  }

  /**
   * Finalize execution by posting the result/error as a comment and setting action outputs.
   */
  // fallow-ignore-next-line complexity
  private async finalize(
    body: string,
    config: PiConfig,
    startTime: Temporal.Instant,
    reaction: CreateReactionType | undefined,
    sessionStats: SessionStats | undefined,
    success: boolean
  ): Promise<void> {
    try {
      if (reaction) {
        await this.git.deleteReaction(reaction);
      }
    } catch (e) {
      const errorMessage = e instanceof Error ? e.message : String(e);
      this.logger.notice(`failed to delete reaction: ${errorMessage}`);
    }

    this.outputSink.setOutput('response', body);
    this.outputSink.setOutput('success', success);

    if (sessionStats !== undefined) {
      this.outputSink.setOutput('input_tokens', sessionStats.inputTokens);
      this.outputSink.setOutput('output_tokens', sessionStats.outputTokens);
      this.outputSink.setOutput('cost', sessionStats.cost);
      this.logTokenUsageReport(sessionStats);
    }

    // Surface session-share URLs and export paths as part of the summary
    // block so they appear alongside the status banner and token usage,
    // rather than scattered earlier in the log stream or as standalone
    // GitHub notice annotations.
    this.logShareUrls();
    this.logExportPaths();

    const executionDuration = startTime.until(Temporal.Now.instant());
    this.outputSink.setOutput('duration_seconds', executionDuration.total('seconds'));

    const metadata: CommentMetadata = {
      actionVersion: getActionVersion(),
      provider: config.provider,
      model: config.model,
      thinkingLevel: config.thinkingLevel,
      executionDuration,
    };

    if (sessionStats !== undefined) {
      metadata.sessionStats = sessionStats;
    }

    await this.git.createFinalComment(body, metadata);
  }
}
