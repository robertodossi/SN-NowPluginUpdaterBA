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

/*
 * NPURemoteRecord — read-only GlideRecord look-alike backed by the REMOTE
 * target's Table API (raw values, no reference links). Implements only the
 * subset PluginUpdaterAjax uses on platform tables: addQuery (=, !=, IN,
 * STARTSWITH, CONTAINS, >=, <=, >, <) with addOrCondition, addEncodedQuery,
 * orderBy / orderByDesc, setLimit, query, next, hasNext, get(id) /
 * get(field, value), getValue (string or null), getUniqueValue, getRowCount.
 * Transport / auth errors throw, like an unreadable table would.
 * Date-time comparisons (>=, <=, >, <) are applied on the raw UTC values
 * after the fetch (single page, the callers order by that date descending).
 * sys_store_app is the exception: it is NOT read through the Table API (its
 * ws_access is false by default -> HTTP 403) but from the App Manager API
 * (PluginUpdaterAjax._storeAppRows), filtered / sorted in memory.
 */
function NPURemoteRecord(ajax, table) {
    this._ajax = ajax
    this._table = table
    this._parts = []
    this._filters = []
    this._orders = []
    this._limit = 0
    this._rows = []
    this._index = -1
    this._row = null
}

NPURemoteRecord.OPS = {
    '=': '=',
    '!=': '!=',
    IN: 'IN',
    STARTSWITH: 'STARTSWITH',
    CONTAINS: 'LIKE',
    '>=': '>=',
    '<=': '<=',
    '>': '>',
    '<': '<',
}
NPURemoteRecord.DATE_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/

NPURemoteRecord.prototype = {
    _args: function (args) {
        return args.length >= 3 ? [args[0], String(args[1]), args[2]] : [args[0], '=', args[1]]
    },

    _segment: function (field, op, value) {
        var o = NPURemoteRecord.OPS[String(op).toUpperCase()]
        if (!o) throw new Error('Unsupported remote query operator: ' + op)
        if (!/^[A-Za-z0-9_.]{1,80}$/.test(String(field || ''))) throw new Error('Invalid remote query field: ' + field)
        var v = value === null || value === undefined ? '' : String(value)
        return field + o + v.replace(/\^/g, '^^')
    },

    addQuery: function () {
        var a = this._args(arguments)
        var op = a[1].toUpperCase()
        var v = a[2] === null || a[2] === undefined ? '' : String(a[2])
        if ((op === '>=' || op === '<=' || op === '>' || op === '<') && NPURemoteRecord.DATE_RE.test(v)) {
            if (!/^[A-Za-z0-9_]{1,80}$/.test(String(a[0] || ''))) throw new Error('Invalid remote query field: ' + a[0])
            this._filters.push({ field: String(a[0]), op: op, value: v })
            return new NPURemoteCondition(this, -1)
        }
        this._parts.push(this._segment(a[0], op, v))
        return new NPURemoteCondition(this, this._parts.length - 1)
    },

    addEncodedQuery: function (query) {
        if (query) this._parts.push(String(query))
    },

    orderBy: function (field) {
        this._orders.push('ORDERBY' + field)
    },

    orderByDesc: function (field) {
        this._orders.push('ORDERBYDESC' + field)
    },

    setLimit: function (limit) {
        var n = parseInt(limit, 10)
        this._limit = isNaN(n) || n < 0 ? 0 : n
    },

    _encoded: function () {
        return this._parts.concat(this._orders).join('^')
    },

    _match: function (row) {
        for (var i = 0; i < this._filters.length; i++) {
            var f = this._filters[i]
            var v = this._ajax._restValue(row[f.field])
            if (!v) return false
            if (f.op === '>=' && !(v >= f.value)) return false
            if (f.op === '<=' && !(v <= f.value)) return false
            if (f.op === '>' && !(v > f.value)) return false
            if (f.op === '<' && !(v < f.value)) return false
        }
        return true
    },

    query: function () {
        if (this._table === this._ajax.STORE_TABLE) {
            /* sys_store_app: not readable through the remote Table API (ws_access=false
               by default) -> in-memory evaluation over the App Manager dataset. */
            var all = this._ajax._storeAppQuery(this._parts, this._orders, this._limit)
            var kept = []
            for (var s = 0; s < all.length; s++) if (this._match(all[s])) kept.push(all[s])
            this._rows = kept
            this._index = -1
            this._row = null
            return
        }
        var cap = this._limit > 0 ? this._limit : this._ajax.REMOTE_ROW_CAP
        var page = this._ajax.REMOTE_PAGE_SIZE
        var q = this._encoded()
        var rows = []
        var offset = 0
        while (rows.length < cap) {
            var size = Math.min(page, cap - rows.length)
            var batch = this._ajax._restTable(this._table, q, '', size, offset)
            for (var i = 0; i < batch.length; i++) if (this._match(batch[i])) rows.push(batch[i])
            /* Date filters: one page only (newest-first prefix, see header). */
            if (this._filters.length || batch.length < size) break
            offset += batch.length
        }
        this._rows = rows
        this._index = -1
        this._row = null
    },

    next: function () {
        this._index++
        if (this._index < this._rows.length) {
            this._row = this._rows[this._index]
            return true
        }
        this._row = null
        return false
    },

    hasNext: function () {
        return this._index + 1 < this._rows.length
    },

    getRowCount: function () {
        return this._rows.length
    },

    get: function (a, b) {
        var field = arguments.length >= 2 ? a : 'sys_id'
        var value = arguments.length >= 2 ? b : a
        if (value === null || value === undefined || String(value) === '') return false
        this._parts = [this._segment(field, '=', value)]
        this._filters = []
        this._orders = []
        this._limit = 1
        this.query()
        return this.next()
    },

    getValue: function (field) {
        if (!this._row) return null
        if (field === 'dependencies' && this._table === this._ajax.STORE_TABLE && this._row.dependencies === undefined)
            this._row.dependencies = this._ajax._storeAppDependencies(this._row)
        var v = this._ajax._restValue(this._row[field])
        return v === '' ? null : v
    },

    getUniqueValue: function () {
        return this.getValue('sys_id')
    },
}

/** Returned by NPURemoteRecord.addQuery; addOrCondition builds ^OR segments. */
function NPURemoteCondition(record, index) {
    this._record = record
    this._index = index
}

