'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

const actions = {
    init: ['init'], initCcache: ['init', '--ccache'],
    connect: ['connect'], disconnect: ['disconnect'], doctor: ['doctor'],
    push: ['push'], previewPush: ['push', '--dry-run'],
    pull: ['pull'], previewPull: ['pull', '--dry-run'],
    build: ['build'], run: ['run'], test: ['test'], task: ['task'],
    dev: ['dev'], devPull: ['dev', '--pull'],
    watch: ['watch'], watchRun: ['watch', '--initial', '--run', '--no-tty'],
    shell: ['shell'], logs: ['logs'], lastLog: ['logs', '--last']
};
const timed = new Set(['push', 'pull', 'build', 'run', 'test', 'dev', 'watch', 'task']);
const watchFlags = new Set(['--initial', '--run', '--pull', '--no-tty', '--cancel-on-save', '--rsync-only']);
const taskName = /^[\p{L}\p{N}_][\p{L}\p{N}_.-]*$/u;

function isPreview({ args = [] }) {
    for (const arg of args) {
        if (arg === '--') break;
        if (arg === '--plan' || arg === '--dry-run') return true;
    }
    return false;
}

function commandLine(action, { name, plan = false, stats = false, watchOptions = [], args = [] } = {}) {
    const argv = [...actions[action]];
    if (action === 'task') {
        if (!taskName.test(name || '')) {
            throw new Error('请检查 .rct/config.json 中的任务名。');
        }
        argv.push(name);
    }
    if (argv[0] === 'watch') {
        for (const flag of watchOptions) {
            if (!watchFlags.has(flag)) throw new Error('不支持的监听选项 ' + flag);
            if (!argv.includes(flag)) argv.push(flag);
        }
        if (argv.includes('--rsync-only') && argv.includes('--cancel-on-save')) {
            throw new Error('rct.watchOptions 中的 --cancel-on-save 与 --rsync-only 不能同时使用。');
        }
    }
    if (plan) argv.push('--plan');
    else if (stats && timed.has(argv[0])) argv.push('--stats');
    if (args.length) argv.push('--', ...args);
    return argv;
}

// 仅分隔参数和去掉引号。用户输入永远不交给本地 Shell 解释。
function splitArgs(input) {
    const args = [];
    let value = '', quote = '', started = false;
    for (let i = 0; i < input.length; i++) {
        const c = input[i];
        if (!quote && /\s/.test(c)) {
            if (started) args.push(value);
            started = false;
            value = '';
            continue;
        }
        started = true;
        if (c === quote) quote = '';
        else if (!quote && (c === '"' || c === "'")) quote = c;
        else if (c === '\\' && quote !== "'") {
            if (++i === input.length) throw new Error('末尾的转义符缺少字符');
            value += input[i];
        } else value += c;
    }
    if (quote) throw new Error('引号未闭合');
    if (started) args.push(value);
    return args;
}

async function readProject(root) {
    try {
        const config = JSON.parse(await fs.readFile(path.join(root, '.rct', 'config.json'), 'utf8'));
        if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('配置应为 JSON 对象');
        if (config.task !== undefined && (!config.task || typeof config.task !== 'object' || Array.isArray(config.task))) {
            throw new Error('task 应为任务名到命令的映射');
        }
        const tasks = Object.keys(config.task || {}).sort();
        const invalid = tasks.find(name => !taskName.test(name));
        if (invalid !== undefined) throw new Error('任务名 ' + JSON.stringify(invalid) + ' 无效。请以字母、数字或下划线开头，后续还可使用点和连字符。');
        const standard = config.dev === undefined || JSON.stringify(config.dev) === '["@push","@build","@run"]';
        return {
            standard,
            host: typeof config.host === 'string' ? config.host : '',
            directory: typeof config.remote_dir === 'string' ? config.remote_dir : '',
            tasks
        };
    } catch (error) {
        if (error.code === 'ENOENT') return { missing: true, tasks: [] };
        return { error: error.message, tasks: [] };
    }
}

async function recentLogs(root) {
    const dir = path.join(root, '.rct', 'logs');
    try {
        if (!(await fs.lstat(dir)).isDirectory()) return [];
        const files = (await fs.readdir(dir, { withFileTypes: true }))
            .filter(f => f.isFile() && /^build-\d{19}-[a-f0-9]{8}\.log$/.test(f.name))
            .map(f => f.name).sort().reverse().slice(0, 30);
        // 仅读取摘要行。日志可能在读取期间因轮换被清理。
        const rows = await Promise.all(files.map(async name => {
            try {
                const stream = await fs.open(path.join(dir, name), 'r');
                try {
                    const buffer = Buffer.alloc(512);
                    const { bytesRead } = await stream.read(buffer);
                    return { name, header: buffer.toString('utf8', 0, bytesRead).split('\n')[0] };
                } finally {
                    await stream.close();
                }
            } catch (error) {
                if (error.code !== 'ENOENT') throw error;
            }
        }));
        return rows.filter(Boolean);
    } catch (error) {
        if (error.code === 'ENOENT') return [];
        throw error;
    }
}

module.exports = { actions, commandLine, isPreview, splitArgs, readProject, recentLogs };
