#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const currentDir = process.cwd();

function findGitRoot(startPath) {
    let current = startPath;
    while (current !== path.parse(current).root) {
        if (fs.existsSync(path.join(current, '.git'))) {
            return current;
        }
        current = path.dirname(current);
    }
    return null;
}

const gitRoot = findGitRoot(currentDir);

if (!gitRoot) {
    console.error('Error: .git directory not found. Are you in a git repository?');
    process.exit(1);
}

const gitDir = path.join(gitRoot, '.git');
const hooksDir = path.join(gitDir, 'hooks');
const hookPath = path.join(hooksDir, 'post-commit');

if (!fs.existsSync(hooksDir)) {
    fs.mkdirSync(hooksDir, { recursive: true });
}

const hookContent = `#!/bin/bash
# Krusch Context Lakebase Auto-Sync
# Automatically synchronizes the repository to pg-git after every commit.

# Check if native snapshot script or pg-git-mcp is available
if [ -f "scripts/snapshot.js" ]; then
    echo "Backgrounding Krusch Context Lakebase sync..."
    (node "scripts/snapshot.js" . > .git/lakebase_sync.log 2>&1 &)
elif [ -f "node_modules/pg-git-mcp/scripts/sync_to_pg.js" ]; then
    echo "Backgrounding Krusch Context Lakebase sync..."
    (node "node_modules/pg-git-mcp/scripts/sync_to_pg.js" . > .git/lakebase_sync.log 2>&1 &)
else
    GLOBAL_SCRIPT="$(npm root -g)/pg-git-mcp/scripts/sync_to_pg.js"
    if [ -f "$GLOBAL_SCRIPT" ]; then
        echo "Backgrounding global Krusch Context Lakebase sync..."
        (node "$GLOBAL_SCRIPT" . > .git/lakebase_sync.log 2>&1 &)
    else
        echo "Krusch Context Auto-Sync skipped: snapshot engine not found."
    fi
fi
`;

const forceOverwrite = process.argv.slice(2).includes('--force');
const MANAGED_HOOK_MARKER = '# Krusch Context Lakebase Auto-Sync';

try {
    let existingStat = null;
    try {
        existingStat = fs.lstatSync(hookPath);
    } catch (statErr) {
        if (statErr?.code !== 'ENOENT') throw statErr;
    }

    if (existingStat) {
        let existingContent = '';
        if (existingStat.isFile() && !existingStat.isSymbolicLink()) {
            existingContent = fs.readFileSync(hookPath, 'utf8');
        }
        const isManagedHook = existingContent.includes(MANAGED_HOOK_MARKER);
        if (!isManagedHook && !forceOverwrite) {
            console.error(`Error: existing git post-commit hook at ${hookPath} is not Krusch-managed. Refusing to overwrite (re-run with --force to back up and replace).`);
            process.exit(1);
        }
        if (!isManagedHook && forceOverwrite) {
            const stamp = new Date().toISOString().replace(/[:.]/g, '-');
            let backupPath = `${hookPath}.backup.${stamp}`;
            let attempt = 0;
            while (fs.existsSync(backupPath)) {
                attempt += 1;
                backupPath = `${hookPath}.backup.${stamp}-${attempt}`;
            }
            if (existingStat.isFile() && !existingStat.isSymbolicLink()) {
                fs.copyFileSync(hookPath, backupPath, fs.constants.COPYFILE_EXCL);
                console.log(`Backed up existing post-commit hook to ${backupPath}`);
            } else {
                const target = existingStat.isSymbolicLink() ? fs.readlinkSync(hookPath) : '<non-regular-file>';
                console.warn(`Warning: existing post-commit hook at ${hookPath} is not a regular file (${target}); replacing due to --force.`);
                fs.unlinkSync(hookPath);
            }
        }
        fs.writeFileSync(hookPath, hookContent, { mode: 0o755 });
    } else {
        fs.writeFileSync(hookPath, hookContent, { flag: 'wx', mode: 0o755 });
    }
    console.log(`Successfully installed git post-commit hook at ${hookPath}`);
    console.log('Commits will now automatically sync your project to Lakebase in the background.');
} catch (error) {
    if (error?.code === 'EEXIST') {
        console.error(`Error: post-commit hook at ${hookPath} was created concurrently. Re-run with --force to back up and replace.`);
    } else {
        console.error('Error installing git hook:', error.message);
    }
    process.exit(1);
}
