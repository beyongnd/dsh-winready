# dsh-winready 设计说明

## 1. 分层结构

```
lib/index.js     插件入口:name / inject / Config(Schemastery)/ apply
   ├─ 注册 win_doctor、win_fix 两个原生 JSON-Schema 工具
   └─ 通过 ctx.inject(['commands']) 注册 /winready(commands 缺失时仍保留工具)
lib/engine.js    纯编排:resolveConfig → 分阶段执行检查 → 汇总评分 → Markdown 报告
lib/checks.js    15 项检查定义(纯函数:probe + context → finding)
lib/probes.js    唯一接触真实 Windows 主机的模块(execFile / net / fs / os)
lib/parsers.js   本地化输出解析器(纯函数,可单测)
lib/fixes.js     修复目录:预演 plan 与自动执行 apply
```

数据流只有一个方向：`probes` 采集 → `checks` 判定 → `engine` 评分渲染 → `index` 暴露给宿主。
`engine` 与 `checks` 不直接引用 `node:child_process`，所以整套判定逻辑可以用假探针在任意平台单测。

## 2. 检查执行模型

`runDoctor({ probe, config, category, signal })`：

1. 归一化配置（非法值回退默认，不抛错）。
2. 非 Windows 平台：只运行 `runtime-platform`，返回 `status: "unsupported"`。
3. Windows：分两阶段执行，避免依赖竞态。
   - 阶段一（顺序）：`runtime-platform` → `path-longpaths` → `port-excluded`。
     它们写入 `shared`：`longPathsEnabled`、`excludedRanges`、`suggestedPort`。
     依赖方：`path-workspace` 读 `longPathsEnabled`；`port-bindable` 读 `excludedRanges`。
   - 阶段二（并行）：其余检查。
4. 每个检查独立 try/catch：意外异常变成该检查的 `info` 级 finding（`检查执行异常: <id>`），
   `AbortError` 则向上抛出，让宿主把工具调用记为 `TOOL_ABORTED`。
5. 按注册顺序输出 findings，计算 `summary`、`score = max(0, 100 - 20×fail - 8×warn)`、
   `status = fail>0 ? at_risk : warn>0 ? degraded : healthy`。

`category` 过滤与 `disabledChecks` 在选表阶段生效，因此某一类检查不会触发其它类的子进程。

## 3. Finding 契约

```ts
interface Finding {
  id: string            // 稳定检查 id,用于禁用与测试
  category: 'runtime' | 'port' | 'path' | 'shell' | 'encoding' | 'cleanup'
  severity: 'ok' | 'info' | 'warn' | 'fail'
  title: string         // 一行结论,含关键数字
  detail: string        // 为什么会这样 + 对 DSH 的影响
  evidence: string      // 来自探针的原始证据(命令输出片段 / 路径 / 状态)
  fix: string           // 人类可读的修复说明/命令;没有则为空串
  fixId: string         // 交给 win_fix 的修复 id;没有则为空串
}
```

所有字段恒为字符串（不省略可选键），输出 schema 声明 `additionalProperties: false`，
既能通过 DSH 的输出校验，也让模型拿到形状稳定的对象。

### 严重级别约定

- `fail`：已确认会直接阻断 DSH 的现状（端口被排除范围保留、路径 ≥260 且未开长路径、Node 低于下限）。
- `warn`：大概率出问题或已有风险（长路径未开、Python 无 UTF-8、Git 无 longpaths、WSL bash 抢占、执行策略 Restricted、临时目录含非 ASCII、陈旧残留过多）。
- `info`：值得知道但不一定是缺陷（代码页 936、工作区含非 ASCII、只有 PowerShell 5.1、端口已被占用、某来源读不到）。
- `ok`：检查通过。

关键取舍：**读不到数据一律 `info`**，不把“无法观察”伪装成故障，也不让一项失败掩盖其它检查。

## 4. 解析器为什么这样写

Windows 工具输出随系统语言变化（中文系统 `chcp` 输出“活动代码页: 936”，`netsh` 输出中文表头）。
所以 `lib/parsers.js` 只依赖结构：

- `netsh`：只匹配“一行恰好两个 1–5 位整数”的表格行，忽略表头与脚注；兼容中英文与任意语言表头。
- `where.exe`：只接受以盘符或 UNC 开头的行，跳过“信息: …/INFO: …”之类的本地化提示，**允许路径含空格**（`Program Files`）。
- `reg query`：正则 `LongPathsEnabled\s+REG_DWORD\s+0x([0-9a-f]+)`。
- `chcp`：取输出中的 3–5 位数字。
- `netstat -ano -p tcp`：按列结构解析（协议 / 本地地址 / 外部地址 / 状态 / PID），按本地地址端口后缀与通配外部地址筛选，不依赖状态单词的语言。
- `tasklist /FO CSV /NH`：取首个引号字段为进程名。
- 子进程输出按 `Buffer` 读取：先 UTF-8 解码，出现替换字符再回退 GBK（`TextDecoder('gbk')`）。

