"""复用 rct 引擎，使用额外管道把阶段事件传给 VS Code。"""

import argparse
import json
import os
from pathlib import Path, PurePosixPath
import re
import runpy
import shlex
import shutil
import subprocess
import sys
import time


SCRIPT = Path(__file__).resolve().parents[1] / "rct"
engine = runpy.run_path(str(SCRIPT))
DEBUG_DIR = ".rct/cmake-debug"


def report(kind, **data):
    # 单独的文件描述符不会被 SSH 或项目命令继承，程序输出不会被当作控制消息。
    if kind == "output":
        data = {"line": data["line"][:4096].decode(errors="replace")}
    try:
        events.write(json.dumps(dict(kind=kind, **data)) + "\n")
    except BrokenPipeError:
        pass


def relative_path(value, allow_dot=False):
    if (not isinstance(value, str) or not value.strip() or re.search(r"[\r\n\x00]", value)
            or value.startswith(("~", "/"))):
        raise ValueError("program 和 cwd 请使用项目内的相对路径")
    path = PurePosixPath(value)
    if ".." in path.parts or (not path.parts and not allow_dot):
        raise ValueError("调试路径必须位于远程项目内")
    return str(path)


def common_target(options, program, inferred):
    args = options.get("args", inferred)
    if not isinstance(args, list) or not all(isinstance(a, str) and not re.search(r"[\r\n\x00]", a) for a in args):
        raise ValueError("调试参数 args 必须是字符串数组")
    stop = options.get("stopAtEntry", False)
    if not isinstance(stop, bool):
        raise ValueError("stopAtEntry 应为布尔值")
    return dict(program=relative_path(program), cwd=relative_path(options.get("cwd", "."), allow_dot=True),
                args=args, stopAtEntry=stop)


def python_plan(options, source):
    program = options.get("program") or source
    if not isinstance(program, str) or not program.endswith(".py"):
        raise ValueError("请打开一个项目中的 Python 文件，或设置 debug.python.program")
    python = options.get("interpreter", "python3")
    if not isinstance(python, str) or not python.strip() or re.search(r"[\r\n\x00]", python) or python.startswith("-"):
        raise ValueError("debug.python.interpreter 应为远程 Python 解释器路径")
    target = common_target(options, program, [])
    target["interpreter"] = python
    return [engine["Step"]("push")], target


def cpp_plan(config, options):
    program = options.get("program")
    inferred = []
    if program is None:
        run = config["run"]
        if isinstance(run, list) and len(run) == 1:
            run = run[0]
        if not isinstance(run, str) or run.startswith("@") or re.search(r"[|&;<>`\n$]", run):
            raise ValueError("run 包含工作流或 Shell 表达式，请在 debug.cpp.program 指定可执行文件")
        tokens = shlex.split(run)
        if not tokens or "/" not in tokens[0]:
            raise ValueError("请在 debug.cpp.program 指定项目内的可执行文件，例如 build/demo")
        program, inferred = tokens[0], tokens[1:]
    program = relative_path(program)
    gdb = options.get("gdb", "gdb")
    if not isinstance(gdb, str) or not re.fullmatch(r"(?:/[\w.+/-]+|[\w][\w.+-]*)", gdb):
        raise ValueError("debug.cpp.gdb 应为远程命令名或不含空格的绝对路径")
    # 内置模板单独生成 Debug 目录。用户自定义的构建命令及普通构建目录保持原样。
    cache = (config["build"] == ["@task:configure", "cmake --build build --parallel"] and
             config["task"].get("configure") == engine["CCACHE_TASKS"]["configure"])
    stock = cache or config["build"] in (engine["DEFAULT_BUILD"], "cmake -S . -B build && cmake --build build --parallel")
    if "build" in options:
        config = dict(config, build=options["build"])
    elif stock and "program" not in options and program.startswith("build/"):
        program = DEBUG_DIR + program[len("build"):]
        configure = f"cmake -S . -B {DEBUG_DIR} -DCMAKE_BUILD_TYPE=Debug"
        if cache:
            configure = ("launcher=$(command -v ccache || true)\n" + configure +
                         ' -DCMAKE_C_COMPILER_LAUNCHER="$launcher" -DCMAKE_CXX_COMPILER_LAUNCHER="$launcher"')
        config = dict(config, build=[configure, f"cmake --build {DEBUG_DIR} --config Debug --parallel"])
    engine["validate_workflows"](config)
    steps = engine["make_plan"](config, argparse.Namespace(action="build"))
    if any(step.kind == "run" for step in steps):
        raise ValueError("调试前不能先启动程序，请在 debug.cpp.build 中指定编译步骤")
    if not any(step.kind == "push" for step in steps):
        steps.insert(0, engine["Step"]("push"))
    return steps, dict(common_target(options, program, inferred), gdb=gdb)


