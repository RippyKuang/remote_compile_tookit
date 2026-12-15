# Remote Compile Toolkit

## 项目功能

**在本地写代码，把编译、测试和运行交给服务器。** 在项目目录执行 `rct dev`，工具会用 rsync 增量上传源码，通过 SSH 在服务器上编译和运行程序，并把输出传回本地。

命令行工具 `rct` 和可选的 VS Code 插件共用 `.rct/config.json`。服务器只需提供 SSH、rsync 和项目所需的工具，无需安装 rct 或维护常驻服务。

| 想做的事 | 从这里开始 |
| --- | --- |
| 验证刚改好的代码 | `rct dev` 增量上传、远程编译并运行，输出回到本地 |
| 保存就编译 | `rct watch --initial` 先执行一轮，之后监听文件变化。也能配置为保存后跑测试 |
| 复用一组操作 | [在 `task` 中定义任务](#工作流的三种写法)，用 `rct task 名称` 调用，或[嵌入 `build`、`run` 等工作流](#把任务嵌入日常命令) |
| 断开连接后让任务继续 | [`rct task 名称 --detach`](#后台任务与断线重连) 提交到远端，用 `rct jobs` 看进度、日志和服务器资源 |
| 拿回产物或排查错误 | `rct pull` 下载指定文件，`rct logs` 查本地编译历史，`rct shell` 进入远程项目目录 |
| 改善 C/C++ 开发体验 | 可启用 ccache，运行 `rct index` 同步编译数据库和生成的头文件。插件支持 C/C++ 与 Python 远程断点调试 |

**0.7.5 使用指南**　[快速上手](#快速上手) · [命令速查](#命令速查) · [命令行参数](#命令行参数) · [编写 config.json](#配置文件) · [自定义 task 工作流](#任务与工作流) · [常见问题](#常见问题) · [VS Code 插件](#vs-code-插件)

## 快速上手

### 安装

| 位置 | 需要准备 |
| --- | --- |
| 本地 Linux 或 WSL | Python 3.8+、OpenSSH 客户端、rsync 3.1.3+ |
| 远程服务器 | SSH 服务、兼容 POSIX 的 Shell、rsync 3.1.3+，以及项目自己的构建和运行环境 |
| 远端可选工具 | Python 3.8+ 用于常驻上传通道、后台任务和测试面板，CTest 用于默认测试，ccache 用于缓存编译结果，`timeout` 用于单步限时 |

默认 C/C++ 项目需要远端装有 CMake、编译器和 Make 或 Ninja。本地 Python 只用标准库。

在**包含 `rct` 脚本的目录**执行安装。升级时可以重复执行，已有项目的配置会保留。

```bash
mkdir -p "$HOME/.local/bin"
install -m 755 ./rct "$HOME/.local/bin/rct"
export PATH="$HOME/.local/bin:$PATH"
rct --version
```

如果新终端找不到 `rct`，将上面的 `export` 一行加入 `~/.bashrc` 或 `~/.zshrc`。只想试用时，也可以用脚本的绝对路径代替下文的 `rct`。

### 第一次运行

下文用本地目录 `demo/` 举例。假设它是一个 CMake 项目，编译后生成 `build/demo`，有一个名为 `smoke` 的测试。已有项目可直接进入自己的项目根目录。

<details>
<summary>没有现成项目时，可在新的空目录中创建这个示例</summary>

在一个没有同名目录的位置执行。下面的程序会打印收到的第一个参数，方便核对远程传参。

```bash
mkdir demo && cd demo && {
cat > CMakeLists.txt <<'EOF'
cmake_minimum_required(VERSION 3.16)
project(demo LANGUAGES CXX)
add_executable(demo main.cpp)
enable_testing()
add_test(NAME smoke COMMAND demo smoke)
EOF
cat > main.cpp <<'EOF'
#include <iostream>
int main(int argc, char** argv) {
    std::cout << "Hello, " << (argc > 1 ? argv[1] : "world") << '\n';
    return 0;
}
EOF
}
```

</details>

**1. 在本地项目根目录执行 `rct init`。** 按提示输入 `user@host` 或 SSH 别名。远程目录直接回车会采用 `~/rct/demo`。也可以用下面一条命令填好两项，将 `builder` 换成自己的 SSH 地址。两种初始化方式选一种即可。

```bash
rct init --host builder --remote-dir '~/rct/demo'
```

**2. 检查生成的 [`.rct/config.json`](#完整示例)。** 确认 `remote_dir` 是项目专用目录。若程序实际生成在 `build/bin/server`，把 `run` 改为 `"./build/bin/server"`，把 `artifacts` 改为 `["build/bin/server"]`。

**3. 先预览，再执行。** 首次登录时按 OpenSSH 提示核对主机指纹并完成认证。密码、密钥或 ssh-agent 都由 SSH 处理，配置中无需填写密码。

```bash
rct dev --plan             # 本地展开计划，检查命令和顺序
rct doctor                 # 连接服务器，检查工具和目录权限
rct dev --stats -- Ada     # 上传、编译、运行。示例程序会打印 Hello, Ada
rct test -- -R smoke       # 在远程构建目录运行匹配的测试
rct pull                   # 按 artifacts 下载文件，可选
```

### 文件在哪里

| 内容 | 本地位置 | 远程位置 |
| --- | --- | --- |
| 项目根目录 | `demo/`，即包含 `.rct/config.json` 的目录 | `~/rct/demo/`，即 `remote_dir` |
| 源码 | `main.cpp` | 上传后为 `main.cpp`，保留相对路径 |
| 可执行文件 | 下载后为 `.rct/out/build/demo` | 编译后为 `build/demo`，默认在这里运行 |
| 日志 | `.rct/logs/` 保存本地编译历史 | `.rct/jobs/<编号>/` 保存后台任务的状态和输出 |
| 代码补全 | `.rct/index/` | 默认读取 `build/compile_commands.json` 和构建目录中的头文件 |

`rct init` 只在当前目录初始化，已有配置时拒绝覆盖。它会在缺少 `.rct/.gitignore` 时写入 `*`。其他项目命令向上查找最近的 `.rct/config.json`，所以在 `src/` 下执行 `rct push` 也会同步整个项目。

## 命令速查

运行 `rct`、`rct -h` 或 `rct --help` 查看命令列表，`rct --version` 显示脚本版本。每个子命令都有 `-h` 和 `--help`，例如 `rct task --help`。下表按默认配置说明，方括号表示可选参数。

| 命令 | 默认行为 |
| --- | --- |
| [`rct init`](#初始化参数) | 在当前目录生成配置，只在本地操作 |
| [`rct doctor`](#连接与远程终端) | 检查配置、本地依赖、SSH、远端目录和构建环境 |
| [`rct connect`](#连接与远程终端) | 提前登录，建立可复用的 SSH 连接 |
| [`rct disconnect`](#连接与远程终端) | 关闭到该服务器的复用连接 |
| [`rct push`](#上传和下载) | 增量上传源码，首次实际上传会创建远端项目目录 |
| [`rct pull [路径...]`](#上传和下载) | 下载文件或目录，省略路径时读取 `artifacts` |
| [`rct build`](#编译运行与测试) | 执行 `build`，在远端用 CMake 编译 |
| [`rct run`](#编译运行与测试) | 执行 `run`，启动远端已有程序 |
| [`rct test`](#编译运行与测试) | 执行 `test`，在已有构建目录中运行 CTest |
| [`rct dev`](#编译运行与测试) | 执行 `dev`，依次上传、编译、运行 |
| [`rct watch`](#保存后自动编译) | 持续监听本地变化，每次保存触发一轮 `watch`，默认上传、编译 |
| [`rct task [名称]`](#任务与工作流) | 省略名称时列出本地任务，指定名称时执行对应工作流 |
| [`rct jobs [编号]`](#后台任务与断线重连) | 查看远程任务和资源，跟踪输出、停止任务或下载产物 |
| [`rct index`](#同步编译数据库和头文件) | 将远端编译数据库和生成的头文件同步到本地 |
| [`rct shell`](#连接与远程终端) | 在远程项目根目录打开 Shell |
| [`rct logs [编号]`](#编译日志) | 离线查看本地编译历史 |

**哪些命令会上传代码？** 默认配置下有 `push`、`dev`、`watch` 的执行轮次和 `index --configure`。单独的 `build`、`run`、`test`、`shell` 使用服务器现有文件。自定义工作流看展开后有没有 `@push`。

## 命令行参数

[初始化](#初始化参数) · [SSH](#连接与远程终端) · [同步](#上传和下载) · [通用选项](#通用参数) · [传参](#给程序传参) · [监听](#保存后自动编译) · [后台任务](#后台任务与断线重连) · [编译历史](#编译日志) · [代码补全](#同步编译数据库和头文件)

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

默认的 `artifacts` 只包含 `build/<本地项目目录名>`。自定义了编译或运行命令且未指定 `--artifact` 时，默认下载整个 `build/`，建议按实际输出路径明确指定。初始化参数 `--run` 和 `--test` 只保存命令，不会立即执行。

### 连接与远程终端

`rct doctor` 在首次上传前也能执行。它检查可写的上级目录、两端 rsync 版本、SSH 复用以及构建命令中能识别的工具，不创建远程项目目录，也不执行项目脚本。`[!]` 是提醒，`[✗]` 表示必需项未通过。自定义命令所需的额外依赖仍需自行准备。

- `rct connect` 可以提前完成认证。其他远程命令也会自动登录。默认复用连接空闲 15 分钟后关闭，使用 `~/.ssh/rct-%C` 作为控制套接字路径。
- `rct disconnect` 提前关闭连接，可能影响共用此连接的其他会话。已成功提交的后台任务独立运行。
- `rct shell` 进入 `remote_dir` 后启动远端用户的 Shell，用 `exit` 返回本地。首次使用前先执行 `rct push`。用 `rct shell --no-tty` 可从管道读取命令，例如 `printf 'pwd\n' | rct shell --no-tty`。

### 上传和下载

```bash
rct push --dry-run                  # 预览新增和修改的文件
rct push --delete --dry-run         # 同时预览会删除的远程文件
rct pull --dry-run                  # 按 artifacts 预览下载
rct pull build/demo build/compile_commands.json
rct pull build                      # 临时下载整个构建目录
```

- `rct push` 会更新远程同名文件，默认保留远程多余文件。**`rct push --delete` 会删除远端未被排除、但本地已不存在的文件**，包括只在服务器生成的结果。先预览清单，把需要保留的目录加入 `exclude`。
- `rct pull [路径...]` 接受零个或多个相对于 `remote_dir` 的路径。显式传入的路径只替代本次的 `artifacts`。指定文件缺失时，下载会失败，后续步骤也会停止。
- `--dry-run` 只列出变化。预览上传不会创建远程目录，预览下载需要服务器上已有对应文件。

上传不会读取 `.gitignore`，也不会自动收集服务器上新建的文件。先核对[上传排除规则](#上传排除规则)。下载保留相对路径，同名文件会在 `.rct/out/` 中更新。若远程项目的上级目录也还不存在，首次 `push --dry-run` 可能报路径错误，可先用 `rct doctor` 检查。

### 编译运行与测试

`build`、`run`、`test`、`dev`、`watch` 和 `task 名称` 都是工作流入口。更改对应的配置字段就能改变命令的行为，无需修改脚本。

```bash
rct push && rct build       # 只上传、编译
rct run                     # 重跑已有程序
rct test                    # 运行全部测试
rct dev --pull --stats      # 默认按上传、编译、下载、运行的顺序执行
rct watch --run --plan      # 预览加入运行步骤后的一轮，不启动监听
rct task --list             # 列出已定义的任务，新配置可能为空
```

同一个本地项目的前台工作流会排队，命令行和插件共用这把锁。监听只在执行一轮时占用它，等待保存、预览和交互终端不占用。后台任务提交完成后释放本地锁。

### 通用参数

| 参数 | 支持的子命令 | 作用 |
| --- | --- | --- |
| `--plan` | `build`、`run`、`test`、`task`、`dev`、`watch` | 在本地展开工作流，显示顺序、来源、命令和参数。不联网、不执行，`watch` 也不会开始监听 |
| `--plan --json` | 同上 | 用 JSON 输出声明的输入、展开后的步骤、命令以及条件是否匹配。适合在脚本中检查配置 |
| `--set 名称=值` | 同上 | 为工作流的 `inputs` 传值。可以重复，每个名称只传一次，值有空格时用引号 |
| `--detach` | `task 名称` | 将非交互命令提交到远端后台，返回任务编号，详见[后台任务](#后台任务与断线重连) |
| `--dry-run` | `push`、`pull` | 连接服务器比较文件，预览传输或删除清单，不写入项目文件 |
| `--stats` | `push`、`pull`、`index`、`build`、`run`、`test`、`task`、`dev`、`watch` | 将阶段耗时、总耗时和可用的传输统计写到标准错误，方便单独保存程序输出 |
| `--no-map` | `build`、`run`、`test`、`task`、`dev`、`watch` | 让工作流中编译阶段的诊断保留远程绝对路径，默认会映射为本地源码路径 |
| `--no-tty` | `build`、`run`、`test`、`task`、`dev`、`watch`、`shell` | 不申请远程伪终端，分开转发标准输出和标准错误。监听时还可启用[非交互执行](#保存后自动编译) |
| `--pull` | `dev`、`watch` | 加入下载步骤。默认 `rct dev --pull` 依次上传、编译、下载、运行 |
| `-- 参数...` | `run`、`test`、`task`、`dev`、`watch` | 分隔 rct 自身的选项和要传给远端程序的参数 |

在交互终端中，普通 SSH 命令默认申请远程伪终端，方便键盘输入。使用 `--stats` 时，文件大小指传输文件的原始大小，发送或接收字节数不含 SSH 和底层网络开销。`--dry-run --stats` 的传输统计只显示预计文件数和大小。

**预览执行顺序**用 `--plan`，它不会检查远程命令是否存在。**预览文件变化**用 `--dry-run`，它会登录服务器比较文件。工作流的 `--json` 必须搭配 `--plan`，`rct jobs --json` 可单独查询状态。

### 给程序传参

把 rct 选项放在子命令之后、分隔符 `--` 之前。`--` 后的内容按独立参数转义，再追加到远程命令末尾。用引号保护空格或会被本地 Shell 展开的字符。

```bash
rct run -- "Ada Lovelace"            # 示例程序打印 Hello, Ada Lovelace
rct test -- -R smoke                 # -R 交给 CTest
rct dev --pull -- --verbose          # --pull 交给 rct，--verbose 交给程序
rct run --no-tty --stats >result.txt # 程序标准输出写入本地文件，统计走标准错误
```

`--set 名称=值` 给工作流声明的输入赋值，`-- 参数...` 把参数传给某条命令。`build` 只支持 `--set`，`run`、`test`、`task`、`dev`、`watch` 两者都支持。多步工作流可以用 `"args": true` 指定接收命令，详见[传参目标](#传参目标)。

### 保存后自动编译

`rct watch` 默认等待第一次保存，再执行 `["@push", "@build"]`。改过配置时，以 `rct watch --plan` 展开的步骤为准。例如把 `watch` 设为 `["@test"]`，每次保存只在远端已有文件上执行测试。

```bash
rct watch --initial --stats                # 启动即编译，之后保存就编译
rct watch --initial --run                  # 运行程序，需要时可从终端输入
rct watch --initial --run --no-tty --stats # 无需键盘输入的程序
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

其他可用选项见[通用参数](#通用参数)。默认一次只执行一轮，期间再次保存会排队，当前轮结束后再处理最新内容。长时间运行的程序适合用 `rct task` 或 `rct run` 单独启动。

#### 监听与网络

- Linux 优先用 inotify 记录变动路径。目录结构变化或事件丢失时重建索引，无法使用 inotify 时改为定时扫描。取消编译需要 inotify、常驻通道，以及展开后首次简单的 `@push` 紧接普通的 `@build` 命令块，条件不满足时改为排队。
- 首轮上传用 rsync 校对整个项目。远端有 Python 3.8+ 时，后续小批量修改可通过常驻 SSH 通道发送，看到 `[增量] 已同步` 就表示已使用这条通道。每批最多 64 个普通文件，原始内容合计最多 4 MiB。超限时可由 rsync 按改动清单传输。删除、目录变化、符号链接或复杂排除规则会触发完整校对。
- 从终端启动 `watch --no-tty` 时，首次上传后连续的非交互命令可以共用通道，直到下一次传输。需要键盘输入的程序请用 `watch --run`，编译脚本本身要读键盘时用 `watch --rsync-only`。如果远端也有人修改源码，建议每轮用 `--rsync-only` 重新校对。
- 上传失败后，下一次保存会重新校对项目。如果远端可能已经执行命令却在返回状态前断线，rct 会提示状态未知，避免自动重复运行。常驻通道异常时会回退到 rsync 和普通 SSH，恢复后可以重启监听。

监听读取的是启动时的配置。编辑配置后按 `Ctrl+C` 停止并重新启动。自定义 `watch` 可以用 [`changes`](#按输入和文件变化筛选) 限制哪些改动会触发特定步骤。

### 后台任务与断线重连

`rct task 名称 --detach` 将非交互任务提交给远端 Linux 服务器，需要远端 Python 3。这里先用 `@build` 编译示例，再让服务器运行测试，最后下载测试记录。在现有配置的 `task` 对象中加入 `report` 这一项。更多写法见[任务与工作流](#任务与工作流)。

```json
{
  "task": {
    "report": [
      "@push",
      "@build",
      { "name": "运行测试", "run": "ctest --test-dir build --output-on-failure --no-tests=error > build/tests.log 2>&1" },
      { "run": "cat build/tests.log", "when": "always" },
      { "uses": "@pull", "paths": ["build/tests.log"], "when": "always" }
    ]
  }
}
```

```bash
rct task report --detach --plan    # 本地检查顺序是否允许后台执行
rct task report --detach           # 上传和编译结束后返回任务编号
rct jobs                           # 查看任务和服务器资源
rct jobs abc123def456 --follow     # 换成实际的 12 位小写十六进制编号
rct jobs abc123def456 --pull       # 下载到 .rct/out/build/tests.log
```

**前台和后台的分界由展开后的步骤决定。** 开头连续的 `push`、`build`、`index` 阶段先在前台完成。中间至少有一条远端命令，可包含 `@run`、`@test` 或普通命令，不能穿插上传、下载、索引或编译阶段。末尾最多一个 `@pull`，只登记下载路径。没有该步骤时登记提交当时的 `artifacts`。后台成功或失败后都可手动取回已有文件。

| 用法 | 说明 |
| --- | --- |
| `rct jobs` | 显示此项目最近 100 个任务及服务器 CPU、内存等资源。首次上传前也能查看资源。可用 `nvidia-smi` 时还会显示 GPU 和显存 |
| `rct jobs 编号` | 显示状态和最近 100 行日志。`--tail N` 取 0 到 100000，初次最多读取最后 1 MiB。`--tail 0` 跳过已有日志 |
| `--follow` 或 `-f` | 持续跟踪到任务结束，退出码反映任务结果。可搭配 `--tail`。按 Ctrl+C 或在插件中停止跟踪，服务器上的任务继续运行 |
| `--retries N` | 跟踪时 SSH 断开后的连续重连上限，默认 8，范围 0 到 100。每次等待 1 到 15 秒，按字节位置继续读取。重连用非交互认证，需要可复用连接或密钥 |
| `--stop` | 请求停止该任务及其启动的进程组。之后可查询实际状态 |
| `--pull` | 下载任务声明的产物到本地 `.rct/out/`。建议任务结束后再下载 |
| `--json` | 输出状态数据，省略编号输出列表和资源信息，指定编号只输出该任务的状态 |

`--follow`、`--stop`、`--pull`、`--json` 互斥。前三项和 `--tail` 都需要编号，`--tail` 仅用于读日志。`--tail 0 -f` 可只看新输出。`jobs --json` 返回 `jobs` 和 `resources`，`jobs 编号 --json` 返回单个 `job`。状态有 `running`、`succeeded`、`failed`、`stopped` 和 `interrupted`，脚本可读取 `status` 和 `code` 判断结果。

提交成功表示服务器已接收任务。若提交时断线，先用 `rct jobs` 查询，避免重复启动。跟踪输出时重连会从上次已读的字节位置继续，重新执行 `rct jobs 编号 -f` 则按 `--tail` 选择起点。

每个任务的状态和日志在远端 `.rct/jobs/<编号>/status.json` 和 `output.log`，日志不会自动轮转。任务共用 `remote_dir`，不同任务最好写入各自的输出目录，下载时读取的是该路径下的当前文件。服务器重启或登录策略清理进程后，任务可能显示意外中断，计算不会自动恢复。

### 编译日志

| 用法 | 说明 |
| --- | --- |
| `rct logs` | 列出最近 10 条编译记录，最新编号为 1 |
| `rct logs -n 5` 或 `rct logs --limit 5` | 控制列表条数，必须是正整数 |
| `rct logs 2` | 查看倒数第二次编译的详细输出，编号从 1 开始 |
| `rct logs --last` | 等同于 `rct logs 1`，不能同时指定编号 |

编译阶段由工作流入口决定。比如在 `task` 中直接执行 `g++` 属于任务阶段，改成通过 `@build` 调用编译命令才会写入编译历史。

每个编译阶段单独记录。即使之后的测试失败，成功的编译仍记为成功。日志位于本地 `.rct/logs/`，最多保留 30 条，每条保留输出末尾 1 MiB。独立的运行、测试和终端输出不写入编译日志。编译步骤本身可能打印敏感信息，可设置 `"log_builds": false` 关闭后续记录。

编译历史只需本地项目中存在 `.rct/config.json`，即使正在编辑的 JSON 暂时无效也可查询。后台任务日志另用 `rct jobs 编号` 查看。

### 同步编译数据库和头文件

```bash
rct index --configure --stats   # 上传、用 CMake 生成数据库、同步到本地
rct index                       # 同步远端现有数据库和指定的头文件
```

`--configure` 执行 `cmake -S . -B <数据库所在子目录> -DCMAKE_EXPORT_COMPILE_COMMANDS=ON`，不调用项目自定义的 `build` 工作流。需要特殊的 CMake 参数或编译时才生成的头文件时，先完成项目构建，再用 `rct index`。自定义路径见 [index 配置](#代码补全配置)。

## 配置文件

`.rct/config.json` 是本地项目的配置入口，命令行和插件共用。请用 UTF-8 保存为标准 JSON。键和字符串用双引号，数字、`true`、`false` 和 `null` 不加引号。不要写注释、重复的键或尾随逗号。新命令会重新读取文件，运行中的监听需要重启。

[完整示例](#完整示例) · [字段速查](#字段速查) · [改用其他构建方式](#怎么改编译和运行命令) · [排除规则](#上传排除规则) · [编译缓存](#编译缓存) · [工作流详解](#任务与工作流) · [代码补全](#代码补全配置) · [调试](#调试配置) · [测试面板](#测试面板配置)

### 完整示例

在 `demo/` 内用默认 CMake 模板初始化，生成的配置等价于下面的内容。把 `host` 换成自己的 SSH 地址，再按实际情况修改 `remote_dir`、`run` 和 `artifacts`。

```json
{
  "host": "dev@build.example.com",
  "port": null,
  "remote_dir": "~/rct/demo",
  "build": "([ -f build/CMakeCache.txt ] && ([ -f build/Makefile ] || [ -f build/build.ninja ]) || cmake -S . -B build -DCMAKE_EXPORT_COMPILE_COMMANDS=ON) && cmake --build build --parallel",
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

**后文的 JSON 片段只列出需要改动的字段。** 例如，片段中出现 `task.check` 时，只需将 `check` 加到已有的 `task` 对象里。要替换 `dev`、`build` 等已有字段，直接修改对应的值。数组整体替换。保存后运行 `rct dev --plan` 或 `rct task 名称 --plan` 检查。

### 字段速查

表中标为**必填**的字段需要保留。其他字段可以省略，rct 会使用表中的默认值。工作流可以写成一条非空命令、非空步骤数组或含 `steps` 的[工作流对象](#工作流的三种写法)。

| 字段 | 类型和默认值 | 怎么填 |
| --- | --- | --- |
| `host` | 字符串，必填 | SSH 用户和主机，如 `"dev@build.example.com"`，也可填 `~/.ssh/config` 中的别名 `"builder"`。端口另填 |
| `port` | 整数或 `null`，默认 `null` | `null` 沿用 SSH 设置。若平时用 `ssh -p 2222 builder`，填 `2222`。范围为 1 到 65535 |
| `remote_dir` | 字符串，必填 | 远程项目目录，也是每个执行阶段的起始目录。`~/rct/demo` 和 `rct/demo` 都相对 SSH 登录目录，也可用绝对路径 |
| `build` | 工作流，必填 | 远程编译步骤。默认模板复用 CMake 构建目录，也可换为 `"make -j4"` 等命令 |
| `run` | 工作流，必填 | 启动程序的命令及固定参数，例如 `"./build/server --config server.toml"` |
| `test` | 工作流，默认见完整示例 | 默认执行 CTest。Python 项目可改成 `"python3 -m pytest -q"` |
| `task` | 对象，默认 `{}` | [任务名到工作流的映射](#任务与工作流)。字段名是单数 `task`，用 `rct task 名称` 调用 |
| `dev` | 工作流，默认 `["@push", "@build", "@run"]` | 执行一次 `rct dev` 时要做的事 |
| `watch` | 工作流，默认 `["@push", "@build"]` | 监听发现改动后，每轮要做的事。可直接引用任务 |
| `debug` | 可选对象 | VS Code [远程断点调试](#调试配置)使用的 `cpp`、`python` 默认值及 `targets` 命名入口 |
| `testing` | 可选对象 | [VS Code 测试面板](#测试面板配置)的框架、目录、解释器和准备命令 |
| `index` | 可选对象 | [C/C++ 补全](#代码补全配置)所需的编译数据库和头文件目录 |
| `log_builds` | 布尔值，默认 `true` | 是否在本地记录编译输出和状态。关闭后已有日志仍可查看 |
| `artifacts` | 非空字符串数组，必填 | `pull` 默认下载的文件和目录，如 `["build/demo", "build/libdemo.so"]` |
| `exclude` | 字符串数组，必填 | 上传时跳过的文件或目录。可以用 `[]` 关闭可配置的排除规则 |
| `compress` | 布尔值，必填 | 初始化为 `true`，对传输数据使用低级别压缩。带宽充足、CPU 紧张时可试 `false`，文件落盘格式不变 |

给每个项目分配单独的 `remote_dir`，不要使用 `/`、`~`、`.` 或包含 `..` 路径段的目录。`artifacts` 和 `pull` 的路径必须在远程项目内，不能使用绝对路径、`~` 前缀、单独的 `.` 或 `..` 路径段。

- `host` 单独填写主机名、IPv4、`user@host` 或 SSH 别名。需要指定端口、跳板机或 IPv6 地址时可在 `~/.ssh/config` 中定义别名。不要将 `ssh`、`-p` 或 `:端口` 拼进 `host`。
- `remote_dir` 中的 `~/` 只表示远端登录目录。输出里 `./rct/demo/` 与配置里的 `~/rct/demo` 指向同一位置。这里和 `artifacts` 填路径，避免使用 Shell 变量。
- 可选的 `$schema` 供编辑器指定 JSON Schema，插件已关联仓库的 [config.schema.json](vscode/config.schema.json)。命令行不依赖此字段。`debug` 和 `testing` 供插件使用，不能用 `rct dev --plan` 验证调试器和测试面板。

### 怎么改编译和运行命令

默认 `build` 先判断是否需要配置，再执行编译。

1. 检查 `build/CMakeCache.txt` 是否存在，并且 `build/Makefile` 和 `build/build.ninja` 中至少有一个存在。
2. 如果缺少缓存或构建文件，就运行 `cmake -S . -B build -DCMAKE_EXPORT_COMPILE_COMMANDS=ON`。`-S .` 指定当前远程目录为源码目录，`-B build` 指定生成目录，最后一项让 Make 或 Ninja 生成编译数据库。配置失败时停止。
3. 执行 `cmake --build build --parallel` 并行编译。想限制并发时可以写成 `--parallel 4`。

常规 Make 和 Ninja 项目会在 `CMakeLists.txt` 变化后自动重新配置。如果项目每次构建前都要重新读取额外配置，可以把 `build` 写成 `"cmake -S . -B build && cmake --build build --parallel"`。

默认测试命令中，`--test-dir build` 指定 CTest 到哪里找测试，`--output-on-failure` 在测试失败时打印详细输出，`--no-tests=error` 让没有匹配测试的情况返回失败。

`rct init` 用本地目录名推测可执行文件名。假设实际程序在 `build/bin/server`，把 `run` 改成 `"./build/bin/server"`，把 `artifacts` 改成 `["build/bin/server"]`。如果连构建目录也从 `build/` 改到了 `out/`，记得同时修改 `build`、`run`、`test`、`artifacts`、`exclude` 以及 `index` 中的路径。

**Makefile 项目**可以保留默认 `dev` 和 `watch`，只修改下面几个字段。示例假设 `make` 把程序放在 `build/demo`，`make check` 负责测试。

```json
{
  "build": "make -j4",
  "run": "./build/demo",
  "test": "make check",
  "artifacts": ["build/demo"]
}
```

**Python 项目**也要保留必填的 `build`。下面在运行前检查 `main.py` 语法，保存后上传并执行 `unittest`，用 `rct pull` 下载程序生成的 `results/`。如果无需任何构建或语法检查，可把 `build` 写成 `"true"`，并从 `dev` 中移除 `"@build"`。

```json
{
  "build": "python3 -m py_compile main.py",
  "run": "python3 -u main.py",
  "test": "python3 -m unittest discover -s tests",
  "dev": ["@push", "@build", "@run"],
  "watch": ["@push", "@test"],
  "artifacts": ["results"]
}
```

上面的命令均在远程执行。需要虚拟环境时，在服务器创建它并把命令中的 `python3` 改为 `.venv/bin/python`。只下载确实存在的路径，把服务器独有的输出目录加入 `exclude`。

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

开头的 `/` 表示从项目根目录匹配，末尾的 `/` 表示仅匹配目录，`*` 匹配同一层名称中的任意字符。想保留远端的输出文件，可在 `exclude` 中追加 `"/results/"`。

rct 始终跳过 `.git`、`.rct`、`.ssh` 和 `.aws`，不会自动读取 `.gitignore`。使用 `**`、字符组等复杂模式时，监听过滤和 rsync 的匹配结果可能不同，可用 `rct push --dry-run` 确认实际上传清单。

### 编译缓存

**新项目**可以用 `rct init --ccache` 代替普通初始化。它生成 `"build": ["@task:configure", "cmake --build build --parallel"]` 和两个可编辑任务。

- `configure` 检查远端的 ccache 和 CMake 启动器设置。可用时为 C 和 C++ 启用缓存，缺少 ccache 时提示并继续普通编译。这个模板会管理 `build/` 中的两项编译器启动器设置。
- `cache-stats` 执行 `ccache -s`。服务器安装了 ccache 后，可运行 `rct task cache-stats` 查看远程账号的缓存统计。

**已有 CMake 项目**如果远端装有 ccache 且未使用其他编译器启动器，可以把下面两个任务加入现有 `task`。上传源码后执行一次 `rct task cache-on`，以后按原来的方式编译。

```json
{
  "task": {
    "cache-on": [
      "command -v ccache",
      "cmake -S . -B build -DCMAKE_EXPORT_COMPILE_COMMANDS=ON -DCMAKE_C_COMPILER_LAUNCHER=ccache -DCMAKE_CXX_COMPILER_LAUNCHER=ccache"
    ],
    "cache-stats": "ccache -s"
  }
}
```

rct 不会安装系统软件或清空缓存。增量构建如果不需要重新编译源文件，编译器不会运行，缓存命中数也不会增加。

## 任务与工作流

**把几条需要反复执行的命令放进 `task`，给它们起一个名字。** 在终端用 `rct task 名称` 单独执行，在配置里用 `"@task:名称"` 复用。`build`、`run`、`test`、`dev`、`watch` 和每个自定义任务都使用同一套工作流语法。

[三种写法](#工作流的三种写法) · [组合工作流](#把任务嵌入日常命令) · [引用](#引用和执行规则) · [步骤字段](#结构化步骤) · [输入与环境](#输入与环境变量) · [传参](#传参目标) · [条件](#按输入和文件变化筛选) · [失败处理](#失败处理与重试) · [矩阵](#矩阵执行) · [读懂计划](#查看执行计划)

```text
rct task [--list]
rct task 名称 [--plan [--json]] [--set 名称=值]... [--detach]
             [--no-map] [--stats] [--no-tty] [-- 参数...]
```

### 工作流的三种写法

将下面的三个任务加进 `.rct/config.json` 的 `task` 对象。任务名区分大小写，可以用中文、英文字母、数字和下划线，首字符之后还可以用 `.` 和 `-`。名称中不能有空格、`/` 或 `:`。

```json
{
  "task": {
    "where": "pwd",
    "check": ["@push", "@build", "@test"],
    "greet": {
      "description": "给指定的人打招呼",
      "env": { "PREFIX": "Hello" },
      "steps": [
        "@push",
        "printf '%s, %s\\n' \"$PREFIX\""
      ]
    }
  }
}
```

| 形式 | 何时用 | 例子会做什么 |
| --- | --- | --- |
| 字符串 | 一条远程命令或一个引用 | `where` 打印服务器上的项目路径。需要该目录已存在 |
| 非空数组 | 依次串起多个命令和引用 | `check` 上传、编译、测试，默认任一步失败就跳过后续普通步骤 |
| 工作流对象 | 需要说明、输入或环境变量 | `greet` 上传后将 `PREFIX` 导出到远程 Shell，由 `printf` 打印传入的姓名 |

```bash
rct task                              # 和 rct task --list 相同，只在本地列出任务名
rct task greet --plan -- "Ada Lovelace"
rct task greet -- "Ada Lovelace"      # 输出 Hello, Ada Lovelace
rct task where                        # 打印远程项目目录
rct task check --stats -- -R smoke    # -R smoke 追加到最后的 CTest 命令
```

`--list` 与任务名互斥。预览、传入参数和后台提交都要给出任务名。任务没有隐含的上传或编译步骤，按需添加 `@push`、`@build`。其他选项见[通用参数](#通用参数)。例如 `rct task check --detach` 会先上传并编译，再把测试交给[后台任务](#后台任务与断线重连)。

工作流对象只接受以下四个字段。

| 字段 | 内容 |
| --- | --- |
| `steps` | 必填，一条非空字符串或非空数组。数组可混写字符串、`run` 步骤和 `uses` 步骤。只有一条对象步骤也要用数组包住 |
| `description` | 可选的非空说明，方便在编辑器中识别工作流 |
| `inputs` | 可选的输入声明。由 `--set`、引用中的 `with` 或默认值提供 |
| `env` | 可选的环境变量对象。作用于本工作流及其引用的远程命令 |

### 把任务嵌入日常命令

假设想在编译前统一配置 CMake，在运行前准备目录，并让手动检查和保存时都跑同一套测试。可以把默认配置里的 `task`、`build`、`run`、`dev`、`watch` 改成下面这样，保留默认的 `test`。

```json
{
  "task": {
    "configure-demo": "cmake -S . -B build -DCMAKE_EXPORT_COMPILE_COMMANDS=ON",
    "prepare-run": ["mkdir -p build/results", "export RESULT_DIR=build/results"],
    "check": ["@push", "@build", "@test"]
  },
  "build": ["@task:configure-demo", "cmake --build build --parallel 4"],
  "run": ["@task:prepare-run", "./build/demo"],
  "dev": ["@task:check", "@run"],
  "watch": "@task:check"
}
```

| 调用 | 按顺序执行 |
| --- | --- |
| `rct build` | 在已有远程源码上执行 `configure-demo`，再用 4 个并行任务编译。这个示例每次都重新配置 |
| `rct run -- Ada` | 执行 `prepare-run`，在同一个 Shell 中运行 `./build/demo Ada`，程序可以读取 `RESULT_DIR` |
| `rct task check` | 上传 → 上述 `build` → 默认 `test` |
| `rct dev -- Ada` | 完整执行 `check`，成功后执行上述 `run` |
| `rct watch --initial` | 启动时以及每次保存后执行 `check`，加 `--run` 可以再运行程序 |

先执行 `rct dev --plan -- Ada` 查看展开结果。把 `@push` 放在公共任务 `check` 中，可以让 `dev` 和 `watch` 共享上传逻辑。若又在 `build` 里加一次 `@push`，这两条路径就都会上传两次。

### 引用和执行规则

每个引用单独占一个字符串，或写成 `{"uses": "@引用"}`。引用中不能拼接命令行选项，例如 `"@test -R smoke"` 会被当成未知引用。需要参数时使用 `--`、`with`，或直接写含固定参数的 Shell 命令。

| 引用 | 实际行为 |
| --- | --- |
| `@task:名称` | 展开 `task` 中的指定任务，可继续嵌套 |
| `@build`、`@run`、`@test` | 展开同名配置字段。`@build` 进入编译阶段，应用编译日志和路径映射 |
| `@dev`、`@watch` | 展开同名工作流一次。只有命令行 `rct watch` 会持续监听 |
| `@push` | 上传源码，使用 `exclude`，保留远程多余文件 |
| `@pull` | 按 `artifacts` 下载，可用 `paths` 覆盖本次清单 |
| `@index` | 同步已有的编译数据库和头文件，不执行 `--configure` |

只有上表中的引用有效。`@check` 不能代替 `@task:check`。任务也能叫 `build`，此时 `@task:build` 和顶层的 `@build` 各自指向不同的配置。普通字符串确实要以 `@` 开头时，用 `@@` 转义第一个字符。

**哪些命令共享 Shell？**

- 同一段连续的普通命令共享目录、变量和 `export`。字符串形式的 `"@task:名称"` 引用未配置输入和环境变量的任务时，其连续命令也会并到这一段里。上例中的 `RESULT_DIR` 因此能被程序读到。
- 上传、下载、同步索引、`@build` 等顶层工作流引用、对象步骤、带输入或环境变量的子任务都会分隔命令。下一段从 `remote_dir` 开始。跨段想保留的设置写到工作流 `env`，只想改一条命令的目录就用 `cwd`。
- rct 检查每条字符串的退出码。要分别检查两条命令，可分成两项或用 `&&` 连接。同一字符串中的多个 Shell 命令遵循远端 Shell 自己的退出规则。

**展开时检查整个配置。** 未定义的引用、空步骤、循环引用都会报错，即使出错的任务本次没有调用。例如 `build` 引用 `@task:check`，而 `check` 又引用 `@build`，会得到 `build -> task:check -> build`。工作流嵌套最多 64 层，每个工作流展开计数上限为 4096，引用本身和矩阵展开也计入。

**附加选项只补缺少的步骤。** `watch --run` 只在未引用 `@run` 时追加运行工作流。`dev --pull` 和 `watch --pull` 只在不存在 `@pull` 时插入下载，位置在最后一次 `@run` 之前，若没有运行阶段就放在末尾。判断依据是展开后的引用，即使该引用随后因条件不符被跳过，也不会再补一份。

### 结构化步骤

想给某一步命名、传入参数、设置超时或附加条件，在数组里把这一步写成对象。对象必须有 `run` 或 `uses`，二者只能选一个。

| 对象类型 | 示例 | 除公用字段外可以添加 |
| --- | --- | --- |
| 执行命令 | `{"run": "ctest", "cwd": "build"}` | `cwd`、`env`、`args`、`timeout`、`retry`、`retry_delay`、`matrix`、`when`、`allow_failure` |
| 引用工作流 | `{"uses": "@task:check"}` 或 `{"uses": "@build"}` | `with`、`env`。也适用于 `@run`、`@test`、`@dev`、`@watch` |
| 上传或同步索引 | `{"uses": "@push"}` 或 `{"uses": "@index"}` | `when`、`allow_failure` |
| 下载文件 | `{"uses": "@pull", "paths": ["build/tests.log"]}` | `paths`、`when`、`allow_failure` |

所有对象步骤都能加 `name`、`if`、`changes`。`name` 是非空单行名称，用于计划、进度和统计，给引用命名时还会作为子步骤名称的前缀。`paths` 只影响这次下载，路径要求同 `artifacts`。

注意三个容易混淆的写法。顶层 `"run"` 定义 `rct run` 的工作流，`{"uses": "@run"}` 调用它，`{"run": "./build/demo"}` 则直接在独立的远程 Shell 执行命令。把 `"@build"` 写进步骤对象的 `run` 会交给 Shell 执行，请用 `uses` 引用工作流。

### 输入与环境变量

下面的 `suite` 可以按名称筛选测试。`pattern` 必填，`jobs` 默认 2，`detail` 只能在 `brief` 和 `full` 中选。`smoke` 复用它，固定测试名和并行度，保留 `detail` 供调用者选择。

```json
{
  "task": {
    "suite": {
      "description": "选择一组测试",
      "inputs": {
        "pattern": { "description": "CTest 测试名正则表达式" },
        "jobs": 2,
        "detail": { "default": "brief", "choices": ["brief", "full"] }
      },
      "env": { "CTEST_OUTPUT_ON_FAILURE": 1 },
      "steps": [
        "@push",
        "@build",
        { "name": "列出用例", "if": { "detail": "full" }, "run": "ctest --test-dir build -N" },
        {
          "name": "执行用例",
          "cwd": "build",
          "run": "ctest -R \"$RCT_INPUT_PATTERN\" --parallel \"$RCT_INPUT_JOBS\" --no-tests=error",
          "args": true,
          "timeout": 120
        },
        { "name": "完成", "run": "echo '测试通过'" }
      ]
    },
    "smoke": [
      { "uses": "@task:suite", "with": { "pattern": "^smoke$", "jobs": 1 } }
    ]
  }
}
```

```bash
rct task suite --plan                            # 可先看哪些输入必填
rct task suite --set pattern=smoke --set jobs=4 -- -V
rct task suite --set 'pattern=^smoke$' --set detail=full
rct task smoke --set detail=full -- -V           # 复用固定的 pattern 和 jobs
```

| 位置 | 规则 |
| --- | --- |
| `inputs` | 每项可以直接写默认值，也可以写含 `description`、`default`、`choices` 的对象。`"jobs": 2` 等同于 `"jobs": {"default": 2}`。省略 `default` 即必填，最短写法为 `{}` |
| `choices` | 非空候选数组。若给出默认值，它也必须在候选中。没有 `choices` 时不根据默认值推断类型 |
| `--set 名称=值` | 可重复给不同的输入赋值。名称区分大小写，按第一个 `=` 分隔，含空格时把整对引起来。重复、未声明或不在候选中的值会报错 |
| `with` | 为这一次引用固定子工作流已声明的输入。未固定的输入沿用 `--set` 或默认值。例中单独调用 `smoke` 时再写 `--set jobs=4` 会报未声明的输入 |
| `env` | 为远端命令导出变量。普通环境变量同名时，依次由外层工作流、引用步骤、子工作流、具体命令覆盖，后者优先 |
| `cwd` | 仅用于命令对象，相对 `remote_dir` 定位。目录需提前存在。可填 `.`，不能以 `/`、`~` 开头或包含 `..` 路径段 |

输入、环境变量和矩阵轴的名字遵守 `[A-Za-z_][A-Za-z0-9_]*`。同一组输入或矩阵轴不能同时使用 `mode` 和 `MODE`。普通 `env` 名称区分大小写。值可以是字符串、数字或布尔值，传给 Shell 和比较条件时都转换为文本，布尔值写作 `true`、`false`。

**如何取值**　输入 `pattern` 在远端自动导出为 `RCT_INPUT_PATTERN`。在 Shell 里写 `"$RCT_INPUT_PATTERN"`，在 JSON 字符串中把双引号转义为 `\"`。环境变量由 Shell 在命令中展开，`with`、`cwd`、`paths` 和其他 JSON 字段不做变量替换。避免用 `env` 覆盖自动生成的 `RCT_INPUT_*` 或 `RCT_MATRIX_*`。

**多个任务需要同名输入时**，未被 `with` 固定的定义必须一致，包括说明、候选和默认值。一次 `--set` 对这些同名输入一起生效。各次调用需要不同值时，分别写 `with`。输入在展开计划时就会检查，即使某个引用可能被 `if` 跳过，也要提供它所需的输入。

### 传参目标

在 `rct task suite --set pattern=smoke -- -V` 中，`pattern` 进入环境变量，`-V` 追加到带 `"args": true` 的 CTest 命令。后面的 `echo` 不会收到 `-V`。

1. 有 `"args": true` 时，参数给指定的命令。传参时整个展开计划最多只能有一处指定接收位置，重复引用同一个带接收位置的任务也计入。矩阵的一组展开结果视作一处，每个组合都收到相同的参数。
2. 未指定时，`run`、`test`、`task` 向前查找最后一个 `when` 为 `success` 的命令块，追加到该块的最后一条命令。`dev`、`watch` 只在运行阶段查找。默认 `watch` 需要 `--run` 才有运行阶段。
3. 参数位置在执行前就已确定。选中的步骤被条件跳过时，参数不会转交其他命令。`"args": false` 只表示没有显式指定，仍可能被默认规则选中。建议把真正接收参数的程序单独写成一步。

### 按输入和文件变化筛选

`if` 比较当前工作流声明的输入，所有键值必须同时相等。`changes` 是非空的路径模式数组，只要有一个变化路径匹配任一模式即可。两个条件同时存在时都要满足。写在 `uses` 上时，条件作用于被引用工作流里的每一个步骤。

下面每轮都上传，只有源码、头文件或 CMake 文件有变化时才编译和测试。`rct watch --set tests=false` 可以临时只编译。

```json
{
  "task": {
    "rebuild": {
      "inputs": { "tests": { "default": true, "choices": [true, false] } },
      "steps": [
        "@build",
        { "uses": "@test", "if": { "tests": true } }
      ]
    }
  },
  "watch": [
    "@push",
    {
      "uses": "@task:rebuild",
      "changes": ["*.cpp", "*.h", "*.hpp", "CMakeLists.txt", "*/CMakeLists.txt", "*.cmake"]
    }
  ]
}
```

`changes` 只在文件变化触发的监听轮次中筛选。手动执行、`watch --initial` 的第一轮和本地预览都没有变化清单。匹配的是区分大小写、没有开头 `/` 的项目相对路径，使用 Python `fnmatchcase` 规则，`*` 也能跨过 `/`。例如 `*.cpp` 可以匹配 `src/lib/main.cpp`。`changes` 只决定是否执行步骤，具体哪些文件可以上传仍由 rsync 的 `exclude` 规则控制。

### 失败处理与重试

下面的任务在远程执行测试，把详细输出留在 `build/tests.log`。测试失败时打印末尾 20 行，无论测试结果如何都尝试把日志下载到本地。

```json
{
  "task": {
    "diagnose": [
      "@push",
      "@build",
      {
        "name": "执行测试",
        "run": "ctest --test-dir build --output-on-failure --no-tests=error > build/tests.log 2>&1",
        "timeout": 120,
        "retry": 1,
        "retry_delay": 2
      },
      { "run": "tail -n 20 build/tests.log", "when": "failure", "allow_failure": true },
      { "uses": "@pull", "paths": ["build/tests.log"], "when": "always", "allow_failure": true }
    ]
  }
}
```

| 选项 | 作用与限制 |
| --- | --- |
| `when` | 默认 `"success"`，前面没有未忽略的失败才执行。`"failure"` 仅在此前已有失败时执行。`"always"` 在两种状态下都执行。三者仍受 `if` 和 `changes` 限制 |
| `allow_failure` | 默认 `false`。设为 `true` 后这一步失败会报告错误，但不改变当前的成功或失败状态 |
| `timeout` | 每次尝试的限时，整数秒，范围 1 到 604800。默认不限制，远端需要支持 `timeout -k`，超时后有 5 秒的强制终止等待期 |
| `retry` | 命令失败后额外尝试的次数，整数 0 到 10，默认 0。示例中至多执行两次 |
| `retry_delay` | 两次尝试之间的等待时间，整数秒，范围 0 到 300，默认 1。仅在 `retry` 大于 0 时可设置 |

重试发生在远端，每次重新用 `sh -c` 执行整条命令。只给可安全重复执行的命令设置重试。给 `@build` 或 `@task:名称` 增加超时、重试或容许失败时，要把选项放在被引用工作流内部的具体命令上，外层 `uses` 不接受这些字段。

普通失败不会回滚已完成的操作。前台运行结束时返回第一个未忽略的失败退出码，后续清理成功也不会把它清零。遇到用户中断、进程被信号终止或前台返回 `130`、`255` 时会停止派发后续操作，`always` 也无法保证执行。`watch` 遇到普通失败则等待下次保存。

### 矩阵执行

同一条命令需要用多组值运行时，给命令步骤添加 `matrix`。下面配置两个构建类型和两个并行度。每组有自己独立的构建目录，`--` 后的 `--clean-first` 会追加到每组的 `cmake --build` 命令。

```json
{
  "task": {
    "build-all": [
      "@push",
      {
        "name": "编译组合",
        "matrix": { "mode": ["Debug", "Release"], "jobs": [1, 2] },
        "run": "dir=\"build/$RCT_MATRIX_MODE-$RCT_MATRIX_JOBS\" && cmake -S . -B \"$dir\" -DCMAKE_BUILD_TYPE=\"$RCT_MATRIX_MODE\" && cmake --build \"$dir\" --parallel \"$RCT_MATRIX_JOBS\"",
        "args": true
      }
    ]
  }
}
```

```bash
rct task build-all --plan -- --clean-first
rct task build-all -- --clean-first
```

每个轴给出非空的候选值数组，值通过 `RCT_MATRIX_` 加大写轴名读取。所有组合按声明顺序逐个执行，最后一个轴变化最快。上例依次运行 `Debug-1`、`Debug-2`、`Release-1`、`Release-2`。单步总组合数为 1 到 256。每组单独应用超时和重试，默认某组失败会跳过后续普通步骤。希望继续尝试其他组时，可用 `allow_failure`，这也会忽略该组对最终退出码的影响。

### 查看执行计划

前面的 `rct task greet --plan -- "Ada Lovelace"` 输出如下。

```text
01  push
02  task
    task:greet[2]  printf '%s, %s\n' "$PREFIX" 'Ada Lovelace'
```

`01`、`02` 是执行顺序，`push`、`task` 是阶段类型。`task:greet[2]` 表示命令来自 `greet` 的第 2 项。多条连续的字符串命令可能出现在同一编号下。检查循环引用、重复上传、传参位置和条件时，先看计划即可。

```bash
rct task suite --plan --json --set pattern=smoke --set detail=brief
rct watch --plan --json --run --pull
```

- `inputs` 是这次调用仍可设置的输入定义。缺少必填值也可以预览，实际执行时必须补齐。要检查具体条件分支，请在预览时传入相应的 `--set`。
- `steps` 是按顺序展开的步骤。`kind` 表示阶段类型，`name` 表示显示名称，`commands` 中每项是 `[来源, 命令文本]`。文件传输步骤的命令列表为空。
- `enabled` 只表示输入条件是否匹配。还要结合 `changes` 的各组路径模式、`when` 和运行时结果判断是否执行。显式设置的 `cwd`、`paths`、`timeout`、`retry`、`allow_failure` 也会出现在步骤里。
- 计划不会执行命令或展开 Shell 环境变量，但会显示命令正文和追加的实参。仅执行可信的项目配置，分享计划与日志前检查敏感内容。

## 其他配置字段

以下都是 `.rct/config.json` 的可选顶层字段。`index` 供命令行和插件共用，`debug` 和 `testing` 由 VS Code 插件读取。

### 代码补全配置

```json
{
  "index": {
    "database": "build/compile_commands.json",
    "headers": ["build"]
  }
}
```

- `database` 是远端项目内的编译数据库，默认见上例。`rct index --configure` 要求数据库位于子目录且文件名为 `compile_commands.json`。已有数据库可直接用 [`rct index`](#同步编译数据库和头文件) 读取。
- `headers` 列出生成头文件所在目录，例如 `["build/generated", "build/include"]`。省略时使用数据库所在的子目录。如果数据库在项目根目录，默认不下载头文件。显式设 `"headers": []` 也能关闭头文件同步。路径用项目内相对路径，不能包含 `.git`、`.rct`、`.ssh`、`.aws` 或换行。
- 同步结果写入 `.rct/index/compile_commands.json` 和 `.rct/index/headers/`。rct 将项目路径改为本地路径，保留用于代码分析的参数，跳过外部源文件、符号链接和 `CMakeFiles/` 中的头文件。系统 SDK 和外部依赖仍需在本地提供。用 clangd 时可在项目 `.clangd` 的 `CompileFlags` 下设置 `CompilationDatabase: .rct/index`。

### 调试配置

下面给 C++ 和 Python 各保存一个调试入口。只保留需要的语言即可。这里的 `build` 是调试专用工作流，日常 `rct build` 仍由顶层 `build` 决定。

```json
{
  "debug": {
    "cpp": {
      "program": "build/demo",
      "build": ["mkdir -p build", "g++ -g -O0 main.cpp -o build/demo"],
      "gdb": "gdb"
    },
    "python": { "interpreter": ".venv/bin/python" },
    "targets": {
      "demo": { "language": "cpp", "args": ["Ada"], "stopAtEntry": true },
      "script": { "language": "python", "program": "main.py", "cwd": ".", "args": [] }
    }
  }
}
```

| 字段 | 作用 |
| --- | --- |
| `debug.cpp`、`debug.python` | 对应语言的默认值。C/C++ 调试需要本地 Microsoft C/C++ 扩展和远程 GDB，Python 调试需要在选定的远程解释器中安装 `debugpy` |
| `debug.targets` | 名称到目标配置的映射。每项必须指定 `language` 为 `cpp` 或 `python`，其他字段继承对应语言，按字段覆盖。名称为非空单行文本 |
| `program` | 远程项目内的相对路径。C/C++ 可从简单的 `run` 命令推断可执行文件和参数，使用工作流引用或复杂 Shell 时请显式指定。Python 默认调试当前打开的 `.py` 文件 |
| `args`、`cwd`、`stopAtEntry` | `args` 是字符串数组，每个参数一项，整组替换，`[]` 表示清空。`cwd` 相对远端项目根目录，默认 `"."`。`stopAtEntry` 是否停在入口，默认 `false` |
| `build`、`gdb` | 仅 C/C++。默认上传后编译，可用工作流覆盖调试编译。`gdb` 默认 `"gdb"`，可写远端命令名或不含空格的绝对路径 |
| `interpreter` | 仅 Python，默认 `"python3"`，也可填远程虚拟环境中的解释器。Python 调试前会上传源码 |

使用默认 CMake 模板且自动推断出 `build/` 下的程序时，插件在远端 `.rct/cmake-debug/` 单独生成 Debug 版本。显式指定程序或使用自定义构建时，请确保选中的程序有调试符号。若省略调试专用 `build`，这时沿用常规编译配置。

### 测试面板配置

`rct test` 执行顶层 `test` 工作流。VS Code 测试面板要发现、运行或调试单个用例时，使用以下独立配置。

```json
{
  "testing": {
    "framework": "pytest",
    "directory": "tests",
    "interpreter": ".venv/bin/python",
    "prepare": ["@push"]
  }
}
```

| 字段 | 作用 |
| --- | --- |
| `framework` | 默认 `"auto"`。`test` 含 `pytest` 或根目录没有 `CMakeLists.txt` 时选 `pytest`，其他情况选 `ctest`。也可直接指定这两个值之一 |
| `directory` | 远程项目内的相对路径。pytest 默认 `"."`，CTest 默认 `"build"` |
| `interpreter` | 远程 pytest 所用的 Python。默认继承 `debug.python.interpreter`，再回退到 `python3` |
| `prepare` | 发现、运行或调试前执行的工作流，也可设为 `false` 跳过。pytest 默认 `["@push"]`，CTest 默认 `["@push", "@build"]` |

调试编译和测试准备流程不能包含 `@run`，所需输入请设置默认值或用 `with` 传入。CTest 发现需要远端支持 `ctest --show-only=json-v1`，调试时目标须在项目内。pytest 发现会导入测试代码，只对可信项目执行。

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

| 任务配置问题 | 如何定位 |
| --- | --- |
| `未定义任务` 或 `未知工作流引用` | 用 `rct task --list` 检查名称和大小写。字段是 `task`，命令写 `rct task check`，配置里写 `"@task:check"` |
| `缺少输入`、`未声明的输入` | 看 `rct task 名称 --plan` 列出的输入。确认拼写、`--set` 位置和子任务是否已经用了 `with` |
| 命令单独能用，放进工作流后读不到变量 | 检查 `cd` 或 `export` 与命令是否跨了阶段，改用 `cwd` 和 `env`。远程非交互 Shell 也可能与登录终端的 `PATH` 不同 |
| `--detach` 报后台任务需要远程命令 | 先用普通 `--plan` 看展开顺序。把 `@push`、`@build`、`@index` 放到开头，至少写一条后台命令，`@pull` 放最后 |

### 在仓库中验证

在工具源码目录运行 `python3 -m unittest discover -s tests -v`。测试在临时目录中模拟 SSH 两端，实际调用 rsync、Shell 和可用的构建工具。`RCT_TEST_REMOTE_BIN` 可指向其他版本 rsync 所在的目录。

插件开发使用 Node.js 22+ 和 npm。运行 `npm ci`、`npm test`、`npm run package` 可安装开发依赖、测试并打包。已有 `code`、rsync 和 `c++` 时，可用 `python3 tests/run_vscode.py` 在独立的 VS Code 实例中验证安装包。按需设置 `RCT_TEST_CPPTOOLS` 为 C/C++ 扩展目录，`RCT_TEST_DEBUGPY` 或 `RCT_TEST_PYTEST` 为装有相应依赖的 Python 解释器，以验证断点或测试面板。

## VS Code 插件

**Remote Compile Toolkit** 支持 VS Code 1.85 及以上，插件内置 `rct`。在 Linux 或 WSL 的 VS Code 窗口中安装，仍需[本地依赖](#安装)。如果只有源码，先按[打包步骤](#在仓库中验证)生成 VSIX。

```bash
code --install-extension ./dist/remote-compile-toolkit-0.7.5.vsix
```

打开可信的本地项目，点活动栏的云朵图标。已有 `.rct/config.json` 会直接生效，新项目可点「初始化项目」。首次连接在「输出」核对主机指纹，密码通过顶部输入框填写。

- **工作流与调试**　悬停分组标题点 `+` 添加，点名称展开或编辑，点行尾运行图标执行。工作流可拖动步骤排序，右键预览、带参数运行或提交后台。调试时直接在本地代码上设断点。
- **运行结果**　远端输出集中在「输出 → Remote Compile Toolkit」，只有「远程终端」打开终端。编译诊断可跳到本地源码，测试面板可发现和单独运行用例。
- **后台任务与资源**　在侧边栏底部展开查看资源和任务，点 `+` 提交已有任务，点任务查看日志、停止或取回产物。展开或手动刷新时查询，首次上传前也能查看服务器资源。
- **其他操作**　齿轮打开项目配置，标题栏 `…` 和命令面板可搜索其余操作。插件设置可搜索 `@ext:rct.remote-compile-toolkit`。

<details>
<summary>插件偏好、F5 启动项和 VS Code 任务</summary>

| 设置 | 默认值 | 作用 |
| --- | --- | --- |
| `rct.quickActions` | `["dev", "debug", "watch"]` | 侧边栏常用操作及顺序，选 1 到 5 项。还可选 `build`、`run`、`test`、`push`、`pull`、`shell`、`history` |
| `rct.pythonPath` | `"python3"` | 用户设置中的 Python 解释器路径，例如 `/usr/bin/python3`。只填可执行文件，不附加参数 |
| `rct.saveBeforeRun` | `"always"` | 执行前自动保存当前项目中有改动的文件。`"prompt"` 在顶部询问，`"never"` 使用磁盘内容 |
| `rct.showStats` | `true` | 在支持统计的命令上添加 `--stats`，显示各阶段耗时和传输量 |
| `rct.watchOptions` | `[]` | 监听时追加的选项，例如 `["--initial", "--cancel-on-save"]`。可用选项还有 `--run`、`--pull`、`--no-tty`、`--rsync-only`。`--cancel-on-save` 与 `--rsync-only` 互斥 |

在 `.vscode/launch.json` 的 `configurations` 数组中加入 `{"name":"远程调试","type":"rct","request":"launch","language":"auto"}`。`language` 也可选 `cpp` 或 `python`。用 `"target":"demo"` 固定一个[调试目标](#调试配置)，`program` 和 `args` 可覆盖对应字段。

在 `.vscode/tasks.json` 的 `tasks` 数组中加入 `{"label":"检查项目","type":"rct","action":"task","args":["check","--stats","--","-R","smoke"]}`，即可调用[上面的任务](#工作流的三种写法)。`action` 填子命令，`args` 中每个参数单独占一项。

</details>
