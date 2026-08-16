/**
 * 插件管理 HTTP 适配层 (seam 3): 回环专用的 JSON API。全部依赖注入, 便于
 * 测试在临时 home、假 pnpm runner、假运行行与假回环判定下验证; 生产装配见
 * index.ts。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import {
  classifyManifest, collectBundleIds, disableBundle, enableBundle, homePatchPath,
  listProfiles, readInstalledVersion, readPatchFile, readPatchRows, readProfileManifest,
  SELF_NAME,
} from './store'
import type { LaunchInfo } from './launch'
import {
  installBundle, isValidPackageName, uninstallBundle, type InstallSpec, type PnpmRunner,
} from './lifecycle'

/** 一行运行状态 (来自宿主 Loader 的投影)。 */
export interface RuntimeRow {
  /** 原始行 id (补丁里的 id), 用于归属匹配。 */
  id: string
  /** Loader 树里的完整条目路径 (带 include 前缀)。 */
  path: string
  name: string
  enabled: boolean
  phase: string | null
}

/** 处理器依赖: 生产装配 (index.ts) 注入真实实现, 测试注入临时夹具。 */
export interface ApiDeps {
  home: string
  runner: PnpmRunner
  launch: LaunchInfo
  canStop: boolean
  isLocal: (req: IncomingMessage) => boolean
  runtimeRows: () => RuntimeRow[]
  /** 安装/卸载成功时回调 (翻转待重启标记)。 */
  onMutation?: () => void
  /** 停止 dsh 回调 (appExit); 未提供时 /stop 返回 501。 */
  stop?: () => void
}

/** 请求体上限: 安装/开关负载极小, 64 KiB 绰绰有余。 */
const MAX_BODY_BYTES = 64 * 1024

/** profile 名白名单: 普通目录名, 禁止路径分隔符与保留名。 */
const PROFILE_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
    this.name = 'HttpError'
  }
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(payload))
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buffer = chunk as Buffer
    total += buffer.length
    if (total > MAX_BODY_BYTES) throw new HttpError(413, '请求体过大')
    chunks.push(buffer)
  }
  if (chunks.length === 0) return null
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new HttpError(400, '请求体不是合法的 JSON')
  }
}

function requireString(payload: unknown, field: string): string {
  if (typeof payload !== 'object' || payload === null) throw new HttpError(400, `缺少字段 ${field}`)
  const value = (payload as Record<string, unknown>)[field]
  if (typeof value !== 'string') throw new HttpError(400, `缺少字段 ${field}`)
  return value
}

function requireProfile(payload: unknown): string {
  const profile = requireString(payload, 'profile')
  if (!PROFILE_NAME_PATTERN.test(profile) || profile === 'node_modules') {
    throw new HttpError(400, `非法 profile 名 ${JSON.stringify(profile)}`)
  }
  return profile
}

function requirePackageName(payload: unknown): string {
  const packageName = requireString(payload, 'packageName')
  if (!isValidPackageName(packageName)) {
    throw new HttpError(400, `非法包名 ${JSON.stringify(packageName)}`)
  }
  return packageName
}

function requireSpec(payload: unknown): InstallSpec {
  const kind = requireString(payload, 'kind')
  const value = requireString(payload, 'value').trim()
  if (kind === 'registry') return { kind, value }
  if (kind === 'file') {
    // file 来源必须是绝对路径 (Windows 盘符或 POSIX 根)。
    if (!/^[A-Za-z]:[\\/]/.test(value) && !value.startsWith('/') && !value.startsWith('\\\\')) {
      throw new HttpError(400, `file 来源必须是绝对路径: ${JSON.stringify(value)}`)
    }
    return { kind, value }
  }
  throw new HttpError(400, 'kind 必须是 registry 或 file')
}

/** 拖入导入的单个文件: 相对路径与文本内容。 */
interface ImportFilePayload {
  path: string
  content: string
}

/** 单次导入最多 500 个文件、总字节数上限 8 MiB (与客户端读取器一致)。 */
const MAX_IMPORT_FILES = 500
const MAX_IMPORT_BYTES = 8 * 1024 * 1024

