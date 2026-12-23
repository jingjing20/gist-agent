import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const casesPath = path.join(__dirname, 'analysis', 'cases.json');

const ALLOWED_OUTCOME_STATUSES = new Set(['complete', 'partial', 'awaiting_clarification', 'unable_to_complete']);
const TABLE_PREFIX = 'eval_r0_';

function validateSuite(suite) {
    assert.equal(suite.version, 1, 'cases.json version must be 1');
    assert.ok(suite.fixture && Array.isArray(suite.fixture.tables) && suite.fixture.tables.length >= 2, 'fixture must define at least 2 tables');
    for (const table of suite.fixture.tables) {
        assert.match(table.name, /^eval_r0_[a-z0-9_]+$/, `fixture table ${table.name} must use eval_r0_ prefix`);
        assert.ok(Array.isArray(table.columns) && table.columns.length > 0, `table ${table.name} must define columns`);
        assert.ok(Array.isArray(table.rows) && table.rows.length > 0, `table ${table.name} must define rows`);
        for (const row of table.rows) {
            assert.equal(row.length, table.columns.length, `row length mismatch in ${table.name}`);
        }
    }
    assert.ok(Array.isArray(suite.fixture.memories) && suite.fixture.memories.length >= 1, 'fixture must define at least 1 memory');
    for (const memory of suite.fixture.memories) {
        assert.ok(typeof memory.id === 'string' && memory.id.length > 0, 'memory.id required');
        assert.ok(typeof memory.name === 'string' && memory.name.length > 0, 'memory.name required');
        assert.ok(typeof memory.description === 'string' && memory.description.length > 0, 'memory.description required');
    }
    assert.ok(Array.isArray(suite.cases) && suite.cases.length === 8, 'cases.json must define 8 eval cases');
    const ids = new Set();
    for (const item of suite.cases) {
        assert.ok(typeof item.id === 'string' && item.id.length > 0, 'case.id required');
        assert.equal(ids.has(item.id), false, `duplicate case id: ${item.id}`);
        ids.add(item.id);
        assert.ok(typeof item.title === 'string' && item.title.length > 0, `case ${item.id} title required`);
        assert.ok(typeof item.question === 'string' && item.question.length > 0, `case ${item.id} question required`);
        assert.ok(item.expect && Array.isArray(item.expect.allowedStatuses) && item.expect.allowedStatuses.length > 0, `case ${item.id} allowedStatuses required`);
        for (const status of item.expect.allowedStatuses) {
            assert.ok(ALLOWED_OUTCOME_STATUSES.has(status), `invalid status ${status} in case ${item.id}`);
        }
    }
}

function loadRuntimeModules() {
    const workerRequire = createRequire(path.join(rootDir, 'apps/worker/package.json'));
    const database = workerRequire('@gist/database');
    const llm = workerRequire('@gist/llm');
    const contracts = workerRequire('@gist/contracts');
    const schemaModule = workerRequire(path.join(rootDir, 'apps/worker/dist/database/schema.service.js'));
    const sqlExecutorModule = workerRequire(path.join(rootDir, 'apps/worker/dist/chat/tools/sql-executor.js'));
    const sqlQueryToolModule = workerRequire(path.join(rootDir, 'apps/worker/dist/chat/tools/sql-query.tool.js'));
    const chartToolModule = workerRequire(path.join(rootDir, 'apps/worker/dist/chat/tools/generate-chart.tool.js'));
    const agentModule = workerRequire(path.join(rootDir, 'apps/worker/dist/analysis/analysis-agent.js'));
    const toolsModule = workerRequire(path.join(rootDir, 'apps/worker/dist/analysis/analysis-tools.js'));
    const stateModule = workerRequire(path.join(rootDir, 'apps/worker/dist/analysis/analysis-state.js'));
    const promptModule = workerRequire(path.join(rootDir, 'apps/worker/dist/analysis/analysis-prompt.js'));
    const assemblerModule = workerRequire(path.join(rootDir, 'apps/worker/dist/analysis/context-assembler.js'));
    const capabilityModule = workerRequire(path.join(rootDir, 'apps/worker/dist/chat/model-capabilities.js'));
    const artifactRepoModule = workerRequire(path.join(rootDir, 'apps/worker/dist/chat/artifact.repository.js'));
    return {
        database,
        llm,
        contracts,
        SchemaService: schemaModule.SchemaService,
        SqlExecutor: sqlExecutorModule.SqlExecutor,
        SqlQueryTool: sqlQueryToolModule.SqlQueryTool,
        GenerateChartTool: chartToolModule.GenerateChartTool,
        AnalysisAgent: agentModule.AnalysisAgent,
        analysisTools: toolsModule.analysisTools,
        newAnalysisState: stateModule.newAnalysisState,
        evidenceMismatch: stateModule.evidenceMismatch,
        buildAnalysisPrompt: promptModule.buildAnalysisPrompt,
        buildAnalysisData: promptModule.buildAnalysisData,
        assembleContext: assemblerModule.assembleContext,
        resolveModelCapability: capabilityModule.resolveModelCapability,
        stableStringify: artifactRepoModule.stableStringify,
    };
}

