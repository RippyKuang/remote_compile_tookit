'use strict';

const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { stripVTControlCharacters } = require('node:util');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const os = require('node:os');
const { isPreview } = require('./core');

// 调试器和 SSH 可能把同一行拆成多段。按流合并短片段，未换行的输入提示也会及时显示。
function lineOutput(write) {
    const pending = new Map();
    let timer;
    function flush() {
        clearTimeout(timer);
        timer = undefined;
        for (const text of pending.values()) write(stripVTControlCharacters(text));
        pending.clear();
    }
    function append(stream, chunk) {
        const text = (pending.get(stream) || '') + chunk;
        const end = text.length > 16384 ? text.length : text.lastIndexOf('\n') + 1;
        if (end) write(stripVTControlCharacters(text.slice(0, end)));
        if (end === text.length) pending.delete(stream);
        else {
            pending.set(stream, text.slice(end));
            timer ||= setTimeout(flush, 50);
        }
    }
    return { append, flush };
}

// OpenSSH 通过私有 Unix 套接字请求一次输入。凭据不经过参数、配置、事件或日志。
class Askpass {
    constructor(prompt) {
        this.prompt = prompt;
        this.clients = new Set();
    }

    open() {
        if (this.ready) return this.ready;
        this.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rct-ssh-'));
        this.socket = path.join(this.dir, 'prompt');
        this.server = net.createServer(client => {
            this.clients.add(client);
            client.on('close', () => this.clients.delete(client));
            client.on('error', () => client.destroy());
            createInterface({ input: client }).once('line', async line => {
                try {
                    const request = JSON.parse(line);
                    const answer = await this.prompt(request, client);
                    client.end(answer === undefined ? '' : answer + '\n');
                } catch { client.destroy(); }
            });
        });
        this.ready = new Promise((resolve, reject) => {
            this.server.once('error', reject);
            this.server.listen(this.socket, () => resolve(this.socket));
        });
        return this.ready;
    }

    dispose() {
        for (const client of this.clients) client.destroy();
        if (!this.server) return;
        this.server.close();
        fs.rmSync(this.dir, { recursive: true, force: true });
        this.server = this.ready = undefined;
    }
}

function parseIssue(root, line) {
    const match = /^(.+?):(\d+)(?::(\d+))?:\s*(?:fatal )?(error|warning|错误|警告|致命错误)[:：]\s*(.*)$/i
        .exec(stripVTControlCharacters(line).trim());
    if (!match) return;
    const file = path.resolve(root, match[1]);
    const relative = path.relative(root, file);
    if (relative === '..' || relative.startsWith('../') || path.isAbsolute(relative)) return;
    return {
        file, relative, line: Math.max(1, Number(match[2])), column: Math.max(1, Number(match[3] || 1)),
        error: !/^(warning|警告)$/i.test(match[4]), message: match[5]
    };
}

function update(job, event) {
    switch (event.kind) {
        case 'queued':
            job.waiting = false;
            job.queued = true;
            break;
        case 'begin':
            job.stages = event.stages.map(name => ({ name, status: 'pending' }));
            job.index = -1;
            job.round++;
            job.issues = [];
            job.error = undefined;
            job.cancelled = job.waiting = job.queued = false;
            break;
        case 'phase':
            job.index++;
            job.stages[job.index] = { name: event.name, category: event.category, status: 'running' };
            break;
        case 'skip':
            job.stages[++job.index] = { name: event.name, status: 'skipped', detail: event.detail };
            break;
        case 'finish':
            Object.assign(job.stages[job.index], {
                status: job.cancelled ? 'cancelled' : event.ignored ? 'warning' : event.failed ? 'failed' : 'ok',
                ms: event.ms, detail: event.detail
            });
            break;
        case 'output': {
            const issue = parseIssue(job.root, event.line);
            if (!issue || job.issues.length >= 300) return false;
            job.issues.push(issue);
            break;
        }
        case 'cancel': job.cancelled = true; break;
        case 'waiting': job.waiting = true; break;
        case 'error': job.error = event.message; break;
        case 'target': job.target = event; break;
        case 'prepared': job.prepared = event; break;
        case 'indexed': job.indexed = true; break;
        case 'missingIndex': job.missingIndex = true; break;
        case 'submitted': job.submitted = event.job; break;
        case 'jobs': job.remoteList = event; break;
        case 'remoteJob':
            job.remoteJob = event.job;
            if (job.follow) {
                const info = event.job;
                job.index = 0;
                job.stages = [{ name: info.name + ' · ' + info.number + '/' + info.total + ' ' + info.phase,
                    status: info.status === 'running' ? 'running' : info.status === 'succeeded' ? 'ok' : 'failed',
                    detail: info.elapsed + ' 秒' }];
            }
            break;
        default: return false;
    }
    return true;
}

class Runner {
    constructor(directory, prompt, output, changed) {
        this.directory = directory;
        this.askpass = new Askpass(prompt);
        this.output = output;
        this.changed = changed;
        this.jobs = new Set();
        this.last = new Map();
        this.lastRunnable = new Map();
    }

    watch(root) {
        return [...this.jobs].find(job => job.root === root && job.watch);
    }

