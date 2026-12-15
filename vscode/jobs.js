'use strict';

const { commands, TreeItem } = require('vscode');

const states = {
    running: '运行中', succeeded: '已完成', failed: '失败', stopped: '已停止', interrupted: '意外中断'
};

function memory(used, total) {
    const gib = n => +(n / 1024).toFixed(1);
    if (+total >= 1024 && (+used === 0 || gib(used))) return gib(used) + ' / ' + gib(total) + ' GiB';
    return used + ' / ' + total + ' MiB';
}

function resources(info = {}) {
    const metrics = [];
    const cpu = [info.cpu != null && info.cpu + '%', info.cores && info.cores + ' 核'].filter(Boolean);
    if (cpu.length) metrics.push(['CPU', cpu.join(' · ')]);
    if (info.used != null && info.memory != null) metrics.push(['内存', memory(info.used, info.memory)]);
    for (const [id, name, usage, used, total] of info.gpus || []) {
        const percent = Number.isFinite(+usage) ? usage + '%' : '';
        const vram = Number.isFinite(+used) && Number.isFinite(+total) ? memory(used, total) : '';
        metrics.push(['GPU ' + id, [percent, vram].filter(Boolean).join(' · ') || name,
            [name, vram && '显存 ' + vram].filter(Boolean).join('\n')]);
    }
    return metrics;
}

function describeJob(job) {
    const label = states[job.status] || states.interrupted;
    const stage = job.number + '/' + job.total + ' ' + job.phase;
    const seconds = job.elapsed ?? 0;
    const elapsed = Math.floor(seconds / 60) + ' 分 ' + seconds % 60 + ' 秒';
    const code = job.code == null ? '' : ' · 退出码 ' + job.code;
    return {
        label: job.name,
        description: label + ' · ' + stage + code,
        detail: job.id + ' · ' + new Date(job.started * 1000).toLocaleString() + ' · ' + elapsed,
        job
    };
}

// 每个项目和远程地址独立保存一次查询的结果。树重绘只读本地状态。
class JobList {
    constructor(profile) {
        this.profile = profile;
        this.jobs = [];
    }

    refresh(folder, start, reveal) {
        if (this.pending) return this.pending;
        this.error = undefined;
        this.changes = new Map();
        this.pending = this.load(folder, start, reveal).finally(() => {
            this.pending = this.changes = undefined;
        });
        return this.pending;
    }

    async load(folder, start, reveal) {
        // 标题按钮也会展开分组。先登记查询，让展开事件复用同一个请求。
        if (reveal) await reveal();
        const request = await start(folder, ['jobs'], '后台任务与资源', { showOutput: false });
        const code = await request.done;
        if (code || !request.remoteList) {
            this.error = request.error || '请在输出面板查看连接信息。';
            return code || 1;
        }
        this.jobs = request.remoteList.jobs;
        this.metrics = resources(request.remoteList.resources);
        this.updated = new Date();
        // 查询过程中可能同时收到提交确认或日志跟踪的状态。
        for (const job of this.changes.values()) this.merge(job);
        return 0;
    }

    update(job) {
        this.changes?.set(job.id, job);
        this.merge(job);
    }

    merge(job) {
        const index = this.jobs.findIndex(j => j.id === job.id);
        if (index < 0) {
            this.jobs.unshift(job);
            if (this.jobs.length > 100) this.jobs.pop();
        } else if (this.jobs[index].status === 'running' || job.status !== 'running') {
            this.jobs[index] = job;
        }
    }

