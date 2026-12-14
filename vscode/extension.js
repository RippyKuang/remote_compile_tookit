'use strict';

const vscode = require('vscode');
const path = require('node:path');
const { Runner } = require('./runner');
const { registerDebug, configuration } = require('./debug');
const { existsSync } = require('node:fs');
const { commandLine, isPreview, readProject, recentLogs, splitArgs } = require('./core');
const { Explorer, labels, quickActions } = require('./explorer');
const manifest = require('../package.json');

const { workspace, window, tasks, commands, Uri } = vscode;
const allowed = new Set(manifest.contributes.taskDefinitions[0].properties.action.enum);
const configUri = folder => Uri.joinPath(folder.uri, '.rct', 'config.json');
const key = folder => folder.uri.toString();

function settings(folder) {
    const config = workspace.getConfiguration('rct', folder.uri);
    return {
        python: config.get('pythonPath', 'python3'),
        stats: config.get('showStats', true),
        watchOptions: config.get('watchOptions', [])
    };
}

async function chooseFolder(item) {
    const folders = workspace.workspaceFolders || [];
    if (!folders.length) {
        if (await window.showInformationMessage('请先打开本地项目根目录。', '打开文件夹')) {
            await commands.executeCommand('vscode.openFolder');
        }
        return;
    }
    if (item?.folder?.uri) return folders.find(f => key(f) === key(item.folder));
    if (folders.length === 1) return folders[0];
    const uri = window.activeTextEditor?.document.uri;
    const active = uri && workspace.getWorkspaceFolder(uri);
    return active || window.showWorkspaceFolderPick({ placeHolder: '选择 Remote Compile Toolkit 项目' });
}

async function pickFlow(action, info) {
    const names = info.tasks.map(name => ({ action: 'task', name, label: '$(play-circle) ' + name, description: 'task' }));
    const choices = action === 'task' ? [] : action === 'plan'
        ? ['dev', 'build', 'run', 'test', 'watch'] : ['run', 'dev', 'test'];
    const items = choices.map(id => ({
        action: id, label: '$(' + labels[id][1] + ') ' + labels[id][0], description: id
    }));
    return window.showQuickPick([...items, ...names], {
        placeHolder: action === 'plan' ? '预览展开后的工作流，不连接服务器' : '选择要运行的工作流'
    });
}

async function askArgs() {
    const input = await window.showInputBox({
        title: '传给远程程序的参数',
        prompt: '无需输入分隔符 -- 。用引号保留空格。',
        placeHolder: '--epochs 10 --name "试验 A"',
        validateInput: text => {
            try { splitArgs(text); } catch (error) { return error.message; }
        }
    });
    if (input !== undefined) return splitArgs(input);
}

async function moreActions(folder, runner, info) {
    const pinned = quickActions(folder);
    const groups = [
        ['执行', ['dev', 'build', 'run', 'test', 'debug', 'watch', 'runWithArgs', 'plan', 'devPull', 'watchRun']],
        ['编译记录', ['output', 'history', 'lastLog']],
        ['同步', ['push', 'pull', 'previewPush', 'previewPull']],
        ['指定调试语言', ['debugCpp', 'debugPython']],
        ['连接与环境', ['shell', 'doctor', 'connect', 'disconnect', 'refresh']]
    ];
    const job = runner.current(folder.uri.fsPath);
    if (job?.active && !job.waiting) groups.unshift(['当前任务', ['stop', 'input']]);
    const items = [];
    for (const [label, ids] of groups) {
        const choices = ids.filter(id => !pinned.includes(id) && !(id === 'watch' && runner.watch(folder.uri.fsPath)));
        if (!choices.length) continue;
        items.push({ label, kind: vscode.QuickPickItemKind.Separator });
        for (const id of choices) {
            const [title, icon] = labels[id];
            items.push({ id, label: '$(' + icon + ') ' + (id === 'dev' && !info.standard ? '开发工作流' : title), description: id });
        }
    }
    return window.showQuickPick(items, { placeHolder: '搜索操作 · ' + info.host, matchOnDescription: true });
}

