// === REPLACE WITH YOUR SUPABASE CREDENTIALS ===
const SUPABASE_URL = 'https://uqrzeslpnuylhtntbkrq.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_B9di6WIsE9MWG8x2k7ndrg_L8kPztze';
const db = supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

const IST_TZ = 'Asia/Kolkata';
const MAX_EARLY_LATE_MINS = 60;
const OFFLINE_QUEUE_KEY = 'ks_offline_punch_queue';
const MAX_OFFLINE_QUEUE_ITEMS = 15;

const STAFF_ROLE_LABELS = {
  admin: 'Admin',
  supervisor: 'Supervisor',
  service_engineer: 'Service Engineer',
  technician: 'Technician',
  helper: 'Helper',
  trainee: 'Trainee',
  employee: 'Employee'
};

// === GLOBAL ERROR & NETWORK STATUS REPORTING ===
function formatSupabaseOrNetworkError(err, fallback = 'Request failed') {
  if (!err) return fallback;
  if (typeof err === 'string') return err;
  const parts = [];
  if (err.status) parts.push(`HTTP ${err.status}`);
  if (err.code) parts.push(`Code: ${err.code}`);
  if (err.message) parts.push(err.message);
  if (err.details) parts.push(err.details);
  if (err.hint) parts.push(`Hint: ${err.hint}`);
  return parts.length ? parts.join(' | ') : fallback;
}

function reportGlobalError(title, detail) {
  const cleanTitle = title || 'Runtime / Network Error';
  const cleanDetail = detail || 'Unknown error';
  console.error(`[${cleanTitle}]`, cleanDetail);

  const banner = document.getElementById('uiGlobalErrorBanner');
  const titleEl = document.getElementById('uiGlobalErrorTitle');
  const textEl = document.getElementById('uiGlobalErrorText');
  if (banner && titleEl && textEl) {
    titleEl.innerText = cleanTitle;
    textEl.innerText = cleanDetail;
    banner.classList.remove('hidden');
  }
}

function clearGlobalError() {
  document.getElementById('uiGlobalErrorBanner')?.classList.add('hidden');
}

window.addEventListener('error', event => {
  const detail = event?.error?.message || event?.message || 'Script error';
  const loc = event?.filename ? ` (${event.filename.split('/').pop()}:${event.lineno}:${event.colno})` : '';
  reportGlobalError('JavaScript Error', `${detail}${loc}`);
});

window.addEventListener('unhandledrejection', event => {
  const reason = event?.reason;
  const detail = formatSupabaseOrNetworkError(reason, String(reason || 'Unhandled promise rejection'));
  reportGlobalError('Async / Network Error', detail);
});

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(err => {
    console.warn('SW registration failed:', err);
  });
}

let currentUser = null;
let currentLocation = null;
let liveCoords = null;
let capturedBlob = null;
let mediaStream = null;
let gpsReadings = [];
let pendingPunchType = null;
let adminTodayLogsCache = [];
let adminSelectedLogDate = '';
let adminDateLogsCache = [];
let adminSitesCache = [];
let adminStaffCache = [];

let empMap = null;
let empUserMarker = null;
let empSiteCircle = null;

let supMap = null;
let supUserMarker = null;
let supSiteCircle = null;

// === CUSTOM CONFIRMATION MODAL ===
let pendingConfirmResolver = null;

function escapeConfirmHtml(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function resolveConfirmModal(approved) {
  const modal = document.getElementById('uiConfirmModal');
  if (modal) modal.classList.add('hidden');
  const resolver = pendingConfirmResolver;
  pendingConfirmResolver = null;
  if (typeof resolver === 'function') resolver(Boolean(approved));
}

function requestConfirmModal({
  badge = 'Confirm Action',
  title = 'Confirm Changes',
  confirmText = 'Confirm',
  cancelText = 'Cancel',
  accent = 'cyan',
  rows = []
}) {
  if (typeof pendingConfirmResolver === 'function') {
    const prevResolver = pendingConfirmResolver;
    pendingConfirmResolver = null;
    prevResolver(false);
  }

  const modal = document.getElementById('uiConfirmModal');
  const badgeEl = document.getElementById('uiConfirmBadge');
  const titleEl = document.getElementById('uiConfirmTitle');
  const detailsEl = document.getElementById('uiConfirmDetails');
  const okBtn = document.getElementById('uiConfirmOkBtn');
  const cancelBtn = document.getElementById('uiConfirmCancelBtn');

  if (!modal || !titleEl || !detailsEl || !okBtn) {
    const summary = rows.map(r => `${r.label}: ${r.value}`).join('\n');
    return Promise.resolve(confirm(`${title}\n\n${summary}`));
  }

  if (badgeEl) badgeEl.innerText = badge;
  titleEl.innerText = title;
  okBtn.innerText = confirmText;
  if (cancelBtn) cancelBtn.innerText = cancelText;

  const accentClasses = {
    emerald: 'bg-emerald-500 hover:bg-emerald-400 text-slate-950',
    amber: 'bg-amber-400 hover:bg-amber-300 text-slate-950',
    cyan: 'bg-cyan-500 hover:bg-cyan-400 text-slate-950'
  };
  okBtn.className = `font-extrabold px-4 py-2 rounded-xl text-xs ${accentClasses[accent] || accentClasses.cyan}`;

  detailsEl.innerHTML = rows
    .map(
      r => `
      <div class="flex items-start justify-between gap-3">
        <span class="text-slate-400 shrink-0">${escapeConfirmHtml(r.label)}</span>
        <span class="font-semibold text-white text-right break-words">${escapeConfirmHtml(r.value)}</span>
      </div>`
    )
    .join('');

  modal.classList.remove('hidden');

  return new Promise(resolve => {
    pendingConfirmResolver = resolve;
  });
}

// === AUTOMATIC 180-DAY SELFIE CLEANUP ===
async function autoCleanOldSelfies(days = 180) {
  const lastRunKey = 'ks_last_selfie_cleanup';
  const oneDayMs = 24 * 60 * 60 * 1000;
  const lastRun = Number(localStorage.getItem(lastRunKey) || 0);

  if (Date.now() - lastRun < oneDayMs) return;
  localStorage.setItem(lastRunKey, String(Date.now()));

  const cutoffMs = Date.now() - days * oneDayMs;
  const { data: files, error } = await db.storage.from('selfies').list('', { limit: 1000 });
  if (error || !files) return;

  const expiredFiles = files
    .filter(f => {
      const datePrefix = f.name.slice(0, 10);
      if (/^\d{4}-\d{2}-\d{2}$/.test(datePrefix)) {
        const parsed = Date.parse(`${datePrefix}T00:00:00Z`);
        if (!Number.isNaN(parsed)) {
          return parsed < cutoffMs;
        }
      }
      if (f.created_at) {
        return new Date(f.created_at).getTime() < cutoffMs;
      }
      return false;
    })
    .map(f => f.name);

  if (expiredFiles.length > 0) {
    await db.storage.from('selfies').remove(expiredFiles);
  }
}

// === AUTOMATIC 3-YEAR ATTENDANCE LOGS CLEANUP ===
function getCutoffDateYearsAgo(years = 3) {
  const todayStr = getISTDateString();
  const [y, m, d] = todayStr.split('-').map(Number);
  const targetYear = y - years;
  const maxDayInMonth = new Date(Date.UTC(targetYear, m, 0)).getUTCDate();
  const safeDay = Math.min(d, maxDayInMonth);
  return `${String(targetYear).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(safeDay).padStart(2, '0')}`;
}

async function autoCleanOldAttendanceLogs(years = 3) {
  const lastRunKey = 'ks_last_logs_cleanup_3y';
  const oneDayMs = 24 * 60 * 60 * 1000;
  const lastRun = Number(localStorage.getItem(lastRunKey) || 0);

  if (Date.now() - lastRun < oneDayMs) return;
  localStorage.setItem(lastRunKey, String(Date.now()));

  const cutoffDateStr = getCutoffDateYearsAgo(years);
  const { error } = await db
    .from('attendance_logs')
    .delete()
    .lt('work_date', cutoffDateStr);

  if (error) {
    console.warn('3-year attendance_logs cleanup skipped:', error.message);
  }
}

// === ROLE & TIME HELPERS ===
function normalizeRoleKey(roleVal) {
  const raw = String(roleVal || 'employee').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (raw === 'serviceengineer') return 'service_engineer';
  return STAFF_ROLE_LABELS[raw] ? raw : 'employee';
}

function getRoleLabel(roleVal) {
  return STAFF_ROLE_LABELS[normalizeRoleKey(roleVal)] || 'Employee';
}

function isSupervisorRole(roleVal) {
  return normalizeRoleKey(roleVal) === 'supervisor';
}

function isAdminRole(roleVal) {
  return normalizeRoleKey(roleVal) === 'admin';
}

function getISTDateString(dateObj = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: IST_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(dateObj);
  return `${parts.find(p => p.type === 'year').value}-${parts.find(p => p.type === 'month').value}-${parts.find(p => p.type === 'day').value}`;
}

function addDaysDateStr(dateStr, deltaDays) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + deltaDays, 12, 0, 0)).toISOString().slice(0, 10);
}

function isValid24HourHHMM(val) {
  return /^([01]\d|2[0-3]):([0-5]\d)$/.test(String(val || '').trim());
}

function formatISTTime12(isoOrDate) {
  if (!isoOrDate) return '--';
  const d = typeof isoOrDate === 'string' ? new Date(isoOrDate) : isoOrDate;
  if (Number.isNaN(d.getTime())) return '--';
  return d
    .toLocaleTimeString('en-IN', {
      timeZone: IST_TZ,
      hour: '2-digit',
      minute: '2-digit',
      hour12: true
    })
    .toUpperCase();
}

function formatShiftTime12(hhmm) {
  if (!hhmm) return '--';
  const [hStr, mStr] = hhmm.split(':');
  let h = parseInt(hStr, 10);
  const ampm = h >= 12 ? 'PM' : 'AM';
  h = h % 12 || 12;
  return `${String(h).padStart(2, '0')}:${mStr} ${ampm}`;
}

function formatDurationHHMM(totalMinutes) {
  const mins = Math.max(0, Math.round(totalMinutes || 0));
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return `${String(h).padStart(2, '0')}h:${String(m).padStart(2, '0')}m`;
}

function isSundayDateStr(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d, 12, 0, 0)).getUTCDay() === 0;
}

function buildISTTimestamp(dateStr, hhmmss) {
  const cleanPart = String(hhmmss || '00:00:00').trim();
  const cleanTime = cleanPart.length === 5 ? `${cleanPart}:00` : cleanPart;
  return new Date(`${dateStr}T${cleanTime}+05:30`).toISOString();
}

function extractIST_HHMM(isoStr) {
  if (!isoStr) return '';
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: IST_TZ,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(new Date(isoStr));
  return `${parts.find(p => p.type === 'hour').value}:${parts.find(p => p.type === 'minute').value}`;
}

function formatStatusWithRemark(baseStatus, actionTag, remarkText) {
  const cleanRemark = String(remarkText || '').trim();
  const tagPart = actionTag ? ` (${actionTag}${cleanRemark ? `: ${cleanRemark}` : ''})` : cleanRemark ? ` (${cleanRemark})` : '';
  return `${baseStatus || 'Present'}${tagPart}`;
}

// Remarks from attendance edits/deletes are hidden in Employee & Supervisor views
function getEmployeeVisibleRemark(_statusStr) {
  return '';
}

function isEarlyLateWindowEnforced(loc) {
  if (!loc) return true;
  if (typeof loc.enforce_entry_window === 'boolean') return loc.enforce_entry_window;
  if (typeof loc.entry_window_enabled === 'boolean') return loc.entry_window_enabled;
  return true;
}

function isAutoClockOutEnabled(loc) {
  if (!loc) return true;
  if (typeof loc.auto_clock_out_enabled === 'boolean') return loc.auto_clock_out_enabled;
  if (typeof loc.enable_auto_clock_out === 'boolean') return loc.enable_auto_clock_out;
  return true;
}

function getFlexWindowMinutes(loc) {
  const parsed = parseInt(loc?.flex_minutes ?? loc?.grace_minutes ?? MAX_EARLY_LATE_MINS, 10);
  if (Number.isNaN(parsed) || parsed <= 0) return MAX_EARLY_LATE_MINS;
  return Math.min(MAX_EARLY_LATE_MINS, parsed);
}

function getOtGraceMinutes(loc) {
  const parsed = parseInt(loc?.ot_grace_minutes ?? 30, 10);
  return Number.isNaN(parsed) || parsed < 0 ? 30 : parsed;
}

function getHalfDayMinutes(loc) {
  const parsed = parseInt(loc?.half_day_minutes ?? 240, 10);
  return Number.isNaN(parsed) || parsed <= 0 ? 240 : parsed;
}

function isHalfDayWorked(log, isSundayOrHoliday) {
  if (isSundayOrHoliday || !log?.clock_in || !log?.clock_out) return false;
  const threshold = getHalfDayMinutes(log.locations || currentLocation);
  const worked = Math.max(0, Math.round(log.total_minutes || 0));
  return worked > 0 && worked < threshold;
}

function getAutoClockOutTime(loc) {
  return loc?.auto_clock_out || loc?.shift_end || '20:00:00';
}

function computeAutoClockOutMs(workDateStr, loc) {
  const autoOutTime = getAutoClockOutTime(loc);
  const useNextDay =
    Boolean(loc?.auto_clock_out_next_day) ||
    (loc?.shift_start && autoOutTime.slice(0, 5) < loc.shift_start.slice(0, 5));
  const targetDate = useNextDay ? addDaysDateStr(workDateStr, 1) : workDateStr;
  return new Date(buildISTTimestamp(targetDate, autoOutTime)).getTime();
}

function doesHolidayApplyToSite(holiday, siteId = null) {
  if (!holiday) return false;
  const holSiteId = holiday.location_id || null;
  if (!holSiteId) return true;
  if (!siteId) return true;
  return String(holSiteId) === String(siteId);
}

function buildHolidayMapForSite(holidays = [], siteId = null) {
  const map = new Map();
  (holidays || []).forEach(h => {
    if (!doesHolidayApplyToSite(h, siteId)) return;
    const prev = map.get(h.holiday_date);
    if (!prev || (siteId && h.location_id && String(h.location_id) === String(siteId))) {
      map.set(h.holiday_date, h.title);
    }
  });
  return map;
}

function validateEarlyLateClockIn(workDateStr, nowMs, location) {
  if (!location?.shift_start) return { ok: true, label: 'Present' };
  const startMs = new Date(buildISTTimestamp(workDateStr, location.shift_start)).getTime();

  if (!isEarlyLateWindowEnforced(location)) {
    if (nowMs < startMs) return { ok: true, label: 'Present (Early In)' };
    if (nowMs > startMs) return { ok: true, label: 'Late' };
    return { ok: true, label: 'Present' };
  }

  const flexMins = getFlexWindowMinutes(location);
  const earliestMs = startMs - flexMins * 60000;
  const latestMs = startMs + flexMins * 60000;

  if (nowMs < earliestMs) {
    return { ok: false, reason: `Too early. Window opens at ${formatISTTime12(new Date(earliestMs))}.` };
  }
  if (nowMs > latestMs) {
    return { ok: false, reason: `Window closed at ${formatISTTime12(new Date(latestMs))}.` };
  }
  if (nowMs < startMs) return { ok: true, label: 'Present (Early In)' };
  if (nowMs > startMs) return { ok: true, label: 'Late' };
  return { ok: true, label: 'Present' };
}

function computeDayOvertimeMinutes(log, isSundayOrHoliday) {
  const totalMins = Math.max(0, Math.round(log.total_minutes || 0));
  if (!log.clock_in || !log.clock_out) return 0;
  if (isSundayOrHoliday || String(log.status || '').startsWith('Overtime')) return totalMins;

  const shiftEndStr = log.locations?.shift_end || currentLocation?.shift_end;
  if (!shiftEndStr || !log.work_date) return 0;

  const graceMins = getOtGraceMinutes(log.locations || currentLocation);
  const inMs = new Date(log.clock_in).getTime();
  const outMs = new Date(log.clock_out).getTime();
  const otThresholdMs = new Date(buildISTTimestamp(log.work_date, shiftEndStr)).getTime() + graceMins * 60000;

  if (outMs <= otThresholdMs) return 0;
  return Math.min(totalMins, Math.round(Math.max(0, outMs - Math.max(inMs, otThresholdMs)) / 60000));
}

setInterval(() => {
  const el = document.getElementById('uiHeaderClock');
  if (!el) return;
  el.innerText =
    new Date()
      .toLocaleString('en-IN', {
        timeZone: IST_TZ,
        weekday: 'short',
        day: '2-digit',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: true
      })
      .toUpperCase() + ' IST';
}, 1000);

// === OFFLINE QUEUE & AUTO CLOCK-OUT ===
function readOfflineQueue() {
  try {
    return JSON.parse(localStorage.getItem(OFFLINE_QUEUE_KEY) || '[]');
  } catch {
    return [];
  }
}

function writeOfflineQueue(queue) {
  localStorage.setItem(OFFLINE_QUEUE_KEY, JSON.stringify(queue));
  updateOfflineQueueBadge();
}

