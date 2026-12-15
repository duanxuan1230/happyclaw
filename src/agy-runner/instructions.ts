import fs from 'node:fs';
import path from 'node:path';

const MAX_INSTRUCTION_FILE_BYTES = 64 * 1024;

export const AGY_REALTIME_PROGRESS_GUIDANCE = [
  '<!-- AGY Realtime Progress Delivery -->',
  '当你在同一轮次中启动后台任务（如异步 `run_command`、`schedule`、`invoke_subagent`）或长耗时操作，且需要立刻向用户同步阶段性进度时：',
  '- 请调用 `happyclaw` MCP 的 `send_message` 工具（`delivery_role: "progress"`）实时发送进度，不要依赖后台任务之后的普通文本输出（`agy` 的 `stream-json` 输出会按 `step_index` 顺序等待活跃后台任务结束，导致其后的文本被延迟到任务完成后才发出）。',
  '- 通过 `send_message(delivery_role: "progress")` 发送过进度后，不要再在同一轮里把同一段进度作为普通文本重复输出；待后台任务全部完成后再正常输出最终结论即可。',
].join('\n');

function readMarkdownBounded(filePath: string): string | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0) return null;
    const raw = fs.readFileSync(filePath, 'utf-8');
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (trimmed.length <= MAX_INSTRUCTION_FILE_BYTES) return trimmed;
    return `${trimmed.slice(0, MAX_INSTRUCTION_FILE_BYTES)}\n\n[...truncated]`;
  } catch {
    return null;
  }
}

function canonicalPath(filePath: string): string {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

/**
 * Collect HappyClaw's base instructions for a fresh `agy` session:
 *   1. Agent profile identityPrompt (if any)
 *   2. Session/global CLAUDE.md under CLAUDE_CONFIG_DIR (if any)
 *   3. Workspace CLAUDE.md and .claude/CLAUDE.md under cwd (if any)
 *
 * Files are deduplicated by realpath so symlinked layers are never injected twice.
 */
export function buildFreshSessionInstructions(options: {
  cwd: string;
  claudeConfigDir?: string;
  identityPrompt?: string;
  includeRealtimeProgressGuidance?: boolean;
}): string | undefined {
  const sections: string[] = [];
  const seenFiles = new Set<string>();

  if (options.identityPrompt?.trim()) {
    sections.push(options.identityPrompt.trim());
  }

  const candidates: Array<{ label: string; filePath: string }> = [];
  if (options.claudeConfigDir?.trim()) {
    candidates.push({
      label: 'Global/Session CLAUDE.md',
      filePath: path.join(options.claudeConfigDir.trim(), 'CLAUDE.md'),
    });
  }
  candidates.push(
    {
      label: 'Workspace CLAUDE.md',
      filePath: path.join(options.cwd, 'CLAUDE.md'),
    },
    {
      label: 'Workspace .claude/CLAUDE.md',
      filePath: path.join(options.cwd, '.claude', 'CLAUDE.md'),
    },
  );

  for (const candidate of candidates) {
    if (!fs.existsSync(candidate.filePath)) continue;
    const real = canonicalPath(candidate.filePath);
    if (seenFiles.has(real)) continue;
    seenFiles.add(real);

    const content = readMarkdownBounded(candidate.filePath);
    if (content) {
      sections.push(`<!-- ${candidate.label} -->\n${content}`);
    }
  }

  if (options.includeRealtimeProgressGuidance !== false) {
    sections.push(AGY_REALTIME_PROGRESS_GUIDANCE);
  }

  if (sections.length === 0) return undefined;
  return sections.join('\n\n---\n\n');
}
