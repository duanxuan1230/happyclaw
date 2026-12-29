import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';

import {
  agyQueryWithUsage,
  buildAgyQueryUsage,
  normalizeAgyQueryModel,
} from '../src/agy-runner/query.js';
import { DEFAULT_AGY_MODEL } from '../src/agy-runner/models.js';
import { mergeClaudeEnvConfig } from '../src/runtime-config.js';

const tempDirs: string[] = [];

function createFakeAgy(scriptBody: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'happyclaw-fake-agy-'));
  tempDirs.push(dir);
  const binPath = path.join(dir, 'agy');
  fs.writeFileSync(binPath, `#!/usr/bin/env node\n${scriptBody}\n`, {
    mode: 0o755,
  });
  return binPath;
}

afterEach(() => {
  vi.unstubAllEnvs();
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('normalizeAgyQueryModel', () => {
  test('strips [1m] suffix and falls back to default model', () => {
    expect(normalizeAgyQueryModel('gemini-4-neon-high[1m]')).toBe(
      'gemini-4-neon-high',
    );
    expect(normalizeAgyQueryModel('  ')).toBe(DEFAULT_AGY_MODEL);
    expect(normalizeAgyQueryModel(undefined)).toBe(DEFAULT_AGY_MODEL);
  });
});

describe('buildAgyQueryUsage', () => {
  test('splits thinking_tokens out of output_tokens into reasoningTokens', () => {
    const usage = buildAgyQueryUsage(
      {
        status: 'SUCCESS',
        duration_seconds: 2.5,
        num_turns: 1,
        usage: {
          input_tokens: 1200,
          output_tokens: 300,
          thinking_tokens: 200,
          cache_read_tokens: 50,
          total_tokens: 1500,
        },
      },
      'gemini-4-neon-low',
    );

    expect(usage).toEqual({
      inputTokens: 1200,
      outputTokens: 100,
      cacheReadInputTokens: 50,
      cacheCreationInputTokens: 0,
      reasoningTokens: 200,
      costUSD: 0,
      durationMs: 2500,
      numTurns: 1,
      modelUsage: {
        'gemini-4-neon-low': {
          inputTokens: 1200,
          outputTokens: 100,
          cacheReadInputTokens: 50,
          cacheCreationInputTokens: 0,
          reasoningTokens: 200,
          costUSD: 0,
        },
      },
    });
  });

  test('returns null when usage is absent or all-zero', () => {
    expect(buildAgyQueryUsage(undefined, 'gemini-4-neon-low')).toBeNull();
    expect(
      buildAgyQueryUsage(
        {
          status: 'ERROR',
          usage: {
            input_tokens: 0,
            output_tokens: 0,
            thinking_tokens: 0,
            cache_read_tokens: 0,
          },
        },
        'gemini-4-neon-low',
      ),
    ).toBeNull();
  });
});

describe('agyQueryWithUsage', () => {
  test('passes prompt via stdin, omits dangerous permission flag, isolates HOME, and parses response + usage', async () => {
    const fakeBin = createFakeAgy(`
      const fs = require('node:fs');
      const input = fs.readFileSync(0, 'utf8').trim();
      const parsed = JSON.parse(input);
      const args = process.argv.slice(2);
      const payload = {
        args,
        home: process.env.HOME,
        custom: process.env.TEST_CUSTOM || null,
        prompt: parsed.message.content,
      };
      console.log(JSON.stringify({
        event: 'init',
        init: { model: 'gemini-4-neon-low', cwd: process.cwd() },
      }));
      console.log(JSON.stringify({
        event: 'result',
        result: {
          status: 'SUCCESS',
          response: JSON.stringify(payload),
          duration_seconds: 1.25,
          num_turns: 1,
          usage: {
            input_tokens: 100,
            output_tokens: 40,
            thinking_tokens: 15,
            cache_read_tokens: 10,
          },
        },
      }));
    `);
    vi.stubEnv('HAPPYCLAW_AGY_BIN', fakeBin);

    const res = await agyQueryWithUsage('hello consolidation', {
      model: 'gemini-4-neon-low[1m]',
      agyProfileId: 'profile_test_1234',
      customEnv: { TEST_CUSTOM: 'ok' },
      timeout: 10_000,
    });

    expect(res.timedOut).toBeUndefined();
    expect(res.model).toBe('gemini-4-neon-low');
    expect(res.usage?.inputTokens).toBe(100);
    expect(res.usage?.outputTokens).toBe(25);
    expect(res.usage?.reasoningTokens).toBe(15);
    expect(res.usage?.cacheReadInputTokens).toBe(10);
    expect(res.usage?.durationMs).toBe(1250);

    const echoed = JSON.parse(res.text || '{}') as {
      args: string[];
      home: string;
      custom: string;
      prompt: string;
    };
    expect(echoed.prompt).toBe('hello consolidation');
    expect(echoed.custom).toBe('ok');
    expect(echoed.home).toContain('agy-profiles');
    expect(echoed.home).toContain('profile_test_1234');
    expect(echoed.args).toContain('--disable-slash-commands');
    expect(echoed.args).toContain('gemini-4-neon-low');
    expect(echoed.args).not.toContain('--dangerously-skip-permissions');
  });

  test('returns null text on ERROR status', async () => {
    const fakeBin = createFakeAgy(`
      console.log(JSON.stringify({
        event: 'result',
        result: { status: 'ERROR', error: 'model failed', response: '' },
      }));
      process.exit(1);
    `);
    vi.stubEnv('HAPPYCLAW_AGY_BIN', fakeBin);

    const res = await agyQueryWithUsage('test', {
      model: 'gemini-4-neon-low',
      timeout: 10_000,
    });
    expect(res.text).toBeNull();
    expect(res.timedOut).toBeUndefined();
  });

  test('times out and kills stalled agy subprocess', async () => {
    const fakeBin = createFakeAgy(`
      setTimeout(() => {}, 30000);
    `);
    vi.stubEnv('HAPPYCLAW_AGY_BIN', fakeBin);

    const res = await agyQueryWithUsage('slow', {
      model: 'gemini-4-neon-low',
      timeout: 200,
    });
    expect(res.text).toBeNull();
    expect(res.timedOut).toBe(true);
  });
});

describe('mergeClaudeEnvConfig with agy global provider', () => {
  test('preserves runner and agyProfileId when workspace has no explicit auth or baseUrl', () => {
    const merged = mergeClaudeEnvConfig(
      {
        anthropicBaseUrl: '',
        anthropicAuthToken: '',
        anthropicApiKey: '',
        claudeCodeOauthToken: '',
        claudeOAuthCredentials: null,
        anthropicModel: 'gemini-4-neon-medium',
        runner: 'agy',
        agyProfileId: 'profile_12345678',
        updatedAt: null,
      },
      { anthropicModel: 'gemini-4-neon-low' },
    );
    expect(merged.runner).toBe('agy');
    expect(merged.agyProfileId).toBe('profile_12345678');
    expect(merged.anthropicModel).toBe('gemini-4-neon-low');
  });

  test('drops agy runner when workspace supplies explicit Anthropic credentials', () => {
    const merged = mergeClaudeEnvConfig(
      {
        anthropicBaseUrl: '',
        anthropicAuthToken: '',
        anthropicApiKey: '',
        claudeCodeOauthToken: '',
        claudeOAuthCredentials: null,
        anthropicModel: 'gemini-4-neon-medium',
        runner: 'agy',
        agyProfileId: 'profile_12345678',
        updatedAt: null,
      },
      { anthropicApiKey: 'sk-ant-test' },
    );
    expect(merged.runner).toBeUndefined();
    expect(merged.agyProfileId).toBeUndefined();
    expect(merged.anthropicApiKey).toBe('sk-ant-test');
  });
});
