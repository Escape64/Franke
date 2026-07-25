// Живой рендер markdown в духе Obsidian: редактор и просмотр — одно окно.
// Синтаксические маркеры (#, **, `, >, ссылки) ПРЯЧУТСЯ декорациями везде,
// кроме строк, где стоит курсор/выделение, — там показывается сырой markdown
// для правки. Стили контента (размеры заголовков, жирный, код) вешаются
// классами через HighlightStyle, сами классы описаны в style.css.
//
// Дерево разбора даёт @codemirror/lang-markdown (база markdownLanguage —
// CommonMark + GFM: зачёркивание, чекбоксы задач). Таблицы и картинки пока
// не рендерим — только стилизуем (медиа-блобы — отдельный этап).
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  type DecorationSet,
  type PluginValue
} from '@codemirror/view'
import { EditorState, StateEffect, StateField, type Range } from '@codemirror/state'
import { HighlightStyle, syntaxHighlighting, syntaxTree } from '@codemirror/language'
import { tags } from '@lezer/highlight'
import type { SyntaxNode } from '@lezer/common'

// --- Аннотации (комментарии/предложения) внутри таблиц ---
// Таблица — БЛОЧНАЯ replace-декорация, поэтому обычные mark-декорации подсветки
// внутри неё не отрисовываются: их перекрывает виджет. Значит, диапазоны нужно
// занести в сам виджет и нарисовать руками в ячейках. Эффект отдельный (не
// setCommentRanges/setSuggestRanges), чтобы live-markdown не импортировал
// comments-editor/suggestions-editor — иначе выйдет цикл: те импортируют
// маппинг выделения ячейки отсюда.
export interface TableAnnotComment {
  id: string
  from: number
  to: number
  resolved: boolean
}
export interface TableAnnotSuggestion {
  id: string
  from: number
  to: number
  newText: string
}
export interface TableAnnots {
  comments: TableAnnotComment[]
  suggestions: TableAnnotSuggestion[]
}

export const setTableAnnotations = StateEffect.define<Partial<TableAnnots>>()

/** Клик по подсветке/предложению внутри таблицы — открыть панель обсуждения. */
export const openTableAnnotation = StateEffect.define<{
  kind: 'comment' | 'suggestion'
  id: string
}>()

const emptyAnnots: TableAnnots = { comments: [], suggestions: [] }

const tableAnnotations = StateField.define<TableAnnots>({
  create() {
    return emptyAnnots
  },
  update(v, tr) {
    for (const e of tr.effects) {
      if (e.is(setTableAnnotations)) v = { ...v, ...e.value }
    }
    return v
  }
})

// --- Стили контента (классы — в style.css) ---
const mdHighlight = HighlightStyle.define([
  { tag: tags.heading1, class: 'cm-md-h1' },
  { tag: tags.heading2, class: 'cm-md-h2' },
  { tag: tags.heading3, class: 'cm-md-h3' },
  { tag: tags.heading4, class: 'cm-md-h4' },
  { tag: tags.heading5, class: 'cm-md-h5' },
  { tag: tags.heading6, class: 'cm-md-h6' },
  { tag: tags.strong, class: 'cm-md-strong' },
  { tag: tags.emphasis, class: 'cm-md-em' },
  { tag: tags.strikethrough, class: 'cm-md-strike' },
  { tag: tags.link, class: 'cm-md-link' },
  { tag: tags.url, class: 'cm-md-url' },
  { tag: tags.monospace, class: 'cm-md-mono' },
  // Видимые маркеры (на активной строке) — приглушённые
  { tag: tags.processingInstruction, class: 'cm-md-mark' },
  { tag: tags.contentSeparator, class: 'cm-md-mark' }
])

class BulletWidget extends WidgetType {
  toDOM(): HTMLElement {
    const s = document.createElement('span')
    s.className = 'cm-list-bullet'
    s.textContent = '•'
    return s
  }
  eq(): boolean {
    return true
  }
}

class HrWidget extends WidgetType {
  toDOM(): HTMLElement {
    const s = document.createElement('span')
    s.className = 'cm-hr'
    return s
  }
  eq(): boolean {
    return true
  }
}

class CheckboxWidget extends WidgetType {
  constructor(
    private checked: boolean,
    private from: number,
    private to: number
  ) {
    super()
  }
  eq(other: CheckboxWidget): boolean {
    return other.checked === this.checked && other.from === this.from && other.to === this.to
  }
  toDOM(view: EditorView): HTMLElement {
    const box = document.createElement('input')
    box.type = 'checkbox'
    box.className = 'cm-task-checkbox'
    box.checked = this.checked
    // mousedown не отдаём редактору (иначе клик просто ставит курсор)
    box.onmousedown = (e) => e.preventDefault()
    box.onclick = (e) => {
      e.preventDefault()
      if (view.state.facet(EditorState.readOnly)) return
      view.dispatch({
        changes: { from: this.from, to: this.to, insert: this.checked ? '[ ]' : '[x]' }
      })
    }
    return box
  }
  ignoreEvent(): boolean {
    return false
  }
}

// --- Таблицы ---
// GFM-таблица (markdown с `|`) рендерится в настоящий <table>, когда курсор вне
// её строк; клик в ячейку возвращает курсор в markdown (строки становятся
// «активными» → сырой вид), а кнопки «+» под и справа добавляют строку/столбец.
interface Cell {
  text: string
  start: number // смещение содержимого ячейки внутри строки
}

