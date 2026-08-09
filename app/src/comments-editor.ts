// Расширение CodeMirror для комментариев: подсветка диапазонов с тредами и
// связь редактора с моделью (comments.ts). Сами данные живут в Y.Doc; здесь
// только отображение и события UI.
import {
  EditorView,
  Decoration,
  type DecorationSet,
  ViewPlugin,
  type PluginValue,
  type ViewUpdate
} from '@codemirror/view'
import { StateField, StateEffect, RangeSetBuilder } from '@codemirror/state'
import type { ThreadView } from './comments'
import { tableSelectionRect, tableSelectionRange } from './live-markdown'
import { iconEl, type IconName } from './icons'

/** Эффект — заменить набор подсветок (пересчитывается снаружи из Y.Doc). */
export const setCommentRanges = StateEffect.define<ThreadView[]>()

/** Колбэки наружу: клик по подсветке и действия над выделением. */
export interface CommentCallbacks {
  onOpenThread: (threadId: string) => void
  onSelectionComment: (from: number, to: number) => void
  onSelectionSuggest: (from: number, to: number) => void
}

const highlightMark = Decoration.mark({ class: 'cm-comment-mark' })
const highlightResolved = Decoration.mark({ class: 'cm-comment-mark resolved' })

const commentField = StateField.define<DecorationSet>({
  create() {
    return Decoration.none
  },
  update(deco, tr) {
    deco = deco.map(tr.changes)
    for (const e of tr.effects) {
      if (e.is(setCommentRanges)) {
        const builder = new RangeSetBuilder<Decoration>()
        for (const t of [...e.value].sort((a, b) => a.from - b.from)) {
          if (t.from >= t.to) continue
          builder.add(t.from, t.to, t.resolved ? highlightResolved : highlightMark)
        }
        deco = builder.finish()
      }
    }
    return deco
  },
  provide: (f) => EditorView.decorations.from(f)
})

/** Пауза после жеста выделения, чтобы панель не мигала на shift+стрелках. */
const SHOW_DELAY = 140

/**
 * Плавающая панель «Комментировать» / «Предложить» над непустым выделением.
 *
 * Раньше это была widget-декорация в конце выделения, то есть кнопки жили В
 * ПОТОКЕ ТЕКСТА: абзац раздвигало, а при протяжке мышью они возникали прямо
 * под курсором и уводили текст из-под него — выделить слово было почти
 * невозможно. Поэтому панель вынесена из документа: обычный DOM на
 * document.body (position: fixed, как ctx-menu в editor-menu.ts), координаты
 * считаются из coordsAtPos, и показывается она ТОЛЬКО когда жест выделения
 * завершён (кнопка мыши отпущена).
 *
 * Верстку трогать нельзя ни в каком виде: любая декорация внутри строки
 * снова начнёт двигать текст, поэтому позиционирование только absolute/fixed.
 */
class SelectionActions implements PluginValue {
  private view: EditorView
  private cb: CommentCallbacks
  private box: HTMLDivElement
  private dragging = false
  private timer: number | undefined
  private raf: number | undefined

  constructor(view: EditorView, cb: CommentCallbacks) {
    this.view = view
    this.cb = cb
    this.box = document.createElement('div')
    this.box.className = 'cm-selection-actions'
    this.box.style.display = 'none'
    this.box.append(
      this.button('cm-comment-add-btn', 'comment', 'Комментировать', (f, t) =>
        this.cb.onSelectionComment(f, t)
      ),
      this.button('cm-suggest-add-btn', 'suggest', 'Предложить', (f, t) =>
        this.cb.onSelectionSuggest(f, t)
      )
    )
    document.body.appendChild(this.box)
    // Слушаем в ФАЗЕ ПЕРЕХВАТА: DOM таблицы гасит mousedown/mouseup (иначе CM
    // отбирает фокус у ячейки), и на всплытии мы бы их не увидели — протяжка
    // внутри ячейки снова показывала бы кнопки прямо во время выделения.
    view.dom.addEventListener('mousedown', this.onDown, true)
    window.addEventListener('mouseup', this.onUp, true)
    view.scrollDOM.addEventListener('scroll', this.onScroll)
    // Выделение внутри ячейки таблицы — чистый DOM: у CM внутри блочного
    // виджета своего выделения нет, поэтому update() про него не узнает.
    document.addEventListener('selectionchange', this.onSelChange)
  }

  private button(
    cls: string,
    icon: IconName,
    label: string,
    run: (from: number, to: number) => void
  ): HTMLButtonElement {
    const b = document.createElement('button')
    b.className = cls
    b.append(iconEl(icon, 16), document.createTextNode(label))
    // mousedown + preventDefault: редактор не теряет фокус, выделение цело.
    b.onmousedown = (e) => {
      e.preventDefault()
      // В таблице диапазон считается из DOM-выделения ячейки (и там же
      // фиксируются незакоммиченные правки), вне таблицы — из состояния CM.
      const r = tableSelectionRange(this.view) ?? this.docSelection()
      if (!r) return
      this.hide()
      run(r.from, r.to)
    }
    return b
  }

