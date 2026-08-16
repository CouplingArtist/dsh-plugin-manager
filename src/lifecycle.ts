/**
 * 可安装插件生命周期 (seam 2): 安装、更新与卸载。所有会起真实 pnpm 的操作
 * 都通过注入的 runner 执行 —— 生产实现 spawn pnpm, 测试注入假执行器。
 * runner 的契约与 CLI 一致: pnpm 退出码为 0 时它已经写好了真实的依赖清单,
 * 本模块只负责 reconcile bundles 层与禁用补丁。
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { load } from 'js-yaml'
import {
  classifyManifest, computeDisableCleanup, patchSchema, profileDir, readManagerState,
  readPatchRows, readProfileManifest, writeManagerStateAtomic, writeManifestAtomic,
  writePatchAtomic, collectInsertIds,
  type DisableCleanup, type PatchRow, type ProfileManifest,
} from './store'

/** pnpm 执行结果: 退出码与 stderr 全文。 */
export interface PnpmResult {
  code: number
  stderr: string
}

/** pnpm 执行器: 在 cwd (profile 目录) 中运行 args, 返回结果。 */
export type PnpmRunner = (args: string[], cwd: string) => Promise<PnpmResult>

/** 安装来源: registry 包名或本地目录。 */
export type InstallSpec = { kind: 'registry'; value: string } | { kind: 'file'; value: string }

/** 安装/更新的结果种类。 */
export type InstallResultKind = 'installed' | 'updated' | 'layerless'

/** 安装/更新结果。 */
export interface InstallResult {
  kind: InstallResultKind
  packageName: string
  /** 更新前的依赖 spec; 全新安装为 null。 */
  previousSpec: string | null
  /** 更新后的依赖 spec (来自 pnpm 写回的清单)。 */
  newSpec: string
  /** 仅更新时返回的禁用补丁清理集; 其余为 null。 */
  cleanup: DisableCleanup | null
}

/** 卸载结果。 */
export interface UninstallResult {
  removed: boolean
}

/** pnpm 退出码非 0: 清单未被本模块改动。 */
export class PnpmFailedError extends Error {
  constructor(readonly code: number, readonly stderr: string) {
    super(`pnpm 失败 (退出码 ${code}): ${stderr.trim().split('\n').slice(-5).join('\n')}`)
    this.name = 'PnpmFailedError'
  }
}

/** 目标 profile 尚未初始化 (无 package.json)。 */
export class ProfileNotInitializedError extends Error {
  constructor(name: string) {
    super(`profile ${name} 不存在或未初始化`)
    this.name = 'ProfileNotInitializedError'
  }
}

/** 与内置插件同名: 安装锚点决定它永远轮不到 profile 里的拷贝。 */
export class InBoxConflictError extends Error {
  constructor(packageName: string) {
    super(`${packageName} 是内置插件: 内置插件随 dsh 安装自带, 无需也无法再安装; 如需覆盖请直接更新 dsh 本体`)
    this.name = 'InBoxConflictError'
  }
}

/** 本地目录未声明 dsh.bundle: 装进去也不会成为插件层。 */
export class NotABundleError extends Error {
  constructor(packageName: string) {
    super(`${packageName} 未声明 dsh.bundle, 不会成为插件层; 已拒绝安装`)
    this.name = 'NotABundleError'
  }
}

/** 包名不符合 npm 包名形状。 */
export class InvalidPackageNameError extends Error {
  constructor(spec: string) {
    super(`非法包名 ${JSON.stringify(spec)}`)
    this.name = 'InvalidPackageNameError'
  }
}

/** 卸载目标不是该 profile 的依赖。 */
export class NotInstalledError extends Error {
  constructor(packageName: string) {
    super(`${packageName} 不是该 profile 的依赖`)
    this.name = 'NotInstalledError'
  }
}

// npm 包名形状: 可选 scope, 小写起头, 允许 -_.~ 与数字。
const PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9][a-z0-9-_.~]*\/)?[a-z0-9][a-z0-9-_.~]*$/

/** 校验裸包名 (不含版本段) 是否符合 npm 形状; API 参数白名单复用。 */
export function isValidPackageName(name: string): boolean {
  return PACKAGE_NAME_PATTERN.test(name)
}

/** 从 registry spec (可带 @version) 中解析包名部分。 */
function parseRegistryName(spec: string): string {
  const value = spec.trim()
  if (value === '') throw new InvalidPackageNameError(spec)
  // 拆掉 scope 之后的版本段: `pkg@^1` → `pkg`, `@s/p@1.2` → `@s/p`。
  const name = value.replace(/@[^@/]+$/, '')
  if (!PACKAGE_NAME_PATTERN.test(name)) throw new InvalidPackageNameError(spec)
  return name
}

