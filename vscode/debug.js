'use strict';

const vscode = require('vscode');
const path = require('node:path');
const { existsSync } = require('node:fs');
const { randomUUID } = require('node:crypto');
const { lineOutput } = require('./runner');
const { readConfig, targetsFor, debugPrograms, projectProgram } = require('./core');
const { pick, item, text, edit } = require('./quickInput');
const { workspace, debug, window } = vscode;

const configuration = (language = 'auto', source, target, overrides = {}) => ({
    name: target ? '远程调试 · ' + target : 'Remote Compile Toolkit 远程调试',
    type: 'rct', request: 'launch', language, source, target, ...overrides
});

const targetKey = folder => 'debugTarget:' + folder.uri.toString();
const selectedTarget = (context, folder) => context.workspaceState.get(targetKey(folder), '');

async function readTargets(root) {
    return targetsFor(await readConfig(root));
}

function currentSource(folder) {
    const uri = window.activeTextEditor?.document.uri;
    return uri?.scheme === 'file' && workspace.getWorkspaceFolder(uri)?.uri.fsPath === folder.uri.fsPath
        ? path.relative(folder.uri.fsPath, uri.fsPath).split(path.sep).join('/') : '';
}

async function programChoices(folder, config, selected) {
    const source = currentSource(folder);
    // 只找根目录下的脚本，子目录入口可从当前文件或调试配置取得，无需连接服务器。
    const files = await workspace.findFiles(new vscode.RelativePattern(folder, '*.py'), undefined, 100);
    const scripts = files.map(uri => path.basename(uri.fsPath)).filter(name => name !== '__init__.py').sort();
    return debugPrograms(config, { source, scripts, selected });
}

async function inputProgram() {
    const file = await text('程序路径', '', '填写项目内的相对路径，.py 文件使用 Python，其他程序使用 C/C++',
        value => projectProgram(value.trim()) ? undefined : '请填写项目内的相对路径。');
    return projectProgram(file.trim());
}

async function newProgramPath(folder, config) {
    const choices = await programChoices(folder, config);
    const paths = [...new Set(choices.map(c => c.label))];
    if (!paths.length) return inputProgram();
    const choice = await pick([...paths.map(file => item(file, file)), item('输入其他路径…', '')],
        '添加调试程序', { placeHolder: '选择项目内的脚本或可执行文件' });
    if (!choice) return;
    return choice.value || inputProgram();
}

function programConfiguration({ language, source: entry, target }) {
    const overrides = !target && language === 'python' ? { program: entry } : {};
    return configuration(language, entry, target, overrides);
}

async function pickProgram(folder, selected) {
    const programs = await programChoices(folder, await readConfig(folder.uri.fsPath), selected);
    if (!programs.length) {
        const program = await edit(inputProgram);
        if (program) return configuration(program.endsWith('.py') ? 'python' : 'cpp', program, '', { program });
        return;
    }
    const choice = await pick(programs, '选择调试程序', { placeHolder: '选择程序后启动调试' });
    if (choice) return programConfiguration(choice);
}

async function selectTarget(context, folder, name) {
    const targets = await readTargets(folder.uri.fsPath);
    if (name !== '' && !Object.hasOwn(targets, name)) throw new Error('找不到调试目标 ' + name);
    await context.workspaceState.update(targetKey(folder), name || undefined);
}

