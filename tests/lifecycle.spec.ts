import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { dump } from 'js-yaml'
import { profileDir, readPatchRows, readProfileManifest, type PatchRow } from '../src/store'
import {
  InBoxConflictError, installBundle, NotABundleError, PnpmFailedError, uninstallBundle,
  detectInstallSpec, type PnpmRunner,
} from '../src/lifecycle'

/** 在 profile 目录摆好 package.json 夹具。 */
async function writeProfileManifest(home: string, name: string, manifest: object): Promise<void> {
  await mkdir(join(home, 'profiles', name), { recursive: true })
  await writeFile(join(home, 'profiles', name, 'package.json'), JSON.stringify(manifest))
}

/** 在 profile 的 node_modules 里摆一个已装 bundle (可声明 patch)。 */
async function installFixtureBundle(
  home: string, name: string, packageName: string, version: string, patchRows?: unknown[],
): Promise<void> {
  const pkgDir = join(home, 'profiles', name, 'node_modules', packageName)
  await mkdir(pkgDir, { recursive: true })
  const manifest: Record<string, unknown> = { name: packageName, version }
  if (patchRows !== undefined) {
    manifest.dsh = { bundle: { patch: './cordis.patch.yml' } }
    await writeFile(join(pkgDir, 'cordis.patch.yml'), dump(patchRows))
  }
  await writeFile(join(pkgDir, 'package.json'), JSON.stringify(manifest))
}

/** 记录调用并像 pnpm 一样改写 profile 的 package.json 依赖。 */
function fakePnpm(
  home: string, name: string, behaviors: Partial<Record<string, { code: number; stderr: string }>> = {},
): PnpmRunner & { calls: string[][] } {
  const calls: string[][] = []
  const runner: PnpmRunner & { calls: string[][] } = async (args, cwd) => {
    calls.push(args)
    const behavior = behaviors[args[0] ?? ''] ?? { code: 0, stderr: '' }
    if (behavior.code === 0) {
      const manifestPath = join(cwd, 'package.json')
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, unknown>
      const dependencies = (manifest.dependencies ?? {}) as Record<string, string>
      if (args[0] === 'add') {
        const spec = args[1] ?? ''
        let packageName: string
        if (spec.startsWith('file:')) {
          const dirPath = spec.slice('file:'.length)
          packageName = (JSON.parse(await readFile(join(dirPath, 'package.json'), 'utf8')) as { name: string }).name
        } else {
          packageName = spec.replace(/@[^/@]+$/, '').replace(/@$/, '')
        }
        dependencies[packageName] = spec
      } else if (args[0] === 'remove') {
        delete dependencies[args[1] ?? '']
      }
      manifest.dependencies = dependencies
      await writeFile(manifestPath, JSON.stringify(manifest))
    }
    return { code: behavior.code, stderr: behavior.stderr }
  }
  runner.calls = calls
  // 便于断言时按调用序列取参数。
  return runner
}