function parseCells(lineText: string): Cell[] {
  const cells: Cell[] = []
  let i = 0
  if (lineText[i] === '|') i++
  let cellStart = i
  for (; i <= lineText.length; i++) {
    if (i === lineText.length || lineText[i] === '|') {
      const raw = lineText.slice(cellStart, i)
      const trimmedStart = cellStart + (raw.length - raw.trimStart().length)
      cells.push({ text: raw.trim(), start: trimmedStart })
      cellStart = i + 1
      if (i === lineText.length) break
    }
  }
  // Хвостовая ячейка от завершающего `|` — лишняя
  if (cells.length && lineText.trimEnd().endsWith('|')) cells.pop()
  return cells
}

function isDelimiterRow(text: string): boolean {
  const t = text.trim()
  return /^[\s|:-]+$/.test(t) && t.includes('-')
}

function buildRow(cells: string[]): string {
  return '| ' + cells.join(' | ') + ' |'
}

/** Узел Table, покрывающий позицию (по дереву разбора). */
function tableNodeAt(state: EditorState, pos: number): { from: number; to: number } | null {
  for (
    let cur: SyntaxNode | null = syntaxTree(state).resolveInner(pos, 1);
    cur;
    cur = cur.parent
  ) {
    if (cur.name === 'Table') return { from: cur.from, to: cur.to }
  }
  return null
}

/**
 * Строки таблицы, начинающейся в blockStart — ПО ДЕРЕВУ РАЗБОРА.
 *
 * Раньше строки набирались по признаку «содержит `|`», и это расходилось с
 * тем, что отрисовал виджет: в GFM строка вообще без труб (например текст,
 * набранный вплотную под таблицей) тоже становится строкой таблицы. Из-за
 * расхождения addRow вставлял строку в СЕРЕДИНУ таблицы, а правки ячеек
 * уходили не в те строки — таблица разъезжалась.
 */
function tableLines(state: EditorState, blockStart: number) {
  const doc = state.doc
  const node = tableNodeAt(state, blockStart)
  const first = doc.lineAt(node ? node.from : blockStart)
  const endPos = Math.min(node ? node.to : blockStart, doc.length)
  let last = doc.lineAt(endPos)
  if (last.from === endPos && endPos > first.from) last = doc.lineAt(endPos - 1)
  const out = []
  for (let n = first.number; n <= last.number; n++) out.push(doc.line(n))
  return out
}

/** Экранирование для текста, попадающего в ячейку markdown-таблицы. */
export function sanitizeTableText(s: string): string {
  return s.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|')
}

/** Позиции НЕэкранированных `|` в строке. */
function pipePositions(text: string): number[] {
  const out: number[] = []
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') {
      i++
      continue
    }
    if (text[i] === '|') out.push(i)
  }
  return out
}

/** Удалить строки таблицы целиком вместе с одним переводом строки. */
function deleteWholeTable(view: EditorView, lines: { from: number; to: number }[]) {
  const first = lines[0]
  const last = lines[lines.length - 1]
  const changes =
    last.to < view.state.doc.length
      ? { from: first.from, to: last.to + 1 }
      : { from: Math.max(0, first.from - 1), to: last.to }
  view.dispatch({ changes })
}

/**
 * Удалить строку таблицы. Шапка удаляется ПОВЫШЕНИЕМ первой строки тела:
 * если просто убрать строку с заголовками, первой окажется строка-разделитель
 * и таблица перестанет быть таблицей.
 */
function deleteTableRow(view: EditorView, wrap: HTMLElement, blockStart: number, rowIndex: number) {
  commitTableDom(view, wrap, blockStart) // структурная правка — поверх актуального текста
  const lines = tableLines(view.state, blockStart)
  if (!lines.length) return
  const docLen = view.state.doc.length
  const dropLine = (idx: number) => {
    const l = lines[idx]
    return l.to < docLen ? { from: l.from, to: l.to + 1 } : { from: Math.max(0, l.from - 1), to: l.to }
  }
  if (rowIndex === 0) {
    if (lines.length > 2) {
      view.dispatch({
        changes: [{ from: lines[0].from, to: lines[0].to, insert: lines[2].text }, dropLine(2)]
      })
    } else {
      deleteWholeTable(view, lines)
    }
    return
  }
  if (rowIndex < 2 || rowIndex >= lines.length) return
  view.dispatch({ changes: dropLine(rowIndex) })
}

/** Удалить столбец таблицы (последний столбец = удалить таблицу). */
function deleteTableColumn(
  view: EditorView,
  wrap: HTMLElement,
  blockStart: number,
  colIndex: number
) {
  commitTableDom(view, wrap, blockStart)
  const lines = tableLines(view.state, blockStart)
  if (!lines.length) return
  if (parseCells(lines[0].text).length <= 1) {
    deleteWholeTable(view, lines)
    return
  }
  const changes: { from: number; to: number; insert?: string }[] = []
  for (const l of lines) {
    const p = pipePositions(l.text)
    if (p.length >= colIndex + 2) {
      // Точечно вырезаем содержимое ячейки вместе с ОДНИМ разделителем: строка
      // целиком не переписывается, поэтому якоря в остальных ячейках живы.
      changes.push({ from: l.from + p[colIndex] + 1, to: l.from + p[colIndex + 1] + 1 })
    } else {
      const cells = parseCells(l.text).map((c) => c.text)
      if (colIndex < cells.length) cells.splice(colIndex, 1)
      changes.push({ from: l.from, to: l.to, insert: buildRow(cells) })
    }
  }
  view.dispatch({ changes })
}

