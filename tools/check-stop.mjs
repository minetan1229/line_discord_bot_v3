import {
  auditCodeFile,
  isAuditableCodeFile,
  isProtectedWorkspaceFile,
  listGitChangedFiles,
  parseHookPayload,
  resolveWorkspaceRoot,
  runTypeCheckIfConfigured,
} from './harness-lib.mjs';

function allowStop() {
  process.stdout.write('{}');
}

function blockStop(reason) {
  process.stdout.write(JSON.stringify({ decision: 'continue', reason }));
}

async function main() {
  if (!process.argv.includes('--hook')) {
    allowStop();
    return;
  }
  const payload = await parseHookPayload();
  if (!payload) {
    allowStop();
    return;
  }

  if (payload.continuationActive || payload.terminationReason !== 'NO_TOOL_CALL') {
    allowStop();
    return;
  }

  const workspaceRoot = resolveWorkspaceRoot(payload);
  const changedFiles = listGitChangedFiles(workspaceRoot);
  if (changedFiles.length === 0) {
    allowStop();
    return;
  }

  const protectedTouched = changedFiles.filter((file) =>
    isProtectedWorkspaceFile(workspaceRoot, file)
  );
  if (protectedTouched.length > 0) {
    blockStop(`保護対象ファイルが変更されています: ${protectedTouched.join(', ')}`);
    return;
  }

  const codeFiles = changedFiles.filter((file) => isAuditableCodeFile(workspaceRoot, file));
  if (codeFiles.length === 0) {
    allowStop();
    return;
  }

  const violations = codeFiles.flatMap((file) => auditCodeFile(workspaceRoot, file));
  const typeCheck = runTypeCheckIfConfigured(workspaceRoot);

  if (violations.length > 0 || !typeCheck.ok) {
    const parts = [];
    if (violations.length > 0) {
      parts.push(`規約違反:\n${violations.join('\n')}`);
    }
    if (!typeCheck.ok) {
      parts.push(`型検査エラー:\n${typeCheck.output}`);
    }
    blockStop(parts.join('\n\n'));
    return;
  }

  allowStop();
}

main();
