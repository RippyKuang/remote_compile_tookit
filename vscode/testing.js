'use strict';

const vscode = require('vscode');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { existsSync } = require('node:fs');
const { configuration } = require('./debug');
const { workspace, tests, debug, TestRunProfileKind, TestMessage } = vscode;

function localFile(folder, file) {
    if (!file || typeof file !== 'string' || path.isAbsolute(file) || file.split('/').includes('..')) return;
    const uri = vscode.Uri.joinPath(folder.uri, file);
    return existsSync(uri.fsPath) ? uri : undefined;
}

async function debugTest(folder, data, token) {
    const id = randomUUID();
    const language = data.framework === 'pytest' ? 'python' : 'cpp';
    const config = configuration(language, data.file, '', { testCase: data.target, rctTestId: id });
    const output = new Promise(resolve => {
        const finish = code => {
            tracker.dispose();
            cancel?.dispose();
            end.dispose();
            resolve(code);
        };
        let exit, active;
        const tracker = debug.registerDebugAdapterTrackerFactory('*', {
            createDebugAdapterTracker(session) {
                if (session.configuration.rctTestId !== id) return;
                active = session;
                return { onDidSendMessage(msg) {
                    if (msg.event === 'exited') exit = msg.body.exitCode;
                } };
            }
        });
        const end = debug.onDidTerminateDebugSession(session => {
            if (session.configuration.rctTestId === id) finish(exit ?? 1);
        });
        const cancel = token?.onCancellationRequested(() => {
            if (active) debug.stopDebugging(active);
            finish(130);
        });
        debug.startDebugging(folder, config).then(started => { if (!started) finish(1); }, () => finish(1));
    });
    return output;
}

function registerTesting(context, runner, start) {
    const controller = tests.createTestController('rct.tests', 'Remote Compile Toolkit');
    const metadata = new WeakMap();
    const cases = new Map();
    context.subscriptions.push(controller);
    const id = folder => folder.uri.toString();

    async function execute(folder, mode, input, token, handle) {
        const job = await start(folder, [mode], mode === 'discover-tests' ? '发现远程测试' : '运行所选测试',
            { input, testCase: handle });
        if (!job) return 130;
        const cancel = token?.onCancellationRequested(() => runner.stop(job));
        try { return await job.done; }
        finally { cancel?.dispose(); }
    }

    async function discover(folder, token) {
        const found = new Map();
        const key = id(folder);
        const code = await execute(folder, 'discover-tests', undefined, token, ({ item, framework }) => {
            if (item.id && item.label) found.set(item.id, { ...item, folder, framework });
        });
        if (code || token?.isCancellationRequested) return code || 130;
        const suite = controller.createTestItem(key, folder.name + ' · 远程测试');
        suite.description = found.size + ' 个用例';
        const groups = new Map(), items = new Map();
        for (const [name, data] of found) {
            const uri = localFile(folder, data.file);
            const test = controller.createTestItem(name, data.label, uri);
            if (uri && data.line > 0) test.range = new vscode.Range(data.line - 1, 0, data.line - 1, 0);
            test.description = data.framework;
            metadata.set(test, data);
            items.set(name, test);
            if (uri) {
                if (!groups.has(data.file)) {
                    const group = controller.createTestItem('file:' + data.file, data.file, uri);
                    suite.children.add(group);
                    groups.set(data.file, group);
                }
                groups.get(data.file).children.add(test);
            } else suite.children.add(test);
        }
        controller.items.delete(key);
        controller.items.add(suite);
        cases.set(key, items);
        return 0;
    }

    async function run(request, token, debugging = false) {
        const groups = new Map();
        const excluded = new Set(request.exclude || []);
        function collect(item) {
            if (excluded.has(item)) return;
            const data = metadata.get(item);
            if (!data) { item.children.forEach(collect); return; }
            if (!groups.has(data.folder)) groups.set(data.folder, new Map());
            groups.get(data.folder).set(data.id, item);
        }
        (request.include || controller.items).forEach(collect);
        const result = controller.createTestRun(request);
        let code = 0;
        try {
            for (const [folder, selected] of groups) {
                if (token?.isCancellationRequested) return 130;
                selected.forEach(item => result.enqueued(item));
                if (debugging) {
                    for (const item of selected.values()) {
                        const data = metadata.get(item);
                        if (!data.target) {
                            result.errored(item, new TestMessage('此测试没有项目内的可调试入口。'));
                            code = 1;
                            continue;
                        }
                        if (token?.isCancellationRequested) return 130;
                        result.started(item);
                        const status = await debugTest(folder, data, token);
                        if (!status) result.passed(item);
                        else if (status === 130) result.skipped(item);
                        else result.failed(item, new TestMessage('请检查 Remote Compile Toolkit 输出。'));
                        code ||= status;
                    }
                    continue;
                }
                const finished = new Set();
                selected.forEach(item => result.started(item));
                const status = await execute(folder, 'run-tests', [...selected.keys()], token, ({ item: report }) => {
                    const item = selected.get(report.id);
                    if (!item || finished.has(item)) return;
                    finished.add(item);
                    if (report.state === 'passed') result.passed(item, report.duration);
                    else if (report.state === 'skipped') result.skipped(item);
                    else result.failed(item, new TestMessage(report.message || '测试失败'), report.duration);
                });
                for (const item of selected.values()) {
                    if (finished.has(item)) continue;
                    if (token?.isCancellationRequested || status === 130) result.skipped(item);
                    else result.errored(item, new TestMessage('未收到结果。请检查输出或刷新远程测试。'));
                }
                code ||= status || (finished.size === selected.size ? 0 : 1);
            }
        } finally { result.end(); }
        return code;
    }

    controller.refreshHandler = async token => {
        for (const folder of workspace.workspaceFolders || []) {
            if (token.isCancellationRequested) break;
            if (existsSync(path.join(folder.uri.fsPath, '.rct/config.json'))) await discover(folder, token);
        }
    };
    for (const [kind, title] of [[TestRunProfileKind.Run, '远程运行'], [TestRunProfileKind.Debug, '远程调试']]) {
        controller.createRunProfile(title, kind, async (request, token) => {
            await run(request, token, kind === TestRunProfileKind.Debug);
        }, true);
    }
    context.subscriptions.push(workspace.onDidChangeWorkspaceFolders(({ removed }) => {
        for (const folder of removed) {
            controller.items.delete(id(folder));
            cases.delete(id(folder));
        }
    }));
    return {
        discover,
        async runSelected(folder, names, debugging = false) {
            const items = names.map(name => cases.get(id(folder))?.get(name));
            if (!items.length || !items.every(Boolean)) throw new Error('未找到测试用例，请先刷新远程测试。');
            return run(new vscode.TestRunRequest(items), undefined, debugging);
        }
    };
}

module.exports = { registerTesting };
