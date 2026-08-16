/**
 * HTTP implementation of the manager IO boundary: talks to the host half's
 * `/api/plugin-manager` routes. Untested wiring — the tab tests inject a fake
 * api; the real route is verified by the install/run check (seam 3).
 */
import type { ImportFile } from './import-folder'

/** 一个 bundle 在 state 里的投影 (与宿主 api.ts 的 BundleState 对应)。 */
export interface BundleState {
  name: string
  origin: 'inbox' | 'user'
  version: string | null
  self: boolean
  toggleable: boolean
  disabledCount: number
  runtimeRows: RuntimeRow[]
}

export interface RuntimeRow {
  id: string
  path: string
  name: string
  enabled: boolean
  phase: string | null
}

export interface StatePayload {
  profile: string
  bundles: BundleState[]
  layerless: string[]
  homeDisableIds: string[]
}

export interface MetaPayload {
  launch: { mode: string; restartCommands: string[] }
  canStop: boolean
  restartPending: boolean
  selfName: string
}

export interface InstallInput {
  profile: string
  kind: 'registry' | 'file'
  value: string
}

export interface InstallResult {
  kind: 'installed' | 'updated' | 'layerless'
  packageName: string
  previousSpec: string | null
  newSpec: string
  cleanup: { removeIds: string[]; staleIds: string[] } | null
}

/** 标签页组件的 IO 边界 (测试注入 fake)。 */
export interface PluginManagerApi {
  meta(): Promise<MetaPayload>
  profiles(): Promise<string[]>
  state(profile: string): Promise<StatePayload>
  install(input: InstallInput): Promise<InstallResult>
  /** 拖入导入: 文件树经宿主落盘后以 file: 安装。 */
  importFolder(profile: string, files: ImportFile[]): Promise<InstallResult>
  uninstall(profile: string, packageName: string): Promise<{ removed: boolean }>
  toggle(profile: string, packageName: string, enabled: boolean): Promise<{ enabled: boolean; removed: number | null }>
  stop(): Promise<{ ok: boolean }>
}

const ENDPOINT = '/api/plugin-manager'

interface ErrorPayload {
  error?: string
}

async function request(method: string, path: string, body?: unknown): Promise<unknown> {
  const response = await fetch(`${ENDPOINT}${path}`, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  let payload: unknown = null
  try {
    payload = await response.json()
  } catch {
    // Empty or non-JSON body: keep null, the status decides below.
  }
  if (!response.ok) {
    const message = (payload as ErrorPayload | null)?.error ?? `HTTP ${response.status}`
    throw new Error(message)
  }
  return payload
}

export function createHttpApi(): PluginManagerApi {
  return {
    async meta() {
      return await request('GET', '/meta') as MetaPayload
    },
    async profiles() {
      return ((await request('GET', '/profiles')) as { profiles: string[] }).profiles
    },
    async state(profile) {
      return await request('GET', `/state?profile=${encodeURIComponent(profile)}`) as StatePayload
    },
    async install(input) {
      return await request('POST', '/install', input) as InstallResult
    },
    async importFolder(profile, files) {
      return await request('POST', '/import', { profile, files }) as InstallResult
    },
    async uninstall(profile, packageName) {
      return await request('POST', '/uninstall', { profile, packageName }) as { removed: boolean }
    },
    async toggle(profile, packageName, enabled) {
      return await request('POST', '/toggle', { profile, packageName, enabled }) as { enabled: boolean; removed: number | null }
    },
    async stop() {
      return await request('POST', '/stop', {}) as { ok: boolean }
    },
  }
}