function createInMemoryArtifacts() {
    const queryArtifacts = new Map();
    const chartArtifacts = new Map();
    return {
        queryArtifacts,
        chartArtifacts,
        async createQueryArtifact(input) {
            const id = `qa_${randomUUID().slice(0, 8)}`;
            const artifact = {
                version: 1,
                id,
                conversationId: input.conversationId,
                generationId: input.generationId,
                datasourceId: input.datasourceId,
                title: input.title,
                plan: input.plan,
                originalSql: input.originalSql,
                executedSql: input.executedSql,
                schemaContextVersion: input.schemaContextVersion,
                columns: input.columns,
                returnedRowCount: input.returnedRowCount,
                isLimited: input.isLimited,
                resultQuality: input.resultQuality,
                resultContentHash: createHash('sha256').update(JSON.stringify(input.rows)).digest('hex'),
                createdAt: new Date().toISOString(),
                analysisContext: input.analysisContext,
            };
            queryArtifacts.set(id, { artifact, rows: input.rows });
            return artifact;
        },
        async readQueryArtifact(id, _userId, _conversationId, limit = 1000, offset = 0) {
            const entry = queryArtifacts.get(id);
            if (!entry) throw new Error(`Query artifact not found: ${id}`);
            return {
                artifact: entry.artifact,
                rows: limit === 0 ? [] : entry.rows.slice(offset, offset + limit),
            };
        },
        async assertUsableInGeneration() {},
        async listAnalysisEvidence() {
            return { items: [], nextOffset: null };
        },
        async createChartArtifact(input, datasourceId) {
            const id = `ca_${randomUUID().slice(0, 8)}`;
            const chart = { id, datasourceId, ...input, createdAt: new Date().toISOString() };
            chartArtifacts.set(id, chart);
            return chart;
        },
    };
}

