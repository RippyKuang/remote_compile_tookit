'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const manifest = require('../package.json');
const schema = require('../vscode/config.schema.json');
const { actions, commandLine, isPreview, splitArgs, debugPrograms, readProject, recentLogs } = require('../vscode/core');
const { inspectPlan, withFlags, inspectDefinition, promptInputs, definitions, renameTask } = require('../vscode/workflow');

async function project(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rct test '));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    return root;
}

function cli(cwd, ...args) {
    return execFileSync('python3', ['-I', path.resolve(__dirname, '../rct'), ...args],
        { cwd, encoding: 'utf8', timeout: 5000 });
}

test('插件清单与内置 CLI 的版本、子命令和入口一致', () => {
    const { commands, taskDefinitions } = manifest.contributes;
    const registered = new Set(commands.map(c => c.command));
    assert.equal(cli(__dirname, '--version').trim(), 'rct ' + manifest.version);
    assert.ok(manifest.files.includes('rct'));
    for (const action of Object.keys(actions)) assert.ok(registered.has('rct.' + action), action);
    const supported = taskDefinitions[0].properties.action.enum;
    assert.deepEqual(new Set(Object.values(actions).map(argv => argv[0])), new Set(supported));
    const help = cli(__dirname, '--help');
    for (const action of supported) assert.match(help, new RegExp('\\b' + action + '\\b'));
});

test('调试与工作流分组只显示加号，行内只显示运行或停止，其他操作放进右键', () => {
    const { commands, menus } = manifest.contributes;
    const icons = new Map(commands.map(command => [command.command, command.icon]));
    const actionsFor = (context, inline = true) => menus['view/item/context'].filter(item => {
        const pattern = item.when.match(/viewItem =~ \/(.+)\/$/);
        return item.group.startsWith('inline') === inline && (pattern ? new RegExp(pattern[1]).test(context)
            : item.when.endsWith('viewItem == ' + context));
    }).map(item => item.command);
    assert.equal(icons.get('rct.newTask'), '$(add)');
    assert.equal(icons.get('rct.runWorkflow'), '$(play)');
    assert.deepEqual(actionsFor('rctFlows'), ['rct.newTask']);
    assert.equal(icons.get('rct.addDebugProgram'), '$(add)');
    assert.equal(icons.get('rct.startDebugProgram'), '$(play)');
    assert.deepEqual(actionsFor('rctDebugGroup'), ['rct.addDebugProgram']);
    assert.deepEqual(actionsFor('rctDebugGroup', false), ['rct.debugDefaults']);
    assert.deepEqual(actionsFor('rctDebugProgram'), ['rct.startDebugProgram']);
    assert.deepEqual(actionsFor('rctJobs'), ['rct.background', 'rct.refreshJobs']);
    assert.deepEqual(actionsFor('rctJobsReadOnly'), ['rct.refreshJobs']);
    assert.equal(icons.get('rct.background'), '$(add)');
    assert.equal(icons.get('rct.refreshJobs'), '$(refresh)');
    for (const context of ['rctTask', 'rctFlow', 'rctArgsFlow']) {
        assert.deepEqual(actionsFor(context), ['rct.runWorkflow']);
    }
    assert.deepEqual(actionsFor('rctWatchingFlow'), ['rct.stopWatch']);
    assert.deepEqual(actionsFor('rctTask', false), ['rct.plan', 'rct.runWithArgs', 'rct.background']);
    assert.deepEqual(actionsFor('rctArgsFlow', false), ['rct.plan', 'rct.runWithArgs']);
    assert.deepEqual(actionsFor('rctFlow', false), ['rct.plan']);
    for (const context of ['rctTasks', 'rctStep', 'rctDebug']) assert.deepEqual(actionsFor(context), []);
});

