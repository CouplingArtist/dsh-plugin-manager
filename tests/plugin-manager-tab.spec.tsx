// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { InstallInput, MetaPayload, PluginManagerApi, StatePayload } from '../src/client/api'
import { PluginManagerTab } from '../src/client/PluginManagerTab'

/** 可控的 fake API: 记录调用, 返回夹具数据。 */
interface FakeApi extends PluginManagerApi {
  installCalls: InstallInput[]
  toggleCalls: Array<[string, string, boolean]>
  uninstallCalls: Array<[string, string]>
  stopCalls: number
}

function makeFakeApi(overrides: Partial<PluginManagerApi> = {}): FakeApi {
  const installCalls: InstallInput[] = []
  const toggleCalls: Array<[string, string, boolean]> = []
  const uninstallCalls: Array<[string, string]> = []
  let stopCalls = 0
  const meta: MetaPayload = {
    launch: { mode: 'installed', restartCommands: ['dsh web'] },
    canStop: true,
    restartPending: false,
    selfName: 'dsh-plugin-manager',
  }
  const state: StatePayload = {
    profile: 'web',
    bundles: [
      {
        name: '@deepseek-ai/dsh-base', origin: 'inbox', version: '0.1.0', self: false,
        toggleable: true, disabledCount: 0,
        runtimeRows: [{ id: 'base-row', path: 'include:root/base-row', name: '@deepseek-ai/dsh-base', enabled: true, phase: 'active' }],
      },
      {
        name: 'dsh-global-prompt', origin: 'user', version: '0.1.0', self: false,
        toggleable: true, disabledCount: 0,
        runtimeRows: [{ id: 'global-prompt', path: 'include:root/global-prompt', name: 'dsh-global-prompt', enabled: true, phase: 'active' }],
      },
      {
        name: 'dsh-plugin-manager', origin: 'user', version: '0.1.0', self: true,
        toggleable: true, disabledCount: 0, runtimeRows: [],
      },
      {
        name: 'bad-bundle', origin: 'user', version: '1.0.0', self: false,
        toggleable: false, disabledCount: 0, runtimeRows: [],
      },
    ],
    layerless: ['plain-lib'],
    homeDisableIds: ['home-row'],
  }
  const api: PluginManagerApi = {
    async meta() { return meta },
    async profiles() { return ['web'] },
    async state() { return state },
    async install(input: InstallInput) {
      installCalls.push(input)
      return { kind: 'installed', packageName: 'new-plugin', previousSpec: null, newSpec: input.value, cleanup: null }
    },
    async uninstall(profile: string, packageName: string) {
      uninstallCalls.push([profile, packageName])
      return { removed: true }
    },
    async toggle(profile: string, packageName: string, enabled: boolean) {
      toggleCalls.push([profile, packageName, enabled])
      return { enabled, removed: null }
    },
    async stop() { stopCalls += 1; return { ok: true } },
    ...overrides,
  }
  return { ...api, installCalls, toggleCalls, uninstallCalls, get stopCalls() { return stopCalls } }
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('插件管理标签页 (seam 3 客户端)', () => {
  it('渲染 profile 选择器与卡片: 内置/用户徽标、只读提示、无 id 行提示、layerless 与机器级提示', async () => {
    render(<PluginManagerTab api={makeFakeApi()} />)
    expect(await screen.findByText('@deepseek-ai/dsh-base')).toBeTruthy()
    expect(screen.getByText('内置插件')).toBeTruthy()
    expect(screen.getAllByText('用户安装插件').length).toBe(3)
    expect(screen.getByText('只读')).toBeTruthy()
    expect(screen.getByText('含无 id 行, 无法开关, 请卸载')).toBeTruthy()
    expect(screen.getByText(/plain-lib/)).toBeTruthy()
    expect(screen.getByText(/机器级补丁层含 1 条禁用行/)).toBeTruthy()
  })

  it('内置插件无操作按钮; 用户插件有禁用与卸载', async () => {
    render(<PluginManagerTab api={makeFakeApi()} />)
    await screen.findByText('@deepseek-ai/dsh-base')
    const inboxCard = screen.getByTestId('bundle-@deepseek-ai/dsh-base')
    expect(inboxCard.querySelectorAll('button').length).toBe(1) // 只有展开按钮
    const userCard = screen.getByTestId('bundle-dsh-global-prompt')
    expect(userCard.textContent).toContain('禁用')
    expect(userCard.textContent).toContain('卸载')
  })

  it('禁用与启用调用 toggle 并刷新', async () => {
    const api = makeFakeApi()
    render(<PluginManagerTab api={api} />)
    await screen.findByText('@deepseek-ai/dsh-base')
    const userCard = screen.getByTestId('bundle-dsh-global-prompt')
    const disableButton = [...userCard.querySelectorAll('button')].find(button => button.textContent === '禁用')!
    fireEvent.click(disableButton)
    expect(api.toggleCalls).toEqual([['web', 'dsh-global-prompt', false]])
  })

  it('管理器自身没有禁用按钮, 卸载需要双重确认才调用', async () => {
    const api = makeFakeApi()
    render(<PluginManagerTab api={api} />)
    await screen.findByText('@deepseek-ai/dsh-base')
    const selfCard = screen.getByTestId('bundle-dsh-plugin-manager')
    expect(selfCard.textContent).not.toContain('禁用')
    const uninstallButton = [...selfCard.querySelectorAll('button')].find(button => button.textContent === '卸载')!
    fireEvent.click(uninstallButton)
    expect(api.uninstallCalls).toEqual([])
    fireEvent.click(screen.getByText('确认卸载管理器?'))
    expect(api.uninstallCalls).toEqual([])
    fireEvent.click(screen.getByText('再次确认卸载管理器?'))
    expect(api.uninstallCalls).toEqual([['web', 'dsh-plugin-manager']])
  })

  it('安装表单: 风险确认未勾选时禁用; 勾选后提交 registry 安装', async () => {
    const api = makeFakeApi()
    render(<PluginManagerTab api={api} />)
    await screen.findByText('@deepseek-ai/dsh-base')
    const input = screen.getByPlaceholderText(/dsh-global-prompt/)
    fireEvent.change(input, { target: { value: 'new-plugin@^1.0.0' } })
    const submit = screen.getByRole('button', { name: '安装' })
    expect((submit as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByLabelText(/我了解该插件代码将随 dsh 进程执行/))
    fireEvent.click(submit)
    expect(await screen.findByText(/已安装 new-plugin/)).toBeTruthy()
    expect(api.installCalls).toEqual([{ profile: 'web', kind: 'registry', value: 'new-plugin@^1.0.0' }])
  })

  it('本地目录来源提交 file 安装', async () => {
    const api = makeFakeApi()
    render(<PluginManagerTab api={api} />)
    await screen.findByText('@deepseek-ai/dsh-base')
    fireEvent.click(screen.getByRole('button', { name: '本地目录' }))
    fireEvent.change(screen.getByPlaceholderText('本地目录绝对路径'), { target: { value: 'E:\\plugins\\my-plugin' } })
    fireEvent.click(screen.getByLabelText(/我了解该插件代码将随 dsh 进程执行/))
    fireEvent.click(screen.getByRole('button', { name: '安装' }))
    expect(await screen.findByText(/已安装 new-plugin/)).toBeTruthy()
    expect(api.installCalls).toEqual([{ profile: 'web', kind: 'file', value: 'E:\\plugins\\my-plugin' }])
  })

  it('更新结果显示 stale 清理提示', async () => {
    const api = makeFakeApi({
      async install() {
        return {
          kind: 'updated', packageName: 'dsh-global-prompt', previousSpec: '^0.1.0', newSpec: '^0.2.0',
          cleanup: { removeIds: ['ghost'], staleIds: ['old-a'] },
        }
      },
    })
    render(<PluginManagerTab api={api} />)
    await screen.findByText('@deepseek-ai/dsh-base')
    fireEvent.change(screen.getByPlaceholderText(/dsh-global-prompt/), { target: { value: 'dsh-global-prompt@^0.2.0' } })
    fireEvent.click(screen.getByLabelText(/我了解该插件代码将随 dsh 进程执行/))
    fireEvent.click(screen.getByRole('button', { name: '安装' }))
    expect(await screen.findByText(/已更新 dsh-global-prompt: \^0.1.0 → \^0.2.0/)).toBeTruthy()
    expect(screen.getByText(/1 条旧禁用行保留, 重启后失效/)).toBeTruthy()
    expect(screen.getByText(/已清理 1 条失效禁用行/)).toBeTruthy()
  })

  it('restartPending 时显示待重启提示条, 停止按钮调用 stop', async () => {
    const api = makeFakeApi({
      async meta() {
        return {
          launch: { mode: 'source', restartCommands: ['cd E:\\repos\\dsh', 'pnpm dsh web'] },
          canStop: true, restartPending: true, selfName: 'dsh-plugin-manager',
        }
      },
    })
    render(<PluginManagerTab api={api} />)
    expect(await screen.findByTestId('restart-banner')).toBeTruthy()
    expect(screen.getByText(/cd E:\\repos\\dsh\s*\|\s*pnpm dsh web/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '停止 dsh' }))
    expect(api.stopCalls).toBe(1)
  })

  it('加载失败显示错误与重试', async () => {
    let fail = true
    const api = makeFakeApi({
      async state() {
        if (fail) throw new Error('boom')
        return (await makeFakeApi().state('web'))
      },
    })
    render(<PluginManagerTab api={api} />)
    expect(await screen.findByText('boom')).toBeTruthy()
    fail = false
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByText('@deepseek-ai/dsh-base')).toBeTruthy()
  })
})
