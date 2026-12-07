/**
 * ===================================================================
 * Anonymous Visitor Tracking Script — tracker.js
 * ===================================================================
 * - 100% Privacy-friendly: NO personal data, NO IP addresses, NO fingerprinting.
 * - Non-blocking: Executes during idle time via requestIdleCallback.
 * - Pre-aggregates daily, monthly, yearly, and all-time counters using Firestore batches.
 * - Real-time live presence heartbeat every 15 seconds.
 */

import { db, auth } from './firebase-config.js';
import { 
  doc, 
  writeBatch, 
  increment, 
  serverTimestamp, 
  deleteDoc, 
  setDoc,
  updateDoc
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

(function initTracker() {
  'use strict';

  // 1. Bot Detection: Ignore automated scrapers and crawlers
  const isBot = /bot|crawl|spider|slurp|facebookexternalhit|bingbot|googlebot|baiduspider|yandex|headless|lighthouse/i.test(navigator.userAgent);
  if (isBot) return;

  // 2. Ignore Admin Visits: If an admin session is active, don't count their own traffic
  try {
    if (localStorage.getItem('adminToken')) {
      return; // Skip tracking for admin
    }
  } catch (e) { /* ignore storage errors */ }

  // 3. IST (Asia/Kolkata) Date & Time Helpers
  function getISTInfo() {
    try {
      const formatter = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        hour12: false
      });
      const parts = formatter.formatToParts(new Date());
      let y = '', m = '', d = '', h = '0';
      for (const p of parts) {
        if (p.type === 'year') y = p.value;
        if (p.type === 'month') m = p.value;
        if (p.type === 'day') d = p.value;
        if (p.type === 'hour') h = String(parseInt(p.value, 10));
      }
      return {
        dateStr: `${y}-${m}-${d}`,      // e.g. 2026-10-28
        monthStr: `${y}-${m}`,           // e.g. 2026-10
        yearStr: `${y}`,                 // e.g. 2026
        hourStr: h                       // '0' through '23'
      };
    } catch (e) {
      const now = new Date();
      const y = now.getFullYear();
      const m = String(now.getMonth() + 1).padStart(2, '0');
      const d = String(now.getDate()).padStart(2, '0');
      return {
        dateStr: `${y}-${m}-${d}`,
        monthStr: `${y}-${m}`,
        yearStr: `${y}`,
        hourStr: String(now.getHours())
      };
    }
  }

  // 4. Anonymous Unique Visitor Identifier
  function getAnonymousVisitorId() {
    let vid = localStorage.getItem('gg_anon_vid');
    let isNew = false;
    if (!vid) {
      isNew = true;
      if (crypto && crypto.randomUUID) {
        vid = crypto.randomUUID();
      } else {
        vid = 'v_' + Math.random().toString(36).substring(2, 11) + Date.now().toString(36);
      }
      localStorage.setItem('gg_anon_vid', vid);
    }
    return { vid, isNew };
  }

  // 5. Device Classification
  function getDeviceType() {
    const ua = navigator.userAgent.toLowerCase();
    const w = window.innerWidth;
    if (/(ipad|tablet|(android(?!.*mobile)))/i.test(ua) || (w >= 768 && w <= 1024)) {
      return 'tablet';
    }
    if (/(mobile|iphone|ipod|android.*mobile|blackberry|iemobile)/i.test(ua) || w < 768) {
      return 'mobile';
    }
    return 'desktop';
  }

  // 6. Traffic Source Classifier (Referrer & UTM)
  function getTrafficSource() {
    try {
      const params = new URLSearchParams(window.location.search);
      const utm = (params.get('utm_source') || '').toLowerCase();
      const ref = (document.referrer || '').toLowerCase();

      if (utm.includes('youtube') || ref.includes('youtube.com') || ref.includes('youtu.be')) {
        return 'youtube';
      }
      if (utm.includes('instagram') || ref.includes('instagram.com') || ref.includes('ig.me')) {
        return 'instagram';
      }
      if (utm.includes('google') || ref.includes('google.')) {
        return 'google';
      }
      if (!ref && !utm) {
        return 'direct';
      }
      return 'other';
    } catch (e) {
      return 'direct';
    }
  }

  // 7. Sanitize Firestore nested field keys (cannot contain . / [ ] * ~ ` \s)
  function sanitizeKey(str) {
    if (!str) return 'unknown';
    return String(str).toLowerCase().trim().replace(/[^a-z0-9_-]/g, '_').substring(0, 80);
  }

  // 8. Clean Page Key
  function getPageKey() {
    let path = window.location.pathname.replace(/^\/|\/$/g, '');
    if (!path || path === 'index.html') return 'home';
    path = path.replace(/\.html$/, '');
    return sanitizeKey(path);
  }

  // 9. Gadget Info from body dataset or meta tag
  function getGadgetInfo() {
    const body = document.body;
    let gadgetId = body?.dataset?.gadgetId;
    let gadgetName = body?.dataset?.gadgetName;

    if (!gadgetId) {
      const metaId = document.querySelector('meta[name="gadget-id"]');
      if (metaId) gadgetId = metaId.getAttribute('content');
    }
    if (!gadgetName) {
      const metaName = document.querySelector('meta[name="gadget-name"]');
      if (metaName) gadgetName = metaName.getAttribute('content');
    }
    return {
      id: gadgetId ? sanitizeKey(gadgetId) : null,
      name: gadgetName || (gadgetId ? gadgetId.replace(/[-_]/g, ' ') : null)
    };
  }

  // -------------------------------------------------------------
  // Execution Schedule: Run during browser idle time so main thread is free
  // -------------------------------------------------------------
  const scheduleRun = (fn) => {
    if ('requestIdleCallback' in window) {
      window.requestIdleCallback(() => fn(), { timeout: 3000 });
    } else {
      setTimeout(fn, 1200);
    }
  };

  scheduleRun(async () => {
    try {
      const { vid, isNew } = getAnonymousVisitorId();
      const ist = getISTInfo();
      const device = getDeviceType();
      const source = getTrafficSource();
      const pageKey = getPageKey();
      const gadget = getGadgetInfo();

      // Check unique visitor for today
      const lastVisitDay = localStorage.getItem('gg_visit_day');
      const isUniqueToday = lastVisitDay !== ist.dateStr;
      if (isUniqueToday) {
        localStorage.setItem('gg_visit_day', ist.dateStr);
      }

      // Check Session (30 min inactivity)
      const lastSessionTime = parseInt(sessionStorage.getItem('gg_sess_time') || '0', 10);
      const nowMs = Date.now();
      const isNewSession = !lastSessionTime || (nowMs - lastSessionTime > 30 * 60 * 1000);
      sessionStorage.setItem('gg_sess_time', String(nowMs));

      // -----------------------------------------------------------
      // BATCH COUNTER INCREMENTS: stats_daily, stats_monthly, stats_yearly, stats_total
      // -----------------------------------------------------------
      const dailyRef = doc(db, 'stats_daily', ist.dateStr);
      const monthlyRef = doc(db, 'stats_monthly', ist.monthStr);
      const yearlyRef = doc(db, 'stats_yearly', ist.yearStr);
      const totalRef = doc(db, 'stats_total', 'all_time');

      const batch = writeBatch(db);

      // Payload builder for increments
      const buildIncrementPayload = (isDay) => {
        const payload = {
          pageViews: increment(1),
          totalTimeSeconds: increment(0),
          [`sources.${source}`]: increment(1),
          [`devices.${device}`]: increment(1),
          [`pages.${pageKey}`]: increment(1),
          updatedAt: serverTimestamp()
        };

        if (isDay) {
          payload.date = ist.dateStr;
          payload[`hours.${ist.hourStr}`]: increment(1);
        }

        if (isUniqueToday) {
          payload.uniqueVisitors = increment(1);
          if (isNew) {
            payload.newVisitors = increment(1);
          } else {
            payload.returningVisitors = increment(1);
          }
        }

        if (isNewSession) {
          payload.sessions = increment(1);
        }

        if (gadget.id) {
          payload[`gadgets.${gadget.id}`] = increment(1);
        }

        return payload;
      };

      // Set/update daily, monthly, yearly, total documents
      batch.set(dailyRef, buildIncrementPayload(true), { merge: true });
      batch.set(monthlyRef, buildIncrementPayload(false), { merge: true });
      batch.set(yearlyRef, buildIncrementPayload(false), { merge: true });
      batch.set(totalRef, buildIncrementPayload(false), { merge: true });

      await batch.commit().catch(err => {
        console.warn('Anonymous tracker notice:', err.message);
      });

      // -----------------------------------------------------------
      // REAL-TIME PRESENCE (Heartbeat every 15 seconds)
      // -----------------------------------------------------------
      const presenceRef = doc(db, 'presence', vid);
      const pageTitle = (document.title || pageKey).substring(0, 150);

      const updatePresence = async () => {
        try {
          if (document.visibilityState === 'visible') {
            await setDoc(presenceRef, {
              lastSeen: serverTimestamp(),
              page: pageTitle,
              device: device
            }, { merge: true });
          }
        } catch (e) { /* ignore network blips */ }
      };

      // Immediate heartbeat
      updatePresence();

      // Recurring heartbeat every 15s
      const heartbeatInterval = setInterval(updatePresence, 15000);

      // Clean up presence on unload / pagehide
      const removePresence = () => {
        try {
          clearInterval(heartbeatInterval);
          deleteDoc(presenceRef).catch(() => {});
        } catch (e) {}
      };

      window.addEventListener('pagehide', removePresence);
      window.addEventListener('beforeunload', removePresence);

      // -----------------------------------------------------------
      // TIME SPENT ON PAGE (Page Visibility API)
      // -----------------------------------------------------------
      let visibleStartTime = document.visibilityState === 'visible' ? Date.now() : null;
      let accumulatedTimeSeconds = 0;

      const recordVisibleTime = () => {
        if (visibleStartTime) {
          const elapsed = Math.round((Date.now() - visibleStartTime) / 1000);
          if (elapsed > 0 && elapsed < 3600) { // cap at 1 hour per continuous interval
            accumulatedTimeSeconds += elapsed;
          }
          visibleStartTime = null;
        }
      };

      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') {
          recordVisibleTime();
          flushBufferedData();
        } else if (document.visibilityState === 'visible') {
          visibleStartTime = Date.now();
        }
      });

      // -----------------------------------------------------------
      // CLICK TRACKING BUFFER (Flushed every 5s or on hide)
      // -----------------------------------------------------------
      const clickBuffer = {
        buy: 0,
        youtube: 0,
        instagram: 0,
        contact: 0,
        newsletter: 0
      };

      // Detect click intent via data-track or href patterns
      document.addEventListener('click', (e) => {
        try {
          const target = e.target.closest('[data-track], a, button');
          if (!target) return;

          let category = target.getAttribute('data-track');

          // Fallback auto-detection based on link target
          if (!category) {
            const href = (target.getAttribute('href') || '').toLowerCase();
            if (href.includes('amazon') || href.includes('flipkart') || href.includes('buy') || href.includes('checkout') || target.classList.contains('btn-buy')) {
              category = 'buy';
            } else if (href.includes('youtube.com') || href.includes('youtu.be')) {
              category = 'youtube';
            } else if (href.includes('instagram.com')) {
              category = 'instagram';
            } else if (href.startsWith('mailto:') || href.startsWith('tel:') || href.includes('contact.html') || href.includes('wa.me')) {
              category = 'contact';
            } else if (href.includes('newsletter') || target.id === 'newsletterSubmitBtn') {
              category = 'newsletter';
            }
          }

          if (category && clickBuffer[category] !== undefined) {
            clickBuffer[category]++;
          }
        } catch (err) {}
      }, { capture: true, passive: true });

      // Flush buffered clicks and time spent to Firestore
      async function flushBufferedData() {
        try {
          recordVisibleTime();

          const hasClicks = Object.values(clickBuffer).some(v => v > 0);
          const hasTime = accumulatedTimeSeconds > 0;

          if (!hasClicks && !hasTime) return;

          const timeToFlush = accumulatedTimeSeconds;
          const clicksToFlush = { ...clickBuffer };

          // Reset buffers immediately
          accumulatedTimeSeconds = 0;
          for (const k of Object.keys(clickBuffer)) {
            clickBuffer[k] = 0;
          }

          const flushBatch = writeBatch(db);
          const updateObj = { updatedAt: serverTimestamp() };

          if (hasTime) {
            updateObj.totalTimeSeconds = increment(timeToFlush);
          }

          for (const [key, count] of Object.entries(clicksToFlush)) {
            if (count > 0) {
              updateObj[`clicks.${key}`] = increment(count);
            }
          }

          flushBatch.set(dailyRef, updateObj, { merge: true });
          flushBatch.set(monthlyRef, updateObj, { merge: true });
          flushBatch.set(yearlyRef, updateObj, { merge: true });
          flushBatch.set(totalRef, updateObj, { merge: true });

          await flushBatch.commit().catch(() => {});
        } catch (e) {}
      }

      // Flush clicks every 5 seconds
      setInterval(flushBufferedData, 5000);

    } catch (globalErr) {
      // Fail silently: tracker must never break public site operations
      console.warn('Tracker non-fatal error:', globalErr.message);
    }
  });
})();
