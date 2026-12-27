# dsh-qol

DeepSeek Harness 0.4 的实用增强插件合集（当前适配 `0.4.0-rc.1`，要求 `>=0.4.0-rc.1 <0.5.0-0`）。

## 插件列表

| 插件 | 作用 | 文档 |
| --- | --- | --- |
| `dsh-archived-sessions` | 在设置页查看、恢复或永久删除已归档会话，并在侧边栏菜单的“归档会话”下方提供“永久删除” | [README](dsh-archived-sessions/README.md) |
| `dsh-provider-model-sync` | 自动从 provider 的 `/models` 端点拉取模型列表并写回路由配置 | [README](dsh-provider-model-sync/README.md) |

## 安装

先克隆仓库，再按需安装对应子目录：

```sh
git clone https://github.com/SpaceSeriesSirin/dsh-qol.git

dsh plugin --profile <name> add ./dsh-qol/dsh-archived-sessions
dsh plugin --profile <name> add ./dsh-qol/dsh-provider-model-sync
```

也可以在 DSH 的 **插件** 页通过本地目录安装对应子目录。

## 协议

[MIT](LICENSE) © 2026 SpaceSeriesSirin
