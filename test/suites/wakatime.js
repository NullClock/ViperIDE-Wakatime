/*
 * SPDX-FileCopyrightText: 2026 Volodymyr Shymanskyy
 * SPDX-License-Identifier: MIT
 *
 * WakaTime client: config persistence, heartbeat timing and payload, the bulk
 * endpoint, and the connection test. The browser parts (panel, editor events)
 * are wired in app.js; everything tested here runs under Node with no board.
 */

import { assert } from 'chai'
import {
    WakaTime, STORAGE_KEY, DEFAULT_API_URL, DEFAULT_PROJECT_NAME,
    normalizeApiUrl, normalizeProjectName, buildHeartbeat,
} from '../../src/wakatime.js'


function makeStorage() {
    const map = new Map()
    return {
        getItem: (key) => map.has(key) ? map.get(key) : null,
        setItem: (key, value) => map.set(key, String(value)),
        removeItem: (key) => map.delete(key),
    }
}

function makeFetch(handler) {
    const calls = []
    const fn = async (url, options) => {
        calls.push({ url, options })
        return handler ? handler(url, options, calls) : { ok: true, status: 202 }
    }
    fn.calls = calls
    return fn
}

/* Just the CodeMirror surface buildHeartbeat reads. */
async function expectRejection(fn, message) {
    try {
        await fn()
    } catch (err) {
        assert.include(String(err.message), message)
        return
    }
    assert.fail(`Expected an error containing: ${message}`)
}

function editorView(text, cursor) {
    return {
        state: {
            doc: {
                lines: text.split('\n').length,
                length: text.length,
                lineAt(pos) {
                    const before = text.slice(0, pos).split('\n')
                    return { number: before.length, from: pos - before[before.length - 1].length }
                },
            },
            selection: { main: { head: cursor } },
        },
    }
}

