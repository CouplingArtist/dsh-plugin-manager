// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { InstallInput, MetaPayload, PluginManagerApi, StatePayload } from '../src/client/api'
import type { ImportFile } from '../src/client/import-folder'
import { PluginManagerTab, type ManagerT } from '../src/client/PluginManagerTab'
import { zh } from '../src/client/locales'

const t: ManagerT = key => zh[key] ?? key

/** 可控的 fake API: 记录调用, 返回夹具数据。 */
interface FakeApi extends PluginManagerApi {
  installCalls: InstallInput[]
  importCalls: Array<[string, ImportFile[]]>
  toggleCalls: Array<[string, string, boolean]>
  uninstallCalls: Array<[string, string]>
  stopCalls: number
}

function makeFakeApi(overrides: Partial<PluginManagerApi> = {}): FakeApi {
  const installCalls: InstallInput[] = []
  const importCalls: Array<[string, ImportFile[]]> = []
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
        runtimeRows: [{ id: 'base-row', path: 'include:base-row', name: '@deepseek-ai/dsh-base', enabled: true, phase: 'active' }],
      },
      {
        name: 'dsh-global-prompt', origin: 'user', version: '0.1.0', self: false,
        toggleable: true, disabledCount: 0,
        runtimeRows: [{ id: 'global-prompt', path: 'include:global-prompt', name: 'dsh-global-prompt', enabled: true, phase: 'active' }],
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
    async profiles() { return ['web', 'headless'] },
    async state() { return state },
    async install(input: InstallInput) {
      installCalls.push(input)
      return { kind: 'installed', packageName: 'new-plugin', previousSpec: null, newSpec: input.value, cleanup: null }
    },
    async importFolder(profile: string, files: ImportFile[]) {
      importCalls.push([profile, files])
      return { kind: 'installed', packageName: 'dropped-plugin', previousSpec: null, newSpec: `file:<imported ${files.length} files>`, cleanup: null }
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
  return { ...api, installCalls, importCalls, toggleCalls, uninstallCalls, get stopCalls() { return stopCalls } }
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('插件管理标签页 (seam 3 客户端)', () => {
  it('渲染安装区 (含目标 profile)、profile 切换、卡片徽标、只读提示、无 id 行提示、layerless 与机器级提示', async () => {
    render(<PluginManagerTab api={makeFakeApi()} t={t} />)
    expect(await screen.findByText('@deepseek-ai/dsh-base')).toBeTruthy()
    expect(screen.getByText('安装插件')).toBeTruthy()
    expect(screen.getByText('安装到 profile:')).toBeTruthy()
    expect(screen.getByText('安装方式:')).toBeTruthy()
    expect(screen.getByText('插件管理')).toBeTruthy()
    expect(screen.getByText('内置')).toBeTruthy()
    expect(screen.queryByText('用户安装插件')).toBeNull()
    expect(screen.getByText('只读')).toBeTruthy()
    expect(screen.getByText('含无 id 行, 无法开关, 请卸载')).toBeTruthy()
    expect(screen.getByText(/plain-lib/)).toBeTruthy()
    expect(screen.getByText(/机器级补丁层含 1 条禁用行/)).toBeTruthy()
    // 安装表单与插件管理区各有一个 profile 切换器, 共享同一选中项。
    expect(screen.getAllByRole('button', { name: 'headless' }).length).toBe(2)
  })

  it('内置插件无操作按钮; 用户插件有禁用与卸载; 管理器自身的禁用按钮禁用不可点', async () => {
    const api = makeFakeApi()
    render(<PluginManagerTab api={api} t={t} />)
    await screen.findByText('@deepseek-ai/dsh-base')
    const inboxCard = screen.getByTestId('bundle-@deepseek-ai/dsh-base')
    expect(within(inboxCard).queryByText('禁用')).toBeNull()
    expect(within(inboxCard).queryByText('卸载')).toBeNull()
    const userCard = screen.getByTestId('bundle-dsh-global-prompt')
    expect(within(userCard).getByText('禁用')).toBeTruthy()
    expect(within(userCard).getByText('卸载')).toBeTruthy()
    const selfCard = screen.getByTestId('bundle-dsh-plugin-manager')
    const selfDisable = within(selfCard).getByRole('button', { name: '禁用' })
    expect((selfDisable as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(selfDisable)
    expect(api.toggleCalls).toEqual([])
  })

  it('禁用调用 toggle 并显示即时生效提示', async () => {
    const api = makeFakeApi()
    render(<PluginManagerTab api={api} t={t} />)
    await screen.findByText('@deepseek-ai/dsh-base')
    fireEvent.click(within(screen.getByTestId('bundle-dsh-global-prompt')).getByText('禁用'))
    expect(api.toggleCalls).toEqual([['web', 'dsh-global-prompt', false]])
    expect(await screen.findByText('dsh-global-prompt 已禁用 (即时生效)')).toBeTruthy()
  })

  it('安装流程: 空输入禁用按钮; 点击安装弹出风险确认; 勾选后确认才调用 api', async () => {
    const api = makeFakeApi()
    render(<PluginManagerTab api={api} t={t} />)
    await screen.findByText('@deepseek-ai/dsh-base')
    const submit = screen.getByRole('button', { name: '安装' })
    expect((submit as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(screen.getByPlaceholderText(/dsh-global-prompt/), { target: { value: 'new-plugin@^1.0.0' } })
    fireEvent.click(screen.getByRole('button', { name: '安装' }))
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByText(/插件代码将随 dsh 进程执行/)).toBeTruthy()
    expect(api.installCalls).toEqual([])
    fireEvent.click(within(dialog).getByLabelText(/我了解该代码将随 dsh 进程执行/))
    fireEvent.click(within(dialog).getByRole('button', { name: '确认安装' }))
    expect(api.installCalls).toEqual([{ profile: 'web', kind: 'registry', value: 'new-plugin@^1.0.0' }])
    expect(await screen.findByText(/已安装 new-plugin/)).toBeTruthy()
  })

  it('本地目录来源提交 file 安装', async () => {
    const api = makeFakeApi()
    render(<PluginManagerTab api={api} t={t} />)
    await screen.findByText('@deepseek-ai/dsh-base')
    fireEvent.click(screen.getByRole('button', { name: '本地目录' }))
    fireEvent.change(screen.getByPlaceholderText('本地目录绝对路径'), { target: { value: 'E:\\plugins\\my-plugin' } })
    fireEvent.click(screen.getByRole('button', { name: '安装' }))
    const dialog = screen.getByRole('dialog')
    fireEvent.click(within(dialog).getByLabelText(/我了解该代码将随 dsh 进程执行/))
    fireEvent.click(within(dialog).getByRole('button', { name: '确认安装' }))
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
    render(<PluginManagerTab api={api} t={t} />)
    await screen.findByText('@deepseek-ai/dsh-base')
    fireEvent.change(screen.getByPlaceholderText(/dsh-global-prompt/), { target: { value: 'dsh-global-prompt@^0.2.0' } })
    fireEvent.click(screen.getByRole('button', { name: '安装' }))
    const dialog = screen.getByRole('dialog')
    fireEvent.click(within(dialog).getByLabelText(/我了解该代码将随 dsh 进程执行/))
    fireEvent.click(within(dialog).getByRole('button', { name: '确认安装' }))
    expect(await screen.findByText(/已更新 dsh-global-prompt: \^0.1.0 → \^0.2.0/)).toBeTruthy()
    expect(screen.getByText(/1 条旧禁用行保留, 重启后失效/)).toBeTruthy()
    expect(screen.getByText(/已清理 1 条失效禁用行/)).toBeTruthy()
  })

  it('卸载普通插件: 弹窗确认后才调用; 卸载自己: 两段确认', async () => {
    const api = makeFakeApi()
    render(<PluginManagerTab api={api} t={t} />)
    await screen.findByText('@deepseek-ai/dsh-base')
    fireEvent.click(within(screen.getByTestId('bundle-dsh-global-prompt')).getByText('卸载'))
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByText('卸载 dsh-global-prompt')).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: '确认卸载' }))
    expect(api.uninstallCalls).toEqual([['web', 'dsh-global-prompt']])

    fireEvent.click(within(screen.getByTestId('bundle-dsh-plugin-manager')).getByText('卸载'))
    const selfDialog = screen.getByRole('dialog')
    expect(within(selfDialog).getByText('卸载管理器')).toBeTruthy()
    expect(api.uninstallCalls).toHaveLength(1)
    fireEvent.click(within(selfDialog).getByRole('button', { name: '卸载' }))
    const riskDialog = screen.getByRole('dialog')
    expect(within(riskDialog).getByText(/恢复命令: dsh plugin --profile web add dsh-plugin-manager/)).toBeTruthy()
    fireEvent.click(within(riskDialog).getByLabelText(/我了解卸载后管理界面会消失/))
    // 上一次卸载的 busy 尚未复位时确认按钮暂时禁用; 等待其可用后再点击。
    const confirmButton = within(riskDialog).getByRole('button', { name: '确认卸载' })
    await waitFor(() => expect((confirmButton as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(confirmButton)
    expect(api.uninstallCalls).toEqual([['web', 'dsh-global-prompt'], ['web', 'dsh-plugin-manager']])
  })

  it('restartPending 时显示待重启提示条, 停止按钮调用 stop, 复制按钮写入剪贴板', async () => {
    const api = makeFakeApi({
      async meta() {
        return {
          launch: { mode: 'source', restartCommands: ['cd E:\\repos\\dsh', 'pnpm dsh web'] },
          canStop: true, restartPending: true, selfName: 'dsh-plugin-manager',
        }
      },
    })
    render(<PluginManagerTab api={api} t={t} />)
    expect(await screen.findByTestId('restart-banner')).toBeTruthy()
    expect(screen.getByText('已写入安装/卸载变更, 重启 dsh 后生效')).toBeTruthy()
    expect(screen.getByText(/第 1 步: 停止当前 dsh/)).toBeTruthy()
    expect(screen.getByText(/第 2 步: 重新启动 dsh/)).toBeTruthy()
    expect(screen.getByText(/第 3 步: 刷新当前页面 —— 按 F5/)).toBeTruthy()
    // 两条命令在同一个代码块内分两行展示。
    const block = screen.getByTestId('restart-commands')
    expect(block.textContent).toBe('cd E:\\repos\\dsh\npnpm dsh web')
    fireEvent.click(screen.getByRole('button', { name: '停止 dsh' }))
    expect(api.stopCalls).toBe(1)
    fireEvent.click(screen.getByRole('button', { name: '复制命令' }))
    expect(await screen.findByText('已复制')).toBeTruthy()
  })

  it('加载失败显示错误与重试', async () => {
    let fail = true
    const api = makeFakeApi({
      async state() {
        if (fail) throw new Error('boom')
        return (await makeFakeApi().state('web'))
      },
    })
    render(<PluginManagerTab api={api} t={t} />)
    expect(await screen.findByText(/boom/)).toBeTruthy()
    fail = false
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByText('@deepseek-ai/dsh-base')).toBeTruthy()
  })

  it('卡片展开显示行摘要与运行行, 超过 8 行可展开全部', async () => {
    const manyRows = Array.from({ length: 10 }, (_, i) => ({
      id: `row-${i}`, path: `include:row-${i}`, name: `pkg-${i}`, enabled: true, phase: 'active' as const,
    }))
    const api = makeFakeApi({
      async state() {
        const base = await makeFakeApi().state('web')
        base.bundles = [{ ...base.bundles[0]!, name: 'many-plugin', origin: 'user', self: false, toggleable: true, disabledCount: 0, runtimeRows: manyRows }]
        return base
      },
    })
    render(<PluginManagerTab api={api} t={t} />)
    const header = await screen.findByRole('button', { name: /^many-plugin/ })
    fireEvent.click(header)
    expect(screen.getByText(/共 10 行: 10 运行中, 0 已禁用, 0 失败/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '显示全部 10 行' }))
    expect(screen.getByText('收起行列表')).toBeTruthy()
  })

  it('本地目录模式显示选择文件夹按钮与拖入提示; 选择后回填输入框', async () => {
    const pickDirectory = vi.fn(async () => 'E:\\plugins\\my-plugin')
    render(<PluginManagerTab api={makeFakeApi()} t={t} pickDirectory={pickDirectory} />)
    await screen.findByText('@deepseek-ai/dsh-base')
    expect(screen.queryByRole('button', { name: '选择文件夹…' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '本地目录' }))
    expect(screen.getByText('或将插件文件夹拖入此处')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '选择文件夹…' }))
    await waitFor(() => {
      expect((screen.getByPlaceholderText('本地目录绝对路径') as HTMLInputElement).value).toBe('E:\\plugins\\my-plugin')
    })
  })

  it('拖入文件夹: 弹出风险确认, 确认后调用 importFolder 并显示安装结果', async () => {
    const api = makeFakeApi()
    const readDropped = vi.fn(async () => [
      { path: 'my-plugin/package.json', content: '{"name":"my-plugin"}' },
    ])
    render(<PluginManagerTab api={api} t={t} readDropped={readDropped} />)
    await screen.findByText('@deepseek-ai/dsh-base')
    fireEvent.click(screen.getByRole('button', { name: '本地目录' }))
    const form = screen.getByTestId('install-form')
    fireEvent.drop(form, { dataTransfer: { items: [] } })
    expect(await screen.findByRole('dialog')).toBeTruthy()
    expect(api.importCalls).toEqual([])
    const dialog = screen.getByRole('dialog')
    expect(dialog.getAttribute('aria-label')).toBe('安装插件 (my-plugin)')
    fireEvent.click(within(dialog).getByLabelText(/我了解该代码将随 dsh 进程执行/))
    fireEvent.click(within(dialog).getByRole('button', { name: '确认安装' }))
    expect(api.importCalls).toEqual([['web', [{ path: 'my-plugin/package.json', content: '{"name":"my-plugin"}' }]]])
    expect(await screen.findByText(/已安装 dropped-plugin/)).toBeTruthy()
  })
})
