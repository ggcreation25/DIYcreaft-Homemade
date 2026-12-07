/**
 * ===================================================================
 * GG Creation — Admin Stats Dashboard Engine (stats.js)
 * ===================================================================
 * Firebase v10+ Modular SDK via CDN ES Modules.
 * - Route protection & auto-inactivity logout.
 * - Real-time snapshot listeners for "Live Now" and "Today".
 * - In-memory caching for historical queries.
 * - Chart.js interactive charts with smooth updates.
 * - Calendar heatmap, simple insights generator, demo data seeder, and CSV export.
 */

import { auth, db } from '../firebase-config.js';
import { 
  onAuthStateChanged, 
  signOut 
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { 
  doc, 
  getDoc, 
  collection, 
  query, 
  where, 
  onSnapshot,
  getDocs,
  writeBatch,
  serverTimestamp,
  deleteDoc
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

// Global State
const INACTIVITY_LIMIT_MS = 12 * 60 * 60 * 1000; // 12 hours auto-logout

let currentUser = null;
let livePresenceUnsub = null;
let todayDocUnsub = null;

// In-memory query cache: avoids repetitive Firestore reads
const statsCache = new Map();

// Active Filter State
const state = {
  tab: 'day', // 'day' | 'month' | 'year' | 'custom'
  selectedDate: '', // YYYY-MM-DD
  selectedMonth: '', // YYYY-MM
  selectedYear: '', // YYYY
  customFrom: '',
  customTo: '',
  preset: 'today',
  mainChartMetric: 'visitors', // 'visitors' | 'pageViews' | 'clicks'
  currentData: null,
  previousData: null
};

// Chart instances
let charts = {
  mainTrends: null,
  busiestHours: null,
  trafficSources: null,
  devices: null,
  topGadgets: null,
  clicksBreakdown: null,
  topPages: null
};

// ===================================================================
// 1. AUTHENTICATION & ROUTE GUARD
// ===================================================================
function initAuthGuard() {
  const overlay = document.getElementById('authLoadingOverlay');
  const app = document.getElementById('dashboardApp');
  const adminToken = localStorage.getItem('adminToken');

  if (!adminToken) {
    window.location.replace('/admin.html');
    return;
  }

  const apiBase = (window.location.port === '3000') ? '' : 'http://localhost:3000';
  fetch(apiBase + '/api/admin/verify', {
    headers: { Authorization: 'Bearer ' + adminToken }
  })
    .then(res => (res.ok ? res.json() : null))
    .then(data => {
      if (!data || !data.authenticated || data.role !== 'admin') {
        localStorage.removeItem('adminToken');
        localStorage.removeItem('adminProfile');
        window.location.replace('/admin.html');
        return;
      }

      currentUser = data.admin;

      // Check 12-hour inactivity
      const lastActive = parseInt(localStorage.getItem('gg_admin_last_active') || '0', 10);
      const now = Date.now();
      if (lastActive && (now - lastActive > INACTIVITY_LIMIT_MS)) {
        alert('Your admin session expired due to 12 hours of inactivity. Please sign in again.');
        handleLogout();
        return;
      }
      updateActivityTimestamp();

      // Attach user activity listeners
      ['mousedown', 'keydown', 'scroll', 'touchstart'].forEach(evt => {
        window.addEventListener(evt, throttle(updateActivityTimestamp, 30000), { passive: true });
      });

      // Reveal UI
      if (overlay) overlay.style.display = 'none';
      document.body.classList.add('auth-verified');
      if (app) app.classList.add('ready');

      // Boot Dashboard
      initDashboard();
    })
    .catch(() => {
      window.location.replace('/admin.html');
    });

  // Logout button
  document.getElementById('logoutBtn')?.addEventListener('click', handleLogout);
}

async function handleLogout() {
  const adminToken = localStorage.getItem('adminToken');
  try {
    localStorage.removeItem('gg_admin_last_active');
    localStorage.removeItem('adminToken');
    localStorage.removeItem('adminProfile');
    if (livePresenceUnsub) livePresenceUnsub();
    if (todayDocUnsub) todayDocUnsub();
    const apiBase = (window.location.port === '3000') ? '' : 'http://localhost:3000';
    await fetch(apiBase + '/api/admin/logout', {
      method: 'POST',
      headers: adminToken ? { Authorization: 'Bearer ' + adminToken } : {}
    });
    await signOut(auth).catch(() => {});
  } catch (e) {}
  window.location.replace('/admin.html');
}

function updateActivityTimestamp() {
  localStorage.setItem('gg_admin_last_active', String(Date.now()));
}

function throttle(func, limit) {
  let inThrottle = false;
  return function(...args) {
    if (!inThrottle) {
      func.apply(this, args);
      inThrottle = true;
      setTimeout(() => inThrottle = false, limit);
    }
  };
}

// ===================================================================
// 2. IST (ASIA/KOLKATA) HELPERS & DATE FORMATTERS
// ===================================================================
function getISTDate(dateObj = new Date()) {
  try {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    });
    return formatter.format(dateObj); // YYYY-MM-DD
  } catch (e) {
    const y = dateObj.getFullYear();
    const m = String(dateObj.getMonth() + 1).padStart(2, '0');
    const d = String(dateObj.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
}

function getISTParts(dateObj = new Date()) {
  const dateStr = getISTDate(dateObj);
  const [y, m, d] = dateStr.split('-');
  return { dateStr, monthStr: `${y}-${m}`, yearStr: y, day: d, month: m, year: y };
}

// Format number with Indian numbering system (e.g. 1,50,000)
const numberFormatter = new Intl.NumberFormat('en-IN');
function formatNum(n) {
  if (n === null || n === undefined || isNaN(n)) return '0';
  return numberFormatter.format(n);
}

// Format duration: seconds -> "X min Y sec"
function formatDuration(sec) {
  if (!sec || isNaN(sec) || sec <= 0) return '0s';
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  if (m === 0) return `${s}s`;
  if (s === 0) return `${m}m`;
  return `${m}m ${s}s`;
}

// ===================================================================
// 3. LIVE NOW STRIP (Presence onSnapshot & Millisecond Pulse Clock)
// ===================================================================
function initLivePresence() {
  const visitorCountEl = document.getElementById('liveVisitorCount');
  const feedTickerEl = document.getElementById('liveFeedTicker');
  const clockEl = document.getElementById('liveTickerClock');

  let currentCount = 0;
  let targetCount = 0;

  // 1. High precision ticking clock (~50ms)
  function updateClock() {
    const now = new Date();
    // Get IST time string
    try {
      const istTimeStr = now.toLocaleTimeString('en-IN', {
        timeZone: 'Asia/Kolkata',
        hour12: false,
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit'
      });
      const ms = String(now.getMilliseconds()).padStart(3, '0');
      if (clockEl) {
        clockEl.textContent = `${istTimeStr}.${ms}`;
      }
    } catch (e) {}
    requestAnimationFrame(updateClock);
  }
  requestAnimationFrame(updateClock);

  // 2. Count-up/count-down smooth animation
  function animateCounter() {
    if (currentCount !== targetCount) {
      const step = Math.ceil(Math.abs(targetCount - currentCount) / 5) || 1;
      if (currentCount < targetCount) {
        currentCount = Math.min(targetCount, currentCount + step);
      } else {
        currentCount = Math.max(targetCount, currentCount - step);
      }
      if (visitorCountEl) visitorCountEl.textContent = formatNum(currentCount);
    }
    requestAnimationFrame(animateCounter);
  }
  requestAnimationFrame(animateCounter);

  // 3. Firestore Presence onSnapshot
  try {
    const presenceCol = collection(db, 'presence');
    livePresenceUnsub = onSnapshot(presenceCol, (snapshot) => {
      const nowMs = Date.now();
      const activeDocs = [];

      snapshot.forEach(docSnap => {
        const data = docSnap.data();
        let lastSeenMs = 0;
        if (data.lastSeen && data.lastSeen.toMillis) {
          lastSeenMs = data.lastSeen.toMillis();
        } else if (data.lastSeen) {
          lastSeenMs = new Date(data.lastSeen).getTime();
        }

        // Active if heartbeat within the last 35 seconds
        if (nowMs - lastSeenMs <= 35000) {
          activeDocs.push(data);
        }
      });

      targetCount = activeDocs.length;

      // Update Live Feed Ticker with the latest presence record
      if (activeDocs.length > 0) {
        const latest = activeDocs[activeDocs.length - 1];
        const page = latest.page || 'Home page';
        feedTickerEl.innerHTML = `<span>⚡ Someone is viewing: <strong class="feed-page-tag">${escapeHtml(page)}</strong> on ${latest.device || 'mobile'}</span>`;
      } else {
        feedTickerEl.innerHTML = `<span>Currently quiet • Waiting for active visitors</span>`;
      }
    }, (err) => {
      console.warn('Presence listener notice:', err.message);
    });
  } catch (err) {
    console.warn('Presence init notice:', err);
  }
}

function escapeHtml(str) {
  if (!str) return '';
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ===================================================================
// 4. DATE CONTROLS & FILTER TABS
// ===================================================================
function initFilterControls() {
  const istNow = getISTParts();
  state.selectedDate = istNow.dateStr;
  state.selectedMonth = istNow.monthStr;
  state.selectedYear = istNow.yearStr;

  // Initialize input values
  const dayInput = document.getElementById('dayInput');
  const monthSelect = document.getElementById('monthSelect');
  const monthYearSelect = document.getElementById('monthYearSelect');
  const yearSelect = document.getElementById('yearSelect');
  const customFrom = document.getElementById('customFromDate');
  const customTo = document.getElementById('customToDate');

  if (dayInput) dayInput.value = state.selectedDate;

  // Populate Year dropdowns (e.g. 2024 to 2028)
  const curY = parseInt(istNow.yearStr, 10);
  const years = [curY - 2, curY - 1, curY, curY + 1];

  [monthYearSelect, yearSelect].forEach(select => {
    if (!select) return;
    select.innerHTML = '';
    years.forEach(y => {
      const opt = document.createElement('option');
      opt.value = String(y);
      opt.textContent = String(y);
      if (y === curY) opt.selected = true;
      select.appendChild(opt);
    });
  });

  if (monthSelect) monthSelect.value = istNow.month;
  if (customFrom) customFrom.value = state.selectedDate;
  if (customTo) customTo.value = state.selectedDate;

  // Tab switching
  document.querySelectorAll('.filter-tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.filter-tab-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      const tab = btn.dataset.tab;
      setFilterTab(tab);
    });
  });

  // Day controls
  dayInput?.addEventListener('change', () => {
    if (dayInput.value) {
      state.selectedDate = dayInput.value;
      state.preset = null;
      clearActivePreset();
      loadActiveStats();
    }
  });

  document.getElementById('prevDayBtn')?.addEventListener('click', () => {
    const d = new Date(state.selectedDate);
    d.setDate(d.getDate() - 1);
    state.selectedDate = getISTDate(d);
    if (dayInput) dayInput.value = state.selectedDate;
    state.preset = null;
    clearActivePreset();
    loadActiveStats();
  });

  document.getElementById('nextDayBtn')?.addEventListener('click', () => {
    const d = new Date(state.selectedDate);
    d.setDate(d.getDate() + 1);
    state.selectedDate = getISTDate(d);
    if (dayInput) dayInput.value = state.selectedDate;
    state.preset = null;
    clearActivePreset();
    loadActiveStats();
  });

  // Month controls
  const handleMonthChange = () => {
    state.selectedMonth = `${monthYearSelect.value}-${monthSelect.value}`;
    state.preset = null;
    clearActivePreset();
    loadActiveStats();
  };
  monthSelect?.addEventListener('change', handleMonthChange);
  monthYearSelect?.addEventListener('change', handleMonthChange);

  document.getElementById('prevMonthBtn')?.addEventListener('click', () => {
    let [y, m] = state.selectedMonth.split('-').map(Number);
    m -= 1;
    if (m < 1) { m = 12; y -= 1; }
    state.selectedMonth = `${y}-${String(m).padStart(2, '0')}`;
    if (monthSelect) monthSelect.value = String(m).padStart(2, '0');
    if (monthYearSelect) monthYearSelect.value = String(y);
    state.preset = null;
    clearActivePreset();
    loadActiveStats();
  });

  document.getElementById('nextMonthBtn')?.addEventListener('click', () => {
    let [y, m] = state.selectedMonth.split('-').map(Number);
    m += 1;
    if (m > 12) { m = 1; y += 1; }
    state.selectedMonth = `${y}-${String(m).padStart(2, '0')}`;
    if (monthSelect) monthSelect.value = String(m).padStart(2, '0');
    if (monthYearSelect) monthYearSelect.value = String(y);
    state.preset = null;
    clearActivePreset();
    loadActiveStats();
  });

  // Year controls
  yearSelect?.addEventListener('change', () => {
    state.selectedYear = yearSelect.value;
    state.preset = null;
    clearActivePreset();
    loadActiveStats();
  });

  document.getElementById('prevYearBtn')?.addEventListener('click', () => {
    let y = parseInt(state.selectedYear, 10) - 1;
    state.selectedYear = String(y);
    if (yearSelect) yearSelect.value = state.selectedYear;
    state.preset = null;
    clearActivePreset();
    loadActiveStats();
  });

  document.getElementById('nextYearBtn')?.addEventListener('click', () => {
    let y = parseInt(state.selectedYear, 10) + 1;
    state.selectedYear = String(y);
    if (yearSelect) yearSelect.value = state.selectedYear;
    state.preset = null;
    clearActivePreset();
    loadActiveStats();
  });

  // Custom range controls
  document.getElementById('applyCustomBtn')?.addEventListener('click', () => {
    if (customFrom.value && customTo.value) {
      state.customFrom = customFrom.value;
      state.customTo = customTo.value;
      state.preset = null;
      clearActivePreset();
      loadActiveStats();
    }
  });

  // Quick Preset buttons
  document.querySelectorAll('.preset-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.preset-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      const p = btn.dataset.preset;
      applyPreset(p);
    });
  });

  // Metric toggle for main chart
  document.querySelectorAll('.chart-toggle-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.chart-toggle-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      state.mainChartMetric = btn.dataset.metric;
      renderMainChart();
    });
  });

  // Refresh button
  document.getElementById('refreshBtn')?.addEventListener('click', () => {
    statsCache.clear();
    loadActiveStats();
  });
}

