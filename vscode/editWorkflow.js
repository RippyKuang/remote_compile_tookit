'use strict';

const { definitions, renameTask } = require('./workflow');
const { splitArgs } = require('./core');
const { item, divider, choose, required, number, cancel, text, toggle, confirm, json, checked, shell, list } = require('./quickInput');

const names = { dev: '开发', watch: '监听保存', build: '编译', run: '运行', test: '测试',
    push: '上传源码', pull: '下载产物', index: '同步代码补全' };
const whenNames = { success: '前序成功时', failure: '失败时', always: '始终执行' };
const flowName = key => key.startsWith('task:') ? key.slice(5) : names[key] || key;
const onOff = enabled => enabled ? '开启' : '关闭';
const summary = values => Object.keys(values || {}).join(', ') || '未设置';
const count = values => values?.length ? values.length + ' 项' : '默认';
const literal = value => typeof value === 'string' && value.startsWith('@') ? '@' + value : value;

function unpack(config, flow) {
    return unpackDefinition(definitions(config)[flow]);
}

function unpackDefinition(definition) {
    const { steps, ...meta } = definition && typeof definition === 'object' && !Array.isArray(definition)
        ? definition : { steps: definition };
    return { steps: Array.isArray(steps) ? [...steps] : typeof steps === 'string' ? [steps] : [], meta };
}

function stepInfo(line) {
    if (typeof line !== 'string') return line;
    return /^@[^@]/.test(line) ? { uses: line } : { run: line.replace(/^@@/, '@') };
}

function stepLabel(line) {
    const step = stepInfo(line);
    const ref = step.uses && flowName(step.uses.slice(1));
    const label = step.name || ref || step.run;
    const notes = [];
    if (step.when && step.when !== 'success') notes.push(whenNames[step.when]);
    if (step.timeout) notes.push(step.timeout + 's');
    if (step.retry) notes.push('重试 ' + step.retry + ' 次');
    if (step.allow_failure) notes.push('允许失败');
    if (step.if || step.changes) notes.push('有条件');
    if (step.matrix) notes.push(Object.values(step.matrix).reduce((n, values) => n * values.length, 1) + ' 组');
    return { label, description: [...notes, step.uses || (step.name && step.run)].filter(Boolean).join(' · ') };
}

async function taskName(config, initial = '') {
    return (await text(initial ? '修改任务名' : '新建任务', initial,
        initial ? '同时更新本项目配置中的工作流引用' : '输入任务名称', value => {
            const name = value.trim();
            if (!/^[\p{L}\p{N}_][\p{L}\p{N}_.-]*$/u.test(name)) return '使用字母、数字或下划线开头，后续还可以包含 . 和 -。';
            if (name !== initial && Object.hasOwn(config.task || {}, name)) return '任务名已存在。';
        })).trim();
}

async function newTask(config) {
    const name = await taskName(config);
    const existing = Object.keys(config.task || {});
    const copy = existing.length ? await choose('新建任务 · ' + name, [
        item('输入远程命令…', ''), divider('复制现有任务'), ...existing.map(key => item(key, key))
    ]) : '';
    const value = copy ? config.task[copy] : [literal(await shell(name))];
    config.task = { ...config.task, [name]: value };
    return 'task:' + name;
}

function set(obj, key, value) {
    if (value === undefined || value === '') delete obj[key];
    else obj[key] = value;
}

