// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { ImportFolderError, readDroppedDirectory } from '../src/client/import-folder'

/** 伪造 FileSystemFileEntry: file(cb) 返回给定 File。 */
function fakeFileEntry(name: string, content: string): FileSystemFileEntry {
  return {
    isFile: true,
    isDirectory: false,
    name,
    fullPath: `/${name}`,
    filesystem: null as never,
    file: (success: (file: File) => void) => { success(new File([content], name)) },
  } as unknown as FileSystemFileEntry
}

/** 伪造 FileSystemDirectoryEntry: readEntries 一次性返回全部子项。 */
function fakeDirEntry(name: string, children: FileSystemEntry[]): FileSystemDirectoryEntry {
  return {
    isFile: false,
    isDirectory: true,
    name,
    fullPath: `/${name}`,
    filesystem: null as never,
    createReader: () => ({
      readEntries: (success: (entries: FileSystemEntry[]) => void) => {
        const batch = children.splice(0, children.length)
        success(batch)
      },
    }),
  } as unknown as FileSystemDirectoryEntry
}

/** 把一个 entry 包装成 DataTransferItemList 形状。 */
function itemsOf(entries: FileSystemEntry[]): DataTransferItemList {
  return entries.map(entry => ({ webkitGetAsEntry: () => entry })) as unknown as DataTransferItemList
}

describe('拖入文件夹读取器 (seam 3 客户端)', () => {
  it('递归读取嵌套目录, 路径以根文件夹名开头, 内容为文本', async () => {
    const tree = fakeDirEntry('my-plugin', [
      fakeFileEntry('package.json', '{"name":"my-plugin"}'),
      fakeDirEntry('lib', [
        fakeFileEntry('index.js', 'export default 1'),
      ]),
    ])
    const files = await readDroppedDirectory(itemsOf([tree]))
    expect(files).toEqual([
      { path: 'my-plugin/package.json', content: '{"name":"my-plugin"}' },
      { path: 'my-plugin/lib/index.js', content: 'export default 1' },
    ])
  })

  it('忽略非目录非文件的条目', async () => {
    const items = itemsOf([
      { isFile: false, isDirectory: false, name: 'weird' } as unknown as FileSystemEntry,
    ])
    expect(await readDroppedDirectory(items)).toEqual([])
  })

  it('超过 500 个文件时抛出 ImportFolderError', async () => {
    const children = Array.from({ length: 501 }, (_, i) => fakeFileEntry(`f${i}.txt`, 'x'))
    const tree = fakeDirEntry('big', children)
    await expect(readDroppedDirectory(itemsOf([tree]))).rejects.toThrow(ImportFolderError)
  })

  it('总字节数超过 8 MiB 时抛出 ImportFolderError', async () => {
    const big = 'x'.repeat(4 * 1024 * 1024)
    const tree = fakeDirEntry('big', [
      fakeFileEntry('a.txt', big),
      fakeFileEntry('b.txt', big),
      fakeFileEntry('c.txt', big),
    ])
    await expect(readDroppedDirectory(itemsOf([tree]))).rejects.toThrow(ImportFolderError)
  })
})