def prepare_debug():
    root = engine["find_root"]()
    config = engine["parse_config"](json.loads((root / engine["CONFIG"]).read_text(encoding="utf-8")))
    language = sys.argv[2]
    debug = config.get("debug", {})
    if not isinstance(debug, dict) or not isinstance(debug.get(language, {}), dict):
        raise ValueError("debug 和对应的语言配置应为对象")
    options = debug.get(language, {})
    if language == "python":
        steps, target = python_plan(options, sys.argv[3])
    else:
        steps, target = cpp_plan(config, options)
    project = engine["Project"](root, config, report)
    args = argparse.Namespace(action="debug", stats="--stats" in sys.argv[2:], no_map=False, no_tty=False)
    project.pipeline(args, steps)

    # 用与同步相同的 SSH 配置取得物理路径。家目录、符号链接和空格不靠本地猜测。
    report("phase", name="检查调试环境")
    started = time.monotonic()
    if language == "python":
        python = target["interpreter"]
        executable = '"$HOME"/' + shlex.quote(python[2:]) if python.startswith("~/") else shlex.quote(python)
        probe = f"""debugger=$({executable} -c 'import sys, debugpy.adapter; print(sys.executable)') || exit 44"""
    else:
        probe = f"""test -x {shlex.quote('./' + target['program'])} || exit 41
debugger=$(command -v {shlex.quote(target['gdb'])}) || exit 43"""
    command = f"""cd {shlex.quote(project.remote)} || exit 1
test -f {shlex.quote('./' + target['program'])} || exit 41
test -d {shlex.quote('./' + target['cwd'])} || exit 42
{probe}
printf '\\nRCT_DEBUG\\n%s\\n%s\\n' "$(pwd -P)" "$debugger"
"""
    result = subprocess.run([*project.ssh, "-T", project.host, command], cwd=root, stdout=subprocess.PIPE,
                            text=True, errors="replace")
    reasons = {41: f"调试目标不可用 {target['program']}，请检查 debug.{language}.program",
               42: f"调试工作目录不存在，请检查 debug.{language}.cwd",
               43: "远端找不到 GDB，请安装或设置 debug.cpp.gdb",
               44: "远端 Python 无法导入 debugpy，请检查 debug.python.interpreter 并在对应环境安装 debugpy"}
    if result.returncode:
        raise ValueError(reasons.get(result.returncode, f"SSH 调试环境检查失败（{result.returncode}）"))
    fields = result.stdout.rpartition("\nRCT_DEBUG\n")[2].splitlines()
    if len(fields) != 2 or not all(item.startswith("/") for item in fields):
        raise ValueError("无法解析远端工作目录或调试器的绝对路径")
    if language == "cpp" and not re.fullmatch(r"/[\w.+/-]+", fields[1]):
        raise ValueError("请使用不含空格和特殊字符的 GDB 路径")
    if language == "python":
        target["adapter"] = f"cd {shlex.quote(fields[0])} && exec {shlex.quote(fields[1])} -m debugpy.adapter"
    target.update(root=fields[0], debugger=fields[1], ssh=shutil.which("ssh"),
                  sshArgs=[*project.ssh[1:], "-oBatchMode=yes", "-T", project.host])
    report("finish", failed=False, ms=round(1000 * (time.monotonic() - started)), detail="")
    report("target", **target)


def main():
    sys.argv[0] = str(SCRIPT)
    if sys.argv[1] != "debug":
        return engine["main"](report)
    try:
        prepare_debug()
        return 0
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        message = f"调试准备失败（退出码 {error.returncode}）" if isinstance(error, subprocess.CalledProcessError) else str(error)
        report("error", message=message)
        print("rct: " + message, file=sys.stderr)
        return 2
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    with os.fdopen(3, "w", encoding="utf-8", buffering=1) as events:
        sys.exit(main())
