/**
 * 插件管理标签页: profile 切换、安装表单、bundle 卡片列表 (配置真相),
 * 待重启提示条与救援指引。视觉与交互对齐 harness 设置界面:
 * --dsw-* token、原语组件 (Button/Pill/StateDot/Input/Modal/RiskConfirmation)、
 * 风险确认弹窗、折叠卡片。
 */
import { useCallback, useEffect, useState, type ReactElement } from 'react'
import {
  Button, Input, Modal, Pill, RiskConfirmation, StateDot, writeClipboard,
  IconChevronDownOutline14, IconSearchOutline16,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { StateDotState } from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  BundleState, InstallResult, MetaPayload, PluginManagerApi, StatePayload,
} from './api'
import { readDroppedDirectory, type ImportFile } from './import-folder'
import type { PluginManagerLocaleKey } from './locales'
import css from './PluginManagerTab.module.css'

/** 标签页文案读取器 (注册面注入; 测试直接传字典)。 */
export type ManagerT = (key: PluginManagerLocaleKey) => string

export interface PluginManagerTabProps {
  api: PluginManagerApi
  t: ManagerT
  /** 原生目录选择器; 不可用 (无选择器后端) 时为 undefined, UI 隐藏按钮。 */
  pickDirectory?: () => Promise<string | null>
  /** 拖入目录读取器; 测试注入假实现, 默认走浏览器 FileSystemEntry 树。 */
  readDropped?: (items: DataTransferItemList) => Promise<ImportFile[]>
}

interface Notice {
  kind: 'error' | 'success'
  text: string
}

/** bundle 级状态点: 任一失败 → error; 有加载中 → ongoing; 全禁用 → warning; 有运行 → done。 */
function bundleDot(bundle: BundleState): StateDotState | null {
  if (bundle.runtimeRows.length === 0) return null
  const phases = bundle.runtimeRows.map(row => row.phase)
  if (phases.includes('failed')) return 'error'
  if (phases.includes('pending') || phases.includes('loading') || phases.includes('unloading')) return 'ongoing'
  if (phases.every(phase => phase === null)) return 'warning'
  return 'done'
}

const PHASE_KEY: Record<string, PluginManagerLocaleKey> = {
  pending: 'pending',
  loading: 'loadingPhase',
  active: 'active',
  failed: 'failed',
  unloading: 'unloading',
}

function fill(template: string, values: Record<string, string | number>): string {
  let out = template
  for (const [key, value] of Object.entries(values)) out = out.replace(`{${key}}`, String(value))
  return out
}

