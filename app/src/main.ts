import './style.css'
import { EditorState } from '@codemirror/state'
import {
  EditorView,
  keymap,
  highlightSpecialChars,
  drawSelection,
  dropCursor
} from '@codemirror/view'
import { history, defaultKeymap, historyKeymap } from '@codemirror/commands'
import { indentOnInput, bracketMatching } from '@codemirror/language'
import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete'
import { searchKeymap, highlightSelectionMatches } from '@codemirror/search'
import type { Extension } from '@codemirror/state'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import {
  liveMarkdown,
  setTableAnnotations,
  openTableAnnotation,
  isInsideTable,
  sanitizeTableText
} from './live-markdown'
import { editorContextMenu } from './editor-menu'
import { formattingKeymap } from './editor-commands'
import { yCollab, yUndoManagerKeymap } from 'y-codemirror.next'
import { isTauri } from '@tauri-apps/api/core'
import { EncryptedRelayProvider } from './encrypted-provider'
import { iconSvg, iconEl, type IconName } from './icons'
import * as random from 'lib0/random'
import {
  inviteLink,
  openEncryptedRoom,
  openNote,
  openRoom,
  roomForNote,
  rotateShare,
  shareNote,
  sharedTitle,
  type NoteSession,
  type UserInfo
} from './collab'
import {
  initVault,
  listNotes,
  listEntries,
  createNote,
  createFolder,
  renameNote,
  moveFolder,
  writeNote,
  watchVault,
  activateVault,
  pickVaultFolder,
  recentVaults,
  getVaultRoot,
  vaultName,
  isObsidianVault,
  trashNote,
  trashFolder,
  duplicateNote,
  duplicateFolder,
  revealInFileManager,
  logFsError,
  type VaultEntries
} from './vault'
import {
  commentsMap,
  createThread,
  replyToThread,
  setThreadResolved,
  deleteThread,
  threadViews,
  type ThreadView
} from './comments'
import { commentsExtension, setCommentRanges } from './comments-editor'
import {
  attachMentionAutocomplete,
  mentions,
  participantNames,
  renderTextWithMentions
} from './mentions'
import {
  acceptSuggestion,
  createSuggestion,
  rejectSuggestion,
  suggestionsMap,
  suggestionViews,
  type SuggestionView
} from './suggestions'
import { suggestionsExtension, setSuggestRanges } from './suggestions-editor'
import { createVersion, listVersions, textAtVersion, type VersionView } from './versions'

const userColors = [
  { color: '#30bced', light: '#30bced33' },
  { color: '#6eeb83', light: '#6eeb8333' },
  { color: '#ffbc42', light: '#ffbc4233' },
  { color: '#ecd444', light: '#ecd44433' },
  { color: '#ee6352', light: '#ee635233' },
  { color: '#9ac2c9', light: '#9ac2c933' },
  { color: '#8acb88', light: '#8acb8833' },
  { color: '#1be7ff', light: '#1be7ff33' }
]
const defaultNames = ['Лиса', 'Сова', 'Ёж', 'Кит', 'Рысь', 'Барсук', 'Енот', 'Выдра']

const userColor = userColors[random.uint32() % userColors.length]
const user: UserInfo = {
  name:
    localStorage.getItem('franke-user-name') ??
    `${defaultNames[random.uint32() % defaultNames.length]}-${random.uint32() % 100}`,
  color: userColor.color,
  colorLight: userColor.light
}

// --- Каркас UI ---
const inTauri = isTauri()
const app = document.querySelector<HTMLDivElement>('#app')!
app.innerHTML = `
  ${
    inTauri
      ? `<aside id="sidebar">
           <div class="sidebar-head">
             <button id="vault-switch" class="vault-switch" title="Сменить вольт">
               <span id="vault-name"></span>
               <span id="vault-obsidian" class="obsidian-badge hidden" title="Вольт Obsidian — Franke работает с ним напрямую">◆</span>
               <span class="vault-caret">${iconSvg('chevronDown', 16)}</span>
             </button>
             <span class="sidebar-actions">
               <button id="new-note" title="Новая заметка">${iconSvg('noteAdd')}</button>
               <button id="new-folder" title="Новая папка">${iconSvg('newFolder')}</button>
             </span>
           </div>
           <nav id="file-tree"></nav>
           <div class="sidebar-version" id="sidebar-version"></div>
         </aside>
         <div class="resizer" id="sidebar-resizer" title="Потяните, чтобы изменить ширину (двойной клик — сброс)"></div>`
      : ''
  }
  <div class="main">
    <header>
      <span class="logo">Franke</span>
      <span class="doc-name" id="doc-name"></span>
      ${inTauri ? `<button id="rename-note" title="Переименовать">${iconSvg('edit')}</button>` : ''}
      ${inTauri ? '<button id="share-note" title="Поделиться заметкой">Поделиться</button>' : ''}
      <span class="spacer"></span>
      <button id="history-btn" title="История версий">${iconSvg('history')}</button>
      <button id="mention-bell" class="hidden" title="Упоминания вас">${iconSvg('bell')}<span id="mention-count">0</span></button>
      <span class="status" id="status"><span class="indicator"></span><span id="status-text">подключение…</span><span id="status-lock" class="hidden" title="Сквозное шифрование включено">${iconSvg('lock', 14)}</span></span>
      <span class="user-badge">
        <span class="dot" id="user-dot"></span>
        <input id="user-name" title="Ваше имя (видно другим участникам)" />
      </span>
    </header>
    <div class="work-row">
      <div class="editor-wrap"><div id="editor" style="display:contents"></div></div>
      <div class="resizer hidden" id="panel-resizer" title="Потяните, чтобы изменить ширину (двойной клик — сброс)"></div>
      <aside id="comments-panel" class="hidden">
        <div class="comments-head">
          <span>Обсуждение</span>
          <button id="comments-close" title="Скрыть">${iconSvg('close', 16)}</button>
        </div>
        <div id="suggestions-list"></div>
        <div id="comments-list"></div>
      </aside>
    </div>
  </div>
`

const docNameEl = document.querySelector<HTMLElement>('#doc-name')!
const statusEl = document.querySelector<HTMLElement>('#status')!
const statusText = document.querySelector<HTMLElement>('#status-text')!
const nameInput = document.querySelector<HTMLInputElement>('#user-name')!
// Значение и цвет — свойствами: имя пользователь вводит сам, и кавычка в нём
// разрывала бы атрибут в шаблоне.
nameInput.value = user.name
document.querySelector<HTMLElement>('#user-dot')!.style.background = user.color

nameInput.addEventListener('input', () => {
  const name = nameInput.value.trim() || user.name
  localStorage.setItem('franke-user-name', name)
  session?.awareness.setLocalStateField('user', { ...user, name })
})

document.querySelector('#history-btn')!.addEventListener('click', () => openHistoryModal())

// --- Текущая сессия и редактор ---
let session: NoteSession | null = null
let view: EditorView | null = null
let activeNote: string | null = null
// Переименовать активную заметку по новому имени; задаётся в vault-режиме.
let renameActive: ((newBase: string) => Promise<void>) | null = null

// Инлайн-редактирование названия прямо в шапке (дабл-клик по заголовку),
// как в сайдбаре. Прячем span, вставляем поле; Enter/клик-мимо — сохранить,
// Esc — отмена. Переименование выполняет renameActive (vault-режим).
let headerRenaming = false
function startHeaderRename() {
  if (headerRenaming || !session || !renameActive) return
  headerRenaming = true
  const current = docNameEl.textContent ?? ''
  const input = document.createElement('input')
  input.className = 'doc-name-input'
  input.value = current
  docNameEl.style.display = 'none'
  docNameEl.after(input)
  input.focus()
  input.select()
  let done = false
  const cleanup = () => {
    input.remove()
    docNameEl.style.display = ''
    headerRenaming = false
  }
  const commit = async () => {
    if (done) return
    done = true
    const val = input.value.trim()
    cleanup()
    if (val && val !== current) await renameActive!(val)
  }
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      void commit()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      done = true
      cleanup()
    }
  })
  input.addEventListener('blur', () => void commit())
}
// renameActive задан только в vault-режиме — у гостя переименования нет.
docNameEl.addEventListener('dblclick', () => startHeaderRename())

const renderStatus = () => {
  if (!session) return
  if (!session.provider) {
    statusEl.classList.remove('online')
    statusText.textContent = 'локальная заметка'
    return
  }
  const connected = session.provider.wsconnected
  const peers = session.awareness.getStates().size
  statusEl.classList.toggle('online', connected)
  const role = session.canWrite
    ? ''
    : session.canComment
      ? ' · комментирование'
      : ' · только чтение'
  statusText.textContent = connected
    ? `онлайн · участников: ${peers}${role}`
    : 'нет связи с relay'
  // Замок — узел рядом с текстом: сам текст ставится через textContent.
  document
    .querySelector('#status-lock')
    ?.classList.toggle('hidden', !(connected && session.share))
}

const renderShareButton = () => {
  const btn = document.querySelector<HTMLButtonElement>('#share-note')
  if (!btn) return
  btn.textContent = session?.share ? 'Ссылка' : 'Поделиться'
}

// --- Список участников ---
// Клик по статусу («участников: N») открывает всплывашку с именами из awareness,
// живо обновляемую. Повторный клик / клик вне — закрыть.
let participantsPopover: HTMLElement | null = null

function closeParticipants() {
  participantsPopover?.remove()
  participantsPopover = null
}

