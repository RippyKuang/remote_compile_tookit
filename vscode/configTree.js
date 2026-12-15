'use strict';

const { createHash } = require('node:crypto');
const vscode = require('vscode');
const { TreeItem, TreeItemCollapsibleState: State } = vscode;
const { readConfig, debugPrograms } = require('./core');
const { currentSource } = require('./debug');
const { definitions } = require('./workflow');
const { flowName, onOff, unpack, unpackDefinition, stepLabel } = require('./editWorkflow');

const signature = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const singleLine = text => String(text ?? '').replace(/[\r\n\t]+/g, ' ').trim();

function branch(folder, label, section, details = {}, description) {
    const row = new TreeItem(singleLine(label), State.Collapsed);
    row.section = section;
    row.folder = folder;
    row.settings = details;
    row.id = folder.uri.toString() + ':settings:' + JSON.stringify([section, details.flow, details.epoch]);
    if (description) row.description = singleLine(description);
    row.contextValue = section === 'flows' ? 'rctFlows' : section === 'debug' ? 'rctDebugGroup' : 'rctConfig';
    return row;
}

function workflowRow(folder, flow, definition, watching) {
    const { steps, meta } = unpackDefinition(definition);
    const custom = flow.startsWith('task:');
    const desc = [custom ? meta.description : flow, steps.length + ' 步'].filter(Boolean).join(' · ');
    const row = branch(folder, flowName(flow), 'flow', { flow }, desc);
    // 行本身只负责展开。运行按钮和右键菜单共用同一个项目、动作与任务名。
    row.action = custom ? 'task' : flow;
    if (custom) {
        row.taskName = flow.slice(5);
        row.contextValue = 'rctTask';
    } else if (flow === 'watch' && watching) row.contextValue = 'rctWatchingFlow';
    else if (['dev', 'run', 'test'].includes(flow)) row.contextValue = 'rctArgsFlow';
    else row.contextValue = 'rctFlow';
    return row;
}

function option(folder, label, description, data) {
    const row = new TreeItem(singleLine(label));
    row.folder = folder;
    row.settings = data;
    row.id = folder.uri.toString() + ':option:' + JSON.stringify([data.op, data.flow, data.index, data.name, data.language]);
    row.description = singleLine(description);
    row.tooltip = [label, description].filter(Boolean).join('\n');
    if (data.op === 'step') row.contextValue = 'rctStep';
    row.command = { command: 'rct.editSetting', title: row.label, arguments: [{ folder, settings: data }] };
    return row;
}

function programRow(folder, program, selected) {
    const { target, label, language } = program;
    const name = target || label;
    const detail = !label ? '请设置入口' : name !== label ? label : language === 'python' ? 'Python' : 'C/C++';
    const description = [detail, target && target === selected ? '默认' : ''].filter(Boolean).join(' · ');
    const row = option(folder, name, description, { op: 'target', name: target, language });
    row.tooltip = [name, detail, target ? '点击编辑程序' : '点击编辑该语言的默认值'].join('\n');
    if (label) {
        row.contextValue = 'rctDebugProgram';
        row.debugProgram = program;
    }
    return row;
}

async function settingsRows({ folder, section, settings }, selected, watching) {
    let config;
    try { config = await readConfig(folder.uri.fsPath); }
    catch { return [option(folder, '检查配置…', '读取失败', { op: 'raw' })]; }
    const row = (label, value, op, extra = {}) => option(folder, label, value, { op, ...extra });
    const group = (label, name, value) => branch(folder, label, name, {}, value);
    const count = list => (Array.isArray(list) ? list.length : 0) + ' 项';
    switch (section) {
        case 'config':
            return [
                group('服务器', 'server', config.remote_dir),
                group('同步与产物', 'sync'),
                row('测试发现…', config.testing?.framework || '自动', 'testing'),
                row('C/C++ 补全…', '', 'index'),
                row('插件偏好…', '', 'preferences')
            ];
        case 'server':
            return [
                row('SSH 地址', config.host, 'host'),
                row('远端目录', config.remote_dir, 'remote_dir'),
                row('SSH 端口', config.port || '默认', 'port'),
                row('编译历史', onOff(config.log_builds !== false), 'log_builds')
            ];
        case 'sync':
            return [
                row('传输压缩', onOff(config.compress), 'compress'),
                row('排除规则…', count(config.exclude), 'exclude'),
                row('下载产物…', count(config.artifacts), 'artifacts')
            ];
        case 'debug':
            try {
                return debugPrograms(config, { source: currentSource(folder), selected, tree: true })
                    .map(program => programRow(folder, program, selected));
            } catch (error) {
                return [row('检查配置…', error.message, 'raw')];
            }
        case 'flows':
            return Object.entries(definitions(config)).map(([flow, value]) => workflowRow(folder, flow, value, watching));
        case 'flow': {
            const { flow } = settings;
            const { steps, meta } = unpack(config, flow);
            const revision = signature({ steps, meta });
            const options = steps.map((line, index) => {
                const { label, description } = stepLabel(line);
                const node = row((index + 1) + '  ' + label, description, 'step', { flow, index, revision });
                node.tooltip = [label, description, '点击编辑，拖动调整顺序'].filter(Boolean).join('\n');
                return node;
            });
            const inputs = Object.keys(meta.inputs || {}).length;
            return [...options,
                row('添加步骤…', '', 'append', { flow, revision }),
                row('工作流设置…', inputs ? inputs + ' 个输入' : '', 'meta', { flow, revision }),
                row('预览执行计划…', '', 'preview', { flow })
            ];
        }
        default: return [];
    }
}

module.exports = { branch, option, settingsRows, signature };
