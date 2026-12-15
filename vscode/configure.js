'use strict';

const vscode = require('vscode');
const path = require('node:path');
const { runProgram, targetsFor } = require('./core');
const { newProgramPath } = require('./debug');
const { item, choose, divider, confirm, text, toggle, required, pick, list, json, shell, cancel } = require('./quickInput');
const { labels } = require('./explorer');
const { onOff, values, words, set } = require('./editWorkflow');
const manifest = require('../package.json');

const languageName = lang => lang === 'python' ? 'Python' : 'C/C++';

async function chooseTarget(config, selected) {
    const entries = Object.entries(targetsFor(config)).map(([name, options]) => item(name, name,
        [name === selected ? '默认' : '', languageName(options.language), options.program].filter(Boolean).join(' · ')));
    return choose('设置默认调试目标', [
        item('根据当前文件选择', '', selected ? undefined : '默认'), ...entries
    ]);
}

async function createTarget(folder, config) {
    const targets = targetsFor(config);
    const program = await newProgramPath(folder, config);
    if (!program) throw cancel;
    const language = program.endsWith('.py') ? 'python' : 'cpp';
    const basename = path.posix.basename(program);
    const initial = Object.hasOwn(targets, basename) ? '' : basename;
    const name = (await text('调试程序名称', initial, program + ' · ' + languageName(language), value =>
        required(value) || (Object.hasOwn(targets, value.trim()) ? '名称已存在。' : undefined))).trim();
    const options = { language };
    // 自动识别的 CMake 入口继续跟随 run，保留独立的 Debug 构建和参数。
    if (language === 'python' || config.debug?.cpp?.program || program !== runProgram(config.run).cpp) {
        options.program = program;
    }
    config.debug = { ...config.debug, targets: { ...targets, [name]: options } };
}

async function prepare(config, context, selected) {
    const testing = context === '测试';
    const tasks = Object.keys(config.task || {});
    const choice = await choose(context + '前的工作流', [
        item('恢复默认', 'default'),
        ...(testing ? [item('跳过准备步骤', 'skip')] : []),
        item('远程命令…', 'command'), item('编辑工作流 JSON…', 'json'),
        ...(tasks.length ? [divider('引用任务'), ...tasks.map(name => item(name, '@task:' + name))] : [])
    ]);
    if (choice === 'default') return;
    if (choice === 'skip') return false;
    if (choice === 'json') return json('准备工作流', selected, '输入命令、步骤数组或工作流对象');
    if (choice === 'command') return shell(context + '前的命令', typeof selected === 'string' ? selected : '');
    return choice;
}

async function editTarget(config, { name, language }, selected) {
    const debug = config.debug ||= {};
    if (!name && !language) {
        language = await choose('调试默认值', ['python', 'cpp'].map(lang =>
            item(languageName(lang), lang, debug[lang]?.program)));
    }
    if (name && !Object.hasOwn(targetsFor(config), name)) throw new Error('调试程序已变化，请刷新项目。');
    const options = name ? debug.targets[name] : (debug[language] ||= {});
    const lang = name ? options.language : language;
    const python = lang === 'python';
    const defaults = name && debug[lang] || {};
    const title = name || languageName(lang) + ' 默认值';
    const choice = await choose(title, [
        item('程序参数…', 'args', options.args ? words(options.args) || '无参数' : '默认'),
        item('入口文件…', 'program', options.program || defaults.program || (python ? '当前文件' : '从 run 推断')),
        item('工作目录…', 'cwd', options.cwd || defaults.cwd || '项目根目录'),
        item('在入口处暂停…', 'stopAtEntry', options.stopAtEntry == null ? '默认' : onOff(options.stopAtEntry)),
        ...(python ? [item('远端 Python 解释器…', 'interpreter', options.interpreter || defaults.interpreter || 'python3')]
            : [item('GDB…', 'gdb', options.gdb || defaults.gdb || 'gdb'), item('调试前编译…', 'build', options.build ? '已设置' : '默认')]),
        ...(name ? [item(name === selected ? '取消默认' : '设为默认', 'select', languageName(lang)),
            item('移除调试程序…', 'remove')] : [])
    ]);
    if (choice === 'select') return name === selected ? '' : name;
    if (choice === 'remove') {
        if (!await confirm('移除调试配置 ' + name)) throw cancel;
        delete debug.targets[name];
    } else if (choice === 'args') {
        const args = await values('程序参数', options.args);
        set(options, 'args', args?.length ? args : await choose('空参数', [
            item('沿用默认参数', undefined), item('明确传递空参数列表', [])
        ]));
    } else if (choice === 'stopAtEntry') {
        set(options, choice, await choose('在入口处暂停', [item('沿用默认值', undefined), item('暂停', true), item('继续运行', false)]));
    } else if (choice === 'build') set(options, choice, await prepare(config, '调试', options.build));
    else {
        const prompt = { cwd: '项目内工作目录', program: '项目内入口文件', interpreter: '远端 Python 路径', gdb: '远端 GDB 命令名或绝对路径' };
        set(options, choice, (await text(title, options[choice], prompt[choice] + '，留空恢复默认')).trim());
    }
}

