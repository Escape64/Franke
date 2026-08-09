// Franke relay — этап 1: собственная реализация вместо @y/websocket-server,
// на тех же yjs 13 + y-protocols, что и клиенты (готовый пакет собран под
// протокол yjs 14 и молча не декодирует sync-сообщения наших клиентов).
//
// Комната = путь URL. Документы живут в памяти, пока есть подключения;
// персистентность и шифрование — этап 2.
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { WebSocketServer } from 'ws'
import * as Y from 'yjs'
import * as syncProtocol from 'y-protocols/sync'
import * as awarenessProtocol from 'y-protocols/awareness'
import * as encoding from 'lib0/encoding'
import * as decoding from 'lib0/decoding'

const MSG_SYNC = 0
const MSG_AWARENESS = 1

const port = Number(process.env.PORT ?? 1234)

/** @type {Map<string, Room>} */
const rooms = new Map()

class Room {
  constructor(name) {
    this.name = name
    this.ydoc = new Y.Doc()
    this.awareness = new awarenessProtocol.Awareness(this.ydoc)
    this.awareness.setLocalState(null)
    /** @type {Map<import('ws').WebSocket, Set<number>>} соединение → его awareness clientID */
    this.conns = new Map()

    this.ydoc.on('update', (update, origin) => {
      const enc = encoding.createEncoder()
      encoding.writeVarUint(enc, MSG_SYNC)
      syncProtocol.writeUpdate(enc, update)
      this.broadcast(encoding.toUint8Array(enc), origin)
    })

    this.awareness.on('update', ({ added, updated, removed }, origin) => {
      const changed = added.concat(updated, removed)
      if (origin instanceof Object && this.conns.has(origin)) {
        const ids = this.conns.get(origin)
        added.forEach((id) => ids.add(id))
        removed.forEach((id) => ids.delete(id))
      }
      const enc = encoding.createEncoder()
      encoding.writeVarUint(enc, MSG_AWARENESS)
      encoding.writeVarUint8Array(
        enc,
        awarenessProtocol.encodeAwarenessUpdate(this.awareness, changed)
      )
      this.broadcast(encoding.toUint8Array(enc), null)
    })
  }

  broadcast(msg, exclude) {
    for (const conn of this.conns.keys()) {
      if (conn !== exclude && conn.readyState === conn.OPEN) conn.send(msg)
    }
  }

  addConn(conn) {
    this.conns.set(conn, new Set())
    // Рукопожатие: наш SyncStep1 + текущие awareness-состояния
    const enc = encoding.createEncoder()
    encoding.writeVarUint(enc, MSG_SYNC)
    syncProtocol.writeSyncStep1(enc, this.ydoc)
    conn.send(encoding.toUint8Array(enc))

    const states = this.awareness.getStates()
    if (states.size > 0) {
      const encA = encoding.createEncoder()
      encoding.writeVarUint(encA, MSG_AWARENESS)
      encoding.writeVarUint8Array(
        encA,
        awarenessProtocol.encodeAwarenessUpdate(this.awareness, [...states.keys()])
      )
      conn.send(encoding.toUint8Array(encA))
    }
  }

  onMessage(conn, data) {
    const decoder = decoding.createDecoder(new Uint8Array(data))
    const msgType = decoding.readVarUint(decoder)
    switch (msgType) {
      case MSG_SYNC: {
        const enc = encoding.createEncoder()
        encoding.writeVarUint(enc, MSG_SYNC)
        syncProtocol.readSyncMessage(decoder, enc, this.ydoc, conn)
        // Ответ (SyncStep2 и/или встречный SyncStep1) — только если он не пуст
        if (encoding.length(enc) > 1 && conn.readyState === conn.OPEN) {
          conn.send(encoding.toUint8Array(enc))
        }
        break
      }
      case MSG_AWARENESS:
        awarenessProtocol.applyAwarenessUpdate(
          this.awareness,
          decoding.readVarUint8Array(decoder),
          conn
        )
        break
      default:
      // неизвестный тип сообщения — игнорируем
    }
  }

  removeConn(conn) {
    const ids = this.conns.get(conn)
    this.conns.delete(conn)
    if (ids) awarenessProtocol.removeAwarenessStates(this.awareness, [...ids], null)
    if (this.conns.size === 0) {
      this.awareness.destroy()
      this.ydoc.destroy()
      rooms.delete(this.name)
    }
  }
}