function BundleCard(props: {
  bundle: BundleState
  t: ManagerT
  onToggle: (bundle: BundleState, enabled: boolean) => void
  onUninstallRequest: (bundle: BundleState) => void
}): ReactElement {
  const { bundle, t, onToggle, onUninstallRequest } = props
  const [expanded, setExpanded] = useState(false)
  const [showAll, setShowAll] = useState(false)
  const disabled = bundle.disabledCount > 0
  const isUser = bundle.origin === 'user'
  const dot = bundleDot(bundle)
  const detailId = `pm-details-${bundle.name.replace(/[^a-zA-Z0-9]/g, '-')}`
  const visibleRows = showAll ? bundle.runtimeRows : bundle.runtimeRows.slice(0, 8)
  const activeCount = bundle.runtimeRows.filter(row => row.phase === 'active').length
  const failedCount = bundle.runtimeRows.filter(row => row.phase === 'failed').length

  return (
    <li className={css.card} data-testid={`bundle-${bundle.name}`} data-open={expanded ? 'true' : undefined}>
      <div className={css.cardRow}>
        <button
          type="button"
          className={css.header}
          aria-expanded={expanded}
          aria-controls={detailId}
          aria-label={`${bundle.name}${disabled ? `, ${fill(t('disabledRows'), { n: bundle.disabledCount })}` : ''}`}
          onClick={() => { setExpanded(!expanded) }}
        >
          <span className={css.leading}>
            <IconChevronDownOutline14 size={12} className={css.chevron} aria-hidden="true" />
            <span className={css.dotSlot}>{dot !== null && <StateDot state={dot} />}</span>
          </span>
          <span className={css.name} title={bundle.name}>{bundle.name}</span>
          {bundle.version !== null && <span className={css.version}>{bundle.version}</span>}
          {bundle.origin === 'inbox' && <Pill className={css.originPill}>{t('inbox')}</Pill>}
          {disabled && <Pill className={css.disabledPill}>{fill(t('disabledRows'), { n: bundle.disabledCount })}</Pill>}
        </button>
        <span className={css.actions}>
          {isUser && bundle.toggleable && (
            <Button
              variant="outline"
              size="sm"
              disabled={bundle.self}
              title={bundle.self ? t('selfDisableHint') : undefined}
              onClick={() => onToggle(bundle, disabled)}
            >
              {disabled ? t('enableAll') : t('disable')}
            </Button>
          )}
          {isUser && !bundle.self && !bundle.toggleable && (
            <span className={css.notice}>{t('notToggleable')}</span>
          )}
          {isUser && (
            <Button variant="outline" size="sm" className={css.uninstallButton} onClick={() => onUninstallRequest(bundle)}>
              {t('uninstall')}
            </Button>
          )}
          {!isUser && <span className={css.readOnly}>{t('readOnly')}</span>}
        </span>
      </div>
      {expanded && (
        <div className={css.details} id={detailId}>
          {bundle.runtimeRows.length === 0 && <div className={css.muted}>{t('noRuntimeRows')}</div>}
          {bundle.runtimeRows.length > 0 && (
            <div className={css.rowSummary}>
              {fill(t('rowSummary'), { n: bundle.runtimeRows.length, active: activeCount, disabled: bundle.disabledCount, failed: failedCount })}
            </div>
          )}
          {visibleRows.map(row => (
            <div key={row.id} className={css.row}>
              <StateDot state={row.phase === null ? 'warning' : (row.phase === 'failed' ? 'error' : (row.phase === 'active' ? 'done' : 'ongoing'))} size={8} />
              <code className={css.rowId}>{row.id}</code>
              {row.path !== row.id && <span className={css.muted}>{row.path}</span>}
              <span className={css.muted}>{row.name}</span>
              <span className={css.muted}>
                {row.phase === null ? t('unobserved') : t(PHASE_KEY[row.phase] ?? 'unobserved')}
              </span>
            </div>
          ))}
          {bundle.runtimeRows.length > 8 && (
            <button type="button" className={css.showMore} onClick={() => { setShowAll(!showAll) }}>
              {showAll ? t('showLess') : fill(t('showMore'), { n: bundle.runtimeRows.length })}
            </button>
          )}
        </div>
      )}
    </li>
  )
}

