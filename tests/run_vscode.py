"""在临时 VS Code 配置中安装并启动当前 VSIX，SSH 只访问本地模拟目录。"""

import json
import os
from pathlib import Path
import shlex
import subprocess
import sys
import tempfile

from test_rct import LOCAL_SSH, HOST, RCT


def run(base):
    root = RCT.parent
    version = json.loads((root / "package.json").read_text())["version"]
    vsix = root / "dist" / f"remote-compile-toolkit-{version}.vsix"
    installed = base / "installed"
    profile = base / "profile"
    demo = base / "demo"
    server = base / "server"
    for directory in (demo, server, profile / "User"):
        directory.mkdir(parents=True)

    env = dict(os.environ)
    env.pop("VSCODE_IPC_HOOK_CLI", None)
    code = ["code", f"--user-data-dir={profile}"]
    subprocess.run([*code, f"--extensions-dir={installed}", "--install-extension", vsix],
                   check=True, env=env, timeout=60)
    package = installed / f"rct.remote-compile-toolkit-{version}"
    assert (package / "rct").read_bytes() == RCT.read_bytes()

    # 只有 SSH 连接由本地脚本替代，编译器、调试器和 VS Code 都真实运行。
    ssh = base / "ssh"
    # 调试适配器直接调用 ssh，不继承运行 CLI 的包装脚本环境。
    ssh.write_text(LOCAL_SSH.replace("args = sys.argv[1:]",
        f"os.environ['SSH_LOG'] = {str(base / 'ssh.log')!r}\n"
        f"os.environ['REMOTE_HOME'] = {str(server)!r}\nos.environ['SHELL'] = '/bin/sh'\n"
        "args = sys.argv[1:]"))
    ssh.chmod(0o755)
    python = base / "test-python"
    python.write_text("#!/bin/sh\n"
                      f"export PATH={shlex.quote(str(base))}:\"$PATH\"\n"
                      f"export REMOTE_HOME={shlex.quote(str(server))}\n"
                      f"export SSH_LOG={shlex.quote(str(base / 'ssh.log'))}\n"
                      f"exec {shlex.quote(sys.executable)} \"$@\"\n")
    python.chmod(0o755)
    settings = {"rct.pythonPath": str(python), "rct.watchOptions": ["--rsync-only"],
                "C_Cpp.intelliSenseEngine": "disabled", "C_Cpp.updateChannel": "Default",
                "telemetry.telemetryLevel": "off", "extensions.autoCheckUpdates": False,
                "update.mode": "none", "workbench.startupEditor": "none",
                "terminal.integrated.enablePersistentSessions": False}
    (profile / "User/settings.json").write_text(json.dumps(settings))
    subprocess.run([sys.executable, "-I", package / "rct", "init", "--host", HOST,
                    "--remote-dir", "~/work/demo"], check=True, cwd=demo)
    config = demo / ".rct/config.json"
    (base / "default-config.json").write_bytes(config.read_bytes())
    cfg = json.loads(config.read_text())
    cfg.update(build="LC_ALL=C c++ main.cpp -o demo", run="./demo > output",
               test="grep -q RCT output", task={"训练": ["@test", "cp output trained",
                                              "echo TASK_STDOUT", "echo TASK_STDERR >&2"]},
               artifacts=["trained"])
    cfg["task"]["仿真"] = {
        "description": "多组参数测试", "inputs": {"scene": {"choices": ["sun", "rain"]}},
        "steps": [{"name": "模拟", "run": 'echo SIMULATION "$RCT_INPUT_SCENE" "$RCT_MATRIX_SEED"',
                   "matrix": {"seed": [1, 2]}}, {"when": "failure", "run": "exit 20"}]}
    cfg["task"]["离线训练"] = ["@push", "echo BACKGROUND_START; sleep 1; echo BACKGROUND_END; echo done > saved",
                               {"uses": "@pull", "paths": ["saved"]}]
    cfg["debug"] = {}
    if env.get("RCT_TEST_CPPTOOLS"):
        cpp = Path(env["RCT_TEST_CPPTOOLS"]).resolve(strict=True)
        (base / "extensions").mkdir()
        (base / "extensions" / cpp.name).symlink_to(cpp, target_is_directory=True)
        cfg["debug"]["cpp"] = {"program": "demo", "build": "c++ -g -O0 -DRCT_DEBUG main.cpp -o demo"}
    if env.get("RCT_TEST_DEBUGPY"):
        cfg["debug"]["python"] = {"interpreter": env["RCT_TEST_DEBUGPY"], "args": ["41"]}
        cfg["debug"]["targets"] = {"训练调试": {"language": "python", "program": "train.py", "args": ["41"]}}
    if env.get("RCT_TEST_PYTEST"):
        cfg["testing"] = {"framework": "pytest", "interpreter": env["RCT_TEST_PYTEST"]}
        (demo / "test_demo.py").write_text(
            "from pathlib import Path\nimport pytest\n"
            "def test_ok():\n    print('PYTEST_OK')\n    assert 6 * 7 == 42\n"
            "def test_bad():\n    Path('failed-case-ran').touch()\n    assert 1 == 2\n"
            "def test_skip():\n    pytest.skip('demo')\n")
    config.write_text(json.dumps(cfg, ensure_ascii=False))
    (demo / "main.cpp").write_text('#warning RCT_DIAGNOSTIC\n#include <iostream>\n'
                                   'int main() {\n    int value = 41;\n    value += 1;\n'
                                   '    std::cout << "RCT" << std::endl;\n'
                                   '#ifdef RCT_DEBUG\n    std::cout << "CPP_STDOUT" << std::endl;\n'
                                   '    std::cerr << "CPP_STDERR" << std::endl;\n#endif\n'
                                   '    return value == 42 ? 0 : 1;\n}\n')
    (demo / "train.py").write_text('import sys\nvalue = int(sys.argv[1])\nvalue += 1\n'
                                   'print("PY_STDOUT", value)\nprint("PY_STDERR", file=sys.stderr)\n')
    (demo / ".vscode").mkdir()
    (demo / "CMakeLists.txt").write_text(
        "cmake_minimum_required(VERSION 3.16)\nproject(demo LANGUAGES CXX)\n"
        "add_executable(demo main.cpp)\ntarget_compile_definitions(demo PRIVATE RCT_DEBUG=1)\n"
        "enable_testing()\nadd_test(NAME case.1+ COMMAND demo)\n"
        "add_test(NAME case111 COMMAND ${CMAKE_COMMAND} -E false)\n")
    (demo / ".vscode/launch.json").write_text(json.dumps({
        "version": "0.2.0", "configurations": [{"type": "rct", "request": "launch",
                                                "name": "test-f5", "language": "cpp"}]}))
    (demo / ".vscode/tasks.json").write_text(json.dumps({
        "version": "2.0.0", "tasks": [{"label": "preview-custom", "type": "rct",
                                       "action": "task", "args": ["训练", "--plan"]}]}))

    subprocess.run([*code, f"--extensions-dir={base / 'extensions'}", "--wait", "--disable-gpu",
                    "--skip-welcome", "--skip-release-notes", "--disable-workspace-trust",
                    f"--extensionDevelopmentPath={package}",
                    f"--extensionTestsPath={root / 'tests/vscode.integration.js'}",
                    *sys.argv[1:], demo], check=True, env=env, timeout=150)
    channels = list((profile / "logs").rglob("*Remote*Compile*Toolkit*.log"))
    contents = "".join(log.read_text(errors="replace") for log in channels)
    assert (base / "passed").is_file(), "VS Code 未完成扩展测试\n" + contents[-1600:]
    markers = ["TASK_STDOUT", "TASK_STDERR", "RCT_DIAGNOSTIC", "SIMULATION rain 1", "SIMULATION rain 2",
               "BACKGROUND_START", "BACKGROUND_END"]
    if "python" in cfg["debug"]:
        markers += ["PY_STDOUT 42", "PY_STDERR"]
    if "cpp" in cfg["debug"]:
        markers += ["CPP_STDOUT", "CPP_STDERR"]
    if "testing" in cfg:
        markers += ["PYTEST_OK", "1 failed", "1 skipped"]
    print("OK Python output sample", [line for line in contents.splitlines() if "PY_" in line or "42" == line])
    assert all(m in contents for m in markers), ([m for m in markers if m not in contents], channels, contents[:1800])
    print("OK Remote Compile Toolkit Output", markers)
    print("VSIX 安装和扩展宿主测试通过")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="rct-vscode-") as temp:
        run(Path(temp))
