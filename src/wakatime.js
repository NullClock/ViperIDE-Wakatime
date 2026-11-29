/*
 * SPDX-FileCopyrightText: 2026 Volodymyr Shymanskyy
 * SPDX-License-Identifier: MIT
 *
 * WakaTime plugin support. A browser can't set its User-Agent, so the editor and
 * plugin version travel in each heartbeat's `plugin` field instead; the API key
 * is sent as HTTP Basic auth, as documented for editor plugins.
 *
 * This module has no DOM imports: the client can be exercised under Node (see
 * test/suites/wakatime.js). initWakaTime() is the only part that touches the page.
 */

import { report } from './utils.js'

export const STORAGE_KEY = 'wakatime'
export const DEFAULT_API_URL = 'https://api.wakatime.com/api/v1'

/* The API joins heartbeats closer than the user's keystroke timeout (2 min by
   default) into one coding session. Sending more often than that is wasted
   traffic; waiting longer loses time. */
const HEARTBEAT_TIMEOUT_MS = 2 * 60 * 1000
const MAX_BATCH = 25
const MAX_QUEUE = 200
const FLUSH_DELAY_MS = 1000
const STATUS_REFRESH_MS = 60 * 1000
export const DEFAULT_PROJECT_NAME = 'ViperIDE'

const LANGUAGES = {
    py: 'Python', pyi: 'Python', json: 'JSON', jsonc: 'JSON', md: 'Markdown',
    js: 'JavaScript', jsx: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript',
    ts: 'TypeScript', tsx: 'TypeScript', html: 'HTML', htm: 'HTML', css: 'CSS',
    scss: 'SCSS', less: 'Less', xml: 'XML', yaml: 'YAML', yml: 'YAML',
    toml: 'TOML', ini: 'INI', cfg: 'INI', conf: 'INI', sh: 'Shell', bash: 'Shell',
    c: 'C', h: 'C', cpp: 'C++', cxx: 'C++', cc: 'C++', hpp: 'C++',
    cs: 'C#', go: 'Go', rs: 'Rust', java: 'Java', kt: 'Kotlin', swift: 'Swift',
    rb: 'Ruby', php: 'PHP', lua: 'Lua', sql: 'SQL', csv: 'CSV', txt: 'Text',
    log: 'Text', dis: 'Assembly', s: 'Assembly', asm: 'Assembly',
    dockerfile: 'Dockerfile', makefile: 'Makefile', gitignore: 'Git Ignore',
}