function toggleParticipants() {
  if (participantsPopover) return closeParticipants()
  if (!session) return
  const pop = document.createElement('div')
  pop.className = 'participants-popover'

  const render = () => {
    const states = session!.awareness.getStates()
    const localId = session!.awareness.clientID
    // Строки строим узлами, а не разметкой: и имя, и цвет приходят из
    // awareness, который не подписывается — их даёт любой подключившийся.
    pop.textContent = ''
    const headEl = document.createElement('div')
    headEl.className = 'participants-head'
    headEl.textContent = `Участники · ${states.size}`
    pop.appendChild(headEl)

    if (states.size === 0) {
      const empty = document.createElement('div')
      empty.className = 'participants-empty'
      empty.textContent = 'пока никого'
      pop.appendChild(empty)
      return
    }
    for (const [id, st] of states.entries()) {
      const u = (st as { user?: { name?: string; color?: string } }).user ?? {}
      const row = document.createElement('div')
      row.className = 'participant'
      const dot = document.createElement('span')
      dot.className = 'dot'
      dot.style.background = u.color ?? '#888'
      const label = document.createElement('span')
      label.textContent = u.name ?? 'аноним'
      row.append(dot, label)
      if (id === localId) {
        const mine = document.createElement('span')
        mine.className = 'participant-me'
        mine.textContent = ' (вы)'
        row.appendChild(mine)
      }
      pop.appendChild(row)
    }
  }
  render()

  const r = statusEl.getBoundingClientRect()
  pop.style.top = `${r.bottom + 6}px`
  pop.style.left = `${r.left}px`
  document.body.appendChild(pop)
  participantsPopover = pop

  const onChange = () => participantsPopover && render()
  session.awareness.on('change', onChange)
  const onDocDown = (e: MouseEvent) => {
    if (pop.contains(e.target as Node) || statusEl.contains(e.target as Node)) return
    session?.awareness.off('change', onChange)
    document.removeEventListener('mousedown', onDocDown)
    closeParticipants()
  }
  setTimeout(() => document.addEventListener('mousedown', onDocDown), 0)
}

statusEl.style.cursor = 'pointer'
statusEl.title = 'Показать участников'
statusEl.addEventListener('click', toggleParticipants)

let detachComments: (() => void) | null = null
let detachSuggestions: (() => void) | null = null

async function activateSession(next: NoteSession, title: string) {
  if (view) view.destroy()
  if (detachComments) detachComments()
  if (detachSuggestions) detachSuggestions()
  if (session) await session.destroy()
  session = next
  docNameEl.textContent = title

  session.provider?.on('status', renderStatus)
  // Отказ relay показываем один раз на сессию: он повторяется на каждой
  // правке, а всплывашка на каждое нажатие клавиши — это уже не помощь.
  // Событие есть только у шифрующего провайдера (у демо-комнат его нет).
  let rejectShown = false
  if (session.provider instanceof EncryptedRelayProvider) {
    session.provider.on('rejected', (raw) => {
      if (rejectShown) return
      rejectShown = true
      const reason = String(raw)
      const why =
        reason === 'log-full'
          ? 'журнал этой заметки на сервере переполнен'
          : reason === 'quota'
            ? 'на сервере закончилось место'
            : reason === 'rate'
              ? 'слишком много правок подряд'
              : reason === 'frame-too-big'
                ? 'правка слишком большая'
                : 'сервер отклонил правку'
      notify(
        `Правка не сохранена на сервере: ${why}. Локально она есть, но другие участники её не получат.`
      )
    })
  }
  session.awareness.on('change', renderStatus)
  renderStatus()
  renderShareButton()

  // Свой набор вместо basicSetup: без номеров строк и гуттеров — редактор
  // и просмотр md едины (как в Obsidian), обрамление кода тут лишнее.
  const extensions: Extension[] = [
    highlightSpecialChars(),
    history(),
    drawSelection(),
    dropCursor(),
    EditorState.allowMultipleSelections.of(true),
    indentOnInput(),
    bracketMatching(),
    closeBrackets(),
    highlightSelectionMatches(),
    keymap.of([
      ...formattingKeymap,
      ...closeBracketsKeymap,
      ...defaultKeymap,
      ...searchKeymap,
      ...historyKeymap
    ]),
    // markdownLanguage = CommonMark + GFM (зачёркивание, чекбоксы задач);
    // дефолтный markdown() — только CommonMark.
    markdown({ base: markdownLanguage }),
    liveMarkdown(),
    editorContextMenu(),
    EditorView.lineWrapping,
    keymap.of(yUndoManagerKeymap),
    yCollab(session.ytext, session.awareness, { undoManager: session.undoManager }),
    commentsExtension(
      {
        onOpenThread: (id) => openThreadInPanel(id),
        onSelectionComment: (from, to) => startNewComment(from, to),
        onSelectionSuggest: (from, to) => startNewSuggestion(from, to)
      },
      session.canComment // кнопки «Комментировать»/«Предложить» — и комментатору
    ),
    suggestionsExtension((id) => openSuggestionInPanel(id)),
    // Клик по подсветке/предложению ВНУТРИ таблицы: обработчики
    // comments-editor/suggestions-editor туда не достают (блочный виджет гасит
    // события), поэтому виджет шлёт эффект, а панель открываем отсюда.
    EditorView.updateListener.of((u) => {
      for (const tr of u.transactions) {
        for (const e of tr.effects) {
          if (!e.is(openTableAnnotation)) continue
          if (e.value.kind === 'comment') openThreadInPanel(e.value.id)
          else openSuggestionInPanel(e.value.id)
        }
      }
    })
  ]
  // Правка текста — только редактору. Комментатору ставим лишь readOnly:
  // правки блокируются, но выделение работает (иначе кнопки «Комментировать»/
  // «Предложить», завязанные на выделение, не появятся). Читателю — полный
  // editable=false: ему выделять нечего.
  if (!session.canWrite) {
    extensions.push(EditorState.readOnly.of(true))
    if (!session.canComment) extensions.push(EditorView.editable.of(false))
  }

  view = new EditorView({
    state: EditorState.create({ doc: session.ytext.toString(), extensions }),
    parent: document.querySelector<HTMLDivElement>('#editor')!
  })

  detachComments = mountComments(next)
  detachSuggestions = mountSuggestions(next)
}

window.addEventListener('beforeunload', () => {
  void session?.destroy()
})

// Пересчёт декораций из Yjs-observer'ов нельзя диспатчить синхронно: observer
// срабатывает ВНУТРИ применения удалённого изменения к CodeMirror (yCollab),
// а вложенный view.dispatch падает с «update in progress». Откладываем на
// микротаск — он выполнится после завершения чужого update.
function safeDispatchEffects(effects: import('@codemirror/state').StateEffect<unknown>[]) {
  queueMicrotask(() => view?.dispatch({ effects }))
}

// --- Комментарии ---
// Панель тредов + подсветка. Данные в session.ydoc, поэтому пересчитываем при
// любом изменении карты комментариев и при правках текста (двигаются позиции).
let pendingComment: { from: number; to: number; quote: string } | null = null
let focusedThreadId: string | null = null
let showResolved = false
// Ключи прочитанных сообщений `${threadId}:${msgIndex}` — чтобы не считать
// уведомлением то, что пользователь уже видел.
let seenMessages = new Set<string>()

/** Имена для автодополнения и парсинга: онлайн-участники + авторы сообщений. */
function knownNames(): string[] {
  if (!session) return []
  const authors = threadViews(session.ydoc, session.ytext).flatMap((t) =>
    t.messages.map((m) => m.author)
  )
  return participantNames(session.awareness, authors)
}

function mountComments(sess: NoteSession): () => void {
  const { ydoc, ytext } = sess
  const cmap = commentsMap(ydoc)
  seenMessages = new Set()

  const refresh = () => {
    const views = threadViews(ydoc, ytext)
    // Второй эффект — для таблиц: внутри блочного виджета mark-декорации не
    // рисуются, подсветку там кладёт сам виджет (см. live-markdown.ts).
    safeDispatchEffects([
      setCommentRanges.of(views),
      setTableAnnotations.of({
        comments: views.map((v) => ({ id: v.id, from: v.from, to: v.to, resolved: v.resolved }))
      })
    ])
    renderCommentsPanel(views)
    renderMentionBell(views)
  }

  const onChange = () => refresh()
  cmap.observeDeep(onChange)
  ytext.observe(onChange) // правки текста двигают абсолютные позиции якорей
  sess.awareness.on('change', onChange) // менялся список участников для @

  refresh()

  document.querySelector('#comments-close')!.addEventListener('click', hidePanel)

  return () => {
    cmap.unobserveDeep(onChange)
    ytext.unobserve(onChange)
    sess.awareness.off('change', onChange)
    pendingComment = null
    focusedThreadId = null
  }
}

// Непрочитанные упоминания текущего пользователя: сообщения с @моё-имя,
// написанные не мной и ещё не просмотренные.
function unreadMentionThreads(views: ThreadView[]): string[] {
  const me = currentUser().name
  const out: string[] = []
  for (const t of views) {
    t.messages.forEach((m, idx) => {
      const key = `${t.id}:${idx}`
      if (m.author !== me && mentions(m.text, me) && !seenMessages.has(key)) {
        out.push(t.id)
      }
    })
  }
  return [...new Set(out)]
}

function markThreadSeen(views: ThreadView[], threadId: string) {
  const t = views.find((v) => v.id === threadId)
  if (!t) return
  t.messages.forEach((_, idx) => seenMessages.add(`${threadId}:${idx}`))
}

function renderMentionBell(views: ThreadView[]) {
  const bell = document.querySelector<HTMLButtonElement>('#mention-bell')!
  const countEl = document.querySelector<HTMLElement>('#mention-count')!
  const unread = unreadMentionThreads(views)
  if (unread.length === 0) {
    bell.classList.add('hidden')
    return
  }
  bell.classList.remove('hidden')
  countEl.textContent = String(unread.length)
  bell.onclick = () => {
    openThreadInPanel(unread[0])
  }
}

// --- Предложения (suggest mode) ---
let pendingSuggestion: { from: number; to: number; oldText: string } | null = null

function mountSuggestions(sess: NoteSession): () => void {
  const { ydoc, ytext } = sess
  const smap = suggestionsMap(ydoc)

  // Новое предложение (в т.ч. прилетевшее от другого участника) должно быть
  // видно сразу: кнопки «Принять/Отклонить» живут в панели обсуждения, и без
  // автооткрытия редактор просто не знает, что предложение существует.
  // Открываем только при РОСТЕ числа предложений, чтобы не переоткрывать
  // панель, закрытую пользователем.
  let knownCount = 0
  const refresh = () => {
    const views = suggestionViews(ydoc, ytext)
    safeDispatchEffects([
      setSuggestRanges.of(views),
      setTableAnnotations.of({
        suggestions: views.map((v) => ({
          id: v.id,
          from: v.from,
          to: v.to,
          newText: v.newText
        }))
      })
    ])
    renderSuggestions(views)
    if (views.length > knownCount) showPanel()
    knownCount = views.length
  }

  const onChange = () => refresh()
  smap.observeDeep(onChange)
  ytext.observe(onChange)
  refresh()

  return () => {
    smap.unobserveDeep(onChange)
    ytext.unobserve(onChange)
    pendingSuggestion = null
  }
}