/** 相对路径白名单: 拒绝绝对路径、盘符、反斜杠与 .. 段, 防止写出临时目录。 */
function isSafeRelativePath(path: string): boolean {
  if (path === '' || path.startsWith('/') || path.startsWith('\\')) return false
  if (/^[A-Za-z]:/.test(path)) return false
  const segments = path.split(/[/\\]/)
  return segments.every(segment => segment !== '..' && segment !== '.' && segment !== '')
}

/** 校验拖入导入的文件树形状与上限。 */
function requireImportFiles(payload: unknown): ImportFilePayload[] {
  if (typeof payload !== 'object' || payload === null) throw new HttpError(400, '缺少字段 files')
  const files = (payload as Record<string, unknown>).files
  if (!Array.isArray(files) || files.length === 0) throw new HttpError(400, 'files 必须是非空数组')
  if (files.length > MAX_IMPORT_FILES) {
    throw new HttpError(413, `导入文件数超过 ${MAX_IMPORT_FILES} 个上限`)
  }
  let totalBytes = 0
  const result: ImportFilePayload[] = []
  for (const file of files) {
    if (typeof file !== 'object' || file === null) throw new HttpError(400, 'files 每项必须是对象')
    const path = (file as Record<string, unknown>).path
    const content = (file as Record<string, unknown>).content
    if (typeof path !== 'string' || typeof content !== 'string') {
      throw new HttpError(400, 'files 每项需要字符串 path 与 content')
    }
    if (!isSafeRelativePath(path)) throw new HttpError(400, `非法文件路径 ${JSON.stringify(path)}`)
    totalBytes += content.length
    if (totalBytes > MAX_IMPORT_BYTES) {
      throw new HttpError(413, '导入文件夹总大小超过 8 MiB 上限')
    }
    result.push({ path, content })
  }
  return result
}

/** 一个 bundle 在 state 里的投影。 */
interface BundleState {
  name: string
  origin: 'inbox' | 'user'
  version: string | null
  self: boolean
  toggleable: boolean
  disabledCount: number
  runtimeRows: RuntimeRow[]
}

interface StatePayload {
  profile: string
  bundles: BundleState[]
  layerless: string[]
  homeDisableIds: string[]
}

/** 计算一个 profile 的配置真相 (bundle 粒度 + 运行行归属)。 */
async function computeState(home: string, profile: string, runtimeRows: RuntimeRow[]): Promise<StatePayload> {
  const manifest = await readProfileManifest(home, profile)
  const overview = classifyManifest(manifest)
  const rows = await readPatchRows(home, profile)
  const homeRows = await readPatchFile(homePatchPath(home))
  const homeDisableIds = homeRows
    .filter(row => typeof row.id === 'string' && row.disabled === true)
    .map(row => row.id as string)

  const bundles: BundleState[] = []
  for (const entry of overview.bundles) {
    let ids: string[] = []
    let toggleable = false
    try {
      const collected = await collectBundleIds(home, profile, entry.name)
      ids = collected.ids
      toggleable = collected.idless === 0
    } catch {
      // 读不到 patch (罕见): 视为不可开关, 运行行也无可归属。
    }
    const idSet = new Set(ids)
    const disabledCount = rows.filter(row => typeof row.id === 'string' && idSet.has(row.id) && row.disabled === true).length
    bundles.push({
      name: entry.name,
      origin: entry.origin,
      version: await readInstalledVersion(home, profile, entry.name),
      self: entry.name === SELF_NAME,
      toggleable,
      disabledCount,
      runtimeRows: runtimeRows.filter(row => idSet.has(row.id)),
    })
  }
  return { profile, bundles, layerless: overview.layerless, homeDisableIds }
}

/** 把领域错误映射成 HTTP 状态码; 已知用户错误都是 400 (UI 展示 message)。 */
function toHttpStatus(error: unknown): number {
  if (error instanceof HttpError) return error.status
  const message = error instanceof Error ? error.message : String(error)
  if (message.includes('未安装') || message.includes('不是该 profile 的依赖') || message.includes('不存在或未初始化')
    || message.includes('内置插件') || message.includes('自身') || message.includes('无 id') || message.includes('非法')
    || message.includes('未声明') || message.includes('没有 package.json')) {
    return 400
  }
  return 500
}

/**
 * 装配回环专用的 API 处理器: 所有路由先过 isLocal 门禁, 写操作参数走
 * 白名单校验。
 */
