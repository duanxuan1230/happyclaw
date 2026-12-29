/**
 * Lightweight, isolated one-shot query wrapper for the official `agy` CLI.
 * Mirrors `sdkQueryWithUsage` so host-side short queries (workspace memory
 * consolidation, auto-title, /recall, etc.) work seamlessly when an AGY
 * connection (`runner === 'agy'`) is selected.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

import { normalizeKabooTokenUsage } from '../kaboo-pricing.js';
import { logger } from '../logger.js';
import type { UsagePayload } from '../usage-service.js';
import { DEFAULT_AGY_MODEL, resolveAgyBinary } from './models.js';
import { resolveAgyProfileHomeDir } from './oauth.js';
import {
  formatAgyUserEvent,
  type AgyResultPayload,
  type AgyStreamEvent,
} from './protocol.js';

const EFFORT_SUFFIX_RE = /-(low|medium|high|xhigh|max)$/i;

export interface AgyQueryOptions {
  /** Only the selected connection's environment is trusted on the host. */
  customEnv?: Record<string, string>;
  model?: string;
  effort?: 'low' | 'medium';
  agyProfileId?: string;
  timeout?: number;
}

export interface AgyQueryResult {
  text: string | null;
  usage: UsagePayload | null;
  model: string | null;
  timedOut?: boolean;
}

export function normalizeAgyQueryModel(raw?: string | null): string {
  const cleaned = raw?.trim().replace(/\[1m\]$/i, '').trim();
  return cleaned || DEFAULT_AGY_MODEL;
}

export function buildAgyQueryUsage(
  result: AgyResultPayload | undefined,
  servedModel: string | null,
): UsagePayload | null {
  const raw = result?.usage;
  if (!raw) return null;

  const tokens = normalizeKabooTokenUsage({
    inputTokens: raw.input_tokens,
    outputTokens: raw.output_tokens,
    cacheReadInputTokens: raw.cache_read_tokens ?? 0,
    cacheCreationInputTokens: 0,
    reasoningTokens: raw.thinking_tokens,
  });
  // `agy` reports `output_tokens` inclusive of `thinking_tokens`, while
  // HappyClaw quota and pricing treat output and reasoning as separate buckets.
  tokens.reasoningTokens = Math.min(tokens.reasoningTokens, tokens.outputTokens);
  tokens.outputTokens -= tokens.reasoningTokens;

  if (!Object.values(tokens).some(Boolean)) return null;

  const modelName = servedModel || 'unknown';
  const durationMs = Math.max(
    0,
    Math.round((result?.duration_seconds ?? 0) * 1000),
  );
  const numTurns = Math.max(1, result?.num_turns ?? 1);

  return {
    ...tokens,
    costUSD: 0,
    durationMs,
    numTurns,
    modelUsage: {
      [modelName]: {
        ...tokens,
        costUSD: 0,
      },
    },
  };
}

/**
 * Run an isolated, metered one-shot text query via `agy --input-format stream-json
 * --output-format stream-json --no-server`.
 *
 * Intentionally omits `--dangerously-skip-permissions` and runs inside an empty
 * temporary directory so untrusted prompt data cannot invoke destructive tools.
 */
export async function agyQueryWithUsage(
  prompt: string,
  opts: AgyQueryOptions = {},
): Promise<AgyQueryResult> {
  const requestedModel = normalizeAgyQueryModel(opts.model);
  const timeout = opts.timeout ?? 60_000;
  if (timeout <= 0) {
    return { text: null, model: requestedModel, usage: null, timedOut: true };
  }

  const agyBin = resolveAgyBinary();
  const profileHome = resolveAgyProfileHomeDir(opts.agyProfileId);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...(opts.customEnv ?? {}),
  };
  if (profileHome) {
    env.HOME = profileHome;
  }

  const args = [
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--disable-slash-commands',
    '--model',
    requestedModel,
  ];
  if (opts.effort && !EFFORT_SUFFIX_RE.test(requestedModel)) {
    args.push('--effort', opts.effort);
  }

  let dir: string | undefined;
  let child: ChildProcess | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let servedModel = requestedModel;
  let resultPayload: AgyResultPayload | undefined;

  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'happyclaw-agy-query-'));
    const realDir = fs.realpathSync(dir);

    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };

      child = spawn(agyBin, args, {
        cwd: realDir,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      timer = setTimeout(() => {
        timedOut = true;
        try {
          child?.kill('SIGTERM');
        } catch {
          // ignore
        }
        killTimer = setTimeout(() => {
          try {
            child?.kill('SIGKILL');
          } catch {
            // ignore
          }
          finish();
        }, 2_000);
        killTimer.unref?.();
      }, timeout);

      let stderrTail = '';
      child.stderr?.on('data', (chunk: Buffer | string) => {
        stderrTail = (stderrTail + chunk.toString('utf-8')).slice(-400);
      });

      const rl = child.stdout
        ? readline.createInterface({ input: child.stdout })
        : null;
      rl?.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        try {
          const event = JSON.parse(trimmed) as AgyStreamEvent;
          if (event.event === 'init' && event.init?.model?.trim()) {
            servedModel = event.init.model.trim();
          } else if (event.event === 'result' && event.result) {
            resultPayload = event.result;
          }
        } catch {
          // ignore non-JSON progress lines
        }
      });

      child.on('error', (err) => {
        rl?.close();
        logger.warn(
          { err: err.message?.slice(0, 200) },
          'agyQueryWithUsage spawn failed',
        );
        finish();
      });

      child.on('close', (code) => {
        rl?.close();
        if (!timedOut && code !== 0 && !resultPayload) {
          logger.warn(
            { code, stderr: stderrTail.trim().slice(0, 200) },
            'agyQueryWithUsage exited without result',
          );
        }
        finish();
      });

      child.stdin?.on('error', () => {
        // ignore EPIPE if agy exits early
      });
      child.stdin?.end(formatAgyUserEvent(prompt));
    });
  } catch (err) {
    if (!timedOut) {
      logger.warn(
        { err: (err as Error).message?.slice(0, 200) },
        'agyQueryWithUsage failed',
      );
    }
  } finally {
    if (timer) clearTimeout(timer);
    if (killTimer) clearTimeout(killTimer);
    if (dir) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        logger.warn('agyQueryWithUsage temporary directory cleanup failed');
      }
    }
  }

  const text =
    !timedOut && resultPayload?.status === 'SUCCESS'
      ? resultPayload.response?.trim() || null
      : null;

  return {
    text,
    model: servedModel,
    usage: buildAgyQueryUsage(resultPayload, servedModel),
    ...(timedOut ? { timedOut: true } : {}),
  };
}
