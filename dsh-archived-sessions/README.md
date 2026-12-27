# dsh-archived-sessions

在 DeepSeek Harness 0.4 中管理已归档会话。你可以查看已归档会话、恢复回侧边栏，或永久删除它们。

## 功能

- **设置页管理**：在 **设置 → 已归档会话** 中浏览、搜索、单选或批量操作已归档会话。
- **恢复**：将已归档会话放回侧边栏，保留会话日志和工作区归属。
- **永久删除**：移除会话日志目录、投影缓存、工作区记录和置顶状态。冷会话使用 DSH 0.4 自带的 `workspaceRegistry.deleteSession()`，连同派生子代理和侧边对话一起清理；删除前显示确认面板，可选是否包含派生会话。
- **侧边栏菜单**：在会话行菜单的 **归档会话** 下方增加红色 **永久删除**。首次点击进入确认态，8 秒内再次点击才执行删除。菜单关闭、切换会话或超时会自动取消确认态。
- **实时同步**：通过 Workspace 推送保持列表最新。页面支持跨入口删除同步和重连后的墓碑清理。

## 安装

```sh
# 从 GitHub 仓库克隆后安装
git clone https://github.com/SpaceSeriesSirin/dsh-qol.git
dsh plugin --profile <name> add ./dsh-qol/dsh-archived-sessions

# 从 npm 安装（发布后）
dsh plugin --profile <name> add dsh-archived-sessions
```

也可以在 **插件** 页通过本地目录安装。

- 修改 `index.js` 后，在 **插件** 页关闭再开启 `archived-sessions` 即可热重载。
- 修改 `client.js` 后，刷新浏览器页面生效。

## 接口

所有接口挂载在 `/plugin-archived-sessions/api` 下，由浏览器端自动调用。

| 路由 | 方法 | 作用 |
| --- | --- | --- |
| `/ping` | `GET` | 检查插件挂载状态并返回当前归档数量 |
| `/status` | `GET` | 返回归档集合的磁盘存在与运行状态，并清理已无日志的旧记录 |
| `/unarchive` | `POST` | 恢复指定已归档会话（`{ sessionId }`），已删除或未归档返回 `409` |
| `/delete` | `POST` | 永久删除会话（`{ sessionIds, includeDescendants?, allowUnarchived? }`） |

## 边界与安全

- **不可撤销**：永久删除不创建备份。共享附件目录 `$DSH_HOME/attachments/` 不会被删除。
- **防误删**：默认只允许删除已归档会话。侧边栏菜单传 `allowUnarchived: true`，Host 会先归档并停止活动，再执行删除。运行中的会话在设置页不可勾选或直接操作。
- **驻留会话无需重启**：当前进程仍持有写句柄的会话改走本地兜底：先登记删除墓碑、取消运行中的回合、调用 `sessions.flush()` 冲净缓冲，再按持久化服务报告的位置删除会话目录（兼容 DSH 0.4 的 `session-<id>` 布局）和投影缓存，最后广播 `api-session/removed`。内存残影由 `agent/pre-step` 和 `workspace/session-unarchiving` 拦截，下次冷启动自动清理无日志墓碑。
- **同源校验**：所有路由校验回环地址、`connection.trustedHosts` 与 `webApp.getAdvertisedUrl()`，拒绝跨站（`sec-fetch-site: cross-site`）和不同源请求。

## 文件结构

| 文件 | 作用 |
| --- | --- |
| `index.js` | Host 端路由、磁盘删除、驻留会话闸口与启动对账 |
| `client.js` | 设置页与侧边栏“永久删除”菜单项 |
| `cordis.patch.yml` | Bundle patch，挂载 Host 插件行 |
| `locale/{zh,en}.json` | 插件管理器元数据 |
| `test/*.test.mjs` | Host 路由与客户端交互测试 |

## 测试

```sh
npm test
```
