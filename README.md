# dsh-winready · Windows 环境体检

**给 DeepSeek Harness（DSH）代理用的 Windows 主机只读体检插件。**

Windows 是 DSH 社区反馈最集中的故障来源：系统保留端口导致 3080 报 `EACCES`（却没有占用进程可结束）、
中文用户名让临时目录含非 ASCII 字符、代码页 936 下 Python / 子进程输出乱码、`bash` 被 WSL 抢占、
路径超过 260 字符报 `ENOENT`、沙箱临时目录 `dsh-*` 越积越多……

`dsh-winready` 把这些“环境层”的经验固化成 **15 项有证据的检查**，以模型可调用的工具 `win_doctor`、
修复向导 `win_fix` 和斜杠命令 `/winready` 暴露给代理与用户：先取证，再给修复方案；
只读诊断，绝不擅自改系统。

> 状态：社区插件，与 DeepSeek 官方无关。已在 DSH `0.3.0-rc.4`（Windows 11 / Node 24.22.3）上验证加载与运行。

---

## 它解决什么问题

| 典型症状 | `dsh-winready` 的做法 |
|---|---|
| `dsh web` 报 `EACCES`，`netstat` 却查不到占用进程 | 读取 `netsh` 的 TCP 排除端口范围，判断 `webPort` 是否被 Hyper-V / WSL2 / Docker 保留，并给出可绑定的替代端口 |
| 启动报 `EADDRINUSE` | 试绑 127.0.0.1:`webPort`，再用 `netstat -ano` + `tasklist` 指出占用进程的 PID 与名称 |
| 中文乱码、`UnicodeEncodeError` | 读取 `chcp` 代码页、`PYTHONUTF8` / `PYTHONIOENCODING`；存在 Python 却未开 UTF-8 模式时给出 `setx` 修复 |
| 中文路径下工具失败、临时目录清理崩溃 | 检查工作区、临时目录、`DSH_HOME` 的长度与非 ASCII 字符数，解释风险并给出迁移建议 |
| 路径过长 `ENOENT` | 读取 `LongPathsEnabled` 注册表值，结合工作区路径长度判定；再检查 `git core.longpaths` |
| `bash` 行为怪异、PowerShell 脚本被执行策略拦住 | 用 `where bash` 判断是否被 `System32\bash.exe`（WSL）抢占；检查 `pwsh` / `powershell` 与 `Get-ExecutionPolicy` |
| 临时目录里几十个 `dsh-*` 残留 | 统计数量、陈旧天数与占用体积，给出仅清理陈旧目录的 PowerShell 命令 |

## 安装

```bash
# 从本仓库目录（绝对路径）安装到某个 profile
dsh plugin --profile web add C:\path\to\dsh-winready

# 发布到 npm 之后
dsh plugin --profile web add dsh-winready
```

> DSH Desktop 的 `desktop` profile 由桌面应用管理插件，请在应用内「插件 → 添加」中填写包名或本地目录。
> 安装后执行 `dsh --profile web --dump-config`，配置树中应出现 `id: dsh-winready` 这一行。

## 使用

### 1. 给代理用：`win_doctor` 工具（只读）

```jsonc
// 调用：全部检查
{}
// 或只跑某一类：runtime | port | path | shell | encoding | cleanup
{ "category": "port" }
```

返回结构（同时作为 `output.schema` 声明）：

```jsonc
{
  "platform": "win32",
  "status": "degraded",            // healthy | degraded | at_risk | unsupported
  "score": 92,                     // 100 - 20×fail - 8×warn
  "summary": { "ok": 10, "info": 4, "warn": 1, "fail": 0 },
  "findings": [
    {
      "id": "shell-git-longpaths",
      "category": "shell",
      "severity": "warn",          // ok | info | warn | fail
      "title": "Git 未启用 core.longpaths",
      "detail": "……",
      "evidence": "git version 2.47.1.windows.1; core.longpaths=未设置",
      "fix": "git config --global core.longpaths true",
      "fixId": "git-longpaths"
    }
  ]
}
```