test('调试列表按程序去重，保留不同命名配置和默认目标', () => {
    const config = { run: "'./build/my app' --verbose", debug: {
        python: { program: 'train.py' },
        targets: {
            训练: { language: 'python', args: ['--train'] },
            验证: { language: 'python', program: './train.py', args: ['--eval'] }
        }
    } };
    const choices = debugPrograms(config, { source: 'utils/eval.py', scripts: ['train.py', 'main.py'], selected: '验证' });
    assert.deepEqual(choices.map(item => [item.label, item.target]), [
        ['train.py', '验证'], ['utils/eval.py', ''], ['train.py', '训练'], ['build/my app', ''], ['main.py', '']
    ]);
    assert.equal(choices[1].source, 'utils/eval.py');
    assert.equal(debugPrograms(config, { source: 'src/main.cpp' })[0].label, 'build/my app');
    assert.equal(debugPrograms(config, { source: 'src/main.cpp', selected: '训练' })[0].target, '训练');
    assert.equal(choices[3].language, 'cpp');
    assert.equal(choices[3].program, undefined, '自动推断的 CMake 入口不能覆盖 Debug 构建目录');
});

test('调试入口只识别简单的项目内程序，不把复杂 Shell、Python 解释器或父目录当作程序', () => {
    const programs = run => debugPrograms({ run }).map(item => [item.language, item.label]);
    assert.deepEqual(programs(['./build/sample 41']), [['cpp', 'build/sample']]);
    assert.deepEqual(programs('python3 -u src/demo.py'), [['python', 'src/demo.py']]);
    assert.deepEqual(programs('.venv/bin/python3 train.py'), [['python', 'train.py']]);
    for (const run of [undefined, './demo | tee log', 'echo hi', './a && ./b', "'./a", '@task:test',
        ['@push', './demo'], '../other/demo', '/usr/bin/demo', '.venv/bin/python -c "print(1)"']) {
        assert.deepEqual(programs(run), []);
    }
    assert.deepEqual(debugPrograms({ debug: { cpp: { program: 'demo' } } }, { source: 'app.cpp' })
        .map(option => option.label), ['demo']);
});

test('调试树只列出保存的配置和可推断的入口，未配置完整的程序仍可编辑', () => {
    const project = { run: './build/demo', debug: { targets: {
        训练: { language: 'python', program: 'train.py' }, 验证: { language: 'python', program: 'train.py' },
        仿真: { language: 'cpp' }
    } } };
    const options = { tree: true, source: 'train.py', scripts: ['helper.py'] };
    const programs = debugPrograms(project, options);
    assert.deepEqual(programs.map(p => [p.target, p.label]), [
        ['训练', 'train.py'], ['验证', 'train.py'], ['仿真', 'build/demo']
    ]);
    project.run = '@task:train';
    assert.equal(debugPrograms(project, options)[2].label, '');
    assert.deepEqual(debugPrograms({}, { tree: true, source: 'src/app.py' }).map(p => p.source), ['src/app.py']);
    assert.throws(() => debugPrograms({ debug: { targets: { broken: null } } }), /language/);
});

test('初始化、预览、统计和监听选项的映射', () => {
    assert.deepEqual(commandLine('initCcache', { stats: true }), ['init', '--ccache']);
    assert.deepEqual(commandLine('lastLog'), ['logs', '--last']);
    assert.deepEqual(commandLine('previewPush', { stats: true }), ['push', '--dry-run', '--stats']);
    assert.deepEqual(commandLine('previewPull'), ['pull', '--dry-run']);
    assert.deepEqual(commandLine('devPull', { plan: true, stats: true }), ['dev', '--pull', '--plan']);
    assert.deepEqual(commandLine('watchRun', { watchOptions: ['--initial', '--pull', '--no-tty'] }),
        ['watch', '--initial', '--run', '--no-tty', '--pull']);
    assert.throws(() => commandLine('watch', { watchOptions: ['--delete'] }));
    assert.throws(() => commandLine('watch', { watchOptions: ['--rsync-only', '--cancel-on-save'] }));
    assert.equal(isPreview({ args: ['--run', '--plan', '--', 'extra'] }), true);
    assert.equal(isPreview({ args: ['--', '--plan'] }), false);
});

