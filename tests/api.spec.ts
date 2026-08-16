import { createServer, type IncomingMessage, type Server } from 'node:http'
import { existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { dump } from 'js-yaml'
import { strToU8, Zip, ZipPassThrough } from 'fflate'
import { createApiHandler, type ApiDeps, type RuntimeRow } from '../src/api'
import type { PnpmRunner } from '../src/lifecycle'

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

/** 起一个 127.0.0.1 + 端口 0 的真实 server, 返回 base URL 与关闭函数。 */
async function serve(handler: (req: IncomingMessage, res: import('node:http').ServerResponse) => Promise<void>): Promise<{ base: string; close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    handler(req, res).catch((error: unknown) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      }
    })
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  return {
    base: `http://127.0.0.1:${port}/api/plugin-manager`,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()) }),
  }
}

interface Fixture {
  dir: string
  home: string
  runner: PnpmRunner & { calls: string[][] }
  runtimeRows: RuntimeRow[]
  stops: number
}

async function makeFixture(): Promise<Fixture> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-plugin-manager-api-'))
  const home = join(dir, 'home')
  await mkdir(join(home, 'profiles', 'web'), { recursive: true })
  await writeFile(join(home, 'profiles', 'web', 'package.json'), JSON.stringify({
    name: 'dsh-profile-web',
    dependencies: { 'dsh-global-prompt': '^0.1.0' },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'dsh-global-prompt'] } },
  }))
  // 已装 bundle 夹具: dsh-global-prompt 声明两行 patch。
  const pkgDir = join(home, 'profiles', 'web', 'node_modules', 'dsh-global-prompt')
  await mkdir(pkgDir, { recursive: true })
  await writeFile(join(pkgDir, 'package.json'), JSON.stringify({
    name: 'dsh-global-prompt', version: '0.1.0', dsh: { bundle: { patch: './cordis.patch.yml' } },
  }))
  await writeFile(join(pkgDir, 'cordis.patch.yml'), dump([
    { insert: [{ id: 'global-prompt', name: 'dsh-global-prompt' }] },
  ]))
  const calls: string[][] = []
  const runner = (async (args: string[], cwd: string) => {
    calls.push(args)
    if (args[0] === 'add') {
      const manifestPath = join(cwd, 'package.json')
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, unknown>
      const dependencies = (manifest.dependencies ?? {}) as Record<string, string>
      const spec = args[1] ?? ''
      if (spec.startsWith('file:')) {
        const dirPath = spec.slice('file:'.length)
        const name = (JSON.parse(await readFile(join(dirPath, 'package.json'), 'utf8')) as { name: string }).name
        dependencies[name] = spec
        // 模拟 pnpm file: 的拷贝语义: 源目录整体复制进 node_modules。
        await cp(dirPath, join(cwd, 'node_modules', name), { recursive: true })
      } else {
        dependencies[spec.replace(/@[^/@]+$/, '').replace(/@$/, '')] = spec
      }
      manifest.dependencies = dependencies
      await writeFile(manifestPath, JSON.stringify(manifest))
    }
    return { code: 0, stderr: '' }
  }) as PnpmRunner & { calls: string[][] }
  runner.calls = calls
  const runtimeRows: RuntimeRow[] = [
    { id: 'global-prompt', path: 'include:root/global-prompt', name: 'dsh-global-prompt', enabled: true, phase: 'active' },
    { id: 'base-row', path: 'include:root/base-row', name: '@deepseek-ai/dsh-base', enabled: true, phase: 'active' },
  ]
  return { dir, home, runner, runtimeRows, stops: 0 }
}

function makeDeps(fixture: Fixture, overrides: Partial<ApiDeps> = {}): ApiDeps {
  return {
    home: fixture.home,
    runner: fixture.runner,
    launch: { mode: 'installed', restartCommands: ['dsh web'] },
    canStop: true,
    isLocal: () => true,
    runtimeRows: () => fixture.runtimeRows,
    stop: () => { fixture.stops += 1 },
    ...overrides,
  }
}

async function post(base: string, path: string, body?: unknown): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: 'POST',
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

