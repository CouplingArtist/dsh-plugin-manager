/**
 * 拖入文件夹读取器: 浏览器拿不到被拖入文件夹的绝对路径, 只能通过
 * FileSystemEntry 树逐个读取文件。这里把树递归展开成 { 相对路径, 文本内容 }
 * 列表, 交由宿主落盘后走 file: 安装。数量与总字节数设上限, 保护宿主。
 */

/** 一个被导入的文件: 相对路径 (以根文件夹名开头) 与文本内容。 */
export interface ImportFile {
  path: string
  content: string
}

/** 导入超出上限 (文件数或总字节数)。 */
export class ImportFolderError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ImportFolderError'
  }
}

/** 单次导入最多 500 个文件。 */
export const MAX_IMPORT_FILES = 500

/** 单次导入总字节数上限 8 MiB。 */
export const MAX_IMPORT_BYTES = 8 * 1024 * 1024

function joinPosix(prefix: string, name: string): string {
  return prefix === '' ? name : `${prefix}/${name}`
}

function readAsText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => { resolve(typeof reader.result === 'string' ? reader.result : '') }
    reader.onerror = () => { reject(reader.error ?? new Error('读取文件失败')) }
    reader.readAsText(file)
  })
}

function readEntries(reader: FileSystemDirectoryReader): Promise<FileSystemEntry[]> {
  return new Promise((resolve, reject) => { reader.readEntries(resolve, reject) })
}

/**
 * 递归展开拖入的目录条目为文件列表。
 * @param items - drop 事件的 DataTransfer.items。
 * @throws ImportFolderError 超出文件数或总字节数上限。
 */
export async function readDroppedDirectory(items: readonly DataTransferItem[] | DataTransferItemList): Promise<ImportFile[]> {
  const entries: FileSystemEntry[] = []
  for (const item of Array.from(items as Iterable<DataTransferItem>)) {
    const entry = item.webkitGetAsEntry?.()
    if (entry !== null && entry !== undefined) entries.push(entry)
  }
  const files: ImportFile[] = []
  let totalBytes = 0

  const walk = async (entry: FileSystemEntry, prefix: string): Promise<void> => {
    if (entry.isFile) {
      if (files.length >= MAX_IMPORT_FILES) {
        throw new ImportFolderError(`导入文件数超过 ${MAX_IMPORT_FILES} 个上限`)
      }
      const file = await new Promise<File>((resolve, reject) => {
        (entry as FileSystemFileEntry).file(resolve, reject)
      })
      const content = await readAsText(file)
      totalBytes += content.length
      if (totalBytes > MAX_IMPORT_BYTES) {
        throw new ImportFolderError('导入文件夹总大小超过 8 MiB 上限')
      }
      files.push({ path: joinPosix(prefix, entry.name), content })
      return
    }
    if (!entry.isDirectory) return
    const reader = (entry as FileSystemDirectoryEntry).createReader()
    let batch: FileSystemEntry[]
    do {
      batch = await readEntries(reader)
      for (const child of batch) await walk(child, joinPosix(prefix, entry.name))
    } while (batch.length > 0)
  }

  for (const entry of entries) await walk(entry, '')
  return files
}
