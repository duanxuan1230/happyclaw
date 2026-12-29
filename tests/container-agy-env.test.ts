import { describe, expect, it } from 'vitest';
import { buildContainerArgs } from '../src/container-runner.js';

describe('buildContainerArgs (agy container env loading)', () => {
  it('sources /workspace/env-dir/env before launching agy-runner', () => {
    const args = buildContainerArgs(
      [
        {
          hostPath: '/tmp/env-dir',
          containerPath: '/workspace/env-dir',
          readonly: true,
        },
      ],
      'happyclaw-test-agy',
      'Asia/Shanghai',
      undefined,
      undefined,
      'happyclaw-agent:latest',
      null,
      { model: 'gemini-4-neon-medium', effort: 'medium' },
    );

    const cmdIdx = args.indexOf('-c');
    expect(cmdIdx).toBeGreaterThan(-1);
    const shellCmd = args[cmdIdx + 1];
    expect(shellCmd).toContain(
      'if [ -f /workspace/env-dir/env ]; then set -a; . /workspace/env-dir/env; set +a; fi;',
    );
    expect(shellCmd).toContain('CLAUDE_CONFIG_DIR=/home/node/.claude');
    expect(shellCmd).toContain(
      'exec runuser -u node -- node /opt/happyclaw-host-dist/agy-runner/index.js < /tmp/input.json',
    );
  });
});