function updateOfflineQueueBadge() {
  const btn = document.getElementById('uiSyncBtn');
  if (!btn) return;
  const count = readOfflineQueue().length;
  if (count > 0) {
    btn.classList.remove('hidden');
    btn.innerText = `Sync (${count})`;
  } else {
    btn.classList.add('hidden');
  }
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

function dataUrlToBlob(dataUrl) {
  const [header, base64] = dataUrl.split(',');
  const mime = (header.match(/:(.*?);/) || [])[1] || 'image/jpeg';
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

async function enqueueOfflinePunch(item) {
  const queue = readOfflineQueue();
  if (queue.length >= MAX_OFFLINE_QUEUE_ITEMS) {
    showPunchToast(`Offline queue full (${MAX_OFFLINE_QUEUE_ITEMS} max). Sync when online.`);
    return false;
  }
  queue.push(item);
  try {
    localStorage.setItem(OFFLINE_QUEUE_KEY, JSON.stringify(queue));
    updateOfflineQueueBadge();
    return true;
  } catch {
    while (queue.length > 1) {
      queue.shift();
      try {
        localStorage.setItem(OFFLINE_QUEUE_KEY, JSON.stringify(queue));
        updateOfflineQueueBadge();
        return true;
      } catch {
        // continue
      }
    }
    return false;
  }
}

async function syncOfflineQueue() {
  if (!navigator.onLine) {
    showPunchToast('Offline. Punches sync automatically when connected.');
    return;
  }
  const queue = readOfflineQueue();
  if (!queue.length) return;

  const remaining = [];
  let synced = 0;

  for (const item of queue) {
    try {
      if (item.locationId && item.lat != null && item.lng != null) {
        const { data: siteRow } = await db
          .from('locations')
          .select('latitude, longitude, radius_meters')
          .eq('id', item.locationId)
          .maybeSingle();
        if (siteRow && haversineMeters(item.lat, item.lng, siteRow.latitude, siteRow.longitude) > Number(siteRow.radius_meters || 150)) {
          continue;
        }
      }

      const blob = dataUrlToBlob(item.selfieDataUrl);
      const fileName = `${item.workDate}_${item.empCode}_${item.punchType}_OFFLINE_${item.id}.jpg`;
      const { error: upErr } = await db.storage.from('selfies').upload(fileName, blob);
      if (upErr) {
        remaining.push(item);
        continue;
      }
      const { data: pubUrl } = db.storage.from('selfies').getPublicUrl(fileName);

      if (item.punchType === 'IN') {
        const { data: existing } = await db
          .from('attendance_logs')
          .select('id')
          .eq('employee_id', item.employeeId)
          .eq('work_date', item.workDate)
          .maybeSingle();
        if (!existing) {
          const { error: insErr } = await db.from('attendance_logs').insert({
            employee_id: item.employeeId,
            location_id: item.locationId,
            work_date: item.workDate,
            clock_in: item.punchedAtIso,
            status: `${item.status} (Synced Offline)`,
            in_lat: item.lat,
            in_lng: item.lng,
            in_accuracy: item.accuracy,
            selfie_url: pubUrl.publicUrl
          });
          if (insErr) {
            remaining.push(item);
            continue;
          }
        }
      } else {
        const { data: existing } = await db
          .from('attendance_logs')
          .select('*')
          .eq('employee_id', item.employeeId)
          .eq('work_date', item.workDate)
          .maybeSingle();
        if (existing) {
          const minsWorked = Math.max(0, Math.round((new Date(item.punchedAtIso).getTime() - new Date(existing.clock_in).getTime()) / 60000));
          const { error: updErr } = await db
            .from('attendance_logs')
            .update({
              clock_out: item.punchedAtIso,
              total_minutes: minsWorked,
              out_selfie_url: pubUrl.publicUrl,
              out_lat: item.lat,
              out_lng: item.lng,
              status: String(existing.status || '').includes('Synced Offline') ? existing.status : `${existing.status} (Synced Offline)`
            })
            .eq('id', existing.id);
          if (updErr) {
            remaining.push(item);
            continue;
          }
        }
      }
      synced += 1;
    } catch {
      remaining.push(item);
    }
  }

  writeOfflineQueue(remaining);
  if (synced > 0) {
    showPunchToast(`Synced ${synced} offline punch(es).`);
    if (isAdminRole(currentUser?.role)) loadAdminDashboard();
    else if (isSupervisorRole(currentUser?.role)) loadSupervisorDashboard();
    else loadEmployeeDashboard();
  }
}

window.addEventListener('online', () => {
  clearGlobalError();
  syncOfflineQueue();
});

async function runAutoClockOutCheck() {
  try {
    const now = new Date();
    const { data: openLogs, error } = await db
      .from('attendance_logs')
      .select('*, locations(*)')
      .is('clock_out', null);

    if (error || !openLogs?.length) return;
    for (const log of openLogs) {
      if (!isAutoClockOutEnabled(log.locations)) continue;
      const autoOutMs = computeAutoClockOutMs(log.work_date, log.locations);
      if (now.getTime() >= autoOutMs) {
        const inMs = new Date(log.clock_in).getTime();
        const effectiveOutMs = Math.max(inMs, autoOutMs);
        const minsWorked = Math.max(0, Math.round((effectiveOutMs - inMs) / 60000));
        const updatedStatus = String(log.status || '').includes('Auto-Out') ? log.status : `${log.status} (Auto-Out)`;
        await db
          .from('attendance_logs')
          .update({
            clock_out: new Date(effectiveOutMs).toISOString(),
            total_minutes: minsWorked,
            is_auto_out: true,
            status: updatedStatus
          })
          .eq('id', log.id);
      }
    }
  } catch (e) {
    console.warn('Auto clock-out check skipped:', e);
  }
}

setInterval(() => {
  if (currentUser) {
    runAutoClockOutCheck();
    if (navigator.onLine && readOfflineQueue().length > 0) syncOfflineQueue();
  }
}, 60000);

// === AUTH & PIN ===
function togglePinVisibility() {
  const input = document.getElementById('uiLoginPin');
  const btn = document.getElementById('uiTogglePinBtn');
  if (!input || !btn) return;
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  btn.innerText = show ? 'Hide' : 'Show';
}

async function login() {
  const code = document.getElementById('uiLoginId').value.trim().toUpperCase();
  const pin = document.getElementById('uiLoginPin').value.trim();
  const errEl = document.getElementById('uiLoginError');
  errEl.innerText = '';
  clearGlobalError();

  if (!code || !pin) {
    errEl.innerText = 'Enter Employee ID and PIN.';
    return;
  }

  try {
    const { data, error, status } = await db
      .from('employees')
      .select('*, locations(*)')
      .eq('emp_code', code)
      .eq('pin_code', pin)
      .eq('is_active', true)
      .maybeSingle();

    if (error) {
      const detail = formatSupabaseOrNetworkError({ ...error, status }, 'Sign-in query failed.');
      errEl.innerText = detail;
      reportGlobalError('Sign-In Database Error', detail);
      return;
    }

    if (!data) {
      errEl.innerText = 'Invalid ID, PIN, or inactive account.';
      return;
    }

    currentUser = data;
    currentLocation = data.locations || null;
    localStorage.setItem('ks_user', JSON.stringify(data));
    initApp();
  } catch (err) {
    const detail = formatSupabaseOrNetworkError(err, 'Network unreachable during sign-in.');
    errEl.innerText = detail;
    reportGlobalError('Sign-In Network Error', detail);
  }
}

function logout() {
  localStorage.removeItem('ks_user');
  if (mediaStream) mediaStream.getTracks().forEach(t => t.stop());
  location.reload();
}

async function changeOwnPin() {
  const isSup = isSupervisorRole(currentUser?.role);
  const msgEl = document.getElementById(isSup ? 'uiSupPinMsg' : 'uiEmpPinMsg');
  const currEl = document.getElementById(isSup ? 'uiSupCurrPin' : 'uiEmpCurrPin');
  const nextEl = document.getElementById(isSup ? 'uiSupNewPin' : 'uiEmpNewPin');

  const currPin = currEl?.value.trim() || '';
  const nextPin = nextEl?.value.trim() || '';
  if (!msgEl || !currentUser) return;

  msgEl.className = 'text-xs text-slate-400';
  msgEl.innerText = '';

  if (currPin !== String(currentUser.pin_code)) {
    msgEl.className = 'text-xs text-rose-400';
    msgEl.innerText = 'Current PIN is incorrect.';
    return;
  }
  if (!/^\d{4,6}$/.test(nextPin)) {
    msgEl.className = 'text-xs text-rose-400';
    msgEl.innerText = 'New PIN must be 4 to 6 digits.';
    return;
  }
  if (nextPin === currPin) {
    msgEl.className = 'text-xs text-amber-400';
    msgEl.innerText = 'New PIN must be different.';
    return;
  }

  const { error, status } = await db.from('employees').update({ pin_code: nextPin }).eq('id', currentUser.id);
  if (error) {
    msgEl.className = 'text-xs text-rose-400';
    msgEl.innerText = formatSupabaseOrNetworkError({ ...error, status }, error.message);
    return;
  }

  currentUser.pin_code = nextPin;
  localStorage.setItem('ks_user', JSON.stringify(currentUser));
  currEl.value = '';
  nextEl.value = '';
  msgEl.className = 'text-xs text-emerald-400 font-semibold';
  msgEl.innerText = 'PIN updated.';
}

function changeSupervisorPin() {
  changeOwnPin();
}

window.onload = () => {
  updateOfflineQueueBadge();
  const saved = localStorage.getItem('ks_user');
  if (saved) {
    try {
      currentUser = JSON.parse(saved);
      currentLocation = currentUser.locations || null;
      initApp();
    } catch {
      localStorage.removeItem('ks_user');
    }
  }
};

async function initApp() {
  document.getElementById('uiLoginScreen').classList.add('hidden');
  document.getElementById('uiLogoutBtn').classList.remove('hidden');
  updateOfflineQueueBadge();

  if (isAdminRole(currentUser.role)) {
    hideLocationOffPrompt();
    document.getElementById('uiAdminScreen').classList.remove('hidden');
    loadAdminDashboard();
  } else if (isSupervisorRole(currentUser.role)) {
    document.getElementById('uiSupScreen').classList.remove('hidden');
    document.getElementById('uiSupBottomNav').classList.remove('hidden');
    setSupervisorSection('uiSupLandingSec');
    loadSupervisorDashboard();
  } else {
    document.getElementById('uiEmpScreen').classList.remove('hidden');
    document.getElementById('uiEmpBottomNav').classList.remove('hidden');
    closeEmpPanels();
    loadEmployeeDashboard();
  }

  if (navigator.onLine && currentUser?.id) {
    try {
      const { data: freshUser, error, status } = await db
        .from('employees')
        .select('*, locations(*)')
        .eq('id', currentUser.id)
        .maybeSingle();

      if (error) {
        reportGlobalError('Profile Sync Error', formatSupabaseOrNetworkError({ ...error, status }));
      } else if (freshUser) {
        const siteChanged = String(freshUser.assigned_location_id || '') !== String(currentUser.assigned_location_id || '');
        currentUser = freshUser;
        currentLocation = freshUser.locations || null;
        localStorage.setItem('ks_user', JSON.stringify(freshUser));
        if (siteChanged) {
          if (isSupervisorRole(currentUser.role)) loadSupervisorDashboard();
          else if (!isAdminRole(currentUser.role)) loadEmployeeDashboard();
        }
      }
    } catch (err) {
      reportGlobalError('Network Sync Error', formatSupabaseOrNetworkError(err, 'Failed to reach server.'));
    }

    runAutoClockOutCheck().catch(() => {});
    syncOfflineQueue().catch(() => {});
  }
}

// === GPS, LOCATION-ON PROMPT, GEOFENCE & MAPS ===
let locationPermissionWatcherBound = false;

function getDeviceLocationSettingsGuide() {
  const ua = navigator.userAgent || '';
  if (/android/i.test(ua)) {
    return 'Android: Swipe down Quick Settings → turn Location ON, or open Settings → Apps → your browser → Permissions → Location → Allow.';
  }
  if (/iphone|ipad|ipod/i.test(ua)) {
    return 'iPhone/iPad: Open Settings → Privacy & Security → Location Services (ON), then select your browser → While Using the App.';
  }
  return 'Device/Browser: Turn on Location in your device settings and click the site permission/lock icon in the address bar to Allow Location.';
}

function showLocationOffPrompt(reasonText = '', hintText = '') {
  if (!currentUser || isAdminRole(currentUser.role)) return;

  const banner = document.getElementById('uiLocationOffBanner');
  const textEl = document.getElementById('uiLocationOffText');
  const hintEl = document.getElementById('uiLocationOffHint');
  const empBtn = document.getElementById('uiEmpLocationOnBtn');
  const supBtn = document.getElementById('uiSupLocationOnBtn');

  if (textEl) {
    textEl.innerText =
      reasonText ||
      'Device Location (GPS) is turned off or blocked. Tap "Turn On Location" to enable GPS and verify your site geofence.';
  }

  if (hintEl) {
    if (hintText) {
      hintEl.innerText = hintText;
      hintEl.classList.remove('hidden');
    } else {
      hintEl.innerText = '';
      hintEl.classList.add('hidden');
    }
  }

  banner?.classList.remove('hidden');
  empBtn?.classList.remove('hidden');
  supBtn?.classList.remove('hidden');

  const empZoneBadge = document.getElementById('uiEmpZoneBadge');
  if (empZoneBadge) {
    empZoneBadge.className = 'text-[10px] font-extrabold uppercase tracking-wider text-amber-400';
    empZoneBadge.innerText = 'LOCATION OFF';
  }

  const supZoneBadge = document.getElementById('uiSupZoneBadge');
  if (supZoneBadge) {
    supZoneBadge.className = 'text-[10px] font-extrabold uppercase tracking-wider text-amber-400';
    supZoneBadge.innerText = 'LOCATION OFF';
  }
}

function hideLocationOffPrompt() {
  document.getElementById('uiLocationOffBanner')?.classList.add('hidden');
  document.getElementById('uiLocationOffHint')?.classList.add('hidden');
  document.getElementById('uiEmpLocationOnBtn')?.classList.add('hidden');
  document.getElementById('uiSupLocationOnBtn')?.classList.add('hidden');
}

function bindLocationPermissionWatcher() {
  if (locationPermissionWatcherBound || !navigator.permissions?.query) return;
  locationPermissionWatcherBound = true;
  navigator.permissions
    .query({ name: 'geolocation' })
    .then(permStatus => {
      permStatus.onchange = () => {
        if (permStatus.state === 'granted') {
          hideLocationOffPrompt();
          refreshGPS();
        } else if (permStatus.state === 'denied') {
          showLocationOffPrompt(
            'Location permission is blocked in browser/app settings.',
            `${getDeviceLocationSettingsGuide()} Then tap "Turn On Location".`
          );
        }
      };
    })
    .catch(() => {});
}

function requestEnableLocation() {
  bindLocationPermissionWatcher();

  if (!navigator.geolocation) {
    showLocationOffPrompt(
      'This browser or device does not support GPS location.',
      getDeviceLocationSettingsGuide()
    );
    return;
  }

  const btnIds = ['uiLocationOnBtn', 'uiEmpLocationOnBtn', 'uiSupLocationOnBtn'];
  btnIds.forEach(id => {
    const b = document.getElementById(id);
    if (b) {
      b.disabled = true;
      b.innerText = 'Locating...';
    }
  });

  navigator.geolocation.getCurrentPosition(
    pos => {
      btnIds.forEach(id => {
        const b = document.getElementById(id);
        if (b) {
          b.disabled = false;
          b.innerText = id === 'uiLocationOnBtn' ? 'Turn On Location' : 'Location On';
        }
      });
      hideLocationOffPrompt();
      refreshGPS();
      showPunchToast(`Location enabled (±${Math.round(pos.coords.accuracy)}m).`);
    },
    geoErr => {
      btnIds.forEach(id => {
        const b = document.getElementById(id);
        if (b) {
          b.disabled = false;
          b.innerText = id === 'uiLocationOnBtn' ? 'Turn On Location' : 'Location On';
        }
      });

      const deviceGuide = getDeviceLocationSettingsGuide();

      if (geoErr?.code === 1) {
        showLocationOffPrompt(
          'Location permission is blocked in your browser or device settings.',
          `${deviceGuide} Then tap "Turn On Location" again.`
        );
      } else if (geoErr?.code === 2) {
        showLocationOffPrompt(
          'Device GPS / Location Services is turned OFF.',
          `${deviceGuide} Then tap "Turn On Location" again.`
        );
      } else {
        showLocationOffPrompt(
          'Unable to get GPS fix (timed out).',
          `${deviceGuide} Move to an open area and tap "Turn On Location".`
        );
      }
      refreshGPS();
    },
    { enableHighAccuracy: true, timeout: 12000, maximumAge: 0 }
  );
}

function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = deg => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function validatePunchGeofence(punchType = 'IN') {
  if (!liveCoords) {
    requestEnableLocation();
    return { ok: false, message: `Turn on Location (GPS) to clock ${punchType === 'IN' ? 'in' : 'out'}.` };
  }
  if (!currentLocation || currentLocation.latitude == null || currentLocation.longitude == null) {
    return { ok: false, message: 'No site assigned to your profile.' };
  }
  const allowed = Number(currentLocation.radius_meters || 150);
  const dist = haversineMeters(liveCoords.latitude, liveCoords.longitude, currentLocation.latitude, currentLocation.longitude);
  if (dist > allowed) {
    return { ok: false, message: `Outside ${currentLocation.name} (${Math.round(dist)}m / ${allowed}m max).` };
  }
  return { ok: true, distanceMeters: Math.round(dist), allowedRadius: allowed };
}

function attachMapTileLayer(mapInstance) {
  const osmLayer = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; OpenStreetMap'
  });

  const cartoLayer = L.tileLayer('https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png', {
    maxZoom: 19,
    subdomains: 'abcd',
    attribution: '&copy; CARTO'
  });

  let tileErrors = 0;
  let switchedToFallback = false;

  osmLayer.on('tileerror', () => {
    tileErrors += 1;
    if (!switchedToFallback && tileErrors >= 3) {
      switchedToFallback = true;
      mapInstance.removeLayer(osmLayer);
      cartoLayer.addTo(mapInstance);
      mapInstance.invalidateSize();
    }
  });

  osmLayer.on('load', () => mapInstance.invalidateSize());
  cartoLayer.on('load', () => mapInstance.invalidateSize());

  osmLayer.addTo(mapInstance);
}

function forceMapResize(mapInstance) {
  if (!mapInstance) return;
  requestAnimationFrame(() => mapInstance.invalidateSize());
  setTimeout(() => mapInstance.invalidateSize(), 150);
  setTimeout(() => mapInstance.invalidateSize(), 500);
}

function getDefaultMapCenter() {
  const lat = Number(currentLocation?.latitude) || Number(liveCoords?.latitude) || 26.483;
  const lng = Number(currentLocation?.longitude) || Number(liveCoords?.longitude) || 90.560;
  return [lat, lng];
}

// === EMPLOYEE MAP ===
function initEmployeeMap() {
  const el = document.getElementById('uiEmpMap');
  if (!el || typeof L === 'undefined') return;

  const [lat, lng] = getDefaultMapCenter();

  if (!empMap) {
    empMap = L.map('uiEmpMap', {
      zoomControl: false,
      preferCanvas: true
    }).setView([lat, lng], 16);
    attachMapTileLayer(empMap);
  } else {
    empMap.setView([lat, lng], 16);
  }

  if (empSiteCircle) {
    empMap.removeLayer(empSiteCircle);
    empSiteCircle = null;
  }

  if (currentLocation?.latitude != null && currentLocation?.longitude != null) {
    empSiteCircle = L.circle([Number(currentLocation.latitude), Number(currentLocation.longitude)], {
      radius: Number(currentLocation.radius_meters) || 150,
      color: '#22d3ee',
      fillColor: '#06b6d4',
      fillOpacity: 0.18
    }).addTo(empMap);
  }

  forceMapResize(empMap);
}

function updateEmployeeGeofenceCard(latitude, longitude, accuracy) {
  const badgeEl = document.getElementById('uiEmpZoneBadge');
  const siteEl = document.getElementById('uiEmpSiteTitle');
  const detailEl = document.getElementById('uiEmpZoneDetail');
  const inBtn = document.getElementById('uiEmpClockInBtn');
  const outBtn = document.getElementById('uiEmpClockOutBtn');

  if (!empMap && document.getElementById('uiEmpMap')) {
    initEmployeeMap();
  }

  if (empMap && typeof L !== 'undefined') {
    const pos = [Number(latitude), Number(longitude)];
    if (!empUserMarker) {
      empUserMarker = L.circleMarker(pos, {
        radius: 8,
        color: '#ffffff',
        weight: 2,
        fillColor: '#06b6d4',
        fillOpacity: 1
      }).addTo(empMap);
    } else {
      empUserMarker.setLatLng(pos);
    }
    empMap.panTo(pos);
    empMap.invalidateSize();
  }

  if (!currentLocation) {
    if (siteEl) siteEl.innerText = 'Unassigned Site';
    if (badgeEl) {
      badgeEl.className = 'text-[10px] font-extrabold uppercase tracking-wider text-amber-400';
      badgeEl.innerText = 'NO SITE';
    }
    if (detailEl) detailEl.innerText = `Accuracy ±${Math.round(accuracy)}m`;
    if (inBtn) inBtn.disabled = true;
    if (outBtn && !outBtn.dataset.completedDay) outBtn.disabled = true;
    return;
  }

  if (siteEl) siteEl.innerText = currentLocation.name;
  const dist = Math.round(
    haversineMeters(latitude, longitude, Number(currentLocation.latitude), Number(currentLocation.longitude))
  );
  const allowed = Number(currentLocation.radius_meters) || 150;
  const inside = dist <= allowed;

  if (inBtn) inBtn.disabled = !inside;
  if (outBtn && !outBtn.dataset.completedDay) outBtn.disabled = !inside;

  if (badgeEl) {
    badgeEl.className = `text-[10px] font-extrabold uppercase tracking-wider ${inside ? 'text-emerald-400' : 'text-rose-400'}`;
    badgeEl.innerText = inside ? 'IN GEOFENCE' : 'OUTSIDE ZONE';
  }
  if (detailEl) {
    detailEl.className = `text-[11px] truncate ${inside ? 'text-emerald-300' : 'text-rose-300'}`;
    detailEl.innerText = `${dist}m from site (Max ${allowed}m)`;
  }
}

// === SUPERVISOR MAP ===
function initSupervisorMap() {
  const el = document.getElementById('uiSupMap');
  if (!el || typeof L === 'undefined') return;

  const [lat, lng] = getDefaultMapCenter();

  if (!supMap) {
    supMap = L.map('uiSupMap', {
      zoomControl: false,
      preferCanvas: true
    }).setView([lat, lng], 16);
    attachMapTileLayer(supMap);
  } else {
    supMap.setView([lat, lng], 16);
  }

  if (supSiteCircle) {
    supMap.removeLayer(supSiteCircle);
    supSiteCircle = null;
  }

  if (currentLocation?.latitude != null && currentLocation?.longitude != null) {
    supSiteCircle = L.circle([Number(currentLocation.latitude), Number(currentLocation.longitude)], {
      radius: Number(currentLocation.radius_meters) || 150,
      color: '#f59e0b',
      fillColor: '#f59e0b',
      fillOpacity: 0.18
    }).addTo(supMap);
  }

  forceMapResize(supMap);
}

function updateSupervisorGeofenceCard(latitude, longitude, accuracy) {
  const badgeEl = document.getElementById('uiSupZoneBadge');
  const detailEl = document.getElementById('uiSupGeoDetail');

  if (!supMap && document.getElementById('uiSupMap')) {
    initSupervisorMap();
  }

  if (supMap && typeof L !== 'undefined') {
    const pos = [Number(latitude), Number(longitude)];
    if (!supUserMarker) {
      supUserMarker = L.circleMarker(pos, {
        radius: 8,
        color: '#ffffff',
        weight: 2,
        fillColor: '#f59e0b',
        fillOpacity: 1
      }).addTo(supMap);
    } else {
      supUserMarker.setLatLng(pos);
    }
    supMap.panTo(pos);
    supMap.invalidateSize();
  }

  if (!currentLocation || currentLocation.latitude == null || currentLocation.longitude == null) {
    if (badgeEl) {
      badgeEl.className = 'text-[10px] font-extrabold uppercase tracking-wider text-amber-400';
      badgeEl.innerText = 'NO SITE';
    }
    if (detailEl) detailEl.innerText = `GPS ±${Math.round(accuracy)}m`;
    return;
  }

  const dist = Math.round(
    haversineMeters(latitude, longitude, Number(currentLocation.latitude), Number(currentLocation.longitude))
  );
  const allowed = Number(currentLocation.radius_meters) || 150;
  const inside = dist <= allowed;

  if (badgeEl) {
    badgeEl.className = `text-[10px] font-extrabold uppercase tracking-wider ${inside ? 'text-emerald-400' : 'text-rose-400'}`;
    badgeEl.innerText = inside ? 'IN GEOFENCE' : 'OUTSIDE ZONE';
  }
  if (detailEl) {
    detailEl.className = `text-[11px] mt-0.5 ${inside ? 'text-emerald-400' : 'text-rose-400'}`;
    detailEl.innerText = `${dist}m away from ${currentLocation.name} (Max ${allowed}m)`;
  }
}

function refreshGPS() {
  bindLocationPermissionWatcher();
  const statusEl = document.getElementById('uiGpsReadout');
  const inBtn = document.getElementById('uiEmpClockInBtn');
  const outBtn = document.getElementById('uiEmpClockOutBtn');
  const supInBtn = document.getElementById('uiSupClockInBtn');
  const supOutBtn = document.getElementById('uiSupClockOutBtn');

  if (statusEl) statusEl.innerText = 'Checking GPS...';
  if (!navigator.geolocation) {
    liveCoords = null;
    if (statusEl) statusEl.innerText = 'GPS unavailable';
    showLocationOffPrompt('GPS geolocation is unavailable on this browser.', getDeviceLocationSettingsGuide());
    return;
  }

  navigator.geolocation.getCurrentPosition(
    pos => {
      hideLocationOffPrompt();
      const { latitude, longitude, accuracy } = pos.coords;
      const ageMs = Date.now() - pos.timestamp;
      if (ageMs > 15000 || accuracy > 120 || accuracy === 0) {
        liveCoords = null;
        if (statusEl) statusEl.innerText = `Weak GPS (±${Math.round(accuracy)}m)`;
        if (inBtn) inBtn.disabled = true;
        if (outBtn && !outBtn.dataset.completedDay) outBtn.disabled = true;
        if (supInBtn) supInBtn.disabled = true;
        if (supOutBtn) supOutBtn.disabled = true;
        return;
      }

      if (gpsReadings.length > 0) {
        const prev = gpsReadings[gpsReadings.length - 1];
        const jump = haversineMeters(prev.lat, prev.lng, latitude, longitude);
        const dt = (Date.now() - prev.time) / 1000;
        if (dt > 0 && jump / dt > 80) {
          liveCoords = null;
          if (statusEl) statusEl.innerText = 'GPS jump blocked';
          return;
        }
      }

      gpsReadings.push({ lat: latitude, lng: longitude, time: Date.now() });
      liveCoords = { latitude, longitude, accuracy };

      const inside =
        currentLocation && currentLocation.latitude != null && currentLocation.longitude != null
          ? haversineMeters(latitude, longitude, currentLocation.latitude, currentLocation.longitude) <= Number(currentLocation.radius_meters || 150)
          : false;

      if (supInBtn) supInBtn.disabled = !inside;
      if (supOutBtn) supOutBtn.disabled = !inside;

      if (statusEl) {
        statusEl.className = 'text-[10px] text-emerald-400 truncate';
        statusEl.innerText = `GPS ±${Math.round(accuracy)}m`;
      }
      updateEmployeeGeofenceCard(latitude, longitude, accuracy);
      updateSupervisorGeofenceCard(latitude, longitude, accuracy);
    },
    geoErr => {
      liveCoords = null;
      if (inBtn) inBtn.disabled = true;
      if (outBtn && !outBtn.dataset.completedDay) outBtn.disabled = true;
      if (supInBtn) supInBtn.disabled = true;
      if (supOutBtn) supOutBtn.disabled = true;

      const codeMap = { 1: 'Location Permission Denied', 2: 'Location Off / Unavailable', 3: 'GPS Timeout' };
      const reason = codeMap[geoErr?.code] || geoErr?.message || 'Turn On Location';
      if (statusEl) {
        statusEl.className = 'text-[10px] text-amber-400 truncate';
        statusEl.innerText = reason;
      }
      const detailEl = document.getElementById('uiEmpZoneDetail');
      if (detailEl) {
        detailEl.className = 'text-[11px] truncate text-amber-300';
        detailEl.innerText = `${reason} — Tap Location On`;
      }
      const supDetailEl = document.getElementById('uiSupGeoDetail');
      if (supDetailEl) {
        supDetailEl.className = 'text-[11px] mt-0.5 text-amber-300';
        supDetailEl.innerText = `${reason} — Tap Location On`;
      }

      showLocationOffPrompt(
        geoErr?.code === 1
          ? 'Location access is blocked. Tap "Turn On Location" or enable Location permission in browser settings.'
          : 'Device Location (GPS) is off. Tap "Turn On Location" and turn on GPS on your phone.',
        getDeviceLocationSettingsGuide()
      );
    },
    { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 }
  );
}