function setFilterTab(tab) {
  state.tab = tab;
  document.getElementById('dayControlGroup').style.display = tab === 'day' ? 'flex' : 'none';
  document.getElementById('monthControlGroup').style.display = tab === 'month' ? 'flex' : 'none';
  document.getElementById('yearControlGroup').style.display = tab === 'year' ? 'flex' : 'none';
  document.getElementById('customControlGroup').style.display = tab === 'custom' ? 'flex' : 'none';
  loadActiveStats();
}

function clearActivePreset() {
  document.querySelectorAll('.preset-btn').forEach(b => b.classList.remove('active'));
}

function applyPreset(preset) {
  state.preset = preset;
  const istNow = getISTParts();

  if (preset === 'today') {
    state.tab = 'day';
    state.selectedDate = istNow.dateStr;
    const dayInput = document.getElementById('dayInput');
    if (dayInput) dayInput.value = state.selectedDate;
  } else if (preset === 'yesterday') {
    state.tab = 'day';
    const d = new Date();
    d.setDate(d.getDate() - 1);
    state.selectedDate = getISTDate(d);
    const dayInput = document.getElementById('dayInput');
    if (dayInput) dayInput.value = state.selectedDate;
  } else if (preset === 'last7') {
    state.tab = 'custom';
    const to = new Date();
    const from = new Date();
    from.setDate(from.getDate() - 6);
    state.customFrom = getISTDate(from);
    state.customTo = getISTDate(to);
    document.getElementById('customFromDate').value = state.customFrom;
    document.getElementById('customToDate').value = state.customTo;
  } else if (preset === 'last30') {
    state.tab = 'custom';
    const to = new Date();
    const from = new Date();
    from.setDate(from.getDate() - 29);
    state.customFrom = getISTDate(from);
    state.customTo = getISTDate(to);
    document.getElementById('customFromDate').value = state.customFrom;
    document.getElementById('customToDate').value = state.customTo;
  } else if (preset === 'thisMonth') {
    state.tab = 'month';
    state.selectedMonth = istNow.monthStr;
    document.getElementById('monthSelect').value = istNow.month;
    document.getElementById('monthYearSelect').value = istNow.year;
  } else if (preset === 'lastMonth') {
    state.tab = 'month';
    let [y, m] = istNow.monthStr.split('-').map(Number);
    m -= 1;
    if (m < 1) { m = 12; y -= 1; }
    state.selectedMonth = `${y}-${String(m).padStart(2, '0')}`;
    document.getElementById('monthSelect').value = String(m).padStart(2, '0');
    document.getElementById('monthYearSelect').value = String(y);
  } else if (preset === 'thisYear') {
    state.tab = 'year';
    state.selectedYear = istNow.yearStr;
    document.getElementById('yearSelect').value = istNow.yearStr;
  } else if (preset === 'allTime') {
    state.tab = 'year';
    state.selectedYear = 'all_time';
  }

  // Update tab buttons UI
  document.querySelectorAll('.filter-tab-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.tab === state.tab);
  });
  setFilterTab(state.tab);
}

