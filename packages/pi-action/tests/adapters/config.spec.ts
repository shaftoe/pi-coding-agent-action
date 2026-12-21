/**
 * Tests for gatherActionsConfig() — the GitHub Actions config adapter.
 *
 * Tests that the config gathering logic correctly parses @actions/core
 * inputs into a PiConfig object with proper defaults and validation.
 *
 * Mock strategy: we register the shared `coreMock` object via a DIRECT
 * `vi.mock()` call (Vitest hoists vi.mock calls before import resolution).
 * Both this direct call and `registerCoreMock()` (used by other test files)
 * point to the **same** `coreMock` object, so regardless of which
 * registration Vitest processes first, `@actions/core` always resolves to
 * `coreMock`. Per-test overrides are then applied via
 * `coreMock.getInput.mockImplementation(...)`.
 */

import { describe, expect, test, beforeEach, vi } from 'vitest';
import { coreMock } from '../../../pi-orchestrator/tests/helpers/core-mock';

// Register the mock DIRECTLY (hoisted by Vitest) pointing to the shared coreMock
// object — same object registerCoreMock() uses, so order doesn't matter.
vi.mock('@actions/core', () => coreMock);

import { gatherActionsConfig, parseGistExpiration } from '../../src/adapters/config';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Set per-test input overrides on top of required defaults.
 */
