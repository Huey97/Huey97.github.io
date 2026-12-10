(function () {
  document.documentElement.classList.add('js');

  var root = document.documentElement;
  var themeBtn = document.getElementById('theme-toggle');
  var langBtns = document.querySelectorAll('[data-set-lang]');
  var menuBtn = document.getElementById('menu-toggle');
  var navLinks = document.getElementById('nav-links');
  var header = document.getElementById('site-header');
  var metaDesc = document.querySelector('meta[name="description"]');
  var contactEmail = 'songhongyu.shy@alibaba-inc.com';

  var labels = {
    en: {
      toDark: 'Switch to dark theme',
      toLight: 'Switch to light theme',
      openMenu: 'Open menu',
      closeMenu: 'Close menu',
      meta: 'Song Hongyu (Huey97) — database engineer focused on PostgreSQL and DuckDB: internals, performance, extensions, and tooling.',
      title: 'Song Hongyu (Huey97) — PostgreSQL & DuckDB'
    },
    zh: {
      toDark: '切换到深色模式',
      toLight: '切换到浅色模式',
      openMenu: '打开菜单',
      closeMenu: '关闭菜单',
      meta: 'Song Hongyu（Huey97）——专注于 PostgreSQL 与 DuckDB 的数据库工程师：内核、性能、扩展与工具。',
      title: 'Song Hongyu（Huey97）— PostgreSQL 与 DuckDB'
    }
  };
  var themeMeta = document.getElementById('theme-color');

  function currentLang() {
    return root.dataset.uiLang === 'zh' ? 'zh' : 'en';
  }

  function currentTheme() {
    return root.dataset.theme === 'dark' ? 'dark' : 'light';
  }

  function updateThemeLabel() {
    if (!themeBtn) return;
    var l = labels[currentLang()];
    themeBtn.setAttribute('aria-label', currentTheme() === 'dark' ? l.toLight : l.toDark);
  }

  function updateMenuLabel(open) {
    if (!menuBtn) return;
    var l = labels[currentLang()];
    menuBtn.setAttribute('aria-label', open ? l.closeMenu : l.openMenu);
  }

  function setTheme(theme) {
    root.dataset.theme = theme === 'dark' ? 'dark' : 'light';
    try { localStorage.setItem('theme', root.dataset.theme); } catch (e) {}
    if (themeMeta) themeMeta.setAttribute('content', root.dataset.theme === 'dark' ? '#191919' : '#FFFFFF');
    updateThemeLabel();
  }

  function setLang(lang) {
    var l = lang === 'zh' ? 'zh' : 'en';
    root.dataset.uiLang = l;
    root.lang = l === 'zh' ? 'zh-CN' : 'en';
    try { localStorage.setItem('lang', l); } catch (e) {}
    langBtns.forEach(function (btn) {
      btn.setAttribute('aria-pressed', String(btn.dataset.setLang === l));
    });
    if (metaDesc) metaDesc.setAttribute('content', labels[l].meta);
    document.title = labels[l].title;
    updateThemeLabel();
    updateMenuLabel(navLinks && navLinks.classList.contains('open'));
    document.dispatchEvent(new CustomEvent('uilangchange', { detail: { lang: l } }));
  }

  if (themeBtn) {
    themeBtn.addEventListener('click', function () {
      setTheme(currentTheme() === 'dark' ? 'light' : 'dark');
    });
  }

  langBtns.forEach(function (btn) {
    btn.addEventListener('click', function () {
      setLang(btn.dataset.setLang);
    });
  });

  // Mobile menu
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
      if (!navLinks.classList.contains('open')) return;
      if (!e.target.closest('.site-header')) closeMenu();
    });

    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && navLinks.classList.contains('open')) closeMenu(true);
    });

    window.addEventListener('resize', function () {
      if (window.innerWidth > 900) closeMenu();
    });
  }

  // Header shadow
  function onScroll() {
    if (!header) return;
    header.classList.toggle('scrolled', window.scrollY > 4);
  }
  window.addEventListener('scroll', onScroll, { passive: true });
  onScroll();

  // Reveal on scroll
  var revealEls = document.querySelectorAll('.reveal');
  var reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if ('IntersectionObserver' in window && !reducedMotion) {
    var revealObserver = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (entry.isIntersecting) {
          entry.target.classList.add('in');
          revealObserver.unobserve(entry.target);
        }
      });
    }, { threshold: 0.12, rootMargin: '0px 0px -40px 0px' });
    revealEls.forEach(function (el) { revealObserver.observe(el); });
  } else {
    revealEls.forEach(function (el) { el.classList.add('in'); });
  }
  clearTimeout(window.__revealFailsafe);

  // Scrollspy
  var navAnchors = navLinks ? Array.prototype.slice.call(navLinks.querySelectorAll('a[href^="#"]')) : [];
  var spySections = navAnchors
    .map(function (a) { return document.querySelector(a.getAttribute('href')); })
    .filter(Boolean);

  if ('IntersectionObserver' in window && spySections.length) {
    var spy = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (!entry.isIntersecting) return;
        navAnchors.forEach(function (a) {
          var isActive = a.getAttribute('href') === '#' + entry.target.id;
          a.classList.toggle('active', isActive);
          if (isActive) a.setAttribute('aria-current', 'true');
          else a.removeAttribute('aria-current');
        });
      });
    }, { rootMargin: '-45% 0px -50% 0px', threshold: 0 });
    spySections.forEach(function (section) { spy.observe(section); });
  }

  setLang(currentLang());
  updateThemeLabel();
  updateMenuLabel(false);
})();