/** 是否为绝对路径 (Windows 盘符、POSIX 根或 UNC)。 */
export function isAbsolutePath(path: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(path) || path.startsWith('/') || path.startsWith('\\\\')
}

/**
 * 自动识别安装值: 绝对路径 → file (Zip 与否由调用方按扩展名分流);
 * 其余按 npm 包名形状校验 → registry; 都不满足则抛出。
 * @throws InvalidPackageNameError
 */
export function detectInstallSpec(value: string): InstallSpec {
  const trimmed = value.trim()
  if (isAbsolutePath(trimmed)) return { kind: 'file', value: trimmed }
  parseRegistryName(trimmed) // 校验并丢弃解析结果
  return { kind: 'registry', value: trimmed }
}

/** 从任意目录读取 bundle 声明: 是否声明 patch、插入行 id 与无 id 行数。 */
async function readBundlePatchIdsFrom(dir: string): Promise<{ hasBundle: boolean; ids: string[]; idless: number }> {
  const manifestPath = join(dir, 'package.json')
  let manifest: { dsh?: { bundle?: { patch?: string } } }
  try {
    manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as typeof manifest
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`目录 ${dir} 中没有 package.json`)
    }
    throw error
  }
  const patch = manifest.dsh?.bundle?.patch
  if (typeof patch !== 'string') return { hasBundle: false, ids: [], idless: 0 }
  const raw = await readFile(join(dir, patch), 'utf8')
  const parsed = load(raw, { schema: patchSchema })
  if (!Array.isArray(parsed)) throw new Error(`${join(dir, patch)} 必须是顶层数组`)
  const collected = collectInsertIds(parsed as unknown[])
  return { hasBundle: true, ...collected }
}

/** 本地目录安装的 pnpm 参数: 一律 file: 绝对路径 (拷贝语义, 根治 junction 陷阱)。 */
function specArgument(spec: InstallSpec): string {
  if (spec.kind === 'file') return `file:${spec.value}`
  return spec.value.trim()
}

/** 读取依赖清单并做空值防护。 */
async function requireManifest(home: string, name: string): Promise<ProfileManifest> {
  const manifest = await readProfileManifest(home, name)
  if (manifest === null) throw new ProfileNotInitializedError(name)
  return manifest
}

/** 已装包的 bundle 探测: 声明 patch 时返回行 id 集合, 否则返回 null。 */
async function installedBundleProbe(home: string, name: string, packageName: string): Promise<{ ids: Set<string> } | null> {
  return readBundlePatchIdsFrom(join(profileDir(home, name), 'node_modules', packageName))
    .then(probe => (probe.hasBundle ? { ids: new Set(probe.ids) } : null))
    .catch(() => null)
}

/**
 * 安装或更新一个可安装插件。
 * @param home - harness home (测试注入)。
 * @param name - 目标 profile 名。
 * @param spec - registry 包名或本地目录。
 * @param runner - pnpm 执行器。
 */