export function PluginManagerTab({ api, t, pickDirectory, readDropped }: PluginManagerTabProps): ReactElement {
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
  const [riskOpen, setRiskOpen] = useState(false)
  const [riskAccepted, setRiskAccepted] = useState(false)
  const [pendingImport, setPendingImport] = useState<ImportFile[] | null>(null)
  const [dragging, setDragging] = useState(false)
  const [uninstallTarget, setUninstallTarget] = useState<BundleState | null>(null)
  const [selfStage, setSelfStage] = useState<0 | 1 | 2>(0)
  const [selfAccepted, setSelfAccepted] = useState(false)
  const [copied, setCopied] = useState(false)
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

  const applyInstallResult = async (result: InstallResult): Promise<void> => {
    const messages: string[] = []
    if (result.kind === 'updated') {
      messages.push(fill(t('updated'), { name: result.packageName, from: result.previousSpec ?? '?', to: result.newSpec }))
      if ((result.cleanup?.staleIds.length ?? 0) > 0) {
        messages.push(fill(t('staleKept'), { n: result.cleanup!.staleIds.length }))
      }
      if ((result.cleanup?.removeIds.length ?? 0) > 0) {
        messages.push(fill(t('staleRemoved'), { n: result.cleanup!.removeIds.length }))
      }
    } else if (result.kind === 'installed') {
      messages.push(fill(t('installed'), { name: result.packageName, spec: result.newSpec }))
    } else {
      messages.push(fill(t('layerlessInstalled'), { name: result.packageName }))
    }
    setNotice({ kind: 'success', text: messages.join('; ') })
    await refresh(profile)
  }

  const install = async (): Promise<void> => {
    setRiskOpen(false)
    setBusy(true)
    setNotice(null)
    try {
      await applyInstallResult(await api.install({ profile, kind: sourceKind, value: sourceValue.trim() }))
      setSourceValue('')
    } catch (caught) {
      setNotice({ kind: 'error', text: caught instanceof Error ? caught.message : String(caught) })
    } finally {
      setBusy(false)
    }
  }

  /** 拖入导入: 风险确认后上传文件树, 宿主落盘并以 file: 安装。 */
  const importFromFolder = async (): Promise<void> => {
    const files = pendingImport
    setRiskOpen(false)
    setPendingImport(null)
    if (files === null) return
    setBusy(true)
    setNotice(null)
    try {
      await applyInstallResult(await api.importFolder(profile, files))
    } catch (caught) {
      setNotice({ kind: 'error', text: caught instanceof Error ? caught.message : String(caught) })
    } finally {
      setBusy(false)
    }
  }

  const pickFolder = async (): Promise<void> => {
    if (pickDirectory === undefined) return
    setNotice(null)
    try {
      const path = await pickDirectory()
      if (path !== null && path !== '') setSourceValue(path)
    } catch (caught) {
      setNotice({ kind: 'error', text: caught instanceof Error ? caught.message : String(caught) })
    }
  }

  const handleDrop = async (event: React.DragEvent): Promise<void> => {
    event.preventDefault()
    setDragging(false)
    const reader = readDropped ?? readDroppedDirectory
    try {
      const files = await reader(event.dataTransfer.items)
      if (files.length === 0) {
        setNotice({ kind: 'error', text: t('dropEmpty') })
        return
      }
      setPendingImport(files)
      setRiskAccepted(false)
      setRiskOpen(true)
    } catch (caught) {
      setNotice({ kind: 'error', text: caught instanceof Error ? caught.message : String(caught) })
    }
  }

  const toggle = async (bundle: BundleState, enabled: boolean): Promise<void> => {
    setBusy(true)
    setNotice(null)
    try {
      await api.toggle(profile, bundle.name, enabled)
      setNotice({ kind: 'success', text: fill(enabled ? t('toggleEnabled') : t('toggleDisabled'), { name: bundle.name }) })
      await refresh(profile)
    } catch (caught) {
      setNotice({ kind: 'error', text: caught instanceof Error ? caught.message : String(caught) })
    } finally {
      setBusy(false)
    }
  }

  const uninstall = async (bundle: BundleState): Promise<void> => {
    setUninstallTarget(null)
    setSelfStage(0)
    setSelfAccepted(false)
    setBusy(true)
    setNotice(null)
    try {
      await api.uninstall(profile, bundle.name)
      setNotice({ kind: 'success', text: fill(t('uninstallDone'), { name: bundle.name }) })
      await refresh(profile)
    } catch (caught) {
      setNotice({ kind: 'error', text: caught instanceof Error ? caught.message : String(caught) })
    } finally {
      setBusy(false)
    }
  }

  const requestUninstall = (bundle: BundleState): void => {
    if (bundle.self) { setSelfStage(1); setUninstallTarget(bundle); return }
    setUninstallTarget(bundle)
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
    await writeClipboard(meta.launch.restartCommands.join('\n')).catch(() => {})
    setCopied(true)
    setTimeout(() => { setCopied(false) }, 1500)
  }

  const sourcePlaceholder = sourceKind === 'registry' ? t('sourcePlaceholderRegistry') : t('sourcePlaceholderFile')
  const canSubmit = !busy && sourceValue.trim() !== ''

  return (
    <div className={css.section} aria-busy={loading} data-testid="plugin-manager-tab">
      {meta?.restartPending === true && (
        <div className={css.banner} data-testid="restart-banner" role="status">
          <div className={css.bannerTitle}>{t('restartBanner')}</div>
          <div className={css.bannerStep}>
            <span>{t('restartStepStop')}</span>
            {meta.canStop && <Button size="sm" variant="outline" onClick={() => void stopDsh()}>{t('stopDsh')}</Button>}
          </div>
          <div className={css.bannerStep}>
            <span>{t('restartStepRun')}</span>
          </div>
          <div className={css.commandBlock}>
            <pre className={css.commandLines} data-testid="restart-commands"><code>{meta.launch.restartCommands.join('\n')}</code></pre>
            <Button size="sm" onClick={() => void copyCommands()}>{copied ? t('copied') : t('copyCommands')}</Button>
          </div>
          <div className={css.bannerStep}>
            <span>{t('restartStepRefresh')}</span>
          </div>
        </div>
      )}

      <div
        className={`${css.installForm} ${sourceKind === 'file' ? css.dropZone : ''} ${dragging ? css.dragging : ''}`}
        data-testid="install-form"
        onDragOver={sourceKind === 'file' ? (event) => { event.preventDefault(); setDragging(true) } : undefined}
        onDragLeave={sourceKind === 'file' ? () => { setDragging(false) } : undefined}
        onDrop={sourceKind === 'file' ? event => void handleDrop(event) : undefined}
      >
        <h3>{t('installHeading')}</h3>
        <div className={css.fieldRow}>
          <span className={css.fieldLabel}>{t('installTarget')}</span>
          {profiles.map(name => (
            <Pill key={name} active={name === profile} onClick={() => selectProfile(name)}>{name}</Pill>
          ))}
        </div>
        <div className={css.fieldRow}>
          <span className={css.fieldLabel}>{t('sourceLabel')}</span>
          <Pill active={sourceKind === 'registry'} onClick={() => setSourceKind('registry')}>{t('sourceRegistry')}</Pill>
          <Pill active={sourceKind === 'file'} onClick={() => setSourceKind('file')}>{t('sourceFile')}</Pill>
        </div>
        <div className={css.installRow}>
          <Input
            icon={<IconSearchOutline16 aria-hidden="true" />}
            value={sourceValue}
            placeholder={sourcePlaceholder}
            aria-label={sourcePlaceholder}
            disabled={busy}
            onChange={event => setSourceValue(event.currentTarget.value)}
          />
          {sourceKind === 'file' && pickDirectory !== undefined && (
            <Button size="md" onClick={() => void pickFolder()}>{t('pickFolder')}</Button>
          )}
          <Button variant="primary" disabled={!canSubmit} onClick={() => { setPendingImport(null); setRiskAccepted(false); setRiskOpen(true) }}>
            {busy ? t('installing') : t('install')}
          </Button>
        </div>
        {sourceKind === 'file' && <span className={css.dropHint}>{t('dropHint')}</span>}
      </div>

      <div className={css.catalogHeading}>
        <h3>{t('tab')}</h3>
        {state !== null && <span>{state.bundles.length}</span>}
      </div>

      <div className={css.profileRow} data-testid="profile-select">
        <span className={css.profileLabel}>{t('profile')}</span>
        {profiles.map(name => (
          <Pill key={name} active={name === profile} onClick={() => selectProfile(name)}>{name}</Pill>
        ))}
      </div>

      {notice !== null && <p className={notice.kind === 'error' ? css.noticeError : css.noticeSuccess} role="status">{notice.text}</p>}

      <RiskConfirmation
        open={riskOpen}
        title={pendingImport !== null
          ? `${t('riskTitle')} (${pendingImport[0]!.path.split('/')[0] ?? ''})`
          : t('riskTitle')}
        description={t('riskDescription')}
        acknowledgeLabel={t('riskAcknowledge')}
        cancelLabel={t('cancel')}
        confirmLabel={t('confirmInstall')}
        acknowledged={riskAccepted}
        disabled={busy}
        onAcknowledgedChange={setRiskAccepted}
        onCancel={() => { setRiskOpen(false); setPendingImport(null) }}
        onConfirm={() => {
          if (pendingImport !== null) void importFromFolder()
          else void install()
        }}
      />

      <Modal
        open={uninstallTarget !== null && !uninstallTarget.self}
        onClose={() => { setUninstallTarget(null) }}
        title={uninstallTarget === null ? t('uninstall') : fill(t('uninstallTitle'), { name: uninstallTarget.name })}
        closeLabel={t('cancel')}
        description={t('uninstallDescription')}
        footer={(
          <>
            <Button variant="outline" onClick={() => { setUninstallTarget(null) }}>{t('cancel')}</Button>
            <Button variant="primary" onClick={() => uninstallTarget !== null && void uninstall(uninstallTarget)}>
              {t('confirmUninstall')}
            </Button>
          </>
        )}
      />

      <Modal
        open={selfStage === 1}
        onClose={() => { setSelfStage(0); setUninstallTarget(null) }}
        title={t('selfUninstallTitle')}
        closeLabel={t('cancel')}
        description={t('selfUninstallDescription')}
        footer={(
          <>
            <Button variant="outline" onClick={() => { setSelfStage(0); setUninstallTarget(null) }}>{t('cancel')}</Button>
            <Button variant="primary" onClick={() => { setSelfStage(2) }}>{t('uninstall')}</Button>
          </>
        )}
      />

      <RiskConfirmation
        open={selfStage === 2}
        title={t('selfUninstallTitle')}
        description={fill(t('selfUninstallCommand'), { profile })}
        acknowledgeLabel={t('selfAcknowledge')}
        cancelLabel={t('cancel')}
        confirmLabel={t('confirmUninstall')}
        acknowledged={selfAccepted}
        disabled={busy}
        onAcknowledgedChange={setSelfAccepted}
        onCancel={() => { setSelfStage(0); setUninstallTarget(null) }}
        onConfirm={() => uninstallTarget !== null && void uninstall(uninstallTarget)}
      />

      {error !== null && (
        <div className={css.failure} role="alert">
          <p>{t('error')} {error}</p>
          <Button size="sm" onClick={() => void refresh(profile)}>{t('retry')}</Button>
        </div>
      )}

      {loading && <p className={css.status}>{t('loading')}</p>}

      {state !== null && !loading && (
        <>
          {state.bundles.length === 0 && <p className={css.status}>{t('empty')}</p>}
          <ul className={css.cards}>
            {state.bundles.map(bundle => (
              <BundleCard
                key={bundle.name}
                bundle={bundle}
                t={t}
                onToggle={bundle => void toggle(bundle, bundle.disabledCount > 0)}
                onUninstallRequest={requestUninstall}
              />
            ))}
          </ul>
          {state.layerless.length > 0 && (
            <p className={css.status} data-testid="layerless">
              {fill(t('layerless'), { names: state.layerless.join(', ') })}
            </p>
          )}
          {state.homeDisableIds.length > 0 && (
            <p className={css.status} data-testid="home-rows">
              {fill(t('homeRows'), { n: state.homeDisableIds.length, ids: state.homeDisableIds.join(', ') })}
            </p>
          )}
        </>
      )}

      <button type="button" className={css.rescueToggle} onClick={() => { setShowRescue(!showRescue) }}>
        {showRescue ? t('collapseRescue') : t('rescue')}
      </button>
      {showRescue && (
        <div className={css.rescue} data-testid="rescue-guide">
          <p>{t('rescueBody')}</p>
          <pre>{fill(t('rescueCommand'), { profile })}</pre>
          <p>{t('rescueManual')}</p>
        </div>
      )}
    </div>
  )
}
