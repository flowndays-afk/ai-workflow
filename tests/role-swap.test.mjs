import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

for (const [FORMAT, RISK] of [['sha1', 'R2'], ['sha256', 'R3']]) {
  test(`paired exchange, stale claims, failed atomic push and escalation (${FORMAT}, ${RISK})`, () => {
    execFileSync('sh', ['tests/role-swap.sh', resolve('core/handshake.sh')], {
      env: { ...process.env, FORMAT, RISK }, stdio: 'pipe',
    });
  });
}
