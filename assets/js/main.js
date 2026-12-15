/*!
 * hamzagedikkaya.github.io — site interactions. No dependencies.
 * Every feature is progressive: without JavaScript the site stays fully readable.
 */
(() => {
  'use strict';

  const root = document.documentElement;
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const finePointer = window.matchMedia('(hover: hover) and (pointer: fine)');
  const $ = (selector, scope = document) => scope.querySelector(selector);
  const $$ = (selector, scope = document) => Array.from(scope.querySelectorAll(selector));
  // Shown when copying fails and the reader has to copy by hand.
  const COPY_KEY = /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent) ? '⌘C' : 'Ctrl+C';

  const ICONS = {
    copy: '<svg class="icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
    check: '<svg class="icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>',
    close: '<svg class="icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>',
  };

  // decodeURIComponent throws on malformed escapes such as "#%E0".
  const safeDecode = (value) => {
    try {
      return decodeURIComponent(value);
    } catch (err) {
      return value;
    }
  };

  const onFrame = (fn) => {
    let queued = false;
    return () => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => { queued = false; fn(); });
    };
  };

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (err) {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.cssText = 'position:fixed;opacity:0;pointer-events:none';
      document.body.appendChild(area);
      area.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      area.remove();
      return ok;
    }
  }

  /* Header: solid after the hero, hides while scrolling down ---------------- */
  function initHeader() {
    const header = $('header[data-header]');
    if (!header) return;
    const hero = $('[data-hero]');
    let threshold = 8;
    let lastY = window.scrollY;

    const measure = () => {
      threshold = hero ? Math.max(hero.offsetTop + hero.offsetHeight - header.offsetHeight - 1, 8) : 8;
    };

    const update = () => {
      const y = window.scrollY;
      header.classList.toggle('is-solid', y > threshold);
      if (document.body.classList.contains('menu-open')) { lastY = y; return; }
      const delta = y - lastY;
      if (delta > 6 && y > 140) header.classList.add('is-hidden');
      else if (delta < -6 || y < 60) header.classList.remove('is-hidden');
      if (Math.abs(delta) > 6) lastY = y;
    };

    measure();
    update();
    window.addEventListener('scroll', onFrame(update), { passive: true });
    window.addEventListener('resize', onFrame(() => { measure(); update(); }));
    window.addEventListener('load', () => { measure(); update(); });
    // The landing hero grows once WebGL is ready; re-measure when it does.
    if (hero && 'ResizeObserver' in window) new ResizeObserver(onFrame(() => { measure(); update(); })).observe(hero);
    header.addEventListener('focusin', () => header.classList.remove('is-hidden'));
  }

  /* Mobile navigation ------------------------------------------------------- */
  function initMobileNav() {
    const button = $('[data-menu-toggle]');
    const panel = $('[data-mobile-nav]');
    if (!button || !panel) return;

    const set = (open) => {
      button.setAttribute('aria-expanded', String(open));
      button.setAttribute('aria-label', open ? 'Close menu' : 'Open menu');
      panel.classList.toggle('is-open', open);
      panel.inert = !open;
      document.body.classList.toggle('menu-open', open);
    };

    set(false);
    button.addEventListener('click', () => set(button.getAttribute('aria-expanded') !== 'true'));
    panel.addEventListener('click', (event) => { if (event.target.closest('a')) set(false); });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && panel.classList.contains('is-open')) { set(false); button.focus(); }
    });
    const desktop = window.matchMedia('(min-width: 900px)');
    if (desktop.addEventListener) desktop.addEventListener('change', (event) => { if (event.matches) set(false); });
  }

  /* Reveal on scroll -------------------------------------------------------- */
  function initReveal() {
    const items = $$('[data-reveal]');
    if (!items.length) return;
    if (reduceMotion.matches || !('IntersectionObserver' in window)) {
      items.forEach((el) => el.classList.add('is-visible'));
      return;
    }
    const counters = new Map();
    items.forEach((el) => {
      const i = counters.get(el.parentElement) || 0;
      el.style.setProperty('--reveal-i', String(Math.min(i, 5)));
      counters.set(el.parentElement, i + 1);
    });
    // Any part entering the view counts: a ratio threshold would never fire for
    // sections taller than the screen (a long archive year, for instance).
    const observer = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (!entry.isIntersecting) return;
        const el = entry.target;
        el.classList.add('is-visible');
        observer.unobserve(el);
        // Played once: a card the blog filter hides and shows again (display
        // none restarts CSS animations) should just be there.
        const done = (event) => {
          if (event.target !== el || event.animationName !== 'reveal') return;
          el.classList.add('is-revealed');
          el.removeEventListener('animationend', done);
        };
        el.addEventListener('animationend', done);
      });
    }, { rootMargin: '0px 0px -8% 0px', threshold: 0 });
    items.forEach((el) => observer.observe(el));
  }

  /* 3D tilt on project cards ----------------------------------------------- */
  function initTilt() {
    if (!finePointer.matches || reduceMotion.matches) return;
    $$('[data-tilt]').forEach((card) => {
      let frame = 0;
      card.addEventListener('pointermove', (event) => {
        const rect = card.getBoundingClientRect();
        const x = (event.clientX - rect.left) / rect.width;
        const y = (event.clientY - rect.top) / rect.height;
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(() => {
          card.classList.add('is-tilting');
          card.style.setProperty('--ry', `${((x - 0.5) * 9).toFixed(2)}deg`);
          card.style.setProperty('--rx', `${((0.5 - y) * 9).toFixed(2)}deg`);
          card.style.setProperty('--mx', `${(x * 100).toFixed(1)}%`);
          card.style.setProperty('--my', `${(y * 100).toFixed(1)}%`);
        });
      });
      card.addEventListener('pointerleave', () => {
        cancelAnimationFrame(frame);
        card.classList.remove('is-tilting');
        card.style.setProperty('--rx', '0deg');
        card.style.setProperty('--ry', '0deg');
      });
    });
  }

  /* Article enhancements --------------------------------------------------- */
  function initArticle() {
    const prose = $('.prose');
    if (!prose) return;

    // Code blocks: language label + copy button; never machine-translate code.
    $$('div.highlighter-rouge', prose).forEach((block) => {
      const pre = $('pre', block);
      if (!pre || $('.code-head', block)) return;
      const langClass = Array.from(block.classList).find((c) => c.indexOf('language-') === 0);
      let lang = langClass ? langClass.slice(9) : 'code';
      if (lang === 'plaintext') lang = 'text';

      block.classList.add('notranslate');
      block.setAttribute('translate', 'no');

      const head = document.createElement('div');
      head.className = 'code-head';
      const label = document.createElement('span');
      label.className = 'code-head__lang';
      label.textContent = lang;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'code-copy';
      button.setAttribute('aria-label', 'Copy code to clipboard');
      button.innerHTML = `${ICONS.copy}<span>Copy</span>`;
      head.append(label, button);
      block.insertBefore(head, block.firstChild);

      button.addEventListener('click', async () => {
        const code = $('code', pre) || pre;
        const ok = await copyText(code.innerText.replace(/\n$/, ''));
        button.classList.toggle('is-copied', ok);
        button.innerHTML = ok ? `${ICONS.check}<span>Copied</span>` : `${ICONS.copy}<span>Press ${COPY_KEY}</span>`;
        window.setTimeout(() => {
          button.classList.remove('is-copied');
          button.innerHTML = `${ICONS.copy}<span>Copy</span>`;
        }, 1800);
      });
    });

    $$(':not(pre) > code', prose).forEach((code) => code.setAttribute('translate', 'no'));

    // Wide tables scroll inside their own frame.
    $$('table', prose).forEach((table) => {
      if (table.parentElement.classList.contains('table-wrap')) return;
      const wrap = document.createElement('div');
      wrap.className = 'table-wrap';
      table.parentNode.insertBefore(wrap, table);
      wrap.appendChild(table);
    });

    // External links open in a new tab.
    $$('a[href^="http"]', prose).forEach((link) => {
      if (link.hostname === window.location.hostname) return;
      link.target = '_blank';
      link.relList.add('noopener'); // keep any rel the post already set (nofollow, me, …)
    });

    initToc(prose);

    // Hover anchors on headings (added after the TOC reads the heading text).
    $$('h2[id], h3[id], h4[id]', prose).forEach((heading) => {
      const anchor = document.createElement('a');
      anchor.className = 'heading-anchor';
      anchor.href = `#${heading.id}`;
      // Hidden from assistive tech so it doesn't become part of the heading's
      // name; the address bar and the share buttons cover the same need.
      anchor.setAttribute('aria-hidden', 'true');
      anchor.tabIndex = -1;
      anchor.textContent = '#';
      heading.prepend(anchor);
    });

    initLightbox(prose);
  }

  function initToc(prose) {
    const toc = $('[data-toc]');
    const list = toc && $('[data-toc-list]', toc);
    if (!list) return;
    const headings = $$('h2[id], h3[id]', prose)
      .filter((h) => !/^(table of contents|contents)$/i.test(h.textContent.trim()));
    if (headings.length < 3) { toc.remove(); return; }

    const links = headings.map((heading) => {
      const item = document.createElement('li');
      item.className = `toc-${heading.tagName.toLowerCase()}`;
      const link = document.createElement('a');
      link.href = `#${heading.id}`;
      link.textContent = heading.textContent.trim();
      item.appendChild(link);
      list.appendChild(item);
      return link;
    });
    toc.hidden = false;

    // The TOC is only shown on wide screens (main.css): skip the work otherwise.
    const shown = window.matchMedia('(min-width: 1280px)');
    let active = -1;
    const update = () => {
      if (!shown.matches) return;
      const offset = 140;
      let index = -1;
      for (let i = 0; i < headings.length; i += 1) {
        if (headings[i].getBoundingClientRect().top - offset <= 0) index = i;
        else break;
      }
      if (index === active) return;
      if (active >= 0) links[active].classList.remove('is-active');
      if (index >= 0) {
        links[index].classList.add('is-active');
        const link = links[index];
        const box = toc.getBoundingClientRect();
        const pos = link.getBoundingClientRect();
        if (pos.top < box.top || pos.bottom > box.bottom) toc.scrollTop += pos.top - box.top - box.height / 2;
      }
      active = index;
    };
    update();
    window.addEventListener('scroll', onFrame(update), { passive: true });
    if (shown.addEventListener) shown.addEventListener('change', update);
  }

  function initLightbox(prose) {
    const images = $$('img', prose).filter((img) => !img.closest('a'));
    if (!images.length) return;
    let box = null;
    let lastFocus = null;

    const close = () => {
      if (!box) return;
      const current = box;
      box = null;
      current.classList.remove('is-open');
      document.removeEventListener('keydown', onKey);
      window.setTimeout(() => current.remove(), 300);
      if (lastFocus) lastFocus.focus({ preventScroll: true });
    };
    const onKey = (event) => {
      if (event.key === 'Escape') close();
      // The close button is the dialog's only control: Tab stays on it.
      else if (event.key === 'Tab' && box) { event.preventDefault(); box.querySelector('button').focus(); }
    };

    const open = (img) => {
      lastFocus = document.activeElement;
      box = document.createElement('div');
      box.className = 'lightbox';
      box.setAttribute('role', 'dialog');
      box.setAttribute('aria-modal', 'true');
      box.setAttribute('aria-label', img.alt || 'Image preview');
      const full = document.createElement('img');
      full.src = img.currentSrc || img.src;
      full.alt = img.alt || '';
      const closeButton = document.createElement('button');
      closeButton.type = 'button';
      closeButton.className = 'icon-btn lightbox__close';
      closeButton.setAttribute('aria-label', 'Close image');
      closeButton.innerHTML = ICONS.close;
      box.append(full, closeButton);
      box.addEventListener('click', close);
      document.body.appendChild(box);
      document.addEventListener('keydown', onKey);
      requestAnimationFrame(() => box && box.classList.add('is-open'));
      closeButton.focus({ preventScroll: true });
    };

    images.forEach((img) => {
      img.tabIndex = 0;
      img.setAttribute('role', 'button');
      img.setAttribute('aria-label', `${img.alt ? img.alt + ' — ' : ''}open full size`);
      img.addEventListener('click', () => open(img));
      img.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); open(img); }
      });
    });
  }

  /* Reading progress -------------------------------------------------------- */
  function initProgress() {
    const bar = $('[data-progress]');
    const article = $('.post-body .prose');
    if (!bar || !article) return;
    const update = () => {
      const rect = article.getBoundingClientRect();
      const total = rect.height - window.innerHeight * 0.55;
      const progress = Math.min(1, Math.max(0, (window.innerHeight * 0.3 - rect.top) / Math.max(total, 1)));
      bar.style.transform = `scaleX(${progress.toFixed(4)})`;
    };
    update();
    window.addEventListener('scroll', onFrame(update), { passive: true });
    window.addEventListener('resize', onFrame(update));
  }

  /* Share: copy link -------------------------------------------------------- */
  function initCopyLink() {
    $$('[data-copy-link]').forEach((button) => {
      button.addEventListener('click', async () => {
        const url = window.location.href.split('#')[0];
        const ok = await copyText(url);
        // No clipboard access: show the link, selected, to copy by hand.
        if (!ok) { window.prompt(`Press ${COPY_KEY} to copy the link`, url); return; }
        button.classList.add('is-copied');
        button.setAttribute('aria-label', 'Link copied');
        window.setTimeout(() => {
          button.classList.remove('is-copied');
          button.setAttribute('aria-label', 'Copy link');
        }, 1800);
      });
    });
  }

  /* Blog category filter ---------------------------------------------------- */
  function initFilters() {
    const bar = $('[data-filters]');
    if (!bar) return;
    const cards = $$('.post-card[data-categories]');
    const empty = $('[data-filter-empty]');
    const buttons = $$('[data-filter]', bar);

    const apply = (slug, push) => {
      let shown = 0;
      buttons.forEach((b) => {
        const on = b.dataset.filter === slug;
        b.classList.toggle('is-active', on);
        b.setAttribute('aria-pressed', String(on));
      });
      cards.forEach((card) => {
        const match = slug === 'all' || card.dataset.categories.split(' ').indexOf(slug) !== -1;
        card.hidden = !match;
        if (match) { shown += 1; card.classList.add('is-visible'); }
      });
      if (empty) empty.hidden = shown > 0;
      if (push) {
        const base = window.location.pathname + window.location.search;
        const url = slug === 'all' ? base : `${base}#${slug}`;
        window.history.replaceState(null, '', url);
      }
    };

    bar.addEventListener('click', (event) => {
      const button = event.target.closest('[data-filter]');
      if (button) apply(button.dataset.filter, true);
    });
    const initial = safeDecode(window.location.hash.slice(1));
    if (initial && buttons.some((b) => b.dataset.filter === initial)) apply(initial, false);
  }

  /* Landing terminal typing ------------------------------------------------- */
  function initTerminal() {
    const body = $('[data-typing]');
    const terminal = body && body.closest('.terminal');
    if (!terminal || reduceMotion.matches || !('IntersectionObserver' in window)) return;

    // Screen readers get the finished text straight away; the typing is visual.
    const copy = body.cloneNode(true);
    copy.className = 'sr-only';
    copy.removeAttribute('data-typing');
    body.after(copy);
    body.setAttribute('aria-hidden', 'true');

    const lines = $$('p', body);
    const typed = $$('[data-type]', body).map((el) => ({ el, text: el.textContent }));
    terminal.classList.add('is-typing');
    lines.forEach((line) => line.classList.add('is-pending'));
    typed.forEach(({ el }) => { el.textContent = ''; });

    const wait = (ms) => new Promise((resolve) => window.setTimeout(resolve, ms));
    const run = async () => {
      for (const line of lines) {
        line.classList.remove('is-pending');
        const target = typed.find((t) => line.contains(t.el));
        if (target) {
          for (let i = 1; i <= target.text.length; i += 1) {
            target.el.textContent = target.text.slice(0, i);
            await wait(38 + Math.random() * 46);
          }
          await wait(260);
        } else {
          await wait(140);
        }
      }
    };

    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      observer.disconnect();
      run();
    }, { threshold: 0.4 });
    observer.observe(terminal);
  }

  /* Translate menu (Google Translate, loaded only when needed) -------------- */
  function initTranslate() {
    const menu = $('[data-lang-menu]');
    if (!menu) return;
    const toggle = $('[data-lang-toggle]', menu);
    const label = $('[data-lang-current]', menu);
    const options = $$('[data-lang]', menu);
    const pageLang = (root.getAttribute('lang') || 'en').split('-')[0];

    const cookieLang = () => {
      const match = document.cookie.match(/(?:^|;\s*)googtrans=([^;]*)/);
      if (!match) return pageLang;
      const parts = safeDecode(match[1]).split('/');
      return parts[2] || pageLang;
    };
    const writeCookie = (value) => {
      const host = window.location.hostname;
      const suffix = value ? '' : '; expires=Thu, 01 Jan 1970 00:00:00 GMT';
      const v = value || '';
      document.cookie = `googtrans=${v}; path=/${suffix}`;
      if (host.indexOf('.') !== -1) document.cookie = `googtrans=${v}; path=/; domain=.${host}${suffix}`;
    };
    const mark = (lang) => {
      options.forEach((o) => o.setAttribute('aria-pressed', String(o.dataset.lang === lang)));
      if (label) label.textContent = lang.split('-')[0].toUpperCase();
    };

    let loading = false;
    const load = (lang) => {
      const apply = () => {
        const combo = $('select.goog-te-combo');
        if (!combo) return false;
        if (combo.value !== lang) {
          combo.value = lang;
          combo.dispatchEvent(new Event('change'));
        }
        return true;
      };
      if (apply()) return;
      if (!loading) {
        loading = true;
        window.googleTranslateElementInit = () => {
          // eslint-disable-next-line no-new
          new window.google.translate.TranslateElement({ pageLanguage: pageLang, autoDisplay: false }, 'google_translate_element');
        };
        const script = document.createElement('script');
        script.src = 'https://translate.google.com/translate_a/element.js?cb=googleTranslateElementInit';
        script.async = true;
        document.head.appendChild(script);
      }
      let tries = 0;
      const poll = window.setInterval(() => {
        tries += 1;
        if (apply() || tries > 40) window.clearInterval(poll);
      }, 150);
    };

    const setOpen = (open) => {
      menu.classList.toggle('is-open', open);
      toggle.setAttribute('aria-expanded', String(open));
    };

    toggle.addEventListener('click', (event) => {
      event.stopPropagation();
      setOpen(!menu.classList.contains('is-open'));
    });
    document.addEventListener('click', (event) => { if (!menu.contains(event.target)) setOpen(false); });
    document.addEventListener('keydown', (event) => { if (event.key === 'Escape') setOpen(false); });

    options.forEach((option) => {
      option.addEventListener('click', () => {
        const lang = option.dataset.lang;
        setOpen(false);
        if (lang === pageLang) {
          // Only a translated page needs the reload back to the original.
          if (cookieLang() !== pageLang) {
            writeCookie(null);
            window.location.reload();
          }
          return;
        }
        writeCookie(`/${pageLang}/${lang}`);
        mark(lang);
        load(lang);
      });
    });

    const current = cookieLang();
    mark(current);
    if (current !== pageLang) load(current);
  }

  /* Comments (utterances) ----------------------------------------------------- */
  function initComments() {
    const host = $('[data-utterances]');
    if (!host) return;
    const script = document.createElement('script');
    script.src = 'https://utteranc.es/client.js';
    script.async = true;
    script.crossOrigin = 'anonymous';
    script.setAttribute('repo', host.dataset.repo);
    script.setAttribute('issue-term', host.dataset.issueTerm);
    script.setAttribute('label', host.dataset.label);
    script.setAttribute('theme', 'github-dark');
    host.appendChild(script);
  }

  /* Animated covers: animate only while on screen ---------------------------- */
  function initCovers() {
    const covers = $$('.cover');
    if (!covers.length || !('IntersectionObserver' in window)) return;
    root.classList.add('covers-managed');
    const observer = new IntersectionObserver((entries) => {
      entries.forEach((entry) => entry.target.classList.toggle('is-live', entry.isIntersecting));
    }, { rootMargin: '120px 0px' });
    covers.forEach((cover) => observer.observe(cover));
  }

  /* Back to top -------------------------------------------------------------- */
  function initToTop() {
    $$('[data-to-top]').forEach((button) => {
      button.addEventListener('click', () => {
        window.scrollTo({ top: 0, behavior: reduceMotion.matches ? 'auto' : 'smooth' });
      });
    });
  }

  /* Footer year ------------------------------------------------------------- */
  // Set at build time: moves on if the site hasn't been rebuilt since New Year.
  function initYear() {
    const el = $('[data-year]');
    const now = new Date().getFullYear();
    if (!el || now <= Number(el.dataset.year)) return;
    const from = Number(el.dataset.from);
    el.textContent = from && from < now ? `${from}–${now}` : String(now);
  }

  /* Old heading links ------------------------------------------------------ */
  // The site's previous theme linked headings as #h-<id>, and such links live on
  // in bookmarks and shares: take them to the heading, under its current hash.
  function initLegacyHash() {
    const id = safeDecode(window.location.hash.slice(1));
    if (!id.startsWith('h-') || document.getElementById(id)) return;
    const target = document.getElementById(id.slice(2));
    if (!target) return;
    window.history.replaceState(window.history.state, '', `#${encodeURIComponent(target.id)}`);
    const go = () => target.scrollIntoView({ block: 'start', behavior: 'instant' });
    go();
    // Images above it can still move it until the page has loaded.
    if (document.readyState !== 'complete') {
      window.addEventListener('load', () => { if (!window.__readerMoved) go(); }, { once: true });
    }
  }

  // Each feature starts on its own, so one failure can't take the others down.
  // __siteBooted tells the inline <head> script that reveal content is handled.
  const boot = () => {
    [initHeader, initCovers, initMobileNav, initArticle, initReveal, initTilt, initProgress,
      initCopyLink, initFilters, initTerminal, initTranslate, initComments, initToTop, initLegacyHash, initYear].forEach((init) => {
      try {
        init();
      } catch (err) {
        if (window.console) console.error(`[site] ${init.name} failed`, err);
        // Never leave scroll-reveal content hidden.
        if (init === initReveal) $$('[data-reveal]').forEach((el) => el.classList.add('is-visible'));
      }
    });
    window.__siteBooted = true;
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
