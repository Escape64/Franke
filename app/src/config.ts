// Адрес relay и база гостевых ссылок конфигурируются, чтобы Franke работал с
// self-host relay, а не только с localhost.
//
// Relay «слепой», его адрес не секретен (секретны только ключи во фрагменте #),
// поэтому его можно нести в query-параметре ссылки-приглашения — так гость
// подключается к тому же relay, что и владелец.
function env(key: string): string | undefined {
  return (import.meta.env as Record<string, string | undefined>)[key]
}

const DEFAULT_RELAY = 'ws://localhost:1234'
const DEFAULT_GUEST_BASE = 'http://localhost:5173'
const RELAY_STORAGE_KEY = 'franke-relay-url'

/**
 * Адрес relay. Приоритет: ?relay= (из ссылки, запоминается в localStorage) >
 * ранее сохранённый > build-env VITE_RELAY_URL > дефолт localhost.
 */
/** Адресом relay может быть только WebSocket-URL — и ничего больше. */
function isValidRelay(url: string): boolean {
  try {
    const p = new URL(url)
    return p.protocol === 'ws:' || p.protocol === 'wss:'
  } catch {
    return false
  }
}

function sameHost(a: string, b: string): boolean {
  try {
    return new URL(a).host === new URL(b).host
  } catch {
    return false
  }
}

export function relayUrl(): string {
  try {
    const fromQuery = new URLSearchParams(location.search).get('relay')
    if (fromQuery && isValidRelay(fromQuery)) {
      const saved = localStorage.getItem(RELAY_STORAGE_KEY)
      // Запоминаем только первый адрес или тот же самый. Чужая ссылка с другим
      // relay работает в своей вкладке (URL с ?relay= переживает перезагрузку),
      // но НЕ переключает клиента навсегда: иначе одна ссылка уводила бы на
      // чужой сервер все последующие документы, включая свои.
      if (!saved || sameHost(saved, fromQuery)) {
        localStorage.setItem(RELAY_STORAGE_KEY, fromQuery)
      } else {
        console.warn('franke: relay из ссылки применён только к этой вкладке')
      }
      return fromQuery
    }
    const saved = localStorage.getItem(RELAY_STORAGE_KEY)
    // Сохранённое значение тоже проверяем: оно могло попасть туда до проверок.
    if (saved && isValidRelay(saved)) return saved
    if (saved) localStorage.removeItem(RELAY_STORAGE_KEY)
  } catch {
    // location/localStorage недоступны (напр. SSR) — падаем на дефолты ниже.
  }
  return env('VITE_RELAY_URL') ?? DEFAULT_RELAY
}

/** База для генерации гостевых ссылок у владельца (публичный URL веб-клиента). */
export function guestUrlBase(): string {
  return env('VITE_GUEST_URL_BASE') ?? DEFAULT_GUEST_BASE
}
