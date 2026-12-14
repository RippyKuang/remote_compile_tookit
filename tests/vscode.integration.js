'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vscode = require('vscode');
const { commands, workspace, tasks, debug, window } = vscode;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(predicate, label) {
    for (let i = 0; i < 100; i++) {
        if (await predicate(i)) return;
        await sleep(150);
    }
    assert.fail(label);
}

async function execute(id, item) {
    assert.equal(await commands.executeCommand('rct.' + id, item), 0, id);
    console.log('OK', id);
}

async function breakpoint(root, file, line, launchName) {
    const uri = vscode.Uri.file(path.join(root, file));
    await window.showTextDocument(uri);
    const bp = new vscode.SourceBreakpoint(new vscode.Location(uri, new vscode.Position(line - 1, 0)));
    debug.addBreakpoints([bp]);
    const stops = [];
    let session;
    let exited = false, terminated = false;
    const tracker = debug.registerDebugAdapterTrackerFactory('*', {
        createDebugAdapterTracker(candidate) {
            session = candidate;
            console.log('Testing adapter', candidate.type);
            return {
                onDidSendMessage(msg) {
                    if (msg.event === 'stopped') stops.push(msg.body);
                    if (file.endsWith('.py') && msg.event === 'output' && ['stdout', 'stderr'].includes(msg.body.category)) {
                        console.log('DAP stream', msg.body.category, JSON.stringify(msg.body.output));
                    }
                    if (msg.type === 'response' && !msg.success) console.log('DAP failed', msg.command, msg.message);
                    if (msg.event === 'exited') exited = msg.body.exitCode === 0;
                    if (msg.event === 'terminated') terminated = true;
                },
                onError(error) { if (!terminated) console.error('DAP error', error.message); }
            };
        }
    });
    async function inspect(expected) {
        await waitFor(() => stops.length, file + ' 等待暂停');
        const { threadId, reason } = stops.shift();
        const { stackFrames } = await session.customRequest('stackTrace', { threadId });
        assert.equal(stackFrames[0].source.path, uri.fsPath, '远程调用栈应映射到本地');
        assert.equal(stackFrames[0].line, expected);
        const { scopes } = await session.customRequest('scopes', { frameId: stackFrames[0].id });
        const { variables } = await session.customRequest('variables', { variablesReference: scopes[0].variablesReference });
        const value = variables.find(v => v.name === 'value')?.value;
        console.log('OK', file, reason, 'line', expected, 'value', value);
        return { value, threadId, reason };
    }
    try {
        const started = launchName ? await debug.startDebugging(workspace.workspaceFolders[0], launchName)
            : await commands.executeCommand('rct.debug');
        assert.equal(started, true, '启动调试 ' + file);
        const first = await inspect(line);
        assert.equal(first.reason, 'breakpoint');
        assert.equal(first.value, '41');
        await session.customRequest('next', { threadId: first.threadId });
        const next = await inspect(line + 1);
        assert.equal(next.value, '42');
        await session.customRequest('continue', { threadId: next.threadId });
        await waitFor(() => !debug.activeDebugSession, '结束调试 ' + file);
        assert.ok(exited && terminated, '程序应正常退出并结束调试');
    } finally {
        tracker.dispose();
        debug.removeBreakpoints([bp]);
        if (session && debug.activeDebugSession) await debug.stopDebugging(session);
    }
}

