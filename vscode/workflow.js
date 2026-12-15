'use strict';

const path = require('node:path');
const { promisify } = require('node:util');
const execFile = promisify(require('node:child_process').execFile);
const { readConfig } = require('./core');

const builtins = ['dev', 'watch', 'build', 'run', 'test'];

function withFlags(argv, ...flags) {
    const end = argv.indexOf('--');
    if (end < 0) return [...argv, ...flags];
    return [...argv.slice(0, end), ...flags, ...argv.slice(end)];
}

// 以 CLI 的展开结果为准，包含嵌套任务的输入，排除调用方已用 with 固定的参数。
async function inspectPlan(root, python, argv) {
    if (![...builtins, 'task'].includes(argv[0])) throw new Error('无效的工作流');
    const script = path.join(__dirname, '..', 'rct');
    try {
        const { stdout } = await execFile(python, ['-I', script, ...withFlags(argv, '--plan', '--json')], {
            cwd: root, timeout: 10000, maxBuffer: 16 * 1024 * 1024
        });
        return JSON.parse(stdout);
    } catch (error) {
        throw new Error(error.stderr?.trim() || '无法预览工作流，请检查 Python 路径和项目配置。');
    }
}

async function promptInputs(folder, python, argv, sidebar) {
    const root = folder.uri.fsPath;
    const config = await readConfig(root);
    const definitions = [...builtins.map(k => config[k]), ...Object.values(config.task || {})];
    if (!definitions.some(def => def?.inputs)) return argv;
    const { inputs } = await inspectPlan(root, python, argv);
    const supplied = new Set();
    for (let n = 1; n < argv.length && argv[n] !== '--'; n++) {
        if (argv[n] === '--set') supplied.add(argv[++n].split('=')[0]);
    }
    const fields = Object.entries(inputs).filter(([k]) => !supplied.has(k)).map(([key, spec]) => ({
        key, ...spec, required: spec.default === undefined && !spec.choices
    }));
    if (!fields.length) return argv;
    const values = await sidebar.request(folder, '工作流输入', { fields, label: '执行工作流' });
    if (!values) return;
    for (const [name, value] of Object.entries(values)) argv = withFlags(argv, '--set', name + '=' + value);
    return argv;
}

function definitions(config) {
    const defaults = {
        dev: ['@push', '@build', '@run'], watch: ['@push', '@build'],
        test: 'ctest --test-dir build --output-on-failure --no-tests=error'
    };
    return Object.fromEntries([
        ...builtins.map(name => [name, config[name] ?? defaults[name]]),
        ...Object.entries(config.task || {}).map(([key, value]) => ['task:' + key, value])
    ]);
}

// 只更新配置中的工作流引用。Shell 文本、输入参数和调试参数里的同名字符串保持原样。
function renameTask(config, from, to) {
    if (!Object.hasOwn(config.task || {}, from) || !to || Object.hasOwn(config.task, to)) {
        throw new Error('请填写不重复的任务名。');
    }
    const old = '@task:' + from, ref = '@task:' + to;
    const line = value => value === old ? ref : value?.uses === old ? { ...value, uses: ref } : value;
    function replace(value) {
        if (Array.isArray(value)) return value.map(line);
        if (value?.steps) return { ...value, steps: replace(value.steps) };
        return line(value);
    }
    const result = structuredClone(config);
    for (const name of builtins) if (result[name]) result[name] = replace(result[name]);
    result.task = Object.fromEntries(Object.entries(result.task)
        .map(([name, value]) => [name === from ? to : name, replace(value)]));
    if (result.testing?.prepare) result.testing.prepare = replace(result.testing.prepare);
    for (const options of [result.debug?.cpp, ...Object.values(result.debug?.targets || {})]) {
        if (options?.build) options.build = replace(options.build);
    }
    return result;
}

async function inspectDefinition(python, config, flow, values = {}, cwd) {
    const script = path.join(__dirname, 'bridge.py');
    const promise = execFile(python, ['-I', script, 'inspect-workflow'], { cwd, timeout: 10000, maxBuffer: 16 * 1024 * 1024 });
    promise.child.stdin.on('error', () => {});
    promise.child.stdin.end(JSON.stringify({ config, flow, values }));
    try {
        const { stdout } = await promise;
        return JSON.parse(stdout);
    } catch (error) {
        throw new Error(error.stderr?.trim() || '无法检查工作流，请检查 Python 和项目配置。');
    }
}

module.exports = { builtins, inspectPlan, withFlags, promptInputs, definitions, inspectDefinition, renameTask };
