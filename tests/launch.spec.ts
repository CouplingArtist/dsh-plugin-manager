import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { detectLaunchMode } from '../src/launch'

describe('启动方式识别 (seam 1) — 纯函数', () => {
  it('源码模式: 入口是 .ts (pnpm dsh web 经 tsx 跑 src/bin.ts)', () => {
    const cwd = join('E:', 'repos', 'deepseek-harness')
    const info = detectLaunchMode(['node', join(cwd, 'apps', 'cli', 'src', 'bin.ts'), 'web'], cwd)
    expect(info.mode).toBe('source')
    expect(info.restartCommands).toEqual([`cd ${cwd}`, 'pnpm dsh web'])
  })

  it('安装模式: 入口是 lib/bin.js', () => {
    const cwd = 'C:\\Users\\me'
    const info = detectLaunchMode(['node', 'C:\\apps\\dsh\\apps\\cli\\lib\\bin.js', 'web'], cwd)
    expect(info.mode).toBe('installed')
    expect(info.restartCommands).toEqual(['dsh web'])
  })

  it('无法识别 (无脚本路径或非 js/ts): 两条命令都给出', () => {
    const cwd = 'C:\\Users\\me'
    const info = detectLaunchMode(['node'], cwd)
    expect(info.mode).toBe('unknown')
    expect(info.restartCommands).toEqual([`cd ${cwd} && pnpm dsh web`, 'dsh web'])
  })

  it('windows .cmd 包装器场景: 脚本仍是 lib/bin.js', () => {
    const info = detectLaunchMode(['C:\\apps\\dsh\\dsh.cmd', 'web'], 'C:\\Users\\me')
    expect(info.mode).toBe('unknown')
  })
})
