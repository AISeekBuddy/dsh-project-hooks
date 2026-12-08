/**
 * dsh-project-hooks — 项目级 hooks。
 *
 * DSH 自带的 `@deepseek-ai/dsh-hooks-claude-code` 是「进程启动读一次、一份配置全进程共用」
 * （源码里留着 TODO(per-session-hook-config)）。本插件按会话工作目录读取
 * `<cwd>/.dsh/hooks.json`，让每个项目用各自的 hooks；项目没有配置时可回退到用户级
 * `~/.dsh/hooks.json`，行为与旧桥插件一致。
 *
 * 支持 PreToolUse（拦截工具调用）与 PostToolUse（回灌反馈/附加上下文）；
 * 配置格式与 Claude Code 兼容：
 *   { "hooks": { "PreToolUse": [ { "matcher": ".*", "hooks": [ { "type": "command", "command": "...", "timeout": 5 } ] } ] } }
 * 或裸事件表：{ "PreToolUse": [ ... ] }
 *
 * 兼容点：命令里的 `${CLAUDE_PROJECT_DIR}` / `${CLAUDE_PLUGIN_ROOT}` 会被替换，
 * 且钩子进程能读到 `CLAUDE_PROJECT_DIR` 环境变量（与官方桥插件一致）。
 */
import Schema from '@deepseek-ai/schemastery'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  matcherDiagnostic,
  mergeHookOutputs,
  parseHookOutput,
  selectHookGroups,
} from '@deepseek-ai/dsh-hook-protocol'

export const name = 'project-hooks'
// 不注入 shell：本插件自己 spawn 钩子进程，不依赖 dsh 的 shell 执行器。
export const inject = ['workingDirectory']

/** 支持的事件 → 该事件是否有 matcher 主题。 */
const EVENTS = { PreToolUse: true, PostToolUse: true }

/** 一条告警里最多列几条命令（其余用"还有 N 条"收口），单条命令超长也截断。 */
const PREVIEW_LIMIT = 3
const PREVIEW_WIDTH = 120

/** 把要执行的命令拼成一行摘要，供加载时打日志。 */
function previewCommands(groups) {
  const items = []
  for (const [event, list] of Object.entries(groups)) {
    for (const group of list) {
      for (const hook of group.hooks) {
        const command = hook.command.length > PREVIEW_WIDTH
          ? `${hook.command.slice(0, PREVIEW_WIDTH)}…`
          : hook.command
        items.push(`${event}: ${command}`)
      }
    }
  }
  const shown = items.slice(0, PREVIEW_LIMIT).join(' ; ')
  return items.length > PREVIEW_LIMIT ? `${shown} ; …还有 ${items.length - PREVIEW_LIMIT} 条` : shown
}

export const Config = Schema.object({
  files: Schema.array(String).default(['.dsh/hooks.json']),
  // 5s 对 `npm test` 这类钩子太短（会被当成超时杀掉），对齐协议默认的量级；
  // 自己的守卫脚本在 cordis.patch.yml 里显式写 5000 即可。
  defaultTimeoutMs: Schema.number().default(60_000),
  // 一次工具调用里所有钩子的总预算：钩子是串行跑的，N 个各 60s 会把工具调用卡死。
  // 超出预算后剩下的不再执行（只 warn 一次），已跑完的结果照常生效。
  totalTimeoutMs: Schema.number().default(120_000),
  // 默认不回退用户级：项目级插件和官方桥插件同时装着时，回退会让同一批
  // ~/.dsh/hooks.json 钩子跑两遍。确实只有这一个插件时才打开。
  inheritUserHooks: Schema.boolean().default(false),
  // 加载项目配置时把「将执行哪些命令」打成一条 warn（默认开）。项目配置跟着仓库走，
  // 用户需要看见它准备在自己机器上跑什么；确定自己清楚时再关掉。
  announceCommands: Schema.boolean().default(true),
  userFile: Schema.string(),
})

const PLUGIN_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

