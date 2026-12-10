(function () {
  var root = document.documentElement;
  var themeMeta = document.getElementById('theme-color');
  var themeBtn = document.getElementById('theme-toggle');
  var langBtns = Array.prototype.slice.call(document.querySelectorAll('[data-set-lang]'));
  var labels = {
    en: { toDark: 'Switch to dark theme', toLight: 'Switch to light theme', openMenu: 'Open menu', closeMenu: 'Close menu' },
    zh: { toDark: '切换到深色模式', toLight: '切换到浅色模式', openMenu: '打开菜单', closeMenu: '关闭菜单' }
  };

  function currentLang() { return root.dataset.uiLang === 'zh' ? 'zh' : 'en'; }
  function currentTheme() { return root.dataset.theme === 'dark' ? 'dark' : 'light'; }
  function updateThemeLabel() {
    if (themeBtn) themeBtn.setAttribute('aria-label', currentTheme() === 'dark' ? labels[currentLang()].toLight : labels[currentLang()].toDark);
  }

  var menuBtn = document.getElementById('menu-toggle');
  var navLinks = document.getElementById('nav-links');
  function updateMenuLabel(open) {
    if (!menuBtn) return;
    menuBtn.setAttribute('aria-label', labels[currentLang()][open ? 'closeMenu' : 'openMenu']);
  }
  function closeMenu(restoreFocus) {
    if (!navLinks) return;
    navLinks.classList.remove('open');
    if (menuBtn) {
      menuBtn.setAttribute('aria-expanded', 'false');
      if (restoreFocus) menuBtn.focus();
    }
    updateMenuLabel(false);
  }
  if (menuBtn && navLinks) {
    menuBtn.addEventListener('click', function () {
      var open = navLinks.classList.toggle('open');
      menuBtn.setAttribute('aria-expanded', String(open));
      updateMenuLabel(open);
    });
    navLinks.addEventListener('click', function (e) {
      if (e.target.closest('a')) closeMenu();
    });
    document.addEventListener('click', function (e) {
      if (navLinks.classList.contains('open') && !e.target.closest('.site-header')) closeMenu();
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && navLinks.classList.contains('open')) closeMenu(true);
    });
    window.addEventListener('resize', function () {
      if (window.innerWidth > 900) closeMenu();
    });
  }

  if (themeBtn) {
    themeBtn.addEventListener('click', function () {
      var t = currentTheme() === 'dark' ? 'light' : 'dark';
      root.dataset.theme = t;
      try { localStorage.setItem('theme', t); } catch (e) {}
      if (themeMeta) themeMeta.setAttribute('content', t === 'dark' ? '#191919' : '#FFFFFF');
      updateThemeLabel();
    });
  }

  langBtns.forEach(function (btn) {
    btn.addEventListener('click', function () {
      var l = btn.dataset.setLang === 'zh' ? 'zh' : 'en';
      root.dataset.uiLang = l;
      try { localStorage.setItem('lang', l); } catch (e) {}
      langBtns.forEach(function (b) { b.setAttribute('aria-pressed', String(b.dataset.setLang === l)); });
      updateThemeLabel();
      updateMenuLabel(navLinks && navLinks.classList.contains('open'));
      updateReadingTime();
    });
  });
  langBtns.forEach(function (b) { b.setAttribute('aria-pressed', String(b.dataset.setLang === currentLang())); });
  updateThemeLabel();
  updateMenuLabel(false);

  var mount = document.getElementById('article-content');
  var tocEl = document.getElementById('article-toc');
  if (!mount) return;

  var mdFile = document.body.dataset.md || 'databricks-lakebase.md';
  var diagramKey = document.body.dataset.diagram || 'lakebase';

  var DIAGRAMS = {
    lakebase: [
      '<svg viewBox="0 0 960 330" role="img" aria-label="Lakebase 架构示意">',
      '<defs><marker id="fd-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z"></path></marker></defs>',
      '<rect class="fd-cluster" x="365" y="36" width="350" height="262" rx="14"></rect>',
      '<text class="fd-sub" x="383" y="60">Lakebase 存储层</text>',
      '<rect class="fd-cluster" x="745" y="36" width="195" height="262" rx="14"></rect>',
      '<text class="fd-sub" x="763" y="60">Databricks 湖仓</text>',
      '<rect class="fd-node" x="20" y="138" width="108" height="50" rx="10"></rect>',
      '<text class="fd-text" x="74" y="161" text-anchor="middle">应用 / Agent</text>',
      '<text class="fd-sub" x="74" y="178" text-anchor="middle">SQL</text>',
      '<rect class="fd-core" x="170" y="96" width="154" height="62" rx="10"></rect>',
      '<text class="fd-text" x="247" y="121" text-anchor="middle">PG 计算节点</text>',
      '<text class="fd-sub" x="247" y="139" text-anchor="middle">事务 / 查询</text>',
      '<rect class="fd-node" x="170" y="226" width="154" height="50" rx="10"></rect>',
      '<text class="fd-text" x="247" y="248" text-anchor="middle">只读 / 分支计算</text>',
      '<text class="fd-sub" x="247" y="265" text-anchor="middle">同分支 reader</text>',
      '<rect class="fd-data" x="390" y="74" width="136" height="58" rx="10"></rect>',
      '<text class="fd-text" x="458" y="98" text-anchor="middle">Safekeeper 多数派</text>',
      '<text class="fd-sub" x="458" y="116" text-anchor="middle">WAL 持久化</text>',
      '<rect class="fd-data" x="590" y="74" width="100" height="58" rx="10"></rect>',
      '<text class="fd-text" x="640" y="98" text-anchor="middle">对象存储</text>',
      '<text class="fd-sub" x="640" y="116" text-anchor="middle">持久化</text>',
      '<rect class="fd-core" x="390" y="178" width="150" height="58" rx="10"></rect>',
      '<text class="fd-text" x="465" y="202" text-anchor="middle">Pageserver</text>',
      '<text class="fd-sub" x="465" y="220" text-anchor="middle">物化页面 / LSN</text>',
      '<rect class="fd-node" x="765" y="70" width="155" height="50" rx="10"></rect>',
      '<text class="fd-text" x="842" y="92" text-anchor="middle">Unity Catalog</text>',
      '<text class="fd-sub" x="842" y="109" text-anchor="middle">目录 / 授权</text>',
      '<rect class="fd-core" x="765" y="183" width="155" height="66" rx="10"></rect>',
      '<text class="fd-text" x="842" y="208" text-anchor="middle">Lakehouse//RT</text>',
      '<text class="fd-sub" x="842" y="226" text-anchor="middle">独立分析计算 · Beta</text>',
      '<path class="fd-line" d="M128,157 L150,157 L150,127 L166,127" marker-end="url(#fd-arrow)"></path>',
      '<text class="fd-label" x="139" y="148" text-anchor="middle">SQL</text>',
      '<path class="fd-line" d="M324,120 L386,120" marker-end="url(#fd-arrow)"></path>',
      '<text class="fd-label" x="355" y="111" text-anchor="middle">WAL</text>',
      '<path class="fd-line" d="M458,132 L458,174" marker-end="url(#fd-arrow)"></path>',
      '<text class="fd-label" x="466" y="155">消费 WAL</text>',
      '<path class="fd-line" d="M516,178 L600,138" marker-end="url(#fd-arrow)"></path>',
      '<text class="fd-label" x="552" y="152" text-anchor="middle">持久化</text>',
      '<path class="fd-line" d="M388,192 L340,192 L340,154 L328,154" marker-end="url(#fd-arrow)"></path>',
      '<text class="fd-label" x="344" y="183">页面 / LSN</text>',
      '<path class="fd-line" d="M388,224 L340,224 L340,250 L328,250" marker-end="url(#fd-arrow)"></path>',
      '<path class="fd-line" d="M540,207 H720 V216 H761" marker-end="url(#fd-arrow)"></path>',
      '<text class="fd-label" x="590" y="198" text-anchor="middle">快照 + 近期变更</text>',
      '<path class="fd-line" d="M842,120 L842,179" marker-end="url(#fd-arrow)"></path>',
      '<text class="fd-label" x="850" y="152">权限 / 凭据</text>',
      '</svg>'
    ].join(''),
    rds: [
      '<svg viewBox="0 0 900 310" role="img" aria-label="rds_duckdb 查询转发与增量同步示意">',
      '<defs><marker id="fd-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z"></path></marker></defs>',
      '<rect class="fd-cluster" x="168" y="26" width="712" height="256" rx="14"></rect>',
      '<text class="fd-sub" x="186" y="50">RDS PostgreSQL 实例</text>',
      '<rect class="fd-node" x="20" y="126" width="112" height="50" rx="10"></rect>',
      '<text class="fd-text" x="76" y="149" text-anchor="middle">应用</text>',
      '<text class="fd-sub" x="76" y="166" text-anchor="middle">SQL 客户端</text>',
      '<rect class="fd-core" x="198" y="64" width="178" height="58" rx="10"></rect>',
      '<text class="fd-text" x="287" y="89" text-anchor="middle">PG 后端</text>',
      '<text class="fd-sub" x="287" y="107" text-anchor="middle">规划钩子 / Custom Scan</text>',
      '<rect class="fd-data" x="198" y="190" width="152" height="58" rx="10"></rect>',
      '<text class="fd-text" x="274" y="215" text-anchor="middle">PG 行存</text>',
      '<text class="fd-sub" x="274" y="233" text-anchor="middle">heap + 索引</text>',
      '<rect class="fd-node" x="400" y="198" width="156" height="48" rx="10"></rect>',
      '<text class="fd-text" x="478" y="219" text-anchor="middle">逻辑同步 worker</text>',
      '<text class="fd-sub" x="478" y="236" text-anchor="middle">解码 WAL / 应用增量</text>',
      '<rect class="fd-core" x="430" y="64" width="196" height="58" rx="10"></rect>',
      '<text class="fd-text" x="528" y="89" text-anchor="middle">连接 worker</text>',
      '<text class="fd-sub" x="528" y="107" text-anchor="middle">DuckDB 执行</text>',
      '<rect class="fd-data" x="700" y="190" width="156" height="58" rx="10"></rect>',
      '<text class="fd-text" x="778" y="215" text-anchor="middle">DuckDB 列存</text>',
      '<text class="fd-sub" x="778" y="233" text-anchor="middle">本地持久文件</text>',
      '<path class="fd-line" d="M132,146 L160,146 L160,96 L194,96" marker-end="url(#fd-arrow)"></path>',
      '<text class="fd-label" x="150" y="132" text-anchor="middle">SQL</text>',
      '<path class="fd-line" d="M287,122 L287,186" marker-end="url(#fd-arrow)"></path>',
      '<text class="fd-label" x="296" y="158">执行或回退</text>',
      '<path class="fd-line" d="M376,93 L426,93" marker-end="url(#fd-arrow)"></path>',
      '<text class="fd-label" x="401" y="83" text-anchor="middle">SELECT 转发</text>',
      '<path class="fd-line" d="M350,192 L424,130" marker-end="url(#fd-arrow)"></path>',
      '<text class="fd-label" x="356" y="158">初次 COPY</text>',
      '<path class="fd-line fd-dash" d="M350,219 L396,219" marker-end="url(#fd-arrow)"></path>',
      '<text class="fd-label" x="373" y="210" text-anchor="middle">WAL</text>',
      '<path class="fd-line fd-dash" d="M478,194 L478,128" marker-end="url(#fd-arrow)"></path>',
      '<text class="fd-label" x="486" y="165">写入增量</text>',
      '<path class="fd-line" d="M626,93 L660,93 L660,210 L696,210" marker-end="url(#fd-arrow)"></path>',
      '<text class="fd-label" x="640" y="83">读写文件</text>',
      '</svg>'
    ].join('')
  };
  var DIAGRAM_CAPTIONS = {
    lakebase: '图：Lakebase 的 WAL → Pageserver → 对象存储链路，以及 Lakehouse//RT 按查询快照读取事务存储（依据 Databricks 文档重绘）',
    rds: '图：rds_duckdb 的查询转发与增量同步路径（按原文重绘）'
  };

  function neutraliseLocalRefs(container) {
    container.querySelectorAll('a[href]').forEach(function (a) {
      var href = a.getAttribute('href');
      if (/^(https?:|#|mailto:)/i.test(href)) return;
      var displayPath = href.replace(/^(\.\.\/)+/, '');
      var wrap = document.createElement('span');
      wrap.className = 'fd-ref';
      if (a.textContent.trim() !== href && href.indexOf(a.textContent.trim()) === -1) {
        wrap.appendChild(document.createTextNode(a.textContent));
        wrap.appendChild(document.createTextNode(' '));
      }
      var code = document.createElement('code');
      code.textContent = displayPath;
      wrap.appendChild(code);
      wrap.title = displayPath + '（仓库内源码路径）';
      a.replaceWith(wrap);
    });
  }

  function applyEnhancements(tmp) {
    var h1 = tmp.querySelector('h1');
    if (h1) h1.remove();

    tmp.querySelectorAll('pre code.language-mermaid').forEach(function (code) {
      var pre = code.closest('pre');
      if (!pre) return;
      var fig = document.createElement('figure');
      fig.className = 'flow-figure';
      fig.tabIndex = 0;
      fig.setAttribute('role', 'region');
      fig.setAttribute('aria-label', '架构图（可横向滚动）');
      fig.innerHTML = (DIAGRAMS[diagramKey] || DIAGRAMS.lakebase) + '<figcaption>' + (DIAGRAM_CAPTIONS[diagramKey] || DIAGRAM_CAPTIONS.lakebase) + '</figcaption>';
      pre.replaceWith(fig);
    });

    tmp.querySelectorAll('table').forEach(function (table) {
      var wrap = document.createElement('div');
      wrap.className = 'table-wrap';
      wrap.tabIndex = 0;
      wrap.setAttribute('role', 'region');
      wrap.setAttribute('aria-label', '表格（可横向滚动）');
      table.parentNode.insertBefore(wrap, table);
      wrap.appendChild(table);
    });

    neutraliseLocalRefs(tmp);

    tmp.querySelectorAll('a[href^="http"]').forEach(function (a) {
      a.target = '_blank';
      a.rel = 'noopener';
    });

    var i = 0;
    tmp.querySelectorAll('h2,h3').forEach(function (h) {
      i += 1;
      h.id = 'sec-' + i;
    });
    return tmp;
  }

  function buildTOC(container) {
    var frag = document.createDocumentFragment();
    container.querySelectorAll('h2,h3').forEach(function (h) {
      var a = document.createElement('a');
      a.href = '#' + h.id;
      a.textContent = h.textContent;
      if (h.tagName === 'H3') a.className = 'toc-h3';
      frag.appendChild(a);
    });
    tocEl.appendChild(frag);
  }

  function observeHeadings(container) {
    var links = Array.prototype.slice.call(tocEl.querySelectorAll('a'));
    if (!('IntersectionObserver' in window)) return;
    var spy = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (!entry.isIntersecting) return;
        links.forEach(function (a) {
          a.classList.toggle('active', a.getAttribute('href') === '#' + entry.target.id);
        });
      });
    }, { rootMargin: '-15% 0px -75% 0px' });
    container.querySelectorAll('h2,h3').forEach(function (h) { spy.observe(h); });
  }

  function setupProgress() {
    var bar = document.getElementById('article-progress');
    function onScroll() {
      var doc = document.documentElement;
      var max = doc.scrollHeight - doc.clientHeight;
      var p = max > 0 ? Math.min(1, Math.max(0, window.scrollY / max)) : 0;
      if (bar) bar.style.transform = 'scaleX(' + p + ')';
    }
    window.addEventListener('scroll', onScroll, { passive: true });
    onScroll();
  }

  function updateReadingTime() {
    var el = document.getElementById('reading-time');
    if (!el) return;
    var chars = (mount.innerText || '').replace(/\s+/g, '').length;
    var minutes = Math.max(3, Math.round(chars / 450));
    el.textContent = currentLang() === 'zh' ? '约 ' + minutes + ' 分钟' : '~' + minutes + ' min read';
  }

  function markOverflow() {
    document.querySelectorAll('.table-wrap, .flow-figure').forEach(function (el) {
      var next = el.nextElementSibling;
      var hasHint = next && next.classList && next.classList.contains('scroll-hint');
      var over = el.scrollWidth > el.clientWidth + 4;
      if (over && !hasHint) {
        var hint = document.createElement('p');
        hint.className = 'scroll-hint';
        hint.textContent = '← 可横向滑动查看 →';
        el.after(hint);
      } else if (!over && hasHint) {
        next.remove();
      }
    });
  }

  fetch(mdFile)
    .then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.text();
    })
    .then(function (md) {
      var html = marked.parse(md, { gfm: true, breaks: false });
      var tmp = document.createElement('div');
      tmp.innerHTML = html;
      applyEnhancements(tmp);
      mount.innerHTML = '';
      mount.appendChild(tmp);
      buildTOC(mount);
      observeHeadings(mount);
      updateReadingTime();
      markOverflow();
      window.addEventListener('resize', markOverflow);
      setupProgress();
      if (location.hash) {
        try {
          var target = document.querySelector(location.hash);
          if (target) {
            window.requestAnimationFrame(function () {
              target.scrollIntoView({ block: 'start', behavior: 'instant' });
            });
          }
        } catch (e) {}
      }
    })
    .catch(function (err) {
      mount.innerHTML = '';
      var box = document.createElement('div');
      box.className = 'article-error';
      box.textContent = '文章加载失败：' + (err && err.message ? err.message : err);
      var link = document.createElement('a');
      link.href = mdFile;
      link.textContent = '直接阅读 Markdown 原文 →';
      mount.appendChild(box);
      mount.appendChild(link);
    });
})();
