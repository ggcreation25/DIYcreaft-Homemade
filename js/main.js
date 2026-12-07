/**
 * GG CREATOR - MAIN JAVASCRIPT
 * Handles Theme Toggling, Mobile Navigation, Profile Menu, User Auth State, Route Guard, and Toasts.
 * Strictly isolated to the normal User session (`userToken` / `userProfile`).
 */

const GG_API_BASE = (window.location.port === '3000') ? '' : 'http://localhost:3000';

// ═══════════════════════════════════════════════════════════════
// USER SESSION SYNC (No forced login gate on public user pages)
// ═══════════════════════════════════════════════════════════════
(function syncOptionalUserSession() {
  if (window.__SKIP_USER_AUTH_GUARD) {
    return;
  }

  const token = localStorage.getItem('userToken');
  if (!token) {
    return;
  }

  window.__userVerifyPromise = fetch(GG_API_BASE + '/api/user/verify', {
    headers: { Authorization: 'Bearer ' + token }
  })
    .then(res => (res.ok ? res.json() : null))
    .then(data => {
      if (!data || !data.authenticated || data.role !== 'user') {
        localStorage.removeItem('userToken');
        localStorage.removeItem('userProfile');
        initAuthState();
        return null;
      }
      if (data.user) {
        localStorage.setItem('userProfile', JSON.stringify(data.user));
      }
      initAuthState();
      return data.user;
    })
    .catch(() => null);
})();

document.addEventListener('DOMContentLoaded', () => {
  initTheme();
  initMobileNav();
  initProfileDropdown();
  initAuthState();
});

/* ==========================================================================
   THEME TOGGLE (Light Red Mode / Dark Mode)
   ========================================================================== */
function initTheme() {
  const themeToggleBtn = document.getElementById('themeToggleBtn');
  const savedTheme = localStorage.getItem('gg_theme') || 'dark';
  document.documentElement.setAttribute('data-theme', savedTheme);
  updateThemeIcon(savedTheme);

  if (themeToggleBtn) {
    themeToggleBtn.addEventListener('click', () => {
      const currentTheme = document.documentElement.getAttribute('data-theme');
      const newTheme = currentTheme === 'light' ? 'dark' : 'light';
      document.documentElement.setAttribute('data-theme', newTheme);
      localStorage.setItem('gg_theme', newTheme);
      updateThemeIcon(newTheme);
      showToast(`Switched to ${newTheme === 'light' ? 'Light Red' : 'Dark Studio'} Theme`, 'info');
    });
  }
}

function updateThemeIcon(theme) {
  const themeIcon = document.getElementById('themeIcon');
  if (themeIcon) {
    if (theme === 'light') {
      themeIcon.className = 'fa-solid fa-moon';
      themeIcon.title = 'Switch to Dark Mode';
    } else {
      themeIcon.className = 'fa-solid fa-sun';
      themeIcon.title = 'Switch to Light Red Mode';
    }
  }
}

/* ==========================================================================
   MOBILE NAVIGATION
   ========================================================================== */
function initMobileNav() {
  const mobileToggle = document.getElementById('mobileNavToggle');
  const navMenu = document.getElementById('navDesktopMenu');

  if (mobileToggle && navMenu) {
    mobileToggle.addEventListener('click', () => {
      navMenu.classList.toggle('open');
      const icon = mobileToggle.querySelector('i');
      if (icon) {
        icon.className = navMenu.classList.contains('open') ? 'fa-solid fa-xmark' : 'fa-solid fa-bars';
      }
    });

    document.addEventListener('click', (e) => {
      if (!navMenu.contains(e.target) && !mobileToggle.contains(e.target)) {
        navMenu.classList.remove('open');
        const icon = mobileToggle.querySelector('i');
        if (icon) icon.className = 'fa-solid fa-bars';
      }
    });
  }
}

/* ==========================================================================
   PROFILE DROPDOWN & USER AUTHENTICATION STATE
   ========================================================================== */
function initProfileDropdown() {
  const profileBtn = document.getElementById('profileAvatarBtn');
  const profileMenu = document.getElementById('profileMenuDropdown');

  if (profileBtn && profileMenu) {
    profileBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      profileMenu.classList.toggle('show');
    });

    document.addEventListener('click', (e) => {
      if (!profileMenu.contains(e.target) && !profileBtn.contains(e.target)) {
        profileMenu.classList.remove('show');
      }
    });
  }
}

function getUserToken() {
  return localStorage.getItem('userToken');
}

function getAuthUser() {
  const token = getUserToken();
  if (!token) return null;
  try {
    const raw = localStorage.getItem('userProfile');
    return raw ? JSON.parse(raw) : null;
  } catch (err) {
    console.error('Error parsing stored user:', err);
    return null;
  }
}

function setAuthUser(user, token) {
  if (token) {
    localStorage.setItem('userToken', token);
  }
  if (user) {
    localStorage.setItem('userProfile', JSON.stringify(user));
  } else {
    localStorage.removeItem('userToken');
    localStorage.removeItem('userProfile');
  }
  initAuthState();
  window.dispatchEvent(new CustomEvent('gg_auth_changed', { detail: user }));
}

/**
 * Update UI across all user pages based on user login state.
 * Never displays any admin links or admin badges.
 */
