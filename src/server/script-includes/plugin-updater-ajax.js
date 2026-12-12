/**
 * PluginUpdaterAjax — Now Plugin Updater (scope x_snc_now_plugin_u)
 *
 * Client-callable GlideAjax facade for Store application updates. Owns
 * discovery, impact analysis, batch bookkeeping and reconciliation only — the
 * install itself is fired by the browser against /api/sn_cicd/app_repo/install
 * under the signed-in admin's own session, and the resulting tracker id is
 * handed back through attachWorker().
 *
 * Design rules:
 *  - every public method starts with _guard() (admin role required)
 *  - every client-supplied id passes _sysId() (/^[0-9a-f]{32}$/) before use
 *  - every platform-table read is wrapped so a cross-scope denial degrades one
 *    feature instead of breaking the page
 *  - the INSTALLED VERSION is the final arbiter of success, never the tracker
 *  - scoped-safe: no GlidePluginManager, no sys_properties writes, no
 *    setNewGuidValue(), no sysauto_script creation
 */
/*
 * Base class resolution. This is semantically `global.AbstractAjaxProcessor`
 * (the scoped-app form required for a client-callable script include), but the
 * SDK build rejects the literal `global` identifier inside server scripts, so
 * the global-scope accessor is resolved at run time and the bare ambient class
 * is used as a fallback.
 */
var NPU_AJAX_BASE = (function () {
    var root = null
    try {
        root = (function () {
            return this
        })()
    } catch (e) {
        root = null
    }
    try {
        if (root && root['global'] && root['global'].AbstractAjaxProcessor) return root['global'].AbstractAjaxProcessor
    } catch (e2) {
        /* fall through to the ambient class */
    }
    return AbstractAjaxProcessor
})()

var PluginUpdaterAjax = Class.create()

