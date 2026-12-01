/*
 * Ad Skip — контекст страницы VK Видео (world: MAIN).
 *
 * Плеер ВКонтакте — это веб-компонент <vk-video-player> с открытым Shadow DOM,
 * поэтому обычный querySelector видео не находит. Скрипт обходит теневые
 * деревья и работает с рекламой внутри них.
 *
 * Закрываются три вида рекламы:
 *   1) преролл перед видео — ускорение, выключение звука и нажатие
 *      штатной кнопки «Пропустить», как только она появляется;
 *   2) мидролл (рекламные метки на таймлайне) — то же самое;
 *   3) рекламные оверлеи плеера — скрываются.
 *
 * Файл исполняется и в самой странице vkvideo.ru, и внутри встроенных
 * плееров на других сайтах (iframe), потому что манифест подключает его
 * с all_frames: true.
 */
(() => {
    'use strict';

    if (window.__AD_SKIP_VK_INSTALLED__) return;

    try {
        Object.defineProperty(window, '__AD_SKIP_VK_INSTALLED__', {
            value: true,
            configurable: false
        });
    } catch (_) {
        // Пометить окно не удалось — скрипт может выполниться ещё раз.
    }

    const DEFAULT_SETTINGS = Object.freeze({
        block: true,
        hideOverlay: true,
        fastForward: true,
        rate: 16,
        blockRequests: false
    });

    const CONFIG = Object.freeze({
        tickMs: 300,
        // Рекламный ролик VK короче этого значения, основной контент — длиннее.
        adMaxDurationSec: 180,
        // Сколько держать ускорение после исчезновения рекламного UI.
        adHoldMs: 1200,
        // Ограничение обхода теневых деревьев.
        maxShadowDepth: 10
    });

    let settings = Object.assign({}, DEFAULT_SETTINGS);

    const stats = {
        blockedResponses: 0,
        xhrBlockedResponses: 0,
        bannerAdsRemoved: 0,
        fallbackSessions: 0,
        skipButtonsClicked: 0,
        lastAction: 'init'
    };

    const ORIGIN = window.location.origin;
    const IS_TOP_FRAME = (() => {
        try {
            return window.top === window;
        } catch (_) {
            return false;
        }
    })();

    let publishTimer = null;
    let publishLastAt = 0;

    function log(...args) {
        try {
            console.info('[Ad Skip / VK]', ...args);
        } catch (_) {
            // Консоль может быть недоступна в очень раннем контексте.
        }
    }

    // ---------------------------------------------------------------------
    // Связь с расширением.
    // ---------------------------------------------------------------------

    function publishStats(force) {
        const now = Date.now();
        const send = () => {
            publishTimer = null;
            publishLastAt = Date.now();
            try {
                window.postMessage({
                    __adSkip: 'stats',
                    payload: {
                        blockedResponses: stats.blockedResponses,
                        xhrBlockedResponses: stats.xhrBlockedResponses,
                        bannerAdsRemoved: stats.bannerAdsRemoved,
                        fallbackSessions: stats.fallbackSessions,
                        skipButtonsClicked: stats.skipButtonsClicked,
                        lastAction: stats.lastAction
                    }
                }, ORIGIN);
            } catch (_) {
                // Мост может быть ещё не готов.
            }
        };

        if (force) {
            if (publishTimer !== null) {
                clearTimeout(publishTimer);
                publishTimer = null;
            }
            send();
            return;
        }

        const elapsed = now - publishLastAt;
        if (elapsed >= 500) {
            send();
            return;
        }
        if (publishTimer === null) {
            publishTimer = setTimeout(send, 500 - elapsed);
        }
    }

    function applySettings(next) {
        if (!next || typeof next !== 'object') return;

        if (typeof next.block === 'boolean') settings.block = next.block;
        if (typeof next.hideOverlay === 'boolean') settings.hideOverlay = next.hideOverlay;
        if (typeof next.fastForward === 'boolean') settings.fastForward = next.fastForward;
        if (typeof next.blockRequests === 'boolean') settings.blockRequests = next.blockRequests;

        const rate = Number(next.rate);
        if (Number.isFinite(rate) && rate >= 1 && rate <= 64) {
            settings.rate = rate;
        }

        if (!settings.fastForward) {
            stopAllFallback();
        }
    }

    window.addEventListener('message', (event) => {
        if (event.source !== window) return;

        const data = event.data;
        if (!data || typeof data !== 'object') return;

        if (data.__adSkip === 'settings') {
            applySettings(data.payload);
            publishStats(true);
        } else if (data.__adSkip === 'ping') {
            try {
                window.postMessage({ __adSkip: 'pong' }, ORIGIN);
            } catch (_) {
                // Мост просто переустановит скрипт.
            }
            publishStats(true);
        }
    }, true);

    try {
        window.postMessage({ __adSkip: 'hello' }, ORIGIN);
    } catch (_) {
        // Мост подхватит позже по ping.
    }

    // ---------------------------------------------------------------------
    // Обход теневых деревьев.
    // ---------------------------------------------------------------------

    /**
     * Собирает элементы по всему документу, включая открытые Shadow DOM.
     * Плеер VK держит разметку внутри <vk-video-player>.shadowRoot,
     * поэтому обычный document.querySelectorAll её не видит.
     */
    function deepQueryAll(selector, limit) {
        const found = [];
        const max = Number.isFinite(limit) ? limit : 400;

        const visit = (root, depth) => {
            if (!root || found.length >= max || depth > CONFIG.maxShadowDepth) return;

            let matches;
            try {
                matches = root.querySelectorAll(selector);
            } catch (_) {
                matches = [];
            }
            for (const node of matches) {
                found.push(node);
                if (found.length >= max) return;
            }

            let all;
            try {
                all = root.querySelectorAll('*');
            } catch (_) {
                all = [];
            }
            for (const node of all) {
                if (node.shadowRoot) visit(node.shadowRoot, depth + 1);
                if (found.length >= max) return;
            }
        };

        visit(document, 0);
        return found;
    }

    function deepClosestVideos() {
        return deepQueryAll('video', 40);
    }

    function isVisible(element) {
        if (!element || !(element instanceof Element)) return false;
        if (element.hasAttribute('data-ad-skip-hidden')) return false;

        let style;
        try {
            style = getComputedStyle(element);
        } catch (_) {
            return false;
        }
        if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
            return false;
        }
        return element.getClientRects().length > 0;
    }

    // ---------------------------------------------------------------------
    // Рекламный UI плеера VK.
    //
    // Наблюдаемые классы в Shadow DOM плеера: .timeline-ads-slider
    // (метки мидролла на таймлайне), а также кнопка пропуска и таймер.
    // ---------------------------------------------------------------------

    const AD_UI_SELECTORS = [
        '[class*="timeline-ads" i]',
        '[class*="ad-controls" i]',
        '[class*="adv-controls" i]',
        '[class*="preroll" i]',
        '[class*="midroll" i]',
        '[class*="advert" i]',
        '[class*="vast" i]',
        '[class*="vpaid" i]',
        '[class*="adman" i]',
        '[class*="ad-countdown" i]',
        '[class*="ad-timer" i]',
        '[data-testid*="advert" i]'
    ].join(',');

    const SKIP_TEXT_RE = /^(пропустить(?:\s+(?:рекламу|ролик|видео|заставку))?(?:\s+через\s+\d+)?|пропустить\s+рекламу|skip(?:\s+ad)?|перейти\s+к\s+видео)$/i;
    const AD_TEXT_RE = /(реклама\s*\d+|пропустить\s+рекламу|пропустить\s+через|до\s+конца\s+рекламы|реклама\b)/i;

    const clickedSkipButtons = new WeakSet();
    const hiddenOverlays = new WeakSet();

    function findSkipButton() {
        const candidates = deepQueryAll('button, [role="button"], a', 300);

        for (const candidate of candidates) {
            const text = (candidate.textContent || '').replace(/\s+/g, ' ').trim();
            const aria = (candidate.getAttribute && candidate.getAttribute('aria-label')) || '';

            const matchesText = text && text.length <= 60 && SKIP_TEXT_RE.test(text);
            const matchesAria = aria && aria.length <= 60 && /пропуст|skip/i.test(aria);
            if (!matchesText && !matchesAria) continue;

            if (!isVisible(candidate)) continue;
            if (candidate.getAttribute && candidate.getAttribute('aria-disabled') === 'true') continue;
            if ('disabled' in candidate && candidate.disabled) continue;
            if (clickedSkipButtons.has(candidate)) continue;

            return candidate;
        }
        return null;
    }

    function clickSkipButton() {
        const button = findSkipButton();
        if (!button) return false;

        clickedSkipButtons.add(button);
        try {
            button.click();
            stats.skipButtonsClicked += 1;
            stats.lastAction = 'vk-skip-button-clicked';
            publishStats(false);
            log('нажата кнопка пропуска рекламы VK');
            return true;
        } catch (error) {
            log('кнопка пропуска не нажалась:', error);
            return false;
        }
    }

    function hasAdUi() {
        for (const node of deepQueryAll(AD_UI_SELECTORS, 80)) {
            if (isVisible(node)) return true;
        }

        const skip = findSkipButton();
        if (skip) return true;

        // Надпись «Реклама N» внутри плеера.
        const host = document.querySelector('vk-video-player, .shadow-root-container');
        const root = host && host.shadowRoot ? host.shadowRoot : document;
        try {
            const text = (root.textContent || '').replace(/\s+/g, ' ');
            if (text.length < 4000 && AD_TEXT_RE.test(text)) return true;
        } catch (_) {
            // Текст недоступен.
        }

        return false;
    }

    function hideAdOverlays() {
        if (!settings.block || !settings.hideOverlay) return;

        let hidden = 0;
        for (const node of deepQueryAll('[class*="ad" i], [id*="ad" i]', 200)) {
            const cls = String(node.className || '').toLowerCase();
            const id = String(node.id || '').toLowerCase();
            // Не трогаем сам плеер и служебные контейнеры: только явная реклама.
            if (!/(preroll|midroll|advert|vast|vpaid|adman|ad-countdown|ad-timer|timeline-ads|ad-overlay|ad-banner)/.test(cls + ' ' + id)) continue;
            if (hiddenOverlays.has(node)) continue;

            hiddenOverlays.add(node);
            try {
                node.setAttribute('data-ad-skip-hidden', '1');
                node.style.setProperty('display', 'none', 'important');
                node.style.setProperty('visibility', 'hidden', 'important');
                node.style.setProperty('pointer-events', 'none', 'important');
                hidden += 1;
            } catch (_) {
                // Стиль может быть заморожен.
            }
        }

        if (hidden > 0) {
            stats.bannerAdsRemoved += hidden;
            stats.lastAction = 'vk-overlay-hidden';
            publishStats(false);
            log(`скрыто рекламных оверлеев VK: ${hidden}`);
        }
    }

    // ---------------------------------------------------------------------
    // Ускорение рекламного ролика и восстановление после него.
    // ---------------------------------------------------------------------

    const videoStates = new WeakMap();
    // Самый длинный ролик на странице считаем основным контентом.
    let contentDuration = 0;

    function rememberVideoState(video) {
        return {
            rate: Number.isFinite(video.playbackRate) ? video.playbackRate : 1,
            muted: Boolean(video.muted),
            volume: Number.isFinite(video.volume) ? video.volume : 1
        };
    }

    function enterAdMode(video, state) {
        if (state.active) return;

        state.active = true;
        state.saved = rememberVideoState(video);
        stats.fallbackSessions += 1;
        stats.lastAction = 'vk-fast-forward';
        publishStats(false);
        log('включён запасной режим ускорения рекламы VK');
    }

    function leaveAdMode(video, state) {
        if (!state.active) return;

        const saved = state.saved;
        try {
            if (saved) {
                video.playbackRate = saved.rate;
                video.muted = saved.muted;
                video.volume = saved.volume;
            }
        } catch (error) {
            log('не удалось восстановить параметры видео:', error);
        }

        state.active = false;
        state.saved = null;
        state.lastAdAt = 0;
        stats.lastAction = 'vk-restored';
        publishStats(false);
        log('восстановлены обычные скорость и звук');
    }

    function stopAllFallback() {
        for (const video of deepClosestVideos()) {
            const state = videoStates.get(video);
            if (state && state.active) leaveAdMode(video, state);
        }
    }

    function applyFastMode(video) {
        try {
            if (video.playbackRate !== settings.rate) video.playbackRate = settings.rate;
        } catch (_) {
            // Некоторые браузеры ограничивают playbackRate.
        }
        try {
            if (!video.muted) video.muted = true;
        } catch (_) {
            // Игнорируем ограничения браузера.
        }
    }

    /**
     * Рекламный ролик отличается от контента короткой длительностью.
     * Как только на странице появился длинный ролик (основное видео),
     * всё, что заметно короче, считается рекламой.
     */
    function looksLikeAdByDuration(video) {
        const duration = Number(video.duration);
        if (!Number.isFinite(duration) || duration <= 0) return false;
        if (duration > CONFIG.adMaxDurationSec) return false;
        return contentDuration > CONFIG.adMaxDurationSec && duration < contentDuration * 0.5;
    }

    function inspectVideo(video) {
        const duration = Number(video.duration);
        if (Number.isFinite(duration) && duration > contentDuration) {
            contentDuration = duration;
        }

        let state = videoStates.get(video);
        if (!state) {
            state = { active: false, saved: null, lastAdAt: 0 };
            videoStates.set(video, state);
        }

        const now = Date.now();
        const adUi = hasAdUi();
        const adByDuration = looksLikeAdByDuration(video);

        if (adUi || adByDuration) {
            state.lastAdAt = now;

            if (!settings.fastForward) {
                clickSkipButton();
                return;
            }

            if (!state.active) enterAdMode(video, state);
            clickSkipButton();
        }

        if (!state.active) return;

        const quietFor = state.lastAdAt ? now - state.lastAdAt : Number.POSITIVE_INFINITY;
        const longContentAppeared = Number.isFinite(duration) &&
            duration > CONFIG.adMaxDurationSec &&
            duration >= contentDuration * 0.9;

        if (longContentAppeared || (!adUi && !adByDuration && quietFor >= CONFIG.adHoldMs)) {
            leaveAdMode(video, state);
            return;
        }

        applyFastMode(video);
    }

    function tick() {
        let videos;
        try {
            videos = deepClosestVideos();
        } catch (_) {
            return;
        }

        for (const video of videos) {
            try {
                inspectVideo(video);
            } catch (error) {
                log('ошибка проверки видео:', error);
            }
        }

        try {
            hideAdOverlays();
        } catch (error) {
            log('ошибка скрытия оверлеев:', error);
        }
    }

    function installWatch() {
        let timer = null;
        const schedule = () => {
            if (timer !== null) return;
            timer = setTimeout(() => {
                timer = null;
                tick();
            }, 100);
        };

        const startObservers = () => {
            const attach = (node) => {
                if (!node) return;
                try {
                    // Плеер VK создаёт Shadow DOM позже, поэтому наблюдаем и за ним.
                    const observer = new MutationObserver(schedule);
                    observer.observe(node, {
                        childList: true,
                        subtree: true,
                        attributes: true,
                        attributeFilter: ['class', 'style', 'hidden', 'aria-hidden']
                    });
                } catch (error) {
                    log('наблюдатель не установлен:', error);
                }
            };

            attach(document.documentElement);

            // Когда плеер появился, ставим наблюдатель и на его теневой корень.
            const watchPlayer = () => {
                const host = document.querySelector('vk-video-player, .shadow-root-container');
                if (host && host.shadowRoot) {
                    attach(host.shadowRoot);
                    return true;
                }
                return false;
            };
            if (!watchPlayer()) {
                const timer2 = setInterval(() => {
                    if (watchPlayer()) clearInterval(timer2);
                }, 500);
                setTimeout(() => clearInterval(timer2), 30000);
            }

            document.addEventListener('play', schedule, true);
            document.addEventListener('pause', schedule, true);
            document.addEventListener('loadedmetadata', schedule, true);
        };

        if (document.documentElement) {
            startObservers();
        } else {
            document.addEventListener('DOMContentLoaded', startObservers, { once: true });
        }

        setInterval(tick, CONFIG.tickMs);
        setTimeout(schedule, 300);
    }

    // ---------------------------------------------------------------------
    // Инициализация.
    // ---------------------------------------------------------------------

    installWatch();

    try {
        Object.defineProperty(window, '__AD_SKIP_VK__', {
            configurable: true,
            value: {
                version: '1.2.0',
                settings: () => Object.assign({}, settings),
                stats: () => Object.assign({}, stats),
                runCheck: tick,
                contentDuration: () => contentDuration
            }
        });
    } catch (_) {
        // Диагностический объект необязателен.
    }

    log(`подключён (VK${IS_TOP_FRAME ? '' : ', iframe'})`);
})();