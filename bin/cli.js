#!/usr/bin/env node

/**
 * @module cli
 * Command-line interface for krusch-context-mcp.
 * Supports:
 *   - `npx krusch-context-mcp init`: One-shot zero-Docker installation and setup.
 *   - `npx krusch-context-mcp health`: Operational diagnostics.
 *   - `npx krusch-context-mcp`: Launches MCP server on stdio.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);

const pkgMeta = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'package.json'), 'utf-8'));
const VERSION = pkgMeta.version;

// 0. Support matrix check: Node >=22.13.0 <23 || >=23.4.0 required for unflagged native node:sqlite (DatabaseSync)
const nodeVersion = process.versions.node;
const [majorVersion, minorVersion] = nodeVersion.split('.').map((n) => parseInt(n, 10));
const isSupportedNode =
    (majorVersion === 22 && minorVersion >= 13) ||
    (majorVersion === 23 && minorVersion >= 4) ||
    majorVersion > 23;
if (!isSupportedNode) {
    console.error(`\x1b[31m❌ Error: krusch-context-mcp v${VERSION} requires Node.js >=22.13.0 <23 || >=23.4.0 for unflagged native SQLite (node:sqlite).\x1b[0m`);
    console.error(`Current version: v${nodeVersion}. Please upgrade Node before running.`);
    process.exit(1);
}

const scriptName = process.argv[1] ? path.basename(process.argv[1]) : '';
const isDirectRun = process.argv[1] && (
    process.argv[1] === __filename || 
    scriptName === 'cli.js' || 
    scriptName === 'krusch-context-mcp'
);

export const CLI_SCRIPT_REGISTRY = Object.freeze({
    'benchmark-latency': '../scripts/benchmark_latency.js',
    'benchmark-memory': '../scripts/benchmark_memory_eval.js',
    'clear-embeddings': '../scripts/clear_sqlite_embeddings.js',
    'generate-docs': '../scripts/generate_docs.js',
    'install-git-hook': '../scripts/install_git_hook.js',
    'stress-consolidation': '../scripts/stress_test_consolidation.js'
});

export function resolveCliScriptPath(subcommand) {
    if (typeof subcommand !== 'string' || !Object.hasOwn(CLI_SCRIPT_REGISTRY, subcommand)) {
        throw new Error(`Unknown CLI script subcommand: '${subcommand}'. Available: ${Object.keys(CLI_SCRIPT_REGISTRY).join(', ')}`);
    }
    return path.resolve(__dirname, CLI_SCRIPT_REGISTRY[subcommand]);
}

async function loadCliEnv() {
    const { loadWorkspaceEnv } = await import('../src/text-utils.js');
    loadWorkspaceEnv(path.resolve(__dirname, '..'));
}

async function runCliServer() {
    await loadCliEnv();
    const { runServer } = await import('../src/index.js');
    await runServer();
}

function printHelp() {
    console.log(`krusch-context-mcp v${VERSION}

Usage:
  krusch-context-mcp                 Start the MCP server on stdio
  krusch-context-mcp init            Initialize local SQLite memory in the current project
  krusch-context-mcp health          Run storage, lineage, and drift diagnostics
  krusch-context-mcp script <name>   Run a repository utility script (source checkout only)
  krusch-context-mcp --version, -v   Print version and exit
  krusch-context-mcp --help, -h      Show this help message and exit

Scripts: ${Object.keys(CLI_SCRIPT_REGISTRY).join(', ')}`);
}

async function runCliScript(sub) {
    const scriptPath = resolveCliScriptPath(sub);
    if (!fs.existsSync(scriptPath)) {
        throw new Error(
            `Script '${sub}' (${path.basename(scriptPath)}) is not bundled in this npm install. Run it from a full source checkout of krusch-context-mcp.`
        );
    }
    await import(pathToFileURL(scriptPath).href);
}

if (isDirectRun) {
    const cmd = process.argv[2];
    if (cmd === '--help' || cmd === '-h' || cmd === 'help') {
        printHelp();
        process.exitCode = 0;
    } else if (cmd === '--version' || cmd === '-v' || cmd === 'version') {
        console.log(VERSION);
        process.exitCode = 0;
    } else if (cmd === 'init') {
        runInit().catch(err => {
            console.error('❌ Init error:', err.message);
            process.exitCode = 1;
        });
    } else if (cmd === 'health' || cmd === '--health') {
        runCliHealth().catch(err => {
            console.error('❌ Health check error:', err.message);
            process.exitCode = 1;
        });
    } else if (cmd === 'script') {
        const sub = process.argv[3];
        runCliScript(sub).catch(err => {
            console.error('❌ Script error:', err.message);
            process.exitCode = 1;
        });
    } else if (!cmd) {
        // Default: run MCP server
        runCliServer().catch(err => {
            console.error('❌ Server startup error:', err.message);
            process.exitCode = 1;
        });
    } else {
        console.error(`❌ Unknown command: '${cmd}'. Run 'krusch-context-mcp --help' for usage.`);
        process.exitCode = 1;
    }
}

export function resolveValidatedHomeDir(rawHome = process.env.HOME || process.env.USERPROFILE) {
    const candidate = typeof rawHome === 'string' ? rawHome.trim() : '';
    if (!candidate || candidate.includes('\0') || !path.isAbsolute(candidate)) {
        throw new Error(`Invalid HOME directory path: expected a non-empty existing absolute path, received '${candidate}'`);
    }
    const normalized = path.resolve(candidate);
    let stat;
    try {
        stat = fs.statSync(normalized);
    } catch {
        throw new Error(`HOME directory does not exist: '${normalized}'`);
    }
    if (!stat.isDirectory()) {
        throw new Error(`HOME path is not a directory: '${normalized}'`);
    }
    return normalized;
}

export function cleanStaleMcpSchemas(rawHome = process.env.HOME || process.env.USERPROFILE) {
    const homeDir = resolveValidatedHomeDir(rawHome);
    const mcpDirs = [
        path.join(homeDir, '.gemini', 'antigravity-ide', 'mcp', 'krusch-context-mcp'),
        path.join(homeDir, '.gemini', 'antigravity', 'mcp', 'krusch-context-mcp')
    ];

    const coreNames = new Set([
        'krusch_context_retrieve',
        'krusch_context_remember',
        'krusch_context_revise',
        'krusch_context_nudge',
        'krusch_context_health'
    ]);

    let cleaned = 0;
    for (const d of mcpDirs) {
        if (fs.existsSync(d)) {
            try {
                for (const file of fs.readdirSync(d)) {
                    if (file.endsWith('.json')) {
                        const name = file.replace('.json', '');
                        if (!coreNames.has(name)) {
                            fs.unlinkSync(path.join(d, file));
                            cleaned++;
                        }
                    }
                }
            } catch (err) {
                if (process.env.KRUSCH_DEBUG) {
                    console.warn(`[krusch-context] cleanStaleMcpSchemas warning (${d}): ${err.message}`);
                }
            }
        }
    }
    if (cleaned > 0) {
        console.log(`🧹 Cleaned ${cleaned} stale MCP tool schema files from local IDE cache.`);
    }
}

const SQLITE_MAGIC_HEADER = Buffer.from('SQLite format 3\0', 'ascii');

function isSqliteDatabaseFile(filePath) {
    const header = Buffer.alloc(SQLITE_MAGIC_HEADER.length);
    const fd = fs.openSync(filePath, 'r');
    try {
        const bytesRead = fs.readSync(fd, header, 0, header.length, 0);
        return bytesRead === SQLITE_MAGIC_HEADER.length && header.equals(SQLITE_MAGIC_HEADER);
    } finally {
        fs.closeSync(fd);
    }
}

function publishExclusiveFile(srcPath, dstPath) {
    try {
        fs.linkSync(srcPath, dstPath);
        return true;
    } catch (err) {
        if (err && err.code === 'EEXIST') {
            return false;
        }
        if (err && (err.code === 'EPERM' || err.code === 'ENOTSUP' || err.code === 'ENOSYS' || err.code === 'EXDEV')) {
            try {
                fs.copyFileSync(srcPath, dstPath, fs.constants.COPYFILE_EXCL);
                return true;
            } catch (copyErr) {
                if (copyErr && copyErr.code === 'EEXIST') {
                    return false;
                }
                throw copyErr;
            }
        }
        throw err;
    }
}

export function migrateLegacyDatabase(targetDir) {
    const agentDir = path.join(targetDir, '.agent');
    const legacyDb = path.join(agentDir, 'memory.db');
    const contextDb = path.join(agentDir, 'context.db');
    if (!fs.existsSync(legacyDb) || fs.existsSync(contextDb)) {
        return false;
    }

    const stat = fs.statSync(legacyDb);
    if (!stat.isFile() || stat.size === 0) {
        return false;
    }

    let tmpDbPath = null;
    try {
        if (isSqliteDatabaseFile(legacyDb)) {
            let openSqliteDbFn = null;
            try {
                const tk = require('@krusch/toolkit/sqlite');
                if (typeof tk?.openSqliteDb === 'function') openSqliteDbFn = tk.openSqliteDb;
            } catch {}
            if (!openSqliteDbFn) {
                try {
                    const localTk = path.resolve(__dirname, '..', '..', '..', 'lib', 'sqlite.js');
                    if (fs.existsSync(localTk)) {
                        const tk = require(localTk);
                        if (typeof tk?.openSqliteDb === 'function') openSqliteDbFn = tk.openSqliteDb;
                    }
                } catch {}
            }
            tmpDbPath = path.join(
                agentDir,
                `.context.db.migrate-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`
            );
            const srcDb = openSqliteDbFn
                ? openSqliteDbFn(legacyDb, { readOnly: true, wal: false, busyTimeout: 5000 }).db
                : new (require('node:sqlite').DatabaseSync)(legacyDb, { readOnly: true });
            try {
                const escapedTmp = tmpDbPath.replace(/'/g, "''");
                srcDb.exec(`VACUUM INTO '${escapedTmp}'`);
            } finally {
                try { srcDb.close(); } catch {}
            }
            return publishExclusiveFile(tmpDbPath, contextDb);
        }

        // Non-SQLite legacy placeholder file: copy exclusively without touching pre-existing sidecars.
        try {
            fs.copyFileSync(legacyDb, contextDb, fs.constants.COPYFILE_EXCL);
            return true;
        } catch (copyErr) {
            if (copyErr && copyErr.code === 'EEXIST') {
                return false;
            }
            throw copyErr;
        }
    } catch (err) {
        throw new Error(`Failed to migrate legacy database '${legacyDb}' to '${contextDb}': ${err.message}`, { cause: err });
    } finally {
        if (tmpDbPath) {
            for (const suffix of ['', '-wal', '-shm']) {
                try { fs.rmSync(`${tmpDbPath}${suffix}`, { force: true }); } catch {}
            }
        }
    }
}

async function runInit() {
    await loadCliEnv();
    const [
        { getHealthStats, addMemory },
        { closeSqliteDb },
        { getProjectDb, closeAllDatabases },
        { detectCurrentProject, findGitRoot }
    ] = await Promise.all([
        import('../src/memory-engine.js'),
        import('../src/storage-adapter.js'),
        import('../src/sqlite-engine.js'),
        import('../src/project-helper.js')
    ]);

    console.log(`\n🚀 Initializing Krusch Context MCP v${VERSION}...\n`);
    try {
        cleanStaleMcpSchemas();
    } catch (err) {
        console.warn(`⚠️ Skipping IDE MCP schema cleanup: ${err.message}`);
    }

    const cwd = process.cwd();
    const detectedRoot = findGitRoot(cwd);
    const isGit = Boolean(detectedRoot);
    const gitRoot = detectedRoot || cwd;
    if (!isGit && process.env.KRUSCH_DEBUG) {
        console.warn(`[krusch-context] Non-git directory fallback (${cwd})`);
    }

    const projectName = detectCurrentProject(gitRoot || cwd) || path.basename(gitRoot || cwd);
    console.log(`📁 Project detected: \x1b[36m${projectName}\x1b[0m ${isGit ? '(git repo)' : ''}`);

    // 1. Initialize local SQLite database (.agent/context.db) using single canonical handle
    const hasExplicitSqlitePath = typeof process.env.SQLITE_PATH === 'string' && process.env.SQLITE_PATH.trim().length > 0;
    const prevSqlitePath = process.env.SQLITE_PATH;
    const agentDir = path.join(gitRoot, '.agent');
    if (!hasExplicitSqlitePath) {
        if (!fs.existsSync(agentDir)) {
            fs.mkdirSync(agentDir, { recursive: true });
        }
        if (migrateLegacyDatabase(gitRoot)) {
            console.log(`📦 Migrated legacy database \x1b[33m.agent/memory.db\x1b[0m -> \x1b[32m.agent/context.db\x1b[0m`);
        }
    }

    let health = null;
    try {
        if (!hasExplicitSqlitePath) {
            process.env.SQLITE_PATH = path.join(agentDir, 'context.db');
        }
        const db = await getProjectDb(projectName);
        if (!db) {
            throw new Error(`Failed to initialize SQLite database for project '${projectName}'.`);
        }
        console.log(`💾 Local SQLite database initialized at \x1b[32m.agent/context.db\x1b[0m (zero-Docker default)`);

        // Ensure .agent/context.db*, any retained .agent/memory.db*, and .env are ignored in git
        const gitignorePath = path.join(gitRoot, '.gitignore');
        const gitignoreContent = fs.existsSync(gitignorePath)
            ? fs.readFileSync(gitignorePath, 'utf-8')
            : '';
        const gitignoreLines = new Set(
            gitignoreContent
                .split(/\r?\n/)
                .map((line) => line.trim())
                .filter((line) => line && !line.startsWith('#'))
        );
        const ignoresAgentDir = gitignoreLines.has('.agent/') || gitignoreLines.has('.agent');
        const missingIgnoreEntries = [];
        if (!gitignoreLines.has('.agent/context.db*') && !ignoresAgentDir) {
            missingIgnoreEntries.push('.agent/context.db*');
        }
        const hasLegacyFiles = fs.existsSync(path.join(agentDir, 'memory.db'))
            || fs.existsSync(path.join(agentDir, 'memory.db-wal'))
            || fs.existsSync(path.join(agentDir, 'memory.db-shm'));
        if (hasLegacyFiles && !gitignoreLines.has('.agent/memory.db*') && !ignoresAgentDir) {
            missingIgnoreEntries.push('.agent/memory.db*');
        }
        if (!gitignoreLines.has('.env')) {
            missingIgnoreEntries.push('.env');
        }
        if (missingIgnoreEntries.length > 0) {
            const prefix = gitignoreContent && !gitignoreContent.endsWith('\n') ? '\n' : '';
            const block = `${prefix}\n# Local Agent State & Secrets\n${missingIgnoreEntries.join('\n')}\n`;
            if (fs.existsSync(gitignorePath)) {
                fs.appendFileSync(gitignorePath, block);
            } else {
                fs.writeFileSync(gitignorePath, `# Local Agent State & Secrets\n${missingIgnoreEntries.join('\n')}\n`);
            }
            console.log(`🔒 Added \x1b[32m${missingIgnoreEntries.join(', ')}\x1b[0m to .gitignore`);
        }

        // 2. Write or update .env (detect existing keys via dotenv.parse to preserve `export KEY=val` syntax)
        const envPath = path.join(gitRoot, '.env');
        const envExists = fs.existsSync(envPath);
        let envContent = envExists ? fs.readFileSync(envPath, 'utf-8') : '';
        const existingEnvKeys = new Set(Object.keys(dotenv.parse(envContent)));

        const defaultVars = [
            { key: 'STORAGE_MODE', value: 'sqlite', aliases: ['STORAGE_MODE'] },
            { key: 'OLLAMA_URL', value: 'http://127.0.0.1:11434', aliases: ['OLLAMA_URL', 'OLLAMA_BASE_URL', 'OLLAMA_FLEET_URLS', 'OLLAMA_NODES'] },
            { key: 'EMBED_MODEL', value: 'snowflake-arctic-embed2', aliases: ['EMBED_MODEL', 'EMBEDDING_MODEL'] },
            { key: 'EMBED_DIMS', value: '1024', aliases: ['EMBED_DIMS', 'EMBEDDING_DIM'] }
        ];

        const missingLines = [];
        for (const { key, value, aliases } of defaultVars) {
            if (!aliases.some((alias) => existingEnvKeys.has(alias))) {
                missingLines.push(`${key}=${value}`);
            }
        }

        if (missingLines.length > 0 || !envExists) {
            const sep = envContent && !envContent.endsWith('\n') ? '\n' : '';
            const nextContent = missingLines.length > 0
                ? `${envContent}${sep}${missingLines.join('\n')}\n`
                : envContent;
            fs.writeFileSync(envPath, nextContent);
            console.log(`📝 Configuration written to \x1b[32m.env\x1b[0m`);
        }

        // 3. Seed starter project decision if empty
        const countRow = db.prepare(`SELECT count(*) as count FROM ide_agent_memory`).get();
        if (!countRow || countRow.count === 0) {
            try {
                await addMemory({
                    category: 'decision',
                    content: `Initialized Krusch Context MCP with SQLite local memory for project '${projectName}'.`,
                    project: projectName,
                    provenance: { author: 'human', confidence: 1.0 },
                    force: true
                });
                console.log(`🧠 Seeded initial project memory.`);
            } catch (err) {
                console.warn(`⚠️ Failed to seed initial project memory: ${err.message}`);
            }
        }

        // 4. Install agent operating protocol (AGENTS.md)
        const agentsPath = path.join(gitRoot, 'AGENTS.md');
        const templateAgentsPath = path.join(__dirname, '..', 'templates', 'AGENTS.md');
        let agentsStatus = 'missing';
        if (fs.existsSync(agentsPath)) {
            agentsStatus = 'present';
            console.log(`🤖 Agent operating protocol already present at \x1b[36mAGENTS.md\x1b[0m`);
        } else if (fs.existsSync(templateAgentsPath)) {
            fs.copyFileSync(templateAgentsPath, agentsPath);
            agentsStatus = 'seeded';
            console.log(`🤖 Agent operating protocol installed at \x1b[32mAGENTS.md\x1b[0m`);
        } else {
            console.warn(`⚠️ Agent operating protocol template not found at ${templateAgentsPath}; skipping AGENTS.md creation.`);
        }

        // 5. Run diagnostic health
        health = await getHealthStats({ project: projectName });
        console.log(`\n${health.content[0].text}\n`);

        // 6. Print copy-paste IDE configs
        console.log(`========================================================================`);
        console.log(`🎉 \x1b[32mReady! Copy and paste this into your IDE configuration:\x1b[0m\n`);

        console.log(`👉 \x1b[1mCursor\x1b[0m (.cursor/mcp.json):`);
        console.log(JSON.stringify({
            mcpServers: {
                "krusch-context": {
                    command: "npx",
                    args: ["-y", "krusch-context-mcp"]
                }
            }
        }, null, 2));

        console.log(`\n👉 \x1b[1mClaude Code\x1b[0m:`);
        console.log(`claude mcp add krusch-context npx krusch-context-mcp\n`);

        console.log(`👉 \x1b[1mClaude Desktop\x1b[0m (claude_desktop_config.json):`);
        console.log(JSON.stringify({
            mcpServers: {
                "krusch-context": {
                    command: "npx",
                    args: ["-y", "krusch-context-mcp"]
                }
            }
        }, null, 2));

        if (agentsStatus === 'seeded') {
            console.log(`💡 \x1b[36mAgent Protocol\x1b[0m: AGENTS.md has been seeded in your project root.`);
        } else if (agentsStatus === 'present') {
            console.log(`💡 \x1b[36mAgent Protocol\x1b[0m: existing AGENTS.md preserved in your project root.`);
        } else {
            console.log(`💡 \x1b[36mAgent Protocol\x1b[0m: AGENTS.md template was unavailable; configure manually if needed.`);
        }
        console.log(`   Optional IDE rules are also available in templates/.cursorrules and templates/CLAUDE.md.\n`);
        console.log(`========================================================================\n`);

        if (health?.isError || health?.stats?.dbAvailable === false) {
            process.exitCode = 1;
        }
    } finally {
        if (!hasExplicitSqlitePath) {
            if (prevSqlitePath === undefined) delete process.env.SQLITE_PATH;
            else process.env.SQLITE_PATH = prevSqlitePath;
        }
        try { closeAllDatabases(); } catch {}
        try { closeSqliteDb(); } catch {}
    }
}

async function runCliHealth() {
    await loadCliEnv();
    const [
        { getHealthStats },
        { closeSqliteDb },
        { closeAllDatabases },
        { detectCurrentProject }
    ] = await Promise.all([
        import('../src/memory-engine.js'),
        import('../src/storage-adapter.js'),
        import('../src/sqlite-engine.js'),
        import('../src/project-helper.js')
    ]);
    try {
        const projectName = detectCurrentProject();
        const health = await getHealthStats({ project: projectName });
        console.log(health.content[0].text);
        if (health?.isError || health?.stats?.dbAvailable === false) {
            process.exitCode = 1;
        }
    } finally {
        try { closeAllDatabases(); } catch {}
        try { closeSqliteDb(); } catch {}
    }
}