function refreshSupervisorGPS() {
  refreshGPS();
}

// === EMPLOYEE PANELS & CAMERA ===
function setEmpNavActive(key) {
  const map = { clock: 'uiEmpNavClock', menu: 'uiEmpNavMenu', profile: 'uiEmpNavProfile' };
  Object.entries(map).forEach(([k, id]) => {
    const btn = document.getElementById(id);
    if (!btn) return;
    btn.className =
      k === key
        ? 'py-3 text-cyan-400 border-b-2 border-cyan-400'
        : 'py-3 text-slate-400 hover:text-white';
  });
}

function toggleEmpPanel(panelId) {
  const target = document.getElementById(panelId);
  const willOpen = target?.classList.contains('hidden');
  closeEmpPanels();
  if (willOpen && target) {
    target.classList.remove('hidden');
    setEmpNavActive(panelId === 'uiEmpMenuPanel' ? 'menu' : 'profile');
  }
}

function closeEmpPanels() {
  ['uiSelfieDrawer', 'uiEmpMenuPanel', 'uiEmpProfilePanel'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.classList.add('hidden');
  });
  setEmpNavActive('clock');
  forceMapResize(empMap);
}

function cancelSelfieDrawer() {
  if (mediaStream) {
    mediaStream.getTracks().forEach(t => t.stop());
    mediaStream = null;
  }
  capturedBlob = null;
  pendingPunchType = null;
  closeEmpPanels();
}

function openSelfieDrawer(punchType) {
  pendingPunchType = punchType;
  const titleEl = document.getElementById('uiSelfieTitle');
  const confirmBtn = document.getElementById('uiConfirmPunchBtn');

  if (punchType === 'IN') {
    titleEl.innerText = 'Clock In Selfie';
    confirmBtn.innerText = 'Confirm Clock In';
    confirmBtn.className = 'w-full bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-extrabold py-2.5 rounded-xl text-xs';
  } else if (punchType === 'OUT') {
    titleEl.innerText = 'Clock Out Selfie';
    confirmBtn.innerText = 'Confirm Clock Out';
    confirmBtn.className = 'w-full bg-amber-400 hover:bg-amber-300 text-slate-950 font-extrabold py-2.5 rounded-xl text-xs';
  } else {
    titleEl.innerText = 'Selfie Check';
    confirmBtn.classList.add('hidden');
  }

  if (punchType && capturedBlob) confirmBtn.classList.remove('hidden');
  else confirmBtn.classList.add('hidden');

  closeEmpPanels();
  document.getElementById('uiSelfieDrawer').classList.remove('hidden');
}

function showPunchToast(text) {
  if (isSupervisorRole(currentUser?.role)) {
    const el = document.getElementById('uiSupPunchMsg');
    if (el) {
      el.className = 'text-xs min-h-[1rem] font-semibold text-cyan-300';
      el.innerText = text;
    }
    return;
  }
  const wrap = document.getElementById('uiEmpToast');
  const msg = document.getElementById('uiEmpToastText');
  if (msg) msg.innerText = text;
  if (wrap) wrap.classList.remove('hidden');
}

async function startCamera() {
  try {
    mediaStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'user', width: { ideal: 480 }, height: { ideal: 480 } },
      audio: false
    });
    const video = document.getElementById('uiCameraVideo');
    video.srcObject = mediaStream;
    video.classList.remove('hidden');
    document.getElementById('uiCameraPlaceholder').classList.add('hidden');
    document.getElementById('uiSelfieImg').classList.add('hidden');
    document.getElementById('uiSnapBtn').classList.remove('hidden');
  } catch (err) {
    alert(`Camera permission is required (${err?.name || 'Error'}: ${err?.message || 'Access denied'}).`);
  }
}

function captureSelfie() {
  const video = document.getElementById('uiCameraVideo');
  const canvas = document.getElementById('uiSelfieCanvas');
  canvas.width = 360;
  canvas.height = 360;
  const ctx = canvas.getContext('2d');

  ctx.translate(360, 0);
  ctx.scale(-1, 1);
  ctx.drawImage(video, 0, 0, 360, 360);
  ctx.setTransform(1, 0, 0, 1, 0, 0);

  const istStr = new Date()
    .toLocaleString('en-IN', {
      timeZone: IST_TZ,
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true
    })
    .toUpperCase();

  ctx.fillStyle = 'rgba(0,0,0,0.7)';
  ctx.fillRect(0, 312, 360, 48);
  ctx.fillStyle = '#ffffff';
  ctx.font = '11px sans-serif';
  ctx.fillText(`${currentUser.full_name} (${currentUser.emp_code}) • ${pendingPunchType || 'CHECK'}`, 10, 330);
  ctx.fillText(`${istStr} IST`, 10, 348);

  canvas.toBlob(
    blob => {
      capturedBlob = blob;
      const img = document.getElementById('uiSelfieImg');
      img.src = URL.createObjectURL(blob);
      img.classList.remove('hidden');
      video.classList.add('hidden');
      if (mediaStream) mediaStream.getTracks().forEach(t => t.stop());
      if (pendingPunchType) document.getElementById('uiConfirmPunchBtn').classList.remove('hidden');
    },
    'image/jpeg',
    0.65
  );
}

// === EMPLOYEE DASHBOARD & PUNCH ===
async function loadEmployeeDashboard() {
  const today = getISTDateString();
  const siteId = currentUser.assigned_location_id || null;

  document.getElementById('uiEmpFullName').innerText = `${currentUser.full_name} (${currentUser.emp_code})`;
  document.getElementById('uiEmpShortName').innerText = `${currentUser.full_name} (${currentUser.emp_code})`;
  document.getElementById('uiEmpRoleText').innerText = `Role: ${getRoleLabel(currentUser.role)}`;

  if (currentLocation) {
    const autoOut = getAutoClockOutTime(currentLocation).slice(0, 5);
    const autoOutText = isAutoClockOutEnabled(currentLocation) ? `Auto-Out ${formatShiftTime12(autoOut)}` : 'Auto-Out Off';
    document.getElementById('uiEmpSiteMeta').innerText =
      `${currentLocation.name} • ${formatShiftTime12(currentLocation.shift_start)}–${formatShiftTime12(currentLocation.shift_end)} • ${autoOutText}`;
    document.getElementById('uiEmpSiteTitle').innerText = currentLocation.name;
  } else {
    document.getElementById('uiEmpSiteMeta').innerText = 'Site: Unassigned';
    document.getElementById('uiEmpSiteTitle').innerText = 'Unassigned Site';
  }

  initEmployeeMap();
  refreshGPS();

  try {
    const [{ data: holRows, error: holErr }, { data: log, error: logErr }, { data: lastOut }] = await Promise.all([
      db.from('holidays').select('*').eq('holiday_date', today),
      db.from('attendance_logs').select('*').eq('employee_id', currentUser.id).eq('work_date', today).maybeSingle(),
      db
        .from('attendance_logs')
        .select('work_date, clock_out')
        .eq('employee_id', currentUser.id)
        .not('clock_out', 'is', null)
        .order('clock_out', { ascending: false })
        .limit(1)
        .maybeSingle()
    ]);

    if (holErr || logErr) {
      reportGlobalError('Attendance Load Error', formatSupabaseOrNetworkError(holErr || logErr));
      return;
    }

    const holTitle = buildHolidayMapForSite(holRows || [], siteId).get(today) || null;
    const isSun = isSundayDateStr(today);
    const badge = document.getElementById('uiEmpDayBadge');
    if (holTitle) {
      badge.innerText = `Holiday (${holTitle})`;
      badge.classList.remove('hidden');
    } else if (isSun) {
      badge.innerText = 'Sunday';
      badge.classList.remove('hidden');
    } else {
      badge.classList.add('hidden');
    }

    document.getElementById('uiEmpLastPunch').innerText = lastOut?.clock_out
      ? `Last out: ${formatISTTime12(lastOut.clock_out)} (${lastOut.work_date})`
      : 'Last out: --';

    const inBtn = document.getElementById('uiEmpClockInBtn');
    const outBtn = document.getElementById('uiEmpClockOutBtn');
    delete outBtn.dataset.completedDay;

    const inside =
      liveCoords && currentLocation
        ? haversineMeters(liveCoords.latitude, liveCoords.longitude, currentLocation.latitude, currentLocation.longitude) <= Number(currentLocation.radius_meters || 150)
        : false;

    if (log) {
      if (log.clock_out) {
        document.getElementById('uiEmpTodayStatus').innerText = `Done (${formatDurationHHMM(log.total_minutes)})`;
        inBtn.classList.add('hidden');
        outBtn.classList.remove('hidden');
        outBtn.dataset.completedDay = '1';
        outBtn.disabled = true;
      } else {
        document.getElementById('uiEmpTodayStatus').innerText = `In: ${formatISTTime12(log.clock_in)}`;
        inBtn.classList.add('hidden');
        outBtn.classList.remove('hidden');
        outBtn.disabled = !inside;
      }
    } else {
      document.getElementById('uiEmpTodayStatus').innerText = 'Not Punched';
      inBtn.classList.remove('hidden');
      inBtn.disabled = !inside;
      outBtn.classList.add('hidden');
    }

    const monthStart = `${today.slice(0, 7)}-01`;
    const [{ data: monthLogs }, { data: monthHols }] = await Promise.all([
      db.from('attendance_logs').select('*').eq('employee_id', currentUser.id).gte('work_date', monthStart),
      db.from('holidays').select('*').gte('holiday_date', monthStart)
    ]);

    const holMap = buildHolidayMapForSite(monthHols || [], siteId);
    let totalMins = 0;
    let totalOtMins = 0;
    let presentScore = 0;

    (monthLogs || []).forEach(l => {
      totalMins += l.total_minutes || 0;
      const isSunOrHol = isSundayDateStr(l.work_date) || holMap.has(l.work_date);
      totalOtMins += computeDayOvertimeMinutes(l, isSunOrHol);
      presentScore += !isSunOrHol && l.clock_out && isHalfDayWorked(l, false) ? 0.5 : 1;
    });

    document.getElementById('uiEmpStatPresent').innerText = presentScore;
    document.getElementById('uiEmpStatOT').innerText = formatDurationHHMM(totalOtMins);
    document.getElementById('uiEmpStatWorked').innerText = formatDurationHHMM(totalMins);
  } catch (err) {
    reportGlobalError('Dashboard Network Error', formatSupabaseOrNetworkError(err, 'Unable to load dashboard data.'));
  }
}

function initiatePunch(type) {
  const geo = validatePunchGeofence(type);
  if (!geo.ok) {
    showPunchToast(geo.message);
    refreshGPS();
    return;
  }
  if (type === 'IN' && !isSundayDateStr(getISTDateString())) {
    const check = validateEarlyLateClockIn(getISTDateString(), Date.now(), currentLocation);
    if (!check.ok) {
      showPunchToast(check.reason);
      return;
    }
  }
  capturedBlob = null;
  document.getElementById('uiSelfieImg').classList.add('hidden');
  document.getElementById('uiCameraPlaceholder').classList.remove('hidden');
  openSelfieDrawer(type);
  startCamera();
}

async function confirmPendingPunch() {
  if (!pendingPunchType) return;
  const type = pendingPunchType;
  pendingPunchType = null;
  closeEmpPanels();
  await handlePunch(type);
}

async function handlePunch(type) {
  const geo = validatePunchGeofence(type);
  if (!geo.ok) {
    showPunchToast(geo.message);
    return;
  }
  if (!capturedBlob) {
    initiatePunch(type);
    return;
  }

  const today = getISTDateString();
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const siteId = currentUser.assigned_location_id || null;

  if (!navigator.onLine) {
    const canvas = document.getElementById('uiSelfieCanvas');
    const blob = canvas?.toDataURL ? dataUrlToBlob(canvas.toDataURL('image/jpeg', 0.52)) : capturedBlob;
    const selfieDataUrl = await blobToDataUrl(blob);
    capturedBlob = null;
    const check =
      type === 'IN' && !isSundayDateStr(today)
        ? validateEarlyLateClockIn(today, nowMs, currentLocation)
        : { ok: true, label: isSundayDateStr(today) ? 'Overtime (Sunday)' : 'Present' };

    const saved = await enqueueOfflinePunch({
      id: `${nowMs}_${Math.random().toString(36).slice(2, 7)}`,
      employeeId: currentUser.id,
      empCode: currentUser.emp_code,
      locationId: currentLocation?.id || null,
      workDate: today,
      punchType: type,
      punchedAtIso: nowIso,
      status: check.label || 'Present',
      lat: liveCoords.latitude,
      lng: liveCoords.longitude,
      accuracy: liveCoords.accuracy,
      selfieDataUrl
    });
    if (saved) showPunchToast(`Queued offline (${type}).`);
    return;
  }

  if (type === 'IN') {
    const [{ data: holRows }, { data: existing }] = await Promise.all([
      db.from('holidays').select('*').eq('holiday_date', today),
      db.from('attendance_logs').select('id').eq('employee_id', currentUser.id).eq('work_date', today).maybeSingle()
    ]);
    if (existing) {
      showPunchToast('Already clocked in today.');
      return;
    }

    const holTitle = buildHolidayMapForSite(holRows || [], siteId).get(today) || null;
    let status = 'Present';
    if (holTitle) status = `Overtime (Holiday: ${holTitle})`;
    else if (isSundayDateStr(today)) status = 'Overtime (Sunday)';
    else {
      const check = validateEarlyLateClockIn(today, nowMs, currentLocation);
      if (!check.ok) {
        showPunchToast(check.reason);
        return;
      }
      status = check.label;
    }

    const fileName = `${today}_${currentUser.emp_code}_IN_${Date.now()}.jpg`;
    const { error: upErr } = await db.storage.from('selfies').upload(fileName, capturedBlob);
    if (upErr) {
      showPunchToast(formatSupabaseOrNetworkError(upErr));
      return;
    }
    const { data: pubUrl } = db.storage.from('selfies').getPublicUrl(fileName);
    capturedBlob = null;

    const { error, status: httpStatus } = await db.from('attendance_logs').insert({
      employee_id: currentUser.id,
      location_id: currentLocation?.id || null,
      work_date: today,
      clock_in: nowIso,
      status,
      in_lat: liveCoords.latitude,
      in_lng: liveCoords.longitude,
      in_accuracy: liveCoords.accuracy,
      selfie_url: pubUrl.publicUrl
    });
    if (error) showPunchToast(formatSupabaseOrNetworkError({ ...error, status: httpStatus }));
    else {
      showPunchToast(`Clocked In at ${formatISTTime12(nowIso)} (${status})`);
      if (isSupervisorRole(currentUser?.role)) loadSupervisorDashboard();
      else loadEmployeeDashboard();
    }
  } else {
    const { data: existing } = await db
      .from('attendance_logs')
      .select('*')
      .eq('employee_id', currentUser.id)
      .eq('work_date', today)
      .maybeSingle();
    if (!existing) {
      showPunchToast('No Clock In found today.');
      return;
    }

    const fileName = `${today}_${currentUser.emp_code}_OUT_${Date.now()}.jpg`;
    const { error: upErr } = await db.storage.from('selfies').upload(fileName, capturedBlob);
    if (upErr) {
      showPunchToast(formatSupabaseOrNetworkError(upErr));
      return;
    }
    const { data: pubUrl } = db.storage.from('selfies').getPublicUrl(fileName);
    capturedBlob = null;

    const minsWorked = Math.max(0, Math.round((nowMs - new Date(existing.clock_in).getTime()) / 60000));
    let finalStatus = existing.status || 'Present';
    const isSunOrHol = isSundayDateStr(today) || String(finalStatus).startsWith('Overtime');
    const halfDayLimit = getHalfDayMinutes(currentLocation);

    if (!isSunOrHol && minsWorked > 0 && minsWorked < halfDayLimit && !String(finalStatus).includes('Half Day')) {
      finalStatus = `${finalStatus} (Half Day under ${halfDayLimit}m)`;
    } else if (currentLocation?.shift_end && !isSunOrHol) {
      const otStartMs = new Date(buildISTTimestamp(today, currentLocation.shift_end)).getTime() + getOtGraceMinutes(currentLocation) * 60000;
      const shiftEndMs = new Date(buildISTTimestamp(today, currentLocation.shift_end)).getTime();
      if (nowMs > otStartMs && !finalStatus.includes('OT')) finalStatus = `${finalStatus} + OT`;
      else if (nowMs < shiftEndMs - 15 * 60000 && !finalStatus.includes('Early Out')) finalStatus = `${finalStatus} (Early Out)`;
    }

    const { error, status: httpStatus } = await db
      .from('attendance_logs')
      .update({
        clock_out: nowIso,
        total_minutes: minsWorked,
        out_selfie_url: pubUrl.publicUrl,
        out_lat: liveCoords.latitude,
        out_lng: liveCoords.longitude,
        status: finalStatus
      })
      .eq('id', existing.id);

    if (error) showPunchToast(formatSupabaseOrNetworkError({ ...error, status: httpStatus }));
    else {
      showPunchToast(`Clocked Out at ${formatISTTime12(nowIso)} (${formatDurationHHMM(minsWorked)})`);
      if (isSupervisorRole(currentUser?.role)) loadSupervisorDashboard();
      else loadEmployeeDashboard();
    }
  }
}

// === SUPERVISOR VIEW ===
function setSupervisorSection(secId) {
  document.querySelectorAll('.ui-sup-sec').forEach(el => el.classList.add('hidden'));
  document.getElementById(secId)?.classList.remove('hidden');

  const navMap = {
    uiSupLandingSec: 'uiSupNavLanding',
    uiSupMenuSec: 'uiSupNavMenu',
    uiSupProfileSec: 'uiSupNavProfile'
  };
  Object.entries(navMap).forEach(([k, id]) => {
    const btn = document.getElementById(id);
    if (!btn) return;
    btn.className =
      k === secId
        ? 'py-3 text-cyan-400 border-b-2 border-cyan-400'
        : 'py-3 text-slate-400 hover:text-white';
  });

  if (secId === 'uiSupLandingSec') {
    initSupervisorMap();
    forceMapResize(supMap);
  }
}

function switchSupMenuTab(panelId) {
  document.querySelectorAll('.ui-sup-panel').forEach(el => el.classList.add('hidden'));
  document.getElementById(panelId)?.classList.remove('hidden');

  const btnMap = {
    uiSupManualPanel: 'uiSupTabManual',
    uiSupHolidaysPanel: 'uiSupTabHolidays',
    uiSupLogsPanel: 'uiSupTabLogs',
    uiSupHistoryPanel: 'uiSupTabHistory'
  };
  Object.entries(btnMap).forEach(([pId, bId]) => {
    const btn = document.getElementById(bId);
    if (!btn) return;
    btn.className =
      pId === panelId
        ? 'bg-cyan-500 text-slate-950 py-2 px-1 rounded-xl'
        : 'bg-slate-800 text-slate-300 py-2 px-1 rounded-xl';
  });
}

async function loadSupervisorDashboard() {
  const ownSiteId = currentUser.assigned_location_id || null;
  const siteName = currentLocation?.name || (ownSiteId ? 'Assigned Site' : 'Unassigned');
  const today = getISTDateString();

  document.getElementById('uiSupName').innerText = `${currentUser.full_name} (${currentUser.emp_code})`;
  document.getElementById('uiSupSiteInfo').innerText = `Site: ${siteName}`;
  document.getElementById('uiSupSiteBanner').innerText = `${siteName} • ${currentUser.full_name}`;
  document.getElementById('uiSupHolSiteTag').innerText = siteName;

  const holDateEl = document.getElementById('uiSupHolDate');
  if (holDateEl && !holDateEl.value) holDateEl.value = today;

  initSupervisorMap();
  refreshSupervisorGPS();

  const { data: selfLog, error: selfErr } = await db
    .from('attendance_logs')
    .select('*')
    .eq('employee_id', currentUser.id)
    .eq('work_date', today)
    .maybeSingle();

  if (selfErr) {
    reportGlobalError('Supervisor Load Error', formatSupabaseOrNetworkError(selfErr));
    return;
  }

  const ownBox = document.getElementById('uiSupOwnEntryBox');
  if (ownBox) {
    ownBox.innerHTML = selfLog
      ? `
      <div class="bg-slate-950/70 border border-slate-800 rounded-xl p-3 flex items-center justify-between gap-2 text-xs">
        <div>
          <p class="font-bold text-white">${currentUser.full_name} (${currentUser.emp_code})</p>
          <p class="text-slate-400 mt-0.5">In: <b class="text-slate-200">${formatISTTime12(selfLog.clock_in)}</b>${selfLog.clock_out ? ` • Out: <b class="text-slate-200">${formatISTTime12(selfLog.clock_out)}</b> (${formatDurationHHMM(selfLog.total_minutes)})` : ' • Active'}</p>
        </div>
        <span class="px-2.5 py-1 rounded-lg bg-cyan-500/15 text-cyan-300 font-bold text-[11px] shrink-0">${selfLog.status}</span>
      </div>`
      : '<p class="text-xs text-slate-400">No punch recorded today.</p>';
  }

  const supInBtn = document.getElementById('uiSupClockInBtn');
  const supOutBtn = document.getElementById('uiSupClockOutBtn');
  const badge = document.getElementById('uiSupStatusLabel');

  if (selfLog?.clock_out) {
    badge.innerText = `Done (${formatDurationHHMM(selfLog.total_minutes)})`;
    supInBtn.classList.add('hidden');
    supOutBtn.classList.add('hidden');
  } else if (selfLog?.clock_in) {
    badge.innerText = `In: ${formatISTTime12(selfLog.clock_in)}`;
    supInBtn.classList.add('hidden');
    supOutBtn.classList.remove('hidden');
  } else {
    badge.innerText = 'Not Punched Today';
    supInBtn.classList.remove('hidden');
    supOutBtn.classList.add('hidden');
  }

  const crewSelect = document.getElementById('uiSupCrewSelect');
  const logsList = document.getElementById('uiSupSiteLogsList');

  if (!ownSiteId) {
    crewSelect.innerHTML = '<option value="">No site assigned</option>';
    logsList.innerHTML = '<p class="text-xs text-amber-400">Assign a site to view crew logs.</p>';
    loadSupervisorSiteHolidays();
    loadSupervisorSelfHistory(false);
    return;
  }

  const [{ data: crewRows }, { data: siteLogs }] = await Promise.all([
    db.from('employees').select('id, emp_code, full_name, role, assigned_location_id').eq('is_active', true).eq('assigned_location_id', ownSiteId),
    db.from('attendance_logs').select('*, employees!inner(full_name, emp_code, assigned_location_id)').eq('work_date', today).eq('location_id', ownSiteId)
  ]);

  const crew = (crewRows || []).filter(e => !isSupervisorRole(e.role) && !isAdminRole(e.role));
  crewSelect.innerHTML =
    crew.map(e => `<option value="${e.id}" data-loc="${e.assigned_location_id}">${e.full_name} (${e.emp_code})</option>`).join('') ||
    '<option value="">No crew on this site</option>';

  const scopedLogs = (siteLogs || []).filter(
    l =>
      String(l.employee_id) === String(currentUser.id) ||
      !l.employees?.assigned_location_id ||
      String(l.employees.assigned_location_id) === String(ownSiteId)
  );

  logsList.innerHTML =
    scopedLogs
      .map(
        l => `
      <div class="bg-slate-950/70 border border-slate-800 rounded-xl p-3 flex items-center justify-between gap-2 text-xs">
        <div>
          <p class="font-bold text-white">${l.employees?.full_name} (${l.employees?.emp_code})</p>
          <p class="text-slate-400">In: ${formatISTTime12(l.clock_in)}${l.clock_out ? ` • Out: ${formatISTTime12(l.clock_out)} (${formatDurationHHMM(l.total_minutes)})` : ''}</p>
        </div>
        <span class="px-2 py-0.5 rounded bg-cyan-500/15 text-cyan-300 font-semibold text-[10px]">${l.status}</span>
      </div>`
      )
      .join('') || '<p class="text-xs text-slate-400">No logs today.</p>';

  loadSupervisorSiteHolidays();
  loadSupervisorSelfHistory(false);
}

