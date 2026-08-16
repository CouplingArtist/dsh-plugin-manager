/**
 * 插件管理标签页: profile 选择器、安装表单、bundle 卡片列表 (配置真相),
 * 待重启提示条与救援指引。API 以 prop 注入, 便于测试。
 */
import { useCallback, useEffect, useState, type ReactElement } from 'react'
import type {
  BundleState, InstallResult, MetaPayload, PluginManagerApi, StatePayload,
} from './api'
import css from './PluginManagerTab.module.css'

export interface PluginManagerTabProps {
  api: PluginManagerApi
}

interface Notice {
  kind: 'info' | 'error' | 'success'
  text: string
}

/** 阶段徽标文案。 */
const PHASE_LABEL: Record<string, string> = {
  pending: '待加载',
  loading: '加载中',
  active: '运行中',
  failed: '失败',
  unloading: '卸载中',
}

function BundleCard(props: {
  bundle: BundleState
  onToggle: (bundle: BundleState, enabled: boolean) => void
  onUninstall: (bundle: BundleState) => void
}): ReactElement {
  const { bundle, onToggle, onUninstall } = props
  const [expanded, setExpanded] = useState(false)
  const [confirmUninstall, setConfirmUninstall] = useState(false)
  const [confirmSelf, setConfirmSelf] = useState(false)
  const disabled = bundle.disabledCount > 0
  const isUser = bundle.origin === 'user'

  const uninstallSteps = (): void => {
    if (bundle.self) {
      if (!confirmUninstall) { setConfirmUninstall(true); return }
      if (!confirmSelf) { setConfirmSelf(true); return }
    } else if (!confirmUninstall) {
      setConfirmUninstall(true)
      return
    }
    onUninstall(bundle)
    setConfirmUninstall(false)
    setConfirmSelf(false)
  }

  return (
    <div className={css.card} data-testid={`bundle-${bundle.name}`}>
      <div className={css.cardHeader}>
        <button type="button" className={css.expander} onClick={() => setExpanded(value => !value)} aria-expanded={expanded}>
          {expanded ? '▾' : '▸'}
        </button>
        <span className={css.name}>{bundle.name}</span>
        {bundle.version !== null && <span className={css.version}>{bundle.version}</span>}
        <span className={bundle.origin === 'inbox' ? css.badgeInbox : css.badgeUser}>
          {bundle.origin === 'inbox' ? '内置插件' : '用户安装插件'}
        </span>
        {disabled && <span className={css.badgeDisabled}>已禁用 {bundle.disabledCount} 行</span>}
        <span className={css.actions}>
          {isUser && !bundle.self && bundle.toggleable && (
            <button type="button" className={css.action} onClick={() => onToggle(bundle, disabled)}>
              {disabled ? '启用全部行' : '禁用'}
            </button>
          )}
          {isUser && !bundle.self && !bundle.toggleable && (
            <span className={css.notice}>含无 id 行, 无法开关, 请卸载</span>
          )}
          {isUser && (
            <button type="button" className={css.actionDanger} onClick={uninstallSteps}>
              {bundle.self
                ? (confirmSelf ? '再次确认卸载管理器?' : (confirmUninstall ? '确认卸载管理器?' : '卸载'))
                : (confirmUninstall ? '确认卸载?' : '卸载')}
            </button>
          )}
          {!isUser && <span className={css.notice}>只读</span>}
        </span>
      </div>
      {confirmSelf && (
        <div className={css.warn}>
          卸载管理器自身会在下次启动后移除管理界面; 恢复命令: dsh plugin --profile &lt;profile&gt; add dsh-plugin-manager
        </div>
      )}
      {expanded && (
        <div className={css.details}>
          {bundle.runtimeRows.length === 0 && <div className={css.muted}>本进程暂无该插件的运行行</div>}
          {bundle.runtimeRows.map(row => (
            <div key={row.id} className={css.row}>
              <span className={css.rowId}>{row.id}</span>
              {row.path !== row.id && <span className={css.muted}>{row.path}</span>}
              <span className={css.muted}>{row.name}</span>
              <span className={row.enabled ? css.dotActive : css.dotDisabled} />
              <span className={css.muted}>{row.phase === null ? '未挂载' : PHASE_LABEL[row.phase] ?? row.phase}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export function PluginManagerTab({ api }: PluginManagerTabProps): ReactElement {
  const [profiles, setProfiles] = useState<string[]>([])
  const [profile, setProfile] = useState<string>('web')
  const [state, setState] = useState<StatePayload | null>(null)
  const [meta, setMeta] = useState<MetaPayload | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<Notice | null>(null)
  const [busy, setBusy] = useState(false)
  const [sourceKind, setSourceKind] = useState<'registry' | 'file'>('registry')
  const [sourceValue, setSourceValue] = useState('')
  const [riskAccepted, setRiskAccepted] = useState(false)
  const [showRescue, setShowRescue] = useState(false)

  const refresh = useCallback(async (selected: string) => {
    setLoading(true)
    setError(null)
    try {
      const [nextMeta, nextState, nextProfiles] = await Promise.all([
        api.meta(), api.state(selected), api.profiles(),
      ])
      setMeta(nextMeta)
      setState(nextState)
      setProfiles(nextProfiles)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setLoading(false)
    }
  }, [api])

  useEffect(() => {
    void api.profiles().then((names) => {
      setProfiles(names)
      const initial = names.includes('web') ? 'web' : (names[0] ?? 'web')
      setProfile(initial)
      void refresh(initial)
    }).catch((caught: unknown) => {
      setError(caught instanceof Error ? caught.message : String(caught))
      setLoading(false)
    })
  }, [api, refresh])

  const selectProfile = (name: string): void => {
    setProfile(name)
    setNotice(null)
    void refresh(name)
  }

  const install = async (): Promise<void> => {
    setBusy(true)
    setNotice(null)
    try {
      const result = await api.install({ profile, kind: sourceKind, value: sourceValue.trim() })
      const messages: string[] = []
      if (result.kind === 'updated') {
        messages.push(`已更新 ${result.packageName}: ${result.previousSpec ?? '?'} → ${result.newSpec}; 下次启动生效`)
        if ((result.cleanup?.staleIds.length ?? 0) > 0) {
          messages.push(`${result.cleanup!.staleIds.length} 条旧禁用行保留, 重启后失效`)
        }
        if ((result.cleanup?.removeIds.length ?? 0) > 0) {
          messages.push(`已清理 ${result.cleanup!.removeIds.length} 条失效禁用行`)
        }
      } else if (result.kind === 'installed') {
        messages.push(`已安装 ${result.packageName} (${result.newSpec}); 下次启动生效`)
      } else {
        messages.push(`${result.packageName} 已装为普通依赖, 未成为插件层 (未声明 dsh.bundle)`)
      }
      setNotice({ kind: 'success', text: messages.join('; ') })
      setSourceValue('')
      setRiskAccepted(false)
      await refresh(profile)
    } catch (caught) {
      setNotice({ kind: 'error', text: caught instanceof Error ? caught.message : String(caught) })
    } finally {
      setBusy(false)
    }
  }

  const toggle = async (bundle: BundleState, enabled: boolean): Promise<void> => {
    setBusy(true)
    setNotice(null)
    try {
      await api.toggle(profile, bundle.name, enabled)
      setNotice({ kind: 'success', text: enabled ? `${bundle.name} 已启用全部行 (即时生效)` : `${bundle.name} 已禁用 (即时生效)` })
      await refresh(profile)
    } catch (caught) {
      setNotice({ kind: 'error', text: caught instanceof Error ? caught.message : String(caught) })
    } finally {
      setBusy(false)
    }
  }

  const uninstall = async (bundle: BundleState): Promise<void> => {
    setBusy(true)
    setNotice(null)
    try {
      await api.uninstall(profile, bundle.name)
      setNotice({ kind: 'success', text: `${bundle.name} 已卸载; 下次启动生效 (当前进程仍挂载)` })
      await refresh(profile)
    } catch (caught) {
      setNotice({ kind: 'error', text: caught instanceof Error ? caught.message : String(caught) })
    } finally {
      setBusy(false)
    }
  }

  const stopDsh = async (): Promise<void> => {
    try {
      await api.stop()
    } catch (caught) {
      setNotice({ kind: 'error', text: caught instanceof Error ? caught.message : String(caught) })
    }
  }

  const copyCommands = async (): Promise<void> => {
    if (meta === null) return
    await navigator.clipboard?.writeText(meta.launch.restartCommands.join('\n')).catch(() => {})
  }

  const canSubmit = !busy && sourceValue.trim() !== '' && riskAccepted

  return (
    <div className={css.tab} data-testid="plugin-manager-tab">
      {meta?.restartPending === true && (
        <div className={css.banner} data-testid="restart-banner">
          <span>安装/卸载已写入, 重启 dsh 后生效。</span>
          <span className={css.commands}>{meta.launch.restartCommands.join('  |  ')}</span>
          <button type="button" className={css.action} onClick={copyCommands}>复制命令</button>
          {meta.canStop && (
            <button type="button" className={css.actionDanger} onClick={() => void stopDsh()}>停止 dsh</button>
          )}
        </div>
      )}

      <div className={css.toolbar}>
        <label className={css.muted}>profile</label>
        <select value={profile} onChange={event => selectProfile(event.target.value)} data-testid="profile-select">
          {profiles.map(name => <option key={name} value={name}>{name}</option>)}
        </select>
      </div>

      {notice !== null && <div className={notice.kind === 'error' ? css.error : css.success} role="status">{notice.text}</div>}

      <div className={css.installForm} data-testid="install-form">
        <div className={css.sourceSwitch}>
          <button type="button" className={sourceKind === 'registry' ? css.active : css.action} onClick={() => setSourceKind('registry')}>npm 包名</button>
          <button type="button" className={sourceKind === 'file' ? css.active : css.action} onClick={() => setSourceKind('file')}>本地目录</button>
        </div>
        <input
          className={css.input}
          value={sourceValue}
          placeholder={sourceKind === 'registry' ? '例如 dsh-global-prompt 或 @scope/pkg@^1.0.0' : '本地目录绝对路径'}
          onChange={event => setSourceValue(event.target.value)}
          disabled={busy}
        />
        <label className={css.risk}>
          <input type="checkbox" checked={riskAccepted} onChange={event => setRiskAccepted(event.target.checked)} disabled={busy} />
          我了解该插件代码将随 dsh 进程执行, 仅安装我信任的来源
        </label>
        <button type="button" className={css.actionPrimary} disabled={!canSubmit} onClick={() => void install()}>
          {busy ? '执行中…' : '安装'}
        </button>
      </div>

      {error !== null && (
        <div className={css.error} role="alert">
          {error}
          <button type="button" className={css.action} onClick={() => void refresh(profile)}>重试</button>
        </div>
      )}

      {loading && <div className={css.muted}>加载中…</div>}

      {state !== null && !loading && (
        <div className={css.bundles}>
          {state.bundles.map(bundle => (
            <BundleCard key={bundle.name} bundle={bundle} onToggle={bundle => void toggle(bundle, bundle.disabledCount > 0)} onUninstall={bundle => void uninstall(bundle)} />
          ))}
          {state.bundles.length === 0 && <div className={css.muted}>该 profile 还没有任何插件</div>}
          {state.layerless.length > 0 && (
            <div className={css.layerless} data-testid="layerless">
              <div className={css.muted}>已装依赖但未成为插件层 (未声明 dsh.bundle): {state.layerless.join(', ')}</div>
            </div>
          )}
          {state.homeDisableIds.length > 0 && (
            <div className={css.muted} data-testid="home-rows">
              机器级补丁层含 {state.homeDisableIds.length} 条禁用行 (只读): {state.homeDisableIds.join(', ')}
            </div>
          )}
        </div>
      )}

      <button type="button" className={css.action} onClick={() => setShowRescue(value => !value)}>
        {showRescue ? '收起救援指引' : '救援指引'}
      </button>
      {showRescue && (
        <div className={css.rescue} data-testid="rescue-guide">
          <p>若某个插件导致 dsh 启动失败 (界面打不开), 在终端执行:</p>
          <pre>{`dsh plugin --profile ${profile} remove <包名>`}</pre>
          <p>或直接编辑 $DSH_HOME/profiles/&lt;profile&gt;/package.json, 从 dsh.profile.bundles 与 dependencies 移除该包。</p>
        </div>
      )}
    </div>
  )
}
