/**
 * @module project-helper
 * Utilities for automatic project scope resolution and worktree freshness checks.
 */

import fs from 'node:fs';
import path from 'node:path';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';

export const MAX_PROJECT_NAME_LENGTH = 128;

/**
 * Validates an explicit project identifier against length, traversal, separator, and wildcard rules.
 * Empty/null/undefined values are allowed here to signal default/global scope.
 * @param {unknown} project
 * @returns {boolean}
 */
export function isValidExplicitProjectName(project) {
  if (project === undefined || project === null || project === '') return true;
  if (typeof project !== 'string') return false;
  if (project.length > MAX_PROJECT_NAME_LENGTH) return false;
  const trimmed = project.trim();
  if (!trimmed || trimmed !== project || trimmed.length > MAX_PROJECT_NAME_LENGTH) return false;
  if (
    trimmed.includes('\0') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('%')
  ) {
    return false;
  }
  if (trimmed === '.' || trimmed === '..') return false;
  const sanitized = trimmed.replace(/[^a-zA-Z0-9_\-\.]/g, '');
  if (!sanitized || sanitized === '.' || sanitized === '..') return false;
  return true;
}

/**
 * Throws McpError(InvalidParams) when an explicit project identifier is invalid.
 * @param {unknown} project
 */
export function assertValidExplicitProject(project) {
  if (project !== undefined && project !== null && !isValidExplicitProjectName(project)) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `Invalid project identifier '${String(project)}'. Project names must be <= ${MAX_PROJECT_NAME_LENGTH} characters, have no leading or trailing whitespace, and must not be '.', '..', empty whitespace, or contain path separators or '%' wildcards.`
    );
  }
}

/**
 * Walks up parent directories from startDir to locate the nearest .git root.
 * Pure node:fs implementation (zero child_process / shell invocations).
 * @param {string} [startDir=process.cwd()]
 * @returns {string|null}
 */
export function findGitRoot(startDir = process.cwd()) {
  try {
    let curr = path.resolve(startDir);
    while (true) {
      if (fs.existsSync(path.join(curr, '.git'))) {
        return curr;
      }
      const parent = path.dirname(curr);
      if (parent === curr) {
        return null;
      }
      curr = parent;
    }
  } catch (_) {
    return null;
  }
}

/**
 * Resolves the actual git metadata directory (handling both standard .git dirs and worktree .git files).
 * @param {string} gitRoot
 * @returns {string|null}
 */
function resolveGitDir(gitRoot) {
  try {
    const gitPath = path.join(gitRoot, '.git');
    const stat = fs.statSync(gitPath);
    if (stat.isDirectory()) {
      return gitPath;
    }
    if (stat.isFile()) {
      const content = fs.readFileSync(gitPath, 'utf8').trim();
      if (content.startsWith('gitdir:')) {
        return path.resolve(gitRoot, content.slice(7).trim());
      }
    }
  } catch (_) {}
  return null;
}

/**
 * Reads `[extensions] objectFormat` from the git repository config (handling worktree commondir).
 * @param {string} gitDir
 * @returns {string|null}
 */
