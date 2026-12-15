'use strict';

const vscode = require('vscode');
const path = require('node:path');
const { Runner } = require('./runner');
const { registerDebug, configuration, selectedTarget, selectTarget, pickProgram, programConfiguration } = require('./debug');
const { existsSync } = require('node:fs');
const { commandLine, isPreview, readProject, recentLogs } = require('./core');
const { Explorer, labels, quickActions } = require('./explorer');
const { builtins, promptInputs, withFlags } = require('./workflow');
const { browseJobs } = require('./jobs');
const { ConfigSidebar } = require('./sidebar');
const { registerTesting } = require('./testing');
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

async function saveBeforeRun(folder, sidebar) {
    const mode = workspace.getConfiguration('rct', folder.uri).get('saveBeforeRun', 'always');
    if (mode === 'never') return true;
    const dirty = workspace.textDocuments.filter(doc => doc.isDirty && doc.uri.scheme === 'file'
        && workspace.getWorkspaceFolder(doc.uri)?.uri.fsPath === folder.uri.fsPath);
    if (!dirty.length) return true;
    if (mode === 'prompt' && !await sidebar.request(folder, '执行前保存', {
        description: '将保存以下 ' + dirty.length + ' 个文件。\n\n' +
            dirty.map(doc => workspace.asRelativePath(doc.uri, false)).join('\n'), label: '保存并继续'
    })) return false;
    for (const doc of dirty) {
        if (doc.isDirty && (!await doc.save() || doc.isDirty)) {
            throw new Error('文件未保存，已取消执行 · ' + workspace.asRelativePath(doc.uri));
        }
    }
    return true;
}

async function chooseFolder(item, sidebar) {
    const folders = workspace.workspaceFolders || [];
    if (!folders.length) {
        await commands.executeCommand('rct.projects.focus');
        return;
    }
    if (item?.folder?.uri) return folders.find(f => key(f) === key(item.folder));
    if (folders.length === 1) return folders[0];
    const uri = window.activeTextEditor?.document.uri;
    const active = uri && workspace.getWorkspaceFolder(uri);
    if (active) return active;
    const choice = await sidebar.pick(folders[0], folders.map(folder => ({
        folder, label: folder.name, detail: folder.uri.fsPath, id: 'folder'
    })), '选择项目');
    return choice?.folder;
}

async function pickFlow(action, info, folder, sidebar) {
    const tasksOnly = action === 'task' || action === 'background';
    const names = info.tasks.map(name => ({ action: 'task', name, label: name,
        description: info.descriptions?.[name] || (tasksOnly ? '' : 'task') }));
    const choices = tasksOnly ? [] : action === 'runWithArgs' ? ['run', 'dev', 'test'] : builtins;
    const items = choices.map(id => ({
        action: id, label: labels[id][0], description: id
    }));
    const title = action === 'background' ? '提交后台任务' : action === 'plan' ? '预览工作流' : '选择工作流';
    return sidebar.pick(folder, [...items, ...names], title);
}

async function moreActions(folder, runner, info, sidebar) {
    const pinned = quickActions(folder);
    const groups = [
        ['执行', ['dev', 'build', 'run', 'test', 'debug', 'watch', 'runWithArgs', 'devPull', 'watchRun']],
        ['工作流', ['runWorkflow', 'plan', 'discoverTests']],
        ['后台任务', ['background', 'jobs']],
        ['编译记录', ['output', 'history', 'lastLog']],
        ['同步', ['push', 'pull', 'index', 'previewPush', 'previewPull']],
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
            const [title] = labels[id];
            items.push({ id, label: id === 'dev' && !info.standard ? '开发工作流' : title, description: id });
        }
    }
    return sidebar.pick(folder, items, '更多操作');
}

async function openHistory(folder, sidebar, start) {
    const logs = await recentLogs(folder.uri.fsPath);
    if (!logs.length) {
        await sidebar.pick(folder, [{ label: '还没有编译记录', detail: '下次编译完成后可在此查看记录。' }], '编译历史');
        return;
    }
    const selected = await sidebar.pick(folder, logs.map(({ header, name }, i) => ({
        label: header || name, index: i + 1
    })), '编译历史');
    if (selected) return (await start(folder, ['logs', String(selected.index)], '编译输出')).done;
}

