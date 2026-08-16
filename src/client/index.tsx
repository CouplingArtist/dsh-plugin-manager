/**
 * dsh-plugin-manager client half: registers the 插件管理 tab into the Plugins
 * settings section (`settings.plugins.tab`, declared by the shipped
 * ui-settings-plugins plugin). `slots.inject` defers registration until that
 * declaration exists; the tab copy follows the section's locale conventions.
 */
import { createHttpApi } from './api'
import { PluginManagerTab } from './PluginManagerTab'
import { en, zh } from './locales'

export const name = 'plugin-manager'

/** Dictionary namespace owned by this plugin (the tab slot locale). */
export const NS = 'settings.pluginManager'

export const inject = ['slots', 'locale', 'connection']

/** 本插件关心的宿主服务子集 (结构性契约, 不依赖 @deepseek-ai/* 值导入)。 */
export interface LocaleService {
  bind(namespace: string): (key: string) => string
  register(namespace: string, dictionaries: Record<string, Record<string, string>>): void
}

/** host.pickDirectory 的响应信封 (与 workspaces 服务消费的形状一致)。 */
interface PickDirectoryResponse {
  result: { ok: boolean; value?: { path: string | null } | null; error?: { message: string } }
}

/** connection 服务里本插件用到的一角: 原生目录选择器。 */
export interface ConnectionService {
  api?: {
    host?: {
      pickDirectory?: (payload: Record<string, never>) => Promise<PickDirectoryResponse>
    }
  }
}

export interface PluginManagerClientContext {
  slots: {
    inject(slot: string, register: () => unknown): unknown
    register(registration: {
      name: string
      id?: string
      order?: number
      label?: string | (() => string)
      locale?: string
    }, component: unknown): unknown
  }
  locale: LocaleService
  effect(callback: () => (() => void) | void, name?: string): void
  get(name: string): unknown
}

const httpApi = createHttpApi()

/** The shell renderer supplies the bound `t`; the API is closed over at registration. */
function PluginManagerSection(props: { t?: (key: string) => string; pickDirectory?: () => Promise<string | null> }) {
  const fallback = (key: string): string => zh[key as keyof typeof zh] ?? key
  return <PluginManagerTab api={httpApi} t={props.t ?? fallback} pickDirectory={props.pickDirectory} />
}

export function apply(ctx: PluginManagerClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'plugin-manager: tab dictionaries')
  const t = ctx.locale.bind(NS)

  // 原生目录选择器 (host.pickDirectory); 部署无选择器后端时按钮隐藏。
  const connection = ctx.get('connection') as ConnectionService | undefined
  const hostPick = connection?.api?.host?.pickDirectory
  const pickDirectory = hostPick === undefined ? undefined : async (): Promise<string | null> => {
    const response = await hostPick({})
    if (!response.result.ok) {
      throw new Error(`directory picker failed: ${response.result.error?.message ?? 'unknown error'}`)
    }
    return response.result.value?.path ?? null
  }

  ctx.slots.inject('settings.plugins.tab', () => ctx.slots.register({
    name: 'settings.plugins.tab',
    id: 'plugin-manager',
    order: 20,
    label: () => t('tab'),
    locale: NS,
  }, (props: { t?: (key: string) => string }) => PluginManagerSection({ ...props, pickDirectory })))
}
