/**
 * CV Code — the settings page.
 *
 * Layout follows T3 Code's Providers page: a provider list on the left, the
 * selected provider's environment on the right, and the same sections in the
 * same order — status, account, runtime, environment, models. Two differences
 * are deliberate: a row expands instead of opening a window when the pane is
 * too narrow to sit beside the list, and every control is a plain HTML element
 * because this bundle has no build step.
 *
 * The page talks to this bundle's own `/cv-code/` route, so it needs no
 * generated Remote method.
 */

window.__ModuleLoader__.load({
  id: '@local/cv-code',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback } = React

    const T = {
      bg1: 'var(--dsw-alias-bg-layer-1, #fff)',
      bg2: 'var(--dsw-alias-bg-layer-2, #f6f6f6)',
      border: 'var(--dsw-alias-border-l1, #e3e3e3)',
      strong: 'var(--dsw-alias-border-l2, #c9c9c9)',
      text: 'var(--dsw-alias-label-primary, #1a1a1a)',
      muted: 'var(--dsw-alias-label-secondary, #6b6b6b)',
      brand: 'var(--dsw-alias-brand-primary, #247bbf)',
      err: 'var(--dsw-alias-state-error-primary, #d33)',
      ok: 'var(--dsw-alias-state-success-primary, #2a8a4a)',
      warn: 'var(--dsw-alias-state-warn-primary, #b87600)',
      idle: 'var(--dsw-alias-state-idle-primary, #9a9a9a)',
    }

    const S = {
      page: { color: T.text, fontSize: 13, lineHeight: 1.5 },
      head: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 10,
        flexWrap: 'wrap',
        marginBottom: 8,
      },
      headTitle: { fontSize: 14, fontWeight: 600 },
      headMeta: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 11.5, color: T.muted },
      intro: { fontSize: 12, color: T.muted, margin: '0 0 14px', maxWidth: 760 },
      // T3 Code keeps its provider list and its detail pane side by side at every
      // width it supports; wrapping to one column made the same page read as two
      // unrelated screens the moment the settings pane got narrow.
      // T3 Code gives each column its own scroll area inside a fixed-height pane;
      // one long document made the settings page grow without bound and pushed
      // the controls the user came for off screen.
      columns: {
        display: 'flex',
        gap: 14,
        alignItems: 'stretch',
        flexWrap: 'nowrap',
        height: 'calc(100vh - 230px)',
        minHeight: 380,
      },
      listCol: { flex: '0 0 212px', minWidth: 0, display: 'flex', flexDirection: 'column' },
      detailCol: { flex: '1 1 0', minWidth: 0, display: 'flex', flexDirection: 'column' },
      // Phone-width overrides: one column, no fixed pane height, and the list
      // gets a bounded height of its own so the detail is still reachable.
      columnsNarrow: {
        flexDirection: 'column',
        height: 'auto',
        minHeight: 0,
        alignItems: 'stretch',
        flexWrap: 'nowrap',
      },
      listColNarrow: { flex: '0 0 auto', width: '100%' },
      detailColNarrow: { flex: '0 0 auto', width: '100%' },
      list: {
        border: `1px solid ${T.border}`,
        borderRadius: 12,
        background: T.bg1,
        overflowY: 'auto',
        overflowX: 'hidden',
        flex: '1 1 auto',
        minHeight: 0,
      },
      item: {
        display: 'flex',
        alignItems: 'center',
        gap: 9,
        padding: '9px 11px',
        cursor: 'pointer',
        borderTop: `1px solid ${T.border}`,
      },
      itemActive: { background: T.bg2, boxShadow: `inset 0 0 0 1.5px ${T.brand}` },
      itemMain: { flex: 1, minWidth: 0 },
      itemTop: { display: 'flex', alignItems: 'baseline', gap: 6, minWidth: 0 },
      itemName: {
        fontSize: 12.5,
        fontWeight: 600,
        whiteSpace: 'nowrap',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
      },
      itemVersion: { fontSize: 10.5, color: T.muted, flex: '0 0 auto' },
      itemStatus: { display: 'flex', alignItems: 'center', gap: 5, fontSize: 11, marginTop: 1 },
      itemStatusText: { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
      badgeDot: { width: 6, height: 6, borderRadius: 3, flex: '0 0 auto' },
      addRow: {
        width: '100%',
        textAlign: 'left',
        font: 'inherit',
        fontSize: 12,
        color: T.muted,
        background: 'transparent',
        border: 'none',
        borderTop: `1px dashed ${T.border}`,
        padding: '10px 12px',
        cursor: 'pointer',
      },
      detail: {
        border: `1px solid ${T.border}`,
        borderRadius: 12,
        background: T.bg1,
        padding: '14px 16px 18px',
        overflowY: 'auto',
        overflowX: 'hidden',
        flex: '1 1 auto',
        minHeight: 0,
      },
      detailHead: { display: 'flex', alignItems: 'center', gap: 9, marginBottom: 2 },
      detailName: { fontSize: 14, fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
      detailSub: {
        fontSize: 11,
        color: T.muted,
        fontFamily: 'ui-monospace, monospace',
        whiteSpace: 'nowrap',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
      },
      sectionHead: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
        // T3 separates groups with whitespace, not rules: a line per section made
        // the pane look like a form instead of a settings page.
        margin: '18px 0 4px',
      },
      sectionTitle: { fontSize: 13, fontWeight: 600, color: T.text },
      formRow: { display: 'grid', gridTemplateColumns: '92px minmax(0,1fr)', gap: 10, alignItems: 'start', marginBottom: 9 },
      formLabel: { fontSize: 12, color: T.muted, paddingTop: 6 },
      formControl: { minWidth: 0 },
      hint: { fontSize: 10.5, color: T.muted, marginTop: 3, wordBreak: 'break-word' },
      input: {
        font: 'inherit',
        fontSize: 12.5,
        padding: '5px 8px',
        borderRadius: 7,
        border: `1px solid ${T.strong}`,
        background: T.bg1,
        color: T.text,
        width: '100%',
        boxSizing: 'border-box',
        minWidth: 0,
      },
      mono: {
        font: 'inherit',
        fontFamily: 'ui-monospace, monospace',
        fontSize: 11.5,
        padding: '5px 8px',
        borderRadius: 7,
        border: `1px solid ${T.strong}`,
        background: T.bg1,
        color: T.text,
        width: '100%',
        boxSizing: 'border-box',
        minWidth: 0,
      },
      inline: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' },
      btn: {
        font: 'inherit',
        fontSize: 12,
        padding: '4px 10px',
        borderRadius: 7,
        border: `1px solid ${T.strong}`,
        background: T.bg1,
        color: T.text,
        cursor: 'pointer',
        whiteSpace: 'nowrap',
      },
      btnPrimary: {
        // The brand token is the page's accent, not a fill: on a monochrome
        // theme it resolves to near-white, and white-on-white made the loudest
        // button the only one nobody could read.
        font: 'inherit',
        fontSize: 12,
        fontWeight: 600,
        padding: '4px 12px',
        borderRadius: 7,
        border: `1px solid ${T.brand}`,
        background: 'transparent',
        color: T.brand,
        cursor: 'pointer',
        whiteSpace: 'nowrap',
      },
      btnDanger: {
        font: 'inherit',
        fontSize: 12,
        padding: '4px 10px',
        borderRadius: 7,
        border: `1px solid ${T.border}`,
        background: 'transparent',
        color: T.err,
        cursor: 'pointer',
        whiteSpace: 'nowrap',
      },
      iconBtn: {
        font: 'inherit',
        fontSize: 11,
        lineHeight: 1,
        width: 22,
        height: 22,
        borderRadius: 6,
        border: `1px solid ${T.border}`,
        background: 'transparent',
        color: T.muted,
        cursor: 'pointer',
        flex: '0 0 auto',
        padding: 0,
      },
      rowLine: { display: 'flex', gap: 6, alignItems: 'center', marginBottom: 6 },
      modelRow: { display: 'flex', alignItems: 'center', gap: 7, padding: '5px 0', borderTop: `1px solid ${T.border}` },
      modelName: {
        fontSize: 12.5,
        fontWeight: 600,
        whiteSpace: 'nowrap',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        flex: '0 1 auto',
        minWidth: 0,
      },
      modelId: {
        fontSize: 10.5,
        color: T.muted,
        fontFamily: 'ui-monospace, monospace',
        whiteSpace: 'nowrap',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        flex: '1 1 auto',
        minWidth: 0,
      },
      actions: { display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 14, paddingTop: 12, borderTop: `1px solid ${T.border}` },
      msg: { fontSize: 11.5, marginTop: 8, whiteSpace: 'pre-wrap' },
      empty: { color: T.muted, fontSize: 12, padding: '12px 2px' },
      presetGrid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill,minmax(150px,1fr))', gap: 6 },
      preset: {
        textAlign: 'left',
        font: 'inherit',
        fontSize: 12,
        padding: '8px 10px',
        borderRadius: 8,
        border: `1px solid ${T.border}`,
        background: T.bg1,
        color: T.text,
        cursor: 'pointer',
        lineHeight: 1.35,
      },
      box: {
        marginTop: 4,
        marginBottom: 10,
        padding: '8px 10px',
        borderRadius: 8,
        border: `1px solid ${T.border}`,
        background: T.bg2,
      },
      installCmd: {
        display: 'block',
        marginTop: 3,
        fontFamily: 'ui-monospace, monospace',
        fontSize: 11.5,
        color: T.text,
        wordBreak: 'break-all',
      },
      code: { fontFamily: 'ui-monospace, monospace', fontSize: 11 },
    }

    async function call(path, body) {
      const response = await fetch(`/cv-code/${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: body === undefined ? undefined : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      const text = await response.text()
      let payload = {}
      try {
        payload = text.length > 0 ? JSON.parse(text) : {}
      } catch {
        payload = { error: text.slice(0, 200) }
      }
      if (!response.ok || payload.error !== undefined) throw new Error(payload.error ?? `HTTP ${response.status}`)
      return payload
    }

    /** Models as objects, tolerating the id-only form an older host returned. */
    function modelList(raw) {
      return (raw ?? []).map((model) => (typeof model === 'string' ? { id: model, name: model } : model))
    }

    /** What the list and the detail panel agree on about one provider. */
    function statusOf(route) {
      const models = modelList(route.models)
      const live = models.filter((model) => model.disabled !== true)
      if (route.enabled === false) {
        return { tone: T.idle, text: '已停用', detail: '保留配置，但不出现在模型选择器里' }
      }
      if (!route.installed) {
        return { tone: T.err, text: '未安装', detail: '这台机器上找不到这个命令' }
      }
      if (models.length === 0) {
        return { tone: T.warn, text: '需要处理', detail: '还不知道它有哪些模型；点「重新发现」问一次' }
      }
      if (live.length === 0) {
        return { tone: T.warn, text: '需要处理', detail: '所有模型都被停用了' }
      }
      return { tone: T.ok, text: '可用', detail: `${live.length} 个模型可用` }
    }

    /** A version line, shown the way T3 shows "v2.5.1". */
    function versionText(entry) {
      const raw = entry?.version
      if (typeof raw !== 'string' || raw.trim().length === 0) return undefined
      const value = raw.trim().split(/\r?\n/)[0].slice(0, 24)
      return /^\d/.test(value) ? `v${value}` : value
    }

    /** "刚刚 / 3 分钟前", recomputed on each render. */
    function since(when) {
      if (typeof when !== 'number') return '还没检查'
      const seconds = Math.max(0, Math.round((Date.now() - when) / 1000))
      if (seconds < 45) return '刚刚'
      const minutes = Math.round(seconds / 60)
      if (minutes < 60) return `${minutes} 分钟前`
      const hours = Math.round(minutes / 60)
      if (hours < 24) return `${hours} 小时前`
      return `${Math.round(hours / 24)} 天前`
    }

    /**
     * True on a phone-width viewport.
     *
     * The locked two-column layout that matches T3 Code assumes a desktop pane;
     * on a 390px screen it leaves the detail unusably narrow, so narrow screens go
     * back to one column and let the page scroll normally.
     * @returns whether the viewport is narrow.
     */
    function useNarrow() {
      const read = () => typeof window !== 'undefined' && window.innerWidth < 720
      const [narrow, setNarrow] = useState(read)
      useEffect(() => {
        if (typeof window === 'undefined') return undefined
        const onResize = () => setNarrow(read())
        window.addEventListener('resize', onResize)
        window.addEventListener('orientationchange', onResize)
        return () => {
          window.removeEventListener('resize', onResize)
          window.removeEventListener('orientationchange', onResize)
        }
      }, [])
      return narrow
    }

    /** The toggle T3 puts on every row. Clicking it must not select the row. */
function Switch({ checked, onChange, disabled, label }) {
      return h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': checked ? 'true' : 'false',
        'aria-label': label,
        title: checked ? '停用' : '启用',
        disabled,
        onClick: (event) => {
          event.stopPropagation()
          if (disabled !== true) onChange(!checked)
        },
        style: {
          width: 34,
          height: 20,
          borderRadius: 10,
          border: 'none',
          padding: 0,
          flex: '0 0 auto',
          position: 'relative',
          cursor: disabled === true ? 'default' : 'pointer',
          transition: 'background .15s',
          opacity: disabled === true ? 0.45 : 1,
          background: checked ? T.brand : 'var(--dsw-alias-bg-layer-3, #cfcfcf)',
        },
      },
        h('span', {
          style: {
            position: 'absolute',
            top: 2,
            left: checked ? 16 : 2,
            width: 16,
            height: 16,
            borderRadius: 8,
            background: '#fff',
            boxShadow: '0 1px 2px rgba(0,0,0,.35)',
            transition: 'left .15s',
          },
        }),
      )
    }

    function Monogram({ label, tone }) {
      const letter = (typeof label === 'string' && label.trim().length > 0 ? label.trim() : '?')
        .slice(0, 1)
        .toUpperCase()
      return h('div', {
        style: {
          width: 26,
          height: 26,
          borderRadius: 7,
          flex: '0 0 auto',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          fontSize: 12,
          fontWeight: 700,
          color: tone ?? T.text,
          background: T.bg2,
          border: `1px solid ${T.border}`,
        },
      }, letter)
    }

    function TrashIcon() {
      return h('svg', {
        width: 14,
        height: 14,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      },
        h('path', { d: 'M4 7h16' }),
        h('path', { d: 'M9 7V5h6v2' }),
        h('path', { d: 'M6 7l1 13h10l1-13' }),
      )
    }

    function Section({ title, right, children }) {
      return h('div', null,
        h('div', { style: S.sectionHead },
          h('span', { style: S.sectionTitle }, title),
          right ?? null,
        ),
        children,
      )
    }

    function Row({ label, hint, children }) {
      return h('div', { style: S.formRow },
        h('div', { style: S.formLabel }, label),
        h('div', { style: S.formControl },
          children,
          hint !== undefined && hint !== null ? h('div', { style: S.hint }, hint) : null,
        ),
      )
    }

    /** One row of "name → input → ✕", used for args and env. */
    function ListRow({ children, onRemove, removeLabel }) {
      return h('div', { style: S.rowLine },
        children,
        h('button', { type: 'button', style: S.iconBtn, title: removeLabel, onClick: onRemove }, '✕'),
      )
    }

    const OPTION_LABELS = {
      mode: '权限模式',
      model: '默认模型',
      thought_level: '思考强度',
      sandbox: '沙箱',
      output_style: '输出风格',
    }

    /** What the agent's current value is called, for the empty (default) choice. */
    function currentName(option) {
      const hit = (option.options ?? []).find((item) => item.id === option.currentValue)
      return hit?.name ?? option.currentValue ?? '未指定'
    }

    function AddPanel({ presets, detected, onPicked, onAdded, onClose }) {
      const [busy, setBusy] = useState('')
      const [error, setError] = useState('')
      const [custom, setCustom] = useState({ id: '', command: '', args: '--acp', label: '' })
      const local = new Map((detected ?? []).map((entry) => [entry.id, entry]))
      const installed = (detected ?? []).filter((entry) => entry.detected)

      const add = async (body) => {
        setBusy(body.id ?? 'custom')
        setError('')
        try {
          const result = await call('add', body)
          onAdded(result.id)
        } catch (failure) {
          setError(failure.message)
        } finally {
          setBusy('')
        }
      }

      return h('div', { style: S.detail },
        h('div', { style: S.detailHead },
          h('div', { style: { flex: 1, minWidth: 0 } },
            h('div', { style: S.detailName }, '添加提供方'),
            h('div', { style: S.detailSub }, '已装在本机的会直接接过来，不复制第二份'),
          ),
          h('button', { style: S.btn, onClick: onClose }, '收起'),
        ),

        h('div', { style: { ...S.hint, margin: '6px 0 10px' } },
          installed.length > 0
            ? `本机已装：${installed.map((entry) => entry.label).join('、')}`
            : '这台机器上还没找到可用的 agent；可以在下面的表单里填一个命令。'),

        h('div', { style: S.presetGrid },
          presets.map((preset) => {
            const seen = local.get(preset.id)
            const added = seen?.added === true
            return h('button', {
              key: preset.id,
              style: { ...S.preset, opacity: added ? 0.65 : 1 },
              disabled: busy !== '',
              title: seen?.path ?? undefined,
              onClick: () => {
                if (added) {
                  onPicked(preset.id)
                  return
                }
                add({ id: preset.id, preset: preset.id })
              },
            },
              h('div', { style: { fontWeight: 600 } }, preset.label),
              h('div', { style: { ...S.code, color: T.muted, marginTop: 2 } }, preset.command),
              h('div', {
                style: {
                  fontSize: 10.5,
                  marginTop: 3,
                  color: added ? T.ok : seen?.detected === true ? T.muted : T.warn,
                },
              }, busy === preset.id ? '添加中…' : added ? '已经接入' : seen?.detected === true ? '已装在本机' : '未安装'),
            )
          }),
        ),

        h('div', { style: { ...S.box, marginTop: 12 } },
          h('div', { style: { fontSize: 12, fontWeight: 600, marginBottom: 6 } }, '自定义'),
          h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(130px,1fr))', gap: 6 } },
            h('input', {
              style: S.input,
              placeholder: 'ID（小写、连字符）',
              value: custom.id,
              onChange: (event) => setCustom((c) => ({ ...c, id: event.target.value })),
            }),
            h('input', {
              style: S.input,
              placeholder: '显示名称',
              value: custom.label,
              onChange: (event) => setCustom((c) => ({ ...c, label: event.target.value })),
            }),
            h('input', {
              style: S.mono,
              placeholder: '命令，如 codebuddy',
              value: custom.command,
              onChange: (event) => setCustom((c) => ({ ...c, command: event.target.value })),
            }),
            h('input', {
              style: S.mono,
              placeholder: '参数，如 --acp',
              value: custom.args,
              onChange: (event) => setCustom((c) => ({ ...c, args: event.target.value })),
            }),
          ),
          h('div', { style: { ...S.actions, borderTop: 'none', paddingTop: 0, marginTop: 8 } },
            h('button', {
              style: S.btnPrimary,
              disabled: busy !== '' || custom.id.trim().length === 0 || custom.command.trim().length === 0,
              onClick: () =>
                add({
                  id: custom.id.trim(),
                  command: custom.command.trim(),
                  label: custom.label.trim() || undefined,
                  args: custom.args.split(/\s+/).filter(Boolean),
                }),
            }, busy === 'custom' ? '添加中…' : '添加自定义'),
          ),
        ),

        error.length > 0 ? h('div', { style: { ...S.msg, color: T.err } }, error) : null,
      )
    }

    function ChannelDetail({ route, host, version, onChanged, onRemoved }) {
      const [busy, setBusy] = useState('')
      const [message, setMessage] = useState(null)
      const [login, setLogin] = useState(null)
      const [signIn, setSignIn] = useState(null)
      const [confirmRemove, setConfirmRemove] = useState(false)
      const [showAdvanced, setShowAdvanced] = useState(false)
      const [addingModel, setAddingModel] = useState(false)
      const [customModel, setCustomModel] = useState({ id: '', name: '' })
      const [filter, setFilter] = useState('')
      const [hidden, setHidden] = useState({})

      const [draft, setDraft] = useState(() => ({
        label: route.label,
        command: route.command,
        cwd: route.cwd ?? '',
        timeoutMs: String(route.timeoutMs ?? ''),
        contextWindow: String(route.contextWindow ?? ''),
        showReasoning:
          route.showReasoning === false ? 'hide' : route.reasoningLayout === 'raw' ? 'raw' : 'show',
      }))
      const [args, setArgs] = useState(() => (route.args ?? []).map(String))
      const [envRows, setEnvRows] = useState(() =>
        Object.entries(route.env ?? {}).map(([key, value]) => ({ key, value })),
      )
      const [models, setModels] = useState(() => modelList(route.models))
      const [config, setConfig] = useState(() => ({ ...(route.config ?? {}) }))

      // Re-discovery rewrites the list; adopt it, but leave the rows alone
      // while the user is typing them.
      useEffect(() => {
        setModels(modelList(route.models))
      }, [route.models])

      // A provider that was just added has no catalogue yet, and an empty model
      // list reads as a broken integration; ask once on the user's behalf.
      const [asked, setAsked] = useState(false)
      useEffect(() => {
        if (asked) return
        if ((route.models ?? []).length > 0) return
        if (!route.installed) return
        setAsked(true)
        call('catalogue', { id: route.id })
          .then(() => onChanged())
          .catch(() => {
            // The 重新发现 button is the retry path.
          })
      }, [asked, route.id, route.installed, route.models.length, onChanged])

      const status = statusOf(route)

      const act = async (name, fn) => {
        setBusy(name)
        setMessage(null)
        try {
          const result = await fn()
          if (typeof result === 'string') setMessage({ ok: true, text: result })
          return result
        } catch (error) {
          setMessage({ ok: false, text: error.message })
          return undefined
        } finally {
          setBusy('')
        }
      }

      const save = (patch) => act('save', async () => {
        await call('update', { id: route.id, patch })
        onChanged()
        return undefined
      })

      /** Pin one agent option; the value is applied on every later turn. */
      const choose = async (option, value) => {
        const next = { ...config }
        if (value === '') delete next[option.id]
        else next[option.id] = value
        setConfig(next)
        await save({ config: next })
      }

      const patchModels = async (next) => {
        setModels(next)
        await save({
          // Only the fields the store owns travel back: a model the agent
          // advertised keeps its context window across a toggle.
          models: next.map((model) => ({
            id: model.id,
            name: model.name,
            ...(model.disabled === true ? { disabled: true } : {}),
            ...(model.custom === true ? { custom: true } : {}),
            ...(Number.isInteger(model.contextWindow) && model.contextWindow > 0
              ? { contextWindow: model.contextWindow }
              : {}),
          })),
        })
      }

      const toggleModel = (model, on) =>
        patchModels(models.map((item) => {
          if (item.id !== model.id) return item
          const copy = { ...item }
          if (on) delete copy.disabled
          else copy.disabled = true
          return copy
        }))

      const moveModel = (index, delta) => {
        const target = index + delta
        if (target < 0 || target >= models.length) return
        const next = [...models]
        const [moved] = next.splice(index, 1)
        next.splice(target, 0, moved)
        patchModels(next)
      }

      const discover = () => act('catalogue', async () => {
        await call('catalogue', { id: route.id })
        onChanged()
        return '已向 agent 重新询问'
      })

      const startSignIn = () => act('login', async () => {
        const result = await call('login', { id: route.id })
        setLogin(result)
        return '登录页已在浏览器打开，完成后回来点「状态」'
      })

      const checkSignIn = () => act('status', async () => {
        const result = await call('login-status', { id: route.id })
        setSignIn(result)
        return result.signedIn ? '已登录' : result.detail || '还没登录'
      })

      // No terminal to type `npm install -g` into on a phone, so the page runs
      // the preset's own recipe. The server looks the command up by channel, and
      // re-probes it afterwards: npm's exit code alone does not prove the
      // executable is on PATH.
      const install = () => act('install', async () => {
        const result = await call('install', { id: route.id })
        onChanged()
        if (!result.ok) {
          const reason = result.timedOut
            ? '安装超时（五分钟）'
            : result.detail ?? `安装命令退出码 ${result.exitCode}`
          throw new Error(result.output.length > 0 ? `${reason}\n${result.output}` : reason)
        }
        return result.installed ? '装好了，接着点登录' : '装好了，但命令还不在 PATH 里；重启引擎后再看'
      })

      const accountHint = signIn !== null
        ? signIn.signedIn
          ? `已登录：${signIn.detail}`
          : `未登录：${signIn.detail}`
        : route.key?.configured === true
          ? `密钥已存在本机（${route.credential}）；登录态仍由 agent 自己保管。`
          : `在 ${host} 上登录。`

      const liveModels = models.filter((model) => model.disabled !== true)
      const allDisabled = models.length > 0 && liveModels.length === 0
      const shown = models.filter((model) => {
        const needle = filter.trim().toLowerCase()
        if (needle.length === 0) return true
        return `${model.name} ${model.id}`.toLowerCase().includes(needle)
      })
      const options = route.configOptions ?? []

      return h('div', { style: S.detail },
        h('div', { style: S.detailHead },
          h(Monogram, { label: route.label, tone: status.tone }),
          h('div', { style: { flex: 1, minWidth: 0 } },
            h('div', { style: S.detailName }, route.label),
            h('div', { style: S.detailSub }, `${route.command} ${(route.args ?? []).join(' ')}`),
          ),
          confirmRemove
            ? h('div', { style: S.inline },
                h('button', {
                  style: S.btnDanger,
                  disabled: busy !== '',
                  onClick: () => act('remove', async () => {
                    await call('remove', { id: route.id })
                    onRemoved()
                    return undefined
                  }),
                }, '确认删除'),
                h('button', { style: S.iconBtn, title: '取消', onClick: () => setConfirmRemove(false) }, '✕'),
              )
            : h('button', {
                style: S.iconBtn,
                title: '删除这个提供方',
                onClick: () => setConfirmRemove(true),
              }, h(TrashIcon)),
        ),

        h('div', { style: { ...S.hint, marginTop: 4 } }, route.id),

        h(Row, { label: '状态' },
          h('div', { style: { ...S.itemStatus, paddingTop: 5 } },
            h('span', { style: { ...S.badgeDot, background: status.tone } }),
            h('span', { style: { color: status.tone, fontWeight: 600 } }, status.text),
            h('span', { style: { color: T.muted } }, `· ${status.detail}`),
          ),
        ),

        h(Row, { label: '显示名称' },
          h('div', { style: S.inline },
            h('input', {
              style: { ...S.input, flex: '1 1 140px' },
              value: draft.label,
              onChange: (event) => setDraft((c) => ({ ...c, label: event.target.value })),
              onBlur: () => {
                if (draft.label !== route.label) save({ label: draft.label })
              },
            }),
            h('button', {
              style: S.iconBtn,
              title: '恢复默认名称',
              onClick: () => {
                setDraft((c) => ({ ...c, label: route.defaultLabel ?? route.id }))
                save({ label: route.defaultLabel ?? route.id })
              },
            }, '+'),
          ),
        ),

        h(Section, { title: '设置' },
          h(Row, { label: '账户', hint: accountHint },
            h('div', { style: S.inline },
              h('div', {
                style: {
                  ...S.input,
                  flex: '1 1 130px',
                  display: 'flex',
                  alignItems: 'center',
                  color: T.muted,
                },
              }, '提供方默认'),
              h('button', { style: S.btn, disabled: busy !== '', onClick: startSignIn },
                busy === 'login' ? '拉起中…' : '登录'),
              h('button', { style: S.btn, disabled: busy !== '', onClick: checkSignIn },
                busy === 'status' ? '检查中…' : '状态'),
            ),
          ),
        ),

        h(Section, { title: '运行环境' },
          h(Row, { label: 'ACP 来源', hint: '通过本机可执行文件启动，走 ACP stdio' },
            h('input', { style: S.input, value: '本地命令', readOnly: true }),
          ),
          h(Row, {
            label: '可执行文件',
            hint: route.path !== undefined
              ? `解析到 ${route.path}${version !== undefined ? ` · ${version}` : ''}`
              : '这台机器上没找到这个命令；填绝对路径，或点下面的 安装',
          },
            h('input', {
              style: S.mono,
              value: draft.command,
              onChange: (event) => setDraft((c) => ({ ...c, command: event.target.value })),
              onBlur: () => {
                if (draft.command !== route.command) save({ command: draft.command })
              },
            }),
          ),
          !route.installed && route.installer !== undefined
            ? h('div', { style: S.box },
                h('div', { style: { fontSize: 12 } }, '这台机器上还没有这个命令，可以在这里装：'),
                h('code', { style: S.installCmd }, route.installer),
                h('div', { style: { ...S.hint, marginTop: 4 } },
                  '包比较大，可能要几分钟，装的时候别离开这个页面。'),
              )
            : null,
          h('div', { style: { ...S.rowLine, justifyContent: 'space-between', marginTop: 10 } },
            h('span', { style: { fontSize: 12, color: T.muted } }, '参数'),
            h('button', {
              style: S.btn,
              onClick: () => setArgs((current) => [...current, '']),
            }, '+ 添加参数'),
          ),
          h('div', { style: { ...S.hint, marginTop: 0, marginBottom: 6 } },
            '按启动顺序原样传入；留空表示使用默认的 --acp。'),
          args.length === 0
            ? h('div', { style: S.empty }, '没有参数。')
            : args.map((value, index) => h(ListRow, {
                key: index,
                removeLabel: '移除这个参数',
                onRemove: () => {
                  const next = args.filter((_, position) => position !== index)
                  setArgs(next)
                  save({ args: next })
                },
              },
                h('input', {
                  style: S.mono,
                  value,
                  placeholder: '参数',
                  onChange: (event) =>
                    setArgs((current) => current.map((item, position) => (position === index ? event.target.value : item))),
                  onBlur: () => {
                    const cleaned = args.map((item) => item.trim()).filter(Boolean)
                    save({ args: cleaned })
                  },
                }),
              )),
        ),

        h(Section, { title: '环境' },
          h('div', { style: { ...S.rowLine, justifyContent: 'space-between' } },
            h('span', { style: { fontSize: 12, color: T.muted } }, '变量'),
            h('button', {
              style: S.btn,
              onClick: () => setEnvRows((current) => [...current, { key: '', value: '' }]),
            }, '+ 添加变量'),
          ),
          h('div', { style: { ...S.hint, marginTop: 0, marginBottom: 6 } },
            '各实例的 API 密钥、基础 URL 和其他 CLI 设置；保存在本机的插件配置里。'),
          envRows.length === 0
            ? h('div', { style: S.empty }, '没有环境变量。')
            : envRows.map((row, index) => h(ListRow, {
                key: index,
                removeLabel: '移除这个变量',
                onRemove: () => {
                  const next = envRows.filter((_, position) => position !== index)
                  setEnvRows(next)
                  const env = {}
                  for (const item of next) {
                    if (item.key.trim().length > 0) env[item.key.trim()] = item.value
                  }
                  save({ env })
                },
              },
                h('input', {
                  style: { ...S.mono, flex: '1 1 40%' },
                  value: row.key,
                  placeholder: 'KEY',
                  onChange: (event) =>
                    setEnvRows((current) =>
                      current.map((item, position) =>
                        position === index ? { ...item, key: event.target.value } : item,
                      ),
                    ),
                  onBlur: () => {
                    const env = {}
                    for (const item of envRows) {
                      if (item.key.trim().length > 0) env[item.key.trim()] = item.value
                    }
                    save({ env })
                  },
                }),
                h('input', {
                  style: { ...S.input, flex: '1 1 40%' },
                  type: hidden[row.key] === true ? 'password' : 'text',
                  value: row.value,
                  placeholder: 'VALUE',
                  onChange: (event) =>
                    setEnvRows((current) =>
                      current.map((item, position) =>
                        position === index ? { ...item, value: event.target.value } : item,
                      ),
                    ),
                  onBlur: () => {
                    const env = {}
                    for (const item of envRows) {
                      if (item.key.trim().length > 0) env[item.key.trim()] = item.value
                    }
                    save({ env })
                  },
                }),
                h('button', {
                  style: S.iconBtn,
                  title: hidden[row.key] === true ? '显示' : '隐藏',
                  onClick: () =>
                    setHidden((current) => ({ ...current, [row.key]: current[row.key] !== true })),
                }, hidden[row.key] === true ? '显' : '隐'),
              )),
        ),

        h(Section, {
          title: '模型',
          right: h('span', { style: { fontSize: 11, color: T.muted } },
            `${liveModels.length} / ${models.length} 个模型`),
        },
          h('div', { style: { ...S.inline, marginBottom: 6 } },
            h('input', {
              style: { ...S.input, flex: '1 1 140px' },
              placeholder: '筛选模型',
              value: filter,
              onChange: (event) => setFilter(event.target.value),
            }),
            h('button', {
              style: S.btn,
              disabled: models.length === 0 || busy !== '',
              onClick: () => {
                const next = models.map((model) => {
                  const copy = { ...model }
                  if (allDisabled) delete copy.disabled
                  else copy.disabled = true
                  return copy
                })
                patchModels(next)
              },
            }, allDisabled ? '全部启用' : '全部停用'),
            h('button', {
              style: S.btn,
              onClick: () => setAddingModel((open) => !open),
            }, addingModel ? '取消' : '+ 添加自定义模型'),
          ),

          models.length === 0
            ? h('div', { style: S.empty }, '这个 agent 还没上报模型，点下面的「重新发现」问一次。')
            : shown.length === 0
              ? h('div', { style: S.empty }, '没有匹配的模型。')
              : shown.map((model) => {
                  const index = models.findIndex((item) => item.id === model.id)
                  return h('div', { key: model.id, style: S.modelRow },
                    h('span', { style: S.modelName }, model.name),
                    h('span', { style: S.modelId }, model.id),
                    model.custom === true
                      ? h('span', { style: { ...S.code, color: T.muted, flex: '0 0 auto' } }, '自定义')
                      : null,
                    h('button', {
                      style: { ...S.iconBtn, opacity: index === 0 ? 0.35 : 1 },
                      title: '上移',
                      disabled: index === 0,
                      onClick: () => moveModel(index, -1),
                    }, '↑'),
                    h('button', {
                      style: { ...S.iconBtn, opacity: index === models.length - 1 ? 0.35 : 1 },
                      title: '下移',
                      disabled: index === models.length - 1,
                      onClick: () => moveModel(index, 1),
                    }, '↓'),
                    h(Switch, {
                      checked: model.disabled !== true,
                      disabled: busy !== '',
                      label: `${model.name} 是否可用`,
                      onChange: (on) => toggleModel(model, on),
                    }),
                  )
                }),

          addingModel
            ? h('div', { style: { ...S.box, marginTop: 8 } },
                h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(120px,1fr))', gap: 6 } },
                  h('input', {
                    style: S.input,
                    placeholder: '显示名称',
                    value: customModel.name,
                    onChange: (event) => setCustomModel((c) => ({ ...c, name: event.target.value })),
                  }),
                  h('input', {
                    style: S.mono,
                    placeholder: '模型 ID',
                    value: customModel.id,
                    onChange: (event) => setCustomModel((c) => ({ ...c, id: event.target.value })),
                  }),
                ),
                h('div', { style: { ...S.actions, borderTop: 'none', paddingTop: 0, marginTop: 8 } },
                  h('button', {
                    style: S.btnPrimary,
                    disabled: customModel.id.trim().length === 0,
                    onClick: () => {
                      const id = customModel.id.trim()
                      if (models.some((model) => model.id === id)) {
                        setMessage({ ok: false, text: `模型 ${id} 已经在列表里` })
                        return
                      }
                      const next = [...models, { id, name: customModel.name.trim() || id, custom: true }]
                      setCustomModel({ id: '', name: '' })
                      setAddingModel(false)
                      patchModels(next)
                    },
                  }, '添加'),
                ),
              )
            : null,
        ),

        h('div', { style: { ...S.rowLine, marginTop: 14, justifyContent: 'space-between' } },
          h('span', { style: { fontSize: 12, color: T.muted } }, '高级'),
          h('button', { style: S.btn, onClick: () => setShowAdvanced((open) => !open) },
            showAdvanced ? '收起' : '展开'),
        ),

        showAdvanced
          ? h('div', { style: { marginTop: 6 } },
              h(Row, {
                label: '工具权限',
                hint: '只读会拒绝 agent 的写文件和执行命令请求；默认交给 agent 自己的权限模式',
              },
                h('select', {
                  style: S.input,
                  value: route.permissions === 'read-only' ? 'read-only' : 'auto',
                  onChange: (event) =>
                    save({ permissions: event.target.value === 'read-only' ? 'read-only' : '' }),
                },
                  h('option', { value: 'auto' }, '跟随 agent（默认）'),
                  h('option', { value: 'read-only' }, '只读：不许写文件、不许执行命令'),
                ),
              ),
              h(Row, { label: '工作目录', hint: 'agent 在哪干活；留空用当前会话的目录' },
                h('input', {
                  style: S.mono,
                  value: draft.cwd,
                  placeholder: 'D:/path/to/project',
                  onChange: (event) => setDraft((c) => ({ ...c, cwd: event.target.value })),
                  onBlur: () => {
                    if (draft.cwd !== (route.cwd ?? '')) save({ cwd: draft.cwd })
                  },
                }),
              ),
              h(Row, { label: '超时', hint: '毫秒；长任务要留够' },
                h('input', {
                  style: S.input,
                  inputMode: 'numeric',
                  value: draft.timeoutMs,
                  onChange: (event) => setDraft((c) => ({ ...c, timeoutMs: event.target.value })),
                  onBlur: () => save({ timeoutMs: Number(draft.timeoutMs) || undefined }),
                }),
              ),
              h(Row, { label: '上下文窗口', hint: 'tokens；agent 报了就用它的，这里可覆盖' },
                h('input', {
                  style: S.input,
                  inputMode: 'numeric',
                  placeholder: '200000',
                  value: draft.contextWindow,
                  onChange: (event) => setDraft((c) => ({ ...c, contextWindow: event.target.value })),
                  onBlur: () => save({ contextWindow: Number(draft.contextWindow) || undefined }),
                }),
              ),
              h(Row, { label: '思考过程', hint: '自动分段只在句子结尾加换行，不改字；原样是 agent 发来的字节' },
                h('select', {
                  style: S.input,
                  value: draft.showReasoning,
                  onChange: (event) => {
                    const value = event.target.value
                    setDraft((c) => ({ ...c, showReasoning: value }))
                    save({
                      showReasoning: value !== 'hide',
                      reasoningLayout: value === 'raw' ? 'raw' : null,
                    })
                  },
                },
                  h('option', { value: 'show' }, '显示（自动分段）'),
                  h('option', { value: 'raw' }, '显示（原样）'),
                  h('option', { value: 'hide' }, '隐藏'),
                ),
              ),
              options.length === 0
                ? h('div', { style: S.empty }, '这个 agent 没上报 agent 选项。')
                : options.map((option) => h(Row, {
                    key: option.id,
                    label: OPTION_LABELS[option.id] ?? option.name,
                    hint: option.description ?? `${option.options.length} 个可选`,
                  },
                    h('select', {
                      style: S.input,
                      value: config[option.id] ?? '',
                      onChange: (event) => choose(option, event.target.value),
                    },
                      h('option', { value: '' }, `（默认 · ${currentName(option)}）`),
                      option.options.map((item) =>
                        h('option', { key: item.id, value: item.id }, `${item.name} — ${item.id}`)),
                    ),
                  )),
            )
          : null,

        login !== null
          ? h('div', { style: S.box },
              h('div', { style: { fontSize: 11.5, color: T.muted } }, '在浏览器里完成登录，然后回来点「状态」'),
              h('a', {
                href: login.url,
                target: '_blank',
                rel: 'noreferrer',
                style: { fontSize: 12, color: T.brand, wordBreak: 'break-all' },
              }, login.url),
            )
          : null,

        h('div', { style: S.actions },
          !route.installed && route.installer !== undefined
            ? h('button', { style: S.btnPrimary, disabled: busy !== '', onClick: install },
                busy === 'install' ? '安装中…' : '安装')
            : null,
          h('button', {
            style: S.btnPrimary,
            disabled: busy !== '',
            onClick: () => act('probe', async () => {
              const result = await call('probe', { id: route.id })
              const tail = result.reasoning.length > 0 ? `（思考 ${result.reasoning.slice(0, 40)}…）` : ''
              return result.reply.length > 0 ? `通了：${result.reply}${tail}` : '连上了，但没返回文本'
            }),
          }, busy === 'probe' ? '测试中…' : '测试'),
          h('button', { style: S.btn, disabled: busy !== '', onClick: discover },
            busy === 'catalogue' ? '询问中…' : '重新发现'),
        ),

        message !== null
          ? h('div', { style: { ...S.msg, color: message.ok ? T.ok : T.err } }, message.text)
          : null,
      )
    }

    function CvCodePage() {
      const [state, setState] = useState(null)
      const [error, setError] = useState('')
      const [selectedId, setSelectedId] = useState(null)
      const [adding, setAdding] = useState(false)
      const [checking, setChecking] = useState(false)
      const [toggling, setToggling] = useState(null)
      const narrow = useNarrow()

      const load = useCallback(async () => {
        try {
          const next = await call('state')
          setState(next)
          setError('')
          setSelectedId((current) => {
            const routes = next.routes ?? []
            if (current !== null && routes.some((route) => route.id === current)) return current
            const preferred = routes.find((route) => route.enabled !== false) ?? routes[0]
            return preferred === undefined ? null : preferred.id
          })
        } catch (failure) {
          setError(failure.message)
        }
      }, [])

      useEffect(() => {
        load()
      }, [load])

      // Relative times age while the page is open; a slow tick is enough.
      const [, bump] = useState(0)
      useEffect(() => {
        const timer = setInterval(() => bump((value) => value + 1), 30_000)
        return () => clearInterval(timer)
      }, [])

      const recheck = async () => {
        setChecking(true)
        try {
          const result = await call('scan-all', { force: true })
          setState((current) => (current === null ? current : { ...current, checkedAt: result.checkedAt, scanned: result.results, host: result.host }))
        } catch (failure) {
          setError(failure.message)
        } finally {
          setChecking(false)
        }
      }

      const routes = state?.routes ?? []
      const presets = state?.presets ?? []
      const scanned = new Map((state?.scanned ?? []).map((entry) => [entry.id, entry]))
      const selected = routes.find((route) => route.id === selectedId) ?? null

      const setEnabled = async (id, enabled) => {
        setToggling(id)
        try {
          await call('update', { id, patch: { enabled } })
          await load()
        } catch (failure) {
          setError(failure.message)
        } finally {
          setToggling(null)
        }
      }

      return h('div', { style: S.page },
        h('div', { style: S.head },
          h('span', { style: S.headTitle }, '智能体提供方'),
          h('div', { style: S.headMeta },
            h('span', null, `检查时间：${since(state?.checkedAt)}`),
            h('button', { style: S.btn, disabled: checking, onClick: recheck },
              checking ? '检查中…' : '重新检查'),
            h('button', { style: S.btnPrimary, onClick: () => setAdding((open) => !open) },
              adding ? '收起' : '+ 添加'),
          ),
        ),
        h('p', { style: S.intro },
          '每个 agent 用它自己的登录、模型目录和权限策略，额度直接记在你的订阅上。电脑上直接用已装好的 CLI，不另装一份。'),

        error.length > 0 ? h('div', { style: { ...S.msg, color: T.err } }, error) : null,

        state === null
          ? h('div', { style: S.empty }, '读取中…')
          : h('div', { style: narrow ? { ...S.columns, ...S.columnsNarrow } : S.columns },
              h('div', { style: narrow ? { ...S.listCol, ...S.listColNarrow } : S.listCol },
                h('div', { style: S.list },
                  routes.length === 0
                    ? h('div', { style: S.empty }, '还没有提供方。点下面的「添加提供方」。')
                    : routes.map((route, index) => {
                        const status = statusOf(route)
                        const version = versionText(scanned.get(route.id))
                        const active = selectedId === route.id && !adding
                        return h('div', {
                          key: route.id,
                          style: {
                            ...S.item,
                            ...(index === 0 ? { borderTop: 'none' } : null),
                            ...(active ? S.itemActive : null),
                          },
                          onClick: () => {
                            setAdding(false)
                            setSelectedId(route.id)
                          },
                        },
                          h(Monogram, { label: route.label, tone: status.tone }),
                          h('div', { style: S.itemMain },
                            h('div', { style: S.itemTop },
                              h('span', { style: S.itemName }, route.label),
                              version !== undefined ? h('span', { style: S.itemVersion }, version) : null,
                            ),
                            h('div', { style: S.itemStatus },
                              h('span', { style: { ...S.badgeDot, background: status.tone } }),
                              h('span', { style: { ...S.itemStatusText, color: status.tone } }, status.text),
                            ),
                          ),
                          h(Switch, {
                            checked: route.enabled !== false,
                            disabled: toggling !== null,
                            label: `${route.label} 是否启用`,
                            onChange: (value) => setEnabled(route.id, value),
                          }),
                        )
                      }),
                  h('button', {
                    style: S.addRow,
                    onClick: () => setAdding(true),
                  }, '+ 添加提供方'),
                ),
              ),

              h('div', { style: narrow ? { ...S.detailCol, ...S.detailColNarrow } : S.detailCol },
                adding
                  ? h(AddPanel, {
                      presets,
                      detected: state?.detected ?? [],
                      onPicked: (id) => {
                        setAdding(false)
                        setSelectedId(id)
                      },
                      onAdded: async (id) => {
                        setAdding(false)
                        await load()
                        if (typeof id === 'string') setSelectedId(id)
                      },
                      onClose: () => setAdding(false),
                    })
                  : selected !== null
                    ? h(ChannelDetail, {
                        key: selected.id,
                        route: selected,
                        host: state?.host ?? '本机',
                        version: versionText(scanned.get(selected.id)),
                        onChanged: load,
                        onRemoved: () => {
                          setSelectedId(null)
                          load()
                        },
                      })
                    : h('div', { style: S.detail },
                        h('div', { style: S.empty }, '左边选一个提供方，或者点「+ 添加」。'),
                      ),
              ),
            ),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            { name: 'settings.section', id: 'cv-code', order: 30, label: '订阅模型' },
            CvCodePage,
          ),
        )
      },
    }
  },
})