    current(root) {
        const active = [...this.jobs].reverse().filter(j => j.root === root && !j.waiting && !j.passive);
        return active.find(j => !j.follow) || active[0]
            || this.last.get(root) || this.watch(root);
    }

    start(root, python, argv, title, revision = 0, io = {}) {
        const flags = argv.slice(0, argv.includes('--') ? argv.indexOf('--') : argv.length);
        const follow = argv[0] === 'jobs' && (flags.includes('--follow') || flags.includes('-f')) ? argv[1] : undefined;
        const detached = argv[0] === 'task' && flags.includes('--detach');
        const passive = isPreview({ args: argv }) || ['logs', 'doctor', 'connect', 'disconnect'].includes(argv[0])
            || (argv[0] === 'jobs' && !follow)
            || (argv[0] === 'task' && (!argv[1] || flags.includes('--list')));
        const watch = argv[0] === 'watch' && !passive;
        if (watch && this.watch(root)) throw new Error('此项目已在监听。');
        const retryable = !passive && !watch && !detached && !follow &&
            !['init', 'discover-tests', 'run-tests'].includes(argv[0]) && !flags.includes('--delete');
        const key = JSON.stringify([python, argv, revision]);
        if (retryable || detached || follow) {
            const same = [...this.jobs].find(j => j.root === root && !j.stopped && j.key === key);
            if (same) return same;
        }
        const job = { root, title, argv, watch, passive, retryable, key, follow, stages: [], issues: [], index: -1, round: 0, active: true };
        if (!passive) this.last.set(root, job);
        if (retryable) this.lastRunnable.set(root, job);
        this.jobs.add(job);
        this.output('\n▶ ' + path.basename(root) + '  ·  ' + title + '\n');
        this.changed(job, 'start');
        job.done = this.execute(job, python, io).catch(error => {
            job.error = error.message;
            this.output(error.message + '\n');
            return 1;
        }).then(code => {
            clearTimeout(job.killTimer);
            this.jobs.delete(job);
            if (!this.jobs.size) this.askpass.dispose();
            job.active = false;
            job.code = job.stopped ? 130 : code;
            for (const stage of job.stages) {
                if (stage.status === 'running') stage.status = job.stopped ? 'cancelled' : code ? 'failed' : 'ok';
            }
            job.queued = false;
            const stopped = follow ? ' 已停止跟踪，未终止远程任务' : ' 已停止';
            this.output('■ ' + title + (job.stopped ? stopped : code ? ' 失败 · ' + code : ' 完成') + '\n');
            this.changed(job, 'exit');
            return job.code;
        });
        return job;
    }

    async execute(job, python, io) {
        const env = { ...process.env };
        const beforeArgs = job.argv.includes('--') ? job.argv.slice(0, job.argv.indexOf('--')) : job.argv;
        if (!['init', 'logs'].includes(job.argv[0]) && !beforeArgs.includes('--plan')) {
            env.SSH_ASKPASS = path.join(this.directory, 'askpass.py');
            env.SSH_ASKPASS_REQUIRE = 'force';
            env.RCT_ASKPASS_SOCKET = await this.askpass.open();
            env.RCT_ASKPASS_ROOT = job.root;
            env.DISPLAY ||= ':0';
        }
        if (job.stopped) return 130;
        const stdin = job.follow || (job.watch && beforeArgs.includes('--no-tty')) ? 'ignore' : 'pipe';
        const child = spawn(python, ['-I', '-u', path.join(this.directory, 'bridge.py'), ...job.argv], {
            cwd: job.root, detached: true, env, stdio: [stdin, 'pipe', 'pipe', 'pipe']
        });
        job.process = child;
        child.stdin?.on('error', () => {});
        if (io.input !== undefined) child.stdin.end(JSON.stringify(io.input));
        const lines = lineOutput(this.output);
        for (const stream of [child.stdout, child.stderr]) {
            stream.setEncoding('utf8');
            stream.on('data', data => lines.append(stream, data));
        }
        // 控制消息与程序的 stdout、stderr 完全分开。
        createInterface({ input: child.stdio[3] }).on('line', line => {
            let event;
            try { event = JSON.parse(line); }
            catch { return; } // 强制停止进程时可能只收到最后一条消息的一部分。
            if (event.kind === 'testCase') io.testCase?.(event);
            if (update(job, event)) {
                if (event.kind === 'begin' && !job.passive) this.last.set(job.root, job);
                this.changed(job, event.kind);
            }
        });
        return new Promise((resolve, reject) => {
            child.once('error', reject);
            child.once('close', code => { lines.flush(); resolve(code ?? 130); });
        });
    }

    stop(job) {
        if (!job?.active || job.stopped) return;
        job.stopped = true;
        const pid = job.process?.pid;
        if (!pid) return;
        const signal = name => {
            try { process.kill(-pid, name); }
            catch (error) { if (error.code !== 'ESRCH') throw error; }
        };
        signal('SIGINT');
        job.killTimer = setTimeout(() => signal('SIGKILL'), 3000);
        job.killTimer.unref();
    }

    dispose() {
        for (const job of this.jobs) this.stop(job);
        this.askpass.dispose();
    }
}

module.exports = { Runner, parseIssue, lineOutput };