// Windows 没有 /bin/sh；POSIX 上尊重用户 shell（zsh 等）。
const IS_WINDOWS = process.platform === 'win32'
const SHELL_FILE = IS_WINDOWS ? process.env.ComSpec || 'cmd.exe' : process.env.SHELL || '/bin/sh'
const SHELL_ARGS = IS_WINDOWS ? ['/d', '/s', '/c'] : ['-c']

/** 路径里有空格/引号时必须加引号，否则 `sh -c` 会把目录名拆成多个参数。 */
function shellPath(path) {
  return /[\s"'`$\\]/.test(path) ? `"${path.replace(/(["`$\\])/g, '\\$1')}"` : path
}

// 回灌上下文要用宿主自己的 `createUserMessage`（`additionalContexts` 的元素类型是
// `UserMessage`，不是 text block）。模块由 dsh 提供，拿不到时降级为"不回灌上下文"——
// 拦截/放行的语义不受影响，绝不会因为拼错对象形状把工具调用搞挂。
const CONTEXT_SOURCE = { kind: 'project-hooks' }
let llmModule
function contextMessage(texts) {
  if (!Array.isArray(texts) || texts.length === 0) return Promise.resolve(undefined)
  llmModule ??= import('@deepseek-ai/dsh-llm').catch(() => undefined)
  return llmModule.then((mod) => {
    const create = mod?.createUserMessage
    if (typeof create !== 'function') return undefined
    try {
      return create({
        content: texts.map((text) => ({ type: 'text', text })),
        source: CONTEXT_SOURCE,
      })
    } catch {
      return undefined
    }
  })
}

function asObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : undefined
}

/**
 * 解析配置文件里的可运行分组（只收 command 类型）。
 *
 * 单个分组的 matcher 写错（正则不合法）只跳过该组并回报，不再让整个文件作废——
 * 一份配置里坏一条就全不生效，用户很难看出原因。
 *
 * @param raw 配置文件内容
 * @param onWarn 收到问题的回调（可选）
 * @returns {{PreToolUse?: object[], PostToolUse?: object[]}} 事件 → 分组；没有的键不出现。
 */
export function parseHookConfig(raw, onWarn) {
  const root = asObject(raw)
  const hooksMap = root ? asObject(root.hooks) ?? root : undefined
  const out = {}
  if (!hooksMap) return out
  for (const [event, hasMatcher] of Object.entries(EVENTS)) {
    const groups = hooksMap[event]
    if (!Array.isArray(groups)) continue
    const parsed = []
    for (const rawGroup of groups) {
      const group = asObject(rawGroup)
      if (!group || !Array.isArray(group.hooks)) continue
      const commands = []
      for (const rawHook of group.hooks) {
        const hook = asObject(rawHook)
        if (!hook) continue
        const type = typeof hook.type === 'string' ? hook.type : 'command'
        if (type !== 'command' || typeof hook.command !== 'string') continue
        commands.push({
          command: hook.command,
          ...typeof hook.timeout === 'number' ? { timeoutSec: hook.timeout } : {},
        })
      }
      if (commands.length === 0) continue
      const matcher = hasMatcher && typeof group.matcher === 'string' ? group.matcher : undefined
      const diagnostic = matcherDiagnostic(matcher, 'claude-code')
      if (diagnostic !== undefined) {
        onWarn?.(`${diagnostic} on ${event} — 跳过该分组`)
        continue
      }
      parsed.push({ ...matcher !== undefined ? { matcher } : {}, hooks: commands })
    }
    if (parsed.length > 0) out[event] = parsed
  }
  return out
}

/**
 * Claude Code 的占位符替换：项目目录按会话 cwd 走，插件根固定。
 * 已经被引号包住的用法（`"${CLAUDE_PROJECT_DIR}/x.py"`）原样替换，
 * 裸用的（`${CLAUDE_PROJECT_DIR}/x.py`）按需加引号，路径带空格也不会被拆开。
 */
function substituteCommand(command, cwd) {
  return command
    .replace(/(["'])\$\{CLAUDE_PROJECT_DIR\}(["'])/g, (_match, left, right) => `${left}${cwd}${right}`)
    .split('${CLAUDE_PROJECT_DIR}').join(shellPath(cwd))
    .split('${CLAUDE_PLUGIN_ROOT}').join(shellPath(PLUGIN_ROOT))
}

/** 单条命令的 stdout/stderr 保留上限：钩子只该回几行话，超了截断，避免撑爆内存。 */
const MAX_CAPTURE = 1 << 20

/**
 * 直接 spawn 钩子进程，不经过 `ctx.shell`。
 *
 * 官方桥插件和本插件原来都走 `runHook(ctx.shell, …)`；本机 0.2.2-rc.5 的 profile 里
 * 那个 shell 执行器一进去就抛 `bash.run is not a function`，异常被协议吞成 pass，
 * 钩子等于没跑。`dsh-workspace-mcp` 的项目级 MCP 之所以正常，正是因为它自己 spawn。
 * 这里同样自己 spawn，输出解析仍复用 protocol 的 `parseHookOutput`。
 */
function runHookLocal(hook, options, now) {
  const started = now()
  const configured = hook.timeoutSec !== undefined ? hook.timeoutSec * 1e3 : options.defaultTimeoutMs
  const ceiling = options.maxTimeoutMs ?? Infinity
  const timeoutMs = Math.min(
    Number.isFinite(configured) && configured > 0 ? configured : options.defaultTimeoutMs,
    ceiling,
  )
  const out = []
  const err = []
  let outSize = 0
  let errSize = 0
  return new Promise((resolve) => {
    let done = false
    let timer
    const finish = (exitCode, message) => {
      if (done) return
      done = true
      clearTimeout(timer)
      const output = message !== undefined
        // 与官方一致：基础设施失败（超时/中止/起不来）不成拦截，只当成没有输出。
        ? parseHookOutput(undefined, '', message, options.expectedEventName)
        : parseHookOutput(
            exitCode ?? undefined,
            Buffer.concat(out).toString('utf8'),
            Buffer.concat(err).toString('utf8'),
            options.expectedEventName,
          )
      resolve({ output, durationMs: now() - started })
    }
    // 工具调用在 spawn 之前就被取消了：别白起一个进程。
    if (options.signal?.aborted) {
      finish(undefined, 'hook aborted')
      return
    }
    // detached（仅 POSIX）：命令通常是 `sh -c` 包一层，杀进程组才能连它 fork 出来的解释器一起收掉。
    const child = spawn(SHELL_FILE, [...SHELL_ARGS, hook.command], {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: !IS_WINDOWS,
      windowsHide: true,
    })
    const kill = () => {
      if (child.pid === undefined) return
      if (IS_WINDOWS) {
        // Windows 没有进程组信号，交给 taskkill 收整棵树。
        try { spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true }) } catch { /* 已经退出 */ }
        return
      }
      try { process.kill(-child.pid, 'SIGKILL') } catch { /* 已经退出 */ }
    }
    timer = setTimeout(() => { kill(); finish(undefined, `hook timeout after ${timeoutMs}ms`) }, timeoutMs)
    options.signal?.addEventListener('abort', () => { kill(); finish(undefined, 'hook aborted') }, { once: true })
    child.stdout.on('data', (chunk) => {
      if (outSize >= MAX_CAPTURE) return
      outSize += chunk.length
      out.push(chunk)
    })
    child.stderr.on('data', (chunk) => {
      if (errSize >= MAX_CAPTURE) return
      errSize += chunk.length
      err.push(chunk)
    })
    child.on('error', (error) => finish(undefined, error.message))
    child.on('close', (code) => finish(code))
    // 钩子可能不读 stdin 就退出，写入失败不能变成未捕获异常。
    child.stdin.on('error', () => {})
    child.stdin.end(`${JSON.stringify(options.payload)}${options.trailingNewline ? '\n' : ''}`)
  })
}

export function apply(ctx, config = {}) {
  const files = Array.isArray(config.files) && config.files.length > 0 ? config.files : ['.dsh/hooks.json']
  // 兜底值必须和 Config 的 schema 默认一致，否则不传 config 时行为不同。
  const defaultTimeoutMs = Number.isFinite(config.defaultTimeoutMs) ? config.defaultTimeoutMs : 60_000
  const totalTimeoutMs = Number.isFinite(config.totalTimeoutMs) ? config.totalTimeoutMs : 120_000
  const inheritUserHooks = config.inheritUserHooks === true
  const announceCommands = config.announceCommands !== false
  const userFile = config.userFile ?? join(process.env.HOME ?? '', '.dsh/hooks.json')

  // file → { stamp, groups }：stamp = mtime+size，换文件或大小变化都会重新解析。
  const cache = new Map()

  function loadFile(file) {
    if (!existsSync(file)) return undefined
    let stat
    try {
      stat = statSync(file)
    } catch {
      return undefined
    }
    const stamp = `${stat.mtimeMs}:${stat.size}`
    const hit = cache.get(file)
    if (hit && hit.stamp === stamp) return hit.groups
    let groups = {}
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8'))
      const root = asObject(raw)
      const map = asObject(root?.hooks) ?? root
      const unsupported = Object.keys(map ?? {}).filter((event) => !(event in EVENTS))
      if (unsupported.length > 0) {
        // 平台可能按 Claude 格式写入 Stop / SessionStart 等事件；本插件只接管两个工具事件，
        // 其余不静默丢弃，至少让人知道它们没有生效。
        ctx.logger?.warn?.(`project-hooks: "${file}" 含不支持的事件 ${unsupported.join(', ')}（本插件只处理 ${Object.keys(EVENTS).join(' / ')}）`)
      }
      groups = parseHookConfig(raw, (message) => ctx.logger?.warn?.(`project-hooks: "${file}" ${message}`))
    } catch (error) {
      ctx.logger?.warn?.(`project-hooks: could not load "${file}": ${String(error)} — ignored`)
      groups = {}
    }
    cache.set(file, { stamp, groups })
    const groupCount = Object.values(groups).reduce((sum, list) => sum + list.length, 0)
    ctx.logger?.debug?.(`project-hooks: loaded ${groupCount} group(s) from ${file}`)
    if (announceCommands && groupCount > 0) {
      // 安全可见性：项目配置是跟着仓库分发的可执行命令。加载（或配置变更）时把要跑的东西
      // 明明白白打一条出来，用户至少有机会发现"这个仓库要在我机器上跑什么"。
      const commandCount = Object.values(groups)
        .reduce((sum, list) => sum + list.reduce((n, group) => n + group.hooks.length, 0), 0)
      ctx.logger?.warn?.(`project-hooks: "${file}" 将执行 ${commandCount} 个钩子命令：${previewCommands(groups)}`)
    }
    return groups
  }

  function groupsFor(cwd) {
    for (const relative of files) {
      const file = isAbsolute(relative) ? relative : join(cwd, relative)
      const groups = loadFile(file)
      if (groups !== undefined) return { groups, file }
    }
    if (!inheritUserHooks) return { groups: {}, file: undefined }
    return { groups: loadFile(userFile) ?? {}, file: userFile }
  }

  let cwdFallbackWarned = false
  async function sessionDir(agent, signal) {
    if (!agent) return process.cwd()
    try {
      const known = ctx.workingDirectory.get(agent.session)
      if (known) return known
      return await ctx.workingDirectory.ensure(agent, signal)
    } catch (error) {
      // 拿不到会话目录就只能用进程 cwd：会读错目录的 .dsh/hooks.json，至少留一条日志
      if (!cwdFallbackWarned) {
        cwdFallbackWarned = true
        ctx.logger?.warn?.(`project-hooks: 取不到会话工作目录（${String(error)}），回退 process.cwd()=${process.cwd()}，项目级 hooks 可能读到别的目录`)
      }
      return process.cwd()
    }
  }

  /** 跑某个事件上匹配到的全部命令，返回合并后的结果。 */
  async function runPoint(event, groups, payload, cwd, signal) {
    const selected = selectHookGroups(groups, payload.tool_name ?? '', 'claude-code')
    if (selected.length === 0) return undefined
    const outputs = []
    // 串行执行，按总预算收敛：钩子是别人写的脚本，不能让它把工具调用拖到几分钟。
    const deadline = performance.now() + totalTimeoutMs
    for (const group of selected) {
      for (const hook of group.hooks) {
        const remaining = deadline - performance.now()
        if (remaining <= 0) {
          ctx.logger?.warn?.(`project-hooks: ${event} 钩子超出总预算 ${totalTimeoutMs}ms，剩余未执行`)
          return mergeHookOutputs(outputs)
        }
        try {
          const { output } = await runHookLocal(
            { ...hook, command: substituteCommand(hook.command, cwd) },
            {
              payload,
              cwd,
              env: { CLAUDE_PROJECT_DIR: cwd },
              signal,
              defaultTimeoutMs,
              maxTimeoutMs: remaining,
              trailingNewline: true,
              expectedEventName: event,
            },
            () => performance.now(),
          )
          outputs.push(output)
        } catch (error) {
          ctx.logger?.warn?.(`project-hooks: ${event} ${payload.tool_name} hook failed: ${String(error)}`)
        }
      }
    }
    return mergeHookOutputs(outputs)
  }

  ctx.on('tools/pre-execute', async (exec, next) => {
    const cwd = await sessionDir(exec.agent, exec.signal)
    const { groups } = groupsFor(cwd)
    const payload = {
      session_id: exec.agent?.session.header.id ?? '',
      // 不给 transcript_path：DSH 没有 Claude 那种 JSONL 会话文件，填 '' 会让按路径读的
      // 钩子拿到一个必然打不开的路径。缺字段比假路径好排查。
      hook_event_name: 'PreToolUse',
      cwd,
      tool_name: exec.name,
      tool_input: exec.arguments,
      tool_use_id: exec.callId,
    }
    const merged = await runPoint('PreToolUse', groups.PreToolUse, payload, cwd, exec.signal)
    if (!merged) return next()
    if (merged.decision === 'deny') {
      return { kind: 'deny', reason: merged.reason ?? 'blocked by project hook' }
    }
    if (merged.decision === 'ask') {
      return { kind: 'ask', ...merged.reason !== undefined ? { reason: merged.reason } : {} }
    }
    return next()
  })

  ctx.on('tools/post-execute', async (exec, result, next) => {
    const cwd = await sessionDir(exec.agent, exec.signal)
    const { groups } = groupsFor(cwd)
    const text = (result?.content ?? [])
      .filter((block) => block?.type === 'text')
      .map((block) => block.text)
      .join('')
    const payload = {
      session_id: exec.agent?.session.header.id ?? '',
      // 不给 transcript_path：DSH 没有 Claude 那种 JSONL 会话文件，填 '' 会让按路径读的
      // 钩子拿到一个必然打不开的路径。缺字段比假路径好排查。
      hook_event_name: 'PostToolUse',
      cwd,
      tool_name: exec.name,
      tool_input: exec.arguments,
      tool_use_id: exec.callId,
      tool_response: text,
    }
    const merged = await runPoint('PostToolUse', groups.PostToolUse, payload, cwd, exec.signal)
    if (!merged) return next()
    // 宿主的 `additionalContexts` 要的是 `UserMessage[]`，不是 text block 数组；
    // 用宿主自己的构造器生成，拿不到就只是不回灌上下文（拦截语义不受影响）。
    const extra = await contextMessage(merged.additionalContext)
    if (merged.decision === 'deny') {
      const reason = merged.reason ?? 'blocked by PostToolUse hook'
      return {
        kind: 'block',
        feedback: [{ type: 'text', text: reason }],
        ...extra ? { additionalContexts: [extra] } : {},
      }
    }
    const downstream = (await next()) ?? {}
    if (!extra) return downstream
    return {
      ...downstream,
      additionalContexts: [extra, ...(downstream.additionalContexts ?? [])],
    }
  })
}