## 5. 修复目录的安全约定

| fixId | 自动 | 动作 | 还原 |
|---|---|---|---|
| `utf8-env` | 是 | `setx PYTHONUTF8 1`、`setx PYTHONIOENCODING utf-8` | `reg delete HKCU\Environment /v ... /f` |
| `git-longpaths` | 是 | `git config --global core.longpaths true` 并回读校验 | `git config --global --unset core.longpaths` |
| `port` | 否 | 读取排除范围 → 逐个试绑 13080–13119 → 给出 `dsh web --port <n>` | — |
| `longpaths` | 否 | 管理员 PowerShell 设置 `LongPathsEnabled=1` | 设为 0 |
| `node` / `bash` / `codepage` / `temp-cleanup` | 否 | 安装指引 / 会话命令 / 清理命令 | — |

原则：

1. `win_fix` 默认 `apply=false`，只预演。
2. 自动修复仅限当前用户级、幂等、可还原、且不删除任何数据的写操作；`allowAutoFix:false` 可整体关闭。
3. 需要管理员权限、会话级设置、安装软件或删除文件的修复永远只返回步骤。
4. 每个自动修复完成后立刻回读校验；失败时如实返回已改动项与失败原因，不谎报成功。
5. `port` 修复会跳过排除范围与正在监听的端口，避免给出“看似可用”的端口。

## 6. 工具契约（DSH 0.3.0-rc.4）

- 插件形态：function，命名导出 `name` / `inject` / `Config` / `apply`，无 `export default`。
- `Config` 为 Schemastery `Schema.object({...})`，每个字段带 `.default()` 与说明。
- 工具通过 `ctx.tools.register()` 注册原生 `ToolDefinition`（`parameters` 为标准 JSON Schema，
  `output.schema` 只用 DSH 支持的 JSON Schema 子集：`type / properties / required / additionalProperties / items / enum`
  与 `description` 注解）。参数在 `execute` 内再次校验（`category` 枚举、`fixId` 非空、`apply` 为布尔）。
- 命令通过 `ctx.inject(['commands'], ...)` 注册，处理器只返回 `{ kind: 'success' | 'error', text }`。
- 所有注册都是 `ctx` 上的 effect，插件卸载时由 Cordis 自动回收；本插件不创建定时器、监听器或长连接。
- `execute(args, exec)` 将 `exec.signal` 透传给子进程与端口试绑，取消时子进程被终止并向上抛出 `AbortError`。

## 7. 测试策略

- `test/parsers.test.mjs`：中英文 `netsh`、`chcp`、`reg`、`netstat`、`tasklist`、`where`（含空格路径）、GBK 回退。
- `test/doctor.test.mjs`：用假探针覆盖健康主机、保留端口、占用端口、EACCES、长路径、非 ASCII 路径、
  注册表不可读、WSL bash、执行策略、Git longpaths、代码页 + Python UTF-8、临时残留、非 Windows、
  分类过滤、禁用检查、检查抛错、替代端口选择、报告分组文案。
- `test/fixes.test.mjs`：预演不执行任何命令、`setx` 两次调用、失败上报、Git 回读校验、手动修复不自动执行、
  端口建议跳过排除与占用、`allowAutoFix:false`、未知 fixId、git 失败。
- `test/tooling.test.mjs`：导出形状、`Config` 默认值/越界拒绝、注册的工具与命令、schema 子集合法性、
  规范输出符合输出 schema、参数校验、命令子命令错误路径。
- `test/live.test.mjs`：真实探针在本机跑完整 15 项，断言结构、证据非空、渲染成功，并把报告打印到测试日志。

## 8. 新增一项检查

1. 在 `lib/checks.js` 的 `CHECKS` 中追加对象 `{ id, category, run(probe, ctx) }`。
2. 只通过 `probe` 访问宿主；读不到数据时返回 `info` 并写明 `evidence`。
3. 需要修复时，在 `lib/fixes.js` 增加目录项并让 `fixId` 指向它。
4. 同步更新 `README.md` 检查矩阵与 `test/doctor.test.mjs` 中的 `ALL_CHECK_IDS`。
