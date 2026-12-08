/**
 * dsh-project-hooks 冒烟测试：不启动 DSH，直接用一个最小的 ctx 驱动插件。
 *
 *   node test/smoke.mjs
 *
 * 默认测**当前源码**：源码目录没有 node_modules，就把 profile 里的依赖链过来
 * （bare import 才能解析 @deepseek-ai/*）。链不上才退回已安装副本，并打印提示。
 */
import { existsSync, mkdtempSync, mkdirSync, symlinkSync, writeFileSync, utimesSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
// 依赖解析：优先用 DSH_PROFILE_DIR 指定的 profile，否则依次找 desktop / web 这两个常见 profile。
const profileDir = process.env.DSH_PROFILE_DIR
  ?? ['desktop', 'web'].map((name) => join(homedir(), '.dsh/profiles', name)).find((dir) => existsSync(dir))
const profileModules = profileDir ? join(profileDir, 'node_modules') : undefined
const localModules = join(root, 'node_modules')
if (profileModules && !existsSync(localModules) && existsSync(profileModules)) {
  try {
    symlinkSync(profileModules, localModules, 'dir')
  } catch {}
}

const candidates = [process.env.DSH_PLUGIN_DIR, root, join(profileModules, 'dsh-project-hooks')].filter(Boolean)
let pluginDir
let loaded
let lastError
for (const dir of candidates) {
  if (!existsSync(join(dir, 'lib/index.js'))) continue
  try {
    loaded = await import(pathToFileURL(join(dir, 'lib/index.js')).href)
    pluginDir = dir
    break
  } catch (error) {
    lastError = error
  }
}
if (!loaded) {
  console.error('[smoke] 无法加载插件：', lastError)
  process.exit(1)
}
if (pluginDir !== root) {
  console.warn(`[smoke] 测的是 ${pluginDir}（不是当前源码 ${root}），源码改动不会生效`)
}
const { apply, Config } = loaded

/** 最小 ctx。故意不提供 `shell`：插件自己 spawn 钩子，任何对 ctx.shell 的残留依赖都会在这里炸出来。 */
function makeCtx(cwd) {
  const handlers = {}
  const warns = []
  const ctx = {
    handlers,
    warns,
    logger: { info() {}, warn(message) { warns.push(String(message)) }, error() {}, debug() {} },
    workingDirectory: { get: () => cwd, ensure: async () => cwd },
    on: (event, handler) => { handlers[event] = handler },
  }
  return { ctx, handlers }
}

function hooksFile(dir, config) {
  mkdirSync(join(dir, '.dsh'), { recursive: true })
  const file = join(dir, '.dsh/hooks.json')
  writeFileSync(file, JSON.stringify(config))
  return file
}

async function callPostTool(ctx, cwd, toolName, toolInput, resultText) {
  const handler = ctx.handlers['tools/post-execute']
  const allow = { kind: 'allow' }
  return handler(
    { agent: { session: { header: { id: 's1' } } }, name: toolName, arguments: toolInput, callId: 'c1', signal: new AbortController().signal },
    { content: [{ type: 'text', text: resultText }] },
    async () => allow,
  )
}

async function callPreTool(ctx, cwd, toolName, toolInput) {
  const handler = ctx.handlers['tools/pre-execute']
  const allow = { kind: 'allow' }
  return handler(
    { agent: { session: { header: { id: 's1' } } }, name: toolName, arguments: toolInput, callId: 'c1', signal: new AbortController().signal },
    async () => allow,
  )
}

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? ' — ' + detail : ''}`)
}

const cfg = Config({ files: ['.dsh/hooks.json'], defaultTimeoutMs: 5000, inheritUserHooks: true })

// 1) 放行
{
  const dir = mkdtempSync(join(tmpdir(), 'hooks-allow-'))
  hooksFile(dir, { hooks: { PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: 'exit 0' }] }] } })
  const { ctx } = makeCtx(dir); apply(ctx, cfg)
  const out = await callPreTool(ctx, dir, 'Write', { file_path: join(dir, 'x') })
  check('exit 0 → 放行', out?.kind === 'allow', JSON.stringify(out))
}

// 2) 拦截（exit 2 + stderr）
{
  const dir = mkdtempSync(join(tmpdir(), 'hooks-deny-'))
  hooksFile(dir, { hooks: { PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: 'echo blocked-by-test >&2; exit 2' }] }] } })
  const { ctx } = makeCtx(dir); apply(ctx, cfg)
  const out = await callPreTool(ctx, dir, 'Write', { file_path: join(dir, 'x') })
  check('exit 2 → 拦截', out?.kind === 'deny' && String(out.reason).includes('blocked-by-test'), JSON.stringify(out))
}

// 3) matcher 不匹配 → 不执行
{
  const dir = mkdtempSync(join(tmpdir(), 'hooks-matcher-'))
  hooksFile(dir, { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo nope >&2; exit 2' }] }] } })
  const { ctx } = makeCtx(dir); apply(ctx, cfg)
  const out = await callPreTool(ctx, dir, 'Write', { file_path: join(dir, 'x') })
  check('matcher 不匹配 → 放行', out?.kind === 'allow', JSON.stringify(out))
}

// 4) 项目无配置 → 回退用户级 ~/.dsh/hooks.json（这里用自定义 userFile 模拟）
{
  const dir = mkdtempSync(join(tmpdir(), 'hooks-fallback-'))
  const userDir = mkdtempSync(join(tmpdir(), 'hooks-user-'))
  const userFile = join(userDir, 'hooks.json')
  writeFileSync(userFile, JSON.stringify({ hooks: { PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: 'echo from-user >&2; exit 2' }] }] } }))
  const { ctx } = makeCtx(dir); apply(ctx, { ...cfg, userFile })
  const out = await callPreTool(ctx, dir, 'Write', { file_path: join(dir, 'x') })
  check('无项目配置 → 回退用户级', out?.kind === 'deny' && String(out.reason).includes('from-user'), JSON.stringify(out))
}

// 5) 改文件后（mtime 变化）立即生效，不用重开会话
{
  const dir = mkdtempSync(join(tmpdir(), 'hooks-mtime-'))
  const file = hooksFile(dir, { hooks: { PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: 'exit 0' }] }] } })
  const { ctx } = makeCtx(dir); apply(ctx, cfg)
  const first = await callPreTool(ctx, dir, 'Write', { file_path: join(dir, 'x') })
  writeFileSync(file, JSON.stringify({ hooks: { PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: 'echo changed >&2; exit 2' }] }] } }))
  const later = new Date(Date.now() + 5000)
  utimesSync(file, later, later)
  const second = await callPreTool(ctx, dir, 'Write', { file_path: join(dir, 'x') })
  check('修改配置即时生效', first?.kind === 'allow' && second?.kind === 'deny', `${first?.kind} → ${second?.kind}`)
}

// 6) ${CLAUDE_PROJECT_DIR} 替换 + 环境变量可见
{
  const dir = mkdtempSync(join(tmpdir(), 'hooks-subst-'))
  hooksFile(dir, { hooks: { PreToolUse: [{ matcher: '.*', hooks: [{
    type: 'command',
    command: 'echo "dir=$CLAUDE_PROJECT_DIR arg=${CLAUDE_PROJECT_DIR}/x" >&2; exit 2',
  }] }] } })
  const { ctx } = makeCtx(dir); apply(ctx, cfg)
  const out = await callPreTool(ctx, dir, 'Write', { file_path: join(dir, 'x') })
  const reason = String(out?.reason ?? '')
  check('${CLAUDE_PROJECT_DIR} 与环境变量都可用',
    out?.kind === 'deny' && reason.includes(`dir=${dir}`) && reason.includes(`arg=${dir}/x`), reason.slice(0, 120))
}

// 7) PostToolUse：exit 2 → block 并回灌反馈
{
  const dir = mkdtempSync(join(tmpdir(), 'hooks-post-'))
  hooksFile(dir, { hooks: { PostToolUse: [{ matcher: 'Write', hooks: [{ type: 'command', command: 'echo post-blocked >&2; exit 2' }] }] } })
  const { ctx } = makeCtx(dir); apply(ctx, cfg)
  const out = await callPostTool(ctx, dir, 'Write', { file_path: join(dir, 'x') }, 'done')
  check('PostToolUse exit 2 → block', out?.kind === 'block' && String(out.feedback?.[0]?.text).includes('post-blocked'), JSON.stringify(out).slice(0, 120))
}

// 8) PostToolUse matcher 不匹配 → 放行
{
  const dir = mkdtempSync(join(tmpdir(), 'hooks-post2-'))
  hooksFile(dir, { hooks: { PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'exit 2' }] }] } })
  const { ctx } = makeCtx(dir); apply(ctx, cfg)
  const out = await callPostTool(ctx, dir, 'Write', { file_path: join(dir, 'x') }, 'done')
  check('PostToolUse matcher 不匹配 → 放行', out?.kind === 'allow', JSON.stringify(out))
}

// 9) 真实脚本 + 相对路径：cwd 下的 `python3 .dsh/hooks/guard.py` 能读到 payload 并拦截
{
  const dir = mkdtempSync(join(tmpdir(), 'hooks-guard-'))
  mkdirSync(join(dir, '.dsh/hooks'), { recursive: true })
  writeFileSync(join(dir, '.dsh/hooks/guard.py'), `