export function createApiHandler(deps: ApiDeps): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  let restartPending = false

  return async (req, res) => {
    try {
      if (!deps.isLocal(req)) {
        sendJson(res, 403, { error: '该接口仅允许本机回环访问' })
        return
      }
      const rawUrl = new URL(req.url ?? '/', 'http://x')
      const suffix = rawUrl.pathname.replace(/^\/api\/plugin-manager\/?/, '')

      if (req.method === 'GET' && suffix === 'meta') {
        sendJson(res, 200, { launch: deps.launch, canStop: deps.canStop, restartPending, selfName: SELF_NAME })
        return
      }
      if (req.method === 'GET' && suffix === 'profiles') {
        sendJson(res, 200, { profiles: await listProfiles(deps.home) })
        return
      }
      if (req.method === 'GET' && suffix === 'state') {
        const profile = rawUrl.searchParams.get('profile') ?? ''
        if (!PROFILE_NAME_PATTERN.test(profile) || profile === 'node_modules') {
          throw new HttpError(400, `非法 profile 名 ${JSON.stringify(profile)}`)
        }
        sendJson(res, 200, await computeState(deps.home, profile, deps.runtimeRows()))
        return
      }
      if (req.method === 'POST' && suffix === 'install') {
        const payload = await readJsonBody(req)
        const profile = requireProfile(payload)
        const spec = requireSpec(payload)
        const result = await installBundle(deps.home, profile, spec, deps.runner)
        restartPending = true
        deps.onMutation?.()
        sendJson(res, 200, result)
        return
      }
      if (req.method === 'POST' && suffix === 'uninstall') {
        const payload = await readJsonBody(req)
        const profile = requireProfile(payload)
        const packageName = requirePackageName(payload)
        const result = await uninstallBundle(deps.home, profile, packageName, deps.runner)
        restartPending = true
        deps.onMutation?.()
        sendJson(res, 200, result)
        return
      }
      if (req.method === 'POST' && suffix === 'toggle') {
        const payload = await readJsonBody(req)
        const profile = requireProfile(payload)
        const packageName = requirePackageName(payload)
        const enabled = (payload as Record<string, unknown>).enabled
        if (typeof enabled !== 'boolean') throw new HttpError(400, 'enabled 必须是布尔值')
        if (enabled) {
          const removed = await enableBundle(deps.home, profile, packageName)
          sendJson(res, 200, { enabled: true, removed })
        } else {
          await disableBundle(deps.home, profile, packageName)
          sendJson(res, 200, { enabled: false, removed: null })
        }
        return
      }
      if (req.method === 'POST' && suffix === 'import') {
        const payload = await readJsonBody(req)
        const profile = requireProfile(payload)
        const files = requireImportFiles(payload)
        // 拖入路径以根文件夹名开头; 安装目录是那唯一的根文件夹。
        const roots = new Set(files.map(file => file.path.split(/[/\\]/)[0]!))
        if (roots.size !== 1) throw new HttpError(400, '一次只能导入一个插件文件夹')
        const root = [...roots][0]!
        const dir = join(tmpdir(), `dsh-plugin-manager-import-${randomUUID()}`)
        try {
          for (const file of files) {
            const target = join(dir, file.path.slice(root.length + 1))
            await mkdir(dirname(target), { recursive: true })
            await writeFile(target, file.content, 'utf8')
          }
          const result = await installBundle(deps.home, profile, { kind: 'file', value: dir }, deps.runner)
          restartPending = true
          deps.onMutation?.()
          sendJson(res, 200, result)
        } finally {
          // file: 安装是拷贝语义, 落盘源目录用完即清, 不残留。
          await rm(dir, { recursive: true, force: true }).catch(() => {})
        }
        return
      }
      if (req.method === 'POST' && suffix === 'stop') {
        if (deps.stop === undefined) throw new HttpError(501, '当前启动方式不支持从界面停止 dsh')
        deps.stop()
        sendJson(res, 200, { ok: true })
        return
      }
      sendJson(res, 404, { error: `未知路径 ${suffix}` })
    } catch (error) {
      const status = toHttpStatus(error)
      sendJson(res, status, { error: error instanceof Error ? error.message : String(error) })
    }
  }
}