function startNewSuggestion(from: number, to: number) {
  if (!session) return
  pendingSuggestion = { from, to, oldText: session.ytext.toString().slice(from, to) }
  showPanel()
  renderSuggestions(suggestionViews(session.ydoc, session.ytext))
  const ta = document.querySelector<HTMLTextAreaElement>('#new-suggestion-text')
  ta?.focus()
  ta?.setSelectionRange(ta.value.length, ta.value.length)
}

function renderSuggestions(views: SuggestionView[]) {
  const list = document.querySelector<HTMLElement>('#suggestions-list')!
  list.innerHTML = ''

  if (pendingSuggestion) list.appendChild(suggestionComposer(pendingSuggestion.oldText))

  if (views.length > 0) {
    const header = document.createElement('div')
    header.className = 'suggestions-header'
    header.textContent = `Предложения (${views.length})`
    list.appendChild(header)
  }
  for (const s of views) list.appendChild(suggestionCard(s))
}

function suggestionComposer(oldText: string): HTMLElement {
  const box = document.createElement('div')
  box.className = 'suggest-card composer'
  const isInsert = oldText === ''
  box.innerHTML = `
    <div class="suggest-label">${isInsert ? 'Предложить вставку' : 'Предложить правку'}</div>
    ${oldText ? `<div class="suggest-old-preview">${escapeHtml(oldText)}</div>` : ''}
    <textarea id="new-suggestion-text" rows="2" placeholder="${isInsert ? 'Что вставить…' : 'Новый вариант (пусто = удалить)'}">${escapeHtml(oldText)}</textarea>
    <div class="comment-actions">
      <button class="btn-secondary" id="new-suggestion-cancel">Отмена</button>
      <button class="btn-primary" id="new-suggestion-send">Предложить</button>
    </div>
  `
  box.querySelector('#new-suggestion-cancel')!.addEventListener('click', () => {
    pendingSuggestion = null
    if (session) renderSuggestions(suggestionViews(session.ydoc, session.ytext))
  })
  box.querySelector('#new-suggestion-send')!.addEventListener('click', () => {
    if (!session || !pendingSuggestion) return
    const raw = box.querySelector<HTMLTextAreaElement>('#new-suggestion-text')!.value
    // Предложение внутри таблицы не должно ломать разметку: перенос строки или
    // `|` в предлагаемом тексте разорвут строку таблицы в момент принятия.
    const inTable = view ? isInsideTable(view.state, pendingSuggestion.from, pendingSuggestion.to) : false
    const newText = inTable ? sanitizeTableText(raw) : raw
    const u = currentUser()
    // Гасим композер ДО записи в CRDT. Observer карты предложений срабатывает
    // СИНХРОННО внутри createSuggestion, и если сбросить pendingSuggestion
    // после, перерисовка увидит его живым и вернёт форму на экран — второго
    // refresh уже не будет, форма останется висеть навсегда.
    const { from, to } = pendingSuggestion
    pendingSuggestion = null
    createSuggestion(session.ydoc, session.ytext, from, to, {
      author: u.name,
      color: u.color,
      newText
    })
    // refresh произойдёт по observer'у карты предложений
  })
  return box
}

function suggestionCard(s: SuggestionView): HTMLElement {
  const card = document.createElement('div')
  card.className = 'suggest-card'
  card.setAttribute('data-suggest-card', s.id)

  card.appendChild(authorHead(s.author, s.color, s.ts, ' предлагает'))

  const diff = document.createElement('div')
  diff.className = 'suggest-diff'
  if (s.oldText) {
    const del = document.createElement('span')
    del.className = 'suggest-del'
    del.textContent = s.oldText
    diff.appendChild(del)
  }
  if (s.newText) {
    const ins = document.createElement('span')
    ins.className = 'suggest-ins'
    ins.textContent = s.newText
    diff.appendChild(ins)
  }
  if (!s.newText && s.oldText) {
    const note = document.createElement('span')
    note.className = 'suggest-note'
    note.textContent = ' (удалить)'
    diff.appendChild(note)
  }
  card.appendChild(diff)

  if (!session?.canComment) return card // читатель: только смотрит

  const actions = document.createElement('div')
  actions.className = 'comment-actions'
  // «Принять» применяет правку к тексту → только редактор (canWrite).
  // «Отклонить» лишь убирает предложение → доступно и комментатору.
  if (session.canWrite) {
    const accept = document.createElement('button')
    accept.className = 'btn-primary'
    accept.textContent = 'Принять'
    accept.onclick = () => session && acceptSuggestion(session.ydoc, session.ytext, s.id)
    actions.appendChild(accept)
  }
  const reject = document.createElement('button')
  reject.className = 'btn-secondary'
  reject.textContent = 'Отклонить'
  reject.onclick = () => session && rejectSuggestion(session.ydoc, s.id)
  actions.appendChild(reject)
  card.appendChild(actions)
  return card
}

// --- История версий ---
// Модалка со слайдером по чекпойнтам. Предпросмотр текста версии строится
// через Y.createDocFromSnapshot (документы создаются с gc:false, поэтому
// удалённый контент сохраняется и версии восстановимы). «Восстановить» —
// это forward-правка diff'ом: история не переписывается.

function fmtVersionTime(ts: number): string {
  return new Date(ts).toLocaleString('ru', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  })
}

function openHistoryModal() {
  if (!session) return
  const { ydoc, ytext } = session
  const canWrite = session.canWrite

  // Чекпойнт текущего состояния, чтобы слайдер включал «сейчас»
  // (read-only не пишет в док — просто показываем существующие версии).
  if (canWrite) createVersion(ydoc, currentUser().name)
  const versions = listVersions(ydoc)
  if (versions.length === 0) {
    notify('История пока пуста — сделайте первую правку.')
    return
  }

  const overlay = document.createElement('div')
  overlay.className = 'history-overlay'
  overlay.innerHTML = `
    <div class="history-modal">
      <div class="history-head">
        <span>История версий</span>
        <button id="history-close" title="Закрыть">${iconSvg('close', 16)}</button>
      </div>
      <div class="history-meta">
        <span id="history-label"></span>
        <span id="history-pos"></span>
      </div>
      <input type="range" id="history-slider" min="0" max="${versions.length - 1}" value="${versions.length - 1}" />
      <pre id="history-preview"></pre>
      <div class="history-actions">
        <button class="btn-secondary" id="history-checkpoint">Сохранить текущую версию</button>
        <span class="spacer"></span>
        <button class="btn-primary" id="history-restore">Восстановить эту версию</button>
      </div>
    </div>
  `
  document.body.appendChild(overlay)

  const slider = overlay.querySelector<HTMLInputElement>('#history-slider')!
  const label = overlay.querySelector<HTMLElement>('#history-label')!
  const pos = overlay.querySelector<HTMLElement>('#history-pos')!
  const preview = overlay.querySelector<HTMLElement>('#history-preview')!
  const restoreBtn = overlay.querySelector<HTMLButtonElement>('#history-restore')!

  let currentText: string | null = null

  const renderAt = (i: number) => {
    const v: VersionView = versions[i]
    currentText = textAtVersion(ydoc, v.snapshot)
    label.textContent = `${fmtVersionTime(v.ts)} · ${v.author}`
    pos.textContent = `версия ${i + 1} из ${versions.length}`
    preview.textContent = currentText ?? '(история этой версии недоступна)'
    const isLatest = i === versions.length - 1
    restoreBtn.disabled = isLatest || currentText === null || !canWrite
    restoreBtn.textContent = !canWrite
      ? 'Только чтение'
      : isLatest
        ? 'Это текущая версия'
        : 'Восстановить эту версию'
  }

  slider.addEventListener('input', () => renderAt(Number(slider.value)))
  renderAt(versions.length - 1)

  const close = () => overlay.remove()
  overlay.querySelector('#history-close')!.addEventListener('click', close)
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) close()
  })

  const checkpointBtn = overlay.querySelector<HTMLButtonElement>('#history-checkpoint')!
  checkpointBtn.disabled = !canWrite
  checkpointBtn.addEventListener('click', () => {
    if (!canWrite) return
    const saved = createVersion(ydoc, currentUser().name)
    close()
    if (saved) openHistoryModal() // переоткрыть со свежим списком
  })

  restoreBtn.addEventListener('click', () => {
    if (currentText === null || !session) return
    // Сначала чекпойнт текущего состояния — восстановление всегда обратимо.
    createVersion(ydoc, currentUser().name)
    const prev = ytext.toString()
    if (prev !== currentText) {
      // Простая замена diff'ом (общие префикс/суффикс).
      let start = 0
      const minLen = Math.min(prev.length, currentText.length)
      while (start < minLen && prev[start] === currentText[start]) start++
      let prevEnd = prev.length
      let nextEnd = currentText.length
      while (prevEnd > start && nextEnd > start && prev[prevEnd - 1] === currentText[nextEnd - 1]) {
        prevEnd--
        nextEnd--
      }
      ydoc.transact(() => {
        if (prevEnd > start) ytext.delete(start, prevEnd - start)
        if (nextEnd > start) ytext.insert(start, currentText!.slice(start, nextEnd))
      }, 'restore')
      createVersion(ydoc, currentUser().name)
    }
    close()
  })
}

function panelEl(): HTMLElement {
  return document.querySelector<HTMLElement>('#comments-panel')!
}

// --- Ширина боковых панелей ---
// Тянется мышью за разделитель, ширина переживает перезапуск (localStorage).
// Зажимаем не только в min/max, но и по свободному месту, чтобы редактор
// нельзя было ужать в ноль на узком окне.
const EDITOR_MIN_WIDTH = 320

