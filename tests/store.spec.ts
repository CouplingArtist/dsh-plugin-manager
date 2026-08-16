import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { load, dump } from 'js-yaml'
import {
  classifyManifest, collectBundleIds, collectInsertIds, computeDisableCleanup, disableBundle,
  enableBundle, listProfiles, profileDir, profileManifestPath, profilePatchPath, profilesDir,
  readInstalledVersion, readManagerState, readPatchRows, readProfileManifest,
  writeManifestAtomic, writePatchAtomic,
} from '../src/store'

describe('可安装插件存储 (seam 1) — 路径与枚举', () => {
  let dir: string
  let home: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dsh-plugin-manager-'))
    home = join(dir, 'home')
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('profilesDir 返回 <home>/profiles', () => {
    expect(profilesDir(home)).toBe(join(home, 'profiles'))
  })

  it('profileDir 返回 <home>/profiles/<name>', () => {
    expect(profileDir(home, 'web')).toBe(join(home, 'profiles', 'web'))
  })

  it('profiles 目录不存在时 listProfiles 返回空列表', async () => {
    expect(await listProfiles(home)).toEqual([])
  })

  it('listProfiles 只返回目录名, 按名称排序, 跳过 node_modules', async () => {
    await mkdir(join(home, 'profiles', 'tui'), { recursive: true })
    await mkdir(join(home, 'profiles', 'web'), { recursive: true })
    await mkdir(join(home, 'profiles', 'node_modules'), { recursive: true })
    await writeFile(join(home, 'profiles', 'readme.txt'), 'not a profile')
    expect(await listProfiles(home)).toEqual(['tui', 'web'])
  })

  it('readProfileManifest 在 profile 无 package.json 时返回 null', async () => {
    await mkdir(join(home, 'profiles', 'web'), { recursive: true })
    expect(await readProfileManifest(home, 'web')).toBeNull()
  })

  it('readProfileManifest 返回解析后的 manifest', async () => {
    await mkdir(join(home, 'profiles', 'web'), { recursive: true })
    const manifest = {
      name: 'dsh-profile-web',
      private: true,
      dependencies: { 'dsh-global-prompt': '^0.1.0' },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'dsh-global-prompt'] } },
    }
    await writeFile(join(home, 'profiles', 'web', 'package.json'), JSON.stringify(manifest))
    expect(await readProfileManifest(home, 'web')).toEqual(manifest)
  })
})

describe('可安装插件存储 (seam 1) — 来源分类', () => {
  let dir: string
  let home: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dsh-plugin-manager-'))
    home = join(dir, 'home')
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('在 bundles 且不在 dependencies 的为内置插件', () => {
    const overview = classifyManifest({
      dependencies: { 'dsh-global-prompt': '^0.1.0' },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-global-prompt'] } },
    })
    expect(overview.bundles).toEqual([
      { name: '@deepseek-ai/dsh-base', origin: 'inbox', version: null },
      { name: '@deepseek-ai/dsh-web-app', origin: 'inbox', version: null },
      { name: 'dsh-global-prompt', origin: 'user', version: null },
    ])
  })

  it('同时出现在 dependencies 与 bundles 的为用户安装插件', () => {
    const overview = classifyManifest({
      dependencies: { 'dsh-plugin-manager': '^0.1.0' },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'dsh-plugin-manager'] } },
    })
    expect(overview.bundles.map(entry => entry.origin)).toEqual(['inbox', 'user'])
  })

  it('在 dependencies 但不在 bundles 的进入 layerless 列表', () => {
    const overview = classifyManifest({
      dependencies: { helper: '^1.0.0' },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
    })
    expect(overview.layerless).toEqual(['helper'])
  })

  it('缺 dsh 段或缺 dependencies 段的 manifest 视为无插件', () => {
    expect(classifyManifest({}).bundles).toEqual([])
    expect(classifyManifest({ dependencies: { a: '^1.0.0' } }).bundles).toEqual([])
    expect(classifyManifest({ dsh: {} }).bundles).toEqual([])
  })

  it('readInstalledVersion 读取 node_modules 中已装包的版本', async () => {
    await mkdir(join(home, 'profiles', 'web', 'node_modules', 'dsh-global-prompt'), { recursive: true })
    await writeFile(
      join(home, 'profiles', 'web', 'node_modules', 'dsh-global-prompt', 'package.json'),
      JSON.stringify({ name: 'dsh-global-prompt', version: '0.1.0' }),
    )
    expect(await readInstalledVersion(home, 'web', 'dsh-global-prompt')).toBe('0.1.0')
  })

  it('readInstalledVersion 在包未安装时返回 null', async () => {
    await mkdir(join(home, 'profiles', 'web'), { recursive: true })
    expect(await readInstalledVersion(home, 'web', 'dsh-global-prompt')).toBeNull()
  })
})

