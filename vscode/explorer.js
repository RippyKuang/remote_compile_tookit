'use strict';

const vscode = require('vscode');
const { readProject } = require('./core');
const { TreeItem, TreeItemCollapsibleState: State, ThemeIcon, Uri } = vscode;

const labels = {
    debug: ['调试', 'debug-alt'], debugCpp: ['调试 C/C++', 'debug-alt'], debugPython: ['调试 Python', 'debug-alt'],
    history: ['编译历史', 'history'], refresh: ['刷新项目', 'refresh'],
    output: ['查看输出', 'output'], retry: ['重新执行', 'refresh'], stop: ['停止任务', 'debug-stop'],
    input: ['发送输入', 'keyboard'], lastLog: ['最近一次编译', 'history'],
    init: ['初始化项目', 'new-folder'], initCcache: ['初始化项目 · ccache', 'tools'],
    openConfig: ['编辑项目配置', 'gear'], doctor: ['检查环境', 'pulse'],
    connect: ['连接服务器', 'plug'], disconnect: ['断开复用连接', 'debug-disconnect'],
    push: ['上传源码', 'cloud-upload'], previewPush: ['预览上传清单', 'list-unordered'],
    pull: ['下载产物', 'cloud-download'], previewPull: ['预览下载清单', 'list-unordered'],
    dev: ['编译并运行', 'play'], devPull: ['开发并下载产物', 'package'],
    build: ['远程编译', 'tools'], run: ['运行程序', 'play'], test: ['运行测试', 'beaker'],
    watch: ['监听保存', 'eye'], stopWatch: ['停止监听', 'debug-stop'],
    watchRun: ['立即监听并运行', 'run-all'], task: ['自定义任务', 'play-circle'],
    shell: ['远程终端', 'terminal'], logs: ['列出编译历史', 'history'],
    plan: ['预览工作流', 'list-tree'], runWithArgs: ['带参数运行…', 'list-ordered']
};

function quickActions(folder) {
    const defaults = ['dev', 'debug', 'watch'];
    const selected = vscode.workspace.getConfiguration('rct', folder.uri).get('quickActions');
    const available = require('../package.json').contributes.configuration.properties['rct.quickActions'].items.enum;
    const actions = Array.isArray(selected) ? [...new Set(selected)].filter(id => available.includes(id)) : [];
    return actions.length ? actions.slice(0, 5) : defaults;
}

function actionItem(folder, action, name) {
    const [title, icon] = labels[action];
    const item = new TreeItem(name || title);
    item.iconPath = new ThemeIcon(icon);
    item.folder = folder;
    item.action = action;
    item.taskName = name;
    if (['task', 'run', 'test', 'dev', 'devPull'].includes(action)) item.contextValue = 'rctRunnable';
    else if (['build', 'watch', 'watchRun'].includes(action)) item.contextValue = 'rctWorkflow';
    item.command = { command: 'rct.' + action, title, arguments: [{ folder, action, taskName: name }] };
    return item;
}

function group(folder, label, icon, section, expanded = false) {
    const item = new TreeItem(label, expanded ? State.Expanded : State.Collapsed);
    item.id = folder.uri.toString() + ':' + section;
    item.iconPath = new ThemeIcon(icon);
    item.folder = folder;
    item.section = section;
    return item;
}

class Explorer {
    constructor(runner, describe) {
        this.runner = runner;
        this.describe = describe;
        this.isWatching = folder => runner.watch(folder.uri.fsPath);
        this.change = new vscode.EventEmitter();
        this.onDidChangeTreeData = this.change.event;
    }

    refresh() { this.change.fire(); }
    dispose() { this.change.dispose(); }
    getTreeItem(item) { return item; }

