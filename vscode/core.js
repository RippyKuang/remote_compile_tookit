'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

const actions = {
    init: ['init'], initCcache: ['init', '--ccache'],
    connect: ['connect'], disconnect: ['disconnect'], doctor: ['doctor'],
    push: ['push'], previewPush: ['push', '--dry-run'],
    pull: ['pull'], previewPull: ['pull', '--dry-run'],
    index: ['index'], indexConfigure: ['index', '--configure'], jobs: ['jobs'],
    build: ['build'], run: ['run'], test: ['test'], task: ['task'],
    dev: ['dev'], devPull: ['dev', '--pull'],
    watch: ['watch'], watchRun: ['watch', '--initial', '--run', '--no-tty'],
    shell: ['shell'], logs: ['logs'], lastLog: ['logs', '--last']
};
const timed = new Set(['push', 'pull', 'index', 'build', 'run', 'test', 'dev', 'watch', 'task']);
const watchFlags = new Set(['--initial', '--run', '--pull', '--no-tty', '--cancel-on-save', '--rsync-only']);
const taskName = /^[\p{L}\p{N}_][\p{L}\p{N}_.-]*$/u;

function isPreview({ args = [] }) {
    for (const arg of args) {
        if (arg === '--') break;
        if (arg === '--plan' || arg === '--dry-run') return true;
    }
    return false;
}

function commandLine(action, { name, plan = false, stats = false, watchOptions = [], args = [], values = {} } = {}) {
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
    for (const [key, value] of Object.entries(values)) {
        if (!/^[A-Za-z_]\w*$/.test(key) || !['string', 'number', 'boolean'].includes(typeof value)) {
            throw new Error('工作流输入名称或值无效。');
        }
        argv.push('--set', key + '=' + value);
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

function projectProgram(file) {
    if (typeof file !== 'string' || !file.trim() || /^[~/]|[\r\n\0]/.test(file) || file.split('/').includes('..')) return;
    const normalized = path.posix.normalize(file);
    if (normalized !== '.' && !normalized.endsWith('/')) return normalized;
}

// 只解析可直接辨认的单条命令。显示推断出的路径时保留原有 CMake Debug 目录和参数推断。
function runProgram(run) {
    if (Array.isArray(run) && run.length === 1) run = run[0];
    if (typeof run !== 'string' || run.startsWith('@') || /[|&;<>`\n$]/.test(run)) return {};
    let words;
    try { words = splitArgs(run); } catch { return {}; }
    if (!words.length) return {};
    if (/^python(?:\d+(?:\.\d+)?)?$/.test(path.posix.basename(words[0]))) {
        const script = words[1] === '-u' ? words[2] : words[1];
        return { python: script?.endsWith('.py') ? projectProgram(script) : undefined };
    }
    if (words[0].endsWith('.py')) return { python: projectProgram(words[0]) };
    return words[0].includes('/') ? { cpp: projectProgram(words[0]) } : {};
}

function targetsFor({ debug }) {
    const targets = debug?.targets ?? {};
    if (!targets || typeof targets !== 'object' || Array.isArray(targets)) throw new Error('debug.targets 应为对象。');
    for (const [name, options] of Object.entries(targets)) {
        if (!name.trim() || /[\r\n\0]/.test(name) || !['cpp', 'python'].includes(options?.language)) {
            throw new Error('请给调试程序填写名称，并设置 language 为 cpp 或 python。');
        }
    }
    return targets;
}

function debugPrograms(config, { source = '', scripts = [], selected = '', tree = false } = {}) {
    const debug = config.debug || {};
    const run = runProgram(config.run);
    const current = source?.endsWith('.py') ? projectProgram(source) : undefined;
    const cpp = debug.cpp?.program ?? run.cpp;
    const python = debug.python?.program || current || run.python;
    const choices = [], seen = new Set();
    function add(language, file, target = '') {
        const label = projectProgram(file);
        if (!label || (language === 'python' && !label.endsWith('.py'))) {
            // 保留尚未填写入口的配置，让用户能直接点名称修正。
            if (tree && target) choices.push({ language, target, label: '' });
            return;
        }
        if (!target && seen.has(label)) return;
        seen.add(label);
        const pinned = target && target === selected;
        const description = [target, language === 'python' ? 'Python' : 'C/C++', pinned ? '默认' : ''].filter(Boolean).join(' · ');
        const choice = { label, description, language, target };
        if (language === 'python') choice.source = label;
        choices.push(choice);
    }
    // 同一入口可以有不同参数的命名配置，自动发现的同名文件只显示一次。
    for (const [name, options] of Object.entries(targetsFor(config))) {
        const { language, program } = options;
        add(language, program ?? (language === 'python' ? python : cpp), name);
    }
    add('cpp', cpp);
    add('python', python);
    // 树中只展示命名程序和每种语言的当前入口。文件候选仅在主动打开列表时查找。
    if (tree) return choices;
    add('python', current);
    add('python', run.python);
    for (const file of scripts) add('python', file);
    const editingCpp = /\.(?:c|cc|cpp|cxx|c\+\+|h|hh|hpp|hxx|h\+\+)$/i.test(source);
    const priority = item => item.target && item.target === selected ? 0
        : (editingCpp ? item.language === 'cpp' : item.label === current) ? 1 : 2;
    return choices.sort((a, b) => priority(a) - priority(b));
}

async function readConfig(root) {
    const config = JSON.parse(await fs.readFile(path.join(root, '.rct', 'config.json'), 'utf8'));
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('配置应为 JSON 对象');
    return config;
}

async function readProject(root) {
    try {
        const config = await readConfig(root);
        if (config.task !== undefined && (!config.task || typeof config.task !== 'object' || Array.isArray(config.task))) {
            throw new Error('task 应为任务名到命令的映射');
        }
        const tasks = Object.keys(config.task || {}).sort();
        const invalid = tasks.find(name => !taskName.test(name));
        if (invalid !== undefined) throw new Error('任务名 ' + JSON.stringify(invalid) + ' 无效。请以字母、数字或下划线开头，后续还可使用点和连字符。');
        const standard = config.dev === undefined || JSON.stringify(config.dev) === '["@push","@build","@run"]';
        const details = tasks.filter(k => typeof config.task[k]?.description === 'string');
        return {
            ...(details.length ? { descriptions: Object.fromEntries(details.map(k => [k, config.task[k].description])) } : {}),
            standard,
            host: typeof config.host === 'string' ? config.host : '',
            port: config.port ?? null,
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

module.exports = { actions, commandLine, isPreview, splitArgs, projectProgram, runProgram, targetsFor, debugPrograms,
    readProject, readConfig, recentLogs };