  private docSelection(): { from: number; to: number } | null {
    const sel = this.view.state.selection.main
    return sel.empty ? null : { from: sel.from, to: sel.to }
  }

  // Пока кнопка мыши зажата, идёт выделение — панель не показываем вообще.
  private onDown = () => {
    this.dragging = true
    this.hide()
  }

  private onUp = () => {
    if (!this.dragging) return
    this.dragging = false
    this.schedule()
  }

  private onScroll = () => this.reposition()

  private onSelChange = () => this.schedule()

  update(u: ViewUpdate) {
    if (u.docChanged || u.selectionSet || (u.focusChanged && !u.view.hasFocus)) {
      this.schedule()
      return
    }
    if (u.geometryChanged) this.reposition()
  }

  /**
   * Прямоугольник выделения, над которым встают кнопки. Два источника:
   * ячейка таблицы (DOM-выделение внутри блочного виджета) и обычное
   * выделение CodeMirror.
   */
  private anchor(): { left: number; right: number; top: number; bottom: number } | null {
    const t = tableSelectionRect(this.view)
    if (t) return { left: t.left, right: t.right, top: t.top, bottom: t.bottom }
    const sel = this.view.state.selection.main
    if (sel.empty) return null
    const head = this.view.coordsAtPos(sel.from)
    const tail = this.view.coordsAtPos(sel.to)
    if (!head || !tail) return null
    // Многострочное выделение — якорь по его началу, иначе центр «уплывает».
    const oneLine = Math.abs(head.top - tail.top) < 1
    return {
      left: head.left,
      right: oneLine ? tail.right : head.left,
      top: head.top,
      bottom: oneLine ? tail.bottom : head.bottom
    }
  }

  private schedule() {
    window.clearTimeout(this.timer)
    if (this.dragging) {
      this.hide()
      return
    }
    this.timer = window.setTimeout(() => {
      if (this.dragging || !this.anchor()) return this.hide()
      this.box.style.display = 'flex'
      this.position()
    }, SHOW_DELAY)
  }

  /** Чтение геометрии внутри update() запрещено — откладываем на кадр. */
  private reposition() {
    if (this.box.style.display === 'none') return
    if (this.raf !== undefined) cancelAnimationFrame(this.raf)
    this.raf = requestAnimationFrame(() => {
      this.raf = undefined
      if (this.box.style.display !== 'none') this.position()
    })
  }

  private position() {
    const a = this.anchor()
    if (!a) return this.hide()
    const area = this.view.scrollDOM.getBoundingClientRect()
    // Выделение уехало за пределы видимой области — панели там делать нечего.
    if (a.bottom < area.top || a.top > area.bottom) return this.hide()

    const w = this.box.offsetWidth
    const h = this.box.offsetHeight
    const maxLeft = Math.max(area.right - w - 8, area.left + 8)
    const left = Math.min(Math.max((a.left + a.right) / 2 - w / 2, area.left + 8), maxLeft)
    // Над выделением, чтобы не закрывать сам текст; не влезает — под ним.
    let top = a.top - h - 8
    if (top < area.top + 4) top = a.bottom + 8
    top = Math.min(top, area.bottom - h - 4)

    this.box.style.left = `${Math.round(left)}px`
    this.box.style.top = `${Math.round(top)}px`
  }

  private hide() {
    window.clearTimeout(this.timer)
    this.box.style.display = 'none'
  }

  destroy() {
    window.clearTimeout(this.timer)
    if (this.raf !== undefined) cancelAnimationFrame(this.raf)
    this.view.dom.removeEventListener('mousedown', this.onDown, true)
    window.removeEventListener('mouseup', this.onUp, true)
    this.view.scrollDOM.removeEventListener('scroll', this.onScroll)
    document.removeEventListener('selectionchange', this.onSelChange)
    this.box.remove()
  }
}

export function commentsExtension(cb: CommentCallbacks, canWrite = true) {
  const clickHandler = EditorView.domEventHandlers({
    mousedown(event, view) {
      const el = (event.target as HTMLElement).closest('.cm-comment-mark')
      if (!el) return false
      const pos = view.posAtDOM(el)
      // Находим тред, покрывающий позицию клика.
      const ranges = view.state.field(rangesSnapshot, false) ?? []
      const hit = ranges.find((r) => pos >= r.from && pos <= r.to)
      if (hit) {
        cb.onOpenThread(hit.id)
        return true
      }
      return false
    }
  })

  // Плавающая панель над выделением (вне потока текста, см. SelectionActions).
  const selectionButton = ViewPlugin.define((view) => new SelectionActions(view, cb))

  // Read-only: подсветка и открытие тредов работают, кнопок действий нет.
  return canWrite
    ? [commentField, rangesSnapshot, selectionButton, clickHandler]
    : [commentField, rangesSnapshot, clickHandler]
}

/** Держит последний снимок диапазонов, чтобы обработчик клика знал threadId. */
const rangesSnapshot = StateField.define<ThreadView[]>({
  create() {
    return []
  },
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setCommentRanges)) return e.value
    return value
  }
})
