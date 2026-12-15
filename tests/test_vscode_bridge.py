"""离线测试 VS Code 调试准备阶段，不连接服务器。"""

import runpy
import unittest
from pathlib import Path


BRIDGE = runpy.run_path(str(Path(__file__).resolve().parents[1] / "vscode" / "bridge.py"))
ENGINE = BRIDGE["engine"]


class DebugPlanTest(unittest.TestCase):
    def setUp(self):
        self.config = ENGINE["parse_config"]({
            "host": "test@builder.invalid", "remote_dir": "~/demo", "build": ENGINE["DEFAULT_BUILD"],
            "run": "./build/demo --name 'a b'", "artifacts": ["build/demo"], "compress": True, "exclude": [],
        })

    def test_stock_cmake_isolated_debug(self):
        steps, target = BRIDGE["cpp_plan"](self.config, {})
        self.assertEqual([s.kind for s in steps], ["push", "build"])
        self.assertIn("CMAKE_BUILD_TYPE=Debug", steps[-1].script())
        self.assertEqual(target["program"], ".rct/cmake-debug/demo")
        self.assertEqual(target["args"], ["--name", "a b"])
        self.assertEqual(self.config["build"], ENGINE["DEFAULT_BUILD"])

    def test_custom_build_and_safe_target(self):
        self.config.update(run=["@task:env", "./demo"], task={"env": "export N=1"})
        with self.assertRaisesRegex(ValueError, "debug.cpp.program"):
            BRIDGE["cpp_plan"](self.config, {})
        steps, target = BRIDGE["cpp_plan"](self.config, {
            "build": ["@push", "@task:env", "c++ -g main.cpp -o demo"],
            "program": "demo", "args": ["a b", "中文"], "cwd": "tests"
        })
        self.assertEqual([step.kind for step in steps], ["push", "build"])
        self.assertIn("export N=1", steps[1].script())
        self.assertEqual(target["args"], ["a b", "中文"])
        for extra in ({"gdb": "gdb; echo wrong"}, {"program": "../demo"}, {"cwd": "/tmp"},
                      {"build": "@run"}, {"build": "@build"}, {"args": [1]}):
            with self.subTest(extra=extra), self.assertRaises(ValueError):
                BRIDGE["cpp_plan"](self.config, {"program": "demo", **extra})

    def test_python_active_script_or_explicit_entry(self):
        steps, target = BRIDGE["python_plan"]({}, "tests/任务.py")
        self.assertEqual([step.kind for step in steps], ["push"])
        self.assertEqual(target["program"], "tests/任务.py")
        self.assertEqual(target["interpreter"], "python3")
        _, target = BRIDGE["python_plan"]({"program": "train.py", "interpreter": ".venv/bin/python",
                                             "args": ["--n", "2"]}, "other.py")
        self.assertEqual(target["program"], "train.py")
        self.assertEqual(target["interpreter"], ".venv/bin/python")
        for file in ("", "../train.py", "/tmp/train.py", "main.cpp"):
            with self.subTest(file=file), self.assertRaises(ValueError):
                BRIDGE["python_plan"]({}, file)

    def test_named_targets_inherit_defaults_and_accept_only_launch_overrides(self):
        self.config["debug"] = {
            "python": {"interpreter": ".venv/bin/python", "args": ["a"]},
            "targets": {"训练": {"language": "python", "program": "train.py", "args": ["b"]}}}
        target = BRIDGE["target_options"](self.config, "python", "训练", {"args": ["c"]})
        self.assertEqual(target["interpreter"], ".venv/bin/python")
        self.assertEqual(target["program"], "train.py")
        self.assertEqual(target["args"], ["c"])
        for lang, name, override in (("cpp", "训练", {}), ("python", "undefined", {}),
                                     ("python", "训练", {"interpreter": "other"})):
            with self.assertRaises(ValueError):
                BRIDGE["target_options"](self.config, lang, name, override)


if __name__ == "__main__":
    unittest.main()