function setupResizer(opts: {
  resizer: string
  target: string
  storageKey: string
  defaultWidth: number
  min: number
  max: number
  /** Панель слева от разделителя растёт вправо, справа — влево. */
  side: 'left' | 'right'
}) {
  const handle = document.querySelector<HTMLElement>(opts.resizer)
  const target = document.querySelector<HTMLElement>(opts.target)
  if (!handle || !target) return

  const editor = document.querySelector<HTMLElement>('.editor-wrap')
  /**
   * Зажим по свободному месту применяем ТОЛЬКО когда раскладка реальна (во
   * время перетаскивания и по ресайзу окна). На старте панель ещё скрыта, а
   * ширины не устоялись — измерение там даёт мусор, и восстановленная ширина
   * схлопывалась бы в минимум.
   */
  const apply = (w: number, withRoom = true) => {
    let next = Math.max(opts.min, Math.min(w, opts.max))
    if (withRoom) {
      // Расширение панели на Δ сужает редактор ровно на Δ, поэтому предел
      // считаем от фактической ширины редактора, а не от ширины окна.
      const cur = target.getBoundingClientRect().width
      const editorW = editor?.getBoundingClientRect().width ?? Number.POSITIVE_INFINITY
      next = Math.max(opts.min, Math.min(next, editorW + cur - EDITOR_MIN_WIDTH))
    }
    target.style.width = `${Math.round(next)}px`
  }

  const saved = Number(localStorage.getItem(opts.storageKey))
  /** Ширина, которую хочет пользователь. Окно может временно ужать панель,
   *  но при обратном расширении она возвращается к этому значению. */
  let desired = Number.isFinite(saved) && saved > 0 ? saved : opts.defaultWidth
  apply(desired, false)

  let startX = 0
  let startWidth = 0

  const onMove = (e: PointerEvent) => {
    const delta = opts.side === 'left' ? e.clientX - startX : startX - e.clientX
    apply(startWidth + delta)
  }
  const onUp = () => {
    // Слушаем на window, а не на ручке: курсор во время протяжки уходит далеко
    // за её пределы, и захват указателя тут лишняя точка отказа.
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', onUp)
    document.body.classList.remove('resizing')
    desired = parseInt(target.style.width, 10)
    localStorage.setItem(opts.storageKey, String(desired))
    // CodeMirror пересчитывает раскладку сам, но после смены ширины контейнера
    // просим измерение явно — иначе перенос строк может остаться от старой.
    view?.requestMeasure()
  }

  handle.addEventListener('pointerdown', (e) => {
    e.preventDefault()
    startX = e.clientX
    startWidth = target.getBoundingClientRect().width
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    document.body.classList.add('resizing')
  })
  handle.addEventListener('dblclick', () => {
    desired = opts.defaultWidth
    apply(desired)
    localStorage.setItem(opts.storageKey, String(desired))
    view?.requestMeasure()
  })
  // Сузили окно — панель не должна выдавливать редактор; расширили обратно —
  // возвращаем желаемую ширину. Пересчёт откладываем на кадр: в момент события
  // раскладка ещё старая, и замер редактора дал бы прошлые числа.
  let raf = 0
  window.addEventListener('resize', () => {
    cancelAnimationFrame(raf)
    raf = requestAnimationFrame(() => {
      apply(desired)
      view?.requestMeasure()
    })
  })
}

setupResizer({
  resizer: '#sidebar-resizer',
  target: '#sidebar',
  storageKey: 'franke-sidebar-width',
  defaultWidth: 220,
  min: 150,
  max: 520,
  side: 'left'
})
setupResizer({
  resizer: '#panel-resizer',
  target: '#comments-panel',
  storageKey: 'franke-panel-width',
  defaultWidth: 320,
  min: 240,
  max: 640,
  side: 'right'
})

/** Разделитель живёт и прячется вместе со своей панелью. */
function panelResizerEl(): HTMLElement | null {
  return document.querySelector<HTMLElement>('#panel-resizer')
}

function showPanel() {
  panelEl().classList.remove('hidden')
  panelResizerEl()?.classList.remove('hidden')
}

function hidePanel() {
  panelEl().classList.add('hidden')
  panelResizerEl()?.classList.add('hidden')
  pendingComment = null
  pendingSuggestion = null
  focusedThreadId = null
  if (session) {
    renderCommentsPanel(threadViews(session.ydoc, session.ytext))
    renderSuggestions(suggestionViews(session.ydoc, session.ytext))
  }
}

function startNewComment(from: number, to: number) {
  if (!session) return
  pendingComment = { from, to, quote: session.ytext.toString().slice(from, to) }
  showPanel()
  renderCommentsPanel(threadViews(session.ydoc, session.ytext))
  document.querySelector<HTMLTextAreaElement>('#new-comment-text')?.focus()
}

function openSuggestionInPanel(id: string) {
  showPanel()
  if (session) renderSuggestions(suggestionViews(session.ydoc, session.ytext))
  const card = document.querySelector(`[data-suggest-card="${id}"]`)
  card?.scrollIntoView({ block: 'center', behavior: 'smooth' })
}

function openThreadInPanel(id: string) {
  focusedThreadId = id
  showPanel()
  if (session) {
    const views = threadViews(session.ydoc, session.ytext)
    markThreadSeen(views, id) // просмотр треда гасит его уведомление
    renderCommentsPanel(views)
    renderMentionBell(views)
  }
  const card = document.querySelector(`[data-thread-card="${id}"]`)
  card?.scrollIntoView({ block: 'center', behavior: 'smooth' })
}

function fmtTime(ts: number): string {
  return new Date(ts).toLocaleString('ru', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit'
  })
}

/**
 * Шапка сообщения: имя автора и время.
 *
 * Цвет назначается СВОЙСТВОМ, а не подстановкой в строку разметки. Он приходит
 * из CRDT и awareness, то есть от другого участника: в `style="color:${...}"`
 * его кавычка закрывала бы атрибут и позволяла вставить свой HTML. Через
 * `style.color` невалидное значение просто отбрасывается движком CSS.
 * Awareness вдобавок не подписывается, поэтому подсунуть цвет мог даже
 * участник со ссылкой «только для чтения».
 */
function authorHead(author: string, color: string, ts: number, suffix = ''): HTMLElement {
  const head = document.createElement('div')
  head.className = 'comment-msg-head'
  const name = document.createElement('span')
  name.className = 'comment-author'
  name.style.color = color
  name.textContent = author + suffix
  const time = document.createElement('span')
  time.className = 'comment-time'
  time.textContent = fmtTime(ts)
  head.append(name, time)
  return head
}

function renderCommentsPanel(views: ThreadView[]) {
  const list = document.querySelector<HTMLElement>('#comments-list')!
  const openCount = views.filter((v) => !v.resolved).length
  const resolvedCount = views.length - openCount
  list.innerHTML = ''

  if (pendingComment) {
    list.appendChild(newCommentComposer(pendingComment.quote))
  }

  const visible = views.filter((v) => showResolved || !v.resolved)
  for (const t of visible) list.appendChild(threadCard(t))

  if (!pendingComment && views.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'comments-empty'
    empty.textContent = 'Выделите текст и нажмите «Комментировать», чтобы начать обсуждение.'
    list.appendChild(empty)
  }

  if (resolvedCount > 0) {
    const toggle = document.createElement('button')
    toggle.className = 'comments-toggle-resolved'
    toggle.textContent = showResolved
      ? `Скрыть решённые (${resolvedCount})`
      : `Показать решённые (${resolvedCount})`
    toggle.onclick = () => {
      showResolved = !showResolved
      renderCommentsPanel(views)
    }
    list.appendChild(toggle)
  }
  void openCount
}

function newCommentComposer(quote: string): HTMLElement {
  const box = document.createElement('div')
  box.className = 'comment-card composer'
  box.innerHTML = `
    <div class="comment-quote">${escapeHtml(quote)}</div>
    <textarea id="new-comment-text" placeholder="Ваш комментарий…" rows="3"></textarea>
    <div class="comment-actions">
      <button class="btn-secondary" id="new-comment-cancel">Отмена</button>
      <button class="btn-primary" id="new-comment-send">Отправить</button>
    </div>
  `
  const ta = box.querySelector<HTMLTextAreaElement>('#new-comment-text')!
  attachMentionAutocomplete(ta, knownNames)

  box.querySelector('#new-comment-cancel')!.addEventListener('click', () => {
    pendingComment = null
    if (session) renderCommentsPanel(threadViews(session.ydoc, session.ytext))
  })
  box.querySelector('#new-comment-send')!.addEventListener('click', () => {
    const text = box.querySelector<HTMLTextAreaElement>('#new-comment-text')!.value.trim()
    if (!text || !session || !pendingComment) return
    // Сброс ДО записи в CRDT — см. тот же порядок в suggestionComposer:
    // observer карты комментариев срабатывает синхронно внутри createThread.
    const { from, to } = pendingComment
    pendingComment = null
    createThread(session.ydoc, session.ytext, from, to, msg(text))
    // refresh произойдёт по observer'у карты комментариев
  })
  return box
}

function threadCard(t: ThreadView): HTMLElement {
  const card = document.createElement('div')
  card.className = 'comment-card' + (t.resolved ? ' resolved' : '')
  card.setAttribute('data-thread-card', t.id)
  if (t.id === focusedThreadId) card.classList.add('focused')

  const quote = document.createElement('div')
  quote.className = 'comment-quote'
  quote.textContent = t.quote
  card.appendChild(quote)

  const names = knownNames()
  const me = currentUser().name
  for (const m of t.messages) {
    const msg = document.createElement('div')
    msg.className = 'comment-msg'
    const head = authorHead(m.author, m.color, m.ts)
    const body = document.createElement('div')
    body.className = 'comment-text'
    body.appendChild(renderTextWithMentions(m.text, names, me))
    msg.append(head, body)
    card.appendChild(msg)
  }

  if (!session?.canComment) return card // читатель: без ответов и действий

  const actions = document.createElement('div')
  actions.className = 'comment-actions'
  const reply = document.createElement('input')
  reply.className = 'comment-reply'
  reply.placeholder = 'Ответить… (@ — упомянуть)'
  // Автодополнение вешаем ПЕРВЫМ: при открытом меню его Enter перехватит выбор
  // упоминания и остановит отправку ответа (stopImmediatePropagation).
  attachMentionAutocomplete(reply, knownNames)
  reply.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && reply.value.trim() && session) {
      replyToThread(session.ydoc, t.id, msg(reply.value.trim()))
      reply.value = ''
    }
  })
  const resolveBtn = document.createElement('button')
  resolveBtn.className = 'btn-secondary'
  resolveBtn.textContent = t.resolved ? 'Вернуть' : 'Решено'
  resolveBtn.onclick = () => session && setThreadResolved(session.ydoc, t.id, !t.resolved)
  const delBtn = document.createElement('button')
  delBtn.className = 'btn-secondary'
  delBtn.textContent = 'Удалить'
  delBtn.onclick = () => session && deleteThread(session.ydoc, t.id)

  actions.append(reply, resolveBtn, delBtn)
  card.appendChild(actions)
  return card
}