async function enableCompletion(folder, output) {
    if (!vscode.extensions.getExtension('ms-vscode.cpptools')) return;
    const config = workspace.getConfiguration('C_Cpp', folder.uri);
    const target = '${workspaceFolder}/.rct/index/compile_commands.json';
    const current = config.get('default.compileCommands');
    const existing = (Array.isArray(current) ? current : [current]).filter(Boolean);
    if (existing.includes(target)) return;
    if (existing.length || config.get('default.configurationProvider') ||
        existsSync(Uri.joinPath(folder.uri, '.vscode', 'c_cpp_properties.json').fsPath)) {
        output.appendLine('保留已有 C/C++ 设置。需要时可将 compileCommands 指向 ' + target);
        return;
    }
    await config.update('default.compileCommands', target, vscode.ConfigurationTarget.WorkspaceFolder);
    output.appendLine('已在当前工作区启用 C/C++ 编译数据库。');
}

// VS Code 任务系统供 tasks.json 和快捷键使用，面板命令直接使用后台进程。
function registerTasks(start, runner, sidebar, reportError) {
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
                        const values = resolved.args || [];
                        if (action === 'init' && !['--host', '--remote-dir'].every(f => values.some(v => v === f || v.startsWith(f + '=')))) {
                            await sidebar.edit(folder, { op: 'init', ccache: values.includes('--ccache') });
                            return end.fire(130);
                        }
                        let argv = [action, ...values];
                        if (!isPreview({ args: argv }) && ['build', 'run', 'test', 'dev', 'watch', 'task'].includes(action)
                            && !(action === 'task' && (!values.length || values[0] === '--list'))) {
                            argv = await promptInputs(folder, settings(folder).python, argv, sidebar);
                            if (!argv) return end.fire(130);
                        }
                        job = await start(folder, argv, name);
                        if (!job) return end.fire(130);
                        end.fire(await job.done);
                    } catch (error) {
                        reportError(error);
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
    function reportError(error) {
        output.appendLine('× ' + error.message);
        output.show(true);
    }
    async function promptSSH({ prompt, type, root }, socket) {
        const folder = workspace.workspaceFolders?.find(item => item.uri.fsPath === root);
        if (!folder) return;
        if (type === 'none') { output.appendLine(prompt); return ''; }
        if (type === 'confirm' || /\(yes\/no/.test(prompt)) {
            output.appendLine(prompt);
            const yes = await sidebar.request(folder, 'SSH 主机确认', {
                description: prompt, label: '确认并继续'
            }, socket);
            return yes ? 'yes' : undefined;
        }
        const answer = await sidebar.request(folder, 'SSH 认证', {
            description: prompt, label: '提交',
            fields: [{ key: 'secret', label: 'SSH 口令或验证码', secret: true }]
        }, socket);
        return answer?.secret;
    }
    const diagnostics = vscode.languages.createDiagnosticCollection('rct');
    const published = new Map();
    const revisions = new Map();
    const runner = new Runner(context.asAbsolutePath('vscode'), promptSSH, text => output.append(text), changed);
    const explorer = new Explorer(runner, host => { view.description = host; }, folder => selectedTarget(context, folder));
    const status = window.createStatusBarItem('rct.status', vscode.StatusBarAlignment.Left, 25);
    status.name = 'Remote Compile Toolkit 远程编译';
    status.command = 'rct.projects.focus';
    const sidebar = new ConfigSidebar(context, settings, output, refresh, explorer, reportError);
    const view = window.createTreeView('rct.projects', { treeDataProvider: explorer, dragAndDropController: sidebar });
    sidebar.view = view;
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
        const stage = !job?.active && job?.stages.find(s => s.status === 'failed') || job?.stages[job.index];
        const failed = !job?.stopped && (stage?.status === 'failed' || job?.code);
        status.text = job?.queued ? '$(clock) 排队中'
            : job?.active && !job.waiting ? '$(sync~spin) ' + (stage?.name || job.title)
            : failed ? '$(error) ' + (stage?.name || job.title) + '失败'
            : runner.watch(root) ? '$(eye) 监听中' : '$(remote) Remote Compile Toolkit';
        status.tooltip = job?.error || '打开 Remote Compile Toolkit 面板';
        if (job || folders.some(configured)) status.show();
        else status.hide();
    }

    function changed(job, event) {
        // 运行开始时绑定项目，切换服务器后旧连接的回报不会混入新列表。
        if (event === 'start' && ['task', 'jobs'].includes(job.argv[0])) job.jobList = explorer.jobLists.get(job.root);
        if (event === 'submitted') job.jobList?.update(job.submitted);
        if (event === 'remoteJob') job.jobList?.update(job.remoteJob);
        if (event === 'phase' && job.stages[job.index].category === 'build') {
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

    const saveProject = folder => saveBeforeRun(folder, sidebar);
    const testing = registerTesting(context, runner, start);

    async function start(folder, argv, title, io) {
        if (!workspace.isTrusted) throw new Error('请先确认工作区可信。');
        const root = folder.uri.fsPath;
        const python = settings(folder).python;
        if (argv[0] === 'shell') {
            const terminal = window.createTerminal({ name: 'Remote Compile Toolkit · ' + folder.name, cwd: root, shellPath: python,
                shellArgs: ['-I', context.asAbsolutePath('rct'), ...argv] });
            terminal.show();
            return { done: Promise.resolve(0) };
        }
        if (['dev', 'build', 'push', 'watch', 'run', 'test', 'task', 'index', 'discover-tests', 'run-tests'].includes(argv[0])
            && !isPreview({ args: argv }) && !await saveProject(folder)) return;
        if (io?.showOutput !== false) output.show(true);
        if (argv[0] === 'debug' && settings(folder).stats) argv = [...argv, '--stats'];
        return runner.start(root, python, argv, title, revisions.get(root), io);
    }

    async function launch(id, item) {
        if (!workspace.isTrusted) throw new Error('请先检查工作区内容并确认信任。');
        if (id === 'refresh') return refresh();
        if (id === 'output') return output.show(true);
        if (id === 'closeConfig') return sidebar.close();
        const folder = await chooseFolder(item, sidebar);
        if (!folder) return;
        const root = folder.uri.fsPath;
        const current = runner.current(root);
        if (id === 'more') {
            const choice = await moreActions(folder, runner, await readProject(root), sidebar);
            if (choice) return launch(choice.id, { folder });
            return;
        }
        if (id === 'history') return openHistory(folder, sidebar, start);
        if (id === 'stopWatch' || id === 'stop') {
            const job = id === 'stopWatch' ? runner.watch(root) : current;
            if (job?.active) runner.stop(job);
            return;
        }
        if (id === 'input') {
            if (!current?.active || !current.process?.stdin?.writable) return;
            const answer = await sidebar.request(folder, '发送输入', {
                fields: [{ key: 'line', label: current.title }], label: '发送'
            });
            if (answer && current.process.stdin.writable) current.process.stdin.write(answer.line + '\n');
            return;
        }
        if (id === 'retry') {
            const last = runner.lastRunnable.get(root);
            if (!last || last.active) return;
            if (last.argv[0] === 'debug') {
                const [, language, source, target, raw] = last.argv;
                const overrides = JSON.parse(raw);
                if (last.prepared) {
                    overrides.args = last.prepared.args;
                    if (language === 'python') overrides.program = last.prepared.program;
                }
                return vscode.debug.startDebugging(folder, configuration(language, source, target, overrides));
            }
            return (await start(folder, last.argv, last.title))?.done;
        }
        if ([...builtins, 'devPull', 'push', 'watchRun', 'task', 'runWorkflow', 'runWithArgs', 'background', 'debug'].includes(id)
            && workspace.textDocuments.some(doc => doc.isDirty && doc.uri.fsPath === configUri(folder).fsPath)
            && !await saveProject(folder)) return;
        if (id === 'editSetting') return sidebar.edit(folder, item.settings);
        const info = await readProject(root);
        if (info.error && !['logs', 'lastLog'].includes(id)) return sidebar.edit(folder, { op: 'raw' });
        if (id === 'newTask') return sidebar.edit(folder, { op: 'newTask' });
        if (info.missing || id === 'init' || id === 'initCcache' || id === 'openConfig') {
            return info.missing ? sidebar.edit(folder, { op: 'init', ccache: id === 'initCcache' }) : sidebar.focus(folder, 'config');
        }
        if (id === 'workflows') return sidebar.focus(folder, 'flows', item?.taskName ? 'task:' + item.taskName : undefined);
        if (id === 'addDebugProgram') return sidebar.edit(folder, { op: 'createTarget' });
        if (id === 'debugDefaults') return sidebar.edit(folder, { op: 'debugDefaults' });
        if (id === 'startDebugProgram' && item?.debugProgram) {
            return vscode.debug.startDebugging(folder, programConfiguration(item.debugProgram));
        }
        if (id === 'selectTarget') {
            if (item?.target === undefined) return sidebar.edit(folder, { op: 'selectTarget' });
            await selectTarget(context, folder, item.target);
            return refresh();
        }
        if (id === 'refreshJobs') {
            return explorer.jobsFor(folder, info).refresh(folder, start, () => sidebar.focus(folder, 'jobs'));
        }
        if (id === 'jobs') return browseJobs(folder, start, runner, sidebar, item, explorer.jobsFor(folder, info));
        if (id === 'discoverTests') {
            const result = await testing.discover(folder);
            if (result === 0) {
                const available = await commands.getCommands(true);
                const show = ['testing.openTesting', 'workbench.view.extension.test'].find(id => available.includes(id));
                if (show) await commands.executeCommand(show);
            }
            return result;
        }
        if (id === 'test' && Array.isArray(item?.cases)) return testing.runSelected(folder, item.cases, item.debug === true);
        if (['debug', 'debugCpp', 'debugPython'].includes(id)) {
            const config = id === 'debug' && item?.target === undefined
                ? await pickProgram(folder, selectedTarget(context, folder))
                : configuration(id === 'debug' ? 'auto' : id === 'debugPython' ? 'python' : 'cpp', undefined, item?.target);
            if (config) return vscode.debug.startDebugging(folder, config);
            return;
        }
        const options = {};
        const detached = id === 'background';
        if (detached) id = 'task';
        if (['task', 'plan', 'runWithArgs', 'runWorkflow'].includes(id)) {
            if (id === 'task' && !info.tasks.length && !item?.taskName) {
                return sidebar.edit(folder, { op: 'newTask' });
            }
            const selected = item?.action ? { action: item.action, name: item.taskName }
                : await pickFlow(detached ? 'background' : id, info, folder, sidebar);
            if (!selected) return;
            if (id === 'runWorkflow' && ![...builtins, 'task'].includes(selected.action)) throw new Error('未知工作流。');
            if (selected.action === 'task' && !info.tasks.includes(selected.name)) throw new Error('任务已变化，请刷新项目。');
            if (id === 'runWithArgs') {
                options.args = await sidebar.request(folder, '带参数运行', {
                    fields: [{ key: 'args', label: '程序参数', description: '用引号保留空格，无需输入分隔符 --。',
                        placeholder: '程序参数' }], parseArgs: true, label: '继续'
                });
                if (!options.args) return;
            }
            options.plan = id === 'plan';
            options.name = selected.name;
            id = selected.action;
        }
        const prefs = settings(folder);
        let argv = commandLine(id, { ...prefs, ...options, values: item?.values });
        if (!options.plan && ['task', 'dev', 'build', 'run', 'test', 'watch'].includes(argv[0])) {
            argv = await promptInputs(folder, prefs.python, argv, sidebar);
            if (!argv) return;
        }
        if (detached) argv = withFlags(argv, '--detach');
        if (argv[0] === 'watch' && !options.plan && runner.watch(root)) return;
        const label = id === 'dev' && !info.standard ? '开发工作流' : labels[id]?.[0];
        const title = (options.plan ? '预览 · ' : '') + (options.name || label || id);
        const job = await start(folder, argv, title);
        if (!job || job.watch) return;
        const code = await job.done;
        if (job.indexed && argv[0] === 'index') await enableCompletion(folder, output);
        if (job.missingIndex && id === 'index') {
            const configure = await sidebar.request(folder, '未找到编译数据库', { description: '上传当前源码并使用 CMake 生成编译数据库。', label: '上传并生成' });
            return configure ? launch('indexConfigure', { folder }) : code;
        }
        return code;
    }

    registerDebug(context, runner, start, output, saveProject);
    context.subscriptions.push(runner, output, diagnostics, status, explorer, view, registerTasks(start, runner, sidebar, reportError),
        view.onDidExpandElement(({ element }) => {
            if (element.section === 'jobs') {
                explorer.jobLists.get(element.folder.uri.fsPath)?.refresh(element.folder, start).catch(reportError);
            }
        }),
        commands.registerCommand('rct.editSetting', item => launch('editSetting', item).catch(reportError)),
        { dispose() { clearTimeout(timer); } });
    for (const { command } of manifest.contributes.commands) {
        const id = command.slice('rct.'.length);
        context.subscriptions.push(commands.registerCommand(command, item =>
            launch(id, item).catch(reportError)));
    }
    const watcher = workspace.createFileSystemWatcher('**/.rct/{config.json,logs/*.log}');
    context.subscriptions.push(watcher, watcher.onDidCreate(refresh), watcher.onDidChange(refresh),
        watcher.onDidDelete(refresh), workspace.onDidChangeWorkspaceFolders(refresh),
        workspace.onDidSaveTextDocument(doc => {
            const root = workspace.getWorkspaceFolder(doc.uri)?.uri.fsPath;
            if (root) revisions.set(root, (revisions.get(root) || 0) + 1);
        }),
        workspace.onDidChangeConfiguration(change => { if (change.affectsConfiguration('rct.quickActions')) refresh(); }),
        window.onDidChangeActiveTextEditor(refresh));
    refresh();
}

module.exports = { activate };
