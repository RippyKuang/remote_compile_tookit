'use strict';

const vscode = require('vscode');
const { window } = vscode;
const { splitArgs } = require('./core');

const cancel = Symbol('cancel');
const item = (label, value, description, detail) => ({ label, value, description, detail });
const divider = label => ({ label, kind: vscode.QuickPickItemKind.Separator });
const required = value => value.trim() ? undefined : '请填写此项。';
const host = value => /^(?:[\p{L}\p{N}_.][\p{L}\p{N}_.-]*@)?[\p{L}\p{N}_][\p{L}\p{N}_.-]*$/u.test(value.trim())
    ? undefined : '请输入 user@host 或 SSH 别名，端口单独填写。';
const number = (min, max) => value => !value || (/^\d+$/.test(value) && +value >= min && +value <= max)
    ? undefined : '请输入 ' + min + ' 到 ' + max + ' 之间的整数。';

async function pick(items, title, options = {}, token) {
    return window.showQuickPick(items, { title, matchOnDescription: true, matchOnDetail: true, ...options }, token);
}

// Esc 放弃当前编辑。所有更改先保留在本次调用的副本里，直到成功验证。
async function edit(fn) {
    try { return await fn(); }
    catch (error) { if (error !== cancel) throw error; }
}

async function choose(title, items, placeHolder) {
    const selected = await pick(items, title, { placeHolder });
    if (!selected) throw cancel;
    return selected.value;
}

async function text(title, value, prompt, validateInput, options = {}) {
    const result = await window.showInputBox({
        title, value: String(value ?? ''), prompt, validateInput, ignoreFocusOut: true, ...options
    });
    if (result === undefined) throw cancel;
    return result;
}

function toggle(title, current) {
    return choose(title, [true, false].map(value => item(value ? '开启' : '关闭', value, value === current ? '当前' : '')));
}

async function confirm(label, detail) {
    return !!(await pick([item('取消', false), item(label, true, undefined, detail)], label + '？'))?.value;
}

function checked(parse) {
    return input => {
        try { parse(input); }
        catch (error) { return error.message; }
    };
}

async function json(title, value, prompt = '输入 JSON，留空移除') {
    const parse = s => s.trim() ? JSON.parse(s) : undefined;
    return parse(await text(title, value == null ? '' : JSON.stringify(value), prompt, checked(parse)));
}

// 单行文字直接编辑。多行通过 JSON 字符串表示，以免输入框丢失换行或引号。
async function shell(title, value, prompt) {
    if (/[\r\n]/.test(value || '')) return json(title, value, '多行命令使用 JSON 字符串，换行写作 \\n');
    return text(title, value, prompt || '在远端项目目录执行的 Shell 命令', required);
}

async function list(title, values, example, { empty = true, blank = false } = {}) {
    const entries = [...(values || [])];
    while (true) {
        const choices = entries.map((s, i) => item(s || '空字符串', i, String(i + 1)));
        const actions = [item('添加一项…', 'add')];
        if (empty || entries.length) actions.push(item('完成', 'done'));
        const index = await choose(title, [...actions, ...choices], '选择条目修改或移除，完成后保存');
        if (index === 'done') return entries;
        if (index === 'add') {
            entries.push(await text(title, '', example, blank ? undefined : required));
            continue;
        }
        const action = await choose(title, [
            item('修改…', 'edit', entries[index]), item('移除', 'remove'),
            ...(index ? [item('上移', 'up')] : []),
            ...(index < entries.length - 1 ? [item('下移', 'down')] : [])
        ]);
        if (action === 'edit') entries[index] = await text(title, entries[index], example, blank ? undefined : required);
        else if (action === 'remove') entries.splice(index, 1);
        else entries.splice(index + (action === 'up' ? -1 : 1), 0, entries.splice(index, 1)[0]);
    }
}

async function request(title, { label, description, fields, parseArgs }, token) {
    if (!fields) {
        const answer = await pick([item('取消', false), item(label || '继续', true, undefined, description)],
            title, { placeHolder: description }, token);
        return answer?.value ? {} : undefined;
    }
    const values = Object.create(null);
    for (const [i, spec] of fields.entries()) {
        const name = spec.label || spec.key;
        const prompt = spec.description || description;
        const heading = fields.length > 1 ? title + ' (' + (i + 1) + '/' + fields.length + ')' : title;
        let value;
        if (spec.choices) {
            const options = spec.choices.map(v => item(v || '空字符串', v, v === spec.default ? '默认' : ''));
            options.sort((a, b) => Number(b.value === spec.default) - Number(a.value === spec.default));
            value = (await pick(options, heading + ' · ' + name, { placeHolder: prompt }, token))?.value;
        } else {
            value = await window.showInputBox({ title: heading + ' · ' + name, prompt, ignoreFocusOut: true,
                password: !!spec.secret, value: spec.secret ? undefined : spec.default, placeHolder: spec.placeholder,
                validateInput: parseArgs ? checked(splitArgs) : spec.required ? required : undefined }, token);
        }
        if (value === undefined) return;
        values[spec.key] = value;
    }
    return parseArgs ? splitArgs(values.args || '') : values;
}

module.exports = { item, divider, required, host, number, pick, choose, cancel, edit, text, toggle, confirm,
    checked, json, shell, list, request };