function readGitObjectFormat(gitDir) {
  try {
    let configDir = gitDir;
    const commondirPath = path.join(gitDir, 'commondir');
    if (fs.existsSync(commondirPath)) {
      const commonRel = fs.readFileSync(commondirPath, 'utf8').trim();
      if (commonRel) {
        configDir = path.resolve(gitDir, commonRel);
      }
    }
    const configPath = path.join(configDir, 'config');
    if (!fs.existsSync(configPath)) return null;
    const raw = fs.readFileSync(configPath, 'utf8');
    let inExtensions = false;
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
      if (trimmed.startsWith('[')) {
        inExtensions = /^\[extensions\]\s*(?:[#;].*)?$/i.test(trimmed);
        continue;
      }
      if (inExtensions) {
        const match = trimmed.match(/^objectformat\s*=\s*(?:"([^"]*)"|([^\s#;]+))(?:\s*(?:[#;].*)?)?$/i);
        if (match) return (match[1] ?? match[2]).trim().toLowerCase();
      }
    }
  } catch (_) {}
  return null;
}

/**
 * Automatically detects the active project name from environment, git-root package.json, or git root.
 * @param {string} [cwd=process.cwd()]
 * @returns {string|null} Detected project name
 */
export function detectCurrentProject(cwd = process.cwd()) {
  if (process.env.ACTIVE_PROJECT && process.env.ACTIVE_PROJECT.trim()) {
    return process.env.ACTIVE_PROJECT.trim();
  }
  if (process.env.KRUSCH_PROJECT && process.env.KRUSCH_PROJECT.trim()) {
    return process.env.KRUSCH_PROJECT.trim();
  }

  // 1. Resolve git root first so subdirectories resolve identical project identity
  const gitRoot = findGitRoot(cwd);

  // 2. Try package.json at gitRoot (or cwd when outside a git repo)
  try {
    const pkgPath = path.resolve(gitRoot || cwd, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const raw = fs.readFileSync(pkgPath, 'utf8');
      const pkg = JSON.parse(raw);
      if (pkg && typeof pkg.name === 'string' && pkg.name.trim()) {
        return pkg.name.trim().replace(/^@[^/]+\//, '');
      }
    }
  } catch (_) {}

  // 3. Fallback to git top-level directory basename
  if (gitRoot) {
    return path.basename(gitRoot);
  }

  // 4. Fallback to folder basename
  try {
    const base = path.basename(path.resolve(cwd));
    if (base && base !== '.' && base !== '/') {
      return base;
    }
  } catch (_) {}

  return null;
}

/**
 * Checks the git working tree for uncommitted or modified tracked files by inspecting
 * the binary .git/index header/entries directly via node:fs (zero shell / child_process calls).
 * Supports Git index v2/v3 with SHA-1 object format; returns `{ isDirty: null, unknown: true }`
 * on unsupported index versions/formats or `{ isDirty: null, unavailable: true }` when unreadable.
 * @param {string} [cwd=process.cwd()]
 * @returns {{isDirty: boolean|null, modifiedCount: number, message: string|null, unknown?: boolean, unavailable?: boolean}}
 */
export function getWorktreeStatus(cwd = process.cwd()) {
  try {
    const gitRoot = findGitRoot(cwd);
    if (!gitRoot) {
      return { isDirty: null, modifiedCount: 0, message: null, unavailable: true };
    }
    const gitDir = resolveGitDir(gitRoot);
    if (!gitDir) {
      return { isDirty: null, modifiedCount: 0, message: null, unavailable: true };
    }
    const objectFormat = readGitObjectFormat(gitDir);
    if (objectFormat && objectFormat !== 'sha1') {
      return { isDirty: null, modifiedCount: 0, message: null, unknown: true };
    }
    const indexPath = path.join(gitDir, 'index');
    if (!fs.existsSync(indexPath)) {
      return { isDirty: null, modifiedCount: 0, message: null, unavailable: true };
    }

    const buf = fs.readFileSync(indexPath);
    if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'DIRC') {
      return { isDirty: null, modifiedCount: 0, message: null, unavailable: true };
    }

    const version = buf.readUInt32BE(4);
    if (version !== 2 && version !== 3) {
      return { isDirty: null, modifiedCount: 0, message: null, unknown: true };
    }
    const TRAILER_BYTES = 20; // Mandatory SHA-1 index checksum trailer for v2/v3
    if (buf.length < 12 + TRAILER_BYTES) {
      return { isDirty: null, modifiedCount: 0, message: null, unavailable: true };
    }
    const contentEnd = buf.length - TRAILER_BYTES;
    const entryCount = buf.readUInt32BE(8);
    let offset = 12;
    let count = 0;

    let i = 0;
    for (; i < entryCount; i++) {
      if (offset + 62 > contentEnd) {
        return { isDirty: null, modifiedCount: 0, message: null, unavailable: true };
      }
      const entryStart = offset;
      const mtimeSec = buf.readUInt32BE(offset + 8);
      const mtimeNsec = buf.readUInt32BE(offset + 12);
      const mode = buf.readUInt32BE(offset + 24);
      const size = buf.readUInt32BE(offset + 36);
      const flags = buf.readUInt16BE(offset + 60);
      const extended = version === 3 && (flags & 0x4000) !== 0;
      const nameStart = offset + (extended ? 64 : 62);
      if (nameStart >= contentEnd) {
        return { isDirty: null, modifiedCount: 0, message: null, unavailable: true };
      }
      const extFlags = extended ? buf.readUInt16BE(offset + 62) : 0;
      const isSkipWorktree = (extFlags & 0x4000) !== 0;
      let nameEnd = nameStart;
      while (nameEnd < contentEnd && buf[nameEnd] !== 0) {
        nameEnd++;
      }
      if (nameEnd >= contentEnd) {
        return { isDirty: null, modifiedCount: 0, message: null, unavailable: true };
      }
      const entryLen = (nameEnd - entryStart + 8) & ~7;
      const nextOffset = entryStart + entryLen;
      if (nextOffset > contentEnd) {
        return { isDirty: null, modifiedCount: 0, message: null, unavailable: true };
      }
      const fileType = mode & 0o170000;
      // Skip gitlink (submodule) entries
      if (fileType !== 0o160000) {
        const isGitSymlink = fileType === 0o120000;
        const relPath = buf.toString('utf8', nameStart, nameEnd);
        const fullPath = path.join(gitRoot, relPath);
        try {
          const fstat = fs.lstatSync(fullPath, { bigint: true });
          const isFsSymlink = fstat.isSymbolicLink();
          if (isFsSymlink !== isGitSymlink) {
            count++;
          } else {
            const fsSize = Number(fstat.size & 0xffffffffn);
            const fsMtimeSec = Number((fstat.mtimeNs / 1000000000n) & 0xffffffffn);
            const fsMtimeNsec = Number(fstat.mtimeNs % 1000000000n);
            const sizeDiff = fsSize !== size;
            const mtimeDiff = fsMtimeSec !== mtimeSec || (mtimeNsec !== 0 && fsMtimeNsec !== mtimeNsec);
            if (sizeDiff || mtimeDiff) {
              count++;
            }
          }
        } catch (err) {
          if (!isSkipWorktree || err?.code !== 'ENOENT') {
            count++;
          }
        }
      }
      offset = nextOffset;
    }

    if (count === 0) {
      return { isDirty: false, modifiedCount: 0, message: null };
    }

    return {
      isDirty: true,
      modifiedCount: count,
      message: `⚠️ ${count} uncommitted or modified file(s) in working tree.`
    };
  } catch (_) {
    return { isDirty: null, modifiedCount: 0, message: null, unavailable: true };
  }
}