async function editIndex(config) {
    const index = config.index ||= {};
    const key = await choose('C/C++ 补全', [
        item('编译数据库…', 'database', index.database || 'build/compile_commands.json'),
        item('生成的头文件目录…', 'headers', index.headers ? index.headers.join(', ') || '已停用' : '自动')
    ]);
    if (key === 'database') set(index, key, (await text('编译数据库', index.database, '例如 build/compile_commands.json，留空恢复默认')).trim());
    else {
        const option = await choose('头文件目录', [
            item('自动', 'auto', '扫描编译数据库所在的构建目录'), item('指定目录…', 'edit'), item('不下载头文件', 'none')
        ]);
        set(index, key, option === 'auto' ? undefined : option === 'none' ? []
            : await list('头文件目录', index.headers, '例如 build/include'));
    }
}

async function editTesting(config) {
    const testing = config.testing ||= {};
    const key = await choose('测试发现', [
        item('测试框架…', 'framework', testing.framework || '自动'),
        item('测试目录…', 'directory', testing.directory || '默认'),
        item('远端 Python 解释器…', 'interpreter', testing.interpreter || '沿用调试设置'),
        item('运行前准备…', 'prepare', testing.prepare === false ? '停用' : testing.prepare ? '自定义' : '默认')
    ], '用于 VS Code 测试面板');
    if (key === 'framework') testing[key] = await choose('测试框架', [
        item('自动选择', 'auto'), item('pytest', 'pytest'), item('CTest', 'ctest')
    ]);
    else if (key === 'prepare') set(testing, key, await prepare(config, '测试', testing.prepare));
    else set(testing, key, (await text('测试发现', testing[key], key === 'directory'
        ? '相对项目根目录，CTest 默认为 build，pytest 默认为 .' : '填写装有 pytest 的远端解释器路径，留空恢复默认')).trim());
}

async function preferences(folder) {
    const prefs = vscode.workspace.getConfiguration('rct', folder.uri);
    const fields = manifest.contributes.configuration.properties;
    const get = key => prefs.get(key, fields['rct.' + key].default);
    const actions = get('quickActions'), title = id => labels[id]?.[0] || id;
    const saveOptions = { always: '自动保存本项目', prompt: '每次询问', never: '使用磁盘上的文件' };
    const key = await choose('插件偏好', [
        item('常用操作…', 'quickActions', actions.map(title).join('、')),
        item('调整常用操作顺序…', 'order'),
        item('运行前保存…', 'saveBeforeRun', saveOptions[get('saveBeforeRun')]),
        item('显示各阶段耗时…', 'showStats', onOff(get('showStats'))),
        item('监听选项…', 'watchOptions', get('watchOptions').join(' ')),
        divider('本机用户设置'), item('本机 Python…', 'pythonPath', get('pythonPath'))
    ]);
    let value;
    if (key === 'quickActions' || key === 'watchOptions') {
        const quick = key === 'quickActions';
        const names = { '--initial': '启动时立即执行', '--run': '编译后运行', '--pull': '编译后下载产物',
            '--no-tty': '非交互运行', '--cancel-on-save': '保存时取消旧编译', '--rsync-only': '仅用 rsync 上传' };
        const selected = get(key);
        const keys = [...new Set([...selected, ...fields['rct.' + key].items.enum])];
        const items = keys.map(id => ({ label: quick ? title(id) : names[id], description: id, id, picked: selected.includes(id) }));
        const picked = await pick(items, quick ? '常用操作 · 选择 1 到 5 项' : '监听选项', { canPickMany: true });
        if (!picked) throw cancel;
        value = picked.map(i => i.id);
        if (quick && (!value.length || value.length > 5)) throw new Error('常用操作应为 1 到 5 项。');
        if (value.includes('--cancel-on-save') && value.includes('--rsync-only')) throw new Error('保存时取消旧编译与仅用 rsync 不能同时开启。');
    } else if (key === 'order') {
        const id = await choose('选择要移动的操作', actions.map(k => item(title(k), k)));
        const pos = await choose('移动到', actions.map((k, i) => item('第 ' + (i + 1) + ' 项', i, title(k))));
        value = actions.filter(k => k !== id);
        value.splice(pos, 0, id);
    } else if (key === 'saveBeforeRun') value = await choose('运行前保存', Object.entries(saveOptions).map(([k, v]) => item(v, k)));
    else if (key === 'showStats') value = await toggle('显示各阶段耗时', get(key));
    else value = await text('本机 Python', get('pythonPath'), '本机用户设置，应用于所有工作区。只填解释器路径或命令名', required);
    const target = key === 'pythonPath' ? vscode.ConfigurationTarget.Global : vscode.ConfigurationTarget.WorkspaceFolder;
    await prefs.update(key === 'order' ? 'quickActions' : key, value, target);
}

module.exports = { chooseTarget, createTarget, editTarget, editIndex, editTesting, preferences };