    rows(folder) {
        const row = (id, label, description, tooltip) => {
            const node = new TreeItem(label);
            node.id = folder.uri.toString() + ':jobs:' + id;
            node.folder = folder;
            node.description = description;
            node.tooltip = tooltip;
            return node;
        };
        if (!this.updated || this.error) {
            if (this.pending) return [row('loading', '正在读取…')];
            const retry = row('refresh', this.error ? '读取失败，点击重试' : '点击读取后台任务与资源', '', this.error);
            retry.command = { command: 'rct.refreshJobs', title: '刷新', arguments: [{ folder }] };
            return [retry];
        }
        const rows = this.metrics.map(([label, value, note]) => row(label, label, value,
            [note, label + '  ' + value, '更新于 ' + this.updated.toLocaleTimeString()].filter(Boolean).join('\n')));
        if (!this.jobs.length) return [...rows, row('empty', '暂无后台任务')];
        const running = this.jobs.filter(job => job.status === 'running');
        const recent = this.jobs.filter(job => job.status !== 'running');
        const visible = [...running, ...recent.slice(0, 5)];
        for (const job of visible) {
            const { label, description, detail } = describeJob(job);
            const status = states[job.status] || states.interrupted;
            const progress = job.status === 'running' ? job.number + '/' + job.total
                : new Date(job.started * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
            const summary = job.status === 'running' && !job.number ? '已提交' : status + ' · ' + progress;
            const node = row(job.id, label, summary, [label, description, detail].join('\n'));
            node.command = { command: 'rct.jobs', title: '管理后台任务',
                arguments: [{ folder, jobId: job.id, profile: this.profile }] };
            rows.push(node);
        }
        if (visible.length < this.jobs.length) {
            const all = row('all', '查看全部任务…', this.jobs.length + ' 项');
            all.command = { command: 'rct.jobs', title: '查看全部任务', arguments: [{ folder, profile: this.profile }] };
            rows.push(all);
        }
        return rows;
    }
}

async function browseJobs(folder, start, runner, sidebar, request, list) {
    const root = folder.uri.fsPath;
    if (request?.profile && list.profile !== request.profile) throw new Error('远程项目已变化，请刷新后台任务。');
    // 终态任务可立即打开菜单。运行中的任务可能已经结束，先检查状态再决定提供哪些操作。
    const recorded = request?.profile && list.jobs.find(job => job.id === request.jobId);
    let cached = recorded && recorded.status !== 'running' && !list.error;
    while (true) {
        if (!cached) {
            const code = await list.refresh(folder, start);
            if (code) {
                await commands.executeCommand('rct.output');
                return code;
            }
        }
        cached = false;
        const { jobs, metrics } = list;
        const refresh = { label: '刷新列表', refresh: true };
        const selected = request?.jobId ? { job: jobs.find(j => j.id === request.jobId) }
            : await sidebar.pick(folder, [...jobs.map(describeJob), refresh], '后台任务', {
                description: [...metrics.map(([label, value]) => label + ' ' + value),
                    jobs.length ? '' : '此项目还没有后台任务。'].filter(Boolean).join(' · ')
            });
        if (!selected) return;
        if (selected.refresh) continue;
        const job = selected.job;
        if (!job || !/^[a-f0-9]{12}$/.test(job.id)) throw new Error('无法定位后台任务，请刷新。');
        const follower = [...runner.jobs].find(j => j.root === root && j.follow === job.id && !j.stopped);
        const active = job.status === 'running';
        const choices = [{ id: 'logs', label: '查看最近 100 行' }];
        if (active) {
            choices.unshift(follower ? { id: 'unfollow', label: '停止跟踪，保留远程任务' }
                : { id: 'follow', label: '跟踪日志 · 断线自动重连' });
            choices.push({ id: 'stop', label: '停止远程任务…' });
        } else {
            choices.push({ id: 'pull', label: '下载产物', description: job.paths?.join(', ') });
            choices.push({ id: 'restart', label: '按当前配置重新提交…' });
        }
        const choice = request?.operation ? choices.find(c => c.id === request.operation)
            : await sidebar.pick(folder, choices, job.name, { description: describeJob(job).description });
        if (!choice) return;
        if (choice.id === 'unfollow') {
            runner.stop(follower);
            return 0;
        }
        if (['restart', 'stop'].includes(choice.id)) {
            const stop = choice.id === 'stop';
            const action = stop ? '停止远程任务' : '重新提交';
            if (!await sidebar.request(folder, action + ' ' + job.name + '？', {
                description: stop ? '将终止此任务启动的远程进程组。' : '会使用当前工作流和新输入，创建独立任务。', label: action
            })) return;
            if (!stop) return commands.executeCommand('rct.background', { folder, action: 'task', taskName: job.name });
        }
        const argv = ['jobs', job.id];
        if (choice.id !== 'logs') argv.push('--' + choice.id);
        const command = await start(folder, argv, job.name + ' · ' + job.id);
        if (choice.id === 'follow') return 0;
        return command.done;
    }
}

module.exports = { browseJobs, JobList };
