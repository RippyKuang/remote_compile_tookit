"""本地集成测试。只有 ssh 传输被替换，rsync、shell 和构建工具实际执行。"""

import json
import os
import runpy
import select
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path


RCT = Path(__file__).resolve().parents[1] / "rct"
HOST = "test@builder.invalid"
REMOTE = "work/编译 'demo' $USER; test"

# rsync 以 ssh -l user host ... 启动远端，直接调用则使用 ssh user@host ...。
LOCAL_SSH = """#!/usr/bin/env python3
import json, os, sys
args = sys.argv[1:]
with open(os.environ["SSH_LOG"], "a") as log:
    print(json.dumps(args), file=log)
host = "test@builder.invalid" if "test@builder.invalid" in args else "builder.invalid"
cmd = args[args.index(host) + 1:]
os.chdir(os.environ["REMOTE_HOME"])
# 可指定旧版 rsync 所在目录，只替换模拟服务器端的程序。
if os.environ.get("RCT_TEST_REMOTE_BIN"):
    os.environ["PATH"] = os.environ["RCT_TEST_REMOTE_BIN"] + os.pathsep + os.environ["PATH"]
os.execl("/bin/sh", "sh", "-c", " ".join(cmd))
"""


class RctTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name)
        self.local = base / "demo"
        self.home = base / "server"
        self.remote = self.home / REMOTE
        self.out = self.local / ".rct/out"
        self.log = base / "ssh.log"
        self.local.mkdir()
        self.home.mkdir()
        ssh = base / "ssh"
        ssh.write_text(LOCAL_SSH)
        ssh.chmod(0o755)
        self.env = dict(os.environ, PATH=f"{base}:{os.environ['PATH']}",
                        REMOTE_HOME=str(self.home), SSH_LOG=str(self.log))

    def cli(self, *args, cwd=None, code=0, stdin=None):
        result = subprocess.run([RCT, *args], cwd=cwd or self.local, env=self.env,
                                input=stdin, text=True, capture_output=True, timeout=30)
        self.assertEqual(result.returncode, code, (args, result.stdout, result.stderr))
        return result

    def init(self, *args):
        self.cli("init", "--host", HOST, "-p", "2222", "--remote-dir", "~/" + REMOTE, *args)

    def configure(self, **entries):
        path = self.local / ".rct/config.json"
        config = json.loads(path.read_text())
        config.update(entries)
        path.write_text(json.dumps(config))

    def calls(self):
        return [json.loads(line) for line in self.log.read_text().splitlines()]

    def launch_job(self, *flags):
        result = self.cli("task", "train", "--detach", *flags)
        key = result.stdout.split("已提交 ", 1)[1].split("，")[0]
        self.assertRegex(key, r"^[0-9a-f]{12}$")
        return key

    def test_jobs_before_first_push_reports_resources_without_creating_project(self):
        self.init()
        unrelated = self.home / ".rct/jobs/123456789abc"
        unrelated.mkdir(parents=True)
        (unrelated / "status.json").write_text(json.dumps({"status": "succeeded", "started": 1}))
        result = json.loads(self.cli("jobs", "--json").stdout)
        self.assertIn("cores", result["resources"])
        self.assertEqual(result["jobs"], [])
        self.assertFalse(self.remote.exists())
        self.assertEqual(len(self.calls()), 1)

    def test_background_job_survives_submission_and_reports_result(self):
        self.init()
        self.configure(task={"train": {"inputs": {"epochs": 2}, "steps": [
            "@push", {"name": "训练", "run": 'echo START; sleep .6; echo "$RCT_INPUT_EPOCHS" > model; echo DONE >&2'},
            {"run": "echo cleanup", "when": "always"},
            {"uses": "@pull", "paths": ["model"]},
        ]}})
        key = self.launch_job("--set", "epochs=12")
        status = json.loads(self.cli("jobs", key, "--json").stdout)["job"]
        self.assertEqual(status["status"], "running")
        self.assertEqual(status["id"], key)
        self.assertFalse((self.out / "model").exists())
        output = self.cli("jobs", key, "--follow").stdout
        for text in ("START", "DONE", "cleanup"):
            self.assertEqual(output.count(text), 1)
        result = json.loads(self.cli("jobs", "--json").stdout)
        self.assertIn("cores", result["resources"])
        self.assertEqual(result["jobs"][0]["status"], "succeeded")
        self.assertEqual(result["jobs"][0]["code"], 0)
        self.assertEqual(self.cli("jobs", key, "--tail", "1").stdout, "cleanup\n")
        self.assertEqual(self.cli("jobs", key, "--tail", "0").stdout, "")
        self.cli("jobs", key, "--pull")
        self.assertEqual((self.out / "model").read_text(), "12\n")
        self.assertEqual((self.remote / ".rct/jobs" / key / "output.log").stat().st_mode & 0o077, 0)

    def test_background_stop_is_cooperative_and_scoped(self):
        self.init()
        self.configure(task={"train": ["@push", "echo started; (sleep 2; touch BAD) & wait"]})
        key = self.launch_job()
        try:
            self.cli("jobs", key, "--stop")
            result = json.loads(self.cli("jobs", key, "--json").stdout)["job"]
            self.assertEqual((result["status"], result["code"]), ("stopped", 130))
            self.cli("jobs", key, "--stop")
            self.cli("jobs", "deadbeefabcd", "--stop", code=2)
            self.cli("jobs", "../other", "--stop", code=2)
            time.sleep(1.5)
            self.assertFalse((self.remote / "BAD").exists())
        finally:
            self.cli("jobs", key, "--stop")

    def test_background_failure_keeps_first_exit_and_does_not_run_later_commands(self):
        self.init()
        self.configure(task={"train": ["@push", {"run": "exit 17"}, {"run": "echo BAD"},
                                       {"when": "failure", "run": "echo handler; exit 6"},
                                       {"when": "always", "run": "echo cleanup"}]})
        key = self.launch_job()
        output = self.cli("jobs", key, "-f", code=17)
        self.assertIn("handler", output.stdout)
        self.assertIn("cleanup", output.stdout)
        self.assertNotIn("BAD", output.stdout)
        self.assertIn("退出码 17", output.stderr)

    def test_background_follow_reconnects_at_byte_offset_without_resubmission(self):
        self.init()
        self.configure(task={"train": ["@push", "echo x >> submissions; echo '上半段'; sleep .9; echo '下半段'"]})
        key = self.launch_job()
        # 让第一条日志 SSH 通道在收到首个数据块后丢失。只干扰本测试独立的本地替身。
        ssh = self.home.parent / "ssh"
        shim = LOCAL_SSH.replace('os.execl("/bin/sh"', '''
if not os.path.exists("dropped"):
    import subprocess
    open("dropped", "x").close()
    child = subprocess.Popen(["/bin/sh", "-c", " ".join(cmd)], stdout=subprocess.PIPE)
    for line in child.stdout:
        os.write(1, line)
        if json.loads(line)["event"] == "data":
            child.terminate()
            child.wait()
            sys.exit(255)
os.execl("/bin/sh"''')
        ssh.write_text(shim)
        result = self.cli("jobs", key, "--follow", "--retries", "2")
        self.assertIn("日志连接中断", result.stderr)
        self.assertEqual(result.stdout.count("上半段"), 1)
        self.assertEqual(result.stdout.count("下半段"), 1)
        self.assertEqual((self.remote / "submissions").read_text(), "x\n")

    def test_background_rejects_mid_task_transfers_before_upload(self):
        self.init()
        for steps in (["@push"], ["echo first", "@pull", "echo last"], ["echo first", "@push", "echo last"]):
            self.configure(task={"train": steps})
            self.cli("task", "train", "--detach", code=2)
            self.cli("task", "train", "--detach", "--plan", code=2)
        self.assertFalse(self.log.exists())


    def test_setup(self):
        self.assertIn("push", self.cli().stdout)
        self.assertIn("rct init", self.cli("push", code=2).stderr)
        self.cli("init", stdin=f"{HOST}\n\n")
        config = json.loads((self.local / ".rct/config.json").read_text())
        self.assertEqual(config["remote_dir"], "~/rct/demo")
        self.assertEqual(config["artifacts"], ["build/demo"])
        self.assertEqual(config["task"], {})
        self.assertEqual(config["watch"], ["@push", "@build"])
        self.assertEqual(config["dev"], ["@push", "@build", "@run"])
        self.assertNotIn("password", config)
        self.cli("init", code=2)
        self.assertFalse(self.log.exists())

    @unittest.skipUnless(shutil.which("cmake") and shutil.which("c++"), "需要 CMake 和 C++")
    def test_index_real_generated_header_and_local_syntax_check(self):
        self.remote = self.home / "work" / "index 路径"
        self.cli("init", "--host", HOST, "--remote-dir", str(self.remote))
        (self.local / "CMakeLists.txt").write_text(
            'cmake_minimum_required(VERSION 3.16)\nproject(demo LANGUAGES CXX)\n'
            'configure_file(value.h.in "generated dir/value.h" COPYONLY)\n'
            'add_executable(demo main.cpp)\n'
            'target_include_directories(demo PRIVATE "${CMAKE_BINARY_DIR}/generated dir")\n'
            'target_compile_definitions(demo PRIVATE REQUIRED_FLAG=1)\n')
        (self.local / "value.h.in").write_text("#define MAGIC 42\n")
        (self.local / "main.cpp").write_text('#include "value.h"\nstatic_assert(MAGIC == 42 && REQUIRED_FLAG);\nint main() {}\n')
        self.cli("index", "--configure", "--stats")
        cache = self.local / ".rct/index"
        header = cache / "headers/build/generated dir/value.h"
        self.assertTrue(header.is_file())
        self.assertFalse((cache / "headers/build/CMakeCache.txt").exists())
        entry, = json.loads((cache / "compile_commands.json").read_text())
        self.assertNotIn(str(self.home), entry["command"])
        self.assertEqual(entry["file"], str(self.local / "main.cpp"))
        import shlex
        subprocess.run([*shlex.split(entry["command"]), "-fsyntax-only"], check=True, cwd=entry["directory"])
        previous = (cache / "compile_commands.json").read_bytes()
        (self.remote / "build/compile_commands.json").write_text("null")
        self.cli("index", code=2)
        self.assertEqual(previous, (cache / "compile_commands.json").read_bytes())
        self.assertTrue(header.is_file())

    def test_index_custom_database_no_unsafe_flags_or_overwrite(self):
        self.init()
        self.configure(index={"database": "cc.json", "headers": []}, dev=["@push", "@index"])
        self.remote.mkdir(parents=True)
        self.cli("index", code=42)
        self.cli("index", "--configure", code=2)
        row = dict(directory=str(self.remote / "build"), file="../a file.cc",
                   arguments=["/remote/bin/compiler", "-I../include", "-isystem", "/usr/include",
                              "-DVALUE=hello world", "-std=c++17", "-fplugin=demo", "@private", "-o", "demo"])
        (self.remote / "cc.json").write_text(json.dumps([row, dict(row, file="/outside/project.cc")]))
        self.cli("dev")
        index = self.local / ".rct/index/compile_commands.json"
        mapped, = json.loads(index.read_text())
        self.assertIn(str(self.local / "include"), mapped["command"])
        self.assertIn("VALUE=hello world", mapped["command"])
        self.assertIn("-std=c++17", mapped["command"])
        self.assertNotIn("-fplugin", mapped["command"])
        self.assertNotIn("@private", mapped["command"])
        self.assertNotIn("/remote/bin", mapped["command"])
        (index.parent / ".generated").unlink()
        self.cli("index", code=2)
        self.assertTrue(index.exists())
        for headers in (["../secret"], [".ssh"], ["/usr/include"], "array"):
            self.configure(index={"headers": headers})
            self.cli("dev", "--plan", code=2)


    def test_invalid_config_and_paths_never_start_ssh(self):
        for path in ("/", ".", "~", "~/", "~//", "~/.", "../secret", "sub/.."):
            self.cli("init", "--host", HOST, "--remote-dir", path, code=2)
        self.cli("init", "--host=-oBadOption", "--remote-dir", "remote", code=2)
        self.init()
        for path in ("../secret", "/etc", ".", "~/", "dir/../../escape"):
            self.cli("pull", path, code=2)
        self.assertFalse(self.log.exists())

    def test_task_list_and_plan_are_offline(self):
        self.init()
        self.configure(task={"prepare": ["mkdir -p inputs", "echo ready > inputs/state"],
                             "train": ["@push", "@task:prepare", "python3 -u train.py"]})
        self.assertEqual(self.cli("task").stdout.splitlines(), ["prepare", "train"])
        self.assertEqual(self.cli("task", "--list").stdout, self.cli("task").stdout)
        plan = self.cli("task", "train", "--plan", "--", "--epochs", "two words").stdout
        self.assertIn("01  push", plan)
        self.assertLess(plan.index("mkdir"), plan.index("echo ready"))
        self.assertLess(plan.index("echo ready"), plan.index("python3"))
        self.assertIn("task:prepare[1]", plan)
        self.assertIn("train.py --epochs 'two words'", plan)
        self.assertIn("未定义任务", self.cli("task", "missing", code=2).stderr)
        self.cli("task", "--list", "train", code=2)
        self.assertFalse(self.log.exists())

    def test_workflow_validation_precedes_any_upload(self):
        self.init()
        for task in (None, [], {"x": []}, {"x": [""]}, {"-bad": "true"},
                     {"x": "echo\0no"}, {"x": [{}]}, {"x": ["@push", "@task:typo"]},
                     {"a": "@task:b", "b": "@task:a"}):
            with self.subTest(task=task):
                self.configure(task=task)
                self.cli("dev", code=2)
        self.configure(task={"again": ["@push", "@build"]}, build=["@task:again"])
        result = self.cli("watch", "--initial", code=2)
        self.assertIn("build -> task:again -> build", result.stderr)
        self.configure(task={}, build="true", watch="@dev", dev="@watch")
        self.assertIn("循环引用", self.cli("dev", code=2).stderr)
        self.assertFalse(self.log.exists())

    def test_workflow_input_matrix_scopes_conditions_and_selective_download(self):
        self.init()
        self.configure(task={
            "report": {"inputs": {"channel": {"choices": ["debug", "release"]}},
                       "steps": ['printf "%s\\n" "$RCT_INPUT_CHANNEL" >> summary']},
            "sweep": {
                "description": "仿真",
                "inputs": {"seed": {"description": "种子"}, "mode": {"default": "fast", "choices": ["fast", "full"]}},
                "env": {"TEAM": "dev team"},
                "steps": [
                    "@push", "mkdir -p results",
                    {"uses": "@task:report", "with": {"channel": "release"}},
                    {"name": "仿真", "matrix": {"model": ["a b", "c"], "depth": [1, 2]},
                     "env": {"SIZE": 42}, "args": True, "cwd": "results",
                     "run": 'printf "%s\\n" "$TEAM|$SIZE|$RCT_INPUT_SEED|$RCT_MATRIX_MODEL|$RCT_MATRIX_DEPTH" >> ../summary && printf "%s\\n" >> ../summary'},
                    {"if": {"mode": "full"}, "run": "touch BAD"},
                    {"uses": "@pull", "paths": ["summary"]},
                ],
            },
        })
        plan = json.loads(self.cli("task", "sweep", "--plan", "--json").stdout)
        self.assertEqual(set(plan["inputs"]), {"seed", "mode"})
        self.assertEqual([s["kind"] for s in plan["steps"]], ["push"] + ["task"] * 7 + ["pull"])
        self.assertFalse(plan["steps"][-2]["enabled"])
        self.assertIn("depth=2", plan["steps"][4]["name"])
        for flags in ([], ["--set", "seed=1", "--set", "mode=???"],
                      ["--set", "seed=1", "--set", "xxx=2"], ["--set", "seed=1", "--set", "seed=1"]):
            self.cli("task", "sweep", *flags, code=2)
        self.assertFalse(self.log.exists())
        payload = "a b' $(touch BAD) ;=test"
        self.cli("task", "sweep", "--set", f"seed={payload}", "--", "with space", "$(touch BAD)")
        summary = (self.out / "summary").read_text().splitlines()
        expected = ["release"]
        for model in ("a b", "c"):
            for depth in (1, 2):
                expected.extend([f"dev team|42|{payload}|{model}|{depth}", "with space", "$(touch BAD)"])
        self.assertEqual(summary, expected)
        self.assertFalse(list(self.remote.rglob("BAD")))

    def test_workflow_retry_timeout_failure_and_cleanup(self):
        self.init()
        self.configure(dev=[
            "@push", {"name": "连接", "run": "echo x >> attempts; test $(wc -l < attempts) -gt 1",
                       "retry": 2, "retry_delay": 0},
            {"run": "exit 7", "allow_failure": True},
            {"name": "超时", "run": "sleep 6; touch BAD", "timeout": 1},
            {"run": "touch BAD"}, {"when": "failure", "run": "echo failure >> status; exit 50"},
            {"when": "always", "run": "echo cleanup >> status"},
            {"uses": "@pull", "paths": ["status"], "when": "always"},
        ])
        result = self.cli("dev", "--stats", code=124)
        self.assertIn("[允许失败]", result.stderr)
        self.assertIn("[重试]", result.stderr)
        self.assertEqual((self.remote / "attempts").read_text(), "x\nx\n")
        self.assertEqual((self.out / "status").read_text(), "failure\ncleanup\n")
        self.assertFalse((self.remote / "BAD").exists())
        self.configure(dev=[{"run": "exit 255"}, {"when": "always", "run": "touch BAD"}])
        self.cli("dev", code=255)
        self.assertFalse((self.remote / "BAD").exists())

    def test_workflow_rejects_invalid_options_and_cycles_offline(self):
        self.init()
        for step in ({"uses": "@task:x"}, {"uses": "build"}, {"uses": "@push", "run": "bad"},
                     {"run": "x", "timeout": 0}, {"run": "x", "retry": True},
                     {"run": "x", "matrix": {"val": list(range(257))}}, {"run": "x", "cwd": "../bad"},
                     {"run": "x", "env": {"x;echo": "oops"}}, {"run": "x", "on_fail": "1"},
                     {"run": "x", "if": {"unknown": False}}, {"uses": "@pull", "paths": ["../secret"]},
                     {"uses": "@run", "with": {"ABSENT": "oops"}}):
            with self.subTest(step=step):
                self.configure(task={"x": [step]})
                self.cli("dev", code=2)
        self.assertFalse(self.log.exists())

    def test_watch_change_filters_select_only_matching_branches(self):
        self.init()
        self.configure(watch=["@push", {"uses": "@build", "changes": ["src/*.cpp"]},
                              {"changes": ["*.py"], "run": "echo PYTHON_ONLY"}],
                       build="echo CPP_ONLY")
        self.start_watch("--initial", "--no-tty")
        self.wait_for_log("本轮成功")
        (self.local / "train.py").write_text("print(1)")
        self.wait_for_log("本轮成功", 2)
        (self.local / "src").mkdir()
        (self.local / "src/main.cpp").write_text("int i;")
        self.wait_for_log("本轮成功", 3)
        (self.local / "train.py").unlink()
        self.wait_for_log("本轮成功", 4)
        log = self.output.read_text()
        self.assertEqual(log.count("PYTHON_ONLY"), 3, log)
        self.assertEqual(log.count("CPP_ONLY"), 2, log)

    def test_task_preserves_shell_state_arguments_and_exit_code(self):
        self.init()
        self.configure(task={
            "env": ["mkdir -p experiments", "cd experiments", "export MODEL='tiny demo'"],
            "train": ["@task:env", 'printf "%s\\n" "$MODEL" > model', "printf '%s\\n'"],
            "failure": ["@task:env", "sh -c 'exit 27'", "touch BAD", "@run"],
        }, run="touch BAD")
        self.remote.mkdir(parents=True)
        args = ["--batch-size", "a b", "a'b", "$(touch BAD)", "; exit 0", ""]
        out = self.cli("task", "train", "--stats", "--", *args)
        self.assertEqual(out.stdout.splitlines(), args)
        self.assertIn("[统计] 任务", out.stderr)
        self.assertEqual((self.remote / "experiments/model").read_text(), "tiny demo\n")
        self.assertEqual(len(self.calls()), 1)
        failed = self.cli("task", "failure", code=27)
        self.assertIn("task:failure[2]", failed.stderr)
        self.assertEqual(len(self.calls()), 2)
        self.assertFalse(list(self.remote.rglob("BAD")))

    def test_task_embedded_in_build_run_and_custom_dev(self):
        self.init()
        self.configure(task={"env": "export TARGET=demo",
                             "compile": ["@task:env", "mkdir -p build", 'cp source "build/$TARGET"'],
                             "simulate": ["@task:env", 'cat "build/$TARGET"', "printf '%s\\n'"]},
                       build=["@task:compile", 'echo "$PWD/source:5: warning" >&2'],
                       run="@task:simulate", test=["test -f build/demo", "echo tests-ok"],
                       dev=["@push", "@build", "@test", "@pull", "@run"])
        (self.local / "source").write_text("simulation\n")
        out = self.cli("dev", "--pull", "--stats", "--", "--seed", "42")
        self.assertIn(f"{self.local}/source:5: warning", out.stderr)
        self.assertIn("[统计] 测试", out.stderr)
        self.assertEqual(out.stderr.count("[统计] 下载"), 1)
        self.assertLess(out.stdout.index("tests-ok"), out.stdout.index("simulation"))
        self.assertTrue(out.stdout.endswith("simulation\n--seed\n42\n"))
        self.assertEqual((self.out / "build/demo").read_text(), "simulation\n")

    def test_configurable_test_and_shell_use_remote_dir(self):
        self.init("--test", "printf '%s\\n'")
        self.remote.mkdir(parents=True)
        self.assertEqual(self.cli("test", "--", "-R", "a b").stdout, "-R\na b\n")
        shell = self.cli("shell", "--no-tty", stdin="pwd\necho shell-ok\nexit 17\n", code=17)
        self.assertEqual(shell.stdout, f"{self.remote}\nshell-ok\n")
        self.assertEqual(self.calls()[-1][-3], "-T")
        self.configure(test=["echo start", "false"], task={"check": ["@test", "touch BAD"]})
        self.cli("task", "check", code=1)
        self.assertFalse((self.remote / "BAD").exists())

    def test_v04_config_gets_default_workflows_without_rewriting(self):
        self.init("--build", "echo compiled", "--run", "echo hello")
        path = self.local / ".rct/config.json"
        legacy = json.loads(path.read_text())
        for key in ("dev", "watch", "test", "task", "log_builds"):
            del legacy[key]
        path.write_text(json.dumps(legacy))
        self.assertIn("暂无任务", self.cli("task").stdout)
        self.assertIn("ctest", self.cli("test", "--plan").stdout)
        self.assertIn("compiled\nhello", self.cli("dev").stdout)
        self.assertEqual(json.loads(path.read_text()), legacy)

    def test_logs_only_capture_build_output_and_its_own_status(self):
        self.init("--build", 'echo "$PWD/a.cpp:2: warning" >&2; printf partial',
                  "--run", "echo private; echo runtime >&2; exit 13")
        self.assertIn("暂无", self.cli("logs").stdout)
        self.assertFalse(self.log.exists())
        self.cli("dev", code=13)
        self.configure(build=["echo fail", "sh -c 'exit 17'"])
        self.cli("build", "--no-map", code=17)
        count = len(self.calls())
        recent = self.cli("logs", "-n", "1").stdout
        self.assertIn("退出码 17", recent)
        self.assertEqual(len(recent.splitlines()), 1)
        self.assertIn("fail", self.cli("logs", "--last").stdout)
        old = self.cli("logs", "2").stdout
        self.assertIn("dev  成功", old)
        self.assertIn(f"{self.local}/a.cpp:2: warning", old)
        self.assertIn("partial", old)
        self.assertNotIn("private", old)
        self.assertNotIn("runtime", old)
        self.assertNotIn("RCT_", old)
        self.cli("logs", "0", code=2)
        self.cli("logs", "3", code=2)
        self.assertEqual(count, len(self.calls()))
        self.configure(log_builds=False, build="echo unrecorded")
        self.cli("build")
        self.assertEqual(self.cli("logs", "-n", "1").stdout, recent)
        self.cli("push")
        self.assertFalse((self.remote / ".rct").exists())
        (self.local / ".rct/config.json").write_text("{")
        self.assertEqual(self.cli("logs", "-n", "1").stdout, recent)

    def test_logs_are_bounded_and_private(self):
        self.init()
        module = runpy.run_path(str(RCT))
        history = module["BuildHistory"](self.local)
        history.LIMIT, history.MAX_BYTES = 2, 24
        for i in range(3):
            history.start("build")
            history.write(b"hidden" + 60 * b"a" + str(i).encode())
            history.finish("成功")
        files = history.files()
        self.assertEqual(len(files), 2)
        self.assertTrue(files[0].read_bytes().endswith(b"2"))
        self.assertNotIn(b"hidden", files[0].read_bytes())
        self.assertEqual(files[0].stat().st_mode & 0o077, 0)

    @unittest.skipUnless(shutil.which("cmake") and shutil.which("cc") and shutil.which("c++"),
                         "需要 CMake 和 C/C++ 编译器")
    def test_ccache_workflow_handles_launcher_and_missing_tool(self):
        self.remote = self.home / "cache demo"
        self.cli("init", "--host", HOST, "--remote-dir", str(self.remote), "--ccache")
        self.assertIn("cache-stats", self.cli("task").stdout)
        (self.local / "CMakeLists.txt").write_text(
            "cmake_minimum_required(VERSION 3.15)\nproject(demo C CXX)\n"
            "add_executable(demo demo.c helper.cpp)\nenable_testing()\n"
            "add_test(NAME demo-test COMMAND demo)\n")
        (self.local / "demo.c").write_text("int main(void) { return 0; }\n")
        (self.local / "helper.cpp").write_text("int helper() { return 1; }\n")
        self.env["CCACHE_DIR"] = str(self.home / "ccache-dir")
        tools = self.home / "tools"
        tools.mkdir()
        binary = tools / "ccache"
        actual = shutil.which("ccache")
        if actual:
            binary.symlink_to(actual)
        else:
            binary.write_text('#!/bin/sh\nif [ "$1" = -s ]; then echo stats; exit 0; fi\nexec "$@"\n')
            binary.chmod(0o755)
        self.env["RCT_TEST_REMOTE_BIN"] = str(tools)
        self.cli("dev")
        cache = self.remote / "build/CMakeCache.txt"
        for lang in ("C", "CXX"):
            self.assertIn(f"CMAKE_{lang}_COMPILER_LAUNCHER:STRING=ccache", cache.read_text())
        self.assertNotIn("Configuring done", self.cli("build").stdout)
        self.assertTrue(self.cli("task", "cache-stats").stdout)
        self.assertIn("100% tests passed", self.cli("test", "--", "-R", "demo-test").stdout)
        # 在已有缓存的工程上重新编译同样的两个源文件。
        for name in ("demo.c", "helper.cpp"):
            (self.remote / name).touch()
        self.cli("build")
        if actual:
            counters = subprocess.run([actual, "--print-stats"], env=self.env, capture_output=True, text=True)
            if counters.returncode == 0:
                hits = sum(int(line.split()[1]) for line in counters.stdout.splitlines()
                           if line.startswith(("direct_cache_hit", "preprocessed_cache_hit")))
                self.assertGreaterEqual(hits, 2)
        # 无论宿主机是否预装 ccache，都模拟出当前项目找不到它的场景。
        binary.unlink()
        path = self.local / ".rct/config.json"
        tasks = json.loads(path.read_text())["task"]
        tasks["configure"][0] = tasks["configure"][0].replace("command -v ccache", "command -v missing-ccache-rct")
        self.configure(task=tasks)
        self.assertIn("使用普通编译", self.cli("build").stderr)
        self.assertNotIn("COMPILER_LAUNCHER:STRING=ccache", cache.read_text())

    def test_connect_and_disconnect(self):
        self.init()
        self.cli("connect")
        self.cli("disconnect")
        connect, disconnect = self.calls()
        self.assertEqual(connect[-3:], ["-T", HOST, "true"])
        self.assertEqual(disconnect[-3:], ["-O", "exit", HOST])
        self.assertEqual(connect[:-3], disconnect[:-3])

    def test_doctor_checks_without_building_or_creating_project(self):
        version = json.loads((RCT.parent / "package.json").read_text())["version"]
        self.assertEqual("rct " + version, self.cli("--version").stdout.strip())
        self.init("--build", "touch UNEXPECTED")
        report = self.cli("doctor").stdout
        for item in ("本地 rsync", "远程 rsync", "SSH 连接复用正常", "可创建", "环境检查通过"):
            self.assertIn(item, report)
        self.assertFalse(self.remote.exists())
        self.assertFalse((self.home / "UNEXPECTED").exists())
        self.assertIn("监听", report)
        self.remote.parent.mkdir(parents=True)
        self.remote.touch()
        self.assertIn("不可用", self.cli("doctor", code=2).stdout)

    def test_doctor_rejects_unsupported_remote_rsync(self):
        self.init()
        tools = self.home.parent / "old-tools"
        tools.mkdir()
        old = tools / "rsync"
        old.write_text("#!/bin/sh\necho 'rsync version 3.1.2'\n")
        old.chmod(0o755)
        self.env["RCT_TEST_REMOTE_BIN"] = str(tools)
        report = self.cli("doctor", code=2)
        self.assertIn("远程 rsync 3.1.2", report.stdout)
        self.assertIn("需要 3.1.3", report.stdout)

    def test_statistics_counts_and_combined_ssh(self):
        self.init("--build", "mkdir -p build && cp src build/app", "--run", "echo done")
        (self.local / "src").write_bytes(b"12345")
        result = self.cli("dev", "--stats")
        self.assertEqual(len(self.calls()), 2)
        self.assertIn("1 个文件，文件大小 5 B", result.stderr)
        self.assertRegex(result.stderr, r"发送 [1-9]\d* B")
        for name in ("上传", "编译", "运行", "总耗时"):
            self.assertRegex(result.stderr, rf"\[统计\] {name} \d+ ms")
        self.assertNotIn("[统计]", result.stdout)
        self.assertNotIn("Number of files", result.stdout)
        self.assertTrue(result.stdout.endswith("done\n"))
        result = self.cli("dev", "--pull", "--stats")
        self.assertIn("0 个文件", result.stderr)
        self.assertIn("[统计] 下载", result.stderr)
        self.assertIn("接收", result.stderr)
        self.assertEqual((self.out / "build/app").read_bytes(), b"12345")
        self.assertIn("预计 0 个文件", self.cli("push", "--stats", "--dry-run").stderr)

    def test_build_mapping_separate_streams_and_run_is_raw(self):
        self.init("--build", """echo "$PWD/a file.cpp:20:11: error"
echo "$PWD/b.c:7: warning" >&2
echo "/usr/include/other.h:17:2: note" >&2
echo "generated at $PWD/build"
printf partial""", "--run", 'echo "$PWD/a file.cpp:30:1: runtime"')
        result = self.cli("dev", "--stats")
        self.assertIn(f"{self.local}/a file.cpp:20:11", result.stdout)
        self.assertIn(f"{self.local}/b.c:7", result.stderr)
        self.assertIn("/usr/include/other.h:17:2", result.stderr)
        self.assertIn(f"generated at {self.remote}/build", result.stdout)
        self.assertIn(f"partial{self.remote}/a file.cpp:30:1: runtime", result.stdout)
        self.assertNotIn("RCT_", result.stdout + result.stderr)
        self.assertIn(f"{self.remote}/b.c:7", self.cli("build", "--no-map").stderr)

    def test_no_newline_prompts_remain_interactive(self):
        self.init("--build", "printf 'build?'; read answer", "--run", "printf 'run?'; read answer")
        with subprocess.Popen([RCT, "dev", "--no-tty", "--stats"], cwd=self.local, env=self.env,
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as proc:
            try:
                for prompt in (b"build?", b"run?"):
                    self.assertTrue(select.select([proc.stdout], [], [], 5)[0])
                    self.assertEqual(os.read(proc.stdout.fileno(), 1024), prompt)
                    proc.stdin.write(b"ok\n")
                    proc.stdin.flush()
                out, err = proc.communicate(timeout=5)
                self.assertEqual(proc.returncode, 0, (out, err))
            finally:
                if proc.poll() is None:
                    proc.kill()

    def start_watch(self, *options):
        self.output = self.home.parent / "watch.log"
        with self.output.open("wb") as log:
            self.watching = subprocess.Popen(
                [RCT, "watch", "--debounce", "0.15", *options], cwd=self.local,
                env=self.env, stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                start_new_session=True,
            )
        self.addCleanup(self.stop_watch)

    def stop_watch(self):
        if self.watching.poll() is None:
            os.killpg(self.watching.pid, signal.SIGINT)
            try:
                self.watching.wait(timeout=3)
            except subprocess.TimeoutExpired:
                os.killpg(self.watching.pid, signal.SIGKILL)
                self.watching.wait()
                self.fail("watch 未响应 Ctrl+C")
        self.assertEqual(self.watching.returncode, 130, self.output.read_text())

    def wait_for_log(self, text, count=1):
        until = time.monotonic() + 8
        while time.monotonic() < until and self.watching.poll() is None:
            if self.output.read_text().count(text) >= count:
                return
            time.sleep(0.02)
        self.fail(f"未收到 {text!r} 第 {count} 次\n{self.output.read_text()}")

    def test_watch_and_manual_commands_share_one_execution_slot_per_round(self):
        self.init("--build", "mkdir .busy || exit 81; echo LOCK_HELD; sleep 0.7; rmdir .busy",
                  "--run", "echo MANUAL_DONE")
        self.start_watch("--initial", "--rsync-only")
        self.wait_for_log("LOCK_HELD")
        self.assertIn("build", self.cli("dev", "--plan").stdout)
        manual = self.cli("dev")
        self.assertIn("[排队]", manual.stderr)
        self.assertIn("MANUAL_DONE", manual.stdout)
        self.wait_for_log("等待文件变化")
        self.assertNotIn("[排队]", self.cli("run").stderr)

    def test_watch_runs_custom_workflow_on_the_fast_path(self):
        self.init()
        self.configure(task={"environment": "export FILE=value",
                             "build-and-run": ["@push", "@build", "@run"]},
                       build=["@task:environment", 'cat "$FILE" >> compiled'],
                       run=["@task:environment", 'cat "$FILE" >> ran', "printf '%s\\n'"],
                       watch="@task:build-and-run")
        value = self.local / "value"
        value.write_text("1")
        self.start_watch("--initial", "--run", "--no-tty", "--", "--arg")
        self.wait_for_log("本轮成功")
        value.write_text("2")
        self.wait_for_log("本轮成功", 2)
        self.assertEqual((self.remote / "compiled").read_text(), "12")
        self.assertEqual((self.remote / "ran").read_text(), "12")
        self.assertEqual(self.output.read_text().count("--arg"), 2)
        self.assertEqual(len(self.calls()), 2)

    def test_watch_uses_configured_steps_only(self):
        self.init("--build", "touch BAD", "--run", "touch BAD")
        self.configure(task={"check": ["echo checked >> checks", "echo done"]},
                       watch=["@task:check", "@test"], test="test -f checks")
        self.remote.mkdir(parents=True)
        self.start_watch("--initial")
        self.wait_for_log("本轮成功")
        (self.local / "source").write_text("not uploaded")
        self.wait_for_log("本轮成功", 2)
        self.assertFalse((self.remote / "BAD").exists())
        self.assertFalse((self.remote / "source").exists())
        self.assertEqual((self.remote / "checks").read_text().splitlines(), ["checked"] * 2)
        self.assertFalse(any("--server" in call for call in self.calls()))

    def test_watch_multi_phase_stops_at_failed_test_and_resumes(self):
        self.init()
        self.configure(task={"pre": ["echo start >> trace", "test -f value"]},
                       build='echo "$PWD/a.c:1: warning" >&2',
                       test=['echo "$PWD/a.c:2: test"', "grep -q pass value"],
                       run="cat value >> trace", watch=["@push", "@task:pre", "@build", "@test", "@run"])
        value = self.local / "value"
        value.write_text("fail")
        self.start_watch("--initial", "--stats", "--no-tty")
        self.wait_for_log("本轮失败")
        self.assertIn("测试（未完成）", self.output.read_text())
        self.assertEqual((self.remote / "trace").read_text(), "start\n")
        value.write_text("pass")
        self.wait_for_log("本轮成功")
        self.assertEqual((self.remote / "trace").read_text(), "start\nstart\npass")
        self.assertIn(f"{self.local}/a.c:1: warning", self.output.read_text())
        self.assertIn(f"{self.remote}/a.c:2: test", self.output.read_text())
        self.assertEqual(len(self.calls()), 2)
        for index in ("1", "2"):
            entry = self.cli("logs", index).stdout
            self.assertIn("watch  成功", entry)
            self.assertIn("a.c:1: warning", entry)
            self.assertNotIn("a.c:2: test", entry)

    def test_watch_filters_and_coalesces_edits(self):
        self.init("--build", "cat value >> history", "--run", "touch BAD")
        self.start_watch("--rsync-only")
        self.wait_for_log("等待文件变化")
        for path in (".rct/out/file", ".env.local", "build/output", ".git/config"):
            ignored = self.local / path
            ignored.parent.mkdir(exist_ok=True, parents=True)
            ignored.write_text("ignored")
        time.sleep(0.7)
        self.assertFalse(self.log.exists())
        for value in ("a", "b", "last"):
            # 模拟编辑器的「写临时文件再重命名」操作。
            temp = self.local / "value.tmp"
            temp.write_text(value)
            temp.replace(self.local / "value")
            time.sleep(0.02)
        self.wait_for_log("本轮成功")
        self.assertEqual((self.remote / "history").read_text(), "last")
        self.assertFalse((self.remote / "BAD").exists())
        self.assertEqual(len(self.calls()), 2)

    def test_watch_recovers_and_queues_latest_edit(self):
        self.init("--build", """mkdir -p build
if grep -q bad value; then exit 19; fi
cat value >> history
while [ ! -f release ]; do sleep 0.05; done
cp value build/app""", "--run", "cat build/app")
        value = self.local / "value"
        value.write_text("bad")
        self.start_watch("--initial", "--run", "--pull", "--stats")
        self.wait_for_log("本轮失败")
        self.assertFalse(self.out.exists())
        self.assertIn("编译（未完成）", self.output.read_text())
        value.write_text("first")
        until = time.monotonic() + 8
        while not (self.remote / "history").exists() and time.monotonic() < until:
            time.sleep(0.02)
        self.assertTrue((self.remote / "history").exists(), self.output.read_text())
        value.write_text("intermediate")
        value.write_text("latest")
        (self.remote / "release").touch()
        self.wait_for_log("本轮成功", 2)
        self.assertEqual((self.remote / "history").read_text(), "firstlatest")
        self.assertEqual((self.out / "build/app").read_text(), "latest")
        self.assertIn("latest", self.output.read_text())
        self.assertEqual(self.output.read_text().count("[统计] 运行"), 2)
        time.sleep(0.7)
        calls = self.calls()
        self.assertEqual(len(calls), 6)  # 首次上传、常驻编译通道、两次下载和两次运行
        self.assertEqual(sum("--server" in call for call in calls), 3)
        self.assertEqual(self.output.read_text().count("[增量]"), 2)

    def test_watch_build_and_run_reuse_one_channel(self):
        self.init("--build", """printf '%s\\n' "$PWD/a.c:7: warning" "log $PWD/a.c" >&2
grep -q ok value""", "--run", """echo "$PWD/a.c:9: runtime"
printf '%s\\n'""")
        value = self.local / "value"
        value.write_text("bad")
        self.start_watch("--initial", "--run", "--no-tty", "--stats", "--", "two words", "$(touch BAD)")
        self.wait_for_log("本轮失败")
        self.assertNotIn("runtime", self.output.read_text())
        for i in (1, 2):
            value.write_text(f"ok {i}")
            self.wait_for_log("本轮成功", i)
        log = self.output.read_text()
        self.assertEqual(log.count(f"{self.local}/a.c:7: warning"), 3)
        self.assertEqual(log.count(f"log {self.remote}/a.c"), 3)
        self.assertEqual(log.count(f"{self.remote}/a.c:9: runtime"), 2)
        self.assertEqual(log.count("two words\n$(touch BAD)\n"), 2)
        self.assertFalse((self.remote / "BAD").exists())
        self.assertEqual(log.count("[统计] 运行"), 2)
        self.assertEqual(len(self.calls()), 2)  # 初次 rsync 一次，三轮编译和两轮运行共用一次 SSH

    def test_watch_cancel_waits_for_build_children_and_skips_old_run(self):
        self.init("--build", """if grep -q slow value; then
    sh -c 'trap "touch stopped; exit 0" TERM; echo READY; sleep 30' &
    wait
else
    test -f stopped && cat value >> history
fi""", "--run", "cat value >> runs")
        self.assertIn("--rsync-only", self.cli("watch", "--rsync-only", "--cancel-on-save", code=2).stderr)
        value = self.local / "value"
        value.write_text("slow")
        self.start_watch("--initial", "--cancel-on-save", "--run")
        self.wait_for_log("READY")
        (self.local / ".env").write_text("ignored")
        time.sleep(0.25)
        self.assertFalse((self.remote / "stopped").exists())
        value.write_text("intermediate")
        value.write_text("latest")
        self.wait_for_log("已停止旧编译")
        self.wait_for_log("本轮成功")
        self.assertEqual((self.remote / "history").read_text(), "latest")
        self.assertEqual((self.remote / "runs").read_text(), "latest")
        self.assertEqual(len(self.calls()), 3)

    def test_watch_stdin_is_forwarded_for_piped_input(self):
        self.init("--build", "true", "--run", 'read answer && echo "$answer" > response')
        with subprocess.Popen([RCT, "watch", "--initial", "--run", "--no-tty"], cwd=self.local,
                              env=self.env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              stderr=subprocess.STDOUT, start_new_session=True) as proc:
            try:
                proc.stdin.write(b"from pipe\n")
                proc.stdin.flush()
                output = b""
                while "本轮成功".encode() not in output:
                    self.assertTrue(select.select([proc.stdout], [], [], 5)[0], output)
                    chunk = os.read(proc.stdout.fileno(), 8192)
                    self.assertTrue(chunk, output)
                    output += chunk
                self.assertEqual((self.remote / "response").read_text(), "from pipe\n")
            finally:
                if proc.poll() is None:
                    proc.send_signal(signal.SIGINT)
                    proc.wait(timeout=5)

    def test_watch_channel_lost_after_submission_never_replays(self):
        self.init("--build", "cat value >> history")
        tools = self.home.parent / "remote-bin"
        tools.mkdir()
        interpreter = tools / "python3"
        # 模拟已执行命令、还没送达退出码就断开的服务器。
        interpreter.write_text(f"#!{sys.executable}\n" + """
import os, struct, sys
from pathlib import Path
root = os.getcwdb()
os.write(1, struct.pack("!cI", b"H", len(root)) + root)
sys.stdin.buffer.readline()
sys.stdin.buffer.readline()
os.write(1, struct.pack("!cI", b"S", 0))
with open("history", "a") as out:
    out.write(Path("value").read_text())
""")
        interpreter.chmod(0o755)
        self.env["RCT_TEST_REMOTE_BIN"] = str(tools)
        value = self.local / "value"
        value.write_text("a")
        self.start_watch("--initial")
        self.wait_for_log("本轮失败")
        self.assertIn("不重复执行", self.output.read_text())
        self.assertEqual((self.remote / "history").read_text(), "a")
        value.write_text("b")
        self.wait_for_log("本轮成功")
        self.assertEqual((self.remote / "history").read_text(), "ab")
        self.assertEqual(sum("--server" in call for call in self.calls()), 2)

    def test_watch_stop_cleans_active_build_group(self):
        self.init("--build", """sh -c 'trap "touch stopped; exit 0" TERM; echo READY; sleep 30' &
wait""")
        self.start_watch("--initial")
        self.wait_for_log("READY")
        # 仅通知本地进程。远端应通过 EOF 回收编译子进程。
        self.watching.send_signal(signal.SIGINT)
        self.watching.wait(timeout=5)
        self.assertTrue((self.remote / "stopped").exists())

    def test_watch_reuses_session_for_batches_and_directory_changes(self):
        self.init("--build", "true")
        nested = self.local / "src"
        nested.mkdir()
        self.start_watch("--initial", "--stats")
        self.wait_for_log("本轮成功")
        name = "src/空 格 ' $HOME;test.txt"
        payload = b"ab\n\0" * 9000
        for file, data in [(self.local / name, payload), (self.local / "empty", b"")]:
            file.write_bytes(data)
        (self.local / name).chmod(0o755)
        (self.local / ".env").write_text("ignored")
        self.wait_for_log("本轮成功", 2)
        self.assertIn("[增量] 已同步 2 个文件", self.output.read_text())
        self.assertEqual((self.remote / name).read_bytes(), payload)
        self.assertEqual((self.remote / "empty").stat().st_size, 0)
        self.assertTrue(os.access(self.remote / name, os.X_OK))
        self.assertFalse((self.remote / ".env").exists())
        target = self.local / name
        target.write_bytes(os.urandom(150000))
        target.chmod(0o644)
        self.wait_for_log("本轮成功", 3)
        self.assertEqual((self.remote / name).read_bytes(), target.read_bytes())
        self.assertEqual((self.remote / name).stat().st_mtime_ns, target.stat().st_mtime_ns)
        self.assertFalse(os.access(self.remote / name, os.X_OK))
        self.assertEqual(sum("--server" in call for call in self.calls()), 1)
        self.assertEqual(sum("receive_files()" in call[-1] for call in self.calls()), 1)
        nested.rename(self.local / "renamed")
        self.wait_for_log("本轮成功", 4)
        self.assertEqual(sum("--server" in call for call in self.calls()), 2)
        new_path = self.local / "renamed/new"
        new_path.write_text("new location")
        self.wait_for_log("本轮成功", 5)
        self.assertEqual((self.remote / "renamed/new").read_text(), "new location")
        self.assertEqual(self.output.read_text().count("[增量]"), 3)

    def test_watch_receiver_outage_retries_upload_but_runs_only_once(self):
        self.init("--build", "cat source >> history")
        # 中断模拟服务器端接收进程，SSH 和 rsync 仍可用。
        remote_bin = self.home.parent / "remote-bin"
        remote_bin.mkdir()
        interpreter = remote_bin / "python3"
        interpreter.write_text("#!/bin/sh\nexit 1\n")
        interpreter.chmod(0o755)
        self.env["RCT_TEST_REMOTE_BIN"] = str(remote_bin)
        source = self.local / "source"
        source.write_text("a")
        self.start_watch("--initial")
        self.wait_for_log("本轮成功")
        source.write_text("b")
        self.wait_for_log("本轮成功", 2)
        source.write_text("c")
        self.wait_for_log("本轮成功", 3)
        self.assertIn("改用 rsync", self.output.read_text())
        self.assertEqual((self.remote / "history").read_text(), "abc")
        self.assertEqual(sum("--server" in call for call in self.calls()), 3)
        self.assertEqual(sum("receive_files()" in call[-1] for call in self.calls()), 1)

    def test_watch_large_batch_uses_only_changed_files(self):
        self.init("--build", "true")
        (self.local / "untouched").write_text("original")
        (self.local / "src").mkdir()
        self.start_watch("--initial", "--stats")
        self.wait_for_log("本轮成功")
        # 若错误地回退到全量校对，远端单独修改的文件会被覆盖。
        (self.remote / "untouched").write_text("remote edit")
        names = ["#header", ";comment", "src/空 格\n换行"]
        for name in names:
            (self.local / name).write_text(name)
        with (self.local / "big").open("wb") as file:
            file.truncate(4 * 1024 * 1024 + 1)
        self.wait_for_log("本轮成功", 2)
        self.assertIn("4 个文件", self.output.read_text())
        for name in names:
            self.assertEqual((self.remote / name).read_text(), name)
        self.assertEqual((self.remote / "big").stat().st_size, 4 * 1024 * 1024 + 1)
        self.assertEqual((self.remote / "untouched").read_text(), "remote edit")
        self.assertEqual(len(self.calls()), 3)

    def test_watch_failed_file_list_forces_full_retry(self):
        self.init("--build", "echo built >> history")
        wrapper = self.local.parent / "rsync"
        wrapper.write_text(
            "#!/usr/bin/env python3\n"
            "import os, sys\n"
            "if any(s.startswith('--files-from=') for s in sys.argv): sys.exit(23)\n"
            f"os.execv({shutil.which('rsync')!r}, sys.argv)\n"
        )
        wrapper.chmod(0o755)
        self.start_watch("--initial")
        self.wait_for_log("本轮成功")
        for i in range(65):
            (self.local / str(i)).write_text(str(i))
        self.wait_for_log("本轮失败（退出码 23）")
        self.assertFalse((self.remote / "0").exists())
        (self.local / "next").write_text("latest")
        self.wait_for_log("本轮成功", 2)
        for i in range(65):
            self.assertEqual((self.remote / str(i)).read_text(), str(i))
        self.assertEqual((self.remote / "next").read_text(), "latest")
        self.assertEqual((self.remote / "history").read_text(), "built\nbuilt\n")

    def test_watch_index_does_not_rescan_regular_edits(self):
        module = runpy.run_path(str(RCT))
        self.init()
        config = json.loads((self.local / ".rct/config.json").read_text())
        project = module["Project"](self.local, module["parse_config"](config))
        watcher = module["Watcher"](project)
        self.addCleanup(watcher.close)
        previous = watcher.snapshot()
        if watcher.fd is None:
            self.skipTest("需要 inotify")
        def unexpected_scan():
            self.fail("普通保存不应扫描整个目录树")
        watcher.snapshot = unexpected_scan
        (self.local / "hello").write_text("value")
        readable, _, _ = select.select([watcher.fd], [], [], 2)
        self.assertTrue(readable)
        self.assertEqual(watcher.changes(previous, 0.03), ([Path("hello")], False))
        fast = module["UploadSession"](project)
        self.assertIsNone(fast.packet([Path("hello")] * (fast.MAX_FILES + 1)))
        with (self.local / "big").open("wb") as file:
            file.truncate(fast.MAX_BYTES + 1)
        self.assertIsNone(fast.packet([Path("big")]))
        (self.local / "link").symlink_to("hello")
        self.assertIsNone(fast.packet([Path("link")]))

    def test_upload_session_rejects_unsafe_paths_and_complex_filters(self):
        module = runpy.run_path(str(RCT))
        self.init()
        config = json.loads((self.local / ".rct/config.json").read_text())
        project = module["Project"](self.local, module["parse_config"](config))
        fast = module["UploadSession"](project)
        self.assertIsNone(fast.packet([Path("../outside")]))
        self.assertIsNone(fast.packet([Path(".rct/config.json")]))
        self.assertIsNone(fast.packet([self.local / ".rct/config.json"]))
        project.excludes.append("**/private.*")
        self.assertFalse(module["UploadSession"](project).enabled)

    def test_remote_receiver_does_not_follow_symlink(self):
        self.init("--build", "true")
        src = self.local / "src"
        src.mkdir()
        (src / "file").write_text("first")
        self.start_watch("--initial")
        self.wait_for_log("本轮成功")
        outside = self.home / "outside"
        outside.mkdir()
        (outside / "file").write_text("untouched")
        (self.remote / "src").rename(self.remote / "old")
        (self.remote / "src").symlink_to(outside)
        (src / "file").write_text("second")
        self.wait_for_log("本轮成功", 2)
        self.assertIn("改用 rsync", self.output.read_text())
        self.assertEqual((outside / "file").read_text(), "untouched")
        self.assertEqual((self.remote / "src/file").read_text(), "second")

    def test_first_transfer_without_mkpath(self):
        # -s 会把选项放进协议流，因此在本地入口拦截新版参数，模拟旧版的限制。
        wrapper = self.local.parent / "rsync"
        wrapper.write_text(
            "#!/usr/bin/env python3\n"
            "import os, sys\n"
            "if '--mkpath' in sys.argv: sys.exit('--mkpath: unknown option')\n"
            f"os.execv({shutil.which('rsync')!r}, sys.argv)\n"
        )
        wrapper.chmod(0o755)
        self.cli("init", stdin=f"{HOST}\n\n")
        (self.local / "main.cpp").write_text("int main() {}")
        self.assertIn("main.cpp", self.cli("push", "--dry-run").stdout)
        self.assertFalse((self.home / "rct").exists())
        self.cli("push")
        remote = self.home / "rct/demo"
        self.assertEqual((remote / "main.cpp").read_text(), "int main() {}")
        (remote / "build").mkdir()
        (remote / "build/demo").write_text("result")
        self.cli("pull")
        self.assertEqual((self.out / "build/demo").read_text(), "result")
        self.assertEqual(len(self.calls()), 3)

    def test_incremental_sync_and_explicit_deletion(self):
        self.init()
        src = self.local / "src"
        src.mkdir()
        file = src / "hello.c"
        file.write_text("one")
        ts = 1700000000000000000
        os.utime(file, ns=(ts, ts))
        for name in (".env", "build/app", ".git/config", ".ssh/key", "node_modules/pkg"):
            path = self.local / name
            path.parent.mkdir(exist_ok=True)
            path.write_text("ignored")
        self.cli("push", "--dry-run")
        self.assertFalse(self.remote.exists())
        self.cli("push", cwd=src)
        self.assertEqual(list(self.remote.iterdir()), [self.remote / "src"])
        target = self.remote / "src/hello.c"
        self.assertEqual(target.read_text(), "one")
        self.assertNotIn("hello.c", self.cli("push").stdout)
        file.write_text("two")
        os.utime(file, ns=(ts + 200000000, ts + 200000000))
        self.cli("push")
        self.assertEqual(target.read_text(), "two")
        file.unlink()
        (self.remote / "build").mkdir()
        binary = self.remote / "build/app"
        binary.touch()
        self.cli("push")
        self.assertTrue(target.exists())
        self.cli("push", "--delete", "--dry-run")
        self.assertTrue(target.exists())
        self.cli("push", "--delete")
        self.assertFalse(target.exists())
        self.assertTrue(binary.exists())

    def test_selective_pull(self):
        self.init("--artifact", "build/a b", "--artifact", "dist/a b")
        for path in ("build/a b", "dist/a b", "build/unwanted"):
            file = self.remote / path
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text(path)
        self.cli("pull", "--dry-run")
        self.assertFalse(self.out.exists())
        self.cli("pull")
        self.assertEqual(len(self.calls()), 2)
        for path in ("build/a b", "dist/a b"):
            self.assertEqual((self.out / path).read_text(), path)
        self.assertFalse((self.out / "build/unwanted").exists())
        self.cli("pull", "build")
        self.assertTrue((self.out / "build/unwanted").exists())
        self.cli("push")
        self.assertFalse((self.remote / ".rct").exists())

    def test_dev_uses_one_remote_command_and_preserves_arguments(self):
        self.init("--build", "mkdir -p build && cd build && touch ok",
                  "--run", "test -f build/ok && printf '%s\\n'")
        args = ("--flag", "two words", "a'b", "$(touch BAD)", "; exit 4")
        result = self.cli("dev", "--", *args)
        self.assertEqual(result.stdout.splitlines()[-len(args):], list(args))
        self.assertFalse((self.remote / "BAD").exists())
        calls = self.calls()
        self.assertEqual(len(calls), 2)
        for argv in calls:
            self.assertIn("-oControlMaster=auto", argv)
            self.assertIn("-oControlPath=~/.ssh/rct-%C", argv)
            self.assertIn("-oControlPersist=15m", argv)
            self.assertEqual(argv[argv.index("-p") + 1], "2222")

    def test_failure_stops_pipeline_and_returns_status(self):
        self.init("--build", "echo failed >&2; exit 17", "--run", "touch BAD")
        for args in (("build",), ("dev",), ("dev", "--pull")):
            self.remote.mkdir(parents=True, exist_ok=True)
            result = self.cli(*args, code=17)
            self.assertIn("failed", result.stderr)
        self.assertFalse((self.remote / "BAD").exists())
        self.assertFalse(self.out.exists())

    def test_missing_artifact_prevents_run(self):
        self.init("--build", "mkdir -p build", "--artifact", "build/missing", "--run", "touch BAD")
        self.cli("dev", "--pull", code=23)
        self.assertTrue((self.remote / "build").is_dir())
        self.assertFalse((self.remote / "BAD").exists())

    def test_missing_remote_directory_prevents_execution(self):
        self.init("--run", "touch BAD")
        self.cli("run", code=1)
        self.assertFalse((self.home / "BAD").exists())

    def test_live_output_and_input(self):
        self.init("--run", "echo ready; read line; echo \"$line\" >&2; exit 13")
        self.remote.mkdir(parents=True)
        with subprocess.Popen([RCT, "run", "--no-tty"], cwd=self.local, env=self.env,
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, text=True) as proc:
            try:
                self.assertTrue(select.select([proc.stdout], [], [], 5)[0])
                self.assertEqual(proc.stdout.readline(), "ready\n")
                self.assertEqual(proc.communicate("hello\n", timeout=5), ("", "hello\n"))
                self.assertEqual(proc.returncode, 13)
            finally:
                if proc.poll() is None:
                    proc.kill()

    @unittest.skipUnless(shutil.which("cmake") and shutil.which("cc"), "需要 CMake 和 C 编译器")
    def test_cmake_end_to_end(self):
        # CMake 把分号解析为列表分隔符。此处使用普通绝对路径，其他用例覆盖 shell 特殊字符。
        self.remote = self.home / "work" / "cmake demo"
        self.cli("init", "--host", HOST, "--remote-dir", str(self.remote))
        (self.local / "CMakeLists.txt").write_text(
            "cmake_minimum_required(VERSION 3.15)\nproject(demo C)\nadd_executable(demo demo.c)\n")
        (self.local / "demo.c").write_text(
            '#include <stdio.h>\nint main(void) { puts("hello from demo"); return 0; }\n')
        result = self.cli("dev", "--pull")
        self.assertIn("hello from demo", result.stdout)
        local_binary = self.out / "build/demo"
        self.assertTrue(os.access(local_binary, os.X_OK))
        self.assertEqual(local_binary.read_bytes(), (self.remote / "build/demo").read_bytes())
        self.assertEqual(list((self.out / "build").iterdir()), [local_binary])
        self.assertFalse((self.local / "build").exists())
        self.assertIn("hello from demo", self.cli("run").stdout)
        self.assertNotIn("Configuring done", self.cli("build").stdout)
        with (self.local / "CMakeLists.txt").open("a") as stream:
            stream.write('file(WRITE "${CMAKE_BINARY_DIR}/regenerated" "yes")\n')
        self.assertIn("hello from demo", self.cli("dev").stdout)
        self.assertEqual((self.remote / "build/regenerated").read_text(), "yes")


if __name__ == "__main__":
    unittest.main()