export async function installBundle(
  home: string, name: string, spec: InstallSpec, runner: PnpmRunner,
): Promise<InstallResult> {
  const manifest = await requireManifest(home, name)
  const overview = classifyManifest(manifest)
  const inboxNames = new Set(overview.bundles.filter(entry => entry.origin === 'inbox').map(entry => entry.name))

  let packageName: string
  if (spec.kind === 'registry') {
    packageName = parseRegistryName(spec.value)
  } else {
    const dirManifestPath = join(spec.value, 'package.json')
    let dirManifest: { name?: string }
    try {
      dirManifest = JSON.parse(await readFile(dirManifestPath, 'utf8')) as typeof dirManifest
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error(`目录 ${spec.value} 中没有 package.json`)
      }
      throw error
    }
    if (typeof dirManifest.name !== 'string' || !PACKAGE_NAME_PATTERN.test(dirManifest.name)) {
      throw new InvalidPackageNameError(spec.value)
    }
    const probe = await readBundlePatchIdsFrom(spec.value)
    if (!probe.hasBundle) throw new NotABundleError(dirManifest.name)
    packageName = dirManifest.name
  }

  if (inboxNames.has(packageName)) throw new InBoxConflictError(packageName)

  const previousSpec = manifest.dependencies?.[packageName] ?? null
  const updating = previousSpec !== null
  const oldIds = updating
    ? (await installedBundleProbe(home, name, packageName))?.ids ?? new Set<string>()
    : new Set<string>()

  const result = await runner(['add', specArgument(spec)], profileDir(home, name))
  if (result.code !== 0) throw new PnpmFailedError(result.code, result.stderr)

  const after = await requireManifest(home, name)
  const newSpec = after.dependencies?.[packageName] ?? specArgument(spec)
  const probe = await installedBundleProbe(home, name, packageName)
  const exportsBundle = probe !== null
  const newIds = probe?.ids ?? new Set<string>()

  let bundles = after.dsh?.profile?.bundles ?? []
  let bundlesChanged = false
  if (exportsBundle && !bundles.includes(packageName)) {
    bundles = [...bundles, packageName]
    bundlesChanged = true
  } else if (!exportsBundle && bundles.includes(packageName)) {
    // 更新后丢掉了 dsh.bundle 声明 (或从未声明): 与 CLI reconcile 一致, 移出层列表。
    bundles = bundles.filter(entry => entry !== packageName)
    bundlesChanged = true
  }
  if (bundlesChanged) {
    const next: ProfileManifest = {
      ...after,
      dsh: { ...after.dsh, profile: { ...after.dsh?.profile, bundles } },
    }
    await writeManifestAtomic(home, name, next)
  }

  let cleanup: DisableCleanup | null = null
  if (updating) {
    const rows = await readPatchRows(home, name)
    const state = await readManagerState(home, name)
    const attributed = new Set(state.disableRows[packageName] ?? [])
    cleanup = computeDisableCleanup(rows, oldIds, newIds, attributed)
    if (cleanup.removeIds.length > 0) {
      const keep = rows.filter(row => {
        const id = row.id
        return typeof id !== 'string' || !cleanup!.removeIds.includes(id)
      })
      await writePatchAtomic(home, name, keep)
    }
    // 归属记录随新版行集收敛: 只保留仍在新 patch 中的 id。
    const nextAttributed = [...attributed].filter(id => newIds.has(id)).sort()
    if (nextAttributed.length !== attributed.size) {
      const next = { ...state, disableRows: { ...state.disableRows, [packageName]: nextAttributed } }
      if (nextAttributed.length === 0) delete next.disableRows[packageName]
      await writeManagerStateAtomic(home, name, next)
    }
  }

  const kind: InstallResultKind = updating ? 'updated' : (exportsBundle ? 'installed' : 'layerless')
  return { kind, packageName, previousSpec, newSpec, cleanup }
}

/**
 * 卸载一个用户安装插件: pnpm remove → 清出 bundles → 删除该 bundle 的禁用
 * 补丁行。下次启动生效。
 */
export async function uninstallBundle(
  home: string, name: string, bundleName: string, runner: PnpmRunner,
): Promise<UninstallResult> {
  const manifest = await requireManifest(home, name)
  const previousSpec = manifest.dependencies?.[bundleName]
  if (typeof previousSpec !== 'string') {
    throw new NotInstalledError(bundleName)
  }
  const oldIds = (await installedBundleProbe(home, name, bundleName))?.ids ?? new Set<string>()

  const result = await runner(['remove', bundleName], profileDir(home, name))
  if (result.code !== 0) throw new PnpmFailedError(result.code, result.stderr)

  const after = await requireManifest(home, name)
  const bundles = (after.dsh?.profile?.bundles ?? []).filter(entry => entry !== bundleName)
  try {
    await writeManifestAtomic(home, name, {
      ...after,
      dsh: { ...after.dsh, profile: { ...after.dsh?.profile, bundles } },
    })
  } catch (error) {
    // 依赖已被 pnpm 移除而 bundles 还没写出去 → 下次启动会解析失败 (fail-loud)。
    // 尽力回滚依赖, 再把原错误抛给调用方。
    await runner(['add', previousSpec], profileDir(home, name)).catch(() => {})
    throw error
  }

  const rows = await readPatchRows(home, name)
  const kept: PatchRow[] = rows.filter(row => {
    const id = row.id
    return typeof id !== 'string' || !oldIds.has(id) || row.disabled !== true
  })
  if (kept.length !== rows.length) {
    await writePatchAtomic(home, name, kept)
  }
  // 管理器状态里该 bundle 的归属记录一并清除。
  const state = await readManagerState(home, name)
  if (state.disableRows[bundleName] !== undefined) {
    const { [bundleName]: _removed, ...rest } = state.disableRows
    await writeManagerStateAtomic(home, name, { disableRows: rest })
  }
  return { removed: true }
}
