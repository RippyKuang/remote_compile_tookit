# Remote Compile Toolkit

在本地编辑源码，通过 SSH 和 rsync 上传到服务器，在远端编译、测试、运行或调试。**想验证刚改的代码，用 `rct dev`。想每次保存后自动编译，用 `rct watch`。** 只有需要把生成的文件带回本地时才用 `rct pull`。

本文适用于 **0.5.1**。可以使用 [VS Code 插件](#vs-code-插件) 或[命令行](#快速上手)，两者共用项目里的 `.rct/config.json`。

[VS Code 插件](#vs-code-插件) · [远程断点调试](#远程断点调试) · [命令速查](#命令速查) · [命令行参数](#命令行参数) · [配置文件](#配置文件) · [任务与工作流](#任务与工作流) · [保存后自动编译](#保存后自动编译) · [编译缓存](#编译缓存) · [常见问题](#常见问题)

## VS Code 插件

**Remote Compile Toolkit** 适用于 VS Code 1.85 及以上版本。插件内置 `rct`，无需另装命令行脚本或 Node.js。运行插件的 Linux 或 WSL 环境仍需 Python 3.8+、OpenSSH 客户端和 rsync 3.1.3+。使用 WSL 时，在 WSL 窗口打开项目并将插件安装到 WSL。

在工具源码目录安装或升级插件。只有源码时先按[打包说明](#打包与验证插件)生成安装包。

```bash
code --install-extension ./dist/remote-compile-toolkit-0.5.1.vsix
```

也可以在 VS Code「扩展」面板的 `…` 菜单选择「从 VSIX 安装」。升级后如果仍显示旧界面，在命令面板执行 `Developer: Reload Window`。

1. 打开**本地项目根目录**，点击活动栏的云朵图标。也可按 `Ctrl+Shift+P` 搜索 `Remote Compile Toolkit`。插件只在可信工作区运行，打开侧边栏不会连接服务器。
2. 已有 `.rct/config.json` 时可直接使用。新项目点击「初始化项目」，在输入框填写 SSH 地址和远程目录。使用 CMake 和 ccache 时可选「初始化项目 · ccache」。创建配置后，核对 `run` 和 `artifacts`。
3. 标题栏的齿轮可编辑配置，`…` 打开可搜索的操作菜单。第一次使用时，先选「预览工作流」和 `dev` 检查本地计划。实际连接时按提示核对 SSH 指纹并完成认证，密码无需写入配置。

| 默认入口 | 用途 |
| --- | --- |
| 编译并运行 | 执行 `dev`，默认上传、编译并运行。自定义 `dev` 后入口显示「开发工作流」 |
| 调试 | 根据当前文件启动远程 C/C++ 或 Python 调试，断点和变量在本地编辑器里查看 |
| 监听保存 | 每次保存执行 `watch`，默认上传和编译。再次点击可停止。修改项目配置后请重启监听 |

**输出统一显示在「输出（Output）→ Remote Compile Toolkit」。** 运行和调试的标准输出、错误输出都会显示在这里。只有标题栏的「远程终端」会打开交互式 Shell。普通程序需要读一行文本时，在运行条目的右侧点击键盘图标，或执行「向运行中的程序输入一行」。

侧边栏显示当前阶段和耗时，成功后自动折叠。失败时点击诊断可跳到本地源码，更多错误见「问题」面板。修复源码后点击「重新执行」会从头运行同一条工作流，包含其中的上传或其他操作。监听模式会在下次保存时重试。

- **分步执行**。在 `…` 中搜索 `push`、`build`、`test` 等操作。默认「远程编译」只用服务器上现有的源码。搜索「编译历史」可打开之前保存在本地的编译日志。
- **训练和仿真**。在 [`task` 字段](#任务与工作流)添加任务后，展开「自定义任务」即可运行。用「带参数运行…」传入 `--epochs 10 --name "实验 A"`，插件自动插入分隔符 `--`。
- **多项目**。一个工作区文件夹对应一个项目，命令面板优先使用当前文件所属的项目。

### 远程断点调试

打开源文件，点击行号左侧设置断点。点击侧边栏的「调试」或编辑器右上角的调试按钮。命中断点后在「运行和调试」查看变量、监视表达式和调用栈。按 `F10` 单步跳过、`F11` 单步进入、`F5` 继续，`Shift+F5` 停止。

两种调试都走 SSH，插件会查询服务器上的实际路径并映射到当前本地项目，不用开放调试端口。调试器通过 SSH 复用连接或密钥登录，若使用密码，请确保连接复用可用。可在 `…` 中运行「检查环境」。

| 语言 | 需要准备 | 默认调试行为 |
| --- | --- | --- |
| C/C++ | VS Code 安装 Microsoft C/C++（`ms-vscode.cpptools`），服务器有 GDB 和编译工具 | 上传源码并编译。内置 CMake 模板使用远端独立的 `.rct/cmake-debug/` 目录生成 Debug 目标，保留日常 `build/` |
| Python | 远端目标解释器中安装 `debugpy`，例如在服务器执行 `python3 -m pip install debugpy` | 只上传源码，默认用远端 `python3` 调试当前 `.py` 文件。无需本地 Python 调试扩展 |

如果要固定脚本、虚拟环境、程序参数或编译方式，把需要的部分合并到 `.rct/config.json`。两个语言配置可独立省略。

```json
{
  "debug": {
    "cpp": {
      "build": ["mkdir -p build", "g++ -g -O0 main.cpp -o build/demo"],
      "program": "build/demo",
      "args": ["--seed", "42"],
      "gdb": "gdb",
      "stopAtEntry": false
    },
    "python": {
      "interpreter": ".venv/bin/python",
      "program": "train.py",
      "cwd": ".",
      "args": ["--epochs", "10"]
    }
  }
}
```

- `program`、`cwd` 相对远端项目根目录填写，`cwd` 默认是项目根目录。`args` 每个参数单独一项。两种语言都可以用 `stopAtEntry` 控制启动后是否立即暂停。
- C/C++ 默认从简单的 `run` 命令推断可执行文件和参数。`run` 包含任务引用、重定向或复杂 Shell 表达式时，显式填写 `debug.cpp.program`。指定程序后默认沿用常规 `build`，请确保带有调试符号。`debug.cpp.build` 可单独覆盖调试编译步骤，也可引用 `@task:名称`。`gdb` 可填远端命令名或绝对路径。
- Python 的 `interpreter` 选择**远端**解释器。示例中的 `.venv` 应在服务器创建并安装 `debugpy`。省略 `debug.python.program` 即可调试当前打开的 Python 文件。

想直接按 `F5` 启动，可在「运行和调试」中选择 Remote Compile Toolkit，也可将下面的配置加入项目 `.vscode/launch.json`。已有其他启动项时，仅追加 `configurations` 中的条目。将 `language` 固定成 `cpp` 或 `python` 可忽略当前文件类型。

```jsonc
{
  "version": "0.2.0",
  "configurations": [
    {
      "name": "Remote Compile Toolkit",
      "type": "rct",
      "request": "launch",
      "language": "auto"
    }
  ]
}
```

### 插件设置

在 VS Code 设置中搜索 `@ext:rct.remote-compile-toolkit`。这些选项控制插件如何调用 CLI，项目工作流仍写在 [`.rct/config.json`](#配置文件)。

| 设置 | 默认值 | 作用 |
| --- | --- | --- |
| `rct.quickActions` | `["dev", "debug", "watch"]` | 侧边栏常用操作及顺序，选 1 到 5 项。还可选 `build`、`run`、`test`、`push`、`pull`、`shell`、`history` |
| `rct.pythonPath` | `"python3"` | 用户设置中的 Python 解释器路径，例如 `/usr/bin/python3`。只填可执行文件，不附加参数 |
| `rct.showStats` | `true` | 在支持统计的命令上添加 `--stats`，显示各阶段耗时和传输量 |
| `rct.watchOptions` | `[]` | 监听时追加的选项，例如 `["--initial", "--cancel-on-save"]`。可用选项还有 `--run`、`--pull`、`--no-tty`、`--rsync-only`。`--cancel-on-save` 与 `--rsync-only` 互斥 |

### 使用 VS Code 任务

在命令面板选择「任务: 运行任务」，可以找到 Remote Compile Toolkit 的编译、运行、测试、开发、监听和自定义任务。要固定一组命令行参数，可在项目的 `.vscode/tasks.json` 中定义 `rct` 类型的任务。`action` 填子命令，`args` 按顺序填写每个参数，包括需要的 `--stats` 和 `--`。

下面的示例调用[训练任务](#组合训练仿真和测试) `train`，等同于 `rct task train --stats -- --epochs 10`。

```jsonc
{
  "version": "2.0.0",
  "tasks": [
    {
      "label": "训练 10 轮",
      "type": "rct",
      "action": "task",
      "args": ["train", "--stats", "--", "--epochs", "10"]
    }
  ]
}
```

## 快速上手

### 安装

| 位置 | 需要准备 |
| --- | --- |
| 本地 Linux 或 WSL | Python 3.8+、OpenSSH 客户端、rsync 3.1.3+ |
| 远程服务器 | SSH 服务、兼容 POSIX 的 Shell、rsync 3.1.3+，以及项目自己的构建和运行环境 |
| 远端可选工具 | Python 3.8+ 用于监听时复用上传通道，CTest 用于默认测试，ccache 用于缓存编译结果 |

默认 C/C++ 项目需要远端装有 CMake、编译器和 Make 或 Ninja。服务器无需安装 rct，本地也无需安装 Python 第三方包。

在**包含 `rct` 脚本的目录**执行安装。升级时可以重复执行，已有项目的配置会保留。

```bash
mkdir -p "$HOME/.local/bin"
install -m 755 ./rct "$HOME/.local/bin/rct"
export PATH="$HOME/.local/bin:$PATH"
rct --version
```

如果新终端找不到 `rct`，将上面的 `export` 一行加入 `~/.bashrc` 或 `~/.zshrc`。

### 第一次运行

假设本地项目在 `~/project/demo`，CMake 会生成 `build/demo`。进入**要编译的本地项目根目录**，执行一次初始化。

```bash
cd ~/project/demo
rct init
```

按提示输入 SSH 地址，例如 `dev@build.example.com` 或 SSH 别名 `builder`。远程目录直接回车会采用 `~/rct/demo`。rct 会在本地创建 [`.rct/config.json`](#配置文件)，这一步无需联网。

打开配置，确认 `host` 和 `remote_dir` 指向这个项目的专用目录，再核对 `run` 和 `artifacts`。如果实际生成的是 `build/server`，分别改成 `"./build/server"` 和 `["build/server"]`。

```bash
rct dev --plan        # 在本地检查将要执行的步骤
rct doctor            # 登录服务器检查连接、目录权限和工具
rct push --dry-run    # 预览哪些文件会上传
rct dev --stats       # 真正上传、编译、运行，并显示各阶段耗时
```

首次连接时按 OpenSSH 提示核对主机指纹并完成认证。支持密码、SSH 密钥和 ssh-agent。密码由 OpenSSH 处理，无需写入配置。

### 文件在哪里

| 操作 | 本地 | 远端 |
| --- | --- | --- |
| `rct push` 上传 | `~/project/demo/src/main.cpp` | `~/rct/demo/src/main.cpp` |
| `rct build` 编译 | 终端显示编译输出 | 生成 `~/rct/demo/build/demo` |
| `rct run` 运行 | 终端接收输入并显示结果 | 执行 `~/rct/demo/build/demo` |
| `rct pull` 下载 | 写入 `~/project/demo/.rct/out/build/demo` | 读取 `~/rct/demo/build/demo` |

## 命令速查

运行 `rct`、`rct -h` 或 `rct --help` 查看命令列表。每个子命令都支持 `-h` 和 `--help`，例如 `rct watch --help`。`rct --version` 显示本机版本。

除 `init` 在当前目录创建配置外，项目命令会从当前目录向上寻找最近的 `.rct/config.json`。在 `src/` 中执行 `rct push` 也会同步整个项目。下表按默认配置说明。

| 命令 | 做什么 | 什么时候用 |
| --- | --- | --- |
| [`rct init`](#初始化参数) | 在本地生成配置，已有配置时拒绝覆盖 | 第一次在项目中使用 |
| `rct connect` | 提前登录并建立可复用的 SSH 连接 | 想先完成认证，日常命令也会自动连接 |
| `rct disconnect` | 关闭当前服务器的复用连接 | 工作结束后提前断开，可能影响共用该连接的其他任务 |
| `rct doctor` | 检查配置、依赖、SSH 复用、远程目录和工具版本，不建目录、不执行项目命令 | 首次使用或排查环境问题 |
| [`rct push`](#上传和下载) | 增量上传源码，首次实际上传会创建远程目录 | 只同步文件 |
| `rct build` | 在远端执行 `build`，默认使用 CMake | 已上传源码，只想编译 |
| `rct run` | 在远端执行 `run`，默认运行 `./build/<本地项目目录名>` | 直接运行已有程序 |
| `rct test` | 在远端执行 `test`，默认在 `build/` 中运行 CTest | 验证已有构建结果 |
| [`rct pull`](#上传和下载) | 下载指定文件或目录到本地 `.rct/out/`，保留目录层级 | 取回程序、库或结果文件 |
| `rct dev` | 依次上传、编译、运行，任一步失败就停止 | 一次验证刚修改的代码 |
| [`rct watch`](#保存后自动编译) | 监听本地变化，每次保存后执行一轮 `watch`，默认上传并编译 | 持续开发，按 Ctrl+C 停止 |
| [`rct task [名称]`](#任务与工作流) | 不带名称时列出任务，带名称时执行对应任务 | 复用训练、仿真、检查等步骤 |
| `rct shell` | 在远端项目目录打开 Shell，用 `exit` 返回本地 | 交互调试或临时执行命令 |
| [`rct logs`](#编译日志) | 离线查看当前项目的本地编译历史 | 回看编译输出、耗时和退出状态 |

**默认只有 `push`、`dev` 和 `watch` 会上传源码。** 单独执行 `build`、`run`、`test` 或 `shell` 时使用服务器现有文件。自定义工作流是否上传，取决于展开后是否包含 `@push`。

## 命令行参数

### 初始化参数

可以用一条命令代替交互式 `rct init`。把示例地址和端口换成自己的。远程路径用单引号包起来，避免本地 Shell 把 `~` 展开为本机用户目录。

```bash
rct init --host dev@build.example.com -p 2222 --remote-dir '~/work/demo' \
  --run './build/server' --artifact build/server --artifact build/libdemo.so
```

| `rct init` 参数 | 写入配置或产生的效果 |
| --- | --- |
| `--host 地址` | 设置 `host`，省略时交互询问 |
| `-p 端口`、`--port 端口` | 设置 SSH 端口，省略时沿用 SSH 配置 |
| `--remote-dir 路径` | 设置 `remote_dir`，省略时询问，默认 `~/rct/<本地项目目录名>` |
| `--build '命令'` | 自定义远程编译命令，例如 `--build 'make -j4'` |
| `--ccache` | 生成[可选用 ccache 的 CMake 工作流](#编译缓存)，不能和 `--build` 同用 |
| `--run '命令'` | 设置默认运行命令，例如 `--run './build/server'` |
| `--test '命令'` | 设置测试命令，例如 `--test 'python3 -m pytest -q'` |
| `--artifact 路径` | 指定一个默认下载项。重复使用可填写多个，合并为 `artifacts` 数组 |

默认只下载 `build/<本地项目目录名>`。自定义了编译或运行命令且未指定 `--artifact` 时，默认下载整个 `build/`，建议按实际输出路径明确指定。初始化参数 `--run` 和 `--test` 只保存命令，不会立即执行。

### 通用参数

| 参数 | 支持的子命令 | 作用 |
| --- | --- | --- |
| `--plan` | `build`、`run`、`test`、`task`、`dev`、`watch` | 在本地展开工作流，显示顺序、来源、命令和参数。不联网、不执行，`watch` 也不会开始监听 |
| `--dry-run` | `push`、`pull` | 连接服务器比较文件，预览传输或删除清单，不写入项目文件 |
| `--stats` | `push`、`pull`、`build`、`run`、`test`、`task`、`dev`、`watch` | 将阶段耗时、总耗时和传输量写到标准错误，方便单独保存程序输出 |
| `--no-map` | `build`、`run`、`test`、`task`、`dev`、`watch` | 让工作流中编译阶段的诊断保留远程绝对路径，默认会映射为本地源码路径 |
| `--no-tty` | `build`、`run`、`test`、`task`、`dev`、`watch`、`shell` | 不申请远程伪终端，分开转发标准输出和标准错误。监听时还可启用[非交互执行](#保存后自动编译) |
| `--pull` | `dev`、`watch` | 加入下载步骤。默认 `rct dev --pull` 依次上传、编译、下载、运行 |
| `-- 参数...` | `run`、`test`、`task`、`dev`、`watch` | 分隔 rct 自身的选项和要传给远端程序的参数 |

在交互终端中，普通 SSH 命令默认申请远程伪终端，方便键盘输入。使用 `--stats` 时，文件大小指传输文件的原始大小，发送或接收字节数不含 SSH 和底层网络开销。预览只显示预计传输的文件数和大小。

### 给程序传参

把 rct 的选项写在 `--` 前面，把程序自己的选项写在后面。含空格的参数用引号包起来。

```bash
rct run -- --port 8080 "试验 A"          # 8080 是远程程序的参数，SSH 端口不变
rct test -- -R smoke                    # 默认配置下仅运行名称匹配 smoke 的 CTest 测试
rct dev --pull -- --verbose             # 下载成功后给程序传入 --verbose
rct run --no-tty --stats >result.txt    # 保存程序输出，统计仍显示在终端
```

`run`、`test` 和 `task` 把参数逐个转义，追加到展开后的最后一条 Shell 命令。`dev` 和 `watch` 传给最后一个运行阶段的最后一条命令。默认 `watch` 只有上传和编译，需要加 `--run` 才能传程序参数。

### 上传和下载

```bash
rct push --dry-run                  # 预览新增和修改的文件
rct push --delete --dry-run         # 同时预览会删除的远程文件
rct pull --dry-run                  # 按 artifacts 预览下载
rct pull build/demo build/libdemo.so
rct pull build                      # 临时下载整个构建目录
```

- `rct push` 会更新远程同名文件，默认保留远程多余文件。**`rct push --delete` 会删除远端未被排除、但本地已不存在的文件**，包括只在服务器生成的结果。先预览清单，把需要保留的目录加入 `exclude`。
- `rct pull [路径...]` 接受零个或多个相对于 `remote_dir` 的路径。显式传入的路径只替代本次的 `artifacts`。指定文件缺失时，下载会失败，后续步骤也会停止。
- `--dry-run` 只列出变化。预览上传不会创建远程目录，预览下载需要服务器上已有对应文件。

### 编译日志

| 用法 | 说明 |
| --- | --- |
| `rct logs` | 列出最近 10 条编译记录，最新编号为 1 |
| `rct logs -n 5` 或 `rct logs --limit 5` | 控制列表条数，必须是正整数 |
| `rct logs 2` | 查看倒数第二次编译的详细输出，编号从 1 开始 |
| `rct logs --last` | 等同于 `rct logs 1`，不能同时指定编号 |

每个编译阶段单独记录。即使之后的测试失败，成功的编译仍记为成功。日志位于本地 `.rct/logs/`，最多保留 30 条，每条保留输出末尾 1 MiB。独立的运行、测试和终端输出不写入编译日志。编译步骤本身可能打印敏感信息，可设置 `"log_builds": false` 关闭后续记录。

## 配置文件

编辑本地项目根目录的 `.rct/config.json`。保存后下一次执行命令就会读取新配置。正在运行的 `watch` 需要按 Ctrl+C 停止后重启。旧版项目可沿用原有的 `build`、`run` 字符串和 `artifacts` 清单。

[完整示例](#完整示例) · [字段速查](#字段速查) · [编译和运行命令](#怎么改编译和运行命令) · [上传排除规则](#上传排除规则)

### 完整示例

下面是目录名为 `demo`、使用默认 CMake 模板时的完整配置。换成自己的 SSH 地址、远程目录和实际产物路径即可。JSON 字符串用双引号，`true`、`false`、数字和 `null` 不加引号。不要写注释或在最后一项后加逗号。

```json
{
  "host": "dev@build.example.com",
  "port": null,
  "remote_dir": "~/rct/demo",
  "build": "([ -f build/CMakeCache.txt ] && ([ -f build/Makefile ] || [ -f build/build.ninja ]) || cmake -S . -B build) && cmake --build build --parallel",
  "run": "./build/demo",
  "test": "ctest --test-dir build --output-on-failure --no-tests=error",
  "task": {},
  "dev": ["@push", "@build", "@run"],
  "watch": ["@push", "@build"],
  "log_builds": true,
  "artifacts": ["build/demo"],
  "exclude": [
    "/build/",
    "/cmake-build-*/",
    ".env",
    ".env.*",
    ".venv/",
    "__pycache__/",
    "node_modules/",
    ".cache/",
    ".idea/",
    ".vscode/"
  ],
  "compress": true
}
```

### 字段速查

表中标为**必填**的字段需要保留。其他字段可以省略，rct 会使用表中的默认值。工作流可以是一条非空命令，也可以是按顺序执行的非空步骤数组。

| 字段 | 类型和默认值 | 怎么填 |
| --- | --- | --- |
| `host` | 字符串，必填 | SSH 用户和主机，如 `"dev@build.example.com"`，也可填 `~/.ssh/config` 中的别名 `"builder"`。端口另填 |
| `port` | 整数或 `null`，默认 `null` | `null` 沿用 SSH 设置。若平时用 `ssh -p 2222 builder`，填 `2222`。范围为 1 到 65535 |
| `remote_dir` | 字符串，必填 | 远程项目目录，也是每个执行阶段的起始目录。`~/rct/demo` 和 `rct/demo` 都相对 SSH 登录目录，也可用绝对路径 |
| `build` | 工作流，必填 | 远程编译步骤。默认模板复用 CMake 构建目录，也可换为 `"make -j4"` 等命令 |
| `run` | 工作流，必填 | 启动程序的命令及固定参数，例如 `"./build/server --config server.toml"` |
| `test` | 工作流，默认见完整示例 | 默认执行 CTest。Python 项目可改成 `"python3 -m pytest -q"` |
| `task` | 对象，默认 `{}` | 任务名到工作流的映射。字段名是单数 `task`，用 `rct task 名称` 调用 |
| `dev` | 工作流，默认 `["@push", "@build", "@run"]` | 执行一次 `rct dev` 时要做的事 |
| `watch` | 工作流，默认 `["@push", "@build"]` | 监听发现改动后，每轮要做的事。可直接引用任务 |
| `debug` | 可选对象 | 仅用于 VS Code [远程断点调试](#远程断点调试)，按语言配置 `cpp`、`python` |
| `log_builds` | 布尔值，默认 `true` | 是否在本地记录编译输出和状态。关闭后已有日志仍可查看 |
| `artifacts` | 非空字符串数组，必填 | `pull` 默认下载的文件和目录，如 `["build/demo", "build/libdemo.so"]` |
| `exclude` | 字符串数组，必填 | 上传时跳过的文件或目录。可以用 `[]` 关闭可配置的排除规则 |
| `compress` | 布尔值，必填 | 初始化为 `true`，对传输数据使用低级别压缩。带宽充足、CPU 紧张时可试 `false`，文件落盘格式不变 |

给每个项目分配单独的 `remote_dir`，不要使用 `/`、`~`、`.` 或包含 `..` 路径段的目录。`artifacts` 和 `pull` 的路径必须在远程项目内，不能使用绝对路径、`~` 前缀、单独的 `.` 或 `..` 路径段。

### 怎么改编译和运行命令

默认 `build` 先判断是否需要配置，再执行编译。

1. 检查 `build/CMakeCache.txt` 是否存在，并且 `build/Makefile` 和 `build/build.ninja` 中至少有一个存在。
2. 如果缺少缓存或构建文件，就运行 `cmake -S . -B build`。`-S .` 指定当前远程目录为源码目录，`-B build` 指定生成目录。配置失败时停止。
3. 执行 `cmake --build build --parallel` 并行编译。想限制并发时可以写成 `--parallel 4`。

常规 Make 和 Ninja 项目会在 `CMakeLists.txt` 变化后自动重新配置。如果项目每次构建前都要重新读取额外配置，可以把 `build` 写成 `"cmake -S . -B build && cmake --build build --parallel"`。

默认测试命令中，`--test-dir build` 指定 CTest 到哪里找测试，`--output-on-failure` 在测试失败时打印详细输出，`--no-tests=error` 让没有匹配测试的情况返回失败。

`rct init` 用本地目录名推测可执行文件名。假设实际程序在 `build/bin/server`，把 `run` 改成 `"./build/bin/server"`，把 `artifacts` 改成 `["build/bin/server"]`。如果连构建目录也从 `build/` 改到了 `out/`，记得同时修改 `build`、`run`、`test`、`artifacts` 和 `exclude` 中的路径。

### 上传排除规则

**`exclude` 控制上传，`artifacts` 控制下载。** 排除本地 `/build/` 可以保留远程编译缓存，仍然能下载远程的 `build/demo`。

| 默认规则 | 上传时跳过的内容 |
| --- | --- |
| `/build/` | 根目录下的 `build/`，仍会上传 `src/build/` |
| `/cmake-build-*/` | 根目录下的 `cmake-build-debug/`、`cmake-build-release/` 等 |
| `.env`、`.env.*` | 各层的 `.env`、`.env.local`、`.env.production` 等，也包括 `.env.example` |
| `.venv/`、`__pycache__/` | Python 虚拟环境和字节码缓存 |
| `node_modules/`、`.cache/` | Node.js 依赖和工具缓存 |
| `.idea/`、`.vscode/` | IDE 和编辑器的项目设置 |

开头的 `/` 表示从项目根目录匹配，末尾的 `/` 表示仅匹配目录，`*` 匹配同一层名称中的任意字符。想保留远端的训练结果，可在 `exclude` 中追加 `"/results/"`。

rct 始终跳过 `.git`、`.rct`、`.ssh` 和 `.aws`，不会自动读取 `.gitignore`。使用 `**`、字符组等复杂模式时，监听过滤和 rsync 的匹配结果可能不同，可用 `rct push --dry-run` 确认实际上传清单。

## 任务与工作流

用 `rct task` 或 `rct task --list` 在本地查看可用的任务名。`rct task 名称` 执行指定任务，`rct task 名称 --plan` 只预览。列出任务时不要同时传入名称。

### 组合训练、仿真和测试

这是一段**局部配置**。把同名字段合并到现有配置，保留连接、产物和排除规则等其他字段。已有 `task` 时，把需要的任务加到原对象中。

示例假设项目有 `train.py` 训练入口、`build/demo` 仿真程序，并通过 CTest 注册了测试。只做其中一项时，可以选用相关任务。

```json
{
  "task": {
    "env": ["export OMP_NUM_THREADS=4", "export MODE=debug"],
    "prepare": ["@task:env", "mkdir -p results"],
    "train": ["@push", "@task:prepare", "python3 -u train.py"],
    "check": ["@push", "@build", "@test"],
    "simulate": ["@task:check", "@run"]
  },
  "build": [
    "@task:env",
    "[ -f build/CMakeCache.txt ] || cmake -S . -B build",
    "cmake --build build --parallel 4"
  ],
  "run": ["@task:prepare", "./build/demo"],
  "test": "ctest --test-dir build --output-on-failure --no-tests=error",
  "watch": ["@task:check"],
  "dev": ["@task:simulate"]
}
```

```bash
rct task --list                           # 只在本地列出任务名，等同于 rct task
rct task train --plan -- --epochs 10      # 先检查任务展开顺序和最终参数
rct task train -- --epochs 10             # 上传、设置环境、创建目录、前台训练
rct task simulate -- --seed 42            # 上传、编译、测试，全部成功后启动仿真
rct watch --initial --no-tty --stats      # 立即检查一次，之后每次保存都编译并测试
```

例如 `rct task train --plan -- --epochs 10` 会打印下面的执行计划。左侧的 `task:env[2]` 表示命令来自 `env` 任务的第 2 步。

```text
01  push
02  task
    task:env[1]  export OMP_NUM_THREADS=4
    task:env[2]  export MODE=debug
    task:prepare[2]  mkdir -p results
    task:train[3]  python3 -u train.py --epochs 10
```

### 引用和执行规则

| 步骤写法 | 含义 |
| --- | --- |
| `"python3 train.py"` | 在服务器上运行一条 Shell 命令 |
| `"@task:prepare"` | 在当前位置展开 `task` 中的 `prepare`，支持嵌套引用 |
| `"@push"`、`"@pull"` | 调用内置上传或下载，上传保留远端多余文件，下载使用 `artifacts` |
| `"@build"`、`"@run"`、`"@test"` | 执行对应配置字段，编译阶段会应用路径映射和日志设置 |
| `"@dev"`、`"@watch"` | 展开相应工作流一次。只有命令行 `rct watch` 会持续监听 |

- **每个引用单独占一步。** 任务名允许字母、数字、下划线、点和连字符，不能以点或连字符开头。命令确实要以 `@` 开头时写成 `@@`。执行前会检查整个配置中的空步骤、未知引用和循环引用。嵌套最多 64 层，每个工作流展开时最多计入 4096 步，引用本身也计数。
- **连续命令共享工作目录和环境。** 内联的 `@task:名称` 也在同一个 Shell 里执行，前一步的 `cd` 和 `export` 对下一步生效。文件传输或调用其他内置工作流会分隔执行阶段，新阶段从 `remote_dir` 开始。因此示例在编译和运行时分别加载环境。
- **任一步返回非零退出码就停止本轮。** 把需要单独检查的命令分行写进数组。失败后跳过后续步骤，已完成的操作不回滚。单次命令返回相应退出码，监听模式会等待下次保存。
- **命令行选项只补上缺少的步骤。** `watch --run` 只在流程缺少 `@run` 时追加运行。`dev --pull` 和 `watch --pull` 保留已有的 `@pull`，否则在最后一次 `@run` 之前插入下载，没有运行步骤时加在末尾。配置里显式重复的步骤会照常执行。

只运行可信配置。`--plan` 会显示实际命令和参数，分享输出前请检查是否包含敏感信息。

## 保存后自动编译

`rct watch` 默认等待第一次保存，再执行 `["@push", "@build"]`。改过配置时，以 `rct watch --plan` 展开的步骤为准。例如把 `watch` 设为 `["@test"]`，每次保存只在远端已有文件上执行测试。

```bash
rct watch --initial --stats                # 启动即编译，之后保存就编译
rct watch --initial --run                  # 运行程序，需要时可从终端输入
rct watch --initial --run --no-tty --stats # 无需键盘输入的程序，适合高延迟网络
rct watch --initial --cancel-on-save       # 编译耗时长时，优先处理新代码
rct watch --run --pull -- --verbose        # 默认流程中先下载，再运行并传参
```

| `watch` 选项 | 作用 |
| --- | --- |
| `--initial` | 开始监听时立即执行一轮 |
| `--run` | 在流程中追加 `@run`，已有运行步骤时不会再加一次 |
| `--pull` | 按 `artifacts` 下载，默认在编译成功后、运行前执行 |
| `--debounce 秒数` | 最后一次变化后等待多久再执行，连续保存会合并。默认 0.08 秒，取值大于 0 且不超过 60，例如 `--debounce 0.5` |
| `--cancel-on-save` | 再次保存时停止当前编译进程组，清理后再编译最新代码。不会取消下载或正在运行的程序 |
| `--rsync-only` | 每轮上传都用 rsync 校对整个项目，关闭常驻通道。与 `--cancel-on-save` 互斥 |

其他可用选项见[通用参数](#通用参数)。默认一次只执行一轮，期间再次保存会排队，当前轮结束后再处理最新内容。长时间运行的训练或服务适合用 `rct task` 或 `rct run` 单独启动。

### 监听与网络

- Linux 优先用 inotify 记录变动路径。目录结构变化或事件丢失时重建索引，无法使用 inotify 时改为定时扫描。取消编译需要 inotify、常驻通道，以及展开后首次 `@push` 紧接 `@build`，条件不满足时改为排队。
- 首轮上传用 rsync 校对整个项目。远端有 Python 3.8+ 时，后续小批量修改可通过常驻 SSH 通道发送，看到 `[增量] 已同步` 就表示已使用这条通道。每批最多 64 个普通文件，原始内容合计最多 4 MiB。超限时可由 rsync 按改动清单传输。删除、目录变化、符号链接或复杂排除规则会触发完整校对。
- 从终端启动 `watch --no-tty` 时，首次上传后连续的非交互命令可以共用通道，直到下一次传输。需要键盘输入的程序请用 `watch --run`，编译脚本本身要读键盘时用 `watch --rsync-only`。如果远端也有人修改源码，建议每轮用 `--rsync-only` 重新校对。
- 上传失败后，下一次保存会重新校对项目。如果远端可能已经执行命令却在返回状态前断线，rct 会提示状态未知，避免自动重复运行。常驻通道异常时会回退到 rsync 和普通 SSH，恢复后可以重启监听。

## 编译缓存

**新项目**可以用 `rct init --ccache` 代替普通初始化。它生成 `"build": ["@task:configure", "cmake --build build --parallel"]` 和两个可编辑任务。

- `configure` 检查远端的 ccache 和 CMake 启动器设置。可用时为 C 和 C++ 启用缓存，缺少 ccache 时提示并继续普通编译。这个模板会管理 `build/` 中的两项编译器启动器设置。
- `cache-stats` 执行 `ccache -s`。服务器安装了 ccache 后，可运行 `rct task cache-stats` 查看远程账号的缓存统计。

**已有 CMake 项目**如果远端装有 ccache 且未使用其他编译器启动器，可以把下面两个任务加入现有 `task`。上传源码后执行一次 `rct task cache-on`，以后按原来的方式编译。

```json
{
  "task": {
    "cache-on": [
      "command -v ccache",
      "cmake -S . -B build -DCMAKE_C_COMPILER_LAUNCHER=ccache -DCMAKE_CXX_COMPILER_LAUNCHER=ccache"
    ],
    "cache-stats": "ccache -s"
  }
}
```

rct 不会安装系统软件或清空缓存。增量构建如果不需要重新编译源文件，编译器不会运行，缓存命中数也不会增加。

## 常见问题

| 现象 | 建议检查 |
| --- | --- |
| SSH 连不上，或不确定远端工具是否齐全 | 运行 `rct doctor`。`[!]` 是提醒，`[✗]` 表示检查失败。它会查看项目目录或上级目录的写权限，不会创建项目目录 |
| 运行的还是旧代码 | 默认 `rct run` 直接运行已有程序。修改源码后用 `rct dev`，自定义配置用 `rct dev --plan` 确认有上传和编译步骤 |
| 编译成功但找不到程序 | 用 `rct shell` 进入远程项目，执行 `ls -l build`，按实际输出路径修改 `run` 和 `artifacts` |
| `rct test` 提示没有测试 | 默认命令的 `--no-tests=error` 会让未匹配任何测试的执行失败。CMake 项目可在定义目标后用 `enable_testing()` 和 `add_test(NAME smoke COMMAND demo)` 注册测试，重新上传并构建 |
| 希望从报错跳转到本地源码 | 编译阶段会映射带行号的项目绝对路径。使用插件时点击侧边栏诊断或「问题」面板的对应行。用 `--no-map` 对照远程路径 |
| 终端输出延迟，或者想区分编译和网络耗时 | 用 `--stats` 查看各阶段耗时。程序自身也可能缓冲输出，例如 Python 可用 `python3 -u`。监听计时从合并保存后开始，按本地收到阶段标记的时间划分，短任务可能显示 0 ms |
| 上传出现 `--mkpath: unknown option` | 检查 `rct --version` 和 `command -v rct`，按[安装说明](#安装)更新正在使用的脚本。当前版本兼容 rsync 3.1.3 |

SSH 连接默认复用，空闲 15 分钟后自动关闭。单次命令通常返回 SSH、rsync 或远端程序的退出码。配置或参数错误通常返回 2，按 Ctrl+C 退出监听返回 130。

### 本地验证

在工具源码目录运行以下命令。测试用临时目录模拟 SSH 两端，实际调用 rsync、Shell 和可用的编译工具，不连接外部服务器。需要模拟其他版本的 rsync 时，可将 `RCT_TEST_REMOTE_BIN` 指向对应可执行文件所在目录。

```bash
python3 -m unittest discover -s tests -v
```

### 打包与验证插件

开发插件需要 Node.js 22+ 和 npm。在工具源码目录执行下列命令，生成 `dist/remote-compile-toolkit-0.5.1.vsix`。重新打包时会使用当前目录的 `rct` 脚本。

```bash
npm ci
npm test
npm run package
```

有 VS Code 的 `code` 命令、rsync 和 `c++` 编译器时，可执行 `python3 tests/run_vscode.py`。测试会在临时目录安装刚打好的 VSIX，启动独立的 VS Code 实例，在本地模拟服务器并验证开发工作流、任务和监听。日常使用的扩展和用户设置保持不变。

要一起验证真实断点，运行测试前将 `RCT_TEST_CPPTOOLS` 指向已安装的 Microsoft C/C++ 扩展目录，将 `RCT_TEST_DEBUGPY` 指向安装了 `debugpy` 的 Python 可执行文件。可分别启用。C/C++ 调试测试还需 GDB 和 CMake。测试会检查本地源码映射、单步后的变量值和 Output 里的两路输出。