test('参数保留空值、引号、中文和字面量，不经本地 Shell 展开', () => {
    const args = splitArgs('  --name "实验 A" \'\' a\\ b "a\\"b" \'$(touch BAD)\' ; $HOME  ');
    assert.deepEqual(args, ['--name', '实验 A', '', 'a b', 'a"b', '$(touch BAD)', ';', '$HOME']);
    assert.deepEqual(commandLine('task', { name: '模型.v2-评价', stats: true, args }),
        ['task', '模型.v2-评价', '--stats', '--', ...args]);
    assert.deepEqual(splitArgs('   '), []);
    assert.throws(() => splitArgs('"abc'), /引号/);
    assert.throws(() => splitArgs('abc\\'), /转义符/);
    assert.throws(() => commandLine('task', { name: '--help' }));
});

test('从真实 CLI 初始化的配置读取任务，在本地展开工作流', async t => {
    const root = await project(t);
    assert.equal((await readProject(root)).missing, true);
    cli(root, 'init', '--host', 'test@builder.invalid', '--remote-dir', '~/work/demo');
    const file = path.join(root, '.rct/config.json');
    const config = JSON.parse(await fs.readFile(file, 'utf8'));
    assert.deepEqual(Object.keys(schema.properties).filter(k => !['$schema', 'debug', 'index', 'testing'].includes(k)).sort(), Object.keys(config).sort());
    config.task = { train: ['@push', 'python3 train.py'], check: ['@build', '@test'] };
    await fs.writeFile(file, JSON.stringify(config));
    assert.deepEqual(await readProject(root), {
        host: 'test@builder.invalid', port: null, directory: '~/work/demo', tasks: ['check', 'train'], standard: true
    });
    const argv = commandLine('task', { plan: true, name: 'train', args: ['--name', '模型 A'] });
    assert.match(cli(root, ...argv), /01  push[\s\S]*python3 train.py --name '模型 A'/);
    for (const source of ['{', '[]', '{"task":[]}', '{"task":{"-bad":"true"}}']) {
        await fs.writeFile(file, source);
        assert.ok((await readProject(root)).error);
    }
});

test('VS Code 使用同一份离线计划，命名输入与原始参数分别传递', async t => {
    const root = await project(t);
    cli(root, 'init', '--host', 'test@builder.invalid', '--remote-dir', '~/work/demo');
    const file = path.join(root, '.rct', 'config.json');
    const config = JSON.parse(await fs.readFile(file, 'utf8'));
    config.task = {
        train: { description: '模型训练', inputs: { epochs: 1 }, steps: [{ run: 'echo train', args: true }] },
        quick: [{ uses: '@task:train', with: { epochs: 2 } }]
    };
    await fs.writeFile(file, JSON.stringify(config));
    assert.equal((await readProject(root)).descriptions.train, '模型训练');
    const argv = commandLine('task', { name: 'train', values: { epochs: 4 }, args: ['--plan', 'a b'] });
    assert.deepEqual(withFlags(argv, '--stats'), ['task', 'train', '--set', 'epochs=4', '--stats', '--', '--plan', 'a b']);
    const plan = await inspectPlan(root, 'python3', argv);
    assert.equal(plan.inputs.epochs.default, '1');
    assert.equal(plan.steps[0].commands[0][1], "echo train --plan 'a b'");
    assert.deepEqual((await inspectPlan(root, 'python3', ['task', 'quick'])).inputs, {});
    await assert.rejects(inspectPlan(root, 'python3', ['shell']));
    const prompted = await promptInputs({ uri: { fsPath: root } }, 'python3', ['task', 'train'], {
        request: async (_, title, { fields }) => {
            assert.equal(fields[0].key, 'epochs');
            return { epochs: '4' };
        }
    });
    assert.deepEqual(prompted, ['task', 'train', '--set', 'epochs=4']);
    const proposed = structuredClone(config);
    proposed.task['验证'] = ['@push', '@build', '@test'];
    await inspectDefinition('python3', proposed, null);
    assert.deepEqual(proposed.task.train, config.task.train);
    assert.deepEqual(definitions(proposed)['task:验证'], ['@push', '@build', '@test']);
    assert.deepEqual((await inspectDefinition('python3', proposed, 'task:验证')).steps.map(s => s.kind),
        ['push', 'build', 'test']);
    proposed.task['验证'] = {
        inputs: { mode: { choices: ['full', 'fast'], default: 'fast' } },
        steps: [{ run: 'false', if: { mode: 'full' }, matrix: { seed: [1, 2] } }, '@test']
    };
    const preview = values => inspectDefinition('python3', proposed, 'task:验证', values, root);
    assert.deepEqual((await preview()).steps.map(s => s.enabled), [false, false, true]);
    assert.deepEqual((await preview({ mode: 'full' })).steps.map(s => s.enabled), [true, true, true]);
    await assert.rejects(preview({ mode: 'unknown' }), /full.*fast/);
    assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), config);
    proposed.task['验证'] = ['@task:验证'];
    await assert.rejects(inspectDefinition('python3', proposed, 'task:验证'), /循环引用/);
});