function registerDebug(context, runner, start, output, saveProject) {
    // 只允许本扩展成功准备的本次会话选择本机调试适配器可执行文件。
    const adapters = new Map();
    const sessions = new Set();
    const pending = new Set();
    const provider = {
        async provideDebugConfigurations(folder) {
            if (!folder || !existsSync(path.join(folder.uri.fsPath, '.rct/config.json'))) return [];
            const targets = await readTargets(folder.uri.fsPath).catch(() => ({}));
            return [configuration(), ...Object.keys(targets).map(name => configuration('auto', undefined, name))];
        },
        async resolveDebugConfiguration(folder, config, token) {
            if (!workspace.isTrusted || !folder) return;
            const root = folder.uri.fsPath;
            if (pending.has(root)) return;
            pending.add(root);
            try {
                if (!existsSync(path.join(root, '.rct/config.json'))) throw new Error('请先初始化 Remote Compile Toolkit 项目。');
                const source = typeof config.source === 'string' ? config.source : currentSource(folder);
                if (!await saveProject(folder)) return;
                const auto = !config.language || config.language === 'auto';
                const name = config.target ?? (auto ? selectedTarget(context, folder) : '');
                const targets = await readTargets(root);
                if (name && !Object.hasOwn(targets, name)) {
                    throw new Error('找不到调试目标 ' + name + '，请重新选择调试目标。');
                }
                const language = name ? targets[name].language : auto ? (source.endsWith('.py') ? 'python' : 'cpp') : config.language;
                if (!['cpp', 'python'].includes(language)) throw new Error('不支持的调试语言。');
                if (language === 'cpp' && !vscode.extensions.getExtension('ms-vscode.cpptools')) {
                    throw new Error('C/C++ 调试需要 Microsoft C/C++ 扩展。请在「扩展」中安装 ms-vscode.cpptools。');
                }
                if (token?.isCancellationRequested) return;
                const overrides = { program: config.program, args: config.args, testCase: config.testCase };
                const job = await start(folder, ['debug', language, language === 'python' ? source : '', name,
                    JSON.stringify(overrides)], name ? '准备调试 · ' + name : language === 'python' ? '准备 Python 调试' : '准备 C/C++ 调试');
                if (!job) return;
                const cancel = token?.onCancellationRequested(() => runner.stop(job));
                try { await job.done; } finally { cancel?.dispose(); }
                if (job.stopped || token?.isCancellationRequested) return;
                if (job.code !== 0 || !job.target) throw new Error(job.error || '未获取调试目标，请检查 Remote Compile Toolkit 输出。');
                const target = job.target;
                const key = randomUUID();
                sessions.add(key);
                setTimeout(() => { adapters.delete(key); sessions.delete(key); }, 60000).unref();
                const common = {
                    name: name ? '远程调试 · ' + name : config.name || 'Remote Compile Toolkit 远程调试', request: 'launch', args: target.args,
                    rctSession: key, internalConsoleOptions: 'neverOpen',
                    rctTestId: config.rctTestId,
                    program: path.posix.join(target.root, target.program),
                    cwd: path.posix.join(target.root, target.cwd)
                };
                if (language === 'cpp') {
                    return {
                        ...common, type: 'cppdbg', MIMode: 'gdb', stopAtEntry: target.stopAtEntry,
                        externalConsole: false,
                        pipeTransport: {
                            pipeCwd: root, pipeProgram: target.ssh, pipeArgs: target.sshArgs,
                            debuggerPath: target.debugger
                        },
                        sourceFileMap: { [target.root]: root },
                        // pipeTransport 不转发 SSH 的 stderr。只合并被调试程序的两路输出。
                        setupCommands: [
                            { text: '-enable-pretty-printing', ignoreFailures: true },
                            { text: 'set exec-wrapper env 2>&1' }
                        ]
                    };
                }
                adapters.set(key, new vscode.DebugAdapterExecutable(target.ssh, [...target.sshArgs, target.adapter], { cwd: root }));
                if (target.module) {
                    delete common.program;
                    common.module = target.module;
                }
                return {
                    ...common, type: 'rct', language: 'python',
                    console: 'internalConsole', redirectOutput: true, python: [target.debugger],
                    justMyCode: true, subProcess: false, stopOnEntry: target.stopAtEntry,
                    pathMappings: [{ localRoot: root, remoteRoot: target.root }]
                };
            } catch (error) {
                output.appendLine('× ' + error.message);
                output.show(true);
                return;
            } finally {
                pending.delete(root);
            }
        }
    };
    context.subscriptions.push(
        debug.registerDebugAdapterTrackerFactory('*', {
            createDebugAdapterTracker(session) {
                if (!sessions.delete(session.configuration.rctSession)) return;
                output.appendLine('▶ ' + session.name);
                const lines = lineOutput(text => output.append(text));
                return {
                    onWillStopSession: lines.flush,
                    onExit: lines.flush,
                    onDidSendMessage(message) {
                        if (message.type !== 'event') return;
                        if (message.event === 'output' && message.body?.category !== 'telemetry'
                            && typeof message.body?.output === 'string') {
                            lines.append(message.body.category, message.body.output);
                        }
                        if (message.event === 'exited') {
                            lines.flush();
                            output.appendLine('\n■ 调试程序退出 · ' + message.body.exitCode);
                        }
                    }
                };
            }
        }),
        debug.registerDebugConfigurationProvider('rct', provider),
        debug.registerDebugConfigurationProvider('rct', { provideDebugConfigurations: provider.provideDebugConfigurations },
            vscode.DebugConfigurationProviderTriggerKind.Dynamic),
        debug.registerDebugAdapterDescriptorFactory('rct', {
            createDebugAdapterDescriptor(session) {
                const key = session.configuration.rctSession;
                const adapter = adapters.get(key);
                adapters.delete(key);
                if (!adapter) throw new Error('Remote Compile Toolkit 调试会话已失效，请重新开始调试。');
                return adapter;
            }
        })
    );
}

module.exports = { registerDebug, configuration, selectedTarget, selectTarget, currentSource,
    pickProgram, newProgramPath, programConfiguration };
