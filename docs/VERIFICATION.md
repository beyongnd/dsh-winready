# 验证记录（2026-12-23）

环境：Windows 11（`win32 10.0.26100 x64`）· DSH `0.3.0-rc.4` · Node.js `v24.22.3` · 隔离的 `DSH_HOME`（不触碰真实 profile）。

## 1. 单元测试与本机实测

```text
$ node --test "test/*.test.mjs"
ℹ tests 52
ℹ pass 52
ℹ fail 0
```

覆盖：解析器（中英文 `netsh` / `chcp` / `reg` / `netstat` / `tasklist` / `where` 含空格路径 / GBK 回退）、
15 项检查的正常与异常分支、修复目录预演与执行、工具输出 schema 一致性、插件入口注册、本机真实探针。

## 2. 发布扫描

```text
$ node scripts/scan.mjs
dsh-winready release scan · 14 shipped files
  PASS  manifest: dsh.bundle.patch exists
  PASS  patch: cordis.patch.yml inserts the plugin row
  PASS  lib: 6 files are plain JavaScript and parse cleanly
  PASS  scan: 14 shipped files clean across 8 rules

scan passed: exit 0
```

## 3. 安装到 profile 与配置树

```text
$ dsh plugin --profile web add C:/…/dsh-winready
…
+ dsh-winready 0.1.0 <- ../../../../dsh-winready
Done in 728ms using pnpm v11.28.5

$ dsh --profile web --dump-config | grep -A2 winready
# == dsh-winready
- id: dsh-winready
  name: dsh-winready
```

安装同时把 `dsh-winready` 追加进 profile `package.json` 的 `dsh.profile.bundles`。

## 4. 真实宿主加载

启动 `dsh --profile web --port 13880 --no-open`，日志输出：

```text
dsh web: http://127.0.0.1:13880/?token=…
```

用 token 登录后调用宿主自身的插件管理接口 `POST /api/pluginManager/listPlugins`，返回（节选）：

```json
{
  "entryId": "include:dsh-winready",
  "moduleName": "dsh-winready",
  "enabled": true,
  "fiberPhase": "active",
  "meta": {
    "title": { "en": "Windows readiness doctor", "zh": "Windows 环境体检" },
    "description": { "en": "Read-only Windows host checks …", "zh": "给 DSH 代理用的只读 Windows 主机体检…" },
    "icon": "data:image/svg+xml;base64,…"
  },
  "patchId": "dsh-winready"
}
```

`fiberPhase: "active"` 表明 `apply` 执行完成且未抛错（工具与 `/winready` 命令均已注册）；240 个插件行中无其它启用的异常 fiber。

## 5. 真实代理回合触发工具（headless + 本地 OpenAI 兼容 mock 模型）

`dsh --profile headless` 指向一个本地 mock `/v1/chat/completions` 服务：第一轮回复要求调用工具，第二轮读取工具结果后收尾。

### 5.1 `win_doctor`（单类：port）

mock 服务日志确认宿主把工具提供给了模型：

```text
tools=apply_patch,create_goal,edit,…,web_fetch,win_doctor,win_fix,workflow,write
calling win_doctor with {"category":"port"}
后续请求 roles=system,user,user,user,assistant,tool
tool result preview: ## Windows 环境体检 (dsh-winready) | 状态: **HEALTHY(健康)** · 评分 **100/100** …
```

`dsh --profile headless --json` 事件：

```json
{"type":"tool_call","callId":"call_win_ready_1","tool":"win_doctor","input":{"category":"port"}}
{"type":"tool_result","callId":"call_win_ready_1","status":"completed","result":"## Windows 环境体检 (dsh-winready)\n状态: **HEALTHY(健康)** …"}
```

### 5.2 `win_doctor`（全部 15 项）

在真实主机上的检查摘要：

```text
状态: **DEGRADED(需注意)** · 评分 **92/100**
统计: ok 10 · info 4 · warn 1 · fail 0
WARN  shell-git-longpaths   Git 未启用 core.longpaths  (git version 2.55.0.windows.3; core.longpaths=未设置)
INFO  path-longpaths        无法读取 LongPathsEnabled   (reg.exe: EPERM —— 本次由受限命令环境拦截,插件按约定降级为 info)
INFO  shell-powershell      仅 Windows PowerShell 5.1 可用
INFO  encoding-codepage     控制台代码页 936 (GBK)
INFO  cleanup-temp          35 个 dsh-* 条目,12 个超过 7 天,约 2.9 MB
OK    port-excluded / port-bindable   3080 不在保留范围(80, 13508)且当前可绑定
OK    runtime-node v24.22.3 / runtime-platform win32 10.0.26100 / runtime-dsh-home
OK    path-workspace(67 字符,纯 ASCII) / path-temp(纯 ASCII)
OK    shell-bash(Git Bash)/ shell-exec-policy(RemoteSigned)
OK    encoding-python-utf8(PYTHONUTF8=1, PYTHONIOENCODING=utf-8)
```

### 5.3 `win_fix`（预演）

```text
TOOL_CALL win_fix {"fixId":"port"}
## win_fix · 改用系统未保留且当前空闲的端口启动 DSH Web (`port`)
预演:未修改任何内容。此项需要手动执行以下步骤。
1. 建议端口: 13080(已避开 2 段系统保留范围,且此刻可绑定)
2. 启动命令: dsh web --port 13080
3. 或: npx @deepseek-ai/dsh web --port 13080
4. 若旧进程占用原端口 3080: Get-NetTCPConnection -LocalPort 3080 -State Listen 可查到占用进程
```

## 6. 卸载

```text
$ dsh plugin --profile headless remove dsh-winready
$ dsh --profile headless --dump-config | grep -c winready
0
```

profile `package.json` 的 `dsh.profile.bundles` 恢复为仅 `@deepseek-ai/dsh-base`、`@deepseek-ai/dsh-headless`。
插件只通过 `ctx` 注册工具与命令，卸载后无残留监听、定时器或子进程。
