'use strict';

const vscode = require('vscode');
const { readProject } = require('./core');
const { JobList } = require('./jobs');
const { branch, option, settingsRows } = require('./configTree');
const { TreeItem, TreeItemCollapsibleState: State, ThemeIcon, Uri } = vscode;

const labels = {
    discoverTests: ['发现远程测试', 'beaker'],
    workflows: ['展开工作流', 'list-tree'], newTask: ['新建任务…', 'add'], runWorkflow: ['运行工作流…', 'play'],
    background: ['提交后台任务…', 'add'], jobs: ['后台任务与资源', 'server-process'],
    debug: ['调试', 'debug-alt'],
    history: ['编译历史', 'history'], refresh: ['刷新项目', 'refresh'],
    output: ['查看输出', 'output'], retry: ['重新执行', 'refresh'], stop: ['停止任务', 'debug-stop'],
    input: ['发送输入', 'keyboard'], lastLog: ['最近一次编译', 'history'],
    init: ['初始化项目', 'new-folder'], initCcache: ['初始化项目 · ccache', 'tools'],
    openConfig: ['编辑项目配置', 'gear'], doctor: ['检查环境', 'pulse'],
    connect: ['连接服务器', 'plug'], disconnect: ['断开复用连接', 'debug-disconnect'],
    push: ['上传源码', 'cloud-upload'], previewPush: ['预览上传清单', 'list-unordered'],
    pull: ['下载产物', 'cloud-download'], previewPull: ['预览下载清单', 'list-unordered'],
    index: ['同步 C/C++ 代码补全', 'symbol-file'], indexConfigure: ['上传并生成 CMake 编译数据库', 'tools'],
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

function actionItem(folder, action) {
    const [title, icon] = labels[action];
    const item = new TreeItem(title);
    item.iconPath = new ThemeIcon(icon);
    item.folder = folder;
    item.action = action;
    if (['run', 'test', 'dev', 'devPull'].includes(action)) item.contextValue = 'rctRunnable';
    else if (['build', 'watch', 'watchRun'].includes(action)) item.contextValue = 'rctWorkflow';
    item.command = { command: 'rct.' + action, title, arguments: [{ folder, action }] };
    return item;
}

function group(folder, label, icon, section, expanded = false) {
    const item = new TreeItem(label, expanded ? State.Expanded : State.Collapsed);
    item.id = folder.uri.toString() + ':' + section;
    if (icon) item.iconPath = new ThemeIcon(icon);
    item.folder = folder;
    item.section = section;
    return item;
}

class Explorer {
    constructor(runner, describe, selected = () => '') {
        this.runner = runner;
        this.describe = describe;
        this.selected = selected;
        this.jobLists = new Map();
        this.epoch = 0;
        this.isWatching = folder => runner.watch(folder.uri.fsPath);
        this.change = new vscode.EventEmitter();
        this.onDidChangeTreeData = this.change.event;
    }

    refresh() { this.change.fire(); }
    dispose() {
        this.jobLists.clear();
        this.change.dispose();
    }
    getTreeItem(item) { return item; }
    getParent(item) { return item.parent; }

    jobsFor(folder, info) {
        const root = folder.uri.fsPath;
        const profile = JSON.stringify([info.host, info.port, info.directory]);
        if (this.jobLists.get(root)?.profile !== profile) this.jobLists.set(root, new JobList(profile));
        return this.jobLists.get(root);
    }

    async getChildren(parent) {
        const rows = await this.rows(parent);
        for (const row of rows) row.parent = parent;
        return rows;
    }

    async reveal(view, folder, section, flow) {
        let rows = await this.getChildren();
        const project = rows.find(r => r.section === 'project' && r.folder.uri.fsPath === folder.uri.fsPath);
        if (project) rows = await this.getChildren(project);
        let row = rows.find(r => r.section === section);
        if (!row) return;
        if (flow) row = (await this.getChildren(row)).find(r => r.settings?.flow === flow || r.section === flow) || row;
        await view.reveal(row, { expand: true, focus: false, select: false });
    }

    async rows(parent) {
        if (parent?.settings) return settingsRows(parent, this.selected(parent.folder), this.isWatching(parent.folder));
        const folders = vscode.workspace.workspaceFolders || [];
        if (!parent) {
            const roots = new Set(folders.map(folder => folder.uri.fsPath));
            for (const root of this.jobLists.keys()) if (!roots.has(root)) this.jobLists.delete(root);
        }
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
        if (parent?.section === 'jobs') return this.jobLists.get(folder.uri.fsPath)?.rows(folder) || [];
        const entries = (...actions) => actions.map(action => actionItem(folder, action));
        const job = this.runner.current(folder.uri.fsPath);
        if (parent?.section === 'current') {
            if (!job) return [];
            const icons = { pending: 'circle-outline', running: 'sync~spin', ok: 'pass', failed: 'error',
                cancelled: 'circle-slash', skipped: 'debug-step-over', warning: 'warning' };
            const rows = job.stages.map((stage, index) => {
                const row = new TreeItem(stage.name);
                row.iconPath = new ThemeIcon(icons[stage.status]);
                row.id = folder.uri.toString() + ':stage:' + index;
                row.description = stage.ms == null ? (stage.status === 'running' ? '进行中' : '') : stage.ms + ' ms';
                if (stage.status === 'skipped') row.description = '已跳过';
                if (stage.status === 'warning') row.description += ' · 允许失败';
                if (stage.detail) row.description += ' · ' + stage.detail;
                row.tooltip = stage.name + ' ' + row.description;
                row.command = { command: 'rct.output', title: '查看输出' };
                return row;
            });
            const issues = [...job.issues].sort((a,b) => Number(b.error) - Number(a.error)).slice(0, 2);
            for (const issue of issues) {
                const row = new TreeItem(issue.message);
                row.iconPath = new ThemeIcon(issue.error ? 'error' : 'warning');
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
            if (job.submitted) {
                const manage = actionItem(folder, 'jobs');
                manage.label = '管理此后台任务…';
                manage.command.arguments[0].jobId = job.submitted.id;
                rows.push(manage);
            }
            if (!job.active && job.code && !job.stopped && job.retryable !== false) rows.push(...entries('retry'));
            return rows;
        }
        const info = await readProject(folder.uri.fsPath);
        if (info.missing || info.error) this.jobLists.delete(folder.uri.fsPath);
        if (!parent) this.describe(info.host || '');
        if (info.missing) {
            const init = actionItem(folder, 'init');
            init.description = 'SSH 连接';
            const flows = branch(folder, '工作流', 'flows');
            flows.collapsibleState = State.None;
            flows.tooltip = '点右侧加号新建任务并初始化项目';
            return [...(this.isWatching(folder) ? entries('stopWatch') : []), init, flows,
                option(folder, '插件偏好…', '', { op: 'preferences' })];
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
        const rows = pinned.map(id => id === 'debug'
            ? branch(folder, '调试', 'debug', { epoch: this.epoch })
            : actionItem(folder, id));
        const dev = rows.find(item => item.action === 'dev');
        if (dev && !info.standard) dev.label = '开发工作流';
        for (const row of rows) row.tooltip = row.section === 'debug'
            ? '展开查看程序，右侧加号可添加程序，右键设置调试默认值'
            : row.label + ' · ' + info.host + ' ' + info.directory;
        const list = this.jobsFor(folder, info);
        const previousServer = !job?.active && (job?.submitted || job?.follow) && job.jobList && job.jobList !== list;
        if (job && !previousServer && (job.stages.length || job.error || (job.active && !job.waiting))) {
            const failed = job.error || job.stages.some(s => s.status === 'failed') || (job.code && !job.stopped);
            const running = job.active && !job.waiting;
            const title = job.stopped ? (job.follow ? '已停止跟踪' : '已停止') : job.queued ? '排队中'
                : running ? (job.follow ? '跟踪日志' : '正在执行') : failed ? '执行失败'
                : job.submitted ? '已提交后台任务' : '执行成功';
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
        const flows = branch(folder, '工作流', 'flows', { epoch: this.epoch });
        if (!this.epoch && folders.length === 1) flows.collapsibleState = State.Expanded;
        rows.push(flows);
        if (!pinned.includes('history')) rows.push(...entries('history'));
        rows.push(branch(folder, '项目配置', 'config', { epoch: this.epoch }, folders.length === 1 ? info.host : undefined));
        const jobs = group(folder, labels.jobs[0], undefined, 'jobs');
        jobs.contextValue = info.tasks.length ? 'rctJobs' : 'rctJobsReadOnly';
        jobs.tooltip = '展开查看服务器资源和后台任务' + (list.updated ? '\n上次更新 ' + list.updated.toLocaleTimeString() : '');
        if (list.pending) jobs.description = '读取中…';
        rows.push(jobs);
        return rows;
    }
}

module.exports = { Explorer, labels, quickActions };