    async getChildren(parent) {
        const folders = vscode.workspace.workspaceFolders || [];
        if (!parent && folders.length !== 1) {
            this.describe('');
            return Promise.all(folders.map(async folder => {
                const item = group(folder, folder.name, 'folder', 'project', true);
                item.contextValue = 'rctProject';
                item.description = (await readProject(folder.uri.fsPath)).host;
                return item;
            }));
        }
        const folder = parent ? parent.folder : folders[0];
        const entries = (...actions) => actions.map(action => actionItem(folder, action));
        const job = this.runner.current(folder.uri.fsPath);
        if (parent?.section === 'current') {
            if (!job) return [];
            const icons = { pending: 'circle-outline', running: 'sync~spin', ok: 'pass', failed: 'error', cancelled: 'circle-slash' };
            const rows = job.stages.map((stage, index) => {
                const row = new TreeItem(stage.name);
                const color = { failed: 'errorForeground', ok: 'testing.iconPassed', running: 'progressBar.background' }[stage.status];
                row.iconPath = new ThemeIcon(icons[stage.status], color ? new vscode.ThemeColor(color) : undefined);
                row.id = folder.uri.toString() + ':stage:' + index;
                row.description = stage.ms == null ? (stage.status === 'running' ? '进行中' : '') : stage.ms + ' ms';
                if (stage.detail) row.description += ' · ' + stage.detail;
                row.tooltip = stage.name + ' ' + row.description;
                row.command = { command: 'rct.output', title: '查看输出' };
                return row;
            });
            const issues = [...job.issues].sort((a,b) => Number(b.error) - Number(a.error)).slice(0, 2);
            for (const issue of issues) {
                const row = new TreeItem(issue.message);
                row.iconPath = new ThemeIcon(issue.error ? 'error' : 'warning',
                    new vscode.ThemeColor(issue.error ? 'errorForeground' : 'editorWarning.foreground'));
                row.description = issue.relative + ':' + issue.line;
                const pos = new vscode.Position(issue.line - 1, issue.column - 1);
                row.command = { command: 'vscode.open', title: '定位源码',
                    arguments: [Uri.file(issue.file), { selection: new vscode.Range(pos, pos) }] };
                rows.push(row);
            }
            if (job.error && !issues.some(i => i.error)) {
                const row = new TreeItem(job.error);
                row.iconPath = new ThemeIcon('error');
                row.command = { command: 'rct.output', title: '查看输出' };
                rows.push(row);
            }
            if (!job.active && job.code && !job.stopped && job.argv[0] !== 'init') rows.push(...entries('retry'));
            return rows;
        }
        const info = await readProject(folder.uri.fsPath);
        if (!parent) this.describe(info.host || '');
        if (info.missing) return [...(this.isWatching(folder) ? entries('stopWatch') : []), ...entries('init', 'initCcache')];
        if (parent?.section === 'tasks') {
            return info.tasks.map(name => actionItem(folder, 'task', name));
        }
        if (info.error) {
            const config = actionItem(folder, 'openConfig');
            config.description = '配置有误';
            config.tooltip = info.error;
            return [config, ...(this.isWatching(folder) ? entries('stopWatch') : [])];
        }
        const pinned = quickActions(folder);
        if (this.isWatching(folder)) {
            if (!pinned.includes('watch')) pinned.push('watch');
            pinned[pinned.indexOf('watch')] = 'stopWatch';
        }
        const rows = entries(...pinned);
        const dev = rows.find(item => item.action === 'dev');
        if (dev && !info.standard) dev.label = '开发工作流';
        for (const row of rows) row.tooltip = row.label + ' · ' + info.host + ' ' + info.directory;
        const tasks = group(folder, '自定义任务', 'symbol-method', 'tasks');
        tasks.description = String(info.tasks.length);
        if (info.tasks.length) rows.push(tasks);
        if (job && (job.stages.length || job.error || (job.active && !job.waiting))) {
            const failed = job.error || job.stages.some(s => s.status === 'failed') || (job.code && !job.stopped);
            const running = job.active && !job.waiting;
            const title = job.stopped ? '已停止' : failed ? '执行失败' : running ? '正在执行' : '执行成功';
            const icon = running ? 'sync~spin' : failed ? 'error' : job.stopped ? 'circle-slash' : 'pass';
            const summary = group(folder, title, icon, 'current', !!failed || running);
            summary.id += running ? ':running' : failed ? ':failed' : ':done';
            summary.contextValue = running ? (job.process?.stdin?.writable ? 'rctInput' : 'rctRunning') : 'rctResult';
            const ms = job.stages.reduce((sum, stage) => sum + (stage.ms || 0), 0);
            summary.description = running ? job.stages[job.index]?.name || job.title
                : failed ? job.title : [job.title, ms ? ms + ' ms' : ''].filter(Boolean).join(' · ');
            summary.tooltip = job.watch ? '保存监听 · 第 ' + job.round + ' 轮' : job.title;
            rows.push(summary);
        }
        return rows;
    }
}

module.exports = { Explorer, labels, quickActions };