// --- Слепые комнаты (этап 2): путь /e/<docId> ---
// Сервер не понимает содержимое: хранит журнал зашифрованных update-кадров
// (store-and-forward для офлайн-участников) и транслирует их подключённым.
// Awareness-кадры не хранятся. Журнал должен пережить и офлайн владельца, и
// рестарт relay: пишем его на диск (JSONL-файл на docId в DATA_DIR).
// DATA_DIR="" отключает диск (журнал только в памяти, как раньше).
const dataDir = process.env.DATA_DIR ?? './data'
if (dataDir) fs.mkdirSync(dataDir, { recursive: true })

// Лимиты против злоупотреблений публичным relay. Компакция журнала осознанно
// отложена: relay слеп и не отличает кадр полного состояния от дельты.
//
// Лимит кадра сравнивается с длиной base64-строки, а не с числом байт: в
// байтах это примерно на четверть меньше (base64 длиннее исходника на треть).
const MAX_FRAME_BYTES = Number(process.env.MAX_FRAME_BYTES ?? 2 * 1024 * 1024) // один кадр
const MAX_LOG_BYTES = Number(process.env.MAX_LOG_BYTES ?? 50 * 1024 * 1024) // журнал комнаты

// Квоты на весь сервер: комнату может создать кто угодно, зная только адрес
// (он публичный), поэтому без потолка посторонний забивает диск VPS.
const MAX_ROOMS = Number(process.env.MAX_ROOMS ?? 2000)
const MAX_TOTAL_BYTES = Number(process.env.MAX_TOTAL_BYTES ?? 2 * 1024 * 1024 * 1024)
// Частота кадров на соединение: простое ведро, чтобы один клиент не занял
// событийный цикл синхронными дозаписями в журнал.
const FRAME_WINDOW_MS = 10_000
const MAX_FRAMES_PER_WINDOW = 300

/** Учёт занятого места и числа комнат — считаем один раз при старте. */
const usage = { rooms: 0, bytes: 0 }
if (dataDir) {
  try {
    for (const f of fs.readdirSync(dataDir)) {
      if (!f.endsWith('.jsonl')) continue
      usage.rooms++
      usage.bytes += fs.statSync(path.join(dataDir, f)).size
    }
  } catch (e) {
    console.error('не удалось посчитать занятое место:', e)
  }
  console.log(`журналы: комнат ${usage.rooms}, занято ${(usage.bytes / 1048576).toFixed(1)} МБ`)
}

/** Сообщить отправителю, что кадр не принят, — молчать здесь нельзя. */
function reject(conn, reason) {
  if (conn.readyState === conn.OPEN) {
    conn.send(JSON.stringify({ type: 'rejected', reason }))
  }
}

// docId приходит из URL — в имя файла только после строгой проверки формата.
const validDocId = (id) => /^[A-Za-z0-9_-]{1,128}$/.test(id)
const roomFile = (docId) => path.join(dataDir, `${docId}.jsonl`)

/** @type {Map<string, {log: string[], bytes: number, conns: Set<import('ws').WebSocket>}>} */
const blobRooms = new Map()

/** Возвращает комнату; null — если новую создавать нельзя (квота сервера). */
function getBlobRoom(docId) {
  let room = blobRooms.get(docId)
  if (room) return room

  const onDisk = dataDir ? fs.existsSync(roomFile(docId)) : false
  // Новая комната появляется только в пределах квоты. Уже существующие
  // (в памяти или на диске) поднимаем всегда — иначе исчерпание лимита
  // отрезало бы людей от их же заметок.
  if (!onDisk && usage.rooms >= MAX_ROOMS) {
    console.warn(`шифрокомната ${docId}: достигнут потолок числа комнат, отказ`)
    return null
  }
  if (!onDisk && usage.bytes >= MAX_TOTAL_BYTES) {
    console.warn(`шифрокомната ${docId}: занято место на диске, отказ`)
    return null
  }

  // persisted — комната реально занимает место на диске. Считаем ИМЕННО такие:
  // если увеличивать счётчик на подключении, то достаточно молча подключиться
  // к MAX_ROOMS случайных docId (пустая комната выгружается, но счётчик не
  // возвращается) — и создание новых комнат заблокировано до перезапуска.
  room = { log: [], bytes: 0, conns: new Set(), persisted: onDisk }
  if (dataDir) {
    try {
      const raw = fs.readFileSync(roomFile(docId), 'utf8')
      for (const line of raw.split('\n')) {
        if (!line) continue
        room.log.push(line)
        room.bytes += Buffer.byteLength(line) + 1
      }
    } catch (e) {
      if (e.code !== 'ENOENT') console.error(`шифрокомната ${docId}: не прочитан журнал:`, e)
    }
  }
  blobRooms.set(docId, room)
  return room
}