async function openHistory(folder) {
    const logs = await recentLogs(folder.uri.fsPath);
    if (!logs.length) {
        window.showInformationMessage('此项目还没有编译日志。');
        return;
    }
    const selected = await window.showQuickPick(logs.map(({ header, name }) => ({
        label: (header.includes('成功') ? '$(pass) ' : '$(warning) ') + (header || name), name
    })), { placeHolder: '选择编译记录 · 最新在前' });
    if (selected) await window.showTextDocument(Uri.joinPath(folder.uri, '.rct', 'logs', selected.name));
}

async function promptSSH({ prompt, type }, socket) {
    if (type === 'confirm' || /\(yes\/no/.test(prompt)) {
        const yes = await window.showWarningMessage(prompt, { modal: true }, '确认');
        return yes ? 'yes' : undefined;
    }
    if (type === 'none') {
        window.showInformationMessage(prompt);
        return '';
    }
    const cancel = new vscode.CancellationTokenSource();
    socket.on('close', () => cancel.cancel());
    try {
        return await window.showInputBox({ title: 'Remote Compile Toolkit · SSH 认证', prompt, password: true, ignoreFocusOut: true }, cancel.token);
    } finally { cancel.dispose(); }
}

async function initArgs(folder, args) {
    args = [...args];
    for (const [flag, title, value] of [['--host', 'SSH 地址或别名', ''],
        ['--remote-dir', '远程项目目录', '~/rct/' + path.basename(folder.uri.fsPath)]]) {
        if (args.some(a => a === flag || a.startsWith(flag + '='))) continue;
        const text = await window.showInputBox({
            title: 'Remote Compile Toolkit · ' + title, value, ignoreFocusOut: true,
            placeHolder: value || 'dev@build.example.com',
            validateInput: v => !v.trim() ? '请填写' + title : undefined
        });
        if (text === undefined) return;
        args.push(flag, text.trim());
    }
    return args;
}

// VS Code 任务系统供 tasks.json 和快捷键使用，面板命令直接使用后台进程。
function registerTasks(start, runner) {
    function make(folder, definition) {
        const { action, args = [] } = definition;
        if (!allowed.has(action) || !Array.isArray(args) || !args.every(a => typeof a === 'string')) {
            throw new Error('无效的 Remote Compile Toolkit 任务。请检查 action 和 args。');
        }
        const name = action === 'task' ? 'task ' + (args[0] || '') : action;
        const execution = new vscode.CustomExecution(async resolved => {
            const write = new vscode.EventEmitter();
            const end = new vscode.EventEmitter();
            let job;
            return {
                onDidWrite: write.event, onDidClose: end.event,
                async open() {
                    try {
                        let values = resolved.args || [];
                        if (action === 'init') values = await initArgs(folder, values);
                        if (!values) return end.fire(130);
                        job = start(folder, [action, ...values], name);
                        end.fire(await job.done);
                    } catch (error) {
                        window.showErrorMessage('Remote Compile Toolkit · ' + error.message);
                        end.fire(1);
                    }
                },
                close() { runner.stop(job); write.dispose(); end.dispose(); }
            };
        });
        const task = new vscode.Task(definition, folder, name, 'Remote Compile Toolkit', execution, []);
        task.isBackground = action === 'watch' && !isPreview(definition);
        task.presentationOptions = { reveal: vscode.TaskRevealKind.Never, focus: false, close: true,
            echo: false, showReuseMessage: false };
        if (!isPreview(definition) && action === 'build') task.group = vscode.TaskGroup.Build;
        if (!isPreview(definition) && action === 'test') task.group = vscode.TaskGroup.Test;
        return task;
    }
    return tasks.registerTaskProvider('rct', {
        async provideTasks() {
            if (!workspace.isTrusted) return [];
            const available = [];
            for (const folder of workspace.workspaceFolders || []) {
                const info = await readProject(folder.uri.fsPath);
                if (info.missing || info.error) continue;
                const add = (id, name) => {
                    const [action, ...args] = commandLine(id, { ...settings(folder), name });
                    available.push(make(folder, { type: 'rct', action, args }));
                };
                for (const id of ['build', 'dev', 'run', 'test', 'watch']) add(id);
                for (const name of info.tasks) add('task', name);
            }
            return available;
        },
        resolveTask(task) {
            if (workspace.isTrusted && task.scope?.uri) return make(task.scope, task.definition);
        }
    });
}

function activate(context) {
    const output = window.createOutputChannel('Remote Compile Toolkit');
    const diagnostics = vscode.languages.createDiagnosticCollection('rct');
    const published = new Map();
    const runner = new Runner(context.asAbsolutePath('vscode'), promptSSH, text => output.append(text), changed);
    const explorer = new Explorer(runner, host => { view.description = host; });
    const status = window.createStatusBarItem('rct.status', vscode.StatusBarAlignment.Left, 25);
    status.name = 'Remote Compile Toolkit 远程编译';
    status.command = 'rct.projects.focus';
    const view = window.createTreeView('rct.projects', { treeDataProvider: explorer });
    let timer;

    function refresh() {
        explorer.refresh();
        const folders = workspace.workspaceFolders || [];
        const uri = window.activeTextEditor?.document.uri;
        const active = uri && workspace.getWorkspaceFolder(uri);
        const configured = folder => existsSync(configUri(folder).fsPath);
        commands.executeCommand('setContext', 'rct.projectActive', !!active && configured(active));
        const root = (active || folders[0])?.uri.fsPath;
        const job = runner.current(root);
        const stage = job?.stages[job.index];
        const failed = !job?.stopped && (stage?.status === 'failed' || job?.code);
        status.text = job?.active && !job.waiting ? '$(sync~spin) ' + (stage?.name || job.title)
            : failed ? '$(error) ' + (stage?.name || job.title) + '失败'
            : runner.watch(root) ? '$(eye) 监听中' : '$(remote) Remote Compile Toolkit';
        status.tooltip = job?.error || '打开 Remote Compile Toolkit 面板';
        if (job || folders.some(configured)) status.show();
        else status.hide();
    }

    function changed(job, event) {
        if (event === 'phase' && job.stages[job.index].name === '编译') {
            for (const uri of published.get(job.root)?.keys() || []) diagnostics.delete(Uri.file(uri));
            published.set(job.root, new Map());
        }
        if (event === 'output') {
            const issue = job.issues.at(-1);
            const records = published.get(job.root);
            if (records) {
                const list = records.get(issue.file) || [];
                const pos = new vscode.Position(issue.line - 1, issue.column - 1);
                const diagnostic = new vscode.Diagnostic(new vscode.Range(pos, pos.translate(0, 1)), issue.message,
                    issue.error ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning);
                diagnostic.source = 'Remote Compile Toolkit';
                list.push(diagnostic);
                records.set(issue.file, list);
                diagnostics.set(Uri.file(issue.file), list);
            }
        }
        if (!timer) timer = setTimeout(() => { timer = undefined; refresh(); }, 60);
    }

    function edit(folder) {
        return window.showTextDocument(configUri(folder), { preview: false });
    }

    function start(folder, argv, title) {
        if (!workspace.isTrusted) throw new Error('请先确认工作区可信。');
        const root = folder.uri.fsPath;
        const python = settings(folder).python;
        if (argv[0] === 'shell') {
            const terminal = window.createTerminal({ name: 'Remote Compile Toolkit · ' + folder.name, cwd: root, shellPath: python,
                shellArgs: ['-I', context.asAbsolutePath('rct'), ...argv] });
            terminal.show();
            return { done: Promise.resolve(0) };
        }
        output.show(true);
        if (argv[0] === 'debug' && settings(folder).stats) argv = [...argv, '--stats'];
        return runner.start(root, python, argv, title);
    }

    async function launch(id, item) {
        if (!workspace.isTrusted) throw new Error('请先检查工作区内容并确认信任。');
        if (id === 'refresh') return refresh();
        if (id === 'output') return output.show(true);
        const folder = await chooseFolder(item);
        if (!folder) return;
        const root = folder.uri.fsPath;
        const current = runner.current(root);
        if (id === 'more') {
            const choice = await moreActions(folder, runner, await readProject(root));
            if (choice) return launch(choice.id, { folder });
            return;
        }
        if (id === 'history') return openHistory(folder);
        if (id === 'stopWatch' || id === 'stop') {
            const job = id === 'stopWatch' ? runner.watch(root) : current;
            if (job?.active) runner.stop(job);
            return;
        }
        if (id === 'input') {
            if (!current?.active || !current.process?.stdin?.writable) return;
            const line = await window.showInputBox({ title: current.title + ' · 发送一行标准输入' });
            if (line !== undefined) current.process.stdin.write(line + '\n');
            return;
        }
        if (id === 'retry') {
            const last = runner.last.get(root);
            if (!last || last.active) return;
            if (last.argv[0] === 'debug') return vscode.debug.startDebugging(folder, configuration(last.argv[1]));
            return start(folder, last.argv, last.title).done;
        }
        const info = await readProject(root);
        const init = id === 'init' || id === 'initCcache';
        if (init && !info.missing) return edit(folder);
        if (!init && info.missing) {
            const choice = await window.showInformationMessage('此目录还没有 .rct/config.json。', '初始化', '使用 ccache 初始化');
            if (!choice) return;
            id = choice === '初始化' ? 'init' : 'initCcache';
        } else if (id === 'openConfig') {
            return edit(folder);
        } else if (info.error && !['logs', 'lastLog'].includes(id)) {
            await edit(folder);
            throw new Error('配置文件无法读取。' + info.error);
        }
        if (['debug', 'debugCpp', 'debugPython'].includes(id)) {
            return vscode.debug.startDebugging(folder, configuration(
                id === 'debug' ? 'auto' : id === 'debugPython' ? 'python' : 'cpp'));
        }
        const options = {};
        if (['task', 'plan', 'runWithArgs'].includes(id)) {
            if (id === 'task' && !info.tasks.length) {
                if (await window.showInformationMessage('请先在 task 字段中添加命名任务。', '编辑配置')) await edit(folder);
                return;
            }
            const selected = item?.action ? { action: item.action, name: item.taskName } : await pickFlow(id, info);
            if (!selected) return;
            if (selected.action === 'task' && !info.tasks.includes(selected.name)) throw new Error('任务已变化，请刷新项目。');
            if (id === 'runWithArgs') {
                options.args = await askArgs();
                if (!options.args) return;
            }
            options.plan = id === 'plan';
            options.name = selected.name;
            id = selected.action;
        }
        let argv = commandLine(id, { ...settings(folder), ...options });
        if (argv[0] === 'init') {
            const args = await initArgs(folder, argv.slice(1));
            if (!args) return;
            argv = ['init', ...args];
        }
        if (argv[0] === 'watch' && !options.plan && runner.watch(root)) return;
        const label = id === 'dev' && !info.standard ? '开发工作流' : labels[id]?.[0];
        const title = (options.plan ? '预览 · ' : '') + (options.name || label || id);
        const job = start(folder, argv, title);
        if (job.watch) return;
        const code = await job.done;
        if (code === 0 && argv[0] === 'init') await edit(folder);
        if (code && !job.stopped) {
            const issue = job.issues?.find(i => i.error);
            window.showErrorMessage(title + ' · ' + (issue?.message || job.error || '执行失败'), '查看输出')
                .then(choice => { if (choice) output.show(true); });
        }
        return code;
    }

    registerDebug(context, runner, start, output);
    context.subscriptions.push(runner, output, diagnostics, status, explorer, view, registerTasks(start, runner),
        { dispose() { clearTimeout(timer); } });
    for (const { command } of manifest.contributes.commands) {
        const id = command.slice('rct.'.length);
        context.subscriptions.push(commands.registerCommand(command, item =>
            launch(id, item).catch(error => { window.showErrorMessage('Remote Compile Toolkit · ' + error.message); })));
    }
    const watcher = workspace.createFileSystemWatcher('**/.rct/{config.json,logs/*.log}');
    context.subscriptions.push(watcher, watcher.onDidCreate(refresh), watcher.onDidChange(refresh),
        watcher.onDidDelete(refresh), workspace.onDidChangeWorkspaceFolders(refresh),
        workspace.onDidChangeConfiguration(change => { if (change.affectsConfiguration('rct.quickActions')) refresh(); }),
        window.onDidChangeActiveTextEditor(refresh));
    refresh();
}

module.exports = { activate };
