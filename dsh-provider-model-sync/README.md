# dsh-provider-model-sync

自动从 provider 的 `/models` 端点拉取模型列表，并写回 DeepSeek Harness 0.4 的路由配置。provider 上线新模型后，下一次刷新会自动出现在模型选择器中。

## 安装

```sh
# 从 GitHub 仓库克隆后安装
git clone https://github.com/SpaceSeriesSirin/dsh-qol.git
dsh plugin --profile <name> add ./dsh-qol/dsh-provider-model-sync

# 从 npm 安装（发布后）
dsh plugin --profile <name> add dsh-provider-model-sync
```

## 工作流程

1. 从指定 Loader 条目（默认 `llm-pi-ai`）读取目标路由的 `baseURL`、请求头和 `apiKeyEnv`。
2. 使用同一份凭据请求 `GET {baseURL}/models`。
3. 将返回项映射为适配器字段：`name`、`contextWindow`、`input`、`reasoningEfforts`（以及可选的 `maxTokens`）。
4. 仅当列表有变化时，通过 `configEditor.edit` 写回 `providers.<route>.models`、触发路由热重载，并广播 `llm/models-updated`，让已连接的界面重新加载模型目录。
5. 对已配置的目标路由（且请求带有 `baseURL` 时）接管 `llm.discoverModels`，使设置页点击 **获取可用模型** 时直接查询 `{baseURL}/models`（即使 `pi-ai` 内置了同名 provider 目录，也不会退回内置列表）。

## 配置

在 profile 的 `cordis.patch.yml` 中配置要同步的路由：

```yaml
- id: provider-model-sync
  name: 'dsh-provider-model-sync'
  config:
    refreshMinutes: 360
    includeTypes: [ chat ]
    includeIds: []
    includeMaxTokens: false
    includeReasoningEfforts: true
    prune: true
    requireEndpoint: true
    assumeImageInput: false
    targets:
      - entryId: llm-pi-ai
        provider: my-provider
```

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `refreshMinutes` | `360` | 刷新周期（分钟）。下限为 `5`，`0` 也会夹紧到 `5` |
| `includeTypes` | `[ chat ]` | 按模型行的 `type` 过滤。设为空数组 `[]` 表示接收全部行 |
| `includeIds` | `[]` | 可选 ID 白名单，支持精确匹配和 `*` 通配 |
| `includeMaxTokens` | `false` | 是否写入端点声明的 `maxTokens` |
| `includeReasoningEfforts` | `true` | 是否映射端点声明的思考强度级别 |
| `prune` | `true` | 是否移除端点不再返回的旧模型 |
| `adoptNew` | `true` | 端点上线从未出现过的全新模型时是否自动加入（手动移除过的旧模型不会再被加回） |
| `requireEndpoint` | `true` | 是否按路由协议过滤 `supported_endpoints` |
| `assumeImageInput` | `false` | 当模型行未声明模态时，是否默认启用图片输入 |
| `targets` | `[]` | 要同步的路由列表。每项必填 `provider`，可选 `entryId`、`baseURL`、`apiKeyRef`、`headers`，以及覆盖上述任意开关 |

## 新增路由

1. 在 Models 设置页或配置条目中先添加目标路由（`baseURL`、`api`、`apiKeyEnv`）并存入凭据。
2. 在 `targets` 中新增一项指向该 `entryId` 和 `provider`。

如果同一网关同时提供不同协议（如 `/chat/completions` 与 `/messages`），需要拆成两条路由并分别配置 target。

## 边界与行为

- **只改模型列表**：仅更新 `providers.<route>.models`，不修改 `baseURL`、`api`、`headers` 或其他 provider。若拉取期间该路由被删除，本次写入会自动跳过。
- **界面即时生效**：写回成功后广播 `llm/models-updated`。`llm-pi-ai` 路由只在 provider/显示名/重试策略变化时才重新注册适配器，仅模型列表变化时不会触发 `llm/adapters-updated`；客户端只在收到事件时重载模型目录，因此缺少这次广播时，文件与日志已更新、但已打开的模型选择器会一直停留在窗口启动时的列表。
- **空列表保护**：过滤后结果为 0 个模型时，插件会报错并保留现有列表，不会清空路由。
- **认证与协议**：`anthropic-messages` 路由默认发送 `x-api-key`（并补齐 `anthropic-version`），其余协议发送 `Authorization: Bearer`。若 `target.headers` 已显式指定认证头，插件不会覆盖。
- **模态识别**：`modalities.input` 同时识别 `image` 和 `image/*`。
- **手动触发与日志**：在 **插件** 页关闭再开启本插件可立即刷新。每次同步结果记录在 `$DSH_HOME/provider-model-sync.log`（默认 `~/.dsh/provider-model-sync.log`）。
