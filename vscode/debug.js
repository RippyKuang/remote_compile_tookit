'use strict';

const vscode = require('vscode');
const path = require('node:path');
const { existsSync } = require('node:fs');
const { randomUUID } = require('node:crypto');
const { lineOutput } = require('./runner');
const { workspace, debug, window } = vscode;

const configuration = (language = 'auto') => ({
    name: 'Remote Compile Toolkit 远程调试', type: 'rct', request: 'launch', language
});

function registerDebug(context, runner, start, output) {
    // 只允许本扩展成功准备的本次会话选择本机调试适配器可执行文件。
    const adapters = new Map();
    const sessions = new Set();
    const pending = new Set();
    const provider = {
        provideDebugConfigurations(folder) {
            if (!folder || !existsSync(path.join(folder.uri.fsPath, '.rct/config.json'))) return [];
            return [configuration()];
        },
        async resolveDebugConfiguration(folder, config, token) {
            if (!workspace.isTrusted || !folder) return;
            const root = folder.uri.fsPath;
            if (pending.has(root)) return;
            pending.add(root);
            try {
                if (!existsSync(path.join(root, '.rct/config.json'))) throw new Error('请先初始化 Remote Compile Toolkit 项目。');
                const editor = window.activeTextEditor?.document;
                const source = editor && workspace.getWorkspaceFolder(editor.uri)?.uri.fsPath === root
                    ? path.relative(root, editor.uri.fsPath) : '';
                const language = !config.language || config.language === 'auto'
                    ? (source.endsWith('.py') ? 'python' : 'cpp') : config.language;
                if (!['cpp', 'python'].includes(language)) throw new Error('不支持的调试语言。');
                if (language === 'cpp' && !vscode.extensions.getExtension('ms-vscode.cpptools')) {
                    window.showErrorMessage('C/C++ 调试需要 Microsoft C/C++ 扩展。', '查看扩展').then(choice => {
                        if (choice) vscode.commands.executeCommand('extension.open', 'ms-vscode.cpptools');
                    });
                    return;
                }
                const dirty = workspace.textDocuments.filter(doc => doc.isDirty &&
                    workspace.getWorkspaceFolder(doc.uri)?.uri.fsPath === root);
                if (dirty.length && !await window.showWarningMessage('调试前需要保存当前项目的修改。', { modal: true }, '保存并调试')) return;
                for (const doc of dirty) if (!await doc.save()) return;
                if (token?.isCancellationRequested) return;
                const job = start(folder, ['debug', language, language === 'python' ? source : ''],
                    language === 'python' ? '准备 Python 调试' : '准备 C/C++ 调试');
                const cancel = token?.onCancellationRequested(() => runner.stop(job));
                try { await job.done; } finally { cancel?.dispose(); }
                if (job.stopped || token?.isCancellationRequested) return;
                if (job.code !== 0 || !job.target) throw new Error(job.error || '未获取调试目标，请检查 Remote Compile Toolkit 输出。');
                const target = job.target;
                const key = randomUUID();
                sessions.add(key);
                setTimeout(() => { adapters.delete(key); sessions.delete(key); }, 60000).unref();
                const common = {
                    name: config.name || 'Remote Compile Toolkit 远程调试', request: 'launch', args: target.args,
                    rctSession: key, internalConsoleOptions: 'neverOpen',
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
                return {
                    ...common, type: 'rct', language: 'python',
                    console: 'internalConsole', redirectOutput: true, python: [target.debugger],
                    justMyCode: true, subProcess: false, stopOnEntry: target.stopAtEntry,
                    pathMappings: [{ localRoot: root, remoteRoot: target.root }]
                };
            } catch (error) {
                window.showErrorMessage('Remote Compile Toolkit · ' + error.message, '查看输出').then(choice => {
                    if (choice) vscode.commands.executeCommand('rct.output');
                });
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

module.exports = { registerDebug, configuration };