describe('可安装插件存储 (seam 1) — 原子写与备份', () => {
  let dir: string
  let home: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dsh-plugin-manager-'))
    home = join(dir, 'home')
    await mkdir(join(home, 'profiles', 'web'), { recursive: true })
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('writeManifestAtomic 首次写入创建文件, 无 .bak, 无 .tmp 残留', async () => {
    const manifest = { name: 'dsh-profile-web', dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } } }
    await writeManifestAtomic(home, 'web', manifest)
    expect(JSON.parse(await readFile(profileManifestPath(home, 'web'), 'utf8'))).toEqual(manifest)
    expect(await readFile(profileManifestPath(home, 'web') + '.bak', 'utf8').then(() => 'exists', () => 'absent')).toBe('absent')
    expect(await readFile(profileManifestPath(home, 'web') + '.tmp', 'utf8').then(() => 'exists', () => 'absent')).toBe('absent')
  })

  it('writeManifestAtomic 覆盖写入时 .bak 保存上一代内容', async () => {
    await writeManifestAtomic(home, 'web', { name: 'first' })
    await writeManifestAtomic(home, 'web', { name: 'second' })
    expect(JSON.parse(await readFile(profileManifestPath(home, 'web'), 'utf8'))).toEqual({ name: 'second' })
    expect(JSON.parse(await readFile(profileManifestPath(home, 'web') + '.bak', 'utf8'))).toEqual({ name: 'first' })
  })

  it('校验失败的写入被拒绝: 原文件不动, .tmp 清理, 无 .bak 产生', async () => {
    const original = { name: 'original' }
    await writeManifestAtomic(home, 'web', original)
    const invalid = { dsh: { profile: { bundles: 'not-an-array' } } } as unknown as import('../src/store').ProfileManifest
    await expect(writeManifestAtomic(home, 'web', invalid)).rejects.toThrow()
    expect(JSON.parse(await readFile(profileManifestPath(home, 'web'), 'utf8'))).toEqual(original)
    expect(await readFile(profileManifestPath(home, 'web') + '.tmp', 'utf8').then(() => 'exists', () => 'absent')).toBe('absent')
    expect(await readFile(profileManifestPath(home, 'web') + '.bak', 'utf8').then(() => 'exists', () => 'absent')).toBe('absent')
  })

  it('writePatchAtomic 写入 UTF-8 无 BOM 的 YAML, 内容可被重新解析为数组', async () => {
    await writePatchAtomic(home, 'web', [{ id: 'x', disabled: true }])
    const bytes = await readFile(profilePatchPath(home, 'web'))
    expect(bytes[0]).not.toBe(0xef)
    const parsed = load(bytes.toString('utf8')) as Array<Record<string, unknown>>
    expect(parsed).toEqual([{ id: 'x', disabled: true }])
  })

  it('writePatchAtomic 校验失败时抛出且不产生文件', async () => {
    const invalidRows = [{ disabled: undefined }]
    await expect(writePatchAtomic(home, 'web', invalidRows)).rejects.toThrow()
    expect(await readFile(profilePatchPath(home, 'web'), 'utf8').then(() => 'exists', () => 'absent')).toBe('absent')
  })
})