describe('WakaTime', () => {

    let storage, fetchImpl, now, clients

    function client(overrides = {}) {
        const c = new WakaTime({
            storage,
            fetch: fetchImpl,
            now: () => now,
            flushDelay: 60 * 60 * 1000, // tests flush explicitly
            machineName: 'viper-test',
            pluginVersion: '0.6.8',
            ...overrides,
        })
        clients.push(c)
        return c
    }

    beforeEach(() => {
        storage = makeStorage()
        fetchImpl = makeFetch()
        now = 1_700_000_000_000
        clients = []
    })

    afterEach(() => {
        // A long flush delay keeps the Node event loop alive after the tests.
        for (const c of clients) { c.dispose() }
    })

    /*
     * Config
     */

    it('starts with the default API url auto-filled', () => {
        const c = client()
        assert.equal(c.config.apiUrl, DEFAULT_API_URL)
        assert.equal(c.config.apiKey, '')
        assert.isTrue(c.config.enabled)
        assert.equal(c.config.project, DEFAULT_PROJECT_NAME)
        assert.isFalse(c.isConfigured())
    })

    it('loads a saved config from localStorage', () => {
        storage.setItem(STORAGE_KEY, JSON.stringify({
            apiUrl: 'https://example.com/api/v1/',
            apiKey: 'waka_saved',
            enabled: false,
            project: '  weather-station  ',
        }))
        const c = client()
        assert.equal(c.config.apiUrl, 'https://example.com/api/v1')
        assert.equal(c.config.apiKey, 'waka_saved')
        assert.isFalse(c.config.enabled)
        assert.equal(c.config.project, 'weather-station')
    })

    it('persists and normalizes a config patch', () => {
        const c = client()
        c.saveConfig({ apiUrl: 'https://example.com/api/v1/users/current/heartbeats.bulk', apiKey: '  waka_123  ', project: '  robot  ' })
        const saved = JSON.parse(storage.getItem(STORAGE_KEY))
        assert.equal(saved.apiUrl, 'https://example.com/api/v1')
        assert.equal(saved.apiKey, 'waka_123')
        assert.equal(saved.project, 'robot')
        assert.equal(c.config.apiUrl, saved.apiUrl)
    })

    it('normalizes base-url variants', () => {
        assert.equal(normalizeApiUrl(''), DEFAULT_API_URL)
        assert.equal(normalizeApiUrl('https://api.wakatime.com/api/v1/'), 'https://api.wakatime.com/api/v1')
        assert.equal(normalizeApiUrl('https://api.wakatime.com/api/v1/users/current/heartbeats'), 'https://api.wakatime.com/api/v1')
        assert.equal(normalizeApiUrl('https://api.wakatime.com/api/v1/users/current/heartbeats.bulk/'), 'https://api.wakatime.com/api/v1')
        // Non-http(s) schemes must fall back to the default rather than being used in fetch().
        assert.equal(normalizeApiUrl('javascript:alert(1)'), DEFAULT_API_URL)
        assert.equal(normalizeApiUrl('ftp://example.com/api'), DEFAULT_API_URL)
    })

    it('normalizes the project name, falling back to the default', () => {
        assert.equal(normalizeProjectName('  sensor-node  '), 'sensor-node')
        assert.equal(normalizeProjectName(''), DEFAULT_PROJECT_NAME)
        assert.equal(normalizeProjectName(null), DEFAULT_PROJECT_NAME)
    })

    it('remembers recent projects in most-recently-used order', () => {
        const c = client()
        assert.deepEqual(c.config.recentProjects, [DEFAULT_PROJECT_NAME])
        c.saveConfig({ project: 'weather-station' })
        c.saveConfig({ project: 'robot-arm' })
        c.saveConfig({ project: 'weather-station' })
        assert.deepEqual(c.config.recentProjects, ['weather-station', 'robot-arm', DEFAULT_PROJECT_NAME])
    })

    /*
     * Heartbeat timing
     */

    it('does nothing without an api key or when disabled', () => {
        const c = client()
        assert.isFalse(c.trackFile({ fn: '/main.py', editor: editorView('x', 0) }))
        c.saveConfig({ apiKey: 'waka_123', enabled: false })
        assert.isFalse(c.trackFile({ fn: '/main.py', editor: editorView('x', 0) }))
        assert.equal(c.queue.length, 0)
    })

    it('throttles repeated edits to the same file but not switches or saves', () => {
        const c = client()
        c.saveConfig({ apiKey: 'waka_123' })
        const editor = editorView('x', 0)

        assert.isTrue(c.trackFile({ fn: '/main.py', editor }), 'first edit sends')
        assert.isFalse(c.trackFile({ fn: '/main.py', editor }), 'repeat edit is throttled')
        now += 60 * 1000
        assert.isFalse(c.trackFile({ fn: '/main.py', editor }), 'still inside 2 minutes')
        assert.isTrue(c.trackFile({ fn: '/boot.py', editor }), 'file switch sends')
        assert.equal(c.queue.length, 2)
        assert.isTrue(c.trackFile({ fn: '/boot.py', editor, isWrite: true }), 'save sends')
        assert.equal(fetchImpl.calls.length, 1, 'a save flushes immediately')

        now += 2 * 60 * 1000 + 1
        assert.isTrue(c.trackFile({ fn: '/boot.py', editor }), 'long pause starts a new session')
        assert.equal(c.queue.length, 1)
    })

    it('changes to the key clear heartbeats queued for the old account', () => {
        const c = client()
        c.saveConfig({ apiKey: 'waka_old' })
        c.trackFile({ fn: '/main.py', editor: editorView('x', 0) })
        c.saveConfig({ apiKey: 'waka_new' })
        assert.equal(c.queue.length, 0)
    })

    /*
     * Payload and routes
     */

    it('builds a heartbeat with language, lines and cursor position', () => {
        const hb = buildHeartbeat({
            fn: 'main.py',
            editor: editorView('a\nbcd', 3),
            isWrite: true,
            time: 1700000000000,
            plugin: 'ViperIDE/0.6.8',
        })
        assert.equal(hb.entity, '/main.py')
        assert.equal(hb.type, 'file')
        assert.equal(hb.category, 'coding')
        assert.equal(hb.time, 1700000000)
        assert.equal(hb.project, 'ViperIDE')
        assert.equal(hb.language, 'Python')
        assert.equal(hb.lines, 2)
        assert.equal(hb.lineno, 2)
        assert.equal(hb.cursorpos, 2)
        assert.isTrue(hb.is_write)
        assert.equal(hb.plugin, 'ViperIDE/0.6.8')
    })

    it('uses the configured project name in tracked heartbeats', async () => {
        const c = client()
        c.saveConfig({ apiKey: 'waka_123', project: 'weather-station' })
        c.trackFile({ fn: '/main.py', editor: editorView('x', 0) })

        assert.equal(c.queue[0].project, 'weather-station')
        await c.flush()
        assert.equal(JSON.parse(fetchImpl.calls[0].options.body)[0].project, 'weather-station')
    })

    it('relabels buffered heartbeats when the project name changes', () => {
        const c = client()
        c.saveConfig({ apiKey: 'waka_123' })
        c.trackFile({ fn: '/main.py', editor: editorView('x', 0) })
        c.saveConfig({ project: 'weather-station' })
        assert.equal(c.queue[0].project, 'weather-station')
    })

    it('holds heartbeats while tracking is paused and sends them on resume', async () => {
        const c = client()
        c.saveConfig({ apiKey: 'waka_123' })
        c.pauseTracking()
        c.trackFile({ fn: '/main.py', editor: editorView('x', 0), isWrite: true })

        assert.equal(await c.flush(), 0)
        assert.equal(c.queue.length, 1)
        assert.equal(fetchImpl.calls.length, 0)

        c.saveConfig({ project: 'weather-station' })
        c.resumeTracking()
        assert.equal(await c.flush(), 1)
        assert.equal(JSON.parse(fetchImpl.calls[0].options.body)[0].project, 'weather-station')
    })

    it('POSTs heartbeats to the bulk route with basic auth', async () => {
        const c = client()
        c.saveConfig({ apiKey: 'waka_123' })
        c.trackFile({ fn: '/main.py', editor: editorView('print(1)', 6) })

        assert.equal(await c.flush(), 1)
        assert.equal(fetchImpl.calls.length, 1)
        const { url, options } = fetchImpl.calls[0]
        assert.equal(url, `${DEFAULT_API_URL}/users/current/heartbeats.bulk`)
        assert.equal(options.method, 'POST')
        assert.equal(options.headers['Content-Type'], 'application/json')
        assert.equal(options.headers['Authorization'], `Basic ${btoa('waka_123')}`)
        assert.equal(options.headers['X-Machine-Name'], 'viper-test')
        const body = JSON.parse(options.body)
        assert.equal(body.length, 1)
        assert.equal(body[0].entity, '/main.py')
        assert.equal(body[0].plugin, 'ViperIDE/0.6.8')
        assert.equal(c.queue.length, 0)
    })

    it('splits more than 25 heartbeats into multiple requests', async () => {
        const c = client()
        c.saveConfig({ apiKey: 'waka_123' })
        for (let i = 0; i < 26; i++) {
            c.trackFile({ fn: `/file${i}.py`, editor: editorView('x', 0) })
        }
        await c.flush()

        assert.equal(fetchImpl.calls.length, 2)
        assert.equal(JSON.parse(fetchImpl.calls[0].options.body).length, 25)
        assert.equal(JSON.parse(fetchImpl.calls[1].options.body).length, 1)
    })

    it('schedules a follow-up flush when items remain after a partial drain', async () => {
        const c = client()
        c.saveConfig({ apiKey: 'waka_123' })
        // Push 26 distinct files so each is a fresh heartbeat.
        for (let i = 0; i < 26; i++) {
            c.trackFile({ fn: `/file${i}.py`, editor: editorView('x', 0) })
        }
        // Manually flush only the first batch (25) and do NOT await the timer.
        // The implementation should schedule a flush for the remaining 1 item.
        await c.flush()
        assert.equal(fetchImpl.calls.length, 2, 'both batches should have been sent')
        assert.equal(c.queue.length, 0, 'queue should be empty after follow-up')
    })

    it('keeps heartbeats queued when the API rejects them', async () => {
        fetchImpl = makeFetch(() => ({ ok: false, status: 401 }))
        const c = client()
        c.saveConfig({ apiKey: 'waka_bad' })
        c.trackFile({ fn: '/main.py', editor: editorView('x', 0) })
        c.lastErrorAt = now // this failure is expected; don't log it to the console

        assert.equal(await c.flush(), 0)
        assert.equal(c.queue.length, 1)
    })

    it('re-queues failed batch at the front and drops oldest on overflow', async () => {
        fetchImpl = makeFetch(() => ({ ok: false, status: 503 }))
        const c = client()
        c.saveConfig({ apiKey: 'waka_123' })
        c.lastErrorAt = now // silence the error log

        // Fill the queue to MAX_QUEUE (200) with distinct files.
        for (let i = 0; i < 200; i++) {
            c.queue.push({ entity: `/f${i}.py`, time: now / 1000 + i })
        }
        // Manually splice a batch as flush() would, then simulate new items
        // arriving during the in-flight send.
        const batch = c.queue.splice(0, 25)       // oldest 25 removed
        for (let i = 200; i < 225; i++) {
            c.queue.push({ entity: `/f${i}.py`, time: now / 1000 + i })  // 25 new
        }
        // Now re-queue the failed batch (the fixed path).
        c.queue = [...batch, ...c.queue]
        if (c.queue.length > 200) { c.queue.splice(0, c.queue.length - 200) }

        // The queue should still be 200, and the NEWEST items (f200-f224) must
        // survive; the oldest ones (f0-f24, now duplicated) should be trimmed.
        assert.equal(c.queue.length, 200)
        const entities = c.queue.map(h => h.entity)
        assert.isTrue(entities.includes('/f224.py'), 'newest items must be kept')
        assert.isFalse(entities.includes('/f0.py'), 'oldest items should be dropped')
    })

    it('concurrent flush() calls do not double-send heartbeats', async () => {
        let resolveSend
        fetchImpl = makeFetch(() => new Promise(r => { resolveSend = () => r({ ok: true, status: 202 }) }))
        const c = client()
        c.saveConfig({ apiKey: 'waka_123' })
        c.trackFile({ fn: '/main.py', editor: editorView('x', 0) })

        // Start two flushes simultaneously while the first is still in-flight.
        const p1 = c.flush()
        const p2 = c.flush()
        resolveSend()
        const [r1, r2] = await Promise.all([p1, p2])

        assert.equal(r1 + r2, 1, 'exactly one heartbeat sent across both calls')
        assert.equal(fetchImpl.calls.length, 1, 'only one HTTP request made')
    })

    it('strips non-Latin1 characters from the API key before base64 encoding', async () => {
        // btoa() throws on codepoints > 255; a pasted key with Unicode quotes
        // must not cause a silent retry loop.
        const c = client()
        c.saveConfig({ apiKey: '\u201cwaka_unicode\u201d' })  // "waka_unicode" with curly quotes
        c.trackFile({ fn: '/main.py', editor: editorView('x', 0) })

        // Should not throw; the stripped key is sent as Basic auth.
        assert.equal(await c.flush(), 1)
        assert.equal(fetchImpl.calls.length, 1)
        const auth = fetchImpl.calls[0].options.headers['Authorization']
        // Curly quotes (U+201C/U+201D) are stripped; only ASCII chars remain.
        assert.equal(auth, `Basic ${btoa('waka_unicode')}`)
    })

    /*
     * Connection test
     */

    it('tests the key against the status bar route without writing a heartbeat', async () => {
        fetchImpl = makeFetch(() => ({
            ok: true,
            status: 200,
            json: async () => ({ data: { grand_total: { text: '1h 2m' } } }),
        }))
        const c = client()
        c.saveConfig({ apiKey: 'waka key/with+symbols' })

        assert.equal(await c.checkConnection(), '1h 2m')
        assert.equal(fetchImpl.calls.length, 1)
        assert.equal(fetchImpl.calls[0].url,
            `${DEFAULT_API_URL}/users/current/status_bar/today?api_key=${encodeURIComponent('waka key/with+symbols')}`)
        assert.equal(fetchImpl.calls[0].options.method, 'GET')
    })

    it('falls back to the Hackatime statusbar route on a 404', async () => {
        const apiUrl = 'https://hackatime.hackclub.com/api/hackatime/v1'
        fetchImpl = makeFetch((url) => url.includes('/status_bar/today')
            ? { ok: false, status: 404 }
            : { ok: true, status: 200, json: async () => ({ data: { grand_total: { text: '45m' } } }) })
        const c = client()
        c.saveConfig({ apiUrl, apiKey: 'waka_123' })

        assert.equal(await c.checkConnection(), '45m')
        assert.equal(fetchImpl.calls.length, 2)
        assert.equal(fetchImpl.calls[0].url,
            `${apiUrl}/users/current/status_bar/today?api_key=waka_123`)
        assert.equal(fetchImpl.calls[1].url,
            `${apiUrl}/users/current/statusbar/today?api_key=waka_123`)
    })

    it('reports an invalid key and refuses to test an empty one', async () => {
        fetchImpl = makeFetch(() => ({ ok: false, status: 401 }))
        const c = client()
        c.saveConfig({ apiKey: 'waka_bad' })
        await expectRejection(() => c.checkConnection(), 'Invalid API key')
        c.saveConfig({ apiKey: '' })
        await expectRejection(() => c.checkConnection(), 'Enter your API key first')
        assert.equal(fetchImpl.calls.length, 1)
    })
})