import json, os, sys
payload = json.load(sys.stdin)
target = (payload.get("tool_input") or {}).get("file_path") or ""
cwd = payload.get("cwd") or ""
if os.path.abspath(target).startswith(os.path.join(cwd, "code") + os.sep):
    print("code/ is read-only here", file=sys.stderr)
    sys.exit(2)
sys.exit(0)
`)
  hooksFile(dir, { hooks: { PreToolUse: [{ matcher: '.*', hooks: [
    { type: 'command', command: 'python3 .dsh/hooks/guard.py', timeout: 5 },
  ] }] } })
  const { ctx } = makeCtx(dir); apply(ctx, cfg)
  const denied = await callPreTool(ctx, dir, 'Write', { file_path: join(dir, 'code/demo/x.py') })
  const allowed = await callPreTool(ctx, dir, 'Write', { file_path: join(dir, 'worktrees/demo/x.py') })
  check('真实脚本（相对路径）：code/ 拦截、其它放行',
    denied?.kind === 'deny' && String(denied.reason).includes('read-only') && allowed?.kind === 'allow',
    `${denied?.kind}/${allowed?.kind}`)
}

// 10) 默认不回退用户级：只装本插件时不该顺带执行 ~/.dsh/hooks.json
{
  const dir = mkdtempSync(join(tmpdir(), 'hooks-nofallback-'))
  const userDir = mkdtempSync(join(tmpdir(), 'hooks-user2-'))
  const userFile = join(userDir, 'hooks.json')
  writeFileSync(userFile, JSON.stringify({ hooks: { PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: 'echo from-user >&2; exit 2' }] }] } }))
  const { ctx } = makeCtx(dir)
  apply(ctx, { files: ['.dsh/hooks.json'], userFile })
  const out = await callPreTool(ctx, dir, 'Write', { file_path: join(dir, 'x') })
  check('默认不回退用户级 → 放行', out?.kind === 'allow', JSON.stringify(out))
}

// 11) 工作区路径带空格：裸用 ${CLAUDE_PROJECT_DIR} 也不会被拆成两个参数
{
  const dir = mkdtempSync(join(tmpdir(), 'hooks with space-'))
  hooksFile(dir, { hooks: { PreToolUse: [{ matcher: '.*', hooks: [{
    type: 'command',
    command: 'echo "arg=$1" >&2; exit 2',
  }] }] } })
  // 用 ${CLAUDE_PROJECT_DIR} 裸拼一个"参数位"，验证替换后依然是单个参数
  writeFileSync(join(dir, '.dsh/hooks.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: '.*', hooks: [{
    type: 'command',
    command: 'sh -c \'echo "arg=$1" >&2; exit 2\' _ ${CLAUDE_PROJECT_DIR}',
  }] }] } }))
  const { ctx } = makeCtx(dir); apply(ctx, cfg)
  const out = await callPreTool(ctx, dir, 'Write', { file_path: join(dir, 'x') })
  check('路径带空格：替换后仍是单个参数',
    out?.kind === 'deny' && String(out.reason).trim() === `arg=${dir}`, String(out?.reason ?? '').slice(0, 120))
}

// 12) 一条 matcher 写坏只跳过该组，同文件其它组照常生效
{
  const dir = mkdtempSync(join(tmpdir(), 'hooks-badmatcher-'))
  hooksFile(dir, { hooks: { PreToolUse: [
    { matcher: '([', hooks: [{ type: 'command', command: 'echo should-not-run >&2; exit 2' }] },
    { matcher: '.*', hooks: [{ type: 'command', command: 'echo second-ok >&2; exit 2' }] },
  ] } })
  const { ctx } = makeCtx(dir); apply(ctx, cfg)
  const out = await callPreTool(ctx, dir, 'Write', { file_path: join(dir, 'x') })
  check('坏 matcher 只跳过该组',
    out?.kind === 'deny' && String(out.reason).includes('second-ok'), String(out?.reason ?? '').slice(0, 120))
}

// 13) 超时被杀：算基础设施失败，不拦截
{
  const dir = mkdtempSync(join(tmpdir(), 'hooks-timeout-'))
  hooksFile(dir, { hooks: { PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: 'sleep 30; exit 2', timeout: 1 }] }] } })
  const { ctx } = makeCtx(dir); apply(ctx, cfg)
  const started = Date.now()
  const out = await callPreTool(ctx, dir, 'Write', { file_path: join(dir, 'x') })
  const elapsed = Date.now() - started
  check('超时被杀 → 放行且不长时间阻塞',
    out?.kind === 'allow' && elapsed < 8000, `${out?.kind} ${elapsed}ms`)
}

// 14) 总预算：多个慢钩子不会把工具调用拖到 N×timeout
{
  const dir = mkdtempSync(join(tmpdir(), 'hooks-budget-'))
  hooksFile(dir, { hooks: { PreToolUse: [{ matcher: '.*', hooks: [
    { type: 'command', command: 'sleep 30; exit 2', timeout: 30 },
    { type: 'command', command: 'sleep 30; exit 2', timeout: 30 },
  ] }] } })
  const { ctx } = makeCtx(dir)
  apply(ctx, { ...cfg, totalTimeoutMs: 1500 })
  const started = Date.now()
  const out = await callPreTool(ctx, dir, 'Write', { file_path: join(dir, 'x') })
  const elapsed = Date.now() - started
  check('总预算生效：不按 N×timeout 阻塞',
    out?.kind === 'allow' && elapsed < 6000, `${out?.kind} ${elapsed}ms`)
}

// 15) 回灌上下文：拿不到宿主的 createUserMessage 时，绝不能拼出形状不对的 additionalContexts
{
  const dir = mkdtempSync(join(tmpdir(), 'hooks-ctx-'))
  hooksFile(dir, { hooks: { PostToolUse: [{ matcher: '.*', hooks: [{
    type: 'command',
    command: `echo '{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"note-from-hook"}}'`,
  }] }] } })
  const { ctx } = makeCtx(dir); apply(ctx, cfg)
  const out = await callPostTool(ctx, dir, 'Write', { file_path: join(dir, 'x') }, 'done')
  check('没有宿主构造器时不产出畸形 additionalContexts',
    out?.kind === 'allow' && out.additionalContexts === undefined, JSON.stringify(out).slice(0, 120))
}

// 16) 加载时把"将执行哪些命令"打出来（安全可见性），且同一份配置不重复刷
{
  const dir = mkdtempSync(join(tmpdir(), 'hooks-announce-'))
  const file = hooksFile(dir, { hooks: { PreToolUse: [{ matcher: '.*', hooks: [
    { type: 'command', command: 'python3 .dsh/hooks/guard.py' },
    { type: 'command', command: 'echo second' },
  ] }] } })
  const { ctx } = makeCtx(dir); apply(ctx, cfg)
  await callPreTool(ctx, dir, 'Write', { file_path: join(dir, 'x') })
  const announced = ctx.warns.filter((w) => w.includes('将执行'))
  const okFirst = announced.length === 1 && announced[0].includes('guard.py') && announced[0].includes('2 个')
  await callPreTool(ctx, dir, 'Write', { file_path: join(dir, 'x') })
  const stillOne = ctx.warns.filter((w) => w.includes('将执行')).length === 1
  check('加载时announce命令且不重复刷', okFirst && stillOne,
    `first=${announced.length} after2=${ctx.warns.filter((w) => w.includes('将执行')).length}`)

  // 关掉开关就安静
  const dir2 = mkdtempSync(join(tmpdir(), 'hooks-quiet-'))
  hooksFile(dir2, { hooks: { PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: 'exit 0' }] }] } })
  const quiet = makeCtx(dir2); apply(quiet.ctx, { ...cfg, announceCommands: false })
  await callPreTool(quiet.ctx, dir2, 'Write', { file_path: join(dir2, 'x') })
  check('announceCommands: false 时不打', !quiet.ctx.warns.some((w) => w.includes('将执行')),
    JSON.stringify(quiet.ctx.warns).slice(0, 100))
  void file
}

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
process.exit(failed.length === 0 ? 0 : 1)
