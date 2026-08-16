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

export const inject = ['slots', 'locale']

/** 本插件关心的宿主服务子集 (结构性契约, 不依赖 @deepseek-ai/* 值导入)。 */
export interface LocaleService {
  bind(namespace: string): (key: string) => string
  register(namespace: string, dictionaries: Record<string, Record<string, string>>): void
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
}

const httpApi = createHttpApi()

/** The shell renderer supplies the bound `t`; the API is closed over at registration. */
function PluginManagerSection(props: { t?: (key: string) => string }) {
  const fallback = (key: string): string => zh[key as keyof typeof zh] ?? key
  return <PluginManagerTab api={httpApi} t={props.t ?? fallback} />
}

export function apply(ctx: PluginManagerClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'plugin-manager: tab dictionaries')
  const t = ctx.locale.bind(NS)
  ctx.slots.inject('settings.plugins.tab', () => ctx.slots.register({
    name: 'settings.plugins.tab',
    id: 'plugin-manager',
    order: 20,
    label: () => t('tab'),
    locale: NS,
  }, PluginManagerSection))
}
