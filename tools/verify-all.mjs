import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { auditCodeFile, runTypeCheckIfConfigured } from './harness-lib.mjs';

const REQUIRED_SPEC_FILES = [
  'AGENTS.md',
  '.agents/rule.md',
  '.agents/project.md',
  '.agents/schema.md',
  '.agents/command.md',
  '.agents/reference.md',
  '.agents/rules/project-harness.md',
];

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

function checkRequiredSpecs(workspaceRoot) {
  const missing = REQUIRED_SPEC_FILES.filter(
    (rel) => !fs.existsSync(path.join(workspaceRoot, rel))
  );
  if (missing.length > 0) {
    throw new Error(`Missing required spec files: ${missing.join(', ')}`);
  }
}

function runNpmScriptIfConfigured(workspaceRoot, scriptName) {
  const pkgPath = path.join(workspaceRoot, 'package.json');
  if (!fs.existsSync(pkgPath)) {
    return { ran: false, ok: true, output: '' };
  }
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const scriptCmd = pkg?.scripts?.[scriptName];
  if (!scriptCmd || scriptCmd.includes('no test specified')) {
    return { ran: false, ok: true, output: '' };
  }
  const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  try {
    const output = execFileSync(npmBin, ['run', scriptName], {
      cwd: workspaceRoot,
      encoding: 'utf8',
      stdio: 'pipe',
      shell: process.platform === 'win32',
    });
    return { ran: true, ok: true, output };
  } catch (err) {
    const combined = `${err.stdout || ''}\n${err.stderr || ''}`.trim();
    return { ran: true, ok: false, output: combined || `npm run ${scriptName} failed` };
  }
}

function main() {
  const workspaceRoot = path.resolve(import.meta.dirname, '..');
  checkRequiredSpecs(workspaceRoot);

  const codeFiles = [
    ...collectCodeFiles(path.join(workspaceRoot, 'src')),
    ...collectCodeFiles(path.join(workspaceRoot, 'tools')),
  ];
  const violations = codeFiles.flatMap((file) => auditCodeFile(workspaceRoot, file));
  if (violations.length > 0) {
    process.stderr.write(`Static audit violations:\n${violations.join('\n')}\n`);
    process.exitCode = 1;
    return;
  }

  const typeCheck = runTypeCheckIfConfigured(workspaceRoot);
  if (!typeCheck.ok) {
    process.stderr.write(`TypeScript check failed:\n${typeCheck.output}\n`);
    process.exitCode = 1;
    return;
  }

  const buildResult = runNpmScriptIfConfigured(workspaceRoot, 'build');
  if (!buildResult.ok) {
    process.stderr.write(`Build failed:\n${buildResult.output}\n`);
    process.exitCode = 1;
    return;
  }

  const testResult = runNpmScriptIfConfigured(workspaceRoot, 'test');
  if (!testResult.ok) {
    process.stderr.write(`Tests failed:\n${testResult.output}\n`);
    process.exitCode = 1;
    return;
  }

  process.stdout.write(
    `Verification passed (files=${codeFiles.length}, build=${buildResult.ran}, test=${testResult.ran}).\n`
  );
}

main();