// Узлы, которых в документе НЕТ: предложенный текст и ручки строк/столбцов.
// Всё, что рисуется внутри ячейки поверх её текста, обязано попасть сюда —
// иначе уедет в markdown при записи и собьёт смещения комментариев.
const UI_ONLY = '.cm-suggest-new, .cm-table-handle'

function isUiOnly(el: Element): boolean {
  return el.matches?.(UI_ONLY) ?? false
}

/** Длина «настоящего» текста узла (без чисто визуальных вставок). */
function plainLen(node: Node): number {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent?.length ?? 0
  if (node.nodeType !== Node.ELEMENT_NODE) return 0
  const el = node as HTMLElement
  if (isUiOnly(el)) return 0
  let n = 0
  for (const ch of Array.from(el.childNodes)) n += plainLen(ch)
  return n
}

/** Текст ячейки без чисто визуальных вставок (их в markdown нет). */
function cellPlainText(el: HTMLElement): string {
  const clone = el.cloneNode(true) as HTMLElement
  clone.querySelectorAll(UI_ONLY).forEach((n) => n.remove())
  return (clone.textContent ?? '').replace(/\r?\n/g, ' ')
}

/** Смещение точки DOM-выделения внутри ячейки, в «настоящих» символах. */
function offsetInCell(cell: HTMLElement, node: Node, offset: number): number {
  let n = 0
  let done = false
  const walk = (el: Node) => {
    for (const child of Array.from(el.childNodes)) {
      if (done) return
      if (child === node) {
        if (child.nodeType === Node.TEXT_NODE) n += offset
        else for (let i = 0; i < offset && i < child.childNodes.length; i++) n += plainLen(child.childNodes[i])
        done = true
        return
      }
      if (child.nodeType === Node.ELEMENT_NODE && child.contains(node)) {
        walk(child)
        return
      }
      n += plainLen(child)
    }
  }
  if (node === cell) {
    for (let i = 0; i < offset && i < cell.childNodes.length; i++) n += plainLen(cell.childNodes[i])
    return n
  }
  walk(cell)
  return n
}

/**
 * Записать правки ячеек в markdown ПОКЛЕТОЧНО.
 *
 * Раньше таблица переписывалась целиком одним изменением всего блока. Для Yjs
 * это delete+insert всего диапазона, то есть все `Y.RelativePosition` внутри
 * таблицы (якоря комментариев и предложений) умирали при правке любой ячейки.
 * Точечная замена текста конкретной ячейки их сохраняет.
 */
function commitTableDom(view: EditorView, wrap: HTMLElement, blockStart: number) {
  const lines = tableLines(view.state, blockStart)
  if (!lines.length) return
  const byRow = new Map<number, string[]>()
  wrap.querySelectorAll<HTMLElement>('.cm-td-edit').forEach((el) => {
    const [r, c] = (el.dataset.cell ?? '0:0').split(':').map(Number)
    const cells = byRow.get(r) ?? []
    cells[c] = sanitizeTableText(cellPlainText(el))
    byRow.set(r, cells)
  })
  const changes: { from: number; to: number; insert: string }[] = []
  lines.forEach((l, idx) => {
    const next = byRow.get(idx)
    if (!next) return
    const cur = parseCells(l.text)
    if (cur.length !== next.length) {
      // Структура строки разошлась с DOM — безопаснее переписать строку целиком.
      const rebuilt = buildRow(Array.from(next, (x) => x ?? ''))
      if (rebuilt !== l.text) changes.push({ from: l.from, to: l.to, insert: rebuilt })
      return
    }
    cur.forEach((cell, ci) => {
      const text = next[ci] ?? ''
      if (text === cell.text) return
      changes.push({
        from: l.from + cell.start,
        to: l.from + cell.start + cell.text.length,
        insert: text
      })
    })
  })
  if (changes.length) view.dispatch({ changes })
}

/** Ячейка, внутри которой целиком лежит текущее DOM-выделение. */
function cellFromDomSelection(view: EditorView) {
  const sel = document.getSelection()
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null
  const range = sel.getRangeAt(0)
  const startEl =
    range.startContainer.nodeType === Node.ELEMENT_NODE
      ? (range.startContainer as HTMLElement)
      : range.startContainer.parentElement
  const cell = startEl?.closest('[data-cell]') as HTMLElement | null
  if (!cell || !view.dom.contains(cell) || !cell.contains(range.endContainer)) return null
  const wrap = cell.closest('.cm-table-wrap') as HTMLElement | null
  if (!wrap) return null
  const [r, c] = (cell.dataset.cell ?? '0:0').split(':').map(Number)
  const start = offsetInCell(cell, range.startContainer, range.startOffset)
  const end = offsetInCell(cell, range.endContainer, range.endOffset)
  if (end <= start) return null
  return { wrap, cell, r, c, start, end, rect: range.getBoundingClientRect() }
}

