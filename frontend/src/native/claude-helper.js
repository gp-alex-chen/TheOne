import { renameSession, deleteSession, getSessionMessages, query } from '@anthropic-ai/claude-agent-sdk';
import { spawn } from 'node:child_process';
import { readClaudeQuota } from './claude-quota-query.js';
import { exportConversationMessages, latestAssistantExcerpt } from './review-excerpt.js';

async function runQuota({ executable, cwd }) {
  const abortController = new AbortController();
  const timer = setTimeout(() => abortController.abort(), 15_000);
  process.stdin.resume();
  process.stdin.on('end', () => abortController.abort());
  try {
    // Go releases this gate only after the helper joins its Windows job.
    await new Promise((resolve, reject) => {
      process.stdin.once('data', resolve);
      abortController.signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
    });
    const result = await readClaudeQuota(
      query,
      executable,
      cwd,
      abortController,
      ({ command, args, cwd: childCwd, env, signal }) => {
        const child = spawn(command, args, {
          cwd: childCwd,
          env,
          signal,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        child.stderr.resume();
        return child;
      },
    );
    process.stdout.write(JSON.stringify(result) + '\n');
  } finally {
    clearTimeout(timer);
    process.stdin.pause();
  }
}

async function main() {
  const payload = JSON.parse(process.argv[2]);
  const { operation = 'rename', sessionId, title, dir } = payload;
  if (operation === 'quota') {
    await runQuota(payload);
    return;
  }
  // Offline session APIs only; reading, export, rename and delete never create a query.
  if (operation === 'read') {
    const messages = await getSessionMessages(sessionId, { dir });
    process.stdout.write(JSON.stringify(latestAssistantExcerpt(messages)) + '\n');
    return;
  }
  if (operation === 'export') {
    const messages = await getSessionMessages(sessionId, { dir });
    process.stdout.write(JSON.stringify(exportConversationMessages(messages)) + '\n');
    return;
  }
  if (operation === 'delete') {
    await deleteSession(sessionId, { dir });
    process.stdout.write(JSON.stringify({ sessionId, deleted: true }) + '\n');
    return;
  }
  if (operation !== 'rename') throw new Error('Unknown session mutation');
  await renameSession(sessionId, title, { dir });
  process.stdout.write(JSON.stringify({ sessionId, title, renamed: true }) + '\n');
}

main().catch((error) => {
  let isQuota = false;
  try {
    isQuota = JSON.parse(process.argv[2]).operation === 'quota';
  } catch {}
  process.stderr.write((isQuota ? 'Claude quota control unavailable' : String(error.message || error)) + '\n');
  process.exitCode = 1;
});