async function loadSupervisorSiteHolidays() {
  const listEl = document.getElementById('uiSupHolidayList');
  const ownSiteId = currentUser?.assigned_location_id || null;
  if (!listEl) return;
  if (!ownSiteId) {
    listEl.innerHTML = '<p class="text-xs text-amber-400">No site assigned.</p>';
    return;
  }

  const { data: hols, error } = await db
    .from('holidays')
    .select('*')
    .eq('location_id', ownSiteId)
    .order('holiday_date', { ascending: true });

  if (error) {
    listEl.innerHTML = `<p class="text-xs text-rose-400">${formatSupabaseOrNetworkError(error)}</p>`;
    return;
  }

  listEl.innerHTML =
    (hols || [])
      .map(
        h => `
      <div class="bg-slate-950/70 border border-slate-800 rounded-xl p-3 flex items-center justify-between gap-2 text-xs">
        <div>
          <p class="font-bold text-white">${h.title}</p>
          <p class="text-amber-300">${formatDisplayDateDDMMYYYY(h.holiday_date)} (${getWeekdayName(h.holiday_date)})</p>
        </div>
        <button type="button" onclick="deleteSupervisorSiteHoliday('${h.id}')" class="bg-rose-500/15 hover:bg-rose-500/25 text-rose-300 border border-rose-500/30 px-2.5 py-1 rounded-lg font-semibold">
          Delete
        </button>
      </div>`
      )
      .join('') || '<p class="text-xs text-slate-400">No site holidays added yet.</p>';
}

async function addSupervisorSiteHoliday() {
  const msgEl = document.getElementById('uiSupHolMsg');
  const titleEl = document.getElementById('uiSupHolTitle');
  const dateEl = document.getElementById('uiSupHolDate');
  const ownSiteId = currentUser?.assigned_location_id || null;

  if (!ownSiteId) {
    msgEl.className = 'text-xs text-rose-400';
    msgEl.innerText = 'No site assigned.';
    return;
  }

  const title = titleEl.value.trim();
  const holidayDate = dateEl.value;
  if (!title || !holidayDate) {
    msgEl.className = 'text-xs text-rose-400';
    msgEl.innerText = 'Enter holiday title and date.';
    return;
  }

  const { error } = await db.from('holidays').insert({ title, holiday_date: holidayDate, location_id: ownSiteId });
  if (error) {
    msgEl.className = 'text-xs text-rose-400';
    msgEl.innerText = formatSupabaseOrNetworkError(error);
    return;
  }

  titleEl.value = '';
  msgEl.className = 'text-xs text-emerald-400 font-semibold';
  msgEl.innerText = 'Site holiday saved.';
  loadSupervisorSiteHolidays();
}

async function deleteSupervisorSiteHoliday(id) {
  const ownSiteId = currentUser?.assigned_location_id || null;
  if (!ownSiteId) return;
  const { data: hol } = await db.from('holidays').select('*').eq('id', id).eq('location_id', ownSiteId).maybeSingle();
  const confirmed = await requestConfirmModal({
    badge: 'Site Holiday Delete',
    title: 'Confirm Delete Site Holiday',
    confirmText: 'Delete Holiday',
    accent: 'amber',
    rows: [
      { label: 'Holiday', value: hol?.title || 'Site Holiday' },
      { label: 'Date', value: hol?.holiday_date || '--' }
    ]
  });
  if (!confirmed) return;
  const { error } = await db.from('holidays').delete().eq('id', id).eq('location_id', ownSiteId);
  if (error) return alert(formatSupabaseOrNetworkError(error));
  loadSupervisorSiteHolidays();
}

async function submitManualAttendance() {
  const msgEl = document.getElementById('uiSupManualMsg');
  const select = document.getElementById('uiSupCrewSelect');
  const employeeId = select.value;
  const crewLabel = select.options[select.selectedIndex]?.text || 'Selected Crew';
  const empLocId = select.options[select.selectedIndex]?.dataset?.loc || currentLocation?.id || null;
  const punchType = document.getElementById('uiSupManualType').value;
  const statusVal = document.getElementById('uiSupManualStatus').value;
  const remark = document.getElementById('uiSupManualRemark').value.trim();

  if (!employeeId) {
    msgEl.className = 'text-xs text-rose-400';
    msgEl.innerText = 'Select a crew member.';
    return;
  }

  const today = getISTDateString();
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const baseStatus = isSundayDateStr(today) && statusVal === 'Present' ? 'Overtime (Sunday)' : statusVal;
  const taggedStatus = formatStatusWithRemark(baseStatus, `Manual by ${currentUser.emp_code}`, remark);

  if (punchType === 'IN') {
    const { data: existing } = await db
      .from('attendance_logs')
      .select('id')
      .eq('employee_id', employeeId)
      .eq('work_date', today)
      .maybeSingle();

    if (existing) {
      msgEl.className = 'text-xs text-amber-400';
      msgEl.innerText = 'Already clocked in today.';
      return;
    }

    const confirmed = await requestConfirmModal({
      badge: 'Supervisor Manual Entry • Clock In',
      title: 'Confirm Manual Clock In',
      confirmText: 'Save Clock In',
      accent: 'emerald',
      rows: [
        { label: 'Crew', value: crewLabel },
        { label: 'Date', value: formatDisplayDateDDMMYYYY(today) },
        { label: 'Time', value: formatISTTime12(nowIso) },
        { label: 'Status', value: baseStatus },
        { label: 'Remark', value: remark || 'None' }
      ]
    });

    if (!confirmed) {
      msgEl.className = 'text-xs text-amber-400';
      msgEl.innerText = 'Manual Clock In cancelled.';
      return;
    }

    const { error } = await db.from('attendance_logs').insert({
      employee_id: employeeId,
      location_id: empLocId,
      work_date: today,
      clock_in: nowIso,
      status: taggedStatus,
      in_lat: currentLocation?.latitude || null,
      in_lng: currentLocation?.longitude || null,
      selfie_url: null
    });

    if (error) {
      msgEl.className = 'text-xs text-rose-400';
      msgEl.innerText = formatSupabaseOrNetworkError(error);
      return;
    }

    document.getElementById('uiSupManualRemark').value = '';
    msgEl.className = 'text-xs text-emerald-400 font-semibold';
    msgEl.innerText = 'Manual Clock In saved.';
    loadSupervisorDashboard();
  } else {
    const { data: existing } = await db
      .from('attendance_logs')
      .select('*')
      .eq('employee_id', employeeId)
      .eq('work_date', today)
      .maybeSingle();

    if (!existing) {
      msgEl.className = 'text-xs text-rose-400';
      msgEl.innerText = 'No Clock In found today.';
      return;
    }

    const minsWorked = Math.max(0, Math.round((nowMs - new Date(existing.clock_in).getTime()) / 60000));

    const confirmed = await requestConfirmModal({
      badge: 'Supervisor Manual Entry • Clock Out',
      title: 'Confirm Manual Clock Out',
      confirmText: 'Save Clock Out',
      accent: 'amber',
      rows: [
        { label: 'Crew', value: crewLabel },
        { label: 'Date', value: formatDisplayDateDDMMYYYY(today) },
        { label: 'Clock In', value: formatISTTime12(existing.clock_in) },
        { label: 'Clock Out', value: `${formatISTTime12(nowIso)} (${formatDurationHHMM(minsWorked)})` },
        { label: 'Remark', value: remark || 'None' }
      ]
    });

    if (!confirmed) {
      msgEl.className = 'text-xs text-amber-400';
      msgEl.innerText = 'Manual Clock Out cancelled.';
      return;
    }

    const { error } = await db
      .from('attendance_logs')
      .update({ clock_out: nowIso, total_minutes: minsWorked })
      .eq('id', existing.id);

    if (error) {
      msgEl.className = 'text-xs text-rose-400';
      msgEl.innerText = formatSupabaseOrNetworkError(error);
      return;
    }

    document.getElementById('uiSupManualRemark').value = '';
    msgEl.className = 'text-xs text-emerald-400 font-semibold';
    msgEl.innerText = 'Manual Clock Out saved.';
    loadSupervisorDashboard();
  }
}

async function loadSupervisorSelfHistory(resetDates = false) {
  const listEl = document.getElementById('uiSupHistoryList');
  const labelEl = document.getElementById('uiSupHistRangeLabel');
  const startEl = document.getElementById('uiSupHistStart');
  const endEl = document.getElementById('uiSupHistEnd');
  if (!listEl || !currentUser) return;

  const today = getISTDateString();
  const monthStart = `${today.slice(0, 7)}-01`;
  if (resetDates || !startEl.value) startEl.value = monthStart;
  if (resetDates || !endEl.value) endEl.value = today;

  const rangeStart = startEl.value || monthStart;
  const rangeEnd = endEl.value || today;
  if (rangeStart > rangeEnd) {
    listEl.innerHTML = '<p class="text-rose-400">Invalid date range.</p>';
    return;
  }

  labelEl.innerText = `${formatDisplayDateDDMMYYYY(rangeStart)} – ${formatDisplayDateDDMMYYYY(rangeEnd)}`;
  const siteId = currentUser.assigned_location_id || null;

  const [{ data: logs }, { data: hols }] = await Promise.all([
    db
      .from('attendance_logs')
      .select('*, locations(shift_end, ot_grace_minutes, half_day_minutes)')
      .eq('employee_id', currentUser.id)
      .gte('work_date', rangeStart)
      .lte('work_date', rangeEnd)
      .order('work_date', { ascending: false }),
    db.from('holidays').select('*').gte('holiday_date', rangeStart).lte('holiday_date', rangeEnd)
  ]);

  const holMap = buildHolidayMapForSite(hols || [], siteId);
  const logMap = new Map((logs || []).map(l => [l.work_date, l]));

  let fullDays = 0;
  let halfDays = 0;
  let totalWorked = 0;
  let totalOT = 0;

  const dates = enumerateDateRange(rangeStart, rangeEnd);
  dates.forEach(d => {
    const log = logMap.get(d);
    if (!log) return;
    const isSunOrHol = isSundayDateStr(d) || holMap.has(d);
    totalWorked += log.clock_out ? Math.max(0, log.total_minutes || 0) : 0;
    totalOT += log.clock_out ? computeDayOvertimeMinutes(log, isSunOrHol) : 0;
    if (!isSunOrHol) {
      if (log.clock_out && isHalfDayWorked(log, false)) halfDays += 1;
      else fullDays += 1;
    }
  });

  document.getElementById('uiSupStatPresent').innerText = fullDays + halfDays * 0.5;
  document.getElementById('uiSupStatWorked').innerText = formatDurationHHMM(totalWorked);
  document.getElementById('uiSupStatOT').innerText = formatDurationHHMM(totalOT);

  listEl.innerHTML = [...dates]
    .reverse()
    .map(d => {
      const log = logMap.get(d);
      const holTitle = holMap.get(d);
      const isSun = isSundayDateStr(d);
      if (log) {
        const ot = log.clock_out ? computeDayOvertimeMinutes(log, isSun || Boolean(holTitle)) : 0;
        const remarkTag = getEmployeeVisibleRemark(log.status);
        return `<div class="bg-slate-950/70 border border-slate-800 rounded-xl px-3 py-2 flex items-center justify-between gap-2"><div><p class="font-bold text-white">${formatDisplayDateDDMMYYYY(d)}</p><p class="text-[11px] text-slate-400">In: ${formatTime12Lower(log.clock_in)} • Out: ${log.clock_out ? formatTime12Lower(log.clock_out) : 'Active'}${remarkTag ? ` • <span class="text-amber-300">${remarkTag}</span>` : ''}</p></div><span class="px-2 py-0.5 rounded bg-amber-500/15 text-amber-300 font-bold text-[10px] shrink-0">OT ${formatDurationHHMM(ot)}</span></div>`;
      }
      if (holTitle) return `<div class="bg-amber-500/10 border border-amber-500/30 rounded-xl px-3 py-2 flex justify-between text-amber-300"><span>${formatDisplayDateDDMMYYYY(d)}</span><span>${holTitle}</span></div>`;
      if (isSun) return `<div class="bg-slate-950/50 border border-slate-800 rounded-xl px-3 py-2 flex justify-between text-slate-300"><span>${formatDisplayDateDDMMYYYY(d)}</span><span>Sunday</span></div>`;
      if (d > today) return '';
      return `<div class="bg-rose-500/10 border border-rose-500/30 rounded-xl px-3 py-2 flex justify-between text-rose-300"><span>${formatDisplayDateDDMMYYYY(d)}</span><span>Leave</span></div>`;
    })
    .filter(Boolean)
    .join('');
}

async function buildEmployeeRangeRows(startDate, endDate) {
  const today = getISTDateString();
  const siteId = currentUser.assigned_location_id || null;
  const [{ data: logs }, { data: hols }] = await Promise.all([
    db
      .from('attendance_logs')
      .select('*, locations(name, shift_end, ot_grace_minutes, half_day_minutes)')
      .eq('employee_id', currentUser.id)
      .gte('work_date', startDate)
      .lte('work_date', endDate)
      .order('work_date', { ascending: true }),
    db.from('holidays').select('*').gte('holiday_date', startDate).lte('holiday_date', endDate)
  ]);

  const holMap = buildHolidayMapForSite(hols || [], siteId);
  const logMap = new Map((logs || []).map(l => [l.work_date, l]));

  let fullDays = 0;
  let halfDays = 0;
  let leaveDays = 0;
  let sundayCount = 0;
  let holidayCount = 0;
  let totalOtMins = 0;
  let totalWorkedMins = 0;
  const entries = [];

  enumerateDateRange(startDate, endDate).forEach(d => {
    const isSun = isSundayDateStr(d);
    const holTitle = holMap.get(d) || null;
    const isHol = Boolean(holTitle);
    const isFuture = d > today;
    if (isSun) sundayCount += 1;
    if (isHol) holidayCount += 1;

    const dayLabel = isHol ? `Holiday (${holTitle})` : isSun ? 'Sunday' : getWeekdayName(d);
    const log = logMap.get(d);

    if (log) {
      const isSunOrHol = isSun || isHol;
      const worked = log.clock_out ? Math.max(0, log.total_minutes || 0) : 0;
      const ot = log.clock_out ? computeDayOvertimeMinutes(log, isSunOrHol) : 0;
      totalWorkedMins += worked;
      totalOtMins += ot;

      let dayStatus = 'Present';
      if (!isSunOrHol) {
        if (log.clock_out && isHalfDayWorked(log, false)) {
          halfDays += 1;
          dayStatus = 'Half Day';
        } else {
          fullDays += 1;
        }
      } else {
        dayStatus = String(log.status || 'Overtime').replace(/\s*\((?:Added|Updated|Edited|Force-Out|Manual)[^)]*\)/gi, '').trim() || 'Overtime';
      }

      const remarkTag = getEmployeeVisibleRemark(log.status);
      if (remarkTag && !dayStatus.includes(remarkTag)) {
        dayStatus = `${dayStatus} ${remarkTag}`;
      }

      entries.push({
        dateStr: formatDisplayDateDDMMYYYY(d),
        dayLabel,
        status: dayStatus,
        kind: dayStatus.startsWith('Half Day') ? 'half' : 'present',
        firstIn: formatTime12Lower(log.clock_in),
        lastOut: log.clock_out ? formatTime12Lower(log.clock_out) : 'Active',
        workedStr: formatDurationHHMM(worked),
        otStr: formatDurationHHMM(ot)
      });
    } else if (isHol) {
      entries.push({ dateStr: formatDisplayDateDDMMYYYY(d), dayLabel, status: 'Holiday', kind: 'holiday', firstIn: '-', lastOut: '-', workedStr: '00h:00m', otStr: '00h:00m' });
    } else if (isSun) {
      entries.push({ dateStr: formatDisplayDateDDMMYYYY(d), dayLabel, status: 'Sunday', kind: 'sunday', firstIn: '-', lastOut: '-', workedStr: '00h:00m', otStr: '00h:00m' });
    } else if (!isFuture) {
      leaveDays += 1;
      entries.push({ dateStr: formatDisplayDateDDMMYYYY(d), dayLabel, status: 'Leave', kind: 'leave', firstIn: '-', lastOut: '-', workedStr: '00h:00m', otStr: '00h:00m' });
    }
  });

  const presentScore = fullDays + halfDays * 0.5;
  const totalPaidDays = presentScore + holidayCount + sundayCount;

  return {
    entries,
    fullDays,
    halfDays,
    presentScore,
    totalPaidDays,
    leaveDays,
    sundayCount,
    holidayCount,
    totalOtStr: formatDurationHHMM(totalOtMins),
    totalWorkedStr: formatDurationHHMM(totalWorkedMins)
  };
}

// === OFFICIAL STYLING HELPERS FOR XLSX, CSV & PDF ===
const EXCEL_STYLES = {
  bannerFill: { fgColor: { rgb: '0F172A' } },
  subBannerFill: { fgColor: { rgb: '1E293B' } },
  headerFill: { fgColor: { rgb: '0C4A6E' } },
  subHeaderFill: { fgColor: { rgb: '164E63' } },
  zebraFill: { fgColor: { rgb: 'F8FAFC' } },
  whiteFill: { fgColor: { rgb: 'FFFFFF' } },
  sundayFill: { fgColor: { rgb: 'F1F5F9' } },
  holidayFill: { fgColor: { rgb: 'FEF3C7' } },
  absentFill: { fgColor: { rgb: 'FFE4E6' } },
  summaryFill: { fgColor: { rgb: 'E0F2FE' } },
  paidFill: { fgColor: { rgb: 'DCFCE7' } },
  thinBorder: {
    top: { style: 'thin', color: { rgb: 'CBD5E1' } },
    bottom: { style: 'thin', color: { rgb: 'CBD5E1' } },
    left: { style: 'thin', color: { rgb: 'CBD5E1' } },
    right: { style: 'thin', color: { rgb: 'CBD5E1' } }
  },
  headerBorder: {
    top: { style: 'thin', color: { rgb: '082F49' } },
    bottom: { style: 'medium', color: { rgb: '38BDF8' } },
    left: { style: 'thin', color: { rgb: '082F49' } },
    right: { style: 'thin', color: { rgb: '082F49' } }
  },
  summaryBorder: {
    top: { style: 'thin', color: { rgb: '64748B' } },
    bottom: { style: 'medium', color: { rgb: '0F172A' } },
    left: { style: 'thin', color: { rgb: '94A3B8' } },
    right: { style: 'thin', color: { rgb: '94A3B8' } }
  }
};

function applyExcelCellStyle(ws, r, c, styleObj) {
  const addr = XLSX.utils.encode_cell({ r, c });
  if (!ws[addr]) ws[addr] = { t: 's', v: '' };
  ws[addr].s = styleObj;
}