describe('可安装插件生命周期 (seam 2) — 安装', () => {
  let dir: string
  let home: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dsh-plugin-manager-'))
    home = join(dir, 'home')
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('registry 安装声明 bundle 的包: pnpm 成功, bundles 追加, 返回 installed', async () => {
    await writeProfileManifest(home, 'web', {
      name: 'dsh-profile-web',
      dependencies: {},
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
    })
    const runner = fakePnpm(home, 'web')
    await installFixtureBundle(home, 'web', 'dsh-global-prompt', '0.1.0', [
      { insert: [{ id: 'global-prompt', name: 'dsh-global-prompt' }] },
    ])
    const result = await installBundle(home, 'web', { kind: 'registry', value: 'dsh-global-prompt@^0.1.0' }, runner)
    expect(result.kind).toBe('installed')
    expect(result.packageName).toBe('dsh-global-prompt')
    expect(runner.calls).toEqual([['add', 'dsh-global-prompt@^0.1.0']])
    expect(runner.calls[0]?.[0]).toBe('add')
    const after = await readProfileManifest(home, 'web')
    expect(after?.dsh?.profile?.bundles).toEqual(['@deepseek-ai/dsh-base', 'dsh-global-prompt'])
  })

  it('registry 安装未声明 bundle 的包: 保留为普通依赖, 不进入 bundles, 返回 layerless', async () => {
    await writeProfileManifest(home, 'web', {
      name: 'dsh-profile-web', dependencies: {}, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
    })
    const runner = fakePnpm(home, 'web')
    await installFixtureBundle(home, 'web', 'plain-lib', '1.0.0')
    const result = await installBundle(home, 'web', { kind: 'registry', value: 'plain-lib' }, runner)
    expect(result.kind).toBe('layerless')
    expect((await readProfileManifest(home, 'web'))?.dsh?.profile?.bundles).toEqual(['@deepseek-ai/dsh-base'])
  })

  it('本地目录未声明 dsh.bundle: 跑 pnpm 之前就拒绝', async () => {
    await writeProfileManifest(home, 'web', {
      name: 'dsh-profile-web', dependencies: {}, dsh: { profile: { bundles: [] } },
    })
    const pluginDir = join(dir, 'my-plugin')
    await mkdir(pluginDir)
    await writeFile(join(pluginDir, 'package.json'), JSON.stringify({ name: 'my-plugin', version: '1.0.0' }))
    const runner = fakePnpm(home, 'web')
    await expect(installBundle(home, 'web', { kind: 'file', value: pluginDir }, runner)).rejects.toThrow(NotABundleError)
    expect(runner.calls).toEqual([])
  })

  it('本地目录以 file: 绝对路径安装声明 bundle 的包', async () => {
    await writeProfileManifest(home, 'web', {
      name: 'dsh-profile-web', dependencies: {}, dsh: { profile: { bundles: [] } },
    })
    const pluginDir = join(dir, 'my-plugin')
    await mkdir(pluginDir)
    await writeFile(join(pluginDir, 'package.json'), JSON.stringify({
      name: 'my-plugin', version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } },
    }))
    await writeFile(join(pluginDir, 'cordis.patch.yml'), dump([
      { insert: [{ id: 'my-plugin', name: 'my-plugin' }] },
    ]))
    // 模拟 pnpm 装好后 node_modules 里的样子 (file: 是拷贝语义)。
    await installFixtureBundle(home, 'web', 'my-plugin', '1.0.0', [
      { insert: [{ id: 'my-plugin', name: 'my-plugin' }] },
    ])
    const runner = fakePnpm(home, 'web')
    const result = await installBundle(home, 'web', { kind: 'file', value: pluginDir }, runner)
    expect(result.kind).toBe('installed')
    expect(runner.calls).toEqual([['add', `file:${pluginDir}`]])
    expect((await readProfileManifest(home, 'web'))?.dsh?.profile?.bundles).toEqual(['my-plugin'])
  })

  it('与内置插件同名: 拒绝且不跑 pnpm', async () => {
    await writeProfileManifest(home, 'web', {
      name: 'dsh-profile-web', dependencies: {}, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
    })
    const runner = fakePnpm(home, 'web')
    await expect(installBundle(home, 'web', { kind: 'registry', value: '@deepseek-ai/dsh-base' }, runner))
      .rejects.toThrow(InBoxConflictError)
    expect(runner.calls).toEqual([])
  })

  it('非法包名: 拒绝且不跑 pnpm', async () => {
    await writeProfileManifest(home, 'web', {
      name: 'dsh-profile-web', dependencies: {}, dsh: { profile: { bundles: [] } },
    })
    const runner = fakePnpm(home, 'web')
    await expect(installBundle(home, 'web', { kind: 'registry', value: 'rm -rf /' }, runner)).rejects.toThrow()
    expect(runner.calls).toEqual([])
  })

  it('profile 未初始化: 拒绝', async () => {
    const runner = fakePnpm(home, 'web')
    await expect(installBundle(home, 'web', { kind: 'registry', value: 'x' }, runner)).rejects.toThrow()
    expect(runner.calls).toEqual([])
  })

  it('pnpm 失败: 抛 PnpmFailedError, manifest 与 bundles 均不动', async () => {
    await writeProfileManifest(home, 'web', {
      name: 'dsh-profile-web', dependencies: {}, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
    })
    const runner = fakePnpm(home, 'web', { add: { code: 1, stderr: 'ERR_PNPM_FETCH_404' } })
    await expect(installBundle(home, 'web', { kind: 'registry', value: 'missing-pkg' }, runner))
      .rejects.toThrow(PnpmFailedError)
    const after = await readProfileManifest(home, 'web')
    expect(after?.dependencies).toEqual({})
    expect(after?.dsh?.profile?.bundles).toEqual(['@deepseek-ai/dsh-base'])
  })
})

