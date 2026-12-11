(() => {
  'use strict';

  const STORAGE_KEYS = {
    apiKey: 'shiroko_gateway_api_key',
    adminSecret: 'shiroko_gateway_admin_secret',
    colorScheme: 'color-scheme'
  };

  const VALID_VIEWS = ['home', 'console', 'keys', 'logs', 'models', 'tools', 'playground', 'wallet', 'docs', 'admin'];
  const PROTECTED_VIEWS = new Set(['console', 'keys', 'logs', 'models', 'tools', 'playground', 'wallet', 'docs', 'admin']);
  const VIEW_META = {
    home: { group: 'Shiroko', title: 'Lobby' },
    console: { group: 'Workspace', title: 'Ringkasan' },
    keys: { group: 'Workspace', title: 'API Key' },
    logs: { group: 'Workspace', title: 'Log Request' },
    models: { group: 'Workspace', title: 'Model & harga' },
    tools: { group: 'Workspace', title: 'Tools API' },
    playground: { group: 'Workspace', title: 'Playground' },
    wallet: { group: 'Pembayaran', title: 'Dompet' },
    docs: { group: 'Referensi', title: 'Dokumentasi API' },
    admin: { group: 'Admin', title: 'Panel Admin' }
  };

  // Bersihkan admin secret lama dari localStorage demi keamanan
  try { localStorage.removeItem(STORAGE_KEYS.adminSecret); } catch {}

  const state = {
    apiKey: localStorage.getItem(STORAGE_KEYS.apiKey) || '',
    adminSecret: '',
    apiVerified: false,
    adminVerified: false,
    currentUser: null,
    sessionLoaded: false,
    activeView: 'home',
    initialHashView: '',
    hadAuthError: false,
    authConfig: { googleEnabled: false, smtpConfigured: false, otpResendCooldownSec: 60 },
    resendTimer: null,
    models: [],
    selectedCategory: '',
    modelsLayout: 'table',
    toolPriceIdr: 0,
    toolPricing: { mode: 'tiered', flat_idr: null, multiplier: 1, prices: {} },
    freeAiLimits: null,
    freeToolsLimits: null,
    userFreeQuota: null,
    userFreeToolsQuota: null,
    userOverview: null,
    userKeys: [],
    toolsCategoryFilter: 'all',
    toolsSearchQuery: '',
    activeToolId: 'maker-brat',
    activeToolObjectUrl: null,
    activeToolLastResponseText: '',
    userRecentUsage: [],
    userTotals: {},
    userKeysCount: 0,
    closeDrawer: null,
    chatAbortController: null
  };

  const $ = (id) => document.getElementById(id);

  function showToast(message) {
    const region = $('toast-region');
    if (!region) return;
    const item = document.createElement('div');
    item.className = 'toast';
    item.textContent = message;
    region.appendChild(item);
    setTimeout(() => item.remove(), 3200);
  }

  function formatIdr(val) {
    const num = Number(val || 0);
    if (!Number.isFinite(num) || num === 0) return 'Rp0';
    return 'Rp' + num.toLocaleString('id-ID', { maximumFractionDigits: 2 });
  }

  function formatNum(val) {
    return Number(val || 0).toLocaleString('id-ID');
  }

  function formatContextLength(ctx) {
    const n = Number(ctx || 0);
    if (!n) return ' ';
    if (n >= 1_000_000) return `${Math.round(n / 100_000) / 10}M`;
    if (n >= 1_000) return `${Math.round(n / 1_000)}K`;
    return String(n);
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function clearNode(node) {
    while (node && node.firstChild) node.removeChild(node.firstChild);
  }

  async function copyText(text, label = 'Disalin ke clipboard.') {
    try {
      await navigator.clipboard.writeText(String(text || ''));
      showToast(label);
    } catch {
      showToast('Gagal menyalin ke clipboard.');
    }
  }

  // Two-state color-scheme toggle (dark-mode-toggle guide)
  function setupThemeToggle() {
    const meta = document.querySelector('meta[name="color-scheme"]');
    const btn = $('btn-theme-toggle');
    if (!meta || !btn) return;

    function getSystemScheme() {
      return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    }

    function getRenderedScheme() {
      const stored = localStorage.getItem(STORAGE_KEYS.colorScheme);
      if (stored === 'light' || stored === 'dark') return stored;
      return getSystemScheme();
    }

    function applyFromStorage() {
      const stored = localStorage.getItem(STORAGE_KEYS.colorScheme);
      meta.content = stored === 'light' || stored === 'dark' ? stored : 'light dark';
    }

    btn.addEventListener('click', () => {
      const current = getRenderedScheme();
      const target = current === 'dark' ? 'light' : 'dark';
      const system = getSystemScheme();

      if (target === system) {
        localStorage.removeItem(STORAGE_KEYS.colorScheme);
        meta.content = 'light dark';
      } else {
        localStorage.setItem(STORAGE_KEYS.colorScheme, target);
        meta.content = target;
      }
      showToast(`Theme: ${target.toUpperCase()}`);
    });

    window.addEventListener('storage', (e) => {
      if (e.key === STORAGE_KEYS.colorScheme) applyFromStorage();
    });
  }

  // Mandatory fallback for browsers without <dialog closedby="any">
  function setupDialogDismissFallback() {
    document.querySelectorAll('dialog').forEach((dialog) => {
      if (!('closedBy' in HTMLDialogElement.prototype)) {
        dialog.addEventListener('click', (event) => {
          if (event.target !== dialog) return;
          const rect = dialog.getBoundingClientRect();
          const inside =
            rect.top <= event.clientY &&
            event.clientY <= rect.top + rect.height &&
            rect.left <= event.clientX &&
            event.clientX <= rect.left + rect.width;
          if (!inside) dialog.close();
        });
      }
    });

    document.querySelectorAll('[data-close-dialog]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = $(btn.dataset.closeDialog);
        if (target && target.open) target.close();
      });
    });
  }

  const DEFAULT_LOGIN_DIALOG_DESC =
    'Masuk instan menggunakan akun Google Anda untuk membuat API key pribadi, memantau saldo IDR, dan melihat riwayat pemakaian.';

  const PROTECTED_VIEW_MESSAGES = {
    models: 'Login dengan akun Google terlebih dahulu untuk melihat daftar model dan harga.',
    tools: 'Login dengan akun Google terlebih dahulu untuk membuka Tools API Collection.',
    playground: 'Login dengan akun Google terlebih dahulu untuk menggunakan Playground.',
    console: 'Login dengan akun Google terlebih dahulu untuk membuka Console & API Keys.',
    keys: 'Login dengan akun Google terlebih dahulu untuk mengelola API Key.',
    logs: 'Login dengan akun Google terlebih dahulu untuk melihat Log Request.',
    wallet: 'Login dengan akun Google terlebih dahulu untuk melihat Dompet.',
    docs: 'Login dengan akun Google terlebih dahulu untuk melihat dokumentasi dan konfigurasi.',
    admin: 'Login dengan akun Google terlebih dahulu untuk mengakses Panel Admin.'
  };

  function setupDashboardDrawer() {
    const drawer = $('dash-drawer');
    const openBtn = $('btn-drawer-open');
    const closeBtn = $('btn-drawer-close');
    const main = document.querySelector('main.app-main');
    if (!drawer || !openBtn || !main) return;

    const scroller = drawer.querySelector('.dash-drawer-scroller');
    const sheet = drawer.querySelector('.dash-sidebar');
    if (!scroller || !sheet) return;

    const mqlMobile = window.matchMedia('(max-width: 960px)');
    const syncDrawerRole = () => {
      if (mqlMobile.matches) {
        drawer.setAttribute('role', 'dialog');
      } else {
        drawer.removeAttribute('role');
        if (drawer.hasAttribute('aria-modal')) {
          try { drawer.hidePopover(); } catch {}
          main.inert = false;
          drawer.removeAttribute('aria-modal');
          openBtn.setAttribute('aria-expanded', 'false');
        }
      }
    };
    syncDrawerRole();
    mqlMobile.addEventListener('change', syncDrawerRole);

    async function openDrawer() {
      if (!mqlMobile.matches) return;
      try { drawer.showPopover(); } catch { return; }
      main.inert = true;
      drawer.setAttribute('aria-modal', 'true');
      openBtn.setAttribute('aria-expanded', 'true');

      if (!CSS.supports('scroll-initial-target', 'nearest')) {
        scroller.scrollTo({ left: scroller.offsetWidth, behavior: 'instant' });
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      }
      scroller.scrollTo({ left: 0, behavior: 'auto' });
    }

    function closeDrawer() {
      if (!drawer.hasAttribute('aria-modal')) return;
      scroller.scrollTo({ left: scroller.offsetWidth, behavior: 'auto' });
    }

    function onDrawerOpened() {
      openBtn.setAttribute('aria-expanded', 'true');
    }

    function onDrawerClosed() {
      if (!drawer.hasAttribute('aria-modal')) return;
      try { drawer.hidePopover(); } catch {}
      main.inert = false;
      drawer.removeAttribute('aria-modal');
      openBtn.setAttribute('aria-expanded', 'false');
      if (mqlMobile.matches) openBtn.focus();
    }

    const visibleThreshold = 1 / Math.max(window.innerWidth, 320);
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries.at(-1);
        if (!entry) return;
        if (entry.intersectionRatio < visibleThreshold) onDrawerClosed();
        if (entry.intersectionRatio === 1) onDrawerOpened();
      },
      { root: drawer, threshold: [visibleThreshold, 1] }
    );
    observer.observe(sheet);

    if (!CSS.supports('animation-timeline: scroll()')) {
      scroller.addEventListener('scroll', () => {
        if (!sheet.offsetWidth) return;
        const ratio = Math.max(0, Math.min(1, 1 - scroller.scrollLeft / sheet.offsetWidth));
        drawer.style.setProperty('--drawer-backdrop', String(ratio));
      });
    }

    openBtn.addEventListener('click', openDrawer);
    if (closeBtn) closeBtn.addEventListener('click', closeDrawer);
    drawer.addEventListener('click', (event) => {
      if (!sheet.contains(event.target)) closeDrawer();
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && drawer.hasAttribute('aria-modal')) {
        closeDrawer();
      }
    });

    state.closeDrawer = closeDrawer;
  }

  function isLoggedIn() {
    return Boolean(state.currentUser);
  }

  function isLoggedInForModels() {
    return isLoggedIn();
  }

  function openLoginDialog(nextView = 'console', customDesc = '') {
    const googleLink = $('btn-google-login');
    if (googleLink) {
      googleLink.href = nextView && nextView !== 'console'
        ? `/api/auth/google?next=${encodeURIComponent(nextView)}`
        : '/api/auth/google';
    }
    const descEl = $('account-dialog-desc');
    if (descEl) {
      descEl.textContent = customDesc || DEFAULT_LOGIN_DIALOG_DESC;
    }
    $('account-dialog').showModal();
  }

  function updateModelsAuthGate() {
    const allowed = isLoggedInForModels();
    const gate = $('models-auth-gate');
    const content = $('models-directory-content');
    const controls = $('models-layout-controls');
    if (gate) gate.hidden = allowed;
    if (content) content.hidden = !allowed;
    if (controls) controls.hidden = !allowed;
  }

  function renderActiveView(view) {
    document.querySelectorAll('[data-nav]').forEach((btn) => {
      if (btn.dataset.nav === view) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    });

    VALID_VIEWS.forEach((name) => {
      const sec = $(`view-${name}`);
      if (sec) sec.hidden = name !== view;
    });

    state.activeView = view;
    document.body.classList.toggle('is-lobby', view === 'home');

    const meta = VIEW_META[view] || VIEW_META.console;
    if ($('crumb-group')) $('crumb-group').textContent = meta.group;
    if ($('crumb-page')) $('crumb-page').textContent = meta.title;

    if (typeof state.closeDrawer === 'function') {
      state.closeDrawer();
    }

    if (view === 'models') {
      updateModelsAuthGate();
      renderUsedModelsSection();
      renderModelsDirectory();
    } else if (view === 'wallet') {
      loadTopupConfigAndInvoices();
    }
  }

  // History-synced View Navigation (strict fail-closed gate for protected views)
  function switchView(viewName, options = true) {
    const opts = typeof options === 'boolean'
      ? { updateHistory: options, replaceHistory: false, openLoginModal: true }
      : { updateHistory: true, replaceHistory: false, openLoginModal: true, ...options };
    const view = VALID_VIEWS.includes(viewName) ? viewName : 'home';

    if (PROTECTED_VIEWS.has(view) && !isLoggedIn()) {
      renderActiveView('home');
      if (window.location.hash && window.location.hash !== '#home') {
        history.replaceState({ view: 'home' }, '', '#home');
      }
      if (opts.openLoginModal !== false) {
        const msg = PROTECTED_VIEW_MESSAGES[view] || 'Login dengan akun Google terlebih dahulu untuk mengakses dashboard.';
        showToast(msg);
        openLoginDialog(view, msg);
      }
      return false;
    }

    renderActiveView(view);

    if (opts.updateHistory !== false) {
      const targetHash = `#${view}`;
      if (window.location.hash !== targetHash) {
        if (opts.replaceHistory) {
          history.replaceState({ view }, '', targetHash);
        } else {
          history.pushState({ view }, '', targetHash);
        }
      }
    }

    window.scrollTo({ top: 0, behavior: 'auto' });
    return true;
  }

  function setupNavigation() {
    state.initialHashView = window.location.hash.replace(/^#/, '');

    function syncViewFromLocation() {
      const hashView = window.location.hash.replace(/^#/, '');
      const target = VALID_VIEWS.includes(hashView) ? hashView : 'home';
      switchView(target, {
        updateHistory: false,
        openLoginModal: state.sessionLoaded && PROTECTED_VIEWS.has(target)
      });
    }

    document.querySelectorAll('[data-nav]').forEach((btn) => {
      btn.addEventListener('click', () => switchView(btn.dataset.nav));
    });
    document.querySelectorAll('[data-jump]').forEach((btn) => {
      btn.addEventListener('click', () => switchView(btn.dataset.jump));
    });

    window.addEventListener('popstate', syncViewFromLocation);
    window.addEventListener('hashchange', syncViewFromLocation);

    // Keep clean Lobby active until /api/auth/me finishes resolving session state
    renderActiveView('home');
  }

  // Independent Accessible Tablists (console + docs)
  function setupAllTablists() {
    document.querySelectorAll('.tabs-shell').forEach((shell) => {
      const tablist = shell.querySelector('[role="tablist"]');
      if (!tablist) return;
      const tabs = Array.from(tablist.querySelectorAll('[role="tab"]'));
      const panels = Array.from(shell.querySelectorAll('[role="tabpanel"]'));

      function selectTab(targetTab, moveFocus = false) {
        tabs.forEach((tab) => {
          const selected = tab === targetTab;
          tab.setAttribute('aria-selected', selected ? 'true' : 'false');
          tab.tabIndex = selected ? 0 : -1;
          tab.toggleAttribute('focusgroupstart', selected);
        });
        panels.forEach((panel) => {
          const match = panel.getAttribute('aria-labelledby') === targetTab.id;
          if (match) {
            panel.removeAttribute('hidden');
            panel.tabIndex = 0;
          } else {
            panel.setAttribute('hidden', 'until-found');
            panel.removeAttribute('tabindex');
          }
        });
        try {
          targetTab.scrollIntoView({ block: 'nearest', inline: 'nearest', container: 'nearest' });
        } catch {}
        if (moveFocus) targetTab.focus();
      }

      panels.forEach((panel) => {
        panel.addEventListener('beforematch', () => {
          const tab = tabs.find((t) => t.id === panel.getAttribute('aria-labelledby'));
          if (tab) selectTab(tab);
        });
      });

      tabs.forEach((tab, idx) => {
        tab.tabIndex = tab.getAttribute('aria-selected') === 'true' ? 0 : -1;
        tab.addEventListener('click', () => selectTab(tab));
        tab.addEventListener('keydown', (e) => {
          let nextIdx = idx;
          if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabs.length;
          else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabs.length) % tabs.length;
          else if (e.key === 'Home') nextIdx = 0;
          else if (e.key === 'End') nextIdx = tabs.length - 1;
          else return;
          e.preventDefault();
          selectTab(tabs[nextIdx], true);
        });
      });

      panels.forEach((panel) => {
        panel.addEventListener('beforematch', () => {
          const tabId = panel.getAttribute('aria-labelledby');
          const matchingTab = tabs.find((t) => t.id === tabId);
          if (matchingTab) selectTab(matchingTab);
        });
      });
    });
  }

  function setupGreeting() {
    if ($('console-greeting')) {
      $('console-greeting').textContent = `Halo, ${state.currentUser?.name || 'Sensei'}`;
    }
    if ($('console-date')) {
      $('console-date').textContent = 'Ringkasan aktivitas akun Shiroko API Anda hari ini.';
    }
  }

  async function apiFetch(url, options = {}) {
    const headers = new Headers(options.headers || {});
    if (options.useApiKey && state.apiKey) {
      headers.set('Authorization', `Bearer ${state.apiKey}`);
    }
    if (options.useAdmin && state.adminSecret) {
      headers.set('x-admin-secret', state.adminSecret);
    }
    return fetch(url, { ...options, headers });
  }

  function updateAuthButton() {
    const createBtn = $('btn-open-create-key');
    const accLabel = $('btn-open-account-label');
    const heroGoogleLabel = $('btn-hero-google-label');
    const logoutBtn = $('btn-logout');
    const userCreateBtn = $('btn-open-create-user-key');

    if (accLabel) {
      if (state.currentUser) {
        accLabel.textContent = `${state.currentUser.name} (${state.currentUser.unlimited ? 'UNL' : formatIdr(state.currentUser.balance_idr)})`;
      } else {
        accLabel.textContent = 'LOGIN';
      }
    }
    if (heroGoogleLabel) {
      heroGoogleLabel.textContent = state.currentUser ? 'BUKA CONSOLE' : 'MULAI DENGAN GOOGLE';
    }
    if (logoutBtn) logoutBtn.hidden = !state.currentUser;
    if (userCreateBtn) userCreateBtn.hidden = !state.currentUser;

    if ($('nav-item-admin')) $('nav-item-admin').hidden = !state.adminVerified;
    if ($('sidebar-user-name')) $('sidebar-user-name').textContent = state.currentUser?.name || 'Sensei';
    if ($('sidebar-user-email')) $('sidebar-user-email').textContent = state.currentUser?.email || 'Guest';
    if ($('wallet-email-val')) $('wallet-email-val').textContent = state.currentUser?.email || '-';
    const avatarBox = $('sidebar-user-avatar');
    if (avatarBox) {
      clearNode(avatarBox);
      const pic = state.currentUser?.avatar_url;
      if (pic && /^https:\/\//i.test(pic)) {
        const img = document.createElement('img');
        img.src = pic;
        img.alt = state.currentUser?.name || 'Avatar';
        img.referrerPolicy = 'no-referrer';
        avatarBox.appendChild(img);
      } else {
        avatarBox.textContent = (state.currentUser?.name || 'S').trim().charAt(0).toUpperCase();
      }
    }

    if (createBtn) createBtn.disabled = !state.adminVerified;
    if (typeof updateToolCodeSnippets === 'function') updateToolCodeSnippets();
  }

  async function loadHealth() {
    const chip = $('health-chip');
    const dot = $('health-dot');
    const text = $('health-chip-text');
    try {
      const res = await fetch('/health');
      const data = await res.json();
      if (res.ok && data.ok) {
        if (typeof data.tool_price_idr === 'number') {
          state.toolPriceIdr = data.tool_price_idr;
        }
        if (data.tool_pricing && typeof data.tool_pricing === 'object') {
          state.toolPricing = data.tool_pricing;
        }
        const c = data.catalog || {};
        chip.className = 'nav-status-chip is-ok';
        dot.className = 'ping-dot is-pulse';
        text.textContent = `${c.totalModels || 0} MODELS`;

        if ($('hero-stat-total')) $('hero-stat-total').textContent = formatNum(c.totalModels || 0);
        if ($('hero-stat-chat')) $('hero-stat-chat').textContent = formatNum(c.chatModels || 0);
        if ($('hero-stat-image')) $('hero-stat-image').textContent = formatNum(c.imageModels || 0);
        if ($('hero-stat-free')) $('hero-stat-free').textContent = formatNum(c.freeModels || 0);
      if (data.free_ai_limits) {
        state.freeAiLimits = data.free_ai_limits;
        const lim = data.free_ai_limits;
        if ($('pricing-free-quota-copy')) {
          $('pricing-free-quota-copy').textContent = `Akses model AI gratis (jatah ${formatNum(lim.daily_requests || 0)} req & ${formatNum(lim.daily_tokens || 0)} token/hari per user, ${formatNum(lim.rpm || 0)} RPM, reset 07:00 WIB)`;
        }
      }
      if (data.free_tools_limits) {
        state.freeToolsLimits = data.free_tools_limits;
        const tlim = data.free_tools_limits;
        if ($('pricing-free-tools-quota-copy')) {
          if ((tlim.daily_requests || 0) > 0) {
            $('pricing-free-tools-quota-copy').textContent = `Akses Tools API gratis (jatah ${formatNum(tlim.daily_requests || 0)} req/hari per user, ${formatNum(tlim.rpm || 0)} RPM, reset 07:00 WIB)`;
          } else {
            $('pricing-free-tools-quota-copy').textContent = 'Akses Tools API mulai Rp0,5/req via saldo PAYG';
          }
        }
      }
      if ($('ov-promo-models-copy') && (c.totalModels || 0) > 0) {
        $('ov-promo-models-copy').textContent = `Akses ${formatNum(c.totalModels)} model AI (GPT, Claude, Gemini, DeepSeek & Image Studio)`;
      }
      renderOverviewQuotaMeters(state.userFreeQuota, state.userFreeToolsQuota);
        if ($('kpi-catalog-total')) $('kpi-catalog-total').textContent = formatNum(c.totalModels || 0);

        const syncLabel = c.lastSyncedAt
          ? `Synced ${new Date(c.lastSyncedAt).toLocaleTimeString('id-ID')}`
          : 'Synced just now';
        $('models-sync-meta').textContent = `LAST SYNC: ${syncLabel.toUpperCase()}`;
        $('footer-sync-info').textContent = `${c.totalModels || 0} MODELS · ${c.highAvailabilityCount || 0} AUTO-FAILOVER`;
        renderToolsCollection();
        updateSelectedToolMeta();
      } else {
        throw new Error('Unhealthy');
      }
    } catch {
      chip.className = 'nav-status-chip is-warn';
      dot.className = 'ping-dot is-warn';
      text.textContent = 'OFFLINE';
    }
  }

  function populateModelDatalists() {
    const chatList = $('chat-model-datalist');
    const imgList = $('image-model-datalist');
    clearNode(chatList);
    clearNode(imgList);

    for (const m of state.models) {
      if (m.category === 'chat') {
        const opt = document.createElement('option');
        opt.value = m.id;
        chatList.appendChild(opt);
      } else if (m.category === 'image') {
        const opt = document.createElement('option');
        opt.value = m.id;
        imgList.appendChild(opt);
      }
    }
  }

  function isUncensoredModel(m) {
    if (!m) return false;
    if (m.is_uncensored === true || m.capabilities?.isUncensored === true) return true;
    if (/uncensored/i.test(String(m.id || '')) || /uncensored/i.test(String(m.display_name || ''))) return true;
    return Array.isArray(m.aliases) && m.aliases.some((a) => /uncensored/i.test(String(a || '')));
  }

  function buildPriceText(m) {
    if (m.pricing?.isFree) return 'FREE (Rp0)';
    if (m.pricing?.chargeType === 'unknown') return 'Unavailable';
    if (m.pricing?.chargeType === 'per_request' || m.pricing?.chargeType === 'per_second') {
      return `${formatIdr(m.pricing.perRequestIdr)} / req`;
    }
    return `In ${formatIdr(m.pricing?.inputIdrPer1M)} · Out ${formatIdr(m.pricing?.outputIdrPer1M)} / 1M`;
  }

  function buildModelCard(m) {
    const card = el('article', 'model-card');

    const head = el('div', 'model-card-head');
    const idWrap = el('div', '');
    idWrap.appendChild(el('div', 'model-card-id', m.id));
    const caps = el('div', 'cap-list');
    caps.appendChild(el('span', 'badge', m.category || 'chat'));
    if (m.pricing?.isFree) caps.appendChild(el('span', 'badge badge-free', 'FREE'));
    if (isUncensoredModel(m)) caps.appendChild(el('span', 'badge badge-warn', 'UNCENSORED'));
    if (m.capabilities?.supportsTools) caps.appendChild(el('span', 'badge badge-accent', 'TOOLS'));
    if (m.capabilities?.supportsVision) caps.appendChild(el('span', 'badge', 'VISION'));
    if (m.capabilities?.supportsReasoning) caps.appendChild(el('span', 'badge', 'REASONING'));
    if (m.capabilities?.supportsImg2Img) caps.appendChild(el('span', 'badge', 'IMG2IMG'));
    idWrap.appendChild(caps);

    const copyBtn = el('button', 'btn btn-sm', 'COPY');
    copyBtn.type = 'button';
    copyBtn.addEventListener('click', () => copyText(m.id, `Model ID "${m.id}" disalin.`));

    head.appendChild(idWrap);
    head.appendChild(copyBtn);
    card.appendChild(head);

    const mapBox = el('div', 'model-card-map');
    const ctxRow = el('div', '', `CONTEXT : ${formatContextLength(m.context_length)} tokens`);
    const haRow = el('div', '', `ROUTING : ${m.high_availability ? 'High-Availability (Auto-Failover)' : 'Standard'}`);
    mapBox.appendChild(ctxRow);
    mapBox.appendChild(haRow);
    card.appendChild(mapBox);

    const foot = el('div', 'model-card-foot');
    foot.appendChild(el('span', 'mono small tabular', buildPriceText(m)));
    const testBtn = el('button', 'btn btn-primary btn-sm', 'TEST ->');
    testBtn.type = 'button';
    testBtn.addEventListener('click', () => {
      if (m.category === 'image') {
        setPlaygroundMode('image');
        $('pg-image-model').value = m.id;
      } else {
        setPlaygroundMode('chat');
        $('pg-chat-model').value = m.id;
      }
      switchView('playground');
    });
    foot.appendChild(testBtn);
    card.appendChild(foot);

    return card;
  }

  function renderFeaturedHome() {
    // Lobby uses clean architectural summary cards.
  }

  function formatPer1KOr1M(val) {
    const num = Number(val || 0);
    if (!Number.isFinite(num) || num <= 0) return 'Rp0';
    return formatIdr(num);
  }

  function getSortScore(m) {
    if (m.pricing?.isFree) return 0;
    if (m.pricing?.chargeType === 'per_request' || m.pricing?.chargeType === 'per_second') {
      return Number(m.pricing?.perRequestIdr || 0);
    }
    return Number(m.pricing?.inputIdrPer1M || 0) + Number(m.pricing?.outputIdrPer1M || 0);
  }

  function createInlineCopyButton(text, toastLabel) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'inline-copy-btn';
    btn.title = 'Salin ID model';
    btn.setAttribute('aria-label', `Salin ${text}`);
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'svg-icon');
    svg.setAttribute('width', '13');
    svg.setAttribute('height', '13');
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', '#ico-copy');
    svg.appendChild(use);
    btn.appendChild(svg);
    btn.addEventListener('click', () => copyText(text, toastLabel));
    return btn;
  }

  function renderUsedModelsSection() {
    const grid = $('used-models-grid');
    const sub = $('used-models-sub');
    if (!grid) return;
    clearNode(grid);

    const statsMap = new Map();
    for (const row of state.userRecentUsage || []) {
      const id = row.canonical_model || row.requested_model;
      if (!id) continue;
      const prev = statsMap.get(id) || { id, requests: 0, billed: 0 };
      prev.requests += 1;
      prev.billed += Number(row.billed_cost_idr || 0);
      statsMap.set(id, prev);
    }

    const usedEntries = Array.from(statsMap.values())
      .sort((a, b) => b.requests - a.requests)
      .map((entry) => {
        const model = state.models.find((m) => m.id === entry.id || (m.aliases || []).includes(entry.id));
        return model ? { model, requests: entry.requests, billed: entry.billed } : null;
      })
      .filter(Boolean)
      .slice(0, 4);

    let items = usedEntries;
    if (items.length > 0) {
      if (sub) sub.textContent = '30 hari terakhir · tarif sekarang';
    } else {
      if (sub) sub.textContent = 'Rekomendasi model populer · siap dipakai';
      const picks = [];
      const chatPick = state.models.find((m) => m.category === 'chat' && !m.pricing?.isFree);
      const freePick = state.models.find((m) => m.pricing?.isFree);
      const imgPick = state.models.find((m) => m.category === 'image');
      const codePick = state.models.find((m) => m.category === 'chat' && m.capabilities?.supportsTools && m !== chatPick);
      [chatPick, imgPick, freePick, codePick].forEach((m) => {
        if (m && !picks.includes(m)) picks.push(m);
      });
      for (const m of state.models) {
        if (picks.length >= 4) break;
        if (!picks.includes(m)) picks.push(m);
      }
      items = picks.map((model) => ({ model, requests: 0, billed: 0 }));
    }

    if (!items.length) {
      grid.appendChild(el('div', 'muted mono small', 'Katalog model sedang dimuat...'));
      return;
    }

    const frag = document.createDocumentFragment();
    for (const { model: m, requests, billed } of items) {
      const card = el('article', 'used-model-card');

      const top = el('div', 'used-model-top');
      const badgeLabel = (m.category || 'AI').slice(0, 3).toUpperCase();
      top.appendChild(el('div', 'used-model-badge', badgeLabel));
      top.appendChild(el('div', 'used-model-title', m.id));
      card.appendChild(top);

      const codeRow = el('div', 'used-model-code-row');
      codeRow.appendChild(el('span', 'used-model-code', m.id));
      codeRow.appendChild(createInlineCopyButton(m.id, `Model ID "${m.id}" disalin.`));
      card.appendChild(codeRow);

      const prices = el('div', 'used-model-prices');
      if (m.pricing?.isFree) {
        const col = el('div', 'used-price-col');
        col.appendChild(el('span', 'used-price-lbl', 'Tarif'));
        col.appendChild(el('strong', 'used-price-val tabular', 'Gratis (Rp0)'));
        prices.appendChild(col);
      } else if (m.pricing?.chargeType === 'per_request' || m.pricing?.chargeType === 'per_second') {
        const col = el('div', 'used-price-col');
        col.appendChild(el('span', 'used-price-lbl', m.category === 'image' ? 'Per gambar' : 'Per request'));
        col.appendChild(el('strong', 'used-price-val tabular', formatIdr(m.pricing.perRequestIdr)));
        prices.appendChild(col);
      } else {
        const colIn = el('div', 'used-price-col');
        colIn.appendChild(el('span', 'used-price-lbl', 'Input / 1M'));
        colIn.appendChild(el('strong', 'used-price-val tabular', formatPer1KOr1M(m.pricing?.inputIdrPer1M)));
        const colOut = el('div', 'used-price-col');
        colOut.appendChild(el('span', 'used-price-lbl', 'Output / 1M'));
        colOut.appendChild(el('strong', 'used-price-val tabular', formatPer1KOr1M(m.pricing?.outputIdrPer1M)));
        prices.appendChild(colIn);
        prices.appendChild(colOut);
      }
      card.appendChild(prices);

      const foot = el('div', 'used-model-foot');
      if (requests > 0) {
        foot.appendChild(el('span', 'tabular', `${formatNum(requests)} request · ${formatIdr(billed)}`));
      } else {
        foot.appendChild(el('span', '', m.high_availability ? 'Auto-Failover aktif' : 'Standard routing'));
      }
      const testLink = el('button', 'ws-text-link', 'Test ->');
      testLink.type = 'button';
      testLink.addEventListener('click', () => {
        if (m.category === 'image') {
          setPlaygroundMode('image');
          $('pg-image-model').value = m.id;
        } else {
          setPlaygroundMode('chat');
          $('pg-chat-model').value = m.id;
        }
        switchView('playground');
      });
      foot.appendChild(testLink);
      card.appendChild(foot);

      frag.appendChild(card);
    }
    grid.appendChild(frag);
  }

  function updateCategoryCounts() {
    const counts = {
      all: state.models.length,
      chat: 0,
      image: 0,
      embedding: 0,
      video: 0,
      free: 0,
      uncensored: 0
    };
    for (const m of state.models) {
      if (m.category === 'chat') counts.chat += 1;
      else if (m.category === 'image') counts.image += 1;
      else if (m.category === 'embedding') counts.embedding += 1;
      else if (m.category === 'video') counts.video += 1;
      if (m.pricing?.isFree) counts.free += 1;
      if (isUncensoredModel(m)) counts.uncensored += 1;
    }
    if ($('count-cat-all')) $('count-cat-all').textContent = formatNum(counts.all);
    if ($('count-cat-chat')) $('count-cat-chat').textContent = formatNum(counts.chat);
    if ($('count-cat-image')) $('count-cat-image').textContent = formatNum(counts.image);
    if ($('count-cat-embedding')) $('count-cat-embedding').textContent = formatNum(counts.embedding);
    if ($('count-cat-video')) $('count-cat-video').textContent = formatNum(counts.video);
    if ($('count-cat-free')) $('count-cat-free').textContent = formatNum(counts.free);
    if ($('count-cat-uncensored')) $('count-cat-uncensored').textContent = formatNum(counts.uncensored);
  }

  function renderModelsDirectory() {
    const grid = $('models-grid');
    const gridWrap = $('models-grid-wrap');
    const tableCard = $('models-table-card');
    const tbody = $('models-tbody');
    if (!grid || !tableCard || !tbody) return;

    updateCategoryCounts();

    const q = ($('filter-search')?.value || '').trim().toLowerCase();
    const tierFilter = $('filter-tier')?.value || '';
    const sortBy = $('filter-sort')?.value || 'price_asc';
    const catFilter = state.selectedCategory;

    const filtered = state.models.filter((m) => {
      if (catFilter === 'free') {
        if (!m.pricing?.isFree) return false;
      } else if (catFilter === 'uncensored') {
        if (!isUncensoredModel(m)) return false;
      } else if (catFilter && m.category !== catFilter) {
        return false;
      }
      if (tierFilter === 'ha' && !m.high_availability) return false;
      if (tierFilter === 'tools' && !m.capabilities?.supportsTools) return false;
      if (tierFilter === 'vision' && !m.capabilities?.supportsVision) return false;
      if (tierFilter === 'reasoning' && !m.capabilities?.supportsReasoning) return false;
      if (q) {
        const matchesId = m.id.toLowerCase().includes(q);
        const matchesAlias = (m.aliases || []).some((a) => String(a).toLowerCase().includes(q));
        if (!matchesId && !matchesAlias) return false;
      }
      return true;
    });

    filtered.sort((a, b) => {
      if (sortBy === 'price_desc') return getSortScore(b) - getSortScore(a);
      if (sortBy === 'name_asc') return a.id.localeCompare(b.id);
      if (sortBy === 'ctx_desc') return Number(b.context_length || 0) - Number(a.context_length || 0);
      return getSortScore(a) - getSortScore(b);
    });

    if ($('models-shown-badge')) {
      $('models-shown-badge').textContent = `${filtered.length} model`;
    }

    if (state.modelsLayout === 'grid') {
      if (gridWrap) gridWrap.hidden = false;
      tableCard.hidden = true;
      clearNode(grid);
      if (!filtered.length) {
        const card = el('div', 'section-card');
        card.appendChild(el('div', 'section-card-body muted mono', 'Tidak ada model yang cocok dengan filter.'));
        grid.appendChild(card);
        return;
      }
      const frag = document.createDocumentFragment();
      filtered.forEach((m) => frag.appendChild(buildModelCard(m)));
      grid.appendChild(frag);
      return;
    }

    if (gridWrap) gridWrap.hidden = true;
    tableCard.hidden = false;
    clearNode(tbody);

    if (!filtered.length) {
      const tr = document.createElement('tr');
      const td = el('td', 'empty-cell', 'Tidak ada model yang cocok dengan filter.');
      td.colSpan = 6;
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }

    const fragment = document.createDocumentFragment();
    for (const m of filtered) {
      const tr = document.createElement('tr');

      const th = document.createElement('th');
      th.scope = 'row';
      const cellWrap = el('div', 'table-model-cell');
      const idRow = el('div', 'table-model-id-row');
      idRow.appendChild(el('code', '', m.id));
      idRow.appendChild(createInlineCopyButton(m.id, `Model ID "${m.id}" disalin.`));
      cellWrap.appendChild(idRow);

      const caps = el('div', 'cap-list');
      caps.appendChild(el('span', 'badge', m.category || 'chat'));
      if (m.pricing?.isFree) caps.appendChild(el('span', 'badge badge-free', 'FREE'));
      if (isUncensoredModel(m)) caps.appendChild(el('span', 'badge badge-warn', 'UNCENSORED'));
      if (m.capabilities?.supportsTools) caps.appendChild(el('span', 'badge badge-accent', 'TOOLS'));
      if (m.capabilities?.supportsVision) caps.appendChild(el('span', 'badge', 'VISION'));
      if (m.capabilities?.supportsReasoning) caps.appendChild(el('span', 'badge', 'REASONING'));
      if (m.capabilities?.supportsImg2Img) caps.appendChild(el('span', 'badge', 'IMG2IMG'));
      cellWrap.appendChild(caps);
      th.appendChild(cellWrap);
      tr.appendChild(th);

      const tdIn = document.createElement('td');
      tdIn.className = 'mono small tabular';
      if (m.pricing?.isFree) {
        tdIn.textContent = 'Rp0';
      } else if (m.pricing?.chargeType === 'unknown') {
        tdIn.textContent = 'N/A';
      } else if (m.pricing?.chargeType === 'per_request' || m.pricing?.chargeType === 'per_second') {
        tdIn.textContent = `${formatIdr(m.pricing.perRequestIdr)} / req`;
      } else {
        tdIn.textContent = `${formatIdr(m.pricing?.inputIdrPer1M)} / 1M`;
      }
      tr.appendChild(tdIn);

      const tdOut = document.createElement('td');
      tdOut.className = 'mono small tabular';
      if (m.pricing?.isFree) {
        tdOut.textContent = 'Rp0';
      } else if (m.pricing?.chargeType === 'unknown') {
        tdOut.textContent = 'N/A';
      } else if (m.pricing?.chargeType === 'per_request' || m.pricing?.chargeType === 'per_second') {
        tdOut.textContent = '-';
      } else {
        tdOut.textContent = `${formatIdr(m.pricing?.outputIdrPer1M)} / 1M`;
      }
      tr.appendChild(tdOut);

      const tdCtx = document.createElement('td');
      tdCtx.className = 'mono small tabular';
      tdCtx.textContent = formatContextLength(m.context_length);
      tr.appendChild(tdCtx);

      const tdHa = document.createElement('td');
      tdHa.appendChild(el('span', m.high_availability ? 'badge badge-free' : 'badge', m.high_availability ? 'AUTO-FAILOVER' : 'STANDARD'));
      tr.appendChild(tdHa);

      const tdAct = document.createElement('td');
      const testBtn = el('button', 'btn btn-sm', 'Test ->');
      testBtn.type = 'button';
      testBtn.addEventListener('click', () => {
        if (m.category === 'image') {
          setPlaygroundMode('image');
          $('pg-image-model').value = m.id;
        } else {
          setPlaygroundMode('chat');
          $('pg-chat-model').value = m.id;
        }
        switchView('playground');
      });
      tdAct.appendChild(testBtn);
      tr.appendChild(tdAct);

      fragment.appendChild(tr);
    }
    tbody.appendChild(fragment);
  }

  async function loadCatalog() {
    updateModelsAuthGate();
    if (!isLoggedInForModels()) {
      state.models = [];
      populateModelDatalists();
      clearNode($('models-grid'));
      clearNode($('models-tbody'));
      return;
    }

    try {
      const headers = {};
      if (state.adminSecret) headers['x-admin-secret'] = state.adminSecret;
      const res = await fetch('/api/pricing', {
        headers,
        credentials: 'same-origin'
      });
      if (res.status === 401 || res.status === 403) {
        state.models = [];
        updateModelsAuthGate();
        return;
      }
      const data = await res.json();
      state.models = Array.isArray(data.models) ? data.models : [];
      populateModelDatalists();
      renderFeaturedHome();
      renderUsedModelsSection();
      renderModelsDirectory();
    } catch (err) {
      showToast('Gagal memuat katalog model: ' + err.message);
    }
  }

  function formatRelativeTimeId(iso) {
    if (!iso) return '-';
    const ts = new Date(iso).getTime();
    if (!Number.isFinite(ts)) return '-';
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diffSec < 60) return 'baru saja';
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin}m lalu`;
    const diffHour = Math.floor(diffMin / 60);
    if (diffHour < 24) return `${diffHour}j lalu`;
    const diffDay = Math.floor(diffHour / 24);
    return `${diffDay}h lalu`;
  }

  function formatResetCountdown(iso) {
    if (!iso) return 'reset 07:00 WIB';
    const ts = new Date(iso).getTime();
    if (!Number.isFinite(ts)) return 'reset 07:00 WIB';
    const diffMin = Math.max(1, Math.ceil((ts - Date.now()) / 60_000));
    const h = Math.floor(diffMin / 60);
    const m = diffMin % 60;
    if (h > 0) return `reset dalam ${h}j ${m}m`;
    return `reset dalam ${m}m`;
  }

  function formatPeriodTrend(current, previous) {
    const cur = Number(current || 0);
    const prev = Number(previous || 0);
    if (prev <= 0 && cur <= 0) return { text: '0% vs 30 hari lalu', cls: '' };
    if (prev <= 0 && cur > 0) return { text: '+100% vs 30 hari lalu', cls: 'is-up' };
    const pct = Math.round(((cur - prev) / prev) * 100);
    if (pct > 0) return { text: `+${pct}% vs 30 hari lalu`, cls: 'is-up' };
    if (pct < 0) return { text: `${pct}% vs 30 hari lalu`, cls: 'is-down' };
    return { text: '0% vs 30 hari lalu', cls: '' };
  }

  function getModelBadgeInfo(rawModel) {
    const raw = String(rawModel || '-').trim();
    const lower = raw.toLowerCase();
    if (lower.startsWith('tool:')) {
      return { glyph: 'T', cls: 'is-tool', label: raw.replace(/^tool:/i, 'tools/') };
    }
    if (lower.includes('qwen')) return { glyph: 'Q', cls: 'is-purple', label: raw };
    if (lower.includes('claude') || lower.includes('anthropic')) return { glyph: 'C', cls: 'is-amber', label: raw };
    if (lower.includes('gpt') || lower.includes('openai') || /\bo[134]\b/.test(lower)) return { glyph: 'G', cls: 'is-emerald', label: raw };
    if (lower.includes('mistral')) return { glyph: 'M', cls: 'is-amber', label: raw };
    if (lower.includes('cohere') || lower.includes('command')) return { glyph: 'C', cls: 'is-purple', label: raw };
    if (lower.includes('deepseek')) return { glyph: 'D', cls: '', label: raw };
    if (lower.includes('gemini') || lower.includes('google')) return { glyph: 'G', cls: '', label: raw };
    const clean = raw.replace(/^[^a-zA-Z0-9]+/, '');
    return { glyph: (clean[0] || 'A').toUpperCase(), cls: '', label: raw };
  }

  function renderOverviewRecentRows(recent) {
    const tbody = $('overview-recent-tbody');
    if (!tbody) return;
    clearNode(tbody);
    const slice = (recent || []).slice(0, 8);
    if (!slice.length) {
      const tr = document.createElement('tr');
      const td = el('td', 'ov-empty-cell', 'Belum ada aktivitas request.');
      td.colSpan = 5;
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }
    for (const row of slice) {
      const tr = document.createElement('tr');

      const tdModel = document.createElement('td');
      const modelWrap = el('div', 'ov-model-cell');
      const rawModel = row.canonical_model || row.requested_model || row.endpoint || '-';
      const info = getModelBadgeInfo(rawModel);
      modelWrap.appendChild(el('span', `ov-model-badge${info.cls ? ` ${info.cls}` : ''}`, info.glyph));
      const nameSpan = el('span', 'ov-model-name', info.label);
      nameSpan.title = rawModel;
      modelWrap.appendChild(nameSpan);
      tdModel.appendChild(modelWrap);
      tr.appendChild(tdModel);

      tr.appendChild(el('td', 'is-num mono tabular', formatNum(row.total_tokens || 0)));
      tr.appendChild(el('td', 'is-num mono tabular', formatIdr(row.billed_cost_idr || 0)));

      const tdStatus = document.createElement('td');
      tdStatus.className = 'is-center';
      const ok = (row.status_code || 200) >= 200 && (row.status_code || 200) < 400;
      const dot = el('span', `ov-status-dot${ok ? '' : ' is-err'}`);
      dot.title = `HTTP ${row.status_code || 200}`;
      dot.setAttribute('aria-label', `HTTP ${row.status_code || 200}`);
      tdStatus.appendChild(dot);
      tr.appendChild(tdStatus);

      const tdTime = el('td', 'is-num ov-time-cell tabular', formatRelativeTimeId(row.created_at));
      if (row.created_at) tdTime.title = new Date(row.created_at).toLocaleString('id-ID');
      tr.appendChild(tdTime);

      tbody.appendChild(tr);
    }
  }

  function renderOverviewTopModels(topModels) {
    const list = $('ov-top-models-list');
    if (!list) return;
    clearNode(list);
    const items = Array.isArray(topModels) ? topModels.slice(0, 5) : [];
    if (!items.length) {
      list.appendChild(el('li', 'ov-top-empty', 'Belum ada penggunaan dalam 30 hari terakhir.'));
      return;
    }
    for (const item of items) {
      const li = el('li', 'ov-top-item');
      const left = el('div', 'ov-top-item-left');
      const info = getModelBadgeInfo(item.model);
      left.appendChild(el('span', `ov-model-badge${info.cls ? ` ${info.cls}` : ''}`, info.glyph));
      const name = el('span', 'ov-top-item-name', info.label);
      name.title = `${item.model} (${formatNum(item.requests || 0)} req)`;
      left.appendChild(name);
      li.appendChild(left);
      li.appendChild(el('span', 'ov-top-item-val mono tabular', formatIdr(item.billed_idr || 0)));
      list.appendChild(li);
    }
  }

  function renderOverviewKeyPreview() {
    const preview = $('ov-key-preview');
    if (!preview) return;
    const keys = Array.isArray(state.userKeys) ? state.userKeys : [];
    const activeKey = keys.find((k) => k.active) || keys[0];
    if (activeKey?.key_prefix) {
      preview.textContent = activeKey.key_prefix;
      return;
    }
    if (state.apiKey) {
      const s = String(state.apiKey);
      preview.textContent = s.length > 14 ? `${s.slice(0, 12)}...${s.slice(-4)}` : s;
      return;
    }
    preview.textContent = 'Belum ada API key';
  }

  function renderOverviewQuotaMeters(freeQuota, freeToolsQuota) {
    const aiBar = $('ov-ai-bar');
    const aiTrack = $('ov-ai-track');
    const aiUsage = $('ov-ai-usage-text');
    const aiPct = $('ov-ai-pct');
    const aiReset = $('ov-ai-reset');

    if (aiBar && aiUsage && aiPct) {
      const fq = freeQuota;
      if (fq) {
        if (fq.unlimited) {
          aiBar.style.width = '100%';
          aiBar.className = 'ov-progress-fill is-emerald';
          if (aiTrack) aiTrack.setAttribute('aria-valuenow', '100');
          aiUsage.textContent = `Unlimited · ${formatNum(fq.requests_used || 0)} req hari ini`;
          aiPct.textContent = 'UNL';
          if (aiReset) aiReset.textContent = 'tanpa batas';
        } else {
          const reqLimit = Number(fq.requests_limit || 0);
          const tokLimit = Number(fq.tokens_limit || 0);
          const reqUsed = Number(fq.requests_used || 0);
          const tokUsed = Number(fq.tokens_used || 0);
          const reqRatio = reqLimit > 0 ? reqUsed / reqLimit : 0;
          const tokRatio = tokLimit > 0 ? tokUsed / tokLimit : 0;
          const pct = Math.min(100, Math.round(Math.max(reqRatio, tokRatio) * 100));
          aiBar.style.width = `${pct}%`;
          aiBar.className = `ov-progress-fill ${pct >= 95 ? 'is-danger' : pct >= 75 ? 'is-warn' : 'is-emerald'}`;
          if (aiTrack) aiTrack.setAttribute('aria-valuenow', String(pct));
          const reqStr = reqLimit > 0 ? `${formatNum(reqUsed)} / ${formatNum(reqLimit)} req` : `${formatNum(reqUsed)} req`;
          const tokStr = tokLimit > 0 ? `${formatNum(tokUsed)} / ${formatNum(tokLimit)} token` : `${formatNum(tokUsed)} token`;
          aiUsage.textContent = `${reqStr} · ${tokStr}`;
          aiPct.textContent = `${pct}%`;
          if (aiReset) aiReset.textContent = formatResetCountdown(fq.resets_at);
        }
      } else if (state.freeAiLimits) {
        const lim = state.freeAiLimits;
        aiBar.style.width = '0%';
        aiUsage.textContent = `0 / ${formatNum(lim.daily_requests || 0)} req · 0 / ${formatNum(lim.daily_tokens || 0)} token`;
        aiPct.textContent = '0%';
        if (aiReset) aiReset.textContent = 'reset 07:00 WIB';
      }
    }

    const tBar = $('ov-tools-bar');
    const tTrack = $('ov-tools-track');
    const tUsage = $('ov-tools-usage-text');
    const tPct = $('ov-tools-pct');
    const tReset = $('ov-tools-reset');

    if (tBar && tUsage && tPct) {
      const ftq = freeToolsQuota;
      if (ftq) {
        if (ftq.unlimited) {
          tBar.style.width = '100%';
          tBar.className = 'ov-progress-fill is-sky';
          if (tTrack) tTrack.setAttribute('aria-valuenow', '100');
          tUsage.textContent = `Unlimited · ${formatNum(ftq.requests_used || 0)} req hari ini`;
          tPct.textContent = 'UNL';
          if (tReset) tReset.textContent = 'tanpa batas';
        } else if ((ftq.requests_limit || 0) > 0) {
          const tLimit = Number(ftq.requests_limit);
          const tUsed = Number(ftq.requests_used || 0);
          const pct = Math.min(100, Math.round((tUsed / tLimit) * 100));
          tBar.style.width = `${pct}%`;
          tBar.className = `ov-progress-fill ${pct >= 95 ? 'is-danger' : pct >= 75 ? 'is-warn' : 'is-sky'}`;
          if (tTrack) tTrack.setAttribute('aria-valuenow', String(pct));
          tUsage.textContent = `${formatNum(tUsed)} / ${formatNum(tLimit)} req hari ini`;
          tPct.textContent = `${pct}%`;
          if (tReset) {
            const rpmStr = ftq.rpm_limit ? `${formatNum(ftq.rpm_limit)} RPM · ` : '';
            tReset.textContent = `${rpmStr}${formatResetCountdown(ftq.resets_at)}`;
          }
        } else {
          tBar.style.width = '0%';
          tBar.className = 'ov-progress-fill is-sky';
          if (tTrack) tTrack.setAttribute('aria-valuenow', '0');
          tUsage.textContent = 'Nonaktif (menggunakan saldo PAYG)';
          tPct.textContent = 'PAYG';
          if (tReset) tReset.textContent = 'tarif per request';
        }
      } else if (state.freeToolsLimits) {
        const tlim = state.freeToolsLimits;
        tBar.style.width = '0%';
        tUsage.textContent = `0 / ${formatNum(tlim.daily_requests || 0)} req hari ini`;
        tPct.textContent = '0%';
        if (tReset) tReset.textContent = `${formatNum(tlim.rpm || 0)} RPM · reset 07:00 WIB`;
      }
    }
  }

  function syncWalletAndUsageSummary(
    balanceText,
    totals = {},
    recent = [],
    hintText = '',
    freeQuota = null,
    freeToolsQuota = null,
    overview = null
  ) {
    state.userRecentUsage = Array.isArray(recent) ? recent : [];
    state.userTotals = totals || {};
    state.userFreeQuota = freeQuota || null;
    state.userFreeToolsQuota = freeToolsQuota || null;
    state.userOverview = overview || null;

    const ov = overview || {};
    const isUnlimited = balanceText === 'UNLIMITED';
    const numericBal = state.currentUser ? Number(state.currentUser.balance_idr || 0) : 0;

    if ($('kpi-user-balance')) $('kpi-user-balance').textContent = balanceText;
    if ($('kpi-balance-sub')) {
      if (isUnlimited) {
        $('kpi-balance-sub').textContent = 'Akses penuh tanpa batas saldo';
      } else if (numericBal > 0 || (balanceText !== 'Rp0' && balanceText !== 'Not Connected' && balanceText !== 'Invalid Key')) {
        $('kpi-balance-sub').textContent = 'Saldo IDR siap dipakai kapan saja';
      } else {
        $('kpi-balance-sub').textContent = 'Top up untuk mulai memakai model berbayar';
      }
    }

    if ($('kpi-spend-30d')) $('kpi-spend-30d').textContent = formatIdr(ov.spend_30d_idr ?? totals.total_billed_idr ?? 0);
    if ($('kpi-spend-30d-trend')) {
      const tr = formatPeriodTrend(ov.spend_30d_idr || 0, ov.prev_spend_30d_idr || 0);
      $('kpi-spend-30d-trend').textContent = tr.text;
      $('kpi-spend-30d-trend').className = `ov-kpi-trend tabular${tr.cls ? ` ${tr.cls}` : ''}`;
    }

    if ($('kpi-requests-30d')) $('kpi-requests-30d').textContent = formatNum(ov.requests_30d ?? totals.total_requests ?? 0);
    if ($('kpi-tokens-30d')) $('kpi-tokens-30d').textContent = `${formatNum(ov.tokens_30d ?? totals.total_tokens ?? 0)} tokens`;
    if ($('kpi-requests-30d-trend')) {
      const tr = formatPeriodTrend(ov.requests_30d || 0, ov.prev_requests_30d || 0);
      $('kpi-requests-30d-trend').textContent = tr.text;
      $('kpi-requests-30d-trend').className = `ov-kpi-trend tabular${tr.cls ? ` ${tr.cls}` : ''}`;
    }

    if ($('kpi-avg-spend-7d')) $('kpi-avg-spend-7d').textContent = formatIdr(ov.avg_spend_day_7d_idr || 0);
    if ($('kpi-avg-spend-meta')) $('kpi-avg-spend-meta').textContent = `Akumulasi: ${formatIdr(totals.total_billed_idr || 0)}`;

    if ($('ov-tier-badge')) {
      const badge = $('ov-tier-badge');
      if (isUnlimited) {
        badge.textContent = 'UNLIMITED';
        badge.className = 'ov-pill-badge is-accent';
      } else if (numericBal > 0) {
        badge.textContent = 'PAYG';
        badge.className = 'ov-pill-badge is-accent';
      } else {
        badge.textContent = 'FREE TIER';
        badge.className = 'ov-pill-badge is-emerald';
      }
    }

    if ($('ov-payg-month')) $('ov-payg-month').textContent = formatIdr(ov.spend_month_idr || 0);
    if ($('ov-payg-wallet')) $('ov-payg-wallet').textContent = `Dompet: ${balanceText}`;
    if ($('ov-payg-since') && ov.month_start_iso) {
      const mDate = new Date(ov.month_start_iso);
      $('ov-payg-since').textContent = `sejak ${mDate.toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' })}`;
    }

    renderOverviewQuotaMeters(freeQuota, freeToolsQuota);
    renderOverviewTopModels(ov.top_models_30d || []);
    renderOverviewKeyPreview();

    if ($('wallet-balance-val')) $('wallet-balance-val').textContent = balanceText;
    if ($('wallet-billed-val')) $('wallet-billed-val').textContent = formatIdr(totals.total_billed_idr || 0);
    if ($('wallet-requests-val')) $('wallet-requests-val').textContent = formatNum(totals.total_requests || 0);
    if (hintText && $('user-usage-hint')) $('user-usage-hint').textContent = hintText;
    renderOverviewRecentRows(state.userRecentUsage);
    renderUsedModelsSection();
  }

  async function loadUserUsage() {
    const tbody = $('usage-logs-tbody');
    if (!state.apiKey) {
      state.apiVerified = false;
      if (state.currentUser) {
        const balText = state.currentUser.unlimited ? 'UNLIMITED' : formatIdr(state.currentUser.balance_idr);
        try {
          const uRes = await fetch('/api/user/usage?limit=50', { credentials: 'same-origin' });
          if (uRes.ok) {
            const uData = await uRes.json();
            const totals = uData.totals || {};
            const recent = Array.isArray(uData.recent) ? uData.recent : [];
            syncWalletAndUsageSummary(
              balText,
              totals,
              recent,
              `Account: ${state.currentUser.email} · Total billed: ${formatIdr(totals.total_billed_idr || 0)}`,
              uData.free_quota || null,
              uData.free_tools_quota || null,
              uData.overview || null
            );
            renderUsageRows(tbody, recent, 'Belum ada request dari API key akun Anda.');
            updateAuthButton();
            return false;
          }
        } catch {}
        syncWalletAndUsageSummary(balText, {}, [], '');
      } else {
        syncWalletAndUsageSummary('Rp0', {}, [], 'Sign in atau connect API Key untuk melihat riwayat request.');
      }

      if ($('kpi-user-balance') && !state.currentUser) $('kpi-user-balance').textContent = 'Not Connected';
      if ($('kpi-user-usage') && !state.currentUser) $('kpi-user-usage').textContent = 'Sign in with Google';
      if (tbody) {
        clearNode(tbody);
        const tr = document.createElement('tr');
        const td = el('td', 'empty-cell', 'Connect API Key atau Sign In untuk melihat usage logs.');
        td.colSpan = 6;
        tr.appendChild(td);
        tbody.appendChild(tr);
      }
      updateAuthButton();
      return false;
    }

    try {
      const res = await apiFetch('/api/usage?limit=50', { useApiKey: true });
      if (!res.ok) {
        state.apiVerified = false;
        if ($('kpi-user-balance')) $('kpi-user-balance').textContent = 'Invalid Key';
        updateAuthButton();
        return false;
      }
      const data = await res.json();
      state.apiVerified = true;
      updateAuthButton();

      const key = data.key;
      const totals = data.totals || {};
      const recent = Array.isArray(data.recent) ? data.recent : [];
      if (key) {
        const balText = key.unlimited ? 'UNLIMITED' : formatIdr(key.balance_idr);
        syncWalletAndUsageSummary(
          balText,
          totals,
          recent,
          `${key.name} (${key.key_prefix}) · Total billed: ${formatIdr(totals.total_billed_idr)}`,
          data.free_quota || null,
          data.free_tools_quota || null,
          data.overview || null
        );
      }

      renderUsageRows(tbody, recent, 'Belum ada request yang tercatat untuk key ini.');
      return true;
    } catch {
      state.apiVerified = false;
      updateAuthButton();
      return false;
    }
  }

  function renderUsageRows(tbody, recent, emptyText) {
    clearNode(tbody);
    if (!recent.length) {
      const tr = document.createElement('tr');
      const td = el('td', 'empty-cell', emptyText);
      td.colSpan = 6;
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }

    const frag = document.createDocumentFragment();
    for (const row of recent) {
      const tr = document.createElement('tr');
      const th = document.createElement('th');
      th.scope = 'row';
      th.className = 'mono small tabular';
      th.textContent = new Date(row.created_at).toLocaleString('id-ID');
      if (row.request_id) {
        th.appendChild(document.createElement('br'));
        th.appendChild(el('span', 'muted small', row.request_id));
      }
      tr.appendChild(th);

      const tdModel = document.createElement('td');
      tdModel.appendChild(el('code', '', row.canonical_model || row.requested_model || ' '));
      tr.appendChild(tdModel);

      const tdProv = document.createElement('td');
      tdProv.className = 'mono small';
      tdProv.textContent = row.route || (row.fallback_used ? 'failover' : 'primary');
      if (row.fallback_used) {
        tdProv.appendChild(document.createTextNode(' '));
        tdProv.appendChild(el('span', 'badge badge-warn', 'FAILOVER'));
      }
      tr.appendChild(tdProv);

      const tdTok = document.createElement('td');
      tdTok.className = 'mono small tabular';
      tdTok.textContent = `${formatNum(row.total_tokens)} (${formatNum(row.prompt_tokens)}/${formatNum(row.completion_tokens)})`;
      tr.appendChild(tdTok);

      const tdCost = document.createElement('td');
      tdCost.className = 'mono small tabular';
      tdCost.textContent = formatIdr(row.billed_cost_idr);
      tr.appendChild(tdCost);

      const tdStatus = document.createElement('td');
      tdStatus.className = 'mono small tabular';
      const ok = row.status_code >= 200 && row.status_code < 400;
      tdStatus.appendChild(el('span', ok ? 'badge badge-free' : 'badge badge-danger', `HTTP ${row.status_code}`));
      tdStatus.appendChild(document.createTextNode(` · ${row.latency_ms || 0}ms`));
      tr.appendChild(tdStatus);

      frag.appendChild(tr);
    }
    tbody.appendChild(frag);
  }

  async function loadAdminData() {
    const keysBody = $('admin-keys-tbody');
    const provBody = $('provider-stats-body');
    const topBody = $('top-models-body');

    if (!state.adminSecret) {
      state.adminVerified = false;
      $('kpi-global-requests').textContent = 'Admin Only';
      $('kpi-global-fallback').textContent = 'Connect Admin Secret';
      $('kpi-global-tokens').textContent = ' ';
      $('kpi-global-upstream').textContent = ' ';
      $('kpi-global-billed').textContent = ' ';
      if ($('admin-users-card')) $('admin-users-card').hidden = true;
      updateAuthButton();
      return false;
    }

    try {
      const [verifyRes, statsRes, keysRes, usersRes, topupsRes] = await Promise.all([
        apiFetch('/admin/verify', { method: 'POST', useAdmin: true }),
        apiFetch('/admin/stats', { useAdmin: true }),
        apiFetch('/admin/keys', { useAdmin: true }),
        apiFetch('/admin/users', { useAdmin: true }),
        apiFetch('/admin/topup/invoices', { useAdmin: true })
      ]);

      if (!verifyRes.ok) {
        state.adminVerified = false;
        if ($('admin-users-card')) $('admin-users-card').hidden = true;
        if ($('admin-topups-card')) $('admin-topups-card').hidden = true;
        updateAuthButton();
        return false;
      }

      state.adminVerified = true;
      updateAuthButton();

      const stats = await statsRes.json();
      const keysData = await keysRes.json();
      const usersData = usersRes.ok ? await usersRes.json() : { users: [] };
      const topupsData = topupsRes.ok ? await topupsRes.json() : { invoices: [] };
      const totals = stats.totals || {};

      $('kpi-global-requests').textContent = formatNum(totals.total_requests || 0);
      $('kpi-global-fallback').textContent = `Fallback: ${formatNum(totals.fallback_requests || 0)}`;
      $('kpi-global-tokens').textContent = formatNum(totals.total_tokens || 0);
      $('kpi-global-upstream').textContent = formatIdr(totals.total_upstream_cost_idr || 0);
      $('kpi-global-billed').textContent = formatIdr(totals.total_billed_cost_idr || 0);

      clearNode(provBody);
      const providers = Array.isArray(stats.byProvider) ? stats.byProvider : [];
      if (!providers.length) {
        const tr = document.createElement('tr');
        const td = el('td', 'empty-cell', 'Belum ada transaksi tercatat.');
        td.colSpan = 5;
        tr.appendChild(td);
        provBody.appendChild(tr);
      } else {
        for (const p of providers) {
          const tr = document.createElement('tr');
          const th = el('th', 'mono', p.provider || 'unknown');
          th.scope = 'row';
          tr.appendChild(th);
          tr.appendChild(el('td', 'mono tabular', formatNum(p.requests)));
          tr.appendChild(el('td', 'mono tabular', formatNum(p.tokens)));
          tr.appendChild(el('td', 'mono tabular', formatIdr(p.upstream_idr)));
          tr.appendChild(el('td', 'mono tabular', formatIdr(p.billed_idr)));
          provBody.appendChild(tr);
        }
      }

      clearNode(topBody);
      const topModels = Array.isArray(stats.topModels) ? stats.topModels : [];
      if (!topModels.length) {
        const tr = document.createElement('tr');
        const td = el('td', 'empty-cell', 'Belum ada model digunakan.');
        td.colSpan = 4;
        tr.appendChild(td);
        topBody.appendChild(tr);
      } else {
        for (const tm of topModels) {
          const tr = document.createElement('tr');
          const th = document.createElement('th');
          th.scope = 'row';
          th.appendChild(el('code', '', tm.canonical_model || 'unknown'));
          tr.appendChild(th);
          tr.appendChild(el('td', 'mono tabular', formatNum(tm.requests)));
          tr.appendChild(el('td', 'mono tabular', formatNum(tm.tokens)));
          tr.appendChild(el('td', 'mono tabular', formatIdr(tm.billed_idr)));
          topBody.appendChild(tr);
        }
      }

      clearNode(keysBody);
      const keys = Array.isArray(keysData.keys) ? keysData.keys : [];
      $('admin-keys-hint').textContent = `${keys.length} keys terdaftar`;
      for (const k of keys) {
        const tr = document.createElement('tr');

        const th = document.createElement('th');
        th.scope = 'row';
        th.appendChild(el('div', '', k.name));
        th.appendChild(el('span', 'muted small mono', k.id));
        tr.appendChild(th);

        const tdPrefix = document.createElement('td');
        tdPrefix.appendChild(el('code', '', k.key_prefix));
        tr.appendChild(tdPrefix);

        const tdBal = document.createElement('td');
        tdBal.className = 'mono tabular';
        tdBal.textContent = k.unlimited ? 'UNLIMITED' : formatIdr(k.balance_idr);
        tr.appendChild(tdBal);

        const tdRpm = document.createElement('td');
        tdRpm.className = 'mono tabular';
        tdRpm.textContent = `${k.rate_limit_rpm} RPM`;
        tr.appendChild(tdRpm);

        const tdStatus = document.createElement('td');
        tdStatus.appendChild(el('span', k.active ? 'badge badge-free' : 'badge badge-danger', k.active ? 'ACTIVE' : 'DISABLED'));
        tr.appendChild(tdStatus);

        const tdActions = document.createElement('td');
        const rowAct = el('div', 'row-actions');
        const editBtn = el('button', 'btn btn-sm', 'EDIT / TOP-UP');
        editBtn.type = 'button';
        editBtn.addEventListener('click', () => openEditKeyDialog(k));

        const delBtn = el('button', 'btn btn-danger btn-sm', 'DELETE');
        delBtn.type = 'button';
        delBtn.disabled = k.id === 'key_master';
        delBtn.addEventListener('click', async () => {
          if (!confirm(`Hapus API key "${k.name}"?`)) return;
          const res = await apiFetch(`/admin/keys/${encodeURIComponent(k.id)}`, { method: 'DELETE', useAdmin: true });
          if (res.ok) {
            showToast('API key dihapus.');
            loadAdminData();
          } else {
            showToast('Gagal menghapus API key.');
          }
        });

        rowAct.appendChild(editBtn);
        rowAct.appendChild(delBtn);
        tdActions.appendChild(rowAct);
        tr.appendChild(tdActions);

        keysBody.appendChild(tr);
      }

      renderAdminUsersTable(Array.isArray(usersData.users) ? usersData.users : []);
      renderAdminTopupTable(Array.isArray(topupsData.invoices) ? topupsData.invoices : []);
      return true;
    } catch {
      state.adminVerified = false;
      if ($('admin-users-card')) $('admin-users-card').hidden = true;
      if ($('admin-topups-card')) $('admin-topups-card').hidden = true;
      updateAuthButton();
      return false;
    }
  }

  function renderAdminTopupTable(invoices) {
    const card = $('admin-topups-card');
    const tbody = $('admin-topups-tbody');
    if (!card || !tbody) return;
    card.hidden = false;
    clearNode(tbody);
    const pendingCount = invoices.filter((i) => i.status === 'pending' || i.status === 'waiting_approval').length;
    if ($('admin-topups-hint')) {
      $('admin-topups-hint').textContent = `${invoices.length} invoice · ${pendingCount} menunggu verifikasi`;
    }

    if (!invoices.length) {
      const tr = document.createElement('tr');
      const td = el('td', 'empty-cell', 'Belum ada permintaan top-up QRIS.');
      td.colSpan = 5;
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }

    for (const inv of invoices) {
      const tr = document.createElement('tr');
      const th = document.createElement('th');
      th.scope = 'row';
      th.appendChild(el('code', '', inv.id));
      th.appendChild(el('div', 'small', `${inv.user_name || '-'} (${inv.user_email || '-'})`));
      if (inv.note) th.appendChild(el('div', 'muted small', `Catatan: ${inv.note}`));
      tr.appendChild(th);

      const tdAmt = document.createElement('td');
      tdAmt.className = 'mono small tabular';
      tdAmt.textContent = `Saldo: ${formatIdr(inv.base_amount_idr)} / Bayar: ${formatIdr(inv.total_amount_idr)}`;
      tr.appendChild(tdAmt);

      const tdStatus = document.createElement('td');
      const badgeCls =
        inv.status === 'paid' ? 'badge badge-free'
          : inv.status === 'waiting_approval' ? 'badge badge-accent'
            : inv.status === 'pending' ? 'badge badge-warn'
              : 'badge badge-danger';
      tdStatus.appendChild(el('span', badgeCls, String(inv.status || 'pending').toUpperCase()));
      tr.appendChild(tdStatus);

      const tdTime = document.createElement('td');
      tdTime.className = 'mono small';
      tdTime.textContent = new Date(inv.created_at).toLocaleString('id-ID');
      tr.appendChild(tdTime);

      const tdAct = document.createElement('td');
      const actRow = el('div', 'row-actions');

      if (inv.has_proof) {
        const proofBtn = el('button', 'btn btn-sm', 'BUKTI');
        proofBtn.type = 'button';
        proofBtn.addEventListener('click', async () => {
          const res = await apiFetch(`/admin/topup/invoices/${encodeURIComponent(inv.id)}`, { useAdmin: true });
          const data = await res.json();
          if (res.ok && data.invoice?.proof_data_url) {
            $('proof-preview-meta').textContent = `${inv.id} · ${inv.user_email} · ${formatIdr(inv.total_amount_idr)}`;
            $('proof-preview-img').src = data.invoice.proof_data_url;
            $('proof-preview-dialog').showModal();
          } else {
            showToast('Bukti gambar tidak tersedia.');
          }
        });
        actRow.appendChild(proofBtn);
      }

      if (inv.status === 'pending' || inv.status === 'waiting_approval') {
        const accBtn = el('button', 'btn btn-primary btn-sm', 'ACC');
        accBtn.type = 'button';
        accBtn.addEventListener('click', async () => {
          const res = await apiFetch(`/admin/topup/invoices/${encodeURIComponent(inv.id)}/approve`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ approved_by: 'admin_web' }),
            useAdmin: true
          });
          const data = await res.json();
          if (res.ok && data.ok) {
            showToast(`Top-up ${inv.id} di-ACC! Saldo +${formatIdr(inv.base_amount_idr)}.`);
            await Promise.all([loadAdminData(), loadAccountSession(), loadTopupConfigAndInvoices()]);
          } else {
            showToast(data?.error?.message || 'Gagal ACC invoice.');
          }
        });

        const rejectBtn = el('button', 'btn btn-danger btn-sm', 'TOLAK');
        rejectBtn.type = 'button';
        rejectBtn.addEventListener('click', async () => {
          const reason = prompt(`Alasan penolakan untuk ${inv.id}:`, 'Dana belum masuk ke mutasi QRIS.');
          if (reason === null) return;
          const res = await apiFetch(`/admin/topup/invoices/${encodeURIComponent(inv.id)}/reject`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ rejected_by: 'admin_web', reason }),
            useAdmin: true
          });
          if (res.ok) {
            showToast(`Invoice ${inv.id} ditolak.`);
            await Promise.all([loadAdminData(), loadTopupConfigAndInvoices()]);
          } else {
            showToast('Gagal menolak invoice.');
          }
        });

        actRow.appendChild(accBtn);
        actRow.appendChild(rejectBtn);
      } else {
        actRow.appendChild(el('span', 'muted small', inv.approved_by || '-'));
      }

      tdAct.appendChild(actRow);
      tr.appendChild(tdAct);
      tbody.appendChild(tr);
    }
  }

  function renderAdminUsersTable(users) {
    const card = $('admin-users-card');
    const tbody = $('admin-users-tbody');
    if (!card || !tbody) return;
    card.hidden = false;
    clearNode(tbody);
    $('admin-users-hint').textContent = `${users.length} user terdaftar`;

    if (!users.length) {
      const tr = document.createElement('tr');
      const td = el('td', 'empty-cell', 'Belum ada user website terdaftar.');
      td.colSpan = 6;
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }

    for (const u of users) {
      const tr = document.createElement('tr');
      const th = document.createElement('th');
      th.scope = 'row';
      th.appendChild(el('div', '', u.name));
      th.appendChild(el('span', 'muted small mono', u.email));
      tr.appendChild(th);

      const tdAuth = document.createElement('td');
      tdAuth.appendChild(el('span', u.has_google ? 'badge badge-accent' : 'badge', u.has_google ? 'GOOGLE' : 'EMAIL'));
      tdAuth.appendChild(document.createTextNode(' '));
      tdAuth.appendChild(el('span', u.email_verified ? 'badge badge-free' : 'badge badge-warn', u.email_verified ? 'VERIFIED' : 'PENDING'));
      tr.appendChild(tdAuth);

      const tdBal = document.createElement('td');
      tdBal.className = 'mono tabular';
      tdBal.textContent = u.unlimited ? 'UNLIMITED' : formatIdr(u.balance_idr);
      tr.appendChild(tdBal);

      const tdStats = document.createElement('td');
      tdStats.className = 'mono small tabular';
      tdStats.textContent = `${u.key_count || 0} keys · ${formatNum(u.total_requests || 0)} req`;
      tr.appendChild(tdStats);

      const tdStatus = document.createElement('td');
      tdStatus.appendChild(el('span', u.active ? 'badge badge-free' : 'badge badge-danger', u.active ? 'ACTIVE' : 'DISABLED'));
      tr.appendChild(tdStatus);

      const tdAct = document.createElement('td');
      const btn = el('button', 'btn btn-sm', 'TOP-UP / MANAGE');
      btn.type = 'button';
      btn.addEventListener('click', () => {
        $('edit-user-id').value = u.id;
        $('edit-user-label').textContent = `${u.name} (${u.email}) Saldo: ${formatIdr(u.balance_idr)}`;
        $('edit-user-add-balance').value = 0;
        if ($('edit-user-free-ai-limit')) {
          $('edit-user-free-ai-limit').value = u.free_daily_request_limit !== null && u.free_daily_request_limit !== undefined ? String(u.free_daily_request_limit) : '';
        }
        if ($('edit-user-free-tools-limit')) {
          $('edit-user-free-tools-limit').value = u.free_tools_daily_request_limit !== null && u.free_tools_daily_request_limit !== undefined ? String(u.free_tools_daily_request_limit) : '';
        }
        $('edit-user-unlimited').checked = Boolean(u.unlimited);
        $('edit-user-active').checked = Boolean(u.active);
        $('edit-user-dialog').showModal();
      });
      tdAct.appendChild(btn);
      tr.appendChild(tdAct);
      tbody.appendChild(tr);
    }
  }

  function openEditKeyDialog(keyRow) {
    $('edit-key-id').value = keyRow.id;
    $('edit-key-name').value = keyRow.name;
    $('edit-key-add-balance').value = 0;
    $('edit-key-rpm').value = keyRow.rate_limit_rpm || 120;
    $('edit-key-unlimited').checked = Boolean(keyRow.unlimited);
    $('edit-key-active').checked = Boolean(keyRow.active);
    $('edit-key-dialog').showModal();
  }

  function setPlaygroundMode(mode) {
    document.querySelectorAll('[data-pg-mode]').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.pgMode === mode);
    });
    $('pg-chat-panel').hidden = mode !== 'chat';
    $('pg-image-panel').hidden = mode !== 'image';
    if ($('pg-tools-panel')) $('pg-tools-panel').hidden = mode !== 'tools';
  }

  function updateTelemetry(containerId, { route, model, fallback, latencyMs, costIdr }) {
    const bar = $(containerId);
    clearNode(bar);
    const items = [
      ['Model', model || ' '],
      ['Route', route || ' '],
      ['Fallback', fallback || ' '],
      ['Cost', costIdr !== null && costIdr !== undefined ? formatIdr(costIdr) : ' '],
      ['Latency', latencyMs !== undefined ? `${latencyMs}ms` : ' ']
    ];
    for (const [label, val] of items) {
      const cell = el('div', 'telemetry-cell');
      cell.appendChild(el('span', '', label));
      cell.appendChild(el('strong', '', val));
      bar.appendChild(cell);
    }
  }

  function setupPlayground() {
    document.querySelectorAll('[data-pg-mode]').forEach((btn) => {
      btn.addEventListener('click', () => setPlaygroundMode(btn.dataset.pgMode));
    });

    $('pg-chat-stop').addEventListener('click', () => {
      if (state.chatAbortController) {
        state.chatAbortController.abort();
      }
    });

    $('pg-chat-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!state.apiKey) {
        showToast('Buat dan aktifkan API Key di menu API Keys terlebih dahulu.');
        if (state.currentUser) switchView('keys');
        else openLoginDialog('keys');
        return;
      }

      const model = $('pg-chat-model').value.trim();
      const maxTokens = Number($('pg-chat-max-tokens').value || 1024);
      const stream = $('pg-chat-stream').checked;
      const includeTools = $('pg-chat-tools').checked;
      const systemPrompt = $('pg-chat-system').value.trim();
      const userPrompt = $('pg-chat-prompt').value;

      const messages = [];
      if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
      messages.push({ role: 'user', content: userPrompt });

      const body = { model, messages, max_tokens: maxTokens, stream };
      if (includeTools) {
        body.tools = [
          {
            type: 'function',
            function: {
              name: 'ping',
              description: 'Return a health pong message',
              parameters: {
                type: 'object',
                properties: { message: { type: 'string' } },
                required: ['message']
              }
            }
          },
          {
            type: 'function',
            function: {
              name: 'get_time',
              description: 'Get current ISO timestamp',
              parameters: { type: 'object', properties: {} }
            }
          }
        ];
        body.tool_choice = 'auto';
      }

      const headers = { 'Content-Type': 'application/json' };

      const outEl = $('pg-chat-output');
      const toolsWrap = $('pg-tool-calls-wrap');
      const toolsOut = $('pg-tool-calls-output');
      outEl.textContent = 'Mengirim request...';
      toolsWrap.hidden = true;
      toolsOut.textContent = '';

      const ac = new AbortController();
      state.chatAbortController = ac;
      $('pg-chat-send').disabled = true;
      $('pg-chat-stop').disabled = false;
      const started = performance.now();

      try {
        const res = await apiFetch('/v1/chat/completions', {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: ac.signal,
          useApiKey: true
        });

        const gwRoute = res.headers.get('x-shiroko-route');
        const gwModel = res.headers.get('x-shiroko-model');
        const gwFallback = res.headers.get('x-shiroko-fallback-used');
        const gwCost = res.headers.get('x-shiroko-cost-idr');

        if (!res.ok) {
          const errText = await res.text();
          outEl.textContent = `HTTP ${res.status}\n${errText}`;
          updateTelemetry('pg-chat-telemetry', {
            route: gwRoute,
            model: gwModel,
            fallback: gwFallback,
            latencyMs: Math.round(performance.now() - started)
          });
          return;
        }

        if (stream) {
          outEl.textContent = '';
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buf = '';
          let fullText = '';
          const toolCallsMap = new Map();

          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            const lines = buf.split('\n');
            buf = lines.pop() || '';

            for (const rawLine of lines) {
              const line = rawLine.trim();
              if (!line.startsWith('data:')) continue;
              const payloadStr = line.slice(5).trim();
              if (!payloadStr || payloadStr === '[DONE]') continue;
              try {
                const evt = JSON.parse(payloadStr);
                const delta = evt.choices?.[0]?.delta;
                if (delta?.reasoning_content) {
                  fullText += delta.reasoning_content;
                  outEl.textContent = fullText;
                }
                if (delta?.content) {
                  fullText += delta.content;
                  outEl.textContent = fullText;
                }
                if (Array.isArray(delta?.tool_calls)) {
                  for (const tc of delta.tool_calls) {
                    const idx = tc.index ?? 0;
                    const existing = toolCallsMap.get(idx) || { id: tc.id || '', type: tc.type || 'function', function: { name: '', arguments: '' } };
                    if (tc.id) existing.id = tc.id;
                    if (tc.function?.name) existing.function.name += tc.function.name;
                    if (tc.function?.arguments) existing.function.arguments += tc.function.arguments;
                    toolCallsMap.set(idx, existing);
                  }
                  toolsWrap.hidden = false;
                  toolsOut.textContent = JSON.stringify([...toolCallsMap.values()], null, 2);
                }
              } catch {}
            }
          }
          if (!fullText && toolCallsMap.size) {
            outEl.textContent = '(Model memanggil tool lihat Tool Calls Payload di bawah)';
          }
        } else {
          const json = await res.json();
          const msg = json.choices?.[0]?.message;
          outEl.textContent = msg?.content || JSON.stringify(json, null, 2);
          if (Array.isArray(msg?.tool_calls) && msg.tool_calls.length) {
            toolsWrap.hidden = false;
            toolsOut.textContent = JSON.stringify(msg.tool_calls, null, 2);
          }
        }

        updateTelemetry('pg-chat-telemetry', {
          route: gwRoute,
          model: gwModel,
          fallback: gwFallback,
          costIdr: gwCost !== null ? Number(gwCost) : null,
          latencyMs: Math.round(performance.now() - started)
        });
        loadUserUsage();
        if (state.adminVerified) loadAdminData();
      } catch (err) {
        if (err.name === 'AbortError') {
          outEl.textContent += '\n\n[Stream stopped by user]';
        } else {
          outEl.textContent = 'Request error: ' + err.message;
        }
      } finally {
        state.chatAbortController = null;
        $('pg-chat-send').disabled = false;
        $('pg-chat-stop').disabled = true;
      }
    });

    $('pg-image-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!state.apiKey) {
        showToast('Buat dan aktifkan API Key di menu API Keys terlebih dahulu.');
        if (state.currentUser) switchView('keys');
        else openLoginDialog('keys');
        return;
      }

      const stage = $('pg-image-stage');
      const dlLink = $('pg-image-download');
      const sendBtn = $('pg-image-send');
      clearNode(stage);
      stage.appendChild(el('p', 'muted mono small', 'Generating image… ini bisa memakan waktu 10–45 detik.'));
      dlLink.hidden = true;
      sendBtn.disabled = true;

      const headers = { 'Content-Type': 'application/json' };

      const started = performance.now();
      try {
        const res = await apiFetch('/v1/images/generations', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            model: $('pg-image-model').value.trim(),
            prompt: $('pg-image-prompt').value.trim(),
            size: $('pg-image-size').value,
            response_format: 'b64_json'
          }),
          useApiKey: true
        });

        const gwRoute = res.headers.get('x-shiroko-route');
        const gwModel = res.headers.get('x-shiroko-model');
        const gwFallback = res.headers.get('x-shiroko-fallback-used');
        const gwCost = res.headers.get('x-shiroko-cost-idr');

        const data = await res.json();
        updateTelemetry('pg-image-telemetry', {
          route: gwRoute,
          model: gwModel,
          fallback: gwFallback,
          costIdr: gwCost !== null ? Number(gwCost) : null,
          latencyMs: Math.round(performance.now() - started)
        });

        if (!res.ok) {
          clearNode(stage);
          stage.appendChild(el('pre', 'code-output', JSON.stringify(data, null, 2)));
          return;
        }

        const item = data.data?.[0];
        const src = item?.b64_json ? `data:image/png;base64,${item.b64_json}` : item?.url;
        if (!src) {
          clearNode(stage);
          stage.appendChild(el('p', 'muted mono small', 'Response tidak mengandung gambar.'));
          return;
        }

        clearNode(stage);
        const img = document.createElement('img');
        img.src = src;
        img.alt = 'Generated image output';
        stage.appendChild(img);
        dlLink.href = src;
        dlLink.hidden = false;

        loadUserUsage();
        if (state.adminVerified) loadAdminData();
      } catch (err) {
        clearNode(stage);
        stage.appendChild(el('p', 'muted mono small', 'Error: ' + err.message));
      } finally {
        sendBtn.disabled = false;
      }
    });
  }

  /* ==================== TOOLS API COLLECTION & INTERACTIVE PLAYGROUND ==================== */
  const TOOLS_CATEGORY_ORDER = [
    'Downloader',
    'Maker & Canvas',
    'Image & RemoveBG',
    'Stalker',
    'Anime & Manga',
    'Utility & Info',
    'Network & Dev',
    'Al-Quran & Audio'
  ];

  const TOOLS_CATALOG = [
    // 1. DOWNLOADER
    {
      id: 'dl-auto',
      category: 'Downloader',
      title: 'Auto Media Downloader',
      method: 'GET',
      path: '/v1/tools/dl',
      output: 'json',
      tag: 'MULTI',
      desc: 'Deteksi otomatis dan ambil link video/audio dari TikTok, IG, YouTube, X, FB, Pinterest, Spotify, MediaFire, atau CapCut.',
      samplePreview: { ok: true, tool: 'dl', data: { platform: 'tiktok', title: 'Sample clip', hd_video_url: 'https://...' } },
      params: [
        { name: 'url', label: 'Media URL', type: 'text', required: true, loc: 'query', placeholder: 'https://www.tiktok.com/@user/video/123456', example: 'https://www.tiktok.com/@tiktok/video/7106594312292453675' },
        { name: 'platform', label: 'Platform Override (Opsional)', type: 'select', required: false, loc: 'query', options: ['', 'tiktok', 'instagram', 'youtube', 'twitter', 'facebook', 'pinterest', 'spotify', 'mediafire', 'capcut'], example: '' }
      ]
    },
    {
      id: 'dl-tiktok',
      category: 'Downloader',
      title: 'TikTok Downloader No-WM',
      method: 'GET',
      path: '/v1/tools/dl/tiktok',
      output: 'json',
      tag: 'VIDEO / SLIDE',
      desc: 'Download video TikTok HD tanpa watermark, MP3 audio, atau daftar gambar slide foto.',
      samplePreview: { ok: true, tool: 'dl.tiktok', data: { platform: 'tiktok', hd_video_url: 'https://...', audio_url: 'https://...' } },
      params: [
        { name: 'url', label: 'TikTok URL', type: 'text', required: true, loc: 'query', placeholder: 'https://www.tiktok.com/@user/video/...', example: 'https://www.tiktok.com/@tiktok/video/7106594312292453675' }
      ]
    },
    {
      id: 'dl-instagram',
      category: 'Downloader',
      title: 'Instagram Reels & Post',
      method: 'GET',
      path: '/v1/tools/dl/instagram',
      output: 'json',
      tag: 'REELS / FOTO',
      desc: 'Ekstrak video Reels atau gambar postingan Instagram ke URL media langsung.',
      params: [
        { name: 'url', label: 'Instagram URL', type: 'text', required: true, loc: 'query', placeholder: 'https://www.instagram.com/reel/...', example: 'https://www.instagram.com/p/C_example/' }
      ]
    },
    {
      id: 'dl-youtube',
      category: 'Downloader',
      title: 'YouTube Video & Audio',
      method: 'GET',
      path: '/v1/tools/dl/youtube',
      output: 'json',
      tag: 'VIDEO / MP3',
      desc: 'Ambil metadata serta stream video MP4 atau audio MP3 dari link YouTube / Shorts.',
      params: [
        { name: 'url', label: 'YouTube URL', type: 'text', required: true, loc: 'query', placeholder: 'https://youtu.be/dQw4w9WgXcQ', example: 'https://youtu.be/dQw4w9WgXcQ' }
      ]
    },
    {
      id: 'dl-twitter',
      category: 'Downloader',
      title: 'X / Twitter Media',
      method: 'GET',
      path: '/v1/tools/dl/twitter',
      output: 'json',
      tag: 'VIDEO / FOTO',
      desc: 'Ambil video MP4, GIF, atau foto HD dari postingan X / Twitter.',
      params: [
        { name: 'url', label: 'Tweet / X URL', type: 'text', required: true, loc: 'query', placeholder: 'https://x.com/user/status/123456', example: 'https://x.com/NASA/status/1800000000000000000' }
      ]
    },
    {
      id: 'dl-pinterest-search',
      category: 'Downloader',
      title: 'Pinterest Image Search',
      method: 'GET',
      path: '/v1/tools/pinterest/search',
      output: 'json',
      tag: 'SEARCH',
      desc: 'Cari daftar gambar HD Pinterest berdasarkan kata kunci pencarian.',
      params: [
        { name: 'q', label: 'Kata Kunci', type: 'text', required: true, loc: 'query', placeholder: 'shiroko blue archive wallpaper', example: 'shiroko blue archive' },
        { name: 'limit', label: 'Jumlah Hasil', type: 'text', required: false, loc: 'query', placeholder: '8', example: '8' }
      ]
    },
    {
      id: 'dl-spotify',
      category: 'Downloader',
      title: 'Spotify Track Info',
      method: 'GET',
      path: '/v1/tools/dl/spotify',
      output: 'json',
      tag: 'AUDIO',
      desc: 'Ambil metadata lagu, artis, cover album, dan tautan audio Spotify.',
      params: [
        { name: 'url', label: 'Spotify Track URL', type: 'text', required: true, loc: 'query', placeholder: 'https://open.spotify.com/track/...', example: 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT' }
      ]
    },
    {
      id: 'dl-mediafire',
      category: 'Downloader',
      title: 'MediaFire Direct Link',
      method: 'GET',
      path: '/v1/tools/dl/mediafire',
      output: 'json',
      tag: 'FILE',
      desc: 'Resolve tautan unduhan langsung, nama file, dan ukuran file MediaFire.',
      params: [
        { name: 'url', label: 'MediaFire URL', type: 'text', required: true, loc: 'query', placeholder: 'https://www.mediafire.com/file/...', example: 'https://www.mediafire.com/file/example/sample.zip/file' }
      ]
    },
    {
      id: 'dl-github',
      category: 'Downloader',
      title: 'GitHub Repo Archive',
      method: 'GET',
      path: '/v1/tools/dl/github',
      output: 'json',
      tag: 'ZIP / TAR',
      desc: 'Ambil metadata repository GitHub dan tautan arsip ZIP / TAR.GZ branch utama.',
      params: [
        { name: 'url', label: 'GitHub Repo URL', type: 'text', required: true, loc: 'query', placeholder: 'https://github.com/expressjs/express', example: 'https://github.com/expressjs/express' }
      ]
    },
    {
      id: 'dl-gdrive',
      category: 'Downloader',
      title: 'Google Drive Direct Link',
      method: 'GET',
      path: '/v1/tools/dl/gdrive',
      output: 'json',
      tag: 'FILE',
      desc: 'Resolve direct download link dan nama file dari tautan berbagi Google Drive.',
      params: [
        { name: 'url', label: 'Google Drive URL', type: 'text', required: true, loc: 'query', placeholder: 'https://drive.google.com/file/d/.../view', example: 'https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/view' }
      ]
    },

    // 2. MAKER & CANVAS
    {
      id: 'maker-brat',
      category: 'Maker & Canvas',
      title: 'Brat Typography Maker',
      method: 'GET',
      path: '/v1/tools/maker/brat',
      output: 'image',
      tag: 'PNG / STICKER',
      desc: 'Generator gambar dan stiker teks gaya Brat self-hosted (white, green, pink, black).',
      params: [
        { name: 'text', label: 'Teks', type: 'text', required: true, loc: 'query', placeholder: 'shiroko api gateway', example: 'shiroko gateway' },
        { name: 'theme', label: 'Tema Warna', type: 'select', required: false, loc: 'query', options: ['white', 'green', 'pink', 'black'], example: 'green' },
        { name: 'format', label: 'Format Output', type: 'select', required: false, loc: 'query', options: ['png', 'webp', 'sticker', 'json'], example: 'png' }
      ]
    },
    {
      id: 'maker-balogo',
      category: 'Maker & Canvas',
      title: 'Blue Archive Logo',
      method: 'GET',
      path: '/v1/tools/maker/balogo',
      output: 'image',
      tag: 'PNG / TRANSPARENT',
      desc: 'Buat logo judul bergaya Blue Archive otentik lengkap dengan teks miring, halo, cross, dan opsi background transparan.',
      params: [
        { name: 'left', label: 'Teks Kiri (Biru)', type: 'text', required: true, loc: 'query', placeholder: 'Blue', example: 'Shiroko' },
        { name: 'right', label: 'Teks Kanan', type: 'text', required: true, loc: 'query', placeholder: 'Archive', example: 'Gateway' },
        { name: 'transparent', label: 'Background Transparan', type: 'select', required: false, loc: 'query', options: ['false', 'true'], example: 'false' },
        { name: 'x', label: 'Offset Halo X', type: 'text', required: false, loc: 'query', placeholder: '-15', example: '-15' },
        { name: 'y', label: 'Offset Halo Y', type: 'text', required: false, loc: 'query', placeholder: '0', example: '0' },
        { name: 'format', label: 'Format', type: 'select', required: false, loc: 'query', options: ['png', 'webp', 'sticker', 'json'], example: 'png' }
      ]
    },
    {
      id: 'maker-carbon',
      category: 'Maker & Canvas',
      title: 'Carbon CodeSnap',
      method: 'POST',
      path: '/v1/tools/maker/carbon',
      output: 'image',
      tag: 'PNG',
      desc: 'Render potongan kode ke jendela macOS estetik untuk dokumentasi atau bot.',
      params: [
        { name: 'code', label: 'Potongan Kode', type: 'textarea', required: true, loc: 'body', placeholder: 'console.log("Shiroko API");', example: 'const res = await fetch("/v1/tools/bmkg");\nconsole.log(await res.json());' },
        { name: 'lang', label: 'Bahasa', type: 'text', required: false, loc: 'body', placeholder: 'js', example: 'js' },
        { name: 'theme', label: 'Tema Background', type: 'select', required: false, loc: 'body', options: ['ocean', 'midnight', 'sunset'], example: 'ocean' },
        { name: 'format', label: 'Format', type: 'select', required: false, loc: 'body', options: ['png', 'webp', 'json'], example: 'png' }
      ]
    },
    {
      id: 'maker-iqc',
      category: 'Maker & Canvas',
      title: 'iQC iMessage Quote',
      method: 'GET',
      path: '/v1/tools/maker/iqc',
      output: 'image',
      tag: 'PNG',
      desc: 'Render kartu kutipan gelembung biru ala iMessage iPhone lengkap dengan stempel waktu.',
      params: [
        { name: 'text', label: 'Isi Kutipan', type: 'text', required: true, loc: 'query', placeholder: 'Jangan lupa cek saldo wallet hari ini.', example: 'Ayo patroli keliling Abydos pagi ini!' },
        { name: 'time', label: 'Jam (Opsional)', type: 'text', required: false, loc: 'query', placeholder: '09:41', example: '09:41' }
      ]
    },
    {
      id: 'maker-qc',
      category: 'Maker & Canvas',
      title: 'Quote Chat Bubble (QC)',
      method: 'POST',
      path: '/v1/tools/maker/qc',
      output: 'image',
      tag: 'PNG / STICKER',
      desc: 'Buat gelembung quote chat WhatsApp/Telegram dengan avatar bulat (upload atau URL).',
      params: [
        { name: 'name', label: 'Nama Pengirim', type: 'text', required: true, loc: 'body', placeholder: 'Shiroko', example: 'Shiroko' },
        { name: 'text', label: 'Isi Pesan', type: 'textarea', required: true, loc: 'body', placeholder: 'Nn, ayo berangkat sekarang.', example: 'Nn, misi patroli hari ini berjalan lancar.' },
        { name: 'theme', label: 'Tema Bubble', type: 'select', required: false, loc: 'body', options: ['dark', 'light'], example: 'dark' },
        { name: 'avatar_url', label: 'Avatar URL (Opsional)', type: 'text', required: false, loc: 'body', placeholder: 'https://...', example: '' },
        { name: 'avatar', label: 'Upload Avatar (Opsional)', type: 'file', required: false, loc: 'file' },
        { name: 'format', label: 'Format', type: 'select', required: false, loc: 'body', options: ['png', 'sticker', 'webp', 'json'], example: 'png' }
      ]
    },
    {
      id: 'maker-faketweet',
      category: 'Maker & Canvas',
      title: 'Fake Tweet Parody',
      method: 'POST',
      path: '/v1/tools/maker/faketweet',
      output: 'image',
      tag: 'PNG',
      desc: 'Render kartu parodi postingan X/Twitter lengkap dengan centang biru opsional.',
      params: [
        { name: 'name', label: 'Nama Tampilan', type: 'text', required: true, loc: 'body', placeholder: 'Sunaookami Shiroko', example: 'Sunaookami Shiroko' },
        { name: 'handle', label: 'Username (@)', type: 'text', required: false, loc: 'body', placeholder: 'abydos_shiroko', example: 'abydos_shiroko' },
        { name: 'text', label: 'Isi Tweet', type: 'textarea', required: true, loc: 'body', placeholder: 'Halo Sensei!', example: 'Hari ini cuaca cerah untuk bersepeda.' },
        { name: 'verified', label: 'Centang Biru', type: 'select', required: false, loc: 'body', options: ['true', 'false'], example: 'true' },
        { name: 'avatar', label: 'Upload Avatar (Opsional)', type: 'file', required: false, loc: 'file' }
      ]
    },
    {
      id: 'maker-fakenotifwa',
      category: 'Maker & Canvas',
      title: 'Fake Notif WhatsApp',
      method: 'POST',
      path: '/v1/tools/maker/fakenotifwa',
      output: 'image',
      tag: 'PNG',
      desc: 'Generator banner notifikasi pesan WhatsApp parodi dengan avatar.',
      params: [
        { name: 'name', label: 'Nama Kontak', type: 'text', required: true, loc: 'body', placeholder: 'Hoshino', example: 'Hoshino' },
        { name: 'message', label: 'Isi Notifikasi', type: 'text', required: true, loc: 'body', placeholder: 'Jangan lupa istirahat siang.', example: 'Uhee, jangan lupa makan siang.' },
        { name: 'time', label: 'Label Waktu', type: 'text', required: false, loc: 'body', placeholder: 'Sekarang', example: 'Sekarang' }
      ]
    },
    {
      id: 'maker-musiccard',
      category: 'Maker & Canvas',
      title: 'Hi-Fi Music Card',
      method: 'POST',
      path: '/v1/tools/maker/musiccard',
      output: 'image',
      tag: 'PNG',
      desc: 'Render kartu pemutar musik Now Playing bergaya Hi-Fi dengan cover art opsional.',
      params: [
        { name: 'title', label: 'Judul Lagu', type: 'text', required: true, loc: 'body', placeholder: 'Constant Moderato', example: 'Constant Moderato' },
        { name: 'artist', label: 'Artis', type: 'text', required: false, loc: 'body', placeholder: 'Mitsukiyo', example: 'Mitsukiyo' },
        { name: 'album', label: 'Album', type: 'text', required: false, loc: 'body', placeholder: 'Blue Archive OST', example: 'Blue Archive OST Vol.1' },
        { name: 'cover', label: 'Upload Cover (Opsional)', type: 'file', required: false, loc: 'file' }
      ]
    },
    {
      id: 'maker-ship',
      category: 'Maker & Canvas',
      title: 'Ship Compatibility Card',
      method: 'POST',
      path: '/v1/tools/maker/ship',
      output: 'image',
      tag: 'PNG',
      desc: 'Hitung dan render meter kecocokan dua nama atau dua foto avatar.',
      params: [
        { name: 'name1', label: 'Nama 1', type: 'text', required: true, loc: 'body', placeholder: 'Shiroko', example: 'Shiroko' },
        { name: 'name2', label: 'Nama 2', type: 'text', required: true, loc: 'body', placeholder: 'Sensei', example: 'Sensei' },
        { name: 'percent', label: 'Persen (Opsional)', type: 'text', required: false, loc: 'body', placeholder: 'Otomatis jika kosong', example: '95' }
      ]
    },
    {
      id: 'maker-certificate',
      category: 'Maker & Canvas',
      title: 'Abydos Certificate',
      method: 'POST',
      path: '/v1/tools/maker/certificate',
      output: 'image',
      tag: 'PNG',
      desc: 'Buat sertifikat penghargaan resmi Abydos Academy dalam format PNG resolusi tinggi.',
      params: [
        { name: 'recipient', label: 'Nama Penerima', type: 'text', required: true, loc: 'body', placeholder: 'Sensei', example: 'Sensei' },
        { name: 'title', label: 'Judul Sertifikat', type: 'text', required: false, loc: 'body', placeholder: 'SERTIFIKAT PENGHARGAAN', example: 'SERTIFIKAT PENGHARGAAN' },
        { name: 'reason', label: 'Keterangan', type: 'textarea', required: false, loc: 'body', placeholder: 'Atas kontribusi terbaiknya.', example: 'Atas dedikasi membimbing siswa Abydos.' }
      ]
    },
    {
      id: 'maker-welcome',
      category: 'Maker & Canvas',
      title: 'Welcome / Goodbye Card',
      method: 'POST',
      path: '/v1/tools/maker/welcome',
      output: 'image',
      tag: 'PNG',
      desc: 'Kartu sambutan atau perpisahan member grup WhatsApp/Discord berdesain blueprint.',
      params: [
        { name: 'user_name', label: 'Nama Member', type: 'text', required: true, loc: 'body', placeholder: 'Ayane', example: 'Ayane' },
        { name: 'title', label: 'Nama Grup', type: 'text', required: false, loc: 'body', placeholder: 'Abydos Task Force', example: 'Abydos Task Force' },
        { name: 'subtitle', label: 'Pesan Sambutan', type: 'text', required: false, loc: 'body', placeholder: 'Selamat datang!', example: 'Selamat datang di markas Abydos!' },
        { name: 'member_count', label: 'Total Anggota', type: 'text', required: false, loc: 'body', placeholder: '128', example: '128' },
        { name: 'mode', label: 'Mode', type: 'select', required: false, loc: 'body', options: ['welcome', 'goodbye'], example: 'welcome' },
        { name: 'avatar', label: 'Upload Avatar (Opsional)', type: 'file', required: false, loc: 'file' }
      ]
    },
    {
      id: 'maker-smeme',
      category: 'Maker & Canvas',
      title: 'Sticker Meme (Smeme)',
      method: 'POST',
      path: '/v1/tools/maker/smeme',
      output: 'image',
      tag: 'UPLOAD / URL',
      desc: 'Tambahkan teks meme Impact tebal di atas dan bawah gambar atau stiker.',
      params: [
        { name: 'image', label: 'Upload Gambar Sumber', type: 'file', required: false, loc: 'file' },
        { name: 'image_url', label: 'Atau Image URL', type: 'text', required: false, loc: 'body', placeholder: 'https://example.com/photo.png', example: '' },
        { name: 'top', label: 'Teks Atas', type: 'text', required: false, loc: 'body', placeholder: 'KETIKA SERVER', example: 'KETIKA API' },
        { name: 'bottom', label: 'Teks Bawah', type: 'text', required: false, loc: 'body', placeholder: 'AUTO FAILOVER', example: 'LANSUNG LANCAR' },
        { name: 'format', label: 'Format', type: 'select', required: false, loc: 'body', options: ['png', 'sticker', 'webp'], example: 'png' }
      ]
    },
    {
      id: 'maker-effect',
      category: 'Maker & Canvas',
      title: 'Wanted / Wasted / Triggered',
      method: 'POST',
      path: '/v1/tools/maker/effect',
      output: 'image',
      tag: 'OVERLAY',
      desc: 'Terapkan poster Wanted, GTA Wasted, atau efek merah Triggered pada gambar.',
      params: [
        { name: 'image', label: 'Upload Gambar Sumber', type: 'file', required: false, loc: 'file' },
        { name: 'image_url', label: 'Atau Image URL', type: 'text', required: false, loc: 'body', placeholder: 'https://example.com/photo.png', example: '' },
        { name: 'effect', label: 'Efek Overlay', type: 'select', required: true, loc: 'body', options: ['wanted', 'wasted', 'triggered'], example: 'wanted' }
      ]
    },
    {
      id: 'maker-qrisimg',
      category: 'Maker & Canvas',
      title: 'QRIS Standee Card',
      method: 'POST',
      path: '/v1/tools/maker/qrisimg',
      output: 'image',
      tag: 'QRIS STANDEE',
      desc: 'Render kartu standee QRIS siap cetak dari payload QRIS statis dengan nominal opsional.',
      params: [
        { name: 'qris', label: 'Payload QRIS Statis', type: 'text', required: true, loc: 'body', placeholder: '000201010211...', example: '' },
        { name: 'amount', label: 'Nominal IDR (Opsional)', type: 'text', required: false, loc: 'body', placeholder: '25000', example: '25000' },
        { name: 'merchant', label: 'Nama Merchant', type: 'text', required: false, loc: 'body', placeholder: 'Shiroko Store', example: 'Shiroko Store' }
      ]
    },
    {
      id: 'maker-emojimix',
      category: 'Maker & Canvas',
      title: 'Emoji Kitchen Mix',
      method: 'GET',
      path: '/v1/tools/maker/emojimix',
      output: 'image',
      tag: 'PNG / STICKER',
      desc: 'Gabungkan dua emoji menjadi stiker Google Emoji Kitchen (mendukung alias seperti smile, fire, heart, cry).',
      params: [
        { name: 'emoji1', label: 'Emoji 1 / Alias', type: 'text', required: true, loc: 'query', placeholder: 'smile', example: 'smile' },
        { name: 'emoji2', label: 'Emoji 2 / Alias', type: 'text', required: true, loc: 'query', placeholder: 'fire', example: 'fire' },
        { name: 'format', label: 'Format Output', type: 'select', required: false, loc: 'query', options: ['png', 'webp', 'sticker', 'json'], example: 'png' }
      ]
    },
    {
      id: 'maker-nulis',
      category: 'Maker & Canvas',
      title: 'Nulis Buku Tulis',
      method: 'POST',
      path: '/v1/tools/maker/nulis',
      output: 'image',
      tag: 'LOCAL CANVAS',
      desc: 'Tulis catatan bergaya tulisan tangan di atas kertas buku bergaris.',
      params: [
        { name: 'text', label: 'Isi Catatan', type: 'textarea', required: true, loc: 'body', placeholder: 'Belajar API Gateway...', example: 'Hari ini belajar membangun REST API Gateway dengan Node.js.' },
        { name: 'title', label: 'Judul', type: 'text', required: false, loc: 'body', placeholder: 'Catatan Kuliah', example: 'Catatan Abydos' },
        { name: 'date', label: 'Tanggal', type: 'text', required: false, loc: 'body', placeholder: '08/12/2026', example: '08/12/2026' }
      ]
    },
    {
      id: 'maker-textlogo',
      category: 'Maker & Canvas',
      title: 'Text Logo Effects',
      method: 'GET',
      path: '/v1/tools/maker/textlogo',
      output: 'image',
      tag: 'NEON / GOLD / 3D',
      desc: 'Buat banner logo teks bergaya neon, gold, metal, 3D, atau flaming secara lokal.',
      params: [
        { name: 'text', label: 'Teks Utama', type: 'text', required: true, loc: 'query', placeholder: 'SHIROKO', example: 'SHIROKO' },
        { name: 'subtitle', label: 'Subtitle', type: 'text', required: false, loc: 'query', placeholder: 'AI GATEWAY', example: 'AI GATEWAY' },
        { name: 'style', label: 'Gaya Logo', type: 'select', required: false, loc: 'query', options: ['neon', 'gold', 'metal', '3d', 'flaming'], example: 'neon' }
      ]
    },
    {
      id: 'maker-nokia',
      category: 'Maker & Canvas',
      title: 'Nokia LCD SMS Meme',
      method: 'GET',
      path: '/v1/tools/maker/nokia',
      output: 'image',
      tag: 'RETRO LCD',
      desc: 'Render pesan SMS klasik di layar LCD hijau ponsel Nokia jadul.',
      params: [
        { name: 'text', label: 'Isi Pesan SMS', type: 'text', required: true, loc: 'query', placeholder: 'Jangan lupa top up saldo.', example: 'Halo Sensei, misi hari ini sudah selesai!' },
        { name: 'sender', label: 'Pengirim', type: 'text', required: false, loc: 'query', placeholder: 'Shiroko', example: 'Shiroko' }
      ]
    },
    {
      id: 'maker-board',
      category: 'Maker & Canvas',
      title: 'Whiteboard / Chalkboard Meme',
      method: 'POST',
      path: '/v1/tools/maker/board',
      output: 'image',
      tag: 'BOARD',
      desc: 'Render teks di papan tulis putih, papan kapur kelas, atau slide presentasi.',
      params: [
        { name: 'text', label: 'Teks di Papan', type: 'textarea', required: true, loc: 'body', placeholder: 'Selalu cek mutasi sebelum ACC.', example: 'Selalu verifikasi mutasi sebelum ACC invoice.' },
        { name: 'title', label: 'Judul Papan', type: 'text', required: false, loc: 'body', placeholder: 'PENGUMUMAN', example: 'CATATAN PENTING' },
        { name: 'style', label: 'Model Papan', type: 'select', required: false, loc: 'body', options: ['whiteboard', 'chalkboard', 'presentation'], example: 'whiteboard' }
      ]
    },
    {
      id: 'maker-fakengl',
      category: 'Maker & Canvas',
      title: 'Fake NGL Card',
      method: 'POST',
      path: '/v1/tools/maker/fakengl',
      output: 'image',
      tag: 'NGL CARD',
      desc: 'Buat kartu pesan anonim bergaya NGL dengan pilihan tema gradasi.',
      params: [
        { name: 'text', label: 'Pesan Anonim', type: 'textarea', required: true, loc: 'body', placeholder: 'API-nya kenceng banget!', example: 'Gateway-nya stabil banget buat bot WA!' },
        { name: 'header', label: 'Judul Header', type: 'text', required: false, loc: 'body', placeholder: 'send me anonymous messages!', example: 'send me anonymous messages!' },
        { name: 'theme', label: 'Tema Warna', type: 'select', required: false, loc: 'body', options: ['pink', 'sunset', 'ocean', 'dark'], example: 'pink' }
      ]
    },
    {
      id: 'maker-iqcpink',
      category: 'Maker & Canvas',
      title: 'iQC Pink Aesthetic',
      method: 'GET',
      path: '/v1/tools/maker/iqcpink',
      output: 'image',
      tag: 'GLASSMORPHISM',
      desc: 'Render kartu kutipan iOS pastel pink lengkap dengan status bar dan reaction bar.',
      params: [
        { name: 'text', label: 'Teks Kutipan', type: 'text', required: true, loc: 'query', placeholder: 'Semangat coding hari ini!', example: 'Semangat coding hari ini, Sensei!' },
        { name: 'time', label: 'Jam', type: 'text', required: false, loc: 'query', placeholder: '14:30', example: '14:30' }
      ]
    },
    {
      id: 'maker-gamecard',
      category: 'Maker & Canvas',
      title: 'Esports Player Card',
      method: 'POST',
      path: '/v1/tools/maker/gamecard',
      output: 'image',
      tag: 'GAMING BANNER',
      desc: 'Buat banner profil gamer untuk MLBB, Free Fire, Valorant, atau Genshin Impact.',
      params: [
        { name: 'name', label: 'Nickname Player', type: 'text', required: true, loc: 'body', placeholder: 'ShirokoPro', example: 'ShirokoPro' },
        { name: 'game', label: 'Game', type: 'select', required: false, loc: 'body', options: ['mlbb', 'ff', 'valorant', 'genshin'], example: 'mlbb' },
        { name: 'rank', label: 'Rank', type: 'text', required: false, loc: 'body', placeholder: 'Mythical Glory', example: 'Mythical Glory' },
        { name: 'level', label: 'Level', type: 'text', required: false, loc: 'body', placeholder: '75', example: '75' },
        { name: 'winrate', label: 'Winrate', type: 'text', required: false, loc: 'body', placeholder: '64.5%', example: '64.5%' },
        { name: 'guild', label: 'Guild / Squad', type: 'text', required: false, loc: 'body', placeholder: 'Abydos', example: 'Abydos' },
        { name: 'avatar', label: 'Upload Avatar (Opsional)', type: 'file', required: false, loc: 'file' }
      ]
    },

    // 3. IMAGE & REMOVEBG
    {
      id: 'img-removebg',
      category: 'Image & RemoveBG',
      title: 'Remove Background AI',
      method: 'POST',
      path: '/v1/tools/removebg',
      output: 'image',
      tag: 'PNG ALPHA',
      desc: 'Hapus latar belakang foto otomatis menjadi PNG transparan atau stiker WebP.',
      params: [
        { name: 'image', label: 'Upload Gambar (PNG/JPG/WebP)', type: 'file', required: false, loc: 'file' },
        { name: 'image_url', label: 'Atau Image URL', type: 'text', required: false, loc: 'body', placeholder: 'https://example.com/photo.jpg', example: '' },
        { name: 'format', label: 'Format Output', type: 'select', required: false, loc: 'body', options: ['png', 'webp', 'sticker', 'json'], example: 'png' }
      ]
    },
    {
      id: 'img-filter',
      category: 'Image & RemoveBG',
      title: 'Image Filter & Sticker',
      method: 'POST',
      path: '/v1/tools/image/filter',
      output: 'image',
      tag: 'SHARP LOCAL',
      desc: 'Terapkan blur, grayscale, sepia, invert, pixelate, circle crop, resize, atau ubah jadi stiker WebP 512x512.',
      params: [
        { name: 'image', label: 'Upload Gambar', type: 'file', required: false, loc: 'file' },
        { name: 'image_url', label: 'Atau Image URL', type: 'text', required: false, loc: 'body', placeholder: 'https://example.com/photo.jpg', example: '' },
        { name: 'effect', label: 'Filter / Mode', type: 'select', required: true, loc: 'body', options: ['blur', 'grayscale', 'sepia', 'invert', 'pixelate', 'circle', 'resize', 'sticker'], example: 'blur' },
        { name: 'sigma', label: 'Intensitas Blur (sigma)', type: 'text', required: false, loc: 'body', placeholder: '6', example: '6' },
        { name: 'width', label: 'Lebar (untuk resize)', type: 'text', required: false, loc: 'body', placeholder: '512', example: '' }
      ]
    },
    {
      id: 'img-convert',
      category: 'Image & RemoveBG',
      title: 'Image Convert & Compress',
      method: 'POST',
      path: '/v1/tools/image/convert',
      output: 'image',
      tag: 'SHARP LOCAL',
      desc: 'Konversi format dan kompres gambar (WebP, JPEG, PNG, AVIF) secara lokal dengan kontrol kualitas dan ukuran.',
      params: [
        { name: 'image', label: 'Upload Gambar', type: 'file', required: false, loc: 'file' },
        { name: 'image_url', label: 'Atau Image URL', type: 'text', required: false, loc: 'body', placeholder: 'https://example.com/photo.png', example: '' },
        { name: 'to', label: 'Format Tujuan', type: 'select', required: true, loc: 'body', options: ['webp', 'jpeg', 'png', 'avif'], example: 'webp' },
        { name: 'quality', label: 'Kualitas (1-100)', type: 'text', required: false, loc: 'body', placeholder: '82', example: '82' },
        { name: 'format', label: 'Output Response', type: 'select', required: false, loc: 'body', options: ['binary', 'json'], example: 'json' }
      ]
    },
    {
      id: 'img-exif',
      category: 'Image & RemoveBG',
      title: 'EXIF Inspector & Stripper',
      method: 'POST',
      path: '/v1/tools/image/exif',
      output: 'json',
      tag: 'PRIVACY LOCAL',
      desc: 'Periksa metadata gambar (EXIF/ICC/resolusi) atau hapus metadata privasi dari foto.',
      params: [
        { name: 'image', label: 'Upload Gambar', type: 'file', required: false, loc: 'file' },
        { name: 'image_url', label: 'Atau Image URL', type: 'text', required: false, loc: 'body', placeholder: 'https://example.com/photo.jpg', example: '' },
        { name: 'strip', label: 'Hapus EXIF', type: 'select', required: false, loc: 'body', options: ['false', 'true'], example: 'false' },
        { name: 'format', label: 'Output (saat strip=true)', type: 'select', required: false, loc: 'body', options: ['json', 'png', 'jpeg', 'webp'], example: 'json' }
      ]
    },
    {
      id: 'img-ascii',
      category: 'Image & RemoveBG',
      title: 'Image to ASCII Art',
      method: 'POST',
      path: '/v1/tools/image/ascii',
      output: 'json',
      tag: 'ASCII LOCAL',
      desc: 'Ubah gambar menjadi teks ASCII Art langsung dari buffer Sharp tanpa API eksternal.',
      params: [
        { name: 'image', label: 'Upload Gambar', type: 'file', required: false, loc: 'file' },
        { name: 'image_url', label: 'Atau Image URL', type: 'text', required: false, loc: 'body', placeholder: 'https://example.com/photo.png', example: '' },
        { name: 'width', label: 'Lebar Karakter (20-120)', type: 'text', required: false, loc: 'body', placeholder: '64', example: '48' },
        { name: 'invert', label: 'Invert Terang/Gelap', type: 'select', required: false, loc: 'body', options: ['false', 'true'], example: 'false' }
      ]
    },

    // 4. STALKER
    {
      id: 'stalk-github',
      category: 'Stalker',
      title: 'GitHub Profile Stalker',
      method: 'GET',
      path: '/v1/tools/stalk/github',
      output: 'json',
      tag: 'DEV',
      desc: 'Ambil profil GitHub lengkap beserta jumlah repository, followers, bio, dan avatar.',
      params: [
        { name: 'username', label: 'Username GitHub', type: 'text', required: true, loc: 'query', placeholder: 'octocat', example: 'octocat' }
      ]
    },
    {
      id: 'stalk-npm',
      category: 'Stalker',
      title: 'NPM Package Stalker',
      method: 'GET',
      path: '/v1/tools/stalk/npm',
      output: 'json',
      tag: 'REGISTRY',
      desc: 'Cek versi terbaru, lisensi, maintainer, dan jumlah download mingguan package NPM.',
      params: [
        { name: 'q', label: 'Nama Package NPM', type: 'text', required: true, loc: 'query', placeholder: 'express', example: 'express' }
      ]
    },
    {
      id: 'stalk-roblox',
      category: 'Stalker',
      title: 'Roblox User Stalker',
      method: 'GET',
      path: '/v1/tools/stalk/roblox',
      output: 'json',
      tag: 'GAME',
      desc: 'Cari profil Roblox berdasarkan username beserta total teman, followers, dan status ban.',
      params: [
        { name: 'username', label: 'Username Roblox', type: 'text', required: true, loc: 'query', placeholder: 'Builderman', example: 'Builderman' }
      ]
    },
    {
      id: 'stalk-genshin',
      category: 'Stalker',
      title: 'Genshin Impact UID',
      method: 'GET',
      path: '/v1/tools/stalk/genshin',
      output: 'json',
      tag: 'ENKA.NETWORK',
      desc: 'Inspect Adventure Rank, World Level, Achievement, dan Spiral Abyss dari UID Genshin.',
      params: [
        { name: 'uid', label: 'UID Genshin (9-10 digit)', type: 'text', required: true, loc: 'query', placeholder: '800000001', example: '800000001' }
      ]
    },
    {
      id: 'stalk-hsr',
      category: 'Stalker',
      title: 'Honkai: Star Rail UID',
      method: 'GET',
      path: '/v1/tools/stalk/hsr',
      output: 'json',
      tag: 'MIHOMO',
      desc: 'Cek Trailblaze Level, Equilibrium Level, achievement, dan avatar profil HSR.',
      params: [
        { name: 'uid', label: 'UID HSR (9-10 digit)', type: 'text', required: true, loc: 'query', placeholder: '800000001', example: '800000001' }
      ]
    },
    {
      id: 'stalk-mlbb',
      category: 'Stalker',
      title: 'Mobile Legends Check ID',
      method: 'GET',
      path: '/v1/tools/stalk/mlbb',
      output: 'json',
      tag: 'NICKNAME',
      desc: 'Verifikasi nickname akun Mobile Legends berdasarkan User ID dan Zone/Server ID.',
      params: [
        { name: 'id', label: 'User ID', type: 'text', required: true, loc: 'query', placeholder: '12345678', example: '12345678' },
        { name: 'zone', label: 'Zone / Server ID', type: 'text', required: true, loc: 'query', placeholder: '1234', example: '1234' }
      ]
    },
    {
      id: 'stalk-ff',
      category: 'Stalker',
      title: 'Free Fire Check UID',
      method: 'GET',
      path: '/v1/tools/stalk/ff',
      output: 'json',
      tag: 'NICKNAME',
      desc: 'Lookup nickname akun Free Fire resmi menggunakan Player UID.',
      params: [
        { name: 'id', label: 'Player UID Free Fire', type: 'text', required: true, loc: 'query', placeholder: '123456789', example: '123456789' }
      ]
    },
    {
      id: 'stalk-steam',
      category: 'Stalker',
      title: 'Steam Profile Stalker',
      method: 'GET',
      path: '/v1/tools/stalk/steam',
      output: 'json',
      tag: 'GAME',
      desc: 'Ambil status online, SteamID64, lokasi, dan avatar dari custom URL atau ID64 Steam.',
      params: [
        { name: 'q', label: 'Vanity ID atau SteamID64', type: 'text', required: true, loc: 'query', placeholder: 'gabelogannewell', example: 'gabelogannewell' }
      ]
    },
    {
      id: 'stalk-minecraft',
      category: 'Stalker',
      title: 'Minecraft Server Status',
      method: 'GET',
      path: '/v1/tools/stalk/minecraft',
      output: 'json',
      tag: 'SERVER',
      desc: 'Cek status online, versi, MOTD, dan jumlah pemain aktif pada server Minecraft.',
      params: [
        { name: 'host', label: 'Hostname / IP Server', type: 'text', required: true, loc: 'query', placeholder: 'mc.hypixel.net', example: 'mc.hypixel.net' }
      ]
    },
    {
      id: 'stalk-instagram',
      category: 'Stalker',
      title: 'Instagram Stalker',
      method: 'GET',
      path: '/v1/tools/stalk/instagram',
      output: 'json',
      tag: 'SOSMED',
      desc: 'Lookup bio, jumlah followers/following, postingan, dan status verified Instagram.',
      params: [
        { name: 'username', label: 'Username Instagram', type: 'text', required: true, loc: 'query', placeholder: 'instagram', example: 'instagram' }
      ]
    },
    {
      id: 'stalk-tiktok',
      category: 'Stalker',
      title: 'TikTok User Stalker',
      method: 'GET',
      path: '/v1/tools/stalk/tiktok',
      output: 'json',
      tag: 'SOSMED',
      desc: 'Ambil profil TikTok lengkap dengan total likes, video, followers, dan bio.',
      params: [
        { name: 'username', label: 'Username TikTok', type: 'text', required: true, loc: 'query', placeholder: 'tiktok', example: 'tiktok' }
      ]
    },
    {
      id: 'stalk-chess',
      category: 'Stalker',
      title: 'Chess.com Player Stalker',
      method: 'GET',
      path: '/v1/tools/stalk/chess',
      output: 'json',
      tag: 'CHESS.COM',
      desc: 'Ambil profil pemain Chess.com resmi beserta rating Rapid, Blitz, Bullet, dan Daily.',
      params: [
        { name: 'username', label: 'Username Chess.com', type: 'text', required: true, loc: 'query', placeholder: 'hikaru', example: 'hikaru' }
      ]
    },

    // 5. ANIME & MANGA
    {
      id: 'anime-search',
      category: 'Anime & Manga',
      title: 'AniList Anime Search',
      method: 'GET',
      path: '/v1/tools/anime/search',
      output: 'json',
      tag: 'ANILIST',
      desc: 'Cari detail anime termasuk skor, episode, genre, sinopsis, dan cover image.',
      params: [
        { name: 'q', label: 'Judul Anime', type: 'text', required: true, loc: 'query', placeholder: 'Blue Archive', example: 'Blue Archive' }
      ]
    },
    {
      id: 'anime-schedule',
      category: 'Anime & Manga',
      title: 'Jadwal Anime Harian (WIB)',
      method: 'GET',
      path: '/v1/tools/anime/schedule',
      output: 'json',
      tag: 'JADWAL WIB',
      desc: 'Daftar anime yang tayang hari ini atau berdasarkan hari (senin..minggu) dalam zona waktu WIB.',
      params: [
        { name: 'day', label: 'Hari', type: 'select', required: false, loc: 'query', options: ['', 'senin', 'selasa', 'rabu', 'kamis', 'jumat', 'sabtu', 'minggu'], example: 'senin' }
      ]
    },
    {
      id: 'anime-season',
      category: 'Anime & Manga',
      title: 'Anime Season Ini',
      method: 'GET',
      path: '/v1/tools/anime/season',
      output: 'json',
      tag: 'POPULAR',
      desc: 'Daftar anime paling populer pada musim tayang saat ini di AniList.',
      params: [
        { name: 'limit', label: 'Limit', type: 'text', required: false, loc: 'query', placeholder: '12', example: '12' }
      ]
    },
    {
      id: 'anime-top',
      category: 'Anime & Manga',
      title: 'Top Rated Anime',
      method: 'GET',
      path: '/v1/tools/anime/top',
      output: 'json',
      tag: 'RANKING',
      desc: 'Peringkat anime dengan rating skor tertinggi sepanjang masa.',
      params: [
        { name: 'limit', label: 'Limit', type: 'text', required: false, loc: 'query', placeholder: '12', example: '12' }
      ]
    },
    {
      id: 'anime-manga',
      category: 'Anime & Manga',
      title: 'MangaDex Search',
      method: 'GET',
      path: '/v1/tools/anime/manga',
      output: 'json',
      tag: 'MANGADEX',
      desc: 'Pencarian manga beserta status rilis, tahun, tag, dan link MangaDex.',
      params: [
        { name: 'q', label: 'Judul Manga', type: 'text', required: true, loc: 'query', placeholder: 'Sousou no Frieren', example: 'Frieren' },
        { name: 'limit', label: 'Limit', type: 'text', required: false, loc: 'query', placeholder: '8', example: '8' }
      ]
    },
    {
      id: 'anime-waifu',
      category: 'Anime & Manga',
      title: 'Random SFW Waifu (Pixiv)',
      method: 'GET',
      path: '/v1/tools/anime/waifu',
      output: 'json',
      tag: 'PIXIV SFW',
      desc: 'Ambil ilustrasi anime SFW acak dari Pixiv berdasarkan karakter/tag (shiroko, hoshino, frieren) atau kategori preset, format json atau image.',
      params: [
        { name: 'q', label: 'Karakter / Tag Pixiv (Opsional)', type: 'text', required: false, loc: 'query', placeholder: 'shiroko', example: 'shiroko' },
        { name: 'category', label: 'Kategori Preset', type: 'select', required: false, loc: 'query', options: ['waifu', 'neko', 'kitsune', 'megumin', 'shinobu', 'smile', 'pat', 'wink'], example: 'waifu' },
        { name: 'limit', label: 'Jumlah Hasil (1-10)', type: 'text', required: false, loc: 'query', placeholder: '1', example: '1' },
        { name: 'format', label: 'Format Output', type: 'select', required: false, loc: 'query', options: ['json', 'image'], example: 'json' }
      ]
    },
    {
      id: 'anime-trace',
      category: 'Anime & Manga',
      title: 'Trace.moe Scene Finder',
      method: 'POST',
      path: '/v1/tools/anime/trace',
      output: 'json',
      tag: 'REVERSE SEARCH',
      desc: 'Identifikasi judul anime, episode, dan detik tayang dari screenshot adegan anime.',
      params: [
        { name: 'image', label: 'Upload Screenshot Anime', type: 'file', required: false, loc: 'file' },
        { name: 'image_url', label: 'Atau Screenshot URL', type: 'text', required: false, loc: 'body', placeholder: 'https://...', example: '' }
      ]
    },
    {
      id: 'anime-bluearchive',
      category: 'Anime & Manga',
      title: 'Blue Archive Student DB',
      method: 'GET',
      path: '/v1/tools/anime/bluearchive',
      output: 'json',
      tag: 'BLUE ARCHIVE',
      desc: 'Cari data murid Blue Archive (sekolah, role, senjata, profil, dan potret resmi).',
      params: [
        { name: 'q', label: 'Nama Murid (Kosongkan untuk daftar)', type: 'text', required: false, loc: 'query', placeholder: 'shiroko', example: 'shiroko' },
        { name: 'limit', label: 'Limit Daftar', type: 'text', required: false, loc: 'query', placeholder: '20', example: '12' }
      ]
    },
    {
      id: 'anime-komiku',
      category: 'Anime & Manga',
      title: 'Komiku Manga Search',
      method: 'GET',
      path: '/v1/tools/anime/komiku',
      output: 'json',
      tag: 'MANGA ID',
      desc: 'Cari komik/manga bahasa Indonesia di Komiku atau ambil daftar chapter dari URL komik.',
      params: [
        { name: 'q', label: 'Judul Komik', type: 'text', required: false, loc: 'query', placeholder: 'frieren', example: 'frieren' },
        { name: 'url', label: 'Atau URL Komiku Detail', type: 'text', required: false, loc: 'query', placeholder: 'https://komiku.org/manga/...', example: '' },
        { name: 'limit', label: 'Limit', type: 'text', required: false, loc: 'query', placeholder: '12', example: '10' }
      ]
    },

    // 6. UTILITY & INFO
    {
      id: 'util-qr',
      category: 'Utility & Info',
      title: 'QR Code Generator',
      method: 'GET',
      path: '/v1/tools/qr',
      output: 'image',
      tag: 'PNG / JSON',
      desc: 'Ubah teks atau URL menjadi QR Code PNG langsung atau data URL JSON.',
      params: [
        { name: 'text', label: 'Teks / URL QR', type: 'text', required: true, loc: 'query', placeholder: 'https://shiroko.local', example: 'https://shiroko.local' },
        { name: 'format', label: 'Format Output', type: 'select', required: false, loc: 'query', options: ['png', 'json'], example: 'png' }
      ]
    },
    {
      id: 'util-qrscan',
      category: 'Utility & Info',
      title: 'QR Code Scanner',
      method: 'POST',
      path: '/v1/tools/qr/scan',
      output: 'json',
      tag: 'JSQR LOCAL',
      desc: 'Decode isi teks/URL dari gambar QR Code (upload file PNG/JPG/WebP atau URL).',
      params: [
        { name: 'image', label: 'Upload Gambar QR', type: 'file', required: false, loc: 'file' },
        { name: 'image_url', label: 'Atau URL Gambar QR', type: 'text', required: false, loc: 'body', placeholder: 'https://...', example: '' }
      ]
    },
    {
      id: 'util-math',
      category: 'Utility & Info',
      title: 'Safe Math Evaluator',
      method: 'GET',
      path: '/v1/tools/math',
      output: 'json',
      tag: 'LOCAL',
      desc: 'Kalkulator ekspresi matematika aman dengan dukungan trigonometri, logaritma, pangkat, dan konstanta.',
      params: [
        { name: 'expr', label: 'Ekspresi Matematika', type: 'text', required: true, loc: 'query', placeholder: '(12 + 8) * 3 + sqrt(16)', example: '(12 + 8) * 3 + sqrt(16)' }
      ]
    },
    {
      id: 'util-unit',
      category: 'Utility & Info',
      title: 'Unit Converter',
      method: 'GET',
      path: '/v1/tools/unit',
      output: 'json',
      tag: 'LOCAL',
      desc: 'Konversi panjang, massa, waktu, kapasitas data byte, dan suhu (C/F/K).',
      params: [
        { name: 'value', label: 'Nilai Angka', type: 'text', required: true, loc: 'query', placeholder: '100', example: '100' },
        { name: 'from', label: 'Dari Satuan', type: 'text', required: true, loc: 'query', placeholder: 'c / km / kg / gb', example: 'c' },
        { name: 'to', label: 'Ke Satuan', type: 'text', required: true, loc: 'query', placeholder: 'f / m / g / mb', example: 'f' }
      ]
    },
    {
      id: 'util-translate',
      category: 'Utility & Info',
      title: 'Multi-Language Translate',
      method: 'GET',
      path: '/v1/tools/translate',
      output: 'json',
      tag: 'FAILOVER',
      desc: 'Terjemahkan teks ke berbagai bahasa dengan deteksi bahasa otomatis dan cadangan.',
      params: [
        { name: 'text', label: 'Teks Sumber', type: 'textarea', required: true, loc: 'query', placeholder: 'Good morning, Sensei!', example: 'Good morning, Sensei!' },
        { name: 'to', label: 'Bahasa Tujuan', type: 'text', required: false, loc: 'query', placeholder: 'id', example: 'id' },
        { name: 'from', label: 'Bahasa Asal', type: 'text', required: false, loc: 'query', placeholder: 'auto', example: 'auto' }
      ]
    },
    {
      id: 'util-wiki',
      category: 'Utility & Info',
      title: 'Wikipedia Summary',
      method: 'GET',
      path: '/v1/tools/wiki',
      output: 'json',
      tag: 'INFO',
      desc: 'Cari ringkasan artikel Wikipedia Indonesia atau Inggris beserta URL referensi.',
      params: [
        { name: 'q', label: 'Topik Pencarian', type: 'text', required: true, loc: 'query', placeholder: 'Jakarta', example: 'Jakarta' },
        { name: 'lang', label: 'Bahasa Wiki', type: 'select', required: false, loc: 'query', options: ['id', 'en', 'ja'], example: 'id' }
      ]
    },
    {
      id: 'util-kbbi',
      category: 'Utility & Info',
      title: 'KBBI Dictionary',
      method: 'GET',
      path: '/v1/tools/kbbi',
      output: 'json',
      tag: 'ID',
      desc: 'Lookup definisi kata resmi Kamus Besar Bahasa Indonesia.',
      params: [
        { name: 'word', label: 'Kata KBBI', type: 'text', required: true, loc: 'query', placeholder: 'algoritma', example: 'algoritma' }
      ]
    },
    {
      id: 'util-weather',
      category: 'Utility & Info',
      title: 'Live Weather Forecast',
      method: 'GET',
      path: '/v1/tools/weather',
      output: 'json',
      tag: 'OPEN-METEO',
      desc: 'Cek suhu aktual, kelembapan, kecepatan angin, dan kondisi cuaca kota.',
      params: [
        { name: 'city', label: 'Nama Kota', type: 'text', required: true, loc: 'query', placeholder: 'Jakarta', example: 'Jakarta' }
      ]
    },
    {
      id: 'util-bmkg',
      category: 'Utility & Info',
      title: 'BMKG Gempa Terbaru',
      method: 'GET',
      path: '/v1/tools/bmkg',
      output: 'json',
      tag: 'LIVE BMKG',
      desc: 'Ambil laporan gempabumi terkini resmi dari BMKG beserta shakemap.',
      params: []
    },
    {
      id: 'util-sholat',
      category: 'Utility & Info',
      title: 'Jadwal Sholat Harian',
      method: 'GET',
      path: '/v1/tools/sholat',
      output: 'json',
      tag: 'WIB',
      desc: 'Jadwal waktu sholat Imsak hingga Isya per kota di Indonesia hari ini.',
      params: [
        { name: 'city', label: 'Nama Kota / Kabupaten', type: 'text', required: true, loc: 'query', placeholder: 'Jakarta', example: 'Jakarta' }
      ]
    },
    {
      id: 'util-currency',
      category: 'Utility & Info',
      title: 'Currency Converter',
      method: 'GET',
      path: '/v1/tools/currency',
      output: 'json',
      tag: 'FOREX',
      desc: 'Konversi nilai tukar mata uang global secara live (USD, IDR, JPY, EUR, SGD).',
      params: [
        { name: 'amount', label: 'Nominal', type: 'text', required: true, loc: 'query', placeholder: '10', example: '10' },
        { name: 'from', label: 'Dari Kurs', type: 'text', required: true, loc: 'query', placeholder: 'USD', example: 'USD' },
        { name: 'to', label: 'Ke Kurs', type: 'text', required: true, loc: 'query', placeholder: 'IDR', example: 'IDR' }
      ]
    },
    {
      id: 'util-crypto',
      category: 'Utility & Info',
      title: 'Crypto Price Tracker',
      method: 'GET',
      path: '/v1/tools/crypto',
      output: 'json',
      tag: 'MARKET',
      desc: 'Ambil harga real-time aset kripto dalam IDR dan USD beserta perubahan 24 jam.',
      params: [
        { name: 'coin', label: 'Nama / Simbol Koin', type: 'text', required: true, loc: 'query', placeholder: 'bitcoin / ethereum / solana', example: 'bitcoin' }
      ]
    },
    {
      id: 'util-lyrics',
      category: 'Utility & Info',
      title: 'Song Lyrics Search',
      method: 'GET',
      path: '/v1/tools/lyrics',
      output: 'json',
      tag: 'MUSIC',
      desc: 'Cari lirik lagu lengkap berdasarkan judul dan nama penyanyi.',
      params: [
        { name: 'q', label: 'Judul Lagu / Artis', type: 'text', required: true, loc: 'query', placeholder: 'Yoasobi Idol', example: 'Yoasobi Idol' }
      ]
    },
    {
      id: 'util-harilibur',
      category: 'Utility & Info',
      title: 'Hari Libur Nasional',
      method: 'GET',
      path: '/v1/tools/harilibur',
      output: 'json',
      tag: 'KALENDER ID',
      desc: 'Daftar hari libur nasional dan cuti bersama Indonesia per tahun.',
      params: [
        { name: 'year', label: 'Tahun (Opsional)', type: 'text', required: false, loc: 'query', placeholder: '2026', example: '2026' }
      ]
    },
    {
      id: 'util-shortlink',
      category: 'Utility & Info',
      title: 'Resilient URL Shortlink',
      method: 'POST',
      path: '/v1/tools/shortlink',
      output: 'json',
      tag: 'SHORTENER',
      desc: 'Perpendek URL panjang melalui provider cadangan otomatis.',
      params: [
        { name: 'url', label: 'Target URL', type: 'text', required: true, loc: 'body', placeholder: 'https://github.com', example: 'https://example.com/very/long/path' }
      ]
    },
    {
      id: 'util-bypass',
      category: 'Utility & Info',
      title: 'Shortlink / Skip Bypass',
      method: 'POST',
      path: '/v1/tools/bypass',
      output: 'json',
      tag: 'UNSHORTEN',
      desc: 'Telusuri URL tujuan akhir dari shortlink atau skip-link.',
      params: [
        { name: 'url', label: 'Shortlink URL', type: 'text', required: true, loc: 'body', placeholder: 'https://bit.ly/example', example: 'https://example.com' }
      ]
    },
    {
      id: 'util-phishing',
      category: 'Utility & Info',
      title: 'Phishing & Redirect Inspector',
      method: 'POST',
      path: '/v1/tools/phishing',
      output: 'json',
      tag: 'SECURITY',
      desc: 'Analisis risiko phishing URL, domain mencurigakan, dan rantai redirect dengan guard SSRF.',
      params: [
        { name: 'url', label: 'URL Diperiksa', type: 'text', required: true, loc: 'body', placeholder: 'https://example.com', example: 'https://example.com' }
      ]
    },
    {
      id: 'util-qris',
      category: 'Utility & Info',
      title: 'Dynamic QRIS Generator',
      method: 'POST',
      path: '/v1/tools/qris',
      output: 'json',
      tag: 'EMVCO LOCAL',
      desc: 'Ubah payload QRIS statis menjadi QRIS dinamis dengan nominal terkunci dan CRC16 valid.',
      params: [
        { name: 'qris', label: 'Payload QRIS Statis', type: 'text', required: true, loc: 'body', placeholder: '000201010211...', example: '' },
        { name: 'amount', label: 'Nominal IDR', type: 'text', required: true, loc: 'body', placeholder: '25000', example: '25000' },
        { name: 'format', label: 'Format Output', type: 'select', required: false, loc: 'body', options: ['json', 'png'], example: 'json' }
      ]
    },
    {
      id: 'util-cekplat',
      category: 'Utility & Info',
      title: 'Cek Plat Nomor Indonesia',
      method: 'GET',
      path: '/v1/tools/cekplat',
      output: 'json',
      tag: 'OFFLINE ID',
      desc: 'Identifikasi wilayah registrasi kendaraan dan kode seri plat nomor Korlantas Polri secara offline.',
      params: [
        { name: 'plate', label: 'Nomor Plat', type: 'text', required: true, loc: 'query', placeholder: 'BK 1234 ABC', example: 'B 1234 XYZ' }
      ]
    },
    {
      id: 'util-mlbbwr',
      category: 'Utility & Info',
      title: 'Kalkulator Winrate MLBB',
      method: 'GET',
      path: '/v1/tools/mlbb/wr',
      output: 'json',
      tag: 'LOCAL MATH',
      desc: 'Hitung jumlah kemenangan beruntun yang dibutuhkan untuk mencapai target winrate Mobile Legends.',
      params: [
        { name: 'matches', label: 'Total Match', type: 'text', required: true, loc: 'query', placeholder: '100', example: '100' },
        { name: 'winrate', label: 'Winrate Sekarang (%)', type: 'text', required: true, loc: 'query', placeholder: '50', example: '50' },
        { name: 'target', label: 'Target Winrate (%)', type: 'text', required: true, loc: 'query', placeholder: '60', example: '60' }
      ]
    },
    {
      id: 'util-news',
      category: 'Utility & Info',
      title: 'Berita Indonesia RSS',
      method: 'GET',
      path: '/v1/tools/news/cnn',
      output: 'json',
      tag: 'RSS LIVE',
      desc: 'Agregasi berita terkini dari portal resmi Indonesia (CNN, Antara, CNBC, Tempo, BBC, Republika, Sindonews).',
      params: [
        { name: 'q', label: 'Filter Kata Kunci (Opsional)', type: 'text', required: false, loc: 'query', placeholder: 'ekonomi', example: '' },
        { name: 'limit', label: 'Jumlah Berita', type: 'text', required: false, loc: 'query', placeholder: '10', example: '5' }
      ]
    },
    {
      id: 'util-myinstants',
      category: 'Utility & Info',
      title: 'MyInstants SFX Search',
      method: 'GET',
      path: '/v1/tools/search/myinstants',
      output: 'json',
      tag: 'AUDIO SFX',
      desc: 'Cari sound effect meme populer beserta tautan langsung MP3 dari MyInstants.',
      params: [
        { name: 'q', label: 'Kata Kunci SFX', type: 'text', required: true, loc: 'query', placeholder: 'bruh', example: 'bruh' },
        { name: 'limit', label: 'Limit', type: 'text', required: false, loc: 'query', placeholder: '10', example: '8' }
      ]
    },

    // 7. NETWORK & DEV
    {
      id: 'net-dns',
      category: 'Network & Dev',
      title: 'Cloudflare DNS Lookup',
      method: 'GET',
      path: '/v1/tools/net/dns',
      output: 'json',
      tag: 'DOH',
      desc: 'Query record DNS (A, AAAA, MX, TXT, CNAME, NS, SOA) domain lewat Cloudflare DoH.',
      params: [
        { name: 'domain', label: 'Nama Domain', type: 'text', required: true, loc: 'query', placeholder: 'google.com', example: 'google.com' },
        { name: 'type', label: 'Tipe Record', type: 'select', required: false, loc: 'query', options: ['A', 'AAAA', 'MX', 'TXT', 'CNAME', 'NS', 'SOA'], example: 'MX' }
      ]
    },
    {
      id: 'net-ip',
      category: 'Network & Dev',
      title: 'Public IP Geolocation',
      method: 'GET',
      path: '/v1/tools/net/ip',
      output: 'json',
      tag: 'IP / ASN',
      desc: 'Cek lokasi negara, kota, ISP, organisasi, dan ASN dari alamat IP publik.',
      params: [
        { name: 'ip', label: 'Alamat IP Publik', type: 'text', required: true, loc: 'query', placeholder: '8.8.8.8', example: '8.8.8.8' }
      ]
    },
    {
      id: 'net-http',
      category: 'Network & Dev',
      title: 'HTTP Header Inspector',
      method: 'GET',
      path: '/v1/tools/net/http',
      output: 'json',
      tag: 'LATENCY',
      desc: 'Inspeksi status HTTP, URL akhir, latensi respons (ms), dan header server.',
      params: [
        { name: 'url', label: 'URL Eksternal', type: 'text', required: true, loc: 'query', placeholder: 'https://example.com', example: 'https://example.com' }
      ]
    },
    {
      id: 'dev-encode',
      category: 'Network & Dev',
      title: 'Text Encoder / Decoder',
      method: 'POST',
      path: '/v1/tools/dev/encode',
      output: 'json',
      tag: 'LOCAL',
      desc: 'Encode atau decode teks secara lokal (Base64, Hex, Binary, Morse, URL, ROT13).',
      params: [
        { name: 'text', label: 'Teks Input', type: 'textarea', required: true, loc: 'body', placeholder: 'Shiroko Gateway', example: 'Shiroko Gateway' },
        { name: 'codec', label: 'Codec', type: 'select', required: true, loc: 'body', options: ['base64', 'hex', 'binary', 'morse', 'url', 'rot13'], example: 'base64' },
        { name: 'mode', label: 'Mode', type: 'select', required: true, loc: 'body', options: ['encode', 'decode'], example: 'encode' }
      ]
    },
    {
      id: 'dev-hash',
      category: 'Network & Dev',
      title: 'Crypto Hash Generator',
      method: 'GET',
      path: '/v1/tools/dev/hash',
      output: 'json',
      tag: 'LOCAL',
      desc: 'Hitung digest kriptografi MD5, SHA1, SHA256, atau SHA512 dalam format Hex & Base64.',
      params: [
        { name: 'text', label: 'Teks Input', type: 'text', required: true, loc: 'query', placeholder: 'abydos-secret', example: 'abydos' },
        { name: 'algo', label: 'Algoritma', type: 'select', required: false, loc: 'query', options: ['sha256', 'sha512', 'sha1', 'md5'], example: 'sha256' }
      ]
    },
    {
      id: 'dev-keygen',
      category: 'Network & Dev',
      title: 'Secret & Password Generator',
      method: 'GET',
      path: '/v1/tools/dev/keygen',
      output: 'json',
      tag: 'CSPRNG',
      desc: 'Generate password acak aman, UUID v4, hex token, atau base64url token.',
      params: [
        { name: 'type', label: 'Tipe', type: 'select', required: false, loc: 'query', options: ['password', 'uuid', 'hex', 'base64url'], example: 'password' },
        { name: 'length', label: 'Panjang', type: 'text', required: false, loc: 'query', placeholder: '20', example: '24' }
      ]
    },
    {
      id: 'net-email',
      category: 'Network & Dev',
      title: 'Email & MX Validator',
      method: 'GET',
      path: '/v1/tools/net/email',
      output: 'json',
      tag: 'MX + DISPOSABLE',
      desc: 'Validasi sintaks email, deteksi domain disposable temp-mail, dan cek DNS MX record.',
      params: [
        { name: 'email', label: 'Alamat Email', type: 'text', required: true, loc: 'query', placeholder: 'user@gmail.com', example: 'sensei@gmail.com' }
      ]
    },
    {
      id: 'net-security',
      category: 'Network & Dev',
      title: 'HTTP Security & TLS Audit',
      method: 'GET',
      path: '/v1/tools/net/security',
      output: 'json',
      tag: 'SECURITY SCAN',
      desc: 'Nilai skor header keamanan HTTP (HSTS, CSP, XFO, XCTO) dan sertifikat TLS website.',
      params: [
        { name: 'url', label: 'URL Target', type: 'text', required: true, loc: 'query', placeholder: 'https://example.com', example: 'https://example.com' }
      ]
    },
    {
      id: 'dev-format',
      category: 'Network & Dev',
      title: 'JSON & CJS/ESM Formatter',
      method: 'POST',
      path: '/v1/tools/dev/format',
      output: 'json',
      tag: 'LOCAL DEV',
      desc: 'Format/minify JSON atau konversi sintaks modul CommonJS ke ESM dan sebaliknya.',
      params: [
        { name: 'code', label: 'Potongan Kode / JSON', type: 'textarea', required: true, loc: 'body', placeholder: '{"hello":"shiroko"}', example: 'const fs = require("fs");\nmodule.exports = fs;' },
        { name: 'mode', label: 'Mode', type: 'select', required: true, loc: 'body', options: ['json_pretty', 'json_minify', 'cjs2esm', 'esm2cjs'], example: 'cjs2esm' }
      ]
    },

    // 8. AL-QURAN & AUDIO
    {
      id: 'quran-lookup',
      category: 'Al-Quran & Audio',
      title: 'Al-Quran Surah & Ayat',
      method: 'GET',
      path: '/v1/tools/quran',
      output: 'json',
      tag: 'EQURAN.ID',
      desc: 'Baca ayat Al-Quran lengkap teks Arab, latin, terjemahan Indonesia, dan tautan audio murottal.',
      params: [
        { name: 'surah', label: 'Surah / Surah:Ayat (Kosongkan untuk daftar surah)', type: 'text', required: false, loc: 'query', placeholder: '2:255 atau 1', example: '2:255' },
        { name: 'limit', label: 'Batas Ayat', type: 'text', required: false, loc: 'query', placeholder: '20', example: '20' }
      ]
    },
    {
      id: 'audio-tts',
      category: 'Al-Quran & Audio',
      title: 'Free Multi-Language TTS',
      method: 'GET',
      path: '/v1/tools/tts',
      output: 'audio',
      tag: 'MP3 AUDIO',
      desc: 'Ubah teks menjadi audio suara MP3 multi-bahasa secara gratis (id, en, ja, ar, ko).',
      params: [
        { name: 'text', label: 'Teks (Maks 200 karakter)', type: 'textarea', required: true, loc: 'query', placeholder: 'Halo Sensei, selamat datang di Shiroko Gateway.', example: 'Halo Sensei, selamat datang di Shiroko Gateway.' },
        { name: 'lang', label: 'Kode Bahasa', type: 'select', required: false, loc: 'query', options: ['id', 'en', 'ja', 'ar', 'ko'], example: 'id' },
        { name: 'slow', label: 'Mode Pelan', type: 'select', required: false, loc: 'query', options: ['false', 'true'], example: 'false' },
        { name: 'format', label: 'Format Output', type: 'select', required: false, loc: 'query', options: ['mp3', 'json'], example: 'mp3' }
      ]
    }
  ];

  function getToolById(toolId) {
    return TOOLS_CATALOG.find((t) => t.id === toolId) || TOOLS_CATALOG[0];
  }

  function resolveToolKeyFromPath(path) {
    const rel = String(path || '').replace(/^\/v1\/tools\//, '');
    return rel.replace(/\//g, '.');
  }

  function getToolCostIdr(tool) {
    const pricing = state.toolPricing || {};
    if (pricing.mode === 'flat' && pricing.flat_idr !== null && pricing.flat_idr !== undefined) {
      return Math.max(0, Number(pricing.flat_idr));
    }
    const key = tool?.toolKey || resolveToolKeyFromPath(tool?.path);
    const prices = pricing.prices || {};
    if (key in prices) return Number(prices[key]);
    const prefix = key.includes('.') ? `${key.split('.')[0]}.*` : '';
    if (prefix && prefix in prices) return Number(prices[prefix]);
    const mult = Number(pricing.multiplier ?? 1);
    if (['qr', 'qr.scan', 'math', 'unit', 'dev.encode', 'dev.hash', 'dev.keygen'].includes(key)) {
      return Math.round(0.5 * mult * 100) / 100;
    }
    if (key === 'removebg') return Math.round(3 * mult * 100) / 100;
    if (key === 'image.filter' || key === 'tts') return Math.round(2 * mult * 100) / 100;
    return Math.round(1 * mult * 100) / 100;
  }

  function getToolCostLabel(tool) {
    const cost = getToolCostIdr(tool);
    if (!Number.isFinite(cost) || cost <= 0) return 'Rp0 / GRATIS';
    return `${formatIdr(cost)} / req`;
  }

  function createSvgUseIcon(symbolId, size = 12) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'svg-icon');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', `#${symbolId}`);
    svg.appendChild(use);
    return svg;
  }

  function renderToolsCollection() {
    const root = $('tools-collection-root');
    const pillsRoot = $('tools-category-pills');
    const emptyState = $('tools-empty-state');
    const countLabel = $('tools-count-label');
    if (!root || !pillsRoot) return;

    // 1. Category filter pills
    clearNode(pillsRoot);
    const categories = ['all', ...TOOLS_CATEGORY_ORDER];
    categories.forEach((cat) => {
      const count = cat === 'all'
        ? TOOLS_CATALOG.length
        : TOOLS_CATALOG.filter((t) => t.category === cat).length;
      const btn = el(
        'button',
        `pill-btn${state.toolsCategoryFilter === cat ? ' is-active' : ''}`,
        cat === 'all' ? `Semua (${count})` : `${cat} (${count})`
      );
      btn.type = 'button';
      btn.addEventListener('click', () => {
        state.toolsCategoryFilter = cat;
        renderToolsCollection();
      });
      pillsRoot.appendChild(btn);
    });

    // 2. Filter items
    const q = String(state.toolsSearchQuery || '').trim().toLowerCase();
    const filtered = TOOLS_CATALOG.filter((tool) => {
      if (state.toolsCategoryFilter !== 'all' && tool.category !== state.toolsCategoryFilter) {
        return false;
      }
      if (!q) return true;
      return (
        tool.title.toLowerCase().includes(q) ||
        tool.desc.toLowerCase().includes(q) ||
        tool.path.toLowerCase().includes(q) ||
        tool.category.toLowerCase().includes(q) ||
        String(tool.tag || '').toLowerCase().includes(q)
      );
    });

    if (countLabel) {
      countLabel.textContent = `${filtered.length} FITUR`;
    }

    clearNode(root);
    if (!filtered.length) {
      if (emptyState) emptyState.hidden = false;
      return;
    }
    if (emptyState) emptyState.hidden = true;

    for (const cat of TOOLS_CATEGORY_ORDER) {
      const items = filtered.filter((t) => t.category === cat);
      if (!items.length) continue;

      const section = el('section', 'tools-category-section');
      const head = el('div', 'tools-category-head');
      head.appendChild(el('h2', 'tools-category-title', cat));
      head.appendChild(el('span', 'tools-category-count', `${items.length} ENDPOINT`));
      section.appendChild(head);

      const grid = el('div', 'tools-card-grid');
      for (const tool of items) {
        const card = el('article', 'tool-card');

        const body = el('div', 'tool-card-body');
        const top = el('div', 'tool-card-top');
        top.appendChild(el('h3', 'tool-card-title', tool.title));

        const badges = el('div', 'tool-card-badges');
        badges.appendChild(
          el('span', `tool-badge ${tool.method === 'POST' ? 'tool-badge-post' : 'tool-badge-get'}`, tool.method)
        );
        if (tool.tag) {
          badges.appendChild(
            el('span', `tool-badge ${tool.output === 'image' || tool.output === 'audio' ? 'tool-badge-media' : 'tool-badge-local'}`, tool.tag)
          );
        }
        top.appendChild(badges);
        body.appendChild(top);

        body.appendChild(el('p', 'tool-card-desc', tool.desc));
        body.appendChild(el('div', 'tool-card-path', tool.path));
        card.appendChild(body);

        const foot = el('div', 'tool-card-foot');
        const costStack = el('div', 'tool-cost-stack');
        costStack.appendChild(el('span', 'tool-cost-label', 'BIAYA'));
        costStack.appendChild(el('span', 'tool-cost-val', getToolCostLabel(tool)));
        foot.appendChild(costStack);

        const playBtn = el('button', 'btn btn-primary btn-sm tool-play-btn');
        playBtn.type = 'button';
        playBtn.appendChild(createSvgUseIcon('ico-play', 11));
        playBtn.appendChild(el('span', '', 'PLAYGROUND'));
        playBtn.addEventListener('click', () => openToolInPlayground(tool.id));
        foot.appendChild(playBtn);

        card.appendChild(foot);
        grid.appendChild(card);
      }

      section.appendChild(grid);
      root.appendChild(section);
    }
  }

  function updateSelectedToolMeta() {
    const tool = getToolById(state.activeToolId);
    if (!tool) return;
    if ($('pg-tool-endpoint-subtitle')) {
      $('pg-tool-endpoint-subtitle').textContent = `${tool.method} ${tool.path}`;
    }
    if ($('pg-tool-method-badge')) {
      const m = $('pg-tool-method-badge');
      m.textContent = tool.method;
      m.className = `tool-badge ${tool.method === 'POST' ? 'tool-badge-post' : 'tool-badge-get'}`;
    }
    if ($('pg-tool-output-badge')) {
      $('pg-tool-output-badge').textContent = tool.tag || tool.output.toUpperCase();
    }
    if ($('pg-tool-cost-badge')) {
      $('pg-tool-cost-badge').textContent = getToolCostLabel(tool);
    }
    if ($('pg-tool-desc-text')) {
      $('pg-tool-desc-text').textContent = tool.desc;
    }
  }

  function collectToolFormValues() {
    const tool = getToolById(state.activeToolId);
    const values = {};
    const files = {};
    const wrap = $('pg-tool-params-wrap');
    if (!tool || !wrap) return { tool, values, files };

    for (const p of tool.params || []) {
      const input = wrap.querySelector(`[data-param-name="${p.name}"]`);
      if (!input) continue;
      if (p.type === 'file') {
        if (input.files && input.files[0]) {
          files[p.name] = input.files[0];
        }
      } else {
        const val = String(input.value || '').trim();
        if (val !== '') values[p.name] = val;
      }
    }
    return { tool, values, files };
  }

  function buildToolRequestUrl(tool, values) {
    const origin = window.location.origin;
    const hasFiles = Object.keys(values.__files || {}).length > 0;
    if (tool.method === 'GET' && !hasFiles) {
      const qs = new URLSearchParams();
      Object.entries(values).forEach(([k, v]) => {
        if (k !== '__files' && v !== '') qs.set(k, v);
      });
      const query = qs.toString();
      return `${origin}${tool.path}${query ? `?${query}` : ''}`;
    }
    return `${origin}${tool.path}`;
  }

  function updateToolCodeSnippets() {
    const { tool, values, files } = collectToolFormValues();
    if (!tool) return;

    const customKey = ($('pg-tool-apikey')?.value || '').trim();
    const apiKey = customKey || state.apiKey || '<YOUR_SHIROKO_API_KEY>';
    const maskedOrKey = customKey ? '<CUSTOM_API_KEY>' : (state.apiKey ? '<YOUR_SHIROKO_API_KEY>' : 'sk-shiroko-...');
    const hasFileSelected = Object.keys(files).length > 0;
    const expectsFile = (tool.params || []).some((p) => p.type === 'file');

    const fullUrl = buildToolRequestUrl(tool, { ...values, __files: files });
    const outFile = tool.output === 'audio' ? 'output.mp3' : 'output.png';

    let curlText = '';
    let nodeText = '';
    let pythonText = '';

    if (tool.method === 'GET' && !hasFileSelected) {
      curlText =
        `curl "${fullUrl}" \\\n` +
        `  -H "Authorization: Bearer ${maskedOrKey}"` +
        (tool.output !== 'json' && (values.format || 'png') !== 'json' ? ` \\\n  --output ${outFile}` : '');

      nodeText =
        `const res = await fetch(${JSON.stringify(fullUrl)}, {\n` +
        `  headers: { Authorization: "Bearer ${maskedOrKey}" }\n` +
        `});\n` +
        (tool.output === 'json'
          ? `const data = await res.json();\nconsole.log(data);`
          : `const buf = Buffer.from(await res.arrayBuffer());\nconsole.log("Bytes:", buf.length);`);

      pythonText =
        `import requests\n\n` +
        `res = requests.get(\n` +
        `    ${JSON.stringify(fullUrl)},\n` +
        `    headers={"Authorization": "Bearer ${maskedOrKey}"}\n` +
        `)\n` +
        (tool.output === 'json'
          ? `print(res.json())`
          : `open(${JSON.stringify(outFile)}, "wb").write(res.content)`);
    } else if (hasFileSelected || (expectsFile && !values.image_url && !values.avatar_url && !values.cover_url)) {
      const formLinesCurl = Object.entries(values)
        .map(([k, v]) => `  -F "${k}=${String(v).replace(/"/g, '\\"')}"`)
        .concat(
          (tool.params || [])
            .filter((p) => p.type === 'file')
            .map((p) => `  -F "${p.name}=@${files[p.name]?.name || 'sample.png'}"`)
        )
        .join(' \\\n');

      curlText =
        `curl -X POST "${window.location.origin}${tool.path}" \\\n` +
        `  -H "Authorization: Bearer ${maskedOrKey}"` +
        (formLinesCurl ? ` \\\n${formLinesCurl}` : '') +
        (tool.output !== 'json' && (values.format || 'png') !== 'json' ? ` \\\n  --output ${outFile}` : '');

      nodeText =
        `const form = new FormData();\n` +
        Object.entries(values).map(([k, v]) => `form.append(${JSON.stringify(k)}, ${JSON.stringify(v)});\n`).join('') +
        `// form.append("image", fileBlob, "sample.png");\n` +
        `const res = await fetch(${JSON.stringify(`${window.location.origin}${tool.path}`)}, {\n` +
        `  method: "POST",\n` +
        `  headers: { Authorization: "Bearer ${maskedOrKey}" },\n` +
        `  body: form\n` +
        `});`;

      pythonText =
        `import requests\n\n` +
        `res = requests.post(\n` +
        `    ${JSON.stringify(`${window.location.origin}${tool.path}`)},\n` +
        `    headers={"Authorization": "Bearer ${maskedOrKey}"},\n` +
        `    data=${JSON.stringify(values)},\n` +
        `    files={"image": open("sample.png", "rb")}\n` +
        `)`;
    } else {
      const jsonPayload = JSON.stringify(values, null, 2);
      curlText =
        `curl -X POST "${window.location.origin}${tool.path}" \\\n` +
        `  -H "Authorization: Bearer ${maskedOrKey}" \\\n` +
        `  -H "Content-Type: application/json" \\\n` +
        `  -d '${JSON.stringify(values)}'` +
        (tool.output !== 'json' && (values.format || 'png') !== 'json' ? ` \\\n  --output ${outFile}` : '');

      nodeText =
        `const res = await fetch(${JSON.stringify(`${window.location.origin}${tool.path}`)}, {\n` +
        `  method: "POST",\n` +
        `  headers: {\n` +
        `    Authorization: "Bearer ${maskedOrKey}",\n` +
        `    "Content-Type": "application/json"\n` +
        `  },\n` +
        `  body: JSON.stringify(${jsonPayload})\n` +
        `});`;

      pythonText =
        `import requests\n\n` +
        `res = requests.post(\n` +
        `    ${JSON.stringify(`${window.location.origin}${tool.path}`)},\n` +
        `    headers={"Authorization": "Bearer ${maskedOrKey}"},\n` +
        `    json=${jsonPayload}\n` +
        `)`;
    }

    if ($('pg-tool-code-curl')) $('pg-tool-code-curl').textContent = curlText;
    if ($('pg-tool-code-node')) $('pg-tool-code-node').textContent = nodeText;
    if ($('pg-tool-code-python')) $('pg-tool-code-python').textContent = pythonText;
    void apiKey;
  }

  function resetToolMediaPreview() {
    if (state.activeToolObjectUrl) {
      URL.revokeObjectURL(state.activeToolObjectUrl);
      state.activeToolObjectUrl = null;
    }
    if ($('pg-tool-media-wrap')) $('pg-tool-media-wrap').hidden = true;
    if ($('pg-tool-media-img')) {
      $('pg-tool-media-img').hidden = true;
      $('pg-tool-media-img').removeAttribute('src');
    }
    if ($('pg-tool-media-audio')) {
      $('pg-tool-media-audio').hidden = true;
      $('pg-tool-media-audio').removeAttribute('src');
    }
    if ($('pg-tool-media-meta')) $('pg-tool-media-meta').textContent = '';
    if ($('btn-pg-tool-download')) $('btn-pg-tool-download').hidden = true;
  }

  function syncToolParamAria(elInput, announce = false) {
    if (!elInput || !elInput.matches?.('input, select, textarea')) return;
    const isInvalid = !elInput.checkValidity();
    elInput.setAttribute('aria-invalid', isInvalid && elInput.dataset.touched === 'true' ? 'true' : 'false');
    if (elInput.dataset.touched === 'true') {
      elInput.classList.toggle('user-invalid-fallback', isInvalid);
    } else if (announce) {
      elInput.dataset.touched = 'true';
      elInput.classList.toggle('user-invalid-fallback', isInvalid);
      elInput.setAttribute('aria-invalid', isInvalid ? 'true' : 'false');
    }
    const errId = elInput.dataset.error;
    if (errId) {
      const described = isInvalid && elInput.dataset.touched === 'true';
      if (described) elInput.setAttribute('aria-describedby', errId);
      else elInput.removeAttribute('aria-describedby');
    }
  }

  function renderToolBuilder(toolId, { fillDefaults = true } = {}) {
    const tool = getToolById(toolId);
    state.activeToolId = tool.id;
    if ($('pg-tool-select')) $('pg-tool-select').value = tool.id;

    updateSelectedToolMeta();
    resetToolMediaPreview();

    const paramsWrap = $('pg-tool-params-wrap');
    clearNode(paramsWrap);

    if (!tool.params || !tool.params.length) {
      paramsWrap.appendChild(
        el('p', 'muted small', 'Fitur ini tidak membutuhkan parameter tambahan. Langsung klik EXECUTE REQUEST.')
      );
    } else {
      tool.params.forEach((p, idx) => {
        const field = el('div', 'field');
        const head = el('div', 'pg-param-head');
        const label = document.createElement('label');
        const inputId = `pg-param-${tool.id}-${p.name}-${idx}`;
        const errId = `${inputId}-err`;
        label.className = 'field-label';
        label.setAttribute('for', inputId);
        label.appendChild(document.createTextNode(p.label || p.name));
        if (p.required) {
          label.appendChild(el('span', 'pg-param-req', '*'));
        }
        head.appendChild(label);
        head.appendChild(el('span', 'pg-param-loc', String(p.loc || 'query').toUpperCase()));
        field.appendChild(head);

        let control;
        if (p.type === 'select') {
          control = document.createElement('select');
          (p.options || []).forEach((optVal) => {
            const opt = document.createElement('option');
            opt.value = optVal;
            opt.textContent = optVal === '' ? '(Opsional / Default)' : optVal;
            control.appendChild(opt);
          });
          if (fillDefaults && p.example !== undefined) {
            control.value = p.example;
          }
        } else if (p.type === 'textarea') {
          control = document.createElement('textarea');
          control.rows = 3;
          control.placeholder = p.placeholder || '';
          if (fillDefaults && p.example) control.value = p.example;
        } else if (p.type === 'file') {
          control = document.createElement('input');
          control.type = 'file';
          control.accept = 'image/png,image/jpeg,image/webp';
        } else {
          control = document.createElement('input');
          control.type = 'text';
          control.placeholder = p.placeholder || '';
          if (fillDefaults && p.example) control.value = p.example;
        }

        control.id = inputId;
        control.name = p.name;
        control.dataset.paramName = p.name;
        control.dataset.error = errId;
        control.setAttribute('aria-invalid', 'false');
        if (p.required) control.required = true;

        control.addEventListener('blur', () => syncToolParamAria(control, true));
        control.addEventListener('invalid', () => syncToolParamAria(control, true));
        control.addEventListener('input', () => {
          syncToolParamAria(control, false);
          updateToolCodeSnippets();
        });
        control.addEventListener('change', () => {
          syncToolParamAria(control, false);
          updateToolCodeSnippets();
        });

        field.appendChild(control);
        field.appendChild(
          el('span', 'pg-field-error', `Field ${p.label || p.name} wajib diisi sebelum menjalankan request.`)
        );
        paramsWrap.appendChild(field);
      });
    }

    if ($('pg-tool-status')) {
      $('pg-tool-status').textContent = 'READY';
      $('pg-tool-status').className = 'tool-badge tool-badge-local';
    }
    if ($('pg-tool-latency')) $('pg-tool-latency').textContent = '0ms';
    if ($('pg-tool-cost')) $('pg-tool-cost').textContent = getToolCostLabel(tool);
    if ($('pg-tool-response-pre')) {
      const sampleText = tool.samplePreview
        ? `Contoh struktur output:\n${JSON.stringify(tool.samplePreview, null, 2)}`
        : `Siap menjalankan ${tool.method} ${tool.path}. Klik EXECUTE REQUEST untuk mencoba secara live.`;
      $('pg-tool-response-pre').textContent = sampleText;
      state.activeToolLastResponseText = sampleText;
    }

    updateToolCodeSnippets();
  }

  function openToolInPlayground(toolId) {
    switchView('playground');
    setPlaygroundMode('tools');
    renderToolBuilder(toolId, { fillDefaults: true });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function setupToolsPlayground() {
    const select = $('pg-tool-select');
    const form = $('pg-tool-form');
    if (!select || !form) return;

    clearNode(select);
    for (const cat of TOOLS_CATEGORY_ORDER) {
      const items = TOOLS_CATALOG.filter((t) => t.category === cat);
      if (!items.length) continue;
      const group = document.createElement('optgroup');
      group.label = cat;
      for (const item of items) {
        const opt = document.createElement('option');
        opt.value = item.id;
        opt.textContent = `${item.title} (${item.method} ${item.path})`;
        group.appendChild(opt);
      }
      select.appendChild(group);
    }

    select.addEventListener('change', () => {
      renderToolBuilder(select.value, { fillDefaults: true });
    });

    $('btn-back-to-tools')?.addEventListener('click', () => {
      switchView('tools');
    });

    $('btn-pg-tool-connect')?.addEventListener('click', () => {
      if (state.currentUser) switchView('keys');
      else openLoginDialog('keys');
    });

    $('pg-tool-apikey')?.addEventListener('input', updateToolCodeSnippets);

    $('btn-pg-tool-fill')?.addEventListener('click', () => {
      renderToolBuilder(state.activeToolId, { fillDefaults: true });
      showToast('Contoh parameter telah diisi.');
    });

    $('btn-pg-tool-copy-url')?.addEventListener('click', () => {
      const { tool, values, files } = collectToolFormValues();
      const url = buildToolRequestUrl(tool, { ...values, __files: files });
      copyText(url, 'URL endpoint disalin ke clipboard.');
    });

    $('btn-pg-tool-copy-code')?.addEventListener('click', () => {
      const activeTab = document.querySelector('.pg-code-tablist [aria-selected="true"]')?.id;
      const preId =
        activeTab === 'pg-tab-node'
          ? 'pg-tool-code-node'
          : activeTab === 'pg-tab-python'
            ? 'pg-tool-code-python'
            : 'pg-tool-code-curl';
      copyText($(preId)?.textContent || '', 'Snippet kode disalin ke clipboard.');
    });

    $('btn-pg-tool-copy-resp')?.addEventListener('click', () => {
      copyText(state.activeToolLastResponseText || $('pg-tool-response-pre')?.textContent || '', 'Respons disalin ke clipboard.');
    });

    $('tools-search-input')?.addEventListener('input', (e) => {
      state.toolsSearchQuery = e.target.value || '';
      renderToolsCollection();
    });

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!form.reportValidity()) return;

      const customKey = ($('pg-tool-apikey')?.value || '').trim();
      const bearerKey = customKey || state.apiKey;
      if (!bearerKey) {
        showToast('Tempel API Key atau buat API Key di menu API Keys terlebih dahulu.');
        if (state.currentUser) switchView('keys');
        else openLoginDialog('keys');
        return;
      }

      const { tool, values, files } = collectToolFormValues();
      const execBtn = $('pg-tool-exec');
      const statusBadge = $('pg-tool-status');
      const latencyBadge = $('pg-tool-latency');
      const costBadge = $('pg-tool-cost');
      const respPre = $('pg-tool-response-pre');

      resetToolMediaPreview();
      execBtn.disabled = true;
      statusBadge.textContent = 'RUNNING';
      statusBadge.className = 'tool-badge tool-badge-get';
      respPre.textContent = 'Menjalankan request ke gateway...';

      const started = performance.now();
      try {
        const hasFiles = Object.keys(files).length > 0;
        let targetUrl = `${window.location.origin}${tool.path}`;
        const fetchOpts = {
          method: hasFiles ? 'POST' : tool.method,
          headers: { Authorization: `Bearer ${bearerKey}` }
        };

        if (hasFiles) {
          const fd = new FormData();
          Object.entries(values).forEach(([k, v]) => fd.append(k, v));
          Object.entries(files).forEach(([k, file]) => fd.append(k, file));
          fetchOpts.method = 'POST';
          fetchOpts.body = fd;
        } else if (tool.method === 'GET') {
          targetUrl = buildToolRequestUrl(tool, values);
        } else {
          fetchOpts.headers['Content-Type'] = 'application/json';
          fetchOpts.body = JSON.stringify(values);
        }

        const res = await fetch(targetUrl, fetchOpts);
        const latencyMs = Math.round(performance.now() - started);
        const contentType = String(res.headers.get('content-type') || '').toLowerCase();
        const gwCost = res.headers.get('x-shiroko-cost-idr');
        const gwBillingMode = res.headers.get('x-shiroko-billing-mode');
        const gwFreeRem = res.headers.get('x-freetools-requests-remaining');
        const gwFreeLim = res.headers.get('x-freetools-requests-limit');
        const gwGenId = res.headers.get('x-shiroko-generation-id') || '-';

        latencyBadge.textContent = `${latencyMs}ms`;
        if (gwBillingMode === 'free_tools_quota') {
          costBadge.textContent = gwFreeRem !== null && gwFreeLim !== null
            ? `Rp0 (Gratis ${gwFreeRem}/${gwFreeLim})`
            : 'Rp0 (Kuota Gratis)';
        } else {
          costBadge.textContent = gwCost !== null ? formatIdr(Number(gwCost)) : getToolCostLabel(tool);
        }
        statusBadge.textContent = String(res.status);
        statusBadge.className = `tool-badge ${res.ok ? 'tool-badge-post' : 'tool-badge-danger'}`;

        if (contentType.startsWith('image/')) {
          const blob = await res.blob();
          const objUrl = URL.createObjectURL(blob);
          state.activeToolObjectUrl = objUrl;

          $('pg-tool-media-wrap').hidden = false;
          $('pg-tool-media-img').src = objUrl;
          $('pg-tool-media-img').hidden = false;
          const imgW = res.headers.get('x-image-width');
          const imgH = res.headers.get('x-image-height');
          const ext = contentType.includes('webp') ? 'webp' : 'png';
          $('pg-tool-media-meta').textContent = `${contentType}${imgW && imgH ? ` | ${imgW}x${imgH}` : ''} | ${(blob.size / 1024).toFixed(1)} KB`;

          const dlBtn = $('btn-pg-tool-download');
          dlBtn.href = objUrl;
          dlBtn.download = `${tool.id}.${ext}`;
          dlBtn.hidden = false;

          const metaSummary = JSON.stringify({
            ok: res.ok,
            status: res.status,
            generation_id: gwGenId,
            content_type: contentType,
            bytes: blob.size,
            dimensions: imgW && imgH ? `${imgW}x${imgH}` : null
          }, null, 2);
          respPre.textContent = metaSummary;
          state.activeToolLastResponseText = metaSummary;
        } else if (contentType.startsWith('audio/')) {
          const blob = await res.blob();
          const objUrl = URL.createObjectURL(blob);
          state.activeToolObjectUrl = objUrl;

          $('pg-tool-media-wrap').hidden = false;
          $('pg-tool-media-audio').src = objUrl;
          $('pg-tool-media-audio').hidden = false;
          $('pg-tool-media-meta').textContent = `${contentType} | ${(blob.size / 1024).toFixed(1)} KB`;

          const dlBtn = $('btn-pg-tool-download');
          dlBtn.href = objUrl;
          dlBtn.download = `${tool.id}.mp3`;
          dlBtn.hidden = false;

          const metaSummary = JSON.stringify({
            ok: res.ok,
            status: res.status,
            generation_id: gwGenId,
            content_type: contentType,
            bytes: blob.size
          }, null, 2);
          respPre.textContent = metaSummary;
          state.activeToolLastResponseText = metaSummary;
        } else {
          const text = await res.text();
          let parsed = null;
          try { parsed = JSON.parse(text); } catch {}
          const formatted = parsed ? JSON.stringify(parsed, null, 2) : text;
          respPre.textContent = formatted;
          state.activeToolLastResponseText = formatted;

          const previewDataUrl = parsed?.data?.data_url || parsed?.data?.shakemap_url || (tool.id === 'anime-waifu' ? parsed?.data?.url : null);
          if (typeof previewDataUrl === 'string' && /^data:image\/|^https:\/\//i.test(previewDataUrl)) {
            $('pg-tool-media-wrap').hidden = false;
            $('pg-tool-media-img').src = previewDataUrl;
            $('pg-tool-media-img').hidden = false;
            $('pg-tool-media-meta').textContent = 'Inline visual preview';
          } else if (typeof parsed?.data?.data_url === 'string' && /^data:audio\//i.test(parsed.data.data_url)) {
            $('pg-tool-media-wrap').hidden = false;
            $('pg-tool-media-audio').src = parsed.data.data_url;
            $('pg-tool-media-audio').hidden = false;
            $('pg-tool-media-meta').textContent = 'Inline audio preview';
          }
        }

        if (res.ok) {
          loadUserUsage();
        }
      } catch (err) {
        statusBadge.textContent = 'ERROR';
        statusBadge.className = 'tool-badge tool-badge-danger';
        respPre.textContent = `Request failed: ${err.message}`;
        state.activeToolLastResponseText = respPre.textContent;
      } finally {
        execBtn.disabled = false;
      }
    });

    renderToolsCollection();
    renderToolBuilder(state.activeToolId, { fillDefaults: true });
  }

  function populateDynamicSnippets() {
    const origin = window.location.origin;
    const baseUrl = `${origin}/v1`;
    const keyHint = state.apiKey ? '<YOUR_SHIROKO_API_KEY>' : 'sk-shiroko-...';

    const termCmd = $('hero-terminal-cmd');
    if (termCmd) {
      termCmd.textContent =
        `$ curl -X POST "${baseUrl}/chat/completions" \\\n` +
        `  -H "Authorization: Bearer ${keyHint}" \\\n` +
        `  -H "Content-Type: application/json" \\\n` +
        `  -d '{"model":"gpt-6-luna","messages":[{"role":"user","content":"Halo!"}]}'`;
    }

    if ($('ov-quickstart-code')) {
      const ovSnippet =
        `curl ${baseUrl}/chat/completions \\\n` +
        `  -H "Authorization: Bearer $SHIROKO_API_KEY" \\\n` +
        `  -H "Content-Type: application/json" \\\n` +
        `  -d '{"model":"qwen/qwen3.8-omni-flash:free",\n` +
        `       "messages":[{"role":"user",\n` +
        `       "content":"Halo!"}]}'`;
      $('ov-quickstart-code').textContent = ovSnippet;
    }

    // Console ApiInfoPanel endpoints (optional legacy container)
    const epList = $('console-endpoints-list');
    if (epList) {
      clearNode(epList);
      const endpoints = [
        ['CHAT COMPLETIONS', `${baseUrl}/chat/completions`],
        ['TEXT COMPLETIONS', `${baseUrl}/completions`],
        ['RESPONSES API', `${baseUrl}/responses`],
        ['ANTHROPIC MESSAGES', `${baseUrl}/messages`],
        ['IMAGE GENERATIONS', `${baseUrl}/images/generations`],
        ['IMAGE EDITS', `${baseUrl}/images/edits`],
        ['AUDIO SPEECH', `${baseUrl}/audio/speech`],
        ['MODELS CATALOG', `${baseUrl}/models`],
        ['TOOLS CATALOG', `${baseUrl}/tools`],
        ['AUTO DOWNLOADER', `${baseUrl}/tools/dl?url=...`],
        ['MAKER BRAT', `${baseUrl}/tools/maker/brat?text=...`],
        ['REMOVEBG', `${baseUrl}/tools/removebg`],
        ['STALKER API', `${baseUrl}/tools/stalk/github?username=...`],
        ['ANIME API', `${baseUrl}/tools/anime/search?q=...`],
        ['QURAN & TTS', `${baseUrl}/tools/quran?surah=2:255`],
        ['NET & DEV TOOLS', `${baseUrl}/tools/net/dns?domain=...`],
        ['OPENROUTER KEY', `${baseUrl}/auth/key`],
        ['OPENROUTER CREDITS', `${baseUrl}/credits`],
        ['GENERATION LOOKUP', `${baseUrl}/generation?id=gen_...`],
        ['OPENAPI SPEC', `${origin}/openapi.json`]
      ];
      for (const [label, url] of endpoints) {
        const row = el('div', 'copy-row');
        const left = el('div', 'copy-row-meta');
        left.appendChild(el('span', 'badge badge-accent', label));
        left.appendChild(el('code', '', url));
        const cbtn = el('button', 'btn btn-sm', 'COPY');
        cbtn.type = 'button';
        cbtn.addEventListener('click', () => copyText(url, `${label} URL disalin.`));
        row.appendChild(left);
        row.appendChild(cbtn);
        epList.appendChild(row);
      }
    }

    if ($('doc-base-v1')) $('doc-base-v1').textContent = baseUrl;
    if ($('doc-openapi-url')) $('doc-openapi-url').textContent = `${origin}/openapi.json`;

    if ($('doc-curl-pre')) {
      $('doc-curl-pre').textContent =
        `curl -X POST "${baseUrl}/chat/completions" \\\n` +
        `  -H "Authorization: Bearer ${keyHint}" \\\n` +
        `  -H "Content-Type: application/json" \\\n` +
        `  -d '{\n` +
        `    "model": "gpt-6-luna",\n` +
        `    "messages": [\n` +
        `      { "role": "system", "content": "Kamu adalah asisten AI." },\n` +
        `      { "role": "user", "content": "Jelaskan cara kerja async/await di JS." }\n` +
        `    ]\n` +
        `  }'`;
    }

    if ($('doc-node-pre')) {
      $('doc-node-pre').textContent =
        `import OpenAI from "openai";\n\n` +
        `const client = new OpenAI({\n` +
        `  baseURL: "${baseUrl}",\n` +
        `  apiKey: process.env.SHIROKO_API_KEY\n` +
        `});\n\n` +
        `const completion = await client.chat.completions.create({\n` +
        `  model: "gpt 6 luna", // alias otomatis ke gpt-6-luna\n` +
        `  messages: [{ role: "user", content: "Halo!" }]\n` +
        `});\n` +
        `console.log(completion.choices[0].message.content);`;
    }

    if ($('doc-python-pre')) {
      $('doc-python-pre').textContent =
        `from openai import OpenAI\nimport os\n\n` +
        `client = OpenAI(\n` +
        `    base_url="${baseUrl}",\n` +
        `    api_key=os.environ["SHIROKO_API_KEY"]\n` +
        `)\n\n` +
        `resp = client.chat.completions.create(\n` +
        `    model="claude-sonnet-4.6",\n` +
        `    messages=[{"role": "user", "content": "Halo dari Python!"}]\n` +
        `)\nprint(resp.choices[0].message.content)`;
    }

    if ($('doc-endpoints-pre')) {
      $('doc-endpoints-pre').textContent =
        `# 1. Streaming SSE + Tool Calling\n` +
        `curl -N -X POST "${baseUrl}/chat/completions" \\\n` +
        `  -H "Authorization: Bearer ${keyHint}" \\\n` +
        `  -H "Content-Type: application/json" \\\n` +
        `  -d '{"model":"deepseek-v4.1-flash-1017","stream":true,"messages":[{"role":"user","content":"Ringkas fitur gateway"}]}'\n\n` +
        `# 2. Anthropic Messages API (/v1/messages)\n` +
        `curl -X POST "${baseUrl}/messages" \\\n` +
        `  -H "x-api-key: ${keyHint}" \\\n` +
        `  -H "Content-Type: application/json" \\\n` +
        `  -d '{"model":"anthropic/claude-sonnet-4.5","max_tokens":1024,"messages":[{"role":"user","content":"Hello Claude"}]}'\n\n` +
        `# 3. Image Generation (n=1..4)\n` +
        `curl -X POST "${baseUrl}/images/generations" \\\n` +
        `  -H "Authorization: Bearer ${keyHint}" \\\n` +
        `  -H "Content-Type: application/json" \\\n` +
        `  -d '{"model":"gemini-3.1-flash-image","prompt":"minimalist anime library sunset","size":"1024x1024"}'\n\n` +
        `# 4. Audio Text-to-Speech (TTS)\n` +
        `curl -X POST "${baseUrl}/audio/speech" \\\n` +
        `  -H "Authorization: Bearer ${keyHint}" \\\n` +
        `  -H "Content-Type: application/json" \\\n` +
        `  -d '{"model":"tts-1","input":"Halo dari Shiroko AI Gateway","voice":"alloy"}' --output speech.mp3\n\n` +
        `# 5. Audit Biaya & Token per Generation ID\n` +
        `curl "${baseUrl}/generation?id=gen_abc123" \\\n` +
        `  -H "Authorization: Bearer ${keyHint}"`;
    }

    if ($('cursor-snippet-pre')) {
      $('cursor-snippet-pre').textContent = JSON.stringify(
        {
          provider: 'OpenAI Compatible',
          baseURL: baseUrl,
          apiKey: keyHint,
          recommendedModels: ['gpt-6-luna', 'claude-sonnet-4.6', 'gemini-3.5-flash', 'deepseek-v4.1-flash-1017']
        },
        null,
        2
      );
    }

    if ($('claude-snippet-pre')) {
      $('claude-snippet-pre').textContent =
        `# PowerShell (Claude Code)\n` +
        `$env:ANTHROPIC_BASE_URL="${origin}"\n` +
        `$env:ANTHROPIC_AUTH_TOKEN="${keyHint}"\n` +
        `claude\n\n` +
        `# Bash / macOS / Linux\n` +
        `export ANTHROPIC_BASE_URL="${origin}"\n` +
        `export ANTHROPIC_AUTH_TOKEN="${keyHint}"\n` +
        `claude`;
    }

    if ($('sdk-snippet-pre')) {
      $('sdk-snippet-pre').textContent =
        `// Node.js (OpenAI SDK)\n` +
        `import OpenAI from "openai";\n` +
        `const client = new OpenAI({ baseURL: "${baseUrl}", apiKey: process.env.SHIROKO_API_KEY });\n` +
        `const res = await client.chat.completions.create({\n` +
        `  model: "gpt 6 luna",\n` +
        `  messages: [{ role: "user", content: "Halo!" }]\n` +
        `});`;
    }

    if ($('doc-tools-pre')) {
      $('doc-tools-pre').textContent =
        `# 1. Generate Anime HD (Civitai Rp83-Rp104/img -> Auto-Failover Community Free Rp0, atau pakai anima-turbo:free)\n` +
        `curl -X POST "${baseUrl}/images/generations" \\\n` +
        `  -H "Authorization: Bearer ${keyHint}" \\\n` +
        `  -H "Content-Type: application/json" \\\n` +
        `  -d '{"model":"animagine-xl-4","prompt":"shiroko blue archive sitting in sunlit library","size":"832x1216"}'\n\n` +
        `# 2. Auto Downloader (TikTok / IG / YT / X / FB / Pinterest / Spotify / MediaFire)\n` +
        `curl "${baseUrl}/tools/dl?url=https://www.tiktok.com/@user/video/123456" \\\n` +
        `  -H "Authorization: Bearer ${keyHint}"\n\n` +
        `# 3. Info Cuaca, Gempa BMKG & Jadwal Sholat\n` +
        `curl "${baseUrl}/tools/bmkg" -H "Authorization: Bearer ${keyHint}"\n` +
        `curl "${baseUrl}/tools/sholat?city=Jakarta" -H "Authorization: Bearer ${keyHint}"\n\n` +
        `# 4. Generate QR Code PNG Langsung\n` +
        `curl "${baseUrl}/tools/qr?text=https://shiroko.ai&format=png" \\\n` +
        `  -H "Authorization: Bearer ${keyHint}" --output qr.png\n\n` +
        `# 5. Bypass Shortlink & Cek Phishing URL\n` +
        `curl -X POST "${baseUrl}/tools/phishing" \\\n` +
        `  -H "Authorization: Bearer ${keyHint}" \\\n` +
        `  -H "Content-Type: application/json" \\\n` +
        `  -d '{"url":"https://example.com"}'\n\n` +
        `# 6. Canvas Maker (Brat / BA Logo / Carbon / Quote Chat)\n` +
        `curl "${baseUrl}/tools/maker/brat?text=shiroko+gateway&theme=green" \\\n` +
        `  -H "Authorization: Bearer ${keyHint}" --output brat.png\n\n` +
        `# 7. Remove Background (PNG Transparan)\n` +
        `curl -X POST "${baseUrl}/tools/removebg" \\\n` +
        `  -H "Authorization: Bearer ${keyHint}" \\\n` +
        `  -F "image=@photo.jpg" --output nobg.png\n\n` +
        `# 8. Stalker API (GitHub, MLBB, Roblox, Genshin, Minecraft, dll)\n` +
        `curl "${baseUrl}/tools/stalk/github?username=octocat" -H "Authorization: Bearer ${keyHint}"\n` +
        `curl "${baseUrl}/tools/stalk/mlbb?id=12345678&zone=1234" -H "Authorization: Bearer ${keyHint}"\n\n` +
        `# 9. Anime Search & Random SFW Waifu\n` +
        `curl "${baseUrl}/tools/anime/search?q=Blue%20Archive" -H "Authorization: Bearer ${keyHint}"\n` +
        `curl "${baseUrl}/tools/anime/waifu?category=neko" -H "Authorization: Bearer ${keyHint}"\n\n` +
        `# 10. Free TTS MP3 & QR Code Scanner\n` +
        `curl "${baseUrl}/tools/tts?text=Halo%20Sensei&lang=id" -H "Authorization: Bearer ${keyHint}" --output voice.mp3\n` +
        `curl -X POST "${baseUrl}/tools/qr/scan" -H "Authorization: Bearer ${keyHint}" -F "image=@qr.png"\n\n` +
        `# 11. Network DNS / IP Lookup & Al-Quran\n` +
        `curl "${baseUrl}/tools/net/dns?domain=example.com&type=MX" -H "Authorization: Bearer ${keyHint}"\n` +
        `curl "${baseUrl}/tools/net/ip?ip=8.8.8.8" -H "Authorization: Bearer ${keyHint}"\n` +
        `curl "${baseUrl}/tools/quran?surah=2:255" -H "Authorization: Bearer ${keyHint}"`;
    }
  }

  async function fetchOpenCodeConfig() {
    const pre = $('opencode-config-pre');
    if (!state.apiKey && !state.adminSecret && !state.currentUser) {
      pre.textContent = 'Sign In, Connect API Key, atau Admin Secret terlebih dahulu untuk mengambil opencode.json live.';
      return;
    }
    pre.textContent = 'Mengambil konfigurasi OpenCode…';
    try {
      const headers = {};
      if (state.apiKey) headers.Authorization = `Bearer ${state.apiKey}`;
      else if (state.adminSecret) headers['x-admin-secret'] = state.adminSecret;
      const res = await fetch('/api/opencode-config', { headers, credentials: 'same-origin' });
      if (!res.ok) {
        pre.textContent = `HTTP ${res.status}: Pastikan API Key, Session, atau Admin Secret valid.`;
        return;
      }
      const json = await res.json();
      pre.textContent = JSON.stringify(json, null, 2);
    } catch (err) {
      pre.textContent = 'Gagal memuat config: ' + err.message;
    }
  }

  function setupAuthAndAdminDialogs() {
    $('btn-sync-models')?.addEventListener('click', async () => {
      const btn = $('btn-sync-models');
      btn.disabled = true;
      try {
        showToast('Memuat ulang katalog model...');
        await Promise.all([loadHealth(), loadCatalog()]);
      } catch (err) {
        showToast('Sync gagal: ' + err.message);
      } finally {
        btn.disabled = false;
      }
    });

    $('btn-open-create-key').addEventListener('click', () => {
      $('create-key-form').reset();
      $('create-key-balance').value = 50000;
      $('create-key-rpm').value = 120;
      $('created-key-result').hidden = true;
      $('create-key-dialog').showModal();
    });

    $('create-key-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const res = await apiFetch('/admin/keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: $('create-key-name').value.trim(),
          balance_idr: Number($('create-key-balance').value || 0),
          rate_limit_rpm: Number($('create-key-rpm').value || 120),
          unlimited: $('create-key-unlimited').checked
        }),
        useAdmin: true
      });
      const data = await res.json();
      if (!res.ok) {
        showToast(data?.error?.message || 'Gagal membuat API key.');
        return;
      }
      $('created-key-raw').textContent = data.api_key;
      $('created-key-result').hidden = false;
      loadAdminData();
      showToast('API key baru dibuat.');
    });

    $('btn-copy-created-key').addEventListener('click', () => {
      copyText($('created-key-raw').textContent || '', 'Raw API key disalin ke clipboard.');
    });

    $('edit-key-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const id = $('edit-key-id').value;
      const payload = {
        name: $('edit-key-name').value.trim(),
        rate_limit_rpm: Number($('edit-key-rpm').value || 120),
        unlimited: $('edit-key-unlimited').checked,
        active: $('edit-key-active').checked
      };
      const addBal = Number($('edit-key-add-balance').value || 0);
      if (addBal !== 0) payload.add_balance_idr = addBal;

      const res = await apiFetch(`/admin/keys/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        useAdmin: true
      });
      if (res.ok) {
        $('edit-key-dialog').close();
        loadAdminData();
        showToast('API key diperbarui.');
      } else {
        showToast('Gagal mengupdate API key.');
      }
    });
  }

  function setupFiltersAndDocsActions() {
    $('filter-search')?.addEventListener('input', renderModelsDirectory);
    $('filter-tier')?.addEventListener('change', renderModelsDirectory);
    $('filter-sort')?.addEventListener('change', renderModelsDirectory);

    document.querySelectorAll('#category-pills .category-pill-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('#category-pills .category-pill-btn').forEach((b) => b.classList.remove('is-active'));
        btn.classList.add('is-active');
        state.selectedCategory = btn.dataset.category || '';
        renderModelsDirectory();
      });
    });

    document.querySelectorAll('[data-models-layout]').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('[data-models-layout]').forEach((b) => b.classList.remove('is-active'));
        btn.classList.add('is-active');
        state.modelsLayout = btn.dataset.modelsLayout || 'table';
        renderModelsDirectory();
      });
    });

    $('btn-models-refresh')?.addEventListener('click', async () => {
      await Promise.all([loadHealth(), loadCatalog(), loadUserUsage()]);
      showToast('Katalog model diperbarui.');
    });

    $('btn-refresh-logs')?.addEventListener('click', async () => {
      await loadUserUsage();
      showToast('Log request diperbarui.');
    });

    $('btn-refresh-wallet')?.addEventListener('click', async () => {
      await Promise.all([loadAccountSession(), loadTopupConfigAndInvoices()]);
      showToast('Dompet & riwayat invoice diperbarui.');
    });

    document.querySelectorAll('[data-copy-target]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = $(btn.dataset.copyTarget);
        if (target) copyText(target.textContent || '', 'Kode disalin ke clipboard.');
      });
    });

    $('btn-fetch-opencode').addEventListener('click', fetchOpenCodeConfig);
    $('btn-copy-opencode').addEventListener('click', () => {
      copyText($('opencode-config-pre').textContent || '', 'opencode.json disalin ke clipboard.');
    });
    $('btn-download-opencode').addEventListener('click', () => {
      const content = $('opencode-config-pre').textContent || '';
      if (!content.trim().startsWith('{')) {
        showToast('Fetch config opencode.json terlebih dahulu.');
        return;
      }
      const blob = new Blob([content + '\n'], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'opencode.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      showToast('Mengunduh opencode.json...');
    });
  }

  function setupCommandCopyButtons() {
    const timers = new WeakMap();
    let lastMessage = '';

    function reportCopy(button, ok) {
      const tip = button.nextElementSibling;
      clearTimeout(timers.get(button));
      button.removeAttribute('data-copied');
      button.removeAttribute('data-failed');
      let message = ok ? 'Copied' : 'Copy failed';
      if (message === lastMessage) message += '\u00A0';
      lastMessage = message;
      if (tip) tip.textContent = '';
      void button.offsetWidth;
      button.setAttribute(ok ? 'data-copied' : 'data-failed', '');
      if (tip) {
        requestAnimationFrame(() => {
          tip.textContent = message;
        });
      }
      timers.set(
        button,
        setTimeout(() => {
          button.removeAttribute('data-copied');
          button.removeAttribute('data-failed');
          if (tip) tip.textContent = '';
        }, 2000)
      );
    }

    async function copyFromCommand(button, target) {
      if (!button || !target) return;
      const text = target.matches('input, textarea') ? target.value : target.innerText.trim();
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
        reportCopy(button, true);
      } catch {
        reportCopy(button, false);
      }
    }

    document.addEventListener(
      'command',
      (event) => {
        if (String(event.command || '').startsWith('--copy')) {
          copyFromCommand(event.source, event.target);
        }
      },
      true
    );

    if (!('CommandEvent' in window)) {
      document.addEventListener('click', (event) => {
        if (event.defaultPrevented) return;
        const button = event.target.closest('button[command^="--copy"]');
        if (!button) return;
        const target = $(button.getAttribute('commandfor'));
        if (target) copyFromCommand(button, target);
      });
    }
  }

  async function loadAuthConfig() {
    try {
      const res = await fetch('/api/auth/config');
      if (res.ok) {
        state.authConfig = await res.json();
        const gNote = $('google-status-note');
        if (gNote) {
          gNote.hidden = Boolean(state.authConfig.googleEnabled);
        }
      }
    } catch {}
  }

  async function loadMyApiKeys() {
    const tbody = $('user-keys-tbody');
    const hint = $('user-keys-hint');
    if (!tbody || !hint) return;

    if (!state.currentUser) {
      state.userKeys = [];
      state.userKeysCount = 0;
      if ($('kpi-user-keys-count')) $('kpi-user-keys-count').textContent = '0 aktif';
      renderOverviewKeyPreview();
      clearNode(tbody);
      const tr = document.createElement('tr');
      const td = el('td', 'empty-cell', 'Sign in dengan Google untuk membuat dan mengelola API Keys pribadi.');
      td.colSpan = 6;
      tr.appendChild(td);
      tbody.appendChild(tr);
      hint.textContent = 'Sign in dengan akun Google untuk membuat & mengelola API key Anda sendiri.';
      return;
    }

    try {
      const res = await fetch('/api/user/keys', { credentials: 'same-origin' });
      if (!res.ok) return;
      const data = await res.json();
      const keys = Array.isArray(data.keys) ? data.keys : [];
      state.userKeys = keys;
      state.userKeysCount = keys.length;
      const activeKeyCount = keys.filter((k) => k.active).length;
      if ($('kpi-user-keys-count')) $('kpi-user-keys-count').textContent = `${formatNum(activeKeyCount)} aktif`;
      renderOverviewKeyPreview();
      hint.textContent = `${keys.length} API key dimiliki · Saldo Wallet: ${data.user_unlimited ? 'UNLIMITED' : formatIdr(data.user_balance_idr)}`;

      clearNode(tbody);
      if (!keys.length) {
        const tr = document.createElement('tr');
        const td = el('td', 'empty-cell', 'Belum ada API key. Klik "+ NEW MY KEY" untuk membuat key pertama Anda.');
        td.colSpan = 6;
        tr.appendChild(td);
        tbody.appendChild(tr);
        return;
      }

      for (const k of keys) {
        const tr = document.createElement('tr');
        const th = document.createElement('th');
        th.scope = 'row';
        th.appendChild(el('div', '', k.name));
        th.appendChild(el('span', 'muted small mono', k.id));
        tr.appendChild(th);

        const tdPrefix = document.createElement('td');
        tdPrefix.appendChild(el('code', '', k.key_prefix));
        tr.appendChild(tdPrefix);

        const tdLim = document.createElement('td');
        tdLim.className = 'mono small tabular';
        tdLim.textContent = k.credit_limit_idr !== null && k.credit_limit_idr !== undefined
          ? `${formatIdr(k.usage_idr)} / ${formatIdr(k.credit_limit_idr)}`
          : `${formatIdr(k.usage_idr)} / Wallet`;
        tr.appendChild(tdLim);

        const tdRpm = document.createElement('td');
        tdRpm.className = 'mono tabular';
        tdRpm.textContent = `${k.rate_limit_rpm} RPM`;
        tr.appendChild(tdRpm);

        const tdStatus = document.createElement('td');
        tdStatus.appendChild(el('span', k.active ? 'badge badge-free' : 'badge badge-danger', k.active ? 'ACTIVE' : 'DISABLED'));
        tr.appendChild(tdStatus);

        const tdAct = document.createElement('td');
        const rowAct = el('div', 'row-actions');
        const toggleBtn = el('button', 'btn btn-sm', k.active ? 'DISABLE' : 'ENABLE');
        toggleBtn.type = 'button';
        toggleBtn.addEventListener('click', async () => {
          const patchRes = await fetch(`/api/user/keys/${encodeURIComponent(k.id)}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({ active: !k.active })
          });
          if (patchRes.ok) {
            showToast(`Key ${k.active ? 'dinonaktifkan' : 'diaktifkan'}.`);
            loadMyApiKeys();
          }
        });

        const delBtn = el('button', 'btn btn-danger btn-sm', 'DELETE');
        delBtn.type = 'button';
        delBtn.addEventListener('click', async () => {
          if (!confirm(`Hapus API key "${k.name}"?`)) return;
          const delRes = await fetch(`/api/user/keys/${encodeURIComponent(k.id)}`, {
            method: 'DELETE',
            credentials: 'same-origin'
          });
          if (delRes.ok) {
            showToast('API key dihapus.');
            loadMyApiKeys();
          }
        });

        rowAct.appendChild(toggleBtn);
        rowAct.appendChild(delBtn);
        tdAct.appendChild(rowAct);
        tr.appendChild(tdAct);
        tbody.appendChild(tr);
      }
    } catch {}
  }

  async function loadAccountSession() {
    try {
      const res = await fetch('/api/auth/me', { credentials: 'same-origin' });
      if (res.ok) {
        const data = await res.json();
        state.currentUser = data.authenticated ? data.user : null;
      } else {
        state.currentUser = null;
      }
    } catch {
      state.currentUser = null;
    }

    state.sessionLoaded = true;
    setupGreeting();
    updateAuthButton();
    updateModelsAuthGate();
    await loadMyApiKeys();
    await loadUserUsage();
    await loadTopupConfigAndInvoices();
  }

  let activeQrisInvoice = null;
  let activeQrisPollTimer = null;

  function stopActiveQrisPolling() {
    if (activeQrisPollTimer) {
      clearInterval(activeQrisPollTimer);
      activeQrisPollTimer = null;
    }
  }

  function startActiveQrisPolling(invoiceId) {
    stopActiveQrisPolling();
    if (!invoiceId) return;
    activeQrisPollTimer = setInterval(async () => {
      if (!state.currentUser || !activeQrisInvoice || activeQrisInvoice.id !== invoiceId || activeQrisInvoice.status !== 'pending') {
        stopActiveQrisPolling();
        return;
      }
      await openInvoiceQrisDetail(invoiceId, { sync: false, silentToast: true });
    }, 5000);
  }

  function renderActiveQrisInvoice(inv, qrDataUrl = '') {
    const emptyEl = $('qris-empty-state');
    const boxEl = $('qris-active-box');
    const badgeEl = $('qris-status-badge');
    const autoFeedbackEl = $('qris-auto-feedback');
    if (!emptyEl || !boxEl) return;

    if (!inv) {
      stopActiveQrisPolling();
      activeQrisInvoice = null;
      emptyEl.hidden = false;
      boxEl.hidden = true;
      if (badgeEl) badgeEl.hidden = true;
      if (autoFeedbackEl) {
        autoFeedbackEl.hidden = true;
        autoFeedbackEl.textContent = '';
      }
      return;
    }

    const isBuatQris = inv.provider === 'buatqris';
    activeQrisInvoice = inv;
    emptyEl.hidden = true;
    boxEl.hidden = false;

    if (badgeEl) {
      badgeEl.hidden = false;
      const statusLabel = String(inv.status || 'pending').toUpperCase();
      badgeEl.textContent = inv.is_test ? `${statusLabel} · SANDBOX` : statusLabel;
      badgeEl.className = inv.status === 'paid'
        ? 'badge badge-free'
        : inv.status === 'waiting_approval'
          ? 'badge badge-accent'
          : inv.status === 'pending'
            ? 'badge badge-warn'
            : 'badge badge-danger';
    }

    if ($('qris-invoice-id')) $('qris-invoice-id').textContent = inv.id;
    if ($('qris-base-amount')) $('qris-base-amount').textContent = formatIdr(inv.base_amount_idr);
    if ($('qris-unique-row')) $('qris-unique-row').hidden = !(inv.unique_code > 0);
    if ($('qris-unique-amount')) $('qris-unique-amount').textContent = `+${formatIdr(inv.unique_code)}`;
    if ($('qris-fee-row')) $('qris-fee-row').hidden = !(inv.fee_by === 'buyer' && inv.admin_fee_idr > 0);
    if ($('qris-fee-amount')) $('qris-fee-amount').textContent = `+${formatIdr(inv.admin_fee_idr)}`;
    if ($('qris-total-amount')) $('qris-total-amount').textContent = formatIdr(inv.total_amount_idr);
    if ($('qris-expires-at')) {
      $('qris-expires-at').textContent = new Date(inv.expires_at).toLocaleTimeString('id-ID', {
        hour: '2-digit',
        minute: '2-digit'
      }) + ' WIB';
    }

    const effectiveQrSrc = qrDataUrl || inv.qris_image || inv.qr_url || '';
    if ($('qris-qr-img') && effectiveQrSrc) {
      $('qris-qr-img').src = effectiveQrSrc;
    }

    const copyBtn = $('btn-copy-qris-str');
    if (copyBtn) {
      copyBtn.hidden = !inv.qris_string;
    }

    const payUrlBtn = $('btn-open-payment-url');
    if (payUrlBtn) {
      if (inv.payment_url) {
        payUrlBtn.href = inv.payment_url;
        payUrlBtn.hidden = false;
      } else {
        payUrlBtn.href = '#';
        payUrlBtn.hidden = true;
      }
    }

    const proofForm = $('topup-proof-form');
    if (proofForm) {
      proofForm.hidden = isBuatQris || (inv.status !== 'pending' && inv.status !== 'waiting_approval');
    }

    if (autoFeedbackEl) {
      if (isBuatQris) {
        autoFeedbackEl.hidden = false;
        if (inv.status === 'pending') {
          autoFeedbackEl.textContent = inv.is_test
            ? 'Mode Sandbox Aktif: pembayaran uji coba otomatis terverifikasi via webhook BuatQris.'
            : 'Verifikasi Otomatis Aktif: scan QRIS dengan nominal persis. Saldo masuk otomatis begitu pembayaran diterima.';
        } else if (inv.status === 'paid') {
          autoFeedbackEl.textContent = inv.is_test
            ? `[SANDBOX] Transaksi uji coba selesai (${inv.approved_by || 'buatqris_sandbox'}).`
            : `Pembayaran diterima otomatis & saldo telah masuk (${inv.approved_by || 'buatqris_webhook'}).`;
        } else {
          autoFeedbackEl.textContent = `Invoice berstatus ${String(inv.status || '').toUpperCase()}. Buat invoice baru untuk melakukan top-up.`;
        }
      } else if (inv.status === 'paid') {
        autoFeedbackEl.hidden = false;
        autoFeedbackEl.textContent = `Pembayaran selesai & saldo telah masuk (${inv.approved_by || 'admin'}).`;
      } else {
        autoFeedbackEl.hidden = true;
        autoFeedbackEl.textContent = '';
      }
    }

    const submitProofBtn = $('btn-submit-topup-proof');
    if (submitProofBtn) {
      submitProofBtn.disabled = false;
      submitProofBtn.textContent = inv.status === 'waiting_approval'
        ? 'Kirim Ulang Bukti'
        : 'Kirim Bukti Pembayaran';
    }
    if ($('topup-proof-feedback')) {
      if (isBuatQris) {
        $('topup-proof-feedback').textContent = '';
      } else if (inv.status === 'waiting_approval') {
        $('topup-proof-feedback').textContent = inv.bot_notified
          ? 'Bukti terkirim ke WhatsApp Admin. Menunggu ACC (,acc).'
          : 'Bukti tersimpan. Menunggu ACC Admin di Panel Admin / WhatsApp.';
      } else if (inv.status === 'paid') {
        $('topup-proof-feedback').textContent = `Pembayaran selesai & saldo telah masuk (${inv.approved_by || 'admin'}).`;
      } else {
        $('topup-proof-feedback').textContent = '';
      }
    }

    if (isBuatQris && inv.status === 'pending') {
      startActiveQrisPolling(inv.id);
    } else {
      stopActiveQrisPolling();
    }
  }

  async function openInvoiceQrisDetail(invoiceId, { sync = false, silentToast = false } = {}) {
    try {
      const prevStatus = activeQrisInvoice?.id === invoiceId ? activeQrisInvoice.status : null;
      const suffix = sync ? '?sync=1' : '';
      const res = await fetch(`/api/user/topup/invoices/${encodeURIComponent(invoiceId)}${suffix}`, {
        credentials: 'same-origin'
      });
      if (!res.ok) return null;
      const data = await res.json();
      if ($('qris-merchant') && data.merchant_name) {
        $('qris-merchant').textContent = `${data.merchant_name} (${data.merchant_city || 'Indonesia'})`;
      }
      renderActiveQrisInvoice(data.invoice, data.qr_data_url || '');
      if (data.invoice?.status === 'paid' && state.currentUser) {
        state.currentUser.balance_idr = data.balance_idr;
        updateAuthButton();
        if (prevStatus && prevStatus !== 'paid') {
          await loadTopupConfigAndInvoices();
          await loadUserUsage();
          if (!silentToast) showToast('Pembayaran QRIS berhasil dikonfirmasi!');
        }
      } else if (sync && data.sync_rate_limited && !silentToast) {
        showToast(`Status baru saja dicek. Coba lagi dalam ${data.retry_after || 20} detik.`);
      }
      return data;
    } catch {
      return null;
    }
  }

  async function loadTopupConfigAndInvoices() {
    const tbody = $('wallet-invoices-tbody');
    if (!state.currentUser) {
      renderActiveQrisInvoice(null);
      if (tbody) {
        clearNode(tbody);
        const tr = document.createElement('tr');
        const td = el('td', 'empty-cell', 'Sign in dengan Google untuk top-up saldo QRIS.');
        td.colSpan = 6;
        tr.appendChild(td);
        tbody.appendChild(tr);
      }
      return;
    }

    try {
      const [cfgRes, invRes] = await Promise.all([
        fetch('/api/user/topup/config', { credentials: 'same-origin' }),
        fetch('/api/user/topup/invoices', { credentials: 'same-origin' })
      ]);

      if (cfgRes.ok) {
        const cfg = await cfgRes.json();
        if ($('qris-merchant')) {
          $('qris-merchant').textContent = `${cfg.merchantName || 'Shiroko Merchant'} (${cfg.merchantCity || 'Indonesia'})`;
        }
        if ($('topup-amount-input')) {
          $('topup-amount-input').min = String(cfg.minAmountIdr || 5000);
          $('topup-amount-input').max = String(cfg.maxAmountIdr || 5000000);
        }
        if ($('topup-config-sub')) {
          if (!cfg.qrisEnabled) {
            $('topup-config-sub').textContent = 'Pembayaran QRIS belum dikonfigurasi oleh admin server.';
          } else if (cfg.provider === 'buatqris') {
            $('topup-config-sub').textContent = `Minimal ${formatIdr(cfg.minAmountIdr)} · Verifikasi otomatis BuatQris${cfg.testMode ? ' (SANDBOX)' : ''}`;
          } else {
            $('topup-config-sub').textContent = `Minimal ${formatIdr(cfg.minAmountIdr)} · Masa berlaku ${cfg.ttlMinutes} menit`;
          }
        }
        if ($('topup-flow-note')) {
          $('topup-flow-note').textContent = cfg.provider === 'buatqris'
            ? (cfg.testMode
              ? 'Mode Sandbox BuatQris aktif (test=1, tanpa uang asli). Pembayaran otomatis terverifikasi lewat webhook.'
              : 'Scan QRIS atau buka halaman bayar dengan nominal persis. Saldo otomatis masuk setelah pembayaran terkonfirmasi.')
            : 'Setelah scan QRIS, upload screenshot bukti transfer agar bot meneruskan laporan ke Admin untuk di-ACC. Saldo otomatis masuk setelah disetujui.';
        }
        if ($('btn-create-topup')) {
          $('btn-create-topup').disabled = !cfg.qrisEnabled;
        }
      }

      if (invRes.ok) {
        const data = await invRes.json();
        if (typeof data.balance_idr === 'number' && state.currentUser) {
          state.currentUser.balance_idr = data.balance_idr;
          updateAuthButton();
          if ($('kpi-user-balance')) $('kpi-user-balance').textContent = state.currentUser.unlimited ? 'UNLIMITED' : formatIdr(data.balance_idr);
          if ($('wallet-balance-val')) $('wallet-balance-val').textContent = state.currentUser.unlimited ? 'UNLIMITED' : formatIdr(data.balance_idr);
        }

        const invoices = Array.isArray(data.invoices) ? data.invoices : [];
        if (tbody) {
          clearNode(tbody);
          if (!invoices.length) {
            const tr = document.createElement('tr');
            const td = el('td', 'empty-cell', 'Belum ada riwayat invoice top-up.');
            td.colSpan = 6;
            tr.appendChild(td);
            tbody.appendChild(tr);
          } else {
            for (const inv of invoices) {
              const tr = document.createElement('tr');
              const th = document.createElement('th');
              th.scope = 'row';
              th.appendChild(el('code', '', inv.id));
              if (inv.note) th.appendChild(el('div', 'muted small', inv.note));
              tr.appendChild(th);

              tr.appendChild(el('td', 'mono small tabular', formatIdr(inv.base_amount_idr)));
              tr.appendChild(el('td', 'mono small tabular', formatIdr(inv.total_amount_idr)));

              const tdStatus = document.createElement('td');
              const cls =
                inv.status === 'paid' ? 'badge badge-free'
                  : inv.status === 'waiting_approval' ? 'badge badge-accent'
                    : inv.status === 'pending' ? 'badge badge-warn'
                      : 'badge badge-danger';
              tdStatus.appendChild(el('span', cls, String(inv.status).toUpperCase()));
              if (inv.rejection_reason && inv.status === 'rejected') {
                tdStatus.appendChild(el('div', 'muted small', inv.rejection_reason));
              }
              tr.appendChild(tdStatus);

              tr.appendChild(el('td', 'mono small', new Date(inv.created_at).toLocaleString('id-ID')));

              const tdAct = document.createElement('td');
              if (inv.status === 'pending' || inv.status === 'waiting_approval') {
                const openBtn = el('button', 'btn btn-sm', inv.status === 'pending' ? 'BAYAR / QR' : 'DETAIL');
                openBtn.type = 'button';
                openBtn.addEventListener('click', () => openInvoiceQrisDetail(inv.id));
                tdAct.appendChild(openBtn);
              } else {
                tdAct.appendChild(el('span', 'muted small', inv.paid_at ? 'Lunas' : '-'));
              }
              tr.appendChild(tdAct);
              tbody.appendChild(tr);
            }
          }
        }

        if (!activeQrisInvoice && invoices.length && (invoices[0].status === 'pending' || invoices[0].status === 'waiting_approval')) {
          await openInvoiceQrisDetail(invoices[0].id);
        }
      }
    } catch {}
  }

  function setupWalletTopup() {
    document.querySelectorAll('[data-topup-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('[data-topup-preset]').forEach((b) => b.classList.remove('is-active'));
        btn.classList.add('is-active');
        if ($('topup-amount-input')) {
          $('topup-amount-input').value = btn.dataset.topupPreset;
        }
      });
    });

    $('topup-create-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!state.currentUser) {
        openLoginDialog('wallet');
        return;
      }
      const btn = $('btn-create-topup');
      const amount = Number($('topup-amount-input')?.value || 0);
      btn.disabled = true;
      try {
        const res = await fetch('/api/user/topup/invoices', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ amount_idr: amount })
        });
        const data = await res.json();
        if (!res.ok) {
          showToast(data?.error?.message || 'Gagal membuat invoice QRIS.');
          return;
        }
        if ($('qris-merchant')) {
          $('qris-merchant').textContent = `${data.merchant_name || 'Shiroko Merchant'} (${data.merchant_city || 'Indonesia'})`;
        }
        renderActiveQrisInvoice(data.invoice, data.qr_data_url);
        await loadTopupConfigAndInvoices();
        showToast(`Invoice ${data.invoice.id} dibuat. Silakan scan QRIS.`);
      } catch (err) {
        showToast('Error membuat QRIS: ' + err.message);
      } finally {
        btn.disabled = false;
      }
    });

    $('btn-copy-qris-str')?.addEventListener('click', () => {
      if (activeQrisInvoice?.qris_string) {
        copyText(activeQrisInvoice.qris_string, 'Payload string QRIS disalin.');
      }
    });

    $('btn-check-topup-status')?.addEventListener('click', async () => {
      if (!activeQrisInvoice) return;
      const useSync = activeQrisInvoice.provider === 'buatqris' && activeQrisInvoice.status === 'pending';
      const detail = await openInvoiceQrisDetail(activeQrisInvoice.id, { sync: useSync });
      await loadTopupConfigAndInvoices();
      await loadUserUsage();
      if (!detail?.sync_rate_limited) {
        showToast(`Status invoice: ${String(activeQrisInvoice?.status || 'pending').toUpperCase()}`);
      }
    });

    $('topup-proof-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!activeQrisInvoice) return;
      const fileInput = $('topup-proof-file');
      const file = fileInput?.files?.[0];
      if (!file) {
        showToast('Pilih gambar bukti transfer terlebih dahulu.');
        return;
      }
      if (file.size > 5 * 1024 * 1024) {
        showToast('Ukuran gambar maksimal 5 MB.');
        return;
      }
      const submitBtn = $('btn-submit-topup-proof');
      const feedbackEl = $('topup-proof-feedback');
      const defaultLabel = activeQrisInvoice.status === 'waiting_approval'
        ? 'Kirim Ulang Bukti'
        : 'Kirim Bukti Pembayaran';
      submitBtn.disabled = true;
      submitBtn.textContent = 'Mengirim bukti...';
      if (feedbackEl) feedbackEl.textContent = 'Mengunggah bukti pembayaran...';

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 35000);
      try {
        const form = new FormData();
        form.append('proof', file);
        form.append('note', $('topup-proof-note')?.value.trim() || '');
        const res = await fetch(`/api/user/topup/invoices/${encodeURIComponent(activeQrisInvoice.id)}/proof`, {
          method: 'POST',
          credentials: 'same-origin',
          body: form,
          signal: controller.signal
        });
        const rawText = await res.text();
        let data = {};
        try {
          data = rawText ? JSON.parse(rawText) : {};
        } catch {}
        if (!res.ok) {
          const msg = data?.error?.message || `Gagal mengupload bukti transfer (HTTP ${res.status}).`;
          if (feedbackEl) feedbackEl.textContent = msg;
          showToast(msg);
          return;
        }
        if (fileInput) fileInput.value = '';
        renderActiveQrisInvoice(data.invoice, $('qris-qr-img')?.src || '');
        await loadTopupConfigAndInvoices();
        showToast(
          data.bot_notified
            ? 'Bukti terkirim ke WhatsApp Admin. Menunggu ACC (,acc).'
            : 'Bukti tersimpan dan menunggu konfirmasi Admin.'
        );
      } catch (err) {
        const msg = err?.name === 'AbortError'
          ? 'Upload timeout (35 detik). Cek koneksi lalu coba kirim ulang.'
          : ('Upload error: ' + err.message);
        if (feedbackEl) feedbackEl.textContent = msg;
        showToast(msg);
      } finally {
        clearTimeout(timeoutId);
        submitBtn.disabled = false;
        submitBtn.textContent = activeQrisInvoice?.status === 'waiting_approval'
          ? 'Kirim Ulang Bukti'
          : defaultLabel;
      }
    });
  }

  function startGoogleAuthOrOpenConsole() {
    if (state.currentUser) {
      switchView('console');
      return;
    }
    if (state.authConfig.googleEnabled) {
      window.location.href = '/api/auth/google';
      return;
    }
    openLoginDialog('console');
  }

  function setupAccountAuthAndUserConsole() {
    const params = new URLSearchParams(window.location.search);
    const authErr = params.get('auth_error');
    const authOk = params.get('auth_success');
    state.hadAuthError = Boolean(authErr);
    if (authErr || authOk) {
      if (authOk === 'google') {
        showToast('Berhasil login dengan Google!');
      } else if (authErr) {
        const map = {
          google_not_configured: 'Google OAuth belum dikonfigurasi di .env server.',
          google_denied: 'Login Google dibatalkan.',
          invalid_oauth_state: 'Sesi login Google kedaluwarsa, silakan coba lagi.',
          google_unverified_email: 'Email Google Anda belum terverifikasi.',
          account_disabled: 'Akun Anda dinonaktifkan.',
          google_failed: 'Login Google gagal. Periksa konfigurasi OAuth.'
        };
        showToast(map[authErr] || `Auth error: ${authErr}`);
      }
      const cleanUrl = window.location.pathname + (window.location.hash || '');
      history.replaceState(null, '', cleanUrl);
    }

    $('btn-open-account').addEventListener('click', () => {
      if (state.currentUser) {
        switchView('console');
        return;
      }
      openLoginDialog('console');
    });

    const modelsGateBtn = $('btn-models-gate-login');
    if (modelsGateBtn) {
      modelsGateBtn.addEventListener('click', () => {
        if (state.authConfig.googleEnabled) {
          window.location.href = '/api/auth/google?next=models';
          return;
        }
        openLoginDialog('models', 'Login dengan akun Google Anda terlebih dahulu untuk membuka daftar lengkap model AI dan tarif IDR.');
      });
    }

    const heroGoogleBtn = $('btn-hero-google');
    if (heroGoogleBtn) {
      heroGoogleBtn.addEventListener('click', startGoogleAuthOrOpenConsole);
    }

    document.querySelectorAll('[data-start-google]').forEach((btn) => {
      btn.addEventListener('click', startGoogleAuthOrOpenConsole);
    });

    async function handleLogout() {
      await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' });
      state.currentUser = null;
      await loadAccountSession();
      await loadCatalog();
      switchView('home', { updateHistory: true, replaceHistory: true, openLoginModal: false });
      showToast('Berhasil sign out.');
    }

    $('btn-logout')?.addEventListener('click', handleLogout);
    $('btn-sidebar-logout')?.addEventListener('click', handleLogout);

    function openCreateUserKeyModal() {
      $('create-user-key-form').reset();
      $('created-user-key-result').hidden = true;
      $('create-user-key-dialog').showModal();
    }

    $('btn-open-create-user-key')?.addEventListener('click', openCreateUserKeyModal);
    document.querySelectorAll('[data-open-create-user-key]').forEach((btn) => {
      btn.addEventListener('click', openCreateUserKeyModal);
    });

    $('create-user-key-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const limitRaw = $('user-key-limit').value.trim();
      const payload = {
        name: $('user-key-name').value.trim()
      };
      if (limitRaw !== '') payload.credit_limit_idr = Number(limitRaw);

      const res = await fetch('/api/user/keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (!res.ok) {
        showToast(data?.error?.message || 'Gagal membuat API key.');
        return;
      }
      $('created-user-key-raw').textContent = data.api_key;
      $('created-user-key-result').hidden = false;
      loadMyApiKeys();
      showToast('API key baru berhasil dibuat!');
    });

    $('btn-copy-user-created-key').addEventListener('click', () => {
      copyText($('created-user-key-raw').textContent || '', 'API key disalin ke clipboard.');
    });

    $('btn-use-user-created-key').addEventListener('click', async () => {
      const rawKey = ($('created-user-key-raw').textContent || '').trim();
      if (!rawKey) return;
      state.apiKey = rawKey;
      localStorage.setItem(STORAGE_KEYS.apiKey, rawKey);
      $('create-user-key-dialog').close();
      await loadUserUsage();
      fetchOpenCodeConfig();
      showToast('API key aktif di Playground & Console!');
    });

    $('edit-user-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const id = $('edit-user-id').value;
      const payload = {
        unlimited: $('edit-user-unlimited').checked,
        active: $('edit-user-active').checked
      };
      const addBal = Number($('edit-user-add-balance').value || 0);
      if (addBal !== 0) payload.add_balance_idr = addBal;
      if ($('edit-user-free-ai-limit')) {
        const rawAiLim = $('edit-user-free-ai-limit').value.trim();
        payload.free_daily_request_limit = rawAiLim === '' ? null : Number(rawAiLim);
      }
      if ($('edit-user-free-tools-limit')) {
        const rawToolsLim = $('edit-user-free-tools-limit').value.trim();
        payload.free_tools_daily_request_limit = rawToolsLim === '' ? null : Number(rawToolsLim);
      }

      const res = await apiFetch(`/admin/users/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        useAdmin: true
      });
      if (res.ok) {
        $('edit-user-dialog').close();
        loadAdminData();
        showToast('Wallet & status user diperbarui.');
      } else {
        showToast('Gagal mengupdate user.');
      }
    });
  }

  async function init() {
    setupThemeToggle();
    setupDialogDismissFallback();
    setupCommandCopyButtons();
    setupDashboardDrawer();
    setupNavigation();
    setupAllTablists();
    setupGreeting();
    setupPlayground();
    setupToolsPlayground();
    setupAuthAndAdminDialogs();
    setupAccountAuthAndUserConsole();
    setupWalletTopup();
    $('btn-ov-copy-curl')?.addEventListener('click', () => {
      copyText($('ov-quickstart-code')?.textContent || '', 'Perintah cURL disalin ke clipboard.');
    });
    setupFiltersAndDocsActions();
    try {
      populateDynamicSnippets();
    } catch (err) {
      console.error('populateDynamicSnippets error:', err);
    }
    updateAuthButton();

    await Promise.all([loadHealth(), loadAuthConfig(), loadAccountSession()]);

    const targetView = VALID_VIEWS.includes(state.initialHashView) ? state.initialHashView : 'home';
    if (targetView !== 'home') {
      if (isLoggedIn()) {
        switchView(targetView, { updateHistory: false });
      } else {
        switchView('home', { updateHistory: true, replaceHistory: true, openLoginModal: false });
        if (!state.hadAuthError) {
          const msg = PROTECTED_VIEW_MESSAGES[targetView] || 'Login dengan akun Google terlebih dahulu untuk mengakses dashboard.';
          openLoginDialog(targetView, msg);
        }
      }
    }

    if (state.adminSecret) await loadAdminData();
    await loadCatalog();
    if (state.apiVerified || state.adminVerified || state.currentUser) await fetchOpenCodeConfig();
  }

  init();
})();
