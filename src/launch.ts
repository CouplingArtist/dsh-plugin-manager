/**
 * 启动方式识别 (seam 1): 纯函数, argv 与 cwd 作为参数注入 —— 测试绝不读
 * 真实 process.argv。识别结果决定重启提示条显示哪组命令。
 */

/** 启动方式: 源码模式、安装模式或无法识别。 */
export type LaunchMode = 'source' | 'installed' | 'unknown'

/** 识别结果。 */
export interface LaunchInfo {
  mode: LaunchMode
  /**
   * 重启命令组。source: 两个步骤 (`cd <cwd>`、`pnpm dsh web`); installed:
   * 一条 (`dsh web`); unknown: 两条备选命令 (`cd <cwd> && pnpm dsh web` 与
   * `dsh web`), UI 并列展示。
   */
  restartCommands: string[]
}

/**
 * 从进程入口脚本路径识别启动方式:
 * - `.ts` 入口 → 源码模式 (根 package.json 的 dsh 脚本经 tsx 跑
 *   apps/cli/src/bin.ts, 且必须在仓库根执行)。
 * - `.js` 入口 → 安装模式 (cli bin 是 lib/bin.js)。
 * - 其它 (无脚本、.cmd 包装器等) → unknown。
 */
export function detectLaunchMode(argv: string[], cwd: string): LaunchInfo {
  const script = argv[1] ?? ''
  if (script.endsWith('.ts')) {
    return { mode: 'source', restartCommands: [`cd ${cwd}`, 'pnpm dsh web'] }
  }
  if (script.endsWith('.js')) {
    return { mode: 'installed', restartCommands: ['dsh web'] }
  }
  return { mode: 'unknown', restartCommands: [`cd ${cwd} && pnpm dsh web`, 'dsh web'] }
}