function buildPrintableSheetMarkup(title, startDate, endDate, report) {
  const rowsHtml = report.entries
    .map((r, idx) => {
      const rowBg =
        r.kind === 'holiday'
          ? 'background:#fffbeb;'
          : r.kind === 'leave'
            ? 'background:#fff1f2;'
            : idx % 2 === 1
              ? 'background:#f8fafc;'
              : 'background:#ffffff;';
      const badgeColor =
        r.kind === 'holiday'
          ? 'background:#fef3c7;color:#92400e;border:1px solid #fcd34d;'
          : r.kind === 'leave'
            ? 'background:#ffe4e6;color:#9f1239;border:1px solid #fda4af;'
            : r.kind === 'half'
              ? 'background:#ffedd5;color:#9a3412;border:1px solid #fdba74;'
              : r.kind === 'sunday'
                ? 'background:#e2e8f0;color:#334155;border:1px solid #cbd5e1;'
                : 'background:#dcfce7;color:#166534;border:1px solid #86efac;';

      return `
      <tr style="${rowBg}">
        <td style="text-align:center;font-weight:700;white-space:nowrap;">${r.dateStr}</td>
        <td>${r.dayLabel}</td>
        <td style="text-align:center;"><span style="display:inline-block;padding:2px 7px;border-radius:999px;font-size:9.5px;font-weight:700;${badgeColor}">${r.status}</span></td>
        <td style="text-align:center;white-space:nowrap;">${r.firstIn}</td>
        <td style="text-align:center;white-space:nowrap;">${r.lastOut}</td>
        <td style="text-align:center;font-weight:600;white-space:nowrap;">${r.workedStr}</td>
        <td style="text-align:center;font-weight:700;color:#0369a1;white-space:nowrap;">${r.otStr}</td>
      </tr>`;
    })
    .join('');

  return `
  <div id="ksPdfRoot" style="font-family:'Segoe UI',system-ui,-apple-system,sans-serif;color:#0f172a;font-size:11px;background:#fff;padding:12px;">
    <style>
      #ksPdfRoot .hdr{display:flex;justify-content:space-between;align-items:center;background:linear-gradient(135deg,#0f172a 0%,#0c4a6e 100%);color:#fff;padding:13px 16px;border-radius:10px;border-bottom:3px solid #38bdf8;margin-bottom:11px;}
      #ksPdfRoot .hdr-sub{font-size:11px;color:#e0f2fe;margin-top:2px;}
      #ksPdfRoot .kpis{display:grid;grid-template-columns:repeat(7,1fr);gap:7px;margin-bottom:12px;}
      #ksPdfRoot .kpi{border:1px solid #cbd5e1;border-top:3px solid #0284c7;border-radius:8px;padding:7px 8px;background:#f8fafc;}
      #ksPdfRoot .kpi.paid{border-top-color:#16a34a;background:#f0fdf4;}
      #ksPdfRoot .kpi span{display:block;font-size:9px;font-weight:700;text-transform:uppercase;color:#475569;letter-spacing:0.03em;}
      #ksPdfRoot .kpi b{display:block;font-size:13px;font-weight:800;color:#0f172a;margin-top:2px;}
      #ksPdfRoot table{width:100%;border-collapse:collapse;border:1.5px solid #0f172a;}
      #ksPdfRoot th{background:#0f172a;color:#f8fafc;padding:7px 8px;border:1px solid #334155;font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:0.04em;}
      #ksPdfRoot td{padding:6px 8px;border:1px solid #cbd5e1;font-size:10.5px;}
      #ksPdfRoot .ftr{margin-top:10px;display:flex;justify-content:space-between;font-size:9.5px;color:#64748b;border-top:1px solid #e2e8f0;padding-top:6px;}
    </style>
    <div class="hdr">
      <div>
        <div style="font-size:10px;font-weight:700;letter-spacing:0.08em;color:#7dd3fc;text-transform:uppercase;">Official Attendance &amp; Overtime Statement</div>
        <div style="font-size:15px;font-weight:800;margin-top:1px;">KS ELECTRO SOLUTIONS — ${title}</div>
        <div class="hdr-sub">${currentUser.full_name} (${currentUser.emp_code}) • Site: ${currentLocation?.name || 'Assigned Site'}</div>
      </div>
      <div style="text-align:right;">
        <div style="font-size:10px;color:#bae6fd;text-transform:uppercase;font-weight:700;">Statement Period</div>
        <div style="font-size:12px;font-weight:800;margin-top:2px;">${formatDisplayDateDDMMYYYY(startDate)} – ${formatDisplayDateDDMMYYYY(endDate)}</div>
      </div>
    </div>
    <div class="kpis">
      <div class="kpi"><span>Present Days</span><b>${report.presentScore}</b></div>
      <div class="kpi"><span>Holidays</span><b>${report.holidayCount}</b></div>
      <div class="kpi"><span>Sundays</span><b>${report.sundayCount}</b></div>
      <div class="kpi paid"><span>Total Paid</span><b>${report.totalPaidDays}</b></div>
      <div class="kpi"><span>Leave Days</span><b>${report.leaveDays}</b></div>
      <div class="kpi"><span>Total Worked</span><b>${report.totalWorkedStr}</b></div>
      <div class="kpi"><span>Total OT</span><b>${report.totalOtStr}</b></div>
    </div>
    <table>
      <thead>
        <tr>
          <th style="width:12%;">Date</th>
          <th style="width:20%;">Day / Occasion</th>
          <th style="width:16%;">Status</th>
          <th style="width:13%;">Clock In</th>
          <th style="width:13%;">Clock Out</th>
          <th style="width:13%;">Worked</th>
          <th style="width:13%;">Overtime</th>
        </tr>
      </thead>
      <tbody>${rowsHtml}</tbody>
    </table>
    <div class="ftr">
      <span>Formula: Total Paid Days = Present Days + Holidays + Sundays</span>
      <span>KS Electro Solutions • IST Official Record</span>
    </div>
  </div>`;
}

async function renderPrintableSheet(title, startDate, endDate, report, preOpenedWin = null) {
  const sheetMarkup = buildPrintableSheetMarkup(title, startDate, endDate, report);
  const fileName = `${currentUser.emp_code}_${startDate}_to_${endDate}.pdf`;

  if (typeof html2pdf !== 'undefined') {
    if (preOpenedWin && !preOpenedWin.closed) preOpenedWin.close();
    const wrapper = document.createElement('div');
    wrapper.style.position = 'fixed';
    wrapper.style.left = '-9999px';
    wrapper.style.top = '0';
    wrapper.style.width = '1050px';
    wrapper.innerHTML = sheetMarkup;
    document.body.appendChild(wrapper);

    try {
      await html2pdf()
        .set({
          margin: [8, 8, 8, 8],
          filename: fileName,
          image: { type: 'jpeg', quality: 0.98 },
          html2canvas: { scale: 2, useCORS: true, backgroundColor: '#ffffff' },
          jsPDF: { unit: 'mm', format: 'a4', orientation: 'landscape' }
        })
        .from(wrapper.firstElementChild)
        .save();
      showPunchToast('PDF downloaded.');
      return;
    } catch (err) {
      console.warn('Direct PDF failed, falling back to print view:', err);
    } finally {
      wrapper.remove();
    }
  }

  const html = `<!DOCTYPE html><html><head><meta charset="UTF-8"/><title>${title}</title>
  <style>@page{size:A4 landscape;margin:10mm;}body{margin:0;background:#fff;}</style>
  </head><body>${sheetMarkup}
  <script>window.onload=()=>setTimeout(()=>window.print(),150);<\/script></body></html>`;

  const win = preOpenedWin && !preOpenedWin.closed ? preOpenedWin : window.open('', '_blank');
  if (!win) {
    showPunchToast('Allow pop-ups or check internet to download PDF.');
    return;
  }
  win.document.open();
  win.document.write(html);
  win.document.close();
}

function buildOfficialSingleSheetRows(startDate, endDate, report) {
  return [
    ['KS ELECTRO SOLUTIONS — OFFICIAL ATTENDANCE & OVERTIME SHEET'],
    [`Employee: ${currentUser.full_name} (${currentUser.emp_code})`, `Site: ${currentLocation?.name || 'Assigned Site'}`, `Period: ${formatDisplayDateDDMMYYYY(startDate)} to ${formatDisplayDateDDMMYYYY(endDate)}`],
    [],
    ['Date', 'Day / Occasion', 'Status', 'Clock In', 'Clock Out', 'Worked', 'Overtime'],
    ...report.entries.map(r => [r.dateStr, r.dayLabel, r.status, r.firstIn, r.lastOut, r.workedStr, r.otStr]),
    [],
    ['Summary Metric', 'Value', 'Notes'],
    ['Present Days', report.presentScore, 'Full = 1.0, Half Day = 0.5'],
    ['Holidays', report.holidayCount, 'Applicable site/all-site holidays'],
    ['Sundays', report.sundayCount, 'Sundays in selected range'],
    ['Total Paid Days', report.totalPaidDays, 'Present Days + Holidays + Sundays'],
    ['Leave Days', report.leaveDays, 'Unpunched working days'],
    ['Total Worked', report.totalWorkedStr, 'Cumulative worked duration'],
    ['Total OT', report.totalOtStr, 'Cumulative overtime duration']
  ];
}

function styleOfficialSingleSheet(ws, totalRows) {
  ws['!merges'] = [
    { s: { r: 0, c: 0 }, e: { r: 0, c: 6 } },
    { s: { r: 1, c: 2 }, e: { r: 1, c: 6 } }
  ];
  ws['!cols'] = [
    { wch: 15 },
    { wch: 24 },
    { wch: 26 },
    { wch: 14 },
    { wch: 14 },
    { wch: 14 },
    { wch: 14 }
  ];
  ws['!rows'] = [{ hpt: 26 }, { hpt: 20 }, { hpt: 10 }, { hpt: 22 }];

  for (let c = 0; c < 7; c++) {
    applyExcelCellStyle(ws, 0, c, {
      font: { bold: true, sz: 13, color: { rgb: 'FFFFFF' } },
      fill: EXCEL_STYLES.bannerFill,
      alignment: { horizontal: 'left', vertical: 'center' },
      border: EXCEL_STYLES.headerBorder
    });
    applyExcelCellStyle(ws, 1, c, {
      font: { bold: true, sz: 10, color: { rgb: '0F172A' } },
      fill: { fgColor: { rgb: 'E2E8F0' } },
      alignment: { horizontal: 'left', vertical: 'center' },
      border: EXCEL_STYLES.thinBorder
    });
    applyExcelCellStyle(ws, 3, c, {
      font: { bold: true, sz: 10, color: { rgb: 'FFFFFF' } },
      fill: EXCEL_STYLES.headerFill,
      alignment: { horizontal: 'center', vertical: 'center' },
      border: EXCEL_STYLES.headerBorder
    });
  }

  for (let r = 4; r < totalRows; r++) {
    const label = String(ws[XLSX.utils.encode_cell({ r, c: 0 })]?.v || '');
    const isSummaryHdr = label === 'Summary Metric';
    const isPaidRow = label === 'Total Paid Days';
    const isSummaryRow = ['Present Days', 'Holidays', 'Sundays', 'Total Paid Days', 'Leave Days', 'Total Worked', 'Total OT'].includes(label);

    for (let c = 0; c < 7; c++) {
      let fill = r % 2 === 1 ? EXCEL_STYLES.zebraFill : EXCEL_STYLES.whiteFill;
      let bold = isPaidRow || c === 0;
      let color = '0F172A';
      if (isSummaryHdr) {
        fill = EXCEL_STYLES.subHeaderFill;
        bold = true;
        color = 'FFFFFF';
      } else if (isPaidRow) {
        fill = EXCEL_STYLES.paidFill;
        color = '14532D';
      } else if (isSummaryRow) {
        fill = EXCEL_STYLES.summaryFill;
      }

      applyExcelCellStyle(ws, r, c, {
        font: { bold, sz: 10, color: { rgb: color } },
        fill,
        alignment: { horizontal: c === 1 || c === 2 ? 'left' : 'center', vertical: 'center' },
        border: isSummaryRow || isSummaryHdr ? EXCEL_STYLES.summaryBorder : EXCEL_STYLES.thinBorder
      });
    }
  }
}

async function exportMyAttendanceReport() {
  if (typeof XLSX === 'undefined') return showPunchToast('Excel library unavailable.');
  const today = getISTDateString();
  const startDate = document.getElementById('uiEmpRangeStart')?.value || `${today.slice(0, 7)}-01`;
  const endDate = document.getElementById('uiEmpRangeEnd')?.value || today;
  if (startDate > endDate) return showPunchToast('Invalid date range.');
  const report = await buildEmployeeRangeRows(startDate, endDate);
  const rows = buildOfficialSingleSheetRows(startDate, endDate, report);
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(rows);
  styleOfficialSingleSheet(ws, rows.length);
  XLSX.utils.book_append_sheet(wb, ws, 'Attendance');
  XLSX.writeFile(wb, `${currentUser.emp_code}_${startDate}_to_${endDate}.xlsx`);
}

async function exportSupervisorAttendancePDF() {
  const today = getISTDateString();
  const startDate = document.getElementById('uiSupHistStart')?.value || `${today.slice(0, 7)}-01`;
  const endDate = document.getElementById('uiSupHistEnd')?.value || today;
  if (startDate > endDate) return showPunchToast('Invalid date range.');

  const preOpenedWin = typeof html2pdf === 'undefined' ? window.open('', '_blank') : null;
  try {
    const report = await buildEmployeeRangeRows(startDate, endDate);
    await renderPrintableSheet('SUPERVISOR SHEET', startDate, endDate, report, preOpenedWin);
  } catch (err) {
    if (preOpenedWin && !preOpenedWin.closed) preOpenedWin.close();
    showPunchToast(err?.message || 'Failed to generate PDF.');
  }
}

async function exportSupervisorAttendanceXLSX() {
  if (typeof XLSX === 'undefined') return showPunchToast('Excel library unavailable.');
  const today = getISTDateString();
  const startDate = document.getElementById('uiSupHistStart')?.value || `${today.slice(0, 7)}-01`;
  const endDate = document.getElementById('uiSupHistEnd')?.value || today;
  if (startDate > endDate) return showPunchToast('Invalid date range.');
  const report = await buildEmployeeRangeRows(startDate, endDate);
  const rows = buildOfficialSingleSheetRows(startDate, endDate, report);
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(rows);
  styleOfficialSingleSheet(ws, rows.length);
  XLSX.utils.book_append_sheet(wb, ws, 'Supervisor Attendance');
  XLSX.writeFile(wb, `${currentUser.emp_code}_${startDate}_to_${endDate}.xlsx`);
}

async function exportMyAttendancePDF() {
  const today = getISTDateString();
  const startDate = document.getElementById('uiEmpRangeStart')?.value || `${today.slice(0, 7)}-01`;
  const endDate = document.getElementById('uiEmpRangeEnd')?.value || today;
  if (startDate > endDate) return showPunchToast('Invalid date range.');

  const preOpenedWin = typeof html2pdf === 'undefined' ? window.open('', '_blank') : null;
  try {
    const report = await buildEmployeeRangeRows(startDate, endDate);
    await renderPrintableSheet('ATTENDANCE SHEET', startDate, endDate, report, preOpenedWin);
  } catch (err) {
    if (preOpenedWin && !preOpenedWin.closed) preOpenedWin.close();
    showPunchToast(err?.message || 'Failed to generate PDF.');
  }
}

async function openHistoryDrawer(initDates = true) {
  if (initDates) {
    const panel = document.getElementById('uiEmpMenuPanel');
    const wasHidden = panel?.classList.contains('hidden');
    closeEmpPanels();
    if (wasHidden && panel) {
      panel.classList.remove('hidden');
      setEmpNavActive('menu');
    } else return;
  }

  const listEl = document.getElementById('uiEmpHistoryList');
  const labelEl = document.getElementById('uiEmpHistoryRange');
  const startEl = document.getElementById('uiEmpRangeStart');
  const endEl = document.getElementById('uiEmpRangeEnd');
  const today = getISTDateString();
  const monthStart = `${today.slice(0, 7)}-01`;

  if (initDates) {
    if (startEl && !startEl.value) startEl.value = monthStart;
    if (endEl && !endEl.value) endEl.value = today;
  }

  const rangeStart = startEl?.value || monthStart;
  const rangeEnd = endEl?.value || today;
  if (rangeStart > rangeEnd) {
    listEl.innerHTML = '<p class="text-rose-400">Invalid date range.</p>';
    return;
  }

  labelEl.innerText = `${formatDisplayDateDDMMYYYY(rangeStart)} – ${formatDisplayDateDDMMYYYY(rangeEnd)}`;
  const siteId = currentUser.assigned_location_id || null;

  const [{ data: logs, error: logsErr }, { data: hols, error: holsErr }] = await Promise.all([
    db
      .from('attendance_logs')
      .select('*, locations(shift_end, ot_grace_minutes, half_day_minutes)')
      .eq('employee_id', currentUser.id)
      .gte('work_date', rangeStart)
      .lte('work_date', rangeEnd)
      .order('work_date', { ascending: false }),
    db.from('holidays').select('*').gte('holiday_date', rangeStart).lte('holiday_date', rangeEnd)
  ]);

  if (logsErr || holsErr) {
    listEl.innerHTML = `<p class="text-rose-400">${formatSupabaseOrNetworkError(logsErr || holsErr)}</p>`;
    return;
  }

  const holMap = buildHolidayMapForSite(hols || [], siteId);
  const logMap = new Map((logs || []).map(l => [l.work_date, l]));

  listEl.innerHTML = enumerateDateRange(rangeStart, rangeEnd)
    .reverse()
    .map(d => {
      const log = logMap.get(d);
      const holTitle = holMap.get(d);
      const isSun = isSundayDateStr(d);
      if (log) {
        const ot = log.clock_out ? computeDayOvertimeMinutes(log, isSun || Boolean(holTitle)) : 0;
        const remarkTag = getEmployeeVisibleRemark(log.status);
        return `<div class="bg-slate-950/70 border border-slate-800 rounded-xl px-3 py-2 flex items-center justify-between gap-2"><div><p class="font-bold text-white">${formatDisplayDateDDMMYYYY(d)}</p><p class="text-[11px] text-slate-400">In: ${formatTime12Lower(log.clock_in)} • Out: ${log.clock_out ? formatTime12Lower(log.clock_out) : 'Active'}${remarkTag ? ` • <span class="text-amber-300">${remarkTag}</span>` : ''}</p></div><span class="px-2 py-0.5 rounded bg-cyan-500/15 text-cyan-300 font-bold text-[10px] shrink-0">OT ${formatDurationHHMM(ot)}</span></div>`;
      }
      if (holTitle) return `<div class="bg-amber-500/10 border border-amber-500/30 rounded-xl px-3 py-2 flex justify-between text-amber-300"><span>${formatDisplayDateDDMMYYYY(d)}</span><span>${holTitle}</span></div>`;
      if (isSun) return `<div class="bg-slate-950/50 border border-slate-800 rounded-xl px-3 py-2 flex justify-between text-slate-300"><span>${formatDisplayDateDDMMYYYY(d)}</span><span>Sunday</span></div>`;
      if (d > today) return '';
      return `<div class="bg-rose-500/10 border border-rose-500/30 rounded-xl px-3 py-2 flex justify-between text-rose-300"><span>${formatDisplayDateDDMMYYYY(d)}</span><span>Leave</span></div>`;
    })
    .filter(Boolean)
    .join('');
}

// === ADMIN VIEW & EXPORTS ===
function switchTab(panelId) {
  document.querySelectorAll('.ui-admin-panel').forEach(el => el.classList.add('hidden'));
  document.getElementById(panelId)?.classList.remove('hidden');

  const btnMap = {
    uiAdminLogsPanel: 'uiAdminTabLogs',
    uiAdminSitesPanel: 'uiAdminTabSites',
    uiAdminStaffPanel: 'uiAdminTabStaff',
    uiAdminHolidaysPanel: 'uiAdminTabHolidays'
  };
  Object.entries(btnMap).forEach(([pId, bId]) => {
    const btn = document.getElementById(bId);
    if (!btn) return;
    btn.className =
      pId === panelId
        ? 'bg-cyan-500 text-slate-950 py-2 px-1.5 rounded-xl'
        : 'bg-slate-800 text-slate-300 py-2 px-1.5 rounded-xl';
  });
}

function openSelfieModal(url, title, sub) {
  if (!url) return;
  document.getElementById('uiSelfieModalImg').src = url;
  document.getElementById('uiSelfieModalTitle').innerText = title || 'Selfie';
  document.getElementById('uiSelfieModalSub').innerText = sub || '';
  document.getElementById('uiSelfieModal').classList.remove('hidden');
}

function closeSelfieModal() {
  document.getElementById('uiSelfieModal').classList.add('hidden');
  document.getElementById('uiSelfieModalImg').src = '';
}

function renderStaffList() {
  const container = document.getElementById('uiStaffList');
  if (!container) return;
  const roleFilter = document.getElementById('uiStaffRoleFilter')?.value || 'ALL';
  const list = adminStaffCache.filter(e => roleFilter === 'ALL' || normalizeRoleKey(e.role) === roleFilter);

  container.innerHTML =
    list
      .map(
        e => `
      <div class="bg-slate-900 border border-slate-800 rounded-xl p-3 flex items-center justify-between gap-2 text-xs">
        <div>
          <p class="font-bold text-white">${e.full_name} <span class="text-slate-400 font-normal">(${e.emp_code})</span></p>
          <p class="text-[11px] text-cyan-400 mt-0.5">${getRoleLabel(e.role)} • ${e.locations?.name || 'Unassigned'} • PIN ${e.pin_code}</p>
        </div>
        <div class="flex gap-1.5 shrink-0">
          <button onclick="editEmployee('${e.id}')" class="bg-slate-800 hover:bg-slate-700 text-cyan-300 px-2.5 py-1 rounded-lg font-semibold">Edit</button>
          <button onclick="deleteEmployee('${e.id}')" class="bg-rose-500/15 hover:bg-rose-500/25 text-rose-300 px-2.5 py-1 rounded-lg font-semibold">Delete</button>
        </div>
      </div>`
      )
      .join('') || '<p class="text-xs text-slate-400">No crew found.</p>';
}

function renderAdminLogs(logs) {
  const container = document.getElementById('uiAdminLogsList');
  if (!container) return;

  const dateLabel = adminSelectedLogDate ? formatDisplayDateDDMMYYYY(adminSelectedLogDate) : 'Selected Date';
  container.innerHTML =
    (logs || [])
      .map(
        l => `
      <div class="bg-slate-900 border border-slate-800 rounded-xl p-3 flex items-center gap-3 text-xs">
        <div class="flex flex-col gap-1 shrink-0">
          ${
            l.selfie_url
              ? `<img src="${l.selfie_url}" onclick="openSelfieModal('${l.selfie_url}', '${(l.employees?.full_name || '').replace(/'/g, '')} — In', '${l.work_date} • ${formatISTTime12(l.clock_in)}')" class="w-10 h-10 rounded-lg object-cover bg-slate-950 cursor-pointer" />`
              : `<div class="w-10 h-10 rounded-lg bg-slate-800 flex items-center justify-center text-[9px] font-bold text-slate-400">MAN</div>`
          }
          ${
            l.out_selfie_url
              ? `<img src="${l.out_selfie_url}" onclick="openSelfieModal('${l.out_selfie_url}', '${(l.employees?.full_name || '').replace(/'/g, '')} — Out', '${l.work_date} • ${formatISTTime12(l.clock_out)}')" class="w-10 h-10 rounded-lg object-cover bg-slate-950 border border-amber-400/40 cursor-pointer" />`
              : ''
          }
        </div>
        <div class="flex-1 min-w-0">
          <div class="flex items-start justify-between gap-1.5">
            <div>
              <p class="font-bold text-white truncate">${l.employees?.full_name} (${l.employees?.emp_code})</p>
              <p class="text-[10px] text-slate-400">${formatDisplayDateDDMMYYYY(l.work_date)} • ${l.locations?.name || 'Site'}</p>
            </div>
            <div class="flex gap-1 shrink-0">
              ${!l.clock_out ? `<button onclick="forceClockOutEntry('${l.id}')" class="bg-amber-500/15 text-amber-300 px-2 py-0.5 rounded text-[10px] font-bold">Out</button>` : ''}
              <button onclick="editClockEntry('${l.id}')" class="bg-slate-800 text-cyan-300 px-2 py-0.5 rounded text-[10px] font-bold">Edit</button>
              <button onclick="deleteClockEntry('${l.id}')" class="bg-rose-500/15 text-rose-300 px-2 py-0.5 rounded text-[10px] font-bold">Del</button>
            </div>
          </div>
          <p class="text-slate-300 mt-1">In: <b>${formatISTTime12(l.clock_in)}</b> • Out: <b>${l.clock_out ? formatISTTime12(l.clock_out) : 'Active'}</b> • <span class="text-cyan-300">${l.clock_out ? formatDurationHHMM(l.total_minutes) : 'Open'}</span></p>
          <span class="inline-block mt-1 px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-300 text-[10px] font-semibold">${l.status}</span>
        </div>
      </div>`
      )
      .join('') || `<p class="text-xs text-slate-400">No logs found for ${dateLabel}.</p>`;
}

