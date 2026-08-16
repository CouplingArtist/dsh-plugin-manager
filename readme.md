# dsh-plugin-manager

在 DeepSeek Harness 的 Web 设置界面管理**可安装插件** (profile bundle): 列出、区分来源、安装、卸载、启用与禁用。

![alt text](assets\plugin-manager-setting-page.png)

## 安装

```powershell
# 推荐: file: 拷贝语义, 删除源码目录不影响 dsh
dsh plugin --profile web add file:E:\path\to\dsh-plugin-manager

# registry (若已发布)
dsh plugin --profile web add dsh-plugin-manager
```

安装属于 bundle 层变更, **重启 dsh 后生效**。

## 使用

重启后打开 设置 → 插件 → **插件管理** 标签页:

- 顶部选择 profile (默认 `web`), 枚举 `$DSH_HOME/profiles/` 下全部 profile
- **安装**: 一个输入框接受 npm 包名或本地文件夹 / Zip 包绝对路径, **自动识别安装方式** (绝对路径 → 本地; `.zip` 先解压再安装; 其余按 npm 包名校验走 registry)。「选择文件夹或Zip路径:」行提供两个按钮 ——「选择文件夹…」用 harness 原生选择器, 「选择 Zip…」用插件自建原生对话框, 选中路径自动回填输入框。Zip 解压带 zip-slip 防护 (500 条目 / 64 MiB 上限); 所有安装均需勾选风险确认后提交
- **卡片**: 内置插件只读展示; 用户安装插件可禁用 (热重载即时生效)、启用 (删除该 bundle 全部禁用行)、卸载 (下次启动生效, 自动清理禁用补丁)
- 安装/卸载后出现**待重启提示条**: 自动识别启动方式给出重启命令, 可一键复制; 也可点"停止 dsh"优雅退出进程
- 「插件管理」回答**配置真相** (装了什么/装在哪/开关状态); 「插件列表」回答**运行时真相** (此刻进程挂载什么、fiber 状态), 两页分工互补

## 救援指引

某个插件导致 dsh 启动失败 (界面打不开) 时, 本插件无能为力 (UI 随进程一起起不来)。在终端执行:

```powershell
dsh plugin --profile web remove <包名>
```

或直接编辑 `$DSH_HOME/profiles/<profile>/package.json`, 从 `dsh.profile.bundles` 与 `dependencies` 中移除该包, 并检查 `cordis.patch.yml` 中是否有它的禁用行残留。

## 安全边界

- HTTP API (`/api/plugin-manager`) 仅接受本机回环请求, 写操作参数走白名单校验
- 安装的插件代码将随 dsh 进程执行 —— 只安装你信任的来源; UI 每次安装都要求勾选风险确认
- 管理器自身不可在 UI 中禁用 (即时生效会锁死管理界面); 卸载自身需要双重确认

## 可靠性

- 所有写盘 (profile package.json、cordis.patch.yml) 走 `.tmp → 校验 → rename` 原子替换, 替换前旧内容存 `.bak` (一份)
- YAML 以 harness 方言 (含 `!!js` 表达式) 读写; 写后重新 parse 校验, 失败回滚
- pnpm 失败时完全不动 profile 清单; 卸载时清单写入失败会尽力回滚依赖
- 更新语义: 导入已装包名视为更新, 只清理管理器归属且新版已不含的失效禁用行, 旧版行 id 保留并标注"重启后失效"

## 开发

```powershell
pnpm install
pnpm test        # vitest, 65 用例
pnpm typecheck   # tsc --noEmit
pnpm build       # tsdown (host ESM + client bundle) + tsc 声明
```

测试接缝 (见 spec): 领域核心以显式 home 参数在临时目录运行; pnpm 执行器注入假实现; HTTP 层起回环临时端口。自动化测试永不 spawn 真 pnpm、永不触碰真实 `$DSH_HOME`。

## 已知限制

- 安装来源仅 npm registry、本地文件夹与 Zip 包; git/tarball 不做
- 不检查更新、不自动更新、不支持降级与版本锁定
- 不支持拖拽导入 (避免与 harness 的聊天附件拖拽冲突); 请用路径或选择器
- 机器级补丁层 (`$DSH_HOME/cordis.patch.yml`) 的禁用行只读展示, 从不编辑
- 内置插件只读 (不可开关、不可卸载)
- 用户补丁层的注释在重写时不会保留 (整文件以 js-yaml 重排)