test('侧边栏改名覆盖任务、内置流程、调试和测试准备，保留同名 Shell 文本', () => {
    const config = {
        task: { train: 'echo hello', other: { steps: [
            { uses: '@task:train', name: '训练' }, { run: '@task:train' }, 'echo @task:train', '@@task:train'
        ] } },
        dev: '@task:train', build: ['@task:train', '@run'], watch: { steps: '@task:train' },
        debug: { cpp: { build: '@task:train' }, targets: { demo: { build: ['@task:train'], args: ['@task:train'] } } },
        testing: { prepare: ['@task:train'] }
    };
    const next = renameTask(config, 'train', '训练');
    assert.equal(config.task.train, 'echo hello');
    assert.equal(next.task.train, undefined);
    assert.equal(next.task.训练, 'echo hello');
    assert.equal(next.task.other.steps[0].uses, '@task:训练');
    assert.deepEqual(next.task.other.steps.slice(1), config.task.other.steps.slice(1));
    assert.deepEqual([next.dev, next.build[0], next.watch.steps, next.debug.cpp.build,
        next.debug.targets.demo.build[0], next.testing.prepare[0]], Array(6).fill('@task:训练'));
    assert.deepEqual(next.debug.targets.demo.args, ['@task:train']);
    assert.throws(() => renameTask(config, 'train', 'other'), /任务名/);
});

test('编译历史只显示合法日志的首行，最新在前，忽略符号链接', async t => {
    const root = await project(t);
    const logs = path.join(root, '.rct/logs');
    assert.deepEqual(await recentLogs(root), []);
    await fs.mkdir(logs, { recursive: true });
    const name = n => 'build-173000000000000000' + n + '-0123abcd.log';
    await fs.writeFile(path.join(logs, name(1)), '第一次\nbody');
    await fs.writeFile(path.join(logs, name(2)), '第二次\nbody');
    await fs.writeFile(path.join(logs, 'other.log'), '忽略');
    await fs.symlink(name(1), path.join(logs, name(3)));
    assert.deepEqual(await recentLogs(root), [
        { name: name(2), header: '第二次' }, { name: name(1), header: '第一次' }
    ]);
});

test('编译器诊断包含文件位置、严重性和消息', () => {
    const pattern = new RegExp(manifest.contributes.problemMatchers[0].pattern.regexp);
    assert.deepEqual(pattern.exec('/tmp/a b.cpp:4:2: fatal error: missing header').slice(1),
        ['/tmp/a b.cpp', '4', '2', 'error', 'missing header']);
    assert.deepEqual(pattern.exec('main.cpp:8: warning: undefined').slice(1),
        ['main.cpp', '8', undefined, 'warning', 'undefined']);
});