function applyAdminLogFilters() {
  const siteId = document.getElementById('uiLogSiteFilter')?.value || '';
  const statusFilter = document.getElementById('uiLogStatusFilter')?.value || 'ALL';
  const filtered = adminDateLogsCache.filter(l => {
    if (siteId && l.location_id !== siteId) return false;
    if (statusFilter === 'ACTIVE') return !l.clock_out;
    if (statusFilter !== 'ALL') return String(l.status || '').toUpperCase().includes(statusFilter);
    return true;
  });
  renderAdminLogs(filtered);
}

async function loadAdminLogsForDate(targetDate = null) {
  const dateInput = document.getElementById('uiLogDateFilter');
  const chosenDate = targetDate || dateInput?.value || adminSelectedLogDate || getISTDateString();
  adminSelectedLogDate = chosenDate;
  if (dateInput && dateInput.value !== chosenDate) {
    dateInput.value = chosenDate;
  }

  const { data: logs, error } = await db
    .from('attendance_logs')
    .select('*, employees(full_name, emp_code, role), locations(*)')
    .eq('work_date', chosenDate)
    .order('clock_in', { ascending: true });

  if (error) {
    const container = document.getElementById('uiAdminLogsList');
    if (container) container.innerHTML = `<p class="text-xs text-rose-400">${formatSupabaseOrNetworkError(error)}</p>`;
    return;
  }

  adminDateLogsCache = logs || [];
  if (chosenDate === getISTDateString()) {
    adminTodayLogsCache = adminDateLogsCache;
  }
  applyAdminLogFilters();
}

async function addAttendanceEntry() {
  const msgEl = document.getElementById('uiAddLogMsg');
  const crewSelect = document.getElementById('uiAddLogCrew');
  const employeeId = crewSelect?.value;
  const crewLabel = crewSelect?.options?.[crewSelect.selectedIndex]?.text || 'Selected Crew';
  const workDate = document.getElementById('uiAddLogDate')?.value || adminSelectedLogDate || getISTDateString();
  const inHHMM = document.getElementById('uiAddLogIn')?.value?.trim() || '';
  const outHHMM = document.getElementById('uiAddLogOut')?.value?.trim() || '';
  const rawStatus = document.getElementById('uiAddLogStatus')?.value || 'Present';
  const remark = document.getElementById('uiAddLogRemark')?.value?.trim() || '';

  if (!employeeId || !workDate) {
    msgEl.className = 'text-xs text-rose-400';
    msgEl.innerText = 'Select crew member and date.';
    return;
  }

  if (!inHHMM || !isValid24HourHHMM(inHHMM)) {
    msgEl.className = 'text-xs text-rose-400';
    msgEl.innerText = 'Time is empty or invalid (24h HH:MM required). Entry not saved.';
    return;
  }

  if (outHHMM && !isValid24HourHHMM(outHHMM)) {
    msgEl.className = 'text-xs text-rose-400';
    msgEl.innerText = 'Invalid 24h Out time (HH:MM).';
    return;
  }

  const [{ data: existing }, { data: empRow }] = await Promise.all([
    db.from('attendance_logs').select('*').eq('employee_id', employeeId).eq('work_date', workDate).maybeSingle(),
    db.from('employees').select('assigned_location_id, locations(half_day_minutes)').eq('id', employeeId).maybeSingle()
  ]);

  const clockInIso = buildISTTimestamp(workDate, inHHMM);
  let clockOutIso = null;
  let totalMinutes = null;
  const isSun = isSundayDateStr(workDate);
  const baseStatus = isSun && rawStatus === 'Present' ? 'Overtime (Sunday)' : rawStatus;

  if (outHHMM) {
    clockOutIso = buildISTTimestamp(workDate, outHHMM);
    const diffMs = new Date(clockOutIso).getTime() - new Date(clockInIso).getTime();
    if (diffMs < 0) {
      msgEl.className = 'text-xs text-rose-400';
      msgEl.innerText = 'Out time before In time.';
      return;
    }
    totalMinutes = Math.round(diffMs / 60000);
  }

  const halfLimit = getHalfDayMinutes(empRow?.locations);
  let statusWithHalf = baseStatus;
  if (clockOutIso && !isSun && !String(baseStatus).startsWith('Overtime') && totalMinutes > 0 && totalMinutes < halfLimit) {
    statusWithHalf = `${baseStatus} (Half Day under ${halfLimit}m)`;
  }

  if (existing) {
    const finalOutIso = outHHMM ? clockOutIso : existing.clock_out;
    let finalMins = totalMinutes;
    if (!outHHMM && existing.clock_out) {
      const diff = new Date(existing.clock_out).getTime() - new Date(clockInIso).getTime();
      if (diff < 0) {
        msgEl.className = 'text-xs text-rose-400';
        msgEl.innerText = 'New In time is after existing Clock Out.';
        return;
      }
      finalMins = Math.round(diff / 60000);
    }

    const confirmedUpdate = await requestConfirmModal({
      badge: 'Attendance Entry • Update',
      title: 'Confirm Entry Update',
      confirmText: 'Update Entry',
      accent: 'amber',
      rows: [
        { label: 'Crew', value: crewLabel },
        { label: 'Date', value: formatDisplayDateDDMMYYYY(workDate) },
        { label: 'Clock In', value: inHHMM },
        { label: 'Clock Out', value: outHHMM || (existing.clock_out ? extractIST_HHMM(existing.clock_out) : 'None') },
        { label: 'Status', value: statusWithHalf },
        { label: 'Remark', value: remark || 'Attendance updated by Admin' }
      ]
    });

    if (!confirmedUpdate) {
      msgEl.className = 'text-xs text-amber-400';
      msgEl.innerText = 'Update cancelled.';
      return;
    }

    const updatedStatus = formatStatusWithRemark(
      statusWithHalf,
      `Updated by ${currentUser.emp_code}`,
      remark || 'Attendance updated by Admin'
    );

    const { error } = await db
      .from('attendance_logs')
      .update({
        location_id: empRow?.assigned_location_id ?? existing.location_id,
        clock_in: clockInIso,
        clock_out: finalOutIso,
        total_minutes: finalMins,
        status: updatedStatus
      })
      .eq('id', existing.id);

    if (error) {
      msgEl.className = 'text-xs text-rose-400';
      msgEl.innerText = formatSupabaseOrNetworkError(error);
      return;
    }

    if (document.getElementById('uiAddLogRemark')) document.getElementById('uiAddLogRemark').value = '';
    if (document.getElementById('uiAddLogOut')) document.getElementById('uiAddLogOut').value = '';
    msgEl.className = 'text-xs text-cyan-300 font-semibold';
    msgEl.innerText = `Existing entry for ${formatDisplayDateDDMMYYYY(workDate)} updated.`;
    await loadAdminLogsForDate(workDate);
    return;
  }

  const confirmedAdd = await requestConfirmModal({
    badge: 'Attendance Entry • New',
    title: 'Confirm New Entry',
    confirmText: 'Add Entry',
    accent: 'emerald',
    rows: [
      { label: 'Crew', value: crewLabel },
      { label: 'Date', value: formatDisplayDateDDMMYYYY(workDate) },
      { label: 'Clock In', value: inHHMM },
      { label: 'Clock Out', value: outHHMM || 'None' },
      { label: 'Status', value: statusWithHalf },
      { label: 'Remark', value: remark || 'None' }
    ]
  });

  if (!confirmedAdd) {
    msgEl.className = 'text-xs text-amber-400';
    msgEl.innerText = 'Add entry cancelled.';
    return;
  }

  const finalStatus = formatStatusWithRemark(statusWithHalf, `Added by ${currentUser.emp_code}`, remark);
  const { error } = await db.from('attendance_logs').insert({
    employee_id: employeeId,
    location_id: empRow?.assigned_location_id || null,
    work_date: workDate,
    clock_in: clockInIso,
    clock_out: clockOutIso,
    total_minutes: totalMinutes,
    status: finalStatus,
    selfie_url: null
  });

  if (error) {
    msgEl.className = 'text-xs text-rose-400';
    msgEl.innerText = formatSupabaseOrNetworkError(error);
  } else {
    if (document.getElementById('uiAddLogRemark')) document.getElementById('uiAddLogRemark').value = '';
    if (document.getElementById('uiAddLogOut')) document.getElementById('uiAddLogOut').value = '';
    msgEl.className = 'text-xs text-emerald-400 font-semibold';
    msgEl.innerText = `Entry added for ${formatDisplayDateDDMMYYYY(workDate)}.`;
    await loadAdminLogsForDate(workDate);
  }
}

function closeEditLogModal() {
  document.getElementById('uiEditLogModal')?.classList.add('hidden');
  const errEl = document.getElementById('uiEditLogError');
  if (errEl) errEl.innerText = '';
}

async function deleteClockEntry(logId) {
  const { data: log } = await db
    .from('attendance_logs')
    .select('*, employees(full_name, emp_code), locations(name)')
    .eq('id', logId)
    .maybeSingle();
  if (!log) return;

  const confirmed = await requestConfirmModal({
    badge: 'Attendance Log • Delete',
    title: 'Confirm Delete Attendance Entry',
    confirmText: 'Delete Entry',
    accent: 'amber',
    rows: [
      { label: 'Crew', value: `${log.employees?.full_name || 'Unknown'} (${log.employees?.emp_code || '-'})` },
      { label: 'Date', value: formatDisplayDateDDMMYYYY(log.work_date) },
      { label: 'Site', value: log.locations?.name || 'Site' },
      { label: 'Clock In / Out', value: `${formatISTTime12(log.clock_in)} — ${log.clock_out ? formatISTTime12(log.clock_out) : 'Active'}` },
      { label: 'Status', value: log.status || 'Present' }
    ]
  });

  if (!confirmed) return;

  const { error } = await db.from('attendance_logs').delete().eq('id', logId);
  if (error) return alert(formatSupabaseOrNetworkError(error));
  await loadAdminLogsForDate(log.work_date);
}

async function forceClockOutEntry(logId) {
  const { data: log } = await db
    .from('attendance_logs')
    .select('*, employees(full_name, emp_code)')
    .eq('id', logId)
    .single();
  if (!log) return;

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const minsWorked = Math.max(0, Math.round((nowMs - new Date(log.clock_in).getTime()) / 60000));

  const confirmed = await requestConfirmModal({
    badge: 'Force Clock Out',
    title: 'Confirm Force Clock Out',
    confirmText: 'Force Clock Out',
    accent: 'amber',
    rows: [
      { label: 'Crew', value: `${log.employees?.full_name || ''} (${log.employees?.emp_code || ''})` },
      { label: 'Date', value: formatDisplayDateDDMMYYYY(log.work_date) },
      { label: 'Clock In', value: formatISTTime12(log.clock_in) },
      { label: 'Clock Out Now', value: `${formatISTTime12(nowIso)} (${formatDurationHHMM(minsWorked)})` }
    ]
  });

  if (!confirmed) return;

  const cleanBase = String(log.status || 'Present').replace(/\s*\([^)]*\)/g, '').trim() || 'Present';
  const updatedStatus = formatStatusWithRemark(cleanBase, `Force-Out by ${currentUser.emp_code}`, 'Missed clock-out');

  const { error } = await db
    .from('attendance_logs')
    .update({ clock_out: nowIso, total_minutes: minsWorked, status: updatedStatus })
    .eq('id', logId);
  if (error) return alert(formatSupabaseOrNetworkError(error));
  await loadAdminLogsForDate(log.work_date);
}

async function editClockEntry(logId) {
  const { data: log, error } = await db
    .from('attendance_logs')
    .select('*, employees(full_name, emp_code), locations(half_day_minutes)')
    .eq('id', logId)
    .single();
  if (error || !log) return alert(formatSupabaseOrNetworkError(error, 'Log entry not found.'));

  const errEl = document.getElementById('uiEditLogError');
  if (errEl) errEl.innerText = '';

  document.getElementById('uiEditLogId').value = log.id;
  document.getElementById('uiEditLogWorkDate').value = log.work_date;
  document.getElementById('uiEditLogMeta').innerText =
    `${log.employees?.full_name || ''} (${log.employees?.emp_code || ''}) • ${formatDisplayDateDDMMYYYY(log.work_date)}`;
  document.getElementById('uiEditLogIn').value = extractIST_HHMM(log.clock_in) || '09:00';
  document.getElementById('uiEditLogOut').value = extractIST_HHMM(log.clock_out) || '';

  const cleanBase = String(log.status || 'Present').replace(/\s*\([^)]*\)/g, '').trim();
  const statusSelect = document.getElementById('uiEditLogStatus');
  const matchedOpt = Array.from(statusSelect.options).find(o => cleanBase.toLowerCase().startsWith(o.value.toLowerCase()));
  statusSelect.value = matchedOpt ? matchedOpt.value : 'Present';

  const remarkMatch = String(log.status || '').match(/\((?:Edited|Updated|Manual|Force-Out)[^:)]*:\s*([^)]*)\)/i);
  document.getElementById('uiEditLogRemark').value = remarkMatch ? remarkMatch[1].trim() : '';

  document.getElementById('uiEditLogModal')?.classList.remove('hidden');
}

async function saveEditedClockEntry() {
  const logId = document.getElementById('uiEditLogId')?.value;
  const workDate = document.getElementById('uiEditLogWorkDate')?.value;
  const newIn = document.getElementById('uiEditLogIn')?.value?.trim() || '';
  const newOut = document.getElementById('uiEditLogOut')?.value?.trim() || '';
  const baseStatus = document.getElementById('uiEditLogStatus')?.value || 'Present';
  const remark = document.getElementById('uiEditLogRemark')?.value?.trim() || '';
  const errEl = document.getElementById('uiEditLogError');

  if (!logId || !workDate) return;
  if (!isValid24HourHHMM(newIn)) {
    if (errEl) errEl.innerText = 'Enter a valid 24h Clock In time (HH:MM).';
    return;
  }
  if (newOut !== '' && !isValid24HourHHMM(newOut)) {
    if (errEl) errEl.innerText = 'Enter a valid 24h Clock Out time (HH:MM) or leave blank.';
    return;
  }

  const inIso = buildISTTimestamp(workDate, newIn);
  let outIso = null;
  let mins = null;

  if (newOut !== '') {
    outIso = buildISTTimestamp(workDate, newOut);
    const diff = new Date(outIso).getTime() - new Date(inIso).getTime();
    if (diff < 0) {
      if (errEl) errEl.innerText = 'Clock Out time cannot be earlier than Clock In time.';
      return;
    }
    mins = Math.round(diff / 60000);
  }

  const metaText = document.getElementById('uiEditLogMeta')?.innerText || '';
  const confirmed = await requestConfirmModal({
    badge: 'Attendance Log • Edit',
    title: 'Confirm Attendance Edit',
    confirmText: 'Save Changes',
    accent: 'cyan',
    rows: [
      { label: 'Entry', value: metaText },
      { label: 'Clock In', value: newIn },
      { label: 'Clock Out', value: newOut || 'None (Active)' },
      { label: 'Worked', value: mins != null ? formatDurationHHMM(mins) : '--' },
      { label: 'Status', value: baseStatus },
      { label: 'Remark', value: remark || 'Edited by Admin' }
    ]
  });

  if (!confirmed) return;

  const finalStatus = formatStatusWithRemark(baseStatus, `Edited by ${currentUser.emp_code}`, remark || 'Edited by Admin');
  const { error } = await db
    .from('attendance_logs')
    .update({ clock_in: inIso, clock_out: outIso, total_minutes: mins, status: finalStatus })
    .eq('id', logId);

  if (error) {
    if (errEl) errEl.innerText = formatSupabaseOrNetworkError(error);
    return;
  }

  closeEditLogModal();
  await loadAdminLogsForDate(workDate);
}

async function loadAdminDashboard() {
  if (navigator.onLine) {
    autoCleanOldSelfies(180).catch(() => {});
    autoCleanOldAttendanceLogs(3).catch(() => {});
  }

  const today = getISTDateString();
  const fromEl = document.getElementById('uiExportFrom');
  const toEl = document.getElementById('uiExportTo');
  if (fromEl && !fromEl.value) fromEl.value = `${today.slice(0, 7)}-01`;
  if (toEl && !toEl.value) toEl.value = today;

  const logDateEl = document.getElementById('uiLogDateFilter');
  const selectedLogDate = logDateEl?.value || adminSelectedLogDate || today;
  adminSelectedLogDate = selectedLogDate;
  if (logDateEl && !logDateEl.value) logDateEl.value = selectedLogDate;

  const [{ data: staff, error: staffErr }, { data: todayLogs, error: logsErr }, { data: selectedDateLogs }, { data: sites, error: sitesErr }, { data: holidays }] = await Promise.all([
    db.from('employees').select('*, locations(name)').order('emp_code', { ascending: true }),
    db.from('attendance_logs').select('*, employees(full_name, emp_code, role), locations(*)').eq('work_date', today),
    selectedLogDate === today
      ? Promise.resolve({ data: null })
      : db.from('attendance_logs').select('*, employees(full_name, emp_code, role), locations(*)').eq('work_date', selectedLogDate).order('clock_in', { ascending: true }),
    db.from('locations').select('*'),
    db.from('holidays').select('*').order('holiday_date', { ascending: true })
  ]);

  if (staffErr || logsErr || sitesErr) {
    reportGlobalError('Admin Dashboard Error', formatSupabaseOrNetworkError(staffErr || logsErr || sitesErr));
    return;
  }

  adminSitesCache = sites || [];
  adminStaffCache = staff || [];
  const siteNameById = new Map(adminSitesCache.map(s => [s.id, s.name]));
  const reportable = adminStaffCache.filter(e => !isAdminRole(e.role));
  const isHolToday = (holidays || []).some(h => h.holiday_date === today && !h.location_id);
  const isSunToday = isSundayDateStr(today);

    document.getElementById('uiKpiStaff').innerText = reportable.length;
  document.getElementById('uiKpiPresent').innerText = todayLogs?.length || 0;
  document.getElementById('uiKpiLeave').innerText = isHolToday || isSunToday ? 0 : Math.max(0, reportable.length - (todayLogs?.length || 0));
  const sitesKpiEl = document.getElementById('uiKpiSites');
  if (sitesKpiEl) sitesKpiEl.innerText = adminSitesCache.length;
  document.getElementById('uiKpiHolidays').innerText = holidays?.length || 0;
  document.getElementById('uiAdminDayStatus').innerText = isHolToday ? 'Holiday' : isSunToday ? 'Sunday' : 'Working Day';

  const addCrewEl = document.getElementById('uiAddLogCrew');
  if (addCrewEl) addCrewEl.innerHTML = reportable.map(e => `<option value="${e.id}">${e.full_name} (${e.emp_code})</option>`).join('');
  const addDateEl = document.getElementById('uiAddLogDate');
  if (addDateEl && !addDateEl.value) addDateEl.value = selectedLogDate;

  const siteFilterEl = document.getElementById('uiLogSiteFilter');
  if (siteFilterEl) {
    const prev = siteFilterEl.value;
    siteFilterEl.innerHTML = '<option value="">All Sites</option>' + adminSitesCache.map(s => `<option value="${s.id}">${s.name}</option>`).join('');
    siteFilterEl.value = prev;
  }

  const holSiteEl = document.getElementById('uiHolSite');
  if (holSiteEl) {
    const prev = holSiteEl.value;
    holSiteEl.innerHTML = '<option value="">All Sites</option>' + adminSitesCache.map(s => `<option value="${s.id}">${s.name}</option>`).join('');
    holSiteEl.value = prev;
  }

  const siteOptionsHtml =
    '<option value="">Unassigned</option>' +
    adminSitesCache
      .map(s => `<option value="${s.id}">${s.name} (${formatShiftTime12(s.shift_start)}–${formatShiftTime12(s.shift_end)})</option>`)
      .join('');

  const newEmpSiteEl = document.getElementById('uiNewEmpSite');
  if (newEmpSiteEl) {
    const prevNewSite = newEmpSiteEl.value;
    newEmpSiteEl.innerHTML = siteOptionsHtml;
    newEmpSiteEl.value = prevNewSite;
  }

  const editEmpSiteEl = document.getElementById('uiEditEmpSite');
  if (editEmpSiteEl) {
    const prevEditSite = editEmpSiteEl.value;
    editEmpSiteEl.innerHTML = siteOptionsHtml;
    editEmpSiteEl.value = prevEditSite;
  }

  adminTodayLogsCache = todayLogs || [];
  adminDateLogsCache = selectedLogDate === today ? adminTodayLogsCache : selectedDateLogs || [];
  applyAdminLogFilters();
  renderStaffList();

  document.getElementById('uiSitesList').innerHTML = adminSitesCache
    .map(s => {
      const autoOut = getAutoClockOutTime(s).slice(0, 5);
      const autoOutLabel = isAutoClockOutEnabled(s) ? `Auto-Out ${formatShiftTime12(autoOut)}` : 'Auto-Out Off';
      const winLabel = isEarlyLateWindowEnforced(s) ? `±${getFlexWindowMinutes(s)}m` : 'Window Off';
      return `
      <div class="bg-slate-900 border border-slate-800 rounded-xl p-3 flex items-center justify-between gap-2 text-xs">
        <div>
          <p class="font-bold text-white">${s.name}</p>
          <p class="text-[11px] text-cyan-300 mt-0.5">${s.latitude != null ? `${Number(s.latitude).toFixed(5)}, ${Number(s.longitude).toFixed(5)} • ${s.radius_meters || 150}m` : 'No GPS'}</p>
          <p class="text-[11px] text-slate-400">Shift ${formatShiftTime12(s.shift_start)}–${formatShiftTime12(s.shift_end)} • ${autoOutLabel} • ${winLabel}</p>
        </div>
        <div class="flex gap-1.5 shrink-0">
          <button onclick="editLocation('${s.id}')" class="bg-slate-800 hover:bg-slate-700 text-cyan-300 px-2.5 py-1 rounded-lg font-semibold">Edit</button>
          <button onclick="deleteLocation('${s.id}')" class="bg-rose-500/15 hover:bg-rose-500/25 text-rose-300 px-2.5 py-1 rounded-lg font-semibold">Delete</button>
        </div>
      </div>`;
    })
    .join('');

  document.getElementById('uiHolidaysList').innerHTML = (holidays || [])
    .map(
      h => `
      <div class="bg-slate-900 border border-slate-800 rounded-xl p-3 flex items-center justify-between gap-2 text-xs">
        <div>
          <p class="font-bold text-white">${h.title}</p>
          <p class="text-amber-300">${h.holiday_date} • <span class="text-cyan-300">${h.location_id ? siteNameById.get(h.location_id) || 'Site' : 'All Sites'}</span></p>
        </div>
        <div class="flex gap-1.5 shrink-0">
          <button onclick="editHoliday('${h.id}')" class="bg-slate-800 hover:bg-slate-700 text-cyan-300 px-2.5 py-1 rounded-lg font-semibold">Edit</button>
          <button onclick="deleteHoliday('${h.id}')" class="bg-rose-500/15 hover:bg-rose-500/25 text-rose-300 px-2.5 py-1 rounded-lg font-semibold">Delete</button>
        </div>
      </div>`
    )
    .join('');
}