describe('插件管理 HTTP 适配层 (seam 3)', () => {
  let fixture: Fixture
  let base: string
  let close: () => Promise<void>

  beforeEach(async () => {
    fixture = await makeFixture()
    const server = await serve(createApiHandler(makeDeps(fixture)))
    base = server.base
    close = server.close
  })

  afterEach(async () => {
    await close()
    await rm(fixture.dir, { recursive: true, force: true })
  })

  it('非回环请求一律 403', async () => {
    const server = await serve(createApiHandler(makeDeps(fixture, { isLocal: () => false })))
    try {
      const response = await fetch(`${server.base}/meta`)
      expect(response.status).toBe(403)
    } finally {
      await server.close()
    }
  })

  it('GET /meta 返回启动方式与停止能力', async () => {
    const response = await fetch(`${base}/meta`)
    expect(response.status).toBe(200)
    const payload = await response.json() as Record<string, unknown>
    expect(payload.launch).toEqual({ mode: 'installed', restartCommands: ['dsh web'] })
    expect(payload.canStop).toBe(true)
    expect(payload.restartPending).toBe(false)
  })

  it('GET /profiles 枚举 profile', async () => {
    const payload = await (await fetch(`${base}/profiles`)).json() as { profiles: string[] }
    expect(payload.profiles).toEqual(['web'])
  })

  it('GET /state 返回来源、禁用计数与运行行 (按 id 归属)', async () => {
    const payload = await (await fetch(`${base}/state?profile=web`)).json() as {
      bundles: Array<{ name: string; origin: string; disabledCount: number; runtimeRows: RuntimeRow[] }>
    }
    const globalPrompt = payload.bundles.find(entry => entry.name === 'dsh-global-prompt')
    expect(globalPrompt).toMatchObject({ origin: 'user', disabledCount: 0 })
    expect(globalPrompt?.runtimeRows).toEqual([
      { id: 'global-prompt', path: 'include:root/global-prompt', name: 'dsh-global-prompt', enabled: true, phase: 'active' },
    ])
    const inbox = payload.bundles.find(entry => entry.name === '@deepseek-ai/dsh-base')
    expect(inbox?.origin).toBe('inbox')
  })

  it('POST /toggle 禁用后 state 反映计数, 启用后归零; 安装/卸载翻转 restartPending', async () => {
    const disable = await post(base, '/toggle', { profile: 'web', packageName: 'dsh-global-prompt', enabled: false })
    expect(disable.status).toBe(200)
    let state = await (await fetch(`${base}/state?profile=web`)).json() as {
      bundles: Array<{ name: string; disabledCount: number }>
    }
    expect(state.bundles.find(entry => entry.name === 'dsh-global-prompt')?.disabledCount).toBe(1)
    const enable = await post(base, '/toggle', { profile: 'web', packageName: 'dsh-global-prompt', enabled: true })
    expect(enable.status).toBe(200)
    state = await (await fetch(`${base}/state?profile=web`)).json() as { bundles: Array<{ name: string; disabledCount: number }> }
    expect(state.bundles.find(entry => entry.name === 'dsh-global-prompt')?.disabledCount).toBe(0)

    const install = await post(base, '/install', { profile: 'web', value: 'new-plugin' })
    expect(install.status).toBe(200)
    expect((await (await fetch(`${base}/meta`)).json() as { restartPending: boolean }).restartPending).toBe(true)
  })

  it('POST /toggle 对内置插件与自身返回 400 与说明', async () => {
    const inbox = await post(base, '/toggle', { profile: 'web', packageName: '@deepseek-ai/dsh-base', enabled: false })
    expect(inbox.status).toBe(400)
    expect((await inbox.json() as { error: string }).error).toContain('内置插件')
    const self = await post(base, '/toggle', { profile: 'web', packageName: 'dsh-plugin-manager', enabled: false })
    expect(self.status).toBe(400)
    expect((await self.json() as { error: string }).error).toContain('自身')
  })

  it('POST /install 与 /uninstall 的参数白名单: 非法 profile 名或安装值 400', async () => {
    const badProfile = await post(base, '/install', { profile: '../evil', value: 'x' })
    expect(badProfile.status).toBe(400)
    const badPackage = await post(base, '/install', { profile: 'web', value: 'rm -rf /' })
    expect(badPackage.status).toBe(400)
    const relativePath = await post(base, '/install', { profile: 'web', value: '..\\plugin' })
    expect(relativePath.status).toBe(400)
    const badUninstall = await post(base, '/uninstall', { profile: 'web', packageName: '@@' })
    expect(badUninstall.status).toBe(400)
    expect(fixture.runner.calls).toEqual([])
  })

  it('POST /uninstall 成功后禁用补丁被清理', async () => {
    await writeFile(join(fixture.home, 'profiles', 'web', 'cordis.patch.yml'), dump([
      { id: 'global-prompt', disabled: true },
      { id: 'unrelated', disabled: true },
    ]))
    const response = await post(base, '/uninstall', { profile: 'web', packageName: 'dsh-global-prompt' })
    expect(response.status).toBe(200)
    const patch = await import('node:fs/promises').then(fs => fs.readFile(join(fixture.home, 'profiles', 'web', 'cordis.patch.yml'), 'utf8'))
    expect(patch).not.toContain('global-prompt')
    expect(patch).toContain('unrelated')
  })

  it('POST /stop 调用停止回调', async () => {
    const response = await post(base, '/stop', {})
    expect(response.status).toBe(200)
    expect(fixture.stops).toBe(1)
  })

  it('POST /install 对 .zip 路径先解压再以 file: 安装, 临时目录随后清理', async () => {
    const zipPath = join(fixture.dir, 'probe-plugin.zip')
    await writeFile(zipPath, await makeZip({
      'probe-plugin/package.json': JSON.stringify({ name: 'probe-plugin', version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } } }),
      'probe-plugin/cordis.patch.yml': '- insert:\n    - id: probe\n      name: probe-plugin\n',
    }))
    const response = await post(base, '/install', { profile: 'web', value: zipPath })
    expect(response.status).toBe(200)
    const result = await response.json() as { kind: string; packageName: string }
    expect(result.kind).toBe('installed')
    expect(result.packageName).toBe('probe-plugin')
    expect(fixture.runner.calls.length).toBe(1)
    const spec = fixture.runner.calls[0]?.[1] ?? ''
    expect(spec.startsWith('file:')).toBe(true)
    const tempDir = spec.slice('file:'.length)
    // 清理发生在响应之后, 等待其完成。
    await vi.waitFor(() => expect(existsSync(tempDir)).toBe(false))
    const manifest = JSON.parse(await readFile(join(fixture.home, 'profiles', 'web', 'package.json'), 'utf8')) as { dependencies?: Record<string, string> }
    expect(manifest.dependencies?.['probe-plugin']?.startsWith('file:')).toBe(true)
  })

  it('POST /install 拒绝 zip-slip 包且不跑 pnpm', async () => {
    const zipPath = join(fixture.dir, 'evil.zip')
    await writeFile(zipPath, await makeZip({ '../evil.txt': 'x' }))
    const response = await post(base, '/install', { profile: 'web', value: zipPath })
    expect(response.status).toBe(400)
    expect(fixture.runner.calls).toEqual([])
  })

  it('POST /pick-zip 返回原生选择器路径; 无选择器后端时 501', async () => {
    const server = await serve(createApiHandler(makeDeps(fixture, {
      pickZipFile: async () => 'E:\\zips\\my-plugin.zip',
    })))
    try {
      const picked = await post(server.base, '/pick-zip', {})
      expect(picked.status).toBe(200)
      expect(await picked.json()).toEqual({ path: 'E:\\zips\\my-plugin.zip' })
    } finally {
      await server.close()
    }
    const missing = await post(base, '/pick-zip', {})
    expect(missing.status).toBe(501)
  })

  it('非 JSON 请求体返回 400', async () => {
    const response = await fetch(`${base}/install`, { method: 'POST', body: 'not json' })
    expect(response.status).toBe(400)
  })
})
