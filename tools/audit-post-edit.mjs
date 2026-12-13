import fs from 'node:fs';
import path from 'node:path';
import {
  auditCodeFile,
  isAuditableCodeFile,
  parseHookPayload,
  resolveWorkspaceRoot,
  runTypeCheckIfConfigured,
} from './harness-lib.mjs';

function collectCodeFiles(dirPath, acc = []) {
  if (!fs.existsSync(dirPath)) {
    return acc;
  }
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      collectCodeFiles(fullPath, acc);
    } else if (/\.(ts|tsx|js|mjs)$/i.test(entry.name)) {
      acc.push(fullPath);
    }
  }
  return acc;
}

function runCliAudit(args) {
  const workspaceRoot = path.resolve(import.meta.dirname, '..');
  const targets = args.length > 0
    ? args.map((p) => path.resolve(workspaceRoot, p))
    : [
        ...collectCodeFiles(path.join(workspaceRoot, 'src')),
        ...collectCodeFiles(path.join(workspaceRoot, 'tools')),
      ];

  const violations = targets.flatMap((file) => auditCodeFile(workspaceRoot, file));
  const typeCheck = runTypeCheckIfConfigured(workspaceRoot);

  if (violations.length > 0 || !typeCheck.ok) {
    if (violations.length > 0) {
      process.stderr.write(`${violations.join('\n')}\n`);
    }
    if (!typeCheck.ok) {
      process.stderr.write(`${typeCheck.output}\n`);
    }
    process.exitCode = 1;
    return;
  }

  process.stdout.write(`Audit passed (${targets.length} files checked).\n`);
}

function runHookAudit(payload) {
  const workspaceRoot = resolveWorkspaceRoot(payload);
  const rawTarget = payload?.toolCall?.args?.Path || payload?.toolCall?.args?.path || '';
  if (!rawTarget || !isAuditableCodeFile(workspaceRoot, rawTarget)) {
    process.stdout.write('{}');
    return;
  }

  const violations = auditCodeFile(workspaceRoot, rawTarget);
  const typeCheck = runTypeCheckIfConfigured(workspaceRoot);
  const messages = [];

  if (violations.length > 0) {
    messages.push(`Static rule violations:\n${violations.join('\n')}`);
  }
  if (!typeCheck.ok) {
    messages.push(`TypeScript check failed:\n${typeCheck.output}`);
  }

  if (messages.length === 0) {
    process.stdout.write('{}');
    return;
  }

  process.stdout.write(
    JSON.stringify({
      overwriteResult: `[HARNESS AUDIT FAILED]\n${messages.join('\n\n')}`,
    })
  );
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--hook')) {
    const payload = await parseHookPayload();
    if (payload) {
      runHookAudit(payload);
    } else {
      process.stdout.write('{}');
    }
    return;
  }
  runCliAudit(args);
}

main();