function mockCore(overrides: Record<string, string> = {}): void {
  const defaults: Record<string, string> = {
    provider: 'anthropic',
    model: 'claude-sonnet-4-6',
    token: 'test-token',
    thinking_level: '',
    prompt: '',
    ...overrides,
  };
  coreMock.getInput.mockImplementation((name: string) => defaults[name] ?? '');
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('gatherActionsConfig', () => {
  beforeEach(() => {
    coreMock.getInput.mockClear();
    coreMock.debug.mockClear();
    coreMock.setSecret.mockClear();
    coreMock.warning.mockClear();
    mockCore();
  });

  describe('required fields validation', () => {
    test('throws descriptive error when provider is missing', () => {
      mockCore({ provider: '' });
      expect(() => gatherActionsConfig()).toThrow('Missing required input: `provider`');
    });

    test('provider error mentions possible values', () => {
      mockCore({ provider: '' });
      expect(() => gatherActionsConfig()).toThrow(/anthropic/);
    });

    test('throws descriptive error when model is missing', () => {
      mockCore({ model: '' });
      expect(() => gatherActionsConfig()).toThrow('Missing required input: `model`');
    });

    test('allows empty token for provider-side auth', () => {
      mockCore({ provider: 'google-vertex', model: 'gemini-2.5-pro', token: '' });
      const config = gatherActionsConfig();
      expect(config.token).toBe('');
    });
  });

  describe('default values', () => {
    test('loadBuiltinExtensions defaults to true', () => {
      const config = gatherActionsConfig();
      expect(config.loadBuiltinExtensions).toBe(true);
    });

    test('exportSessionHtml defaults to true', () => {
      const config = gatherActionsConfig();
      expect(config.exportSessionHtml).toBe(true);
    });

    test('exportSessionJsonl defaults to false', () => {
      const config = gatherActionsConfig();
      expect(config.exportSessionJsonl).toBe(false);
    });

    test('autoCompaction defaults to false', () => {
      const config = gatherActionsConfig();
      expect(config.autoCompaction).toBe(false);
    });

    test('cacheWarming defaults to undefined (SDK default "streaming")', () => {
      const config = gatherActionsConfig();
      expect(config.cacheWarming).toBeUndefined();
    });
  });

  describe('cache_warming parsing', () => {
    test('parses cache_warming idle', () => {
      mockCore({ cache_warming: 'idle' });
      expect(gatherActionsConfig().cacheWarming).toBe('idle');
    });

    test('parses cache_warming case-insensitively and trims whitespace', () => {
      mockCore({ cache_warming: '  OFF ' });
      expect(gatherActionsConfig().cacheWarming).toBe('off');
    });

    test('warns and falls back to undefined on unknown value', () => {
      mockCore({ cache_warming: 'aggressive' });
      const config = gatherActionsConfig();
      expect(config.cacheWarming).toBeUndefined();
      expect(coreMock.warning).toHaveBeenCalledWith(expect.stringContaining('cache_warming'));
    });
  });

  describe('boolean input parsing', () => {
    test('parses load_builtin_extensions false', () => {
      mockCore({ load_builtin_extensions: 'false' });
      expect(gatherActionsConfig().loadBuiltinExtensions).toBe(false);
    });

    test('parses export_session_html false', () => {
      mockCore({ export_session_html: 'false' });
      expect(gatherActionsConfig().exportSessionHtml).toBe(false);
    });

    test('parses export_session_jsonl true', () => {
      mockCore({ export_session_jsonl: 'true' });
      expect(gatherActionsConfig().exportSessionJsonl).toBe(true);
    });

    test('parses auto_compaction true', () => {
      mockCore({ auto_compaction: 'true' });
      expect(gatherActionsConfig().autoCompaction).toBe(true);
    });
  });

  describe('orchestration tools and MCP inputs', () => {
    test('enable_codemode defaults to false and omits the key', () => {
      expect(gatherActionsConfig().enableCodemode).toBeUndefined();
    });

    test('parses enable_codemode true', () => {
      mockCore({ enable_codemode: 'true' });
      expect(gatherActionsConfig().enableCodemode).toBe(true);
    });

    test('parses enable_tool_search true', () => {
      mockCore({ enable_tool_search: 'true' });
      expect(gatherActionsConfig().enableToolSearch).toBe(true);
    });

    test('omits MCP fields when mcp_servers is empty', () => {
      mockCore({ mcp_servers: '' });
      const config = gatherActionsConfig();
      expect(config.mcpServers).toBeUndefined();
      expect(config.mcpAutoEnableCodemode).toBeUndefined();
    });

    test('parses mcp_servers into a server map', () => {
      mockCore({
        mcp_servers: JSON.stringify({ docs: { url: 'https://example.com/mcp' } }),
      });
      expect(gatherActionsConfig().mcpServers).toEqual({
        docs: { url: 'https://example.com/mcp' },
      });
    });

    test('parses the mcp.json shape and forwards autoEnableCodemode', () => {
      mockCore({
        mcp_servers: JSON.stringify({
          mcpServers: { docs: { url: 'https://example.com/mcp' } },
          autoEnableCodemode: false,
        }),
      });
      const config = gatherActionsConfig();
      expect(config.mcpServers).toEqual({ docs: { url: 'https://example.com/mcp' } });
      expect(config.mcpAutoEnableCodemode).toBe(false);
    });

    test('throws on malformed mcp_servers JSON', () => {
      mockCore({ mcp_servers: '{not json' });
      expect(() => gatherActionsConfig()).toThrow(/Invalid `mcp_servers` JSON/);
    });

    test('masks literal MCP header values, stdio env values, and OAuth client secrets', () => {
      mockCore({
        mcp_servers: JSON.stringify({
          docs: {
            url: 'https://example.com/mcp',
            headers: { Authorization: 'Bearer abc123', 'X-Env': '${DOCS_TOKEN}' },
          },
          brave: {
            command: 'npx',
            env: { BRAVE_API_KEY: 'env-secret', REF_PATH: '${REF_PATH}' },
          },
          legacy: { command: 'server', oauth: { clientSecret: 'shh-secret' } },
        }),
      });
      gatherActionsConfig();
      expect(coreMock.setSecret).toHaveBeenCalledWith('Bearer abc123');
      expect(coreMock.setSecret).toHaveBeenCalledWith('env-secret');
      expect(coreMock.setSecret).toHaveBeenCalledWith('shh-secret');
      expect(coreMock.setSecret).not.toHaveBeenCalledWith('${DOCS_TOKEN}');
      expect(coreMock.setSecret).not.toHaveBeenCalledWith('${REF_PATH}');
    });

    test('rejects a server that sets both command and url', () => {
      mockCore({ mcp_servers: JSON.stringify({ broken: { command: 'x', url: 'https://x' } }) });
      expect(() => gatherActionsConfig()).toThrow(/both "command" and "url" set/);
    });
  });

  describe('extensions parsing', () => {
    test('parses newline-separated extensions', () => {
      mockCore({ extensions: 'npm:package-one\ngit:github.com/user/repo\n./local-path.ts' });
      const config = gatherActionsConfig();
      expect(config.extensions).toEqual([
        'npm:package-one',
        'git:github.com/user/repo',
        './local-path.ts',
      ]);
    });

    test('omits extensions when input is empty', () => {
      mockCore({ extensions: '' });
      const config = gatherActionsConfig();
      expect(config.extensions).toBeUndefined();
    });
  });

  describe('loaded_tools parsing', () => {
    test('parses newline-separated tool names (YAML list style)', () => {
      mockCore({
        loaded_tools: 'get_pr_diff\ncreate_pull_request\nget_issue_or_pr_thread',
      });
      const config = gatherActionsConfig();
      expect(config.loadedTools).toEqual([
        'get_pr_diff',
        'create_pull_request',
        'get_issue_or_pr_thread',
      ]);
    });

    test('returns undefined for "all"', () => {
      mockCore({ loaded_tools: 'all' });
      const config = gatherActionsConfig();
      expect(config.loadedTools).toBeUndefined();
    });

    test('returns undefined for empty input', () => {
      mockCore({ loaded_tools: '' });
      const config = gatherActionsConfig();
      expect(config.loadedTools).toBeUndefined();
    });

    test('deduplicates tool names', () => {
      mockCore({ loaded_tools: 'read\nread\nwrite' });
      const config = gatherActionsConfig();
      expect(config.loadedTools).toEqual(['read', 'write']);
    });
  });

  describe('diff configuration', () => {
    test('parses diff_max_lines', () => {
      mockCore({ diff_max_lines: '500' });
      expect(gatherActionsConfig().diffMaxLines).toBe(500);
    });

    test('parses diff_max_bytes', () => {
      mockCore({ diff_max_bytes: '204800' });
      expect(gatherActionsConfig().diffMaxBytes).toBe(204800);
    });

    test('parses diff_ignore_patterns', () => {
      mockCore({ diff_ignore_patterns: 'dist/ package-lock.json' });
      expect(gatherActionsConfig().diffIgnorePatterns).toEqual(['dist/', 'package-lock.json']);
    });

    test('ignores non-numeric diff_max_lines', () => {
      mockCore({ diff_max_lines: 'not-a-number' });
      expect(gatherActionsConfig().diffMaxLines).toBeUndefined();
    });

    test('ignores negative diff_max_lines', () => {
      mockCore({ diff_max_lines: '-1' });
      expect(gatherActionsConfig().diffMaxLines).toBeUndefined();
    });

    test('ignores zero diff_max_lines', () => {
      mockCore({ diff_max_lines: '0' });
      expect(gatherActionsConfig().diffMaxLines).toBeUndefined();
    });
  });

  describe('base_url', () => {
    test('parses base_url when provided', () => {
      mockCore({ base_url: 'https://my-proxy.example.com/v1' });
      expect(gatherActionsConfig().baseUrl).toBe('https://my-proxy.example.com/v1');
    });

    test('omits base_url when empty', () => {
      mockCore({ base_url: '' });
      expect(gatherActionsConfig().baseUrl).toBeUndefined();
    });
  });

  describe('session sharing inputs', () => {
    test('share_session defaults to false', () => {
      expect(gatherActionsConfig().shareSession).toBe(false);
    });

    test('parses share_session true', () => {
      mockCore({ share_session: 'true' });
      expect(gatherActionsConfig().shareSession).toBe(true);
    });

    test('omits githubToken when empty', () => {
      expect(gatherActionsConfig().githubToken).toBeUndefined();
    });

    test('parses github_token when provided', () => {
      mockCore({ github_token: 'ghp_secret' });
      expect(gatherActionsConfig().githubToken).toBe('ghp_secret');
    });

    test('parses issue_number when provided', () => {
      mockCore({ issue_number: '123' });
      expect(gatherActionsConfig().issueNumber).toBe(123);
    });

    test('omits issueNumber when issue_number is empty', () => {
      expect(gatherActionsConfig().issueNumber).toBeUndefined();
    });

    test('does not auto-enable exportSessionHtml at config time (orchestrator responsibility)', () => {
      mockCore({ share_session: 'true', export_session_html: 'false' });
      const config = gatherActionsConfig();
      // Config adapter parses inputs verbatim; the orchestrator derives the
      // effective HTML-export flag (exportSessionHtml || shareSession).
      expect(config.shareSession).toBe(true);
      expect(config.exportSessionHtml).toBe(false);
    });

    test('registers github_token as a secret for log masking', () => {
      mockCore({ github_token: 'ghp_secret' });
      gatherActionsConfig();
      expect(coreMock.setSecret).toHaveBeenCalledWith('ghp_secret');
    });

    test('collapse_intermediate_output defaults to false (omitted from config)', () => {
      expect(gatherActionsConfig().collapseIntermediateOutput).toBeUndefined();
    });

    test('parses collapse_intermediate_output true', () => {
      mockCore({ collapse_intermediate_output: 'true' });
      expect(gatherActionsConfig().collapseIntermediateOutput).toBe(true);
    });

    test('does not call setSecret when github_token is empty', () => {
      mockCore({ github_token: '' });
      gatherActionsConfig();
      expect(coreMock.setSecret).not.toHaveBeenCalled();
    });

    test('share_gist_provider defaults to undefined (github)', () => {
      expect(gatherActionsConfig().shareGistProvider).toBeUndefined();
    });

    test('parses share_gist_provider opengist (case-insensitive)', () => {
      mockCore({ share_gist_provider: 'Opengist' });
      expect(gatherActionsConfig().shareGistProvider).toBe('opengist');
    });

    test('normalizes an unknown share_gist_provider to undefined and warns', () => {
      mockCore({ share_gist_provider: 'dropbox' });
      expect(gatherActionsConfig().shareGistProvider).toBeUndefined();
      expect(coreMock.warning).toHaveBeenCalledWith(
        expect.stringMatching(/Unknown share_gist_provider "dropbox".*falling back to github/)
      );
    });

    test('does not warn for a recognised share_gist_provider', () => {
      mockCore({ share_gist_provider: 'opengist' });
      gatherActionsConfig();
      expect(coreMock.warning).not.toHaveBeenCalled();
    });

    test('parses share_gist_api_url', () => {
      mockCore({ share_gist_api_url: 'https://gist.l3x.in/api/gists' });
      expect(gatherActionsConfig().shareGistApiUrl).toBe('https://gist.l3x.in/api/gists');
    });

    test('omits share_gist_api_url when empty', () => {
      mockCore({ share_gist_api_url: '   ' });
      expect(gatherActionsConfig().shareGistApiUrl).toBeUndefined();
    });

    test('parses share_gist_token and registers it as a secret', () => {
      mockCore({ share_gist_token: 'og_secret' });
      const config = gatherActionsConfig();
      expect(config.shareGistToken).toBe('og_secret');
      expect(coreMock.setSecret).toHaveBeenCalledWith('og_secret');
    });

    test('share_gist_expiration defaults to undefined (provider applies 7days)', () => {
      expect(gatherActionsConfig().shareGistExpiration).toBeUndefined();
    });

    test('parses share_gist_expiration (case-insensitive, trimmed)', () => {
      mockCore({ share_gist_expiration: '  1DAY ' });
      expect(gatherActionsConfig().shareGistExpiration).toBe('1day');
    });

    test('accepts the never preset', () => {
      mockCore({ share_gist_expiration: 'never' });
      expect(gatherActionsConfig().shareGistExpiration).toBe('never');
    });

    test('drops an unknown share_gist_expiration and warns', () => {
      mockCore({ share_gist_expiration: '2weeks' });
      expect(gatherActionsConfig().shareGistExpiration).toBeUndefined();
      expect(coreMock.warning).toHaveBeenCalledWith(
        expect.stringMatching(/Unknown share_gist_expiration "2weeks".*7days/)
      );
    });

    test('does not warn for a recognised share_gist_expiration', () => {
      mockCore({ share_gist_expiration: '15days' });
      gatherActionsConfig();
      expect(coreMock.warning).not.toHaveBeenCalled();
    });

    test('parseGistExpiration returns undefined for empty/unknown input', () => {
      expect(parseGistExpiration('')).toBeUndefined();
      expect(parseGistExpiration('   ')).toBeUndefined();
      expect(parseGistExpiration('nope')).toBeUndefined();
      expect(parseGistExpiration('7days')).toBe('7days');
    });
  });
});
