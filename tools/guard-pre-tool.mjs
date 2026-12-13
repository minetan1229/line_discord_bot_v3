import path from 'node:path';
import {
  isInsideDirectory,
  isProtectedWorkspaceFile,
  parseHookPayload,
  resolveWorkspaceRoot,
} from './harness-lib.mjs';

function extractTargetPath(payload) {
  const args = payload?.toolCall?.args || {};
  return args.Path || args.path || args.TargetFile || '';
}

function respond(decision, reason) {
  const out = reason ? { decision, reason } : { decision };
  process.stdout.write(JSON.stringify(out));
}

async function main() {
  if (!process.argv.includes('--hook')) {
    respond('allow');
    return;
  }
  const payload = await parseHookPayload();
  if (!payload) {
    respond('allow');
    return;
  }

  const workspaceRoot = resolveWorkspaceRoot(payload);
  const rawTarget = extractTargetPath(payload);
  if (!rawTarget) {
    respond('allow');
    return;
  }

  const resolvedTarget = path.isAbsolute(rawTarget)
    ? path.resolve(rawTarget)
    : path.resolve(workspaceRoot, rawTarget);

  if (!isInsideDirectory(workspaceRoot, resolvedTarget)) {
    respond('deny', `Workspace 外への編集は禁止されています: ${rawTarget}`);
    return;
  }

  if (isProtectedWorkspaceFile(workspaceRoot, resolvedTarget)) {
    respond('deny', `保護対象ファイルの編集は禁止されています: ${rawTarget}`);
    return;
  }

  respond('allow');
}

main();