function fillCurrentCoords() {
  navigator.geolocation.getCurrentPosition(pos => {
    document.getElementById('uiSiteLat').value = pos.coords.latitude.toFixed(6);
    document.getElementById('uiSiteLng').value = pos.coords.longitude.toFixed(6);
  });
}

async function addLocation() {
  const shiftStart = document.getElementById('uiSiteStart').value;
  const shiftEnd = document.getElementById('uiSiteEnd').value;
  const autoClockOut = document.getElementById('uiSiteAutoOut').value || shiftEnd;
  if (!isValid24HourHHMM(shiftStart) || !isValid24HourHHMM(shiftEnd) || !isValid24HourHHMM(autoClockOut)) {
    return alert('Enter valid 24h times (HH:MM).');
  }

  const enforceEntryWindow = Boolean(document.getElementById('uiSiteEnforceWindow')?.checked);
  const autoClockOutEnabled = Boolean(document.getElementById('uiSiteAutoOutEnabled')?.checked);

  const payload = {
    name: document.getElementById('uiSiteName').value.trim(),
    latitude: parseFloat(document.getElementById('uiSiteLat').value),
    longitude: parseFloat(document.getElementById('uiSiteLng').value),
    radius_meters: parseInt(document.getElementById('uiSiteRadius').value, 10),
    shift_start: shiftStart,
    shift_end: shiftEnd,
    auto_clock_out: autoClockOut,
    auto_clock_out_next_day: Boolean(document.getElementById('uiSiteNextDay').checked),
    auto_clock_out_enabled: autoClockOutEnabled,
    enforce_entry_window: enforceEntryWindow,
    ot_grace_minutes: Math.max(0, Math.min(120, parseInt(document.getElementById('uiSiteGrace').value || '30', 10) || 30)),
    half_day_minutes: Math.max(30, Math.min(720, parseInt(document.getElementById('uiSiteHalfDay').value || '240', 10) || 240)),
    flex_minutes: Math.max(1, Math.min(MAX_EARLY_LATE_MINS, parseInt(document.getElementById('uiSiteFlex').value || '60', 10) || MAX_EARLY_LATE_MINS))
  };

  let { error } = await db.from('locations').insert(payload);
  if (error && /column/i.test(error.message || '')) {
    const fallbackPayload = { ...payload };
    delete fallbackPayload.auto_clock_out_enabled;
    delete fallbackPayload.enforce_entry_window;
    ({ error } = await db.from('locations').insert(fallbackPayload));
  }
  if (error) return alert(formatSupabaseOrNetworkError(error));
  loadAdminDashboard();
}

async function addEmployee() {
  const fullName = document.getElementById('uiNewEmpName').value.trim();
  const empCode = document.getElementById('uiNewEmpCode').value.trim().toUpperCase();
  const pinCode = document.getElementById('uiNewEmpPin').value.trim();
  const role = normalizeRoleKey(document.getElementById('uiNewEmpRole').value);
  const assignedLocationId = document.getElementById('uiNewEmpSite').value || null;
  if (!fullName || !empCode || !pinCode) return alert('Complete all crew fields.');

  const { error } = await db.from('employees').insert({
    full_name: fullName,
    emp_code: empCode,
    pin_code: pinCode,
    role,
    assigned_location_id: assignedLocationId,
    is_active: true
  });
  if (error) return alert(formatSupabaseOrNetworkError(error));
  document.getElementById('uiNewEmpName').value = '';
  document.getElementById('uiNewEmpCode').value = '';
  document.getElementById('uiNewEmpPin').value = '';
  loadAdminDashboard();
}

async function addHoliday() {
  const title = document.getElementById('uiHolTitle').value.trim();
  const holidayDate = document.getElementById('uiHolDate').value;
  const locationId = document.getElementById('uiHolSite').value || null;
  if (!title || !holidayDate) return alert('Enter holiday title and date.');

  const { error } = await db.from('holidays').insert({ title, holiday_date: holidayDate, location_id: locationId });
  if (error) return alert(formatSupabaseOrNetworkError(error));
  document.getElementById('uiHolTitle').value = '';
  loadAdminDashboard();
}

async function editLocation(id) {
  const { data: site } = await db.from('locations').select('*').eq('id', id).single();
  if (!site) return;
  document.getElementById('uiEditSiteId').value = site.id;
  document.getElementById('uiEditSiteName').value = site.name || '';
  document.getElementById('uiEditSiteLat').value = site.latitude ?? '';
  document.getElementById('uiEditSiteLng').value = site.longitude ?? '';
  document.getElementById('uiEditSiteRadius').value = site.radius_meters ?? 150;
  document.getElementById('uiEditSiteFlex').value = getFlexWindowMinutes(site);
  document.getElementById('uiEditSiteEnforceWindow').checked = isEarlyLateWindowEnforced(site);
  document.getElementById('uiEditSiteStart').value = (site.shift_start || '09:00').slice(0, 5);
  document.getElementById('uiEditSiteEnd').value = (site.shift_end || '17:00').slice(0, 5);
  document.getElementById('uiEditSiteAutoOutEnabled').checked = isAutoClockOutEnabled(site);
  document.getElementById('uiEditSiteAutoOut').value = getAutoClockOutTime(site).slice(0, 5);
  document.getElementById('uiEditSiteNextDay').checked = Boolean(site.auto_clock_out_next_day);
  document.getElementById('uiEditSiteGrace').value = getOtGraceMinutes(site);
  document.getElementById('uiEditSiteHalfDay').value = getHalfDayMinutes(site);
  document.getElementById('uiEditSiteGpsMsg').innerText = '';
  document.getElementById('uiEditSiteModal').classList.remove('hidden');
}

function closeEditSiteModal() {
  document.getElementById('uiEditSiteModal')?.classList.add('hidden');
}

function fillEditSiteCoordsFromGPS() {
  const msg = document.getElementById('uiEditSiteGpsMsg');
  if (!navigator.geolocation) return;
  navigator.geolocation.getCurrentPosition(pos => {
    document.getElementById('uiEditSiteLat').value = pos.coords.latitude.toFixed(6);
    document.getElementById('uiEditSiteLng').value = pos.coords.longitude.toFixed(6);
    if (msg) msg.innerText = `Captured ±${Math.round(pos.coords.accuracy)}m`;
  });
}

async function saveEditedLocation() {
  const id = document.getElementById('uiEditSiteId').value;
  const name = document.getElementById('uiEditSiteName').value.trim();
  const latVal = parseFloat(document.getElementById('uiEditSiteLat').value);
  const lngVal = parseFloat(document.getElementById('uiEditSiteLng').value);
  const radiusVal = parseInt(document.getElementById('uiEditSiteRadius').value, 10);
  const shiftStart = document.getElementById('uiEditSiteStart').value;
  const shiftEnd = document.getElementById('uiEditSiteEnd').value;
  const autoClockOut = document.getElementById('uiEditSiteAutoOut').value;
  if (!name || Number.isNaN(latVal) || Number.isNaN(lngVal) || Number.isNaN(radiusVal) || radiusVal < 10) {
    return alert('Check site name, coordinates, and radius.');
  }

  const confirmed = await requestConfirmModal({
    badge: 'Site Edit',
    title: 'Confirm Site Changes',
    confirmText: 'Save Changes',
    accent: 'cyan',
    rows: [
      { label: 'Site Name', value: name },
      { label: 'Coordinates', value: `${latVal.toFixed(5)}, ${lngVal.toFixed(5)}` },
      { label: 'Radius', value: `${radiusVal}m` },
      { label: 'Shift', value: `${shiftStart} – ${shiftEnd}` },
      { label: 'Auto Clock-Out', value: autoClockOut || '--' }
    ]
  });
  if (!confirmed) return;

  const updatePayload = {
    name,
    latitude: latVal,
    longitude: lngVal,
    radius_meters: radiusVal,
    shift_start: shiftStart,
    shift_end: shiftEnd,
    auto_clock_out: autoClockOut,
    auto_clock_out_next_day: Boolean(document.getElementById('uiEditSiteNextDay').checked),
    auto_clock_out_enabled: Boolean(document.getElementById('uiEditSiteAutoOutEnabled')?.checked),
    enforce_entry_window: Boolean(document.getElementById('uiEditSiteEnforceWindow')?.checked),
    ot_grace_minutes: Math.max(0, Math.min(120, parseInt(document.getElementById('uiEditSiteGrace').value || '30', 10) || 30)),
    half_day_minutes: Math.max(30, Math.min(720, parseInt(document.getElementById('uiEditSiteHalfDay').value || '240', 10) || 240)),
    flex_minutes: Math.max(1, Math.min(MAX_EARLY_LATE_MINS, parseInt(document.getElementById('uiEditSiteFlex').value || '60', 10) || MAX_EARLY_LATE_MINS))
  };

  let { error } = await db.from('locations').update(updatePayload).eq('id', id);
  if (error && /column/i.test(error.message || '')) {
    const fallbackUpdate = { ...updatePayload };
    delete fallbackUpdate.auto_clock_out_enabled;
    delete fallbackUpdate.enforce_entry_window;
    ({ error } = await db.from('locations').update(fallbackUpdate).eq('id', id));
  }

  if (error) return alert(formatSupabaseOrNetworkError(error));
  closeEditSiteModal();
  loadAdminDashboard();
}

async function deleteLocation(id) {
  const site = adminSitesCache.find(s => String(s.id) === String(id));
  const confirmed = await requestConfirmModal({
    badge: 'Site Delete',
    title: 'Confirm Delete Site',
    confirmText: 'Delete Site',
    accent: 'amber',
    rows: [
      { label: 'Site', value: site?.name || 'Selected Site' },
      { label: 'Radius', value: `${site?.radius_meters || 150}m` }
    ]
  });
  if (!confirmed) return;
  const { error } = await db.from('locations').delete().eq('id', id);
  if (error) return alert(formatSupabaseOrNetworkError(error));
  loadAdminDashboard();
}

async function editEmployee(id) {
  const { data: emp, error } = await db.from('employees').select('*').eq('id', id).single();
  if (error || !emp) return alert(formatSupabaseOrNetworkError(error, 'Employee not found.'));

  const siteSelect = document.getElementById('uiEditEmpSite');
  if (siteSelect) {
    siteSelect.innerHTML =
      '<option value="">Unassigned</option>' +
      adminSitesCache
        .map(s => `<option value="${s.id}">${s.name} (${formatShiftTime12(s.shift_start)}–${formatShiftTime12(s.shift_end)})</option>`)
        .join('');
    siteSelect.value = emp.assigned_location_id || '';
  }

  document.getElementById('uiEditEmpId').value = emp.id;
  document.getElementById('uiEditEmpCodeLabel').innerText = `Staff Code: ${emp.emp_code || ''}`;
  document.getElementById('uiEditEmpName').value = emp.full_name || '';
  document.getElementById('uiEditEmpPin').value = emp.pin_code || '';
  document.getElementById('uiEditEmpRole').value = normalizeRoleKey(emp.role);
  document.getElementById('uiEditEmpModal')?.classList.remove('hidden');
}

function closeEditEmpModal() {
  document.getElementById('uiEditEmpModal')?.classList.add('hidden');
}

async function saveEditedEmployee() {
  const id = document.getElementById('uiEditEmpId')?.value;
  const codeLabel = document.getElementById('uiEditEmpCodeLabel')?.innerText || '';
  const fullName = document.getElementById('uiEditEmpName')?.value.trim() || '';
  const pinCode = document.getElementById('uiEditEmpPin')?.value.trim() || '';
  const role = normalizeRoleKey(document.getElementById('uiEditEmpRole')?.value);
  const siteSelect = document.getElementById('uiEditEmpSite');
  const nextLoc = siteSelect?.value || null;
  const siteLabel = siteSelect?.options?.[siteSelect.selectedIndex]?.text || 'Unassigned';

  if (!id || !fullName || !/^\d{4,6}$/.test(pinCode)) {
    return alert('Enter a valid name and 4 to 6 digit PIN.');
  }

  const confirmed = await requestConfirmModal({
    badge: 'Crew Edit',
    title: 'Confirm Crew Changes',
    confirmText: 'Save Changes',
    accent: 'cyan',
    rows: [
      { label: 'Staff', value: codeLabel ? `${fullName} (${codeLabel.replace(/^Staff Code:\s*/i, '')})` : fullName },
      { label: 'Role', value: getRoleLabel(role) },
      { label: 'Assigned Site', value: siteLabel },
      { label: 'PIN', value: '•••• (Updated)' }
    ]
  });

  if (!confirmed) return;

  const { error } = await db
    .from('employees')
    .update({
      full_name: fullName,
      pin_code: pinCode,
      role,
      assigned_location_id: nextLoc
    })
    .eq('id', id);

  if (error) return alert(formatSupabaseOrNetworkError(error));

  if (currentUser && String(currentUser.id) === String(id)) {
    currentUser.full_name = fullName;
    currentUser.pin_code = pinCode;
    currentUser.role = role;
    currentUser.assigned_location_id = nextLoc;
    currentUser.locations = nextLoc ? adminSitesCache.find(s => String(s.id) === String(nextLoc)) || null : null;
    localStorage.setItem('ks_user', JSON.stringify(currentUser));
  }

  closeEditEmpModal();
  loadAdminDashboard();
}

async function deleteEmployee(id) {
  const emp = adminStaffCache.find(e => String(e.id) === String(id));
  const confirmed = await requestConfirmModal({
    badge: 'Crew Delete',
    title: 'Confirm Delete Crew Member',
    confirmText: 'Delete Crew',
    accent: 'amber',
    rows: [
      { label: 'Staff', value: emp ? `${emp.full_name} (${emp.emp_code})` : 'Selected Crew' },
      { label: 'Role', value: getRoleLabel(emp?.role) }
    ]
  });
  if (!confirmed) return;
  const { error } = await db.from('employees').delete().eq('id', id);
  if (error) return alert(formatSupabaseOrNetworkError(error));
  loadAdminDashboard();
}

async function editHoliday(id) {
  const { data: hol } = await db.from('holidays').select('*').eq('id', id).single();
  if (!hol) return;
  const title = prompt('Title:', hol.title);
  if (title === null) return;
  const dateStr = prompt('Date (YYYY-MM-DD):', hol.holiday_date);
  if (dateStr === null) return;
  const currSite = hol.location_id ? adminSitesCache.find(s => s.id === hol.location_id)?.name || 'ALL' : 'ALL';
  const siteChoice = prompt(`Scope (ALL or site name): ${adminSitesCache.map(s => s.name).join(', ')}`, currSite);
  if (siteChoice === null) return;

  let nextLoc = null;
  let nextSiteLabel = 'All Sites';
  if (siteChoice.trim() && siteChoice.trim().toUpperCase() !== 'ALL') {
    const found = adminSitesCache.find(s => s.name.toLowerCase() === siteChoice.trim().toLowerCase());
    if (!found) return alert('Site not found.');
    nextLoc = found.id;
    nextSiteLabel = found.name;
  }

  const nextTitle = title.trim() || hol.title;
  const nextDate = dateStr.trim() || hol.holiday_date;

  const confirmed = await requestConfirmModal({
    badge: 'Holiday Edit',
    title: 'Confirm Holiday Changes',
    confirmText: 'Save Holiday',
    accent: 'cyan',
    rows: [
      { label: 'Holiday', value: nextTitle },
      { label: 'Date', value: nextDate },
      { label: 'Scope', value: nextSiteLabel }
    ]
  });

  if (!confirmed) return;

  const { error } = await db
    .from('holidays')
    .update({ title: nextTitle, holiday_date: nextDate, location_id: nextLoc })
    .eq('id', id);
  if (error) return alert(formatSupabaseOrNetworkError(error));
  loadAdminDashboard();
}

async function deleteHoliday(id) {
  const { data: hol } = await db.from('holidays').select('*').eq('id', id).maybeSingle();
  const confirmed = await requestConfirmModal({
    badge: 'Holiday Delete',
    title: 'Confirm Delete Holiday',
    confirmText: 'Delete Holiday',
    accent: 'amber',
    rows: [
      { label: 'Holiday', value: hol?.title || 'Selected Holiday' },
      { label: 'Date', value: hol?.holiday_date || '--' }
    ]
  });
  if (!confirmed) return;
  const { error } = await db.from('holidays').delete().eq('id', id);
  if (error) return alert(formatSupabaseOrNetworkError(error));
  loadAdminDashboard();
}

// === DATE, TIME & EXPORT HELPERS ===
function formatDisplayDateDDMMYYYY(dateStr) {
  if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return dateStr || '';
  const [y, m, d] = dateStr.split('-');
  return `${d}/${m}/${y}`;
}

function formatTime12Lower(isoStr) {
  if (!isoStr) return '-';
  return new Date(isoStr)
    .toLocaleTimeString('en-IN', {
      timeZone: IST_TZ,
      hour: '2-digit',
      minute: '2-digit',
      hour12: true
    })
    .toLowerCase();
}

function getWeekdayName(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d, 12, 0, 0)).toLocaleDateString('en-US', {
    timeZone: 'UTC',
    weekday: 'long'
  });
}

function enumerateDateRange(startStr, endStr) {
  const dates = [];
  const [sy, sm, sd] = startStr.split('-').map(Number);
  const [ey, em, ed] = endStr.split('-').map(Number);
  const cur = new Date(Date.UTC(sy, sm - 1, sd, 12, 0, 0));
  const end = new Date(Date.UTC(ey, em - 1, ed, 12, 0, 0));
  while (cur <= end) {
    dates.push(cur.toISOString().slice(0, 10));
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return dates;
}

function sanitizeSheetName(name, fallback = 'Sheet') {
  const cleaned = String(name || fallback)
    .replace(/[\\/?*[\]:]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return (cleaned || fallback).slice(0, 31);
}

async function fetchRangeReportData(startDate, endDate) {
  const [{ data: employees }, { data: logs }, { data: holidays }, { data: sites }] = await Promise.all([
    db.from('employees').select('*, locations(name, shift_end, ot_grace_minutes, half_day_minutes)').order('emp_code', { ascending: true }),
    db
      .from('attendance_logs')
      .select('*, employees(full_name, emp_code, role, assigned_location_id), locations(name, shift_end, ot_grace_minutes, half_day_minutes)')
      .gte('work_date', startDate)
      .lte('work_date', endDate)
      .order('work_date', { ascending: true }),
    db.from('holidays').select('*').gte('holiday_date', startDate).lte('holiday_date', endDate),
    db.from('locations').select('*').order('name', { ascending: true })
  ]);

  const activeStaff = (employees || []).filter(e => !isAdminRole(e.role));
  const dates = enumerateDateRange(startDate, endDate);
  const today = getISTDateString();

  const logLookup = new Map();
  (logs || []).forEach(l => {
    logLookup.set(`${l.employee_id}_${l.work_date}`, l);
  });

  const staffReports = activeStaff.map(emp => {
    const empSiteId = emp.assigned_location_id || null;
    const empHolMap = buildHolidayMapForSite(holidays || [], empSiteId);

    let fullDays = 0;
    let halfDays = 0;
    let leaveDays = 0;
    let sundayCount = 0;
    let holidayCount = 0;
    let totalWorkedMins = 0;
    let totalOtMins = 0;

    const dailyRows = dates.map(d => {
      const isSun = isSundayDateStr(d);
      const holTitle = empHolMap.get(d) || null;
      const isHol = Boolean(holTitle);
      const isFuture = d > today;
      if (isSun) sundayCount += 1;
      if (isHol) holidayCount += 1;

      const dayLabel = isHol ? `Holiday (${holTitle})` : isSun ? 'Sunday' : getWeekdayName(d);
      const log = logLookup.get(`${emp.id}_${d}`);
      const siteLabel = log?.locations?.name || emp.locations?.name || 'Unassigned';

      if (log) {
        const isSunOrHol = isSun || isHol;
        const worked = log.clock_out ? Math.max(0, log.total_minutes || 0) : 0;
        const ot = log.clock_out ? computeDayOvertimeMinutes(log, isSunOrHol) : 0;
        totalWorkedMins += worked;
        totalOtMins += ot;

        let statusVal = 'Present';
        let kind = 'present';
        if (!isSunOrHol) {
          if (log.clock_out && isHalfDayWorked(log, false)) {
            halfDays += 1;
            statusVal = 'Half Day';
            kind = 'half';
          } else {
            fullDays += 1;
            kind = 'present';
          }
        } else {
          statusVal = String(log.status || 'Overtime').replace(/\s*\((?:Added|Updated|Edited|Force-Out|Manual)[^)]*\)/gi, '').trim() || 'Overtime';
          kind = 'ot';
        }

        const remarkMatch = String(log.status || '').match(/\((?:Added|Updated|Edited|Force-Out|Manual)[^)]*\)/i);
        const fullStatus = remarkMatch ? `${statusVal} ${remarkMatch[0]}` : statusVal;

        return {
          dateStr: formatDisplayDateDDMMYYYY(d),
          dayLabel,
          site: siteLabel,
          status: fullStatus,
          kind,
          firstIn: formatTime12Lower(log.clock_in),
          lastOut: log.clock_out ? formatTime12Lower(log.clock_out) : 'Active',
          workedStr: formatDurationHHMM(worked),
          otStr: formatDurationHHMM(ot)
        };
      }

      if (isHol) {
        return { dateStr: formatDisplayDateDDMMYYYY(d), dayLabel, site: siteLabel, status: 'Holiday', kind: 'holiday', firstIn: '-', lastOut: '-', workedStr: '00h:00m', otStr: '00h:00m' };
      }
      if (isSun) {
        return { dateStr: formatDisplayDateDDMMYYYY(d), dayLabel, site: siteLabel, status: 'Sunday', kind: 'sunday', firstIn: '-', lastOut: '-', workedStr: '00h:00m', otStr: '00h:00m' };
      }
      if (isFuture) {
        return { dateStr: formatDisplayDateDDMMYYYY(d), dayLabel, site: siteLabel, status: 'Upcoming', kind: 'future', firstIn: '-', lastOut: '-', workedStr: '00h:00m', otStr: '00h:00m' };
      }
      leaveDays += 1;
      return { dateStr: formatDisplayDateDDMMYYYY(d), dayLabel, site: siteLabel, status: 'Leave', kind: 'leave', firstIn: '-', lastOut: '-', workedStr: '00h:00m', otStr: '00h:00m' };
    });

    const presentScore = fullDays + halfDays * 0.5;
    const totalPaidDays = presentScore + holidayCount + sundayCount;

    return {
      emp,
      siteName: emp.locations?.name || 'Unassigned',
      presentScore,
      holidayCount,
      sundayCount,
      totalPaidDays,
      leaveDays,
      totalWorkedStr: formatDurationHHMM(totalWorkedMins),
      totalOtStr: formatDurationHHMM(totalOtMins),
      dailyRows
    };
  });

  return { startDate, endDate, sites: sites || [], staffReports };
}