function handleBlobConn(conn, docId) {
  if (!validDocId(docId)) {
    conn.close()
    return
  }
  const room = getBlobRoom(docId)
  if (!room) {
    reject(conn, 'quota')
    conn.close()
    return
  }
  room.conns.add(conn)

  for (const frame of room.log) conn.send(frame)
  conn.send('{"type":"synced"}')

  // Ведро частоты на соединение.
  let windowStart = Date.now()
  let framesInWindow = 0

  conn.on('message', (data) => {
    let msg
    try {
      msg = JSON.parse(String(data))
    } catch {
      return
    }
    if (typeof msg.blob !== 'string') return

    const now = Date.now()
    if (now - windowStart > FRAME_WINDOW_MS) {
      windowStart = now
      framesInWindow = 0
    }
    if (++framesInWindow > MAX_FRAMES_PER_WINDOW) {
      if (msg.type === 'update') reject(conn, 'rate')
      return
    }

    if (msg.type === 'update') {
      if (msg.blob.length > MAX_FRAME_BYTES) {
        console.warn(`шифрокомната ${docId}: кадр больше лимита, отброшен`)
        reject(conn, 'frame-too-big')
        return
      }
      const frame = JSON.stringify({ type: 'update', seq: room.log.length + 1, blob: msg.blob })
      const size = Buffer.byteLength(frame) + 1
      if (room.bytes + size > MAX_LOG_BYTES) {
        console.warn(`шифрокомната ${docId}: журнал переполнен, кадр отброшен`)
        // Молчать нельзя: клиент считал бы правку отправленной.
        reject(conn, 'log-full')
        return
      }
      if (usage.bytes + size > MAX_TOTAL_BYTES) {
        console.warn(`шифрокомната ${docId}: на диске нет места, кадр отброшен`)
        reject(conn, 'quota')
        return
      }
      if (!room.persisted) {
        // Комната становится «настоящей» только с первым принятым кадром.
        if (usage.rooms >= MAX_ROOMS) {
          console.warn(`шифрокомната ${docId}: достигнут потолок числа комнат, отказ`)
          reject(conn, 'quota')
          return
        }
        room.persisted = true
        usage.rooms++
      }
      room.log.push(frame)
      room.bytes += size
      usage.bytes += size
      if (dataDir) {
        // Синхронный append сохраняет порядок кадров; трафик небольшой.
        try {
          fs.appendFileSync(roomFile(docId), frame + '\n')
        } catch (e) {
          console.error(`шифрокомната ${docId}: не записан журнал:`, e)
        }
      }
      for (const c of room.conns) {
        if (c !== conn && c.readyState === c.OPEN) c.send(frame)
      }
    } else if (msg.type === 'awareness') {
      const frame = JSON.stringify({ type: 'awareness', blob: msg.blob })
      for (const c of room.conns) {
        if (c !== conn && c.readyState === c.OPEN) c.send(frame)
      }
    }
  })
  const drop = () => {
    room.conns.delete(conn)
    // С диском пустую комнату можно выгрузить из памяти — вернётся с файла.
    // Без диска держим в памяти: журнал должен пережить офлайн владельца.
    if (dataDir && room.conns.size === 0) blobRooms.delete(docId)
  }
  conn.on('close', drop)
  conn.on('error', drop)
}

const server = http.createServer((req, res) => {
  // Отдельная ручка для Docker healthcheck: без счётчиков, стабильный ответ.
  if ((req.url ?? '/').startsWith('/health')) {
    res.writeHead(200, { 'Content-Type': 'text/plain' })
    res.end('ok\n')
    return
  }
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
  res.end(`franke relay ok · комнат: ${rooms.size} · шифрокомнат: ${blobRooms.size}\n`)
})

const wss = new WebSocketServer({ server })

wss.on('connection', (conn, req) => {
  const name = (req.url ?? '/').slice(1).split('?')[0]

  if (name.startsWith('e/')) {
    handleBlobConn(conn, name.slice(2))
    return
  }

  let room = rooms.get(name)
  if (!room) {
    room = new Room(name)
    rooms.set(name, room)
  }
  room.addConn(conn)

  conn.on('message', (data) => {
    try {
      room.onMessage(conn, data)
    } catch (e) {
      console.error(`ошибка обработки сообщения в комнате ${name}:`, e)
    }
  })
  conn.on('close', () => room.removeConn(conn))
  conn.on('error', () => room.removeConn(conn))
})

server.listen(port, () => {
  console.log(`franke relay: ws://localhost:${port}`)
})