模型看到的渲染结果是一份 Markdown 报告，按「需要处理 → 提示 → 通过」分组，每条都带证据与修复命令。

### 2. 给代理用：`win_fix` 工具

```jsonc
// 预演（默认）：只返回命令，不修改任何东西
{ "fixId": "port" }
// 自动执行受支持的用户级修复
{ "fixId": "utf8-env", "apply": true }
```

`fixId` 取值：`port`、`longpaths`、`utf8-env`、`git-longpaths`、`bash`、`node`、`codepage`、`temp-cleanup`。

- **自动执行**（用户级、可还原）：`utf8-env`（`setx PYTHONUTF8 1`、`setx PYTHONIOENCODING utf-8`）、
  `git-longpaths`（`git config --global core.longpaths true`，写入后会回读校验）。
- **只返回手动步骤**：需要管理员权限（`longpaths`）、会话级设置（`codepage`）、
  安装软件（`node`、`bash`）或删除文件（`temp-cleanup`）的修复永远不会自动执行。
- 配置 `allowAutoFix: false` 可整体禁用自动修复。

### 3. 给人用：`/winready` 命令

```text
/winready                # 全部检查
/winready port           # 只跑端口类
/winready fix port       # 预演修复
/winready fix utf8-env apply   # 执行自动修复
```

## 检查矩阵

| # | 检查 id | 类别 | 检查内容 | 判定 |
|---|---|---|---|---|
| 1 | `runtime-platform` | runtime | 是否 Windows；非 Windows 直接返回 `unsupported` | ok / info |
| 2 | `runtime-node` | runtime | Node.js 版本对比 DSH 要求 | <22.19 `fail`；<24.22.3 `warn` |
| 3 | `runtime-dsh-home` | runtime | `DSH_HOME`（默认 `~/.dsh`）是否存在且为目录 | ok / info / warn |
| 4 | `port-excluded` | port | `webPort` 是否在 `netsh ... excludedportrange` 内 | 命中 `fail`，并给出空闲替代端口 |
| 5 | `port-bindable` | port | 试绑 `127.0.0.1:webPort`，占用时查 PID 与进程名 | free `ok`；in-use `info`；EACCES `fail` |
| 6 | `path-longpaths` | path | `HKLM\...\FileSystem\LongPathsEnabled` | 1 `ok`；0 `warn`；读不到 `info` |
| 7 | `path-workspace` | path | 工作区路径长度与非 ASCII 字符数（结合 #6） | \>阈值 `warn`；≥260 且未开长路径 `fail`；含非 ASCII `info` |
| 8 | `path-temp` | path | 临时目录是否含非 ASCII 字符（中文用户名） | 含则 `warn` |
| 9 | `shell-bash` | shell | `where bash`：缺失或首选 WSL `System32\bash.exe` | `warn` |
| 10 | `shell-powershell` | shell | `pwsh` / `powershell` 可用性 | 仅 5.1 `info`；都没有 `warn` |
| 11 | `shell-exec-policy` | shell | `Get-ExecutionPolicy` | Restricted / AllSigned `warn` |
| 12 | `shell-git-longpaths` | shell | `git config --global --get core.longpaths` | 未开 `warn`，可自动修复 |
| 13 | `encoding-codepage` | encoding | `chcp` 活动代码页 | 65001 `ok`；其它 `info` |
| 14 | `encoding-python-utf8` | encoding | 存在真实 Python 但未设 UTF-8 环境变量 | `warn`，可自动修复 |
| 15 | `cleanup-temp` | cleanup | `%TEMP%` 下 `dsh-*` 残留数量、陈旧数、体积 | 少量 `info`；>20 陈旧或 >200MB `warn` |

## 配置

