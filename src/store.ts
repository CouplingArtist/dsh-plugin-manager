/**
 * 可安装插件存储 (seam 1): 对 profile 目录、manifest 与用户补丁层的全部
 * 读写语义。每个函数显式接收 home 根路径, 绝不隐式解析 DSH_HOME —— 测试用
 * 临时目录充当 home, 生产入口 (index.ts) 才负责解析真实 home。
 */
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import * as yaml from 'js-yaml'

const { dump, load } = yaml

/** profile 目录名, 与 harness 的 PROFILES_DIR 一致。 */
export const PROFILES_DIR = 'profiles'

/** 用户补丁层文件名, 与 harness 的 PROFILE_PATCH_FILENAME 一致。 */
export const PROFILE_PATCH_FILENAME = 'cordis.patch.yml'

/** <home>/profiles */
export function profilesDir(home: string): string {
  return join(home, PROFILES_DIR)
}

/** <home>/profiles/<name> */
export function profileDir(home: string, name: string): string {
  return join(home, PROFILES_DIR, name)
}

/** 该 profile 的 package.json 路径。 */
export function profileManifestPath(home: string, name: string): string {
  return join(profileDir(home, name), 'package.json')
}

/** 该 profile 的用户补丁层路径。 */
export function profilePatchPath(home: string, name: string): string {
  return join(profileDir(home, name), PROFILE_PATCH_FILENAME)
}

/** profile 清单的字段形状 (bundle 管理关心的子集)。 */
export interface ProfileManifest {
  name?: string
  dependencies?: Record<string, string>
  dsh?: {
    profile?: {
      bundles?: string[]
    }
  }
}

/**
 * 枚举 <home>/profiles 下的 profile 名: 只含目录、跳过 node_modules 模块回退
 * 目录、按名称排序; 目录不存在时为确认的空列表。
 */
