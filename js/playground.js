(function () {
  var root = document.documentElement;
  var heroVisual = document.getElementById('hero-visual');
  var editor = document.getElementById('sql-editor');
  if (!heroVisual || !editor) return;

  var results = document.getElementById('sql-results');
  var statusEl = document.getElementById('sql-status');
  var runBtn = document.getElementById('sql-run');
  var resetBtn = document.getElementById('sql-reset');
  var samplesEl = document.getElementById('sql-samples');
  var kbdHint = document.getElementById('sql-kbd');
  var panel = document.querySelector('.sql-window');
  var panelBody = document.getElementById('sql-panel-body');
  var tabs = Array.prototype.slice.call(document.querySelectorAll('.sql-tab'));
  var sideEngines = Array.prototype.slice.call(document.querySelectorAll('.side-engine'));
  var recentList = document.getElementById('recent-list');
  var isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');
  var HISTORY_KEY = 'huey97.sqlHistory.v1';

  function loadHistory() {
    var empty = { duckdb: [], pg: [], sqlite: [] };
    try {
      var raw = localStorage.getItem(HISTORY_KEY);
      var data = raw ? JSON.parse(raw) : null;
      if (!data || typeof data !== 'object') return empty;
      ['duckdb', 'pg', 'sqlite'].forEach(function (k) {
        if (Array.isArray(data[k])) {
          empty[k] = data[k].filter(function (x) { return typeof x === 'string'; }).slice(0, 10);
        }
      });
    } catch (e) {}
    return empty;
  }

  var history = loadHistory();

  function saveHistory() {
    try { localStorage.setItem(HISTORY_KEY, JSON.stringify(history)); } catch (e) {}
  }

  function recordHistory(sql) {
    var s = (sql || '').trim();
    if (!s) return;
    if (s.length > 5000) s = s.slice(0, 5000);
    var arr = history[state.engine] || [];
    arr = arr.filter(function (x) { return x !== s; });
    arr.unshift(s);
    history[state.engine] = arr.slice(0, 10);
    saveHistory();
    renderRecent();
  }

  function suggestions() {
    if (state.engine === 'duckdb') {
      return [
        { name: 'analytics.sql', sql: SQL.duckdb.monthly },
        { name: 'jobs.sql', sql: SQL.duckdb.mix },
        { name: 'remote_csv.sql', sql: SQL.duckdb.remote }
      ];
    }
    if (state.engine === 'pg') {
      return [
        { name: 'analytics.sql', sql: SQL.pg.monthly },
        { name: 'recent.sql', sql: SQL.pg.recent }
      ];
    }
    return [
      { name: 'analytics.sql', sql: SQL.sqlite.monthly },
      { name: 'recent.sql', sql: SQL.sqlite.recent }
    ];
  }

  function historyName(sql) {
    var list = suggestions();
    for (var i = 0; i < list.length; i++) {
      if (list[i].sql === sql) return list[i].name;
    }
    var line = sql.replace(/\s+/g, ' ').trim().replace(/;\s*$/, '');
    return line.length > 38 ? line.slice(0, 37) + '…' : line;
  }

  function recentButton(sql, name) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'side-item side-history';
    btn.title = sql;
    var label = document.createElement('span');
    label.className = 'history-label';
    label.textContent = name;
    btn.appendChild(label);
    btn.addEventListener('click', function () {
      setEditorSQL(sql);
      drafts[state.engine] = sql;
      runSQL(sql);
    });
    recentList.appendChild(btn);
  }

  function renderRecent() {
    if (!recentList) return;
    recentList.textContent = '';
    var arr = (history[state.engine] || []).slice(0, 4);
    if (arr.length) {
      arr.forEach(function (sql) { recentButton(sql, historyName(sql)); });
      return;
    }
    suggestions().slice(0, 3).forEach(function (item) {
      recentButton(item.sql, item.name);
    });
  }

  var VENDOR_DUCKDB_MODULE = new URL('vendor/duckdb/duckdb-browser.mjs', document.baseURI).href;
  var VENDOR_PGLITE_MODULE = new URL('vendor/pglite/index.js', document.baseURI).href;
  var DUCKDB_MODULE_MIRRORS = [
    'https://esm.sh/@duckdb/duckdb-wasm@1.32.0',
    'https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@1.32.0/+esm'
  ];
  var DUCKDB_CDN_MIRRORS = [
    'https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@1.32.0/dist/',
    'https://unpkg.com/@duckdb/duckdb-wasm@1.32.0/dist/'
  ];
  var VENDOR_DUCKDB_BASE = new URL('vendor/duckdb/', document.baseURI).href;
  var PGLITE_MODULE_MIRRORS = [
    'https://cdn.npmmirror.com/packages/@electric-sql/pglite/0.6.3/files/dist/index.js',
    'https://unpkg.com/@electric-sql/pglite@0.6.3/dist/index.js'
  ];
  var REMOTE_CSVS = [
    'https://cdn.jsdelivr.net/gh/mwaskom/seaborn-data@master/iris.csv',
    'https://raw.githubusercontent.com/mwaskom/seaborn-data/master/iris.csv',
    'https://cdn.statically.io/gh/mwaskom/seaborn-data/master/iris.csv'
  ];

  function importFirst(urls, timeoutMs) {
    var attempts = urls.map(function (url) {
      return Promise.race([
        import(url),
        new Promise(function (_, reject) {
          setTimeout(function () { reject(new Error('Import timeout: ' + url)); }, timeoutMs);
        })
      ]);
    });
    return Promise.any(attempts);
  }

  function raceFetch(bases, name, timeoutMs) {
    return new Promise(function (resolve, reject) {
      var ended = false;
      var pending = bases.length;
      var ctrls = [];
      var timers = [];

      function finish(fn, val) {
        if (ended) return;
        ended = true;
        timers.forEach(clearTimeout);
        ctrls.forEach(function (c) { try { c.abort(); } catch (e) {} });
        fn(val);
      }

      function attempt(i) {
        if (ended) return;
        var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
        if (ctrl) ctrls.push(ctrl);
        fetch(bases[i] + name, ctrl ? { signal: ctrl.signal } : undefined)
          .then(function (res) {
            if (!res.ok) throw new Error('HTTP ' + res.status + ' — ' + bases[i]);
            return res.arrayBuffer();
          })
          .then(function (buf) { finish(resolve, buf); })
          .catch(function (err) {
            pending--;
            if (pending === 0) {
              finish(reject, new Error('Could not load ' + name + '. ' + (err && err.message ? err.message : '')));
            }
          });
      }

      attempt(0);
      for (var i = 1; i < bases.length; i++) {
        (function (idx) {
          timers.push(setTimeout(function () { attempt(idx); }, idx * 1500));
        })(i);
      }
      timers.push(setTimeout(function () {
        finish(reject, new Error('Timed out loading ' + name));
      }, timeoutMs));
    });
  }

  function fetchAsset(name, timeoutMs) {
    return raceFetch(DUCKDB_CDN_MIRRORS, name, timeoutMs)
      .catch(function () { return raceFetch([VENDOR_DUCKDB_BASE], name, timeoutMs * 2); });
  }

  var SQL = {
    duckdb: {
      monthly: "SELECT\n  strftime(created_at, '%Y-%m') AS month,\n  count_if(engine = 'duckdb') AS duckdb_jobs,\n  round(approx_quantile(latency_ms, 0.95), 1) AS p95_ms\nFROM query_log\nGROUP BY 1\nORDER BY 1 DESC;",
      mix: "SELECT\n  engine,\n  count(*) AS jobs,\n  round(avg(latency_ms), 1) AS avg_ms,\n  round(max(latency_ms), 1) AS max_ms\nFROM query_log\nGROUP BY engine\nORDER BY jobs DESC;",
      remote: "SELECT\n  species,\n  count(*) AS flowers,\n  round(avg(sepal_length), 2) AS avg_sepal,\n  round(avg(petal_length), 2) AS avg_petal\nFROM 'iris.csv'\nGROUP BY 1\nORDER BY flowers DESC;"
    },
    pg: {
      monthly: "SELECT\n  to_char(created_at, 'YYYY-MM') AS month,\n  (count(*) FILTER (WHERE engine = 'duckdb'))::int AS duckdb_jobs,\n  round(percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms)::numeric, 1)::float8 AS p95_ms\nFROM query_log\nGROUP BY 1\nORDER BY 1 DESC;",
      recent: "SELECT * FROM query_log\nORDER BY created_at DESC\nLIMIT 8;"
    },
    sqlite: {
      monthly: "SELECT\n  substr(created_at, 1, 7) AS month,\n  sum(engine = 'duckdb') AS duckdb_jobs,\n  round(avg(latency_ms), 1) AS avg_ms\nFROM query_log\nGROUP BY 1\nORDER BY 1 DESC;",
      recent: "SELECT * FROM query_log\nORDER BY created_at DESC\nLIMIT 8;"
    }
  };

  var SEED = {
    duckdb: [
      "CREATE TABLE query_log(created_at TIMESTAMP, engine VARCHAR, latency_ms DOUBLE);",
      "INSERT INTO query_log SELECT TIMESTAMP '2026-10-01' + INTERVAL (i % 80) DAY, CASE WHEN i % 3 = 0 THEN 'duckdb' ELSE 'postgres' END, 8 + (i * 37 % 90) / 10.0 FROM range(0, 240) t(i);"
    ],
    pg: "CREATE TABLE query_log(created_at TIMESTAMP, engine TEXT, latency_ms DOUBLE PRECISION);\nINSERT INTO query_log SELECT TIMESTAMP '2026-10-01' + (i % 80) * INTERVAL '1 day', CASE WHEN i % 3 = 0 THEN 'duckdb' ELSE 'postgres' END, 8 + (i * 37 % 90) / 10.0 FROM generate_series(0, 239) AS i;",
    sqlite: "CREATE TABLE query_log(created_at TEXT, engine TEXT, latency_ms REAL);\nWITH RECURSIVE i(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM i WHERE n < 239)\nINSERT INTO query_log\nSELECT date('2026-10-01', '+' || (n % 80) || ' days'),\n  CASE WHEN n % 3 = 0 THEN 'duckdb' ELSE 'postgres' END,\n  8 + (n * 37 % 90) / 10.0\nFROM i;"
  };

  var SQLJS_SOURCES = [
    'https://cdn.npmmirror.com/packages/sql.js/1.17.0/files/dist/',
    'https://unpkg.com/sql.js@1.17.0/dist/',
    'https://cdn.jsdelivr.net/npm/sql.js@1.17.0/dist/',
    new URL('vendor/sqljs/', document.baseURI).href
  ];

  var engines = {
    duckdb: { ready: false, promise: null, db: null, conn: null },
    pg: { ready: false, promise: null, db: null },
    sqlite: { ready: false, promise: null, db: null }
  };

  var drafts = { duckdb: null, pg: null };
  var state = { engine: 'duckdb', busy: false };

  function L() {
    var zh = root.dataset.uiLang === 'zh';
    return zh ? {
      ready: '就绪',
      loading: '引擎加载中…',
      running: '执行中…',
      failed: '查询失败',
      fetching: '正在拉取远程 CSV…',
      rowsFmt: function (n, ms) { return n + ' 行 · ' + ms.toFixed(0) + ' 毫秒'; },
      truncated: '仅显示前 200 行',
      emptyHint: '运行查询后在这里查看结果。',
      runHint: '执行',
      executed: '语句已执行。',
      errorTitle: '查询失败',
      sampleMonthly: '月度 p95 延迟',
      sampleMix: '各引擎作业数',
      sampleRecent: '最近记录',
      sampleRemote: '远程 CSV ↗'
    } : {
      ready: 'Ready',
      loading: 'Loading engine…',
      running: 'Running…',
      failed: 'Query failed',
      fetching: 'Fetching remote CSV…',
      rowsFmt: function (n, ms) { return n + ' rows · ' + ms.toFixed(0) + ' ms'; },
      truncated: 'Showing first 200 rows',
      emptyHint: 'Run a query to see results.',
      runHint: 'to run',
      executed: 'Statement executed.',
      errorTitle: 'Query failed',
      sampleMonthly: 'Monthly p95 latency',
      sampleMix: 'Jobs by engine',
      sampleRecent: 'Recent rows',
      sampleRemote: 'Remote CSV ↗'
    };
  }

  function errText(err) {
    return (err && err.message) ? err.message : String(err);
  }

  function setStatus(text, isError) {
    statusEl.textContent = text || '';
    statusEl.classList.toggle('is-error', !!isError);
  }

  function setBusy(busy) {
    state.busy = busy;
    runBtn.disabled = busy;
    resetBtn.disabled = busy;
    if (panel) panel.classList.toggle('is-busy', busy);
    tabs.forEach(function (t) { t.setAttribute('aria-disabled', String(busy)); });
  }

  function showLoading(text) {
    results.textContent = '';
    var wrap = document.createElement('div');
    wrap.className = 'sql-loading';
    var spin = document.createElement('span');
    spin.className = 'spinner';
    spin.setAttribute('aria-hidden', 'true');
    var label = document.createElement('span');
    label.textContent = text;
    wrap.appendChild(spin);
    wrap.appendChild(label);
    results.appendChild(wrap);
  }

  function renderEmpty() {
    var l = L();
    results.textContent = '';
    var empty = document.createElement('div');
    empty.className = 'sql-empty';
    var text = document.createElement('div');
    text.className = 'sql-empty-text';
    text.textContent = l.emptyHint;
    var hint = document.createElement('p');
    hint.className = 'sql-empty-hint';
    var kb = document.createElement('kbd');
    kb.textContent = isMac ? '⌘ ↵' : 'Ctrl ↵';
    hint.appendChild(kb);
    hint.appendChild(document.createTextNode(' ' + l.runHint));
    empty.appendChild(text);
    empty.appendChild(hint);
    results.appendChild(empty);
  }

  function renderExecuted() {
    results.textContent = '';
    var box = document.createElement('div');
    box.className = 'sql-empty';
    var text = document.createElement('div');
    text.className = 'sql-empty-text';
    text.textContent = L().executed;
    box.appendChild(text);
    results.appendChild(box);
  }

  function renderError(message) {
    results.textContent = '';
    var box = document.createElement('div');
    box.className = 'sql-error';
    box.setAttribute('role', 'alert');
    box.textContent = L().errorTitle + '\n\n' + message;
    results.appendChild(box);
  }

  function fmt(v) {
    if (v === null || v === undefined) return null;
    if (typeof v === 'bigint') return v.toString();
    if (v instanceof Date) {
      var pad = function (n) { return (n < 10 ? '0' : '') + n; };
      var date = v.getFullYear() + '-' + pad(v.getMonth() + 1) + '-' + pad(v.getDate());
      if (v.getHours() === 0 && v.getMinutes() === 0 && v.getSeconds() === 0) return date;
      return date + ' ' + pad(v.getHours()) + ':' + pad(v.getMinutes()) + ':' + pad(v.getSeconds());
    }
    if (typeof v === 'object') {
      try {
        var s = String(v);
        if (s !== '[object Object]') return s;
        return JSON.stringify(v);
      } catch (e) {
        return String(v);
      }
    }
    return String(v);
  }

  function renderTable(columns, rows, ms) {
    var l = L();
    results.textContent = '';

    var meta = document.createElement('div');
    meta.className = 'sql-result-meta';
    var left = document.createElement('span');
    left.textContent = l.rowsFmt(rows.length, ms);
    meta.appendChild(left);
    if (rows.length > 200) {
      var right = document.createElement('span');
      right.textContent = l.truncated;
      meta.appendChild(right);
    }
    results.appendChild(meta);

    var isNum = columns.map(function (_, i) {
      var seen = false;
      for (var r = 0; r < Math.min(rows.length, 30); r++) {
        var v = rows[r][i];
        if (v === null || v === undefined) continue;
        seen = true;
        var s = fmt(v);
        if (s === null || !/^-?\d+(\.\d+)?$/.test(s)) return false;
      }
      return seen;
    });

    var scroll = document.createElement('div');
    scroll.className = 'sql-table-scroll';
    var table = document.createElement('table');
    table.className = 'sql-table';

    var thead = document.createElement('thead');
    var htr = document.createElement('tr');
    columns.forEach(function (name, i) {
      var th = document.createElement('th');
      th.textContent = name;
      th.scope = 'col';
      if (isNum[i]) th.className = 'num';
      htr.appendChild(th);
    });
    thead.appendChild(htr);
    table.appendChild(thead);

    var tbody = document.createElement('tbody');
    rows.slice(0, 200).forEach(function (row) {
      var tr = document.createElement('tr');
      columns.forEach(function (_, i) {
        var td = document.createElement('td');
        var text = fmt(row[i]);
        if (text === null) {
          td.textContent = 'NULL';
          td.className = 'null' + (isNum[i] ? ' num' : '');
        } else {
          td.textContent = text;
          if (isNum[i]) td.className = 'num';
        }
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    scroll.appendChild(table);
    results.appendChild(scroll);
  }

  async function initDuckDB() {
    var duckdb;
    try {
      duckdb = await importFirst(DUCKDB_MODULE_MIRRORS, 12000);
    } catch (e) {
      duckdb = await import(VENDOR_DUCKDB_MODULE);
    }

    var buffers = await Promise.all([
      fetchAsset('duckdb-browser-eh.worker.js', 45000),
      fetchAsset('duckdb-eh.wasm', 120000)
    ]);

    var workerUrl = URL.createObjectURL(new Blob([buffers[0]], { type: 'text/javascript' }));
    var wasmUrl = URL.createObjectURL(new Blob([buffers[1]], { type: 'application/wasm' }));
    var worker = new Worker(workerUrl);
    var logger = duckdb.VoidLogger ? new duckdb.VoidLogger() : new duckdb.ConsoleLogger();
    var db = new duckdb.AsyncDuckDB(logger, worker);
    await db.instantiate(wasmUrl, undefined);
    URL.revokeObjectURL(wasmUrl);
    URL.revokeObjectURL(workerUrl);

    var conn = await db.connect();
    await conn.query(SEED.duckdb[0]);
    await conn.query(SEED.duckdb[1]);
    engines.duckdb.db = db;
    engines.duckdb.conn = conn;
  }

  async function initPGlite() {
    var mod;
    try {
      mod = await importFirst(PGLITE_MODULE_MIRRORS, 10000);
    } catch (e) {
      mod = await import(VENDOR_PGLITE_MODULE);
    }

    var db;
    try {
      db = await mod.PGlite.create();
    } catch (err) {
      var fallback = await import(VENDOR_PGLITE_MODULE);
      db = await fallback.PGlite.create();
    }

    await db.exec(SEED.pg);
    engines.pg.db = db;
  }

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = src;
      s.async = true;
      s.onload = resolve;
      s.onerror = function () { reject(new Error('Script failed: ' + src)); };
      document.head.appendChild(s);
    });
  }

  async function initSqlite() {
    var lastErr = null;
    for (var i = 0; i < SQLJS_SOURCES.length; i++) {
      var base = SQLJS_SOURCES[i];
      try {
        if (!window.initSqlJs) await loadScript(base + 'sql-wasm.js');
        var SQLModule = await window.initSqlJs({
          locateFile: function (file) { return base + file; }
        });
        var db = new SQLModule.Database();
        db.exec(SEED.sqlite);
        engines.sqlite.db = db;
        return;
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr || new Error('Could not load sql.js');
  }

  function ensureEngine(engine) {
    var st = engines[engine];
    if (st.ready) return Promise.resolve();
    if (!st.promise) {
      var initFn = engine === 'duckdb' ? initDuckDB : engine === 'sqlite' ? initSqlite : initPGlite;
      st.promise = initFn()
        .then(function () { st.ready = true; })
        .catch(function (err) {
          st.promise = null;
          throw err;
        });
    }
    return st.promise;
  }

  function prepareEngine(engine) {
    var l = L();
    var st = engines[engine];
    if (st.ready) {
      if (!state.busy) setStatus(l.ready);
      return;
    }
    if (!state.busy) setStatus(l.loading);
    ensureEngine(engine).then(function () {
      if (!state.busy && state.engine === engine) setStatus(l.ready);
    }).catch(function (err) {
      if (state.engine === engine) {
        setStatus(l.failed, true);
        renderError(errText(err));
      }
    });
  }

  async function query(engine, sql) {
    if (engine === 'duckdb') {
      var table = await engines.duckdb.conn.query(sql);
      var fields = table.schema.fields;
      var names = fields.map(function (f) { return f.name; });
      if (!names.length) return { executed: true };
      var rows = table.toArray().map(function (row) {
        var obj = row.toJSON();
        return fields.map(function (field) {
          var v = obj[field.name];
          var type = field.type || {};
          var typeId = type.typeId;
          var num = typeof v === 'bigint' ? Number(v) : v;

          if (typeId === 7 && v !== null && v !== undefined) {
            var scale = typeof type.scale === 'number' ? type.scale : 0;
            var raw = typeof num === 'number' ? num : Number(String(v));
            return raw / Math.pow(10, scale);
          }
          if ((typeId === 8 || typeId === 10) && typeof num === 'number') {
            return new Date(num);
          }
          if (typeId === 9 && typeof num === 'number') {
            var factor = type.unit === 0 ? 1 : type.unit === 1 ? 1e3 : type.unit === 2 ? 1e6 : 1e9;
            var seconds = num / factor;
            var pad = function (n) { return (n < 10 ? '0' : '') + n; };
            var hh = Math.floor(seconds / 3600);
            var mm = Math.floor((seconds % 3600) / 60);
            var ss = Math.floor(seconds % 60);
            return pad(hh) + ':' + pad(mm) + ':' + pad(ss);
          }
          return v;
        });
      });
      return { columns: names, rows: rows };
    }
    if (engine === 'sqlite') {
      var res = engines.sqlite.db.exec(sql);
      if (!res || !res.length) return { executed: true };
      var last = res[res.length - 1];
      if (!last.columns || !last.columns.length) return { executed: true };
      return { columns: last.columns, rows: last.values };
    }
    // PostgreSQL always uses the simple query protocol (PGlite exec),
    // so single statements, multi-statement scripts and DDL all work.
    var resList = await engines.pg.db.exec(sql);
    var res = Array.isArray(resList) ? resList[resList.length - 1] : resList;
    if (!res || !res.fields || !res.fields.length) {
      return { executed: true };
    }
    var cols = res.fields.map(function (f) { return f.name; });
    var list = res.rows.map(function (r) {
      return Array.isArray(r) ? r : cols.map(function (k) { return r[k]; });
    });
    return { columns: cols, rows: list };
  }

  async function runSQL(sql) {
    if (state.busy) return;
    recordHistory(sql);
    var engine = state.engine;
    var l = L();
    setBusy(true);
    try {
      if (!engines[engine].ready) {
        setStatus(l.loading);
        showLoading(l.loading);
        await ensureEngine(engine);
      }
      setStatus(l.running);
      showLoading(l.running);
      var t0 = performance.now();
      var out = await query(engine, sql);
      var ms = performance.now() - t0;
      if (state.engine === engine) {
        if (out.executed) renderExecuted();
        else renderTable(out.columns, out.rows, ms);
        setStatus(l.ready);
      }
    } catch (err) {
      setStatus(l.failed, true);
      renderError(errText(err));
    } finally {
      setBusy(false);
    }
  }

  async function fetchRemoteCSV() {
    var lastErr = null;
    for (var i = 0; i < REMOTE_CSVS.length; i++) {
      var url = REMOTE_CSVS[i];
      var ctrl = new AbortController();
      var timer = setTimeout(function () { ctrl.abort(); }, 12000);
      try {
        var resp = await fetch(url, { signal: ctrl.signal });
        clearTimeout(timer);
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        return new Uint8Array(await resp.arrayBuffer());
      } catch (err) {
        clearTimeout(timer);
        lastErr = err;
      }
    }
    throw new Error('Could not reach any CSV mirror.\n' + errText(lastErr));
  }

  async function runRemoteCSV() {
    if (state.busy) return;
    var l = L();
    setBusy(true);
    try {
      setStatus(l.fetching);
      showLoading(l.fetching);
      await ensureEngine('duckdb');
      var buf = await fetchRemoteCSV();
      await engines.duckdb.db.dropFile('iris.csv').catch(function () {});
      await engines.duckdb.db.registerFileBuffer('iris.csv', buf);
      setEditorSQL(SQL.duckdb.remote);
      drafts.duckdb = editor.value;
      setBusy(false);
      await runSQL(SQL.duckdb.remote);
    } catch (err) {
      setStatus(l.failed, true);
      renderError(errText(err));
    } finally {
      setBusy(false);
    }
  }

  function sampleDefs() {
    var l = L();
    if (state.engine === 'duckdb') {
      return [
        { key: 'monthly', label: l.sampleMonthly },
        { key: 'mix', label: l.sampleMix },
        { remote: true, label: l.sampleRemote }
      ];
    }
    if (state.engine === 'sqlite') {
      return [
        { key: 'monthly', label: l.sampleMonthly },
        { key: 'recent', label: l.sampleRecent }
      ];
    }
    return [
      { key: 'monthly', label: l.sampleMonthly },
      { key: 'recent', label: l.sampleRecent }
    ];
  }

  function renderSamples() {
    Array.prototype.slice.call(samplesEl.querySelectorAll('.sample-chip')).forEach(function (chip) {
      chip.remove();
    });
    sampleDefs().forEach(function (def) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'sample-chip';
      btn.textContent = def.label;
      if (def.remote) btn.dataset.remote = '1';
      else btn.dataset.sqlKey = def.key;
      samplesEl.appendChild(btn);
    });
  }

  samplesEl.addEventListener('click', function (e) {
    if (state.busy) return;
    var chip = e.target.closest('.sample-chip');
    if (!chip) return;
    if (chip.dataset.remote) {
      runRemoteCSV();
      return;
    }
    var sql = SQL[state.engine][chip.dataset.sqlKey];
    if (!sql) return;
    setEditorSQL(sql);
    drafts[state.engine] = sql;
    runSQL(sql);
  });

  function selectTabUI(engine) {
    tabs.forEach(function (t) {
      var sel = t.dataset.engine === engine;
      t.setAttribute('aria-selected', String(sel));
      t.tabIndex = sel ? 0 : -1;
    });
    sideEngines.forEach(function (btn) {
      var sel = btn.dataset.engine === engine;
      btn.classList.toggle('is-active', sel);
      btn.setAttribute('aria-pressed', String(sel));
    });
    if (panelBody) panelBody.setAttribute('aria-labelledby', 'sql-tab-' + engine);
    renderRecent();
  }

  function activateTab(engine) {
    if (state.busy || state.engine === engine) return;
    drafts[state.engine] = editor.value;
    state.engine = engine;
    selectTabUI(engine);
    renderSamples();
    renderEmpty();
    setStatus('');
    setEditorSQL(drafts[engine] || SQL[engine].monthly);
    prepareEngine(engine);
  }

  tabs.forEach(function (tab) {
    tab.addEventListener('click', function () { activateTab(tab.dataset.engine); });
  });

  sideEngines.forEach(function (btn) {
    btn.addEventListener('click', function () {
      activateTab(btn.dataset.engine);
      btn.blur();
    });
  });

  document.querySelector('.sql-tabs').addEventListener('keydown', function (e) {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    var idx = tabs.indexOf(document.activeElement);
    if (idx === -1) idx = 0;
    var next = e.key === 'ArrowRight' ? (idx + 1) % tabs.length : (idx + tabs.length - 1) % tabs.length;
    tabs[next].focus();
    activateTab(tabs[next].dataset.engine);
  });

  function setEditorSQL(sql) {
    editor.value = sql;
    editor.scrollTop = 0;
    try { editor.setSelectionRange(0, 0); } catch (e) {}
  }

  runBtn.addEventListener('click', function () { runSQL(editor.value); });

  resetBtn.addEventListener('click', function () {
    setEditorSQL(SQL[state.engine].monthly);
    drafts[state.engine] = editor.value;
    renderEmpty();
    setStatus(engines[state.engine].ready ? L().ready : '');
  });

  editor.addEventListener('keydown', function (e) {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      runSQL(editor.value);
      return;
    }
    if (e.key === 'Escape') {
      editor.blur();
      return;
    }
    if (e.key === 'Tab' && !e.shiftKey) {
      e.preventDefault();
      var start = editor.selectionStart;
      var end = editor.selectionEnd;
      editor.setRangeText('  ', start, end, 'end');
      editor.selectionStart = editor.selectionEnd = start + 2;
    }
  });

  if (kbdHint) kbdHint.textContent = isMac ? '⌘ ↵' : 'Ctrl ↵';

  selectTabUI(state.engine);
  renderSamples();
  renderRecent();
  drafts[state.engine] = SQL[state.engine].monthly;
  setEditorSQL(drafts[state.engine]);

  if ('IntersectionObserver' in window) {
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (entry.isIntersecting) {
          io.disconnect();
          if (!(navigator.connection && navigator.connection.saveData)) {
            prepareEngine(state.engine);
          }
        }
      });
    }, { rootMargin: '0px' });
    io.observe(heroVisual);
  }

  document.addEventListener('uilangchange', function () {
    renderSamples();
    renderRecent();
    if (results.querySelector('.sql-empty')) renderEmpty();
    if (kbdHint) kbdHint.textContent = isMac ? '⌘ ↵' : 'Ctrl ↵';
    if (!state.busy && !statusEl.classList.contains('is-error')) {
      setStatus(engines[state.engine].ready ? L().ready : '');
    }
  });
})();