/** Есть ли сейчас выделение внутри ячейки (и где оно на экране). */
export function tableSelectionRect(view: EditorView): DOMRect | null {
  return cellFromDomSelection(view)?.rect ?? null
}

/**
 * Выделение в ячейке → абсолютный диапазон в markdown-тексте.
 * Сначала ФИКСИРУЕТ незакоммиченные правки ячеек: иначе смещения считались бы
 * по тексту, которого в документе ещё нет.
 */
export function tableSelectionRange(view: EditorView): { from: number; to: number } | null {
  const hit = cellFromDomSelection(view)
  if (!hit) return null
  const blockStart = Number(hit.wrap.dataset.tableStart)
  if (!Number.isFinite(blockStart)) return null
  const domText = cellPlainText(hit.cell)
  commitTableDom(view, hit.wrap, blockStart)
  const line = tableLines(view.state, blockStart)[hit.r]
  if (!line) return null
  const cell = parseCells(line.text)[hit.c]
  if (!cell) return null
  // Смещения считаем по ЭКРАНИРОВАННОМУ префиксу: в документе `|` хранится
  // как `\|`, иначе диапазон уехал бы на каждый символ-разделитель.
  const base = line.from + cell.start
  const from = base + sanitizeTableText(domText.slice(0, hit.start)).length
  const to = base + sanitizeTableText(domText.slice(0, hit.end)).length
  const limit = base + cell.text.length
  return to > from ? { from: Math.min(from, limit), to: Math.min(to, limit) } : null
}

/** Лежит ли диапазон внутри GFM-таблицы (нужно для экранирования предложений). */
export function isInsideTable(state: EditorState, from: number, to: number): boolean {
  let hit = false
  syntaxTree(state).iterate({
    enter: (node) => {
      if (hit) return false
      if (node.name === 'Table' && from >= node.from && to <= node.to) hit = true
      return undefined
    }
  })
  return hit
}

class TableWidget extends WidgetType {
  private sig: string
  private dom: HTMLElement | null = null

  constructor(
    private blockStart: number,
    private raw: string,
    private annots: TableAnnots
  ) {
    super()
    this.sig =
      annots.comments.map((c) => `${c.id}:${c.from}:${c.to}:${c.resolved ? 1 : 0}`).join(',') +
      '|' +
      annots.suggestions.map((s) => `${s.id}:${s.from}:${s.to}:${s.newText}`).join(',')
  }

  eq(o: TableWidget): boolean {
    if (o.blockStart !== this.blockStart || o.raw !== this.raw) return false
    if (o.sig === this.sig) {
      o.dom = this.dom
      return true
    }
    // Аннотации изменились, но прямо сейчас правят ячейку: пересборка DOM
    // снесла бы фокус, каретку и незафиксированный текст. Подсветка обновится
    // на следующем изменении — уход из таблицы его и вызовет.
    if (this.dom && this.dom.contains(document.activeElement)) {
      o.dom = this.dom
      return true
    }
    return false
  }

  private addRow(view: EditorView) {
    const lines = tableLines(view.state, this.blockStart)
    if (!lines.length) return
    const cols = parseCells(lines[0].text).length
    const last = lines[lines.length - 1]
    view.dispatch({ changes: { from: last.to, insert: '\n' + buildRow(Array(cols).fill('')) } })
    view.focus()
  }

  private addColumn(view: EditorView) {
    const lines = tableLines(view.state, this.blockStart)
    if (!lines.length) return
    // Дописываем ячейку в конец каждой строки вместо перезаписи строк целиком —
    // чистая вставка сохраняет якоря комментариев и предложений (см. commitTableDom).
    const changes = lines.map((l) => {
      const pad = l.text.length - l.text.trimEnd().length
      return { from: l.to - pad, insert: isDelimiterRow(l.text) ? ' --- |' : '  |' }
    })
    view.dispatch({ changes })
    view.focus()
  }

  /** Отрисовать текст ячейки с подсветкой комментариев и предложениями. */
  private paintCell(el: HTMLElement, cellFrom: number, text: string) {
    const cellTo = cellFrom + text.length
    const comments = this.annots.comments.filter((c) => c.to > cellFrom && c.from < cellTo)
    const sugs = this.annots.suggestions.filter((s) => s.to >= cellFrom && s.from <= cellTo)
    if (!comments.length && !sugs.length) {
      el.textContent = text
      return
    }
    const clamp = (x: number) => Math.max(0, Math.min(text.length, x))
    const points = new Set<number>([0, text.length])
    for (const c of comments) {
      points.add(clamp(c.from - cellFrom))
      points.add(clamp(c.to - cellFrom))
    }
    for (const s of sugs) {
      points.add(clamp(s.from - cellFrom))
      points.add(clamp(s.to - cellFrom))
    }
    const bounds = [...points].sort((a, b) => a - b)

    el.textContent = ''
    const emitProposed = (at: number) => {
      for (const s of sugs) {
        if (clamp(s.to - cellFrom) !== at || !s.newText) continue
        const w = document.createElement('span')
        w.className = 'cm-suggest-new'
        w.contentEditable = 'false'
        w.dataset.suggest = s.id
        w.textContent = s.newText
        el.appendChild(w)
      }
    }
    emitProposed(0)
    for (let i = 0; i < bounds.length - 1; i++) {
      const a = bounds[i]
      const b = bounds[i + 1]
      if (b > a) {
        const seg = text.slice(a, b)
        const abs = cellFrom + a
        const c = comments.find((x) => x.from <= abs && x.to > abs)
        const s = sugs.find((x) => x.to > x.from && x.from <= abs && x.to > abs)
        if (c || s) {
          const span = document.createElement('span')
          span.textContent = seg
          if (c) {
            span.className = 'cm-comment-mark' + (c.resolved ? ' resolved' : '')
            span.dataset.thread = c.id
          }
          if (s) {
            span.classList.add('cm-suggest-old')
            span.dataset.suggest = s.id
          }
          el.appendChild(span)
        } else {
          el.appendChild(document.createTextNode(seg))
        }
      }
      emitProposed(b)
    }
  }

