# dsh-project-hooks

<img src="./icon.svg" width="72" height="72" alt="Project Hooks">

源码：<https://github.com/AISeekBuddy/dsh-project-hooks> · 问题反馈：[Issues](https://github.com/AISeekBuddy/dsh-project-hooks/issues)

给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 用的**项目级 hooks** 插件：
会话在哪个目录启动，就读那个目录的 `.dsh/hooks.json`，把 `PreToolUse`（拦截）与
`PostToolUse`（回灌反馈 / 附加上下文）钩子挂到该会话上。

- **按会话生效**：同一个 profile 里开三个项目，各读各自目录的配置，互不影响
- **配置跟着仓库走**：钩子写在项目里，换台机器、换个人 clone 下来就是同一套
- **改完即生效**：按 `mtime + 大小` 缓存，改完配置文件不用重开会话
- **自带执行器**：钩子进程由插件自己 spawn，不依赖宿主的 shell 执行器
- 配置格式与 Claude Code 一致，现有的 `hooks.json` 直接能用

## 配置

`<workspace>/.dsh/hooks.json`，格式与 Claude Code 兼容：

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": ".*",
        "hooks": [
          { "type": "command", "command": "python3 .dsh/hooks/worktree-write-guard.py", "timeout": 5 }
        ]
      }
    ]
  }
}
```

也接受裸事件表（顶层直接是 `PreToolUse`）。

- 钩子进程的 `cwd` 是会话工作目录，payload 从 stdin 进（含 `tool_name` / `tool_input` / `cwd`）。
- 环境变量 `CLAUDE_PROJECT_DIR` 指向会话工作目录；命令里的 `${CLAUDE_PROJECT_DIR}`、`${CLAUDE_PLUGIN_ROOT}` 会被替换。
- 退出码 2 或输出 `{"decision":"deny"}` → 拦截该次工具调用，`stderr` 作为原因回给模型。
- 文件按 `mtime + 大小` 缓存，改完不用重开会话。
- 钩子在同一个事件里**串行**执行，受 `totalTimeoutMs` 总预算约束：超预算后剩下的不再跑（warn 一次），
  已经跑完的结果照常生效。单个钩子写 `timeout`（秒）覆盖默认值，但不会超过剩余预算。
- 与 Claude Code 的差异：payload 里**没有** `transcript_path`（DSH 没有对应文件），
  按这个字段读路径的脚本需要自己兜底。
- PostToolUse 回灌的 `additionalContexts` 由宿主提供的 `createUserMessage` 生成
  （元素类型是 `UserMessage`，不是 text block）。万一宿主没暴露该模块，插件会**跳过回灌**，
  不会拼出畸形对象把工具调用搞挂。

## 插件配置（cordis.patch.yml）

```yaml
- insert:
    - id: project-hooks
      name: dsh-project-hooks
      config:
        files: ['.dsh/hooks.json']     # 按顺序找，找到即用
        # 超时默认单钩子 60s、单次工具调用总预算 120s；想收紧再显式写：
        # defaultTimeoutMs: 5000
        # totalTimeoutMs: 15000
        inheritUserHooks: false        # 默认不回退 ~/.dsh/hooks.json
        # announceCommands: true       # 加载时把将执行的命令打一条 warn（默认开）
```

`inheritUserHooks` 默认 **false**：项目没有配置文件时，本插件默认**什么都不做**，不去读用户级的
`~/.dsh/hooks.json`——否则和别的读用户级配置的组件撞上时，同一批钩子会跑两遍。
确实只有本插件、并且想要"项目没配就用全局"时再打开。

## 安装

```bash
# 直接从 GitHub（现在就能装）
dsh plugin --profile <name> add github:AISeekBuddy/dsh-project-hooks

# 从 npm（发布后）
dsh plugin --profile <name> add dsh-project-hooks

# 桌面端：插件管理里填包名或仓库地址
```

包里的 `cordis.patch.yml` 会在 profile 里 insert 一个 `project-hooks` 实例，装上即生效，
不需要手动改 profile 配置。依赖只有 `@deepseek-ai/schemastery`；`@deepseek-ai/dsh-hook-protocol`
声明为 peer，跟随宿主的版本走。

## 安全提醒

`.dsh/hooks.json` 里是**可执行命令**，而它跟着仓库一起分发。克隆一个不可信的仓库再让 dsh 在里面
干活，等于允许那个仓库在你的机器上跑命令。

- 加载（或配置变更）时会打一条 warn，把**将执行哪些命令**列出来（前 3 条 + 其余计数），
  默认开启；确定自己清楚用 `announceCommands: false` 关掉。
- 只在信任的工作区启用；需要更严时把 `files` 收紧成绝对路径，只挂自己维护的那一份。

## 进程执行

钩子命令由本插件用 `node:child_process` 直接 `spawn`，**不走 `ctx.shell`**：
POSIX 用 `$SHELL`（缺省 `/bin/sh`）`-c`，Windows 用 `%ComSpec%` / `cmd.exe` `/d /s /c`。
超时或工具调用被取消时按进程树整棵杀（POSIX 杀进程组，Windows 用 `taskkill /t /f`），
不会留下跑着的解释器。

原因：宿主的 shell 执行器在某些 profile 下不可用（进去就抛 `bash.run is not a function`），
而这类失败又常常被上层吞成"通过"——表面上钩子全绿、实际一次都没跑。自己 spawn 就没有这层不确定性：
起没起进程、退出码多少，都由插件直接观察到。

输出解析仍使用宿主 protocol 的 `parseHookOutput`，所以 `exit 2` / `{"decision":"deny"}` /
`hookSpecificOutput` 这些判定语义和平台其他地方保持一致。因此本插件的 `inject` 只有
`workingDirectory`，没有 `shell`。

## 当前范围

接管 `PreToolUse`（拦截 / 询问）与 `PostToolUse`（block + 附加上下文）。
其余事件（`Stop` / `SessionStart` / 子 agent 等）本插件不处理。

配置里出现本插件不支持的事件时，加载阶段会打一条 `warn` 列出来，不会静默丢弃。

## 测试

```bash
node test/smoke.mjs   # 17 个用例：放行/拦截/matcher/回退/默认不回退/mtime/变量替换/PostToolUse/
                      #          真实脚本+相对路径/路径带空格/坏 matcher 只跳过该组/超时被杀/
                      #          总预算/回灌形状兜底/加载时 announce
```

默认测**当前源码**：源码目录没有 `node_modules` 时会自动把 `~/.dsh/profiles/<name>/node_modules` 链过来
（可用 `DSH_PROFILE_DIR` 指定），链不上才退回已安装副本并打印"测的不是源码"。
所有用例都在临时目录里自建 fixture，不读写任何真实工作区。