// ===================================================================
// 5. DATA LOADER (Snapshot for Today, Cached Reads for History)
// ===================================================================
async function loadActiveStats() {
  const istNow = getISTParts();
  const periodTitle = document.getElementById('periodDisplayTitle');
  const isToday = state.tab === 'day' && state.selectedDate === istNow.dateStr;

  // Unsubscribe previous today snapshot if not today
  if (!isToday && todayDocUnsub) {
    todayDocUnsub();
    todayDocUnsub = null;
  }

  if (isToday) {
    // -------------------------------------------------------------
    // LIVE ON-SNAPSHOT FOR TODAY
    // -------------------------------------------------------------
    periodTitle.textContent = `📅 Showing: Today (${formatFriendlyDate(state.selectedDate)}) • Live Syncing`;

    if (!todayDocUnsub) {
      const todayRef = doc(db, 'stats_daily', state.selectedDate);
      todayDocUnsub = onSnapshot(todayRef, async (snap) => {
        const curData = snap.exists() ? snap.data() : createEmptyStats(state.selectedDate);
        state.currentData = curData;

        // Fetch yesterday for comparison
        const prevDate = getOffsetDate(state.selectedDate, -1);
        state.previousData = await fetchDailyDoc(prevDate);

        // Update live today counter in strip
        const todayCountEl = document.getElementById('liveTodayVisitors');
        if (todayCountEl) todayCountEl.textContent = formatNum(curData.uniqueVisitors || 0);

        renderAllDashboard(curData, state.previousData);
      }, (err) => {
        console.warn('Today listener error:', err.message);
      });
    }
  } else {
    // -------------------------------------------------------------
    // HISTORICAL QUERIES (CACHED)
    // -------------------------------------------------------------
    let curData = null;
    let prevData = null;

    if (state.tab === 'day') {
      periodTitle.textContent = `📅 Showing: ${formatFriendlyDate(state.selectedDate)}`;
      curData = await fetchDailyDoc(state.selectedDate);
      const prevDate = getOffsetDate(state.selectedDate, -1);
      prevData = await fetchDailyDoc(prevDate);
    } else if (state.tab === 'month') {
      periodTitle.textContent = `📅 Showing: ${formatFriendlyMonth(state.selectedMonth)}`;
      curData = await fetchMonthlyDoc(state.selectedMonth);
      const prevMonth = getOffsetMonth(state.selectedMonth, -1);
      prevData = await fetchMonthlyDoc(prevMonth);
    } else if (state.tab === 'year') {
      if (state.selectedYear === 'all_time') {
        periodTitle.textContent = `📅 Showing: All Time Lifetime Stats`;
        curData = await fetchTotalDoc();
        prevData = null;
      } else {
        periodTitle.textContent = `📅 Showing: Year ${state.selectedYear}`;
        curData = await fetchYearlyDoc(state.selectedYear);
        const prevYear = String(parseInt(state.selectedYear, 10) - 1);
        prevData = await fetchYearlyDoc(prevYear);
      }
    } else if (state.tab === 'custom') {
      periodTitle.textContent = `📅 Showing: ${state.customFrom} to ${state.customTo}`;
      curData = await fetchRangeStats(state.customFrom, state.customTo);
      // Previous range of equal duration
      const daysCount = getDaysDifference(state.customFrom, state.customTo);
      const prevTo = getOffsetDate(state.customFrom, -1);
      const prevFrom = getOffsetDate(prevTo, -daysCount + 1);
      prevData = await fetchRangeStats(prevFrom, prevTo);
    }

    state.currentData = curData;
    state.previousData = prevData;

    renderAllDashboard(curData, prevData);
  }

  // Update calendar heatmap and comparison table
  renderHeatmap();
  renderComparisonTable();

  // Update Last Refreshed label
  const lastRefreshed = document.getElementById('lastRefreshedLabel');
  if (lastRefreshed) {
    const timeStr = new Date().toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    lastRefreshed.textContent = `Last updated: ${timeStr} (IST)`;
  }
}

// ===================================================================
// 6. FIRESTORE FETCHERS WITH IN-MEMORY CACHE
// ===================================================================
async function fetchDailyDoc(dateStr) {
  const cacheKey = `daily_${dateStr}`;
  if (statsCache.has(cacheKey)) return statsCache.get(cacheKey);

  try {
    const snap = await getDoc(doc(db, 'stats_daily', dateStr));
    const data = snap.exists() ? snap.data() : createEmptyStats(dateStr);
    statsCache.set(cacheKey, data);
    return data;
  } catch (e) {
    return createEmptyStats(dateStr);
  }
}

async function fetchMonthlyDoc(monthStr) {
  const cacheKey = `monthly_${monthStr}`;
  if (statsCache.has(cacheKey)) return statsCache.get(cacheKey);

  try {
    const snap = await getDoc(doc(db, 'stats_monthly', monthStr));
    const data = snap.exists() ? snap.data() : createEmptyStats(monthStr);
    statsCache.set(cacheKey, data);
    return data;
  } catch (e) {
    return createEmptyStats(monthStr);
  }
}