function escapeHtml(s: string): string {
  const div = document.createElement('div')
  div.textContent = s
  return div.innerHTML
}

// Скачать текущий текст заметки как .md (работает и у гостя без вольта).
function downloadCurrentNote(filename: string) {
  if (!session) return
  const blob = new Blob([session.ytext.toString()], { type: 'text/markdown' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename.endsWith('.md') ? filename : `${filename}.md`
  a.click()
  URL.revokeObjectURL(url)
}

/**
 * Оверлей «подключаемся к документу» поверх редактора для гостя.
 * Пока он висит — гость не может печатать в ещё пустой документ (иначе его
 * ввод склеился бы с контентом владельца, который придёт секундой позже).
 * Снимается по первому synced либо по таймауту (владелец офлайн — тогда
 * гость работает с пустым/локально-кэшированным документом и доливается позже).
 */
function showGuestLoadingOverlay(sess: NoteSession) {
  const wrap = document.querySelector<HTMLElement>('.editor-wrap')!
  const overlay = document.createElement('div')
  overlay.className = 'guest-overlay'
  overlay.innerHTML = '<div class="spinner"></div><span>Подключаемся к общему документу…</span>'
  wrap.appendChild(overlay)

  let done = false
  const finish = (offline: boolean) => {
    if (done) return
    done = true
    if (offline) {
      // Владелец недоступен и на relay нет журнала — не блокируем ввод дальше.
      overlay.querySelector('span')!.textContent =
        'Владелец офлайн. Пишите — правки сохранятся локально и отправятся позже.'
      overlay.classList.add('dismissable')
      overlay.addEventListener('click', () => overlay.remove())
      setTimeout(() => overlay.remove(), 3500)
    } else {
      overlay.remove()
    }
  }
  // Гость всегда на EncryptedRelayProvider (есть событие 'synced'); объединённый
  // тип провайдера сужается до 'status', поэтому точечное приведение.
  ;(sess.provider as unknown as { on(e: 'synced', h: () => void): void } | null)?.on(
    'synced',
    () => finish(false)
  )
  setTimeout(() => finish(true), 4000)
}

// Панель гостя: онбординг + апселл. Строится только на маршруте /d/.
function mountGuestPanel() {
  const main = document.querySelector<HTMLElement>('.main')!
  const bar = document.createElement('div')
  bar.className = 'guest-bar'
  bar.innerHTML = `
    <span class="guest-hint">Вы редактируете общую заметку в браузере. Правки сохраняются локально и синхронизируются с владельцем — ничего не установлено.</span>
    <span class="guest-actions">
      <button id="guest-download">Скачать .md</button>
      <button id="guest-install">Сделать своей копией</button>
    </span>
  `
  main.insertBefore(bar, main.querySelector('.work-row'))

  document.querySelector('#guest-download')!.addEventListener('click', () => {
    downloadCurrentNote(docNameEl.textContent || 'franke-заметка')
  })
  document.querySelector('#guest-install')!.addEventListener('click', () => {
    // Пока без deep-link «открыть эту заметку в приложении» — просто ведём
    // на скачивание; заметку можно забрать кнопкой «Скачать .md».
    window.open(RELEASES_URL, '_blank', 'noopener')
  })
}

// Модальное подтверждение (замена confirm(), не работающего в вебвью Tauri).
function askConfirm(message: string, okLabel = 'Продолжить'): Promise<boolean> {
  return new Promise((resolve) => {
    const overlay = document.createElement('div')
    overlay.className = 'history-overlay'
    overlay.innerHTML = `
      <div class="history-modal ask-modal">
        <p class="ask-message"></p>
        <div class="history-actions">
          <span class="spacer"></span>
          <button class="btn-secondary" data-ask="cancel">Отмена</button>
          <button class="btn-primary" data-ask="ok"></button>
        </div>
      </div>
    `
    // textContent, а не разметка: сюда приходят имена файлов и папок, а они
    // могут прийти из импорта или чужого вольта — то есть не выдуманы хозяином.
    overlay.querySelector('.ask-message')!.textContent = message
    overlay.querySelector('[data-ask="ok"]')!.textContent = okLabel
    document.body.appendChild(overlay)
    let done = false
    const finish = (v: boolean) => {
      if (done) return
      done = true
      overlay.remove()
      resolve(v)
    }
    overlay.querySelector('[data-ask="ok"]')!.addEventListener('click', () => finish(true))
    overlay.querySelector('[data-ask="cancel"]')!.addEventListener('click', () => finish(false))
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) finish(false)
    })
  })
}

// Короткое уведомление (замена alert()).
function notify(message: string): void {
  const overlay = document.createElement('div')
  overlay.className = 'history-overlay'
  overlay.innerHTML = `
    <div class="history-modal ask-modal">
      <p class="ask-message"></p>
      <div class="history-actions">
        <span class="spacer"></span>
        <button class="btn-primary" data-ask="ok">ОК</button>
      </div>
    </div>
  `
  overlay.querySelector('.ask-message')!.textContent = message
  document.body.appendChild(overlay)
  const close = () => overlay.remove()
  overlay.querySelector('[data-ask="ok"]')!.addEventListener('click', close)
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) close()
  })
}

// --- Диалог «Поделиться»: две ссылки + отзыв доступа ---
// Копирование в буфер: clipboard API, с фолбэком на execCommand для вебвью,
// где clipboard может быть недоступен вне «безопасного» контекста.
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    try {
      const ta = document.createElement('textarea')
      ta.value = text
      ta.style.position = 'fixed'
      ta.style.opacity = '0'
      document.body.appendChild(ta)
      ta.select()
      const ok = document.execCommand('copy')
      ta.remove()
      return ok
    } catch {
      return false
    }
  }
}

function openShareDialog(
  meta: import('./vault').ShareMeta,
  onRotate: () => Promise<import('./vault').ShareMeta>
) {
  const overlay = document.createElement('div')
  overlay.className = 'history-overlay'
  const render = (m: import('./vault').ShareMeta) => {
    overlay.innerHTML = `
      <div class="history-modal share-modal">
        <div class="history-head">
          <span>Поделиться заметкой</span>
          <button id="share-close" title="Закрыть">${iconSvg('close', 16)}</button>
        </div>
        <label class="share-label">Ссылка для редактирования</label>
        <div class="share-row">
          <input class="share-link" readonly value="${escapeHtml(inviteLink(m, 'write'))}" />
          <button class="btn-secondary share-copy">Копировать</button>
        </div>
        <label class="share-label">Ссылка для комментирования</label>
        <div class="share-row">
          <input class="share-link" readonly value="${escapeHtml(inviteLink(m, 'comment'))}" />
          <button class="btn-secondary share-copy">Копировать</button>
        </div>
        <label class="share-label">Ссылка только для чтения</label>
        <div class="share-row">
          <input class="share-link" readonly value="${escapeHtml(inviteLink(m, 'read'))}" />
          <button class="btn-secondary share-copy">Копировать</button>
        </div>
        <p class="share-hint">Ключи в части после # не попадают на сервер. Комментатор может оставлять комментарии и предлагать правки, но не редактировать текст напрямую. Читатель видит документ и курсоры, но ничего не меняет.</p>
        <div class="history-actions">
          <button class="btn-secondary" id="share-rotate">Отозвать доступ (сменить ссылки)</button>
        </div>
      </div>
    `
    overlay.querySelector('#share-close')!.addEventListener('click', () => overlay.remove())
    overlay.querySelectorAll<HTMLInputElement>('.share-link').forEach((inp) =>
      inp.addEventListener('focus', () => inp.select())
    )
    overlay.querySelectorAll<HTMLButtonElement>('.share-copy').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const input = btn.previousElementSibling as HTMLInputElement
        const ok = await copyText(input.value)
        const orig = btn.textContent
        btn.textContent = ''
    if (ok) btn.append(iconEl('check', 14), document.createTextNode('Скопировано'))
    else btn.textContent = 'Не вышло'
        btn.classList.toggle('copied', ok)
        setTimeout(() => {
          btn.textContent = orig
          btn.classList.remove('copied')
        }, 1500)
      })
    })
    overlay.querySelector('#share-rotate')!.addEventListener('click', async () => {
      const ok = await askConfirm(
        'Старые ссылки перестанут получать новые правки, у заметки появятся новые ссылки. Продолжить?',
        'Отозвать'
      )
      if (!ok) return
      const fresh = await onRotate()
      render(fresh)
    })
  }
  render(meta)
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) overlay.remove()
  })
  document.body.appendChild(overlay)
}

// --- Режим браузера ---
// Ссылка-приглашение: ?d=<docId>#<readKey>.<signPub>[.<signPriv>] (прод —
// query работает на любом статик-хостинге) или старый путь /d/<docId> (dev).
// ?room=... остаётся как plaintext dev-демо; без параметров — лендинг.
async function startBrowserMode() {
  const params = new URLSearchParams(location.search)
  const fromQuery = params.get('d')
  const fromPath = location.pathname.match(/\/d\/([A-Za-z0-9_-]+)$/)?.[1]
  const docId = fromQuery && /^[A-Za-z0-9_-]+$/.test(fromQuery) ? fromQuery : fromPath
  if (docId) {
    const keyB64 = location.hash.slice(1)
    if (!keyB64) {
      docNameEl.textContent = 'в ссылке нет ключа расшифровки (часть после #)'
      return
    }
    let guest: NoteSession
    try {
      guest = await openEncryptedRoom(docId, keyB64, currentUser())
    } catch (e) {
      docNameEl.textContent =
        e instanceof Error && e.message === 'legacy-link'
          ? 'ссылка устаревшего формата — попросите у владельца новую'
          : `не удалось открыть документ: ${e}`
      return
    }
    const roleSuffix = guest.canWrite
      ? ''
      : guest.canComment
        ? ' (комментирование)'
        : ' (чтение)'
    await activateSession(guest, `общая заметка${roleSuffix}`)
    mountGuestPanel()
    showGuestLoadingOverlay(guest)
    // Название заметки владелец кладёт в общий документ — показываем его,
    // как только оно синхронизируется (до тех пор — заглушка выше).
    const suffix = roleSuffix
    const applyTitle = () => {
      const t = sharedTitle(guest.ydoc)
      if (t) docNameEl.textContent = t + suffix
    }
    guest.ydoc.getMap('meta').observe(applyTitle)
    applyTitle()
    return
  }
  const roomParam = params.get('room')
  if (roomParam === null) {
    mountLanding()
    return
  }
  // ?room=note:Мой файл.md → комната dev-демо по пути
  // (URLSearchParams уже декодировал параметр, кодируем путь заново).
  let room = roomParam || 'franke-demo'
  if (room.startsWith('note:')) room = roomForNote(room.slice('note:'.length))
  await activateSession(openRoom(room, currentUser()), room)
}

