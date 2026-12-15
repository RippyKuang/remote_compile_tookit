"""VS Code 测试视图使用的远端发现、筛选与执行。命令行 rct test 仍执行用户的完整工作流。"""

import argparse
import inspect
import json
import re
import secrets
import shlex
import subprocess
import sys
import time


def suite_options(engine, root, config):
    settings = config.get("testing", {})
    if not isinstance(settings, dict):
        raise ValueError("testing 应为对象")
    engine["check_fields"](settings, {"framework", "directory", "interpreter", "prepare"}, "testing")
    framework = settings.get("framework", "auto")
    if framework == "auto":
        framework = "pytest" if "pytest" in str(config.get("test", "")) or not (root / "CMakeLists.txt").exists() else "ctest"
    if framework not in ("pytest", "ctest"):
        raise ValueError("testing.framework 应为 auto、pytest 或 ctest")
    python = framework == "pytest"
    directory = settings.get("directory", "." if python else "build")
    if directory != ".":
        engine["validate_paths"]([directory])
    defaults = config.get("debug", {}).get("python", {}) if python else {}
    interpreter = settings.get("interpreter", defaults.get("interpreter", "python3")) if python else "python3"
    if (not isinstance(interpreter, str) or not interpreter.strip() or interpreter.startswith("-")
            or re.search(r"[\0\r\n]", interpreter)):
        raise ValueError("testing.interpreter 应为远端 Python 路径")
    prepare = settings.get("prepare", ["@push"] if python else ["@push", "@build"])
    steps = []
    if prepare is not False:
        name = "_prepare_" + secrets.token_hex(6)
        local = dict(config, task={**config["task"], name: prepare})
        steps = engine["make_plan"](local, argparse.Namespace(action="task", name=name))
        if any(s.kind == "run" for s in steps):
            raise ValueError("testing.prepare 不能在测试前启动 @run")
    return dict(framework=framework, directory=directory, interpreter=interpreter), steps