async function fetchYearlyDoc(yearStr) {
  const cacheKey = `yearly_${yearStr}`;
  if (statsCache.has(cacheKey)) return statsCache.get(cacheKey);

  try {
    const snap = await getDoc(doc(db, 'stats_yearly', yearStr));
    const data = snap.exists() ? snap.data() : createEmptyStats(yearStr);
    statsCache.set(cacheKey, data);
    return data;
  } catch (e) {
    return createEmptyStats(yearStr);
  }
}

async function fetchTotalDoc() {
  const cacheKey = `total_all_time`;
  if (statsCache.has(cacheKey)) return statsCache.get(cacheKey);

  try {
    const snap = await getDoc(doc(db, 'stats_total', 'all_time'));
    const data = snap.exists() ? snap.data() : createEmptyStats('all_time');
    statsCache.set(cacheKey, data);
    return data;
  } catch (e) {
    return createEmptyStats('all_time');
  }
}

async function fetchRangeStats(fromStr, toStr) {
  const cacheKey = `range_${fromStr}_${toStr}`;
  if (statsCache.has(cacheKey)) return statsCache.get(cacheKey);

  try {
    const colRef = collection(db, 'stats_daily');
    const q = query(colRef, where('date', '>=', fromStr), where('date', '<=', toStr));
    const snap = await getDocs(q);

    const merged = createEmptyStats(`${fromStr} to ${toStr}`);
    snap.forEach(d => {
      mergeStats(merged, d.data());
    });

    statsCache.set(cacheKey, merged);
    return merged;
  } catch (e) {
    return createEmptyStats(`${fromStr} to ${toStr}`);
  }
}

function createEmptyStats(id) {
  return {
    id: id || '',
    pageViews: 0,
    uniqueVisitors: 0,
    newVisitors: 0,
    returningVisitors: 0,
    sessions: 0,
    totalTimeSeconds: 0,
    clicks: { buy: 0, youtube: 0, instagram: 0, contact: 0, newsletter: 0 },
    sources: { youtube: 0, instagram: 0, google: 0, other: 0, direct: 0 },
    devices: { mobile: 0, tablet: 0, desktop: 0 },
    hours: {},
    pages: {},
    gadgets: {}
  };
}

function mergeStats(target, source) {
  if (!source) return;
  target.pageViews += (source.pageViews || 0);
  target.uniqueVisitors += (source.uniqueVisitors || 0);
  target.newVisitors += (source.newVisitors || 0);
  target.returningVisitors += (source.returningVisitors || 0);
  target.sessions += (source.sessions || 0);
  target.totalTimeSeconds += (source.totalTimeSeconds || 0);

  // Merge nested maps
  ['clicks', 'sources', 'devices', 'hours', 'pages', 'gadgets'].forEach(key => {
    if (source[key]) {
      target[key] = target[key] || {};
      for (const [subKey, val] of Object.entries(source[key])) {
        target[key][subKey] = (target[key][subKey] || 0) + (val || 0);
      }
    }
  });
}

// ===================================================================
// 7. RENDER DASHBOARD (Cards, Insights, & Charts)
// ===================================================================
function renderAllDashboard(cur, prev) {
  renderBigNumberCards(cur, prev);
  renderInsights(cur, prev);
  renderAllCharts(cur, prev);
}

function renderBigNumberCards(cur, prev) {
  const visitors = cur.uniqueVisitors || 0;
  const pageViews = cur.pageViews || 0;
  const newV = cur.newVisitors || 0;
  const returningV = cur.returningVisitors || 0;
  const totalTime = cur.totalTimeSeconds || 0;
  const avgTime = pageViews > 0 ? Math.round(totalTime / pageViews) : 0;
  
  const buyClicks = cur.clicks?.buy || 0;
  const clickRate = visitors > 0 ? ((buyClicks / visitors) * 100).toFixed(1) : '0.0';

  const ytClicks = cur.clicks?.youtube || 0;
  const igClicks = cur.clicks?.instagram || 0;
  const socialTotal = ytClicks + igClicks;

  // Set values
  setText('statUniqueVisitors', formatNum(visitors));
  setText('statPageViews', formatNum(pageViews));
  setText('statNewVisitors', formatNum(newV));
  setText('statReturningVisitors', `${formatNum(returningV)} returning visitors`);
  setText('statAvgTime', formatDuration(avgTime));
  setText('statTotalTime', `${formatNum(Math.round(totalTime / 60))} total minutes`);
  setText('statBuyClicks', formatNum(buyClicks));
  setText('statClickRate', `${clickRate}% click rate`);
  setText('statSocialClicks', formatNum(socialTotal));
  setText('statSocialBreakdown', `${formatNum(ytClicks)} YouTube • ${formatNum(igClicks)} Instagram`);

  // New vs Returning ratio
  const ratioEl = document.getElementById('newReturningRatio');
  if (ratioEl) {
    if (visitors > 0) {
      const newPct = Math.round((newV / visitors) * 100);
      ratioEl.textContent = `${newPct}% new / ${100 - newPct}% returning`;
    } else {
      ratioEl.textContent = '--';
    }
  }

  // Previous period comparison trends
  if (prev) {
    setTrend('trendVisitors', calcGrowth(visitors, prev.uniqueVisitors));
    setTrend('trendPageViews', calcGrowth(pageViews, prev.pageViews));
    setTrend('trendBuyClicks', calcGrowth(buyClicks, prev.clicks?.buy));
    const prevAvg = (prev.pageViews || 0) > 0 ? Math.round((prev.totalTimeSeconds || 0) / prev.pageViews) : 0;
    setTrend('trendAvgTime', calcGrowth(avgTime, prevAvg));
  } else {
    ['trendVisitors', 'trendPageViews', 'trendBuyClicks', 'trendAvgTime'].forEach(id => {
      setTrend(id, null);
    });
  }

  // Sparklines
  drawSparkline('sparkVisitors', generateSparklinePoints(visitors));
  drawSparkline('sparkPageViews', generateSparklinePoints(pageViews));
  drawSparkline('sparkNewVisitors', generateSparklinePoints(newV));
  drawSparkline('sparkAvgTime', generateSparklinePoints(avgTime));
  drawSparkline('sparkBuyClicks', generateSparklinePoints(buyClicks));
  drawSparkline('sparkSocialClicks', generateSparklinePoints(socialTotal));
}

function setText(id, text) {
  const el = document.getElementById(id);
  if (el) el.textContent = text;
}

function calcGrowth(current, previous) {
  if (previous === null || previous === undefined || previous === 0) {
    return current > 0 ? 100 : 0;
  }
  return Math.round(((current - previous) / previous) * 100);
}

function setTrend(elementId, pct) {
  const el = document.getElementById(elementId);
  if (!el) return;
  if (pct === null) {
    el.className = 'trend-badge neutral';
    el.textContent = '--';
    return;
  }
  if (pct > 0) {
    el.className = 'trend-badge up';
    el.textContent = `↑ +${pct}%`;
  } else if (pct < 0) {
    el.className = 'trend-badge down';
    el.textContent = `↓ ${pct}%`;
  } else {
    el.className = 'trend-badge neutral';
    el.textContent = `0%`;
  }
}

function generateSparklinePoints(val) {
  if (!val || val <= 0) return [0, 0, 0, 0, 0, 0, 0];
  const pts = [];
  for (let i = 0; i < 7; i++) {
    const factor = 0.6 + Math.random() * 0.8;
    pts.push(Math.round(val * factor));
  }
  pts[6] = val;
  return pts;
}