// --- Лендинг (браузер без параметров): что это и где скачать ---
const RELEASES_URL = 'https://github.com/Escape64/Franke/releases/latest'

function mountLanding() {
  document.title = 'Franke — локальные заметки с живой коллаборацией'
  app.innerHTML = `
    <div class="landing">
      <div class="landing-card">
        <div class="landing-logo">Franke</div>
        <p class="landing-tagline">Заметки, которые живут у вас на диске, — с совместным редактированием в реальном времени. Без облака: всё, что уходит в сеть, зашифровано, и прочитать это можем только вы и те, с кем вы поделились.</p>
        <div class="landing-downloads">
          <a class="landing-btn" href="${RELEASES_URL}">${iconSvg('download', 16)} macOS (.dmg)</a>
          <a class="landing-btn" href="${RELEASES_URL}">${iconSvg('download', 16)} Windows (.exe)</a>
          <a class="landing-btn" href="${RELEASES_URL}">${iconSvg('download', 16)} Linux (.AppImage / .deb)</a>
        </div>
        <p class="landing-note">macOS при первом запуске: правый клик по приложению → «Открыть» (сборка пока без подписи Apple). Windows: «Подробнее» → «Выполнить в любом случае».</p>
        <p class="landing-guest">Получили ссылку на заметку? Просто откройте её — редактор работает прямо в браузере, устанавливать ничего не нужно.</p>
        <p class="landing-links"><a href="https://github.com/Escape64/Franke">GitHub</a> · <a href="https://franke-relay.duckdns.org/updates/">зеркало для скачивания без VPN</a> · relay можно поднять свой: <code>docker compose up -d</code></p>
      </div>
    </div>
  `
}