/** Accept a full heartbeat endpoint as well as the base url, like wakatime-cli does. */
export function normalizeApiUrl(value) {
    let url = String(value || '').trim()
    if (!url) { return DEFAULT_API_URL }

    const suffixes = [
        '/users/current/heartbeats.bulk', '/users/current/heartbeats',
        '/heartbeats.bulk', '/heartbeats', '/.bulk', '/',
    ]
    let changed = true
    while (changed) {
        changed = false
        for (const suffix of suffixes) {
            if (url.endsWith(suffix)) {
                url = url.slice(0, -suffix.length)
                changed = true
            }
        }
    }
    url = url.replace(/\/+$/, '')
    if (!url) { return DEFAULT_API_URL }
    // Reject non-http(s) schemes (e.g. javascript:) rather than letting fetch()
    // give a confusing network error.
    if (!/^https?:\/\//i.test(url)) { return DEFAULT_API_URL }
    return url
}


/** Keep the project name stable; an empty answer falls back to the default. */
export function normalizeProjectName(value) {
    const name = String(value ?? '').trim()
    return name || DEFAULT_PROJECT_NAME
}


export function languageForFile(fn) {
    const name = String(fn || '').split('/').pop().toLowerCase()
    const ext = name.includes('.') ? name.split('.').pop() : name
    return LANGUAGES[ext] || null
}


function platformName() {
    if (typeof navigator === 'undefined') { return 'unknown-unknown' }
    const data = navigator.userAgentData
    const platform = data?.platform || navigator.platform || navigator.userAgent || 'unknown'
    const os = /mac/i.test(platform) ? 'Mac' :
               /win/i.test(platform) ? 'Windows' :
               /linux/i.test(platform) ? 'Linux' :
               /android/i.test(platform) ? 'Android' : platform
    const arch = data?.architecture || (navigator.userAgent?.includes('64') ? 'x86_64' : 'unknown')
    return `${String(os).replace(/[^\w.-]/g, '_')}-${String(arch).replace(/[^\w.-]/g, '_')}`
}


function basicAuth(apiKey) {
    // WakaTime documents plain base64 of the api key (no password colon).
    // btoa() throws on codepoints > 255; strip any stray non-Latin1 chars so a
    // bad paste produces a clear API error rather than a silent retry loop.
    const safe = String(apiKey).replace(/[\u0100-\uffff]/g, '')
    return `Basic ${btoa(safe)}`
}


/**
 * Turn the currently focused editor into an API heartbeat. `time` is in
 * milliseconds, matching Date.now(), and is converted to epoch seconds.
 */
export function buildHeartbeat({ fn, editor, isWrite = false, time = Date.now(),
                                 plugin = 'ViperIDE', project = DEFAULT_PROJECT_NAME }) {
    if (!fn) { return null }
    const entity = String(fn).startsWith('/') ? String(fn) : '/' + fn
    const heartbeat = {
        entity,
        type: 'file',
        category: 'coding',
        time: time / 1000,
        project,
        is_write: Boolean(isWrite),
        plugin,
    }

    const language = languageForFile(entity)
    if (language) { heartbeat.language = language }

    const state = editor?.state
    if (Number.isInteger(state?.doc?.lines)) { heartbeat.lines = state.doc.lines }

    const head = state?.selection?.main?.head
    if (Number.isInteger(head) && typeof state?.doc?.lineAt === 'function') {
        const pos = Math.max(0, Math.min(head, state.doc.length))
        const line = state.doc.lineAt(pos)
        heartbeat.lineno = line.number
        heartbeat.cursorpos = pos - line.from + 1
    }
    return heartbeat
}


export class WakaTime {
    constructor(options = {}) {
        this.storage = options.storage ?? globalThis.localStorage
        this.fetchImpl = options.fetch ?? ((...args) => globalThis.fetch(...args))
        this.now = options.now ?? Date.now
        this.flushDelay = options.flushDelay ?? FLUSH_DELAY_MS
        this.pluginVersion = options.pluginVersion ?? 'dev'
        this.plugin = `ViperIDE/${this.pluginVersion}`
        this.userAgent = `wakatime/1.0.0 (${platformName()}) ${this.plugin}`
        this.machineName = options.machineName ?? 'viperide-web'

        this.queue = []
        this.lastFile = null
        this.lastSentAt = 0
        this.flushTimer = null
        this.sending = null
        this.paused = false
        this.statusRefreshTimer = null
        this.lastErrorAt = 0
        this.config = this.loadConfig()
    }

    loadConfig() {
        let saved
        try {
            saved = JSON.parse(this.storage?.getItem(STORAGE_KEY) || 'null')
        } catch (_err) {
            // A corrupt or inaccessible localStorage entry is treated as unset.
        }
        return {
            apiUrl: normalizeApiUrl(saved?.apiUrl || DEFAULT_API_URL),
            apiKey: String(saved?.apiKey || '').trim(),
            enabled: saved?.enabled !== false,
            project: normalizeProjectName(saved?.project ?? DEFAULT_PROJECT_NAME),
        }
    }

    /** Persist a config patch to localStorage and return the normalized result. */
    saveConfig(patch = {}) {
        const previous = this.config
        const config = {
            apiUrl: normalizeApiUrl(patch.apiUrl ?? previous.apiUrl),
            apiKey: String(patch.apiKey ?? previous.apiKey).trim(),
            enabled: patch.enabled ?? previous.enabled,
            project: normalizeProjectName(patch.project ?? previous.project),
        }
        try {
            this.storage?.setItem(STORAGE_KEY, JSON.stringify(config))
        } catch (err) {
            report('WakaTime: unable to save settings', err)
        }
        this.config = config

        // Heartbeats queued for another endpoint/key must not be sent here.
        if (previous.apiUrl !== config.apiUrl || previous.apiKey !== config.apiKey) {
            this.queue = []
            this.lastFile = null
            this.lastSentAt = 0
        } else if (previous.project !== config.project) {
            // A project chosen on device connect must also label activity that
            // was buffered while the connection check/prompt was in flight.
            for (const heartbeat of this.queue) { heartbeat.project = config.project }
        }
        return config
    }

    isConfigured() {
        return this.config.enabled && this.config.apiKey !== ''
    }

    /** Hold buffered activity until the device-open project prompt is resolved. */
    pauseTracking() {
        this.paused = true
        if (this.flushTimer) {
            clearTimeout(this.flushTimer)
            this.flushTimer = null
        }
    }

    resumeTracking() {
        this.paused = false
        if (this.queue.length) { this.scheduleFlush() }
    }

    /**
     * The single entry point for all editor signals. File switches and saves
     * bypass the throttle; typing/cursor moves reuse the last heartbeat for up
     * to two minutes, matching WakaTime's plugin guidelines.
     */
    trackFile({ fn, editor, isWrite = false }) {
        if (!this.isConfigured() || !fn) { return false }
        const now = this.now()
        if (fn === this.lastFile && !isWrite && now - this.lastSentAt < HEARTBEAT_TIMEOUT_MS) {
            return false
        }

        const heartbeat = buildHeartbeat({
            fn, editor, isWrite, time: now, plugin: this.plugin, project: this.config.project,
        })
        if (!heartbeat) { return false }

        this.queue.push(heartbeat)
        if (this.queue.length > MAX_QUEUE) {
            this.queue.splice(0, this.queue.length - MAX_QUEUE)
        }
        this.lastFile = fn
        this.lastSentAt = now

        if (this.paused) { return true }
        if (isWrite || this.queue.length >= MAX_BATCH) {
            this.flush()
        } else {
            this.scheduleFlush()
        }
        return true
    }

    scheduleFlush() {
        if (this.flushTimer) { return }
        this.flushTimer = setTimeout(() => {
            this.flushTimer = null
            this.flush()
        }, this.flushDelay)
    }

    /** POST queued heartbeats to /users/current/heartbeats.bulk, 25 at a time. */
    async flush({ keepalive = false } = {}) {
        if (this.sending) {
            await this.sending.catch(() => {})
            if (this.queue.length) { return this.flush({ keepalive }) }
            return 0
        }
        if (this.flushTimer) {
            clearTimeout(this.flushTimer)
            this.flushTimer = null
        }
        if (this.paused || !this.isConfigured() || this.queue.length === 0) { return 0 }

        const batch = this.queue.splice(0, MAX_BATCH)
        this.sending = this._sendBatch(batch, keepalive)
        try {
            await this.sending
            // If more items arrived while this batch was in flight, schedule
            // another send rather than leaving them stranded until the next
            // trackFile() call or pagehide.
            if (this.queue.length > 0) { this.scheduleFlush() }
            return batch.length
        } catch (err) {
            this.queue = [...batch, ...this.queue]
            if (this.queue.length > MAX_QUEUE) {
                // Drop the oldest entries to stay within the cap, consistent
                // with the overflow policy in trackFile().
                this.queue.splice(0, this.queue.length - MAX_QUEUE)
            }
            this._reportFailure(err)
            return 0
        } finally {
            this.sending = null
        }
    }

    async _sendBatch(batch, keepalive) {
        const response = await this.fetchImpl(
            `${this.config.apiUrl}/users/current/heartbeats.bulk`,
            {
                method: 'POST',
                keepalive,
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': basicAuth(this.config.apiKey),
                    'User-Agent': this.userAgent,
                    'X-Machine-Name': this.machineName,
                },
                body: JSON.stringify(batch),
            },
        )
        if (!response.ok) {
            throw new Error(`WakaTime API returned HTTP ${response.status}`)
        }
    }

    /**
     * Verify the base url and key with a read-only status endpoint. WakaTime
     * uses `status_bar/today`; Hackatime and similar compatible servers use
     * `statusbar/today`, so fall back to that shape on a 404. No test heartbeat
     * is written to the user's stats either way.
     */
    async checkConnection(config = this.config) {
        const apiUrl = normalizeApiUrl(config.apiUrl)
        const apiKey = String(config.apiKey || '').trim()
        if (!apiKey) { throw new Error('Enter your API key first') }

        const query = encodeURIComponent(apiKey)
        const requestStatus = (path) => this.fetchImpl(
            `${apiUrl}/users/current/${path}/today?api_key=${query}`,
            {
                method: 'GET',
                cache: 'no-store',
                headers: { 'User-Agent': this.userAgent },
            },
        )
        let response = await requestStatus('status_bar')
        if (response.status === 404) { response = await requestStatus('statusbar') }
        if (response.status === 401 || response.status === 403) {
            throw new Error('Invalid API key')
        }
        if (!response.ok) {
            throw new Error(`Request failed (HTTP ${response.status})`)
        }
        let data = null
        try { data = await response.json() } catch (_err) { /* connected, no stats yet */ }
        return data?.data?.grand_total?.text || 'Connected'
    }

    _reportFailure(err) {
        const now = this.now()
        if (now - this.lastErrorAt < 60 * 1000) { return }
        this.lastErrorAt = now
        report('WakaTime: heartbeat was not sent', err)
    }

    dispose() {
        if (this.flushTimer) { clearTimeout(this.flushTimer) }
        this.flushTimer = null
        if (this.statusRefreshTimer) { clearInterval(this.statusRefreshTimer) }
        this.statusRefreshTimer = null
    }
}


