import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { strToU8, Zip, ZipPassThrough } from 'fflate'
import { extractZipEntries, extractZipToDir, resolveSingleRoot, ZipImportError } from '../src/zip'

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dsh-plugin-manager-zip-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

/**
 * 把一个 {相对路径: 内容} 映射打成 zip 字节。用流式 Zip API 而非 zipSync:
 * vitest worker 线程栈较小, zipSync 的深层递归会在其中溢出。
 */
function makeZip(entries: Record<string, string>): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = []
    const zip = new Zip((error, data, final) => {
      if (error !== null) { reject(error); return }
      if (data !== undefined) chunks.push(data)
      if (final) {
        const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
        const merged = new Uint8Array(total)
        let offset = 0
        for (const chunk of chunks) {
          merged.set(chunk, offset)
          offset += chunk.length
        }
        resolve(merged)
      }
    })
    for (const [name, content] of Object.entries(entries)) {
      const file = new ZipPassThrough(name)
      zip.add(file)
      file.push(strToU8(content), true)
    }
    zip.end()
  })
}

describe('Zip 导入解压 (seam 1)', () => {
  it('解压 zip 到目标目录并还原相对路径', async () => {
    const zipPath = join(dir, 'pkg.zip')
    await writeFile(zipPath, await makeZip({
      'my-plugin/package.json': '{"name":"my-plugin"}',
      'my-plugin/lib/index.js': 'export default 1',
    }))
    const out = join(dir, 'out')
    await extractZipToDir(zipPath, out)
    expect(await readFile(join(out, 'my-plugin', 'package.json'), 'utf8')).toBe('{"name":"my-plugin"}')
    expect(await readFile(join(out, 'my-plugin', 'lib', 'index.js'), 'utf8')).toBe('export default 1')
  })

  it('拒绝 zip-slip: 条目含 .. 段', async () => {
    await expect(extractZipEntries({ '../evil.txt': strToU8('x') }, join(dir, 'out'))).rejects.toThrow(ZipImportError)
  })

  it('拒绝绝对路径条目', async () => {
    await expect(extractZipEntries({ 'C:/evil.txt': strToU8('x') }, join(dir, 'out'))).rejects.toThrow(ZipImportError)
  })

  it('超过条目数上限抛出', async () => {
    const entries: Record<string, Uint8Array> = {}
    for (let i = 0; i < 2001; i++) entries[`f${i}.txt`] = strToU8('x')
    await expect(extractZipEntries(entries, join(dir, 'out'))).rejects.toThrow(ZipImportError)
  })

  it('跳过 node_modules、.git 与 .pnpm-store 开发目录条目, 保留 lib 产物', async () => {
    const entries: Record<string, Uint8Array> = {
      'my-plugin/package.json': strToU8('{"name":"my-plugin"}'),
      'my-plugin/lib/index.js': strToU8('export default 1'),
      'my-plugin/.git/config': strToU8('x'),
      'my-plugin/.pnpm-store/v3/files/ab/abcdef': strToU8('x'),
    }
    // 1000 个 node_modules 条目 (真实场景: 整个文件夹打包, .pnpm 动辄数千)。
    for (let i = 0; i < 1000; i++) entries[`my-plugin/node_modules/.pnpm/f${i}.js`] = strToU8('x')
    const out = join(dir, 'out')
    await extractZipEntries(entries, out)
    expect(await readFile(join(out, 'my-plugin', 'package.json'), 'utf8')).toBe('{"name":"my-plugin"}')
    expect(await readFile(join(out, 'my-plugin', 'lib', 'index.js'), 'utf8')).toBe('export default 1')
    await expect(readFile(join(out, 'my-plugin', 'node_modules'), 'utf8')).rejects.toThrow()
    await expect(readFile(join(out, 'my-plugin', '.git'), 'utf8')).rejects.toThrow()
    await expect(readFile(join(out, 'my-plugin', '.pnpm-store'), 'utf8')).rejects.toThrow()
  })

  it('仅含开发目录时提示重新打包', async () => {
    await expect(extractZipEntries({ 'x/node_modules/a.js': strToU8('x') }, join(dir, 'out')))
      .rejects.toThrow(/没有可安装的文件/)
  })

  it('超过总字节数上限抛出', async () => {
    const big = strToU8('x'.repeat(128 * 1024 * 1024))
    await expect(extractZipEntries({ 'a.txt': big, 'b.txt': strToU8('x') }, join(dir, 'out'))).rejects.toThrow(ZipImportError)
  })

  it('resolveSingleRoot: 唯一顶层目录视为安装根', async () => {
    const out = join(dir, 'out')
    await mkdir(join(out, 'my-plugin', 'lib'), { recursive: true })
    await writeFile(join(out, 'my-plugin', 'package.json'), '{}')
    expect(await resolveSingleRoot(out)).toBe(join(out, 'my-plugin'))
  })

  it('resolveSingleRoot: 非单一根时返回原目录', async () => {
    const out = join(dir, 'out')
    await mkdir(out, { recursive: true })
    await writeFile(join(out, 'package.json'), '{}')
    await writeFile(join(out, 'readme.md'), 'x')
    expect(await resolveSingleRoot(out)).toBe(out)
  })
})