def remote_tests():
    import json
    import os
    from pathlib import Path
    import re
    import subprocess
    import sys
    import time

    request = json.loads(sys.stdin.buffer.readline())
    token = request["token"]
    folder = request["directory"]
    selected = request["selected"]
    discover = selected is None
    root = Path.cwd()

    def send(**event):
        print(token + json.dumps(event), flush=True)

    def relative(path):
        try:
            return str(Path(path).resolve().relative_to(root))
        except (OSError, ValueError):
            return None

    if request["framework"] == "pytest":
        import pytest
        keep = set(selected or [])

        class Listener:
            def __init__(self):
                self.results = {}

            def pytest_collection_modifyitems(self, session, config, items):
                if discover:
                    return
                skipped = [item for item in items if item.nodeid not in keep]
                config.hook.pytest_deselected(items=skipped)
                items[:] = [item for item in items if item.nodeid in keep]

            def pytest_collection_finish(self, session):
                if not discover:
                    return
                for item in session.items:
                    file = relative(item.path if hasattr(item, "path") else str(item.fspath))
                    line = item.location[1]
                    parts = item.nodeid.split("::", 1)
                    target = None
                    if file and file.endswith(".py"):
                        name = "./" + file + ("::" + parts[1] if len(parts) == 2 else "")
                        target = dict(program=file, args=["-q", "-s", name])
                    send(id=item.nodeid, label=parts[-1], file=file, line=(line or 0) + 1, target=target)

            def pytest_runtest_logreport(self, report):
                item = self.results.setdefault(report.nodeid, {"state": "passed", "duration": 0, "message": ""})
                item["duration"] += round(1000 * report.duration)
                if report.failed:
                    item.update(state="failed", message=report.longreprtext[-4096:])
                elif report.skipped and item["state"] != "failed":
                    item.update(state="skipped", message=report.longreprtext[-1024:])
                if report.when == "teardown":
                    send(id=report.nodeid, **item)

        args = ["-q", "-s", "--color=no"]
        if discover:
            args.append("--collect-only")
        code = pytest.main([*args, "./" + folder], plugins=[Listener()])
        return 0 if discover and code == 5 else int(code)

    if discover:
        output = subprocess.check_output(["ctest", "--show-only=json-v1"], cwd=folder)
        suite = json.loads(output)
        trace = suite.get("backtraceGraph", {})
        for test in suite["tests"]:
            name = test["name"]
            command = test.get("command", [])
            props = {p["name"]: p["value"] for p in test.get("properties", [])}
            cwd = relative(props.get("WORKING_DIRECTORY", folder))
            program = relative(command[0]) if command else None
            target = dict(cwd=cwd, program=program, args=command[1:]) if cwd and program else None
            file, line = None, 1
            if "backtrace" in test:
                node = trace["nodes"][test["backtrace"]]
                file = relative(trace["files"][node["file"]])
                line = node.get("line", 1)
            send(id=name, label=name, file=file, line=line, target=target)
        return 0

    # 对同一批 CTest 测试复用一个 SSH 会话，保持各用例输出和退出状态独立。
    failed = False
    for name in selected:
        started = time.monotonic()
        pattern = "^" + re.sub(r"([\\.^$*+?{}()\[\]|])", r"\\\1", name) + "$"
        cmd = ["ctest", "--output-on-failure", "-R", pattern]
        with subprocess.Popen(cmd, cwd=folder, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                              text=True, errors="replace") as child:
            tail = ""
            for line in child.stdout:
                print(line, end="", flush=True)
                tail = (tail + line)[-4096:]
            code = child.wait()
        bad = code or "No tests were found" in tail
        skipped = "***Skipped" in tail or "(Disabled)" in tail
        state = "failed" if bad else "skipped" if skipped else "passed"
        send(id=name, state=state, duration=round(1000 * (time.monotonic() - started)), message=tail if bad else "")
        failed = failed or bool(bad)
    return int(failed)


def run_suite(engine, root, config, observer, selected):
    options, steps = suite_options(engine, root, config)
    if selected is not None and (not isinstance(selected, list) or not selected or
                                 any(not isinstance(i, str) or not i for i in selected)):
        raise ValueError("请选择测试用例")
    project = engine["Project"](root, config, observer)
    args = argparse.Namespace(action="test", stats=False, no_tty=True, no_map=False)
    token = "\x1eTEST_" + secrets.token_hex(12)
    request = dict(**options, token=token, selected=selected)
    executable = options["interpreter"]
    python = '"$HOME"/' + shlex.quote(executable[2:]) if executable.startswith("~/") else shlex.quote(executable)
    source = inspect.getsource(remote_tests) + "\nraise SystemExit(remote_tests())"
    script = f"cd {shlex.quote(project.remote)} || exit 1\nexec {python} -u -c {shlex.quote(source)}"
    with project.exclusive():
        project.execute_plan(args, steps)
        observer("phase", name=("发现测试" if selected is None else "执行测试") + " · " + options["framework"])
        started = time.monotonic()
        count = 0
        with subprocess.Popen([*project.ssh, "-T", project.host, script], cwd=root,
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE) as proc:
            proc.stdin.write(json.dumps(request).encode() + b"\n")
            proc.stdin.close()
            for line in proc.stdout:
                text, marker, payload = line.partition(token.encode())
                if text:
                    sys.stdout.buffer.write(text)
                    sys.stdout.buffer.flush()
                if marker:
                    item = json.loads(payload)
                    observer("testCase", item=item, framework=options["framework"])
                    count += 1
            code = proc.wait()
        observer("finish", failed=bool(code), ms=round(1000 * (time.monotonic() - started)), detail=f"{count} 个用例")
        if code:
            raise subprocess.CalledProcessError(code, "test")
        if selected is None:
            print(f"[测试] 发现 {count} 个 {options['framework']} 用例")
