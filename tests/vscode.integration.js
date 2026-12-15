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

async function verifyJobList(sidebar, folder, group, config) {
    const profile = { host: config.host, port: config.port, directory: config.remote_dir };
    const list = sidebar.jobsFor(folder, profile);
    const recent = Array.from({ length: 6 }, (_, index) => ({
        id: String(index).padStart(12, '0'), status: 'succeeded', name: '检查',
        number: 1, total: 1, phase: '检查', started: 100 - index, code: 0, elapsed: 4
    }));
    const running = { ...recent[0], id: 'abcdef123456', status: 'running', code: null };
    const resources = { cpu: 0, cores: 8, used: 4096, memory: 8192, gpus: [['0', 'GPU', '30', '2', '2048']] };
    let requests = 0;
    const start = async (project, argv, title, options) => {
        assert.equal(project, folder);
        assert.deepEqual(argv, ['jobs']);
        assert.equal(options.showOutput, false);
        requests++;
        return { done: Promise.resolve(0), remoteList: { jobs: recent.slice(), resources } };
    };
    const pending = list.refresh(folder, start);
    assert.equal(list.refresh(folder, start), pending);
    list.update(running);
    assert.equal(await pending, 0);
    const rows = await sidebar.getChildren(group);
    assert.deepEqual(rows.slice(0, 3).map(item => item.label), ['CPU', '内存', 'GPU 0']);
    assert.match(rows[0].description, /0%/);
    assert.match(rows[2].description, /2 \/ 2048 MiB/);
    assert.equal(rows[3].command.arguments[0].jobId, running.id);
    assert.match(rows[3].description, /运行中/);
    assert.equal(rows.length, 3 + 1 + 5 + 1);
    assert.equal(rows.at(-1).command.command, 'rct.jobs');
    assert.equal(new Set(rows.map(row => row.id)).size, rows.length);
    assert.ok(rows.every(row => row.folder === folder && !row.iconPath));
    assert.equal(requests, 1);
    list.update({ ...running, status: 'stopped', code: 130 });
    assert.match((await sidebar.getChildren(group))[3].description, /已停止/);
    assert.equal(await list.refresh(folder, async () => ({ done: 255, error: '断开连接' })), 255);
    const [retry] = await sidebar.getChildren(group);
    assert.equal(retry.command.command, 'rct.refreshJobs');
    assert.equal(await list.refresh(folder, start), 0);
    for (const changed of [{ port: 2323 }, { host: 'other.invalid' }, { directory: '~/other' }]) {
        const updated = sidebar.jobsFor(folder, { ...profile, ...changed });
        assert.notEqual(updated, list);
        list.update(running);
        assert.deepEqual(updated.jobs, []);
    }
    console.log('OK background list / refresh coalescing / status and resource rows / server isolation');
}

async function verifyNativeEdits(extension, folder, steps) {
    const { ConfigSidebar, saveConfig } = require(path.join(extension.extensionPath, 'vscode/sidebar.js'));
    const { host, number } = require(path.join(extension.extensionPath, 'vscode/quickInput.js'));
    assert.equal(host('dev@build-box'), undefined);
    assert.ok(host('user@example.com:2222'));
    assert.ok(number(1, 65535)('65536'));
    const settings = () => ({ python: workspace.getConfiguration('rct', folder.uri).get('pythonPath') });
    const context = { workspaceState: { get: () => '' } };
    const controller = new ConfigSidebar(context, settings, null, () => {}, null, error => { throw error; });
    const file = path.join(folder.uri.fsPath, '.rct/config.json');
    const before = fs.readFileSync(file, 'utf8');
    const transfer = new vscode.DataTransfer();
    controller.handleDrag([steps[2]], transfer);
    await controller.handleDrop(steps[0], transfer, { isCancellationRequested: true });
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    try {
        await controller.handleDrop(steps[0], transfer, { isCancellationRequested: false });
        const saved = fs.readFileSync(file, 'utf8');
        assert.deepEqual(JSON.parse(saved).dev, ['@run', '@push', '@build']);
        await assert.rejects(controller.handleDrop(steps[1], transfer, { isCancellationRequested: false }), /已变化/);
        await assert.rejects(saveConfig(folder, before, '{}'), /刚刚被修改/);
        assert.equal(fs.readFileSync(file, 'utf8'), saved);
        assert.ok(!fs.readdirSync(path.dirname(file)).some(name => name.startsWith('.edit-')));
    } finally {
        fs.writeFileSync(file, before);
    }
    console.log('OK native sidebar drag / cancelled drop / stale edit');
}