describe('可安装插件存储 (seam 1) — 开关语义', () => {
  let dir: string
  let home: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dsh-plugin-manager-'))
    home = join(dir, 'home')
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  /** 在 <home>/profiles/web 摆一个已装 bundle: 声明 dsh.bundle.patch 的包。 */
  async function installFixtureBundle(packageName: string, patchRows: unknown[]): Promise<string> {
    const pkgDir = join(home, 'profiles', 'web', 'node_modules', packageName)
    await mkdir(pkgDir, { recursive: true })
    await writeFile(join(pkgDir, 'package.json'), JSON.stringify({
      name: packageName, version: '0.1.0', dsh: { bundle: { patch: './cordis.patch.yml' } },
    }))
    await writeFile(join(pkgDir, 'cordis.patch.yml'), dump(patchRows))
    return pkgDir
  }

  it('readPatchRows 在补丁层不存在时返回空列表', async () => {
    expect(await readPatchRows(home, 'web')).toEqual([])
  })

  it('readPatchRows 解析已有补丁行, 含 harness 的 !!js 表达式方言', async () => {
    await mkdir(join(home, 'profiles', 'web'), { recursive: true })
    await writeFile(profilePatchPath(home, 'web'), '- id: a\n  disabled: !!js process.platform === \'win32\'\n')
    const rows = await readPatchRows(home, 'web')
    expect(rows).toHaveLength(1)
    expect((rows[0] as { id: string }).id).toBe('a')
    expect(typeof (rows[0] as { disabled: unknown }).disabled).toBe('object')
  })

  it('collectInsertIds 收集 bundle 补丁插入行的 id, 并统计无 id 行', () => {
    const patches = [
      { id: 'other', disabled: true }, // 非 insert 行不计入
      { insert: [{ id: 'a', name: 'x' }, { id: 'b', name: 'y' }] },
      { insert: [{ name: 'no-id' }] },
      { insert: [{ id: 'c', name: 'z', config: { k: 1 } }] },
    ]
    expect(collectInsertIds(patches)).toEqual({ ids: ['a', 'b', 'c'], idless: 1 })
  })

  it('disableBundle 为 bundle 的每个行 id 写禁用行, 无重复', async () => {
    await installFixtureBundle('dsh-global-prompt', [
      { insert: [{ id: 'global-prompt', name: 'dsh-global-prompt' }] },
    ])
    await disableBundle(home, 'web', 'dsh-global-prompt')
    const rows = await readPatchRows(home, 'web')
    expect(rows).toEqual([{ id: 'global-prompt', disabled: true }])
  })

  it('disableBundle 与已有行合并, 保留无关行, 覆盖已有同 id 行时合入 disabled', async () => {
    await installFixtureBundle('dsh-global-prompt', [
      { insert: [{ id: 'global-prompt', name: 'dsh-global-prompt' }, { id: 'gp-two', name: 'x' }] },
    ])
    await writePatchAtomic(home, 'web', [{ id: 'unrelated', disabled: true }, { id: 'gp-two', config: { k: 1 } }])
    await disableBundle(home, 'web', 'dsh-global-prompt')
    const rows = await readPatchRows(home, 'web')
    expect(rows).toEqual([
      { id: 'unrelated', disabled: true },
      { id: 'gp-two', config: { k: 1 }, disabled: true },
      { id: 'global-prompt', disabled: true },
    ])
  })

  it('disableBundle 拒绝含无 id 插入行的 bundle', async () => {
    await installFixtureBundle('bad-bundle', [{ insert: [{ name: 'no-id' }] }])
    await expect(disableBundle(home, 'web', 'bad-bundle')).rejects.toThrow(/无 id|id-less|id/)
    expect(await readPatchRows(home, 'web')).toEqual([])
  })

  it('disableBundle 拒绝禁用它自己 (dsh-plugin-manager)', async () => {
    await installFixtureBundle('dsh-plugin-manager', [
      { insert: [{ id: 'plugin-manager', name: 'dsh-plugin-manager' }] },
    ])
    await expect(disableBundle(home, 'web', 'dsh-plugin-manager')).rejects.toThrow(/自身|self|manager/)
  })

  it('enableBundle 删除该 bundle 行 id 对应的禁用行, 保留其它行', async () => {
    await installFixtureBundle('dsh-global-prompt', [
      { insert: [{ id: 'global-prompt', name: 'dsh-global-prompt' }] },
    ])
    await writePatchAtomic(home, 'web', [
      { id: 'global-prompt', disabled: true },
      { id: 'unrelated', disabled: true },
    ])
    const removed = await enableBundle(home, 'web', 'dsh-global-prompt')
    expect(removed).toBe(1)
    expect(await readPatchRows(home, 'web')).toEqual([{ id: 'unrelated', disabled: true }])
  })

  it('disableBundle 在管理器状态中记录归属; enableBundle 移除归属', async () => {
    await installFixtureBundle('dsh-global-prompt', [
      { insert: [{ id: 'global-prompt', name: 'dsh-global-prompt' }] },
    ])
    await disableBundle(home, 'web', 'dsh-global-prompt')
    expect(await readManagerState(home, 'web')).toEqual({
      disableRows: { 'dsh-global-prompt': ['global-prompt'] },
    })
    await enableBundle(home, 'web', 'dsh-global-prompt')
    expect(await readManagerState(home, 'web')).toEqual({ disableRows: {} })
  })

  it('readManagerState 在文件缺失或损坏时返回空状态', async () => {
    expect(await readManagerState(home, 'web')).toEqual({ disableRows: {} })
    await mkdir(join(home, 'profiles', 'web'), { recursive: true })
    await writeFile(join(home, 'profiles', 'web', '.dsh-plugin-manager.state.json'), '{ not json')
    expect(await readManagerState(home, 'web')).toEqual({ disableRows: {} })
  })

  it('内置插件经 profiles/node_modules 回退锚点可读行 id, 但开关被拒绝', async () => {
    // 安装自带回退目录里的内置 bundle (dsh-base 的布局)。
    const fallback = join(home, 'profiles', 'node_modules', '@deepseek-ai', 'dsh-base')
    await mkdir(fallback, { recursive: true })
    await writeFile(join(fallback, 'package.json'), JSON.stringify({
      name: '@deepseek-ai/dsh-base', version: '0.1.0', dsh: { bundle: { patch: './cordis.patch.yml' } },
    }))
    await writeFile(join(fallback, 'cordis.patch.yml'), dump([
      { insert: [{ id: 'base-row', name: '@deepseek-ai/dsh-base-row' }] },
    ]))
    await writeManifestAtomic(home, 'web', {
      name: 'dsh-profile-web', dependencies: {}, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
    })
    const { ids, idless } = await collectBundleIds(home, 'web', '@deepseek-ai/dsh-base')
    expect(ids).toEqual(['base-row'])
    expect(idless).toBe(0)
    await expect(disableBundle(home, 'web', '@deepseek-ai/dsh-base')).rejects.toThrow(/内置插件/)
    await expect(enableBundle(home, 'web', '@deepseek-ai/dsh-base')).rejects.toThrow(/内置插件/)
  })

  it('computeDisableCleanup: 只在旧 patch 的 id → 保留并标记 stale; 管理器写过且新旧都无的 id → 删除; 未归属的禁用行 → 永不触碰', () => {
    const rows = [
      { id: 'a', disabled: true },
      { id: 'b', disabled: true },
      { id: 'c', disabled: true },
      { id: 'd', config: { k: 1 } }, // 非禁用行, 任何情况下都保留
      { id: 'unrelated', disabled: true }, // 别的 bundle 的禁用行, 未归属本 bundle
    ]
    const cleanup = computeDisableCleanup(rows, new Set(['a']), new Set(['b', 'e']), new Set(['a', 'c']))
    expect(cleanup.removeIds).toEqual(['c'])
    expect(cleanup.staleIds).toEqual(['a'])
    // 应用清理后的行: c 被删, a 保留(标注 stale), b、d、unrelated 原样。
    const after = rows.filter(row => !cleanup.removeIds.includes((row as { id: string }).id))
    expect(after.map(row => (row as { id: string }).id)).toEqual(['a', 'b', 'd', 'unrelated'])
  })
})