/** Wire the side-menu panel and the editor's activity signals. */
export function initWakaTime(options = {}) {
    const client = new WakaTime(options)
    const translate = options.t ?? ((key) => key)
    const text = (key, fallback) => {
        const value = translate(key)
        return value && value !== key ? String(value) : fallback
    }
    const get = (id) => document.getElementById(id)

    const enabled = get('wakatime-enabled')
    const apiUrl = get('wakatime-api-url')
    const apiKey = get('wakatime-api-key')
    const testButton = get('wakatime-test')
    const status = get('wakatime-status')
    const todayBadge = get('wakatime-today')
    if (!enabled || !apiUrl || !apiKey || !testButton) { return client }

    // Normalize and store the config immediately, so even an untouched install
    // has a complete entry in localStorage that other tabs can read.
    client.saveConfig()

    enabled.checked = client.config.enabled
    apiUrl.value = client.config.apiUrl
    apiKey.value = client.config.apiKey

    function setStatus(message, state = '') {
        if (!status) { return }
        status.textContent = message
        status.dataset.state = state
    }

    const todayTitle = text('wakatime.today-title', "Today's coding time")
    let lastStatusAt = 0
    let statusInFlight = null

    function clearToday() {
        if (!todayBadge) { return }
        todayBadge.textContent = ''
        todayBadge.removeAttribute('title')
        lastStatusAt = 0
    }

    function showToday(value) {
        if (!todayBadge) { return }
        const display = !value || value === 'Connected' ? '0m' : String(value)
        todayBadge.textContent = display
        todayBadge.title = `${todayTitle}: ${display}`
        lastStatusAt = Date.now()
    }

    /** Refresh the corner badge from the same read-only endpoint as Test. */
    async function refreshToday({ force = false } = {}) {
        if (!todayBadge || document.hidden || !client.isConfigured()) { return }
        if (!force && Date.now() - lastStatusAt < STATUS_REFRESH_MS) { return }
        if (statusInFlight) { return statusInFlight }
        statusInFlight = (async () => {
            try {
                showToday(await client.checkConnection())
            } catch (_err) {
                clearToday()
            }
        })()
        try { await statusInFlight } finally { statusInFlight = null }
    }

    if (todayBadge) {
        client.statusRefreshTimer = setInterval(() => refreshToday({ force: true }), STATUS_REFRESH_MS)
        refreshToday({ force: true })
    }

    function readForm() {
        return {
            enabled: enabled.checked,
            apiUrl: normalizeApiUrl(apiUrl.value),
            apiKey: apiKey.value.trim(),
        }
    }

    function persistForm() {
        const config = client.saveConfig(readForm())
        apiUrl.value = config.apiUrl
        return config
    }

    for (const input of [enabled, apiUrl, apiKey]) {
        input.addEventListener('change', () => {
            persistForm()
            setStatus('')
            if (client.isConfigured()) { refreshToday({ force: true }) } else { clearToday() }
        })
    }

    testButton.addEventListener('click', async () => {
        if (testButton.disabled) { return }
        const config = persistForm()
        testButton.disabled = true
        setStatus('Testing…', 'pending')
        try {
            const today = await client.checkConnection(config)
            showToday(today)
            setStatus(today && today !== 'Connected' ? `Connected · today: ${today}` : 'Connected', 'ok')
        } catch (err) {
            clearToday()
            setStatus(err?.message || 'Connection failed', 'error')
        } finally {
            testButton.disabled = false
        }
    })

    // A new device session is the moment to choose the WakaTime project. Check
    // the credentials first, and hold heartbeats buffered during device init so
    // they are labelled with the name the user actually chose.
    let projectPromptInFlight = false
    document.addEventListener('deviceConnected', async () => {
        if (projectPromptInFlight || !client.isConfigured()) { return }
        projectPromptInFlight = true
        client.pauseTracking()
        try {
            showToday(await client.checkConnection())
            const answer = prompt(
                `${text('wakatime.project-question', "What's the name of your project (for WakaTime)?")}\n\n` +
                text('wakatime.project-warning', "Make sure this stays consistent, otherwise you'll have several instances of one project."),
                client.config.project,
            )
            if (answer == null) { return }
            const project = answer.trim()
            if (project) { client.saveConfig({ project }) }
        } catch (_err) {
            // Invalid or unreachable credentials: leave the project as-is.
            clearToday()
        } finally {
            projectPromptInFlight = false
            client.resumeTracking()
        }
    })

    // File changed: tab opened or switched. editorLoaded also fires on open,
    // but tabActivated covers both new and existing tabs, so listen once.
    document.addEventListener('tabActivated', (event) => {
        const editor = options.getEditorFromElement?.(event.detail.editorElement)
        client.trackFile({ fn: event.detail.fn, editor })
    })

    // File saved: always a fresh heartbeat, even for the same file.
    document.addEventListener('fileSaved', (event) => {
        const active = options.getActiveFile?.() || {}
        client.trackFile({ fn: event.detail.fn || active.fn, editor: active.editor, isWrite: true })
        refreshToday()
    })

    // Coming back to the tab after an idle period starts a new session; the
    // regular throttle decides whether enough time has passed since the last one.
    function resume() {
        if (document.hidden) { return }
        const active = options.getActiveFile?.() || {}
        client.trackFile(active)
        refreshToday()
    }
    document.addEventListener('visibilitychange', resume)
    window.addEventListener('focus', resume)

    // Don't lose heartbeats buffered just before the tab is closed.
    window.addEventListener('pagehide', () => client.flush({ keepalive: true }))

    return client
}