exports.run = async () => {
    const ext = vscode.extensions.getExtension('rct.remote-compile-toolkit');
    await ext.activate();
    const ids = await commands.getCommands();
    for (const { command } of ext.packageJSON.contributes.commands) assert.ok(ids.includes(command), command);

    const [folder] = workspace.workspaceFolders;
    const root = folder.uri.fsPath;
    const base = path.dirname(root);
    assert.equal(workspace.getConfiguration('rct', folder.uri).get('pythonPath'), path.join(base, 'test-python'));
    await commands.executeCommand('rct.projects.focus');
    await commands.executeCommand('rct.openConfig');
    const doc = window.activeTextEditor.document;
    const config = JSON.parse(doc.getText());
    assert.equal(doc.uri.fsPath, path.join(root, '.rct/config.json'));
    const { Explorer } = require(path.join(ext.extensionPath, 'vscode/explorer.js'));
    let job;
    const sidebar = new Explorer({ watch: () => false, current: () => job }, () => {});
    const actions = async () => (await sidebar.getChildren()).map(row => row.action || row.section);
    assert.deepEqual(await actions(), ['dev', 'debug', 'watch', 'tasks']);
    assert.equal((await sidebar.getChildren()).at(-1).collapsibleState, vscode.TreeItemCollapsibleState.Collapsed);
    const settings = workspace.getConfiguration('rct', folder.uri);
    const target = vscode.ConfigurationTarget.Global;
    await settings.update('quickActions', ['test', 'push'], target);
    assert.deepEqual(await actions(), ['test', 'push', 'tasks']);
    await settings.update('quickActions', undefined, target);
    job = { title: '编译', stages: [{ name: '编译', status: 'ok', ms: 50 }], issues: [], argv: ['build'], code: 0 };
    assert.equal((await sidebar.getChildren()).at(-1).collapsibleState, vscode.TreeItemCollapsibleState.Collapsed);
    job.code = 1;
    job.stages[0].status = 'failed';
    const failure = (await sidebar.getChildren()).at(-1);
    assert.equal(failure.collapsibleState, vscode.TreeItemCollapsibleState.Expanded);
    assert.equal((await sidebar.getChildren(failure)).at(-1).action, 'retry');
    sidebar.dispose();
    console.log('OK compact sidebar / custom actions / failure disclosure');
    const position = doc.positionAt(doc.getText().indexOf('"host"') + 2);
    await waitFor(async () => {
        const hover = await commands.executeCommand('vscode.executeHoverProvider', doc.uri, position);
        return hover.some(h => h.contents.some(text => /SSH.*地址/.test(text.value || text)));
    }, '配置字段提示');
    const detected = await tasks.fetchTasks({ type: 'rct' });
    assert.ok(detected.some(t => t.definition.action === 'task' && t.definition.args[0] === '训练'));
    const custom = detected.find(t => t.name === 'preview-custom');
    assert.ok(custom, '解析 tasks.json');
    let ended = false;
    const listener = tasks.onDidEndTask(({execution}) => { if (execution.task.name === custom.name) ended = true; });
    await tasks.executeTask(custom);
    await waitFor(() => ended, '任务结束');
    listener.dispose();
    assert.deepEqual(vscode.languages.getDiagnostics(doc.uri).map(d => d.message), []);
    console.log('OK schema / tasks.json');

    const terminals = [];
    const monitor = window.onDidOpenTerminal(t => terminals.push(t.name));
    await execute('plan', { folder, action: 'dev' });
    assert.equal(fs.existsSync(path.join(base, 'ssh.log')), false);
    if (config.debug.python) await breakpoint(root, 'train.py', 3);
    if (config.debug.cpp) await breakpoint(root, 'main.cpp', 5);
    const sourceUri = vscode.Uri.joinPath(folder.uri, 'main.cpp');
    const original = fs.readFileSync(sourceUri.fsPath, 'utf8');
    fs.writeFileSync(sourceUri.fsPath, original + '\n#error RCT_FAIL\n');
    assert.notEqual(await commands.executeCommand('rct.dev'), 0);
    await waitFor(() => vscode.languages.getDiagnostics(sourceUri).some(d => d.message.includes('RCT_FAIL')), '故意编译失败');
    fs.writeFileSync(sourceUri.fsPath, original);
    await execute('retry');
    await waitFor(() => !vscode.languages.getDiagnostics(sourceUri).some(d => d.message.includes('RCT_FAIL')), '旧错误应被清除');
    await waitFor(() => vscode.languages.getDiagnostics(sourceUri)
        .some(d => d.message.includes('RCT_DIAGNOSTIC')), '本地源码诊断');
    await execute('task', { folder, action: 'task', taskName: '训练' });
    await execute('pull');
    assert.equal(fs.readFileSync(path.join(root, '.rct/out/trained'), 'utf8').trim(), 'RCT');
    await execute('lastLog');
    await commands.executeCommand('rct.watch');
    await commands.executeCommand('rct.watch');
    try {
        const src = path.join(root, 'main.cpp');
        const remote = path.join(base, 'server/work/demo/main.cpp');
        await waitFor(n => {
            if (n % 10 === 0) fs.appendFileSync(src, '\n// changed\n');
            return fs.readFileSync(remote, 'utf8').includes('changed');
        }, '监听同步');
    } finally {
        await commands.executeCommand('rct.stopWatch');
    }
    if (config.debug.cpp) {
        fs.copyFileSync(path.join(base, 'default-config.json'), doc.uri.fsPath);
        await breakpoint(root, 'main.cpp', 5, 'test-f5');
        assert.ok(fs.existsSync(path.join(base, 'server/work/demo/.rct/cmake-debug/demo')));
        assert.ok(!fs.existsSync(path.join(base, 'server/work/demo/build/CMakeCache.txt')));
        console.log('OK launch.json / CMake Debug');
    }
    assert.deepEqual(terminals, [], '普通操作和调试不应创建终端');
    monitor.dispose();
    const shell = new Promise(resolve => {
        const subscription = window.onDidOpenTerminal(t => { subscription.dispose(); resolve(t); });
    });
    await execute('shell');
    const terminal = await shell;
    assert.match(terminal.name, /Remote Compile Toolkit/);
    terminal.sendText('exit');
    await waitFor(() => !window.terminals.includes(terminal), '退出交互终端');
    console.log('OK watch / stopWatch / only shell opens a terminal');
    fs.writeFileSync(path.join(base, 'passed'), 'OK');
};
