/**
 * Archived Sessions — browser half of the `dsh-archived-sessions` bundle.
 *
 * Registers one Settings page (`settings.section`) that lists the sessions in
 * the Workspace registry's archive set and offers the two management actions:
 * restore (unarchive) and permanent deletion.
 *
 * Listing reads only framework-provided stores — the standard `useWorkspaces`
 * hook for the archive set and workspace accounting, and the standard
 * `useSessions` hook for titles, directories, and activity times — so the page
 * follows the sidebar live through the Host's workspace feed without polling.
 * The two mutations call the bundle's Host routes.
 */

window.__ModuleLoader__.load({
  id: 'dsh-archived-sessions',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useId, useMemo, useRef, useState } = React
    const useIsomorphicLayoutEffect = typeof React.useLayoutEffect === 'function' ? React.useLayoutEffect : useEffect

    const NS = 'archived-sessions'
    const API_BASE = 'plugin-archived-sessions/api/'

    // #region locales
    const zh = {
      nav: '已归档会话',
      title: '已归档会话',
      intro: '归档的会话会从侧边栏隐藏。你可以在这里查看它们、恢复回侧边栏，或彻底删除。彻底删除会移除会话日志、投影缓存与工作区记录，无法撤销。',
      searchLabel: '搜索已归档会话',
      searchPlaceholder: '搜索标题、目录或会话 ID',
      count: '共 {count} 个',
      loading: '正在加载已归档会话…',
      empty: '还没有已归档的会话。',
      emptyFiltered: '没有找到匹配的已归档会话。',
      selectAll: '全选',
      selectRow: '选择会话 {title}',
      selectedCount: '已选择 {count} 个',
      clearSelection: '取消选择',
      restore: '恢复',
      restoreSelected: '恢复所选',
      delete: '彻底删除',
      deleteSelected: '删除所选',
      subagentBadge: '子代理',
      missingBadge: '记录缺失',
      runningBadge: '运行中',
      unknownTime: '时间未知',
      noWorkspace: '未关联工作区',
      working: '正在处理…',
      restoredOne: '已将会话恢复回侧边栏。',
      restoredMany: '已恢复 {count} 个会话。',
      restoreFailed: '恢复失败：{message}',
      deleteFailed: '彻底删除失败：{message}',
      deleted: '已彻底删除 {count} 个会话，释放 {size}。',
      restoreBlocked: '该会话已彻底删除，无法恢复。',
      deletePartial: '已删除 {ok} 个会话，{failed} 个失败：{message}',
      confirmTitle: '彻底删除会话？',
      confirmBody: '将永久删除 {count} 个已归档会话：会话日志、投影缓存与工作区记录都会被移除。',
      confirmListMore: '以及另外 {count} 个会话',
      confirmDescendants: '同时删除这些会话的 {count} 个派生会话（子代理与侧边对话）',
      confirmIrreversible: '此操作无法撤销，也不会创建备份。',
      cancel: '取消',
      confirmDelete: '确认彻底删除',
      dismiss: '关闭提示',
      permDelete: '永久删除',
      permDeleteHint: '删除该会话的日志、投影缓存与工作区记录，无法撤销',
      permDeleteConfirm: '再次点击确认删除（无法撤销）',
      permDeleteArmedHint: '再点一次就立即删除，无法撤销；8 秒后自动取消',
      permDeleteBusy: '正在删除…',
      permDeleteFailed: '删除失败，再点一次重试',
    }
    const en = {
      nav: 'Archived sessions',
      title: 'Archived sessions',
      intro: 'Archived sessions are hidden from the sidebar. Review them here, restore them to the sidebar, or delete them permanently. Permanent deletion removes the session log, projection cache, and workspace records; it cannot be undone.',
      searchLabel: 'Search archived sessions',
      searchPlaceholder: 'Search title, directory, or session ID',
      count: '{count} archived',
      loading: 'Loading archived sessions…',
      empty: 'No archived sessions yet.',
      emptyFiltered: 'No archived sessions match your search.',
      selectAll: 'Select all',
      selectRow: 'Select session {title}',
      selectedCount: '{count} selected',
      clearSelection: 'Clear selection',
      restore: 'Restore',
      restoreSelected: 'Restore selected',
      delete: 'Delete permanently',
      deleteSelected: 'Delete selected',
      subagentBadge: 'Subagent',
      missingBadge: 'Log missing',
      runningBadge: 'Running',
      unknownTime: 'Unknown time',
      noWorkspace: 'No workspace',
      working: 'Working…',
      restoredOne: 'Session restored to the sidebar.',
      restoredMany: 'Restored {count} sessions.',
      restoreFailed: 'Restore failed: {message}',
      deleteFailed: 'Permanent deletion failed: {message}',
      deleted: 'Permanently deleted {count} session(s), freeing {size}.',
      restoreBlocked: 'This session was already deleted permanently and cannot be restored.',
      deletePartial: 'Deleted {ok} session(s); {failed} failed: {message}',
      confirmTitle: 'Delete permanently?',
      confirmBody: 'This permanently deletes {count} archived session(s): the session log, projection cache, and workspace records are removed.',
      confirmListMore: 'and {count} more session(s)',
      confirmDescendants: 'Also delete {count} descendant subagent or side-conversation session(s)',
      confirmIrreversible: 'This cannot be undone and creates no backup.',
      cancel: 'Cancel',
      confirmDelete: 'Delete permanently',
      dismiss: 'Dismiss',
      permDelete: 'Delete permanently',
      permDeleteHint: 'Delete this session\u2019s log, projection cache, and workspace records. This cannot be undone.',
      permDeleteConfirm: 'Click again to delete (cannot be undone)',
      permDeleteArmedHint: 'One more click deletes it immediately and cannot be undone; it disarms after 8 seconds.',
      permDeleteBusy: 'Deleting\u2026',
      permDeleteFailed: 'Deletion failed; click again to retry',
    }
    // #endregion

    // #region styles
    const CSS = [
      '.das-section{max-width:760px;display:flex;flex-direction:column;gap:12px;color:var(--dsw-alias-label-primary)}',
      '.das-heading{margin:0;font-size:18px;font-weight:600;line-height:26px}',
      '.das-intro{margin:0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary))}',
      '.das-toolbar{display:flex;align-items:center;gap:12px;min-width:0}',
      '.das-search{flex:1;min-width:0;display:flex}',
      '.das-search input{box-sizing:border-box;width:100%;height:32px;padding:5px 10px;font:inherit;font-size:13px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary)}',
      '.das-search input::placeholder{color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary))}',
      '.das-search input:focus{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}',
      '.das-count{flex:none;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));white-space:nowrap}',
      '.das-selection{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:6px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);font-size:12px}',
      '.das-selection-label{color:var(--dsw-alias-label-secondary)}',
      '.das-selection-spacer{flex:1}',
      '.das-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column}',
      '.das-row{display:flex;align-items:flex-start;gap:10px;padding:10px 0;border-bottom:1px solid var(--dsw-alias-border-l1)}',
      '.das-row:last-child{border-bottom:none}',
      '.das-row-check{margin:4px 0 0;flex:none;accent-color:var(--dsw-alias-brand-primary)}',
      '.das-row-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}',
      '.das-row-title-line{display:flex;align-items:center;gap:6px;min-width:0}',
      '.das-row-title{font-size:14px;font-weight:500;line-height:22px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.das-row-meta{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.das-row-actions{flex:none;display:flex;gap:6px;padding-top:2px}',
      '.das-badge{flex:none;font-size:11px;line-height:16px;padding:0 6px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary)}',
      '.das-badge-warn{color:var(--dsw-alias-state-warn-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 40%,transparent)}',
      '.das-btn{box-sizing:border-box;height:28px;padding:0 10px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:1;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:4px;white-space:nowrap}',
      '.das-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,var(--dsw-alias-bg-layer-2))}',
      '.das-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}',
      '.das-btn:disabled{opacity:.55;cursor:default}',
      '.das-btn-danger{color:var(--dsw-alias-state-error-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 45%,transparent)}',
      '.das-btn-danger-solid{background:var(--dsw-alias-state-error-primary);border-color:transparent;color:var(--dsw-alias-bg-layer-1)}',
      '.das-btn-danger-solid:hover:not(:disabled){background:var(--dsw-alias-state-error-primary);opacity:.9}',
      '.das-empty{padding:28px 0;text-align:center;font-size:13px;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary))}',
      '.das-notice{display:flex;align-items:flex-start;gap:8px;padding:8px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);font-size:13px;line-height:20px}',
      '.das-notice-text{flex:1;min-width:0;overflow-wrap:anywhere}',
      '.das-notice-ok{color:var(--dsw-alias-state-success-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 40%,transparent)}',
      '.das-notice-error{color:var(--dsw-alias-state-error-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 40%,transparent)}',
      '.das-confirm{display:flex;flex-direction:column;gap:8px;padding:14px 16px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1)}',
      '.das-confirm-title{margin:0;font-size:15px;font-weight:600;line-height:22px}',
      '.das-confirm-text{margin:0;font-size:13px;line-height:20px}',
      '.das-confirm-list{margin:0;padding-left:18px;max-height:96px;overflow:auto;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}',
      '.das-confirm-warning{margin:0;font-size:13px;line-height:20px;color:var(--dsw-alias-state-error-primary)}',
      '.das-confirm-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:2px}',
      '.das-check{display:flex;align-items:flex-start;gap:6px;font-size:13px;line-height:20px}',
      '.das-check input{margin:3px 0 0;accent-color:var(--dsw-alias-state-error-primary)}',
      '.das-visually-hidden{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}',
      '.das-menu-row{box-sizing:border-box;width:100%;display:flex;align-items:center;gap:8px;min-height:32px;padding:6px 10px;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-state-error-primary);font:inherit;font-size:13px;line-height:20px;text-align:left;cursor:pointer}',
      '.das-menu-row:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2)}',
      '.das-menu-row:focus-visible{outline:2px solid var(--dsw-alias-state-error-primary);outline-offset:-2px}',
      '.das-menu-row:disabled{opacity:.6;cursor:default}',
      '.das-menu-row-icon{flex:0 0 16px;width:16px;height:16px;display:inline-flex;align-items:center;justify-content:center}',
      '.das-menu-row-text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.das-menu-row-armed{font-weight:600}',
    ].join('\n')

    /**
     * Install this bundle's stylesheet for the whole page. The Settings page and
     * the sidebar menu row share one sheet, and the plugin's fiber owns it.
     * @returns {() => void} removal for the plugin's effect.
     */
    function installStyles() {
      const style = document.createElement('style')
      style.dataset.pluginCss = 'dsh-archived-sessions'
      style.textContent = CSS
      document.head.appendChild(style)
      return () => { style.remove() }
    }
    // #endregion

    // #region helpers

    /**
     * Resolve one Host route against the page's mount directory.
     * @param {string} route - route tail such as `ping` or `delete`.
     * @returns {string} pathname to fetch.
     */
    function apiPath(route) {
      const tail = `${API_BASE}${route}`.replace(/^\/+/, '')
      const hasBaseTag = typeof document !== 'undefined'
        && typeof document.querySelector === 'function'
        && document.querySelector('base[href]') !== null
      if (hasBaseTag && typeof document.baseURI === 'string' && document.baseURI !== '') {
        return new URL(tail, document.baseURI).pathname
      }
      return `/${tail}`
    }

    /**
     * Call one Host route and unwrap the `{ ok, value | error }` envelope.
     * @param {string} route - route tail.
     * @param {Record<string, unknown> | undefined} payload - JSON body for POST.
     * @returns {Promise<any>} the route value.
     * @throws {Error} when the Host refuses or the network fails.
     */
    async function callApi(route, payload) {
      let response
      try {
        response = await fetch(apiPath(route), {
          method: payload === undefined ? 'GET' : 'POST',
          headers: payload === undefined ? undefined : { 'content-type': 'application/json' },
          body: payload === undefined ? undefined : JSON.stringify(payload),
          cache: 'no-store',
          credentials: 'same-origin',
        })
      } catch (error) {
        throw new Error(error instanceof Error ? error.message : String(error))
      }
      let body
      try {
        body = await response.json()
      } catch {
        body = undefined
      }
      if (body === undefined || body === null || body.ok !== true) {
        const message = typeof body?.error?.message === 'string' && body.error.message !== ''
          ? body.error.message
          : `HTTP ${response.status}`
        const error = new Error(message)
        if (typeof body?.error?.code === 'string') error.code = body.error.code
        throw error
      }
      return body.value
    }

    /**
     * Format a byte count with binary units.
     * @param {number} bytes - byte count.
     * @returns {string} human-readable size.
     */
    function formatBytes(bytes) {
      if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '0 B'
      const units = ['B', 'KB', 'MB', 'GB', 'TB']
      let value = bytes
      let index = 0
      while (value >= 1024 && index < units.length - 1) {
        value /= 1024
        index += 1
      }
      return `${index === 0 ? Math.round(value) : value.toFixed(1)} ${units[index]}`
    }

    /**
     * Format one epoch-millisecond timestamp, or an empty string when unknown.
     * @param {number} value - epoch milliseconds.
     * @returns {string} localized date-time text.
     */
    function formatTime(value) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return ''
      try {
        return new Date(value).toLocaleString()
      } catch {
        return new Date(value).toISOString()
      }
    }

    /**
     * Collect every descendant session id of the given roots from the live
     * session rows (subagent rows carry `parentId`).
     * @param {Record<string, any>} byId - session rows keyed by id.
     * @param {readonly string[]} roots - selected archived session ids.
     * @returns {string[]} descendant ids without duplicates or roots.
     */
    function collectDescendants(byId, roots) {
      const children = new Map()
      for (const id of Object.keys(byId)) {
        const row = byId[id]
        const parentId = row?.parentId
        if (typeof parentId !== 'string') continue
        // DSH 0.4 permanent deletion follows only subagent and side-conversation
        // children; ordinary forks and rewind children remain independent.
        if (row.origin !== 'subagent' && row.origin !== 'side') continue
        const list = children.get(parentId)
        if (list === undefined) children.set(parentId, [id])
        else list.push(id)
      }
      const found = []
      const seen = new Set(roots)
      const queue = roots.slice()
      for (let index = 0; index < queue.length; index += 1) {
        for (const childId of children.get(queue[index]) ?? []) {
          if (seen.has(childId)) continue
          seen.add(childId)
          found.push(childId)
          queue.push(childId)
        }
      }
      return found
    }

    // #endregion

    // #region components

    /**
     * Destructive confirmation, rendered inline above the list so it stays
     * inside the Settings panel's own scroll column and stacking context.
     * @param {{ t: Function, sessionIds: readonly string[], labels: readonly string[], descendantCount: number, includeDescendants: boolean, busy: boolean, onToggleDescendants: Function, onCancel: Function, onConfirm: Function }} props - confirmation state and handlers.
     */
    function ConfirmPanel(props) {
      const { t, sessionIds, labels, descendantCount, includeDescendants, busy, onToggleDescendants, onCancel, onConfirm } = props
      const titleId = useId()
      const overflow = Math.max(0, labels.length - 5)
      return h('section', { className: 'das-confirm', role: 'alertdialog', 'aria-labelledby': titleId },
        h('h3', { className: 'das-confirm-title', id: titleId }, t('confirmTitle')),
        h('p', { className: 'das-confirm-text' }, t('confirmBody', { count: sessionIds.length })),
        h('ul', { className: 'das-confirm-list' },
          labels.slice(0, 5).map((label, index) => h('li', { key: `${index}:${label}` }, label)),
          overflow > 0 ? h('li', null, t('confirmListMore', { count: overflow })) : null),
        descendantCount > 0
          ? h('label', { className: 'das-check' },
            h('input', {
              type: 'checkbox',
              checked: includeDescendants,
              onChange: (event) => onToggleDescendants(event.currentTarget.checked),
              disabled: busy,
            }),
            h('span', null, t('confirmDescendants', { count: descendantCount })))
          : null,
        h('p', { className: 'das-confirm-warning' }, t('confirmIrreversible')),
        h('div', { className: 'das-confirm-actions' },
          h('button', { type: 'button', className: 'das-btn', onClick: onCancel, disabled: busy, autoFocus: true }, t('cancel')),
          h('button', { type: 'button', className: 'das-btn das-btn-danger-solid', onClick: onConfirm, disabled: busy }, t('confirmDelete'))))
    }

    /**
     * One archived Session row.
     * @param {{ t: Function, row: any, selected: boolean, busy: boolean, onToggle: Function, onRestore: Function, onDelete: Function }} props - row state and handlers.
     */
    function Row(props) {
      const { t, row, selected, busy, onToggle, onRestore, onDelete } = props
      const place = row.workspacePath ?? row.cwd ?? t('noWorkspace')
      const time = formatTime(row.updatedAt)
      const timeText = time === '' ? t('unknownTime') : time
      return h('li', { className: 'das-row' },
        h('input', {
          type: 'checkbox',
          className: 'das-row-check',
          checked: selected,
          disabled: busy || row.running,
          onChange: onToggle,
          'aria-label': t('selectRow', { title: row.title }),
        }),
        h('div', { className: 'das-row-main' },
          h('div', { className: 'das-row-title-line' },
            h('span', { className: 'das-row-title', title: `${row.title}\n${row.id}` }, row.title),
            row.origin === 'subagent' ? h('span', { className: 'das-badge' }, t('subagentBadge')) : null,
            row.running ? h('span', { className: 'das-badge' }, t('runningBadge')) : null,
            row.present ? null : h('span', { className: 'das-badge das-badge-warn' }, t('missingBadge'))),
          h('div', { className: 'das-row-meta', title: `${place}\n${row.id}\n${timeText}` }, `${place} · ${timeText}`)),
        h('div', { className: 'das-row-actions' },
          h('button', { type: 'button', className: 'das-btn', onClick: onRestore, disabled: busy || row.running }, t('restore')),
          h('button', { type: 'button', className: 'das-btn das-btn-danger', onClick: onDelete, disabled: busy || row.running }, t('delete'))))
    }

    /**
     * The Settings page itself.
     * @param {Record<string, any>} props - slot standard props plus `t`.
     */
    function ArchivedSessionsSection(props) {
      const t = props.t
      const useWorkspaces = props.useWorkspaces
      const useSessions = props.useSessions
      const rawArchivedIds = useWorkspaces((state) => state.archivedSessionIds)
      const archivedSessionIds = useMemo(
        () => (rawArchivedIds != null && typeof rawArchivedIds[Symbol.iterator] === 'function' ? rawArchivedIds : []),
        [rawArchivedIds],
      )
      const workspaceItems = useWorkspaces((state) => state.items)
      const workspaceState = useWorkspaces((state) => state.state)
      const sessionsById = useSessions((state) => state.byId)

      const [query, setQuery] = useState('')
      const [selected, setSelected] = useState(() => new Set())
      const [pending, setPending] = useState(null)
      const [includeDescendants, setIncludeDescendants] = useState(true)
      const [busy, setBusy] = useState(null)
      const [notice, setNotice] = useState(null)
      const [hiddenIds, setHiddenIds] = useState(() => new Set())
      const selectAllRef = useRef(null)
      const statusSeqRef = useRef(0)

      // The Host reports which archive ids still have a log on disk. Missing
      // rows stay hidden locally: deletion tombstones intentionally remain in
      // the archive set so resident/cached remnants cannot enter Ungrouped.
      const refreshStatus = useCallback(async () => {
        const seq = statusSeqRef.current + 1
        statusSeqRef.current = seq
        try {
          const value = await callApi('status')
          if (statusSeqRef.current !== seq) return
          const entries = Array.isArray(value?.entries) ? value.entries : []
          const hidden = new Set()
          for (const entry of entries) {
            const id = String(entry?.sessionId ?? '')
            if (id === '') continue
            if (entry?.present === false) hidden.add(id)
          }
          setHiddenIds(hidden)
        } catch {
          /* Status is advisory; the list still renders from the stores. */
        }
      }, [])

      // A deletion from the sidebar or another window removes the summary but
      // intentionally leaves the archive tombstone unchanged. Watch that loss
      // separately so this open Settings page also refreshes and hides the row.
      const missingSummaryKey = Array.from(archivedSessionIds, String)
        .filter((id) => sessionsById?.[id] === undefined)
        .join('\0')
      useEffect(() => {
        void refreshStatus()
      }, [refreshStatus, archivedSessionIds, missingSummaryKey])

      const rows = useMemo(() => {
        const list = []
        const items = Array.isArray(workspaceItems) ? workspaceItems : []
        for (const rawId of archivedSessionIds) {
          const id = String(rawId)
          if (hiddenIds.has(id)) continue
          const summary = sessionsById?.[id]
          const workspace = items.find((item) => Array.isArray(item?.sessionIds) && item.sessionIds.includes(id))
          const title = typeof summary?.displayTitle === 'string' && summary.displayTitle !== ''
            ? summary.displayTitle
            : typeof summary?.title === 'string' && summary.title !== ''
              ? summary.title
              : id
          list.push({
            id,
            title,
            present: summary !== undefined,
            cwd: typeof summary?.cwd === 'string' ? summary.cwd : workspace?.path,
            workspacePath: typeof workspace?.path === 'string' ? workspace.path : undefined,
            workspaceTitle: typeof workspace?.title === 'string' ? workspace.title : undefined,
            updatedAt: typeof summary?.updatedAt === 'number' ? summary.updatedAt : 0,
            running: summary?.running === true,
            origin: typeof summary?.origin === 'string' ? summary.origin : undefined,
          })
        }
        list.sort((left, right) => right.updatedAt - left.updatedAt || left.title.localeCompare(right.title))
        return list
      }, [archivedSessionIds, sessionsById, workspaceItems, hiddenIds])

      const selectableSet = useMemo(() => new Set(rows.filter((row) => !row.running).map((row) => row.id)), [rows])

      const visibleRows = useMemo(() => {
        const needle = query.trim().toLowerCase()
        if (needle === '') return rows
        return rows.filter((row) => row.title.toLowerCase().includes(needle)
          || row.id.toLowerCase().includes(needle)
          || (typeof row.cwd === 'string' && row.cwd.toLowerCase().includes(needle))
          || (typeof row.workspaceTitle === 'string' && row.workspaceTitle.toLowerCase().includes(needle)))
      }, [rows, query])

      const selectableVisibleRows = useMemo(() => visibleRows.filter((row) => !row.running), [visibleRows])

      // Drop selections whose session left the archive set or started running.
      useEffect(() => {
        setSelected((previous) => {
          if (previous.size === 0) return previous
          let changed = false
          const next = new Set()
          for (const id of previous) {
            if (selectableSet.has(id)) next.add(id)
            else changed = true
          }
          return changed ? next : previous
        })
      }, [selectableSet])

      const allVisibleSelected = selectableVisibleRows.length > 0 && selectableVisibleRows.every((row) => selected.has(row.id))
      const someVisibleSelected = selectableVisibleRows.some((row) => selected.has(row.id))
      useEffect(() => {
        const element = selectAllRef.current
        if (element !== null && element !== undefined) element.indeterminate = someVisibleSelected && !allVisibleSelected
      }, [someVisibleSelected, allVisibleSelected])

      const toggleSelected = useCallback((id) => {
        setSelected((previous) => {
          const next = new Set(previous)
          if (next.has(id)) next.delete(id)
          else next.add(id)
          return next
        })
      }, [])

      const toggleAllVisible = useCallback(() => {
        setSelected((previous) => {
          const next = new Set(previous)
          if (allVisibleSelected) {
            for (const row of selectableVisibleRows) next.delete(row.id)
          } else {
            for (const row of selectableVisibleRows) next.add(row.id)
          }
          return next
        })
      }, [allVisibleSelected, selectableVisibleRows])

      const restoreIds = useCallback(async (ids) => {
        if (ids.length === 0 || busy !== null) return
        setNotice(null)
        setBusy({ kind: 'restore', count: ids.length })
        const failures = []
        for (const id of ids) {
          try {
            await callApi('unarchive', { sessionId: id })
          } catch (error) {
            failures.push(error instanceof Error ? error : new Error(String(error)))
          }
        }
        setBusy(null)
        setSelected(new Set())
        if (failures.length === 0) {
          setNotice({ kind: 'ok', text: t(ids.length === 1 ? 'restoredOne' : 'restoredMany', { count: ids.length }) })
        } else {
          const first = failures[0]
          const message = first?.code === 'deleted' ? t('restoreBlocked') : first?.message ?? ''
          setNotice({ kind: 'error', text: t('restoreFailed', { message }) })
        }
      }, [busy, t])

      const requestDelete = useCallback((ids) => {
        if (ids.length === 0 || busy !== null) return
        setNotice(null)
        const labels = ids.map((id) => rows.find((row) => row.id === id)?.title ?? id)
        setPending({ ids, labels })
        setIncludeDescendants(true)
      }, [busy, rows])

      const descendantCount = useMemo(() => {
        if (pending === null) return 0
        const inArchive = new Set(pending.ids)
        return collectDescendants(sessionsById ?? {}, pending.ids).filter((id) => !inArchive.has(id)).length
      }, [pending, sessionsById])

      const confirmDelete = useCallback(async () => {
        if (pending === null || busy !== null) return
        setNotice(null)
        setBusy({ kind: 'delete', count: pending.ids.length })
        try {
          const value = await callApi('delete', {
            sessionIds: pending.ids,
            includeDescendants: descendantCount > 0 ? includeDescendants : false,
          })
          const results = Array.isArray(value?.results) ? value.results : []
          const succeeded = results.filter((result) => result?.ok === true)
          const failed = results.filter((result) => result?.ok !== true)
          const bytes = succeeded.reduce((total, result) => total + (typeof result.bytes === 'number' ? result.bytes : 0), 0)
          // Advance the status sequence so any older in-flight /status response
          // cannot overwrite the optimistic hide.
          statusSeqRef.current += 1
          // Deleted rows leave the visible list immediately. Their archive
          // tombstones hide remnants until the next cold-start reconcile.
          setHiddenIds((previous) => {
            const next = new Set(previous)
            for (const result of succeeded) next.add(String(result.sessionId))
            return next
          })
          if (failed.length === 0) {
            setNotice({
              kind: 'ok',
              text: t('deleted', { count: succeeded.length, size: formatBytes(bytes) }),
            })
          } else {
            setNotice({
              kind: 'error',
              text: t('deletePartial', {
                ok: succeeded.length,
                failed: failed.length,
                message: typeof failed[0]?.message === 'string' ? failed[0].message : '',
              }),
            })
          }
        } catch (error) {
          setNotice({ kind: 'error', text: t('deleteFailed', { message: error instanceof Error ? error.message : String(error) }) })
        } finally {
          setBusy(null)
          setPending(null)
          setSelected(new Set())
        }
      }, [busy, descendantCount, includeDescendants, pending, t])

      const isBusy = busy !== null

      return h('div', { className: 'das-section' },
        h('h2', { className: 'das-heading' }, t('title')),
        h('p', { className: 'das-intro' }, t('intro')),
        notice === null ? null : h('div', {
          className: `das-notice das-notice-${notice.kind}`,
          role: notice.kind === 'error' ? 'alert' : 'status',
        },
        h('span', { className: 'das-notice-text' }, notice.text),
        h('button', {
          type: 'button',
          className: 'das-btn',
          onClick: () => setNotice(null),
          'aria-label': t('dismiss'),
        }, t('dismiss'))),
        pending === null ? null : h(ConfirmPanel, {
          t,
          sessionIds: pending.ids,
          labels: pending.labels,
          descendantCount,
          includeDescendants,
          busy: isBusy,
          onToggleDescendants: setIncludeDescendants,
          onCancel: () => setPending(null),
          onConfirm: confirmDelete,
        }),
        h('div', { className: 'das-toolbar' },
          h('label', { className: 'das-search' },
            h('span', { className: 'das-visually-hidden' }, t('searchLabel')),
            h('input', {
              type: 'search',
              value: query,
              placeholder: t('searchPlaceholder'),
              'aria-label': t('searchLabel'),
              onChange: (event) => setQuery(event.currentTarget.value),
            })),
          h('span', { className: 'das-count' }, t('count', { count: rows.length }))),
        selected.size > 0
          ? h('div', { className: 'das-selection' },
            h('span', { className: 'das-selection-label' }, t('selectedCount', { count: selected.size })),
            h('span', { className: 'das-selection-spacer' }),
            h('button', { type: 'button', className: 'das-btn', onClick: () => restoreIds([...selected]), disabled: isBusy }, t('restoreSelected')),
            h('button', { type: 'button', className: 'das-btn das-btn-danger', onClick: () => requestDelete([...selected]), disabled: isBusy }, t('deleteSelected')),
            h('button', { type: 'button', className: 'das-btn', onClick: () => setSelected(new Set()), disabled: isBusy }, t('clearSelection')))
          : null,
        busy === null ? null : h('div', { className: 'das-count', role: 'status' }, t('working')),
        workspaceState === 'loading'
          ? h('p', { className: 'das-empty' }, t('loading'))
          : rows.length === 0
            ? h('p', { className: 'das-empty' }, t('empty'))
            : visibleRows.length === 0
              ? h('p', { className: 'das-empty' }, t('emptyFiltered'))
              : h('ul', { className: 'das-list' },
                h('li', { className: 'das-row', style: { borderBottom: 'none', paddingBottom: 0 } },
                  h('input', {
                    type: 'checkbox',
                    className: 'das-row-check',
                    ref: selectAllRef,
                    checked: allVisibleSelected,
                    disabled: isBusy || selectableVisibleRows.length === 0,
                    onChange: toggleAllVisible,
                    'aria-label': t('selectAll'),
                  }),
                  h('div', { className: 'das-row-main' },
                    h('span', { className: 'das-row-meta' }, t('selectAll')))),
                visibleRows.map((row) => h(Row, {
                  key: row.id,
                  t,
                  row,
                  selected: selected.has(row.id),
                  busy: isBusy,
                  onToggle: () => toggleSelected(row.id),
                  onRestore: () => { restoreIds([row.id]) },
                  onDelete: () => { requestDelete([row.id]) },
                }))))
    }
    /** How long the menu row stays armed for its second click. */
    const CONFIRM_TIMEOUT_MS = 8000

    /**
     * One menu row with no open state: a component must not call a hook
     * conditionally, so the fallback keeps the call order stable.
     * @returns {readonly [boolean, (open: boolean) => void]} a constant pair.
     */
    function useNoMenuOpenState() {
      return [true, noop]
    }

    /** Shared no-op for the constant pair above. */
    function noop() {}

    /**
     * Trash glyph matching the size and stroke weight of the built-in rows.
     * @returns {any} an inline 16px icon.
     */
    function TrashIcon() {
      return h('svg', {
        className: 'das-menu-row-icon',
        viewBox: '0 0 16 16',
        width: 16,
        height: 16,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.4,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
      h('path', { d: 'M3 4.5h10' }),
      h('path', { d: 'M6.2 4.5V3.4a1 1 0 0 1 1-1h1.6a1 1 0 0 1 1 1v1.1' }),
      h('path', { d: 'M4.3 4.5 5 13a1 1 0 0 0 1 .9h4a1 1 0 0 0 1-.9l.7-8.5' }))
    }

    /**
     * Sidebar Session-menu row: "永久删除", red, with an in-place second click.
     * The first click only arms the row — the label turns into an explicit
     * confirmation request — and the second click performs the same permanent
     * deletion the Settings page performs. The row never dismisses the menu on
     * its own; it closes the menu after the Host confirms the deletion, so a
     * failure keeps the row (and its retry) in front of the operator.
     * @param {{ sessionId: string, displayTitle: string, t: Function, useMenuOpenState: Function }} props - captured row identity, dictionary, and the menu's open-state hook.
     */
    function PermanentDeleteMenuItem(props) {
      const { sessionId, displayTitle, t } = props
      const useMenuOpenState = typeof props.useMenuOpenState === 'function' ? props.useMenuOpenState : useNoMenuOpenState
      const [menuOpen, setMenuOpen] = useMenuOpenState()
      const [phase, setPhase] = useState('idle')
      const [message, setMessage] = useState('')
      const timer = useRef(null)
      const buttonRef = useRef(null)

      // The host slot renders plugin items before the built-in Archive row.
      // Move this row directly below the last built-in menu item (Archive)
      // while mounted, and restore its original parent before unmount so React
      // can always detach it cleanly.
      useIsomorphicLayoutEffect(() => {
        const button = buttonRef.current
        if (button === null || typeof button.closest !== 'function') return
        const menu = button.closest('[role="menu"], [data-radix-menu-content]') ?? button.parentElement
        if (menu === null || typeof menu.querySelectorAll !== 'function') return
        const ownMenu = (el) => (el.closest('[role="menu"], [data-radix-menu-content]') ?? el.parentElement) === menu
        let items = Array.from(menu.querySelectorAll('[role="menuitem"]')).filter((item) => item !== button && ownMenu(item))
        if (items.length === 0) {
          items = Array.from(menu.querySelectorAll('button')).filter((item) => item !== button && ownMenu(item))
        }
        const lastItem = items[items.length - 1]
        const originalParent = button.parentElement
        const originalNextSibling = button.nextSibling
        if (lastItem === undefined || lastItem.parentElement === null || originalParent === null) return
        if (lastItem.nextSibling !== button) {
          lastItem.parentElement.insertBefore(button, lastItem.nextSibling)
        }
        // Mirror the built-in Archive row's exact padding, typography, icon
        // size, and gap so the icon and label align vertically with sibling rows.
        if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
          const cs = window.getComputedStyle(lastItem)
          button.style.paddingTop = cs.paddingTop
          button.style.paddingBottom = cs.paddingBottom
          button.style.paddingLeft = cs.paddingLeft
          button.style.paddingRight = cs.paddingRight
          button.style.marginLeft = cs.marginLeft
          button.style.marginRight = cs.marginRight
          button.style.borderRadius = cs.borderRadius
          button.style.minHeight = cs.minHeight
          button.style.fontSize = cs.fontSize
          button.style.lineHeight = cs.lineHeight
          const siblingIcon = typeof lastItem.querySelector === 'function' ? lastItem.querySelector('svg') : null
          if (siblingIcon !== null) {
            const iconCs = window.getComputedStyle(siblingIcon)
            const ownIcon = typeof button.querySelector === 'function' ? button.querySelector('.das-menu-row-icon') : null
            if (ownIcon !== null && iconCs.width && iconCs.height) {
              ownIcon.style.width = iconCs.width
              ownIcon.style.height = iconCs.height
              ownIcon.style.flexBasis = iconCs.width
            }
            const iconParent = siblingIcon.parentElement
            if (iconParent !== null) {
              const iconParentCs = window.getComputedStyle(iconParent)
              const siblingGap = iconParentCs.columnGap && iconParentCs.columnGap !== 'normal'
                ? iconParentCs.columnGap
                : iconParentCs.gap
              if (siblingGap && siblingGap !== 'normal' && siblingGap !== '0px') {
                button.style.gap = siblingGap
              } else if (iconCs.marginRight && iconCs.marginRight !== '0px') {
                button.style.gap = iconCs.marginRight
              }
            }
          }
        }
        return () => {
          if (button.parentElement === originalParent) return
          if (originalNextSibling !== null && originalNextSibling.parentElement === originalParent) {
            originalParent.insertBefore(button, originalNextSibling)
          } else {
            originalParent.appendChild(button)
          }
        }
      }, [])

      const disarm = useCallback(() => {
        if (timer.current === null) return
        clearTimeout(timer.current)
        timer.current = null
      }, [])

      useEffect(() => disarm, [disarm])

      useEffect(() => {
        if (menuOpen === false) {
          disarm()
          setPhase('idle')
          setMessage('')
        }
      }, [menuOpen, disarm])

      useEffect(() => {
        disarm()
        setPhase('idle')
        setMessage('')
      }, [sessionId, disarm])

      const commit = useCallback(async () => {
        disarm()
        setPhase('busy')
        setMessage('')
        try {
          const value = await callApi('delete', { sessionIds: [sessionId], includeDescendants: true, allowUnarchived: true })
          const results = Array.isArray(value?.results) ? value.results : []
          const failed = results.find((result) => result?.ok !== true)
          if (failed !== undefined) {
            setPhase('failed')
            setMessage(typeof failed.message === 'string' ? failed.message : '')
            return
          }
          // The Host removed Workspace accounting and notified the Client
          // catalog; the archive tombstone keeps any remnant out of Ungrouped.
          setMenuOpen(false)
        } catch (error) {
          setPhase('failed')
          setMessage(error instanceof Error ? error.message : String(error))
        }
      }, [disarm, sessionId, setMenuOpen])

      const onClick = useCallback(() => {
        if (phase === 'busy') return
        if (phase === 'confirm' || phase === 'failed') {
          void commit()
          return
        }
        setPhase('confirm')
        setMessage('')
        disarm()
        timer.current = setTimeout(() => {
          timer.current = null
          setPhase('idle')
        }, CONFIRM_TIMEOUT_MS)
      }, [commit, disarm, phase])

      const label = phase === 'confirm'
        ? t('permDeleteConfirm')
        : phase === 'busy'
          ? t('permDeleteBusy')
          : phase === 'failed'
            ? t('permDeleteFailed')
            : t('permDelete')
      const hint = phase === 'failed' && message !== ''
        ? `${t('permDeleteFailed')}：${message}`
        : phase === 'idle'
          ? t('permDeleteHint')
          : phase === 'confirm'
            ? t('permDeleteArmedHint')
            : undefined

      return h('button', {
        ref: buttonRef,
        type: 'button',
        role: 'menuitem',
        className: `das-menu-row${phase === 'confirm' ? ' das-menu-row-armed' : ''}`,
        disabled: phase === 'busy',
        title: hint,
        'aria-label': `${t('permDelete')} ${typeof displayTitle === 'string' && displayTitle !== '' ? displayTitle : sessionId}`,
        onClick,
      },
      h(TrashIcon),
      h('span', { className: 'das-menu-row-text' }, label))
    }

    // #endregion

    /**
     * Register the Settings page and its dictionaries once the slots and
     * locale services are available.
     * @param {import('@deepseek-ai/cordis').Context} ctx - browser plugin context.
     */
    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-archived-sessions: dictionaries')
      ctx.effect(() => installStyles(), 'dsh-archived-sessions: stylesheet')
      const t = ctx.locale.bind(NS)

      // A reconnect makes the Host's live-preferred list resurrect resident
      // deletion remnants before we can hide them. Refresh that baseline first,
      // then ask the Host to replay api-session/removed for every tombstone.
      const connection = ctx.get('connection')
      const sessions = ctx.get('sessions')
      if (connection?.generation !== undefined && typeof sessions?.refresh === 'function') {
        const refreshRemovals = () => {
          if (connection.generation.getSnapshot() === undefined) return
          void sessions.refresh()
            .then(() => callApi('status'))
            .catch(() => { /* The next connection or Settings refresh retries. */ })
        }
        ctx.effect(
          () => connection.generation.subscribe(refreshRemovals),
          'dsh-archived-sessions: reconnect deletion cleanup',
        )
        refreshRemovals()
      }

      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'archived-sessions',
        order: 30,
        label: () => t('nav'),
        locale: NS,
        inject: () => ({ t }),
      }, ArchivedSessionsSection))
      // The sidebar row menu's legacy list: entries render together before the
      // built-in Archive action, own their dismissal, and receive the captured
      // row identity. The row closes over the dictionary instead of declaring
      // its own inject face.
      const PermanentDeleteMenuRow = (slotProps) => h(PermanentDeleteMenuItem, { ...slotProps, t })
      ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register({
        name: 'sidebar.workspaces.session.menu.item',
        id: 'archived-sessions.permanent-delete',
        order: 900,
        locale: NS,
      }, PermanentDeleteMenuRow))
    }

    return {
      inject: ['slots', 'locale'],
      apply,
    }
  },
})