describe('可安装插件生命周期 (seam 2) — 更新', () => {
  let dir: string
  let home: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dsh-plugin-manager-'))
    home = join(dir, 'home')
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('导入更新版本: 返回 updated, 只清理管理器归属的失效禁用行, 旧 id 行保留为 stale', async () => {
    await writeProfileManifest(home, 'web', {
      name: 'dsh-profile-web',
      dependencies: { 'dsh-global-prompt': '^0.1.0' },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'dsh-global-prompt'] } },
    })
    // 旧版本: 行 id 为 old-a 与 kept。
    await installFixtureBundle(home, 'web', 'dsh-global-prompt', '0.1.0', [
      { insert: [{ id: 'old-a', name: 'x' }, { id: 'kept', name: 'y' }] },
    ])
    await writeFile(join(home, 'profiles', 'web', 'cordis.patch.yml'), dump([
      { id: 'old-a', disabled: true },
      { id: 'kept', disabled: true },
      { id: 'ghost', disabled: true },
      { id: 'unrelated', disabled: true },
    ]))
    // 管理器归属记录: old-a、kept、ghost 是本 bundle 的; unrelated 是别的 bundle 的。
    await writeFile(join(home, 'profiles', 'web', '.dsh-plugin-manager.state.json'), JSON.stringify({
      disableRows: { 'dsh-global-prompt': ['old-a', 'kept', 'ghost'] },
    }))
    // pnpm 把依赖升到 ^0.2.0; 新版只含 kept 与新 id。
    const upgrade: PnpmRunner = async (args, cwd) => {
      const manifestPath = join(cwd, 'package.json')
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, unknown>
      const dependencies = (manifest.dependencies ?? {}) as Record<string, string>
      dependencies['dsh-global-prompt'] = '^0.2.0'
      manifest.dependencies = dependencies
      await writeFile(manifestPath, JSON.stringify(manifest))
      await installFixtureBundle(home, 'web', 'dsh-global-prompt', '0.2.0', [
        { insert: [{ id: 'kept', name: 'y' }, { id: 'new-b', name: 'z' }] },
      ])
      return { code: 0, stderr: '' }
    }
    const result = await installBundle(home, 'web', { kind: 'registry', value: 'dsh-global-prompt@^0.2.0' }, upgrade)
    expect(result.kind).toBe('updated')
    expect(result.cleanup?.staleIds).toEqual(['old-a'])
    expect(result.cleanup?.removeIds).toEqual(['ghost'])
    const rows = await readPatchRows(home, 'web') as PatchRow[]
    expect(rows.map(row => row.id)).toEqual(['old-a', 'kept', 'unrelated'])
    expect((await readProfileManifest(home, 'web'))?.dependencies?.['dsh-global-prompt']).toBe('^0.2.0')
  })
})

