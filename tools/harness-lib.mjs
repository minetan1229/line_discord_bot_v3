import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export async function readStdinText() {
  if (process.stdin.isTTY) {
    return '';
  }
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function parseHookPayload() {
  const raw = (await readStdinText()).trim();
  if (!raw) {
    return null;
  }
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function resolveWorkspaceRoot(payload) {
  if (payload && Array.isArray(payload.workspacePaths) && payload.workspacePaths[0]) {
    return path.resolve(payload.workspacePaths[0]);
  }
  if (payload && payload.cwd) {
    return path.resolve(payload.cwd);
  }
  return path.resolve(import.meta.dirname, '..');
}

export function isInsideDirectory(parentDir, targetPath) {
  const relative = path.relative(path.resolve(parentDir), path.resolve(targetPath));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export function toPosixRelative(workspaceRoot, targetPath) {
  return path.relative(path.resolve(workspaceRoot), path.resolve(targetPath)).split(path.sep).join('/');
}

export function isProtectedWorkspaceFile(workspaceRoot, targetPath) {
  const rel = toPosixRelative(workspaceRoot, targetPath).toLowerCase();
  return rel === 'agents.md' || rel === '.agents/rule.md' || rel === '.env';
}

export function isAuditableCodeFile(workspaceRoot, targetPath) {
  const rel = toPosixRelative(workspaceRoot, targetPath);
  const inTargetDir = rel.startsWith('src/') || rel.startsWith('tools/');
  const ext = path.extname(rel).toLowerCase();
  return inTargetDir && (ext === '.ts' || ext === '.tsx' || ext === '.js' || ext === '.mjs');
}

function isRegexStart(prevNonSpace) {
  return !prevNonSpace || '(=,:;[!&|?{};\n'.includes(prevNonSpace);
}

function scanNonStringCodeIssues(source) {
  const issues = [];
  let line = 1;
  let state = 'code';
  let prevNonSpace = '';
  let charClass = false;

  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    const next = source[i + 1] || '';

    if (ch === '\n') {
      if (state === 'line_comment') {
        state = 'code';
      }
      line++;
      continue;
    }

    if (state === 'line_comment') {
      continue;
    }

    if (state === 'block_comment') {
      if (ch === '*' && next === '/') {
        state = 'code';
        i++;
      }
      continue;
    }

    if (state === 'single' || state === 'double' || state === 'template') {
      if (ch === '\\') {
        i++;
        continue;
      }
      const quote = state === 'single' ? "'" : state === 'double' ? '"' : '`';
      if (ch === quote) {
        state = 'code';
        prevNonSpace = quote;
      }
      continue;
    }

    if (state === 'regex') {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === '[') {
        charClass = true;
        continue;
      }
      if (ch === ']') {
        charClass = false;
        continue;
      }
      if (ch === '/' && !charClass) {
        state = 'code';
        prevNonSpace = '/';
      }
      continue;
    }

    if (ch === "'") {
      state = 'single';
      continue;
    }
    if (ch === '"') {
      state = 'double';
      continue;
    }
    if (ch === '`') {
      state = 'template';
      continue;
    }

    if (ch === '/' && next === '/') {
      issues.push(`L${line}: line comment is forbidden`);
      state = 'line_comment';
      i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      issues.push(`L${line}: block comment is forbidden`);
      state = 'block_comment';
      i++;
      continue;
    }
    if (ch === '/' && isRegexStart(prevNonSpace)) {
      state = 'regex';
      charClass = false;
      continue;
    }

    if (!/\s/.test(ch)) {
      prevNonSpace = ch;
    }
  }

  return issues;
}

function scanPlaceholderAndPathIssues(source, relPath) {
  const issues = [];
  const lines = source.split(/\r?\n/);
  const winDrivePattern = /(?:['"`])[A-Za-z]:\\(?:Users|Program Files|Desktop|Documents|home)/i;
  const unixHomePattern = /(?:['"`])\/(?:Users|home)\/[^/\s'"`]+/;
  const placeholderPattern = /\b(?:TODO|FIXME|XXX)\b|throw\s+new\s+Error\(\s*['"`](?:not implemented|unimplemented|stub|dummy)/i;
  const suppressPattern = /@(?:ts-ignore|ts-nocheck|ts-expect-error)\b|eslint-disable/;
  const emptyCatchPattern = /catch\s*(?:\([^)]*\))?\s*\{\s*\}/;

  for (let idx = 0; idx < lines.length; idx++) {
    const lineText = lines[idx];
    const lineNumber = idx + 1;
    if (placeholderPattern.test(lineText) && relPath !== 'tools/harness-lib.mjs') {
      issues.push(`L${lineNumber}: placeholder or unimplemented marker found`);
    }
    if (suppressPattern.test(lineText) && relPath !== 'tools/harness-lib.mjs') {
      issues.push(`L${lineNumber}: type/lint suppression directive is forbidden`);
    }
    if (emptyCatchPattern.test(lineText) && relPath !== 'tools/harness-lib.mjs') {
      issues.push(`L${lineNumber}: empty catch block is forbidden`);
    }
    if (winDrivePattern.test(lineText) || unixHomePattern.test(lineText)) {
      issues.push(`L${lineNumber}: hardcoded user/OS path found`);
    }
  }

  return issues;
}

function scanProjectArchitectureIssues(source, relPath) {
  if (!relPath.startsWith('src/')) {
    return [];
  }
  const issues = [];
  const lines = source.split(/\r?\n/);

  for (let idx = 0; idx < lines.length; idx++) {
    const lineText = lines[idx];
    const lineNumber = idx + 1;

    if (/(?:['"`])(?:data\/)?(?:li|gr)\.json(?:['"`])/i.test(lineText)) {
      issues.push(`L${lineNumber}: legacy JSON state file reference is forbidden (use SQLite)`);
    }
    if (/qrcode\.toFile\b|toFile\s*\(/i.test(lineText) && /qr/i.test(relPath + lineText)) {
      issues.push(`L${lineNumber}: writing QR PNG to disk is forbidden (keep buffer in memory)`);
    }
    if (/(?:writeFile|appendFile|createWriteStream)[^;\n]*['"`][^'"`]*\.env['"`]/i.test(lineText)) {
      issues.push(`L${lineNumber}: runtime .env modification is forbidden (use SQLite settings)`);
    }
    if (relPath.startsWith('src/discord/') && /better-sqlite3/.test(lineText)) {
      issues.push(`L${lineNumber}: src/discord/ must not import better-sqlite3 directly`);
    }
    if (/(?:spawn|execFile|exec)\w*\s*\(\s*['"`]python3?['"`]/i.test(lineText)) {
      issues.push(`L${lineNumber}: spawning Python runtime is forbidden (pure TypeScript runtime)`);
    }
    if (relPath.startsWith('src/fivesim/') && /['"`]thailand['"`]/i.test(lineText)) {
      issues.push(`L${lineNumber}: 5sim country must be hongkong, not thailand`);
    }
  }

  return issues;
}

export function auditCodeFile(workspaceRoot, filePath) {
  const absPath = path.resolve(workspaceRoot, filePath);
  if (!fs.existsSync(absPath)) {
    return [];
  }
  const relPath = toPosixRelative(workspaceRoot, absPath);
  const source = fs.readFileSync(absPath, 'utf8');
  return [
    ...scanNonStringCodeIssues(source),
    ...scanPlaceholderAndPathIssues(source, relPath),
    ...scanProjectArchitectureIssues(source, relPath),
  ].map((msg) => `${relPath}:${msg}`);
}

export function runTypeCheckIfConfigured(workspaceRoot) {
  const tsconfigPath = path.join(workspaceRoot, 'tsconfig.json');
  if (!fs.existsSync(tsconfigPath)) {
    return { ok: true, output: '' };
  }
  const localTsc = path.join(
    workspaceRoot,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'tsc.cmd' : 'tsc'
  );
  if (!fs.existsSync(localTsc)) {
    return { ok: true, output: '' };
  }
  try {
    execFileSync(localTsc, ['--noEmit'], {
      cwd: workspaceRoot,
      encoding: 'utf8',
      stdio: 'pipe',
      shell: process.platform === 'win32',
    });
    return { ok: true, output: '' };
  } catch (err) {
    const combined = `${err.stdout || ''}\n${err.stderr || ''}`.trim();
    return { ok: false, output: combined || 'tsc --noEmit failed' };
  }
}

export function listGitChangedFiles(workspaceRoot) {
  try {
    const out = execFileSync('git', ['status', '--porcelain'], {
      cwd: workspaceRoot,
      encoding: 'utf8',
      stdio: 'pipe',
    });
    return out
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0)
      .map((line) => line.slice(3).trim().replace(/^"|"$/g, '').split(' -> ').pop());
  } catch {
    return [];
  }
}
