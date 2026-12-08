/**
 * `dsh-project-hooks` 插件入口类型。
 *
 * 本插件按会话工作目录读取 `<cwd>/.dsh/hooks.json`，把其中的 `PreToolUse` /
 * `PostToolUse` 钩子挂到该会话上。钩子进程由插件自己 spawn，不依赖 `ctx.shell`。
 *
 * @module dsh-project-hooks
 */

/** 一条 command 类型的钩子。 */
export interface HookCommand {
  /** 固定为 `command`；缺省按 `command` 处理。 */
  type?: string
  /** 交给 shell 执行的命令行，支持 `${CLAUDE_PROJECT_DIR}` / `${CLAUDE_PLUGIN_ROOT}`。 */
  command: string
  /** 该条的独立超时（秒），覆盖 `defaultTimeoutMs`，但不会超过剩余总预算。 */
  timeoutSec?: number
}

/** 一个带可选 matcher 的钩子分组。 */
export interface HookGroup {
  /** 工具名正则（Claude Code 语义）。省略即匹配全部。 */
  matcher?: string
  hooks: HookCommand[]
}

/** 本插件接管的事件。 */
export type HookEvent = 'PreToolUse' | 'PostToolUse'

/** `parseHookConfig` 的结果：事件 → 分组列表；没有配置的事件不出现。 */
export type ParsedHookConfig = Partial<Record<HookEvent, HookGroup[]>>

/** 插件配置（对应 `Config` 的 schema）。 */
export interface ProjectHooksConfig {
  /** 按顺序在会话工作目录里查找的配置文件，取第一个存在的。默认 `['.dsh/hooks.json']`。 */
  files?: string[]
  /** 单个钩子在未写 `timeout` 时的默认超时（毫秒）。默认 60000。 */
  defaultTimeoutMs?: number
  /** 一次工具调用里所有钩子的总预算（毫秒）。默认 120000，超出后剩余钩子不再执行。 */
  totalTimeoutMs?: number
  /** 项目没有配置时是否回退用户级 `userFile`。默认 false（避免和官方桥插件重复执行）。 */
  inheritUserHooks?: boolean
  /** 加载项目配置时是否把"将执行哪些命令"打成一条 warn。默认 true，明确清楚时可关。 */
  announceCommands?: boolean
  /** 用户级配置文件路径，默认 `~/.dsh/hooks.json`。 */
  userFile?: string
}

/** 插件用到的最小上下文接口（真实对象是 cordis 的 `Context`）。 */
export interface ProjectHooksContext {
  /** 插件名，用于 Loader 诊断。 */
  on(event: 'tools/pre-execute', handler: (...args: any[]) => unknown): unknown
  on(event: 'tools/post-execute', handler: (...args: any[]) => unknown): unknown
  logger?: {
    debug?(message: string): void
    warn?(message: string): void
  }
  workingDirectory: {
    get(session: unknown): string | undefined
    ensure(agent: unknown, signal?: AbortSignal): Promise<string>
  }
}

/** Cordis 插件名。 */
export declare const name: 'project-hooks'

/** 只依赖 workingDirectory：钩子进程自己 spawn，不需要 shell 执行器。 */
export declare const inject: readonly ['workingDirectory']

/** 配置 schema（schemastery）。 */
export declare const Config: {
  (input?: ProjectHooksConfig): Required<ProjectHooksConfig>
  [key: string]: unknown
}

/**
 * 解析配置文件内容为可运行的钩子分组。
 *
 * 单个分组的 matcher 写错只跳过该组并通过 `onWarn` 回报，不再让整个文件作废。
 *
 * @param raw 已 `JSON.parse` 的配置内容
 * @param onWarn 收到问题时的回调（可选）
 */
export declare function parseHookConfig(
  raw: unknown,
  onWarn?: (message: string) => void,
): ParsedHookConfig

/**
 * 插件激活入口：注册 `tools/pre-execute` 与 `tools/post-execute` 两个钩子点。
 *
 * @param ctx 插件上下文
 * @param config 已由 {@link Config} 校验并填充默认值的配置
 */
export declare function apply(ctx: ProjectHooksContext, config?: ProjectHooksConfig): void
