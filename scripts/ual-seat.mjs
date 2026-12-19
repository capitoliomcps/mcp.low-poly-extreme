import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

export async function readExit() {
  const reader = fileURLToPath(new URL('./ual_seat.py', import.meta.url));
  try {
    const { stdout } = await promisify(execFile)(process.env.LOW_POLY_PYTHON || 'python3',
      ['-B', reader], { encoding: 'buffer', timeout: 15000 });
    return stdout;
  } catch (error) {
    const message = error.stderr?.toString().trim();
    throw Error(message?.startsWith('Sitting_Exit:') ? message : 'Sitting_Exit: provedor Python indisponível.');
  }
}