function words(values) {
    return (values || []).map(s => String(s) && !/[\s"'\\]/.test(s) ? String(s) : JSON.stringify(String(s))).join(' ');
}

async function values(title, old) {
    const prev = words(old);
    const result = await text(title, prev, '多项用空格分开，含空格的值用引号包裹', checked(splitArgs));
    return result === prev ? old : splitArgs(result);
}

// 参数、环境、条件和矩阵均通过原生选择框逐项修改。
async function mapping(title, data, kind, known = []) {
    const map = { ...data };
    const options = Object.entries(map).map(([key, value]) => item(key, key,
        typeof value === 'object' ? JSON.stringify(value) : String(value)));
    const available = known.filter(key => !Object.hasOwn(map, key));
    if (!known.length || available.length) options.unshift(item('添加…', ''));
    const selected = await choose(title, options);
    const key = selected || (available.length ? await choose('选择参数', available.map(k => item(k, k)))
        : await text('名称', '', '使用英文字母、数字和下划线', name => {
            if (!/^[A-Za-z_]\w*$/.test(name)) return '名称不能以数字开头。';
            if (Object.hasOwn(map, name)) return '名称已存在。';
        }));
    const old = map[key];
    const input = kind === 'inputs';
    const optionsForKey = [
        item(input ? '修改默认值…' : '修改值…', 'edit'),
        ...(input ? [item('可选值…', 'choices'), item('提示文字…', 'description')] : []),
        item('移除', 'remove')
    ];
    const op = selected ? await choose(title + ' · ' + key, optionsForKey) : 'edit';
    if (op === 'remove') delete map[key];
    else {
        let value;
        if (input) {
            const spec = typeof old === 'object' ? { ...old } : old === undefined ? {} : { default: old };
            if (op === 'choices') {
                const choices = await values('可选值 · ' + key, spec.choices);
                set(spec, 'choices', choices?.length ? choices : undefined);
            } else if (op === 'description') set(spec, 'description', await text(key, spec.description, '输入时显示的提示'));
            else {
                const next = await text('默认值 · ' + key, spec.default, '留空表示运行时必填。使用 "$RCT_INPUT_' + key.toUpperCase() + '" 读取');
                if (next !== String(spec.default ?? '')) set(spec, 'default', next);
            }
            value = spec;
        } else if (kind === 'matrix') {
            value = await values('参数取值 · "$RCT_MATRIX_' + key.toUpperCase() + '"', old);
            if (!value?.length) throw cancel;
        } else value = await text(title + ' · ' + key, old, '输入值');
        Object.defineProperty(map, key, { value, enumerable: true, configurable: true });
    }
    return Object.keys(map).length ? map : undefined;
}

async function stepType(config, flow, current) {
    const keys = Object.keys(definitions(config)).filter(k => k !== flow);
    const ref = key => item(flowName(key), '@' + key, '@' + key);
    const type = await choose('选择步骤', [
        item('远程 Shell 命令…', 'run'),
        ...['push', 'pull', 'index'].map(ref), divider('内置工作流'),
        ...keys.filter(k => !k.startsWith('task:')).map(ref),
        ...(keys.some(k => k.startsWith('task:')) ? [divider('自定义任务'), ...keys.filter(k => k.startsWith('task:')).map(ref)] : [])
    ]);
    return type === 'run' ? literal(await shell('远程命令', current?.run)) : type;
}

async function editStep(config, flow, steps, meta, index) {
    const original = steps[index];
    const step = { ...stepInfo(original) };
    const run = !!step.run;
    const transfer = ['@push', '@pull', '@index'].includes(step.uses);
    const policy = run || transfer;
    const linked = !policy && unpack(config, step.uses.slice(1)).meta.inputs;
    const title = flowName(flow) + ' · 第 ' + (index + 1) + ' 步';
    let op = await choose(title, [
        item(run ? '修改命令…' : '更换引用…', run ? 'run' : 'replace', step.run || step.uses),
        item('步骤选项…', 'options', run ? '条件、参数、超时与重试' : '执行条件与参数'),
        ...(index ? [item('上移', 'up')] : []),
        ...(index < steps.length - 1 ? [item('下移', 'down')] : []),
        item('复制步骤', 'copy'), item('插入下一步…', 'insert'),
        ...(run ? [item('更换步骤类型…', 'replace')] : []),
        ...(steps.length > 1 ? [item('移除此步…', 'remove')] : [])
    ]);
    if (op === 'options') op = await choose(title + ' · 步骤选项', [
        item('显示名称…', 'name', step.name),
        ...(step.uses === '@pull' ? [item('下载路径…', 'paths', count(step.paths))] : []),
        ...(linked ? [item('给子任务传参…', 'with', summary(step.with))] : []),
        ...(policy ? [item('执行时机…', 'when', whenNames[step.when || 'success']),
            item('允许失败…', 'allow_failure', onOff(step.allow_failure))] : []),
        ...(meta.inputs ? [item('输入条件…', 'if', summary(step.if))] : []),
        item('匹配变化的文件…', 'changes', count(step.changes)),
        ...(!transfer ? [item('环境变量…', 'env', summary(step.env))] : []),
        ...(run ? [
            item('工作目录…', 'cwd', step.cwd || '项目根目录'),
            item('超时（秒）…', 'timeout', String(step.timeout || '不限')),
            item('重试次数…', 'retry', String(step.retry || 0)),
            ...(step.retry ? [item('重试间隔（秒）…', 'retry_delay', String(step.retry_delay ?? 1))] : []),
            item('接收命令行参数…', 'args', onOff(step.args)), item('多组参数…', 'matrix', summary(step.matrix))
        ] : []),
        divider('高级'), item('编辑步骤 JSON…', 'json'),
        ...(typeof original === 'object' ? [item('还原为普通步骤…', 'simple')] : [])
    ], typeof original === 'string' && run ? '添加步骤选项后，命令会在独立 Shell 中执行' : title);
    if (op === 'up' || op === 'down') {
        steps.splice(index + (op === 'up' ? -1 : 1), 0, steps.splice(index, 1)[0]);
        return;
    }
    if (op === 'copy' || op === 'insert') {
        steps.splice(index + 1, 0, op === 'copy' ? original : await stepType(config, flow));
        return;
    }
    if (op === 'remove') {
        if (!await confirm('移除第 ' + (index + 1) + ' 步', step.name || step.run || step.uses)) throw cancel;
        steps.splice(index, 1);
        return;
    }
    if (op === 'run') {
        const command = await shell(title, step.run);
        steps[index] = typeof original === 'string' ? literal(command) : { ...step, run: command };
        return;
    }
    if (op === 'replace' || op === 'simple') {
        const next = op === 'replace' ? await stepType(config, flow, step) : step.uses || literal(step.run);
        if (typeof original === 'object' && !await confirm('清除原步骤选项并替换', next)) throw cancel;
        steps[index] = next;
        return;
    }
    if (op === 'json') {
        steps[index] = await json(title, original, '填写单个步骤的 JSON');
        return;
    }
    if (op === 'name' || op === 'cwd') set(step, op, await text(title, step[op],
        op === 'name' ? '步骤显示名称，留空自动选择' : '相对于远程项目根目录的路径'));
    if (op === 'when') set(step, op, await choose('执行时机', Object.entries(whenNames).map(([k, v]) => item(v, k))));
    if (op === 'allow_failure' || op === 'args') set(step, op, await toggle(op === 'args' ? '接收命令行参数' : '允许失败', !!step[op]));
    if (['retry', 'retry_delay', 'timeout'].includes(op)) {
        const [label, min, max] = { retry: ['重试次数', 0, 10], retry_delay: ['重试间隔（秒）', 0, 300],
            timeout: ['超时（秒）', 1, 604800] }[op];
        const value = await text(label, step[op], min + ' 到 ' + max + '，留空恢复默认', number(min, max));
        set(step, op, value ? Number(value) : undefined);
        if (!step.retry) delete step.retry_delay;
    }
    if (op === 'paths' || op === 'changes') {
        const paths = await list(op === 'paths' ? '下载路径' : '监听时匹配的文件', step[op],
            op === 'paths' ? '相对于远端项目目录的路径' : '例如 src/*.cpp');
        set(step, op, paths.length ? paths : undefined);
    }
    if (['if', 'env', 'with', 'matrix'].includes(op)) {
        const key = { if: '输入条件', env: '环境变量', with: '给子任务传参', matrix: '多组参数' }[op];
        const known = op === 'if' ? meta.inputs : op === 'with' ? linked : undefined;
        set(step, op, await mapping(key, step[op], op, Object.keys(known || {})));
    }
    steps[index] = step;
}

async function changeFlow(config, { flow, op, index, to }) {
    const { steps, meta } = unpack(config, flow);
    const task = flow.startsWith('task:');
    if (op === 'move') {
        if (index === to || steps[index] === undefined || steps[to] === undefined) throw cancel;
        steps.splice(to, 0, steps.splice(index, 1)[0]);
    }
    if (op === 'step') await editStep(config, flow, steps, meta, index);
    if (op === 'append') steps.push(await stepType(config, flow));
    if (op === 'meta') {
        const choice = await choose(flowName(flow) + ' · 工作流设置', [
            item('输入参数…', 'inputs', summary(meta.inputs)), item('环境变量…', 'env', summary(meta.env)),
            item('说明…', 'description', meta.description),
            ...(task ? [item('修改任务名…', 'rename'), item('移除任务…', 'remove')] : [])
        ]);
        if (choice === 'rename') {
            const from = flowName(flow), to = await taskName(config, from);
            if (from === to) throw cancel;
            return { config: renameTask(config, from, to), focus: 'task:' + to };
        }
        if (choice === 'remove') {
            if (!await confirm('移除任务 ' + flowName(flow))) throw cancel;
            delete config.task[flowName(flow)];
            return { config };
        }
        if (choice === 'description') set(meta, choice, await text('工作流说明', meta.description, '留空移除'));
        else set(meta, choice, await mapping(choice === 'env' ? '环境变量' : '输入参数', meta[choice], choice));
    }
    const definition = Object.keys(meta).length ? { ...meta, steps } : steps;
    if (task) config.task[flowName(flow)] = definition;
    else config[flow] = definition;
    return { config };
}

module.exports = { names, flowName, onOff, unpack, unpackDefinition, stepLabel, newTask, changeFlow, words, values, set };