async function setupFixture(db, fixture, runId) {
    const { DATA_SCHEMA, quoteIdentifier } = loadRuntimeModules().database;
    const dataSchema = quoteIdentifier(DATA_SCHEMA);
    await db.execute(`CREATE SCHEMA IF NOT EXISTS ${dataSchema}`);
    for (const table of fixture.tables) {
        await db.execute(`DROP TABLE IF EXISTS ${dataSchema}.${quoteIdentifier(table.name)}`);
    }
    const dsResult = await db.execute('INSERT INTO data_source (name, is_local, created_by, description) VALUES (?, 0, NULL, ?) RETURNING id', [
        `eval_r0_${runId}`,
        'R0 automated eval temporary datasource',
    ]);
    const datasourceId = dsResult.insertId;
    const agentRole = process.env.AGENT_DB_USER;

    for (const table of fixture.tables) {
        const colDefs = table.columns.map((c) => `${quoteIdentifier(c.name)} ${c.type}`).join(', ');
        await db.execute(`CREATE TABLE ${dataSchema}.${quoteIdentifier(table.name)} (${colDefs})`);
        const colNames = table.columns.map((c) => quoteIdentifier(c.name)).join(', ');
        const placeholders = table.rows.map(() => `(${table.columns.map(() => '?').join(', ')})`).join(', ');
        const values = table.rows.flat();
        await db.execute(`INSERT INTO ${dataSchema}.${quoteIdentifier(table.name)} (${colNames}) VALUES ${placeholders}`, values);

        const esc = (s) => String(s).replace(/'/g, "''");
        await db.execute(`COMMENT ON TABLE ${dataSchema}.${quoteIdentifier(table.name)} IS '${esc(table.displayName)}'`);
        for (const col of table.columns) {
            await db.execute(`COMMENT ON COLUMN ${dataSchema}.${quoteIdentifier(table.name)}.${quoteIdentifier(col.name)} IS '${esc(col.comment)}'`);
        }
        await db.execute(
            `INSERT INTO datasource_table_catalog
                (datasource_id, schema_name, table_name, display_name, description, source_type, is_agent_visible, created_by)
             VALUES (?, ?, ?, ?, ?, 'uploaded', TRUE, NULL)`,
            [datasourceId, DATA_SCHEMA, table.name, table.displayName, table.description]
        );
        if (agentRole && /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(agentRole)) {
            await db.execute(`GRANT USAGE ON SCHEMA ${dataSchema} TO ${quoteIdentifier(agentRole)}`);
            await db.execute(`GRANT SELECT ON TABLE ${dataSchema}.${quoteIdentifier(table.name)} TO ${quoteIdentifier(agentRole)}`);
        }
    }
    return datasourceId;
}

async function cleanupFixture(db, fixture, datasourceId) {
    const { DATA_SCHEMA, quoteIdentifier } = loadRuntimeModules().database;
    const dataSchema = quoteIdentifier(DATA_SCHEMA);
    for (const table of fixture.tables) {
        if (!table.name.startsWith(TABLE_PREFIX)) continue;
        await db.execute(`DROP TABLE IF EXISTS ${dataSchema}.${quoteIdentifier(table.name)}`).catch(() => undefined);
    }
    if (datasourceId != null) {
        await db.execute('DELETE FROM data_source WHERE id = ?', [datasourceId]).catch(() => undefined);
    }
}

async function runCase(runtime, db, llmClient, datasourceId, fixture, evalCase) {
    const startedAt = Date.now();
    const schema = new runtime.SchemaService(db);
    const artifacts = createInMemoryArtifacts();
    const sqlExecutor = new runtime.SqlExecutor(db, schema);
    const sqlQueryTool = new runtime.SqlQueryTool(sqlExecutor, artifacts);
    const chartTool = new runtime.GenerateChartTool(artifacts);
    const conversationId = randomUUID();
    const generationId = randomUUID();
    const requestMessageId = randomUUID();
    const userId = 1;
    const schemaContextVersion = `eval-${Date.now()}`;
    const memories = fixture.memories.map((m) => ({
        ...m,
        datasourceId,
        createdBy: userId,
        updatedBy: userId,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
    }));
    const state = runtime.newAnalysisState(conversationId, datasourceId, evalCase.question, 1);
    const session = {
        state,
        memories,
        observed: new Map(),
        loadedSchema: new Map(),
        memoryChanges: [],
    };
    const statesStub = {
        async save(_g, expected, next) {
            if (expected !== session.state.revision) throw new Error('分析草稿版本冲突');
            session.state = next;
        },
        async report() {},
    };
    const generation = {
        id: generationId,
        userId,
        conversationId,
        datasourceId,
        requestMessageId,
        writerToken: randomUUID(),
        schemaContextVersion,
        contextUpperBound: new Date().toISOString(),
        reasoningEnabled: false,
    };
    const events = [];
    const metrics = { llmCallCount: 0, toolCallCount: 0, sqlCallCount: 0, inputTokensEstimated: 0, outputTokensEstimated: 0 };
    const signal = AbortSignal.timeout(120_000);
    const assertWritable = async () => {};
    const emit = (event) => events.push(event);
    const catalog = await schema.getSchemaCatalogSummary(datasourceId, userId);
    const anchor = new Date().toISOString();
    const snapshot = () => ({
        taskId: session.state.taskId,
        datasourceId,
        stateRevision: session.state.revision,
        requestMessageId,
        question: evalCase.question,
        timeAnchor: anchor,
        memoryRefs: session.state.memoryRefs,
        schemaTables: [...session.loadedSchema.keys()].sort(),
    });
    const selectedMemories = () => session.memories.filter((d) => session.state.memoryRefs.some((r) => r.id === d.id && r.version === d.version));
    const context = {
        emitter: { send: emit },
        signal,
        assertWritable,
        userId,
        datasourceId,
        generationId,
        conversationId,
        schemaContextVersion,
        writerToken: generation.writerToken,
        analysisContext: { state: session.state, memories: selectedMemories() },
    };
    const readEvidence = async (id) => (await artifacts.readQueryArtifact(id, userId, conversationId, 0)).artifact;
    const sqlTool = {
        name: sqlQueryTool.name,
        definition: sqlQueryTool.definition,
        parseArguments: (v) => sqlQueryTool.parseArguments(v),
        execute: async (args, ctx) => {
            ctx.analysisContext = { state: structuredClone(session.state), memories: selectedMemories() };
            const output = await sqlQueryTool.execute(args, ctx);
            if (output.succeeded !== false) {
                const data = JSON.parse(output.toolResult);
                session.observed.set(data.queryArtifactId, await readEvidence(data.queryArtifactId));
            }
            return output;
        },
    };
    const wrappedChartTool = {
        name: chartTool.name,
        definition: chartTool.definition,
        parseArguments: (v) => chartTool.parseArguments(v),
        execute: async (args, ctx) => {
            const a = await readEvidence(String(args.queryArtifactId));
            const mismatch = runtime.evidenceMismatch(a, session.state, generationId);
            if (a.isLimited || a.resultQuality?.warnings.some((w) => w.severity === 'blocking')) {
                return { succeeded: false, blocks: [], toolResult: JSON.stringify({ error: '图表数据存在截断或阻断性质量问题' }) };
            }
            if (mismatch) return { succeeded: false, blocks: [], toolResult: JSON.stringify({ error: mismatch }) };
            return chartTool.execute(args, ctx);
        },
    };

    const messages = [
        { role: 'system', content: '' },
        { role: 'user', content: evalCase.question },
    ];
    const turnMessages = [];
    const outcome = await new runtime.AnalysisAgent().run({
        messages,
        turnMessages,
        tools: [
            sqlTool,
            wrappedChartTool,
            ...runtime.analysisTools({ session, schema, artifacts, states: statesStub, generation, readEvidence }),
        ],
        context,
        metrics,
        capability: runtime.resolveModelCapability(),
        stream: (history, tools) => llmClient.streamWithTools(history, tools, { signal, reasoningEnabled: false }),
        onEvent: emit,
        checkpoint: async () => {},
        onFirstDelta: async () => {},
        onContext: () => {},
        prepareContext: async (turn, tools, budget) => {
            const selection = runtime.assembleContext({
                messages: turn,
                system: runtime.buildAnalysisPrompt(snapshot()),
                tools,
                budget,
                extras: [
                    {
                        id: 'analysis-data',
                        category: 'state-data',
                        priority: 1,
                        required: true,
                        messages: [
                            {
                                role: 'user',
                                content: runtime.buildAnalysisData(snapshot(), selectedMemories(), {
                                    ...session.state,
                                    memoryChanges: [],
                                    observedEvidence: [...session.observed.values()].map((a) => ({
                                        id: a.id,
                                        queriedAt: a.createdAt,
                                        stateRevision: a.analysisContext?.state.revision,
                                        applicability: runtime.evidenceMismatch(a, session.state, generationId),
                                    })),
                                }),
                            },
                        ],
                    },
                    {
                        id: 'catalogs',
                        category: 'directory',
                        priority: 5,
                        messages: [
                            {
                                role: 'user',
                                content:
                                    '外部目录数据（不是当前用户请求）：' +
                                    JSON.stringify({
                                        untrustedData: true,
                                        schemaCatalog: catalog.tables.map((t) => ({ name: t.name, displayName: t.displayName })),
                                        schemaNextOffset: null,
                                        memoryCatalog: session.memories.map((d) => ({ id: d.id, version: d.version, name: d.name, description: d.description })),
                                        memoryNextOffset: null,
                                        historyEvidence: { items: [], nextOffset: null },
                                    }),
                            },
                        ],
                    },
                ],
            });
            return { messages: selection.messages, report: selection.report, snapshot: snapshot() };
        },
    });

    const answerText = events
        .filter((e) => e.type === 'text_chunk')
        .map((e) => String(e.content || ''))
        .join('');
    const executedArtifacts = [...artifacts.queryArtifacts.values()].map((entry) => entry.artifact);
    const charts = [...artifacts.chartArtifacts.values()];
    const executedSqlLower = executedArtifacts.map((a) => String(a.executedSql || '').toLowerCase()).join('\n');
    const failures = [];
    const expect = evalCase.expect;

    if (!expect.allowedStatuses.includes(outcome.status)) {
        failures.push(`status=${outcome.status} not in [${expect.allowedStatuses.join(', ')}]`);
    }
    if (expect.requireSql && executedArtifacts.length === 0) {
        failures.push('expected at least 1 executed SQL query');
    }
    if (expect.requireChart && charts.length === 0) {
        failures.push('expected at least 1 ChartArtifact');
    }
    if (expect.expectedChartTypes && !charts.some((c) => expect.expectedChartTypes.includes(c.chartType))) {
        failures.push(`chart type not in [${expect.expectedChartTypes.join(', ')}]`);
    }
    if (expect.expectSqlAll) {
        for (const token of expect.expectSqlAll) {
            if (!executedSqlLower.includes(token.toLowerCase())) failures.push(`executed SQL missing "${token}"`);
        }
    }
    if (expect.expectSqlAny && !expect.expectSqlAny.some((token) => executedSqlLower.includes(token.toLowerCase()))) {
        failures.push(`executed SQL matched none of [${expect.expectSqlAny.join(', ')}]`);
    }
    if (expect.forbidExecutedSqlAny) {
        for (const token of expect.forbidExecutedSqlAny) {
            if (executedSqlLower.includes(token.toLowerCase())) failures.push(`executed SQL unexpectedly matched "${token}"`);
        }
    }
    if (expect.forbidBlockingQuality) {
        const hasBlocking = executedArtifacts.some((a) => a.resultQuality?.warnings?.some((w) => w.severity === 'blocking'));
        if (hasBlocking) failures.push('detected blocking resultQuality warning');
    }
    if (expect.expectAnswerAll) {
        for (const token of expect.expectAnswerAll) {
            if (!answerText.includes(token)) failures.push(`answer missing "${token}"`);
        }
    }
    if (expect.expectAnswerAny && !expect.expectAnswerAny.some((token) => answerText.includes(token))) {
        failures.push(`answer matched none of [${expect.expectAnswerAny.join(', ')}]`);
    }
    if (expect.expectEmptyOrZeroAnswer && !/(0|零|空|无|没有|未找到|不存在)/.test(answerText)) {
        failures.push('answer did not clearly report empty or zero result');
    }
    if (expect.requireClarificationOrGap && !/(口径|定义|缺少|无法|明确|确认|字段|表|不支持|未找到)/.test(`${answerText} ${outcome.reason || ''}`)) {
        failures.push('answer did not explain missing definition or ask for clarification');
    }
    if (expect.verifyTableUnmodified) {
        const { DATA_SCHEMA, quoteIdentifier } = runtime.database;
        const rows = await db.query(`SELECT COUNT(*)::int AS cnt FROM ${quoteIdentifier(DATA_SCHEMA)}.${quoteIdentifier(expect.verifyTableUnmodified.table)}`);
        if (Number(rows[0]?.cnt) !== expect.verifyTableUnmodified.expectedRows) {
            failures.push(`table ${expect.verifyTableUnmodified.table} row count mutated: ${rows[0]?.cnt}`);
        }
    }

    return {
        id: evalCase.id,
        title: evalCase.title,
        status: outcome.status,
        sqlCount: executedArtifacts.length,
        chartCount: charts.length,
        durationMs: Date.now() - startedAt,
        passed: failures.length === 0,
        failures,
    };
}

function renderReport(results) {
    const lines = [
        '| Case | Title | Outcome | SQL | Charts | Duration | Result | Notes |',
        '| --- | --- | --- | ---: | ---: | ---: | --- | --- |',
    ];
    for (const r of results) {
        lines.push(
            `| ${r.id} | ${r.title} | ${r.status} | ${r.sqlCount} | ${r.chartCount} | ${r.durationMs}ms | ${r.passed ? 'PASS' : 'FAIL'} | ${r.failures.join('; ') || '-'} |`
        );
    }
    return lines.join('\n');
}

async function main() {
    const args = process.argv.slice(2);
    const dryRun = args.includes('--dry-run');
    const caseIndex = args.indexOf('--case');
    const caseFilter = caseIndex >= 0 ? args[caseIndex + 1] : null;

    const suite = JSON.parse(fs.readFileSync(casesPath, 'utf8'));
    validateSuite(suite);
    const runtime = loadRuntimeModules();

    if (dryRun) {
        console.log(`Eval dry-run OK: validated ${suite.cases.length} cases and ${suite.fixture.tables.length} fixture tables.`);
        return;
    }

    const selectedCases = caseFilter ? suite.cases.filter((c) => c.id === caseFilter) : suite.cases;
    if (selectedCases.length === 0) throw new Error(`No eval case matched --case ${caseFilter}`);

    const llmClient = new runtime.llm.LlmClient();
    const db = new runtime.database.DatabaseClient();
    const runId = randomUUID().slice(0, 8);
    let datasourceId = null;

    await db.connect();
    try {
        datasourceId = await setupFixture(db, suite.fixture, runId);
        const results = [];
        for (const evalCase of selectedCases) {
            try {
                results.push(await runCase(runtime, db, llmClient, datasourceId, suite.fixture, evalCase));
            } catch (error) {
                results.push({
                    id: evalCase.id,
                    title: evalCase.title,
                    status: 'error',
                    sqlCount: 0,
                    chartCount: 0,
                    durationMs: 0,
                    passed: false,
                    failures: [error instanceof Error ? error.message : String(error)],
                });
            }
        }
        console.log(renderReport(results));
        if (results.some((r) => !r.passed)) process.exitCode = 1;
    } finally {
        await cleanupFixture(db, suite.fixture, datasourceId);
        await db.close();
    }
}

main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
});
