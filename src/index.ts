/**
 * dsh-plugin-manager host half: registers the loopback-only
 * `/api/plugin-manager` prefix route and assembles the API handler with real
 * dependencies — the harness home, a real pnpm spawn runner, the live Loader
 * projection, launch-mode detection, and the appExit stop hook.
 *
 * This file is thin wiring: the behavior lives in api.ts (seam 3) and is
 * covered by tests; the real route is verified by the install/run check.
 */
import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createApiHandler, type RuntimeRow } from './api'
import { detectLaunchMode } from './launch'
import { pickNativeZipFile, runNativeCommand } from './native-picker'
import type { PnpmRunner } from './lifecycle'

export const name = 'plugin-manager'

export const inject = ['webServer']

/** 本插件关心的宿主服务子集 (结构性契约, 不依赖 @deepseek-ai/* 值导入)。 */
export interface HostContext {
  webServer: { register(route: { kind: 'prefix'; path: string; handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void> }): () => void }
  logger: { warn(format: string, ...args: unknown[]): void }
  effect(callback: () => (() => void) | void, name?: string): void
  get(name: string): unknown
}

/** Loader 条目投影 (与 plugin-inventory 一致的阶段映射)。 */
interface LoaderEntry {
  id: string
  options: { id?: string; name?: unknown; disabled?: boolean | null; group?: boolean | null }
  disabled: boolean
  fiber?: { state: number }
}

const FIBER_PHASE: Record<number, string | null> = {
  0: 'pending',
  1: 'loading',
  2: 'active',
  3: 'failed',
  4: null,
  5: 'unloading',
}

/** 解析 harness home: DSH_HOME 环境变量, 回退 ~/.dsh。 */
export function resolveDshHome(): string {
  const raw = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return raw === '~' ? homedir() : raw
}

/** 真实 pnpm 执行器: spawn 于 profile 目录, 收集 stderr。 */
function spawnPnpmRunner(): PnpmRunner {
  return (args, cwd) => new Promise((resolve) => {
    let settled = false
    let stderr = ''
    // Windows 下 pnpm 经 .cmd shim 解析, 与 CLI 一致需要 shell。
    const child = spawn('pnpm', args, {
      cwd,
      shell: process.platform === 'win32',
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
    child.on('error', (error) => {
      if (settled) return
      settled = true
      resolve({ code: 127, stderr: `无法启动 pnpm: ${error.message}` })
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      resolve({ code: code ?? 1, stderr })
    })
  })
}

/** 本机回环判定 (与 dsh-global-prompt 相同的契约)。 */
function isLoopback(req: IncomingMessage): boolean {
  const address = req.socket.remoteAddress ?? ''
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

/** 从 Loader 投影当前运行行 (只读快照)。 */
function loaderRuntimeRows(loader: { entries(): Iterable<LoaderEntry> } | undefined): () => RuntimeRow[] {
  return () => {
    if (loader === undefined) return []
    const rows: RuntimeRow[] = []
    for (const entry of loader.entries()) {
      if (entry.options.group === true) continue
      rows.push({
        // 行归属按原始行 id 匹配: entry.id 带 include 前缀 (树路径), options.id 才是补丁里的行 id。
        id: typeof entry.options.id === 'string' ? entry.options.id : entry.id,
        path: entry.id,
        name: typeof entry.options.name === 'string' ? entry.options.name : String(entry.options.name ?? ''),
        enabled: !entry.disabled,
        phase: entry.fiber === undefined ? null : (FIBER_PHASE[entry.fiber.state] ?? null),
      })
    }
    return rows
  }
}

export function apply(ctx: HostContext): void {
  const home = resolveDshHome()
  const launch = detectLaunchMode(process.argv, process.cwd())
  const loader = ctx.get('loader') as { entries(): Iterable<LoaderEntry> } | undefined
  const appExit = ctx.get('appExit') as ((code: number) => void) | undefined

  const handler = createApiHandler({
    home,
    runner: spawnPnpmRunner(),
    launch,
    canStop: appExit !== undefined,
    isLocal: isLoopback,
    runtimeRows: loaderRuntimeRows(loader),
    stop: appExit === undefined ? undefined : () => { appExit(0) },
    pickZipFile: () => pickNativeZipFile(process.platform, runNativeCommand),
  })

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: '/api/plugin-manager',
    handler,
  }), 'plugin-manager: http route')
}