PluginUpdaterAjax.prototype = Object.extendsObject(NPU_AJAX_BASE, {
    LOG: '[PluginUpdater] ',

    LOG_TABLE: 'x_snc_now_plugin_u_install_log',
    STORE_TABLE: 'sys_store_app',
    WORKER_TABLE: 'sys_progress_worker',
    TRACKER_TABLE: 'sys_execution_tracker',
    APP_VERSION_TABLE: 'sys_app_version',
    SUITE_TABLE: 'sys_suite_config',
    SUITE_M2M_TABLE: 'sys_suite_config_app_version_m2m',
    UPGRADE_TABLE: 'sys_upgrade_history',
    CLUSTER_TABLE: 'sys_cluster_state',

    /* Same set the native Application Manager shows: active, not hidden,
       a Store app, excluding platform plugin rows, with an update available. */
    DISCOVERY_QUERY:
        'active=true^hide_on_ui=false^is_store_app=true^sys_class_name!=sys_plugins^update_available=true',
    INSTALLED_QUERY: 'active=true^hide_on_ui=false^is_store_app=true^sys_class_name!=sys_plugins',

    OPEN_STATUSES: 'queued,installing,in_progress',

    ROW_CAP: 500,
    ID_CAP: 500,
    SCOPE_CAP: 50,
    BATCH_LIST_CAP: 25,
    DEP_MAX_DEPTH: 6,
    DEP_MAX_NODES: 200,
    STALE_MS: 7200000 /* 2 hours */,
    GRACE_MS: 120000 /* version-vs-tracker race window */,

    /* Install-activity detection (used to serialise the AppUpgrader path). */
    ACTIVE_WORKER_STATES: 'starting,running',
    ACTIVE_TRACKER_STATES: '0,1' /* 0 Pending, 1 Running */,
    ACTIVITY_WINDOW_MS: 10800000 /* ignore orphaned trackers older than 3 hours */,
    /* AppUpgrader mutex failure ("Another update operation is being performed: ...") */
    MUTEX_PATTERN: /another update operation is being performed/i,

    /* ------------------------------------------------------------------ *
     * Public API
     * ------------------------------------------------------------------ */

    /** Everything the landing page needs in one round trip. */
    getHomeData: function () {
        var denied = this._guard('getHomeData')
        if (denied) return denied

        var out = {
            info: this._emptyInfo(),
            appData: { apps: [], inFlight: [], appsUpToDate: 0 },
            infoError: null,
            appsError: null,
        }
        try {
            out.info = this._instanceInfo()
        } catch (e) {
            out.infoError = 'Instance information unavailable: ' + e
            gs.error(this.LOG + 'getHomeData info: ' + e)
        }
        try {
            out.appData = this._appData()
        } catch (e2) {
            out.appsError = 'Application list unavailable: ' + e2
            gs.error(this.LOG + 'getHomeData apps: ' + e2)
        }
        return JSON.stringify(out)
    },

    /** Store apps with an update available, plus what is already installing. */
    getUpdatableApps: function () {
        var denied = this._guard('getUpdatableApps')
        if (denied) return denied
        return JSON.stringify(this._appData())
    },

    /** Informational impact of updating the given scopes: dependencies + suite. */
    getUpdateImpact: function () {
        var denied = this._guard('getUpdateImpact')
        if (denied) return denied

        var scopes = this._scopeList(this._param('scopes'))
        var out = { dependencies: [], dependenciesByRoot: {}, suite: null, partial: false, errors: [] }
        if (!scopes.length) {
            out.partial = true
            out.errors.push('No valid application scopes supplied.')
            return JSON.stringify(out)
        }

        for (var i = 0; i < scopes.length; i++) {
            var root = scopes[i]
            out.dependenciesByRoot[root] = []
            var pathSeen = {}
            pathSeen[root] = true
            try {
                this._walkDeps(root, root, 0, out, pathSeen)
            } catch (e) {
                out.partial = true
                out.errors.push('Dependency scan failed for ' + root + ': ' + e)
                gs.warn(this.LOG + 'dependency scan ' + root + ': ' + e)
            }
        }
        try {
            out.suite = this._suiteFor(scopes)
        } catch (e2) {
            out.partial = true
            out.errors.push('Suite membership unavailable: ' + e2)
            gs.warn(this.LOG + 'suite lookup: ' + e2)
        }
        return JSON.stringify(out)
    },

    /** One queued install-log row per selected app, grouped by a new session id. */
    createBatch: function () {
        var denied = this._guard('createBatch')
        if (denied) return denied

        var ids = this._sysIdList(this._param('appIds'), this.ID_CAP)
        var out = { sessionId: '', rows: [], skipped: [] }
        if (!ids.length) {
            out.skipped.push({ appId: '', name: '', reason: 'No valid application sys_ids supplied.' })
            return JSON.stringify(out)
        }

        var busy = this._busyAppIds()
        var sessionId = this._guid()
        var user = gs.getUserID()

        for (var i = 0; i < ids.length; i++) {
            var id = ids[i]
            if (out.rows.length >= this.ROW_CAP) {
                out.skipped.push({ appId: id, name: '', reason: 'Batch row cap of ' + this.ROW_CAP + ' reached.' })
                continue
            }
            var app = new GlideRecord(this.STORE_TABLE)
            if (!app.get(id)) {
                out.skipped.push({ appId: id, name: '', reason: 'Store application record not found or not readable.' })
                continue
            }
            var name = app.getValue('name') || ''
            var scope = app.getValue('scope') || ''
            var current = app.getValue('version') || ''
            var target = app.getValue('latest_version') || ''
            var reason = ''

            if (app.getValue('sys_class_name') === 'sys_plugins' || !this._bool(app, 'is_store_app'))
                reason = 'Not a Store application; platform plugins are out of scope for this app.'
            else if (!this._bool(app, 'active') || this._bool(app, 'hide_on_ui'))
                reason = 'Application is inactive or hidden in the Application Manager.'
            else if (!this._bool(app, 'update_available') || !target || target === current)
                reason = 'No update available (installed version is ' + (current || 'unknown') + ').'
            else if (busy[id]) reason = 'Already being installed in an open batch row.'

            if (reason) {
                out.skipped.push({ appId: id, name: name, reason: reason })
                continue
            }

            var row = new GlideRecord(this.LOG_TABLE)
            row.initialize()
            row.setValue('u_app_name', name)
            row.setValue('u_app_scope', scope)
            row.setValue('u_store_app_id', id)
            row.setValue('u_product_category', this._category(app.getValue('products')))
            row.setValue('u_previous_version', current)
            row.setValue('u_target_version', target)
            row.setValue('u_status', 'queued')
            row.setValue('u_percent_complete', 0)
            row.setValue('u_session_id', sessionId)
            row.setValue('u_triggered_by', user)
            row.setValue('u_dependency_snapshot', this._snapshot(scope, current))
            var rowId = row.insert()
            if (!rowId) {
                out.skipped.push({ appId: id, name: name, reason: 'Could not create the install-log row.' })
                continue
            }
            busy[id] = true
            out.rows.push({
                rowId: rowId,
                appId: id,
                name: name,
                scope: scope,
                current: current,
                target: target,
                hasDemoData: this._appHasDemoData(app, target),
            })
        }

        out.sessionId = out.rows.length ? sessionId : ''
        return JSON.stringify(out)
    },

    /** Reconcile then return the live state of one batch. */
    getBatchStatus: function () {
        var denied = this._guard('getBatchStatus')
        if (denied) return denied

        var sessionId = this._sysId(this._param('sessionId'))
        var out = {
            rows: [],
            counts: { total: 0, queued: 0, installing: 0, in_progress: 0, complete: 0, failed: 0, cancelled: 0 },
            done: true,
            error: null,
        }
        if (!sessionId) {
            out.error = 'A valid sessionId is required.'
            return JSON.stringify(out)
        }
        try {
            this._reconcile(sessionId)
        } catch (e) {
            gs.error(this.LOG + 'getBatchStatus reconcile: ' + e)
        }

        var gr = new GlideRecord(this.LOG_TABLE)
        gr.addQuery('u_session_id', sessionId)
        gr.orderBy('sys_created_on')
        gr.setLimit(this.ROW_CAP)
        gr.query()
        while (gr.next()) {
            var status = gr.getValue('u_status') || 'queued'
            out.rows.push({
                rowId: gr.getUniqueValue(),
                appId: gr.getValue('u_store_app_id') || '',
                name: gr.getValue('u_app_name') || '',
                scope: gr.getValue('u_app_scope') || '',
                current: gr.getValue('u_previous_version') || '',
                target: gr.getValue('u_target_version') || '',
                status: status,
                percent: this._int(gr.getValue('u_percent_complete')),
                message: gr.getValue('u_error_message') || '',
                progressId: gr.getValue('u_progress_id') || '',
                startedAt: gr.getValue('u_started_at') || '',
                completedAt: gr.getValue('u_completed_at') || '',
            })
            out.counts.total++
            if (status !== 'total' && out.counts[status] !== undefined) out.counts[status]++
        }
        out.done = out.counts.queued + out.counts.installing + out.counts.in_progress === 0
        return JSON.stringify(out)
    },

    /** Recent batches, most recent first, capped at BATCH_LIST_CAP. */
    listBatches: function () {
        var denied = this._guard('listBatches')
        if (denied) return denied

        var out = { batches: [] }
        var order = []
        var map = {}
        var gr = new GlideRecord(this.LOG_TABLE)
        gr.orderByDesc('sys_created_on')
        gr.setLimit(this.ROW_CAP * 4)
        gr.query()
        while (gr.next()) {
            var sid = gr.getValue('u_session_id')
            if (!sid) continue
            var batch = map[sid]
            if (!batch) {
                if (order.length >= this.BATCH_LIST_CAP) continue
                batch = { sessionId: sid, label: '', started: '', total: 0, complete: 0, failed: 0 }
                map[sid] = batch
                order.push(sid)
            }
            batch.total++
            var status = gr.getValue('u_status')
            if (status === 'complete') batch.complete++
            else if (status === 'failed') batch.failed++
            /* rows arrive newest-first, so the last one seen is the batch start */
            batch.started = gr.getValue('sys_created_on') || batch.started
        }
        for (var i = 0; i < order.length; i++) {
            var b = map[order[i]]
            b.label = b.total + (b.total === 1 ? ' app - ' : ' apps - ') + (b.started || 'unknown start')
            out.batches.push(b)
        }
        return JSON.stringify(out)
    },

    /** Most recent batch started by the calling user. */
    getMyLatestBatch: function () {
        var denied = this._guard('getMyLatestBatch')
        if (denied) return denied
        return JSON.stringify({ sessionId: this._firstSession('u_triggered_by=' + gs.getUserID()) })
    },

    /** Any batch that still has queued / installing / in_progress rows. */
    getActiveBatch: function () {
        var denied = this._guard('getActiveBatch')
        if (denied) return denied
        return JSON.stringify({ sessionId: this._firstSession('u_statusIN' + this.OPEN_STATUSES) })
    },

    /** Bind a tracker id returned by the CICD install call to a queued row. */
    attachWorker: function () {
        var denied = this._guard('attachWorker')
        if (denied) return denied

        var rowId = this._sysId(this._param('rowId'))
        var progressId = this._sysId(this._param('progressId'))
        if (!rowId || !progressId)
            return JSON.stringify({ ok: false, error: 'A valid rowId and progressId are required.' })

        var gr = new GlideRecord(this.LOG_TABLE)
        if (!gr.get(rowId)) return JSON.stringify({ ok: false, error: 'Install log row not found.' })
        var status = gr.getValue('u_status')
        if (status !== 'queued' && status !== 'installing')
            return JSON.stringify({ ok: false, error: 'Row is already ' + status + '.' })

        gr.setValue('u_progress_id', progressId)
        gr.setValue('u_status', 'installing')
        if (!gr.getValue('u_started_at')) gr.setValue('u_started_at', this._nowString())
        gr.update()
        return JSON.stringify({ ok: true })
    },

    /**
     * Start the install of one queued row server-side through the same public
     * API the native Application Manager uses (sn_appclient.AppUpgrader), so
     * demo data can be requested. App id and target version always come from
     * the install-log row, never from the client. On success the tracker id is
     * bound to the row exactly like attachWorker() does.
     */
    startInstall: function () {
        var denied = this._guard('startInstall')
        if (denied) return denied

        var rowId = this._sysId(this._param('rowId'))
        var loadDemoData = this._param('loadDemoData') === 'true'
        if (!rowId) return JSON.stringify({ ok: false, error: 'A valid rowId is required.' })

        var gr = new GlideRecord(this.LOG_TABLE)
        if (!gr.get(rowId)) return JSON.stringify({ ok: false, error: 'Install log row not found.' })
        var status = gr.getValue('u_status')
        if (status !== 'queued') return JSON.stringify({ ok: false, error: 'Row is already ' + status + '.' })

        var appId = this._sysId(gr.getValue('u_store_app_id'))
        var version = String(gr.getValue('u_target_version') || '').trim()
        if (!appId || !version)
            return JSON.stringify({ ok: false, error: 'The install-log row has no application id or target version.' })

        /* Safety net: AppUpgrader takes the app-install mutex and fails at once
           ("Another update operation is being performed") when any other
           install / CICD operation runs. Never call it while the instance is
           busy — leave the row queued and let the client wait and retry. */
        var activity = this._installActivity(rowId)
        if (activity.running > 0)
            return JSON.stringify({
                ok: false,
                busy: true,
                running: activity.running,
                error: 'Another application install is running on the instance (' + activity.summary + '). The row stays queued.',
            })

        /* Defensive re-check: only request demo data when the target version
           (or the installed record) actually ships it. Otherwise install
           without it and say so on the row. */
        var demoAvailable = false
        if (loadDemoData) {
            var storeApp = new GlideRecord(this.STORE_TABLE)
            demoAvailable = storeApp.get(appId) ? this._appHasDemoData(storeApp, version) : false
        }
        var useDemoData = loadDemoData && demoAvailable
        var demoNote = useDemoData
            ? 'demo data: yes'
            : loadDemoData
              ? 'demo data: not available for this app - installed without it'
              : 'demo data: no'

        var trackerId = ''
        try {
            var result = new sn_appclient.AppUpgrader().installAndUpdateApps({
                app_id: appId,
                version: version,
                load_demo_data: useDemoData ? 'true' : 'false',
                isReinstall: 'false',
                isInteractiveInstall: 'false',
            })
            if (typeof result === 'string') {
                try {
                    result = JSON.parse(result)
                } catch (pe) {
                    result = { trackerId: result }
                }
            }
            trackerId = this._sysId(result && result.trackerId)
        } catch (e) {
            gs.error(this.LOG + 'startInstall ' + rowId + ': ' + e)
            return JSON.stringify({ ok: false, error: 'The install could not be started: ' + e })
        }
        if (!trackerId)
            return JSON.stringify({ ok: false, error: 'The platform did not return an install tracker id.' })

        gr.setValue('u_progress_id', trackerId)
        gr.setValue('u_status', 'installing')
        if (!gr.getValue('u_started_at')) gr.setValue('u_started_at', this._nowString())
        gr.setValue(
            'u_error_message',
            'Install started via Application Manager API (' + demoNote + ').'
        )
        gr.update()
        return JSON.stringify({ ok: true, progressId: trackerId, demoData: useDemoData })
    },

    /**
     * Read-only: is any application install / CICD operation active on the
     * instance right now? Optional rowId is excluded from the count.
     */
    getInstallActivity: function () {
        var denied = this._guard('getInstallActivity')
        if (denied) return denied
        var rowId = this._sysId(this._param('rowId'))
        return JSON.stringify(this._installActivity(rowId))
    },

    /**
     * Put a row that failed ONLY because the AppUpgrader mutex was held
     * ("Another update operation is being performed") back to queued so the
     * client can retry it once the instance is idle. Any other failure is
     * refused. The client bounds how many times it asks.
     */
    requeueConflictRow: function () {
        var denied = this._guard('requeueConflictRow')
        if (denied) return denied

        var rowId = this._sysId(this._param('rowId'))
        if (!rowId) return JSON.stringify({ ok: false, error: 'A valid rowId is required.' })

        var gr = new GlideRecord(this.LOG_TABLE)
        if (!gr.get(rowId)) return JSON.stringify({ ok: false, error: 'Install log row not found.' })
        if (gr.getValue('u_status') !== 'failed')
            return JSON.stringify({ ok: false, error: 'Only failed rows can be re-queued.' })
        if (!this.MUTEX_PATTERN.test(String(gr.getValue('u_error_message') || '')))
            return JSON.stringify({ ok: false, error: 'The row did not fail because of an install conflict.' })

        gr.setValue('u_status', 'queued')
        gr.setValue('u_progress_id', '')
        gr.setValue('u_percent_complete', 0)
        gr.setValue('u_started_at', '')
        gr.setValue('u_completed_at', '')
        gr.setValue(
            'u_error_message',
            'Re-queued by ' + gs.getUserName() + ' after an install conflict (another update operation was running).'
        )
        gr.update()
        return JSON.stringify({ ok: true })
    },

    /** Mark a still-queued row failed (the client could not start the install). */
    failRow: function () {
        var denied = this._guard('failRow')
        if (denied) return denied

        var rowId = this._sysId(this._param('rowId'))
        if (!rowId) return JSON.stringify({ ok: false, error: 'A valid rowId is required.' })

        var gr = new GlideRecord(this.LOG_TABLE)
        if (!gr.get(rowId)) return JSON.stringify({ ok: false, error: 'Install log row not found.' })
        if (gr.getValue('u_status') !== 'queued')
            return JSON.stringify({ ok: false, error: 'Row is no longer queued.' })

        this._finish(gr, 'failed', 0, this._param('message') || 'The install could not be started.')
        return JSON.stringify({ ok: true })
    },

    /* ------------------------------------------------------------------ *
     * AI Suites (sys_suite_config). Discovery is read-only; the suite batch
     * is launched by the browser through the native App Manager batch API
     * (POST /api/sn_appclient/v1/appmanager/product/install), exactly like the
     * Upgrade Console, and its single execution tracker is bound to every
     * install-log row of the batch through attachSuiteTracker().
     * ------------------------------------------------------------------ */

    /** Installed AI suites plus the newer compatible versions of each. */
    getSuiteData: function () {
        var denied = this._guard('getSuiteData')
        if (denied) return denied

        var out = { suites: [], error: null }
        try {
            out.suites = this._suiteOverview()
        } catch (e) {
            out.error = 'AI suite information unavailable: ' + e
            gs.error(this.LOG + 'getSuiteData: ' + e)
        }
        return JSON.stringify(out)
    },

    /**
     * Installed member apps of one suite version, current vs suite version.
     * When nothing needs an update but the suite is newer than the installed
     * one, plan.alignOnly / plan.alignCandidates list the not-installed
     * members that can tag an experimental Align suite batch.
     */
    getSuitePlan: function () {
        var denied = this._guard('getSuitePlan')
        if (denied) return denied

        var suiteId = this._sysId(this._param('suiteId'))
        var out = { plan: null, error: null }
        if (!suiteId) {
            out.error = 'A valid suiteId is required.'
            return JSON.stringify(out)
        }
        try {
            out.plan = this._suitePlan(suiteId)
            if (!out.plan) out.error = 'Suite configuration not found or not readable.'
        } catch (e) {
            out.error = 'Suite member list unavailable: ' + e
            gs.error(this.LOG + 'getSuitePlan: ' + e)
        }
        return JSON.stringify(out)
    },

    /**
     * One queued install-log row per suite member that needs an update (plus
     * the extra dependencies the native resolver reported), grouped by a new
     * session id, and the native batch install payload for them. Versions and
     * app ids always come from the server-side suite plan / sys_app_version,
     * never from the client.
     */
    createSuiteBatch: function () {
        var denied = this._guard('createSuiteBatch')
        if (denied) return denied

        var out = { sessionId: '', rows: [], skipped: [], payload: null, busy: false, error: null }
        var suiteId = this._sysId(this._param('suiteId'))
        if (!suiteId) {
            out.error = 'A valid suiteId is required.'
            return JSON.stringify(out)
        }
        var plan = this._suitePlan(suiteId)
        if (!plan) {
            out.error = 'Suite configuration not found or not readable.'
            return JSON.stringify(out)
        }
        if (plan.blockReason) {
            out.error = plan.blockReason
            return JSON.stringify(out)
        }
        var activity = this._installActivity('')
        if (activity.running > 0) {
            out.busy = true
            out.error = 'Another application install is running on the instance (' + activity.summary + '). Try again when it finishes.'
            return JSON.stringify(out)
        }

        /* Opt-in demo data: requested per package only when the app's suite
           target version ships it (plan rows / candidates / dependency checks
           already carry hasDemoData, so no per-row query is needed here). */
        var loadDemoData = this._param('loadDemoData') === 'true'

        if (this._param('mode') === 'align')
            return JSON.stringify(this._createAlignBatch(suiteId, plan, out, loadDemoData))
        if (plan.alignOnly) {
            out.error = 'No installed member application of this suite needs an update. Use Align suite instead.'
            return JSON.stringify(out)
        }

        var busy = this._busyAppIds()
        var members = []
        var memberIds = {}
        for (var i = 0; i < plan.rows.length; i++) {
            var row = plan.rows[i]
            memberIds[row.appId] = true
            if (row.state !== 'update') {
                if (row.state !== 'current')
                    out.skipped.push({ appId: row.appId, name: row.name, reason: row.reason })
                continue
            }
            if (busy[row.appId]) {
                out.skipped.push({ appId: row.appId, name: row.name, reason: 'Already being installed in an open batch row.' })
                continue
            }
            members.push({
                id: row.appId,
                name: row.name,
                scope: row.scope,
                current: row.current,
                target: row.requestedVersion || row.target,
                category: row.category || '',
                role: 'member',
                hasDemoData: Boolean(row.hasDemoData),
            })
        }
        if (!members.length) {
            out.error = 'No installed member application of this suite needs an update.'
            return JSON.stringify(out)
        }

        var deps = []
        var requested = this._suiteDepList(this._param('dependencies'))
        for (var d = 0; d < requested.length; d++) {
            var dep = requested[d]
            if (memberIds[dep.id]) continue
            var resolved = this._suiteDepCheck(dep)
            if (!resolved) continue /* already satisfied on the instance */
            if (resolved.reason) {
                out.skipped.push({ appId: dep.id, name: resolved.name, reason: resolved.reason })
                continue
            }
            if (busy[dep.id]) {
                out.skipped.push({ appId: dep.id, name: resolved.name, reason: 'Already being installed in an open batch row.' })
                continue
            }
            memberIds[dep.id] = true
            deps.push(resolved)
        }

        var sessionId = this._guid()
        var user = gs.getUserID()
        var category = this._truncate('AI Suite ' + plan.suite.name + ' ' + plan.suite.version, 100)
        var all = deps.concat(members)
        var packages = []
        for (var k = 0; k < all.length && out.rows.length < this.ROW_CAP; k++) {
            var item = all[k]
            var demo = this._suiteDemo(loadDemoData, item.hasDemoData)
            var log = new GlideRecord(this.LOG_TABLE)
            log.initialize()
            log.setValue('u_app_name', item.name)
            log.setValue('u_app_scope', item.scope)
            log.setValue('u_store_app_id', item.id)
            log.setValue('u_product_category', category)
            log.setValue('u_previous_version', item.current)
            log.setValue('u_target_version', item.target)
            log.setValue('u_status', 'queued')
            log.setValue('u_percent_complete', 0)
            log.setValue('u_session_id', sessionId)
            log.setValue('u_triggered_by', user)
            log.setValue('u_error_message', 'Queued for the suite batch install (' + demo.note + ').')
            log.setValue(
                'u_dependency_snapshot',
                this._truncate(
                    JSON.stringify({
                        gc_id: suiteId,
                        suite: plan.suite.name,
                        suite_version: plan.suite.version,
                        role: item.role,
                        demo_data: demo.flag,
                    }),
                    4000
                )
            )
            var rowId = log.insert()
            if (!rowId) {
                out.skipped.push({ appId: item.id, name: item.name, reason: 'Could not create the install-log row.' })
                continue
            }
            out.rows.push({
                rowId: rowId,
                appId: item.id,
                name: item.name,
                scope: item.scope,
                current: item.current,
                target: item.target,
                role: item.role,
                hasDemoData: Boolean(item.hasDemoData),
                demoData: demo.use,
            })
            packages.push({
                id: item.id,
                type: 'application',
                requested_version: String(item.target),
                load_demo_data: demo.use,
                notes:
                    (item.role === 'dependency'
                        ? 'Dependency: '
                        : packages.length === deps.length
                          ? 'Parent Application: '
                          : 'Sibling Application: ') + item.name,
            })
        }

        var first = null
        for (var f = 0; f < out.rows.length; f++)
            if (out.rows[f].role === 'member') {
                first = out.rows[f]
                break
            }
        if (!first) {
            out.error = 'No install-log row could be created for the suite members.'
            return JSON.stringify(out)
        }
        out.sessionId = sessionId
        out.payload = {
            install_plan: {
                packages: packages,
                product_id: first.appId,
                name: 'Suite Install for ' + first.name + ' ' + plan.suite.version,
                notes: 'gc_id:' + suiteId,
            },
            type: 'application',
        }
        return JSON.stringify(out)
    },

    /** Bind the single batch tracker of a suite install to every queued row of its session. */
    attachSuiteTracker: function () {
        var denied = this._guard('attachSuiteTracker')
        if (denied) return denied

        var sessionId = this._sysId(this._param('sessionId'))
        var progressId = this._sysId(this._param('progressId'))
        if (!sessionId || !progressId)
            return JSON.stringify({ ok: false, attached: 0, error: 'A valid sessionId and progressId are required.' })

        var attached = 0
        var now = this._nowString()
        var gr = new GlideRecord(this.LOG_TABLE)
        gr.addQuery('u_session_id', sessionId)
        gr.addQuery('u_status', 'queued')
        gr.setLimit(this.ROW_CAP)
        gr.query()
        while (gr.next()) {
            var snap = this._rowSnapshot(gr)
            var demoNote = snap ? this._demoNoteFor(snap.demo_data) : ''
            gr.setValue('u_progress_id', progressId)
            gr.setValue('u_status', 'installing')
            if (!gr.getValue('u_started_at')) gr.setValue('u_started_at', now)
            gr.setValue(
                'u_error_message',
                (this._isAlignRow(gr)
                    ? 'Experimental suite align batch started via Application Manager API'
                    : 'Suite batch install started via Application Manager API') +
                    (demoNote ? ' (' + demoNote + ')' : '') +
                    '.'
            )
            gr.update()
            attached++
        }
        return JSON.stringify({ ok: attached > 0, attached: attached, error: attached ? null : 'No queued rows found for this batch.' })
    },

    /** Cancel the rows of a batch that have not started yet. */
    cancelRemaining: function () {
        var denied = this._guard('cancelRemaining')
        if (denied) return denied

        var sessionId = this._sysId(this._param('sessionId'))
        var out = { cancelled: 0, stillQueued: 0, error: null }
        if (!sessionId) {
            out.error = 'A valid sessionId is required.'
            return JSON.stringify(out)
        }

        var gr = new GlideRecord(this.LOG_TABLE)
        gr.addQuery('u_session_id', sessionId)
        gr.addQuery('u_status', 'queued')
        gr.setLimit(this.ROW_CAP)
        gr.query()
        while (gr.next()) {
            this._finish(gr, 'cancelled', this._int(gr.getValue('u_percent_complete')), 'Cancelled by ' + gs.getUserName() + '.')
            out.cancelled++
        }

        var left = new GlideRecord(this.LOG_TABLE)
        left.addQuery('u_session_id', sessionId)
        left.addQuery('u_status', 'queued')
        left.setLimit(this.ROW_CAP)
        left.query()
        while (left.next()) out.stillQueued++
        return JSON.stringify(out)
    },

    /**
     * Reconcile every open row against its tracker and the installed version.
     * Server entry point for the scheduled job; also safe over GlideAjax.
     */
    monitorBatches: function () {
        var denied = this._guardJob('monitorBatches')
        if (denied) return denied

        var out = { ok: true, scanned: 0, complete: 0, failed: 0, cancelled: 0, open: 0, error: null }
        try {
            var summary = this._reconcile('')
            out.scanned = summary.scanned
            out.complete = summary.complete
            out.failed = summary.failed
            out.cancelled = summary.cancelled
            out.open = summary.open
        } catch (e) {
            out.ok = false
            out.error = String(e)
            gs.error(this.LOG + 'monitorBatches: ' + e)
        }
        return JSON.stringify(out)
    },

    /* ------------------------------------------------------------------ *
     * Security helpers
     * ------------------------------------------------------------------ */

    _guard: function (method) {
        if (gs.hasRole('admin')) return null
        gs.warn(this.LOG + 'Blocked non-admin call to ' + method + ' by ' + gs.getUserName())
        return JSON.stringify({ error: 'Not authorized: the admin role is required.' })
    },

    /* Same rule as _guard, but also allows the scheduled job (system user). */
    _guardJob: function (method) {
        if (gs.hasRole('admin')) return null
        var user = ''
        try {
            user = String(gs.getUserName() || '')
        } catch (e) {
            user = ''
        }
        if (user === '' || user === 'system') return null
        gs.warn(this.LOG + 'Blocked non-admin call to ' + method + ' by ' + user)
        return JSON.stringify({ error: 'Not authorized: the admin role is required.' })
    },

    _param: function (name) {
        try {
            var value = this.getParameter('sysparm_' + name)
            return value === null || value === undefined ? '' : String(value)
        } catch (e) {
            return ''
        }
    },

    _sysId: function (value) {
        var v = value === null || value === undefined ? '' : String(value).trim()
        return /^[0-9a-f]{32}$/i.test(v) ? v.toLowerCase() : ''
    },

    _sysIdList: function (raw, cap) {
        var out = []
        var seen = {}
        if (!raw) return out
        var parts = String(raw).split(/[,\s]+/)
        for (var i = 0; i < parts.length && out.length < cap; i++) {
            var id = this._sysId(parts[i])
            if (!id || seen[id]) continue
            seen[id] = true
            out.push(id)
        }
        return out
    },

    _isScope: function (value) {
        return /^[a-z0-9_]{1,100}$/i.test(String(value || ''))
    },

    _scopeList: function (raw) {
        var out = []
        var seen = {}
        if (!raw) return out
        var parts = String(raw).split(/[,\s]+/)
        for (var i = 0; i < parts.length && out.length < this.SCOPE_CAP; i++) {
            var scope = String(parts[i] || '').trim()
            if (!this._isScope(scope) || seen[scope]) continue
            seen[scope] = true
            out.push(scope)
        }
        return out
    },

    /* ------------------------------------------------------------------ *
     * Discovery
     * ------------------------------------------------------------------ */

    _appData: function () {
        var data = { apps: [], inFlight: [], appsUpToDate: 0, error: null }
        try {
            data.apps = this._updatableApps()
        } catch (e) {
            data.error = 'Store application list unavailable: ' + e
            gs.error(this.LOG + '_updatableApps: ' + e)
        }
        try {
            data.inFlight = this._inFlight()
        } catch (e2) {
            gs.warn(this.LOG + '_inFlight: ' + e2)
        }
        try {
            data.appsUpToDate = Math.max(0, this._installedCount() - data.apps.length)
        } catch (e3) {
            gs.warn(this.LOG + '_installedCount: ' + e3)
        }
        return data
    },

    _updatableApps: function () {
        var apps = []
        var gr = new GlideRecord(this.STORE_TABLE)
        gr.addEncodedQuery(this.DISCOVERY_QUERY)
        gr.orderBy('name')
        gr.setLimit(this.ROW_CAP * 2)
        gr.query()
        while (gr.next()) {
            var current = gr.getValue('version') || ''
            var latest = gr.getValue('latest_version') || ''
            /* cross-check update_available against the version pair */
            if (!latest || latest === current) continue
            apps.push({
                sysId: gr.getUniqueValue(),
                name: gr.getValue('name') || '',
                scope: gr.getValue('scope') || '',
                current: current,
                latest: latest,
                category: this._category(gr.getValue('products')),
                hasDemoData: this._storeHasDemo(gr.getValue('demo_data')),
            })
        }
        /* One batched sys_app_version read for every target version. */
        var targets = {}
        for (var i = 0; i < apps.length; i++) targets[apps[i].sysId] = apps[i].latest
        var shipped = this._versionsWithDemo(targets)
        for (var j = 0; j < apps.length; j++) if (shipped[apps[j].sysId]) apps[j].hasDemoData = true
        return apps
    },

    /* ------------------------------------------------------------------ *
     * Demo data availability
     *
     * An app ships demo data when the target sys_app_version row has
     * demo_data=has_demo_data, or (fallback) the installed sys_store_app
     * record says has_demo_data / demo_data_loaded.
     * ------------------------------------------------------------------ */

    _storeHasDemo: function (value) {
        var v = String(value || '')
        return v === 'has_demo_data' || v === 'demo_data_loaded'
    },

    /** { storeAppId: targetVersion } -> { storeAppId: true } for versions that ship demo data. */
    _versionsWithDemo: function (targets) {
        var out = {}
        var ids = []
        for (var id in targets) if (Object.prototype.hasOwnProperty.call(targets, id)) ids.push(id)
        if (!ids.length) return out
        try {
            var av = new GlideRecord(this.APP_VERSION_TABLE)
            av.addQuery('source_app_id', 'IN', ids.join(','))
            av.addQuery('demo_data', 'has_demo_data')
            av.setLimit(5000)
            av.query()
            while (av.next()) {
                var sid = String(av.getValue('source_app_id') || '')
                if (targets[sid] && String(av.getValue('version') || '') === String(targets[sid])) out[sid] = true
            }
        } catch (e) {
            gs.warn(this.LOG + 'sys_app_version demo_data unreadable: ' + e)
        }
        return out
    },

    _appHasDemoData: function (app, version) {
        try {
            if (this._storeHasDemo(app.getValue('demo_data'))) return true
            var targets = {}
            targets[app.getUniqueValue()] = version || app.getValue('latest_version') || ''
            return Boolean(this._versionsWithDemo(targets)[app.getUniqueValue()])
        } catch (e) {
            gs.warn(this.LOG + '_appHasDemoData: ' + e)
            return false
        }
    },

    /**
     * Suite batches: demo data for one package. use = requested AND the target
     * version ships it; flag is stored in the row snapshot (yes|unavailable|no).
     */
    _suiteDemo: function (requested, available) {
        var use = Boolean(requested && available)
        var flag = use ? 'yes' : requested ? 'unavailable' : 'no'
        return { use: use, flag: flag, note: this._demoNoteFor(flag) }
    },

    /** Same wording as startInstall() uses on the install-log row. */
    _demoNoteFor: function (flag) {
        if (flag === 'yes') return 'demo data: yes'
        if (flag === 'unavailable') return 'demo data: not available for this app - installed without it'
        if (flag === 'no') return 'demo data: no'
        return ''
    },

    _installedCount: function () {
        var count = 0
        var gr = new GlideRecord(this.STORE_TABLE)
        gr.addEncodedQuery(this.INSTALLED_QUERY)
        gr.setLimit(5000)
        gr.query()
        while (gr.next()) count++
        return count
    },

    /* Apps being installed by anyone: our open rows plus live install workers. */
    _inFlight: function () {
        var out = []
        var seen = {}
        try {
            var gr = new GlideRecord(this.LOG_TABLE)
            gr.addEncodedQuery('u_statusIN' + this.OPEN_STATUSES)
            gr.setLimit(this.ROW_CAP)
            gr.query()
            while (gr.next()) {
                var appId = gr.getValue('u_store_app_id') || ''
                var name = gr.getValue('u_app_name') || ''
                var key = appId || 'name:' + name
                if (seen[key]) continue
                seen[key] = true
                out.push({ appId: appId, name: name })
            }
        } catch (e) {
            gs.warn(this.LOG + '_inFlight rows: ' + e)
        }
        var workers = this._liveInstallWorkers()
        for (var i = 0; i < workers.length; i++) {
            var wkey = 'name:' + workers[i].name
            if (seen[wkey]) continue
            seen[wkey] = true
            out.push({ appId: '', name: workers[i].name })
        }
        return out
    },

    _liveInstallWorkers: function () {
        var out = []
        try {
            var gr = new GlideRecord(this.WORKER_TABLE)
            var cond = gr.addQuery('name', 'STARTSWITH', 'Install')
            cond.addOrCondition('name', 'CONTAINS', 'Install Store App')
            gr.addQuery('state', 'IN', 'starting,running')
            gr.orderByDesc('sys_created_on')
            gr.setLimit(100)
            gr.query()
            while (gr.next()) out.push({ id: gr.getUniqueValue(), name: gr.getValue('name') || 'Install Application' })
        } catch (e) {
            gs.warn(this.LOG + '_liveInstallWorkers: ' + e)
        }
        return out
    },

    /**
     * Anything that would hold (or is about to take) the application-install
     * mutex: live install workers — including the CICD App Repo worker
     * ("CICDAppRepoService$CICDInstallWorker"), which _liveInstallWorkers does
     * not match — pending/running install execution trackers (CICD requests
     * wait as a Pending tracker before their worker exists), and our own
     * installing/in_progress rows whose tracker is still running or was only
     * just launched. Queued rows are never counted. excludeRowId (and its
     * tracker) is ignored so a row never blocks itself.
     */
    _installActivity: function (excludeRowId) {
        var out = { running: 0, idle: true, workers: [], rows: 0, summary: '' }
        var seen = {}
        var since = new GlideDateTime()
        since.addSeconds(-Math.round(this.ACTIVITY_WINDOW_MS / 1000))
        var sinceValue = since.getValue()

        var excludeProgress = ''
        if (excludeRowId) {
            try {
                var self = new GlideRecord(this.LOG_TABLE)
                if (self.get(excludeRowId)) excludeProgress = this._sysId(self.getValue('u_progress_id'))
            } catch (e0) {
                excludeProgress = ''
            }
        }

        try {
            var w = new GlideRecord(this.WORKER_TABLE)
            var wc = w.addQuery('name', 'CONTAINS', 'Install')
            wc.addOrCondition('name', 'CONTAINS', 'CICD')
            w.addQuery('state', 'IN', this.ACTIVE_WORKER_STATES)
            w.addQuery('sys_created_on', '>=', sinceValue)
            w.orderByDesc('sys_created_on')
            w.setLimit(50)
            w.query()
            while (w.next()) {
                var wid = w.getUniqueValue()
                if (seen[wid] || wid === excludeProgress) continue
                seen[wid] = true
                out.workers.push({ id: wid, name: w.getValue('name') || 'Install', source: this.WORKER_TABLE })
            }
        } catch (e1) {
            gs.warn(this.LOG + '_installActivity workers: ' + e1)
        }

        try {
            var t = new GlideRecord(this.TRACKER_TABLE)
            var tc = t.addQuery('type', 'sys.applifecycle.operation')
            tc.addOrCondition('name', 'CONTAINS', 'Install')
            t.addQuery('state', 'IN', this.ACTIVE_TRACKER_STATES)
            t.addQuery('sys_created_on', '>=', sinceValue)
            t.orderByDesc('sys_created_on')
            t.setLimit(50)
            t.query()
            while (t.next()) {
                var tid = t.getUniqueValue()
                if (seen[tid] || tid === excludeProgress) continue
                seen[tid] = true
                out.workers.push({ id: tid, name: t.getValue('name') || 'Install', source: this.TRACKER_TABLE })
            }
        } catch (e2) {
            gs.warn(this.LOG + '_installActivity trackers: ' + e2)
        }

        try {
            var gr = new GlideRecord(this.LOG_TABLE)
            gr.addQuery('u_status', 'IN', 'installing,in_progress')
            gr.setLimit(this.ROW_CAP)
            gr.query()
            while (gr.next()) {
                if (excludeRowId && gr.getUniqueValue() === excludeRowId) continue
                var pid = this._sysId(gr.getValue('u_progress_id'))
                if (pid && seen[pid]) continue
                var active = false
                if (pid) {
                    var tr = this._readTracker(pid)
                    active = tr ? tr.state === 'running' : this._msSince(gr.getValue('u_started_at')) < this.GRACE_MS
                } else {
                    active = this._msSince(gr.getValue('u_started_at') || gr.getValue('sys_updated_on')) < this.GRACE_MS
                }
                if (!active) continue
                if (pid) seen[pid] = true
                out.rows++
                out.workers.push({ id: pid, name: gr.getValue('u_app_name') || 'Install log row', source: this.LOG_TABLE })
            }
        } catch (e3) {
            gs.warn(this.LOG + '_installActivity rows: ' + e3)
        }

        out.running = out.workers.length
        out.idle = out.running === 0
        var names = []
        for (var i = 0; i < out.workers.length && i < 3; i++) names.push(out.workers[i].name)
        out.summary = names.join(', ') + (out.workers.length > 3 ? ' and ' + (out.workers.length - 3) + ' more' : '')
        return out
    },

    /* ------------------------------------------------------------------ *
     * Instance information
     * ------------------------------------------------------------------ */

    _emptyInfo: function () {
        return {
            instanceName: '',
            versionLabel: '',
            dataCenter: '',
            dbType: '',
            lastUpgraded: '',
            lastStoreSync: '',
            installsRunning: 0,
        }
    },

    _instanceInfo: function () {
        var info = this._emptyInfo()
        info.instanceName = gs.getProperty('instance_name', '') || ''
        var war = gs.getProperty('glide.war', '') || ''
        var build = ''
        try {
            var node = new GlideRecord(this.CLUSTER_TABLE)
            node.addQuery('status', 'online')
            node.orderByDesc('heartbeat_timestamp')
            node.setLimit(1)
            node.query()
            if (node.next()) {
                build = node.getValue('build_name') || ''
                info.dataCenter = this._dataCenter(node.getValue('system_id'))
            }
        } catch (e) {
            gs.warn(this.LOG + 'cluster state unreadable: ' + e)
        }
        info.versionLabel = build ? (war ? build + ' (' + war + ')' : build) : war
        info.dbType = gs.getProperty('glide.db.rdbms', '') || gs.getProperty('glide.db.type', '') || 'unknown'
        info.lastUpgraded = this._lastUpgraded()
        info.lastStoreSync = gs.getProperty('sn_appclient.apps_last_sync_time', '') || ''
        info.installsRunning = this._liveInstallWorkers().length
        return info
    },

    /* "app137177.ams101.service-now.com:instance001" -> "ams101" */
    _dataCenter: function (systemId) {
        if (!systemId) return ''
        var host = String(systemId).split(':')[0]
        var parts = host.split('.')
        return parts.length > 1 ? parts[1] : ''
    },

    _lastUpgraded: function () {
        try {
            var gr = new GlideRecord(this.UPGRADE_TABLE)
            gr.addQuery('history_type', 'upgrade')
            gr.orderByDesc('upgrade_started')
            gr.setLimit(1)
            gr.query()
            if (gr.next()) return gr.getValue('upgrade_finished') || gr.getValue('upgrade_started') || ''
        } catch (e) {
            gs.warn(this.LOG + 'upgrade history unreadable: ' + e)
        }
        return ''
    },

    /* ------------------------------------------------------------------ *
     * Impact analysis (informational only — the platform pulls deps itself)
     * ------------------------------------------------------------------ */

    _walkDeps: function (scope, rootScope, depth, out, pathSeen) {
        if (depth >= this.DEP_MAX_DEPTH) {
            out.partial = true
            return
        }
        var pairs = this._depPairs(scope)
        for (var i = 0; i < pairs.length; i++) {
            if (out.dependencies.length >= this.DEP_MAX_NODES) {
                out.partial = true
                return
            }
            var depScope = pairs[i].scope
            if (!depScope || depScope === rootScope || pathSeen[depScope]) continue
            pathSeen[depScope] = true

            var app = this._storeByScope(depScope)
            var entry = {
                name: app ? app.getValue('name') || depScope : depScope,
                scope: depScope,
                current: app ? app.getValue('version') || '' : '',
                target: pairs[i].version || (app ? app.getValue('latest_version') || '' : ''),
                hidden: app ? this._bool(app, 'hide_on_ui') : false,
            }
            if (!this._hasScope(out.dependencies, depScope)) out.dependencies.push(entry)
            out.dependenciesByRoot[rootScope].push(entry)

            this._walkDeps(depScope, rootScope, depth + 1, out, pathSeen)
        }
    },

    _hasScope: function (list, scope) {
        for (var i = 0; i < list.length; i++) if (list[i].scope === scope) return true
        return false
    },

    /**
     * Dependency pairs for the version this scope would move to. Prefers the
     * sys_app_version manifest row for the target version and falls back to the
     * installed sys_store_app.dependencies glide_list. ":sys" entries are
     * platform plugins and are deliberately skipped.
     */
    _depPairs: function (scope) {
        var pairs = []
        if (!this._isScope(scope)) return pairs
        var raw = ''
        var store = this._storeByScope(scope)
        var target = store ? store.getValue('latest_version') || store.getValue('version') || '' : ''
        if (target) {
            try {
                var av = new GlideRecord(this.APP_VERSION_TABLE)
                av.addQuery('scope', scope)
                av.addQuery('version', target)
                av.setLimit(1)
                av.query()
                if (av.next()) raw = av.getValue('dependencies') || ''
            } catch (e) {
                gs.warn(this.LOG + 'sys_app_version unreadable for ' + scope + ': ' + e)
            }
        }
        if (!raw && store) raw = store.getValue('dependencies') || ''
        if (!raw) return pairs

        var entries = String(raw).split(',')
        for (var i = 0; i < entries.length; i++) {
            var entry = String(entries[i] || '').trim()
            if (!entry) continue
            var sep = entry.lastIndexOf(':')
            var depScope = sep > -1 ? entry.substring(0, sep) : entry
            var version = sep > -1 ? entry.substring(sep + 1) : ''
            if (version === 'sys') continue /* platform plugin — out of scope */
            if (!this._isScope(depScope)) continue
            pairs.push({ scope: depScope, version: version })
        }
        return pairs
    },

    _suiteFor: function (scopes) {
        var m2m = new GlideRecord(this.SUITE_M2M_TABLE)
        m2m.addQuery('app_scope', 'IN', scopes.join(','))
        m2m.setLimit(200)
        m2m.query()
        var suiteId = ''
        while (m2m.next()) {
            suiteId = m2m.getValue('suite_config') || ''
            if (suiteId) break
        }
        if (!suiteId) return null

        var cfg = new GlideRecord(this.SUITE_TABLE)
        if (!cfg.get(suiteId)) return null

        var apps = []
        var members = new GlideRecord(this.SUITE_M2M_TABLE)
        members.addQuery('suite_config', suiteId)
        members.setLimit(300)
        members.query()
        while (members.next()) {
            var scope = members.getValue('app_scope')
            if (scope && apps.indexOf(scope) < 0) apps.push(scope)
        }
        return { name: cfg.getValue('name') || '', version: cfg.getValue('version') || '', apps: apps }
    },

    /* ------------------------------------------------------------------ *
     * AI Suites helpers
     * ------------------------------------------------------------------ */

    SUITE_CFG_CAP: 1000,
    SUITE_MEMBER_CAP: 2000,
    SUITE_DEP_CAP: 200,
    SUITE_STALE_MS: 21600000 /* 6 hours: one batch tracker covers the whole suite */,

    _suiteInfo: function (gr) {
        return {
            sysId: gr.getUniqueValue(),
            name: gr.getValue('name') || '',
            version: gr.getValue('version') || '',
            platform: gr.getValue('platform') || '',
            installed: this._bool(gr, 'installed'),
            compatible: this._bool(gr, 'compatible'),
        }
    },

    _isRcVersion: function (version) {
        return /-rc/i.test(String(version || ''))
    },

    /** Numeric, segment-by-segment version compare: -1, 0 or 1. */
    _cmpVersion: function (a, b) {
        var pa = String(a || '').trim().split(/[.\-]/)
        var pb = String(b || '').trim().split(/[.\-]/)
        var n = Math.max(pa.length, pb.length)
        for (var i = 0; i < n; i++) {
            var x = pa[i] === undefined || pa[i] === '' ? '0' : pa[i]
            var y = pb[i] === undefined || pb[i] === '' ? '0' : pb[i]
            var nx = /^\d+$/.test(x)
            var ny = /^\d+$/.test(y)
            if (nx && ny) {
                var diff = parseInt(x, 10) - parseInt(y, 10)
                if (diff !== 0) return diff > 0 ? 1 : -1
            } else if (x !== y) {
                if (nx) return 1 /* release segment beats a qualifier (e.g. SNAPSHOT) */
                if (ny) return -1
                return x > y ? 1 : -1
            }
        }
        return 0
    },

    _suiteOverview: function () {
        var all = []
        var gr = new GlideRecord(this.SUITE_TABLE)
        gr.setLimit(this.SUITE_CFG_CAP)
        gr.query()
        while (gr.next()) all.push(this._suiteInfo(gr))

        var byName = {}
        var names = []
        for (var i = 0; i < all.length; i++) {
            var s = all[i]
            if (!s.installed) continue
            var current = byName[s.name]
            if (!current) names.push(s.name)
            if (!current || this._cmpVersion(s.version, current.version) > 0) byName[s.name] = s
        }
        names.sort()

        var self = this
        var suites = []
        for (var j = 0; j < names.length; j++) {
            var installed = byName[names[j]]
            var updates = []
            for (var k = 0; k < all.length; k++) {
                var c = all[k]
                if (c.name !== installed.name || !c.compatible || c.sysId === installed.sysId) continue
                if (this._isRcVersion(c.version)) continue
                if (this._cmpVersion(c.version, installed.version) <= 0) continue
                updates.push(c)
            }
            updates.sort(function (a, b) {
                return self._cmpVersion(b.version, a.version)
            })
            suites.push({ name: installed.name, installed: installed, updates: updates })
        }
        return suites
    },

    /** Why a suite config cannot be the target of an update ('' when it can). */
    _suiteBlockReason: function (suite) {
        if (!suite.compatible) return 'Suite ' + suite.version + ' is not compatible with this instance.'
        if (this._isRcVersion(suite.version)) return 'Release-candidate suite versions are not offered.'
        var gr = new GlideRecord(this.SUITE_TABLE)
        gr.addQuery('name', suite.name)
        gr.addQuery('installed', true)
        gr.setLimit(50)
        gr.query()
        while (gr.next()) {
            if (this._cmpVersion(suite.version, gr.getValue('version')) <= 0)
                return 'Suite ' + suite.version + ' is not newer than the installed ' + (gr.getValue('version') || '') + '.'
        }
        return ''
    },

    /**
     * Installed member apps of a suite version (sys_store_app active, matched
     * by sys_suite_config_app_version_m2m.app_scope) and what the suite would
     * do to each: update | current | downgrade (never done) | unavailable
     * (suite version not in sys_app_version) | blocked (block_install).
     */
    _suitePlan: function (suiteId) {
        var cfg = new GlideRecord(this.SUITE_TABLE)
        if (!cfg.get(suiteId)) return null
        var suite = this._suiteInfo(cfg)

        var targets = {}
        var scopes = []
        var m2m = new GlideRecord(this.SUITE_M2M_TABLE)
        m2m.addQuery('suite_config', suiteId)
        m2m.setLimit(this.SUITE_MEMBER_CAP)
        m2m.query()
        while (m2m.next()) {
            var scope = String(m2m.getValue('app_scope') || '').trim()
            if (!this._isScope(scope) || targets[scope] !== undefined) continue
            targets[scope] = String(m2m.getValue('app_version') || '').trim()
            scopes.push(scope)
        }

        var installed = {}
        for (var c = 0; c < scopes.length; c += 100) {
            var store = new GlideRecord(this.STORE_TABLE)
            store.addQuery('active', true)
            store.addQuery('scope', 'IN', scopes.slice(c, c + 100).join(','))
            store.setLimit(200)
            store.query()
            while (store.next()) {
                installed[store.getValue('scope')] = {
                    appId: store.getUniqueValue(),
                    name: store.getValue('name') || store.getValue('scope'),
                    version: store.getValue('version') || '',
                    category: this._category(store.getValue('products')),
                    storeDemo: this._storeHasDemo(store.getValue('demo_data')),
                }
            }
        }

        var rows = []
        var notInstalled = 0
        var missingScopes = []
        for (var i = 0; i < scopes.length; i++) {
            var s = scopes[i]
            var app = installed[s]
            if (!app) {
                notInstalled++
                missingScopes.push(s)
                continue
            }
            var target = targets[s]
            var cmp = this._cmpVersion(app.version, target)
            rows.push({
                appId: app.appId,
                name: app.name,
                scope: s,
                current: app.version,
                target: target,
                requestedVersion: '',
                category: app.category,
                state: !target ? 'unavailable' : cmp < 0 ? 'update' : cmp > 0 ? 'downgrade' : 'current',
                reason: !target
                    ? 'The suite does not specify a version for this application.'
                    : cmp > 0
                      ? 'Installed version is newer than the suite version; it will not be downgraded.'
                      : '',
                dependencies: '',
            })
        }

        /* The requested version must exist in sys_app_version for that app. */
        var ids = []
        for (var r = 0; r < rows.length; r++) if (rows[r].state === 'update') ids.push(rows[r].appId)
        var versions = {}
        for (var v = 0; v < ids.length; v += 100) {
            var av = new GlideRecord(this.APP_VERSION_TABLE)
            av.addQuery('source_app_id', 'IN', ids.slice(v, v + 100).join(','))
            av.setLimit(5000)
            av.query()
            while (av.next()) {
                var sid = String(av.getValue('source_app_id') || '')
                if (!versions[sid]) versions[sid] = []
                versions[sid].push({
                    version: av.getValue('version') || '',
                    blocked: this._bool(av, 'block_install'),
                    blockMessage: av.getValue('block_message') || '',
                    dependencies: av.getValue('dependencies') || '',
                })
            }
        }
        for (var u = 0; u < rows.length; u++) {
            var row = rows[u]
            if (row.state !== 'update') continue
            var match = this._matchVersion(versions[row.appId] || [], row.target)
            if (!match) {
                row.state = 'unavailable'
                row.reason =
                    'Version ' + row.target + ' is not available on this instance. Run Sync with Store or check the entitlement.'
                continue
            }
            if (match.blocked) {
                row.state = 'blocked'
                row.reason = match.blockMessage || 'Installation of version ' + match.version + ' is blocked.'
                continue
            }
            row.requestedVersion = match.version
            row.dependencies = match.dependencies
        }

        var order = { update: 0, unavailable: 1, blocked: 2, downgrade: 3, current: 4 }
        rows.sort(function (a, b) {
            if (order[a.state] !== order[b.state]) return order[a.state] - order[b.state]
            return a.name.toLowerCase() < b.name.toLowerCase() ? -1 : a.name.toLowerCase() > b.name.toLowerCase() ? 1 : 0
        })

        var counts = { members: scopes.length, installed: rows.length, notInstalled: notInstalled }
        for (var key in order) if (Object.prototype.hasOwnProperty.call(order, key)) counts[key] = 0
        for (var q = 0; q < rows.length; q++) counts[rows[q].state]++

        var blockReason = this._suiteBlockReason(suite)
        var alignCandidates = []
        var installedSuite = this._suiteInstalledVersion(suite.name)
        if (!blockReason && !counts.update) {
            /* Experimental "Align suite": every installed member already matches
               or exceeds the suite version (apps updated individually), so the
               platform never flipped sys_suite_config.installed. Offer a batch
               tagged gc_id:<suite> that installs ONE not-yet-installed member
               app (chosen by the user) at its suite version instead. */
            if (installedSuite && this._cmpVersion(suite.version, installedSuite) > 0) {
                alignCandidates = this._suiteAlignCandidates(missingScopes, targets)
                if (!alignCandidates.length)
                    blockReason =
                        'All installed member apps already match or exceed suite ' +
                        suite.version +
                        ', and no not-installed member app of the suite is available to tag the suite install. The suite will be registered with the next suite version that contains an update.'
            } else blockReason = 'No installed member application of this suite needs an update.'
        }

        /* Demo data at the suite version: ONE batched sys_app_version read for
           every member row and align candidate (keys = sys_store_app sys_id =
           sys_app_version.source_app_id). Installed rows also fall back to the
           sys_store_app demo_data flag, like the wizard does. */
        var demoTargets = {}
        for (var dm = 0; dm < rows.length; dm++) {
            var demoVersion = rows[dm].requestedVersion || rows[dm].target
            if (rows[dm].appId && demoVersion) demoTargets[rows[dm].appId] = demoVersion
        }
        for (var dc = 0; dc < alignCandidates.length; dc++)
            if (alignCandidates[dc].appId && !demoTargets[alignCandidates[dc].appId])
                demoTargets[alignCandidates[dc].appId] = alignCandidates[dc].version
        var shipped = this._versionsWithDemo(demoTargets)
        for (var dr = 0; dr < rows.length; dr++) {
            var inst = installed[rows[dr].scope]
            rows[dr].hasDemoData = Boolean(shipped[rows[dr].appId] || (inst && inst.storeDemo))
        }
        for (var da = 0; da < alignCandidates.length; da++)
            alignCandidates[da].hasDemoData = Boolean(shipped[alignCandidates[da].appId])

        return {
            suite: suite,
            rows: rows,
            counts: counts,
            blockReason: blockReason,
            alignOnly: alignCandidates.length > 0,
            alignCandidates: alignCandidates,
            installedVersion: installedSuite,
        }
    },

    /** Highest installed version of a suite name ('' when none is installed). */
    _suiteInstalledVersion: function (name) {
        var best = ''
        if (!name) return best
        var gr = new GlideRecord(this.SUITE_TABLE)
        gr.addQuery('name', name)
        gr.addQuery('installed', true)
        gr.setLimit(50)
        gr.query()
        while (gr.next()) {
            var version = gr.getValue('version') || ''
            if (!best || this._cmpVersion(version, best) > 0) best = version
        }
        return best
    },

    ALIGN_CANDIDATE_CAP: 300,

    /**
     * Align candidates: suite members whose scope is NOT installed/active on
     * the instance and whose suite version exists in sys_app_version (exact,
     * or newest build of a -SNAPSHOT suite version) without block_install.
     * Each: { appId (sys_app_version.source_app_id), scope, name, version,
     * dependencies (target manifest, for the native resolver) }. Sorted by
     * name, capped at ALIGN_CANDIDATE_CAP.
     */
    _suiteAlignCandidates: function (missingScopes, targets) {
        var out = []
        if (!missingScopes || !missingScopes.length) return out
        var byScope = {}
        for (var c = 0; c < missingScopes.length; c += 100) {
            try {
                var chunk = missingScopes.slice(c, c + 100)
                /* Narrow to the suite versions when the chunk has no -SNAPSHOT
                   target (those need every build of the base version). */
                var versionsIn = []
                var anySnapshot = false
                for (var t = 0; t < chunk.length; t++) {
                    var tv = targets[chunk[t]]
                    if (!tv) continue
                    if (/snapshot/i.test(tv)) anySnapshot = true
                    else if (versionsIn.indexOf(tv) < 0) versionsIn.push(tv)
                }
                var av = new GlideRecord(this.APP_VERSION_TABLE)
                av.addQuery('scope', 'IN', chunk.join(','))
                if (!anySnapshot && versionsIn.length) av.addQuery('version', 'IN', versionsIn.join(','))
                av.setLimit(10000)
                av.query()
                while (av.next()) {
                    if (this._bool(av, 'block_install')) continue
                    var appId = this._sysId(av.getValue('source_app_id'))
                    if (!appId) continue
                    var scope = String(av.getValue('scope') || '')
                    if (!byScope[scope]) byScope[scope] = []
                    byScope[scope].push({
                        appId: appId,
                        version: av.getValue('version') || '',
                        name: av.getValue('name') || av.getValue('title') || scope,
                        dependencies: av.getValue('dependencies') || '',
                    })
                }
            } catch (e) {
                gs.warn(this.LOG + '_suiteAlignCandidates sys_app_version: ' + e)
            }
        }
        for (var i = 0; i < missingScopes.length; i++) {
            var s = missingScopes[i]
            var target = targets[s]
            if (!target || !byScope[s]) continue
            var match = this._matchVersion(byScope[s], target)
            if (!match) continue
            out.push({
                appId: match.appId,
                scope: s,
                name: match.name,
                version: match.version,
                dependencies: match.dependencies,
            })
        }
        out.sort(function (a, b) {
            var x = String(a.name || '').toLowerCase()
            var y = String(b.name || '').toLowerCase()
            return x < y ? -1 : x > y ? 1 : 0
        })
        return out.slice(0, this.ALIGN_CANDIDATE_CAP)
    },

    /** Exact version match, or the newest build of a -SNAPSHOT suite version. */
    _matchVersion: function (list, target) {
        var snapshot = /snapshot/i.test(target)
        var base = snapshot ? String(target).replace(/[.\-]?snapshot.*$/i, '') : ''
        var best = null
        for (var i = 0; i < list.length; i++) {
            var version = String(list[i].version || '')
            if (version === target) return list[i]
            if (snapshot && base && version.indexOf(base) === 0)
                if (!best || this._cmpVersion(version, best.version) > 0) best = list[i]
        }
        return best
    },

    /** Parses the client-forwarded native dependency list: [{ id, version }]. */
    _suiteDepList: function (raw) {
        var out = []
        if (!raw) return out
        var parsed = null
        try {
            parsed = JSON.parse(String(raw))
        } catch (e) {
            return out
        }
        if (!parsed || !parsed.length) return out
        var seen = {}
        for (var i = 0; i < parsed.length && out.length < this.SUITE_DEP_CAP; i++) {
            var item = parsed[i] || {}
            var id = this._sysId(item.id)
            var version = String(item.version || '').trim()
            if (!id || seen[id] || !/^[0-9A-Za-z._\-]{1,40}$/.test(version)) continue
            seen[id] = true
            out.push({ id: id, version: version })
        }
        return out
    },

    /**
     * Re-validates one dependency against sys_app_version. Returns null when
     * the installed version already satisfies it, { reason } when it cannot be
     * installed, otherwise the row/package description.
     */
    _suiteDepCheck: function (dep) {
        var current = ''
        var store = new GlideRecord(this.STORE_TABLE)
        if (store.get(dep.id) && this._bool(store, 'active')) current = store.getValue('version') || ''
        if (current && this._cmpVersion(current, dep.version) >= 0) return null

        var av = new GlideRecord(this.APP_VERSION_TABLE)
        av.addQuery('source_app_id', dep.id)
        av.addQuery('version', dep.version)
        av.setLimit(1)
        av.query()
        if (!av.next())
            return {
                name: current ? store.getValue('name') || dep.id : dep.id,
                reason: 'Dependency version ' + dep.version + ' is not available on this instance.',
            }
        var name = av.getValue('name') || av.getValue('scope') || dep.id
        if (this._bool(av, 'block_install'))
            return { name: name, reason: av.getValue('block_message') || 'Installation of version ' + dep.version + ' is blocked.' }
        return {
            id: dep.id,
            name: name,
            scope: av.getValue('scope') || '',
            current: current,
            target: dep.version,
            category: '',
            role: 'dependency',
            reason: '',
            /* Demo data at the requested version (same row, no extra query); installed record as fallback. */
            hasDemoData:
                String(av.getValue('demo_data') || '') === 'has_demo_data' ||
                Boolean(current && this._storeHasDemo(store.getValue('demo_data'))),
        }
    },

    _isSuiteRow: function (gr) {
        return String(gr.getValue('u_dependency_snapshot') || '').indexOf('"gc_id"') > -1
    },

    /* ------------------------------------------------------------------ *
     * Experimental "Align suite"
     *
     * When a newer suite exists but every installed member already matches or
     * exceeds it, the platform only marks the suite installed when a batch
     * install plan whose notes are exactly "gc_id:<sys_suite_config sys_id>"
     * completes (script action "Update suite app install status"). An align
     * batch installs ONE suite member app that is not installed yet (chosen
     * by the user from plan.alignCandidates) at its suite version, plus any
     * missing dependencies, tagged with the suite. The anchor row succeeds
     * only when the app is installed at that version AND
     * sys_suite_config.installed flipped to true.
     * ------------------------------------------------------------------ */

    BATCH_PLAN_TABLE: 'sys_batch_install_plan',
    BATCH_DONE_STATES: 'installed,partial_install,failed,invalid,rolled_back',
    BATCH_OK_STATES: 'installed,partial_install',

    /**
     * Builds the align batch: missing dependencies first, then the chosen
     * not-installed suite member (sysparm_align_app). `out` is the
     * createSuiteBatch result shell. Everything is re-validated against the
     * freshly computed plan; nothing but the candidate id comes from the client.
     * loadDemoData (opt-in): demo data is requested per package only when that
     * app's target version ships it (candidate / dependency hasDemoData).
     */
    _createAlignBatch: function (suiteId, plan, out, loadDemoData) {
        if (!plan.alignOnly || !plan.alignCandidates || !plan.alignCandidates.length) {
            out.error =
                plan.counts && plan.counts.update
                    ? 'Some member applications still need an update; use Update suite instead of Align suite.'
                    : 'Align suite is not available: the suite is not newer than the installed one or no not-installed member application can tag the suite install.'
            return out
        }
        var alignId = this._sysId(this._param('align_app'))
        if (!alignId) {
            out.error = 'Choose the suite member application to install for Align suite.'
            return out
        }
        var align = null
        for (var a = 0; a < plan.alignCandidates.length; a++)
            if (plan.alignCandidates[a].appId === alignId) {
                align = plan.alignCandidates[a]
                break
            }
        if (!align) {
            out.error =
                'The chosen application is no longer available for Align suite (already installed, version not available or blocked). Refresh the suites and try again.'
            return out
        }
        var busy = this._busyAppIds()
        if (busy[align.appId]) {
            out.error = align.name + ' is already being installed in an open batch row.'
            return out
        }

        /* Dependencies: same server-side re-check as the normal suite batch. */
        var deps = []
        var taken = {}
        taken[align.appId] = true
        var requested = this._suiteDepList(this._param('dependencies'))
        for (var d = 0; d < requested.length; d++) {
            var dep = requested[d]
            if (taken[dep.id]) continue
            var resolved = this._suiteDepCheck(dep)
            if (!resolved) continue /* already satisfied on the instance */
            if (resolved.reason) {
                out.skipped.push({ appId: dep.id, name: resolved.name, reason: resolved.reason })
                continue
            }
            if (busy[dep.id]) {
                out.skipped.push({ appId: dep.id, name: resolved.name, reason: 'Already being installed in an open batch row.' })
                continue
            }
            taken[dep.id] = true
            deps.push(resolved)
        }

        var sessionId = this._guid()
        var user = gs.getUserID()
        var category = this._truncate('AI Suite align ' + plan.suite.name + ' ' + plan.suite.version, 100)
        var self = this
        var insertRow = function (item, demo) {
            var log = new GlideRecord(self.LOG_TABLE)
            log.initialize()
            log.setValue('u_app_name', item.name)
            log.setValue('u_app_scope', item.scope)
            log.setValue('u_store_app_id', item.id)
            log.setValue('u_product_category', category)
            log.setValue('u_previous_version', item.current)
            log.setValue('u_target_version', item.target)
            log.setValue('u_status', 'queued')
            log.setValue('u_percent_complete', 0)
            log.setValue('u_session_id', sessionId)
            log.setValue('u_triggered_by', user)
            log.setValue('u_error_message', 'Queued for the suite align batch (' + demo.note + ').')
            log.setValue(
                'u_dependency_snapshot',
                self._truncate(
                    JSON.stringify({
                        gc_id: suiteId,
                        suite: plan.suite.name,
                        suite_version: plan.suite.version,
                        installed_suite_version: plan.installedVersion || '',
                        role: item.role,
                        demo_data: demo.flag,
                    }),
                    4000
                )
            )
            return log.insert()
        }

        /* Anchor row first so a failed insert leaves nothing behind. */
        var anchor = {
            id: align.appId,
            name: align.name,
            scope: align.scope,
            current: '',
            target: String(align.version),
            role: 'align',
            hasDemoData: Boolean(align.hasDemoData),
        }
        var anchorDemo = this._suiteDemo(loadDemoData, anchor.hasDemoData)
        var anchorRowId = insertRow(anchor, anchorDemo)
        if (!anchorRowId) {
            out.error = 'Could not create the install-log row for the align batch.'
            return out
        }

        var packages = []
        for (var k = 0; k < deps.length && out.rows.length < this.ROW_CAP - 1; k++) {
            var item = deps[k]
            var demo = this._suiteDemo(loadDemoData, item.hasDemoData)
            var rowId = insertRow(item, demo)
            if (!rowId) {
                out.skipped.push({ appId: item.id, name: item.name, reason: 'Could not create the install-log row.' })
                continue
            }
            out.rows.push({
                rowId: rowId,
                appId: item.id,
                name: item.name,
                scope: item.scope,
                current: item.current,
                target: item.target,
                role: 'dependency',
                hasDemoData: Boolean(item.hasDemoData),
                demoData: demo.use,
            })
            packages.push({
                id: item.id,
                type: 'application',
                requested_version: String(item.target),
                load_demo_data: demo.use,
                notes: 'Dependency: ' + item.name,
            })
        }
        out.rows.push({
            rowId: anchorRowId,
            appId: anchor.id,
            name: anchor.name,
            scope: anchor.scope,
            current: '',
            target: anchor.target,
            role: 'align',
            hasDemoData: anchor.hasDemoData,
            demoData: anchorDemo.use,
        })
        packages.push({
            id: anchor.id,
            type: 'application',
            requested_version: anchor.target,
            load_demo_data: anchorDemo.use,
            notes: 'Parent Application: ' + anchor.name,
        })

        out.sessionId = sessionId
        out.payload = {
            install_plan: {
                packages: packages,
                product_id: anchor.id,
                name: 'Suite Align for ' + anchor.name + ' ' + plan.suite.version,
                notes: 'gc_id:' + suiteId,
            },
            type: 'application',
        }
        return out
    },

    _rowSnapshot: function (gr) {
        try {
            var parsed = JSON.parse(String(gr.getValue('u_dependency_snapshot') || ''))
            return parsed && typeof parsed === 'object' ? parsed : null
        } catch (e) {
            return null
        }
    },

    _isAlignRow: function (gr) {
        var snap = this._rowSnapshot(gr)
        return Boolean(snap && snap.role === 'align' && this._sysId(snap.gc_id))
    },

    _suiteIsInstalled: function (suiteId) {
        try {
            var cfg = new GlideRecord(this.SUITE_TABLE)
            return cfg.get(suiteId) ? this._bool(cfg, 'installed') : false
        } catch (e) {
            gs.warn(this.LOG + '_suiteIsInstalled: ' + e)
            return false
        }
    },

    /** Newest batch install plan tagged gc_id:<suiteId> created since the row was created. */
    _alignBatchPlan: function (suiteId, since) {
        try {
            var bp = new GlideRecord(this.BATCH_PLAN_TABLE)
            bp.addQuery('notes', 'gc_id:' + suiteId)
            if (since) bp.addQuery('sys_created_on', '>=', since)
            bp.orderByDesc('sys_created_on')
            bp.setLimit(1)
            bp.query()
            if (bp.next())
                return {
                    sysId: bp.getUniqueValue(),
                    state: String(bp.getValue('state') || ''),
                    updated: bp.getValue('sys_updated_on') || '',
                }
        } catch (e) {
            gs.warn(this.LOG + 'sys_batch_install_plan unreadable: ' + e)
        }
        return null
    },

    /** Installed version of an ACTIVE sys_store_app with this scope ('' when not installed). */
    _activeVersion: function (scope) {
        var app = this._storeByScope(scope)
        return app && this._bool(app, 'active') ? app.getValue('version') || '' : ''
    },

    /**
     * Align anchor rows: complete only when (a) the chosen app is installed
     * and active at the target version AND (b) sys_suite_config[gc_id].installed
     * is true. Dependency rows of an align batch reconcile like normal rows.
     */
    _reconcileAlignRow: function (gr) {
        var status = gr.getValue('u_status') || 'queued'
        var snap = this._rowSnapshot(gr) || {}
        var suiteId = this._sysId(snap.gc_id)
        var suiteVersion = String(snap.suite_version || '')
        var suiteLabel = (snap.suite || 'the suite') + ' ' + suiteVersion
        var progressId = this._sysId(gr.getValue('u_progress_id'))
        var name = gr.getValue('u_app_name') || gr.getValue('u_app_scope') || 'the application'
        var target = gr.getValue('u_target_version') || ''
        var installedVersion = this._activeVersion(gr.getValue('u_app_scope') || '')
        var appInstalled = Boolean(target && installedVersion && installedVersion === target)
        var suiteOk = this._suiteIsInstalled(suiteId)

        if (appInstalled && suiteOk)
            return this._finish(
                gr,
                'complete',
                100,
                'Installed ' + name + ' ' + target + '; the platform registered ' + suiteLabel + ' as installed.'
            )

        /* Not launched yet: same queued / stale handling as every other row. */
        if (status === 'queued' && !progressId) {
            if (!this._queuedIsStale(gr)) return status
            return this._finish(gr, 'failed', 0, 'Timed out waiting for the align batch to be launched.')
        }

        var tracker = progressId ? this._readTracker(progressId) : null
        var batch = this._alignBatchPlan(suiteId, gr.getValue('sys_created_on') || '')
        var batchState = batch ? batch.state : ''
        var batchDone = batch ? this.BATCH_DONE_STATES.split(',').indexOf(batchState) > -1 : false
        var trackerDone = tracker ? tracker.state !== 'running' : false
        var detail =
            (batchState || (tracker ? tracker.state : 'unknown')) + '/' + (tracker && tracker.message ? tracker.message : 'no message')

        if (!batchDone && !trackerDone) {
            if (this._isStale(gr))
                return this._finish(
                    gr,
                    'failed',
                    tracker ? tracker.percent : this._int(gr.getValue('u_percent_complete')),
                    'Align batch did not finish within ' +
                        Math.round(this._staleMs(gr) / 3600000) +
                        ' hours (batch state: ' +
                        detail +
                        ').'
                )
            if (tracker) return this._progress(gr, tracker)
            return status
        }

        var okBatch = batch
            ? this.BATCH_OK_STATES.split(',').indexOf(batchState) > -1
            : Boolean(tracker && tracker.state === 'success')
        var trackerFailed = tracker && (tracker.state === 'failed' || tracker.state === 'cancelled')

        /* Batch failed (plan in a failed state, or tracker failed with no OK plan). */
        if ((batchDone && !okBatch) || (!okBatch && trackerFailed)) {
            if (tracker && tracker.state === 'cancelled' && !batchDone)
                return this._finish(gr, 'cancelled', tracker.percent, tracker.message || 'The align batch was cancelled.')
            return this._finish(
                gr,
                'failed',
                tracker ? tracker.percent : 0,
                'The align batch failed' +
                    (tracker && tracker.message ? ': ' + tracker.message : '') +
                    ' (batch state: ' +
                    detail +
                    ').'
            )
        }

        /* Batch finished OK (or the tracker ended before the plan state caught
           up). The store record and the suite flag (event-driven script
           action) may lag; give them the GRACE_MS window. */
        var lastChange = (batch && batch.updated) || (tracker && tracker.updated) || ''
        if (this._msSince(lastChange) < this.GRACE_MS)
            return this._progress(
                gr,
                tracker || { percent: 99, message: 'Batch finished; waiting for the platform to register the suite.' }
            )

        if (appInstalled)
            return this._finish(
                gr,
                'failed',
                tracker ? tracker.percent : 99,
                'App ' + name + ' ' + target + ' was installed, but the platform did not register suite ' + suiteVersion + ' (batch state: ' + detail + ').'
            )
        return this._finish(
            gr,
            'failed',
            tracker ? tracker.percent : 0,
            'The align batch finished but ' +
                name +
                ' is ' +
                (installedVersion ? 'on ' + installedVersion : 'not installed') +
                ' instead of ' +
                (target || 'the target version') +
                (suiteOk ? '' : ', and the platform did not register suite ' + suiteVersion) +
                ' (batch state: ' +
                detail +
                ').'
        )
    },

    /* ------------------------------------------------------------------ *
     * Reconciliation
     * ------------------------------------------------------------------ */

    _reconcile: function (sessionId) {
        var summary = { scanned: 0, complete: 0, failed: 0, cancelled: 0, open: 0 }
        var gr = new GlideRecord(this.LOG_TABLE)
        gr.addEncodedQuery('u_statusIN' + this.OPEN_STATUSES)
        if (sessionId) gr.addQuery('u_session_id', sessionId)
        gr.orderBy('sys_created_on')
        gr.setLimit(this.ROW_CAP * 4)
        gr.query()
        while (gr.next()) {
            summary.scanned++
            var status = ''
            try {
                status = this._reconcileRow(gr)
            } catch (e) {
                gs.error(this.LOG + 'reconcile row ' + gr.getUniqueValue() + ': ' + e)
            }
            if (status === 'complete') summary.complete++
            else if (status === 'failed') summary.failed++
            else if (status === 'cancelled') summary.cancelled++
            else summary.open++
        }
        return summary
    },

    /**
     * CRITICAL RULE: a row is complete only when sys_store_app.version actually
     * reached u_target_version. A tracker that reports success without a version
     * change is a failure, named after the version the app stayed on.
     */
    _reconcileRow: function (gr) {
        /* Align anchor rows also need the suite flag; dependency rows of an align batch fall through. */
        if (this._isAlignRow(gr)) return this._reconcileAlignRow(gr)
        var status = gr.getValue('u_status') || 'queued'
        var scope = gr.getValue('u_app_scope') || ''
        var target = gr.getValue('u_target_version') || ''
        var progressId = this._sysId(gr.getValue('u_progress_id'))
        var installed = this._installedVersion(scope)
        var label = scope || gr.getValue('u_app_name') || 'the application'

        if (target && installed && installed === target)
            return this._finish(gr, 'complete', 100, 'Installed ' + target + '.')

        var tracker = progressId ? this._readTracker(progressId) : null

        if (!tracker) {
            /* A never-launched queued row in a sequential (demo data) batch may
               legitimately wait a long time behind earlier rows, so it only
               times out after STALE_MS without ANY activity in its batch. */
            var stale = status === 'queued' && !progressId ? this._queuedIsStale(gr) : this._isStale(gr)
            if (!stale) return status
            if (status === 'queued')
                return this._finish(gr, 'failed', 0, 'Timed out waiting for an install worker to be attached.')
            return this._finish(
                gr,
                'failed',
                this._int(gr.getValue('u_percent_complete')),
                'Install tracker ' +
                    (progressId || 'unknown') +
                    ' is no longer available and ' +
                    label +
                    ' is still on ' +
                    (installed || 'an unknown version') +
                    ' instead of ' +
                    (target || 'the target version') +
                    '.'
            )
        }

        if (tracker.state === 'running') {
            if (this._isStale(gr))
                return this._finish(
                    gr,
                    'failed',
                    tracker.percent,
                    'Install did not finish within ' +
                        Math.round(this._staleMs(gr) / 3600000) +
                        ' hours; last reported progress ' +
                        tracker.percent +
                        '%' +
                        (tracker.message ? ' (' + tracker.message + ')' : '') +
                        '.'
                )
            return this._progress(gr, tracker)
        }

        if (tracker.state === 'cancelled')
            return this._finish(gr, 'cancelled', tracker.percent, tracker.message || 'Install was cancelled.')

        if (tracker.state === 'failed')
            return this._finish(gr, 'failed', tracker.percent, tracker.message || 'The install worker reported a failure.')

        /* tracker says success, but the installed version did not reach target.
           Allow a short grace window for the store record to catch up. */
        if (this._msSince(tracker.updated) < this.GRACE_MS) return this._progress(gr, tracker)

        return this._finish(
            gr,
            'failed',
            tracker.percent,
            'The platform reported a successful install but ' +
                label +
                ' is still on ' +
                (installed || 'an unknown version') +
                ' instead of ' +
                (target || 'the target version') +
                '.'
        )
    },

    _progress: function (gr, tracker) {
        var percent = Math.max(this._int(gr.getValue('u_percent_complete')), tracker.percent)
        var message = this._truncate(tracker.message || '', 1000)
        var changed = false
        if (gr.getValue('u_status') !== 'in_progress') {
            gr.setValue('u_status', 'in_progress')
            changed = true
        }
        if (this._int(gr.getValue('u_percent_complete')) !== percent) {
            gr.setValue('u_percent_complete', percent)
            changed = true
        }
        if (message && (gr.getValue('u_error_message') || '') !== message) {
            gr.setValue('u_error_message', message)
            changed = true
        }
        if (!gr.getValue('u_started_at')) {
            gr.setValue('u_started_at', this._nowString())
            changed = true
        }
        if (changed) gr.update()
        return 'in_progress'
    },

    _finish: function (gr, status, percent, message) {
        gr.setValue('u_status', status)
        gr.setValue('u_percent_complete', status === 'complete' ? 100 : this._int(percent))
        gr.setValue('u_error_message', this._truncate(message || '', 1000))
        if (!gr.getValue('u_completed_at')) gr.setValue('u_completed_at', this._nowString())
        gr.update()
        return status
    },

    /** sys_progress_worker first, sys_execution_tracker as fallback. */
    _readTracker: function (progressId) {
        try {
            var worker = new GlideRecord(this.WORKER_TABLE)
            if (worker.get(progressId)) {
                var state = String(worker.getValue('state') || '').toLowerCase()
                var code = String(worker.getValue('state_code') || '').toLowerCase()
                var mapped = 'running'
                if (state === 'cancelled' || code === 'cancelled') mapped = 'cancelled'
                else if (state === 'complete') mapped = code === 'error' ? 'failed' : 'success'
                return {
                    source: this.WORKER_TABLE,
                    state: mapped,
                    percent: mapped === 'success' ? 100 : 0,
                    message:
                        worker.getValue('error_message') ||
                        worker.getValue('message') ||
                        worker.getValue('output_summary') ||
                        '',
                    updated: worker.getValue('sys_updated_on') || '',
                }
            }
        } catch (e) {
            gs.warn(this.LOG + 'sys_progress_worker unreadable: ' + e)
        }
        try {
            var tracker = new GlideRecord(this.TRACKER_TABLE)
            if (tracker.get(progressId)) {
                /* state: 0 Pending, 1 Running, 2 Successful, 3 Failed, 4 Cancelled */
                var raw = String(tracker.getValue('state') || '')
                var mapped2 = raw === '2' ? 'success' : raw === '3' ? 'failed' : raw === '4' ? 'cancelled' : 'running'
                return {
                    source: this.TRACKER_TABLE,
                    state: mapped2,
                    percent: this._int(tracker.getValue('percent_complete')),
                    message: tracker.getValue('message') || tracker.getValue('detail_message') || '',
                    updated: tracker.getValue('sys_updated_on') || '',
                }
            }
        } catch (e2) {
            gs.warn(this.LOG + 'sys_execution_tracker unreadable: ' + e2)
        }
        return null
    },

    _isStale: function (gr) {
        var base = gr.getValue('u_started_at') || gr.getValue('sys_created_on') || ''
        return this._msSince(base) > this._staleMs(gr)
    },

    /* Suite rows share one batch tracker for the whole suite, so they get a longer window. */
    _staleMs: function (gr) {
        return this._isSuiteRow(gr) ? this.SUITE_STALE_MS : this.STALE_MS
    },

    /* Queued row: stale only when neither it nor any row of its batch changed for STALE_MS. */
    _queuedIsStale: function (gr) {
        if (this._msSince(gr.getValue('sys_updated_on') || gr.getValue('sys_created_on')) <= this.STALE_MS) return false
        var sessionId = gr.getValue('u_session_id') || ''
        if (!sessionId) return true
        try {
            var last = new GlideRecord(this.LOG_TABLE)
            last.addQuery('u_session_id', sessionId)
            last.orderByDesc('sys_updated_on')
            last.setLimit(1)
            last.query()
            if (last.next()) return this._msSince(last.getValue('sys_updated_on')) > this.STALE_MS
        } catch (e) {
            gs.warn(this.LOG + '_queuedIsStale: ' + e)
        }
        return true
    },

    _msSince: function (dateTime) {
        if (!dateTime) return 0
        try {
            var then = new GlideDateTime(dateTime)
            var now = new GlideDateTime()
            return now.getNumericValue() - then.getNumericValue()
        } catch (e) {
            return 0
        }
    },

    /* ------------------------------------------------------------------ *
     * Small shared helpers
     * ------------------------------------------------------------------ */

    _storeByScope: function (scope) {
        if (!this._isScope(scope)) return null
        try {
            var gr = new GlideRecord(this.STORE_TABLE)
            if (gr.get('scope', scope)) return gr
        } catch (e) {
            gs.warn(this.LOG + 'sys_store_app unreadable for ' + scope + ': ' + e)
        }
        return null
    },

    _installedVersion: function (scope) {
        var app = this._storeByScope(scope)
        return app ? app.getValue('version') || '' : ''
    },

    _busyAppIds: function () {
        var busy = {}
        try {
            var gr = new GlideRecord(this.LOG_TABLE)
            gr.addEncodedQuery('u_statusIN' + this.OPEN_STATUSES)
            gr.setLimit(this.ROW_CAP * 4)
            gr.query()
            while (gr.next()) {
                var id = gr.getValue('u_store_app_id')
                if (id) busy[id] = true
            }
        } catch (e) {
            gs.warn(this.LOG + '_busyAppIds: ' + e)
        }
        return busy
    },

    _firstSession: function (encodedQuery) {
        try {
            var gr = new GlideRecord(this.LOG_TABLE)
            gr.addEncodedQuery(encodedQuery)
            gr.orderByDesc('sys_created_on')
            gr.setLimit(1)
            gr.query()
            if (gr.next()) return gr.getValue('u_session_id') || ''
        } catch (e) {
            gs.warn(this.LOG + '_firstSession: ' + e)
        }
        return ''
    },

    /* scope -> installed version map stored on the row for later diagnostics */
    _snapshot: function (scope, current) {
        var map = {}
        map[scope] = current
        try {
            var pairs = this._depPairs(scope)
            for (var i = 0; i < pairs.length; i++) {
                var dep = this._storeByScope(pairs[i].scope)
                map[pairs[i].scope] = dep ? dep.getValue('version') || '' : ''
            }
        } catch (e) {
            gs.warn(this.LOG + '_snapshot: ' + e)
        }
        return this._truncate(JSON.stringify(map), 4000)
    },

    _category: function (products) {
        if (!products) return ''
        try {
            var parsed = JSON.parse(products)
            if (parsed && parsed.length && parsed[0] && parsed[0].productFamily) return String(parsed[0].productFamily)
        } catch (e) {
            /* products is free-form JSON; an unparsable value is not an error */
        }
        return ''
    },

    _bool: function (gr, field) {
        var value = gr.getValue(field)
        return value === '1' || value === 'true'
    },

    _int: function (value) {
        var parsed = parseInt(value, 10)
        return isNaN(parsed) ? 0 : parsed
    },

    _truncate: function (text, max) {
        var value = text === null || text === undefined ? '' : String(text)
        return value.length > max ? value.substring(0, max) : value
    },

    _nowString: function () {
        return new GlideDateTime().getValue()
    },

    _guid: function () {
        var id = ''
        try {
            id = String(gs.generateGUID() || '')
                .replace(/[^0-9a-f]/gi, '')
                .toLowerCase()
        } catch (e) {
            id = ''
        }
        while (id.length < 32) id += Math.floor(Math.random() * 16).toString(16)
        return id.substring(0, 32)
    },

    type: 'PluginUpdaterAjax',
})