function initAuthState() {
  const user = getAuthUser();
  const navLoginBtns = document.querySelectorAll('.nav-login-btn, #navLoginBtn');
  const profileWrappers = document.querySelectorAll('.profile-dropdown-wrapper, #navProfileDropdownWrapper');
  const profileNameEls = document.querySelectorAll('#navProfileName');
  const profileAvatarImgs = document.querySelectorAll('#navAvatarImg, .profile-avatar-btn img');
  const userTitleEls = document.querySelectorAll('#dropdownUserTitle, #dropdownChannelTitle');
  const userSubEls = document.querySelectorAll('#dropdownUserSub, #dropdownChannelHandle');
  const logoutBtns = document.querySelectorAll('#navLogoutBtn, .profile-logout-btn');
  const dropdownLoginItems = document.querySelectorAll('#dropdownLoginItem');
  const guestBanners = document.querySelectorAll('.guest-profile-banner');
  const authOnlyEls = document.querySelectorAll('[data-auth-only]');
  const guestOnlyEls = document.querySelectorAll('[data-guest-only]');

  if (user && getUserToken()) {
    const displayName = user.name || (user.email ? user.email.split('@')[0] : 'Maker');
    const displayEmail = user.email || '@GGCreative-x9o';
    const avatarSrc = user.avatar || 'assets/images/avatar.jpg';

    navLoginBtns.forEach(btn => btn.style.display = 'none');
    profileWrappers.forEach(wrap => wrap.style.display = 'block');

    profileNameEls.forEach(el => {
      el.textContent = displayName;
    });

    userTitleEls.forEach(el => {
      el.textContent = displayName;
    });

    userSubEls.forEach(el => {
      el.textContent = displayEmail;
    });

    profileAvatarImgs.forEach(img => {
      if (img) img.src = avatarSrc;
    });

    dropdownLoginItems.forEach(item => item.style.display = 'none');
    logoutBtns.forEach(btn => {
      btn.style.display = 'flex';
      btn.onclick = handleLogout;
    });

    guestBanners.forEach(b => b.style.display = 'none');
    authOnlyEls.forEach(el => el.style.display = '');
    guestOnlyEls.forEach(el => el.style.display = 'none');

    const profileGreeting = document.getElementById('userGreetingName');
    if (profileGreeting) profileGreeting.textContent = displayName;
  } else {
    navLoginBtns.forEach(btn => btn.style.display = 'inline-flex');
    profileWrappers.forEach(wrap => {
      wrap.style.display = document.querySelector('.nav-login-btn, #navLoginBtn') ? 'none' : 'block';
    });

    profileNameEls.forEach(el => { el.textContent = 'Guest'; });
    userTitleEls.forEach(el => { el.textContent = 'Guest Maker'; });
    userSubEls.forEach(el => { el.textContent = 'Not signed in'; });

    dropdownLoginItems.forEach(item => item.style.display = 'flex');
    logoutBtns.forEach(btn => btn.style.display = 'none');

    guestBanners.forEach(b => b.style.display = 'flex');
    authOnlyEls.forEach(el => el.style.display = 'none');
    guestOnlyEls.forEach(el => el.style.display = '');
  }
}

/**
 * Handle USER logout only — clears userToken & userProfile without touching adminToken.
 */
async function handleLogout(e) {
  if (e) e.preventDefault();
  const token = localStorage.getItem('userToken');
  try {
    await fetch(GG_API_BASE + '/api/user/logout', {
      method: 'POST',
      headers: token ? { Authorization: 'Bearer ' + token } : {}
    });
  } catch (err) {
    // Proceed with client cleanup even if network fails
  }
  localStorage.removeItem('userToken');
  localStorage.removeItem('userProfile');
  showToast('Logged out successfully', 'info');
  initAuthState();
}

/**
 * Extract safe redirect URL for normal user pages (never redirects to admin pages).
 */
function getRedirectParam(defaultUrl = 'index.html') {
  const params = new URLSearchParams(window.location.search);
  const redirect = params.get('redirect');
  if (redirect) {
    try {
      const decoded = decodeURIComponent(redirect).trim();
      const lower = decoded.toLowerCase();
      if (
        decoded &&
        !lower.includes('admin') &&
        !lower.includes('stats') &&
        !lower.startsWith('http') &&
        !lower.startsWith('//') &&
        (decoded.endsWith('.html') || decoded.includes('/'))
      ) {
        return decoded;
      }
    } catch (e) {
      console.warn('Invalid redirect param', e);
    }
  }
  return defaultUrl;
}

/* ==========================================================================
   TOAST NOTIFICATION UTILITY
   ========================================================================== */
function showToast(message, type = 'success') {
  let container = document.getElementById('toastContainer');
  if (!container) {
    container = document.createElement('div');
    container.id = 'toastContainer';
    container.className = 'toast-container';
    document.body.appendChild(container);
  }

  const toast = document.createElement('div');
  toast.className = 'toast';

  let iconClass = 'fa-solid fa-circle-check';
  if (type === 'info') iconClass = 'fa-solid fa-circle-info';
  if (type === 'error') iconClass = 'fa-solid fa-triangle-exclamation';

  toast.innerHTML = `
    <i class="${iconClass}"></i>
    <span>${message}</span>
  `;

  container.appendChild(toast);

  setTimeout(() => {
    toast.style.transition = 'all 0.3s ease';
    toast.style.opacity = '0';
    toast.style.transform = 'translateX(100%)';
    setTimeout(() => toast.remove(), 300);
  }, 3200);
}

function copyText(text, successMsg = 'Copied to clipboard!') {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(() => {
      showToast(successMsg, 'success');
    }).catch(() => {
      showToast(text, 'info');
    });
  } else {
    showToast(text, 'info');
  }
}