export async function listProfiles(home: string): Promise<string[]> {
  const dir = profilesDir(home)
  let entries: string[]
  try {
    entries = await readdir(dir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const names: string[] = []
  for (const entry of entries) {
    if (entry === 'node_modules') continue
    try {
      if ((await stat(join(dir, entry))).isDirectory()) names.push(entry)
    } catch {
      // 遍历期间被删掉的条目: 当作不存在。
    }
  }
  names.sort()
  return names
}

/**
 * 读取一个 profile 的 package.json; 文件不存在时为确认的 null。
 * @throws 文件存在但 JSON 非法时抛出。
 */
export async function readProfileManifest(home: string, name: string): Promise<ProfileManifest | null> {
  const path = profileManifestPath(home, name)
  let raw: string
  try {
    raw = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  return JSON.parse(raw) as ProfileManifest
}

/** bundle 来源: 内置插件 (安装自带) 或用户安装插件 (依赖管理)。 */
export type BundleOrigin = 'inbox' | 'user'

/** 一个 bundle 的分类视图。 */
export interface BundleEntry {
  name: string
  origin: BundleOrigin
  /** 已装包声明的版本号; 未安装或不可解析时为 null。 */
  version: string | null
}

/** 一个 profile 清单的分类结果。 */
export interface ProfileOverview {
  /** bundles 列表顺序不变, 每条带来源与版本。 */
  bundles: BundleEntry[]
  /** 在 dependencies 但未进入 bundles 的依赖名 (已装但未成为插件层)。 */
  layerless: string[]
}

/**
 * 按来源对 manifest 分类: 在 `dsh.profile.bundles` 且不在 dependencies 的为
 * 内置插件; 同时出现在两者的为用户安装插件; 只在 dependencies 的进入
 * layerless 列表。缺段视为空。
 */
export function classifyManifest(manifest: ProfileManifest | null): ProfileOverview {
  if (manifest === null) return { bundles: [], layerless: [] }
  const dependencies = manifest.dependencies ?? {}
  const bundles = manifest.dsh?.profile?.bundles ?? []
  const bundleSet = new Set(bundles)
  const layerless = Object.keys(dependencies).filter(dep => !bundleSet.has(dep)).sort()
  const entries = bundles.map((name): BundleEntry => ({
    name,
    origin: Object.prototype.hasOwnProperty.call(dependencies, name) ? 'user' : 'inbox',
    version: null,
  }))
  return { bundles: entries, layerless }
}

/**
 * 读取已装包的版本号: profile node_modules 优先, 再查安装自带回退目录;
 * 都不可读时为 null。
 */
export async function readInstalledVersion(home: string, name: string, packageName: string): Promise<string | null> {
  const anchors = [
    join(profileDir(home, name), 'node_modules'),
    join(profilesDir(home), 'node_modules'),
  ]
  for (const anchor of anchors) {
    let raw: string
    try {
      raw = await readFile(join(anchor, packageName, 'package.json'), 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    const manifest = JSON.parse(raw) as { version?: string }
    if (typeof manifest.version === 'string') return manifest.version
    return null
  }
  return null
}

/** 写盘校验失败: 内容未通过校验器, 目标文件保持原样。 */
export class WriteValidationError extends Error {
  constructor(path: string, cause: unknown) {
    super(`write validation failed for ${path}: ${cause instanceof Error ? cause.message : String(cause)}`)
    this.name = 'WriteValidationError'
  }
}

/**
 * 原子写文本文件: 写 `<path>.tmp` → 校验内容 → 上一代先存入 `<path>.bak`
 * (存在时) → rename 替换。校验失败或 rename 失败时清理 .tmp 并抛出, 目标
 * 文件要么是旧内容要么是已校验的新内容, 绝不留下写坏的文件。
 */
export async function writeTextAtomic(path: string, content: string, validate: (text: string) => void): Promise<void> {
  const tmpPath = `${path}.tmp`
  const bakPath = `${path}.bak`
  await mkdir(dirname(path), { recursive: true })
  try {
    validate(content)
  } catch (error) {
    throw new WriteValidationError(path, error)
  }
  await writeFile(tmpPath, content, 'utf8')
  try {
    try {
      await copyFile(path, bakPath)
    } catch (error) {
      // 目标不存在则无上一代可备份; 其它错误照抛。
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    await rename(tmpPath, path)
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {})
    throw error
  }
}

/** manifest 形状校验: 顶层对象、dependencies 为字符串映射、bundles 为字符串数组。 */
function validateManifest(content: string): void {
  const manifest = JSON.parse(content) as ProfileManifest
  if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest)) {
    throw new TypeError('manifest must be a JSON object')
  }
  const dependencies = manifest.dependencies
  if (dependencies !== undefined && (typeof dependencies !== 'object' || dependencies === null
    || Object.values(dependencies).some(value => typeof value !== 'string'))) {
    throw new TypeError('dependencies must be a string map')
  }
  const bundles = manifest.dsh?.profile?.bundles
  if (bundles !== undefined && (!Array.isArray(bundles) || bundles.some(value => typeof value !== 'string'))) {
    throw new TypeError('dsh.profile.bundles must be a string array')
  }
}

/** 原子写一个 profile 的 package.json (2 空格缩进 + 换行)。 */
export async function writeManifestAtomic(home: string, name: string, manifest: ProfileManifest): Promise<void> {
  const content = JSON.stringify(manifest, undefined, 2) + '\n'
  await writeTextAtomic(profileManifestPath(home, name), content, validateManifest)
}

/** 序列化的 Loader !!js 表达式节点 (镜像 harness include 插件的方言)。 */
interface JsExpr {
  __jsExpr: string
}

/** Return true when a value is a serialized loader JavaScript expression. */
function isJsExpr(value: unknown): value is JsExpr {
  return value instanceof Object && '__jsExpr' in value
}

/** harness include 插件的 YAML 方言: `!!js` 标量往返为表达式节点。 */
const JsExprType = new yaml.Type('tag:yaml.org,2002:js', {
  kind: 'scalar',
  resolve: (data: unknown) => typeof data === 'string',
  construct: (data: string): JsExpr => ({ __jsExpr: data }),
  predicate: isJsExpr,
  represent: (data: object): string => (data as JsExpr).__jsExpr,
})

/** 补丁层解析/序列化共用的 schema (JSON_SCHEMA + !!js), 生命周期模块同用。 */
export const patchSchema = yaml.JSON_SCHEMA.extend(JsExprType)

/** 用户补丁层的一行: 形状由 harness 方言决定, 本插件只按 id 与 disabled 处理。 */
export type PatchRow = Record<string, unknown>

/**
 * 读取任意路径的补丁文件; 文件不存在时为确认的空列表。
 * @throws 文件存在但解析失败时抛出。
 */
export async function readPatchFile(path: string): Promise<PatchRow[]> {
  let raw: string
  try {
    raw = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const parsed = load(raw, { schema: patchSchema })
  if (!Array.isArray(parsed)) throw new TypeError(`${path} must be a top-level array`)
  return parsed as PatchRow[]
}

/**
 * 读取一个 profile 的用户补丁层; 文件不存在时为确认的空列表。
 * @throws 文件存在但解析失败时抛出。
 */
export async function readPatchRows(home: string, name: string): Promise<PatchRow[]> {
  return readPatchFile(profilePatchPath(home, name))
}

/** 机器级补丁层路径: <home>/cordis.patch.yml (对所有 profile 生效)。 */
export function homePatchPath(home: string): string {
  return join(home, PROFILE_PATCH_FILENAME)
}

/** 补丁层形状校验: 顶层数组, 每行须为带字符串 id 或带 insert 键的对象。 */
function validatePatch(content: string): void {
  const parsed = load(content, { schema: patchSchema })
  if (!Array.isArray(parsed)) throw new TypeError('patch file must be a top-level array')
  for (const row of parsed) {
    if (typeof row !== 'object' || row === null || Array.isArray(row)) {
      throw new TypeError('every patch row must be an object')
    }
    const { id, insert } = row as { id?: unknown; insert?: unknown }
    if (typeof id !== 'string' && insert === undefined) {
      throw new TypeError('every patch row needs a string id or an insert key')
    }
  }
}

/** 原子写一个 profile 的用户补丁层 (YAML, harness 方言)。 */
export async function writePatchAtomic(home: string, name: string, rows: PatchRow[]): Promise<void> {
  const content = dump(rows, { schema: patchSchema, noRefs: true })
  await writeTextAtomic(profilePatchPath(home, name), content, validatePatch)
}

/** 本插件的包名 —— 自我禁用的守卫基准。 */
export const SELF_NAME = 'dsh-plugin-manager'

/** 管理器拒绝禁用自身时抛出。 */
export class SelfDisableError extends Error {
  constructor() {
    super(`${SELF_NAME} 自身不可禁用: 禁用即时生效会让管理界面立刻消失; 如需禁用请手动编辑 cordis.patch.yml`)
    this.name = 'SelfDisableError'
  }
}

/** bundle 补丁含无 id 插入行, 无法安全地行级开关时抛出。 */
export class BundleNotToggleableError extends Error {
  constructor(bundleName: string, idless: number) {
    super(`bundle ${bundleName} 含 ${idless} 个无 id 插入行, 无法安全地行级禁用; 请卸载或手动编辑 cordis.patch.yml`)
    this.name = 'BundleNotToggleableError'
  }
}

/**
 * 收集补丁列表插入行的行 id: 只统计 `insert` 引入的行, 非 insert 行 (id 定向
 * 覆盖/禁用) 不计入 —— 它们的目标行是别的 bundle 插入的。
 */
export function collectInsertIds(patches: unknown[]): { ids: string[]; idless: number } {
  const ids: string[] = []
  let idless = 0
  for (const patch of patches) {
    if (typeof patch !== 'object' || patch === null) continue
    const insert = (patch as { insert?: unknown }).insert
    if (!Array.isArray(insert)) continue
    for (const row of insert) {
      if (typeof row !== 'object' || row === null) continue
      const id = (row as { id?: unknown }).id
      if (typeof id === 'string') ids.push(id)
      else idless += 1
    }
  }
  return { ids, idless }
}

/** bundle 声明的 patch 文件路径 (相对包根)。 */
async function resolveBundlePatchPath(home: string, name: string, bundleName: string): Promise<string> {
  // 两个解析锚点: profile 自己的 node_modules (用户安装插件), 再是安装自带
  // 的扁平回退目录 $DSH_HOME/profiles/node_modules (内置插件经 junction 可达)。
  const anchors = [
    join(profileDir(home, name), 'node_modules'),
    join(profilesDir(home), 'node_modules'),
  ]
  for (const anchor of anchors) {
    const pkgManifestPath = join(anchor, bundleName, 'package.json')
    let raw: string
    try {
      raw = await readFile(pkgManifestPath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    const manifest = JSON.parse(raw) as { dsh?: { bundle?: { patch?: string } } }
    const patch = manifest.dsh?.bundle?.patch
    if (typeof patch !== 'string') {
      throw new Error(`bundle ${bundleName} 未声明 dsh.bundle.patch`)
    }
    return join(anchor, bundleName, patch)
  }
  throw new Error(`bundle ${bundleName} 未安装在 profile ${name} 中`)
}

/** 解析 bundle 补丁并收集其插入行 id。 */
export async function collectBundleIds(home: string, name: string, bundleName: string): Promise<{ ids: string[]; idless: number }> {
  const patchPath = await resolveBundlePatchPath(home, name, bundleName)
  const raw = await readFile(patchPath, 'utf8')
  const parsed = load(raw, { schema: patchSchema })
  if (!Array.isArray(parsed)) throw new TypeError(`${patchPath} must be a top-level array`)
  return collectInsertIds(parsed as unknown[])
}

/** 按 id 在补丁行列表中的下标; 不存在时为 -1。 */
function indexOfRow(rows: PatchRow[], id: string): number {
  return rows.findIndex(row => typeof row.id === 'string' && row.id === id)
}

/** 内置插件只读: 开关只属于用户安装插件。 */
export class InBoxReadOnlyError extends Error {
  constructor(bundleName: string) {
    super(`${bundleName} 是内置插件, 不可开关`)
    this.name = 'InBoxReadOnlyError'
  }
}

/** 从当前清单判定 bundle 来源; 不存在的 bundle 视为可操作 (由后续解析报错)。 */
async function originOf(home: string, name: string, bundleName: string): Promise<BundleOrigin | null> {
  const manifest = await readProfileManifest(home, name)
  const entry = classifyManifest(manifest).bundles.find(candidate => candidate.name === bundleName)
  return entry?.origin ?? null
}

/**
 * 禁用 bundle: 为其每个插入行 id 在用户补丁层写入 `disabled: true`
 * (已有同 id 行时合入 disabled, 不覆盖其它键), 热重载即时生效。
 * @throws SelfDisableError、InBoxReadOnlyError、BundleNotToggleableError 或写盘失败。
 */
export async function disableBundle(home: string, name: string, bundleName: string): Promise<void> {
  if (bundleName === SELF_NAME) throw new SelfDisableError()
  if (await originOf(home, name, bundleName) === 'inbox') throw new InBoxReadOnlyError(bundleName)
  const { ids, idless } = await collectBundleIds(home, name, bundleName)
  if (idless > 0) throw new BundleNotToggleableError(bundleName, idless)
  const rows = await readPatchRows(home, name)
  for (const id of ids) {
    const at = indexOfRow(rows, id)
    if (at === -1) rows.push({ id, disabled: true })
    else rows[at] = { ...rows[at], disabled: true }
  }
  await writePatchAtomic(home, name, rows)
  await attributeDisableRows(home, name, bundleName, ids)
}

/**
 * 启用 bundle: 删除其行 id 对应的禁用行 (含用户手写的该 bundle 行级禁用)。
 * @returns 删除的行数。
 */
export async function enableBundle(home: string, name: string, bundleName: string): Promise<number> {
  if (await originOf(home, name, bundleName) === 'inbox') throw new InBoxReadOnlyError(bundleName)
  const { ids } = await collectBundleIds(home, name, bundleName)
  const rows = await readPatchRows(home, name)
  const before = rows.length
  const kept = rows.filter(row => {
    const id = row.id
    return typeof id !== 'string' || !ids.includes(id) || row.disabled !== true
  })
  if (kept.length === before) return 0
  await writePatchAtomic(home, name, kept)
  await unattributeDisableRows(home, name, bundleName, new Set(ids))
  return before - kept.length
}

/**
 * 更新后的禁用补丁清理结果。
 */
export interface DisableCleanup {
  /** 应删除的行 id: 管理器为旧版 bundle 写过、且新版 patch 已不含该 id 的禁用行。 */
  removeIds: string[]
  /** 应保留但标注"重启后失效"的行 id: 旧含新不含。 */
  staleIds: string[]
}

/**
 * 计算更新后的禁用补丁安全清理集: 旧含新不含 → 保留 (此刻删会热启用旧行) 并
 * 标注 stale; 管理器归属且新旧都无 → 删除 (死行); 新含 → 保留; 未归属的行
 * (可能是别的 bundle 的) → 永不触碰。只针对禁用行。
 */
export function computeDisableCleanup(
  rows: PatchRow[], oldIds: ReadonlySet<string>, newIds: ReadonlySet<string>,
  attributedIds: ReadonlySet<string>,
): DisableCleanup {
  const removeIds: string[] = []
  const staleIds: string[] = []
  for (const row of rows) {
    if (typeof row.id !== 'string' || row.disabled !== true) continue
    const { id } = row
    if (newIds.has(id)) continue
    if (oldIds.has(id)) staleIds.push(id)
    else if (attributedIds.has(id)) removeIds.push(id)
  }
  return { removeIds, staleIds }
}

/** 管理器状态文件名 (profile 目录内): 记录每个 bundle 由管理器写过的禁用行 id。 */
export const MANAGER_STATE_FILENAME = '.dsh-plugin-manager.state.json'

/** 管理器状态: disableRows[bundleName] = 管理器为它写过的禁用行 id 列表。 */
export interface ManagerState {
  disableRows: Record<string, string[]>
}

/** 管理器状态文件路径。 */
export function managerStatePath(home: string, name: string): string {
  return join(profileDir(home, name), MANAGER_STATE_FILENAME)
}

/**
 * 读取管理器状态; 文件缺失或损坏时视为空状态 (损坏只影响清理归属, 不影响
 * 禁用补丁本身)。
 */
export async function readManagerState(home: string, name: string): Promise<ManagerState> {
  let raw: string
  try {
    raw = await readFile(managerStatePath(home, name), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { disableRows: {} }
    throw error
  }
  try {
    const parsed = JSON.parse(raw) as ManagerState
    if (typeof parsed !== 'object' || parsed === null || typeof parsed.disableRows !== 'object' || parsed.disableRows === null) {
      return { disableRows: {} }
    }
    return parsed
  } catch {
    return { disableRows: {} }
  }
}

/** 原子写管理器状态 (JSON, 2 空格缩进 + 换行)。 */
export async function writeManagerStateAtomic(home: string, name: string, state: ManagerState): Promise<void> {
  const content = JSON.stringify(state, undefined, 2) + '\n'
  await writeTextAtomic(managerStatePath(home, name), content, (text) => {
    const parsed = JSON.parse(text) as ManagerState
    if (typeof parsed !== 'object' || parsed === null || typeof parsed.disableRows !== 'object' || parsed.disableRows === null) {
      throw new TypeError('manager state must hold a disableRows object')
    }
  })
}

/** 记录管理器为 bundle 新写的禁用行 id (并入既有记录)。 */
async function attributeDisableRows(home: string, name: string, bundleName: string, ids: string[]): Promise<void> {
  const state = await readManagerState(home, name)
  const before = state.disableRows[bundleName] ?? []
  const merged = [...new Set([...before, ...ids])].sort()
  if (merged.length === before.length && merged.every((id, index) => id === before[index])) return
  await writeManagerStateAtomic(home, name, { ...state, disableRows: { ...state.disableRows, [bundleName]: merged } })
}

/** 从管理器状态中移除 bundle 的禁用行记录。 */
async function unattributeDisableRows(home: string, name: string, bundleName: string, ids: ReadonlySet<string>): Promise<void> {
  const state = await readManagerState(home, name)
  const before = state.disableRows[bundleName]
  if (before === undefined) return
  const kept = before.filter(id => !ids.has(id)).sort()
  if (kept.length === before.length) return
  if (kept.length === 0) {
    const { [bundleName]: _removed, ...rest } = state.disableRows
    await writeManagerStateAtomic(home, name, { disableRows: rest })
    return
  }
  await writeManagerStateAtomic(home, name, { ...state, disableRows: { ...state.disableRows, [bundleName]: kept } })
}