describe('可安装插件生命周期 (seam 2) — 卸载', () => {
  let dir: string
  let home: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dsh-plugin-manager-'))
    home = join(dir, 'home')
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('卸载: pnpm remove 后清出 bundles, 并删除该 bundle 的禁用行, 保留其它行', async () => {
    await writeProfileManifest(home, 'web', {
      name: 'dsh-profile-web',
      dependencies: { 'dsh-global-prompt': '^0.1.0' },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'dsh-global-prompt'] } },
    })
    await installFixtureBundle(home, 'web', 'dsh-global-prompt', '0.1.0', [
      { insert: [{ id: 'global-prompt', name: 'dsh-global-prompt' }] },
    ])
    await writeFile(join(home, 'profiles', 'web', 'cordis.patch.yml'), dump([
      { id: 'global-prompt', disabled: true },
      { id: 'unrelated', disabled: true },
    ]))
    const runner = fakePnpm(home, 'web')
    const result = await uninstallBundle(home, 'web', 'dsh-global-prompt', runner)
    expect(result.removed).toBe(true)
    expect(runner.calls).toEqual([['remove', 'dsh-global-prompt']])
    const after = await readProfileManifest(home, 'web')
    expect(after?.dependencies).toEqual({})
    expect(after?.dsh?.profile?.bundles).toEqual(['@deepseek-ai/dsh-base'])
    const rows = await readPatchRows(home, 'web') as PatchRow[]
    expect(rows.map(row => row.id)).toEqual(['unrelated'])
  })

  it('卸载未安装的包: 拒绝且不跑 pnpm', async () => {
    await writeProfileManifest(home, 'web', {
      name: 'dsh-profile-web', dependencies: {}, dsh: { profile: { bundles: [] } },
    })
    const runner = fakePnpm(home, 'web')
    await expect(uninstallBundle(home, 'web', 'nope', runner)).rejects.toThrow()
    expect(runner.calls).toEqual([])
  })

  it('pnpm 失败: 抛 PnpmFailedError, manifest 不动', async () => {
    await writeProfileManifest(home, 'web', {
      name: 'dsh-profile-web',
      dependencies: { 'dsh-global-prompt': '^0.1.0' },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'dsh-global-prompt'] } },
    })
    const runner = fakePnpm(home, 'web', { remove: { code: 1, stderr: 'boom' } })
    await expect(uninstallBundle(home, 'web', 'dsh-global-prompt', runner)).rejects.toThrow(PnpmFailedError)
    const after = await readProfileManifest(home, 'web')
    expect(after?.dependencies?.['dsh-global-prompt']).toBe('^0.1.0')
    expect(after?.dsh?.profile?.bundles).toEqual(['@deepseek-ai/dsh-base', 'dsh-global-prompt'])
  })
})

describe('可安装插件生命周期 (seam 2) — 工具函数', () => {
  it('profileDir 供测试定位 profile 目录', () => {
    expect(profileDir('C:/home', 'web')).toBe(join('C:/home', 'profiles', 'web'))
  })
})

describe('可安装插件生命周期 (seam 2) — 安装值自动识别', () => {
  it('绝对路径识别为 file (文件夹与 Zip 均走 file 通道)', () => {
    expect(detectInstallSpec('E:\\plugins\\my-plugin')).toEqual({ kind: 'file', value: 'E:\\plugins\\my-plugin' })
    expect(detectInstallSpec('E:\\plugins\\my-plugin.zip')).toEqual({ kind: 'file', value: 'E:\\plugins\\my-plugin.zip' })
    expect(detectInstallSpec('/home/me/pkg.zip')).toEqual({ kind: 'file', value: '/home/me/pkg.zip' })
  })

  it('npm 包名 (含 scope 与版本) 识别为 registry', () => {
    expect(detectInstallSpec('dsh-global-prompt')).toEqual({ kind: 'registry', value: 'dsh-global-prompt' })
    expect(detectInstallSpec('@scope/pkg@^1.0.0')).toEqual({ kind: 'registry', value: '@scope/pkg@^1.0.0' })
  })

  it('既非绝对路径也非合法包名时抛出', () => {
    expect(() => detectInstallSpec('rm -rf /')).toThrow()
    expect(() => detectInstallSpec('..\\plugin')).toThrow()
  })
})
