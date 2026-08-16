import { describe, expect, it } from 'vitest'
import {
  outputPath, pickNativeZipFile, win32PickZipCommand, type NativeRunner,
} from '../src/native-picker'

/** 记录 argv 并按预设返回 stdout 的假执行器。 */
function fakeRun(responses: string[], errors: Array<Error | null> = []): NativeRunner & { calls: string[][] } {
  const calls: string[][] = []
  let index = 0
  const runner = (async (argv: string[]) => {
    calls.push(argv)
    const error = errors[index]
    const stdout = responses[index] ?? ''
    index += 1
    if (error !== null && error !== undefined) throw error
    return stdout
  }) as NativeRunner & { calls: string[][] }
  runner.calls = calls
  return runner
}

describe('原生 Zip 选择器 (seam 1)', () => {
  it('win32 命令用 PowerShell 表单, -STA, 只筛 zip', () => {
    const argv = win32PickZipCommand()
    expect(argv[0]).toBe('powershell')
    expect(argv).toContain('-STA')
    const script = argv.join(' ')
    expect(script).toContain('OpenFileDialog')
    expect(script).toContain('*.zip')
  })

  it('win32: stdout 末尾换行剥除, 空输出为取消', async () => {
    expect(outputPath('E:\\zips\\my-plugin.zip\r\n')).toBe('E:\\zips\\my-plugin.zip')
    expect(outputPath('\r\n')).toBeNull()
  })

  it('win32 平台选择成功返回路径', async () => {
    const run = fakeRun(['E:\\zips\\my-plugin.zip\r\n'])
    expect(await pickNativeZipFile('win32', run)).toBe('E:\\zips\\my-plugin.zip')
    expect(run.calls[0]?.[0]).toBe('powershell')
  })

  it('darwin 用户取消返回 null, 其它错误上抛', async () => {
    const cancel = fakeRun([''], [new Error('execution error: User canceled. (-128)')])
    expect(await pickNativeZipFile('darwin', cancel)).toBeNull()
    const boom = fakeRun([''], [new Error('something else')])
    await expect(pickNativeZipFile('darwin', boom)).rejects.toThrow('something else')
  })

  it('linux 用 zenity 文件选择', async () => {
    const run = fakeRun(['/home/me/pkg.zip\n'])
    expect(await pickNativeZipFile('linux', run)).toBe('/home/me/pkg.zip')
    expect(run.calls[0]?.[0]).toBe('zenity')
  })

  it('不支持的平台抛出', async () => {
    await expect(pickNativeZipFile('freebsd' as NodeJS.Platform, fakeRun([]))).rejects.toThrow(/unsupported/)
  })
})
