// Lightweight hover-to-prefetch content script for TCGplayer and Mana Pool browse pages.
// Classic MV3 script (no top-level import/export). Strictly sends PREFETCH_PRODUCT
// which warms core details + depth only — never sourcing stores, SerpApi, inventory, or history.
(function initHoverPrefetchModule(globalScope) {
  const DEFAULT_DEBOUNCE_MS = 120;
  const DEFAULT_TTL_MS = 60 * 1000;
  const DEFAULT_MAX_ENTRIES = 100;

  function parseSealedProductUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return null;
    let url;
    try {
      url = new URL(rawUrl);
    } catch {
      return null;
    }
    const host = url.hostname.toLowerCase();
    const path = url.pathname || '';

    if (host === 'www.tcgplayer.com' || host === 'tcgplayer.com') {
      const m = path.match(/^\/product\/(\d+)(?:\/|$)/);
      if (m) {
        return {
          site: 'tcgplayer',
          canonicalUrl: `https://www.tcgplayer.com/product/${m[1]}`,
          originalUrl: rawUrl,
        };
      }
      return null;
    }

    if (host === 'manapool.com' || host === 'www.manapool.com') {
      const m = path.match(/^\/sealed\/([^/]+\/[^/]+?)(?:\/|$)/);
      if (m) {
        const slug = m[1].toLowerCase();
        return {
          site: 'manapool',
          canonicalUrl: `https://manapool.com/sealed/${slug}`,
          originalUrl: rawUrl,
        };
      }
      return null;
    }

    return null;
  }

  function createHoverPrefetchController({
    sendMessage,
    getCurrentUrl = () => (typeof window !== 'undefined' ? window.location?.href || '' : ''),
    debounceMs = DEFAULT_DEBOUNCE_MS,
    ttlMs = DEFAULT_TTL_MS,
    maxEntries = DEFAULT_MAX_ENTRIES,
  } = {}) {
    const prefetched = new Map(); // canonicalUrl -> timestamp
    const timers = new Map(); // canonicalUrl -> timeoutId

    function prunePrefetched(now) {
      for (const [k, ts] of prefetched.entries()) {
        if (now - ts >= ttlMs) prefetched.delete(k);
      }
      while (prefetched.size >= maxEntries) {
        const oldest = prefetched.keys().next().value;
        if (oldest === undefined) break;
        prefetched.delete(oldest);
      }
    }

    function onPointerOver(rawHref) {
      const parsed = parseSealedProductUrl(rawHref);
      if (!parsed) return false;

      const currentParsed = parseSealedProductUrl(getCurrentUrl());
      if (currentParsed && currentParsed.canonicalUrl === parsed.canonicalUrl) {
        return false;
      }

      const now = Date.now();
      const prevTs = prefetched.get(parsed.canonicalUrl);
      if (prevTs != null && now - prevTs < ttlMs) {
        return false;
      }

      if (timers.has(parsed.canonicalUrl)) {
        return true;
      }

      const timer = setTimeout(() => {
        timers.delete(parsed.canonicalUrl);
        const ts = Date.now();
        prunePrefetched(ts);
        prefetched.set(parsed.canonicalUrl, ts);
        try {
          const maybePromise = sendMessage?.({
            type: 'PREFETCH_PRODUCT',
            url: parsed.canonicalUrl,
          });
          if (maybePromise && typeof maybePromise.catch === 'function') {
            maybePromise.catch(() => {});
          }
        } catch {
          // Ignore extension context invalidation errors
        }
      }, debounceMs);
      timer.unref?.();
      timers.set(parsed.canonicalUrl, timer);
      return true;
    }

    function onPointerOut(rawHref) {
      const parsed = parseSealedProductUrl(rawHref);
      if (!parsed) return false;
      const timer = timers.get(parsed.canonicalUrl);
      if (timer != null) {
        clearTimeout(timer);
        timers.delete(parsed.canonicalUrl);
        return true;
      }
      return false;
    }

    function dispose() {
      for (const timer of timers.values()) {
        clearTimeout(timer);
      }
      timers.clear();
    }

    return {
      onPointerOver,
      onPointerOut,
      dispose,
      getPendingCount: () => timers.size,
      getPrefetchedCount: () => prefetched.size,
    };
  }

  globalScope.__tcgMpHoverPrefetch = {
    parseSealedProductUrl,
    createHoverPrefetchController,
  };

  if (
    typeof document !== 'undefined' &&
    typeof window !== 'undefined' &&
    typeof document.addEventListener === 'function' &&
    !globalScope.__tcgMpHoverPrefetchDisableAuto
  ) {
    const controller = createHoverPrefetchController({
      sendMessage: (msg) => {
        if (typeof chrome !== 'undefined' && chrome?.runtime?.sendMessage) {
          return chrome.runtime.sendMessage(msg);
        }
        return Promise.resolve();
      },
      getCurrentUrl: () => window.location?.href || '',
      debounceMs: DEFAULT_DEBOUNCE_MS,
    });

    const getAnchorHref = (target) => {
      const anchor = target?.closest?.('a[href]');
      return anchor?.href || anchor?.getAttribute?.('href') || '';
    };

    document.addEventListener(
      'pointerover',
      (event) => {
        const href = getAnchorHref(event.target);
        if (href) controller.onPointerOver(href);
      },
      { passive: true }
    );

    document.addEventListener(
      'pointerout',
      (event) => {
        const href = getAnchorHref(event.target);
        if (href) controller.onPointerOut(href);
      },
      { passive: true }
    );
  }
})(globalThis);