// --- Режим Tauri: вольт на диске ---
async function startVaultMode() {
  await initVault()
  const treeEl = document.querySelector<HTMLElement>('#file-tree')!

  // Версия внизу сайдбара (из tauri.conf.json, видна после автообновлений)
  void import('@tauri-apps/api/app').then(async ({ getVersion }) => {
    const el = document.querySelector<HTMLElement>('#sidebar-version')
    if (el) el.textContent = `Franke v${await getVersion()}`
  })

  // Заметка/папка, которую сейчас переименовывают инлайн (двойным кликом).
  // Хранится как состояние, чтобы перерисовка дерева не сбивала поле ввода.
  let renamingRel: string | null = null
  let renamingFolder: string | null = null
  // Свёрнутые папки (пути); живёт до перезапуска приложения
  const collapsed = new Set<string>()
  // Перетаскиваемый элемент сайдбара (DnD в пределах окна — dataTransfer не нужен)
  let dragging: { kind: 'note' | 'folder'; rel: string } | null = null
  // Снимок последнего листинга — для проверки коллизий при дропе
  let snapshot: VaultEntries = { folders: [], notes: [] }
  // Выделенная строка сайдбара. Это НЕ то же самое, что открытая заметка:
  // выделить можно и папку, и от неё считается, куда создавать новое.
  let selected: { kind: 'note' | 'folder'; rel: string } | null = null

  /** Папка, внутрь которой создавать новое: выделенная папка, папка выделенной
   *  заметки, иначе корень вольта. */
  const targetDir = (): string =>
    selected ? (selected.kind === 'folder' ? selected.rel : parentOf(selected.rel)) : ''

  /**
   * Выделение обязано пережить переименование и перенос. Иначе `selected`
   * указывает на исчезнувший путь, и следующая «Новая заметка» создаст его
   * заново: writeNote делает mkdir родителя, то есть воскресит папку под
   * старым именем.
   */
  const remapSelected = (oldRel: string, newRel: string) => {
    if (!selected) return
    if (selected.rel === oldRel) selected = { ...selected, rel: newRel }
    else if (selected.rel.startsWith(`${oldRel}/`)) {
      selected = { ...selected, rel: newRel + selected.rel.slice(oldRel.length) }
    }
  }

  const parentOf = (rel: string) => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '')
  const baseOf = (rel: string) => rel.slice(rel.lastIndexOf('/') + 1)

  const renameInput = (
    value: string,
    indent: string,
    onCommit: (v: string) => void,
    onCancel: () => void
  ) => {
    const input = document.createElement('input')
    input.className = 'tree-rename-input'
    input.style.paddingLeft = indent
    input.value = value
    let done = false
    const commit = () => {
      if (done) return
      done = true
      onCommit(input.value)
    }
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        commit()
      } else if (e.key === 'Escape') {
        e.preventDefault()
        if (!done) {
          done = true
          onCancel()
        }
      }
    })
    input.addEventListener('blur', commit)
    queueMicrotask(() => {
      input.focus()
      input.select()
    })
    return input
  }

  const wireDrag = (el: HTMLElement, item: { kind: 'note' | 'folder'; rel: string }) => {
    el.draggable = true
    el.addEventListener('dragstart', (e) => {
      dragging = item
      // WebKit не начинает drag без данных в dataTransfer
      e.dataTransfer?.setData('text/plain', item.rel)
      if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move'
    })
    el.addEventListener('dragend', () => {
      dragging = null
    })
  }

  // Внешнее перетаскивание .md из системы: WKWebView отдаёт файлы через HTML5
  // drop (при dragDropEnabled:false), путь недоступен — читаем содержимое.
  const hasFiles = (e: DragEvent) =>
    !!e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files')

  const importFiles = async (files: FileList, targetFolder: string) => {
    const existing = new Set(snapshot.notes)
    const relOf = (folder: string, n: string) => (folder ? `${folder}/${n}.md` : `${n}.md`)
    let imported = 0
    let skipped = 0
    let firstRel: string | null = null
    for (const file of Array.from(files)) {
      if (!file.name.toLowerCase().endsWith('.md')) {
        skipped++
        continue
      }
      let text = ''
      try {
        text = await file.text()
      } catch {
        skipped++
        continue
      }
      const base = file.name.replace(/\.md$/i, '')
      let name = base
      for (let i = 1; existing.has(relOf(targetFolder, name)); i++) name = `${base} ${i}`
      const rel = relOf(targetFolder, name)
      await writeNote(rel, text)
      existing.add(rel)
      firstRel = firstRel ?? rel
      imported++
    }
    await refreshTree()
    if (imported) {
      notify(`Импортировано: ${imported}${skipped ? ` · пропущено (не .md): ${skipped}` : ''}`)
      if (firstRel) await open(firstRel)
    } else {
      notify('Перетаскивать можно только .md-файлы')
    }
  }

  // Дроп на папку; на заметку — цель её папка; на пустое место списка — корень.
  // Тот же обработчик принимает и внешние файлы (импорт), и внутренний перенос.
  const wireDrop = (el: HTMLElement, targetFolder: string) => {
    el.addEventListener('dragover', (e) => {
      if (!dragging && !hasFiles(e)) return
      e.preventDefault()
      e.stopPropagation()
      el.classList.add('drag-over')
      if (e.dataTransfer) e.dataTransfer.dropEffect = dragging ? 'move' : 'copy'
    })
    el.addEventListener('dragleave', () => el.classList.remove('drag-over'))
    el.addEventListener('drop', (e) => {
      e.preventDefault()
      e.stopPropagation()
      el.classList.remove('drag-over')
      const files = e.dataTransfer?.files
      if (files && files.length) void importFiles(files, targetFolder)
      else void dropTo(targetFolder)
    })
  }

  const dropTo = async (targetFolder: string) => {
    const d = dragging
    dragging = null
    if (!d) return
    if (d.kind === 'note') {
      if (parentOf(d.rel) === targetFolder) return
      const newRel = targetFolder ? `${targetFolder}/${baseOf(d.rel)}` : baseOf(d.rel)
      if (snapshot.notes.includes(newRel)) {
        notify('Там уже есть заметка с таким именем')
        return
      }
      const wasActive = d.rel === activeNote
      if (wasActive) {
        activeNote = null
        await session?.destroy()
        session = null
      }
      await renameNote(d.rel, newRel)
      remapSelected(d.rel, newRel)
      await refreshTree()
      if (wasActive) await open(newRel)
    } else {
      if (targetFolder === d.rel || targetFolder.startsWith(d.rel + '/')) {
        notify('Нельзя переместить папку внутрь самой себя')
        return
      }
      if (parentOf(d.rel) === targetFolder) return
      const newRel = targetFolder ? `${targetFolder}/${baseOf(d.rel)}` : baseOf(d.rel)
      await doMoveFolder(d.rel, newRel)
    }
  }

  const refreshTree = async () => {
    snapshot = await listEntries()
    treeEl.innerHTML = ''
    renderLevel('', 0)
  }

  const renderLevel = (parent: string, depth: number) => {
    const indent = `${12 + depth * 14}px`
    for (const f of snapshot.folders.filter((x) => parentOf(x) === parent)) {
      renderFolderRow(f, indent)
      if (!collapsed.has(f)) renderLevel(f, depth + 1)
    }
    for (const n of snapshot.notes.filter((x) => parentOf(x) === parent)) {
      renderNoteRow(n, indent)
    }
  }

  const renderFolderRow = (rel: string, indent: string) => {
    if (rel === renamingFolder) {
      treeEl.appendChild(
        renameInput(
          baseOf(rel),
          indent,
          (v) => void doRenameFolder(rel, v),
          () => {
            renamingFolder = null
            void refreshTree()
          }
        )
      )
      return
    }
    const row = document.createElement('button')
    const isSel = selected?.kind === 'folder' && selected.rel === rel
    row.className = 'tree-folder' + (isSel ? ' selected' : '')
    row.style.paddingLeft = indent
    // Узлами, а не строкой: рядом с иконкой лежит имя папки с диска.
    row.append(
      iconEl(collapsed.has(rel) ? 'chevronRight' : 'chevronDown', 16),
      document.createTextNode(baseOf(rel))
    )
    row.addEventListener('click', () => {
      selected = { kind: 'folder', rel }
      if (collapsed.has(rel)) collapsed.delete(rel)
      else collapsed.add(rel)
      void refreshTree()
    })
    row.addEventListener('dblclick', (e) => {
      e.preventDefault()
      renamingFolder = rel
      void refreshTree()
    })
    row.addEventListener('contextmenu', (e) => {
      e.preventDefault()
      selected = { kind: 'folder', rel }
      void refreshTree()
      showTreeMenu(e.clientX, e.clientY, { kind: 'folder', rel })
    })
    wireDrag(row, { kind: 'folder', rel })
    wireDrop(row, rel)
    treeEl.appendChild(row)
  }

  const renderNoteRow = (rel: string, indent: string) => {
    const base = baseOf(rel).replace(/\.md$/, '')
    if (rel === renamingRel) {
      treeEl.appendChild(
        renameInput(
          base,
          indent,
          (v) => void doRename(rel, v),
          () => {
            renamingRel = null
            void refreshTree()
          }
        )
      )
      return
    }
    const item = document.createElement('button')
    const isSel = selected?.kind === 'note' && selected.rel === rel
    item.className =
      'tree-item' + (rel === activeNote ? ' active' : '') + (isSel ? ' selected' : '')
    item.style.paddingLeft = indent
    item.textContent = base
    item.addEventListener('click', () => {
      selected = { kind: 'note', rel }
      void open(rel)
    })
    item.addEventListener('dblclick', (e) => {
      e.preventDefault()
      renamingRel = rel
      void refreshTree()
    })
    item.addEventListener('contextmenu', (e) => {
      e.preventDefault()
      selected = { kind: 'note', rel }
      void refreshTree()
      showTreeMenu(e.clientX, e.clientY, { kind: 'note', rel })
    })
    wireDrag(item, { kind: 'note', rel })
    wireDrop(item, parentOf(rel))
    treeEl.appendChild(item)
  }

  // Дроп в пустое место списка = корень вольта (перенос или импорт файлов)
  treeEl.addEventListener('dragover', (e) => {
    if (!dragging && !hasFiles(e)) return
    e.preventDefault()
    if (e.dataTransfer) e.dataTransfer.dropEffect = dragging ? 'move' : 'copy'
  })
  treeEl.addEventListener('drop', (e) => {
    e.preventDefault()
    const files = e.dataTransfer?.files
    if (files && files.length) void importFiles(files, '')
    else void dropTo('')
  })

  // Файл, брошенный мимо списка (напр. на редактор), не должен открываться
  // как навигация webview — глушим дефолт по всему окну.
  document.addEventListener('dragover', (e) => {
    if (hasFiles(e)) e.preventDefault()
  })
  document.addEventListener('drop', (e) => {
    if (hasFiles(e)) e.preventDefault()
  })

  const doMoveFolder = async (oldRel: string, newRel: string) => {
    if (newRel === oldRel) return
    if (snapshot.folders.includes(newRel)) {
      notify('Там уже есть папка с таким именем')
      return
    }
    // Активная заметка внутри папки переезжает вместе с ней
    const affected = activeNote && activeNote.startsWith(oldRel + '/') ? activeNote : null
    if (affected) {
      activeNote = null
      await session?.destroy()
      session = null
    }
    // Состояние свёрнутости следует за новыми путями
    for (const c of [...collapsed]) {
      if (c === oldRel || c.startsWith(oldRel + '/')) {
        collapsed.delete(c)
        collapsed.add(newRel + c.slice(oldRel.length))
      }
    }
    await moveFolder(oldRel, newRel)
    remapSelected(oldRel, newRel)
    await refreshTree()
    if (affected) await open(newRel + affected.slice(oldRel.length))
  }

  const doRenameFolder = async (oldRel: string, rawName: string) => {
    renamingFolder = null
    const clean = rawName.trim().replace(/\//g, '')
    if (!clean || clean === baseOf(oldRel)) return void refreshTree()
    const dir = parentOf(oldRel)
    await doMoveFolder(oldRel, dir ? `${dir}/${clean}` : clean)
  }

  // Переименование двигает вместе с .md и sidecar, и share.json, поэтому
  // docId (адрес комнаты) переезжает с файлом — совместная сессия не рвётся
  // (владелец лишь на миг переподключается). Сохраняем папку-родителя, .md.
  const doRename = async (oldRel: string, rawName: string) => {
    renamingRel = null
    const dir = oldRel.includes('/') ? oldRel.slice(0, oldRel.lastIndexOf('/') + 1) : ''
    const clean = rawName.trim().replace(/\.md$/, '')
    if (!clean) return void refreshTree()
    const newRel = `${dir}${clean}.md`
    if (newRel === oldRel) return void refreshTree()
    const wasActive = oldRel === activeNote
    if (wasActive) {
      activeNote = null
      await session?.destroy()
      session = null
    }
    await renameNote(oldRel, newRel)
    remapSelected(oldRel, newRel)
    await refreshTree()
    if (wasActive) await open(newRel)
  }

  // Дабл-клик по заголовку в шапке переименовывает активную заметку.
  renameActive = async (newBase: string) => {
    if (activeNote) await doRename(activeNote, newBase)
  }

  const open = async (rel: string) => {
    if (rel === activeNote) return
    activeNote = rel
    await activateSession(await openNote(rel, currentUser()), rel.replace(/\.md$/, ''))
    await refreshTree()
  }

  /** Свободное имя среди занятых: «База», «База 1», «База 2», … */
  const freeName = (base: string, taken: Set<string>): string => {
    let name = base
    for (let n = 1; taken.has(name); n++) name = `${base} ${n}`
    return name
  }

  /** Новая папка внутри dir (пусто = корень) + сразу инлайн-переименование. */
  const newFolderIn = async (dir: string) => {
    const { folders } = await listEntries()
    const taken = new Set(
      folders.filter((f) => parentOf(f) === dir).map(baseOf)
    )
    const name = freeName('Новая папка', taken)
    const rel = dir ? `${dir}/${name}` : name
    await createFolder(rel)
    collapsed.delete(dir)
    selected = { kind: 'folder', rel }
    renamingFolder = rel
    await refreshTree()
  }

  /** Новая заметка внутри dir (пусто = корень) и сразу открыть. */
  const newNoteIn = async (dir: string) => {
    const notes = await listNotes()
    const taken = new Set(
      notes.filter((r) => parentOf(r) === dir).map((r) => baseOf(r).replace(/\.md$/, ''))
    )
    const name = freeName('Без названия', taken)
    const rel = `${dir ? `${dir}/` : ''}${name}.md`
    await createNote(rel)
    collapsed.delete(dir)
    selected = { kind: 'note', rel }
    await refreshTree()
    await open(rel)
  }

  // --- Действия над строкой сайдбара ---

  type TreeTarget = { kind: 'note' | 'folder'; rel: string }

  /** Копия рядом с оригиналом: «Имя копия», «Имя копия 1», … */
  const doDuplicate = async (t: TreeTarget) => {
    const dir = parentOf(t.rel)
    try {
      if (t.kind === 'note') {
        const taken = new Set(
          snapshot.notes
            .filter((n) => parentOf(n) === dir)
            .map((n) => baseOf(n).replace(/\.md$/, ''))
        )
        const name = freeName(`${baseOf(t.rel).replace(/\.md$/, '')} копия`, taken)
        const newRel = `${dir ? `${dir}/` : ''}${name}.md`
        await duplicateNote(t.rel, newRel)
        await refreshTree()
        selected = { kind: 'note', rel: newRel }
        await open(newRel)
      } else {
        const taken = new Set(snapshot.folders.filter((f) => parentOf(f) === dir).map(baseOf))
        const name = freeName(`${baseOf(t.rel)} копия`, taken)
        const newRel = `${dir ? `${dir}/` : ''}${name}`
        await duplicateFolder(t.rel, newRel)
        selected = { kind: 'folder', rel: newRel }
        await refreshTree()
      }
    } catch (e) {
      void logFsError(`duplicate(${t.rel})`, e)
      notify('Не удалось создать копию')
    }
  }

  /** Удаление — в системную корзину, с подтверждением: операция для файлов. */
  const doDelete = async (t: TreeTarget) => {
    const name = baseOf(t.rel).replace(/\.md$/, '')
    const inside =
      t.kind === 'folder' ? snapshot.notes.filter((n) => n.startsWith(`${t.rel}/`)).length : 0
    const what =
      t.kind === 'folder'
        ? `папку «${name}»${inside ? ` и заметок внутри: ${inside}` : ''}`
        : `заметку «${name}»`
    const ok = await askConfirm(
      `Удалить ${what}? Файлы уедут в корзину — восстановить можно оттуда.`,
      'Удалить'
    )
    if (!ok) return

    // Если удаляем открытую заметку (или папку с ней) — сначала закрываем сессию,
    // иначе автосохранение тут же воссоздаст файл на диске.
    const hitsActive =
      !!activeNote &&
      (t.kind === 'note' ? activeNote === t.rel : activeNote.startsWith(`${t.rel}/`))
    if (hitsActive) {
      activeNote = null
      await session?.destroy()
      session = null
    }
    try {
      if (t.kind === 'note') await trashNote(t.rel)
      else await trashFolder(t.rel)
    } catch (e) {
      void logFsError(`trash(${t.rel})`, e)
      notify('Не удалось удалить — подробности в логе')
      return
    }
    selected = null
    await refreshTree()
    if (!hitsActive) return
    // Редактор не должен остаться с текстом удалённой заметки: открываем
    // соседнюю, а если вольт опустел — гасим редактор совсем.
    if (snapshot.notes.length) {
      await open(snapshot.notes[0])
    } else {
      detachComments?.()
      detachSuggestions?.()
      detachComments = null
      detachSuggestions = null
      view?.destroy()
      view = null
      docNameEl.textContent = ''
      renderShareButton()
    }
  }

  // «Поделиться» и «История версий» работают с ОТКРЫТОЙ заметкой, поэтому из
  // меню сначала открываем её, затем переиспользуем уже готовые обработчики.
  const shareFromTree = async (rel: string) => {
    await open(rel)
    document.querySelector<HTMLButtonElement>('#share-note')?.click()
  }
  const historyFromTree = async (rel: string) => {
    await open(rel)
    openHistoryModal()
  }

  const revealLabel = navigator.platform.toUpperCase().includes('MAC')
    ? 'Показать в Finder'
    : 'Показать в проводнике'

  interface TreeMenuItem {
    label?: string
    separator?: boolean
    danger?: boolean
    run?: () => void
  }

  /** Контекстное меню сайдбара (как в Obsidian). target = null — пустая область. */
  const showTreeMenu = (x: number, y: number, target: TreeTarget | null) => {
    document.querySelectorAll('.tree-ctx-menu').forEach((m) => m.remove())

    const items: TreeMenuItem[] = []
    if (!target || target.kind === 'folder') {
      const dir = target ? target.rel : ''
      items.push({ label: 'Новая заметка', run: () => void newNoteIn(dir) })
      items.push({ label: 'Новая папка', run: () => void newFolderIn(dir) })
    }
    if (target?.kind === 'note') {
      items.push({ label: 'Поделиться…', run: () => void shareFromTree(target.rel) })
      items.push({ label: 'Открыть историю версий', run: () => void historyFromTree(target.rel) })
    }
    if (target) {
      items.push({ separator: true })
      items.push({ label: 'Дублировать', run: () => void doDuplicate(target) })
      items.push({
        label: 'Переименовать',
        run: () => {
          if (target.kind === 'note') renamingRel = target.rel
          else renamingFolder = target.rel
          void refreshTree()
        }
      })
      items.push({
        label: revealLabel,
        run: () =>
          void revealInFileManager(target.rel).catch((e) => {
            void logFsError(`reveal(${target.rel})`, e)
            notify('Не удалось показать файл в системе')
          })
      })
      items.push({ separator: true })
      items.push({ label: 'Удалить', danger: true, run: () => void doDelete(target) })
    }

    const menu = document.createElement('div')
    menu.className = 'ctx-menu tree-ctx-menu'
    for (const it of items) {
      if (it.separator) {
        const hr = document.createElement('div')
        hr.className = 'ctx-sep'
        menu.appendChild(hr)
        continue
      }
      const btn = document.createElement('button')
      btn.className = 'ctx-item' + (it.danger ? ' danger' : '')
      btn.innerHTML = `<span>${it.label}</span>`
      btn.addEventListener('click', () => {
        menu.remove()
        it.run?.()
      })
      menu.appendChild(btn)
    }
    document.body.appendChild(menu)
    menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - menu.offsetWidth - 8))}px`
    menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - menu.offsetHeight - 8))}px`

    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof MouseEvent && menu.contains(e.target as Node)) return
      menu.remove()
      document.removeEventListener('mousedown', close, true)
      document.removeEventListener('keydown', onKey, true)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close(e)
    }
    setTimeout(() => {
      document.addEventListener('mousedown', close, true)
      document.addEventListener('keydown', onKey, true)
    }, 0)
  }

  // Правый клик по пустой области списка = операции в корне вольта.
  treeEl.addEventListener('contextmenu', (e) => {
    if (e.target !== treeEl) return
    e.preventDefault()
    selected = null
    void refreshTree()
    showTreeMenu(e.clientX, e.clientY, null)
  })
  // Клик по пустой области снимает выделение — создание уйдёт в корень.
  treeEl.addEventListener('click', (e) => {
    if (e.target !== treeEl || !selected) return
    selected = null
    void refreshTree()
  })

  document
    .querySelector('#new-folder')!
    .addEventListener('click', () => void newFolderIn(targetDir()))
  document
    .querySelector('#new-note')!
    .addEventListener('click', () => void newNoteIn(targetDir()))

  document.querySelector('#share-note')!.addEventListener('click', async () => {
    if (!activeNote || !session) return
    let meta = session.share
    if (!meta) {
      meta = await shareNote(activeNote)
      // Переоткрываем сессию: у заметки появился сетевой провайдер.
      const rel = activeNote
      activeNote = null
      await open(rel)
      meta = session!.share!
    }
    openShareDialog(meta, async () => {
      // Ротация: новые docId и ключи, переоткрытие → полное состояние
      // зальётся в новую комнату, старые ссылки замирают.
      const rel = activeNote!
      const fresh = await rotateShare(rel)
      activeNote = null
      await open(rel)
      return fresh
    })
  })

  // Кнопка ✎ — запасной путь к тому же инлайн-переименованию активной заметки.
  document.querySelector('#rename-note')!.addEventListener('click', () => {
    if (!activeNote) return
    renamingRel = activeNote
    void refreshTree()
  })

  // Вотчер привязан к папке вольта — при смене вольта его надо перезапустить.
  let unwatch: (() => void) | null = null
  const startWatcher = async () => {
    if (unwatch) unwatch()
    unwatch = await watchVault(async (changedRels) => {
      if (activeNote && changedRels.includes(activeNote)) {
        const { readNote } = await import('./vault')
        const text = await readNote(activeNote)
        if (text !== null) session?.reconcileFromDisk(text)
      }
      await refreshTree()
    })
  }
  await startWatcher()

  // --- Переключатель вольта (шапка сайдбара) ---
  const refreshVaultName = async () => {
    document.querySelector('#vault-name')!.textContent = vaultName()
    const badge = document.querySelector('#vault-obsidian')!
    badge.classList.toggle('hidden', !(await isObsidianVault()))
  }

  const switchVault = async (path: string) => {
    if (path === getVaultRoot()) return
    activeNote = null
    if (view) view.destroy()
    view = null
    await session?.destroy()
    session = null
    docNameEl.textContent = ''
    collapsed.clear()
    await activateVault(path)
    await startWatcher()
    await refreshVaultName()
    await refreshTree()
    const ns = await listNotes()
    if (ns.length) await open(ns[0])
  }

  const openVaultMenu = () => {
    const cur = getVaultRoot()
    const nameOf = (p: string) => p.replace(/\/+$/, '').slice(p.replace(/\/+$/, '').lastIndexOf('/') + 1)
    const items: MenuRow[] = recentVaults().map((p) => ({
      label: nameOf(p),
      icon: p === cur ? 'check' : undefined,
      sub: p,
      run: () => void switchVault(p)
    }))
    items.push({
      label: 'Открыть папку…',
      icon: 'folderOpen',
      run: async () => {
        const picked = await pickVaultFolder()
        if (picked) await switchVault(picked)
      }
    })
    showSimpleMenu(document.querySelector('#vault-switch')!, items)
  }
  document.querySelector('#vault-switch')!.addEventListener('click', openVaultMenu)
  await refreshVaultName()

  const notes = await listNotes()
  if (notes.length) await open(notes[0])
}

