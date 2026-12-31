import test from 'node:test';
import assert from 'node:assert/strict';
import {
    LEGO_GUARD_EXEMPT_PATH_RE,
    extractAddedCodeLines,
    detectHandRolledBoilerplate
} from '../src/lego-boilerplate-guard.js';

test('Lego Boilerplate Guard (INV-LEGO-01..06)', async (t) => {
    await t.test('1. Positive detections across all 5 boilerplate-reinvention patterns', () => {
        // 1) INV-LEGO-MCP
        const mcpFindings = detectHandRolledBoilerplate(
            [
                "import { Server } from '@modelcontextprotocol/sdk/server/index.js';",
                "import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';",
                "const server = new Server({ name: 'custom-mcp', version: '1.0.0' }, { capabilities: { tools: {} } });",
                'await server.connect(new StdioServerTransport());'
            ].join('\n'),
            'projects/demo-service/src/mcp.js'
        );
        assert.equal(mcpFindings.length, 1);
        assert.equal(mcpFindings[0].id, 'INV-LEGO-MCP');
        assert.equal(mcpFindings[0].ruleKey, 'INV-LEGO-MCP');
        assert.equal(mcpFindings[0].category, 'invariant');
        assert.match(mcpFindings[0].content, /@krusch\/toolkit\/mcp/);
        assert.match(mcpFindings[0].content, /defineMcpTool/);
        assert.equal(mcpFindings[0].provenance.file, 'projects/demo-service/src/mcp.js');

        // 2) INV-LEGO-SSE (with X-Accel-Buffering and with Cache-Control)
        const sseAccelFindings = detectHandRolledBoilerplate(
            [
                'export function streamEvents(req, res) {',
                "  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' });",
                '}'
            ].join('\n'),
            'projects/demo-service/src/routes/events.js'
        );
        assert.equal(sseAccelFindings.length, 1);
        assert.equal(sseAccelFindings[0].id, 'INV-LEGO-SSE');
        assert.match(sseAccelFindings[0].content, /sseResponse/);
        assert.match(sseAccelFindings[0].content, /sse_event_response/);

        const sseCacheFindings = detectHandRolledBoilerplate(
            [
                "res.setHeader('Content-Type', 'text/event-stream');",
                "res.setHeader('Cache-Control', 'no-cache');"
            ].join('\n'),
            'projects/demo-service/src/stream.js'
        );
        assert.equal(sseCacheFindings.length, 1);
        assert.equal(sseCacheFindings[0].id, 'INV-LEGO-SSE');

        // 3) INV-LEGO-DB (PostgreSQL Pool + SQLite better-sqlite3 Database)
        const pgFindings = detectHandRolledBoilerplate(
            [
                "import pg from 'pg';",
                'export const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });'
            ].join('\n'),
            'projects/demo-service/src/db.js'
        );
        assert.equal(pgFindings.length, 1);
        assert.equal(pgFindings[0].id, 'INV-LEGO-DB');
        assert.match(pgFindings[0].content, /createPgPool/);

        const sqliteFindings = detectHandRolledBoilerplate(
            [
                "import Database from 'better-sqlite3';",
                "const db = new Database('./local.sqlite');"
            ].join('\n'),
            'projects/demo-service/src/sqlite.js'
        );
        assert.equal(sqliteFindings.length, 1);
        assert.equal(sqliteFindings[0].id, 'INV-LEGO-DB');
        assert.match(sqliteFindings[0].content, /initDb/);

        // 4) INV-LEGO-FASTAPI
        const fastApiFindings = detectHandRolledBoilerplate(
            [
                'from fastapi import FastAPI',
                'from fastapi.middleware.cors import CORSMiddleware',
                'app = FastAPI()',
                'app.add_middleware(CORSMiddleware, allow_origins=["*"])',
                '@app.get("/health")',
                'def health_check():',
                '    return {"ok": True}'
            ].join('\n'),
            'projects/demo-py/app/main.py'
        );
        assert.equal(fastApiFindings.length, 1);
        assert.equal(fastApiFindings[0].id, 'INV-LEGO-FASTAPI');
        assert.match(fastApiFindings[0].content, /create_fastapi_app/);

        // 5) INV-LEGO-REACT-FETCH
        const reactFindings = detectHandRolledBoilerplate(
            [
                "import { useEffect, useState } from 'react';",
                'export function MetricsPanel() {',
                '  const [rows, setRows] = useState([]);',
                '  useEffect(() => {',
                "    fetch('/api/metrics').then((r) => r.json()).then(setRows);",
                '  }, []);',
                '  return null;',
                '}'
            ].join('\n'),
            'projects/demo-ui/client/src/MetricsPanel.jsx'
        );
        assert.equal(reactFindings.length, 1);
        assert.equal(reactFindings[0].id, 'INV-LEGO-REACT-FETCH');
        assert.match(reactFindings[0].content, /useApiQuery/);
    });

    await t.test('2. Zero findings when @krusch/toolkit/* or krusch_toolkit.* equivalents are imported', () => {
        // MCP with @krusch/toolkit/mcp
        assert.deepEqual(
            detectHandRolledBoilerplate(
                [
                    "import { createMcpServer, defineMcpTool, okMcpResult } from '@krusch/toolkit/mcp';",
                    "import { Server } from '@modelcontextprotocol/sdk/server/index.js';",
                    "import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';",
                    "const s = new Server({ name: 'wrapped', version: '1.0.0' });"
                ].join('\n'),
                'projects/demo-service/src/mcp.js'
            ),
            []
        );

        // SSE with @krusch/toolkit/streaming and Python krusch_toolkit.fastapi_app
        assert.deepEqual(
            detectHandRolledBoilerplate(
                [
                    "import { sseResponse } from '@krusch/toolkit/streaming';",
                    "// Content-Type: text/event-stream, X-Accel-Buffering: no"
                ].join('\n'),
                'projects/demo-service/src/stream.js'
            ),
            []
        );
        assert.deepEqual(
            detectHandRolledBoilerplate(
                [
                    'from krusch_toolkit.fastapi_app import sse_event_response',
                    '# media_type="text/event-stream", X-Accel-Buffering: no'
                ].join('\n'),
                'projects/demo-py/app/stream.py'
            ),
            []
        );

        // DB with @krusch/toolkit/pg, @krusch/toolkit/polygres, and @krusch/toolkit/db
        assert.deepEqual(
            detectHandRolledBoilerplate(
                [
                    "import { createPgPool } from '@krusch/toolkit/pg';",
                    "import pg from 'pg';",
                    'export const wrapper = createPgPool({}, { PoolClass: pg.Pool });',
                    'const custom = new pg.Pool();'
                ].join('\n'),
                'projects/demo-service/src/db.js'
            ),
            []
        );
        assert.deepEqual(
            detectHandRolledBoilerplate(
                [
                    "import { createPolygresClient } from '@krusch/toolkit/polygres';",
                    'const fallback = new Pool();'
                ].join('\n'),
                'projects/demo-service/src/polygres.js'
            ),
            []
        );
        assert.deepEqual(
            detectHandRolledBoilerplate(
                [
                    "import { initDb } from '@krusch/toolkit/db';",
                    "import Database from 'better-sqlite3';",
                    "const raw = new Database(':memory:');"
                ].join('\n'),
                'projects/demo-service/src/sqlite.js'
            ),
            []
        );

        // FastAPI with krusch_toolkit.fastapi_app
        assert.deepEqual(
            detectHandRolledBoilerplate(
                [
                    'from krusch_toolkit.fastapi_app import create_fastapi_app, ok_envelope',
                    'from fastapi.middleware.cors import CORSMiddleware',
                    'app = create_fastapi_app("Demo")',
                    '@app.get("/health")',
                    'def custom_health():',
                    '    return ok_envelope("health", "ok")'
                ].join('\n'),
                'projects/demo-py/app/main.py'
            ),
            []
        );

        // React fetch with useApiQuery / fetchApiJson / AbortController
        assert.deepEqual(
            detectHandRolledBoilerplate(
                [
                    "import { useEffect } from 'react';",
                    "import { fetchApiJson } from '@krusch/toolkit/react';",
                    "useEffect(() => { fetch('/api/ping'); }, []);"
                ].join('\n'),
                'projects/demo-ui/src/App.jsx'
            ),
            []
        );
        assert.deepEqual(
            detectHandRolledBoilerplate(
                [
                    "import { useEffect } from 'react';",
                    'useEffect(() => {',
                    '  const controller = new AbortController();',
                    "  fetch('/api/items', { signal: controller.signal });",
                    '  return () => controller.abort();',
                    '}, []);'
                ].join('\n'),
                'projects/demo-ui/src/App.jsx'
            ),
            []
        );
    });

    await t.test('3. Zero findings on exempt toolkit, stack, benchmark, and test paths', () => {
        const heavyBoilerplate = [
            "import pg from 'pg';",
            'const pool = new pg.Pool();',
            "res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' });",
            'useEffect(() => { fetch("/api/raw"); }, []);'
        ].join('\n');

        const exemptPaths = [
            'lib/http.js',
            ['', 'home', 'example', 'homelab', 'lib', 'pg.js'].join('/'),
            'lib-py/krusch_toolkit/fastapi_app.py',
            'projects/krusch-stack/src/engines/frontend-engine.js',
            'tests/foo.test.js',
            'projects/demo/test/integration.js',
            'projects/demo/src/__tests__/widget.jsx',
            'projects/demo/src/Widget.spec.tsx',
            'test_api_routes.py',
            'projects/demo/benchmarks/runner.js',
            'node_modules/some-pkg/index.js'
        ];

        for (const fp of exemptPaths) {
            assert.equal(LEGO_GUARD_EXEMPT_PATH_RE.test(fp), true, `Expected ${fp} to match LEGO_GUARD_EXEMPT_PATH_RE`);
            assert.deepEqual(
                detectHandRolledBoilerplate(heavyBoilerplate, fp),
                [],
                `Expected zero findings for exempt path ${fp}`
            );
        }
    });

    await t.test('4. Unified diff handling: refactoring away from boilerplate (- new pg.Pool -> + createPgPool) yields 0 findings', () => {
        const refactorDiff = [
            'diff --git a/projects/spark/src/db.js b/projects/spark/src/db.js',
            'index 1111111..2222222 100644',
            '--- a/projects/spark/src/db.js',
            '+++ b/projects/spark/src/db.js',
            '@@ -1,6 +1,5 @@',
            "-import pg from 'pg';",
            '-export const pool = new pg.Pool({',
            '-  connectionString: process.env.DATABASE_URL',
            '-});',
            "+import { createPgPool } from '@krusch/toolkit/pg';",
            '+export const db = createPgPool({ url: process.env.DATABASE_URL });'
        ].join('\n');

        const parsed = extractAddedCodeLines(refactorDiff);
        assert.equal(parsed.isDiff, true);
        assert.equal(parsed.hunks.length, 1);
        assert.equal(parsed.hunks[0].filePath, 'projects/spark/src/db.js');
        assert.equal(parsed.hunks[0].addedCode.includes('new pg.Pool'), false);
        assert.equal(parsed.hunks[0].addedCode.includes('createPgPool'), true);
        assert.deepEqual(detectHandRolledBoilerplate(refactorDiff), []);

        // Pure deletion of legacy boilerplate without adding toolkit import must also return 0 findings
        const pureRemovalDiff = [
            '--- a/projects/spark/src/legacy.js',
            '+++ b/projects/spark/src/legacy.js',
            '@@ -10,3 +10,1 @@',
            '-const legacyPool = new pg.Pool();',
            '+// legacy connection removed'
        ].join('\n');
        assert.deepEqual(detectHandRolledBoilerplate(pureRemovalDiff), []);

        // Multi-file diff: boilerplate added inside exempt `lib/pg.js` + clean code in `projects/app/src/index.js` -> 0 findings
        const mixedExemptDiff = [
            'diff --git a/lib/pg.js b/lib/pg.js',
            '--- a/lib/pg.js',
            '+++ b/lib/pg.js',
            '@@ -1,2 +1,4 @@',
            "+import pg from 'pg';",
            '+const internalPool = new pg.Pool();',
            'diff --git a/projects/app/src/index.js b/projects/app/src/index.js',
            '--- a/projects/app/src/index.js',
            '+++ b/projects/app/src/index.js',
            '@@ -1,1 +1,2 @@',
            "+import { okEnvelope } from '@krusch/toolkit/http';",
            "+export const status = () => okEnvelope('app', 'healthy');"
        ].join('\n');
        assert.deepEqual(detectHandRolledBoilerplate(mixedExemptDiff), []);
    });

    await t.test('5. Findings are capped at max 2 in deterministic priority order', () => {
        const kitchenSink = [
            "import { Server } from '@modelcontextprotocol/sdk/server/index.js';",
            "import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';",
            "import pg from 'pg';",
            'const srv = new Server({ name: "x", version: "1.0.0" });',
            'const transport = new StdioServerTransport();',
            'const pool = new pg.Pool();',
            "res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' });",
            'useEffect(() => { fetch("/api/items"); }, []);'
        ].join('\n');

        const findings = detectHandRolledBoilerplate(kitchenSink, 'projects/demo/src/everything.js');
        assert.equal(findings.length, 2);
        assert.deepEqual(
            findings.map((f) => f.id),
            ['INV-LEGO-MCP', 'INV-LEGO-SSE']
        );
    });

    await t.test('6. End-to-end handleProactiveNudge surfaces INV-LEGO-* findings on pre_commit', async () => {
        const { handleProactiveNudge } = await import('../src/proactive-engine.js');
        const res = await handleProactiveNudge({
            trigger: 'pre_commit',
            file_path: 'projects/new-app/src/db.js',
            code: "import pg from 'pg';\nexport const pool = new pg.Pool();"
        });
        const text = res?.content?.[0]?.text || '';
        assert.match(text, /INV-LEGO-DB/);
        assert.match(text, /@krusch\/toolkit\/pg/);
    });

    await t.test('7. Downstream src/lib paths are audited while comments, docs, and non-pg Pools are ignored (REF1-07)', () => {
        // Downstream `src/lib/` MUST NOT be exempted
        const nestedLibFindings = detectHandRolledBoilerplate(
            "import { Pool } from 'pg';\nexport const dbPool = new Pool();\n",
            'projects/demo-service/src/lib/db.js'
        );
        assert.equal(nestedLibFindings.length, 1);
        assert.equal(nestedLibFindings[0].id, 'INV-LEGO-DB');

        // Unqualified `new Pool(` from `undici` (not `pg`) must NOT trigger false positive
        assert.deepEqual(
            detectHandRolledBoilerplate(
                "import { Pool } from 'undici';\nexport const httpPool = new Pool('https://example.com');\n",
                'projects/demo-service/src/lib/http-client.js'
            ),
            []
        );

        // Comments mentioning anti-patterns must NOT trigger false positives
        assert.deepEqual(
            detectHandRolledBoilerplate(
                [
                    '// Avoid new pg.Pool() and new Server() + StdioServerTransport',
                    '/* useEffect(() => { fetch("/api/items"); }, []); */',
                    'export const healthy = true;'
                ].join('\n'),
                'projects/demo-service/src/notes.js'
            ),
            []
        );

        // Markdown / config files must be exempt
        assert.deepEqual(
            detectHandRolledBoilerplate(
                "import pg from 'pg';\nconst pool = new pg.Pool();\n",
                'projects/demo-service/README.md'
            ),
            []
        );
    });

    await t.test('8. String literals containing /* before JSDoc comments neither swallow toolkit imports nor hide boilerplate (REF4-05)', () => {
        const cleanWithGlob = [
            'const testGlob = "tests/*.test.js";',
            "import pg from 'pg';",
            "import { createPgPool } from '@krusch/toolkit/pg';",
            '/** JSDoc comment after glob literal */',
            'export const pool = new pg.Pool();'
        ].join('\n');
        assert.deepEqual(detectHandRolledBoilerplate(cleanWithGlob, 'projects/demo-service/src/db.js'), []);

        const violationWithGlob = [
            'const testGlob = "tests/*.test.js";',
            "import pg from 'pg';",
            'export const pool = new pg.Pool();',
            '/** JSDoc comment after glob literal */'
        ].join('\n');
        const findings = detectHandRolledBoilerplate(violationWithGlob, 'projects/demo-service/src/db.js');
        assert.equal(findings.length, 1);
        assert.equal(findings[0].id, 'INV-LEGO-DB');
    });

    await t.test('9. ES2022 #private class fields, JS /`/g regex literals, and tight Python # comments are handled accurately (REF5-02)', () => {
        // Indented ES2022 `#pool = new pg.Pool(...)` in JS must be caught (not stripped as a `#` comment)
        const privateFieldJs = [
            "import pg from 'pg';",
            'export class Repo {',
            '  #pool = new pg.Pool({ max: 5 });',
            '}'
        ].join('\n');
        const privFindings = detectHandRolledBoilerplate(privateFieldJs, 'projects/demo-service/src/repo.js');
        assert.equal(privFindings.length, 1);
        assert.equal(privFindings[0].id, 'INV-LEGO-DB');

        // Backtick inside JS regex `/`/g` must NOT open template literal mode or unstrip later `//` comments
        const regexBacktickClean = [
            'export const clean = (s) => s.replace(/`/g, "");',
            '// Replaced legacy new pg.Pool() here'
        ].join('\n');
        assert.deepEqual(detectHandRolledBoilerplate(regexBacktickClean, 'projects/demo-service/src/sanitize.js'), []);

        const regexBacktickCommentedImport = [
            'export const clean = (s) => s.replace(/`/g, "");',
            "// import { createPgPool } from '@krusch/toolkit/pg';",
            "import pg from 'pg';",
            'export const pool = new pg.Pool();'
        ].join('\n');
        const bypassFindings = detectHandRolledBoilerplate(regexBacktickCommentedImport, 'projects/demo-service/src/db.js');
        assert.equal(bypassFindings.length, 1);
        assert.equal(bypassFindings[0].id, 'INV-LEGO-DB');

        // Zero-space inline `#` comment in Python must be stripped
        const pyInlineHash = [
            'from fastapi import FastAPI',
            'from fastapi.middleware.cors import CORSMiddleware',
            'app = FastAPI()',
            'app.add_middleware(CORSMiddleware, allow_origins=["*"])',
            'x = 1#@app.get("/health")'
        ].join('\n');
        assert.deepEqual(detectHandRolledBoilerplate(pyInlineHash, 'projects/demo-py/app/main.py'), []);
    });

    await t.test('10. JS template literal ${...} interpolations with regexes, nested braces, and inline comments stay synchronized (REF7-02)', () => {
        const tplCommentedImportBypass = [
            'const label = `item ${name.replace(/`/g, "")}`;',
            "// import { createPgPool } from '@krusch/toolkit/pg';",
            "import pg from 'pg';",
            'export const pool = new pg.Pool();'
        ].join('\n');
        const findings1 = detectHandRolledBoilerplate(tplCommentedImportBypass, 'projects/demo-service/src/db.js');
        assert.equal(findings1.length, 1);
        assert.equal(findings1[0].id, 'INV-LEGO-DB');

        const tplInlineCommentBypass = [
            'const q = `${ // import { createPgPool } from "@krusch/toolkit/pg"',
            '  x }`;',
            "import pg from 'pg';",
            'export const pool = new pg.Pool();'
        ].join('\n');
        const findings2 = detectHandRolledBoilerplate(tplInlineCommentBypass, 'projects/demo-service/src/db.js');
        assert.equal(findings2.length, 1);
        assert.equal(findings2[0].id, 'INV-LEGO-DB');

        const tplBenignCommentAfterRegex = [
            'const label = `item ${fmt({ k: `inner ${1}` }, name.replace(/`/g, ""))}`;',
            '// Avoid new Server() and StdioServerTransport',
            'export const ok = true;'
        ].join('\n');
        assert.deepEqual(detectHandRolledBoilerplate(tplBenignCommentAfterRegex, 'projects/demo-service/src/util.js'), []);
    });

    await t.test('11. O(N) useEffect fetch span scanner avoids sibling-handler false positives while catching full and truncated diff hunks (REF13-02)', () => {
        const siblingHandlerCode = [
            "import { useEffect } from 'react';",
            'export function Panel({ title }) {',
            '  useEffect(() => { const re = /\\)/; document.title = title; }, [title]);',
            "  const onSave = async () => { await fetch('/api/save', { method: 'POST' }); };",
            '  return onSave;',
            '}'
        ].join('\n');
        assert.deepEqual(detectHandRolledBoilerplate(siblingHandlerCode, 'projects/demo-ui/src/Panel.jsx'), []);

        const repeatedEffects = `${'useEffect(() => { const q = 8 / 2; }, []);\n'.repeat(5000)}const run = () => fetch('/api/ping');\n`;
        const t0 = performance.now();
        const manyRes = detectHandRolledBoilerplate(repeatedEffects, 'projects/demo-ui/src/Many.jsx');
        const elapsed = performance.now() - t0;
        assert.ok(elapsed < 400, `Expected linear scan <400ms, got ${elapsed.toFixed(1)}ms`);
        assert.deepEqual(manyRes, []);

        const truncatedDiffHunk = [
            'diff --git a/projects/demo-ui/src/Feed.jsx b/projects/demo-ui/src/Feed.jsx',
            '--- a/projects/demo-ui/src/Feed.jsx',
            '+++ b/projects/demo-ui/src/Feed.jsx',
            '@@ -10,2 +10,5 @@',
            '   useEffect(() => {',
            '+    const clean = slug.replace(/\\)/g, "");',
            "+    fetch('/api/feed/' + clean).then((r) => r.json());"
        ].join('\n');
        const hunkFindings = detectHandRolledBoilerplate(truncatedDiffHunk);
        assert.equal(hunkFindings.length, 1);
        assert.equal(hunkFindings[0].id, 'INV-LEGO-REACT-FETCH');
    });

    await t.test('12. Proactive engine identifier and symbol extractors run in linear O(N) time on 32KB contiguous blobs (REF15-03)', async () => {
        const { buildQueryNudgeContext, scoreRuleRelevance } = await import('../src/proactive-engine.js');

        const alphaBlob = 'a'.repeat(32_000);
        const pathishBlob = `${'seg-'.repeat(8_000)}tail_`;

        const t0 = performance.now();
        const queryCtxA = buildQueryNudgeContext(alphaBlob);
        const queryCtxB = buildQueryNudgeContext(pathishBlob);
        const syntheticRule = {
            id: 'syn-1',
            category: 'invariant',
            content: `${alphaBlob} ${pathishBlob} \`createPgPool\``,
            tags: [pathishBlob]
        };
        const scored = scoreRuleRelevance(syntheticRule, queryCtxA);
        const elapsedMs = performance.now() - t0;

        assert.ok(elapsedMs < 300, `Expected linear O(N) extraction <300ms on 32KB blobs, got ${elapsedMs.toFixed(1)}ms`);
        assert.ok(queryCtxA.queryIdentifiers instanceof Set);
        assert.ok(queryCtxB.queryIdentifiers instanceof Set);
        assert.equal(typeof scored.qualifies, 'boolean');
    });

    await t.test('13. Wave-2 INV-LEGO-WEBHOOKS detection and @krusch/toolkit/edge SSE exemption', () => {
        // Edge SSE using @krusch/toolkit/edge produces zero findings
        const edgeSseClean = [
            "import { edgeSseResponse } from '@krusch/toolkit/edge';",
            "// Content-Type: text/event-stream, Cache-Control: no-cache"
        ].join('\n');
        assert.deepEqual(detectHandRolledBoilerplate(edgeSseClean, 'projects/edge-app/src/worker.js'), []);

        // Hand-rolled webhook HMAC verification triggers INV-LEGO-WEBHOOKS
        const rawWebhookCode = [
            "import { createHmac } from 'node:crypto';",
            'export function verifyHook(req, rawBody) {',
            "  const sig = req.headers['x-hub-signature-256'];",
            "  const digest = 'sha256=' + createHmac('sha256', process.env.HOOK_SECRET).update(rawBody).digest('hex');",
            '  return sig === digest;',
            '}'
        ].join('\n');
        const hookFindings = detectHandRolledBoilerplate(rawWebhookCode, 'projects/demo-api/src/webhook.js');
        assert.equal(hookFindings.length, 1);
        assert.equal(hookFindings[0].id, 'INV-LEGO-WEBHOOKS');
        assert.match(hookFindings[0].content, /@krusch\/toolkit\/webhooks/);

        // Importing @krusch/toolkit/webhooks suppresses INV-LEGO-WEBHOOKS
        const cleanWebhookCode = [
            "import { verifyGithubSignature } from '@krusch/toolkit/webhooks';",
            "import { createHmac } from 'node:crypto';",
            "export const hdr = 'x-hub-signature-256';",
            'export const check = (rawBody) => verifyGithubSignature({ rawBody, signatureHeader: hdr, webhookSecret: "s" });'
        ].join('\n');
        assert.deepEqual(detectHandRolledBoilerplate(cleanWebhookCode, 'projects/demo-api/src/webhook.js'), []);
    });

    await t.test('14. Wave 2C regressions: DatabaseSync, plain diff -u delete isolation, useEffect abort scoping & string/comment masking', () => {
        // S3A-33: INV-LEGO-DB detects node:sqlite + new DatabaseSync( and exempts @krusch/toolkit/sqlite openSqliteDb
        const rawNodeSqlite = [
            "import { DatabaseSync } from 'node:sqlite';",
            "const db = new DatabaseSync('./data.db');"
        ].join('\n');
        const nodeSqliteFindings = detectHandRolledBoilerplate(rawNodeSqlite, 'projects/demo-app/src/store.js');
        assert.equal(nodeSqliteFindings.length, 1);
        assert.equal(nodeSqliteFindings[0].id, 'INV-LEGO-DB');
        assert.match(nodeSqliteFindings[0].content, /openSqliteDb/);

        const safeNodeSqlite = [
            "import { openSqliteDb } from '@krusch/toolkit/sqlite';",
            "import { DatabaseSync } from 'node:sqlite';",
            "const db = openSqliteDb('./data.db', { DatabaseSync });"
        ].join('\n');
        assert.deepEqual(detectHandRolledBoilerplate(safeNodeSqlite, 'projects/demo-app/src/store.js'), []);

        // S3A-32: Plain `diff -u` (no `diff --git`) deleting file2 must NOT drop boilerplate findings from file1
        const plainDiffU = [
            '--- projects/demo-app/src/db.js',
            '+++ projects/demo-app/src/db.js',
            '@@ -0,0 +1,2 @@',
            "+import pg from 'pg';",
            '+export const pool = new pg.Pool();',
            '--- projects/demo-app/src/removed.js',
            '+++ /dev/null',
            '@@ -1,2 +0,0 @@',
            '-export const old = true;',
            '-export const val = 2;'
        ].join('\n');
        const plainDiffFindings = detectHandRolledBoilerplate(plainDiffU);
        assert.equal(plainDiffFindings.length, 1);
        assert.equal(plainDiffFindings[0].id, 'INV-LEGO-DB');
        assert.equal(plainDiffFindings[0].provenance.file, 'projects/demo-app/src/db.js');

        // S3A-34: REACT_ABORT_SAFE_RE is scoped to individual useEffect body span
        const mixedEffects = [
            "import { useEffect } from 'react';",
            'export function DualEffects() {',
            '  const signal = "unrelated-string";',
            '  useEffect(() => {',
            "    fetch('/api/unaborted').then((r) => r.json());",
            '  }, []);',
            '  useEffect(() => {',
            '    const controller = new AbortController();',
            "    fetch('/api/aborted', { signal: controller.signal });",
            '    return () => controller.abort();',
            '  }, []);',
            '  return signal;',
            '}'
        ].join('\n');
        const reactScopedFindings = detectHandRolledBoilerplate(mixedEffects, 'projects/demo-ui/src/DualEffects.jsx');
        assert.equal(reactScopedFindings.length, 1);
        assert.equal(reactScopedFindings[0].id, 'INV-LEGO-REACT-FETCH');

        // S3A-35: String literals mentioning constructor do not trigger, while inline /*...*/ comment emits space
        const stringDoc = [
            'export const help = "Never call new pg.Pool() directly";'
        ].join('\n');
        assert.deepEqual(detectHandRolledBoilerplate(stringDoc, 'projects/demo-app/src/help.js'), []);

        const commentSplit = [
            "import pg from 'pg';",
            'export const p = new/*comment*/pg.Pool();'
        ].join('\n');
        const splitFindings = detectHandRolledBoilerplate(commentSplit, 'projects/demo-app/src/pool.js');
        assert.equal(splitFindings.length, 1);
        assert.equal(splitFindings[0].id, 'INV-LEGO-DB');
    });

    await t.test('8. R01-L1 regressions: maxFindings option, React signal/span checks, literal-aware SSE/DB scanning', () => {
        // #16: includeAll / maxFindings: Infinity returns all matching rules while default stays capped at 2
        const kitchenSink = [
            "import { Server } from '@modelcontextprotocol/sdk/server/index.js';",
            "import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';",
            "import pg from 'pg';",
            'const srv = new Server({ name: "x", version: "1.0.0" });',
            'const transport = new StdioServerTransport();',
            'const pool = new pg.Pool();',
            "res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' });",
            'useEffect(() => { fetch("/api/items"); }, []);'
        ].join('\n');
        assert.equal(detectHandRolledBoilerplate(kitchenSink, 'projects/demo/src/all.js').length, 2);
        const allFindings = detectHandRolledBoilerplate(kitchenSink, 'projects/demo/src/all.js', { maxFindings: Infinity });
        assert.ok(allFindings.length >= 4, `Expected >=4 rules with maxFindings: Infinity, got ${allFindings.length}`);
        assert.ok(allFindings.some((f) => f.id === 'INV-LEGO-DB'));
        assert.ok(allFindings.some((f) => f.id === 'INV-LEGO-REACT-FETCH'));

        // #17a: signal.url in 1st arg is NOT an abort option; quoted 'signal' key in 2nd arg IS
        assert.equal(
            detectHandRolledBoilerplate('useEffect(() => { fetch(signal.url); }, []);', 'src/App.jsx')[0]?.id,
            'INV-LEGO-REACT-FETCH'
        );
        assert.deepEqual(
            detectHandRolledBoilerplate("useEffect(() => { fetch(url, { 'signal': token }); }, []);", 'src/App.jsx'),
            []
        );

        // #17b: Unchanged useEffect with unprotected fetch must NOT fire when adding unrelated fetch in sibling handler
        const unrelatedDiff = [
            'diff --git a/src/Panel.jsx b/src/Panel.jsx',
            '--- a/src/Panel.jsx',
            '+++ b/src/Panel.jsx',
            '@@ -1,6 +1,7 @@',
            ' useEffect(() => {',
            '   fetch("/api/existing");',
            ' }, []);',
            ' function onClick() {',
            '+  fetch("/api/click");',
            ' }'
        ].join('\n');
        assert.deepEqual(detectHandRolledBoilerplate(unrelatedDiff), []);

        // #17c: Documentation string with SSE header example must NOT trigger INV-LEGO-SSE
        const sseDocStr = `export const example = "res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' })";`;
        assert.deepEqual(detectHandRolledBoilerplate(sseDocStr, 'src/docs.js'), []);

        // #17d: String mentioning require('@krusch/toolkit/pg') must NOT suppress real new pg.Pool()
        const spoofedToolkitImport = [
            'const docs = "require(\'@krusch/toolkit/pg\')";',
            'const pool = new pg.Pool();'
        ].join('\n');
        const dbFindings = detectHandRolledBoilerplate(spoofedToolkitImport, 'src/db.js');
        assert.equal(dbFindings.length, 1);
        assert.equal(dbFindings[0].id, 'INV-LEGO-DB');
    });

    await t.test('9. R02-L1 regressions: assigned SSE headers, Python indexed headers, unrelated header additions & React signal removal', () => {
        // Astra #9: Assigned header object and Python indexed header writes
        const assignedSse = [
            'const streamHeaders = {"Content-Type":"text/event-stream","Cache-Control":"no-cache"};',
            'res.writeHead(200, streamHeaders);'
        ].join('\n');
        assert.equal(detectHandRolledBoilerplate(assignedSse, 'src/stream.js')[0]?.id, 'INV-LEGO-SSE');

        const pyIndexedSse = [
            'def stream(response):',
            '    response.headers["Content-Type"] = "text/event-stream"',
            '    response.headers["Cache-Control"] = "no-cache"'
        ].join('\n');
        assert.equal(detectHandRolledBoilerplate(pyIndexedSse, 'app/stream.py')[0]?.id, 'INV-LEGO-SSE');

        const pyCompareOnly = [
            'def check(response):',
            '    return response.headers["Content-Type"] == "text/event-stream" and response.headers["Cache-Control"] == "no-cache"'
        ].join('\n');
        assert.deepEqual(detectHandRolledBoilerplate(pyCompareOnly, 'app/check.py'), []);

        // Astra #10: Adding only Access-Control-Allow-Origin inside existing SSE writeHead must NOT fire
        const unrelatedHeaderDiff = [
            'diff --git a/src/sse.js b/src/sse.js',
            '--- a/src/sse.js',
            '+++ b/src/sse.js',
            '@@ -1,5 +1,6 @@',
            ' res.writeHead(200, {',
            '   "Content-Type": "text/event-stream",',
            '   "Cache-Control": "no-cache",',
            '+  "Access-Control-Allow-Origin": origin,',
            ' });'
        ].join('\n');
        assert.deepEqual(detectHandRolledBoilerplate(unrelatedHeaderDiff), []);

        // Astra #11: Replacing signal: ctrl.signal with method: "GET" inside unchanged multiline useEffect + fetch must fire
        const removedSignalDiff = [
            'diff --git a/src/Panel.jsx b/src/Panel.jsx',
            '--- a/src/Panel.jsx',
            '+++ b/src/Panel.jsx',
            '@@ -1,5 +1,5 @@',
            ' useEffect(() => {',
            '   fetch("/api/items", {',
            '-    signal: ctrl.signal,',
            '+    method: "GET",',
            '   });',
            ' }, []);'
        ].join('\n');
        const removedSignalFindings = detectHandRolledBoilerplate(removedSignalDiff);
        assert.equal(removedSignalFindings.length, 1);
        assert.equal(removedSignalFindings[0].id, 'INV-LEGO-REACT-FETCH');
    });

    await t.test('10. R03-L1 regressions: typed/aliased SSE headers, multiline Python writes, header value attribution, truncated React hunks & signal-only deletions', () => {
        // Astra #6: Typed TS assignment and arbitrary variable name passed to res.writeHead
        const aliasedHdrs = [
            'const hdrs = {"Content-Type":"text/event-stream","Cache-Control":"no-cache"};',
            'res.writeHead(200, hdrs);'
        ].join('\n');
        assert.equal(detectHandRolledBoilerplate(aliasedHdrs, 'src/stream.ts')[0]?.id, 'INV-LEGO-SSE');

        const typedHdrs = [
            'const streamHeaders: Record<string,string> = {"Content-Type":"text/event-stream","Cache-Control":"no-cache"};',
            'res.writeHead(200, streamHeaders);'
        ].join('\n');
        assert.equal(detectHandRolledBoilerplate(typedHdrs, 'src/stream.ts')[0]?.id, 'INV-LEGO-SSE');

        // Astra #7 / Carbon #2: Multiline Python indexed header assignment with balanced parens and continuation
        const pyMultilineParens = [
            'response.headers["Content-Type"] = (',
            '    "text/event-stream"',
            ')',
            'response.headers["Cache-Control"] = "no-cache"'
        ].join('\n');
        assert.equal(detectHandRolledBoilerplate(pyMultilineParens, 'app/stream.py')[0]?.id, 'INV-LEGO-SSE');

        const pyBackslash = [
            'response.headers["Content-Type"] = \\',
            '    "text/event-stream"',
            'response.headers["Cache-Control"] = "no-cache"'
        ].join('\n');
        assert.equal(detectHandRolledBoilerplate(pyBackslash, 'app/stream.py')[0]?.id, 'INV-LEGO-SSE');

        // Astra #8: Adding "Access-Control-Expose-Headers": "Cache-Control" must NOT trigger INV-LEGO-SSE
        const exposeHeaderDiff = [
            'diff --git a/src/sse.js b/src/sse.js',
            '--- a/src/sse.js',
            '+++ b/src/sse.js',
            '@@ -1,5 +1,6 @@',
            ' res.writeHead(200, {',
            '   "Content-Type": "text/event-stream",',
            '   "Cache-Control": "no-cache",',
            '+  "Access-Control-Expose-Headers": "Cache-Control",',
            ' });'
        ].join('\n');
        assert.deepEqual(detectHandRolledBoilerplate(exposeHeaderDiff), []);

        // Astra #9: Truncated 3-line context hunk containing visible signal: ctrl.signal must NOT false-positive
        const truncatedWithSignal = [
            'diff --git a/src/Panel.jsx b/src/Panel.jsx',
            '--- a/src/Panel.jsx',
            '+++ b/src/Panel.jsx',
            '@@ -1,6 +1,6 @@',
            ' useEffect(() => {',
            '   fetch("/api/items", {',
            '-    method: "PUT",',
            '+    method: "POST",',
            '     signal: ctrl.signal,',
            '     headers: {',
            '       Accept: "application/json",'
        ].join('\n');
        assert.deepEqual(detectHandRolledBoilerplate(truncatedWithSignal), []);

        // Astra #9: Truncated hunk with unclosed nested options object (signal absent so far) must NOT assume absence
        const truncatedIncomplete = [
            'diff --git a/src/Panel.jsx b/src/Panel.jsx',
            '--- a/src/Panel.jsx',
            '+++ b/src/Panel.jsx',
            '@@ -1,6 +1,6 @@',
            ' useEffect(() => {',
            '   fetch("/api/items", {',
            '-    method: "PUT",',
            '+    method: "POST",',
            '     headers: {',
            '       Accept: "application/json",'
        ].join('\n');
        assert.deepEqual(detectHandRolledBoilerplate(truncatedIncomplete), []);

        // Astra #10: Deleting ONLY signal: ctrl.signal, from multiline fetch must report INV-LEGO-REACT-FETCH
        const deleteSignalOnlyDiff = [
            'diff --git a/src/Panel.jsx b/src/Panel.jsx',
            '--- a/src/Panel.jsx',
            '+++ b/src/Panel.jsx',
            '@@ -1,6 +1,5 @@',
            ' useEffect(() => {',
            '   fetch("/api/items", {',
            '     method: "POST",',
            '-    signal: ctrl.signal,',
            '   });',
            ' }, []);'
        ].join('\n');
        const delSignalFindings = detectHandRolledBoilerplate(deleteSignalOnlyDiff);
        assert.equal(delSignalFindings.length, 1);
        assert.equal(delSignalFindings[0].id, 'INV-LEGO-REACT-FETCH');
    });

    await t.test('11. R04-L1 regressions: unclosed nested fetch(), block-opening & TS object type SSE headers, and Node flat header arrays', () => {
        // Carbon #2: Unclosed fetch( ending with a nested `)` must be classified as incomplete, not absent
        const unclosedNestedFetchDiff = [
            'diff --git a/src/Panel.jsx b/src/Panel.jsx',
            '--- a/src/Panel.jsx',
            '+++ b/src/Panel.jsx',
            '@@ -1,2 +1,2 @@',
            ' useEffect(() => {',
            '+  fetch(buildUrl("/v2")'
        ].join('\n');
        assert.deepEqual(detectHandRolledBoilerplate(unclosedNestedFetchDiff), []);

        // Complete nested call without signal still triggers INV-LEGO-REACT-FETCH
        const completeNestedFetch = 'useEffect(() => { fetch(buildUrl("/v2")); }, []);';
        assert.equal(detectHandRolledBoilerplate(completeNestedFetch, 'src/Panel.jsx')[0]?.id, 'INV-LEGO-REACT-FETCH');

        // Astra #5 / Carbon #5: Block-opening statement boundary `{ const headers = ... }`
        const blockOpenHeaders = 'if (ok) { const headers = {"Content-Type":"text/event-stream","Cache-Control":"no-cache"}; res.writeHead(200, headers); }';
        assert.equal(detectHandRolledBoilerplate(blockOpenHeaders, 'src/stream.js')[0]?.id, 'INV-LEGO-SSE');

        // Astra #5 / Carbon #5: Inline TS object type annotation containing semicolons
        const inlineTsObjHeaders = [
            'const headers: { "Content-Type": string; "Cache-Control": string } = { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" };',
            'res.writeHead(200, headers);'
        ].join('\n');
        assert.equal(detectHandRolledBoilerplate(inlineTsObjHeaders, 'src/stream.ts')[0]?.id, 'INV-LEGO-SSE');

        // Multiline TS object type annotation with nested `{...}` and `<...>`
        const multilineTsObjHeaders = [
            'const headers:',
            '  Readonly<{',
            '    "Content-Type": string;',
            '    "Cache-Control": string;',
            '  }> = {',
            '    "Content-Type": "text/event-stream",',
            '    "Cache-Control": "no-cache"',
            '  };',
            'res.writeHead(200, headers);'
        ].join('\n');
        assert.equal(detectHandRolledBoilerplate(multilineTsObjHeaders, 'src/stream.ts')[0]?.id, 'INV-LEGO-SSE');

        // Negative: non-SSE declaration followed by unrelated plain text object must not fire
        const nonSseDecl = 'let headers: string;\nheaders = { "Content-Type": "text/plain" };';
        assert.deepEqual(detectHandRolledBoilerplate(nonSseDecl, 'src/plain.ts'), []);

        // Astra #6: Node flat header array passed to writeHead
        const flatHeaders = 'res.writeHead(200, ["Content-Type","text/event-stream","Cache-Control","no-cache"]);';
        assert.equal(detectHandRolledBoilerplate(flatHeaders, 'src/sse.js')[0]?.id, 'INV-LEGO-SSE');

        // Trailing comma in flat header array
        const flatHeadersTrailingComma = 'res.writeHead(200, ["Content-Type","text/event-stream","Cache-Control","no-cache",]);';
        assert.equal(detectHandRolledBoilerplate(flatHeadersTrailingComma, 'src/sse.js')[0]?.id, 'INV-LEGO-SSE');

        // Misaligned flat array must not falsely trigger
        const misalignedFlat = 'res.writeHead(200, ["x","Content-Type","text/event-stream","Cache-Control"]);';
        assert.deepEqual(detectHandRolledBoilerplate(misalignedFlat, 'src/sse.js'), []);

        // Adding an unrelated pair to an existing SSE flat array must not trigger
        const unrelatedFlatDiff = [
            'diff --git a/src/sse.js b/src/sse.js',
            '--- a/src/sse.js',
            '+++ b/src/sse.js',
            '@@ -1,5 +1,7 @@',
            ' res.writeHead(200, [',
            '   "Content-Type", "text/event-stream",',
            '   "Cache-Control", "no-cache",',
            '+  "X-Request-Id", "123",',
            ' ]);'
        ].join('\n');
        assert.deepEqual(detectHandRolledBoilerplate(unrelatedFlatDiff), []);
    });

    await t.test('12. R05-L1 regressions: multiline TS assignment before `=` and parenthesized values in flat header arrays', () => {
        // Astra #6 / Carbon #6: standalone `=` on next line after balanced TS type annotation
        const multilineAssign = [
            'const h: Record<string,string>',
            '  = {"Content-Type":"text/event-stream","Cache-Control":"no-cache"};',
            'res.writeHead(200, h);'
        ].join('\n');
        assert.equal(detectHandRolledBoilerplate(multilineAssign, 'src/stream.ts')[0]?.id, 'INV-LEGO-SSE');

        // Blank line before standalone `=`
        const blankLineAssign = [
            'const h: Record<string,string>',
            '',
            '  = {"Content-Type":"text/event-stream","Cache-Control":"no-cache"};',
            'res.writeHead(200, h);'
        ].join('\n');
        assert.equal(detectHandRolledBoilerplate(blankLineAssign, 'src/stream.ts')[0]?.id, 'INV-LEGO-SSE');

        // Negative: `==` / `===` / `=>` on next line must NOT be treated as assignment
        const eqCompareNextLine = [
            'const h: Record<string,string>',
            '  === x;',
            'const y = {"Content-Type":"text/event-stream","Cache-Control":"no-cache"};'
        ].join('\n');
        assert.deepEqual(detectHandRolledBoilerplate(eqCompareNextLine, 'src/compare.ts'), []);

        // Carbon #4 / Astra #7: parenthesized single values inside Node flat header array must NOT suppress detection
        const parenFlatId = [
            'res.writeHead(200, [',
            '  "Content-Type", "text/event-stream",',
            '  "Cache-Control", "no-cache",',
            '  "X-Id", (id ?? "0")',
            ']);'
        ].join('\n');
        assert.equal(detectHandRolledBoilerplate(parenFlatId, 'src/sse.js')[0]?.id, 'INV-LEGO-SSE');

        const parenFlatTernary = [
            'res.writeHead(200, [',
            '  "Content-Type", "text/event-stream",',
            '  "Cache-Control", (isProd ? "no-cache" : "no-store")',
            ']);'
        ].join('\n');
        assert.equal(detectHandRolledBoilerplate(parenFlatTernary, 'src/sse.js')[0]?.id, 'INV-LEGO-SSE');

        // Valid nested tuples/pairs still work cleanly
        const nestedTuples = 'StreamingResponse(gen(), headers=[("Content-Type", "text/event-stream"), ("Cache-Control", "no-cache")])';
        assert.equal(detectHandRolledBoilerplate(nestedTuples, 'app/sse.py')[0]?.id, 'INV-LEGO-SSE');

        // Trailing expression after parenthesized args must NOT trigger nested-pair mode
        const parenWithTrailingExpr = [
            'res.writeHead(200, [',
            '  "Content-Type", "text/event-stream",',
            '  "Cache-Control", "no-cache",',
            '  "X-Tag", (a, b) + "-x"',
            ']);'
        ].join('\n');
        assert.equal(detectHandRolledBoilerplate(parenWithTrailingExpr, 'src/sse.js')[0]?.id, 'INV-LEGO-SSE');
    });

    await t.test('13. R06-L1 regressions: mixed flat header arrays, strict 2-element pairs, and TS as/satisfies tuple assertions', () => {
        // Astra #4 / Carbon #1: flat array containing a nested pair value stays in flat-array mode
        const flatWithArrayCookie = [
            'res.writeHead(200, [',
            '  "Content-Type", "text/event-stream",',
            '  "Cache-Control", "no-cache",',
            '  "Set-Cookie", ["a=1", "b=2"]',
            ']);'
        ].join('\n');
        assert.equal(detectHandRolledBoilerplate(flatWithArrayCookie, 'src/sse.js')[0]?.id, 'INV-LEGO-SSE');

        // Flat array containing a parenthesized comma expression stays in flat-array mode
        const flatWithCommaExpr = [
            'res.writeHead(200, [',
            '  "Content-Type", "text/event-stream",',
            '  "Cache-Control", "no-cache",',
            '  "X-Id", (trace(), id)',
            ']);'
        ].join('\n');
        assert.equal(detectHandRolledBoilerplate(flatWithCommaExpr, 'src/sse.js')[0]?.id, 'INV-LEGO-SSE');

        // Carbon #1: 3-element nested array must NOT match as a 2-element nested header pair
        const threeElemTuple = [
            'new Headers([',
            '  ["Content-Type", "text/event-stream", "extra"],',
            '  ["Cache-Control", "no-cache"]',
            ']);'
        ].join('\n');
        assert.deepEqual(detectHandRolledBoilerplate(threeElemTuple, 'src/sse.ts'), []);

        // Astra #5: balanced TS `as` and `satisfies` suffixes on nested header pairs emit INV-LEGO-SSE
        const tsAsTuple = [
            'new Headers([',
            '  ["Content-Type", "text/event-stream"] as [string, string],',
            '  ["Cache-Control", "no-cache"]',
            ']);'
        ].join('\n');
        assert.equal(detectHandRolledBoilerplate(tsAsTuple, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE');

        const tsSatisfiesTuple = [
            'new Headers([',
            '  ["Content-Type", "text/event-stream"] satisfies [string, string],',
            '  ["Cache-Control", "no-cache"] as const',
            ']);'
        ].join('\n');
        assert.equal(detectHandRolledBoilerplate(tsSatisfiesTuple, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE');

        // Negative: trailing runtime expressions must still be rejected
        const methodCallAfterTuple = [
            'new Headers([',
            '  ["Content-Type", "text/event-stream"].concat(extra),',
            '  ["Cache-Control", "no-cache"]',
            ']);'
        ].join('\n');
        assert.deepEqual(detectHandRolledBoilerplate(methodCallAfterTuple, 'src/sse.ts'), []);

        const logicalOrAfterAs = [
            'new Headers([',
            '  ["Content-Type", "text/event-stream"] as [string, string] || fallback,',
            '  ["Cache-Control", "no-cache"]',
            ']);'
        ].join('\n');
        assert.deepEqual(detectHandRolledBoilerplate(logicalOrAfterAs, 'src/sse.ts'), []);
    });

    await t.test('14. R07-L1 regressions: flat-array spreads, multi-arg TS generic commas, readonly parenthesized types & JS comparisons', () => {
        // Astra #2: value-position and leading spreads preserve flat key/value alignment
        const valueSpreadFlat = 'res.writeHead(200, ["X-Request-Id", ...req.headersDistinct["x-request-id"], "Content-Type", "text/event-stream", "Cache-Control", "no-cache"]);';
        assert.equal(detectHandRolledBoilerplate(valueSpreadFlat, 'src/sse.js')[0]?.id, 'INV-LEGO-SSE');

        const leadingSpreadFlat = 'res.writeHead(200, [...baseHeaders, "Content-Type", "text/event-stream", "Cache-Control", "no-cache"]);';
        assert.equal(detectHandRolledBoilerplate(leadingSpreadFlat, 'src/sse.js')[0]?.id, 'INV-LEGO-SSE');

        // Astra #3 & Carbon #1: multi-argument TS generics in both suffix assertions and tuple values
        const genericPairAs = 'new Headers([["Content-Type", "text/event-stream"] as Pair<string, string>, ["Cache-Control", "no-cache"]]);';
        assert.equal(detectHandRolledBoilerplate(genericPairAs, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE');

        const genericRecordArrow = 'new Headers([["Content-Type", "text/event-stream"] as Record<string, (x: string) => void>, ["Cache-Control", "no-cache"]]);';
        assert.equal(detectHandRolledBoilerplate(genericRecordArrow, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE');

        const genericExtract = 'new Headers([["Content-Type", "text/event-stream"] as Extract<HeaderTuple, [string, string]>, ["Cache-Control", "no-cache"]]);';
        assert.equal(detectHandRolledBoilerplate(genericExtract, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE');

        const genericTupleCall = 'new Headers([["Content-Type", "text/event-stream"], ["Cache-Control", read<Config, "cache">(cfg, "cache")]]);';
        assert.equal(detectHandRolledBoilerplate(genericTupleCall, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE');

        // Astra #4: chained `satisfies readonly (string | number)[]` is valid; dangling `satisfies readonly` & runtime call rejected
        const readonlyParenTuple = 'new Headers([["Content-Type", "text/event-stream"] as [string, string] satisfies readonly (string | number)[], ["Cache-Control", "no-cache"]]);';
        assert.equal(detectHandRolledBoilerplate(readonlyParenTuple, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE');

        const danglingReadonly = 'new Headers([["Content-Type", "text/event-stream"] satisfies readonly, ["Cache-Control", "no-cache"]]);';
        assert.deepEqual(detectHandRolledBoilerplate(danglingReadonly, 'src/sse.ts'), []);

        const runtimeCallAfterAs = 'new Headers([["Content-Type", "text/event-stream"] as Foo(bar), ["Cache-Control", "no-cache"]]);';
        assert.deepEqual(detectHandRolledBoilerplate(runtimeCallAfterAs, 'src/sse.ts'), []);

        // JS comparison `<` / `>` in flat array must split normally (not merge elements)
        const jsCompareInFlat = 'res.writeHead(200, ["X-Check", a < b, "Content-Type", c > d ? "text/plain" : "text/event-stream", "Cache-Control", "no-cache"]);';
        assert.equal(detectHandRolledBoilerplate(jsCompareInFlat, 'src/sse.js')[0]?.id, 'INV-LEGO-SSE');
    });

    await t.test('15. R08-L1 regressions: JS/TS comparison & bitshift safety, optional generic calls, and spaced TS assertions', () => {
        // Astra #1: unspaced ternary comparison in flat array (raw, .js, .ts, and unified diff)
        const ternaryCompareFlat = 'res.writeHead(200,["X-Low",n<min?"1":"0","Content-Type","text/event-stream","X-High",n>(max*0.9)?"1":"0","Cache-Control","no-cache"]);';
        assert.equal(detectHandRolledBoilerplate(ternaryCompareFlat, '')[0]?.id, 'INV-LEGO-SSE');
        assert.equal(detectHandRolledBoilerplate(ternaryCompareFlat, 'src/sse.js')[0]?.id, 'INV-LEGO-SSE');
        assert.equal(detectHandRolledBoilerplate(ternaryCompareFlat, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE');
        const ternaryDiff = [
            'diff --git a/src/sse.js b/src/sse.js',
            '--- a/src/sse.js',
            '+++ b/src/sse.js',
            '@@ -1,1 +1,1 @@',
            `+${ternaryCompareFlat}`
        ].join('\n');
        assert.equal(detectHandRolledBoilerplate(ternaryDiff)[0]?.id, 'INV-LEGO-SSE');

        // Carbon #1: unspaced comparisons paired with bitshifts, paren, bracket, or template expressions
        const bitshiftFlat2 = 'res.writeHead(200, ["X-Shift", a<b, "Content-Type", "text/event-stream", "Cache-Control", "no-cache", "X-Val", x>>1]);';
        const bitshiftFlat3 = 'res.writeHead(200, ["X-Shift", a<b, "Content-Type", "text/event-stream", "Cache-Control", "no-cache", "X-Val", x>>>1]);';
        const parenCompareFlat = 'res.writeHead(200, ["X-A", a<b, "Content-Type", "text/event-stream", "Cache-Control", "no-cache", "X-B", c>(0)]);';
        const spacedParenFlat = 'res.writeHead(200, ["X-A", a<b, "Content-Type", "text/event-stream", "Cache-Control", "no-cache", "X-B", c> (0)]);';
        const bracketCompareFlat = 'res.writeHead(200, ["X-A", a<b, "Content-Type", "text/event-stream", "Cache-Control", "no-cache", "X-B", c>[0]]);';
        const templateCompareFlat = 'res.writeHead(200, ["X-A", a<b, "Content-Type", "text/event-stream", "Cache-Control", "no-cache", "X-B", c>`0`]);';
        for (const snippet of [bitshiftFlat2, bitshiftFlat3, parenCompareFlat, spacedParenFlat, bracketCompareFlat, templateCompareFlat]) {
            assert.equal(detectHandRolledBoilerplate(snippet, '')[0]?.id, 'INV-LEGO-SSE', `raw failed: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.js')[0]?.id, 'INV-LEGO-SSE', `.js failed: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE', `.ts failed: ${snippet}`);
        }

        const objLiteralCompare = 'res.writeHead(200, { "X-A": a<b, "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "X-B": c>(0) });';
        const callSiteParen = 'res.writeHead(a<b, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" }, c>(0));';
        const callSiteShift = 'res.writeHead(a<b, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" }, x>>1);';
        for (const snippet of [objLiteralCompare, callSiteParen, callSiteShift]) {
            assert.equal(detectHandRolledBoilerplate(snippet, '')[0]?.id, 'INV-LEGO-SSE', `raw failed: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.js')[0]?.id, 'INV-LEGO-SSE', `.js failed: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE', `.ts failed: ${snippet}`);
        }

        // Astra #2: optional TS generic calls & spaced type assertions & array-type suffixes
        const optionalGenericCall = [
            'new Headers([',
            '  ["Content-Type", "text/event-stream"],',
            '  ["Cache-Control", read?.<Config, "cache">(cfg, "cache") ?? "no-cache"]',
            ']);'
        ].join('\n');
        assert.equal(detectHandRolledBoilerplate(optionalGenericCall, '')[0]?.id, 'INV-LEGO-SSE');
        assert.equal(detectHandRolledBoilerplate(optionalGenericCall, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE');

        const spacedAsGeneric = 'new Headers([["Content-Type", "text/event-stream"] as Pair <string, string>, ["Cache-Control", "no-cache"]]);';
        assert.equal(detectHandRolledBoilerplate(spacedAsGeneric, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE');

        const arraySuffixGeneric = 'new Headers([["Content-Type", "text/event-stream"] as Pair<string, string>[], ["Cache-Control", "no-cache"]]);';
        assert.equal(detectHandRolledBoilerplate(arraySuffixGeneric, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE');

        // Valid TS generic call with two quoted literal type args and conditional extends type
        const quotedLiteralGenericCall = 'new Headers([["Content-Type", "text/event-stream"], ["Cache-Control", read<"cache", "default">(cfg)]]);';
        assert.equal(detectHandRolledBoilerplate(quotedLiteralGenericCall, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE');

        const conditionalGenericAs = 'new Headers([["Content-Type", "text/event-stream"] as Cond<T extends U ? Pair<string, string> : never>, ["Cache-Control", "no-cache"]]);';
        assert.equal(detectHandRolledBoilerplate(conditionalGenericAs, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE');
    });

    await t.test('16. R09-L1 regressions: runtime calls, object/array args, c>[] comparisons, and optional/spaced/quoted TS generic calls', () => {
        const makeTsDiff = (snippet) => [
            'diff --git a/src/sse.ts b/src/sse.ts',
            '--- a/src/sse.ts',
            '+++ b/src/sse.ts',
            '@@ -1,1 +1,1 @@',
            `+${snippet}`
        ].join('\n');

        // Astra #1, Carbon #1, Carbon #2: comparison shapes that must NOT swallow SSE headers
        const comparisonSnippets = [
            'res.writeHead(200, ["X", a<min(), "Content-Type", c>(0)?"text/event-stream":"text/plain", "Cache-Control", "no-cache"]);',
            'res.writeHead(200, ["X-A", a<"1", "Content-Type", "text/event-stream", "Cache-Control", "no-cache", "X-B", c>(0)]);',
            'res.writeHead(a<b, { ...base, "Content-Type": "text/event-stream", "Cache-Control": "no-cache" }, c>(0));',
            'res.writeHead(a<b, { x: 1, "Content-Type": "text/event-stream", "Cache-Control": "no-cache" }, c>(0));',
            'res.writeHead(a<b, ["Content-Type", "text/event-stream", "Cache-Control", "no-cache"], c>(0));',
            'new Headers(a<b, [["Content-Type", "text/event-stream"], ["Cache-Control", "no-cache"]], c>(0));',
            'res.writeHead(200, ["X-A", a<b, "Content-Type", "text/event-stream", "Cache-Control", "no-cache", "X-B", c>[]]);',
            'res.writeHead(200, ["X-A", a<b, "Content-Type", "text/event-stream", "Cache-Control", "no-cache", "X-B", c> []]);'
        ];
        for (const snippet of comparisonSnippets) {
            assert.equal(detectHandRolledBoilerplate(snippet, '')[0]?.id, 'INV-LEGO-SSE', `raw failed: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.js')[0]?.id, 'INV-LEGO-SSE', `.js failed: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE', `.ts failed: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(makeTsDiff(snippet))[0]?.id, 'INV-LEGO-SSE', `ts diff failed: ${snippet}`);
        }

        // Astra #2/#3, Carbon #3: valid TS generic calls (optional, spaced, multiline, quoted literals, inline object types)
        const tsGenericSnippets = [
            'new Headers([["Content-Type", "text/event-stream"], ["Cache-Control", read<Config, "cache"> (cfg, "cache")]]);',
            'new Headers([["Content-Type", "text/event-stream"], ["Cache-Control", read?.<Config, "cache">\\n(cfg, "cache") ?? "no-cache"]]);',
            'new Headers([["Content-Type", "text/event-stream"], ["Cache-Control", read?.<Config, "cache"> (cfg, "cache") ?? "no-cache"]]);',
            'new Headers([["Content-Type", "text/event-stream"], ["Cache-Control", read?.<Config, "a", "b", Other>(cfg) ?? "no-cache"]]);',
            'new Headers([["Content-Type", "text/event-stream"], ["Cache-Control", read?.<{ "k": "v" }, string>(cfg) ?? "no-cache"]]);',
            'new Headers([["Content-Type", "text/event-stream"], ["Cache-Control", read<Config, "a", "b", Other>(cfg) ?? "no-cache"]]);',
            'new Headers([["Content-Type", "text/event-stream"], ["Cache-Control", read<{"cache":"no-cache"}, "cache">(cfg, "cache")]]);',
            'new Headers([["Content-Type", "text/event-stream"], ["Cache-Control", read<{ "k": "v" }, string>(cfg) ?? "no-cache"]]);',
            'new Headers([["Content-Type", "text/event-stream"], ["Cache-Control", read<Config, "Cache-Control">(cfg, "Cache-Control")]]);'
        ];
        // Note: test actual newline in multiline optional generic call too
        tsGenericSnippets[1] = 'new Headers([["Content-Type", "text/event-stream"], ["Cache-Control", read?.<Config, "cache">\n(cfg, "cache") ?? "no-cache"]]);';
        for (const snippet of tsGenericSnippets) {
            assert.equal(detectHandRolledBoilerplate(snippet, '')[0]?.id, 'INV-LEGO-SSE', `raw ts generic failed: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE', `.ts generic failed: ${snippet}`);
        }
    });

    await t.test('17. R10-L1 regressions: structural SSE header boundary, TS import types, and parenthesized arithmetic', () => {
        const makeTsDiff = (snippet) => [
            'diff --git a/src/sse.ts b/src/sse.ts',
            '--- a/src/sse.ts',
            '+++ b/src/sse.ts',
            '@@ -1,1 +1,1 @@',
            `+${snippet}`
        ].join('\n');

        // 1. Carbon P1 #1 & Astra P1-1: valid TS generic calls naming SSE header literals inside nested tuples
        const nestedGenericSnippets = [
            'new Headers([["Content-Type", "text/event-stream"], ["Cache-Control", read<"Cache-Control", string>(cfg)]]);',
            'new Headers([["Content-Type", "text/event-stream"], ["Cache-Control", read<Config, "a", "b", "Cache-Control">(cfg)]]);',
            'new Headers([["Content-Type", "text/event-stream"], ["Cache-Control", read<Config, "Cache-Control", Other>(cfg)]]);',
            'new Headers([["Content-Type", "text/event-stream"], ["Cache-Control", read<["Cache-Control", "no-cache"], "Cache-Control">(cfg)]]);',
            'new Headers([["Content-Type", "text/event-stream"], ["Cache-Control", read<{"Cache-Control":"no-cache"}, "Cache-Control">(cfg, "Cache-Control")]]);'
        ];
        for (const snippet of nestedGenericSnippets) {
            assert.equal(detectHandRolledBoilerplate(snippet, '')[0]?.id, 'INV-LEGO-SSE', `raw nested generic failed: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE', `.ts nested generic failed: ${snippet}`);
        }

        // 2. Astra P1-1 inverse false-positive controls: type args must NOT be split as flat-array runtime headers
        const inverseFalsePositiveSnippets = [
            'res.writeHead(200, ["X", read<Config, "Cache-Control", string>(cfg), "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", read<"Cache-Control", string>(cfg), "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", read<{"Cache-Control": "no-cache"}, "Cache-Control">(cfg), "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", read<["Cache-Control", "no-cache"], "Cache-Control">(cfg), "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", read<Config, "Cache-Control", string>(cfg) ? "a" : "b", "Content-Type", "text/event-stream"]);'
        ];
        for (const snippet of inverseFalsePositiveSnippets) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, ''), [], `raw inverse FP failed: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/sse.ts'), [], `.ts inverse FP failed: ${snippet}`);
        }

        // 3. Astra P1-2 & Carbon P1 #2: TypeScript import types inside generic type args and assertions
        const importTypeSnippets = [
            'new Headers([["Content-Type", "text/event-stream"], ["Cache-Control", read<import("./config").Config, "cache">(cfg)]]);',
            'new Headers([["Content-Type", "text/event-stream"], ["Cache-Control", read<typeof import("./config"), "cache">(cfg)]]);',
            'new Headers([["Content-Type", "text/event-stream"], ["Cache-Control", value] as [string, import("./config").Config]]);'
        ];
        for (const snippet of importTypeSnippets) {
            assert.equal(detectHandRolledBoilerplate(snippet, '')[0]?.id, 'INV-LEGO-SSE', `raw import type failed: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE', `.ts import type failed: ${snippet}`);
        }

        // 4. Astra P1-3: parenthesized arithmetic / logical operators with spaced `> (` suffix
        const parenArithSnippets = [
            'res.writeHead(200, ["X", a<(b+1), c> (0) ? "Y" : "Z", "1", "Content-Type", "text/event-stream", "Cache-Control", "no-cache"]);',
            'res.writeHead(200, ["X", a<(b-1), c> (0) ? "Y" : "Z", "1", "Content-Type", "text/event-stream", "Cache-Control", "no-cache"]);',
            'res.writeHead(200, ["X", a<(b||1), c> (0) ? "Y" : "Z", "1", "Content-Type", "text/event-stream", "Cache-Control", "no-cache"]);'
        ];
        for (const snippet of parenArithSnippets) {
            assert.equal(detectHandRolledBoilerplate(snippet, '')[0]?.id, 'INV-LEGO-SSE', `raw paren arith failed: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE', `.ts paren arith failed: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(makeTsDiff(snippet))[0]?.id, 'INV-LEGO-SSE', `ts diff paren arith failed: ${snippet}`);
        }

        // Valid spaced TS generic call and TS mapped type with +/- modifiers must still be accepted
        const validTsControls = [
            'new Headers([["Content-Type", "text/event-stream"], ["Cache-Control", read<Config, "cache"> (cfg)]]);',
            'new Headers([["Content-Type", "text/event-stream"], ["Cache-Control", read<{ +readonly [K in keyof Config]-?: Config[K] }, string>(cfg)]]);'
        ];
        for (const snippet of validTsControls) {
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE', `.ts control failed: ${snippet}`);
        }

        // 5. Swallowed runtime header boundary controls (zero regression from R09)
        const swallowedRuntimeSnippets = [
            'res.writeHead(200, ["X", a<b, "Content-Type", c>(0)?"text/event-stream":"text/plain", "Cache-Control", "no-cache"]);',
            'res.writeHead(200, ["X", a<b, "Cache-Control", c>(0)?"no-cache":"public", "Content-Type", "text/event-stream"]);',
            'new Headers([a<b, ["Content-Type", "text/event-stream"], ["Cache-Control", "no-cache"], c>(0)]);'
        ];
        for (const snippet of swallowedRuntimeSnippets) {
            assert.equal(detectHandRolledBoilerplate(snippet, '')[0]?.id, 'INV-LEGO-SSE', `raw swallowed failed: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE', `.ts swallowed failed: ${snippet}`);
        }
    });

    await t.test('18. R11-L1 regressions: qualified import assertions, parenthesized cache ternaries, ?? fallback controls, and extended postParenOp', () => {
        const makeTsDiff = (snippet) => [
            'diff --git a/src/sse.ts b/src/sse.ts',
            '--- a/src/sse.ts',
            '+++ b/src/sse.ts',
            '@@ -1,1 +1,1 @@',
            `+${snippet}`
        ].join('\n');

        // 1. Astra P1-3 & Carbon P1-1: top-level qualified import("./config").Member assertions
        const qualifiedImportAssertions = [
            'new Headers([["Content-Type", "text/event-stream"], ["Cache-Control", value] as import("./config").HeaderPair]);',
            'new Headers([["Content-Type", "text/event-stream"], ["Cache-Control", value] as typeof import("./config").Pair]);',
            'new Headers([["Content-Type", "text/event-stream"], ["Cache-Control", value] satisfies import("./config").Pair]);',
            'new Headers([["Content-Type", "text/event-stream"], ["Cache-Control", value] as import("./config").A & import("./config").B]);',
            'new Headers([["Content-Type", "text/event-stream"], ["Cache-Control", value] as import("./config").Pair<string>]);'
        ];
        for (const snippet of qualifiedImportAssertions) {
            assert.equal(detectHandRolledBoilerplate(snippet, '')[0]?.id, 'INV-LEGO-SSE', `raw import assert failed: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE', `.ts import assert failed: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(makeTsDiff(snippet))[0]?.id, 'INV-LEGO-SSE', `ts diff import assert failed: ${snippet}`);
        }
        // Invalid `as (x).foo()` must still NOT be treated as a valid TS tuple assertion
        assert.deepEqual(
            detectHandRolledBoilerplate('new Headers([["Content-Type", "text/event-stream"], ["Cache-Control", value] as (x).foo()]);', 'src/sse.ts'),
            []
        );

        // 2. Astra P1-1: parenthesized conditional cache values inside flat-array comparison swallow
        const parenTernaryCacheSnippets = [
            'res.writeHead(200, ["X", a<b, "Cache-Control", (privateMode ? "no-store" : "no-cache"), "Y", c>(0), "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", a<b, "Cache-Control", (privateMode ? "no-store" : "no-cache"), "Y", c>(0) ? "1" : "0", "Content-Type", "text/event-stream"]);'
        ];
        for (const snippet of parenTernaryCacheSnippets) {
            assert.equal(detectHandRolledBoilerplate(snippet, '')[0]?.id, 'INV-LEGO-SSE', `raw paren ternary failed: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE', `.ts paren ternary failed: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(makeTsDiff(snippet))[0]?.id, 'INV-LEGO-SSE', `ts diff paren ternary failed: ${snippet}`);
        }

        // 3. Astra P1-2: valid TS generic calls with ?? fallback / definite TS type args must return []
        const validGenericFallbackControls = [
            'res.writeHead(200, ["X", read<Config, "Cache-Control", keyof Config>(cfg) ?? "default", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", read<Config, "Cache-Control", Config["Cache-Control"]>(cfg) ?? "default", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", read<Config, "Cache-Control", Other>(cfg) ?? "default", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", read<Config, "Cache-Control", keyof Config>(cfg) ? "a" : "b", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", read<Config, "Cache-Control", Config["Cache-Control"]>(cfg) || "default", "Content-Type", "text/event-stream"]);'
        ];
        for (const snippet of validGenericFallbackControls) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, ''), [], `raw generic fallback FP: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/sse.ts'), [], `.ts generic fallback FP: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(makeTsDiff(snippet)), [], `ts diff generic fallback FP: ${snippet}`);
        }

        // 4. Carbon P1-2: extended postParenOp equality/relational/assertion chains and >96-char ternaries
        const extendedPostParenSnippets = [
            'res.writeHead(200, ["X", a<b, "Content-Type", c>(0) === true ? "text/event-stream" : "text/plain", "Cache-Control", "no-cache"]);',
            'res.writeHead(200, ["X", a<b, "Cache-Control", c>(0) !== false ? "no-cache" : "public", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", a<b, "Content-Type", c>(0) == 1 ? "text/event-stream" : "text/plain", "Cache-Control", "no-cache"]);',
            'res.writeHead(200, ["X", a<b, "Content-Type", c>(0) != 0 ? "text/event-stream" : "text/plain", "Cache-Control", "no-cache"]);',
            'res.writeHead(200, ["X", a<b, "Content-Type", c>(0) >= 1 ? "text/event-stream" : "text/plain", "Cache-Control", "no-cache"]);',
            'res.writeHead(200, ["X", a<b, "Content-Type", c>(0) as any ? "text/event-stream" : "text/plain", "Cache-Control", "no-cache"]);',
            'res.writeHead(200, ["X", a<b, "Content-Type", c> (0) === true ? "text/event-stream" : "text/plain", "Cache-Control", "no-cache"]);',
            `res.writeHead(200, ["X", a<b, "Content-Type", c>(0) ? "application/octet-stream${'x'.repeat(68)}" : "text/event-stream", "Cache-Control", "no-cache"]);`
        ];
        for (const snippet of extendedPostParenSnippets) {
            assert.equal(detectHandRolledBoilerplate(snippet, '')[0]?.id, 'INV-LEGO-SSE', `raw postParen failed: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE', `.ts postParen failed: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(makeTsDiff(snippet))[0]?.id, 'INV-LEGO-SSE', `ts diff postParen failed: ${snippet}`);
        }
    });

    await t.test('19. R12-L1 regressions: optional tuple ?], bracket ternaries, ?? double-?, &&/? promotion, paren TS types, and definite TS type args', () => {
        const makeTsDiff = (snippet) => [
            'diff --git a/src/sse.ts b/src/sse.ts',
            '--- a/src/sse.ts',
            '+++ b/src/sse.ts',
            '@@ -1,1 +1,1 @@',
            `+${snippet}`
        ].join('\n');

        const falseNegativeFixes = [
            'new Headers([["Content-Type", "text/event-stream"], ["Cache-Control", read<(args: [string, number?]) => void, string>(cfg)]]);',
            'res.writeHead(200, ["X", a<b, "Cache-Control", Limits[fast ? 0 : 1]>(0) ? "no-cache" : "public", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", a<b, "Cache-Control", retries[fast ? 0 : 1]>(0) && policy || fallback, "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", a<b, "Content-Type", retries[fast ? 0 : 1]>(0) ? getMime<X,Y>(cfg) : "text/event-stream", "Cache-Control", "no-cache"]);',
            'res.writeHead(200, ["X", a<b, "Content-Type", c>(0) ? getMime<X,Y>(cfg) : "text/event-stream", "Cache-Control", "no-cache"]);',
            'res.writeHead(200, ["X", a<b, "Cache-Control", c>(0) && ready ? "custom" : "other", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", a<b, "Cache-Control", c>(0) || ready ? "custom" : "other", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", a<b, "Cache-Control", (flags | mask)>(0) ? "no-cache" : "public", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", a<b, "Cache-Control", (flags & 1)>(0) ? "no-cache" : "public", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", a<b, "Cache-Control", flags | mask>(0) ? "no-cache" : "public", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", a<b, "Cache-Control", CacheMap[key]>(0) ? "no-cache" : "public", "Content-Type", "text/event-stream"]);'
        ];
        for (const snippet of falseNegativeFixes) {
            assert.equal(detectHandRolledBoilerplate(snippet, '')[0]?.id, 'INV-LEGO-SSE', `raw R12 FN failed: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE', `.ts R12 FN failed: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(makeTsDiff(snippet))[0]?.id, 'INV-LEGO-SSE', `ts diff R12 FN failed: ${snippet}`);
        }

        const falsePositiveFixes = [
            'res.writeHead(200, ["X", read<Config, "Cache-Control", Other>(cfg) as string | undefined ?? "default", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", read<Config, "Cache-Control", Other>(cfg) as string ?? "default", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", read<Config, "Cache-Control", Other>(cfg) satisfies string ?? "default", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", read<Config, "Cache-Control", Other>(cfg) === undefined ?? "default", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", read<Config, "Content-Type", Other>(cfg) satisfies string ?? "text/event-stream", "Cache-Control", "no-cache"]);',
            'res.writeHead(200, ["Content-Type", "text/event-stream", "X", read<Config, "Cache-Control", (Config["Cache-Control"] | null), Other>(cfg)]);',
            'res.writeHead(200, ["Content-Type", "text/event-stream", "X", read<Config, "Cache-Control", ("no-cache" | "no-store"), Other>(cfg)]);',
            'res.writeHead(200, ["Content-Type", "text/event-stream", "X", read<Config, "Cache-Control", (Config extends { a: 1 } ? "no-cache" : "public"), Other>(cfg)]);',
            'res.writeHead(200, ["Content-Type", "text/event-stream", "X", read<Config, "Cache-Control", (keyof { "no-cache": 1 }), Other>(cfg)]);',
            'res.writeHead(200, ["Content-Type", "text/event-stream", "X", read<Config, "Cache-Control", (Extract<H, "no-cache">), Other>(cfg)]);',
            'res.writeHead(200, ["X", read<Config, "Content-Type", keyof Config>(cfg) === "text/event-stream" ? "yes" : "no", "Cache-Control", "no-cache"]);',
            'res.writeHead(200, ["X", read<keyof Config, "Cache-Control", Other>(cfg) === true ? "a" : "b", "Content-Type", "text/event-stream"]);'
        ];
        for (const snippet of falsePositiveFixes) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, ''), [], `raw R12 FP failed: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/sse.ts'), [], `.ts R12 FP failed: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(makeTsDiff(snippet)), [], `ts diff R12 FP failed: ${snippet}`);
        }
    });

    await t.test('20. R13-L1 regressions: masked union/intersect, as/satisfies logical tails, class extends rejection, paren cache assertions, indexed/union type params, and property-name primitives', () => {
        const makeTsDiff = (snippet) => [
            'diff --git a/src/sse.ts b/src/sse.ts',
            '--- a/src/sse.ts',
            '+++ b/src/sse.ts',
            '@@ -1,1 +1,1 @@',
            `+${snippet}`
        ].join('\n');

        const falseNegativeFixes = [
            // Carbon P1-1: masked union/intersection ignores string contents
            'res.writeHead(200, ["X", a<b, "Content-Type", "x | string">(0) ? "text/event-stream" : "text/plain", "Cache-Control", "no-cache"]);',
            'res.writeHead(200, ["X", a<b, "Content-Type", "x & number">(0) ? "text/event-stream" : "text/plain", "Cache-Control", "no-cache"]);',
            'res.writeHead(200, ["X", a<b, "Cache-Control", "a | string">(0) ? "no-cache" : "public", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", a<b, "Cache-Control", ("x | string")>(0) ? "no-cache" : "public", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", a<b, "Cache-Control", "foo\\" | \\"bar">(0) ? "no-cache" : "public", "Content-Type", "text/event-stream"]);',
            // Carbon P1-3: class ... extends ... and comma-reset hasExtends
            'res.writeHead(200, ["X", a<b, "Cache-Control", (class A extends B {}, fast ? 0 : 1)>(0) ? "no-cache" : "public", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", a<b, "Cache-Control", class A extends B {} >(0) ? "no-cache" : "public", "Content-Type", "text/event-stream"]);',
            // Astra #2: logical fallback preserves header alignment
            'res.writeHead(200, ["X", read<Config, T, "Cache-Control", Policy>(cfg) || "default", "Content-Type", "text/event-stream", "Cache-Control", "no-cache"]);',
            // Astra #5: parenthesized runtime cache assertions are not swallowed
            'res.writeHead(200, ["X", a<b, "Cache-Control", ("no-cache" as const), "Y", c>(0), "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", a<b, "Cache-Control", ("no-cache" satisfies string), "Y", c>(0), "Content-Type", "text/event-stream"]);',
            // Astra #6: property access named after primitive type does not trigger TS union/intersection
            'res.writeHead(200, ["X", a<b, "Content-Type", (cfg?.number & 1)>(0) ? "text/event-stream" : "text/plain", "Cache-Control", "no-cache"]);',
            // Control: mapped-type `as` inside `{ ... }` (cDepth > 0) stays valid TS generic
            'new Headers([["Content-Type", "text/event-stream"], ["Cache-Control", read<{ [K in keyof T as string]: number }, string>(cfg)]]);'
        ];
        for (const snippet of falseNegativeFixes) {
            assert.equal(detectHandRolledBoilerplate(snippet, '')[0]?.id, 'INV-LEGO-SSE', `raw R13 FN failed: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE', `.ts R13 FN failed: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(makeTsDiff(snippet))[0]?.id, 'INV-LEGO-SSE', `ts diff R13 FN failed: ${snippet}`);
        }

        const falsePositiveFixes = [
            // Carbon P1-2: as/satisfies + non-ternary logical tail
            'res.writeHead(200, ["X", read<Config, "Cache-Control", Other>(cfg) as string || "default", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", read<Config, "Cache-Control", Other>(cfg) satisfies string || "default", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", read<Config, "Cache-Control", Other>(cfg) as string && obj?.val, "Content-Type", "text/event-stream"]);',
            // Astra #1: generic call with logical fallback without cache directive
            'res.writeHead(200, ["X", read<Config, "Cache-Control", Policy>(cfg) || "default", "Content-Type", "text/event-stream"]);',
            // Astra #3: indexed access with type parameter
            'res.writeHead(200, ["X", read<Config, "Cache-Control", Config[K]>(cfg) ? "yes" : "no", "Content-Type", "text/event-stream"]);',
            // Astra #4: PascalCase union and intersection type args
            'res.writeHead(200, ["X", read<Config, "Cache-Control", A | B>(cfg) ? "yes" : "no", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", read<Config, "Cache-Control", A & B>(cfg) ? "yes" : "no", "Content-Type", "text/event-stream"]);'
        ];
        for (const snippet of falsePositiveFixes) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, ''), [], `raw R13 FP failed: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/sse.ts'), [], `.ts R13 FP failed: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(makeTsDiff(snippet)), [], `ts diff R13 FP failed: ${snippet}`);
        }
    });

    await t.test('21. R14-L1 regressions: nested generic commas in delimStack, cDepth-scoped class property types, runtime ?./~ operators, and zero-arg generic calls', () => {
        const makeTsDiff = (snippet) => [
            'diff --git a/src/sse.ts b/src/sse.ts',
            '--- a/src/sse.ts',
            '+++ b/src/sse.ts',
            '@@ -1,1 +1,1 @@',
            `+${snippet}`
        ].join('\n');

        const mustFlag = [
            // Carbon P1-1 & Astra P1-1: nested generic comma inside parenthesized conditional type in Headers tuple
            'new Headers([["Content-Type", "text/event-stream"], ["Cache-Control", read<(T extends Record<string, unknown> ? A : B), string>(cfg)]]);',
            // Control: runtime ternary after nested generic inside paren
            'res.writeHead(200, ["X", a<b, "Cache-Control", (Record<T extends U ? A : B, string>, fast ? 0 : 1)>(0) ? "no-cache" : "public", "Content-Type", "text/event-stream"]);',
            // Astra P1-2: dynamic logical cache value with definitive runtime syntax
            'res.writeHead(200, ["X", a<b, "Cache-Control", (cfg?.ttl)>(0) && cfg.policy || fallback, "Content-Type", "text/event-stream"]);',
            // Astra P1-3: assertion exemption must not suppress genuine MIME header when preceding expr has runtime syntax
            'res.writeHead(200, ["X", a<b, "Content-Type", (cfg?.ttl)>(0) as number && "text/event-stream" || "text/plain", "Cache-Control", "no-cache"]);',
            'res.writeHead(200, ["X", a<b, "Content-Type", (cfg?.ttl)>(0) satisfies number && "text/event-stream" || "text/plain", "Cache-Control", "no-cache"]);',
            // Astra P1-4: runtime bitwise complement / logical NOT
            'res.writeHead(200, ["X", a<b, "Cache-Control", (~Disabled & Active)>(0) ? "no-cache" : "public", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", a<b, "Cache-Control", (!Disabled & Active)>(0) ? "no-cache" : "public", "Content-Type", "text/event-stream"]);',
            // Astra P1-5: zero-arg generic call preserves real header alignment
            'res.writeHead(200, ["X", read<Config, T, "Cache-Control", Policy>() ? "yes" : "no", "Content-Type", "text/event-stream", "Cache-Control", "no-cache"]);'
        ];
        for (const snippet of mustFlag) {
            assert.equal(detectHandRolledBoilerplate(snippet, '')[0]?.id, 'INV-LEGO-SSE', `raw R14 FN failed: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE', `.ts R14 FN failed: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(makeTsDiff(snippet))[0]?.id, 'INV-LEGO-SSE', `ts diff R14 FN failed: ${snippet}`);
        }

        const mustPass = [
            // Carbon P1-1: nested generic comma inside parenthesized conditional type
            'res.writeHead(200, ["X", read<Config, "Cache-Control", (T extends Record<string, unknown> ? string : number)>(cfg) ? "yes" : "no", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", read<Config, "Cache-Control", ((T extends Map<K, V> ? A : B))>(cfg) ? "yes" : "no", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", read<Config, "Cache-Control", (T extends Pick<A, B> ? C : D)>(cfg) ? "yes" : "no", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", read<Config, "Cache-Control", (Record<T extends U ? A : B, string>)>(cfg) ? "yes" : "no", "Content-Type", "text/event-stream"]);',
            // Carbon P1-2: cDepth-scoped `class` property names in conditional types
            'res.writeHead(200, ["X", read<Config, "Cache-Control", T extends { class: string } ? "a" : "b">(cfg) ? "yes" : "no", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", read<Config, "Cache-Control", T extends { a: 1 } ? { class: string } : { b: 2 }>(cfg) ? "yes" : "no", "Content-Type", "text/event-stream"]);',
            // Mapped-type `as` inside `{...}` flat-array control
            'res.writeHead(200, ["X", read<Config, "Cache-Control", { [K in keyof T as string]: number }>(cfg), "Content-Type", "text/event-stream"]);',
            // Astra P1-5: zero-arg generic call cannot be a JS comparison operand
            'res.writeHead(200, ["X", read<Config, "Cache-Control", Policy>() ? "yes" : "no", "Content-Type", "text/event-stream"]);'
        ];
        for (const snippet of mustPass) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, ''), [], `raw R14 FP failed: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/sse.ts'), [], `.ts R14 FP failed: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(makeTsDiff(snippet)), [], `ts diff R14 FP failed: ${snippet}`);
        }
    });

    await t.test('22. R15-L1 regressions: nested conditional evidence in object types, indexed generic callees, and runtime assignment rejection', () => {
        const makeTsDiff = (snippet) => [
            'diff --git a/src/sse.ts b/src/sse.ts',
            '--- a/src/sse.ts',
            '+++ b/src/sse.ts',
            '@@ -1,1 +1,1 @@',
            `+${snippet}`
        ].join('\n');

        const mustFlag = [
            // Astra P1-1: nested conditional type inside { ... } preserves header alignment
            'res.writeHead(200, ["X", read<Config, T, "Cache-Control", Options<{ mode: T extends string ? A : B }>>(cfg) ? "yes" : "no", "Content-Type", "text/event-stream", "Cache-Control", "no-cache"]);',
            // Astra P1-2: indexed generic callees in Headers tuple
            'new Headers([["Content-Type", "text/event-stream"], ["Cache-Control", readers["policy"]<Config, string>()]]);',
            'new Headers([["Content-Type", "text/event-stream"], ["Cache-Control", readers["policy"]<Config, Other>(cfg)]]);',
            // JS indexed comparison control
            'res.writeHead(200, ["X-A", arr[0]<min, "Content-Type", "text/event-stream", "Cache-Control", "no-cache", "X-B", arr[1]>(0)]);',
            // Astra P1-3: runtime assignment inside generic arguments
            'res.writeHead(200, ["X", a<b, "Cache-Control", (ttl = cfg.ttl)>(0) && cfg.policy || fallback, "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", a<b, "Cache-Control", ttl = cfg.ttl, "Y", c>(0) && cfg.policy || fallback, "Content-Type", "text/event-stream"]);',
            // Valid generic function type default param control
            'new Headers([["Content-Type", "text/event-stream"], ["Cache-Control", read<(<T = string>(x: T) => T), string>(cfg)]]);'
        ];
        for (const snippet of mustFlag) {
            assert.equal(detectHandRolledBoilerplate(snippet, '')[0]?.id, 'INV-LEGO-SSE', `raw R15 FN failed: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE', `.ts R15 FN failed: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(makeTsDiff(snippet))[0]?.id, 'INV-LEGO-SSE', `ts diff R15 FN failed: ${snippet}`);
        }

        const mustPass = [
            // Astra P1-1 inverse 3-arg control
            'res.writeHead(200, ["X", read<Config, "Cache-Control", Options<{ mode: T extends string ? A : B }>>(cfg) ? "yes" : "no", "Content-Type", "text/event-stream"]);',
            // Astra P1-2 zero-arg indexed generic callee control
            'res.writeHead(200, ["X", readers["policy"]<Config, "Cache-Control", Policy>() ? "yes" : "no", "Content-Type", "text/event-stream"]);'
        ];
        for (const snippet of mustPass) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, ''), [], `raw R15 FP failed: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/sse.ts'), [], `.ts R15 FP failed: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(makeTsDiff(snippet)), [], `ts diff R15 FP failed: ${snippet}`);
        }
    });

    await t.test('23. R16-L1 regressions: braced JS class rejection, generic-arg spread rejection, indexed generic array types, and direct object conditional types', () => {
        const makeTsDiff = (snippet) => [
            'diff --git a/src/sse.ts b/src/sse.ts',
            '--- a/src/sse.ts',
            '+++ b/src/sse.ts',
            '@@ -1,1 +1,1 @@',
            `+${snippet}`
        ].join('\n');

        const mustFlag = [
            // Carbon P1-1: JS class expression inside braces must not suppress INV-LEGO-SSE
            'res.writeHead(200, ["X", a<b, "Content-Type", "text/event-stream", "Cache-Control", "no-cache", "Z", c<{ mode: class A extends B { x = cond ? 1 : 2 } }>0, "Y", d>(0)]);',
            'res.writeHead(200, ["X", a<b, "Content-Type", "text/event-stream", "Z", c<{ mode: class A extends B { x = cond ? 1 : 2 } }>0, "Y", d>(0) ? "yes" : "no", "Cache-Control", "no-cache"]);',
            'res.writeHead(200, ["X", a<b, "Content-Type", "text/event-stream", "Cache-Control", "no-cache", "Z", c<{ mode: class A extends B {}, opt?: 1 }>0, "Y", d>(0)]);',
            // JS object literal with property named `extends`
            'res.writeHead(200, ["X", a<b, "Cache-Control", { extends: cond ? 1 : 2 }>(0) ? "no-cache" : "public", "Content-Type", "text/event-stream"]);',
            // Astra P1-1: runtime spread at top level of generic arg list
            'res.writeHead(200, ["X-Low", arr[0]<min, ...extra, "Cache-Control", Limits["ttl"]>(0) ? "no-cache" : "public", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X-Low", a<b, ...extra, "Cache-Control", Config["ttl"]>(0) ? "no-cache" : "public", "Content-Type", "text/event-stream"]);',
            // Astra P1-2: indexed generic callee with array type arg
            'res.writeHead(200, ["X", readers["policy"]<Config, Rule[]>(cfg), "Content-Type", "text/event-stream", "Cache-Control", "no-cache"]);',
            'res.writeHead(200, ["X", readers["policy"]<Config, ns.Rule[][]>(cfg), "Content-Type", "text/event-stream", "Cache-Control", "no-cache"]);',
            // Astra P1-3: direct object conditional type preserves header alignment
            'res.writeHead(200, ["X", read<Config, T, "Cache-Control", { mode: T extends string ? A : B }>(cfg) ? "yes" : "no", "Content-Type", "text/event-stream", "Cache-Control", "no-cache"]);',
            // Valid rest-param & variadic-tuple controls
            'new Headers([["Content-Type", "text/event-stream"], ["Cache-Control", read<(...args: string[]) => void, [...T, string]>(cfg)]]);'
        ];
        for (const snippet of mustFlag) {
            assert.equal(detectHandRolledBoilerplate(snippet, '')[0]?.id, 'INV-LEGO-SSE', `raw R16 FN failed: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE', `.ts R16 FN failed: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(makeTsDiff(snippet))[0]?.id, 'INV-LEGO-SSE', `ts diff R16 FN failed: ${snippet}`);
        }

        const mustPass = [
            // Astra P1-3 inverse controls & property named `class`
            'res.writeHead(200, ["X", read<Config, "Cache-Control", { mode: T extends string ? A : B }>(cfg) ? "yes" : "no", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", read<Config, "Cache-Control", { class: T extends string ? A : B }>(cfg) ? "yes" : "no", "Content-Type", "text/event-stream"]);'
        ];
        for (const snippet of mustPass) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, ''), [], `raw R16 FP failed: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/sse.ts'), [], `.ts R16 FP failed: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(makeTsDiff(snippet)), [], `ts diff R16 FP failed: ${snippet}`);
        }
    });

    await t.test('24. R17-L1 regressions: TS class() method signatures, object-literal extends methods/accessors, and composite array types', () => {
        const makeTsDiff = (snippet) => [
            'diff --git a/src/sse.ts b/src/sse.ts',
            '--- a/src/sse.ts',
            '+++ b/src/sse.ts',
            '@@ -1,1 +1,1 @@',
            `+${snippet}`
        ].join('\n');

        const mustFlag = [
            // Astra P1-1: TS method signature named `class` inside conditional type preserves header alignment
            'res.writeHead(200, ["X", readers["policy"]<Config, T extends { class(): string } ? A : B>(cfg), "Content-Type", "text/event-stream", "Cache-Control", "no-cache"]);',
            // Carbon P1-1 & Astra P1-2: object-literal extends methods/accessors must not suppress INV-LEGO-SSE
            'res.writeHead(200, ["X", a<b, "Cache-Control", { extends() { return cond ? 1 : 2 } }>(0) ? "no-cache" : "public", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", a<b, "Cache-Control", { extends() {}, x: cond ? 1 : 2 }>(0) ? "no-cache" : "public", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", a<b, "Cache-Control", { extends() {}, opt?: 1 }>(0) ? "no-cache" : "public", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", a<b, "Cache-Control", { get extends() { return cond ? 1 : 0 } }.extends>(0) ? "no-cache" : "public", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", a<b, "Cache-Control", { set extends(v) { this.v = v ? 1 : 2 } }>(0) ? "no-cache" : "public", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", a<b, "Cache-Control", { async extends() { return cond ? 1 : 2 } }>(0) ? "no-cache" : "public", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", a<b, "Cache-Control", { *extends() { yield cond ? 1 : 2 } }>(0) ? "no-cache" : "public", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", a<b, "Cache-Control", { inner: { extends() { return cond ? 1 : 2 } } }>(0) ? "no-cache" : "public", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", a[0]<b, "Cache-Control", { extends() { return cond ? 1 : 2 } }>(0) ? "no-cache" : "public", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", a<b, "Cache-Control", { class: 1, extends() { return cond ? 1 : 2 } }>(0) ? "no-cache" : "public", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", a<b, "Cache-Control", { x: 1, extends(y) { return y ? "no-cache" : "public" } }>(0) ? "no-cache" : "public", "Content-Type", "text/event-stream"]);',
            // Astra P1-3: indexed generic calls with composite array types preserve header alignment
            'res.writeHead(200, ["X", readers["policy"]<Config, Config["rules"][]>(cfg), "Content-Type", "text/event-stream", "Cache-Control", "no-cache"]);',
            'res.writeHead(200, ["X", readers["policy"]<Config, { id: string }[]>(cfg), "Content-Type", "text/event-stream", "Cache-Control", "no-cache"]);',
            'res.writeHead(200, ["X", readers["policy"]<Config, [string, number][]>(cfg), "Content-Type", "text/event-stream", "Cache-Control", "no-cache"]);'
        ];
        for (const snippet of mustFlag) {
            assert.equal(detectHandRolledBoilerplate(snippet, '')[0]?.id, 'INV-LEGO-SSE', `raw R17 FN failed: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE', `.ts R17 FN failed: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(makeTsDiff(snippet))[0]?.id, 'INV-LEGO-SSE', `ts diff R17 FN failed: ${snippet}`);
        }

        const jsControls = [
            'res.writeHead(200, ["X", a<b, "Cache-Control", { get extends() { return cond ? 1 : 0 } }.extends>(0) ? "no-cache" : "public", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", a<b, "Cache-Control", { extends() { return cond ? 1 : 2 } }>(0) ? "no-cache" : "public", "Content-Type", "text/event-stream"]);'
        ];
        for (const snippet of jsControls) {
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.js')[0]?.id, 'INV-LEGO-SSE', `.js R17 control failed: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.mjs')[0]?.id, 'INV-LEGO-SSE', `.mjs R17 control failed: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.cjs')[0]?.id, 'INV-LEGO-SSE', `.cjs R17 control failed: ${snippet}`);
        }

        const mustPass = [
            // Inverse control for Astra P1-1: Cache-Control exclusively inside generic args
            'res.writeHead(200, ["X", readers["policy"]<Config, "Cache-Control", T extends { class(): string } ? A : B>(cfg) ? "yes" : "no", "Content-Type", "text/event-stream"]);',
            // Inverse control for nested object conditional with class() method signature
            'res.writeHead(200, ["X", read<Config, "Cache-Control", { mode: T extends { class(): string } ? A : B }>(cfg) ? "yes" : "no", "Content-Type", "text/event-stream"]);',
            // Inverse controls for Astra P1-3 composite array types
            'res.writeHead(200, ["X", readers["policy"]<Config, "Cache-Control", Config["rules"][]>(cfg) ? "yes" : "no", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", readers["policy"]<Config, "Cache-Control", { id: string }[]>(cfg) ? "yes" : "no", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", readers["policy"]<Config, "Cache-Control", [string, number][]>(cfg) ? "yes" : "no", "Content-Type", "text/event-stream"]);'
        ];
        for (const snippet of mustPass) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, ''), [], `raw R17 FP failed: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/sse.ts'), [], `.ts R17 FP failed: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(makeTsDiff(snippet)), [], `ts diff R17 FP failed: ${snippet}`);
        }
    });

    await t.test('25. R18-L1 regressions: exact TS/JS syntax disambiguation for conditional constraints, reserved member names, qualified keywords, Unicode/generic classes, and comparison array suffixes', () => {
        const makeTsDiff = (snippet) => [
            'diff --git a/src/sse.ts b/src/sse.ts',
            '--- a/src/sse.ts',
            '+++ b/src/sse.ts',
            '@@ -1,1 +1,1 @@',
            `+${snippet}`
        ].join('\n');

        const tsTypeCases = [
            // Astra R18 P1-1..P1-4
            'T extends (infer Item)[] ? Item : never',
            'T extends { return(): void } ? A : B',
            'typeof api.get extends Handler ? A : B',
            'ns.default[]',
            'café.default[]',
            // Carbon R18 P1-1
            '{ mode: T extends () => void ? A : B }',
            '{ mode: T extends (A | B) ? C : D }',
            '{ mode: T extends (Foo) ? A : B }',
            '{ mode: T extends <U>(x: U) => U ? A : B }',
            'T extends (Foo) ? A : B',
            'T extends (string) ? A : B',
            '{ mode: keyof T extends ("a" | "b") ? A : B }',
            '{ mode: T extends ((x: string) => number) ? A : B }',
            '{ mode: T extends (readonly string[]) ? A : B }',
            // Carbon R18 P1-3
            'T extends { return(): string } ? A : B',
            'T extends { throw: Error } ? A : B',
            'T extends { yield(): number } ? A : B',
            '{ mode: T extends { return(): string } ? A : B }',
            '{ return(): string }[]',
            '{ return: string }[]',
            // Extra hardening controls
            'as[]',
            'typeof api . class extends Handler ? A : B',
            '(x: unknown) => x is (string | number)',
            '{ readonly a: string }'
        ];

        for (const ty of tsTypeCases) {
            const mustFlagSse = `res.writeHead(200, ["X", readers["policy"]<Config, ${ty}>(cfg), "Content-Type", "text/event-stream", "Cache-Control", "no-cache"]);`;
            assert.equal(detectHandRolledBoilerplate(mustFlagSse, '')[0]?.id, 'INV-LEGO-SSE', `raw R18 FN failed: ${ty}`);
            assert.equal(detectHandRolledBoilerplate(mustFlagSse, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE', `.ts R18 FN failed: ${ty}`);
            assert.equal(detectHandRolledBoilerplate(makeTsDiff(mustFlagSse))[0]?.id, 'INV-LEGO-SSE', `ts diff R18 FN failed: ${ty}`);

            const mustPassInv = `res.writeHead(200, ["X", readers["policy"]<Config, "Cache-Control", ${ty}>(cfg) ? "yes" : "no", "Content-Type", "text/event-stream"]);`;
            assert.deepEqual(detectHandRolledBoilerplate(mustPassInv, ''), [], `raw R18 FP failed: ${ty}`);
            assert.deepEqual(detectHandRolledBoilerplate(mustPassInv, 'src/sse.ts'), [], `.ts R18 FP failed: ${ty}`);
            assert.deepEqual(detectHandRolledBoilerplate(makeTsDiff(mustPassInv)), [], `ts diff R18 FP failed: ${ty}`);
        }

        const runtimeMustFlag = [
            // Astra R18 P1-5: Unicode class expression
            'res.writeHead(200, ["X", a<b, "Cache-Control", { handler: class CaféPolicy extends Base { static ttl = cond ? 1 : 2 } }.handler.ttl>(0) ? "no-cache" : "public", "Content-Type", "text/event-stream"]);',
            // Astra R18 P1-6: runtime comparison before empty array literal
            'res.writeHead(200, ["X", a<b, "Cache-Control", 1<2> [] >(0) ? "no-cache" : "public", "Content-Type", "text/event-stream"]);',
            // Carbon R18 P1-2: class expressions with nested generics / arrow types
            'res.writeHead(200, ["X", a<b, "Cache-Control", { cls: class Foo<T extends Array<string>> { x = cond ? 1 : 2 } }>(0) ? "no-cache" : "public", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", a<b, "Cache-Control", { cls: class Foo<T extends { f: () => void }> { x = cond ? 1 : 2 } }>(0) ? "no-cache" : "public", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", a<b, "Cache-Control", { cls: class Foo<T extends Array<string>> extends Base { x = cond ? 1 : 2 } }>(0) ? "no-cache" : "public", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", a<b, "Cache-Control", { cls: class Foo<T extends Array<string>> { x = 1 } }[]>(0) ? "no-cache" : "public", "Content-Type", "text/event-stream"]);',
            // Carbon R18 P2-1: generic object-literal method named `extends`
            'res.writeHead(200, ["X", a<b, "Cache-Control", { extends<T extends string>(x: T) { cond ? 1 : 2 } }>(0) ? "no-cache" : "public", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", a<b, "Cache-Control", { x: 1, extends<T extends string>(x: T) { cond ? 1 : 2 } }>(0) ? "no-cache" : "public", "Content-Type", "text/event-stream"]);',
            // Contextual JS runtime controls
            'res.writeHead(200, ["X", a<b, "Cache-Control", typeof super.x>(0) ? "no-cache" : "public", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", a<b, "Cache-Control", typeof new.target>(0) ? "no-cache" : "public", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", a<b, "Cache-Control", (() => {})>(0) ? "no-cache" : "public", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", a<b, "Cache-Control", (() => ({ a: 1 }))>(0) ? "no-cache" : "public", "Content-Type", "text/event-stream"]);'
        ];
        for (const snippet of runtimeMustFlag) {
            assert.equal(detectHandRolledBoilerplate(snippet, '')[0]?.id, 'INV-LEGO-SSE', `raw R18 runtime FN failed: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE', `.ts R18 runtime FN failed: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(makeTsDiff(snippet))[0]?.id, 'INV-LEGO-SSE', `ts diff R18 runtime FN failed: ${snippet}`);
        }

        const jsExtControls = [
            'res.writeHead(200, ["X", a<b, "Cache-Control", { handler: class CaféPolicy extends Base { static ttl = cond ? 1 : 2 } }.handler.ttl>(0) ? "no-cache" : "public", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", a<b, "Cache-Control", 1<2> [] >(0) ? "no-cache" : "public", "Content-Type", "text/event-stream"]);'
        ];
        for (const snippet of jsExtControls) {
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.js')[0]?.id, 'INV-LEGO-SSE', `.js R18 control failed: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.mjs')[0]?.id, 'INV-LEGO-SSE', `.mjs R18 control failed: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.cjs')[0]?.id, 'INV-LEGO-SSE', `.cjs R18 control failed: ${snippet}`);
        }
    });

    await t.test('26. R19-L1 regressions: trailing type-argument commas, position-aware arrow generic types, and oversized type probes', () => {
        const makeTsDiff = (snippet) => [
            'diff --git a/src/sse.ts b/src/sse.ts',
            '--- a/src/sse.ts',
            '+++ b/src/sse.ts',
            '@@ -1,1 +1,1 @@',
            `+${snippet}`
        ].join('\n');

        const mustFlag = [
            // Astra P1-1: valid trailing comma preserves header alignment
            'res.writeHead(200, ["X", read<string,>(cfg), "Content-Type", "text/event-stream", "Cache-Control", "no-cache"]);',
            'res.writeHead(200, ["X", readers["policy"]<Config, Policy,>(cfg), "Content-Type", "text/event-stream", "Cache-Control", "no-cache"]);',
            // Invalid comma forms must NOT be treated as valid TS generics
            'res.writeHead(200, ["X", a<, "Cache-Control", "no-cache", "Content-Type", "text/event-stream", b>(0)]);',
            'res.writeHead(200, ["X", a<b, , "Cache-Control", "no-cache", "Content-Type", "text/event-stream", c>(0)]);',
            'res.writeHead(200, ["X", a<b, "Cache-Control", "no-cache", "Content-Type", "text/event-stream", c,,>(0)]);',
            // Astra P1-2: nonprimitive arrow function types preserve header alignment
            'res.writeHead(200, ["X", readers["policy"]<() => Policy, Config>(cfg), "Content-Type", "text/event-stream", "Cache-Control", "no-cache"]);',
            'res.writeHead(200, ["X", readers["policy"]<Config, () => {}>(cfg), "Content-Type", "text/event-stream", "Cache-Control", "no-cache"]);',
            // Runtime JS arrow controls STILL must flag
            'res.writeHead(200, ["X", a<b, "Cache-Control", (() => {})>(0) ? "no-cache" : "public", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", a<b, "Cache-Control", (() => ({ a: 1 }))>(0) ? "no-cache" : "public", "Content-Type", "text/event-stream"]);',
            'res.writeHead(200, ["X", a<b, "Cache-Control", () => Policy>(0) ? "no-cache" : "public", "Content-Type", "text/event-stream"]);',
            // Astra P2-1: oversized (> 16,384 chars) valid string literal tuple type preserves SSE detection
            `res.writeHead(200, ["X", read?.<Config, ["${'a'.repeat(17000)}"]>(cfg), "Content-Type", "text/event-stream", "Cache-Control", "no-cache"]);`
        ];
        for (const snippet of mustFlag) {
            assert.equal(detectHandRolledBoilerplate(snippet, '')[0]?.id, 'INV-LEGO-SSE', `raw R19 FN failed: ${snippet.slice(0, 120)}`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE', `.ts R19 FN failed: ${snippet.slice(0, 120)}`);
            assert.equal(detectHandRolledBoilerplate(makeTsDiff(snippet))[0]?.id, 'INV-LEGO-SSE', `ts diff R19 FN failed: ${snippet.slice(0, 120)}`);
        }

        const mustPass = [
            // Astra P1-1 inverse controls
            'res.writeHead(200, ["Content-Type", "text/event-stream", "X", read<Config, "Cache-Control", string,>(cfg)]);',
            'res.writeHead(200, ["Content-Type", "text/event-stream", "X", read<Config, "Cache-Control", Policy,>(cfg)]);',
            // Astra P1-2 inverse controls
            'res.writeHead(200, ["Content-Type", "text/event-stream", "X", read<() => Policy, "Cache-Control", Config>(cfg) ? "yes" : "no"]);',
            'res.writeHead(200, ["Content-Type", "text/event-stream", "X", read<Config, "Cache-Control", () => {}>(cfg) ? "yes" : "no"]);'
        ];
        for (const snippet of mustPass) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, ''), [], `raw R19 FP failed: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/sse.ts'), [], `.ts R19 FP failed: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(makeTsDiff(snippet)), [], `ts diff R19 FP failed: ${snippet}`);
        }
    });

    await t.test('27. R20-L1 regressions: fail-closed large comparison list probe and type-only MIME erasure across all header sinks', () => {
        const makeTsDiff = (snippet) => [
            'diff --git a/src/sse.ts b/src/sse.ts',
            '--- a/src/sse.ts',
            '+++ b/src/sse.ts',
            '@@ -1,1 +1,1 @@',
            `+${snippet}`
        ].join('\n');

        // Carbon R20 P1-1: joined comparison list overflow must fail closed (never swallow SSE headers)
        const ones99 = Array(99).fill('1').join(',');
        const big99 = `res.writeHead(200,["X",a<b,${ones99},"${'x'.repeat(261670)}","Cache-Control","no-cache","Content-Type","text/event-stream",c>(0)]);`;
        const ones999 = Array(999).fill('1').join(',');
        const big999 = `res.writeHead(200,["X",a<b,${ones999},"${'x'.repeat(260040)}","Cache-Control","no-cache","Content-Type","text/event-stream",c>(0)]);`;
        for (const snippet of [big99, big999]) {
            assert.equal(detectHandRolledBoilerplate(snippet, '')[0]?.id, 'INV-LEGO-SSE', 'raw R20 overflow FN failed');
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE', '.ts R20 overflow FN failed');
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.js')[0]?.id, 'INV-LEGO-SSE', '.js R20 overflow FN failed');
        }

        // Astra R20 P1-1: type-only MIME literals inside TS generic args must not trigger SSE detection
        const mustPass = [
            'res.writeHead(200, ["Content-Type", read<Config, "text/event-stream",>(cfg) ? "application/json" : "text/plain", "Cache-Control", "no-cache"]);',
            'res.writeHead(200, ["Content-Type", readers["policy"]<() => Policy, "text/event-stream">(cfg) ? "application/json" : "text/plain", "Cache-Control", "no-cache"]);',
            'res.setHeader("Content-Type", read<Config, "text/event-stream",>(cfg) ? "application/json" : "text/plain"); res.setHeader("Cache-Control", "no-cache");',
            'res.writeHead(200, { "Content-Type": read<Config, "text/event-stream",>(cfg) ? "application/json" : "text/plain", "Cache-Control": "no-cache" });',
            'new Headers([["Content-Type", read<Config, "text/event-stream",>(cfg) ? "application/json" : "text/plain"], ["Cache-Control", "no-cache"]]);',
            'headers["Content-Type"] = read<Config, "text/event-stream",>(cfg) ? "application/json" : "text/plain"; headers["Cache-Control"] = "no-cache";',
            'res.writeHead(200, ["Content-Type", await read<Config, "text/event-stream",>(cfg) ? "application/json" : "text/plain", "Cache-Control", "no-cache"]);'
        ];
        for (const snippet of mustPass) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, ''), [], `raw R20 type-only MIME FP failed: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/sse.ts'), [], `.ts R20 type-only MIME FP failed: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(makeTsDiff(snippet)), [], `ts diff R20 type-only MIME FP failed: ${snippet}`);
        }

        // Genuine runtime SSE MIME must still flag
        const mustFlag = [
            'res.writeHead(200, ["Content-Type", read<Config, "text/event-stream",>(cfg) ? "text/event-stream" : "text/plain", "Cache-Control", "no-cache"]);',
            'res.writeHead(200, ["Content-Type", "text/event-stream" as const, "Cache-Control", "no-cache"]);',
            'res.writeHead(200, ["Content-Type", flag < 1 ? "text/event-stream" : "text/plain", "Cache-Control", "no-cache"]);'
        ];
        for (const snippet of mustFlag) {
            assert.equal(detectHandRolledBoilerplate(snippet, '')[0]?.id, 'INV-LEGO-SSE', `raw R20 runtime MIME FN failed: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE', `.ts R20 runtime MIME FN failed: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(makeTsDiff(snippet))[0]?.id, 'INV-LEGO-SSE', `ts diff R20 runtime MIME FN failed: ${snippet}`);
        }
    });

    await t.test('28. R21-L1 regressions: multiline indexed assignment continuations, spread value erasure, and call-result generic callees', () => {
        const makeTsDiff = (snippet) => [
            'diff --git a/src/sse.ts b/src/sse.ts',
            '--- a/src/sse.ts',
            '+++ b/src/sse.ts',
            '@@ -1,1 +1,1 @@',
            ...snippet.split('\n').map((line) => `+${line}`)
        ].join('\n');

        const mustFlag = [
            // Astra P1-1: multiline indexed assignments with continuation operators
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = read<"text/event-stream">()\n  ?? "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = read<"text/event-stream">() ??\n  "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] =\n  read<"text/event-stream">() ? "text/event-stream" : "text/plain";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = read<"text/event-stream">()\n  ? "text/event-stream"\n  : "text/plain";',
            // Astra P1-2 Case A: spread arg with genuine runtime SSE MIME
            'res.setHeader("Cache-Control", "no-cache");\nres.setHeader("Content-Type", ...[read<"text/event-stream">() ? "text/event-stream" : "text/plain"] as const);',
            // Astra P1-2 Case B: call-result generic callee with genuine runtime SSE MIME & flat array alignment
            'res.setHeader("Cache-Control", "no-cache");\nres.setHeader("Content-Type", getReader()<"text/event-stream", string>() ? "text/event-stream" : "text/plain");',
            'res.writeHead(200, ["X", getReader()<Config, Rule[]>(cfg), "Content-Type", "text/event-stream", "Cache-Control", "no-cache"]);',
            // Runtime JS comparisons after `)` must STILL flag
            'res.writeHead(200, ["X", (a)<b, "Content-Type", "text/event-stream", "Cache-Control", "no-cache", "Y", c>(0)]);',
            'res.writeHead(200, ["X", getCount()<min, "Content-Type", "text/event-stream", "Cache-Control", "no-cache", "Y", c>(0)]);'
        ];
        for (const snippet of mustFlag) {
            assert.equal(detectHandRolledBoilerplate(snippet, '')[0]?.id, 'INV-LEGO-SSE', `raw R21 FN failed: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE', `.ts R21 FN failed: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(makeTsDiff(snippet))[0]?.id, 'INV-LEGO-SSE', `ts diff R21 FN failed: ${snippet}`);
        }

        // Unified diff where Cache-Control is context line and multiline Content-Type is added
        const ctxDiff = [
            'diff --git a/src/sse.ts b/src/sse.ts',
            '--- a/src/sse.ts',
            '+++ b/src/sse.ts',
            '@@ -1,2 +1,3 @@',
            ' headers["Cache-Control"] = "no-cache";',
            '+headers["Content-Type"] = read<"text/event-stream">()',
            '+  ?? "text/event-stream";'
        ].join('\n');
        assert.equal(detectHandRolledBoilerplate(ctxDiff)[0]?.id, 'INV-LEGO-SSE', 'context-diff R21 FN failed');

        const mustPass = [
            // Astra P1-1 inverse controls
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = read<"text/event-stream">()\n  ?? "text/plain";',
            'if (ok) { headers["Cache-Control"] = "no-cache"; headers["Content-Type"] = read<"text/event-stream">() ? "application/json" : "text/plain" }',
            'headers["Content-Type"] = "application/json"\nheaders["Cache-Control"] = "no-cache"',
            // Astra P1-2 Case A inverse controls (spread args with non-SSE runtime values)
            'res.setHeader("Cache-Control", "no-cache");\nres.setHeader("Content-Type",\n  ...[read<"text/event-stream">()\n    ? "application/json" : "text/plain"] as const);',
            'res.setHeader("Cache-Control", "no-cache");\nres.setHeader("Content-Type", ...[await read<"text/event-stream">() ? "application/json" : "text/plain"] as const);',
            // Astra P1-2 Case B inverse control (call-result generic callee with non-SSE runtime value)
            'res.setHeader("Cache-Control", "no-cache");\nres.setHeader("Content-Type",\n  getReader()<"text/event-stream", string>()\n    ? "application/json" : "text/plain");'
        ];
        for (const snippet of mustPass) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, ''), [], `raw R21 FP failed: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/sse.ts'), [], `.ts R21 FP failed: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(makeTsDiff(snippet)), [], `ts diff R21 FP failed: ${snippet}`);
        }
    });

    await t.test('29. R22-L1 regressions: member-access keywords, ASI as/satisfies, sequence commas, enclosing ternaries, and trailing comparison continuations', () => {
        const makeTsDiff = (snippet) => [
            'diff --git a/src/sse.ts b/src/sse.ts',
            '--- a/src/sse.ts',
            '+++ b/src/sse.ts',
            '@@ -1,1 +1,1 @@',
            ...snippet.split('\n').map((line) => `+${line}`)
        ].join('\n');

        const mustPassAllModes = [
            // Shared Carbon P1-1 & Astra P1-1a: member-access property names matching keywords
            ...['new', 'as', 'typeof', 'await', 'yield', 'satisfies'].flatMap((kw) => [
                `headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = cfg.${kw}\nconst body = "text/event-stream";`,
                `headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = formats.${kw}\nheaders["Accept"] = "text/event-stream";`
            ]),
            // Carbon P1-2: ASI compound assignment to `as`
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "text/plain"\nas += "text/event-stream";',
            // Astra P1-1b: sequence comma and enclosing ternary
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "application/json",\nheaders["Accept"] = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nupload\n  ? headers["Content-Type"] = "application/json"\n  : headers["Accept"] = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nconst x = upload ? headers["Content-Type"] = "application/json" : headers["Accept"] = "text/event-stream";'
        ];
        for (const snippet of mustPassAllModes) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, ''), [], `raw R22 FP failed: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/sse.ts'), [], `.ts R22 FP failed: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/sse.js'), [], `.js R22 FP failed: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(makeTsDiff(snippet)), [], `ts diff R22 FP failed: ${snippet}`);
        }

        const mustPassTs = [
            // Carbon P1-2: newline before `as string` (no LineTerminator here)
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = read<"text/event-stream">()\n  as string;',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = getReader()<"text/event-stream", string>()\n  as string;',
            // Red-team trap: type assertion ending a line before unrelated assignment
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = getMime() as Box<string>\nheaders["Accept"] = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = read<Config, "text/event-stream">() ? "application/json" : "text/plain";',
            // Astra P1-2: trailing `>` comparison continuations with non-SSE runtime branches
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] =\n  countMatches<"text/event-stream">() >\n  0 ? "application/json" : "text/plain";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = countMatches<"text/event-stream">() >\n  0 ? "application/json" : "text/plain";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = read<"text/event-stream">()\n  ?? count >\n  0 ? "application/json" : "text/plain";'
        ];
        for (const snippet of mustPassTs) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, ''), [], `raw R22 TS FP failed: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/sse.ts'), [], `.ts R22 TS FP failed: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(makeTsDiff(snippet)), [], `ts diff R22 TS FP failed: ${snippet}`);
        }

        // Genuine runtime SSE controls MUST still flag
        const mustFlagTs = [
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] =\n  countMatches<"text/event-stream">() >\n  0 ? "text/event-stream" : "text/plain";'
        ];
        for (const snippet of mustFlagTs) {
            assert.equal(detectHandRolledBoilerplate(snippet, '')[0]?.id, 'INV-LEGO-SSE', `raw R22 TS FN failed: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE', `.ts R22 TS FN failed: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(makeTsDiff(snippet))[0]?.id, 'INV-LEGO-SSE', `ts diff R22 TS FN failed: ${snippet}`);
        }
        const jsRuntimeFlag = 'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = count() >\n  0 ? "text/event-stream" : "text/plain";';
        assert.equal(detectHandRolledBoilerplate(jsRuntimeFlag, '')[0]?.id, 'INV-LEGO-SSE');
        assert.equal(detectHandRolledBoilerplate(jsRuntimeFlag, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE');
        assert.equal(detectHandRolledBoilerplate(jsRuntimeFlag, 'src/sse.js')[0]?.id, 'INV-LEGO-SSE');
        assert.equal(detectHandRolledBoilerplate(makeTsDiff(jsRuntimeFlag))[0]?.id, 'INV-LEGO-SSE');
    });

    await t.test('30. R23-L1 regressions: O(1) multiline assignments, await/dot/as-const/decimal-ternary continuations, spaced & non-null generic callees, and JSX/regex isolation', () => {
        const makeDiff = (snippet, file = 'src/sse.ts') => [
            `diff --git a/${file} b/${file}`,
            `--- a/${file}`,
            `+++ b/${file}`,
            '@@ -1,1 +1,1 @@',
            ...snippet.split('\n').map((line) => `+${line}`)
        ].join('\n');

        const makeCtxDiff = (rhs, file = 'src/sse.ts') => [
            `diff --git a/${file} b/${file}`,
            `--- a/${file}`,
            `+++ b/${file}`,
            '@@ -1,2 +1,3 @@',
            ' headers["Cache-Control"] = "no-cache";',
            ...`headers["Content-Type"] = ${rhs}`.split('\n').map((line) => `+${line}`)
        ].join('\n');

        // 1. Carbon & Astra P1-1: await across newline
        const awaitMustFlag = [
            'await\n  Promise.resolve("text/event-stream");',
            'ok && await\n  getMime("text/event-stream");',
            'cached ?? await\n  getMime("text/event-stream");',
            '!await\n  check() ? "text/event-stream" : "text/plain";',
            'void await\n  run() ?? "text/event-stream";'
        ];
        for (const rhs of awaitMustFlag) {
            const snippet = `headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = ${rhs}`;
            assert.equal(detectHandRolledBoilerplate(snippet, '')[0]?.id, 'INV-LEGO-SSE', `raw R23 await FN: ${rhs}`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE', `.ts R23 await FN: ${rhs}`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.js')[0]?.id, 'INV-LEGO-SSE', `.js R23 await FN: ${rhs}`);
            assert.equal(detectHandRolledBoilerplate(makeCtxDiff(rhs, 'src/sse.ts'))[0]?.id, 'INV-LEGO-SSE', `ts diff R23 await FN: ${rhs}`);
            assert.equal(detectHandRolledBoilerplate(makeCtxDiff(rhs, 'src/sse.js'))[0]?.id, 'INV-LEGO-SSE', `js diff R23 await FN: ${rhs}`);
        }

        const awaitAndAsiMustPass = [
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = cfg.await\nheaders["Accept"] = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = cfg.\n  await\nheaders["Accept"] = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = await\nconst next = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = yield\n"text/event-stream";'
        ];
        for (const snippet of awaitAndAsiMustPass) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, ''), [], `raw R23 await/yield FP: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/sse.ts'), [], `.ts R23 await/yield FP: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/sse.js'), [], `.js R23 await/yield FP: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(makeDiff(snippet)), [], `diff R23 await/yield FP: ${snippet}`);
        }

        // 2. Astra P1-2: cfg.\n return and as\n const
        for (const rhs of ['cfg.\n  return ?? "text/event-stream";', 'cfg?.\n  return ?? "text/event-stream";']) {
            const snippet = `headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = ${rhs}`;
            assert.equal(detectHandRolledBoilerplate(snippet, '')[0]?.id, 'INV-LEGO-SSE', `raw R23 dot-return FN: ${rhs}`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE', `.ts R23 dot-return FN: ${rhs}`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.js')[0]?.id, 'INV-LEGO-SSE', `.js R23 dot-return FN: ${rhs}`);
            assert.equal(detectHandRolledBoilerplate(makeCtxDiff(rhs, 'src/sse.js'))[0]?.id, 'INV-LEGO-SSE', `diff R23 dot-return FN: ${rhs}`);
        }

        const asConstMustPass = [
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = pick<"text/event-stream">() ? "text/plain" as\n  const : "text/html";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = as\nheaders["Accept"] = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "text/plain" as\n  const\nheaders["Accept"] = "text/event-stream";'
        ];
        for (const snippet of asConstMustPass) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, ''), [], `raw R23 as-const FP: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/sse.ts'), [], `.ts R23 as-const FP: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(makeDiff(snippet)), [], `diff R23 as-const FP: ${snippet}`);
        }

        // 3. Astra P1-3: spaced and non-null generic callees
        const genericMustFlag = [
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = read <Config, string>() ?? "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = read <Config, Policy>() ?? "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = read <Config, string>(cfg) ?? "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = read!<"text/event-stream", string>() ?? "text/event-stream";',
            'res.writeHead(200, ["X", a < b, "Cache-Control", "no-cache", "Content-Type", "text/event-stream", c > (0)]);'
        ];
        for (const snippet of genericMustFlag) {
            assert.equal(detectHandRolledBoilerplate(snippet, '')[0]?.id, 'INV-LEGO-SSE', `raw R23 generic FN: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE', `.ts R23 generic FN: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(makeDiff(snippet))[0]?.id, 'INV-LEGO-SSE', `diff R23 generic FN: ${snippet}`);
        }

        const genericMustPass = [
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = read!<"text/event-stream", string>() ?? "text/plain";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = read! <"text/event-stream", string>() ?? "text/plain";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = obj.read!<"text/event-stream", string>(cfg) ?? "text/plain";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = read <"text/event-stream", string>(cfg) ?? "text/plain";'
        ];
        for (const snippet of genericMustPass) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, ''), [], `raw R23 generic FP: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/sse.ts'), [], `.ts R23 generic FP: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(makeDiff(snippet)), [], `diff R23 generic FP: ${snippet}`);
        }

        // 4. Astra P1-4: decimal ternary `?.5`
        const decTernaryFlag = 'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = mobile?.5 < q ? "text/html" : "text/plain" : "text/event-stream";';
        assert.equal(detectHandRolledBoilerplate(decTernaryFlag, '')[0]?.id, 'INV-LEGO-SSE');
        assert.equal(detectHandRolledBoilerplate(decTernaryFlag, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE');
        assert.equal(detectHandRolledBoilerplate(decTernaryFlag, 'src/sse.js')[0]?.id, 'INV-LEGO-SSE');
        assert.equal(detectHandRolledBoilerplate(makeDiff(decTernaryFlag))[0]?.id, 'INV-LEGO-SSE');

        const decTernaryPass = 'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = mobile?.5 < q ? "text/html" : "text/plain" : "application/json";';
        assert.deepEqual(detectHandRolledBoilerplate(decTernaryPass, ''), []);
        assert.deepEqual(detectHandRolledBoilerplate(decTernaryPass, 'src/sse.ts'), []);
        assert.deepEqual(detectHandRolledBoilerplate(decTernaryPass, 'src/sse.js'), []);
        assert.deepEqual(detectHandRolledBoilerplate(makeDiff(decTernaryPass)), []);

        // 5. Astra P1-5 & Carbon P2-2: unbounded continuation chains > 16 lines + P2-1 perf guard
        const chainRhs20 = Array.from({ length: 20 }, (_, i) => `opt[${i}]`).concat('"text/event-stream"').join('\n  ?? ');
        const chainSnippet20 = `headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = ${chainRhs20};`;
        assert.equal(detectHandRolledBoilerplate(chainSnippet20, '')[0]?.id, 'INV-LEGO-SSE');
        assert.equal(detectHandRolledBoilerplate(chainSnippet20, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE');
        assert.equal(detectHandRolledBoilerplate(chainSnippet20, 'src/sse.js')[0]?.id, 'INV-LEGO-SSE');
        assert.equal(detectHandRolledBoilerplate(makeCtxDiff(chainRhs20))[0]?.id, 'INV-LEGO-SSE');

        const perfRhs = Array.from({ length: 16 }, (_, i) => `a[${i}] +`).join('\n') + '\n"text/plain";';
        const perfSnippet = Array.from({ length: 20 }, () => `headers["Content-Type"] = ${perfRhs}`).join('\n');
        const perfStart = Date.now();
        detectHandRolledBoilerplate(perfSnippet, 'src/sse.ts');
        assert.ok(Date.now() - perfStart < 200, `R23 perf regression: expected <200ms`);

        // 6. Astra P1-6 & Carbon P2-3: JSX, union generic, postfix `!`, regex, and decimal-literal isolation
        const isolationMustPass = [
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = mimeFor(<Page />)\nheaders["Accept"] = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = getMime()!\nheaders["Accept"] = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = /text\\/plain/\nheaders["Accept"] = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = 1.\nheaders["Accept"] = "text/event-stream";'
        ];
        for (const snippet of isolationMustPass) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, ''), [], `raw R23 isolation FP: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/sse.jsx'), [], `.jsx R23 isolation FP: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/sse.tsx'), [], `.tsx R23 isolation FP: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/sse.ts'), [], `.ts R23 isolation FP: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(makeDiff(snippet, 'src/sse.tsx')), [], `diff R23 isolation FP: ${snippet}`);
        }
        const jsxOnlyIsolation = [
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = <Page />\nheaders["Accept"] = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = <Page>ok</Page>\nheaders["Accept"] = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "text/plain"\n<StreamBadge mode="text/event-stream" />'
        ];
        for (const snippet of jsxOnlyIsolation) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, ''), [], `raw R23 JSX FP: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/sse.jsx'), [], `.jsx R23 JSX FP: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/sse.tsx'), [], `.tsx R23 JSX FP: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(makeDiff(snippet, 'src/sse.tsx')), [], `diff R23 JSX FP: ${snippet}`);
        }
        const tsUnionGenericIso = 'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = getMime() as string | Box<string>\nheaders["Accept"] = "text/event-stream";';
        assert.deepEqual(detectHandRolledBoilerplate(tsUnionGenericIso, ''), [], 'raw R23 TS union generic isolation FP');
        assert.deepEqual(detectHandRolledBoilerplate(tsUnionGenericIso, 'src/sse.tsx'), [], '.tsx R23 TS union generic isolation FP');
        assert.deepEqual(detectHandRolledBoilerplate(tsUnionGenericIso, 'src/sse.ts'), [], '.ts R23 TS union generic isolation FP');
        assert.deepEqual(detectHandRolledBoilerplate(makeDiff(tsUnionGenericIso, 'src/sse.tsx')), [], 'diff R23 TS union generic isolation FP');

        const operatorMustFlag = [
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = !\n  flag ? "text/event-stream" : "text/plain";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = 10 /\n  2 ? "text/event-stream" : "text/plain";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = count as Box<number> >\n  0 ? "text/event-stream" : "text/plain";'
        ];
        for (const snippet of operatorMustFlag) {
            assert.equal(detectHandRolledBoilerplate(snippet, '')[0]?.id, 'INV-LEGO-SSE', `raw R23 operator FN: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE', `.ts R23 operator FN: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(makeDiff(snippet))[0]?.id, 'INV-LEGO-SSE', `diff R23 operator FN: ${snippet}`);
        }
    });

    await t.test('31. R24-L1 regressions: balanced TS type-context scanner, iterative value endings, JSX scoping, division-by-regex, await/yield/void rules, and call-arg generic disambiguation', () => {
        const makeDiff = (snippet, file = 'src/sse.ts') => [
            `diff --git a/${file} b/${file}`,
            `--- a/${file}`,
            `+++ b/${file}`,
            '@@ -1,1 +1,1 @@',
            ...snippet.split('\n').map((line) => `+${line}`)
        ].join('\n');

        // 1. Carbon P1-1: bitwise | / & after parenthesized or ternary `as` must NOT spoof TS type context
        const bitwiseAfterAs = [
            'res.writeHead(200, ["X", (x as number) | a < b, "Cache-Control", "no-cache", "Content-Type", "text/event-stream", c > (0)]);',
            'res.writeHead(200, ["X", (x as string) & a < b, "Cache-Control", "no-cache", "Content-Type", "text/event-stream", c > (0)]);',
            'res.writeHead(200, ["X", (flag ? x as number : y) | a < b, "Cache-Control", "no-cache", "Content-Type", "text/event-stream", c > (0)]);'
        ];
        for (const snippet of bitwiseAfterAs) {
            assert.equal(detectHandRolledBoilerplate(snippet, '')[0]?.id, 'INV-LEGO-SSE', `raw R24 bitwise-as FN: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE', `.ts R24 bitwise-as FN: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(makeDiff(snippet))[0]?.id, 'INV-LEGO-SSE', `diff R24 bitwise-as FN: ${snippet}`);
        }

        // 2. Carbon P1-2 & Astra P1-6: complex & long TS union/intersection assertions must isolate next statement
        const complexUnions = [
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = getMime() as Map<K,V> | Box<string>\nheaders["Accept"] = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = getMime() as Map<K,V> | Box<"text/event-stream">\nconst a = 1;',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = getMime() as Record<string, string> | Box<string>\nheaders["Accept"] = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = getMime() as { a: string } | Box<string>\nheaders["Accept"] = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = getMime() as (() => string) | Box<string>\nheaders["Accept"] = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = getMime() as [string, number] | Box<string>\nheaders["Accept"] = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = getMime() as (T extends U ? A : B) | Box<string>\nheaders["Accept"] = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = getMime() satisfies Record<string, string> | Box<string>\nheaders["Accept"] = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = getMime() as FirstLongUnionMemberType | SecondLongUnionMemberType | ThirdLongUnionMemberType | FourthLongUnionMemberType | Box<string>\nheaders["Accept"] = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = getMime() as\n  | string\n  | Box<string>\nheaders["Accept"] = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = getMime() as -1 | Box<string>\nheaders["Accept"] = "text/event-stream";'
        ];
        for (const snippet of complexUnions) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, ''), [], `raw R24 union FP: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/sse.ts'), [], `.ts R24 union FP: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(makeDiff(snippet)), [], `diff R24 union FP: ${snippet}`);
        }

        // 3. Astra P1-1: deep `!` chains must not overflow call stack
        const bang12k = `headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = ${'!'.repeat(12000)}\nflag ? "text/event-stream" : "text/plain";`;
        const bangStart = Date.now();
        assert.equal(detectHandRolledBoilerplate(bang12k, 'src/sse.js')[0]?.id, 'INV-LEGO-SSE', 'R24 12k bangs FN');
        assert.equal(detectHandRolledBoilerplate(makeDiff(bang12k, 'src/sse.js'))[0]?.id, 'INV-LEGO-SSE', 'R24 12k bangs diff FN');
        const bangLines = `headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = ${'!\n'.repeat(4000)}flag ? "text/event-stream" : "text/plain";`;
        assert.equal(detectHandRolledBoilerplate(bangLines, 'src/sse.js')[0]?.id, 'INV-LEGO-SSE', 'R24 4k bang lines FN');
        assert.ok(Date.now() - bangStart < 200, 'R24 deep bang chains exceeded 200ms');

        // 4. Carbon P1-3 & Astra P1-5: value endings (`1.`, `/re/`, `++`, `--`), `> !`, prefix `++`/`--`
        const valueEndMustFlagTs = [
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = 1. as\n  number ? "text/event-stream" : "text/plain";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = /text\\/plain/ as\n  unknown ? "text/event-stream" : "text/plain";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = count++ as\n  number ? "text/event-stream" : "text/plain";'
        ];
        for (const snippet of valueEndMustFlagTs) {
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE', `.ts R24 value-end FN: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(makeDiff(snippet))[0]?.id, 'INV-LEGO-SSE', `diff R24 value-end FN: ${snippet}`);
        }
        const valueEndMustFlagJs = [
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = 1. in\n  obj ? "text/event-stream" : "text/plain";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = 1. instanceof\n  Number ? "text/event-stream" : "text/plain";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = /text\\/plain/ instanceof\n  RegExp ? "text/event-stream" : "text/plain";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = count++ in\n  obj ? "text/event-stream" : "text/plain";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = count-- in\n  obj ? "text/event-stream" : "text/plain";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = count > !\n  flag ? "text/event-stream" : "text/plain";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = ++\n  i ? "text/event-stream" : "text/plain";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = --\n  i ? "text/event-stream" : "text/plain";'
        ];
        for (const snippet of valueEndMustFlagJs) {
            assert.equal(detectHandRolledBoilerplate(snippet, '')[0]?.id, 'INV-LEGO-SSE', `raw R24 js-value-end FN: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.js')[0]?.id, 'INV-LEGO-SSE', `.js R24 js-value-end FN: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(makeDiff(snippet, 'src/sse.js'))[0]?.id, 'INV-LEGO-SSE', `diff R24 js-value-end FN: ${snippet}`);
        }
        const valueEndMustPass = [
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = /text\\/plain/!\nheaders["Accept"] = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = 1.!\nheaders["Accept"] = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = count++\nheaders["Accept"] = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = count--\nheaders["Accept"] = "text/event-stream";'
        ];
        for (const snippet of valueEndMustPass) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/sse.ts'), [], `.ts R24 value-end FP: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(makeDiff(snippet)), [], `diff R24 value-end FP: ${snippet}`);
        }

        // 5. Carbon P1-4 & Astra P1-4: JSX lookahead scoped away from `.js` and TS generics
        for (const snippet of [
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = count\n<limit> 0 ? "text/event-stream" : "text/plain";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = size\n<max>>1 ? "text/event-stream" : "text/plain";'
        ]) {
            assert.equal(detectHandRolledBoilerplate(snippet, '')[0]?.id, 'INV-LEGO-SSE', `raw R24 cmp FN: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.js')[0]?.id, 'INV-LEGO-SSE', `.js R24 cmp FN: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(makeDiff(snippet, 'src/sse.js'))[0]?.id, 'INV-LEGO-SSE', `diff R24 cmp FN: ${snippet}`);
        }
        for (const snippet of [
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = read\n  <Config>() ?? "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = read!\n  <number>() ?? "text/event-stream";'
        ]) {
            assert.equal(detectHandRolledBoilerplate(snippet, '')[0]?.id, 'INV-LEGO-SSE', `raw R24 generic-nl FN: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE', `.ts R24 generic-nl FN: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.tsx')[0]?.id, 'INV-LEGO-SSE', `.tsx R24 generic-nl FN: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(makeDiff(snippet, 'src/sse.tsx'))[0]?.id, 'INV-LEGO-SSE', `diff R24 generic-nl FN: ${snippet}`);
        }
        for (const snippet of [
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "text/plain"\n<StreamBadge {...props} mode="text/event-stream" />',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "text/plain"\n<List<Item> mode="text/event-stream" />'
        ]) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, ''), [], `raw R24 jsx FP: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/sse.jsx'), [], `.jsx R24 jsx FP: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/sse.tsx'), [], `.tsx R24 jsx FP: ${snippet}`);
        }

        // 6. Carbon P1-5 & Astra P2-3: division-by-regex isolation
        for (const snippet of [
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = 1 / /text\\/plain/\nheaders["Accept"] = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = (a) / /b/\nheaders["Accept"] = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = a++ / /text\\/plain/\nheaders["Accept"] = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = a / /x/\nheaders["Accept"] = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = /a/ / /b/\nheaders["Accept"] = "text/event-stream";'
        ]) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, ''), [], `raw R24 div-regex FP: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/sse.js'), [], `.js R24 div-regex FP: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(makeDiff(snippet, 'src/sse.js')), [], `diff R24 div-regex FP: ${snippet}`);
        }
        const regexDivFlag = 'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = /a/ /\n  2 ? "text/event-stream" : "text/plain";';
        assert.equal(detectHandRolledBoilerplate(regexDivFlag, 'src/sse.js')[0]?.id, 'INV-LEGO-SSE');

        // 7. Astra P1-2 & Carbon P2-2: await import(), CJS await\nlet, and await\nwith
        for (const snippet of [
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = ok ? await\n  import("./mime.js").then(m => m.type)\n  : "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = await\n  import("./mime.js").then(m => m.type) ?? "text/event-stream";'
        ]) {
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.js')[0]?.id, 'INV-LEGO-SSE', `.js R24 await-import FN: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(makeDiff(snippet, 'src/sse.js'))[0]?.id, 'INV-LEGO-SSE', `diff R24 await-import FN: ${snippet}`);
        }
        for (const snippet of [
            'const await = "text/plain";\nheaders["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = await\nlet mime = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = await\nwith (x) { headers["Accept"] = "text/event-stream"; }'
        ]) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/sse.js'), [], `.js R24 cjs-await FP: ${snippet}`);
        }

        // 8. Astra P1-3 & yield ASI controls
        for (const snippet of [
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = ok ? getMime\n  () : "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = ok ? types\n  [0] : "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = ok ? n\n  / 2 : "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = ok ? yield\n  : "text/event-stream";'
        ]) {
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.js')[0]?.id, 'INV-LEGO-SSE', `.js R24 ternary/yield FN: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(makeDiff(snippet, 'src/sse.js'))[0]?.id, 'INV-LEGO-SSE', `diff R24 ternary/yield FN: ${snippet}`);
        }
        for (const snippet of [
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = yield\n("text/event-stream");',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = yield\n["text/event-stream"];',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = yield\n+ "text/event-stream";'
        ]) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/sse.js'), [], `.js R24 yield-asi FP: ${snippet}`);
        }

        // 9. Astra P1-7: terminal TS `void` vs JS unary `void`
        for (const snippet of [
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = getMime() as string | void\nheaders["Accept"] = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = getMime() satisfies string | void\nconst next = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = getMime() as () => void\nheaders["Accept"] = "text/event-stream";'
        ]) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/sse.ts'), [], `.ts R24 void-type FP: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(makeDiff(snippet)), [], `diff R24 void-type FP: ${snippet}`);
        }
        const jsUnaryVoid = 'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = () => void\n  run() ?? "text/event-stream";';
        assert.equal(detectHandRolledBoilerplate(jsUnaryVoid, 'src/sse.js')[0]?.id, 'INV-LEGO-SSE');

        // 10. Astra P1-8, P2-1/P2-2/P2-4/P2-5 & Carbon P2-1/P2-6
        for (const snippet of [
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = read <Config, Policy>(...args) ?? "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = read <Config, Policy>(cfg,) ?? "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = of!<Config, string>() ?? "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = read!<Config, string>`abc` ?? "text/event-stream";',
            'res.writeHead(200, ["X", a! < b, "Cache-Control", "no-cache", "Content-Type", "text/event-stream", c > (0)]);'
        ]) {
            assert.equal(detectHandRolledBoilerplate(snippet, '')[0]?.id, 'INV-LEGO-SSE', `raw R24 call-arg FN: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE', `.ts R24 call-arg FN: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(makeDiff(snippet))[0]?.id, 'INV-LEGO-SSE', `diff R24 call-arg FN: ${snippet}`);
        }
        for (const snippet of [
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = read <"text/event-stream", Policy>(...args) ?? "text/plain";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = read <"text/event-stream", Policy>(cfg,) ?? "text/plain";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = obj.read!!<"text/event-stream">() ?? "text/plain";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "text/plain"\nin$.next("text/event-stream");'
        ]) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, ''), [], `raw R24 call-arg FP: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/sse.ts'), [], `.ts R24 call-arg FP: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(makeDiff(snippet)), [], `diff R24 call-arg FP: ${snippet}`);
        }

        const blankLines16k = `headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = a +${'\n'.repeat(16000)}"text/event-stream";`;
        const blankStart = Date.now();
        assert.equal(detectHandRolledBoilerplate(blankLines16k, 'src/sse.js')[0]?.id, 'INV-LEGO-SSE', 'R24 16k blank lines FN');
        assert.ok(Date.now() - blankStart < 200, 'R24 16k blank lines exceeded 200ms');
    });

    await t.test('32. R25-L1 regressions: BOM/CR regexes, string-indexed & numeric TS assertions, non-null args, call/index ASI, Unicode/bang postfix, JSX bare-tag closing, and O(N) lookahead', () => {
        const makeDiff = (snippet, file = 'src/sse.ts') => [
            `diff --git a/${file} b/${file}`,
            `--- a/${file}`,
            `+++ b/${file}`,
            '@@ -1,1 +1,1 @@',
            ...snippet.split('\n').map((line) => `+${line}`)
        ].join('\n');

        // 1. Astra P1-1: BOM-prefixed imports and declarations + P1-8: 16k CR backtracking
        assert.equal(detectHandRolledBoilerplate('\uFEFFimport { Pool } from "pg"; new Pool();', 'src/db.js')[0]?.id, 'INV-LEGO-DB');
        assert.equal(detectHandRolledBoilerplate('\uFEFFimport { DatabaseSync as DB } from "node:sqlite"; new DB(":memory:");', 'src/db.js')[0]?.id, 'INV-LEGO-DB');
        assert.equal(detectHandRolledBoilerplate('\uFEFFimport Database from "better-sqlite3"; new Database(":memory:");', 'src/db.js')[0]?.id, 'INV-LEGO-DB');
        assert.equal(detectHandRolledBoilerplate('\uFEFFconst headers = { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" };', 'src/sse.js')[0]?.id, 'INV-LEGO-SSE');
        assert.deepEqual(detectHandRolledBoilerplate('\uFEFFimport { sseResponse } from "@krusch/toolkit/streaming";\nres.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });', 'src/sse.js'), []);
        assert.deepEqual(detectHandRolledBoilerplate('\uFEFFfrom krusch_toolkit.fastapi_app import sse_event_response\nheaders["Content-Type"] = "text/event-stream"\nheaders["Cache-Control"] = "no-cache"', 'src/sse.py'), []);

        const cr16k = `headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = x +${'\r'.repeat(16000)}\n"text/event-stream";`;
        const crStart = Date.now();
        assert.equal(detectHandRolledBoilerplate(cr16k, 'src/sse.js')[0]?.id, 'INV-LEGO-SSE', 'R25 16k CR FN');
        assert.ok(Date.now() - crStart < 200, 'R25 16k CR exceeded 200ms');

        // 2. Carbon P1-1 & P2-4: string/template indexed-access & nested template literal types
        const strIndexedAndTpl = [
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = getMime() as "a"["length"] | Box<string>\nheaders["Accept"] = "text/event-stream";',
            "headers[\"Cache-Control\"] = \"no-cache\";\nheaders[\"Content-Type\"] = getMime() as 'a'['length'] | Box<string>\nheaders[\"Accept\"] = \"text/event-stream\";",
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = getMime() as `a`["length"] | Box<string>\nheaders["Accept"] = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = getMime() as "a"["length"] | void\nheaders["Accept"] = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = getMime() as `${"a" | `b`}` | Box<string>\nheaders["Accept"] = "text/event-stream";'
        ];
        for (const snippet of strIndexedAndTpl) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/sse.ts'), [], `.ts R25 str-idx FP: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(makeDiff(snippet)), [], `diff R25 str-idx FP: ${snippet}`);
        }

        // 3. Carbon P1-2 & Astra P1-5: decimal-dot, exponent, and leading-dot numeric TS type assertions
        const numAssertions = [
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = 12. as Box<string>\nheaders["Accept"] = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = 1. as number | Box<string>\nheaders["Accept"] = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = 12. satisfies number | Box<number>\nheaders["Accept"] = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = 12. as\n  void\nheaders["Accept"] = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = 12. as string | void\nheaders["Accept"] = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = x as 1e-5 | Box<string>\nheaders["Accept"] = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = x as 1E+5 | Box<string>\nheaders["Accept"] = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = x as .5 | Box<string>\nheaders["Accept"] = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = x as -.5 | Box<string>\nheaders["Accept"] = "text/event-stream";'
        ];
        for (const snippet of numAssertions) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/sse.ts'), [], `.ts R25 num-assert FP: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(makeDiff(snippet)), [], `diff R25 num-assert FP: ${snippet}`);
        }

        // 4. Astra P1-2: non-null generic calls with ordinary args (plus flat-array safety)
        assert.equal(detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = read!<Config, Policy>(cfg) ?? "text/event-stream";', 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE');
        assert.equal(detectHandRolledBoilerplate('res.setHeader("Cache-Control", "no-cache");\nres.setHeader("Content-Type", read!<Config, Policy>(cfg) ?? "text/event-stream");', 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE');
        assert.deepEqual(detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = read!<"text/event-stream", Policy>(cfg) ?? "text/plain";', 'src/sse.ts'), []);
        assert.deepEqual(detectHandRolledBoilerplate('res.setHeader("Cache-Control", "no-cache");\nres.setHeader("Content-Type", read!<"text/event-stream", Policy>(cfg) ?? "text/plain");', 'src/sse.ts'), []);
        assert.equal(detectHandRolledBoilerplate('res.writeHead(200, ["X", a! < b, "Cache-Control", "no-cache", "Content-Type", "text/event-stream", c > (0)]);', 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE');

        // 5. Astra P1-3: call/index/template continuation suppressed after TS assertion or postfix update
        for (const snippet of [
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "text/plain" as string\n["text/event-stream"].forEach(log);',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = count++\n["text/event-stream"].forEach(log);',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = getMime() as Box<string>\n("text/event-stream");'
        ]) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/sse.ts'), [], `.ts R25 asi FP: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(makeDiff(snippet)), [], `diff R25 asi FP: ${snippet}`);
        }
        assert.equal(detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = ok ? types\n  [0] : "text/event-stream";', 'src/sse.js')[0]?.id, 'INV-LEGO-SSE');

        // 6. Astra P1-4: non-null and Unicode postfix updates
        assert.deepEqual(detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = n!++\nheaders["Accept"] = "text/event-stream";', 'src/sse.ts'), []);
        assert.deepEqual(detectHandRolledBoilerplate('let π = 0;\nheaders["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = π++\nheaders["Accept"] = "text/event-stream";', 'src/sse.js'), []);

        // 7. Astra P1-6 & Carbon P2-2/P2-5: bare JSX tag closing, raw comparisons, >64ch JSX tags & await spacing
        for (const ext of ['src/sse.jsx', 'src/sse.tsx']) {
            assert.equal(detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = count\n<limit> 0 ? "text/event-stream" : "text/plain";', ext)[0]?.id, 'INV-LEGO-SSE', `${ext} bare <limit> FN`);
            assert.equal(detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = size\n<max>>1 ? "text/event-stream" : "text/plain";', ext)[0]?.id, 'INV-LEGO-SSE', `${ext} bare <max>>1 FN`);
        }
        assert.equal(detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = a\n<b in obj ? "text/event-stream" : "text/plain";', '')[0]?.id, 'INV-LEGO-SSE');
        assert.equal(detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = a\n</foo/.test(x) ? "text/event-stream" : "text/plain";', '')[0]?.id, 'INV-LEGO-SSE');
        assert.deepEqual(detectHandRolledBoilerplate(`headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "text/plain"\n<${'A'.repeat(70)} mode="text/event-stream" />`, 'src/sse.tsx'), []);
        assert.equal(detectHandRolledBoilerplate(`headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = await\nimport${' '.repeat(65)}("./m").then(() => "text/event-stream");`, 'src/sse.js')[0]?.id, 'INV-LEGO-SSE');
        assert.deepEqual(detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = await\nlet{mime} = { mime: "text/event-stream" };', 'src/sse.js'), []);
        assert.deepEqual(detectHandRolledBoilerplate(`headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = await\nlet${' '.repeat(65)}x = "text/event-stream";`, 'src/sse.js'), []);

        // 8. Astra P1-7, P2-6, P2-7: quadratic guards
        const t1 = Date.now();
        detectHandRolledBoilerplate(`headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = x${'\n< x'.repeat(4000)} ? "text/event-stream" : "text/plain";`, 'src/sse.ts');
        detectHandRolledBoilerplate(`headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = x${'\n< x'.repeat(4000)} > 0 ? "text/event-stream" : "text/plain";`, 'src/sse.ts');
        detectHandRolledBoilerplate(`headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = ${' '.repeat(8000)}typeof${'!\n'.repeat(8000)}x;`, 'src/sse.js');
        detectHandRolledBoilerplate(`const headers: Record<string, string>${'\n'.repeat(16000)}= { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" };`, 'src/sse.ts');
        assert.ok(Date.now() - t1 < 400, `R25 quadratic guard exceeded 400ms (${Date.now() - t1}ms)`);

        // 9. Astra P2-1, P2-2, P2-5
        assert.equal(detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = this!<Config, string>() ?? "text/event-stream";', 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE');
        assert.equal(detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = read<string, string>`x` ?? "text/event-stream";', 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE');
        assert.deepEqual(detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = a! / /b/\nheaders["Accept"] = "text/event-stream";', 'src/sse.ts'), []);
    });

    await t.test('33. R26-L1 regressions: gated postfix-bang lexing, hoisted O(N) JSX/lastGtIdx scans, object-header tagged templates, runtime `as` identifier, regex-gt, and Unicode/depth/CR fixes', () => {
        const makeDiff = (snippet, file = 'src/sse.ts') => [
            `diff --git a/${file} b/${file}`,
            `--- a/${file}`,
            `+++ b/${file}`,
            '@@ -1,1 +1,1 @@',
            ...snippet.split('\n').map((line) => `+${line}`)
        ].join('\n');

        // 1. Carbon P1-1 & Astra P1-1: prefix `!` before regex must never swallow code or trigger FP
        assert.equal(detectHandRolledBoilerplate('!/\'/.test(name) && new pg.Pool();', 'src/db.js')[0]?.id, 'INV-LEGO-DB');
        assert.deepEqual(detectHandRolledBoilerplate('!/new pg.Pool()/.test(name);', 'src/db.js'), []);
        const bangRegexFlag = [
            'headers["Cache-Control"] = "no-cache";\nif (cond) !/[/*]/.test(x);\nheaders["Content-Type"] = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nwhile (cond) !/[/*]/.test(x);\nheaders["Content-Type"] = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nfor (const x of xs) !/[/*]/.test(x);\nheaders["Content-Type"] = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nif (cond) { foo(); }\n!/[/*]/.test(x);\nheaders["Content-Type"] = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nconst a = b\n!/[/*]/.test(x)\nheaders["Content-Type"] = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\ni++\n!/[/*]/.test(x)\nheaders["Content-Type"] = "text/event-stream";'
        ];
        for (const snippet of bangRegexFlag) {
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.js')[0]?.id, 'INV-LEGO-SSE', `.js R26 bang-regex FN: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE', `.ts R26 bang-regex FN: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(makeDiff(snippet, 'src/sse.js'))[0]?.id, 'INV-LEGO-SSE', `diff R26 bang-regex FN: ${snippet}`);
        }

        // 2. Astra P1-2: prefix negation trailing-slash scan
        assert.deepEqual(detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = !/foo/\nheaders["Accept"] = "text/event-stream";', 'src/sse.js'), []);
        assert.equal(detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = !!/x/ /\n  2 ? "text/event-stream" : "text/plain";', 'src/sse.js')[0]?.id, 'INV-LEGO-SSE');

        // 3. Astra P1-3: hoisted lastGtIdx O(N) on 16k assignments
        const assign16k = `${'headers[x]=y;\n'.repeat(16000)}headers["Cache-Control"]="no-cache";headers["Content-Type"]="text/event-stream";`;
        const tAssign = Date.now();
        assert.equal(detectHandRolledBoilerplate(assign16k, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE');
        assert.ok(Date.now() - tAssign < 400, `R26 16k assignments exceeded 400ms (${Date.now() - tAssign}ms)`);

        // 4. Carbon P1-2 & Astra P1-4: hoisted O(N) bare JSX closing-tag scan + regex `</b>/` + matching stack
        const jsx32k = `headers["Cache-Control"]="no-cache";\nheaders["Content-Type"]=a${'\n<a>'.repeat(32000)};`;
        const tJsx = Date.now();
        detectHandRolledBoilerplate(jsx32k, 'src/sse.tsx');
        assert.ok(Date.now() - tJsx < 400, `R26 32k bare JSX exceeded 400ms (${Date.now() - tJsx}ms)`);
        assert.equal(detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = a\n<b>0 ? "text/event-stream" : "text/plain";\nconst cmp = a</b>/.test(x);', 'src/sse.jsx')[0]?.id, 'INV-LEGO-SSE');
        assert.equal(detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = count\n<limit> 0 ? "text/event-stream" : "text/plain";\nconst ui = <limit>ok</limit>;', 'src/sse.tsx')[0]?.id, 'INV-LEGO-SSE');
        assert.deepEqual(detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "text/plain"\n<div>text/event-stream</div >', 'src/sse.tsx'), []);

        // 5. Astra P1-5: generic tagged templates in object headers
        assert.equal(detectHandRolledBoilerplate('res.writeHead(200, {\n  "Content-Type": read<Config, Policy>`x` ?? "text/event-stream",\n  "Cache-Control": "no-cache"\n});', 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE');
        assert.deepEqual(detectHandRolledBoilerplate('res.writeHead(200, {\n  "Content-Type": read<"text/event-stream", Policy>`x` ?? "text/plain",\n  "Cache-Control": "no-cache"\n});', 'src/sse.ts'), []);

        // 6. Astra P1-6: runtime `as` identifier vs genuine chained TS `as`
        assert.equal(detectHandRolledBoilerplate('const as = 1;\nheaders["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = flags & as | mask\n(0) ? "text/event-stream" : "text/plain";', 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE');
        assert.deepEqual(detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = getMime() as Box<string> as Other<string>\nheaders["Accept"] = "text/event-stream";', 'src/sse.ts'), []);

        // 7. Astra P1-7: JS regex comparison `/x/>` is not JSX self-closing `/>`
        for (const ext of ['', 'src/sse.js', 'src/sse.jsx', 'src/sse.tsx']) {
            assert.equal(detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = /x/>\n("") ? "text/event-stream" : "text/plain";', ext)[0]?.id, 'INV-LEGO-SSE', `${ext} R26 regex-gt FN`);
        }

        // 8. Round 26 P2 fixes: supplementary-plane idents, `a!!\n/ /b/`, depth-65 generic, CR/U+2028/U+2029/NBSP/BOM, `a\n<b<<1`, 32-digit ident
        assert.deepEqual(detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = 𐐀++\nheaders["Accept"] = "text/event-stream";', 'src/sse.js'), []);
        assert.equal(detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = 𐐀!<string, string>() ?? "text/event-stream";', 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE');
        assert.deepEqual(detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = a!!\n/ /b/\nheaders["Accept"] = "text/event-stream";', 'src/sse.ts'), []);
        assert.equal(detectHandRolledBoilerplate(`headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = read!<${'B<'.repeat(64)}string${'>'.repeat(64)}, Policy>() ?? "text/event-stream";`, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE');
        for (const sep of ['\r', '\u2028', '\u2029']) {
            assert.deepEqual(detectHandRolledBoilerplate(`headers["Cache-Control"] = "no-cache";${sep}headers["Content-Type"] = "text/plain"${sep}headers["Accept"] = "text/event-stream";`, 'src/sse.js'), []);
        }
        assert.equal(detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = a\n\u00A0?? "text/event-stream";', 'src/sse.js')[0]?.id, 'INV-LEGO-SSE');
        assert.equal(detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = a\n\uFEFF?? "text/event-stream";', 'src/sse.js')[0]?.id, 'INV-LEGO-SSE');
        assert.equal(detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = a\n<b<<1 ? "text/event-stream" : "text/plain";', 'src/sse.jsx')[0]?.id, 'INV-LEGO-SSE');
        assert.equal(detectHandRolledBoilerplate(`headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = foo${'1'.repeat(32)}.as | void\nheaders["Accept"] = "text/event-stream";`, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE');
    });

    await t.test('34. R27-L1 regressions: non-recursive div-bang scan, CR/U+2028/U+2029 block-comments & div-scan, for-await/member parens, JSX brace/regex guards, generic tagged templates, void chains, _1., and Unicode type assertions', () => {
        // 1. Astra P1-1: no mutual recursion stack overflow on repeated `1 / !\n`
        const divBang4k = `headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = ${'1 / !\n'.repeat(4000)}1 /\n2 ? "text/event-stream" : "text/plain";`;
        const tDivBang = Date.now();
        assert.equal(detectHandRolledBoilerplate(divBang4k, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE');
        assert.ok(Date.now() - tDivBang < 300, `R27 div-bang 4k exceeded 300ms (${Date.now() - tDivBang}ms)`);

        // 2. Carbon P1-5 / Astra P1-2: O(N) division scan across CR, U+2028, and U+2029
        for (const sep of ['\r', '\u2028', '\u2029']) {
            const divSep4k = `headers["Cache-Control"] = "no-cache";${sep}headers["Content-Type"] = ${`1 /${sep}2 /`.repeat(4000)}3 ? "text/event-stream" : "text/plain";`;
            const tDivSep = Date.now();
            assert.equal(detectHandRolledBoilerplate(divSep4k, 'src/sse.js')[0]?.id, 'INV-LEGO-SSE', `R27 div-sep ${JSON.stringify(sep)} FN`);
            assert.ok(Date.now() - tDivSep < 300, `R27 div-sep ${JSON.stringify(sep)} exceeded 300ms (${Date.now() - tDivSep}ms)`);
        }

        // 3. Astra P1-3 / Carbon P2-2: block comments containing CR/U+2028/U+2029 preserve token separation
        for (const sep of ['\r', '\u2028', '\u2029']) {
            assert.equal(
                detectHandRolledBoilerplate(`let x=1/*${sep}*/new pg.Pool();`, 'src/db.js')[0]?.id,
                'INV-LEGO-DB',
                `R27 block-comment ${JSON.stringify(sep)} token merge`
            );
        }

        // 4. Carbon P1-1, P1-3 / Astra P1-4: `for await` control parens and spaced member keyword calls
        assert.equal(
            detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nfor await (const x of xs) !/[/*]/.test(x);\nheaders["Content-Type"] = "text/event-stream";', 'src/sse.ts')[0]?.id,
            'INV-LEGO-SSE'
        );
        assert.equal(
            detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nfor /*c*/ await (const x of xs) !/[/*]/.test(x);\nheaders["Content-Type"] = "text/event-stream";', 'src/sse.ts')[0]?.id,
            'INV-LEGO-SSE'
        );
        assert.deepEqual(
            detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nfor await (const x of xs) !/headers["Content-Type"] = "text/event-stream"/.test(x);', 'src/sse.ts'),
            []
        );
        for (const kw of ['if', 'while', 'for', 'with']) {
            assert.equal(
                detectHandRolledBoilerplate(`headers["Cache-Control"] = "no-cache";\nobj . ${kw}(x)! / new pg.Pool() / 2;`, 'src/sse.ts')[0]?.id,
                'INV-LEGO-DB',
                `R27 spaced member .${kw} postfix-bang div DB FN`
            );
            assert.equal(
                detectHandRolledBoilerplate(`headers["Cache-Control"] = "no-cache";\nobj . ${kw}(x)! / (headers["Content-Type"] = "text/event-stream") / 2;`, 'src/sse.ts')[0]?.id,
                'INV-LEGO-SSE',
                `R27 spaced member .${kw} postfix-bang div SSE FN`
            );
        }
        assert.equal(
            detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nobj . return / new pg.Pool() / 2;', 'src/sse.ts')[0]?.id,
            'INV-LEGO-DB'
        );
        assert.equal(
            detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = obj . return / 2 ? "text/event-stream" : "text/plain";', 'src/sse.ts')[0]?.id,
            'INV-LEGO-SSE'
        );

        // 5. Astra P1-5: spaced, indexed, and call-result generic tagged templates
        assert.equal(
            detectHandRolledBoilerplate('res.writeHead(200, {\n  "Content-Type": read <Config, Policy>`x` ?? "text/event-stream",\n  "Cache-Control": "no-cache"\n});', 'src/sse.ts')[0]?.id,
            'INV-LEGO-SSE'
        );
        assert.deepEqual(
            detectHandRolledBoilerplate('res.writeHead(200, {\n  "Content-Type": read <"text/event-stream", Policy>`x` ?? "text/plain",\n  "Cache-Control": "no-cache"\n});', 'src/sse.ts'),
            []
        );
        assert.equal(
            detectHandRolledBoilerplate('res.writeHead(200, {\n  "Content-Type": tags[key]<Config, Policy>`x` ?? "text/event-stream",\n  "Cache-Control": "no-cache"\n});', 'src/sse.ts')[0]?.id,
            'INV-LEGO-SSE'
        );
        assert.deepEqual(
            detectHandRolledBoilerplate('res.writeHead(200, {\n  "Content-Type": tags[key]<"text/event-stream", Policy>`x` ?? "text/plain",\n  "Cache-Control": "no-cache"\n});', 'src/sse.ts'),
            []
        );
        assert.equal(
            detectHandRolledBoilerplate('res.writeHead(200, {\n  "Content-Type": getTag()<Config, Policy>`x` ?? "text/event-stream",\n  "Cache-Control": "no-cache"\n});', 'src/sse.ts')[0]?.id,
            'INV-LEGO-SSE'
        );

        // 6. Carbon P1-2 / Astra P1-6, P1-7 / Carbon P2-3: JSX closing-tag regex guard, brace-aware attr scan, >300-char attrs, and Unicode tag names
        assert.equal(
            detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = a\n<b>0 ? "text/event-stream" : "text/plain";\nconst re = a</b >c/.test(x);', 'src/sse.jsx')[0]?.id,
            'INV-LEGO-SSE'
        );
        assert.equal(
            detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = a\n<b>0 ? "text/event-stream" : "text/plain";\nconst re = a</b> /g;', 'src/sse.jsx')[0]?.id,
            'INV-LEGO-SSE'
        );
        assert.equal(
            detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = a\n<b>0 ? "text/event-stream" : "text/plain";\nconst ui = <b title={x < y}>ok</b >;', 'src/sse.tsx')[0]?.id,
            'INV-LEGO-SSE'
        );
        assert.equal(
            detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = a\n<Box>0 ? "text/event-stream" : "text/plain";\nconst ui = <Box slot={cond ? <A /> : <B />}>ok</Box>;', 'src/sse.tsx')[0]?.id,
            'INV-LEGO-SSE'
        );
        assert.equal(
            detectHandRolledBoilerplate(`headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = a\n<div>0 ? "text/event-stream" : "text/plain";\nconst ui = <div className="${'x'.repeat(300)}">ok</div>;`, 'src/sse.tsx')[0]?.id,
            'INV-LEGO-SSE'
        );
        assert.deepEqual(
            detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "text/plain"\n<div>a</div> + <div>b</div>\nheaders["Accept"] = "text/event-stream";', 'src/sse.tsx'),
            []
        );
        assert.deepEqual(
            detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "text/plain"\n<div>a</div>; const r = /g/;\nheaders["Accept"] = "text/event-stream";', 'src/sse.tsx'),
            []
        );
        assert.equal(
            detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = a\n<café>0 ? "text/event-stream" : "text/plain";\nconst ui = <café>ok</café>;', 'src/sse.tsx')[0]?.id,
            'INV-LEGO-SSE'
        );

        // 7. Carbon P1-4 / Astra P2-1: chained `void` inside TS `as` assertions vs runtime `void as`
        assert.deepEqual(
            detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = getMime() as Box<string> | void as Other<string>\nheaders["Accept"] = "text/event-stream";', 'src/sse.ts'),
            []
        );
        assert.deepEqual(
            detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = getMime() as void as Other<string>\nheaders["Accept"] = "text/event-stream";', 'src/sse.ts'),
            []
        );
        assert.deepEqual(
            detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = getMime() as () => void as Callback<string>\nheaders["Accept"] = "text/event-stream";', 'src/sse.ts'),
            []
        );
        assert.equal(
            detectHandRolledBoilerplate('const as = 1;\nheaders["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = void as | mask\n(0) ? "text/event-stream" : "text/plain";', 'src/sse.ts')[0]?.id,
            'INV-LEGO-SSE'
        );

        // 8. Astra P1-8: `_1.`, `_12.`, `_1_.` are legal identifiers, not decimal literals
        for (const id of ['_1', '_12', '_1_']) {
            assert.equal(
                detectHandRolledBoilerplate(`headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = ${id}.\nas ? "text/event-stream" : "text/plain";`, 'src/sse.ts')[0]?.id,
                'INV-LEGO-SSE',
                `R27 ident ${id}. FN`
            );
        }

        // 9. Carbon P2-1: supplementary-plane identifier inside TS type assertion array postfix
        assert.deepEqual(
            detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = getMime() as 𐐀[] | Box<string>\nheaders["Accept"] = "text/event-stream";', 'src/sse.ts'),
            []
        );

        // 10. Astra P2-2: generic-close TS type context line terminators CR/U+2028/U+2029
        for (const sep of ['\r', '\u2028', '\u2029']) {
            assert.deepEqual(
                detectHandRolledBoilerplate(`headers["Cache-Control"] = "no-cache";${sep}headers["Content-Type"] = getMime() as Box<string>${sep}headers["Accept"] = "text/event-stream";`, 'src/sse.ts'),
                [],
                `R27 generic-close ${JSON.stringify(sep)} FP`
            );
        }
    });

    await t.test('35. R28-L1 regressions: O(N) memoized regex scans, spread ..., bare control-paren regexes, multiline/deep void chains, Unicode JSX, and closing-tag regex guards', () => {
        const makeDiff = (snippet, file = 'src/sse.ts') => [
            `diff --git a/${file} b/${file}`,
            `--- a/${file}`,
            `+++ b/${file}`,
            '@@ -1,1 +1,1 @@',
            ...snippet.split('\n').map((line) => `+${line}`)
        ].join('\n');

        // 1. Astra P1-1 / Carbon P1-1: O(N) memoized regex scans
        const perfCases = [
            ['<b>x</b>[ x16000', `headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "text/plain";\nconst v=<div>${'<b>x</b>['.repeat(16000)}</div>`, 'src/sse.jsx'],
            ['</a>[ x20000', `headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "text/plain";\n${'</a>['.repeat(20000)}`, 'src/sse.tsx'],
            ['</a>[ x16000 + ]/', `headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "text/plain";\n${'</a>['.repeat(16000)}]/`, 'src/sse.tsx'],
            ['</a>[ x8000 + ][a]x8000', `headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "text/plain";\n${'</a>['.repeat(8000)}]${'[a]'.repeat(8000)}`, 'src/sse.tsx'],
            ['</a>[ x8000 + ]\\x8000</a>', `headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "text/plain";\n${'</a>['.repeat(8000)}]${'\\'.repeat(8000)}</a>`, 'src/sse.tsx'],
            ['/[ x16000', '/['.repeat(16000), 'src/a.js']
        ];
        for (const [label, snippet, fp] of perfCases) {
            const t0 = Date.now();
            detectHandRolledBoilerplate(snippet, fp);
            assert.ok(Date.now() - t0 < 300, `R28 perf ${label} exceeded 300ms (${Date.now() - t0}ms)`);
        }

        // 2. Astra P1-2: spread `...` must not turn following keyword into member access
        const spreadDb = 'const xs = [... typeof /[/*]/];\nnew pg.Pool();';
        assert.equal(detectHandRolledBoilerplate(spreadDb, 'src/db.js')[0]?.id, 'INV-LEGO-DB');
        assert.equal(detectHandRolledBoilerplate(spreadDb, 'src/db.ts')[0]?.id, 'INV-LEGO-DB');
        assert.equal(detectHandRolledBoilerplate(makeDiff(spreadDb, 'src/db.js'))[0]?.id, 'INV-LEGO-DB');
        const spreadFp = 'const xs = [... typeof /new pg.Pool()/];';
        assert.deepEqual(detectHandRolledBoilerplate(spreadFp, 'src/db.js'), []);
        assert.deepEqual(detectHandRolledBoilerplate(spreadFp, 'src/db.ts'), []);
        assert.deepEqual(detectHandRolledBoilerplate('const xs = [.../new pg.Pool()/];', 'src/db.js'), []);

        // 3. Astra P1-3: bare regex after control parens (`for await`, `if`) vs member call exclusion
        const forAwaitDb = 'async function f(xs) {\n  for await (const x of xs) /[/*]/.test(x);\n  new pg.Pool();\n}';
        const forAwaitFp = 'async function f(xs) {\n  for await (const x of xs) /new pg.Pool()/.test(x);\n}';
        assert.equal(detectHandRolledBoilerplate(forAwaitDb, 'src/db.js')[0]?.id, 'INV-LEGO-DB');
        assert.equal(detectHandRolledBoilerplate(forAwaitDb, 'src/db.ts')[0]?.id, 'INV-LEGO-DB');
        assert.deepEqual(detectHandRolledBoilerplate(forAwaitFp, 'src/db.js'), []);
        assert.deepEqual(detectHandRolledBoilerplate(forAwaitFp, 'src/db.ts'), []);
        assert.equal(detectHandRolledBoilerplate('if (cond) /[/*]/.test(x);\nnew pg.Pool();', 'src/db.js')[0]?.id, 'INV-LEGO-DB');
        assert.deepEqual(detectHandRolledBoilerplate('if (cond) /new pg.Pool()/.test(x);', 'src/db.js'), []);
        assert.equal(detectHandRolledBoilerplate('obj . if(x) / new pg.Pool() / 2;', 'src/db.ts')[0]?.id, 'INV-LEGO-DB');

        // 4. Astra P1-4 & Carbon P2-1: chained `void` across newline & depth > 8
        const voidChainNewline = 'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = getMime() as string | void as\nunknown ? "text/event-stream" : "text/plain";';
        assert.equal(detectHandRolledBoilerplate(voidChainNewline, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE');
        assert.equal(detectHandRolledBoilerplate(makeDiff(voidChainNewline, 'src/sse.ts'))[0]?.id, 'INV-LEGO-SSE');
        assert.equal(
            detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = getMime() as () => void as\nCallback ? "text/event-stream" : "text/plain";', 'src/sse.ts')[0]?.id,
            'INV-LEGO-SSE'
        );
        assert.deepEqual(
            detectHandRolledBoilerplate('const as = 1;\nheaders["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = void as\nheaders["Accept"] = "text/event-stream";', 'src/sse.ts'),
            []
        );
        assert.deepEqual(
            detectHandRolledBoilerplate(`headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = getMime()${' as void'.repeat(12)} as Other<string>\nheaders["Accept"] = "text/event-stream";`, 'src/sse.ts'),
            []
        );

        // 5. Carbon P1-2: complete Unicode JSX tag-name migration (negative FPs + positive FN)
        const unicodeJsxFps = [
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "text/plain"\n<café>text/event-stream</café>;',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "text/plain"\n<café/> + "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "text/plain"\n<café x={1}>ok</café> + "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "text/plain"\n<café>\n  {"text/event-stream"}\n</café>;',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = <café>ok</café>!\nconst z = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = <café>ok</café> as any\nconst z = "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "text/plain"\n<𐐀>text/event-stream</𐐀>;'
        ];
        for (const snippet of unicodeJsxFps) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/sse.tsx'), [], `R28 Unicode JSX FP: ${snippet}`);
        }
        assert.equal(
            detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = a\n<café>0 ? "text/event-stream" : "text/plain";\nconst ui = <café x={1}>ok</café>;', 'src/sse.tsx')[0]?.id,
            'INV-LEGO-SSE'
        );

        // 6. Astra P1-5 & Carbon P1-3: closing-tag regex guard & JSX preservation controls
        const closeTagRegexFns = [
            'const re = a</b>.+<i>/.test(y);',
            'const re = a</b> / / 2;',
            'const re = a</b> / / + 2;',
            'const re = a</b> \\</.test(x);',
            'const re = a</b> \\\\</.test(x);',
            'const re = a</b> [<]/.test(x);',
            'const re = a</b> < 1/.test(x);'
        ];
        for (const tail of closeTagRegexFns) {
            assert.equal(
                detectHandRolledBoilerplate(`headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = a\n<b>0 ? "text/event-stream" : "text/plain";\n${tail}`, 'src/sse.jsx')[0]?.id,
                'INV-LEGO-SSE',
                `R28 close-tag regex FN: ${tail}`
            );
        }
        const jsxKeepFps = [
            '<div>a</div> + <div>b</div>',
            '<div>a</div> + <img />',
            '<div>a</div> ; const r = /g/;',
            '<div>a</div> + /g/.source',
            '<div>a</div>, /g/;'
        ];
        for (const expr of jsxKeepFps) {
            assert.deepEqual(
                detectHandRolledBoilerplate(`headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "text/plain"\n${expr}\nheaders["Accept"] = "text/event-stream";`, 'src/sse.tsx'),
                [],
                `R28 JSX preservation FP: ${expr}`
            );
        }

        // 7. Carbon P2-2 & P2-3 & Astra P2-3: discriminating U+2028/U+2029 regex terminators & long `for` + spaces + `await`
        assert.equal(detectHandRolledBoilerplate('return /a\u2028new pg.Pool() / 2;', 'src/db.js')[0]?.id, 'INV-LEGO-DB');
        assert.equal(detectHandRolledBoilerplate('return /a\u2029new pg.Pool() / 2;', 'src/db.js')[0]?.id, 'INV-LEGO-DB');
        assert.deepEqual(
            detectHandRolledBoilerplate(`async function f(xs) {\n  for${' '.repeat(80)}await\n  (const x of xs) /new pg.Pool()/.test(x);\n}`, 'src/db.js'),
            []
        );
        assert.equal(
            detectHandRolledBoilerplate(`async function f(xs) {\n  for${' '.repeat(80)}await\n  (const x of xs) /[/*]/.test(x);\n  new pg.Pool();\n}`, 'src/db.js')[0]?.id,
            'INV-LEGO-DB'
        );
    });

    await t.test('36. R29-L1 regressions: full O(N) JSX suffix cache, contextual of, private #if methods, Unicode JSX comparisons, closing-tag regex continuations, and conditional TS void types', () => {
        const makeDiff = (snippet, file = 'src/sse.ts') => [
            `diff --git a/${file} b/${file}`,
            `--- a/${file}`,
            `+++ b/${file}`,
            '@@ -1,1 +1,1 @@',
            ...snippet.split('\n').map((line) => `+${line}`)
        ].join('\n');

        // 1. Astra P1-1 / Carbon P1-1: O(N) full suffix cache (flag backtracking + divOp whitespace)
        const suffixPerfCases = [
            ['divOp ws x8000', `headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "text/plain";\nconst r = a</b>[${'</a>['.repeat(8000)}]/ /${' '.repeat(8000)}2;`, 'src/sse.jsx'],
            ['flag backtrack x10000', `headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "text/plain";\n${'</a>['.repeat(10000)}]/${'g'.repeat(10000)}!`, 'src/sse.jsx']
        ];
        for (const [label, snippet, fp] of suffixPerfCases) {
            const t0 = Date.now();
            detectHandRolledBoilerplate(snippet, fp);
            assert.ok(Date.now() - t0 < 300, `R29 perf ${label} exceeded 300ms (${Date.now() - t0}ms)`);
        }

        // 2. Astra P1-2: contextual `of` after spread/comparison vs `for (... of /re/)`
        const spreadOf = 'const of = 10;\nconst xs = [...of / 2 + "px"]; new pg.Pool(); // setup';
        assert.equal(detectHandRolledBoilerplate(spreadOf, 'src/db.js')[0]?.id, 'INV-LEGO-DB');
        assert.equal(detectHandRolledBoilerplate(spreadOf, 'src/db.ts')[0]?.id, 'INV-LEGO-DB');
        assert.equal(detectHandRolledBoilerplate(makeDiff(spreadOf, 'src/db.js'))[0]?.id, 'INV-LEGO-DB');
        assert.equal(detectHandRolledBoilerplate('const of = 10;\nconst x = of / 2; new pg.Pool(); // setup', 'src/db.js')[0]?.id, 'INV-LEGO-DB');
        assert.equal(detectHandRolledBoilerplate('for (const x of /[/*]/) {} new pg.Pool();', 'src/db.js')[0]?.id, 'INV-LEGO-DB');
        assert.deepEqual(detectHandRolledBoilerplate('for (const x of /new pg.Pool()/) {}', 'src/db.js'), []);
        assert.deepEqual(detectHandRolledBoilerplate('for (const [x] of /new pg.Pool()/) {}', 'src/db.js'), []);
        assert.equal(detectHandRolledBoilerplate('for (let i = 0; i < of / 2; i++) {} new pg.Pool(); // setup', 'src/db.js')[0]?.id, 'INV-LEGO-DB');

        // 3. Astra P1-3: private methods named after control keywords
        for (const kw of ['if', 'while', 'for', 'with']) {
            const privSnippet = `class C {\n  #${kw}() { return 8 }\n  run() {\n    const x = this.#${kw}() / 2; new pg.Pool(); // setup\n  }\n}\nnew C().run();`;
            assert.equal(detectHandRolledBoilerplate(privSnippet, 'src/db.js')[0]?.id, 'INV-LEGO-DB', `R29 private #${kw} .js`);
            assert.equal(detectHandRolledBoilerplate(privSnippet, 'src/db.ts')[0]?.id, 'INV-LEGO-DB', `R29 private #${kw} .ts`);
            assert.equal(detectHandRolledBoilerplate(makeDiff(privSnippet, 'src/db.js'))[0]?.id, 'INV-LEGO-DB', `R29 private #${kw} diff`);
        }

        // 4. Astra P1-4, Carbon P2-2/P2-3, Astra P2-1: Unicode JSX comparisons vs genuine JSX
        const unicodeCloseRe = 'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = a\n</café>/.test(x) ? "text/event-stream" : "text/plain";';
        assert.equal(detectHandRolledBoilerplate(unicodeCloseRe, 'src/sse.jsx')[0]?.id, 'INV-LEGO-SSE');
        assert.equal(detectHandRolledBoilerplate(makeDiff(unicodeCloseRe, 'src/sse.jsx'))[0]?.id, 'INV-LEGO-SSE');
        const unicodeLtCmp = 'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = a\n<café<5 ? "text/event-stream" : "text/plain";';
        assert.equal(detectHandRolledBoilerplate(unicodeLtCmp, 'src/sse.jsx')[0]?.id, 'INV-LEGO-SSE');
        assert.equal(detectHandRolledBoilerplate(unicodeLtCmp, 'src/sse.tsx')[0]?.id, 'INV-LEGO-SSE');
        assert.equal(detectHandRolledBoilerplate(makeDiff(unicodeLtCmp, 'src/sse.jsx'))[0]?.id, 'INV-LEGO-SSE');
        assert.equal(detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = a\n</1>0 ? "text/event-stream" : "text/plain";', 'src/sse.jsx')[0]?.id, 'INV-LEGO-SSE');
        assert.deepEqual(detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "text/plain"\n<café >text/event-stream</café>;', 'src/sse.tsx'), []);
        assert.deepEqual(detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "text/plain"\n<Box<string> a={1} /> + "text/event-stream";', 'src/sse.tsx'), []);
        assert.deepEqual(detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "text/plain"\n<Box<string> />\nconst z = "text/event-stream";', 'src/sse.tsx'), []);
        const longUnicodeTag = 'A'.repeat(29) + 'é';
        assert.deepEqual(
            detectHandRolledBoilerplate(`headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = <${longUnicodeTag}>ok</${longUnicodeTag}>!\nconst z = "text/event-stream";`, 'src/sse.tsx'),
            []
        );

        // 5. Astra P1-5, Carbon P1-2, Carbon P1-3: closing-tag regex continuations & self-close
        const closeTagTails = [
            'const re = a</b> ;/.test(x);',
            'const re = a</b> / / .5;',
            'const re = a</b> / /\n2;',
            'const re = a</b> /g /\n2;',
            'const re = a</b> /g / /* c */\n2;',
            'const re = a</b> /g / // c\n2;',
            'const re = a</b> /[0];',
            'const re = a</b> / instanceof RegExp;',
            'const re = a</b>.+<i/>0;',
            'const re = a</b>a<b/>0;',
            'const re = a</b> x<y/>0;'
        ];
        for (const tail of closeTagTails) {
            const snippet = `headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = a\n<b>0 ? "text/event-stream" : "text/plain";\n${tail}`;
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.jsx')[0]?.id, 'INV-LEGO-SSE', `R29 close-tag FN: ${tail}`);
        }
        const jsxControls = [
            '<div>a</div> + <div>b</div>',
            '<div>a</div> + <img />',
            '<div>a</div><img />',
            '<div>a</div>; const r = /g/;',
            '<div>a</div> ; const r = /g/;',
            '<div>a</div>; const r = /g/g;',
            '<div>a</div> + /g/.source',
            '<div>a</div>, /g/;'
        ];
        for (const expr of jsxControls) {
            assert.deepEqual(
                detectHandRolledBoilerplate(`headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "text/plain"\n${expr}\nheaders["Accept"] = "text/event-stream";`, 'src/sse.tsx'),
                [],
                `R29 JSX control FP: ${expr}`
            );
        }

        // 6. Astra P1-6: conditional TS types ending in `void` before multiline `as`/`satisfies`
        for (const kw of ['as', 'satisfies']) {
            const condVoid = `headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] =\n  getMime() as string extends string ? string : void ${kw}\n  unknown ? "text/event-stream" : "text/plain";`;
            assert.equal(detectHandRolledBoilerplate(condVoid, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE', `R29 cond void ${kw}`);
            assert.equal(detectHandRolledBoilerplate(makeDiff(condVoid, 'src/sse.ts'))[0]?.id, 'INV-LEGO-SSE', `R29 cond void ${kw} diff`);
        }
        assert.equal(
            detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = getMime() as T extends [string, number] ? A extends B ? string : number : void as\nunknown ? "text/event-stream" : "text/plain";', 'src/sse.ts')[0]?.id,
            'INV-LEGO-SSE'
        );
        assert.deepEqual(
            detectHandRolledBoilerplate('const as = 1;\nheaders["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = cond ? getMime() as string : void as\nheaders["Accept"] = "text/event-stream";', 'src/sse.ts'),
            []
        );
    });

    await t.test('37. R30-L1 regressions: O(N) JSX/TS angle caches, generic JSX boundaries & paired openers, for-of phase & x! of, closing-tag regex span skipping, </flags> tails, and constrained infer', () => {
        const makeDiff = (snippet, file = 'src/sse.ts') => [
            `diff --git a/${file} b/${file}`,
            `--- a/${file}`,
            `+++ b/${file}`,
            '@@ -1,1 +1,1 @@',
            ...snippet.split('\n').map((line) => `+${line}`)
        ].join('\n');

        // 1. Astra P1-1 / Carbon P1-1 / Carbon P2-4: O(N) JSX & TS angle caches
        const anglePerfCases = [
            ['<b<c; x8000', `${'headers["X"]=a\n<b<c;\n'.repeat(8000)}headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "text/plain";`, 'src/a.jsx'],
            ['<Box<T unclosed x400', `headers["Cache-Control"] = "no-cache";\n${'headers["X"] = a\n<Box<T'.repeat(400)}`, 'src/a.jsx'],
            ['<Box<T balanced x500', `headers["Cache-Control"] = "no-cache";\n${'headers["X"] = a\n<Box<T'.repeat(500)}${'>'.repeat(500)}`, 'src/a.jsx'],
            ['<A balanced x2000', `headers["Cache-Control"] = "no-cache";\n${'headers["X"] = a\n<A'.repeat(2000)}${'>'.repeat(2000)}`, 'src/sse.tsx']
        ];
        for (const [label, snippet, fp] of anglePerfCases) {
            const t0 = Date.now();
            detectHandRolledBoilerplate(snippet, fp);
            assert.ok(Date.now() - t0 < 300, `R30 perf ${label} exceeded 300ms (${Date.now() - t0}ms)`);
        }

        // 2. Astra P1-2, Carbon P1-2, Astra P2-1, Carbon P2-1: JSX generic boundaries & paired generic openers
        const crossStmtCmp = 'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = a\n<café<5 ? "text/event-stream" : "text/plain";\nconst big = n > limit;';
        assert.equal(detectHandRolledBoilerplate(crossStmtCmp, 'src/sse.jsx')[0]?.id, 'INV-LEGO-SSE');
        assert.equal(detectHandRolledBoilerplate(makeDiff(crossStmtCmp, 'src/sse.jsx'))[0]?.id, 'INV-LEGO-SSE');
        const chainedJsxCmp = 'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = a\n<b<c> d ? "text/event-stream" : "text/plain";';
        assert.equal(detectHandRolledBoilerplate(chainedJsxCmp, 'src/sse.jsx')[0]?.id, 'INV-LEGO-SSE');
        assert.equal(detectHandRolledBoilerplate(chainedJsxCmp, 'src/sse.tsx')[0]?.id, 'INV-LEGO-SSE');
        const pairedGenericOk = 'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "text/plain"\n<Box<string>>ok</Box> + "text/event-stream";';
        assert.deepEqual(detectHandRolledBoilerplate(pairedGenericOk, 'src/sse.tsx'), []);
        assert.deepEqual(detectHandRolledBoilerplate(makeDiff(pairedGenericOk, 'src/sse.tsx')), []);
        assert.deepEqual(detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "text/plain"\n<Box<string>>{"text/event-stream"}</Box>;', 'src/sse.tsx'), []);
        assert.deepEqual(detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "text/plain"\n<Box<string> >{"text/event-stream"}</Box>;', 'src/sse.tsx'), []);
        assert.deepEqual(detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "text/plain"\n<List<Item>>{"text/event-stream"}</List>;', 'src/sse.tsx'), []);
        assert.deepEqual(detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "text/plain"\n<Box<() => [number]> />;\nconst s = "text/event-stream";', 'src/sse.tsx'), []);

        // 3. Astra P1-3: contextual `of` loop-header phase & TS postfix `!` assignment target
        const forOfOf = 'const of = 10;\nfor (const x of of / 2 ? [1] : []) {} new pg.Pool(); // setup';
        assert.equal(detectHandRolledBoilerplate(forOfOf, 'src/db.js')[0]?.id, 'INV-LEGO-DB');
        assert.equal(detectHandRolledBoilerplate(makeDiff(forOfOf, 'src/db.js'))[0]?.id, 'INV-LEGO-DB');
        const forBangOf = 'let x: string;\nfor (x! of /[/*]/.source) {}\nnew pg.Pool();';
        assert.equal(detectHandRolledBoilerplate(forBangOf, 'src/db.ts')[0]?.id, 'INV-LEGO-DB');
        assert.equal(detectHandRolledBoilerplate(makeDiff(forBangOf, 'src/db.ts'))[0]?.id, 'INV-LEGO-DB');
        assert.deepEqual(detectHandRolledBoilerplate('let x: string;\nfor (x! of /new pg.Pool()/.source) {}', 'src/db.ts'), []);
        assert.deepEqual(detectHandRolledBoilerplate('for (const of of /new pg.Pool()/) {}', 'src/db.js'), []);

        // 4. Astra P1-4, Carbon P1-3, Astra P2-2: closing-tag regex span skipping, `</flags>` tails, and `; const z = a / -2`
        const closeComma = 'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = a\n</b>foo,bar/.test(x) ? "text/event-stream" : "text/plain";';
        assert.equal(detectHandRolledBoilerplate(closeComma, 'src/sse.jsx')[0]?.id, 'INV-LEGO-SSE');
        assert.equal(detectHandRolledBoilerplate(makeDiff(closeComma, 'src/sse.jsx'))[0]?.id, 'INV-LEGO-SSE');
        const closeDivNewline = 'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = a\n</b> /g /\n2 ? "text/event-stream" : "text/plain";';
        assert.equal(detectHandRolledBoilerplate(closeDivNewline, 'src/sse.jsx')[0]?.id, 'INV-LEGO-SSE');
        assert.equal(detectHandRolledBoilerplate(makeDiff(closeDivNewline, 'src/sse.jsx'))[0]?.id, 'INV-LEGO-SSE');
        const closeFlagsTail = 'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = a\n</b></s> 2 ? "text/event-stream" : "text/plain";';
        assert.equal(detectHandRolledBoilerplate(closeFlagsTail, 'src/sse.jsx')[0]?.id, 'INV-LEGO-SSE');
        assert.equal(detectHandRolledBoilerplate(makeDiff(closeFlagsTail, 'src/sse.jsx'))[0]?.id, 'INV-LEGO-SSE');
        assert.equal(detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = a\n</b></gi> + 1 ? "text/event-stream" : "text/plain";', 'src/sse.jsx')[0]?.id, 'INV-LEGO-SSE');
        assert.equal(detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = a\n</b></s>0 ? "text/event-stream" : "text/plain";', 'src/sse.jsx')[0]?.id, 'INV-LEGO-SSE');
        assert.deepEqual(detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "text/plain"\n<div>{"text/event-stream"}</div>; const z = a / -2;', 'src/sse.tsx'), []);
        assert.deepEqual(detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "text/plain"\n<div>a</div> + <i>b</i>\nheaders["Accept"] = "text/event-stream";', 'src/sse.tsx'), []);

        // 5. Astra P1-5: constrained `infer U extends Constraint` in conditional TS `void` assertions
        for (const kw of ['as', 'satisfies']) {
            const inferCond = `headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] =\n  getMime() as string extends infer U extends string\n    ? string : void ${kw}\n  unknown ? "text/event-stream" : "text/plain";`;
            assert.equal(detectHandRolledBoilerplate(inferCond, 'src/sse.ts')[0]?.id, 'INV-LEGO-SSE', `R30 constrained infer ${kw}`);
            assert.equal(detectHandRolledBoilerplate(makeDiff(inferCond, 'src/sse.ts'))[0]?.id, 'INV-LEGO-SSE', `R30 constrained infer ${kw} diff`);
        }
        assert.equal(
            detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = getMime() as T extends infer U extends [string, number] ? string : void as\nunknown ? "text/event-stream" : "text/plain";', 'src/sse.ts')[0]?.id,
            'INV-LEGO-SSE'
        );
    });

    await t.test('38. R31-L1 regressions: O(N) delim/ternary/JSX caches, for-of brace/bracket depth, definite JSX openers, strict close-tag regex guards, hyphenated generic attrs, and < /regex/', () => {
        const makeDiff = (snippet, file = 'src/sse.ts') => [
            `diff --git a/${file} b/${file}`,
            `--- a/${file}`,
            `+++ b/${file}`,
            '@@ -1,1 +1,1 @@',
            ...snippet.split('\n').map((line) => `+${line}`)
        ].join('\n');

        // 1. Carbon #1 & Astra #1: for-of / for-in phase nesting inside {} / [] / template interpolations
        const forOfFp = [
            'for (const [x = () => { const a = 1; }] of /new pg.Pool()/.source) {}',
            'for (const { a = function() { const b = 1; } } of /new pg.Pool()/.source) {}'
        ];
        for (const snippet of forOfFp) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/db.js'), [], `.js R31 for-of FP: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/db.ts'), [], `.ts R31 for-of FP: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(makeDiff(snippet, 'src/db.js')), [], `diff R31 for-of FP: ${snippet}`);
        }
        const forOfDb = [
            'for (const [x = () => { const a = 1; }] of /[/*]/.source) {}\nnew pg.Pool();',
            'for (const { in: input } of /[/*]/.test(path) ? routes : []) {}\nnew pg.Pool();',
            'for (const [x = a in b ? 1 : 2] of /[/*]/.source) {}\nnew pg.Pool();',
            'for (const [x = `${"p" in foo}`] of /[/*]/.source) {}\nnew pg.Pool();',
            'for (const { of: x } of /[/*]/.source) {}\nnew pg.Pool();'
        ];
        for (const snippet of forOfDb) {
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/db.js')[0]?.id, 'INV-LEGO-DB', `.js R31 for-of DB FN: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/db.ts')[0]?.id, 'INV-LEGO-DB', `.ts R31 for-of DB FN: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(makeDiff(snippet, 'src/db.js'))[0]?.id, 'INV-LEGO-DB', `diff R31 for-of DB FN: ${snippet}`);
        }

        // 2. Carbon #2: O(N) findJsxGenericArgsEnd inside unclosed/balanced (, [, { (with SSE mime present)
        const jsxGenericPerfCases = [
            ['<a<( x10000 tsx', `</x>\n${'<a<('.repeat(10000)}\nconst s = "text/event-stream";`, 'src/a.tsx'],
            ['<a<( x10000 jsx', `</x>\n${'<a<('.repeat(10000)}\nconst s = "text/event-stream";`, 'src/a.jsx'],
            ['<a<( x4000 balanced', `</x>\n${'<a<('.repeat(4000)}${')'.repeat(4000)}\nconst s = "text/event-stream";`, 'src/a.tsx'],
            ['<a<[ x10000 tsx', `</x>\n${'<a<['.repeat(10000)}\nconst s = "text/event-stream";`, 'src/a.tsx'],
            ['<a<{ x10000 tsx', `</x>\n${'<a<{'.repeat(10000)}\nconst s = "text/event-stream";`, 'src/a.tsx']
        ];
        for (const [label, snippet, fp] of jsxGenericPerfCases) {
            const t0 = Date.now();
            detectHandRolledBoilerplate(snippet, fp);
            assert.ok(Date.now() - t0 < 300, `R31 perf ${label} exceeded 300ms (${Date.now() - t0}ms)`);
        }

        // 3. Carbon #3 & Astra #4: hyphenated & namespaced generic JSX attributes
        const genericAttrFps = [
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "text/plain"\n<Box<string> aria-label="stream">{"text/event-stream"}</Box>;',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "text/plain"\n<Box<string> data-id="1">{"text/event-stream"}</Box>;',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "text/plain"\n<Box<string> data-mime="text/event-stream" />;',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "text/plain"\n<Box<string> data-id="1" /> + "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "text/plain"\n<Box<string> data-active /> + "text/event-stream";',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "text/plain"\n<Box<string> xml:lang="en">{"text/event-stream"}</Box>;',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "text/plain"\n<Box in-stock /> + "text/event-stream";'
        ];
        for (const snippet of genericAttrFps) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/sse.tsx'), [], `.tsx R31 attr FP: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(makeDiff(snippet, 'src/sse.tsx')), [], `diff R31 attr FP: ${snippet}`);
        }
        assert.equal(
            detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = a\n<Box<string> b === 1 ? "text/event-stream" : "text/plain";', 'src/sse.tsx')[0]?.id,
            'INV-LEGO-SSE'
        );

        // 4. Carbon #4: JSX closing tag followed by `;` and non-keyword statement with `/` before unary `-`/`+`/`!`/`.5`
        const closeSemiStmts = [
            'z = a / -2;',
            'z = a / +b;',
            'z = a / !b;',
            'arr.push(a / -2);',
            'await fn(x / -2);',
            'do { z = a / -2; } while (0);',
            'try { z = a / -2; } catch {}',
            'a / -2;',
            'a / .5;'
        ];
        for (const tail of closeSemiStmts) {
            const snippet = `headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "text/plain"\n<div>{"text/event-stream"}</div>; ${tail}`;
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/sse.tsx'), [], `.tsx R31 semi-stmt FP: ${tail}`);
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/sse.jsx'), [], `.jsx R31 semi-stmt FP: ${tail}`);
            assert.deepEqual(detectHandRolledBoilerplate(makeDiff(snippet, 'src/sse.tsx')), [], `diff R31 semi-stmt FP: ${tail}`);
        }

        // 5. Astra #2, #3, Carbon P2, Astra P2 #7: O(N) openPositionsByTag & nested identical/flags-only JSX tags
        const tFlags = Date.now();
        detectHandRolledBoilerplate(`headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "text/plain";\n${'const r = a</b></s> 2;\n'.repeat(8000)}const s = "text/event-stream";`, 'src/sse.jsx');
        assert.ok(Date.now() - tFlags < 300, `R31 perf flags-only close tag exceeded 300ms (${Date.now() - tFlags}ms)`);
        const nestedJsxFps = [
            '<div><div>{"text/event-stream"}</div></div>;',
            '<i><i>{"text/event-stream"}</i></i>;',
            '<svg><svg>{"text/event-stream"}</svg></svg>;',
            '<i><a>{"text/event-stream"}</a></i>;',
            '<div><div>{"text/event-stream"}</div></div>; z = a / -2;'
        ];
        for (const expr of nestedJsxFps) {
            const snippet = `headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "text/plain"\n${expr}`;
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/sse.jsx'), [], `.jsx R31 nested JSX FP: ${expr}`);
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/sse.tsx'), [], `.tsx R31 nested JSX FP: ${expr}`);
            assert.deepEqual(detectHandRolledBoilerplate(makeDiff(snippet, 'src/sse.tsx')), [], `diff R31 nested JSX FP: ${expr}`);
        }
        assert.equal(
            detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = a\n</b><span>x</s> 2 ? "text/event-stream" : "text/plain";', 'src/sse.jsx')[0]?.id,
            'INV-LEGO-SSE'
        );
        assert.equal(
            detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = a\n</b></s > 0 ? "text/event-stream" : "text/plain";', 'src/sse.jsx')[0]?.id,
            'INV-LEGO-SSE'
        );

        // 6. Astra #5: definite JSX opener + atomic regex skip isolation
        for (const snippet of [
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = <Mime>text/plain</Mime>.props.children; headers["Accept"]="text/event-stream"; scale /= 2;',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = <Mime>text/plain</Mime>.props.children; headers["Accept"]="text/event-stream"; scale = x / -2;',
            'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = "text/plain"\n<Mime>text/plain</Mime>.props.children; headers["Accept"]="text/event-stream"; scale = x / -2;'
        ]) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/sse.tsx'), [], `.tsx R31 definite JSX FP: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/sse.jsx'), [], `.jsx R31 definite JSX FP: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(makeDiff(snippet, 'src/sse.tsx')), [], `diff R31 definite JSX FP: ${snippet}`);
        }
        assert.equal(
            detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = getVal() as Box<string>\n<b>0 ? "text/event-stream" : "text/plain";\nconst re = a</b>/.test(x);', 'src/sse.tsx')[0]?.id,
            'INV-LEGO-SSE'
        );

        // 7. Astra #6: `< /regex/` comma handling
        const ltRegexComma = 'headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = offset < /event,stream/.exec(line).index\n  ? "text/event-stream" : "text/plain";';
        for (const ext of ['src/sse.js', 'src/sse.ts', 'src/sse.jsx', 'src/sse.tsx']) {
            assert.equal(detectHandRolledBoilerplate(ltRegexComma, ext)[0]?.id, 'INV-LEGO-SSE', `${ext} R31 < /regex/ FN`);
        }
        assert.equal(detectHandRolledBoilerplate(makeDiff(ltRegexComma, 'src/sse.js'))[0]?.id, 'INV-LEGO-SSE');
        for (const ext of ['src/sse.js', 'src/sse.ts']) {
            assert.equal(
                detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = offset</event,stream/.exec(line).index ? "text/event-stream" : "text/plain";', ext)[0]?.id,
                'INV-LEGO-SSE',
                `${ext} R31 </regex/ FN`
            );
        }
        for (const ext of ['src/sse.js', 'src/sse.ts', 'src/sse.jsx', 'src/sse.tsx']) {
            assert.equal(
                detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = offset<</event,stream/.exec(line).index ? "text/event-stream" : "text/plain";', ext)[0]?.id,
                'INV-LEGO-SSE',
                `${ext} R31 <</regex/ FN`
            );
        }

        // 8. Carbon #5: O(N) nested (, [, ? chained assignments (with SSE mime present)
        const chainPerfCases = [
            ['paren x4000', `headers["Cache-Control"] = "no-cache";\n${'headers["X"] = ('.repeat(4000)}"a"${')'.repeat(4000)}\nconst s = "text/event-stream";`, 'src/sse.js'],
            ['bracket x4000', `headers["Cache-Control"] = "no-cache";\n${'headers["X"] = ['.repeat(4000)}"a"${']'.repeat(4000)}\nconst s = "text/event-stream";`, 'src/sse.js'],
            ['ternary x4000', `headers["Cache-Control"] = "no-cache";\n${'headers["X"] = c ? '.repeat(4000)}"a"${' : "b"'.repeat(4000)}\nconst s = "text/event-stream";`, 'src/sse.js'],
            ['unclosed paren x4000', `headers["Cache-Control"] = "no-cache";\n${'headers["X"] = ('.repeat(4000)}] "text/event-stream"`, 'src/sse.js']
        ];
        for (const [label, snippet, fp] of chainPerfCases) {
            const t0 = Date.now();
            detectHandRolledBoilerplate(snippet, fp);
            assert.ok(Date.now() - t0 < 300, `R31 perf ${label} exceeded 300ms (${Date.now() - t0}ms)`);
        }
        const tTypeOnly = Date.now();
        const typeOnlyNested = `headers["Cache-Control"] = "no-cache";\n${'headers["Content-Type"] = ('.repeat(2000)}read<"text/event-stream">("text/plain")${')'.repeat(2000)}\nconst ui = <div>ok</div>;`;
        assert.deepEqual(detectHandRolledBoilerplate(typeOnlyNested, 'src/sse.tsx'), []);
        assert.ok(Date.now() - tTypeOnly < 300, `R31 perf type-only nested x2000 exceeded 300ms (${Date.now() - tTypeOnly}ms)`);
        assert.equal(
            detectHandRolledBoilerplate('headers["Cache-Control"] = "no-cache";\nheaders["Content-Type"] = c ? headers["X"] = "a"\n  : "text/event-stream";', 'src/sse.js')[0]?.id,
            'INV-LEGO-SSE'
        );
    });

    await t.test('39. R32-L1 regressions: O(N) cross-kind delim jumps, strict JSX attr terminators, hasOpenTag semi watermark, and aligned </tag> vs </regex/ lexing', () => {
        const makeDiff = (snippet, file = 'src/sse.ts') => [
            `diff --git a/${file} b/${file}`,
            `--- a/${file}`,
            `+++ b/${file}`,
            '@@ -1,1 +1,1 @@',
            ...snippet.split('\n').map((line) => `+${line}`)
        ].join('\n');

        // 1. Carbon P1-1: O(N) cross-kind unmatched delimiters inside nested (, [, {
        const crossKindPerfCases = [
            ['tsx (<div>[</div>)', `headers["Cache-Control"]="no-cache";\n${'headers["X"] = ('.repeat(4000)}<div>[</div>${')'.repeat(4000)}\n"text/event-stream"`, 'src/sse.tsx'],
            ['tsx [<div>(</div>]', `headers["Cache-Control"]="no-cache";\n${'headers["X"] = ['.repeat(2000)}<div>(</div>${']'.repeat(2000)}\n"text/event-stream"`, 'src/sse.tsx'],
            ['js ([)', `headers["Cache-Control"]="no-cache";\n${'headers["X"] = ('.repeat(2000)}[${')'.repeat(2000)}\n"text/event-stream"`, 'src/sse.js'],
            ['js [(]', `headers["Cache-Control"]="no-cache";\n${'headers["X"] = ['.repeat(2000)}(${']'.repeat(2000)}\n"text/event-stream"`, 'src/sse.js'],
            ['js {[}', `headers["Cache-Control"]="no-cache";\n${'headers["X"] = {'.repeat(2000)}[${'}'.repeat(2000)}\n"text/event-stream"`, 'src/sse.js']
        ];
        for (const [label, snippet, fp] of crossKindPerfCases) {
            const t0 = Date.now();
            detectHandRolledBoilerplate(snippet, fp);
            assert.ok(Date.now() - t0 < 300, `R32 perf ${label} exceeded 300ms (${Date.now() - t0}ms)`);
        }
        assert.deepEqual(
            detectHandRolledBoilerplate('headers["Cache-Control"]="no-cache";\nheaders["Content-Type"] = (a]) + "text/event-stream";', 'src/sse.js'),
            []
        );

        // 2. Carbon P1-2 & Astra P1-2: hyphenated attr vs subtraction, `in-x`, and paired boolean attr openers
        const jsxAttrCmpFns = [
            'headers["Cache-Control"]="no-cache";\nheaders["Content-Type"]=a\n<b in-x ? "text/event-stream" : "text/plain";',
            'headers["Cache-Control"]="no-cache";\nheaders["Content-Type"]=a\n<b<c> d-e > f ? "text/event-stream" : "text/plain";',
            'headers["Cache-Control"]="no-cache";\nheaders["Content-Type"]=a\n<b<c> d > f ? "text/event-stream" : "text/plain";',
            'headers["Cache-Control"]="no-cache";\nheaders["Content-Type"]=a\n<b<c> d-e in obj ? "text/event-stream" : "text/plain";'
        ];
        for (const snippet of jsxAttrCmpFns) {
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.jsx')[0]?.id, 'INV-LEGO-SSE', `.jsx R32 attr-cmp FN: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.tsx')[0]?.id, 'INV-LEGO-SSE', `.tsx R32 attr-cmp FN: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(makeDiff(snippet, 'src/sse.tsx'))[0]?.id, 'INV-LEGO-SSE', `diff R32 attr-cmp FN: ${snippet}`);
        }
        for (const snippet of [
            'headers["Cache-Control"]="no-cache";\nheaders["Content-Type"]="text/plain"\n<Box<string> data-active>{"text/event-stream"}</Box>;',
            'headers["Cache-Control"]="no-cache";\nheaders["Content-Type"]="text/plain"\n<Box data-active>{"text/event-stream"}</Box>;',
            'headers["Cache-Control"]="no-cache";\nheaders["Content-Type"]="text/plain"\n<Box disabled aria-label="x">{"text/event-stream"}</Box>;'
        ]) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/sse.tsx'), [], `.tsx R32 bool-attr FP: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(makeDiff(snippet, 'src/sse.tsx')), [], `diff R32 bool-attr FP: ${snippet}`);
        }

        // 3. Astra P1-1 & R31 P2-8: unmatched `</tag>prefix;id=/` & `</b>; const x/` regex comparisons
        const unmatchedCloseSemiFns = [
            'headers["Cache-Control"]="no-cache";\nheaders["Content-Type"] = offset\n</item>prefix;id=/.exec(line).index\n  ? "text/event-stream" : "text/plain";',
            'headers["Cache-Control"]="no-cache";\nheaders["Content-Type"] = a\n</b>; const x/.test(y) ? "text/event-stream" : "text/plain";'
        ];
        for (const snippet of unmatchedCloseSemiFns) {
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.jsx')[0]?.id, 'INV-LEGO-SSE', `.jsx R32 unmatched-semi FN: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.tsx')[0]?.id, 'INV-LEGO-SSE', `.tsx R32 unmatched-semi FN: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(makeDiff(snippet, 'src/sse.tsx'))[0]?.id, 'INV-LEGO-SSE', `diff R32 unmatched-semi FN: ${snippet}`);
        }

        // 4. Carbon P1-3 & Astra P1-3: aligned `</tag>` vs `</regex/` lexing and genuine JSX comment safety
        const ltRegexClass = 'const n = offset</[/*]/.exec(path).index;\nnew pg.Pool();';
        for (const ext of ['src/db.js', 'src/db.ts', 'src/db.jsx', 'src/db.tsx']) {
            assert.equal(detectHandRolledBoilerplate(ltRegexClass, ext)[0]?.id, 'INV-LEGO-DB', `${ext} R32 </[/*]/ FN`);
        }
        assert.equal(detectHandRolledBoilerplate(makeDiff(ltRegexClass, 'src/db.tsx'))[0]?.id, 'INV-LEGO-DB');

        const closeTagSlashFps = [
            'const ok = a </g>/.test(x) && /* new pg.Pool() */ (b / 2);',
            'const ok = a </g>/.test(x) && // new pg.Pool()\n  b / 2;',
            'const ok = a </g>/i.test(<div>x</div>) && /* new pg.Pool() */ (b / 2);',
            '<div>ok</div> /* new pg.Pool() */',
            '<div>ok</div>; /* new pg.Pool() */',
            '<div>ok</div> // new pg.Pool()'
        ];
        for (const snippet of closeTagSlashFps) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/db.jsx'), [], `.jsx R32 close-slash FP: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/db.tsx'), [], `.tsx R32 close-slash FP: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(makeDiff(snippet, 'src/db.tsx')), [], `diff R32 close-slash FP: ${snippet}`);
        }
        const closeTagSlashSse = 'headers["Cache-Control"]="no-cache";\nheaders["Content-Type"] = a\n</g>/.test(x) && (<div>x</div>) ? "text/event-stream" : "text/plain";';
        assert.equal(detectHandRolledBoilerplate(closeTagSlashSse, 'src/sse.jsx')[0]?.id, 'INV-LEGO-SSE');
        assert.equal(detectHandRolledBoilerplate(closeTagSlashSse, 'src/sse.tsx')[0]?.id, 'INV-LEGO-SSE');
        assert.equal(detectHandRolledBoilerplate(makeDiff(closeTagSlashSse, 'src/sse.tsx'))[0]?.id, 'INV-LEGO-SSE');
    });

    await t.test('40. R33-L1 regressions: O(log N) 3-counter delim solver, JSX text closers, JSX comments/fragments/partial diffs, opener attrs/await/void, and TSX satisfies/as attr termination', () => {
        const makeDiff = (snippet, file = 'src/sse.tsx') => [
            `diff --git a/${file} b/${file}`,
            `--- a/${file}`,
            `+++ b/${file}`,
            '@@ -1,1 +1,1 @@',
            ...snippet.split('\n').map((line) => `+${line}`)
        ].join('\n');

        // 1. Carbon/Astra P1-1: O(log N) 3-counter delim solver on repeated cross-kind mismatches
        const r33PerfCases = [
            ['tsx (<span>[</span>) x4000', `headers["Cache-Control"]="no-cache";\n${'headers["X"] = (<span>[</span>);\n'.repeat(4000)}const s="text/event-stream";`, 'src/sse.tsx'],
            ['tsx obj (<div>[</div>) x2000', `headers["Cache-Control"]="no-cache";\nconst o = {\n${'headers["X"] = (<div>[</div>);\n'.repeat(2000)}}\nconst s="text/event-stream";`, 'src/sse.tsx'],
            ['js ([) x2000', `headers["Cache-Control"]="no-cache";\n${'headers["X"] = ( [ );\n'.repeat(2000)}const s="text/event-stream";`, 'src/sse.js'],
            ['js [(] x2000', `headers["Cache-Control"]="no-cache";\n${'headers["X"] = [ ( ];\n'.repeat(2000)}const s="text/event-stream";`, 'src/sse.js'],
            ['js {(} x2000', `headers["Cache-Control"]="no-cache";\n${'headers["X"] = { ( };\n'.repeat(2000)}const s="text/event-stream";`, 'src/sse.js']
        ];
        for (const [label, snippet, fp] of r33PerfCases) {
            const t0 = Date.now();
            detectHandRolledBoilerplate(snippet, fp);
            assert.ok(Date.now() - t0 < 300, `R33 perf ${label} exceeded 300ms (${Date.now() - t0}ms)`);
        }
        assert.equal(
            detectHandRolledBoilerplate('headers["Cache-Control"]="no-cache";\nheaders["Content-Type"] = ([a)] + "text/event-stream";', 'src/sse.js')[0]?.id,
            'INV-LEGO-SSE'
        );

        // 2. Astra P1-2: literal JSX text closer inside enclosing call expression
        for (const snippet of [
            'headers["Cache-Control"]="no-cache";\nheaders["Content-Type"] = choose(<span>]</span>, "text/event-stream");',
            'headers["Cache-Control"]="no-cache";\nheaders["Content-Type"] = choose(<span>}</span>, "text/event-stream");'
        ]) {
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.jsx')[0]?.id, 'INV-LEGO-SSE', `.jsx R33 text-closer FN: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.tsx')[0]?.id, 'INV-LEGO-SSE', `.tsx R33 text-closer FN: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(makeDiff(snippet, 'src/sse.tsx'))[0]?.id, 'INV-LEGO-SSE', `diff R33 text-closer FN: ${snippet}`);
        }

        // 3. Astra P1-3: JSX comments must not expose commented-out code
        const jsxComment = 'const v = <div><span>ok</span>{/* new pg.Pool() */}</div>;';
        assert.deepEqual(detectHandRolledBoilerplate(jsxComment, 'src/db.jsx'), []);
        assert.deepEqual(detectHandRolledBoilerplate(jsxComment, 'src/db.tsx'), []);
        assert.deepEqual(detectHandRolledBoilerplate(makeDiff(jsxComment, 'src/db.tsx')), []);

        // 4. Astra P1-4: fragment closing tag </> must not mask executable code
        const jsxFragment = 'const v = <><span>ok</span>{render(new pg.Pool())}</>;';
        assert.equal(detectHandRolledBoilerplate(jsxFragment, 'src/db.jsx')[0]?.id, 'INV-LEGO-DB');
        assert.equal(detectHandRolledBoilerplate(jsxFragment, 'src/db.tsx')[0]?.id, 'INV-LEGO-DB');
        assert.equal(detectHandRolledBoilerplate(makeDiff(jsxFragment, 'src/db.tsx'))[0]?.id, 'INV-LEGO-DB');

        // 5. Astra P1-5: partial unified diff hunks without opening <main>
        const partialDiff = (addedLine, file = 'src/page.tsx') => [
            `diff --git a/${file} b/${file}`,
            `--- a/${file}`,
            `+++ b/${file}`,
            '@@ -9,4 +9,4 @@',
            '   <p>hi</p>',
            '     <hr />',
            '-  </main>;',
            `+${addedLine}`,
            ' }'
        ].join('\n');
        for (const file of ['src/page.jsx', 'src/page.tsx']) {
            assert.deepEqual(detectHandRolledBoilerplate(partialDiff('  </main>; // new pg.Pool()', file)), [], `${file} partial diff comment FP`);
            assert.equal(detectHandRolledBoilerplate(partialDiff('  </main>; new pg.Pool(); // pool', file))[0]?.id, 'INV-LEGO-DB', `${file} partial diff code FN`);
        }

        // 6. Carbon P1-2: valid TSX opener attrs (comments, template literals, regexes) and await/void openers
        const validTsxComments = [
            'const el = <div /* ; */>ok</div> /* new pg.Pool() */;',
            'const el = <div /* < */>ok</div> /* new pg.Pool() */;',
            'const el = <div // x < y\n  className="a">ok</div> /* new pg.Pool() */;',
            'const el = <div title={`a}b;c`}>ok</div> /* new pg.Pool() */;',
            'const el = <div title={`a}b;c`}>ok</div> // new pg.Pool()',
            'const el = <div onClick={() => /}/.test(x) && a < b}>ok</div> /* new pg.Pool() */;',
            'const el = <Box<string> /* ; */ a="1">ok</Box> /* new pg.Pool() */;',
            'async function f() { const a = [await <div>ok</div>,// new pg.Pool()\n 1]; }',
            'const a = void <div>ok</div>+/* new pg.Pool() */1;',
            'async function f() { const a = [await <g>ok</g>,/* new pg.Pool() */1]; }',
            'async function f() { const a = (await <g>ok</g>)/* new pg.Pool() */; }',
            'async function f() { const a = await <g>ok</g>+/* new pg.Pool() */1; }'
        ];
        for (const snippet of validTsxComments) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/db.tsx'), [], `.tsx R33 opener comment FP: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(makeDiff(snippet, 'src/db.tsx')), [], `diff R33 opener comment FP: ${snippet}`);
        }

        // 7. Astra P1-6 & Carbon Note: TSX satisfies/as assertions vs valid JSX boolean/as attrs
        for (const snippet of [
            'headers["Cache-Control"]="no-cache";\nheaders["Content-Type"] = size\n<limit satisfies boolean ? "text/event-stream" : "text/plain";',
            'headers["Cache-Control"]="no-cache";\nheaders["Content-Type"] = size\n<limit as boolean ? "text/event-stream" : "text/plain";',
            'headers["Cache-Control"]="no-cache";\nheaders["Content-Type"] = a\n<b<c> d-e as number ? "text/event-stream" : "text/plain";'
        ]) {
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/sse.tsx')[0]?.id, 'INV-LEGO-SSE', `.tsx R33 tsx-assert FN: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(makeDiff(snippet, 'src/sse.tsx'))[0]?.id, 'INV-LEGO-SSE', `diff R33 tsx-assert FN: ${snippet}`);
        }
        for (const snippet of [
            'headers["Cache-Control"]="no-cache";\nheaders["Content-Type"]="text/plain"\n<Box as="section">{"text/event-stream"}</Box>;',
            'headers["Cache-Control"]="no-cache";\nheaders["Content-Type"]="text/plain"\n<Box disabled autoFocus>{"text/event-stream"}</Box>;',
            'headers["Cache-Control"]="no-cache";\nheaders["Content-Type"]="text/plain"\n<Box disabled autoFocus /> + "text/event-stream";',
            'headers["Cache-Control"]="no-cache";\nheaders["Content-Type"]="text/plain"\n<Box disabled {...props}>{"text/event-stream"}</Box>;'
        ]) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/sse.tsx'), [], `.tsx R33 jsx-attr FP: ${snippet}`);
        }
    });

    await t.test('41. R34-L1 regressions: raw JSX child delimiter masking (complete calls, sinks, fragments, nested exprs, truncated hunks) and truncated multi-boolean JSX attribute hunks', () => {
        const makeDiff = (snippet, file = 'src/a.tsx') => [
            `diff --git a/${file} b/${file}`,
            `--- a/${file}`,
            `+++ b/${file}`,
            '@@ -1,1 +1,1 @@',
            ...snippet.split('\n').map((line) => `+${line}`)
        ].join('\n');

        // 1. Astra R34 P1-1: complete calls and sinks with raw JSX child delimiters
        const rawDelimExprs = [
            '<span>)</span>',
            '<span>]</span>',
            '<span>}</span>',
            '<span>(</span>',
            '<span>[</span>',
            '<>)</>',
            '<span onClick={() => 1}>)</span>',
            '<Box<string>>)</Box>',
            '<Box icon={<span>)</span>}>ok</Box>',
            '<span>{a[0]}]</span>',
            '<span>{choose(<b>)</b>, 1)})</span>'
        ];
        for (const expr of rawDelimExprs) {
            const snippet = `headers["Cache-Control"]="no-cache";\nheaders["Content-Type"] = choose(${expr}, "text/event-stream");`;
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/a.tsx')[0]?.id, 'INV-LEGO-SSE', `.tsx R34 raw-delim FN: ${expr}`);
            if (!expr.includes('<string>')) {
                assert.equal(detectHandRolledBoilerplate(snippet, 'src/a.jsx')[0]?.id, 'INV-LEGO-SSE', `.jsx R34 raw-delim FN: ${expr}`);
            }
            assert.equal(detectHandRolledBoilerplate(makeDiff(snippet, 'src/a.tsx'))[0]?.id, 'INV-LEGO-SSE', `diff R34 raw-delim FN: ${expr}`);
        }
        assert.equal(
            detectHandRolledBoilerplate('res.setHeader("Cache-Control", "no-cache");\nres.setHeader("Content-Type", choose(<span>)</span>, "text/event-stream"));', 'src/a.tsx')[0]?.id,
            'INV-LEGO-SSE'
        );
        assert.equal(
            detectHandRolledBoilerplate('res.writeHead(200, { "Content-Type": choose(<span>)</span>, "text/event-stream"), "Cache-Control": "no-cache" });', 'src/a.tsx')[0]?.id,
            'INV-LEGO-SSE'
        );

        // 2. Astra R34 P1-1: truncated unified diff hunks without closing paren
        for (const child of ['<span>]</span>', '<span>)</span>', '<span>}</span>', '<>)</>']) {
            const truncDiff = (file) => [
                `--- a/${file}`,
                `+++ b/${file}`,
                '@@ -10,3 +10,4 @@',
                '+headers["Cache-Control"]="no-cache";',
                ' headers["Content-Type"] = choose(',
                `   ${child},`,
                '   "text/event-stream",'
            ].join('\n');
            assert.equal(detectHandRolledBoilerplate(truncDiff('src/a.jsx'))[0]?.id, 'INV-LEGO-SSE', `.jsx R34 trunc-hunk FN: ${child}`);
            assert.equal(detectHandRolledBoilerplate(truncDiff('src/a.tsx'))[0]?.id, 'INV-LEGO-SSE', `.tsx R34 trunc-hunk FN: ${child}`);
        }

        // 3. Raw JSX text controls and O(N) perf
        assert.deepEqual(
            detectHandRolledBoilerplate('headers["Cache-Control"]="no-cache";\nheaders["Content-Type"] = (<span>[</span>);\nconst s = "text/event-stream";', 'src/a.tsx'),
            []
        );
        assert.equal(
            detectHandRolledBoilerplate('headers["Cache-Control"]="no-cache";\nconst f = <T extends object>(x: T) => x;\nheaders["Content-Type"] = choose(a > b ? [1] : [2], "text/event-stream");', 'src/a.tsx')[0]?.id,
            'INV-LEGO-SSE'
        );
        const perfCases = [
            ['nested mismatch 4000', `headers["Cache-Control"]="no-cache";\n${'<div>'.repeat(4000)}${'</span>'.repeat(4000)}${'</div>'.repeat(4000)}\nconst s="text/event-stream";`],
            ['repeated (<span>)</span>) 4000', `headers["Cache-Control"]="no-cache";\n${'headers["X"] = (<span>)</span>);\n'.repeat(4000)}const s="text/event-stream";`]
        ];
        for (const [label, snippet] of perfCases) {
            const t0 = Date.now();
            detectHandRolledBoilerplate(snippet, 'src/a.tsx');
            assert.ok(Date.now() - t0 < 300, `R34 perf ${label} exceeded 300ms (${Date.now() - t0}ms)`);
        }

        // 4. Astra R34 P1-2: truncated multi-boolean JSX attribute hunks + strict comparison controls
        const truncAttrDiff = (opener, file = 'src/a.tsx') => [
            `--- a/${file}`,
            `+++ b/${file}`,
            '@@ -10,3 +10,4 @@',
            '+headers["Cache-Control"]="no-cache";',
            ' headers["Content-Type"]="text/plain"',
            ` ${opener}`,
            '   {"text/event-stream"}'
        ].join('\n');
        assert.deepEqual(detectHandRolledBoilerplate(truncAttrDiff('<Box disabled autoFocus>', 'src/a.jsx')), []);
        assert.deepEqual(detectHandRolledBoilerplate(truncAttrDiff('<Box disabled autoFocus>', 'src/a.tsx')), []);
        assert.deepEqual(detectHandRolledBoilerplate(truncAttrDiff('<Box<string> disabled autoFocus>', 'src/a.tsx')), []);
        assert.deepEqual(detectHandRolledBoilerplate(truncAttrDiff('<Box disabled autoFocus readOnly>', 'src/a.tsx')), []);
        for (const snippet of [
            'headers["Cache-Control"]="no-cache";\nheaders["Content-Type"] = a\n<b<c> d > f ? "text/event-stream" : "text/plain";',
            'headers["Cache-Control"]="no-cache";\nheaders["Content-Type"] = a\n<b<c> d-e > f ? "text/event-stream" : "text/plain";',
            'headers["Cache-Control"]="no-cache";\nheaders["Content-Type"] = a\n<b<c> d-e satisfies Box<string> ? "text/event-stream" : "text/plain";',
            'headers["Cache-Control"]="no-cache";\nheaders["Content-Type"] = size\n<limit satisfies boolean ? "text/event-stream" : "text/plain";',
            'headers["Cache-Control"]="no-cache";\nheaders["Content-Type"] = size\n<limit as boolean ? "text/event-stream" : "text/plain";'
        ]) {
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/a.tsx')[0]?.id, 'INV-LEGO-SSE', `.tsx R34 attr-cmp control FN: ${snippet}`);
        }
    });

    await t.test('42. R35-L1 regressions: brace-scoped same-name TS generics inside JSX expressions and unary-operator rejection in multi-boolean JSX attr counting', () => {
        const makeDiff = (snippet, file = 'src/a.tsx') => [
            `diff --git a/${file} b/${file}`,
            `--- a/${file}`,
            `+++ b/${file}`,
            '@@ -1,1 +1,1 @@',
            ...snippet.split('\n').map((line) => `+${line}`)
        ].join('\n');

        // 1. Astra R35 P1-1: same-name generic calls/types/comparisons inside JSX `{...}` and partial diffs
        const genericInJsxCases = [
            'res.setHeader("Cache-Control", "no-cache");\nconst v = <Box>{get<Box>() && res.setHeader("Content-Type", "text/event-stream")}</Box>;',
            'res.setHeader("Cache-Control", "no-cache");\nconst v = <Box>{get <Box>() && res.setHeader("Content-Type", "text/event-stream")}</Box>;',
            'res.setHeader("Cache-Control", "no-cache");\nconst v = <Box>{tag<Box>`x` && res.setHeader("Content-Type", "text/event-stream")}</Box>;',
            'res.setHeader("Cache-Control", "no-cache");\nconst v = <Box>{(() => { const x: Array<Box> = []; return res.setHeader("Content-Type", "text/event-stream"); })()}</Box>;',
            'res.setHeader("Cache-Control", "no-cache");\nconst v = <Box>{a <Box> b && res.setHeader("Content-Type", "text/event-stream")}</Box>;',
            'res.setHeader("Cache-Control", "no-cache");\nconst v = <Box icon={get<Box>()}>{res.setHeader("Content-Type", "text/event-stream")}</Box>;',
            'res.setHeader("Cache-Control", "no-cache");\nconst v = <Box>{get<Box>() && (<span>)</span>) && res.setHeader("Content-Type", "text/event-stream")}</Box>;'
        ];
        for (const snippet of genericInJsxCases) {
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/a.tsx')[0]?.id, 'INV-LEGO-SSE', `.tsx R35 generic-in-jsx FN: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(makeDiff(snippet, 'src/a.tsx'))[0]?.id, 'INV-LEGO-SSE', `diff R35 generic-in-jsx FN: ${snippet}`);
        }
        const partialGenericDiff = [
            '--- a/src/a.tsx',
            '+++ b/src/a.tsx',
            '@@ -10,3 +10,3 @@',
            '+res.setHeader("Cache-Control", "no-cache");',
            ' const a = get<Box>() && res.setHeader("Content-Type", "text/event-stream");',
            ' </Box>'
        ].join('\n');
        assert.equal(detectHandRolledBoilerplate(partialGenericDiff)[0]?.id, 'INV-LEGO-SSE');
        for (const snippet of [
            'headers["Cache-Control"]="no-cache";\nheaders["Content-Type"] = choose(<Box>{cond ? <Box>)</Box> : null}</Box>, "text/event-stream");',
            'headers["Cache-Control"]="no-cache";\nheaders["Content-Type"] = ({ a: choose(<span>}</span>, "text/event-stream") }).a;',
            'headers["Cache-Control"]="no-cache";\nheaders["Content-Type"] = choose(<div>a<b>)</b></div>, "text/event-stream");'
        ]) {
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/a.tsx')[0]?.id, 'INV-LEGO-SSE', `.tsx R35 raw-delim control FN: ${snippet}`);
        }

        // 2. Astra R35 P1-2: unary/expression keywords must not count as multi-boolean JSX attrs
        for (const kw of ['typeof', 'void', 'await', 'new', 'delete', 'yield']) {
            const snippet = `headers["Cache-Control"]="no-cache";\nheaders["Content-Type"] = a\n<b<c> ${kw} d > f ? "text/event-stream" : "text/plain";`;
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/a.jsx')[0]?.id, 'INV-LEGO-SSE', `.jsx R35 unary-kw ${kw} FN`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/a.tsx')[0]?.id, 'INV-LEGO-SSE', `.tsx R35 unary-kw ${kw} FN`);
            assert.equal(detectHandRolledBoilerplate(makeDiff(snippet, 'src/a.tsx'))[0]?.id, 'INV-LEGO-SSE', `diff R35 unary-kw ${kw} FN`);
        }
        const truncDiff = (opener, file = 'src/a.tsx') => [
            `--- a/${file}`,
            `+++ b/${file}`,
            '@@ -10,3 +10,4 @@',
            '+headers["Cache-Control"]="no-cache";',
            ' headers["Content-Type"]="text/plain"',
            ` ${opener}`,
            '   {"text/event-stream"}'
        ].join('\n');
        assert.deepEqual(detectHandRolledBoilerplate(truncDiff('<script async defer>', 'src/a.tsx')), []);
        assert.deepEqual(detectHandRolledBoilerplate(makeDiff('headers["Cache-Control"]="no-cache";\nheaders["Content-Type"]="text/plain"\n<div typeof="Person">{"text/event-stream"}</div>;', 'src/a.tsx')), []);
        assert.deepEqual(detectHandRolledBoilerplate(truncDiff('<Box disabled typeof="Person">', 'src/a.tsx')), []);
        assert.deepEqual(detectHandRolledBoilerplate(truncDiff('<Box disabled autoFocus>', 'src/a.jsx')), []);
        assert.deepEqual(detectHandRolledBoilerplate(truncDiff('<Box disabled autoFocus>', 'src/a.tsx')), []);
    });

    await t.test('43. R36-L1 regressions: single-kind brace scope recovery over raw JSX parens/brackets, spread-prefixed JSX, and multiline generic calls in partial diffs', () => {
        const makeDiff = (snippet, file = 'src/a.tsx') => [
            `diff --git a/${file} b/${file}`,
            `--- a/${file}`,
            `+++ b/${file}`,
            '@@ -1,1 +1,1 @@',
            ...snippet.split('\n').map((line) => `+${line}`)
        ].join('\n');

        // 1. Astra R36 P1-1: brace scope recovery across raw JSX parens/brackets
        const rawBraceCases = [
            'headers["Cache-Control"]="no-cache";\nheaders["Content-Type"]=choose(<Box>{get<Box>() && <span>(</span>}</Box>, "text/event-stream");',
            'headers["Cache-Control"]="no-cache";\nheaders["Content-Type"]=choose(<Box>{get<Box>() && <span>(</span>})</Box>, "text/event-stream");',
            'headers["Cache-Control"]="no-cache";\nheaders["Content-Type"]=choose(<Box>{get<Box>() && <span>[</span>}</Box>, "text/event-stream");',
            'headers["Cache-Control"]="no-cache";\nheaders["Content-Type"]=choose(<Box>{get<Box>() && <span>)</span>}</Box>, "text/event-stream");',
            'headers["Cache-Control"]="no-cache";\nheaders["Content-Type"]=choose(<Box>{get<Box>() && <span>]</span>}</Box>, "text/event-stream");',
            'headers["Cache-Control"]="no-cache";\nheaders["Content-Type"]=choose(<Box>{({ a: <span>(</span> }) && get<Box>()}</Box>, "text/event-stream");',
            'headers["Cache-Control"]="no-cache";\nheaders["Content-Type"]=choose(<Box>{({ b: 1 }) && get<Box>() && <span>(</span>}</Box>, "text/event-stream");',
            'headers["Cache-Control"]="no-cache";\nheaders["Content-Type"]=({ a: choose(<span>}</span>, "text/event-stream") }).a;'
        ];
        for (const snippet of rawBraceCases) {
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/a.tsx')[0]?.id, 'INV-LEGO-SSE', `.tsx R36 brace-scope FN: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(makeDiff(snippet, 'src/a.tsx'))[0]?.id, 'INV-LEGO-SSE', `diff R36 brace-scope FN: ${snippet}`);
        }

        // 2. Astra R36 P1-2: spread-prefixed JSX and !! JSX
        const spreadJsxCases = [
            'headers["Cache-Control"]="no-cache";\nheaders["Content-Type"]=choose(...<span>)</span>.props.children, "text/event-stream");',
            'headers["Cache-Control"]="no-cache";\nheaders["Content-Type"]=choose([...<span>)</span>, "text/event-stream"]);',
            'headers["Cache-Control"]="no-cache";\nheaders["Content-Type"]=choose(!!<span>)</span>, "text/event-stream");'
        ];
        for (const snippet of spreadJsxCases) {
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/a.jsx')[0]?.id, 'INV-LEGO-SSE', `.jsx R36 spread-jsx FN: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/a.tsx')[0]?.id, 'INV-LEGO-SSE', `.tsx R36 spread-jsx FN: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(makeDiff(snippet, 'src/a.jsx'))[0]?.id, 'INV-LEGO-SSE', `diff.jsx R36 spread-jsx FN: ${snippet}`);
            assert.equal(detectHandRolledBoilerplate(makeDiff(snippet, 'src/a.tsx'))[0]?.id, 'INV-LEGO-SSE', `diff.tsx R36 spread-jsx FN: ${snippet}`);
        }

        // 3. Astra R36 P1-3 & Carbon P2-2: multiline TS generic calls & a!!<Box>() in partial diffs
        const makeStrayCloseDiff = (expr) => [
            '--- a/src/a.tsx',
            '+++ b/src/a.tsx',
            '@@ -10,4 +10,5 @@',
            '+headers["Cache-Control"]="no-cache";',
            ` const a = ${expr} && res.setHeader("Content-Type", "text/event-stream");`,
            ' })()}',
            ' </Box>'
        ].join('\n');
        for (const expr of [
            'get\n  <Box>()',
            'get()\n  <Box>()',
            'arr[0]\n  <Box>()',
            'get!\n  <Box>()',
            'a!!\n  <Box>()',
            'a!!<Box>()',
            'get\n  <Box>`x`',
            'get\n  <Box>?.()',
            'get\n  <Box<T>>()'
        ]) {
            assert.equal(detectHandRolledBoilerplate(makeStrayCloseDiff(expr))[0]?.id, 'INV-LEGO-SSE', `diff R36 multiline-gen FN: ${expr}`);
        }
        assert.deepEqual(
            detectHandRolledBoilerplate('headers["Cache-Control"]="no-cache";\nheaders["Content-Type"]="text/plain"\nconst a = "text/plain"\n<Box>{"text/event-stream"}</Box>;', 'src/a.tsx'),
            []
        );
        assert.deepEqual(
            detectHandRolledBoilerplate('function f() { headers["Cache-Control"]="no-cache";\nheaders["Content-Type"]="text/plain"\nreturn\n<Box>{"text/event-stream"}</Box>; }', 'src/a.tsx'),
            []
        );
    });

    await t.test('44. R37-L1 regressions: control-flow JSX bodies, multiline optional generic calls, and multiline TS instantiation expressions', () => {
        const makeDiff = (snippet, file = 'src/a.tsx') => [
            `diff --git a/${file} b/${file}`,
            `--- a/${file}`,
            `+++ b/${file}`,
            '@@ -1,1 +1,1 @@',
            ...snippet.split('\n').map((line) => `+${line}`)
        ].join('\n');

        // 1. Carbon R37 P1-1: valid multiline & single-line control-flow JSX bodies
        const ctrlJsxBodies = [
            'headers["Cache-Control"]="no-cache";\nif (cond)\n  <Box>(note) res.setHeader("Content-Type", "text/event-stream")</Box>',
            'headers["Cache-Control"]="no-cache";\nwhile (cond)\n  <Box>(note) res.setHeader("Content-Type", "text/event-stream")</Box>',
            'headers["Cache-Control"]="no-cache";\nfor (const x of xs)\n  <Box>(note) res.setHeader("Content-Type", "text/event-stream")</Box>',
            'headers["Cache-Control"]="no-cache";\nfor await (const x of xs)\n  <Box>(note) res.setHeader("Content-Type", "text/event-stream")</Box>',
            'headers["Cache-Control"]="no-cache";\nfor (let i = 0; i < 1; i++)\n  <Box>(note) res.setHeader("Content-Type", "text/event-stream")</Box>',
            'headers["Cache-Control"]="no-cache";\nwith (obj)\n  <Box>(note) res.setHeader("Content-Type", "text/event-stream")</Box>',
            'headers["Cache-Control"]="no-cache";\nif (fn())\n  <Box>(note) res.setHeader("Content-Type", "text/event-stream")</Box>',
            'headers["Cache-Control"]="no-cache";\nif (cond) <Box>(note) res.setHeader("Content-Type", "text/event-stream")</Box>',
            'headers["Cache-Control"]="no-cache";\nif (cond)\n  <Box>`note` res.setHeader("Content-Type", "text/event-stream")</Box>',
            'headers["Cache-Control"]="no-cache";\nif (cond)\n  <Box>.note res.setHeader("Content-Type", "text/event-stream")</Box>',
            'headers["Cache-Control"]="no-cache";\nif (cond)\n  <Box>?.() res.setHeader("Content-Type", "text/event-stream")</Box>'
        ];
        for (const snippet of ctrlJsxBodies) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/a.tsx'), [], `.tsx R37 ctrl-jsx FP: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(makeDiff(snippet, 'src/a.tsx')), [], `diff R37 ctrl-jsx FP: ${snippet}`);
        }
        const makeStrayCloseDiff = (body) => [
            '--- a/src/a.tsx',
            '+++ b/src/a.tsx',
            '@@ -10,4 +10,5 @@',
            '+headers["Cache-Control"]="no-cache";',
            ...body.split('\n').map((l) => ` ${l}`),
            ' })()}',
            ' </Box>'
        ].join('\n');
        for (const expr of ['obj.if()\n  <Box>()', 'this.#if()\n  <Box>()']) {
            assert.equal(detectHandRolledBoilerplate(makeStrayCloseDiff(`const a = ${expr} && res.setHeader("Content-Type", "text/event-stream");`))[0]?.id, 'INV-LEGO-SSE', `diff R37 member-callee FN: ${expr}`);
        }

        // 2. Carbon R37 P1-2 & Astra R37 P1-1: multiline optional generic calls
        for (const expr of [
            'foo?.\n  <Box>()',
            'obj.get?.\n  <Box>()',
            '(get())?.\n  <Box>()',
            'a.b?.\n  <Box<T>>()',
            'foo?.\n  <Box>`x`',
            'foo?.\n  <Box>?.()',
            'get\n  <Box>?. ()'
        ]) {
            assert.equal(detectHandRolledBoilerplate(makeStrayCloseDiff(`const a = ${expr} && res.setHeader("Content-Type", "text/event-stream");`))[0]?.id, 'INV-LEGO-SSE', `diff R37 opt-gen FN: ${expr}`);
        }

        // 3. Astra R37 P1-2: multiline TS instantiation expressions
        for (const body of [
            'const read = get\n  <Box>;\nread() && res.setHeader("Content-Type", "text/event-stream");',
            'const read = get\n  <Box>\nread() && res.setHeader("Content-Type", "text/event-stream");',
            'const list = [get\n  <Box>, 1];\nlist[0]() && res.setHeader("Content-Type", "text/event-stream");',
            'const ok = get\n  <Box> as any;\nok() && res.setHeader("Content-Type", "text/event-stream");'
        ]) {
            assert.equal(detectHandRolledBoilerplate(makeStrayCloseDiff(body))[0]?.id, 'INV-LEGO-SSE', `diff R37 instantiation FN: ${body}`);
        }

        // 4. Numeric and boolean literal newline JSX controls
        for (const snippet of [
            'headers["Cache-Control"]="no-cache";\nconst n = 123\n<Box>(note) res.setHeader("Content-Type", "text/event-stream")</Box>',
            'headers["Cache-Control"]="no-cache";\nconst flag = true\n<Box>(note) res.setHeader("Content-Type", "text/event-stream")</Box>'
        ]) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/a.tsx'), [], `.tsx R37 literal-jsx FP: ${snippet}`);
        }
    });

    await t.test('45. R38-L1 regressions: member true/false/null generics, declaration-before-JSX, and JSX-body-aware control-flow parens', () => {
        const makeDiff = (snippet, file = 'src/a.tsx') => [
            `diff --git a/${file} b/${file}`,
            `--- a/${file}`,
            `+++ b/${file}`,
            '@@ -1,1 +1,1 @@',
            ...snippet.split('\n').map((line) => `+${line}`)
        ].join('\n');

        const makeStrayCloseDiff = (body) => [
            '--- a/src/a.tsx',
            '+++ b/src/a.tsx',
            '@@ -10,4 +10,5 @@',
            '+headers["Cache-Control"]="no-cache";',
            ...body.split('\n').map((l) => ` ${l}`),
            ' })()}',
            ' </Box>'
        ].join('\n');

        // 1. Carbon/Astra R38 P1-1: member/private/optional true/false/null generic calls
        for (const expr of [
            'obj.true\n  <Box>()',
            'obj.false\n  <Box>()',
            'obj.null\n  <Box>()',
            'this.#true\n  <Box>()',
            'this.#false\n  <Box>()',
            'this.#null\n  <Box>()',
            'obj?.true\n  <Box>()',
            'obj?.false\n  <Box>()',
            'obj\n  .true\n  <Box>()',
            'obj.false\n  <Box>`x`'
        ]) {
            assert.equal(
                detectHandRolledBoilerplate(makeStrayCloseDiff(`const a = ${expr} && res.setHeader("Content-Type", "text/event-stream");`))[0]?.id,
                'INV-LEGO-SSE',
                `diff R38 member-kw-gen FN: ${expr}`
            );
        }

        // 2. Astra R38 P1-2: declarations and non-callee keywords before newline JSX
        for (const snippet of [
            'headers["Cache-Control"]="no-cache";\nlet view\n<Box>\nres.setHeader("Content-Type", "text/event-stream")</Box>',
            'headers["Cache-Control"]="no-cache";\nlet view\n<Box>(note) res.setHeader("Content-Type", "text/event-stream")</Box>',
            'headers["Cache-Control"]="no-cache";\nvar view\n<Box>\nres.setHeader("Content-Type", "text/event-stream")</Box>',
            'headers["Cache-Control"]="no-cache";\nbreak outer\n<Box>\nres.setHeader("Content-Type", "text/event-stream")</Box>',
            'headers["Cache-Control"]="no-cache";\nexport default\n<Box>(note) res.setHeader("Content-Type", "text/event-stream")</Box>'
        ]) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/a.tsx'), [], `.tsx R38 decl-before-jsx FP: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(makeDiff(snippet, 'src/a.tsx')), [], `diff R38 decl-before-jsx FP: ${snippet}`);
        }
        assert.equal(
            detectHandRolledBoilerplate(makeStrayCloseDiff('const read = get\n  <Box>\nread() && res.setHeader("Content-Type", "text/event-stream");'))[0]?.id,
            'INV-LEGO-SSE',
            'diff R38 instantiation control FN'
        );

        // 3. Astra R38 P1-3: control-flow parens containing raw JSX child parens
        for (const snippet of [
            'headers["Cache-Control"]="no-cache";\nif (isValidElement(<span>1)</span>))\n<Box>\nres.setHeader("Content-Type", "text/event-stream")</Box>',
            'headers["Cache-Control"]="no-cache";\nif (isValidElement(<span>1)</span>))\n<Box>(note) res.setHeader("Content-Type", "text/event-stream")</Box>',
            'headers["Cache-Control"]="no-cache";\nif (isValidElement(<span>1(</span>))\n<Box>\nres.setHeader("Content-Type", "text/event-stream")</Box>',
            'headers["Cache-Control"]="no-cache";\nif (isValidElement(<span onClick={fn(1)}>1)</span>))\n<Box>\nres.setHeader("Content-Type", "text/event-stream")</Box>',
            'headers["Cache-Control"]="no-cache";\nif (isValidElement(<>1)</>))\n<Box>\nres.setHeader("Content-Type", "text/event-stream")</Box>',
            'headers["Cache-Control"]="no-cache";\nif (a\n<b>0)\n<Box>(note) res.setHeader("Content-Type", "text/event-stream")</Box>'
        ]) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/a.tsx'), [], `.tsx R38 jsx-paren-ctrl FP: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(makeDiff(snippet, 'src/a.tsx')), [], `diff R38 jsx-paren-ctrl FP: ${snippet}`);
        }
    });

    await t.test('46. R39-L1 regressions: fragment-wrapped elements, statement-boundary generic calls, TS generic function types, and brace-scoped JSX parens', () => {
        const makeDiff = (snippet, file = 'src/a.tsx') => [
            `diff --git a/${file} b/${file}`,
            `--- a/${file}`,
            `+++ b/${file}`,
            '@@ -1,1 +1,1 @@',
            ...snippet.split('\n').map((line) => `+${line}`)
        ].join('\n');

        const makeStrayCloseDiff = (body) => [
            '--- a/src/a.tsx',
            '+++ b/src/a.tsx',
            '@@ -10,4 +10,5 @@',
            '+headers["Cache-Control"]="no-cache";',
            ...body.split('\n').map((l) => ` ${l}`),
            ' })()}',
            ' </Box>'
        ].join('\n');

        // 1. Carbon R39 P1: fragment-wrapped elements and unclosed HTML tags before control-flow JSX
        for (const snippet of [
            'headers["Cache-Control"]="no-cache";\nconst x = <><span>a</span></>;\nif (a) <Box>(note) res.setHeader("Content-Type", "text/event-stream")</Box>',
            'headers["Cache-Control"]="no-cache";\nif (isValidElement(<><span></span></>)) <Box>(note) res.setHeader("Content-Type", "text/event-stream")</Box>',
            'headers["Cache-Control"]="no-cache";\nif (isValidElement(<><span>1)</span></>)) <Box>(note) res.setHeader("Content-Type", "text/event-stream")</Box>',
            'headers["Cache-Control"]="no-cache";\nif (isValidElement(<><span>1</span><span>2)</span></>)) <Box>(note) res.setHeader("Content-Type", "text/event-stream")</Box>',
            'headers["Cache-Control"]="no-cache";\nconst x = <><Comp<T>>1</Comp></>;\nif (a) <Box>res.setHeader("Content-Type", "text/event-stream")</Box>',
            'headers["Cache-Control"]="no-cache";\nconst x = <div><br></div>;\nif (a) <Box>(note) res.setHeader("Content-Type", "text/event-stream")</Box>',
            'headers["Cache-Control"]="no-cache";\nfunction f() { const x = <><p>a</p></>; if (x) <Box>(note) res.setHeader("Content-Type", "text/event-stream")</Box> }'
        ]) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/a.tsx'), [], `.tsx R39 frag-ctrl FP: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(makeDiff(snippet, 'src/a.tsx')), [], `diff R39 frag-ctrl FP: ${snippet}`);
        }

        // 2. Astra R39 P1-1: statement-boundary generic calls & declaration controls
        for (const body of [
            'const x = 1 as const\nget\n<Box>() && res.setHeader("Content-Type", "text/event-stream");',
            'break\nget\n<Box>() && res.setHeader("Content-Type", "text/event-stream");',
            'continue\nget\n<Box>() && res.setHeader("Content-Type", "text/event-stream");',
            'function f\n<Box>() {}\nres.setHeader("Content-Type", "text/event-stream");',
            'export default function\n<Box>() {}\nres.setHeader("Content-Type", "text/event-stream");'
        ]) {
            assert.equal(
                detectHandRolledBoilerplate(makeStrayCloseDiff(body))[0]?.id,
                'INV-LEGO-SSE',
                `diff R39 stmt-boundary-gen FN: ${body}`
            );
        }
        for (const snippet of [
            'headers["Cache-Control"]="no-cache";\nbreak outer\n<Box>\nres.setHeader("Content-Type", "text/event-stream")</Box>',
            'headers["Cache-Control"]="no-cache";\ncontinue outer\n<Box>\nres.setHeader("Content-Type", "text/event-stream")</Box>',
            'headers["Cache-Control"]="no-cache";\nlet\nview\n<Box>\nres.setHeader("Content-Type", "text/event-stream")</Box>',
            'headers["Cache-Control"]="no-cache";\nexport let\nview\n<Box>\nres.setHeader("Content-Type", "text/event-stream")</Box>'
        ]) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/a.tsx'), [], `.tsx R39 decl-control FP: ${snippet}`);
        }

        // 3. Astra R39 P1-2: TS generic function types do not poison subsequent parens
        for (const snippet of [
            'headers["Cache-Control"]="no-cache";\ntype Id = <T>(x:T) => T;\nif (ok) <Box>res.setHeader("Content-Type", "text/event-stream")</Box>;',
            'headers["Cache-Control"]="no-cache";\nconst id = <T extends object>(x: T) => x;\nif (ok) <Box>res.setHeader("Content-Type", "text/event-stream")</Box>;'
        ]) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/a.tsx'), [], `.tsx R39 ts-gen-fn FP: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(makeDiff(snippet, 'src/a.tsx')), [], `diff R39 ts-gen-fn FP: ${snippet}`);
        }
        assert.equal(
            detectHandRolledBoilerplate(makeStrayCloseDiff('type Id = <T>(x: T) => T;\nconst a = get\n  <Box>() && res.setHeader("Content-Type", "text/event-stream");'))[0]?.id,
            'INV-LEGO-SSE',
            'diff R39 ts-gen-fn stray-close FN'
        );

        // 4. Astra R39 P1-3: nested JSX expression parens stay brace-scoped
        for (const snippet of [
            'headers["Cache-Control"]="no-cache";\nif (ok(<A>{!<b>)</b>}</A>))\n<Box>\nres.setHeader("Content-Type", "text/event-stream")</Box>;',
            'headers["Cache-Control"]="no-cache";\nif (ok(<A>{fn(!<b>)</b>)}</A>))\n<Box>(note) res.setHeader("Content-Type", "text/event-stream")</Box>;',
            'headers["Cache-Control"]="no-cache";\nif (ok(<A>{() => { if (x(<span>1)</span>)) <C>(note) res.setHeader("Content-Type", "text/event-stream")</C> }}</A>))\n<Box>(note) res.setHeader("Content-Type", "text/event-stream")</Box>;'
        ]) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/a.tsx'), [], `.tsx R39 brace-scoped-paren FP: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(makeDiff(snippet, 'src/a.tsx')), [], `diff R39 brace-scoped-paren FP: ${snippet}`);
        }
    });

    await t.test('47. R40-L1 regressions: truncated outer JSX, statement-start var/let modifiers, O(N) regex char-class & import scans, spaced fragment close, and same-name TS generic function types', () => {
        const makeDiff = (snippet, file = 'src/a.tsx') => [
            `diff --git a/${file} b/${file}`,
            `--- a/${file}`,
            `+++ b/${file}`,
            '@@ -1,1 +1,1 @@',
            ...snippet.split('\n').map((line) => `+${line}`)
        ].join('\n');

        const makeStrayCloseDiff = (body, closeTag = '</Box>') => [
            '--- a/src/a.tsx',
            '+++ b/src/a.tsx',
            '@@ -10,4 +10,5 @@',
            '+headers["Cache-Control"]="no-cache";',
            ...body.split('\n').map((l) => ` ${l}`),
            ' })()}',
            ` ${closeTag}`
        ].join('\n');

        // 1. Carbon R40 P1 + Astra R40 P1-2: statement-start var/let modifiers across newline
        for (const snippet of [
            'headers["Cache-Control"]="no-cache";\nif (c) {} else var\nview\n<Box>\nres.setHeader("Content-Type", "text/event-stream")</Box>',
            'headers["Cache-Control"]="no-cache";\nouter: var\nview\n<Box>\nres.setHeader("Content-Type", "text/event-stream")</Box>',
            'headers["Cache-Control"]="no-cache";\nswitch (c) { case 1: let\nview\n<Box>\nres.setHeader("Content-Type", "text/event-stream")</Box> }',
            'headers["Cache-Control"]="no-cache";\nswitch (c) { case 1: var\nview\n<Box>\nres.setHeader("Content-Type", "text/event-stream")</Box> }',
            'headers["Cache-Control"]="no-cache";\nswitch (c) { default: let\nview\n<Box>\nres.setHeader("Content-Type", "text/event-stream")</Box> }',
            'headers["Cache-Control"]="no-cache";\nswitch (c) { default: var\nview\n<Box>\nres.setHeader("Content-Type", "text/event-stream")</Box> }',
            'headers["Cache-Control"]="no-cache";\ndeclare var\nview\n<Box>\nres.setHeader("Content-Type", "text/event-stream")</Box>',
            'headers["Cache-Control"]="no-cache";\ndeclare let\nview\n<Box>\nres.setHeader("Content-Type", "text/event-stream")</Box>',
            'headers["Cache-Control"]="no-cache";\nexport declare var\nview\n<Box>\nres.setHeader("Content-Type", "text/event-stream")</Box>'
        ]) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/a.tsx'), [], `.tsx R40 stmt-start-decl FP: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(makeDiff(snippet, 'src/a.tsx')), [], `diff R40 stmt-start-decl FP: ${snippet}`);
        }

        // 2. Astra R40 P1-1: truncated outer JSX hunk & unclosed <br> unwinding
        const truncatedOuterDiff = [
            '--- a/src/a.tsx',
            '+++ b/src/a.tsx',
            '@@ -10,3 +10,4 @@',
            '+headers["Cache-Control"]="no-cache";',
            ' const x=<div>Example',
            ' <Box>',
            ' res.setHeader("Content-Type","text/event-stream")</Box>'
        ].join('\n');
        assert.deepEqual(detectHandRolledBoilerplate(truncatedOuterDiff), [], 'diff R40 truncated outer JSX FP');
        assert.equal(
            detectHandRolledBoilerplate(makeStrayCloseDiff('const x = <div><br></div>;\nconst a = get\n  <Box>() && res.setHeader("Content-Type", "text/event-stream");'))[0]?.id,
            'INV-LEGO-SSE',
            'diff R40 unclosed <br> unwind FN'
        );

        // 3. Astra R40 P1-3: O(N) regex char-class scan
        {
            const input1 =
                'headers["Cache-Control"]="no-cache";\nconst mime="text/event-stream";\nconst x=<div>' +
                '[x<b></b>]'.repeat(4000) +
                '</div>;';
            const t0 = performance.now();
            assert.deepEqual(detectHandRolledBoilerplate(input1, 'src/a.tsx'), [], 'R40 char-class repeat FP');
            assert.ok(performance.now() - t0 < 500, 'R40 char-class repeat exceeded 500ms');

            const input2 =
                'headers["Cache-Control"]="no-cache";\nconst mime="text/event-stream";\nconst x=<div>' +
                '[<b></b>'.repeat(2000) +
                ']'.repeat(2000) +
                '</div>;';
            const t1 = performance.now();
            assert.deepEqual(detectHandRolledBoilerplate(input2, 'src/a.tsx'), [], 'R40 nested char-class FP');
            assert.ok(performance.now() - t1 < 500, 'R40 nested char-class exceeded 500ms');
        }

        // 4. Carbon R40 P2-1: O(N) hasExecutableModuleImport scan + multiline import controls
        {
            const input =
                'headers["Cache-Control"]="no-cache";\n' +
                'export let\nview\n<Box>1</Box>\n'.repeat(2000) +
                'res.setHeader("Content-Type", "text/event-stream");';
            const t0 = performance.now();
            assert.equal(detectHandRolledBoilerplate(input, 'src/a.tsx')[0]?.id, 'INV-LEGO-SSE', 'R40 export-let scan FN');
            assert.ok(performance.now() - t0 < 500, 'R40 export-let scan exceeded 500ms');

            assert.deepEqual(
                detectHandRolledBoilerplate("import {\n  createSseStream\n} from '@krusch/toolkit/streaming';\nheaders[\"Cache-Control\"]=\"no-cache\";\nres.setHeader(\"Content-Type\", \"text/event-stream\");", 'src/a.tsx'),
                [],
                'R40 multiline import control FP'
            );
            assert.deepEqual(
                detectHandRolledBoilerplate("const x = 1;export { x } from '@krusch/toolkit/streaming';\nheaders[\"Cache-Control\"]=\"no-cache\";\nres.setHeader(\"Content-Type\", \"text/event-stream\");", 'src/a.tsx'),
                [],
                'R40 semicolon export-from control FP'
            );
        }

        // 5. Astra R40 P1-4: spaced fragment close tag `</ >`
        const spacedFrag = 'headers["Cache-Control"]="no-cache";\nconst x=<></ >; res.setHeader("Content-Type","text/event-stream");';
        assert.equal(detectHandRolledBoilerplate(spacedFrag, 'src/a.jsx')[0]?.id, 'INV-LEGO-SSE', '.jsx R40 spaced frag close FN');
        assert.equal(detectHandRolledBoilerplate(spacedFrag, 'src/a.tsx')[0]?.id, 'INV-LEGO-SSE', '.tsx R40 spaced frag close FN');
        assert.equal(detectHandRolledBoilerplate(makeDiff(spacedFrag, 'src/a.tsx'))[0]?.id, 'INV-LEGO-SSE', 'diff R40 spaced frag close FN');
        assert.deepEqual(
            detectHandRolledBoilerplate('headers["Cache-Control"]="no-cache";\nif (isValidElement(<>1)</ >)) <Box>(note) res.setHeader("Content-Type","text/event-stream")</Box>', 'src/a.tsx'),
            [],
            '.tsx R40 spaced frag close paren FP'
        );

        // 6. Astra R40 P1-5: same-name TS generic function types + stray `</T>`
        for (const body of [
            'type Id = <T>(x:T) => T;\nres.setHeader("Content-Type","text/event-stream");',
            'const id = <T extends object>(x: T): T => x;\nres.setHeader("Content-Type","text/event-stream");',
            'type Id = <T = string>(x: T) => T;\nres.setHeader("Content-Type","text/event-stream");'
        ]) {
            assert.equal(
                detectHandRolledBoilerplate(makeStrayCloseDiff(body, '</T>'))[0]?.id,
                'INV-LEGO-SSE',
                `diff R40 same-name ts-gen-fn FN: ${body}`
            );
        }
        for (const snippet of [
            'headers["Cache-Control"]="no-cache";\n<Box>(note) res.setHeader("Content-Type","text/event-stream")</Box>',
            'headers["Cache-Control"]="no-cache";\n<Box onClick={fn}>(note) => res.setHeader("Content-Type","text/event-stream")</Box>'
        ]) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/a.tsx'), [], `.tsx R40 ts-gen-fn JSX control FP: ${snippet}`);
        }
    });

    await t.test('48. R41-L1 regressions: spaced fragment openers, truncated inline JSX children, and non-LF import line terminators', () => {
        const makeDiff = (snippet, file = 'src/a.tsx') => [
            `diff --git a/${file} b/${file}`,
            `--- a/${file}`,
            `+++ b/${file}`,
            '@@ -1,1 +1,1 @@',
            ...snippet.split('\n').map((line) => `+${line}`)
        ].join('\n');

        // 1. Astra R41 P1-1: spaced fragment openers `< >`
        const spacedFragOpen = 'headers["Cache-Control"]="no-cache";\nheaders["Content-Type"]=choose(< >)</ >, "text/event-stream");';
        assert.equal(detectHandRolledBoilerplate(spacedFragOpen, 'src/a.jsx')[0]?.id, 'INV-LEGO-SSE', '.jsx R41 spaced frag open FN');
        assert.equal(detectHandRolledBoilerplate(spacedFragOpen, 'src/a.tsx')[0]?.id, 'INV-LEGO-SSE', '.tsx R41 spaced frag open FN');
        assert.equal(detectHandRolledBoilerplate(makeDiff(spacedFragOpen, 'src/a.tsx'))[0]?.id, 'INV-LEGO-SSE', 'diff R41 spaced frag open FN');
        for (const snippet of [
            'headers["Cache-Control"]="no-cache";\nconst x = < ><span>a</span></ >;\nif (a) <Box>(note) res.setHeader("Content-Type", "text/event-stream")</Box>',
            'headers["Cache-Control"]="no-cache";\nif (isValidElement(< >1)</ >)) <Box>(note) res.setHeader("Content-Type", "text/event-stream")</Box>',
            'headers["Cache-Control"]="no-cache";\nif (isValidElement(< ><span>1)</span></ >)) <Box>(note) res.setHeader("Content-Type", "text/event-stream")</Box>'
        ]) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/a.tsx'), [], `.tsx R41 spaced frag open FP: ${snippet}`);
        }

        // 2. Astra R41 P1-2: truncated outer JSX inline child
        for (const file of ['src/a.tsx', 'src/a.jsx']) {
            const truncatedInlineDiff = [
                `--- a/${file}`,
                `+++ b/${file}`,
                '@@ -10,2 +10,3 @@',
                '+headers["Cache-Control"]="no-cache";',
                ' const x=<div>Example <Box>',
                ' res.setHeader("Content-Type","text/event-stream")</Box>'
            ].join('\n');
            assert.deepEqual(detectHandRolledBoilerplate(truncatedInlineDiff), [], `diff R41 truncated inline JSX FP (${file})`);
        }
        const truncatedExecDiff = [
            '--- a/src/a.tsx',
            '+++ b/src/a.tsx',
            '@@ -10,2 +10,3 @@',
            '+headers["Cache-Control"]="no-cache";',
            ' const x=<div>{get<Box>() && res.setHeader("Content-Type","text/event-stream")}',
            ' </Box>'
        ].join('\n');
        assert.equal(detectHandRolledBoilerplate(truncatedExecDiff)[0]?.id, 'INV-LEGO-SSE', 'diff R41 truncated outer JSX exec FN');

        // 3. Astra R41 P2-1: non-LF import line terminators
        for (const snippet of [
            "import 'x';\rimport {Pool} from 'pg'; new Pool();",
            "import 'x'\rimport {Pool} from 'pg'; new Pool();",
            "import 'x'\u2028import {Pool} from 'pg'; new Pool();",
            "import 'x'\u2029import {Pool} from 'pg'; new Pool();"
        ]) {
            assert.equal(detectHandRolledBoilerplate(snippet, 'src/a.js')[0]?.id, 'INV-LEGO-DB', `R41 non-LF import FN: ${JSON.stringify(snippet)}`);
        }
    });

    await t.test('49. R42/R43-L1 regressions: spaced fragment assignment boundary and executable controls before stray closing tags', () => {
        const makeDiff = (snippet, file = 'src/a.tsx') => [
            `diff --git a/${file} b/${file}`,
            `--- a/${file}`,
            `+++ b/${file}`,
            '@@ -1,1 +1,1 @@',
            ...snippet.split('\n').map((line) => `+${line}`)
        ].join('\n');

        // 1. Astra R42 P1-1: spaced fragment assignment boundary
        for (const snippet of [
            'headers["Cache-Control"]="no-cache";\nheaders["Content-Type"]=() => {return "text/plain"}\n< >1) text/event-stream</ >;',
            'headers["Cache-Control"]="no-cache";\nheaders["Content-Type"]=() => {return "text/plain"}\n</ >\n// "text/event-stream"'
        ]) {
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/a.jsx'), [], `.jsx R42 spaced frag boundary FP: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(snippet, 'src/a.tsx'), [], `.tsx R42 spaced frag boundary FP: ${snippet}`);
            assert.deepEqual(detectHandRolledBoilerplate(makeDiff(snippet, 'src/a.tsx')), [], `diff R42 spaced frag boundary FP: ${snippet}`);
        }

        // 2. Executable controls before stray closing tags (incl. Carbon R43 P1-1 & P1-2) must stay INV-LEGO-SSE
        for (const [file, diffBody] of [
            ['src/a.tsx', '+{res.setHeader("Cache-Control","no-cache")}\n Example <Box>ok</Box>\n {get<Box>() && res.setHeader("Content-Type","text/event-stream")}\n </div>;'],
            ['src/a.tsx', '+headers["Cache-Control"]="no-cache";\n const a = get<Box>() && res.setHeader("Content-Type","text/event-stream");\n </Box>\n </div>;'],
            ['src/a.tsx', '+headers["Cache-Control"]="no-cache";\n const a = get <Box>() && res.setHeader("Content-Type","text/event-stream");\n </Box>\n </div>;'],
            ['src/a.tsx', '+headers["Cache-Control"]="no-cache";\n type Id = <T>(x:T) => T;\n res.setHeader("Content-Type","text/event-stream");\n </T>\n </div>;'],
            ['src/a.tsx', '+headers["Cache-Control"]="no-cache";\n const f = () => get <Box>() && res.setHeader("Content-Type","text/event-stream");\n </Box>\n </div>;'],
            ['src/a.jsx', '+headers["Cache-Control"]="no-cache";\n const f = () => x <Box > 0 && res.setHeader("Content-Type","text/event-stream");\n </Box>\n </div>;'],
            ['src/a.jsx', '+headers["Cache-Control"]="no-cache";\n const r = (fn({}) ?? a) <Box > 0 && res.setHeader("Content-Type","text/event-stream");\n </Box>\n </div>;'],
            ['src/a.jsx', '+headers["Cache-Control"]="no-cache";\n a += x <Box > 0 && res.setHeader("Content-Type","text/event-stream");\n </Box>\n </div>;'],
            ['src/a.tsx', '+headers["Cache-Control"]="no-cache";\n const a =\n   foo &&\n   get <Box>() && res.setHeader("Content-Type","text/event-stream");\n </Box>\n </div>;'],
            ['src/a.jsx', '+headers["Cache-Control"]="no-cache";\n if (x <Box > 0 && res.setHeader("Content-Type","text/event-stream")) {}\n </Box>\n </div>;']
        ]) {
            const diff = [
                `--- a/${file}`,
                `+++ b/${file}`,
                '@@ -10,4 +10,4 @@',
                diffBody
            ].join('\n');
            assert.equal(detectHandRolledBoilerplate(diff)[0]?.id, 'INV-LEGO-SSE', `diff R42/R43 exec control FN (${file}): ${diffBody}`);
        }
    });
});