NPURemoteCondition.prototype = {
    addOrCondition: function () {
        if (this._index < 0) throw new Error('addOrCondition is not supported on a date comparison (remote).')
        var a = this._record._args(arguments)
        this._record._parts[this._index] += '^OR' + this._record._segment(a[0], a[1], a[2])
        return this
    },
}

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
    PROPERTY_TABLE: 'sys_properties',

    /* Saved remote target instances (always read LOCALLY). */
    INSTANCE_TABLE: 'x_snc_now_plugin_u_instance',
    REMOTE_PAGE_SIZE: 1000,
    REMOTE_ROW_CAP: 10000 /* hard cap for remote queries without setLimit */,
    REST_TIMEOUT_MS: 60000,
    REST_LONG_TIMEOUT_MS: 120000,
    /* Remote sys_store_app source (scripted REST, POST body {}; tab_context=installed|updates). */
    APPMANAGER_APPS_PATH: '/api/sn_appclient/v1/appmanager/apps',
    /* sys_store_app fields the App Manager dataset can answer (anything else in a remote query throws). */
    STORE_REMOTE_FIELDS:
        'sys_id,name,scope,vendor,short_description,version,assigned_version,latest_version,update_available,' +
        'contains_plugins,optional_apps_available,products,active,is_store_app,hide_on_ui,sys_class_name,' +
        'demo_data,dependencies,install_date,update_date,sys_updated_on',
    STORE_REMOTE_BOOLS: 'active,is_store_app,hide_on_ui,update_available,contains_plugins',
    /* { targetKey: { rows } | { error } } — App Manager dataset, once per AJAX request and target. */
    _storeCache: null,
    REST_BODY_CAP: 500000 /* max chars of a client-forwarded remoteRest body */,
    /* Current target: null = this instance, else { id, url, username, password, name }. */
    _target: null,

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
            var app = this._gr(this.STORE_TABLE)
            var found = false
            try {
                found = app.get(id)
            } catch (ge) {
                out.skipped.push({ appId: id, name: '', reason: 'Store application record unreadable: ' + ge })
                continue
            }
            if (!found) {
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
            row.setValue('u_target_instance', this._targetId())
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
        gr.addEncodedQuery(this._targetQuery())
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
        var mismatch = this._rowTargetMismatch(gr)
        if (mismatch) return JSON.stringify({ ok: false, error: mismatch })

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
        var mismatch = this._rowTargetMismatch(gr)
        if (mismatch) return JSON.stringify({ ok: false, error: mismatch })

        return JSON.stringify(this._startRowInstall(gr, rowId, loadDemoData))
    },

    /**
     * Core of startInstall, shared with the server-side queue dispatcher
     * (_dispatchNext). The caller has already checked that the row is queued
     * and belongs to the current target (this._target). Returns a plain object:
     * { ok, progressId, demoData } | { ok:false, busy:true, running, error } | { ok:false, error }.
     */
    _startRowInstall: function (gr, rowId, loadDemoData) {
        var appId = this._sysId(gr.getValue('u_store_app_id'))
        var version = String(gr.getValue('u_target_version') || '').trim()
        if (!appId || !version)
            return { ok: false, error: 'The install-log row has no application id or target version.' }

        /* Safety net: AppUpgrader takes the app-install mutex and fails at once
           ("Another update operation is being performed") when any other
           install / CICD operation runs. Never call it while the instance is
           busy — leave the row queued and let the client wait and retry. */
        var activity = this._installActivity(rowId)
        if (activity.running > 0)
            return {
                ok: false,
                busy: true,
                running: activity.running,
                error: 'Another application install is running on the instance (' + activity.summary + '). The row stays queued.',
            }

        /* Defensive re-check: only request demo data when the target version
           (or the installed record) actually ships it. Otherwise install
           without it and say so on the row. */
        var demoAvailable = false
        if (loadDemoData) {
            var storeApp = this._gr(this.STORE_TABLE)
            try {
                demoAvailable = storeApp.get(appId) ? this._appHasDemoData(storeApp, version) : false
            } catch (de) {
                gs.warn(this.LOG + 'startInstall demo-data check: ' + de)
                demoAvailable = false
            }
        }
        var useDemoData = loadDemoData && demoAvailable
        var demoNote = useDemoData
            ? 'demo data: yes'
            : loadDemoData
              ? 'demo data: not available for this app - installed without it'
              : 'demo data: no'

        var trackerId = ''
        if (this._target) {
            /* Remote target: same native batch API the suite path uses, one package. */
            var remote = this._remoteInstall(appId, version, useDemoData, gr.getValue('u_app_name') || appId)
            if (remote.error) {
                gs.error(this.LOG + 'startInstall ' + rowId + ' (remote ' + this._target.name + '): ' + remote.error)
                return { ok: false, error: 'The install could not be started: ' + remote.error }
            }
            trackerId = remote.trackerId
        } else try {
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
            return { ok: false, error: 'The install could not be started: ' + e }
        }
        if (!trackerId)
            return { ok: false, error: 'The platform did not return an install tracker id.' }

        gr.setValue('u_progress_id', trackerId)
        gr.setValue('u_status', 'installing')
        if (!gr.getValue('u_started_at')) gr.setValue('u_started_at', this._nowString())
        gr.setValue(
            'u_error_message',
            'Install started via Application Manager API (' + demoNote + ').'
        )
        gr.update()
        return { ok: true, progressId: trackerId, demoData: useDemoData }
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
        var plan = null
        try {
            plan = this._suitePlan(suiteId)
        } catch (pe) {
            out.error = 'Suite member list unavailable: ' + pe
            gs.error(this.LOG + 'createSuiteBatch: ' + pe)
            return JSON.stringify(out)
        }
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
            var resolved = this._suiteDepCheckSafe(dep)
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
            log.setValue('u_target_instance', this._targetId())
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
        gr.addEncodedQuery(this._targetQuery())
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
        /* Server-side queue: start the next queued row when the instance is idle,
           so a batch keeps going after the page is closed or refreshed. */
        try {
            out.dispatch = this._dispatchNext('', false)
        } catch (de) {
            gs.error(this.LOG + 'monitorBatches dispatch: ' + de)
        }
        return JSON.stringify(out)
    },

    /**
     * Resume a stalled batch now (Monitor "Resume queue" button): reconcile it,
     * then start its next queued row if the instance is idle, without waiting
     * for the scheduled job or the browser lease. The job keeps going afterwards.
     */
    resumeBatch: function () {
        var denied = this._guard('resumeBatch')
        if (denied) return denied
        var sessionId = this._sysId(this._param('sessionId'))
        if (!sessionId) return JSON.stringify({ ok: false, error: 'A valid sessionId is required.' })
        try {
            this._reconcile(sessionId)
        } catch (e) {
            gs.error(this.LOG + 'resumeBatch reconcile: ' + e)
        }
        var res = this._dispatchNext(sessionId, true)
        return JSON.stringify({
            ok: true,
            dispatched: res.dispatched,
            name: res.name,
            reason: res.reason,
            error: null,
        })
    },

    /* ------------------------------------------------------------------ *
     * Single Plugin Mass Push
     *
     * One Store application, found on THIS (local) instance, pushed at the
     * same time to several targets (the local instance and / or saved remote
     * instances). The browser calls getPushTargetState / createPushRow once
     * per target with sysparm_instance set to that target, so every call runs
     * against exactly one instance. All rows of one push share a session id;
     * _reconcile already binds every row to its own target instance, so
     * getBatchStatus(sessionId) follows the whole push from the local page.
     * App identity (sys_id, name, scope) always comes from the LOCAL
     * sys_store_app record, never from the client.
     * ------------------------------------------------------------------ */

    PUSH_SEARCH_CAP: 50,
    PUSH_VERSION_RE: /^[0-9A-Za-z._\-]{1,40}$/,

    /** Installed Store applications on THIS instance whose name or scope contains sysparm_term. */
    searchPushApps: function () {
        var denied = this._guard('searchPushApps')
        if (denied) return denied
        /* Search is always local, whatever target the header has selected. */
        this._target = null

        var out = { apps: [], error: null }
        var term = String(this._param('term') || '').trim()
        if (term.length < 2) {
            out.error = 'Type at least 2 characters to search.'
            return JSON.stringify(out)
        }
        if (term.length > 100) term = term.substring(0, 100)
        try {
            var gr = new GlideRecord(this.STORE_TABLE)
            gr.addEncodedQuery(this.INSTALLED_QUERY)
            var cond = gr.addQuery('name', 'CONTAINS', term)
            cond.addOrCondition('scope', 'CONTAINS', term)
            gr.orderBy('name')
            gr.setLimit(this.PUSH_SEARCH_CAP)
            gr.query()
            while (gr.next()) {
                var current = gr.getValue('version') || ''
                var latest = gr.getValue('latest_version') || ''
                out.apps.push({
                    sysId: gr.getUniqueValue(),
                    name: gr.getValue('name') || '',
                    scope: gr.getValue('scope') || '',
                    current: current,
                    latest: latest || current,
                    updateAvailable: this._bool(gr, 'update_available') && Boolean(latest) && latest !== current,
                    category: this._category(gr.getValue('products')),
                })
            }
        } catch (e) {
            out.error = 'Store application search failed: ' + e
            gs.error(this.LOG + 'searchPushApps: ' + e)
        }
        return JSON.stringify(out)
    },

    /**
     * State of one application on the CURRENT target (sysparm_instance):
     * installed version and what a push of sysparm_version would do there
     * (install | update | current | newer). Read-only.
     */
    getPushTargetState: function () {
        var denied = this._guard('getPushTargetState')
        if (denied) return denied

        var out = {
            ok: false,
            target: this._targetInfo(),
            installed: false,
            current: '',
            latest: '',
            action: '',
            reason: '',
            busy: false,
            running: 0,
            activity: '',
            error: null,
        }
        var appId = this._sysId(this._param('appId'))
        /* NOT 'scope': sysparm_scope is the AJAX scope selector (x_snc_now_plugin_u). */
        var scope = String(this._param('appScope') || '').trim()
        var version = String(this._param('version') || '').trim()
        if (!appId || !this._isScope(scope) || !this.PUSH_VERSION_RE.test(version)) {
            out.error = 'A valid appId, scope and version are required.'
            return JSON.stringify(out)
        }
        var state = this._pushState(appId, scope, version)
        if (state.error) {
            out.error = state.error
            return JSON.stringify(out)
        }
        out.installed = state.installed
        out.current = state.current
        out.latest = state.latest
        out.action = state.action
        out.reason = state.reason
        out.busy = state.busy
        try {
            var activity = this._installActivity('')
            out.running = activity.running || 0
            out.activity = activity.summary || ''
        } catch (ae) {
            gs.warn(this.LOG + 'getPushTargetState activity: ' + ae)
        }
        out.ok = true
        return JSON.stringify(out)
    },

    /**
     * Create ONE queued install-log row for the application on the CURRENT
     * target (sysparm_instance) inside push session sysparm_sessionId (new id
     * when empty), then start it right away unless sysparm_start=false.
     * Targets already on (or above) the version are skipped, not failed.
     * -> { ok, rowId, sessionId, action, current, target, started, busy, progressId, skipped, error }
     */
    createPushRow: function () {
        var denied = this._guard('createPushRow')
        if (denied) return denied

        var out = {
            ok: false,
            rowId: '',
            sessionId: '',
            action: '',
            current: '',
            target: '',
            started: false,
            busy: false,
            progressId: '',
            skipped: '',
            error: null,
        }
        var appId = this._sysId(this._param('appId'))
        var version = String(this._param('version') || '').trim()
        var rawSession = this._param('sessionId')
        var sessionId = this._sysId(rawSession)
        var loadDemoData = this._param('loadDemoData') === 'true'
        var start = this._param('start') !== 'false'
        if (!appId || !this.PUSH_VERSION_RE.test(version)) {
            out.error = 'A valid appId and version are required.'
            return JSON.stringify(out)
        }
        if (rawSession && !sessionId) {
            out.error = 'Invalid sessionId.'
            return JSON.stringify(out)
        }
        if (!sessionId) sessionId = this._guid()

        /* Identity from the LOCAL record (the app may not exist on the target yet). */
        var name = ''
        var scope = ''
        var products = ''
        try {
            var local = new GlideRecord(this.STORE_TABLE)
            if (!local.get(appId) || local.getValue('sys_class_name') === 'sys_plugins' || !this._bool(local, 'is_store_app')) {
                out.error = 'The application is not an installed Store application on this (local) instance.'
                return JSON.stringify(out)
            }
            name = local.getValue('name') || ''
            scope = local.getValue('scope') || ''
            products = local.getValue('products') || ''
        } catch (le) {
            out.error = 'The local Store application record is not readable: ' + le
            return JSON.stringify(out)
        }
        if (!this._isScope(scope)) {
            out.error = 'The application has no valid scope.'
            return JSON.stringify(out)
        }

        var state = this._pushState(appId, scope, version)
        if (state.error) {
            out.error = state.error
            return JSON.stringify(out)
        }
        out.action = state.action
        out.current = state.current
        out.target = version
        if (state.action === 'current' || state.action === 'newer') {
            out.ok = true
            out.skipped = state.reason
            return JSON.stringify(out)
        }
        if (state.busy) {
            out.error = state.reason || 'Already being installed in an open batch row.'
            return JSON.stringify(out)
        }

        var snapshot = {}
        snapshot[scope] = state.current
        var row = new GlideRecord(this.LOG_TABLE)
        row.initialize()
        row.setValue('u_app_name', name)
        row.setValue('u_app_scope', scope)
        row.setValue('u_store_app_id', appId)
        row.setValue('u_product_category', this._category(products))
        row.setValue('u_previous_version', state.current)
        row.setValue('u_target_version', version)
        row.setValue('u_status', 'queued')
        row.setValue('u_percent_complete', 0)
        row.setValue('u_session_id', sessionId)
        row.setValue('u_triggered_by', gs.getUserID())
        row.setValue('u_dependency_snapshot', this._truncate(JSON.stringify(snapshot), 4000))
        row.setValue('u_target_instance', this._targetId())
        row.setValue(
            'u_error_message',
            'Queued by Single Plugin Mass Push (' + (state.action === 'install' ? 'new install' : 'update') + ').'
        )
        var rowId = row.insert()
        if (!rowId) {
            out.error = 'Could not create the install-log row.'
            return JSON.stringify(out)
        }
        out.rowId = rowId
        out.sessionId = sessionId
        out.ok = true
        if (!start) return JSON.stringify(out)

        var gr = new GlideRecord(this.LOG_TABLE)
        if (!gr.get(rowId)) return JSON.stringify(out)
        var res = this._startRowInstall(gr, rowId, loadDemoData)
        if (res.ok) {
            out.started = true
            out.progressId = res.progressId
        } else if (res.busy || this.MUTEX_PATTERN.test(String(res.error || ''))) {
            /* Row stays queued: the browser retries startInstall, the server queue is the fallback. */
            out.busy = true
            out.error = res.error || 'Another application install is running on the instance.'
        } else {
            this._finish(gr, 'failed', 0, res.error || 'The install could not be started.')
            out.ok = false
            out.error = res.error || 'The install could not be started.'
        }
        return JSON.stringify(out)
    },

    /** What a push of `version` would do on the current target. -> { installed, current, latest, action, reason, busy } | { error } */
    _pushState: function (appId, scope, version) {
        var res = { installed: false, current: '', latest: '', action: 'install', reason: '', busy: false, error: null }
        var found = false
        var gr = this._gr(this.STORE_TABLE)
        try {
            found = gr.get('scope', scope)
        } catch (e) {
            return { error: 'Store application state unreadable on ' + (this._target ? this._target.name : 'this instance') + ': ' + e }
        }
        /* The remote dataset only lists installed (active) apps; locally check active. */
        if (found && (this._target || this._bool(gr, 'active'))) {
            res.installed = true
            res.current = gr.getValue('version') || ''
            res.latest = gr.getValue('latest_version') || ''
            var cmp = this._cmpVersion(res.current, version)
            if (cmp === 0) {
                res.action = 'current'
                res.reason = 'Already on ' + version + '.'
            } else if (cmp > 0) {
                res.action = 'newer'
                res.reason = 'Installed version ' + res.current + ' is newer than ' + version + '.'
            } else res.action = 'update'
        }
        if (this._busyAppIds()[appId]) {
            res.busy = true
            if (res.action === 'install' || res.action === 'update') res.reason = 'Already being installed in an open batch row.'
        }
        return res
    },

    /* ------------------------------------------------------------------ *
     * Server-side queue dispatcher
     * ------------------------------------------------------------------ */

    /* The browser loop owns a session it touched in the last 3 minutes. */
    DISPATCH_LEASE_MS: 180000,

    /**
     * Start at most ONE queued, never-launched row per target instance, oldest
     * first, when that target is idle. Suite / align rows are skipped (they run
     * on a single batch tracker launched by the browser). Unless force is set,
     * a session updated within DISPATCH_LEASE_MS is left to the browser loop.
     * Rows are installed without demo data (the choice is not persisted).
     */
    _dispatchNext: function (sessionId, force) {
        var out = { dispatched: false, rowId: '', name: '', reason: '' }
        var saved = this._target
        var sessions = {}
        var targets = {}
        try {
            var gr = new GlideRecord(this.LOG_TABLE)
            gr.addQuery('u_status', 'queued')
            gr.addNullQuery('u_progress_id')
            if (sessionId) gr.addQuery('u_session_id', sessionId)
            gr.orderBy('sys_created_on')
            gr.setLimit(this.ROW_CAP * 4)
            gr.query()
            while (gr.next()) {
                if (this._isSuiteRow(gr)) continue
                var sid = gr.getValue('u_session_id') || ''
                if (sessions[sid] === undefined) sessions[sid] = force || this._sessionLeaseExpired(sid)
                if (!sessions[sid]) {
                    if (!out.reason) out.reason = 'The browser is still driving this batch.'
                    continue
                }

                var instanceId = this._sysId(gr.getValue('u_target_instance'))
                var key = instanceId || 'local'
                if (targets[key] !== undefined) continue /* one attempt per target per run */
                targets[key] = true
                if (instanceId) {
                    var cfg = this._loadInstance(instanceId, false)
                    if (!cfg || cfg.error) {
                        out.reason = 'Target instance unavailable: ' + ((cfg && cfg.error) || 'not found or inactive') + '.'
                        continue
                    }
                    this._target = cfg
                } else this._target = null

                var rowId = gr.getUniqueValue()
                var name = gr.getValue('u_app_name') || rowId
                var res = this._startRowInstall(gr, rowId, false)
                this._target = saved
                if (res.ok) {
                    out.dispatched = true
                    out.rowId = rowId
                    out.name = name
                    out.reason = ''
                    gs.info(this.LOG + 'dispatcher started ' + name + ' (' + rowId + ')')
                    continue
                }
                if (res.busy || this.MUTEX_PATTERN.test(String(res.error || ''))) {
                    /* Instance busy: leave the row queued, retry on the next run. */
                    out.reason = res.error || 'Another install is running.'
                    continue
                }
                this._finish(gr, 'failed', 0, 'Server queue: ' + (res.error || 'the install could not be started.'))
                out.reason = name + ': ' + (res.error || 'the install could not be started.')
            }
        } finally {
            this._target = saved
        }
        return out
    },

    /** True when no row of the session changed for DISPATCH_LEASE_MS (browser loop gone). */
    _sessionLeaseExpired: function (sessionId) {
        if (!sessionId) return true
        try {
            var last = new GlideRecord(this.LOG_TABLE)
            last.addQuery('u_session_id', sessionId)
            last.orderByDesc('sys_updated_on')
            last.setLimit(1)
            last.query()
            if (last.next()) return this._msSince(last.getValue('sys_updated_on')) > this.DISPATCH_LEASE_MS
        } catch (e) {
            gs.warn(this.LOG + '_sessionLeaseExpired: ' + e)
        }
        return true
    },

    /* ------------------------------------------------------------------ *
     * Remote target instances (x_snc_now_plugin_u_instance, always local).
     * Passwords are write-only: never returned, never logged.
     * ------------------------------------------------------------------ */

    /** Saved target instances. */
    listInstances: function () {
        var denied = this._guard('listInstances')
        if (denied) return denied

        var out = { instances: [], error: null }
        try {
            var gr = new GlideRecord(this.INSTANCE_TABLE)
            gr.orderBy('u_name')
            gr.setLimit(200)
            gr.query()
            while (gr.next()) out.instances.push(this._instanceJson(gr))
        } catch (e) {
            out.error = 'Target instances unavailable: ' + e
            gs.error(this.LOG + 'listInstances: ' + e)
        }
        return JSON.stringify(out)
    },

    /**
     * Create (no instance_id) or update (valid instance_id) a target instance.
     * Params: instance_id, name, url, username, password (update: empty =
     * keep the stored one), active (optional 'true' | 'false').
     */
    saveInstance: function () {
        var denied = this._guard('saveInstance')
        if (denied) return denied

        var out = { ok: false, instance: null, error: null }
        var rawId = this._param('instance_id')
        var id = this._sysId(rawId)
        /* NOT 'name': sysparm_name is the AJAX method selector. */
        var name = String(this._param('instance_name') || '').trim()
        var url = this._normalizeUrl(this._param('url'))
        var username = String(this._param('username') || '').trim()
        var password = this._param('password')
        var active = this._param('active')

        if (rawId && !id) out.error = 'Invalid instance_id.'
        else if (!name || name.length > 100) out.error = 'Name is required (1-100 characters).'
        else if (!url) out.error = 'The URL must be an https:// address, e.g. https://myinstance.service-now.com.'
        else if (!username || username.length > 100) out.error = 'Username is required (max 100 characters).'
        else if (password.length > 255) out.error = 'The password is too long (max 255 characters).'
        else if (!id && !password) out.error = 'A password is required for a new target instance.'
        if (out.error) return JSON.stringify(out)

        try {
            var gr = new GlideRecord(this.INSTANCE_TABLE)
            var isNew = !id
            if (isNew) {
                gr.initialize()
                gr.setValue('u_active', true)
            } else if (!gr.get(id)) {
                out.error = 'Target instance not found.'
                return JSON.stringify(out)
            }
            var connectionChanged =
                isNew ||
                Boolean(password) ||
                (gr.getValue('u_url') || '') !== url ||
                (gr.getValue('u_username') || '') !== username
            gr.setValue('u_name', name)
            gr.setValue('u_url', url)
            gr.setValue('u_username', username)
            if (active === 'true' || active === 'false') gr.setValue('u_active', active === 'true')
            /* password2: setDisplayValue stores the clear text encrypted. */
            if (password) gr.u_password.setDisplayValue(password)
            if (!isNew && connectionChanged) {
                gr.setValue('u_last_test_status', '')
                gr.setValue('u_last_test_message', '')
                gr.setValue('u_last_tested_on', '')
            }
            var savedId = isNew ? gr.insert() : gr.update()
            if (!savedId) {
                out.error = 'Could not save the target instance.'
                return JSON.stringify(out)
            }
            var fresh = new GlideRecord(this.INSTANCE_TABLE)
            if (fresh.get(isNew ? savedId : id)) out.instance = this._instanceJson(fresh)
            out.ok = true
        } catch (e) {
            out.error = 'Could not save the target instance: ' + e
            gs.error(this.LOG + 'saveInstance: ' + e)
        }
        return JSON.stringify(out)
    },

    /** Delete a target instance; refused while open install-log rows reference it. */
    deleteInstance: function () {
        var denied = this._guard('deleteInstance')
        if (denied) return denied

        var id = this._sysId(this._param('instance_id'))
        if (!id) return JSON.stringify({ ok: false, error: 'A valid instance_id is required.' })
        try {
            var gr = new GlideRecord(this.INSTANCE_TABLE)
            if (!gr.get(id)) return JSON.stringify({ ok: false, error: 'Target instance not found.' })
            var open = new GlideRecord(this.LOG_TABLE)
            open.addQuery('u_target_instance', id)
            open.addEncodedQuery('u_statusIN' + this.OPEN_STATUSES)
            open.setLimit(1)
            open.query()
            if (open.next())
                return JSON.stringify({
                    ok: false,
                    error: 'The target instance still has queued / installing / in-progress install-log rows. Wait for them to finish or cancel them first.',
                })
            if (!gr.deleteRecord()) return JSON.stringify({ ok: false, error: 'Could not delete the target instance.' })
            return JSON.stringify({ ok: true, error: null })
        } catch (e) {
            gs.error(this.LOG + 'deleteInstance: ' + e)
            return JSON.stringify({ ok: false, error: 'Could not delete the target instance: ' + e })
        }
    },

    /**
     * Read-only App Manager API check for testInstance (uses this._target).
     * -> { ok, updates, error }. Never changes anything on the remote instance.
     */
    _appManagerProbe: function () {
        var res = this._rest('POST', this.APPMANAGER_APPS_PATH + '?tab_context=updates', null, {}, this.REST_LONG_TIMEOUT_MS)
        if (res.error) return { ok: false, updates: 0, status: res.status, error: res.error }
        var apps = res.body && res.body.result && res.body.result.apps
        if (!apps || apps.length === undefined)
            return { ok: false, updates: 0, status: res.status, error: 'Unexpected App Manager API response (' + this._truncate(res.text, 200) + ').' }
        return { ok: true, updates: apps.length, status: res.status, error: null }
    },

    /**
     * Reveal the stored password of a saved target instance, on explicit admin
     * request from the "Show password" control. Never logged.
     */
    revealInstancePassword: function () {
        var denied = this._guard('revealInstancePassword')
        if (denied) return denied
        var id = this._sysId(this._param('instance_id'))
        if (!id) return JSON.stringify({ ok: false, password: '', error: 'A valid instance_id is required.' })
        try {
            var gr = new GlideRecord(this.INSTANCE_TABLE)
            if (!gr.get(id)) return JSON.stringify({ ok: false, password: '', error: 'Target instance not found.' })
            var pwd = String(gr.u_password.getDecryptedValue() || '')
            return JSON.stringify({ ok: true, password: pwd, error: null })
        } catch (e) {
            gs.error(this.LOG + 'revealInstancePassword failed for ' + id)
            return JSON.stringify({ ok: false, password: '', error: 'Could not read the saved password.' })
        }
    },

    /**
     * Connection test. Either instance_id alone (saved record), or url +
     * username + password (unsaved values; with instance_id an empty password
     * reuses the stored one). With a valid instance_id the outcome is stored
     * on the record (u_last_test_*).
     */
    testInstance: function () {
        var denied = this._guard('testInstance')
        if (denied) return denied

        var out = { ok: false, instanceName: '', message: '', error: null }
        var rawId = this._param('instance_id')
        var id = this._sysId(rawId)
        if (rawId && !id) {
            out.error = 'Invalid instance_id.'
            return JSON.stringify(out)
        }

        var cfg = null
        var rawUrl = this._param('url')
        if (rawUrl) {
            var url = this._normalizeUrl(rawUrl)
            var username = String(this._param('username') || '').trim()
            var password = this._param('password')
            if (!password && id) {
                var stored = this._loadInstance(id, true)
                if (stored && !stored.error) password = stored.password
            }
            if (!url) out.error = 'The URL must be an https:// address, e.g. https://myinstance.service-now.com.'
            else if (!username) out.error = 'Username is required.'
            else if (!password) out.error = 'A password is required to test the connection.'
            else cfg = { id: id, url: url, username: username, password: password, name: this._hostOf(url) }
        } else if (id) {
            cfg = this._loadInstance(id, true)
            if (!cfg) out.error = 'Target instance not found.'
            else if (cfg.error) {
                out.error = cfg.error
                cfg = null
            }
        } else out.error = 'Provide instance_id, or url, username and password.'

        if (cfg) {
            var saved = this._target
            this._target = cfg
            try {
                var probe = this._probeTarget()
                out.ok = probe.ok
                out.instanceName = probe.instanceName
                out.message = probe.message
                out.error = probe.error
                if (probe.ok) {
                    var am = this._appManagerProbe()
                    if (am.ok) out.message += ' App Manager API reachable (' + am.updates + ' update' + (am.updates === 1 ? '' : 's') + ' available).'
                    else if (am.status === 401 || am.status === 403)
                        out.message +=
                            ' WARNING: the App Manager API (/api/sn_appclient/v1/appmanager/apps) refused the request (HTTP ' + am.status + '). The remote user needs the roles admin and snc_internal to list Store applications.'
                    else out.message += ' WARNING: the App Manager API is not reachable: ' + am.error
                }
            } catch (e) {
                out.ok = false
                out.error = 'Connection test failed: ' + e
            }
            this._target = saved
        }

        if (id) {
            try {
                var gr = new GlideRecord(this.INSTANCE_TABLE)
                if (gr.get(id)) {
                    gr.setValue('u_last_test_status', out.ok ? 'ok' : 'failed')
                    gr.setValue('u_last_test_message', this._truncate(out.ok ? out.message : out.error || out.message, 1000))
                    gr.setValue('u_last_tested_on', this._nowString())
                    gr.update()
                }
            } catch (se) {
                gs.warn(this.LOG + 'testInstance store result: ' + se)
            }
        }
        return JSON.stringify(out)
    },

    /**
     * Allowlisted REST operations against the REMOTE target, for the calls
     * the browser makes directly against its own instance in local mode.
     * Params: sysparm_instance (required, remote), sysparm_op, sysparm_args
     * (JSON). Returns { ok, status, body (remote JSON envelope), error }.
     */
    remoteRest: function () {
        var denied = this._guard('remoteRest')
        if (denied) return denied

        var out = { ok: false, status: 0, body: null, error: null }
        if (!this._target) {
            out.error = 'remoteRest requires a remote target instance (sysparm_instance).'
            return JSON.stringify(out)
        }
        var op = String(this._param('op') || '')
        var args = {}
        var rawArgs = this._param('args')
        if (rawArgs) {
            try {
                args = JSON.parse(rawArgs) || {}
            } catch (pe) {
                out.error = 'sysparm_args is not valid JSON.'
                return JSON.stringify(out)
            }
        }
        if (typeof args !== 'object') args = {}

        var SYNC = '/api/sn_appclient/v1/appmanager/sync_apps'
        var res = null
        if (op === 'sync_trigger') {
            res = this._rest('GET', SYNC, { request_type: 'trigger_apps_sync' }, null, this.REST_LONG_TIMEOUT_MS)
        } else if (op === 'sync_status') {
            var trackerId = this._sysId(args.tracker_id)
            if (!trackerId) out.error = 'A valid tracker_id is required.'
            else res = this._rest('GET', SYNC, { request_type: 'get_apps_sync_status', tracker_id: trackerId }, null)
        } else if (op === 'cicd_install') {
            var appId = this._sysId(args.sys_id)
            var version = String(args.version || '').trim()
            if (!appId) out.error = 'A valid sys_id is required.'
            else if (!/^[0-9A-Za-z._\-]{1,40}$/.test(version)) out.error = 'A valid version is required.'
            else res = this._rest('POST', '/api/sn_cicd/app_repo/install', { sys_id: appId, version: version }, null, this.REST_LONG_TIMEOUT_MS)
        } else if (op === 'batch_dependencies' || op === 'product_install') {
            var body = args.body
            if (typeof body === 'string') {
                try {
                    body = JSON.parse(body)
                } catch (be) {
                    body = null
                }
            }
            var text = body && typeof body === 'object' ? JSON.stringify(body) : ''
            if (!text) out.error = 'A JSON object body is required.'
            else if (text.length > this.REST_BODY_CAP) out.error = 'The request body is too large.'
            else
                res = this._rest(
                    'POST',
                    op === 'product_install'
                        ? '/api/sn_appclient/v1/appmanager/product/install'
                        : '/api/sn_appclient/v1/appmanager/batch/dependencies',
                    op === 'product_install' ? null : { targetRelease: 'false' },
                    text,
                    this.REST_LONG_TIMEOUT_MS
                )
        } else out.error = 'Unsupported operation: ' + this._truncate(op, 40) + '.'

        if (res) {
            out.status = res.status
            out.body = res.body
            out.error = res.error
            out.ok = !res.error && res.status >= 200 && res.status < 300
        }
        return JSON.stringify(out)
    },

    /* ------------------------------------------------------------------ *
     * Security helpers
     * ------------------------------------------------------------------ */

    /**
     * Admin check for every public method. Also binds the target instance
     * from sysparm_instance (empty = this instance). An instance id that is
     * supplied but invalid / inactive / unusable is a hard error: the call
     * never silently falls back to the local instance.
     */
    _guard: function (method) {
        if (!gs.hasRole('admin')) {
            gs.warn(this.LOG + 'Blocked non-admin call to ' + method + ' by ' + gs.getUserName())
            return JSON.stringify({ error: 'Not authorized: the admin role is required.' })
        }
        var targetError = this._useInstance(this._param('instance'))
        if (targetError) return JSON.stringify({ ok: false, error: targetError, targetError: true })
        return null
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

    /* ------------------------------------------------------------------ *
     * Target context + data access layer
     * ------------------------------------------------------------------ */

    /**
     * Bind the target instance for this request. Empty = this instance
     * (returns ''). Otherwise returns an error message when the id is not a
     * valid, active, usable target, and '' after binding it.
     */
    _useInstance: function (id) {
        this._target = null
        var raw = id === null || id === undefined ? '' : String(id).trim()
        if (!raw) return ''
        var sid = this._sysId(raw)
        if (!sid) return 'Invalid target instance id.'
        var cfg = this._loadInstance(sid, false)
        if (!cfg) return 'Target instance not found or inactive.'
        if (cfg.error) return cfg.error
        this._target = cfg
        return ''
    },

    /**
     * Local read of one target instance: null when missing (or inactive unless
     * includeInactive), { error } when unusable, else the connection config.
     * The decrypted password lives only in this object; never serialise it.
     */
    _loadInstance: function (sid, includeInactive) {
        try {
            var gr = new GlideRecord(this.INSTANCE_TABLE)
            if (!gr.get(sid)) return null
            if (!includeInactive && !this._bool(gr, 'u_active')) return null
            var url = this._normalizeUrl(gr.getValue('u_url'))
            if (!url) return { error: 'The target instance URL must be an https:// address.' }
            var password = ''
            try {
                password = String(gr.u_password.getDecryptedValue() || '')
            } catch (de) {
                password = ''
            }
            var username = gr.getValue('u_username') || ''
            if (!username || !password) return { error: 'The target instance has no stored username / password.' }
            return { id: sid, url: url, username: username, password: password, name: gr.getValue('u_name') || this._hostOf(url) }
        } catch (e) {
            gs.warn(this.LOG + 'target instance ' + sid + ' unreadable: ' + e)
            return { error: 'The target instance record is not readable.' }
        }
    },

    /** "https://Host.example.com:8443/path/" -> "https://host.example.com:8443"; '' when not https. */
    _normalizeUrl: function (raw) {
        var v = raw === null || raw === undefined ? '' : String(raw).trim()
        var m = /^https:\/\/([a-z0-9]([a-z0-9\-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9\-]*[a-z0-9])?)*)(:\d{1,5})?(\/.*)?$/i.exec(v)
        if (!m) return ''
        return 'https://' + m[1].toLowerCase() + (m[5] || '')
    },

    _hostOf: function (url) {
        var m = /^https?:\/\/([^\/:]+)/i.exec(String(url || ''))
        return m ? m[1].toLowerCase() : ''
    },

    _targetId: function () {
        return this._target ? this._target.id : ''
    },

    /** Encoded query restricting install-log rows to the current target. */
    _targetQuery: function () {
        return this._target ? 'u_target_instance=' + this._target.id : 'u_target_instanceISEMPTY'
    },

    /** What the UI shows as "operating on". Never includes credentials. */
    _targetInfo: function () {
        if (!this._target) return { mode: 'local', instanceId: '', name: '', url: '' }
        return { mode: 'remote', instanceId: this._target.id, name: this._target.name, url: this._target.url }
    },

    /** '' when the row belongs to the current target, else an error message. */
    _rowTargetMismatch: function (gr) {
        var rowTarget = this._sysId(gr.getValue('u_target_instance'))
        if (rowTarget === this._targetId()) return ''
        return rowTarget
            ? 'This install-log row belongs to another target instance; select that instance first.'
            : 'This install-log row belongs to the local instance; switch the target back to this instance first.'
    },

    /** Same shape for listInstances / saveInstance. No password, only hasPassword. */
    _instanceJson: function (gr) {
        return {
            sysId: gr.getUniqueValue(),
            name: gr.getValue('u_name') || '',
            url: gr.getValue('u_url') || '',
            username: gr.getValue('u_username') || '',
            active: this._bool(gr, 'u_active'),
            lastTestStatus: gr.getValue('u_last_test_status') || '',
            lastTestMessage: gr.getValue('u_last_test_message') || '',
            lastTestedOn: gr.getValue('u_last_tested_on') || '',
            hasPassword: Boolean(gr.getValue('u_password')),
        }
    },

    /**
     * GlideRecord for a PLATFORM table on the current target: a real
     * GlideRecord locally, a read-only Table API shim remotely. The install
     * log and the instance table are always local.
     */
    _gr: function (table) {
        if (!this._target || table === this.LOG_TABLE || table === this.INSTANCE_TABLE) return new GlideRecord(table)
        return new NPURemoteRecord(this, table)
    },

    /**
     * Prefetch target properties (one remote query). No-op locally.
     * Throws on a remote transport / auth error.
     */
    _props: function (names) {
        if (!this._target) return
        if (!this._propCache || this._propCacheFor !== this._target.id) {
            this._propCache = {}
            this._propCacheFor = this._target.id
        }
        var missing = []
        for (var i = 0; i < names.length; i++)
            if (this._propCache[names[i]] === undefined && /^[A-Za-z0-9_.\-]{1,200}$/.test(names[i])) missing.push(names[i])
        if (!missing.length) return
        var rows = this._restTable(this.PROPERTY_TABLE, 'nameIN' + missing.join(','), 'name,value', missing.length + 5, 0)
        for (var m = 0; m < missing.length; m++) this._propCache[missing[m]] = ''
        for (var r = 0; r < rows.length; r++) {
            var n = String(rows[r].name || '')
            if (n) this._propCache[n] = this._restValue(rows[r].value) || ''
        }
    },

    /** gs.getProperty on the current target. */
    _prop: function (name, dflt) {
        if (!this._target) return gs.getProperty(name, dflt)
        try {
            this._props([name])
        } catch (e) {
            gs.warn(this.LOG + 'remote property ' + name + ' unreadable: ' + e)
            return dflt
        }
        var v = this._propCache ? this._propCache[name] : ''
        return v ? v : dflt
    },

    /** Row count on the remote target through the Aggregate API. */
    _remoteCount: function (table, encodedQuery) {
        var res = this._rest('GET', '/api/now/stats/' + table, { sysparm_count: 'true', sysparm_query: encodedQuery || '' }, null)
        if (res.error) throw new Error(res.error)
        var stats = res.body && res.body.result && res.body.result.stats
        return this._int(stats && stats.count)
    },

    /** One Table API page: array of raw-value rows. Throws on error. */
    _restTable: function (table, encodedQuery, fields, limit, offset) {
        var query = {
            sysparm_query: encodedQuery || '',
            sysparm_limit: String(limit),
            sysparm_offset: String(offset || 0),
            sysparm_exclude_reference_link: 'true',
            sysparm_display_value: 'false',
        }
        if (fields) query.sysparm_fields = fields
        var res = this._rest('GET', '/api/now/table/' + table, query, null)
        if (res.error) throw new Error(table + ': ' + res.error)
        var rows = res.body && res.body.result
        return rows && rows.length !== undefined ? rows : []
    },

    /** Table API raw value -> string ('' for null / missing). */
    _restValue: function (value) {
        if (value === null || value === undefined) return ''
        if (typeof value === 'object') return value.value === null || value.value === undefined ? '' : String(value.value)
        return String(value)
    },

    /* ------------------------------------------------------------------ *
     * Remote sys_store_app via the App Manager API (read-only)
     *
     * sys_store_app ships with ws_access=false, so the remote Table API
     * answers HTTP 403. The App Manager scripted REST API
     * (POST /api/sn_appclient/v1/appmanager/apps?tab_context=installed, body
     * {}) returns every installed (active) Store app in one response, without
     * any configuration change on the remote instance. The dataset is fetched
     * once per AJAX request and target (cache keyed by target), and remote
     * NPURemoteRecord('sys_store_app') queries are evaluated in memory.
     * ------------------------------------------------------------------ */

    _storeKey: function () {
        var t = this._target
        return t ? String(t.id || '') + '|' + String(t.url || '') + '|' + String(t.username || '') : ''
    },

    /** Mapped sys_store_app-like rows of the current target (cached). Throws on error. */
    _storeAppRows: function () {
        if (!this._target) throw new Error('sys_store_app (App Manager API): no remote target instance selected.')
        if (!this._storeCache) this._storeCache = {}
        var key = this._storeKey()
        var hit = this._storeCache[key]
        if (hit) {
            if (hit.error) throw new Error(hit.error)
            return hit.rows
        }
        var res = this._rest('POST', this.APPMANAGER_APPS_PATH + '?tab_context=installed', null, {}, this.REST_LONG_TIMEOUT_MS)
        var apps = res.body && res.body.result && res.body.result.apps
        var err = res.error
            ? res.error
            : !apps || apps.length === undefined
              ? 'Unexpected App Manager API response (' + this._truncate(res.text, 200) + ').'
              : null
        if (err) {
            err = 'sys_store_app (App Manager API on ' + this._target.url + '): ' + err
            this._storeCache[key] = { error: err }
            throw new Error(err)
        }
        var rows = []
        for (var i = 0; i < apps.length; i++) {
            var row = this._storeAppRow(apps[i])
            if (row) rows.push(row)
        }
        this._storeCache[key] = { rows: rows }
        return rows
    },

    _storeStr: function (value) {
        if (value === null || value === undefined) return ''
        if (typeof value === 'object') {
            try {
                return JSON.stringify(value)
            } catch (e) {
                return ''
            }
        }
        var s = String(value)
        return s === 'null' || s === 'undefined' ? '' : s
    },

    _storeFlag: function (value) {
        var s = String(value === null || value === undefined ? '' : value).toLowerCase()
        return s === '1' || s === 'true' ? 'true' : 'false'
    },

    /** One App Manager app -> sys_store_app-like row (raw string values). */
    _storeAppRow: function (app) {
        if (!app) return null
        var id = this._sysId(this._storeStr(app.sys_id))
        if (!id) return null
        return {
            sys_id: id,
            name: this._storeStr(app.name),
            scope: this._storeStr(app.scope),
            vendor: this._storeStr(app.vendor),
            short_description: this._storeStr(app.short_description),
            version: this._storeStr(app.version),
            assigned_version: this._storeStr(app.assigned_version),
            latest_version: this._storeStr(app.latest_version),
            update_available: this._storeFlag(app.update_available),
            contains_plugins: this._storeFlag(app.contains_plugins),
            optional_apps_available: this._storeStr(app.optional_apps_available),
            products: this._storeStr(app.products),
            /* Implied by the 'installed' tab (App Manager installed query). */
            active: 'true',
            is_store_app: 'true',
            hide_on_ui: 'false',
            sys_class_name: 'sys_store_app',
            /* Not provided by the API: demo data is checked on sys_app_version by the
               callers; dates are empty. dependencies stays undefined (lazy, see below). */
            demo_data: '',
            install_date: '',
            update_date: '',
            sys_updated_on: '',
        }
    },

    /**
     * Lazy sys_store_app.dependencies for a remote row: dependencies of the
     * INSTALLED version from sys_app_version (readable via the Table API).
     * Only used as _depPairs' fallback, which already read the target version.
     */
    _storeAppDependencies: function (row) {
        var version = String(row.version || '')
        var latest = String(row.latest_version || '')
        /* _depPairs already queried sys_app_version at (latest || version). */
        if (!version || !latest || latest === version) return ''
        try {
            var rows = this._restTable(
                this.APP_VERSION_TABLE,
                'source_app_id=' + row.sys_id + '^version=' + version.replace(/\^/g, '^^'),
                'dependencies',
                1,
                0
            )
            return rows.length ? this._restValue(rows[0].dependencies) : ''
        } catch (e) {
            gs.warn(this.LOG + 'remote dependencies of ' + row.scope + ': ' + e)
            return ''
        }
    },

    /** Parse the encoded-query subset used on sys_store_app -> { groups: [[cond(OR)...]], orders: [] }. */
    _storeParse: function (encoded) {
        var fields = ',' + this.STORE_REMOTE_FIELDS + ','
        var out = { groups: [], orders: [] }
        var text = String(encoded || '').replace(/\^\^/g, '\u0001')
        if (/\^NQ/.test(text)) throw new Error('sys_store_app (App Manager API): ^NQ queries are not supported remotely.')
        var tokens = text.split('^')
        var re = /^([a-z0-9_.]+?)(ISNOTEMPTY|ISEMPTY|NOT IN|NOT LIKE|STARTSWITH|ENDSWITH|LIKE|IN|!=|=)([\s\S]*)$/
        for (var i = 0; i < tokens.length; i++) {
            var tok = tokens[i]
            if (!tok || tok === 'EQ') continue
            if (tok.indexOf('ORDERBYDESC') === 0) {
                out.orders.push({ field: tok.substring(11), desc: true })
                continue
            }
            if (tok.indexOf('ORDERBY') === 0) {
                out.orders.push({ field: tok.substring(7), desc: false })
                continue
            }
            var isOr = tok.indexOf('OR') === 0
            if (isOr) tok = tok.substring(2)
            var m = re.exec(tok)
            if (!m) throw new Error('sys_store_app (App Manager API): unsupported remote condition "' + tokens[i].replace(/\u0001/g, '^') + '".')
            if (fields.indexOf(',' + m[1] + ',') < 0)
                throw new Error('sys_store_app (App Manager API): field "' + m[1] + '" is not available remotely.')
            var cond = { field: m[1], op: m[2], value: m[3].replace(/\u0001/g, '^') }
            if (isOr && out.groups.length) out.groups[out.groups.length - 1].push(cond)
            else out.groups.push([cond])
        }
        for (var o = 0; o < out.orders.length; o++)
            if (fields.indexOf(',' + out.orders[o].field + ',') < 0)
                throw new Error('sys_store_app (App Manager API): cannot order by "' + out.orders[o].field + '" remotely.')
        return out
    },

    _storeNorm: function (field, value) {
        var v = String(value === null || value === undefined ? '' : value)
        if ((',' + this.STORE_REMOTE_BOOLS + ',').indexOf(',' + field + ',') > -1) return this._storeFlag(v)
        return v.toLowerCase()
    },

    _storeCond: function (row, c) {
        var raw = row[c.field] === undefined || row[c.field] === null ? '' : String(row[c.field])
        var v = this._storeNorm(c.field, raw)
        var q = this._storeNorm(c.field, c.value)
        var list, k
        switch (c.op) {
            case '=':
                return v === q
            case '!=':
                return v !== q
            case 'IN':
            case 'NOT IN':
                list = String(c.value || '').split(',')
                var found = false
                for (k = 0; k < list.length && !found; k++) if (this._storeNorm(c.field, String(list[k]).trim()) === v) found = true
                return c.op === 'IN' ? found : !found
            case 'STARTSWITH':
                return v.indexOf(q) === 0
            case 'ENDSWITH':
                return q.length <= v.length && v.substring(v.length - q.length) === q
            case 'LIKE':
                return v.indexOf(q) > -1
            case 'NOT LIKE':
                return v.indexOf(q) < 0
            case 'ISEMPTY':
                return raw === ''
            case 'ISNOTEMPTY':
                return raw !== ''
        }
        throw new Error('sys_store_app (App Manager API): unsupported operator ' + c.op + '.')
    },

    /** In-memory sys_store_app query on the cached App Manager dataset (remote only). */
    _storeAppQuery: function (parts, orders, limit) {
        var parsed = this._storeParse((parts || []).concat(orders || []).join('^'))
        var rows = this._storeAppRows()
        var out = []
        for (var i = 0; i < rows.length; i++) {
            var ok = true
            for (var g = 0; g < parsed.groups.length && ok; g++) {
                var any = false
                for (var c = 0; c < parsed.groups[g].length && !any; c++) if (this._storeCond(rows[i], parsed.groups[g][c])) any = true
                ok = any
            }
            if (ok) out.push(rows[i])
        }
        if (parsed.orders.length) {
            var ord = parsed.orders
            out.sort(function (a, b) {
                for (var x = 0; x < ord.length; x++) {
                    var av = String(a[ord[x].field] || '').toLowerCase()
                    var bv = String(b[ord[x].field] || '').toLowerCase()
                    if (av < bv) return ord[x].desc ? 1 : -1
                    if (av > bv) return ord[x].desc ? -1 : 1
                }
                return 0
            })
        }
        var cap = limit > 0 ? limit : this.REMOTE_ROW_CAP
        return out.length > cap ? out.slice(0, cap) : out
    },

    /**
     * REST call to the current remote target (basic auth). Returns
     * { status, body (parsed JSON or null), text (truncated), error }.
     * Credentials are never logged or returned.
     */
    _rest: function (method, path, query, body, timeoutMs) {
        var out = { status: 0, body: null, text: '', error: null }
        var t = this._target
        if (!t) {
            out.error = 'No remote target instance selected.'
            return out
        }
        var qs = []
        if (query)
            for (var k in query)
                if (Object.prototype.hasOwnProperty.call(query, k) && query[k] !== null && query[k] !== undefined)
                    qs.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(query[k])))
        var endpoint = t.url + path + (qs.length ? (path.indexOf('?') > -1 ? '&' : '?') + qs.join('&') : '')
        var text = ''
        try {
            var rm = new sn_ws.RESTMessageV2()
            rm.setHttpMethod(String(method || 'GET').toLowerCase())
            rm.setEndpoint(endpoint)
            rm.setBasicAuth(t.username, t.password)
            rm.setRequestHeader('Accept', 'application/json')
            rm.setRequestHeader('Content-Type', 'application/json')
            rm.setHttpTimeout(timeoutMs || this.REST_TIMEOUT_MS)
            if (body !== null && body !== undefined) rm.setRequestBody(typeof body === 'string' ? body : JSON.stringify(body))
            var resp = rm.execute()
            out.status = this._int(resp.getStatusCode())
            text = String(resp.getBody() || '')
            if (!out.status || out.status < 0) {
                var em = ''
                try {
                    em = String(resp.getErrorMessage() || '')
                } catch (ee) {
                    em = ''
                }
                out.error = 'No response from ' + t.url + (em ? ': ' + em : '') + '.'
            }
        } catch (e) {
            out.error = 'Remote call to ' + t.url + ' failed: ' + e
        }
        if (text) {
            try {
                out.body = JSON.parse(text)
            } catch (pe) {
                out.body = null
            }
        }
        out.text = this._truncate(text, 2000)
        if (!out.error && out.status >= 400) {
            var detail = ''
            var err = out.body && out.body.error
            if (err) detail = String(err.message || '') + (err.detail ? ' (' + err.detail + ')' : '')
            else if (out.body && out.body.result && out.body.result.error) detail = String(out.body.result.error)
            detail = this._truncate(detail, 500)
            if (out.status === 401) out.error = 'Remote credentials rejected by ' + t.url + ' (HTTP 401). Check username/password on the remote instance; the user must be a local (non-SSO) account with a password set, not locked out, without MFA enforced for REST, and basic authentication must be allowed for REST APIs.'
            else if (out.status === 403)
                out.error = 'Access denied on ' + t.url + ' (HTTP 403' + (detail ? ': ' + detail : '') + '). The remote user must have the roles admin, snc_internal and sn_cicd.sys_ci_automation, and REST/Table API ACLs on the remote instance must allow it (see "Requirements for the user on the remote instance" in Manage instances).'
            else out.error = 'Remote HTTP ' + out.status + ' from ' + t.url + path + (detail ? ': ' + detail : '') + '.'
        }
        return out
    },

    /**
     * Remote single-app install (demo-data path) through the native batch
     * API, same payload shape as createSuiteBatch. -> { trackerId, error }.
     */
    _remoteInstall: function (appId, version, useDemoData, name) {
        var payload = {
            install_plan: {
                packages: [
                    {
                        id: appId,
                        type: 'application',
                        requested_version: String(version),
                        load_demo_data: Boolean(useDemoData),
                        notes: 'Parent Application: ' + name,
                    }
                ],
                product_id: appId,
                name: 'Install ' + name + ' ' + version,
                notes: '',
            },
            type: 'application',
        }
        var res = this._rest('POST', '/api/sn_appclient/v1/appmanager/product/install', null, payload, this.REST_LONG_TIMEOUT_MS)
        if (res.error) return { trackerId: '', error: res.error }
        var trackerId = this._findTrackerId(res.body, appId)
        if (!trackerId)
            return {
                trackerId: '',
                error: 'The remote instance did not return an install tracker id (' + this._truncate(res.text, 300) + ').',
            }
        return { trackerId: trackerId, error: null }
    },

    /** Tracker id from an App Manager response: known keys first, then any *tracker* key, then any 32-hex id. */
    _findTrackerId: function (body, excludeId) {
        if (!body) return ''
        var r = body.result !== undefined ? body.result : body
        if (typeof r === 'string') {
            try {
                r = JSON.parse(r)
            } catch (e) {
                return this._sysId(r)
            }
        }
        if (!r || typeof r !== 'object') return ''
        var known = [
            r.trackerId,
            r.tracker_id,
            r.batchInfo && r.batchInfo.execution_tracker_id,
            r.execution_tracker_id,
            r.links && r.links.progress && r.links.progress.id
        ]
        for (var i = 0; i < known.length; i++) {
            var id = this._sysId(known[i])
            if (id) return id
        }
        var self = this
        var anyHex = ''
        var walk = function (node, depth) {
            if (!node || typeof node !== 'object' || depth > 6) return ''
            for (var key in node) {
                if (!Object.prototype.hasOwnProperty.call(node, key)) continue
                var v = node[key]
                if (typeof v === 'string') {
                    var sid = self._sysId(v)
                    if (!sid || sid === excludeId) continue
                    if (/tracker/i.test(key)) return sid
                    if (!anyHex) anyHex = sid
                } else if (v && typeof v === 'object') {
                    var found = walk(v, depth + 1)
                    if (found) return found
                }
            }
            return ''
        }
        return walk(r, 0) || anyHex
    },

    /**
     * Connection probe for testInstance (uses the current target).
     * -> { ok, instanceName, message, error }
     */
    _probeTarget: function () {
        var t = this._target
        var out = { ok: false, instanceName: '', message: '', error: null }
        var pres = this._rest('GET', '/api/now/table/sys_properties', {
            sysparm_query: 'name=instance_name',
            sysparm_limit: '1',
            sysparm_fields: 'name,value',
        })
        if (pres.error) {
            out.error = pres.error
            return out
        }
        var prows = (pres.body && pres.body.result) || []
        out.instanceName = (prows.length && this._restValue(prows[0].value)) || this._hostOf(t.url)

        var ures = this._rest('GET', '/api/now/table/sys_user', {
            sysparm_query: 'user_name=' + String(t.username).replace(/\^/g, '^^'),
            sysparm_fields: 'sys_id',
            sysparm_limit: '1',
        })
        if (ures.error) {
            out.error = 'Connected to ' + out.instanceName + ', but the user record is not readable: ' + ures.error
            return out
        }
        var urows = (ures.body && ures.body.result) || []
        var userId = urows.length ? this._sysId(this._restValue(urows[0].sys_id)) : ''
        if (!userId) {
            out.error = 'Connected to ' + out.instanceName + ', but user ' + t.username + ' cannot read its own user record (admin role required).'
            return out
        }

        /* Best effort: role check. */
        var roleNote = ''
        var rres = this._rest('GET', '/api/now/table/sys_user_has_role', {
            sysparm_query: 'user=' + userId + '^role.nameINadmin,snc_internal',
            sysparm_fields: 'role.name',
            sysparm_limit: '50',
        })
        if (!rres.error) {
            var rrows = (rres.body && rres.body.result) || []
            var roles = []
            for (var i = 0; i < rrows.length; i++) {
                var rn = this._restValue(rrows[i]['role.name'])
                if (rn && roles.indexOf(rn) < 0) roles.push(rn)
            }
            if (roles.indexOf('admin') < 0) {
                out.error = 'Connected to ' + out.instanceName + ', but user ' + t.username + ' lacks the admin role.'
                return out
            }
            roleNote = ' (roles: ' + roles.join(', ') + ')'
        } else roleNote = ' (role check skipped: ' + rres.error + ')'

        out.ok = true
        out.message = 'Connected to ' + out.instanceName + ' as ' + t.username + roleNote + '.'
        return out
    },

    /** _suiteDepCheck that never throws (remote read errors become a skip reason). */
    _suiteDepCheckSafe: function (dep) {
        try {
            return this._suiteDepCheck(dep)
        } catch (e) {
            gs.warn(this.LOG + '_suiteDepCheck ' + dep.id + ': ' + e)
            return { name: dep.id, reason: 'Dependency could not be verified: ' + e }
        }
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
        var gr = this._gr(this.STORE_TABLE)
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
        /* Remote targets: chunk the IN list so the Table API GET URL stays short. */
        var chunk = this._target ? 100 : ids.length
        try {
            for (var c = 0; c < ids.length; c += chunk) {
                var av = this._gr(this.APP_VERSION_TABLE)
                av.addQuery('source_app_id', 'IN', ids.slice(c, c + chunk).join(','))
                av.addQuery('demo_data', 'has_demo_data')
                av.setLimit(5000)
                av.query()
                while (av.next()) {
                    var sid = String(av.getValue('source_app_id') || '')
                    if (targets[sid] && String(av.getValue('version') || '') === String(targets[sid])) out[sid] = true
                }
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
        /* Remote: same loop, evaluated in memory on the cached App Manager dataset
           (sys_store_app is not readable through the remote Table / Stats API). */
        var count = 0
        var gr = this._gr(this.STORE_TABLE)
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
            gr.addEncodedQuery(this._targetQuery())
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
            var gr = this._gr(this.WORKER_TABLE)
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
            var w = this._gr(this.WORKER_TABLE)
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
            var t = this._gr(this.TRACKER_TABLE)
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
            gr.addEncodedQuery(this._targetQuery())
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
            target: this._targetInfo(),
        }
    },

    _instanceInfo: function () {
        var info = this._emptyInfo()
        this._props(['instance_name', 'glide.war', 'glide.db.rdbms', 'glide.db.type', 'sn_appclient.apps_last_sync_time'])
        info.instanceName = this._prop('instance_name', '') || ''
        if (!info.instanceName && this._target) info.instanceName = this._hostOf(this._target.url)
        var war = this._prop('glide.war', '') || ''
        var build = ''
        try {
            var node = this._gr(this.CLUSTER_TABLE)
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
        info.dbType = this._prop('glide.db.rdbms', '') || this._prop('glide.db.type', '') || 'unknown'
        info.lastUpgraded = this._lastUpgraded()
        info.lastStoreSync = this._prop('sn_appclient.apps_last_sync_time', '') || ''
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
            var gr = this._gr(this.UPGRADE_TABLE)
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
                var av = this._gr(this.APP_VERSION_TABLE)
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
        var m2m = this._gr(this.SUITE_M2M_TABLE)
        m2m.addQuery('app_scope', 'IN', scopes.join(','))
        m2m.setLimit(200)
        m2m.query()
        var suiteId = ''
        while (m2m.next()) {
            suiteId = m2m.getValue('suite_config') || ''
            if (suiteId) break
        }
        if (!suiteId) return null

        var cfg = this._gr(this.SUITE_TABLE)
        if (!cfg.get(suiteId)) return null

        var apps = []
        var members = this._gr(this.SUITE_M2M_TABLE)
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
        var gr = this._gr(this.SUITE_TABLE)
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
        var gr = this._gr(this.SUITE_TABLE)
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
        var cfg = this._gr(this.SUITE_TABLE)
        if (!cfg.get(suiteId)) return null
        var suite = this._suiteInfo(cfg)

        var targets = {}
        var scopes = []
        var m2m = this._gr(this.SUITE_M2M_TABLE)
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
            var store = this._gr(this.STORE_TABLE)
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
            var av = this._gr(this.APP_VERSION_TABLE)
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
        var gr = this._gr(this.SUITE_TABLE)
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
                var av = this._gr(this.APP_VERSION_TABLE)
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
        var store = this._gr(this.STORE_TABLE)
        if (store.get(dep.id) && this._bool(store, 'active')) current = store.getValue('version') || ''
        if (current && this._cmpVersion(current, dep.version) >= 0) return null

        var av = this._gr(this.APP_VERSION_TABLE)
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
            var resolved = this._suiteDepCheckSafe(dep)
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
            log.setValue('u_target_instance', self._targetId())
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
            var cfg = this._gr(this.SUITE_TABLE)
            return cfg.get(suiteId) ? this._bool(cfg, 'installed') : false
        } catch (e) {
            gs.warn(this.LOG + '_suiteIsInstalled: ' + e)
            return false
        }
    },

    /** Newest batch install plan tagged gc_id:<suiteId> created since the row was created. */
    _alignBatchPlan: function (suiteId, since) {
        try {
            var bp = this._gr(this.BATCH_PLAN_TABLE)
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
        /* Each row is reconciled against ITS OWN target instance (empty = this
           instance); configs are loaded once per call. */
        var saved = this._target
        var configs = {}
        while (gr.next()) {
            summary.scanned++
            var status = ''
            try {
                var instanceId = this._sysId(gr.getValue('u_target_instance'))
                var usable = true
                if (!instanceId) this._target = null
                else {
                    if (configs[instanceId] === undefined) configs[instanceId] = this._loadInstance(instanceId)
                    var cfg = configs[instanceId]
                    if (cfg && !cfg.error) this._target = cfg
                    else {
                        usable = false
                        status = gr.getValue('u_status') || 'queued'
                        var rowStale =
                            status === 'queued' && !this._sysId(gr.getValue('u_progress_id'))
                                ? this._queuedIsStale(gr)
                                : this._isStale(gr)
                        if (rowStale)
                            status = this._finish(
                                gr,
                                'failed',
                                this._int(gr.getValue('u_percent_complete')),
                                'Target instance no longer available' + (cfg && cfg.error ? ': ' + cfg.error : '.')
                            )
                    }
                }
                if (usable) status = this._reconcileRow(gr)
            } catch (e) {
                gs.error(this.LOG + 'reconcile row ' + gr.getUniqueValue() + ': ' + e)
            }
            this._target = saved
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
            /* Plain queued rows never expire: the server dispatcher (_dispatchNext)
               launches them as soon as the instance is idle. Only queued suite rows
               (launched as one batch by the browser) can time out. */
            var stale =
                status === 'queued' && !progressId
                    ? this._isSuiteRow(gr) && this._queuedIsStale(gr)
                    : this._isStale(gr)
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
            var worker = this._gr(this.WORKER_TABLE)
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
            var tracker = this._gr(this.TRACKER_TABLE)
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
            var gr = this._gr(this.STORE_TABLE)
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
            gr.addEncodedQuery(this._targetQuery())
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
            gr.addEncodedQuery(this._targetQuery())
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