async function breakpoint(root, file, line, launch, activeFile) {
    const uri = vscode.Uri.file(path.join(root, file));
    await window.showTextDocument(uri);
    if (activeFile) await window.showTextDocument(vscode.Uri.file(path.join(root, activeFile)));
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
        const started = launch.debugProgram ? await commands.executeCommand('rct.startDebugProgram', launch)
            : await debug.startDebugging(workspace.workspaceFolders[0], launch);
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
    const initialTabs = window.tabGroups.all.flatMap(group => group.tabs.map(tab => tab.label));
    await commands.executeCommand('rct.openConfig');
    await sleep(500);
    assert.deepEqual(window.tabGroups.all.flatMap(group => group.tabs.map(tab => tab.label)), initialTabs);
    await commands.executeCommand('rct.closeConfig');
    const { Explorer } = require(path.join(ext.extensionPath, 'vscode/explorer.js'));
    let job, watching = false;
    const sidebar = new Explorer({ watch: () => watching, current: () => job }, () => {});
    const actions = async () => (await sidebar.getChildren()).map(row => row.action || row.section);
    assert.deepEqual(await actions(), ['dev', 'debug', 'watch', 'flows', 'history', 'config', 'jobs']);
    const configRoot = (await sidebar.getChildren()).find(item => item.section === 'config');
    const configItems = await sidebar.getChildren(configRoot);
    assert.deepEqual(configItems.map(row => row.label),
        ['服务器', '同步与产物', '测试发现…', 'C/C++ 补全…', '插件偏好…']);
    const debugGroup = (await sidebar.getChildren()).find(row => row.section === 'debug');
    assert.equal(debugGroup.contextValue, 'rctDebugGroup');
    assert.equal(debugGroup.command, undefined);
    const programs = await sidebar.getChildren(debugGroup);
    assert.ok(programs.every(row => row.contextValue === 'rctDebugProgram' && !row.iconPath &&
        row.command.command === 'rct.editSetting' && row.settings.op === 'target'));
    const workflows = (await sidebar.getChildren()).find(row => row.section === 'flows');
    assert.equal(workflows.contextValue, 'rctFlows');
    assert.equal(workflows.collapsibleState, vscode.TreeItemCollapsibleState.Expanded);
    const flowEntries = await sidebar.getChildren(workflows);
    const flow = name => flowEntries.find(row => row.settings.flow === name);
    assert.deepEqual(flowEntries.map(row => row.settings.flow),
        ['dev', 'watch', 'build', 'run', 'test', 'task:训练', 'task:仿真', 'task:离线训练']);
    assert.deepEqual(flowEntries.map(row => row.contextValue),
        ['rctArgsFlow', 'rctFlow', 'rctFlow', 'rctArgsFlow', 'rctArgsFlow', 'rctTask', 'rctTask', 'rctTask']);
    assert.ok(flowEntries.every(row => row.command === undefined && row.collapsibleState === vscode.TreeItemCollapsibleState.Collapsed));
    assert.equal(flow('task:训练').taskName, '训练');
    assert.ok((await sidebar.getChildren(flow('task:训练'))).some(row => row.settings.op === 'step'));
    watching = true;
    assert.equal((await sidebar.getChildren(workflows)).find(row => row.action === 'watch').contextValue, 'rctWatchingFlow');
    watching = false;
    const dev = flow('dev');
    const steps = await sidebar.getChildren(dev);
    assert.ok(steps.some(row => row.settings.op === 'step'));
    assert.equal(sidebar.getParent(steps[0]), dev);
    assert.ok([...steps, ...configItems, ...flowEntries].every(row => !row.iconPath));
    await verifyNativeEdits(ext, folder, steps);
    const doc = await workspace.openTextDocument(vscode.Uri.joinPath(folder.uri, '.rct/config.json'));
    const config = JSON.parse(doc.getText());
    assert.deepEqual(programs.map(row => row.label),
        [...(config.debug.python ? ['训练调试'] : []), ...(config.debug.cpp ? ['demo'] : [])]);
    assert.equal(doc.uri.fsPath, path.join(root, '.rct/config.json'));
    assert.equal(configRoot.collapsibleState, vscode.TreeItemCollapsibleState.Collapsed);
    const jobs = (await sidebar.getChildren()).at(-1);
    assert.equal(jobs.label, '后台任务与资源');
    assert.equal(jobs.contextValue, 'rctJobs');
    assert.equal(jobs.collapsibleState, vscode.TreeItemCollapsibleState.Collapsed);
    assert.equal((await sidebar.getChildren(jobs))[0].command.command, 'rct.refreshJobs');
    await verifyJobList(sidebar, folder, jobs, config);
    const settings = workspace.getConfiguration('rct', folder.uri);
    const target = vscode.ConfigurationTarget.Global;
    await settings.update('quickActions', ['test', 'push'], target);
    assert.deepEqual(await actions(), ['test', 'push', 'flows', 'history', 'config', 'jobs']);
    await settings.update('quickActions', undefined, target);
    job = { title: '编译', stages: [{ name: '编译', status: 'ok', ms: 50 }], issues: [], argv: ['build'], code: 0 };
    assert.equal((await sidebar.getChildren()).find(row => row.section === 'current').collapsibleState,
        vscode.TreeItemCollapsibleState.Collapsed);
    job.code = 1;
    job.stages[0].status = 'failed';
    const failure = (await sidebar.getChildren()).find(row => row.section === 'current');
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
    await commands.executeCommand('rct.workflows');
    await sleep(500);
    assert.deepEqual(window.tabGroups.all.flatMap(group => group.tabs.map(tab => tab.label)), initialTabs);
    await commands.executeCommand('rct.closeConfig');
    console.log('OK config and workflow commands stay in sidebar');
    await execute('plan', dev);
    assert.equal(fs.existsSync(path.join(base, 'ssh.log')), false);
    await execute('refreshJobs', jobs);
    await commands.executeCommand('rct.refresh');
    await sleep(500);
    assert.equal(fs.readFileSync(path.join(base, 'ssh.log'), 'utf8').trim().split('\n').length, 1,
        '刷新已展开的项目树不应重复查询服务器');
    assert.equal(fs.existsSync(path.join(base, 'server/work/demo')), false);
    assert.deepEqual(window.tabGroups.all.flatMap(group => group.tabs.map(tab => tab.label)), initialTabs);
    console.log('OK resources before first push / one query / no editor tab');
    if (config.debug.python) {
        await breakpoint(root, 'train.py', 3, programs.find(row => row.label === '训练调试'), 'main.cpp');
        console.log('OK Python debug row bypasses picker');
        await commands.executeCommand('rct.selectTarget', { folder, target: '训练调试' });
        await breakpoint(root, 'train.py', 3,
            { type: 'rct', name: '自动调试', language: 'auto', request: 'launch' }, 'main.cpp');
        await commands.executeCommand('rct.selectTarget', { folder, target: '' });
        console.log('OK named Python target overrides active C++ file');
        const bad = JSON.parse(JSON.stringify(config));
        bad.debug.python.interpreter = 'missing-python-for-test';
        fs.writeFileSync(doc.uri.fsPath, JSON.stringify(bad));
        await window.showTextDocument(vscode.Uri.joinPath(folder.uri, 'train.py'));
        assert.ok(!await commands.executeCommand('rct.debugPython'));
        fs.writeFileSync(path.join(root, 'evaluate.py'), 'print(0)');
        await window.showTextDocument(vscode.Uri.joinPath(folder.uri, 'evaluate.py'));
        const log = path.join(base, 'ssh.log');
        const offset = fs.readFileSync(log, 'utf8').length;
        assert.ok(!await commands.executeCommand('rct.retry'));
        const retry = fs.readFileSync(log, 'utf8').slice(offset);
        assert.match(retry, /test -f \.\/train\.py/);
        assert.doesNotMatch(retry, /test -f \.\/evaluate\.py/);
        fs.writeFileSync(doc.uri.fsPath, JSON.stringify(config));
        console.log('OK Python retry retains original source');
    }
    if (config.debug.cpp) await breakpoint(root, 'main.cpp', 5, programs.find(row => row.label === 'demo'));
    const sourceUri = vscode.Uri.joinPath(folder.uri, 'main.cpp');
    const original = fs.readFileSync(sourceUri.fsPath, 'utf8');
    const editor = await window.showTextDocument(sourceUri);
    assert.ok(await editor.edit(edit => edit.insert(editor.document.positionAt(original.length), '\n#error RCT_FAIL\n')));
    assert.ok(editor.document.isDirty);
    await execute('plan', { folder, action: 'dev' });
    assert.ok(editor.document.isDirty);
    assert.notEqual(await commands.executeCommand('rct.dev'), 0);
    assert.equal(editor.document.isDirty, false);
    await waitFor(() => vscode.languages.getDiagnostics(sourceUri).some(d => d.message.includes('RCT_FAIL')), '故意编译失败');
    await execute('lastLog');
    await execute('plan', { folder, action: 'dev' });
    assert.ok(await editor.edit(edit => edit.replace(new vscode.Range(editor.document.positionAt(0),
        editor.document.positionAt(editor.document.getText().length)), original)));
    await execute('retry');
    assert.equal(editor.document.isDirty, false);
    console.log('OK save on run / preview and history preserve retry');
    await waitFor(() => !vscode.languages.getDiagnostics(sourceUri).some(d => d.message.includes('RCT_FAIL')), '旧错误应被清除');
    await waitFor(() => vscode.languages.getDiagnostics(sourceUri)
        .some(d => d.message.includes('RCT_DIAGNOSTIC')), '本地源码诊断');
    await execute('runWorkflow', flow('test'));
    await execute('runWorkflow', flow('task:训练'));
    await execute('runWorkflow', { ...flow('task:仿真'), values: { scene: 'rain' } });
    await execute('pull');
    assert.equal(fs.readFileSync(path.join(root, '.rct/out/trained'), 'utf8').trim(), 'RCT');
    await execute('background', flow('task:离线训练'));
    const jobsFolder = path.join(base, 'server/work/demo/.rct/jobs');
    const [jobId] = fs.readdirSync(jobsFolder);
    assert.match(jobId, /^[0-9a-f]{12}$/);
    await execute('jobs', { folder, jobId, operation: 'follow' });
    const jobState = () => JSON.parse(fs.readFileSync(path.join(jobsFolder, jobId, 'status.json'), 'utf8'));
    await waitFor(() => jobState().status === 'succeeded', '后台任务完成');
    await execute('jobs', { folder, jobId, operation: 'pull' });
    assert.equal(fs.readFileSync(path.join(root, '.rct/out/saved'), 'utf8').trim(), 'done');
    await execute('lastLog');
    if (config.testing) {
        await execute('discoverTests');
        const cases = ['test_demo.py::test_ok', 'test_demo.py::test_skip'];
        await execute('test', { folder, cases });
        const failed = path.join(base, 'server/work/demo/failed-case-ran');
        assert.equal(fs.existsSync(failed), false, '未选中的用例不应执行');
        assert.notEqual(await commands.executeCommand('rct.test', { folder, cases: ['test_demo.py::test_bad'] }), 0);
        assert.equal(fs.existsSync(failed), true);
        if (config.debug.python) await execute('test', { folder, cases: [cases[0]], debug: true });
        console.log('OK pytest Test Explorer / pass, skip, fail and debug');
    }
    await commands.executeCommand('rct.runWorkflow', flow('watch'));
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
        await execute('indexConfigure');
        const db = JSON.parse(fs.readFileSync(path.join(root, '.rct/index/compile_commands.json'), 'utf8'));
        assert.equal(db[0].file, sourceUri.fsPath);
        assert.equal(workspace.getConfiguration('C_Cpp', folder.uri).get('default.compileCommands'),
            '${workspaceFolder}/.rct/index/compile_commands.json');
        await execute('index');
        console.log('OK compilation database / C++ workspace settings');
        await execute('discoverTests');
        await execute('test', { folder, cases: ['case.1+'] });
        await execute('test', { folder, cases: ['case.1+'], debug: true });
        assert.notEqual(await commands.executeCommand('rct.test', { folder, cases: ['case111'] }), 0);
        console.log('OK CTest Test Explorer / selection and debug');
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