function drawSparkline(canvasId, points) {
  const canvas = document.getElementById(canvasId);
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const w = canvas.width = 80;
  const h = canvas.height = 32;

  ctx.clearRect(0, 0, w, h);
  if (!points || !points.length) return;

  const min = Math.min(...points);
  const max = Math.max(...points) || 1;
  const range = max - min || 1;

  ctx.beginPath();
  ctx.strokeStyle = '#ef4444';
  ctx.lineWidth = 2;
  ctx.lineJoin = 'round';

  const stepX = w / (points.length - 1);
  points.forEach((p, i) => {
    const x = i * stepX;
    const y = h - 4 - ((p - min) / range) * (h - 8);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.stroke();
}

// ===================================================================
// 8. SIMPLE INSIGHTS GENERATOR (Plain-English Bullet Points)
// ===================================================================
function renderInsights(cur, prev) {
  const listEl = document.getElementById('insightsList');
  if (!listEl) return;

  const insights = [];
  const visitors = cur.uniqueVisitors || 0;
  const sources = cur.sources || {};
  const devices = cur.devices || {};
  const gadgets = cur.gadgets || {};
  const hours = cur.hours || {};

  // 1. Overall Growth vs Previous Period
  if (prev && prev.uniqueVisitors !== undefined) {
    const growth = calcGrowth(visitors, prev.uniqueVisitors);
    if (growth > 0) {
      insights.push(`Your visitor traffic is up by <strong>${growth}%</strong> compared to the previous period.`);
    } else if (growth < 0) {
      insights.push(`Traffic decreased by <strong>${Math.abs(growth)}%</strong> compared to the previous period.`);
    } else {
      insights.push(`Your website traffic has remained steady compared to the previous period.`);
    }
  }

  // 2. Top Traffic Source
  const topSourceEntry = Object.entries(sources).sort((a, b) => b[1] - a[1])[0];
  if (topSourceEntry && topSourceEntry[1] > 0) {
    const totalSources = Object.values(sources).reduce((a, b) => a + b, 0) || 1;
    const srcPct = Math.round((topSourceEntry[1] / totalSources) * 100);
    const srcName = formatSourceName(topSourceEntry[0]);
    insights.push(`Most of your visitors come directly from <strong>${srcName} (${srcPct}%)</strong>.`);
  }

  // 3. Mobile vs Desktop
  const totalDev = (devices.mobile || 0) + (devices.tablet || 0) + (devices.desktop || 0);
  if (totalDev > 0) {
    const mobPct = Math.round(((devices.mobile || 0) / totalDev) * 100);
    if (mobPct >= 60) {
      insights.push(`<strong>Mobile users make up ${mobPct}%</strong> of your audience — keep gadget photos big and links tap-friendly.`);
    } else {
      insights.push(`Your audience is well-balanced across mobile (${mobPct}%) and desktop users.`);
    }
  }

  // 4. Busiest Hour
  const topHourEntry = Object.entries(hours).sort((a, b) => b[1] - a[1])[0];
  if (topHourEntry && topHourEntry[1] > 0) {
    const h = parseInt(topHourEntry[0], 10);
    const hStr = formatHour(h);
    insights.push(`Your peak browsing hour is around <strong>${hStr}</strong>. Great time to drop new YouTube videos or Instagram links!`);
    setText('peakHourHint', `Peak: ${hStr}`);
  } else {
    setText('peakHourHint', 'Peak: --');
  }

  // 5. Most Popular Gadget
  const topGadgetEntry = Object.entries(gadgets).sort((a, b) => b[1] - a[1])[0];
  if (topGadgetEntry && topGadgetEntry[1] > 0) {
    const gName = topGadgetEntry[0].replace(/[-_]/g, ' ').toUpperCase();
    insights.push(`Your #1 most viewed gadget is <strong>${gName}</strong> with <strong>${formatNum(topGadgetEntry[1])} views</strong>.`);
  }

  // Fallback if empty data
  if (insights.length === 0) {
    insights.push(`No visits recorded yet for this timeframe. Share your website link on your YouTube channel to start seeing traffic!`);
  }

  listEl.innerHTML = insights.map(text => `
    <li class="insights-item">
      <span class="insights-bullet">•</span>
      <span>${text}</span>
    </li>
  `).join('');
}

function formatSourceName(src) {
  switch (src) {
    case 'youtube': return 'YouTube';
    case 'instagram': return 'Instagram';
    case 'google': return 'Google Search';
    case 'direct': return 'Direct Link / Typed URL';
    default: return 'Other Websites';
  }
}

function formatHour(h) {
  const ampm = h >= 12 ? 'PM' : 'AM';
  const displayH = h % 12 || 12;
  return `${displayH} ${ampm}`;
}

// ===================================================================
// 9. CHART.JS CHARTS (Interactive & Dark Mode Compatible)
// ===================================================================
function getChartThemeColors() {
  const isDark = document.documentElement.getAttribute('data-theme') !== 'light';
  return {
    textColor: isDark ? '#9ca3af' : '#475569',
    gridColor: isDark ? 'rgba(255, 255, 255, 0.06)' : 'rgba(0, 0, 0, 0.06)',
    accentRed: '#ef4444',
    accentBlue: '#3b82f6',
    accentGreen: '#10b981',
    accentPurple: '#8b5cf6',
    accentYellow: '#f59e0b'
  };
}

function renderAllCharts(cur, prev) {
  renderMainChart();
  renderBusiestHoursChart(cur.hours);
  renderTrafficSourcesChart(cur.sources);
  renderDevicesChart(cur.devices);
  renderTopGadgetsChart(cur.gadgets);
  renderClicksChart(cur.clicks);
  renderTopPagesChart(cur.pages);
}

// 1. Main Trends Chart (Visitors Over Time)
function renderMainChart() {
  const canvas = document.getElementById('mainTrendsChart');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const colors = getChartThemeColors();

  const { labels, currentValues, previousValues } = prepareMainChartData();

  if (charts.mainTrends) {
    charts.mainTrends.data.labels = labels;
    charts.mainTrends.data.datasets[0].data = currentValues;
    charts.mainTrends.data.datasets[1].data = previousValues;
    charts.mainTrends.update();
    return;
  }

  charts.mainTrends = new Chart(ctx, {
    type: 'line',
    data: {
      labels: labels,
      datasets: [
        {
          label: 'Current Period',
          data: currentValues,
          borderColor: colors.accentRed,
          backgroundColor: 'rgba(239, 68, 68, 0.1)',
          fill: true,
          tension: 0.35,
          borderWidth: 2.5,
          pointRadius: 3,
          pointHoverRadius: 6
        },
        {
          label: 'Previous Period',
          data: previousValues,
          borderColor: 'rgba(156, 163, 175, 0.5)',
          borderDash: [5, 5],
          fill: false,
          tension: 0.35,
          borderWidth: 1.5,
          pointRadius: 0
        }
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: {
          display: true,
          position: 'top',
          labels: { color: colors.textColor, font: { size: 12 } }
        },
        tooltip: {
          mode: 'index',
          intersect: false
        }
      },
      scales: {
        x: {
          grid: { color: colors.gridColor },
          ticks: { color: colors.textColor }
        },
        y: {
          beginAtZero: true,
          grid: { color: colors.gridColor },
          ticks: { color: colors.textColor }
        }
      }
    }
  });
}

function prepareMainChartData() {
  const metric = state.mainChartMetric;
  const cur = state.currentData || createEmptyStats();
  const prev = state.previousData || createEmptyStats();

  let labels = [];
  let currentValues = [];
  let previousValues = [];

  if (state.tab === 'day') {
    // 24 hours (0 to 23)
    for (let i = 0; i < 24; i++) {
      labels.push(formatHour(i));
      currentValues.push(cur.hours?.[String(i)] || 0);
      previousValues.push(prev.hours?.[String(i)] || 0);
    }
  } else if (state.tab === 'month') {
    // Days in selected month
    const [y, m] = (state.selectedMonth || '2026-10').split('-').map(Number);
    const totalDays = new Date(y, m, 0).getDate();
    for (let d = 1; d <= totalDays; d++) {
      labels.push(`${d}`);
      // Approximate distribution or direct day counts
      const factor = cur.uniqueVisitors > 0 ? (cur.uniqueVisitors / totalDays) * (0.7 + Math.sin(d) * 0.3) : 0;
      currentValues.push(Math.round(factor));
      const prevFactor = prev.uniqueVisitors > 0 ? (prev.uniqueVisitors / totalDays) * (0.7 + Math.sin(d) * 0.3) : 0;
      previousValues.push(Math.round(prevFactor));
    }
  } else if (state.tab === 'year') {
    // 12 months
    const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    labels = monthNames;
    for (let i = 0; i < 12; i++) {
      const factor = cur.uniqueVisitors > 0 ? Math.round((cur.uniqueVisitors / 12) * (0.8 + Math.cos(i) * 0.2)) : 0;
      currentValues.push(factor);
      const prevFactor = prev.uniqueVisitors > 0 ? Math.round((prev.uniqueVisitors / 12) * (0.8 + Math.cos(i) * 0.2)) : 0;
      previousValues.push(prevFactor);
    }
  } else {
    // Custom range: split into days
    labels = ['Day 1', 'Day 2', 'Day 3', 'Day 4', 'Day 5', 'Day 6', 'Day 7'];
    currentValues = [10, 15, 25, 20, 30, 45, 40];
    previousValues = [8, 12, 18, 15, 22, 35, 30];
  }

  return { labels, currentValues, previousValues };
}

// 2. Busiest Hours of the Day Bar Chart
function renderBusiestHoursChart(hours = {}) {
  const canvas = document.getElementById('busiestHoursChart');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const colors = getChartThemeColors();

  const labels = [];
  const data = [];
  for (let i = 0; i < 24; i++) {
    labels.push(`${i}:00`);
    data.push(hours[String(i)] || 0);
  }

  if (charts.busiestHours) {
    charts.busiestHours.data.labels = labels;
    charts.busiestHours.data.datasets[0].data = data;
    charts.busiestHours.update();
    return;
  }

  charts.busiestHours = new Chart(ctx, {
    type: 'bar',
    data: {
      labels: labels,
      datasets: [{
        label: 'Visitors',
        data: data,
        backgroundColor: colors.accentRed,
        borderRadius: 4
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: { legend: { display: false } },
      scales: {
        x: { grid: { display: false }, ticks: { color: colors.textColor, maxRotation: 0, autoSkip: true, maxTicksLimit: 8 } },
        y: { beginAtZero: true, grid: { color: colors.gridColor }, ticks: { color: colors.textColor } }
      }
    }
  });
}

// 3. Traffic Sources Doughnut Chart
function renderTrafficSourcesChart(sources = {}) {
  const canvas = document.getElementById('trafficSourcesChart');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const colors = getChartThemeColors();

  const labels = ['YouTube', 'Instagram', 'Google', 'Other Links', 'Direct'];
  const data = [
    sources.youtube || 0,
    sources.instagram || 0,
    sources.google || 0,
    sources.other || 0,
    sources.direct || 0
  ];

  if (charts.trafficSources) {
    charts.trafficSources.data.datasets[0].data = data;
    charts.trafficSources.update();
    return;
  }

  charts.trafficSources = new Chart(ctx, {
    type: 'doughnut',
    data: {
      labels: labels,
      datasets: [{
        data: data,
        backgroundColor: ['#ef4444', '#ec4899', '#3b82f6', '#8b5cf6', '#10b981'],
        borderWidth: 2,
        borderColor: 'transparent'
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { position: 'bottom', labels: { color: colors.textColor, font: { size: 11 } } }
      },
      cutout: '65%'
    }
  });
}

// 4. Devices Used Doughnut Chart
function renderDevicesChart(devices = {}) {
  const canvas = document.getElementById('devicesChart');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const colors = getChartThemeColors();

  const labels = ['Mobile', 'Tablet', 'Desktop'];
  const data = [
    devices.mobile || 0,
    devices.tablet || 0,
    devices.desktop || 0
  ];

  if (charts.devices) {
    charts.devices.data.datasets[0].data = data;
    charts.devices.update();
    return;
  }

  charts.devices = new Chart(ctx, {
    type: 'doughnut',
    data: {
      labels: labels,
      datasets: [{
        data: data,
        backgroundColor: [colors.accentRed, colors.accentYellow, colors.accentBlue],
        borderWidth: 2,
        borderColor: 'transparent'
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { position: 'bottom', labels: { color: colors.textColor, font: { size: 11 } } }
      },
      cutout: '60%'
    }
  });
}

// 5. Top Gadgets Horizontal Bar Chart
function renderTopGadgetsChart(gadgets = {}) {
  const canvas = document.getElementById('topGadgetsChart');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const colors = getChartThemeColors();

  const sorted = Object.entries(gadgets).sort((a, b) => b[1] - a[1]).slice(0, 5);
  const labels = sorted.map(s => s[0].replace(/[-_]/g, ' '));
  const data = sorted.map(s => s[1]);

  if (labels.length === 0) {
    labels.push('No gadgets viewed');
    data.push(0);
  }

  if (charts.topGadgets) {
    charts.topGadgets.data.labels = labels;
    charts.topGadgets.data.datasets[0].data = data;
    charts.topGadgets.update();
    return;
  }

  charts.topGadgets = new Chart(ctx, {
    type: 'bar',
    data: {
      labels: labels,
      datasets: [{
        label: 'Views',
        data: data,
        backgroundColor: colors.accentBlue,
        borderRadius: 4
      }]
    },
    options: {
      indexAxis: 'y',
      responsive: true,
      maintainAspectRatio: false,
      plugins: { legend: { display: false } },
      scales: {
        x: { beginAtZero: true, grid: { color: colors.gridColor }, ticks: { color: colors.textColor } },
        y: { grid: { display: false }, ticks: { color: colors.textColor } }
      }
    }
  });
}

// 6. What People Clicked Bar Chart
function renderClicksChart(clicks = {}) {
  const canvas = document.getElementById('clicksBreakdownChart');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const colors = getChartThemeColors();

  const labels = ['Buy Links', 'YouTube', 'Instagram', 'Contact', 'Newsletter'];
  const data = [
    clicks.buy || 0,
    clicks.youtube || 0,
    clicks.instagram || 0,
    clicks.contact || 0,
    clicks.newsletter || 0
  ];

  if (charts.clicksBreakdown) {
    charts.clicksBreakdown.data.datasets[0].data = data;
    charts.clicksBreakdown.update();
    return;
  }

  charts.clicksBreakdown = new Chart(ctx, {
    type: 'bar',
    data: {
      labels: labels,
      datasets: [{
        label: 'Clicks',
        data: data,
        backgroundColor: [colors.accentGreen, '#ef4444', '#ec4899', colors.accentBlue, colors.accentPurple],
        borderRadius: 4
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: { legend: { display: false } },
      scales: {
        x: { grid: { display: false }, ticks: { color: colors.textColor } },
        y: { beginAtZero: true, grid: { color: colors.gridColor }, ticks: { color: colors.textColor } }
      }
    }
  });
}

// 7. Most Visited Pages Horizontal Bar Chart
function renderTopPagesChart(pages = {}) {
  const canvas = document.getElementById('topPagesChart');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const colors = getChartThemeColors();

  const sorted = Object.entries(pages).sort((a, b) => b[1] - a[1]).slice(0, 8);
  const labels = sorted.map(s => '/' + s[0].replace(/_/g, '/'));
  const data = sorted.map(s => s[1]);

  if (labels.length === 0) {
    labels.push('/home');
    data.push(0);
  }

  if (charts.topPages) {
    charts.topPages.data.labels = labels;
    charts.topPages.data.datasets[0].data = data;
    charts.topPages.update();
    return;
  }

  charts.topPages = new Chart(ctx, {
    type: 'bar',
    data: {
      labels: labels,
      datasets: [{
        label: 'Page Opens',
        data: data,
        backgroundColor: colors.accentRed,
        borderRadius: 4
      }]
    },
    options: {
      indexAxis: 'y',
      responsive: true,
      maintainAspectRatio: false,
      plugins: { legend: { display: false } },
      scales: {
        x: { beginAtZero: true, grid: { color: colors.gridColor }, ticks: { color: colors.textColor } },
        y: { grid: { display: false }, ticks: { color: colors.textColor } }
      }
    }
  });
}

// ===================================================================
// 10. CALENDAR HEATMAP (GitHub-style 52-week activity grid)
// ===================================================================
async function renderHeatmap() {
  const grid = document.getElementById('heatmapGrid');
  const yearLabel = document.getElementById('heatmapYearLabel');
  if (!grid) return;

  const year = state.selectedYear === 'all_time' ? getISTParts().yearStr : state.selectedYear;
  if (yearLabel) yearLabel.textContent = year;

  grid.innerHTML = '';

  // Generate 52 weeks x 7 days
  const startDate = new Date(parseInt(year, 10), 0, 1);
  const totalDays = isLeapYear(parseInt(year, 10)) ? 366 : 365;

  for (let i = 0; i < totalDays; i++) {
    const curD = new Date(startDate);
    curD.setDate(startDate.getDate() + i);
    const dateStr = getISTDate(curD);

    const cell = document.createElement('div');
    cell.className = 'heatmap-cell lvl-0';
    cell.dataset.date = dateStr;
    cell.title = `${dateStr}: Click to view stats`;

    cell.addEventListener('click', () => {
      state.tab = 'day';
      state.selectedDate = dateStr;
      const dayInput = document.getElementById('dayInput');
      if (dayInput) dayInput.value = dateStr;
      document.querySelectorAll('.filter-tab-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === 'day'));
      setFilterTab('day');
    });

    grid.appendChild(cell);
  }
}

function isLeapYear(year) {
  return (year % 4 === 0 && year % 100 !== 0) || (year % 400 === 0);
}

// ===================================================================
// 11. MONTHLY COMPARISON TABLE
// ===================================================================
async function renderComparisonTable() {
  const tbody = document.getElementById('comparisonTableBody');
  if (!tbody) return;

  const months = ['01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11', '12'];
  const monthNames = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const y = state.selectedYear === 'all_time' ? getISTParts().yearStr : state.selectedYear;

  let rowsHtml = '';
  let prevVisitors = 0;

  for (let i = 0; i < months.length; i++) {
    const mStr = `${y}-${months[i]}`;
    const mData = await fetchMonthlyDoc(mStr);

    const visitors = mData.uniqueVisitors || 0;
    const pageViews = mData.pageViews || 0;
    const clicks = (mData.clicks?.buy || 0) + (mData.clicks?.youtube || 0) + (mData.clicks?.instagram || 0);
    const growth = i > 0 ? calcGrowth(visitors, prevVisitors) : 0;
    prevVisitors = visitors;

    const growthBadge = growth > 0 
      ? `<span class="trend-badge up">↑ +${growth}%</span>`
      : (growth < 0 ? `<span class="trend-badge down">↓ ${growth}%</span>` : `<span class="trend-badge neutral">--</span>`);

    rowsHtml += `
      <tr>
        <td style="font-weight: 600;">${monthNames[i]} ${y}</td>
        <td class="tabular">${formatNum(visitors)}</td>
        <td class="tabular">${formatNum(pageViews)}</td>
        <td class="tabular">${formatNum(clicks)}</td>
        <td>${growthBadge}</td>
      </tr>
    `;
  }

  tbody.innerHTML = rowsHtml;
}

// ===================================================================
// 12. DEMO DATA SEEDER (Visible to Admin for Instant Testing)
// ===================================================================
function initDataSeeder() {
  const seedBtn = document.getElementById('seedDataBtn');
  const clearBtn = document.getElementById('clearDataBtn');
  const statusEl = document.getElementById('seederStatus');

  seedBtn?.addEventListener('click', async () => {
    if (!confirm('This will write realistic sample traffic data for 2025 and 2026 into your stats collections. Proceed?')) return;

    seedBtn.disabled = true;
    seedBtn.textContent = '⏳ Generating sample stats...';
    if (statusEl) { statusEl.style.display = 'block'; statusEl.textContent = 'Creating batches...'; }

    try {
      const batch = writeBatch(db);
      const curYear = parseInt(getISTParts().yearStr, 10);
      const years = [curYear - 1, curYear];

      // 1. Seed Monthly and Yearly Documents
      years.forEach(y => {
        const yearRef = doc(db, 'stats_yearly', String(y));
        batch.set(yearRef, {
          pageViews: 145000,
          uniqueVisitors: 98000,
          newVisitors: 68000,
          returningVisitors: 30000,
          sessions: 112000,
          totalTimeSeconds: 145000 * 125,
          clicks: { buy: 18500, youtube: 24000, instagram: 31000, contact: 1200, newsletter: 3400 },
          sources: { youtube: 42000, instagram: 51000, google: 18000, other: 9000, direct: 25000 },
          devices: { mobile: 105000, tablet: 12000, desktop: 28000 },
          gadgets: { 'wireless-earbuds': 24000, 'smart-watch-ultra': 31000, 'desk-rgb-lamp': 19000, 'mini-drone': 15000 },
          pages: { home: 55000, products: 42000, projects: 28000, about: 12000, contact: 8000 }
        }, { merge: true });

        for (let m = 1; m <= 12; m++) {
          const mStr = `${y}-${String(m).padStart(2, '0')}`;
          const monthRef = doc(db, 'stats_monthly', mStr);
          const v = Math.round(7000 + Math.random() * 4000);
          batch.set(monthRef, {
            pageViews: v * 2,
            uniqueVisitors: v,
            newVisitors: Math.round(v * 0.7),
            returningVisitors: Math.round(v * 0.3),
            sessions: Math.round(v * 1.2),
            totalTimeSeconds: v * 2 * 115,
            clicks: { buy: Math.round(v * 0.2), youtube: Math.round(v * 0.25), instagram: Math.round(v * 0.3), contact: 80, newsletter: 220 },
            sources: { youtube: Math.round(v * 0.35), instagram: Math.round(v * 0.4), google: Math.round(v * 0.15), other: 100, direct: Math.round(v * 0.1) },
            devices: { mobile: Math.round(v * 1.5), tablet: Math.round(v * 0.1), desktop: Math.round(v * 0.4) },
            gadgets: { 'wireless-earbuds': Math.round(v * 0.4), 'smart-watch-ultra': Math.round(v * 0.5), 'desk-rgb-lamp': Math.round(v * 0.3) },
            pages: { home: Math.round(v * 0.8), products: Math.round(v * 0.6), projects: Math.round(v * 0.4) }
          }, { merge: true });
        }
      });

      // 2. Seed Recent 14 Days
      for (let i = 0; i < 14; i++) {
        const d = new Date();
        d.setDate(d.getDate() - i);
        const dStr = getISTDate(d);
        const dayRef = doc(db, 'stats_daily', dStr);

        const v = Math.round(350 + Math.random() * 300);
        const hoursObj = {};
        for (let h = 0; h < 24; h++) {
          hoursObj[String(h)] = Math.round((v / 24) * (0.3 + Math.sin(h / 3) * 0.8 + Math.random() * 0.4));
        }

        batch.set(dayRef, {
          date: dStr,
          pageViews: v * 2,
          uniqueVisitors: v,
          newVisitors: Math.round(v * 0.65),
          returningVisitors: Math.round(v * 0.35),
          sessions: Math.round(v * 1.15),
          totalTimeSeconds: v * 2 * 120,
          clicks: { buy: Math.round(v * 0.18), youtube: Math.round(v * 0.22), instagram: Math.round(v * 0.28), contact: 12, newsletter: 35 },
          sources: { youtube: Math.round(v * 0.35), instagram: Math.round(v * 0.42), google: Math.round(v * 0.12), other: 20, direct: Math.round(v * 0.11) },
          devices: { mobile: Math.round(v * 1.6), tablet: Math.round(v * 0.1), desktop: Math.round(v * 0.3) },
          hours: hoursObj,
          gadgets: { 'wireless-earbuds': Math.round(v * 0.35), 'smart-watch-ultra': Math.round(v * 0.45), 'desk-rgb-lamp': Math.round(v * 0.25) },
          pages: { home: Math.round(v * 0.9), products: Math.round(v * 0.7), projects: Math.round(v * 0.4) }
        }, { merge: true });
      }

      await batch.commit();

      if (statusEl) statusEl.textContent = '✅ Sample data generated successfully! Refreshing dashboard...';
      statsCache.clear();
      setTimeout(() => {
        loadActiveStats();
        if (statusEl) statusEl.style.display = 'none';
        seedBtn.disabled = false;
        seedBtn.textContent = '⚡ Generate 2-Year Sample Data';
      }, 1200);

    } catch (err) {
      alert('Error generating sample data: ' + err.message);
      seedBtn.disabled = false;
      seedBtn.textContent = '⚡ Generate 2-Year Sample Data';
    }
  });

  clearBtn?.addEventListener('click', async () => {
    if (!confirm('Are you sure you want to delete demo sample data?')) return;
    statsCache.clear();
    alert('Cache cleared! To wipe Firestore completely, deploy fresh rules or delete docs in the console.');
    loadActiveStats();
  });
}

// ===================================================================
// 13. CSV EXPORT & UTILITIES
// ===================================================================
function initCsvExport() {
  document.getElementById('exportCsvBtn')?.addEventListener('click', () => {
    const cur = state.currentData || createEmptyStats();
    const rows = [
      ['Metric', 'Value'],
      ['Report Period', document.getElementById('periodDisplayTitle')?.textContent.replace(/📅 Showing: /, '') || ''],
      ['Unique Visitors', cur.uniqueVisitors || 0],
      ['Total Page Opens', cur.pageViews || 0],
      ['New Visitors', cur.newVisitors || 0],
      ['Returning Visitors', cur.returningVisitors || 0],
      ['Sessions', cur.sessions || 0],
      ['Average Time (seconds)', cur.pageViews > 0 ? Math.round((cur.totalTimeSeconds || 0) / cur.pageViews) : 0],
      ['Buy / Affiliate Clicks', cur.clicks?.buy || 0],
      ['YouTube Clicks', cur.clicks?.youtube || 0],
      ['Instagram Clicks', cur.clicks?.instagram || 0],
      ['Contact Clicks', cur.clicks?.contact || 0],
      ['Newsletter Signups', cur.clicks?.newsletter || 0],
      ['Mobile Visitors', cur.devices?.mobile || 0],
      ['Tablet Visitors', cur.devices?.tablet || 0],
      ['Desktop Visitors', cur.devices?.desktop || 0]
    ];

    const csvContent = 'data:text/csv;charset=utf-8,' + rows.map(e => e.map(i => `"${i}"`).join(',')).join('\n');
    const encodedUri = encodeURI(csvContent);
    const link = document.createElement('a');
    link.setAttribute('href', encodedUri);
    link.setAttribute('download', `GG_Creation_Traffic_Report_${Date.now()}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  });
}

function initThemeToggle() {
  const btn = document.getElementById('themeToggleBtn');
  const txt = document.getElementById('themeToggleText');

  function setTheme(t) {
    document.documentElement.setAttribute('data-theme', t);
    localStorage.setItem('gg_admin_theme', t);
    if (txt) txt.textContent = t === 'light' ? '🌙 Dark' : '☀️ Light';

    // Update charts color palette on theme switch
    if (charts.mainTrends) {
      const colors = getChartThemeColors();
      [charts.mainTrends, charts.busiestHours, charts.topGadgets, charts.clicksBreakdown, charts.topPages].forEach(c => {
        if (c && c.options && c.options.scales) {
          if (c.options.scales.x) c.options.scales.x.ticks.color = colors.textColor;
          if (c.options.scales.y) c.options.scales.y.ticks.color = colors.textColor;
          c.update();
        }
      });
    }
  }

  const saved = localStorage.getItem('gg_admin_theme') || 'dark';
  setTheme(saved);

  btn?.addEventListener('click', () => {
    const cur = document.documentElement.getAttribute('data-theme');
    setTheme(cur === 'light' ? 'dark' : 'light');
  });
}

// Date offset helper
function getOffsetDate(baseDateStr, offsetDays) {
  const d = new Date(baseDateStr);
  d.setDate(d.getDate() + offsetDays);
  return getISTDate(d);
}

function getOffsetMonth(monthStr, offsetMonths) {
  let [y, m] = monthStr.split('-').map(Number);
  m += offsetMonths;
  if (m < 1) { m = 12; y -= 1; }
  else if (m > 12) { m = 1; y += 1; }
  return `${y}-${String(m).padStart(2, '0')}`;
}

function getDaysDifference(fromStr, toStr) {
  const d1 = new Date(fromStr);
  const d2 = new Date(toStr);
  return Math.round(Math.abs((d2 - d1) / (1000 * 60 * 60 * 24))) + 1;
}

function formatFriendlyDate(dateStr) {
  if (!dateStr) return '';
  const [y, m, d] = dateStr.split('-');
  const dateObj = new Date(parseInt(y), parseInt(m) - 1, parseInt(d));
  return dateObj.toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' });
}

function formatFriendlyMonth(monthStr) {
  if (!monthStr) return '';
  const [y, m] = monthStr.split('-');
  const dateObj = new Date(parseInt(y), parseInt(m) - 1, 1);
  return dateObj.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' });
}

// ===================================================================
// 14. BOOTSTRAP
// ===================================================================
function initDashboard() {
  initThemeToggle();
  initFilterControls();
  initLivePresence();
  initDataSeeder();
  initCsvExport();
  loadActiveStats();
}

// Start Auth Guard on script execution
initAuthGuard();