function buildStaffSheetRows(report, startDate, endDate) {
  return [
    [`KS ELECTRO SOLUTIONS — ${report.emp.full_name.toUpperCase()} (${report.emp.emp_code})`],
    [`Role: ${getRoleLabel(report.emp.role)}`, `Site: ${report.siteName}`, `Period: ${formatDisplayDateDDMMYYYY(startDate)} to ${formatDisplayDateDDMMYYYY(endDate)}`],
    [],
    ['Date', 'Day / Occasion', 'Site', 'Status', 'Clock In', 'Clock Out', 'Worked', 'Overtime'],
    ...report.dailyRows.map(r => [r.dateStr, r.dayLabel, r.site, r.status, r.firstIn, r.lastOut, r.workedStr, r.otStr]),
    [],
    ['Summary Metric', 'Value', 'Notes'],
    ['Total Present', report.presentScore, 'Full = 1.0, Half Day = 0.5'],
    ['Absent', report.leaveDays, 'Unpunched past/current working days'],
    ['Holiday', report.holidayCount, 'Applicable site/all-site holidays'],
    ['Sunday', report.sundayCount, 'Sundays in selected range'],
    ['Total Paid Days', report.totalPaidDays, 'Total Present + Holiday + Sunday'],
    ['Total Worked', report.totalWorkedStr, 'Cumulative worked duration'],
    ['Total OT', report.totalOtStr, 'Cumulative overtime duration']
  ];
}

function styleStaffSheet(ws, totalRows) {
  ws['!merges'] = [
    { s: { r: 0, c: 0 }, e: { r: 0, c: 7 } },
    { s: { r: 1, c: 2 }, e: { r: 1, c: 7 } }
  ];
  ws['!cols'] = [
    { wch: 14 },
    { wch: 24 },
    { wch: 22 },
    { wch: 28 },
    { wch: 13 },
    { wch: 13 },
    { wch: 13 },
    { wch: 13 }
  ];
  ws['!rows'] = [{ hpt: 26 }, { hpt: 20 }, { hpt: 10 }, { hpt: 22 }];

  for (let c = 0; c < 8; c++) {
    applyExcelCellStyle(ws, 0, c, {
      font: { bold: true, sz: 12, color: { rgb: 'FFFFFF' } },
      fill: EXCEL_STYLES.bannerFill,
      alignment: { horizontal: 'left', vertical: 'center' },
      border: EXCEL_STYLES.headerBorder
    });
    applyExcelCellStyle(ws, 1, c, {
      font: { bold: true, sz: 10, color: { rgb: '0F172A' } },
      fill: { fgColor: { rgb: 'E2E8F0' } },
      alignment: { horizontal: 'left', vertical: 'center' },
      border: EXCEL_STYLES.thinBorder
    });
    applyExcelCellStyle(ws, 3, c, {
      font: { bold: true, sz: 10, color: { rgb: 'FFFFFF' } },
      fill: EXCEL_STYLES.headerFill,
      alignment: { horizontal: 'center', vertical: 'center' },
      border: EXCEL_STYLES.headerBorder
    });
  }

  for (let r = 4; r < totalRows; r++) {
    const label = String(ws[XLSX.utils.encode_cell({ r, c: 0 })]?.v || '');
    const statusVal = String(ws[XLSX.utils.encode_cell({ r, c: 3 })]?.v || '');
    const isSummaryHdr = label === 'Summary Metric';
    const isPaidRow = label === 'Total Paid Days';
    const isSummaryRow = ['Total Present', 'Absent', 'Holiday', 'Sunday', 'Total Paid Days', 'Total Worked', 'Total OT'].includes(label);

    for (let c = 0; c < 8; c++) {
      let fill = r % 2 === 1 ? EXCEL_STYLES.zebraFill : EXCEL_STYLES.whiteFill;
      let bold = isPaidRow || c === 0;
      let color = '0F172A';

      if (isSummaryHdr) {
        fill = EXCEL_STYLES.subHeaderFill;
        bold = true;
        color = 'FFFFFF';
      } else if (isPaidRow) {
        fill = EXCEL_STYLES.paidFill;
        color = '14532D';
      } else if (isSummaryRow) {
        fill = EXCEL_STYLES.summaryFill;
      } else if (statusVal.startsWith('Holiday')) {
        fill = EXCEL_STYLES.holidayFill;
        if (c === 3) {
          bold = true;
          color = '92400E';
        }
      } else if (statusVal === 'Leave') {
        fill = EXCEL_STYLES.absentFill;
        if (c === 3) {
          bold = true;
          color = '9F1239';
        }
      } else if (statusVal === 'Sunday') {
        fill = EXCEL_STYLES.sundayFill;
      }

      applyExcelCellStyle(ws, r, c, {
        font: { bold, sz: 10, color: { rgb: color } },
        fill,
        alignment: { horizontal: c === 1 || c === 2 || c === 3 ? 'left' : 'center', vertical: 'center' },
        border: isSummaryRow || isSummaryHdr ? EXCEL_STYLES.summaryBorder : EXCEL_STYLES.thinBorder
      });
    }
  }
}

function formatLongDateRangeHeader(startDate, endDate) {
  const fmt = dStr => {
    const [y, m, d] = dStr.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d, 12, 0, 0)).toLocaleDateString('en-GB', {
      timeZone: 'UTC',
      day: '2-digit',
      month: 'long',
      year: 'numeric'
    });
  };
  return `${fmt(startDate)} - ${fmt(endDate)}`;
}

function buildMatrixTimesheetData(staffReports, startDate, endDate) {
  const dates = enumerateDateRange(startDate, endDate);
  const totalCols = 2 + staffReports.length * 3;
  const rows = [];
  const rowMeta = [];

  // Row 0: Title Banner
  const r0 = Array(totalCols).fill('');
  r0[0] = 'Monthly Timesheets';
  r0[2] = 'Ks Electro Solutions';
  rows.push(r0);
  rowMeta.push({ type: 'banner' });

  // Row 1: Period Header
  const r1 = Array(totalCols).fill('');
  r1[0] = 'Period';
  r1[1] = formatLongDateRangeHeader(startDate, endDate);
  rows.push(r1);
  rowMeta.push({ type: 'period' });

  // Row 2: Member / Employee Name Header (3 columns per staff: FIRST IN, LAST OUT, OT)
  const r2 = Array(totalCols).fill('');
  staffReports.forEach((rep, idx) => {
    const c = 2 + idx * 3;
    r2[c] = 'Member';
    r2[c + 1] = `${rep.emp.full_name} (${rep.emp.emp_code})`;
  });
  rows.push(r2);
  rowMeta.push({ type: 'empHeader' });

  // Row 3: Column Sub-headers (DATE, DAY, FIRST IN, LAST OUT, OT...)
  const r3 = ['DATE', 'DAY'];
  staffReports.forEach(() => {
    r3.push('FIRST IN', 'LAST OUT', 'OT');
  });
  rows.push(r3);
  rowMeta.push({ type: 'subHeader' });

  // Daily Rows
  dates.forEach((dStr, dayIdx) => {
    const dateDisplay = formatDisplayDateDDMMYYYY(dStr);
    const weekday = getWeekdayName(dStr);
    const isSun = isSundayDateStr(dStr);

    const anyWorked = staffReports.some(rep => {
      const cell = rep.dailyRows[dayIdx];
      return cell && cell.firstIn !== '-';
    });

    const allHoliday =
      staffReports.length > 0 &&
      staffReports.every(rep => rep.dailyRows[dayIdx]?.kind === 'holiday');

    if (isSun && !anyWorked) {
      const rSun = Array(totalCols).fill('');
      rSun[0] = dateDisplay;
      rSun[1] = weekday;
      rSun[2] = 'S U N D A Y';
      rows.push(rSun);
      rowMeta.push({ type: 'sundayMerged' });
      return;
    }

    if (allHoliday && !anyWorked) {
      const holTitle =
        staffReports[0]?.dailyRows[dayIdx]?.dayLabel?.replace(/^Holiday\s*\(|\)$/g, '') || 'HOLIDAY';
      const rHol = Array(totalCols).fill('');
      rHol[0] = dateDisplay;
      rHol[1] = weekday;
      rHol[2] = `HOLIDAY (${holTitle.toUpperCase()})`;
      rows.push(rHol);
      rowMeta.push({ type: 'holidayMerged' });
      return;
    }

    const rDay = [dateDisplay, weekday];
    staffReports.forEach(rep => {
      const cell = rep.dailyRows[dayIdx];
      if (!cell) {
        rDay.push('-', '-', '00h:00m');
      } else if (cell.kind === 'leave') {
        rDay.push('L', 'L', '00h:00m');
      } else if (cell.kind === 'holiday' && cell.firstIn === '-') {
        rDay.push('H', 'H', '00h:00m');
      } else if (cell.kind === 'sunday' && cell.firstIn === '-') {
        rDay.push('S', 'S', '00h:00m');
      } else {
        rDay.push(cell.firstIn, cell.lastOut, cell.otStr);
      }
    });
    rows.push(rDay);
    rowMeta.push({ type: 'daily' });
  });

  // Blank separator row before summary block
  rows.push(Array(totalCols).fill(''));
  rowMeta.push({ type: 'spacer' });

  // Summary Rows (aligned beneath each employee's 3-column block)
  const summaryDefs = [
    { label: 'Total Present', key: 'presentScore', kind: 'summary' },
    { label: 'Absent', key: 'leaveDays', kind: 'summary' },
    { label: 'Holiday', key: 'holidayCount', kind: 'summary' },
    { label: 'Sunday', key: 'sundayCount', kind: 'summary' },
    { label: 'Total Paid Day', key: 'totalPaidDays', kind: 'paid' },
    { label: 'Total Worked', key: 'totalWorkedStr', kind: 'summary' },
    { label: 'Total OT', key: 'totalOtStr', kind: 'summary' }
  ];

  summaryDefs.forEach(def => {
    const sRow = Array(totalCols).fill('');
    sRow[0] = def.label;
    staffReports.forEach((rep, idx) => {
      const c = 2 + idx * 3;
      sRow[c] = rep[def.key];
    });
    rows.push(sRow);
    rowMeta.push({ type: def.kind });
  });

  return { rows, rowMeta, totalCols, staffCount: staffReports.length };
}

function styleMatrixTimesheet(ws, matrix) {
  const { rows, rowMeta, totalCols, staffCount } = matrix;
  const merges = [];

  if (totalCols > 2) {
    merges.push({ s: { r: 0, c: 0 }, e: { r: 0, c: 1 } });
    merges.push({ s: { r: 0, c: 2 }, e: { r: 0, c: totalCols - 1 } });
    merges.push({ s: { r: 1, c: 1 }, e: { r: 1, c: totalCols - 1 } });
  }

  // Merge employee name across LAST OUT + OT columns in row 2
  for (let i = 0; i < staffCount; i++) {
    const c = 2 + i * 3;
    merges.push({ s: { r: 2, c: c + 1 }, e: { r: 2, c: c + 2 } });
  }

  rowMeta.forEach((meta, r) => {
    if ((meta.type === 'sundayMerged' || meta.type === 'holidayMerged') && totalCols > 2) {
      merges.push({ s: { r, c: 2 }, e: { r, c: totalCols - 1 } });
    } else if ((meta.type === 'summary' || meta.type === 'paid') && totalCols > 2) {
      merges.push({ s: { r, c: 0 }, e: { r, c: 1 } });
      for (let i = 0; i < staffCount; i++) {
        const c = 2 + i * 3;
        merges.push({ s: { r, c }, e: { r, c: c + 2 } });
      }
    }
  });

  ws['!merges'] = merges;

  const cols = [{ wch: 13 }, { wch: 13 }];
  for (let i = 0; i < staffCount; i++) {
    cols.push({ wch: 11 }, { wch: 11 }, { wch: 10 });
  }
  ws['!cols'] = cols;
  ws['!rows'] = [{ hpt: 28 }, { hpt: 20 }, { hpt: 24 }, { hpt: 20 }];

  const gridBorder = {
    top: { style: 'thin', color: { rgb: '64748B' } },
    bottom: { style: 'thin', color: { rgb: '64748B' } },
    left: { style: 'thin', color: { rgb: '64748B' } },
    right: { style: 'thin', color: { rgb: '64748B' } }
  };

  for (let r = 0; r < rows.length; r++) {
    const meta = rowMeta[r]?.type || 'daily';
    if (meta === 'spacer') continue;

    for (let c = 0; c < totalCols; c++) {
      const val = String(rows[r][c] ?? '');

      if (meta === 'banner') {
        applyExcelCellStyle(ws, r, c, {
          font: { bold: true, sz: 14, color: { rgb: 'D97706' } },
          fill: { fgColor: { rgb: 'FFFFFF' } },
          alignment: { horizontal: 'center', vertical: 'center' },
          border: gridBorder
        });
      } else if (meta === 'period') {
        applyExcelCellStyle(ws, r, c, {
          font: { bold: true, sz: 10, color: { rgb: '0F172A' } },
          fill: { fgColor: { rgb: 'F8FAFC' } },
          alignment: { horizontal: 'center', vertical: 'center' },
          border: gridBorder
        });
      } else if (meta === 'empHeader') {
        const isMemberTag = c >= 2 && (c - 2) % 3 === 0;
        applyExcelCellStyle(ws, r, c, {
          font: { bold: true, sz: 10, color: { rgb: '0F172A' } },
          fill: { fgColor: { rgb: isMemberTag ? 'F1F5F9' : 'E2E8F0' } },
          alignment: { horizontal: 'center', vertical: 'center', wrapText: true },
          border: gridBorder
        });
      } else if (meta === 'subHeader') {
        applyExcelCellStyle(ws, r, c, {
          font: { bold: true, sz: 9, color: { rgb: '475569' } },
          fill: { fgColor: { rgb: 'F8FAFC' } },
          alignment: { horizontal: 'center', vertical: 'center' },
          border: gridBorder
        });
      } else if (meta === 'sundayMerged') {
        applyExcelCellStyle(ws, r, c, {
          font: {
            bold: c >= 2,
            sz: c >= 2 ? 10 : 9.5,
            color: { rgb: c >= 2 ? 'DC2626' : '334155' }
          },
          fill: { fgColor: { rgb: 'FFFFFF' } },
          alignment: { horizontal: c === 1 ? 'left' : 'center', vertical: 'center' },
          border: gridBorder
        });
      } else if (meta === 'holidayMerged') {
        applyExcelCellStyle(ws, r, c, {
          font: {
            bold: c >= 2,
            sz: c >= 2 ? 10 : 9.5,
            color: { rgb: c >= 2 ? 'B45309' : '334155' }
          },
          fill: { fgColor: { rgb: 'FEF3C7' } },
          alignment: { horizontal: c === 1 ? 'left' : 'center', vertical: 'center' },
          border: gridBorder
        });
      } else if (meta === 'paid') {
        applyExcelCellStyle(ws, r, c, {
          font: { bold: true, sz: 10, color: { rgb: '14532D' } },
          fill: EXCEL_STYLES.paidFill,
          alignment: { horizontal: c < 2 ? 'left' : 'center', vertical: 'center' },
          border: gridBorder
        });
      } else if (meta === 'summary') {
        applyExcelCellStyle(ws, r, c, {
          font: { bold: true, sz: 10, color: { rgb: '0F172A' } },
          fill: EXCEL_STYLES.summaryFill,
          alignment: { horizontal: c < 2 ? 'left' : 'center', vertical: 'center' },
          border: gridBorder
        });
      } else {
        const isLeaveCell = val === 'L';
        const isOtCol = c >= 2 && (c - 2) % 3 === 2;
        applyExcelCellStyle(ws, r, c, {
          font: {
            bold: isLeaveCell || (isOtCol && val !== '00h:00m'),
            sz: 9.5,
            color: {
              rgb: isLeaveCell ? 'DC2626' : isOtCol && val !== '00h:00m' ? '0369A1' : '0F172A'
            }
          },
          fill: { fgColor: { rgb: isLeaveCell ? 'FFF1F2' : 'FFFFFF' } },
          alignment: { horizontal: c === 1 ? 'left' : 'center', vertical: 'center' },
          border: gridBorder
        });
      }
    }
  }
}

function buildSummarySheetRows(reports, startDate, endDate) {
  return [
    ['KS ELECTRO SOLUTIONS — CONSOLIDATED ATTENDANCE & OVERTIME SUMMARY'],
    [`Period: ${formatDisplayDateDDMMYYYY(startDate)} to ${formatDisplayDateDDMMYYYY(endDate)}`, `Total Staff: ${reports.length}`],
    [],
    ['Code', 'Name', 'Role', 'Site', 'Total Present', 'Absent', 'Holiday', 'Sunday', 'Total Paid Day', 'Total Worked', 'Total OT'],
    ...reports.map(r => [
      r.emp.emp_code,
      r.emp.full_name,
      getRoleLabel(r.emp.role),
      r.siteName,
      r.presentScore,
      r.leaveDays,
      r.holidayCount,
      r.sundayCount,
      r.totalPaidDays,
      r.totalWorkedStr,
      r.totalOtStr
    ])
  ];
}

function styleSummarySheet(ws, totalRows) {
  ws['!merges'] = [
    { s: { r: 0, c: 0 }, e: { r: 0, c: 10 } },
    { s: { r: 1, c: 2 }, e: { r: 1, c: 10 } }
  ];
  ws['!cols'] = [
    { wch: 11 },
    { wch: 24 },
    { wch: 18 },
    { wch: 22 },
    { wch: 14 },
    { wch: 10 },
    { wch: 10 },
    { wch: 10 },
    { wch: 16 },
    { wch: 14 },
    { wch: 14 }
  ];
  ws['!rows'] = [{ hpt: 26 }, { hpt: 20 }, { hpt: 10 }, { hpt: 22 }];

  for (let c = 0; c < 11; c++) {
    applyExcelCellStyle(ws, 0, c, {
      font: { bold: true, sz: 12, color: { rgb: 'FFFFFF' } },
      fill: EXCEL_STYLES.bannerFill,
      alignment: { horizontal: 'left', vertical: 'center' },
      border: EXCEL_STYLES.headerBorder
    });
    applyExcelCellStyle(ws, 1, c, {
      font: { bold: true, sz: 10, color: { rgb: '0F172A' } },
      fill: { fgColor: { rgb: 'E2E8F0' } },
      alignment: { horizontal: 'left', vertical: 'center' },
      border: EXCEL_STYLES.thinBorder
    });
    applyExcelCellStyle(ws, 3, c, {
      font: { bold: true, sz: 10, color: { rgb: 'FFFFFF' } },
      fill: EXCEL_STYLES.headerFill,
      alignment: { horizontal: 'center', vertical: 'center' },
      border: EXCEL_STYLES.headerBorder
    });
  }

  for (let r = 4; r < totalRows; r++) {
    for (let c = 0; c < 11; c++) {
      const isPaidCol = c === 8;
      const fill = isPaidCol ? EXCEL_STYLES.paidFill : r % 2 === 1 ? EXCEL_STYLES.zebraFill : EXCEL_STYLES.whiteFill;
      applyExcelCellStyle(ws, r, c, {
        font: {
          bold: isPaidCol || c === 0 || c === 1,
          sz: 10,
          color: { rgb: isPaidCol ? '14532D' : '0F172A' }
        },
        fill,
        alignment: { horizontal: c === 1 || c === 2 || c === 3 ? 'left' : 'center', vertical: 'center' },
        border: EXCEL_STYLES.thinBorder
      });
    }
  }
}

function triggerReportBlobDownload(blob, fileName) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();

  // Delay cleanup so Android Chrome and other mobile browsers can begin the download.
  setTimeout(() => {
    link.remove();
    URL.revokeObjectURL(url);
  }, 1500);
}

async function exportSiteWorkbook() {
  if (typeof XLSX === 'undefined' || typeof XLSX.write !== 'function') {
    return showPunchToast('Excel library unavailable. Refresh the page and try again.');
  }

  try {
    const today = getISTDateString();
    const startDate = document.getElementById('uiExportFrom')?.value || `${today.slice(0, 7)}-01`;
    const endDate = document.getElementById('uiExportTo')?.value || today;
    if (startDate > endDate) return showPunchToast('From Date cannot be after To Date.');

    const { staffReports } = await fetchRangeReportData(startDate, endDate);
    const wb = XLSX.utils.book_new();
    const usedNames = new Set();

    function addStyledSheet(rows, desiredName, styler) {
      let base = sanitizeSheetName(desiredName, 'Sheet');
      let candidate = base;
      let idx = 2;
      while (usedNames.has(candidate.toLowerCase())) {
        const suffix = ` (${idx})`;
        candidate = `${base.slice(0, Math.max(1, 31 - suffix.length))}${suffix}`;
        idx += 1;
      }
      usedNames.add(candidate.toLowerCase());
      const ws = XLSX.utils.aoa_to_sheet(rows);
      if (typeof styler === 'function') styler(ws, rows.length);
      XLSX.utils.book_append_sheet(wb, ws, candidate);
    }

    // Tab 1: Monthly Timesheet Matrix (Reference Sheet Format with In, Out, OT & Totals)
    const matrix = buildMatrixTimesheetData(staffReports, startDate, endDate);
    addStyledSheet(matrix.rows, 'Monthly Timesheets', ws => styleMatrixTimesheet(ws, matrix));

    // Tab 2: Consolidated All-Staff Summary
    const summaryRows = buildSummarySheetRows(staffReports, startDate, endDate);
    addStyledSheet(summaryRows, 'All Staff Summary', styleSummarySheet);

    // Individual Staff Tabs
    staffReports.forEach(rep => {
      const rows = buildStaffSheetRows(rep, startDate, endDate);
      addStyledSheet(rows, `${rep.emp.emp_code} ${rep.emp.full_name}`, styleStaffSheet);
    });

    const fileData = XLSX.write(wb, { bookType: 'xlsx', type: 'array', compression: true });
    const blob = new Blob([fileData], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    });
    triggerReportBlobDownload(blob, `KS_Attendance_${startDate}_to_${endDate}.xlsx`);
    showPunchToast('Timesheet Excel download started.');
  } catch (err) {
    console.error('Timesheet Excel export failed:', err);
    showPunchToast(err?.message || 'Could not generate the Excel timesheet.');
  }
}

async function exportCSV() {
  try {
    const today = getISTDateString();
    const startDate = document.getElementById('uiExportFrom')?.value || `${today.slice(0, 7)}-01`;
    const endDate = document.getElementById('uiExportTo')?.value || today;
    if (startDate > endDate) return showPunchToast('From Date cannot be after To Date.');

    const { staffReports } = await fetchRangeReportData(startDate, endDate);
    const matrix = buildMatrixTimesheetData(staffReports, startDate, endDate);
    const csvContent =
      '\\uFEFF' +
      matrix.rows.map(r => r.map(v => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\\n');

    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    triggerReportBlobDownload(blob, `KS_Attendance_${startDate}_to_${endDate}.csv`);
    showPunchToast('Timesheet CSV download started.');
  } catch (err) {
    console.error('Timesheet CSV export failed:', err);
    showPunchToast(err?.message || 'Could not generate the CSV timesheet.');
  }
}