const { Runner, parseIssue, lineOutput } = require('../vscode/runner');

test('标准输出分段到达时不会被错误输出截断，未换行的提示也能及时显示', async () => {
    const chunks = [];
    const output = lineOutput(text => chunks.push(text));
    output.append('stdout', 'PY_STDOUT');
    output.append('stderr', 'PY_STDERR\n');
    output.append('stdout', ' 42\n');
    output.append('stdout', 'prompt> ');
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.deepEqual(chunks, ['PY_STDERR\n', 'PY_STDOUT 42\n', 'prompt> ']);
    output.append('stderr', 'last');
    output.flush();
    assert.equal(chunks.at(-1), 'last');
});

test('真实后台运行读取认证提示、运行阶段和退出码，独立于终端统计', async t => {
    const root = await project(t);
    cli(root, 'init', '--host', 'test@builder.invalid', '--remote-dir', '~/demo',
        '--build', 'true', '--run', 'true');
    const python = path.join(root, 'test-python');
    await fs.writeFile(python, '#!/bin/sh\nexport PATH="$PWD:$PATH"\nexec python3 "$@"\n', {mode: 0o755});
    const fake = path.join(root, 'ssh');
    await fs.writeFile(fake, [
        '#!/bin/sh',
        'answer=$("$SSH_ASKPASS" "password:") || exit 5',
        '[ "$answer" = "temporary-test-answer" ] || exit 6',
        'echo "ok-out"',
        'echo "ok-err" >&2',
        'exit 23'
    ].join('\n'), {mode: 0o755});
    let output = '', prompt, requestedRoot;
    const runner = new Runner(path.resolve(__dirname, '../vscode'), request => {
        prompt = request.prompt;
        requestedRoot = request.root;
        return 'temporary-test-answer';
    }, text => { output += text; }, () => {});
    t.after(() => runner.dispose());
    const job = runner.start(root, python, ['run'], 'run');
    assert.equal(runner.start(root, python, ['run'], 'run'), job);
    assert.equal(await job.done, 23);
    assert.equal(await runner.start(root, python, ['logs'], 'logs').done, 0);
    assert.equal(await runner.start(root, python, ['dev', '--plan'], 'preview').done, 0);
    assert.equal(runner.lastRunnable.get(root), job);
    assert.equal(runner.current(root), job);
    assert.equal(prompt, 'password:');
    assert.equal(requestedRoot, root);
    assert.equal(job.stages[0].status, 'failed');
    assert.equal(job.stages[0].name, '运行');
    assert.doesNotMatch(output, /temporary-test-answer|\[统计\]/);
    assert.match(output, /ok-out/);
    assert.match(output, /ok-err/);
    await fs.writeFile(fake, '#!/bin/sh\nread -r value\nprintf "%s" "$value"\n');
    const next = runner.start(root, python, ['run'], 'run');
    await new Promise(resolve => setTimeout(resolve, 30));
    next.process.stdin.write('program input\n');
    assert.equal(await next.done, 0);
    assert.equal(next.stages[0].status, 'ok');
    assert.match(output, /program input/);
});

test('编译诊断支持中文和颜色，项目外的路径不会生成源码跳转', () => {
    const issue = parseIssue('/src', '\x1b[31ma b.cpp:9:7: 错误：\x1b[0m 未声明变量');
    assert.deepEqual(issue, { file: '/src/a b.cpp', relative: 'a b.cpp', line: 9, column: 7, error: true, message: '未声明变量' });
    assert.equal(parseIssue('/src', '../elsewhere.c:1: error: wrong'), undefined);
    assert.equal(parseIssue('/src', 'CMake status'), undefined);
});

test('插件在用户界面使用全称', () => {
    assert.equal(manifest.displayName, 'Remote Compile Toolkit');
    assert.equal(manifest.contributes.viewsContainers.activitybar[0].title, manifest.displayName);
    assert.ok(manifest.contributes.commands.every(c => c.category === manifest.displayName));
});