在 profile 的 `cordis.patch.yml` 中按行覆盖（patch 整体替换该行 `config`，不做深合并）：

```yaml
- id: dsh-winready
  name: dsh-winready
  config:
    webPort: 3080              # 要检查的 DSH Web 端口
    longPathWarnAt: 180        # 路径长度提醒阈值(100–259)
    tempStaleDays: 7           # 临时目录残留超过几天算陈旧
    allowAutoFix: true         # 是否允许 win_fix 自动执行用户级修复
    disabledChecks: []         # 要跳过的检查 id,例如 ["cleanup-temp"]
```

所有配置项都有默认值，不写配置也能直接工作。

## 安全边界

- **只读探针**：所有检查只调用 `where`、`netsh`、`reg query`、`chcp`、`Get-ExecutionPolicy`、`netstat`、`tasklist`、
  `git --version / config --get` 和本地只读文件元数据；不写文件、不改注册表、不发网络请求。
- **子进程安全**：统一用 `execFile` + 参数数组（不经过 shell 拼接）、`windowsHide`、超时与 `AbortSignal`；
  工具被取消时子进程随之中止（`TOOL_ABORTED`）。
- **自动修复白名单**：只有 `utf8-env`、`git-longpaths` 两项可自动执行，均为当前用户级、可还原，且写入后校验；
  管理员级、会话级与删除类操作只返回命令，由人决定何时执行。
- **诚实降级**：读不到的来源（例如 `reg.exe` 不可用、`netsh` 失败）只记为 `info` 并写明原因，不会误报为故障，
  也不会让整次体检失败。
- **不落盘、不遥测**：报告只存在于本次工具/命令返回值中。

## 兼容性

- DSH：`0.3.0-alpha.1` ~ `0.3.x`（`engines.dsh: ">=0.3.0-alpha.1 <0.4.0-0"`），在 `0.3.0-rc.4` 实测。
- 只依赖稳定宿主面：`ctx.tools.register()`（原生 JSON-Schema 工具定义）、`ctx.commands.register()` 与 `@deepseek-ai/schemastery`；
  命令服务缺失的极简 profile 仍可使用两个工具。
- Node.js `>=22.19.0`；非 Windows 平台可正常加载，`win_doctor` 返回 `unsupported`。

## 开发与验证

```bash
node --test "test/*.test.mjs"   # 52 项测试：解析器 / 引擎 / 修复 / 工具契约 / 本机实测
node scripts/scan.mjs           # 发布前扫描：清单、补丁、纯 JS、密钥与路径 → exit 0
```

```bash
# 用绝对路径 patch 叠加到临时 profile 验证配置树
dsh --profile web --patch C:\path\to\dsh-winready\cordis.patch.yml --dump-config
```

设计细节、如何新增一项检查、评分与修复目录的安全约定见 [`docs/DETAIL.md`](docs/DETAIL.md)。

## 已知限制

- 解析器按结构与数字解析，不依赖本地化文案；但若系统把 `netsh` / `netstat` 输出改成非表格格式，对应检查会降级为 `info`。
- `Get-ExecutionPolicy` 首次调用可能要 1 秒左右，体检整体通常在 1–3 秒内完成。
- `cleanup-temp` 计算目录体积有上限（每目录 300 个文件、最多 400 个条目），大目录只给出下界。
- `win_fix` 的自动修复不会修改当前已运行进程的环境变量，需重启 DSH 或新开终端后生效。
- `bash` 检查是启发式（看 `where bash` 的首个结果）；安装多个 Git 版本时只报告首个命中。

## 许可

MIT，见 [LICENSE](LICENSE)。

DSH 官方文档（外部事实来源）：<https://deepseek-harness.github.io/deepseek-harness/en/develop/basic/>、
工具作者参考：<https://deepseek-harness.github.io/deepseek-harness/en/develop/basic/tool>、官方仓库
<https://github.com/deepseek-ai/deepseek-harness>（MIT）。
