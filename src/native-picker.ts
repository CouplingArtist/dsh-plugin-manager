/**
 * 插件自建的原生 Zip 文件选择器 (宿主侧): harness 的 host.pickDirectory 只能
 * 选文件夹, 无法选文件; 这里按平台弹系统原生文件对话框, 只筛 .zip。
 * Windows 用 PowerShell WinForms OpenFileDialog (瞬时进程, 仅弹窗), macOS 用
 * osascript choose file, Linux 用 zenity --file-selection。runner 可注入,
 * 便于测试验证命令行构造与输出解析。
 */
import { spawn } from 'node:child_process'

/** 可注入的命令执行器: 运行 argv 并返回 stdout。 */
export interface NativeRunner {
  (argv: string[], signal?: AbortSignal): Promise<string>
}

/** 真实执行器: 无 shell 包裹, 收集 stdout, 出错抛 stderr。 */
export function runNativeCommand(argv: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    let stdout = ''
    let stderr = ''
    const child = spawn(argv[0]!, argv.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] })
    child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') })
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
    child.on('error', (error) => { reject(error) })
    child.on('close', (code) => {
      if (code === 0) resolve(stdout)
      else reject(new Error(`${argv[0]} exited ${code ?? 'unknown'}: ${stderr.trim()}`))
    })
  })
}

/** Windows: PowerShell WinForms OpenFileDialog, 只筛 .zip; -STA 是表单必需。 */
export function win32PickZipCommand(): string[] {
  const script = [
    'Add-Type -AssemblyName System.Windows.Forms',
    '$d = New-Object System.Windows.Forms.OpenFileDialog',
    "$d.Filter = 'Zip 包 (*.zip)|*.zip'",
    "$d.Title = '选择 Zip 包'",
    'if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.FileName }',
  ].join('; ')
  return ['powershell', '-NoProfile', '-NonInteractive', '-STA', '-Command', script]
}

/** 从命令 stdout 解析选中路径: 末尾换行剥除, 空串 = 取消。 */
export function outputPath(stdout: string): string | null {
  const path = stdout.replace(/[\r\n]+$/, '').trim()
  return path === '' ? null : path
}

/**
 * 弹原生 Zip 选择器。
 * @param platform - 平台 (测试注入)。
 * @param run - 命令执行器 (测试注入)。
 * @returns 选中的 .zip 绝对路径, 取消时为 null。
 */
export async function pickNativeZipFile(platform: NodeJS.Platform, run: NativeRunner): Promise<string | null> {
  if (platform === 'win32') {
    return outputPath(await run(win32PickZipCommand()))
  }
  if (platform === 'darwin') {
    try {
      const stdout = await run([
        'osascript',
        '-e', 'set selectedFile to choose file of type {"zip"} with prompt "选择 Zip 包"',
        '-e', 'POSIX path of selectedFile',
      ])
      return outputPath(stdout)
    } catch (error) {
      // 用户取消: osascript 退出 1 且提示 User canceled。
      const message = error instanceof Error ? error.message : String(error)
      if (message.includes('User canceled')) return null
      throw error
    }
  }
  if (platform === 'linux') {
    const stdout = await run([
      'zenity', '--file-selection', '--file-filter=Zip 包 | *.zip', '--title=选择 Zip 包',
    ])
    return outputPath(stdout)
  }
  throw new Error(`native zip picker is unsupported on ${platform}`)
}
