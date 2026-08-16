/**
 * Zip 导入解压 (seam 1): 把 .zip 包解到目标目录, 带 zip-slip 防护与上限。
 * 纯 Node 侧实现 (宿主), 与浏览器拖拽无关 —— 路径方式与原生选择器都指向
 * 宿主上的一个 .zip 文件。
 */
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { unzipSync } from 'fflate'

/** zip 导入失败 (格式损坏、zip-slip、超限)。 */
export class ZipImportError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ZipImportError'
  }
}

/** 过滤后的有效条目上限 2000 个 (一个正常插件包的源码树远小于此)。 */
export const MAX_ZIP_ENTRIES = 2000

/** 过滤后的解压总字节数上限 128 MiB。 */
export const MAX_ZIP_BYTES = 128 * 1024 * 1024

/** zip 条目路径白名单: 相对路径、无盘符、无 .. 段。 */
function isSafeEntryPath(path: string): boolean {
  if (path === '' || path.startsWith('/') || path.startsWith('\\')) return false
  if (/^[A-Za-z]:/.test(path)) return false
  const segments = path.split(/[/\\]/)
  return segments.every(segment => segment !== '..' && segment !== '.' && segment !== '')
}

/**
 * 开发目录条目在打包时应被排除 (npm 打包对 node_modules 一视同仁地排除):
 * 直接把整个插件文件夹打成 zip 时, node_modules/.pnpm 动辄数千条目, 它们
 * 对安装毫无意义 (pnpm file: 按 files 白名单重打包)。这里在计数与大小校验
 * 之前跳过 node_modules、.git 与 .pnpm-store 段。lib 等编译产物**不在**
 * 此列 —— 它们是安装后实际运行的文件。
 */
function isDevEntry(name: string): boolean {
  return name.split(/[/\\]/).some(segment => segment === 'node_modules' || segment === '.git' || segment === '.pnpm-store')
}

/**
 * 把 zip 条目映射写到目标目录, 带 zip-slip 防护与上限 (纯条目级, 便于
 * 对超限与恶意路径直接喂映射测试, 无需构造巨型 zip)。node_modules、
 * .git 与 .pnpm-store 条目跳过, 不计入上限。
 * @throws ZipImportError 条目超限、总大小超限或 zip-slip 路径。
 */
export async function extractZipEntries(entries: Record<string, Uint8Array>, outDir: string): Promise<void> {
  const names = Object.keys(entries)
    .filter(name => !name.endsWith('/'))
    .filter(name => !isDevEntry(name))
  if (names.length === 0) {
    throw new ZipImportError('zip 中没有可安装的文件 (是否只包含 node_modules 等开发目录?)')
  }
  if (names.length > MAX_ZIP_ENTRIES) {
    throw new ZipImportError(`zip 条目数超过 ${MAX_ZIP_ENTRIES} 个上限 (若含 node_modules 等开发目录, 请重新打包不含它们的 zip)`)
  }
  let totalBytes = 0
  for (const name of names) {
    if (!isSafeEntryPath(name)) throw new ZipImportError(`zip 含不安全路径 ${JSON.stringify(name)}`)
    totalBytes += entries[name]!.length
    if (totalBytes > MAX_ZIP_BYTES) {
      throw new ZipImportError('zip 解压总大小超过 128 MiB 上限 (若含 node_modules 等开发目录, 请重新打包不含它们的 zip)')
    }
  }
  for (const name of names) {
    const target = join(outDir, name)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, entries[name]!)
  }
}

/**
 * 解压 zip 文件到目标目录 (目录由调用方创建与清理)。
 * @throws ZipImportError 格式损坏, 或条目级校验失败。
 */
export async function extractZipToDir(zipPath: string, outDir: string): Promise<void> {
  let raw: Buffer
  try {
    raw = await readFile(zipPath)
  } catch (error) {
    throw new ZipImportError(`无法读取 zip 包: ${error instanceof Error ? error.message : String(error)}`)
  }
  let entries: Record<string, Uint8Array>
  try {
    entries = unzipSync(new Uint8Array(raw))
  } catch (error) {
    throw new ZipImportError(`不是合法的 zip 包: ${error instanceof Error ? error.message : String(error)}`)
  }
  await extractZipEntries(entries, outDir)
}

/**
 * 解压结果目录的安装根: zip 通常把全部内容包在唯一一个顶层文件夹里
 * (右键"压缩到 xxx.zip"), 此时安装根是该子目录; 否则 (散文件) 是目录本身。
 */
export async function resolveSingleRoot(dir: string): Promise<string> {
  const entries = await readdir(dir)
  if (entries.length !== 1) return dir
  const candidate = join(dir, entries[0]!)
  if ((await stat(candidate)).isDirectory()) return candidate
  return dir
}
