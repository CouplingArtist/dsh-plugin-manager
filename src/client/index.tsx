/**
 * dsh-plugin-manager client half: registers the 插件管理 tab into the Plugins
 * settings section (`settings.plugins.tab`, declared by the shipped
 * ui-settings-plugins plugin). `slots.inject` defers registration until that
 * declaration exists.
 */
import { createHttpApi } from './api'
import type { PluginManagerClientContext } from './contract'
import { PluginManagerTab } from './PluginManagerTab'

export const name = 'plugin-manager'

export const inject = ['slots']

const httpApi = createHttpApi()

function PluginManagerSection() {
  return <PluginManagerTab api={httpApi} />
}

export function apply(ctx: PluginManagerClientContext): void {
  ctx.slots.inject('settings.plugins.tab', () => ctx.slots.register({
    name: 'settings.plugins.tab',
    id: 'plugin-manager',
    order: 20,
    label: () => '插件管理',
  }, PluginManagerSection))
}