  toDOM(view: EditorView): HTMLElement {
    const rows = this.raw.split('\n').map((l) => parseCells(l))
    // Абсолютное начало каждой строки таблицы — из него считаются позиции ячеек.
    const lineStarts: number[] = []
    {
      let p = this.blockStart
      for (const l of this.raw.split('\n')) {
        lineStarts.push(p)
        p += l.length + 1
      }
    }
    const editable = !view.state.readOnly
    const wrap = document.createElement('div')
    wrap.className = 'cm-table-wrap'
    wrap.contentEditable = 'false'
    wrap.dataset.tableStart = String(this.blockStart)
    this.dom = wrap
    // Клики внутри таблицы не должны двигать выделение CM (иначе он перехватит
    // фокус). НЕ preventDefault — нужно, чтобы contenteditable-ячейка получила
    // фокус; просто не даём событию дойти до обработчиков CM.
    wrap.addEventListener('mousedown', (e) => e.stopPropagation())
    wrap.addEventListener('mouseup', (e) => e.stopPropagation())
    // Клик по подсветке/предложению открывает панель обсуждения. Обработчики
    // comments-editor/suggestions-editor сюда не доходят: событие гасится выше,
    // да и DOM таблицы для CM — непрозрачный виджет.
    wrap.addEventListener('click', (e) => {
      e.stopPropagation()
      const t = e.target as HTMLElement | null
      const sug = t?.closest?.('[data-suggest]') as HTMLElement | null
      if (sug?.dataset.suggest) {
        view.dispatch({
          effects: openTableAnnotation.of({ kind: 'suggestion', id: sug.dataset.suggest })
        })
        return
      }
      const th = t?.closest?.('[data-thread]') as HTMLElement | null
      if (th?.dataset.thread) {
        view.dispatch({
          effects: openTableAnnotation.of({ kind: 'comment', id: th.dataset.thread })
        })
      }
    })
    // Фокус ушёл ИЗ таблицы целиком → пишем её в документ. Переход между
    // ячейками (relatedTarget внутри) документ не трогает.
    if (editable) {
      wrap.addEventListener('focusout', (e) => {
        const next = (e as FocusEvent).relatedTarget as Node | null
        if (next && wrap.contains(next)) return
        commitTableDom(view, wrap, this.blockStart)
      })
    }

    const rowBox = document.createElement('div')
    rowBox.className = 'cm-table-row'
    const table = document.createElement('table')
    table.className = 'cm-md-table'

    const focusCell = (r: number, c: number) => {
      const el = wrap.querySelector<HTMLElement>(`.cm-td-edit[data-cell="${r}:${c}"]`)
      if (!el) return false
      el.focus()
      placeCaretEnd(el)
      return true
    }

    // Ячейка редактируется НА МЕСТЕ (contenteditable). Выделение уходит внутрь
    // ячейки, границу виджета CM уважает — за фокус не воюет. Таблица настоящая,
    // поэтому ввод переносит текст и раздвигает строки сам.
    const makeCell = (tag: 'th' | 'td', rowInLines: number, cellIndex: number, cell: Cell) => {
      const cellEl = document.createElement(tag)
      this.paintCell(cellEl, (lineStarts[rowInLines] ?? this.blockStart) + cell.start, cell.text)
      // data-cell есть у ЛЮБОЙ ячейки, не только редактируемой: по нему
      // считается диапазон выделения, а комментатор (readOnly) должен уметь
      // комментировать таблицу, хоть и не может её править.
      cellEl.dataset.cell = `${rowInLines}:${cellIndex}`
      if (editable) {
        cellEl.classList.add('cm-td-edit')
        cellEl.contentEditable = 'true'
        cellEl.spellcheck = false
        cellEl.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault() // ячейка однострочна; Enter — вниз по колонке
            focusCell(rowInLines === 0 ? 2 : rowInLines + 1, cellIndex)
          } else if (e.key === 'Tab') {
            e.preventDefault()
            const all = [...wrap.querySelectorAll<HTMLElement>('.cm-td-edit')]
            const nxt = all[all.indexOf(cellEl) + (e.shiftKey ? -1 : 1)]
            if (nxt) {
              nxt.focus()
              placeCaretEnd(nxt)
            }
          } else if (e.key === 'Escape') {
            e.preventDefault()
            cellEl.blur()
          }
        })
        // Вставка — только простым текстом в одну строку (без HTML и переносов).
        cellEl.addEventListener('paste', (e) => {
          e.preventDefault()
          const t = (e.clipboardData?.getData('text/plain') ?? '').replace(/\r?\n/g, ' ')
          document.execCommand('insertText', false, t)
        })
      }
      return cellEl
    }

    // Строка может содержать МЕНЬШЕ ячеек, чем шапка: в GFM строка без труб
    // (текст, набранный вплотную под таблицей) — это строка с одной ячейкой.
    // Без добивки такая строка рисовалась одной ячейкой во всю ширину, и
    // таблица выглядела сломанной. Недостающие ячейки указывают на конец
    // строки, поэтому первая же правка приводит строку к нужному числу колонок.
    const colCount = (rows[0] ?? []).length
    const rowCells = (r: number): Cell[] => {
      const cs = rows[r] ?? []
      if (cs.length >= colCount) return cs
      const lineLen = (this.raw.split('\n')[r] ?? '').length
      return [
        ...cs,
        ...Array.from({ length: colCount - cs.length }, () => ({ text: '', start: lineLen }))
      ]
    }

    const thead = document.createElement('thead')
    const htr = document.createElement('tr')
    rowCells(0).forEach((c, ci) => htr.appendChild(makeCell('th', 0, ci, c)))
    thead.appendChild(htr)
    table.appendChild(thead)

    // Первые ячейки строк — к ним крепятся ручки строк.
    const rowFirstCells: { el: HTMLElement; r: number }[] = [
      { el: htr.children[0] as HTMLElement, r: 0 }
    ]
    const tbody = document.createElement('tbody')
    for (let r = 2; r < rows.length; r++) {
      const tr = document.createElement('tr')
      rowCells(r).forEach((c, ci) => tr.appendChild(makeCell('td', r, ci, c)))
      if (tr.children[0]) rowFirstCells.push({ el: tr.children[0] as HTMLElement, r })
      tbody.appendChild(tr)
    }
    table.appendChild(tbody)
    rowBox.appendChild(table)

    // Ручки строк и столбцов (как в Obsidian): появляются при наведении на
    // таблицу, клик выделяет строку/столбец и открывает меню удаления.
    if (editable) {
      const clearSelection = () =>
        wrap.querySelectorAll('.cm-td-selected').forEach((el) => el.classList.remove('cm-td-selected'))

      const showMenu = (anchor: HTMLElement, label: string, run: () => void) => {
        document.querySelectorAll('.cm-table-menu').forEach((m) => m.remove())
        const menu = document.createElement('div')
        menu.className = 'ctx-menu cm-table-menu'
        const btn = document.createElement('button')
        btn.className = 'ctx-item'
        btn.innerHTML = `<span>${label}</span>`
        btn.addEventListener('click', () => {
          menu.remove()
          run()
        })
        menu.appendChild(btn)
        document.body.appendChild(menu)
        const r = anchor.getBoundingClientRect()
        menu.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - menu.offsetWidth - 8))}px`
        menu.style.top = `${Math.min(r.bottom + 4, window.innerHeight - menu.offsetHeight - 8)}px`
        const close = (e: MouseEvent) => {
          if (menu.contains(e.target as Node)) return
          menu.remove()
          clearSelection()
          document.removeEventListener('mousedown', close, true)
        }
        setTimeout(() => document.addEventListener('mousedown', close, true), 0)
      }

      const makeHandle = (kind: 'col' | 'row', index: number) => {
        const h = document.createElement('span')
        h.className = `cm-table-handle cm-table-handle-${kind}`
        h.contentEditable = 'false'
        h.textContent = '⠿'
        h.title = kind === 'col' ? 'Столбец' : 'Строка'
        h.addEventListener('mousedown', (e) => {
          e.preventDefault() // не уводим каретку в ячейку
          e.stopPropagation()
          clearSelection()
          const sel =
            kind === 'col'
              ? wrap.querySelectorAll(`[data-cell$=":${index}"]`)
              : wrap.querySelectorAll(`[data-cell^="${index}:"]`)
          sel.forEach((el) => el.classList.add('cm-td-selected'))
          showMenu(h, kind === 'col' ? 'Удалить столбец' : 'Удалить строку', () =>
            kind === 'col'
              ? deleteTableColumn(view, wrap, this.blockStart, index)
              : deleteTableRow(view, wrap, this.blockStart, index)
          )
        })
        return h
      }

      // Ручки добавляем ПОСЛЕ paintCell: он перезаписывает содержимое ячейки.
      Array.from(htr.children).forEach((th, ci) => th.appendChild(makeHandle('col', ci)))
      for (const { el, r } of rowFirstCells) el.appendChild(makeHandle('row', r))
    }

    if (editable) {
      const addCol = document.createElement('button')
      addCol.className = 'cm-table-addcol'
      addCol.textContent = '+'
      addCol.title = 'Добавить столбец справа'
      addCol.onmousedown = (e) => {
        e.preventDefault() // сначала фиксируем текущие правки ячеек
        commitTableDom(view, wrap, this.blockStart)
        this.addColumn(view)
      }
      rowBox.appendChild(addCol)
    }
    wrap.appendChild(rowBox)

    if (editable) {
      const addRow = document.createElement('button')
      addRow.className = 'cm-table-addrow'
      addRow.textContent = '+'
      addRow.title = 'Добавить строку снизу'
      addRow.onmousedown = (e) => {
        e.preventDefault()
        commitTableDom(view, wrap, this.blockStart)
        this.addRow(view)
      }
      wrap.appendChild(addRow)
    }
    return wrap
  }

  ignoreEvent(): boolean {
    return true
  }
}

/** Поставить каретку в конец contenteditable-элемента. */
function placeCaretEnd(el: HTMLElement) {
  const range = document.createRange()
  range.selectNodeContents(el)
  range.collapse(false)
  const sel = window.getSelection()
  sel?.removeAllRanges()
  sel?.addRange(range)
}

// Обходим весь документ (не только видимую область): блочные декорации таблиц
// должны быть известны редактору ДО раскладки, поэтому живут в StateField, а он
// не имеет доступа к вьюпорту. Для заметок это дёшево.
function buildDecorations(state: EditorState): DecorationSet {
  const doc = state.doc

  // Строки, затронутые курсором/выделением: на них markdown показывается сырым.
  const activeLines = new Set<number>()
  for (const r of state.selection.ranges) {
    const from = doc.lineAt(r.from).number
    const to = doc.lineAt(r.to).number
    for (let n = from; n <= to; n++) activeLines.add(n)
  }
  const isActive = (from: number, to: number): boolean => {
    const a = doc.lineAt(from).number
    const b = doc.lineAt(Math.min(to, doc.length)).number
    for (let n = a; n <= b; n++) if (activeLines.has(n)) return true
    return false
  }

  const decos: Range<Decoration>[] = []
  const hide = (from: number, to: number) => {
    if (to > from) decos.push(Decoration.replace({}).range(from, to))
  }
  // Маркер + один пробел после него (заголовки, цитаты)
  const hideWithSpace = (from: number, to: number) => {
    hide(from, doc.sliceString(to, to + 1) === ' ' ? to + 1 : to)
  }

  // Буллеты и чекбоксы координируются после обхода: у строки-задачи маркер
  // списка прячется совсем, у обычного пункта заменяется на «•».
  const bulletMarks: { from: number; to: number; line: number }[] = []
  const taskLines = new Set<number>()
  const quoteLines = new Set<number>()
  const codeLines = new Set<number>()
  // Активность объемлющего элемента для вложенных маркеров (забор кода, ссылка)
  let fenceActive = false
  let linkActive = false

  // Проход по таблицам: ВСЕГДА заменяем на HTML-виджет с редактируемыми
  // ячейками (таблица не «рассыпается» в raw при вводе — правка идёт прямо в
  // ячейках). Узлы таблицы в основном обходе пропускаем (tableSkip), чтобы
  // внутренние маркеры ячеек не конфликтовали с блочной заменой.
  const tableSkip: { from: number; to: number }[] = []
  const annots = state.field(tableAnnotations, false) ?? emptyAnnots
  syntaxTree(state).iterate({
    enter: (node) => {
      if (node.name !== 'Table') return
      const firstLine = doc.lineAt(node.from)
      const end = Math.min(node.to, doc.length)
      let lastLine = doc.lineAt(end)
      if (lastLine.from === end && end > node.from) lastLine = doc.lineAt(end - 1)
      const raw = doc.sliceString(firstLine.from, lastLine.to)
      // Комментарии и предложения, попадающие в эту таблицу: mark-декорации
      // внутри блочного виджета не рендерятся, поэтому виджет рисует их сам.
      const inTable: TableAnnots = {
        comments: annots.comments.filter(
          (c) => c.to > firstLine.from && c.from < lastLine.to
        ),
        suggestions: annots.suggestions.filter(
          (s) => s.to >= firstLine.from && s.from <= lastLine.to
        )
      }
      decos.push(
        Decoration.replace({
          widget: new TableWidget(firstLine.from, raw, inTable),
          block: true
        }).range(firstLine.from, lastLine.to)
      )
      tableSkip.push({ from: firstLine.from, to: lastLine.to })
    }
  })

  syntaxTree(state).iterate({
    enter: (node) => {
      {
        for (const t of tableSkip) if (node.from >= t.from && node.from < t.to) return false
        switch (node.name) {
          case 'HeaderMark':
            if (!isActive(node.from, node.to)) hideWithSpace(node.from, node.to)
            break
          case 'EmphasisMark':
          case 'StrikethroughMark':
            if (!isActive(node.from, node.to)) hide(node.from, node.to)
            break
          case 'FencedCode': {
            fenceActive = isActive(node.from, node.to)
            const first = doc.lineAt(node.from).number
            const last = doc.lineAt(node.to).number
            for (let n = first; n <= last; n++) {
              if (codeLines.has(n)) continue
              codeLines.add(n)
              decos.push(
                Decoration.line({ class: 'cm-codeblock-line' }).range(doc.line(n).from)
              )
            }
            break
          }
          case 'CodeMark': {
            const parent = node.node.parent?.name
            if (parent === 'FencedCode') {
              if (!fenceActive) hide(node.from, node.to)
            } else if (!isActive(node.from, node.to)) {
              hide(node.from, node.to)
            }
            break
          }
          case 'CodeInfo':
            if (!fenceActive) hide(node.from, node.to)
            break
          case 'Blockquote': {
            const first = doc.lineAt(node.from).number
            const last = doc.lineAt(node.to).number
            for (let n = first; n <= last; n++) {
              if (quoteLines.has(n)) continue
              quoteLines.add(n)
              decos.push(Decoration.line({ class: 'cm-quote-line' }).range(doc.line(n).from))
            }
            break
          }
          case 'QuoteMark':
            if (!isActive(node.from, node.to)) hideWithSpace(node.from, node.to)
            break
          case 'Link':
          case 'Image':
            linkActive = isActive(node.from, node.to)
            break
          case 'LinkMark':
          case 'URL':
            if (!linkActive) hide(node.from, node.to)
            break
          case 'ListMark': {
            // Только маркеры маркированных списков; нумерация остаётся как есть.
            const listType = node.node.parent?.parent?.name
            if (listType === 'BulletList') {
              bulletMarks.push({
                from: node.from,
                to: node.to,
                line: doc.lineAt(node.from).number
              })
            }
            break
          }
          case 'TaskMarker': {
            const line = doc.lineAt(node.from).number
            taskLines.add(line)
            if (!activeLines.has(line)) {
              const checked = doc.sliceString(node.from, node.to).toLowerCase().includes('x')
              decos.push(
                Decoration.replace({
                  widget: new CheckboxWidget(checked, node.from, node.to)
                }).range(node.from, node.to)
              )
            }
            break
          }
          case 'HorizontalRule':
            if (!isActive(node.from, node.to)) {
              decos.push(
                Decoration.replace({ widget: new HrWidget() }).range(node.from, node.to)
              )
            }
            break
        }
      }
    }
  })

  for (const m of bulletMarks) {
    if (activeLines.has(m.line)) continue
    if (taskLines.has(m.line)) {
      // Строка-задача: чекбокс уже вместо [x], бублик-маркер прячем вместе
      // с пробелом перед чекбоксом.
      hideWithSpace(m.from, m.to)
    } else {
      decos.push(
        Decoration.replace({ widget: new BulletWidget() }).range(m.from, m.to)
      )
    }
  }

  return Decoration.set(decos, true)
}

// StateField (не ViewPlugin): блочные декорации таблиц должны быть известны до
// раскладки. Пересчитываем на любое изменение текста или выделения.
const liveField = StateField.define<DecorationSet>({
  create(state) {
    return buildDecorations(state)
  },
  update(deco, tr) {
    // Аннотации тоже требуют пересборки: подсветку внутри таблиц рисует виджет.
    if (tr.docChanged || tr.selection || tr.effects.some((e) => e.is(setTableAnnotations))) {
      return buildDecorations(tr.state)
    }
    return deco.map(tr.changes)
  },
  provide: (f) => EditorView.decorations.from(f)
})

/**
 * Клик в пустоту под содержимым, когда документ КОНЧАЕТСЯ таблицей.
 *
 * Таблица — блочная replace-декорация на весь свой диапазон. Если она последний
 * блок заметки, то позиции «после таблицы» в документе просто нет: курсор
 * поставить некуда, `.cm-line` ни одной, и набранный текст молча пропадает
 * (а клик чуть выше попадает в кнопку «+» и добавляет строку таблицы — со
 * стороны выглядит как «оно само создало строку»). Поэтому такой клик СОЗДАЁТ
 * строку после таблицы и ставит в неё курсор.
 */
class ClickBelowTable implements PluginValue {
  constructor(private view: EditorView) {
    // Слушаем на scrollDOM, а не через domEventHandlers (те висят на
    // contentDOM): если контент короче окна редактора, пустая область под ним
    // принадлежит скроллеру, и клик туда до contentDOM просто не доходил.
    view.scrollDOM.addEventListener('mousedown', this.onDown)
  }

  private onDown = (event: MouseEvent) => {
    const view = this.view
    // Только клик в пустоту: попадания в строку, таблицу или иной виджет — мимо.
    if (event.target !== view.scrollDOM && event.target !== view.contentDOM) return
    if (view.state.readOnly) return
    const doc = view.state.doc
    // Кончается ли документ таблицей — по ДЕРЕВУ РАЗБОРА. Проверка «последняя
    // строка содержит `|`» была неверной: GFM делает строкой таблицы и строку
    // без труб, и тогда клик под такой таблицей вообще ничего не делал.
    if (!tableNodeAt(view.state, doc.line(doc.lines).from)) return
    event.preventDefault()
    const end = doc.length
    // ДВА перевода строки: в GFM строка вплотную после таблицы становится ЕЁ
    // строкой (та же причина, по которой insertTable добавляет пустую строку
    // перед таблицей). С одним `\n` набранный текст уезжал в новую ячейку.
    view.dispatch({
      changes: { from: end, insert: '\n\n' },
      selection: { anchor: end + 2 },
      scrollIntoView: true
    })
    view.focus()
  }

  destroy() {
    this.view.scrollDOM.removeEventListener('mousedown', this.onDown)
  }
}

const clickBelowTable = ViewPlugin.fromClass(ClickBelowTable)

export function liveMarkdown() {
  // tableAnnotations ПЕРЕД liveField: поля пересчитываются по порядку, и
  // buildDecorations должен видеть уже обновлённые диапазоны в той же транзакции.
  return [tableAnnotations, liveField, clickBelowTable, syntaxHighlighting(mdHighlight)]
}
