'use strict';

const vscode = require('vscode');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { promisify } = require('node:util');
const execFile = promisify(require('node:child_process').execFile);
const { inspectDefinition } = require('./workflow');
const { selectedTarget, selectTarget } = require('./debug');
const { chooseTarget, createTarget, editTarget, editIndex, editTesting, preferences } = require('./configure');
const { flowName, unpack, newTask, changeFlow } = require('./editWorkflow');
const { signature } = require('./configTree');
const ui = require('./quickInput');
const { workspace, window, commands } = vscode;
const filename = folder => path.join(folder.uri.fsPath, '.rct', 'config.json');
const mime = 'application/vnd.code.tree.rct.projects';

async function read(folder) {
    try { return await fs.readFile(filename(folder), 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}

// 在同一目录准备新文件，验证或写入失败时保留旧配置。
async function saveConfig(folder, before, raw) {
    const file = filename(folder);
    const changed = () => workspace.textDocuments.some(doc => doc.uri.fsPath === file && doc.isDirty);
    if (changed()) throw new Error('JSON 中有未保存的修改。请先保存再编辑。');
    const info = await fs.lstat(file);
    if (!info.isFile()) throw new Error('配置不是普通文件，已保留原文件。');
    const temp = path.join(path.dirname(file), '.edit-' + randomBytes(8).toString('hex'));
    try {
        await fs.writeFile(temp, raw, { flag: 'wx', mode: info.mode & 0o777 });
        if (changed() || await read(folder) !== before) throw new Error('配置刚刚被修改。保留了磁盘上的内容，请重新选择。');
        await fs.rename(temp, file);
    } finally {
        await fs.rm(temp, { force: true });
    }
}

async function preview(python, config, flow, folder) {
    const values = Object.create(null);
    while (true) {
        const plan = await inspectDefinition(python, config, flow, values, folder.uri.fsPath);
        const options = Object.entries(plan.inputs).map(([key, spec]) => ui.item(key, key,
            values[key] ?? spec.default ?? '运行时必填', spec.description));
        if (options.length) options.unshift(ui.divider('预览参数 · 选择后临时更改'));
        options.push(ui.divider('执行顺序 · ' + plan.steps.length + ' 步'));
        for (const [i, step] of plan.steps.entries()) {
            const notes = [
                !step.enabled && '输入不匹配，跳过', step.when === 'failure' && '失败时',
                step.when === 'always' && '始终执行', step.allow_failure && '允许失败',
                step.retry && '重试 ' + step.retry + ' 次', step.timeout && '超时 ' + step.timeout + ' 秒', step.cwd,
                ...step.changes.map(patterns => '监听 ' + patterns.join('、'))
            ].filter(Boolean);
            const detail = step.kind === 'pull' ? (step.paths || config.artifacts).join('、')
                : step.commands.map(([, command]) => command).join(' && ');
            options.push(ui.item((i + 1) + '  ' + step.name, null, notes.join(' · '), detail));
        }
        const name = await ui.choose(flowName(flow) + ' · 预览执行计划', options, '仅在本地预览，按 Esc 返回');
        if (!name) return;
        const spec = plan.inputs[name];
        const input = await ui.request('预览参数', { fields: [{ ...spec, key: name, default: values[name] ?? spec.default }] });
        if (input) Object.assign(values, input);
    }
}

class ConfigSidebar {
    constructor(context, settings, output, refresh, explorer, reportError) {
        this.context = context;
        this.settings = settings;
        this.output = output;
        this.refresh = refresh;
        this.explorer = explorer;
        this.reportError = reportError;
        this.dragMimeTypes = this.dropMimeTypes = [mime];
        this.auth = Promise.resolve();
    }

    pick(_folder, items, title, options = {}) {
        return ui.pick(items, title, { placeHolder: options.description || '输入名称筛选' });
    }

    request(folder, title, data, socket) {
        if (!socket) return ui.request(title, data);
        // 同一时刻只显示一个认证框，连接关闭后自动撤销。口令仅返回给当前 SSH。
        const prompt = async () => {
            if (socket.destroyed) return;
            const source = new vscode.CancellationTokenSource();
            const abort = () => source.cancel();
            socket.once('close', abort);
            try { return await ui.request(folder.name + ' · ' + title, data, source.token); }
            finally { socket.off('close', abort); source.dispose(); }
        };
        const answer = this.auth.then(prompt);
        this.auth = answer.then(() => {}, () => {});
        return answer;
    }

    async focus(folder, section, flow) {
        await commands.executeCommand('rct.projects.focus');
        await this.explorer.reveal(this.view, folder, section, flow);
    }

    close() {
        this.explorer.epoch++;
        this.refresh();
    }

    async init(folder, ccache) {
        const host = (await ui.text('初始化项目 · SSH 地址', '', '输入 user@host 或 SSH 别名', ui.host)).trim();
        const directory = (await ui.text('远端项目目录', '~/rct/' + folder.name, '首次上传时创建目录', ui.required)).trim();
        const port = await ui.text('SSH 端口', '', '留空沿用 SSH 设置', ui.number(1, 65535));
        const cache = ccache || await ui.choose('初始化项目 · 构建模板', [
            ui.item('CMake', false, '默认'), ui.item('CMake + ccache', true, '启用编译缓存')
        ]);
        const argv = ['-I', this.context.asAbsolutePath('rct'), 'init', '--host', host, '--remote-dir', directory];
        if (port) argv.push('--port', port);
        if (cache) argv.push('--ccache');
        const result = await execFile(this.settings(folder).python, argv, { cwd: folder.uri.fsPath, timeout: 10000 });
        this.output.append(result.stdout);
        this.refresh();
    }

    edit(folder, options) {
        return ui.edit(() => this.configure(folder, options));
    }

    async configure(folder, options) {
        if (!workspace.isTrusted || !workspace.workspaceFolders?.some(f => f.uri.fsPath === folder.uri.fsPath)) return;
        let { op, flow, revision } = options;
        if (op === 'preferences') {
            await preferences(folder);
            return this.refresh();
        }
        let raw = await read(folder);
        let firstTask;
        if (raw === null) {
            if (op === 'newTask') {
                firstTask = {};
                await newTask(firstTask);
            }
            await this.init(folder, options.ccache);
            if (!firstTask) return;
            raw = await read(folder);
        } else if (op === 'init') return this.focus(folder, 'config');
        const python = this.settings(folder).python;
        const selected = selectedTarget(this.context, folder);
        let config, focus;
        if (op === 'raw') {
            const source = raw.replace(/[\r\n]+/g, ' ');
            const input = await ui.text('修正项目配置', source, '输入完整的 JSON 对象，Esc 取消', ui.checked(JSON.parse));
            config = JSON.parse(input);
        } else config = JSON.parse(raw);
        if (op === 'selectTarget') {
            await selectTarget(this.context, folder, await chooseTarget(config, selected));
            return this.refresh();
        }
        if (op === 'preview') return preview(python, config, flow, folder);
        if (flow) {
            if (revision && revision !== signature(unpack(config, flow))) {
                this.refresh();
                throw new Error('步骤顺序或内容已变化，请重新选择。');
            }
            ({ config, focus } = await changeFlow(config, options));
        } else if (firstTask) {
            const name = Object.keys(firstTask.task)[0];
            if (Object.hasOwn(config.task, name)) throw new Error('任务名 ' + name + ' 已存在，请换个名称。');
            config.task = { ...config.task, ...firstTask.task };
            focus = 'task:' + name;
        } else if (op === 'newTask') focus = await newTask(config);
        else if (op === 'createTarget') await createTarget(folder, config);
        else if (op === 'target' || op === 'debugDefaults') {
            const name = await editTarget(config, options, selected);
            if (name !== undefined) {
                await selectTarget(this.context, folder, name);
                return this.refresh();
            }
        } else if (op === 'host' || op === 'remote_dir') {
            config[op] = (await ui.text(op === 'host' ? 'SSH 地址' : '远端目录', config[op],
                op === 'host' ? 'user@host 或 SSH 别名' : '例如 ~/rct/' + folder.name, op === 'host' ? ui.host : ui.required)).trim();
        } else if (op === 'port') {
            const port = await ui.text('SSH 端口', config.port, '留空沿用 SSH 设置', ui.number(1, 65535));
            config.port = port ? Number(port) : null;
        } else if (op === 'compress' || op === 'log_builds') {
            config[op] = await ui.toggle(op === 'compress' ? '传输压缩' : '保存编译历史', config[op] ?? true);
        } else if (op === 'exclude' || op === 'artifacts') {
            const exclude = op === 'exclude';
            config[op] = await ui.list(exclude ? '排除规则' : '下载产物', config[op],
                exclude ? '例如 /build/ 或 *.tmp' : '相对于远端项目目录的路径', { empty: exclude });
        } else if (op === 'index') await editIndex(config);
        else if (op === 'testing') await editTesting(config);
        else if (op !== 'raw') throw new Error('未知配置项。');
        await inspectDefinition(python, config, null, {}, folder.uri.fsPath);
        const indent = raw.match(/\n([ \t]+)"/)?.[1] || '  ';
        const next = (JSON.stringify(config, null, indent) + '\n').replace(/\n/g, raw.includes('\r\n') ? '\r\n' : '\n');
        if (next !== raw) await saveConfig(folder, raw, next);
        if (selected && !Object.hasOwn(config.debug?.targets || {}, selected)) await selectTarget(this.context, folder, '');
        this.refresh();
        window.setStatusBarMessage('已保存 ' + folder.name + ' 的项目配置', 2000);
        if (focus) await this.focus(folder, 'flows', focus);
        if (op === 'createTarget') await this.focus(folder, 'debug');
    }

    handleDrag(rows, transfer) {
        const [row] = rows;
        if (rows.length === 1 && row.settings?.op === 'step') {
            transfer.set(mime, new vscode.DataTransferItem({ root: row.folder.uri.fsPath, step: row.settings }));
        }
    }

    async handleDrop(row, transfer, token) {
        const source = transfer.get(mime)?.value;
        const destination = row?.settings;
        if (!source || token.isCancellationRequested || destination?.op !== 'step' ||
            source.root !== row.folder.uri.fsPath || source.step.flow !== destination.flow ||
            source.step.revision !== destination.revision) return;
        await this.edit(row.folder, { ...source.step, op: 'move', to: destination.index }).catch(this.reportError);
    }
}

module.exports = { ConfigSidebar, saveConfig };
