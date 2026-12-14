'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const manifest = require('../package.json');
const schema = require('../vscode/config.schema.json');
const { actions, commandLine, isPreview, splitArgs, readProject, recentLogs } = require('../vscode/core');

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
    assert.deepEqual(Object.keys(schema.properties).filter(k => !['$schema', 'debug'].includes(k)).sort(), Object.keys(config).sort());
    config.task = { train: ['@push', 'python3 train.py'], check: ['@build', '@test'] };
    await fs.writeFile(file, JSON.stringify(config));
    assert.deepEqual(await readProject(root), {
        host: 'test@builder.invalid', directory: '~/work/demo', tasks: ['check', 'train'], standard: true
    });
    const argv = commandLine('task', { plan: true, name: 'train', args: ['--name', '模型 A'] });
    assert.match(cli(root, ...argv), /01  push[\s\S]*python3 train.py --name '模型 A'/);
    for (const source of ['{', '[]', '{"task":[]}', '{"task":{"-bad":"true"}}']) {
        await fs.writeFile(file, source);
        assert.ok((await readProject(root)).error);
    }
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
    let output = '', prompt;
    const runner = new Runner(path.resolve(__dirname, '../vscode'), request => {
        prompt = request.prompt;
        return 'temporary-test-answer';
    }, text => { output += text; }, () => {});
    t.after(() => runner.dispose());
    const job = runner.start(root, python, ['run'], 'run');
    assert.equal(await job.done, 23);
    assert.equal(prompt, 'password:');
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