interface MenuRow {
  label: string
  sub?: string
  /** Иконка слева; в label её класть нельзя — он экранируется. */
  icon?: IconName
  run: () => void
}

// Простое выпадающее меню под якорем (для переключателя вольта).
function showSimpleMenu(anchor: HTMLElement, items: MenuRow[]) {
  document.querySelector('.simple-menu')?.remove()
  const menu = document.createElement('div')
  menu.className = 'ctx-menu simple-menu'
  for (const it of items) {
    const b = document.createElement('button')
    b.className = 'ctx-item'
    b.innerHTML =
      (it.icon ? iconSvg(it.icon, 16) : '') +
      `<span>${escapeHtml(it.label)}</span>` +
      (it.sub ? `<span class="ctx-shortcut">${escapeHtml(it.sub)}</span>` : '')
    b.addEventListener('click', () => {
      menu.remove()
      it.run()
    })
    menu.appendChild(b)
  }
  document.body.appendChild(menu)
  const r = anchor.getBoundingClientRect()
  menu.style.left = `${r.left}px`
  menu.style.top = `${r.bottom + 4}px`
  const close = (e: MouseEvent) => {
    if (!menu.contains(e.target as Node)) {
      menu.remove()
      document.removeEventListener('mousedown', close, true)
    }
  }
  setTimeout(() => document.addEventListener('mousedown', close, true), 0)
}

function currentUser(): UserInfo {
  return { ...user, name: nameInput.value.trim() || user.name }
}

// Сообщение комментария от текущего пользователя.
function msg(text: string) {
  const u = currentUser()
  return { author: u.name, color: u.color, text, ts: Date.now() }
}

if (inTauri) {
  // Ошибки вебвью — в stdout tauri dev, иначе они не видны снаружи окна.
  void import('@tauri-apps/plugin-log').then(({ error }) => {
    window.addEventListener('error', (e) => void error(`window.onerror: ${e.message}`))
    window.addEventListener('unhandledrejection', (e) =>
      void error(`unhandledrejection: ${e.reason?.stack ?? e.reason}`)
    )
  })
}

// Автообновление (только Tauri): при старте спрашиваем GitHub Releases.
// Диалоги свои (askConfirm/notify) — в WKWebView нет confirm/alert. Плагины
// импортируются динамически, чтобы не попадать в браузерный бандл гостя.
async function checkForUpdates() {
  const { check } = await import('@tauri-apps/plugin-updater')
  const update = await check()
  if (!update) return
  const ok = await askConfirm(
    `Вышла новая версия Franke ${update.version}. Установить сейчас? Заметки не пострадают.`,
    'Обновить'
  )
  if (!ok) return
  await update.downloadAndInstall()
  const { relaunch } = await import('@tauri-apps/plugin-process')
  if (await askConfirm('Обновление установлено. Перезапустить приложение?', 'Перезапустить')) {
    await relaunch()
  }
}

if (inTauri) {
  // Молча при любой ошибке: нет сети, релизов ещё нет, endpoint недоступен —
  // обновление не должно мешать работе с заметками.
  void checkForUpdates().catch(() => {})
}

void (inTauri ? startVaultMode() : startBrowserMode()).catch(async (e) => {
  docNameEl.textContent = `ошибка запуска: ${e}`
  const { logFsError } = await import('./vault')
  void logFsError('startup', e)
})
