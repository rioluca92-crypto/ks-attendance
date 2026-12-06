// === SUPABASE CREDENTIALS ===
const SUPABASE_URL = 'https://uqrzeslpnuylhtntbkrq.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_B9di6WIsE9MWG8x2k7ndrg_L8kPztze';
const db = supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

const IST_TZ = 'Asia/Kolkata';
const MAX_EARLY_LATE_MINS = 60; // Strict maximum: 1 hour early or late clock-in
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

// Register PWA Service Worker
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

let currentUser = null;
let currentLocation = null;
let liveCoords = null;
let capturedBlob = null;
let mediaStream = null;
let gpsReadings = [];
let pendingPunchType = null;
let adminTodayLogsCache = [];
let adminSitesCache = [];
let adminStaffCache = [];

let empMap = null;
let empUserMarker = null;
let empSiteCircle = null;

let supMap = null;
let supUserMarker = null;
let supSiteCircle = null;

// === ROLE HELPERS ===
function normalizeRoleKey(roleVal) {
  const raw = String(roleVal || 'employee').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (raw === 'serviceengineer') return 'service_engineer';
  return STAFF_ROLE_LABELS[raw] ? raw : 'employee';
}

function getRoleLabel(roleVal) {
  const key = normalizeRoleKey(roleVal);
  return STAFF_ROLE_LABELS[key] || 'Employee';
}

function isSupervisorRole(roleVal) {
  return normalizeRoleKey(roleVal) === 'supervisor';
}

function isAdminRole(roleVal) {
  return normalizeRoleKey(roleVal) === 'admin';
}

// === IST TIMEZONE, 24H/12H CLOCK & DURATION HELPERS ===
function getISTDateString(dateObj = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: IST_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(dateObj);
  const y = parts.find(p => p.type === 'year').value;
  const m = parts.find(p => p.type === 'month').value;
  const d = parts.find(p => p.type === 'day').value;
  return `${y}-${m}-${d}`;
}

function addDaysDateStr(dateStr, deltaDays) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays, 12, 0, 0));
  return dt.toISOString().slice(0, 10);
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
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  return dt.getUTCDay() === 0;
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
  const h = parts.find(p => p.type === 'hour').value;
  const m = parts.find(p => p.type === 'minute').value;
  return `${h}:${m}`;
}

function getFlexWindowMinutes(loc) {
  const raw = loc?.flex_minutes ?? loc?.grace_minutes ?? MAX_EARLY_LATE_MINS;
  const parsed = parseInt(raw, 10);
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

// === SITE-SPECIFIC & GLOBAL HOLIDAY HELPERS ===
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
    if (!prev) {
      map.set(h.holiday_date, h.title);
    } else if (siteId && h.location_id && String(h.location_id) === String(siteId)) {
      map.set(h.holiday_date, h.title);
    }
  });
  return map;
}

function validateEarlyLateClockIn(workDateStr, nowMs, location) {
  if (!location?.shift_start) return { ok: true, label: 'Present' };

  const flexMins = getFlexWindowMinutes(location);
  const startMs = new Date(buildISTTimestamp(workDateStr, location.shift_start)).getTime();
  const earliestMs = startMs - flexMins * 60000;
  const latestMs = startMs + flexMins * 60000;

  if (nowMs < earliestMs) {
    return {
      ok: false,
      reason: `❌ Too early to clock in. Window opens at ${formatISTTime12(new Date(earliestMs))} (max ${flexMins}m early).`
    };
  }
  if (nowMs > latestMs) {
    return {
      ok: false,
      reason: `❌ Clock-in window closed at ${formatISTTime12(new Date(latestMs))} (max ${flexMins}m late). Contact supervisor/admin.`
    };
  }

  if (nowMs < startMs) return { ok: true, label: 'Present (Early In)' };
  if (nowMs > startMs) return { ok: true, label: 'Late' };
  return { ok: true, label: 'Present' };
}

function computeDayOvertimeMinutes(log, isSundayOrHoliday) {
  const totalMins = Math.max(0, Math.round(log.total_minutes || 0));
  if (!log.clock_in || !log.clock_out) return 0;

  if (isSundayOrHoliday || String(log.status || '').startsWith('Overtime')) {
    return totalMins;
  }

  const shiftEndStr = log.locations?.shift_end || currentLocation?.shift_end;
  if (!shiftEndStr || !log.work_date) return 0;

  const graceMins = getOtGraceMinutes(log.locations || currentLocation);
  const inMs = new Date(log.clock_in).getTime();
  const outMs = new Date(log.clock_out).getTime();
  const shiftEndMs = new Date(buildISTTimestamp(log.work_date, shiftEndStr)).getTime();
  const otThresholdMs = shiftEndMs + graceMins * 60000;

  if (outMs <= otThresholdMs) return 0;

  const otMs = Math.max(0, outMs - Math.max(inMs, otThresholdMs));
  return Math.min(totalMins, Math.round(otMs / 60000));
}

// Live IST 12-Hour Header Clock
setInterval(() => {
  const now = new Date();
  const clockEl = document.getElementById('liveClock');
  if (clockEl) {
    clockEl.innerText =
      now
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
  }
}, 1000);

// === OFFLINE PUNCH QUEUE & AUTO-SYNC ===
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
  const btn = document.getElementById('syncQueueBtn');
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
  const mimeMatch = header.match(/:(.*?);/);
  const mime = mimeMatch ? mimeMatch[1] : 'image/jpeg';
  const binary = atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

async function enqueueOfflinePunch(item) {
  const queue = readOfflineQueue();
  if (queue.length >= MAX_OFFLINE_QUEUE_ITEMS) {
    showPunchToast(
      `⚠️ Offline queue full (${MAX_OFFLINE_QUEUE_ITEMS} max). Connect to internet to sync pending punches first.`
    );
    return false;
  }

  queue.push(item);
  try {
    localStorage.setItem(OFFLINE_QUEUE_KEY, JSON.stringify(queue));
    updateOfflineQueueBadge();
    return true;
  } catch (_) {
    while (queue.length > 1) {
      queue.shift();
      try {
        localStorage.setItem(OFFLINE_QUEUE_KEY, JSON.stringify(queue));
        updateOfflineQueueBadge();
        showPunchToast('⚠️ Device storage low: trimmed oldest queued item to save latest punch.');
        return true;
      } catch (_inner) {
        // keep trimming oldest
      }
    }
    showPunchToast('❌ Device storage full: cannot save offline punch.');
    return false;
  }
}

async function syncOfflineQueue() {
  if (!navigator.onLine) {
    showPunchToast('⚠️ Still offline. Queued punches will sync automatically once connected.');
    return;
  }

  const queue = readOfflineQueue();
  if (queue.length === 0) return;

  const remaining = [];
  let syncedCount = 0;

  for (const item of queue) {
    try {
      if (item.locationId) {
        const { data: siteRow } = await db
          .from('locations')
          .select('latitude, longitude, radius_meters, name')
          .eq('id', item.locationId)
          .maybeSingle();

        if (siteRow && item.lat != null && item.lng != null) {
          const dist = haversineMeters(item.lat, item.lng, siteRow.latitude, siteRow.longitude);
          if (dist > Number(siteRow.radius_meters || 150)) {
            continue;
          }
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
          const minsWorked = Math.max(
            0,
            Math.round((new Date(item.punchedAtIso).getTime() - new Date(existing.clock_in).getTime()) / 60000)
          );
          const { error: updErr } = await db
            .from('attendance_logs')
            .update({
              clock_out: item.punchedAtIso,
              total_minutes: minsWorked,
              out_selfie_url: pubUrl.publicUrl,
              out_lat: item.lat,
              out_lng: item.lng,
              status: String(existing.status || '').includes('Synced Offline')
                ? existing.status
                : `${existing.status} (Synced Offline)`
            })
            .eq('id', existing.id);
          if (updErr) {
            remaining.push(item);
            continue;
          }
        }
      }

      syncedCount += 1;
    } catch {
      remaining.push(item);
    }
  }

  writeOfflineQueue(remaining);
  if (syncedCount > 0) {
    showPunchToast(`✅ Synced ${syncedCount} offline punch(es) to server.`);
    if (isAdminRole(currentUser?.role)) loadAdminDashboard();
    else if (isSupervisorRole(currentUser?.role)) loadSupervisorDashboard();
    else loadEmployeeDashboard();
  }
}

window.addEventListener('online', () => {
  syncOfflineQueue();
});

// === AUTOMATIC CLOCK-OUT ENGINE ===
async function runAutoClockOutCheck() {
  try {
    const now = new Date();
    const { data: openLogs, error } = await db
      .from('attendance_logs')
      .select('*, locations(shift_start, shift_end, auto_clock_out, auto_clock_out_next_day)')
      .is('clock_out', null);

    if (error || !openLogs || openLogs.length === 0) return;

    for (const log of openLogs) {
      const autoOutMs = computeAutoClockOutMs(log.work_date, log.locations);
      if (now.getTime() >= autoOutMs) {
        const inMs = new Date(log.clock_in).getTime();
        const effectiveOutMs = Math.max(inMs, autoOutMs);
        const minsWorked = Math.max(0, Math.round((effectiveOutMs - inMs) / 60000));
        const updatedStatus = String(log.status || '').includes('Auto-Out')
          ? log.status
          : `${log.status} (Auto-Out)`;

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

// === AUTHENTICATION & PIN MANAGEMENT ===
function togglePinVisibility() {
  const pinInput = document.getElementById('loginPin');
  const toggleBtn = document.getElementById('togglePinBtn');
  if (!pinInput || !toggleBtn) return;

  const isHidden = pinInput.type === 'password';
  pinInput.type = isHidden ? 'text' : 'password';
  toggleBtn.innerText = isHidden ? 'Hide' : 'Show';
}

async function login() {
  const code = document.getElementById('loginCode').value.trim().toUpperCase();
  const pin = document.getElementById('loginPin').value.trim();
  const errEl = document.getElementById('loginError');
  errEl.innerText = '';

  const { data, error } = await db
    .from('employees')
    .select('*, locations(*)')
    .eq('emp_code', code)
    .eq('pin_code', pin)
    .eq('is_active', true)
    .single();

  if (error || !data) {
    errEl.innerText = 'Invalid Employee ID or PIN.';
    return;
  }

  currentUser = data;
  currentLocation = data.locations || null;
  localStorage.setItem('ks_user', JSON.stringify(data));
  initApp();
}

function logout() {
  localStorage.removeItem('ks_user');
  if (mediaStream) mediaStream.getTracks().forEach(t => t.stop());
  location.reload();
}

async function changeOwnPin() {
  const msgEl = document.getElementById('pinUpdateMsg');
  const currentPinEl = document.getElementById('currentPinInput');
  const newPinEl = document.getElementById('newPinInput');

  const currPin = currentPinEl.value.trim();
  const nextPin = newPinEl.value.trim();

  msgEl.className = 'text-xs mt-2 text-slate-400';
  msgEl.innerText = '';

  if (!currentUser) {
    msgEl.className = 'text-xs mt-2 text-red-400';
    msgEl.innerText = 'Session expired. Please sign in again.';
    return;
  }

  if (currPin !== String(currentUser.pin_code)) {
    msgEl.className = 'text-xs mt-2 text-red-400';
    msgEl.innerText = '❌ Current PIN is incorrect.';
    return;
  }

  if (!/^\d{4,6}$/.test(nextPin)) {
    msgEl.className = 'text-xs mt-2 text-red-400';
    msgEl.innerText = '❌ New PIN must be 4 to 6 digits.';
    return;
  }

  if (nextPin === currPin) {
    msgEl.className = 'text-xs mt-2 text-amber-400';
    msgEl.innerText = '⚠️ New PIN must be different from current PIN.';
    return;
  }

  msgEl.innerText = 'Updating PIN...';
  const { error } = await db
    .from('employees')
    .update({ pin_code: nextPin })
    .eq('id', currentUser.id);

  if (error) {
    msgEl.className = 'text-xs mt-2 text-red-400';
    msgEl.innerText = '❌ Update failed: ' + error.message;
    return;
  }

  currentUser.pin_code = nextPin;
  localStorage.setItem('ks_user', JSON.stringify(currentUser));
  currentPinEl.value = '';
  newPinEl.value = '';

  msgEl.className = 'text-xs mt-2 text-emerald-400 font-medium';
  msgEl.innerText = '✅ PIN updated! Use your new PIN next time you sign in.';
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
  document.getElementById('loginView').classList.add('hidden');
  document.getElementById('logoutBtn').classList.remove('hidden');
  updateOfflineQueueBadge();

  if (navigator.onLine) {
    await runAutoClockOutCheck();
    await syncOfflineQueue();
  }

  if (isAdminRole(currentUser.role)) {
    document.getElementById('adminView').classList.remove('hidden');
    loadAdminDashboard();
  } else if (isSupervisorRole(currentUser.role)) {
    document.getElementById('supView').classList.remove('hidden');
    loadSupervisorDashboard();
  } else {
    document.getElementById('empView').classList.remove('hidden');
    loadEmployeeDashboard();
  }
}

// === ANTI-MOCK GPS, STRICT GEOFENCE & MAPS (EMPLOYEE & SUPERVISOR) ===
function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = deg => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function validatePunchGeofence(punchType = 'IN') {
  if (!liveCoords) {
    return {
      ok: false,
      message: `❌ Valid live GPS lock required before clocking ${punchType === 'IN' ? 'in.' : 'out.'}`
    };
  }

  if (!currentLocation || currentLocation.latitude == null || currentLocation.longitude == null) {
    return {
      ok: false,
      message: '❌ No work site assigned to your profile. Contact admin before punching.'
    };
  }

  const allowedRadius = Number(currentLocation.radius_meters || 150);
  const distanceMeters = haversineMeters(
    liveCoords.latitude,
    liveCoords.longitude,
    currentLocation.latitude,
    currentLocation.longitude
  );

  if (distanceMeters > allowedRadius) {
    return {
      ok: false,
      message: `❌ Outside ${currentLocation.name} (${Math.round(distanceMeters)}m away; must be within ${allowedRadius}m). Move inside the site zone to clock ${punchType === 'IN' ? 'in.' : 'out.'}`
    };
  }

  return { ok: true, distanceMeters: Math.round(distanceMeters), allowedRadius };
}

function initEmployeeMap() {
  const mapEl = document.getElementById('empMapCanvas');
  if (!mapEl || typeof L === 'undefined') return;

  const defaultLat = currentLocation?.latitude || 26.48;
  const defaultLng = currentLocation?.longitude || 90.56;

  if (!empMap) {
    empMap = L.map('empMapCanvas', { zoomControl: false }).setView([defaultLat, defaultLng], 16);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap'
    }).addTo(empMap);
  } else {
    empMap.setView([defaultLat, defaultLng], 16);
  }

  if (empSiteCircle) empMap.removeLayer(empSiteCircle);
  if (currentLocation?.latitude && currentLocation?.longitude) {
    empSiteCircle = L.circle([currentLocation.latitude, currentLocation.longitude], {
      radius: currentLocation.radius_meters || 150,
      color: '#2563eb',
      fillColor: '#3b82f6',
      fillOpacity: 0.14
    }).addTo(empMap);
  }

  setTimeout(() => empMap?.invalidateSize(), 150);
}

function updateEmployeeGeofenceCard(latitude, longitude, accuracy) {
  const badgeEl = document.getElementById('geofenceBadgeText');
  const siteEl = document.getElementById('empMapSiteName');
  const distEl = document.getElementById('distanceStatus');
  const inBtn = document.getElementById('clockInBtn');
  const outBtn = document.getElementById('clockOutBtn');

  if (empMap && typeof L !== 'undefined') {
    if (!empUserMarker) {
      empUserMarker = L.circleMarker([latitude, longitude], {
        radius: 8,
        color: '#ffffff',
        weight: 2,
        fillColor: '#2563eb',
        fillOpacity: 1
      }).addTo(empMap);
    } else {
      empUserMarker.setLatLng([latitude, longitude]);
    }
    empMap.panTo([latitude, longitude]);
  }

  if (!currentLocation) {
    if (siteEl) siteEl.innerText = 'No Site Assigned';
    if (badgeEl) {
      badgeEl.className = 'text-[11px] font-extrabold tracking-wide uppercase text-amber-600';
      badgeEl.innerText = 'UNASSIGNED SITE';
    }
    if (distEl) distEl.innerText = `GPS accuracy: ±${Math.round(accuracy)}m`;
    if (inBtn) inBtn.disabled = true;
    if (outBtn && !outBtn.dataset.completedDay) outBtn.disabled = true;
    return;
  }

  if (siteEl) siteEl.innerText = currentLocation.name;
  const dist = Math.round(
    haversineMeters(latitude, longitude, currentLocation.latitude, currentLocation.longitude)
  );
  const allowed = Number(currentLocation.radius_meters || 150);
  const insideZone = dist <= allowed;

  if (inBtn) inBtn.disabled = !insideZone;
  if (outBtn && !outBtn.dataset.completedDay) outBtn.disabled = !insideZone;

  if (insideZone) {
    if (badgeEl) {
      badgeEl.className = 'text-[11px] font-extrabold tracking-wide uppercase text-emerald-600';
      badgeEl.innerText = 'AUTHORISED LOCATION';
    }
    if (distEl) {
      distEl.className = 'text-[11px] text-emerald-700 font-medium mt-0.5';
      distEl.innerText = `Inside zone: ${dist}m away (Max ${allowed}m)`;
    }
  } else {
    if (badgeEl) {
      badgeEl.className = 'text-[11px] font-extrabold tracking-wide uppercase text-rose-600';
      badgeEl.innerText = 'UNAUTHORISED LOCATION';
    }
    if (distEl) {
      distEl.className = 'text-[11px] text-rose-600 font-medium mt-0.5';
      distEl.innerText = `${dist}m away from ${currentLocation.name} (Must be within ${allowed}m)`;
    }
  }
}

function initSupervisorMap() {
  const mapEl = document.getElementById('supMapCanvas');
  if (!mapEl || typeof L === 'undefined') return;

  const defaultLat = currentLocation?.latitude || 26.48;
  const defaultLng = currentLocation?.longitude || 90.56;

  if (!supMap) {
    supMap = L.map('supMapCanvas', { zoomControl: false }).setView([defaultLat, defaultLng], 16);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap'
    }).addTo(supMap);
  } else {
    supMap.setView([defaultLat, defaultLng], 16);
  }

  if (supSiteCircle) supMap.removeLayer(supSiteCircle);
  if (currentLocation?.latitude && currentLocation?.longitude) {
    supSiteCircle = L.circle([currentLocation.latitude, currentLocation.longitude], {
      radius: currentLocation.radius_meters || 150,
      color: '#9333ea',
      fillColor: '#a855f7',
      fillOpacity: 0.16
    }).addTo(supMap);
  }

  setTimeout(() => supMap?.invalidateSize(), 150);
}

function updateSupervisorGeofenceCard(latitude, longitude, accuracy) {
  const badgeEl = document.getElementById('supGeofenceBadgeText');
  const statusEl = document.getElementById('supGeoStatus');

  if (supMap && typeof L !== 'undefined') {
    if (!supUserMarker) {
      supUserMarker = L.circleMarker([latitude, longitude], {
        radius: 8,
        color: '#ffffff',
        weight: 2,
        fillColor: '#9333ea',
        fillOpacity: 1
      }).addTo(supMap);
    } else {
      supUserMarker.setLatLng([latitude, longitude]);
    }
    supMap.panTo([latitude, longitude]);
  }

  if (!currentLocation || currentLocation.latitude == null || currentLocation.longitude == null) {
    if (badgeEl) {
      badgeEl.className = 'text-[10px] font-extrabold tracking-wide uppercase text-amber-400';
      badgeEl.innerText = 'UNASSIGNED SITE';
    }
    if (statusEl) {
      statusEl.className = 'text-[11px] text-amber-300 mt-0.5';
      statusEl.innerText = `No site assigned • GPS ±${Math.round(accuracy)}m`;
    }
    return;
  }

  const dist = Math.round(
    haversineMeters(latitude, longitude, currentLocation.latitude, currentLocation.longitude)
  );
  const allowed = Number(currentLocation.radius_meters || 150);
  const insideZone = dist <= allowed;

  if (insideZone) {
    if (badgeEl) {
      badgeEl.className = 'text-[10px] font-extrabold tracking-wide uppercase text-emerald-400';
      badgeEl.innerText = 'AUTHORISED LOCATION';
    }
    if (statusEl) {
      statusEl.className = 'text-[11px] text-emerald-400 mt-0.5';
      statusEl.innerText = `✓ Inside ${currentLocation.name}: ${dist}m away (Max ${allowed}m)`;
    }
  } else {
    if (badgeEl) {
      badgeEl.className = 'text-[10px] font-extrabold tracking-wide uppercase text-rose-400';
      badgeEl.innerText = 'UNAUTHORISED LOCATION';
    }
    if (statusEl) {
      statusEl.className = 'text-[11px] text-rose-400 mt-0.5';
      statusEl.innerText = `${dist}m away from ${currentLocation.name} (Must be within ${allowed}m)`;
    }
  }
}

function refreshGPS() {
  const statusEl = document.getElementById('gpsStatus');
  const inBtn = document.getElementById('clockInBtn');
  const outBtn = document.getElementById('clockOutBtn');
  const supInBtn = document.getElementById('supClockInBtn');
  const supOutBtn = document.getElementById('supClockOutBtn');

  if (statusEl) statusEl.innerText = 'Verifying live GPS...';

  if (!navigator.geolocation) {
    if (statusEl) statusEl.innerText = 'GPS not supported.';
    if (inBtn) inBtn.disabled = true;
    if (outBtn && !outBtn.dataset.completedDay) outBtn.disabled = true;
    if (supInBtn) supInBtn.disabled = true;
    if (supOutBtn) supOutBtn.disabled = true;
    return;
  }

  navigator.geolocation.getCurrentPosition(
    pos => {
      const { latitude, longitude, accuracy } = pos.coords;
      const ageMs = Date.now() - pos.timestamp;

      if (ageMs > 15000 || accuracy > 120 || accuracy === 0) {
        if (statusEl) {
          statusEl.className = 'text-[10px] text-red-400 font-semibold truncate';
          statusEl.innerText = `Weak/Mock GPS (±${Math.round(accuracy)}m)`;
        }
        liveCoords = null;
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
          if (statusEl) {
            statusEl.className = 'text-[10px] text-red-400 font-semibold truncate';
            statusEl.innerText = 'Mock GPS jump blocked';
          }
          liveCoords = null;
          if (inBtn) inBtn.disabled = true;
          if (outBtn && !outBtn.dataset.completedDay) outBtn.disabled = true;
          if (supInBtn) supInBtn.disabled = true;
          if (supOutBtn) supOutBtn.disabled = true;
          return;
        }
      }

      gpsReadings.push({ lat: latitude, lng: longitude, time: Date.now() });
      liveCoords = { latitude, longitude, accuracy };

      const insideSite =
        currentLocation && currentLocation.latitude != null && currentLocation.longitude != null
          ? haversineMeters(
              latitude,
              longitude,
              currentLocation.latitude,
              currentLocation.longitude
            ) <= Number(currentLocation.radius_meters || 150)
          : false;

      if (supInBtn) supInBtn.disabled = !insideSite;
      if (supOutBtn) supOutBtn.disabled = !insideSite;

      if (statusEl) {
        statusEl.className = 'text-[10px] text-emerald-400 truncate';
        statusEl.innerText = `✓ Live GPS (±${Math.round(accuracy)}m)`;
      }
      updateEmployeeGeofenceCard(latitude, longitude, accuracy);
      updateSupervisorGeofenceCard(latitude, longitude, accuracy);
    },
    () => {
      if (statusEl) {
        statusEl.className = 'text-[10px] text-red-400 truncate';
        statusEl.innerText = 'Enable High Accuracy GPS';
      }
      liveCoords = null;
      if (inBtn) inBtn.disabled = true;
      if (outBtn && !outBtn.dataset.completedDay) outBtn.disabled = true;
      if (supInBtn) supInBtn.disabled = true;
      if (supOutBtn) supOutBtn.disabled = true;
    },
    { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 }
  );
}

function refreshSupervisorGPS() {
  refreshGPS();
  setTimeout(() => {
    if (!liveCoords) {
      const statusEl = document.getElementById('supGeoStatus');
      if (statusEl) {
        statusEl.className = 'text-[11px] text-amber-400 mt-0.5';
        statusEl.innerText = 'Waiting for live GPS lock...';
      }
    }
  }, 600);
}

// === EMPLOYEE DRAWERS, CUSTOM DATE HISTORY, STYLED PDF & XLSX EXPORT & LIVE SELFIE ===
function toggleEmpDrawer(id) {
  const target = document.getElementById(id);
  const willOpen = target?.classList.contains('hidden');
  closeEmpDrawers();
  if (willOpen && target) target.classList.remove('hidden');
}

function closeEmpDrawers() {
  ['drawerSelfie', 'drawerDetails', 'drawerHistory'].forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    el.classList.add('hidden');
    if (id === 'drawerSelfie') {
      el.classList.remove('fixed', 'inset-0', 'z-50', 'bg-black/80', 'flex', 'flex-col', 'justify-end');
    }
  });
}

function cancelSelfieDrawer() {
  if (mediaStream) {
    mediaStream.getTracks().forEach(t => t.stop());
    mediaStream = null;
  }
  capturedBlob = null;
  pendingPunchType = null;
  closeEmpDrawers();
}

async function openHistoryDrawer(initDates = true) {
  if (initDates) toggleEmpDrawer('drawerHistory');
  const listEl = document.getElementById('empHistoryList');
  const labelEl = document.getElementById('historyMonthLabel');
  const startEl = document.getElementById('empExportStart');
  const endEl = document.getElementById('empExportEnd');
  if (!listEl || !currentUser) return;

  const today = getISTDateString();
  const monthStart = today.slice(0, 7) + '-01';

  if (initDates) {
    if (startEl && !startEl.value) startEl.value = monthStart;
    if (endEl && !endEl.value) endEl.value = today;
  }

  const rangeStart = startEl?.value || monthStart;
  const rangeEnd = endEl?.value || today;

  if (rangeStart > rangeEnd) {
    listEl.innerHTML = '<p class="text-red-400">From Date cannot be after To Date.</p>';
    return;
  }

  labelEl.innerText = `Range: ${formatDisplayDateDDMMYYYY(rangeStart)} – ${formatDisplayDateDDMMYYYY(rangeEnd)}`;
  listEl.innerHTML = '<p class="text-slate-400">Loading attendance...</p>';

  const siteId = currentUser.assigned_location_id || null;
  const [{ data: logs }, { data: holidays }] = await Promise.all([
    db
      .from('attendance_logs')
      .select('*, locations(shift_end, ot_grace_minutes, half_day_minutes)')
      .eq('employee_id', currentUser.id)
      .gte('work_date', rangeStart)
      .lte('work_date', rangeEnd)
      .order('work_date', { ascending: false }),
    db.from('holidays').select('*').gte('holiday_date', rangeStart).lte('holiday_date', rangeEnd)
  ]);

  const holMap = buildHolidayMapForSite(holidays || [], siteId);
  const logMap = new Map((logs || []).map(l => [l.work_date, l]));

  const allDates = enumerateDateRange(rangeStart, rangeEnd).reverse();
  listEl.innerHTML = allDates
    .map(d => {
      const isSun = isSundayDateStr(d);
      const holTitle = holMap.get(d);
      const log = logMap.get(d);

      if (log) {
        const otMins = computeDayOvertimeMinutes(log, isSun || Boolean(holTitle));
        return `
        <div class="bg-slate-800/90 border border-slate-700 rounded-xl px-3 py-2 flex justify-between items-center">
          <div>
            <p class="font-bold text-white">${formatDisplayDateDDMMYYYY(d)} • <span class="text-slate-300 font-normal">${holTitle ? `Holiday (${holTitle})` : isSun ? 'Sunday' : getWeekdayName(d)}</span></p>
            <p class="text-[11px] text-slate-400">In: ${formatTime12Lower(log.clock_in)} • Out: ${log.clock_out ? formatTime12Lower(log.clock_out) : 'Active'}</p>
          </div>
          <span class="px-2 py-0.5 rounded bg-blue-500/20 text-blue-300 font-bold text-[11px]">OT: ${formatDurationHHMM(otMins)}</span>
        </div>
      `;
      }

      if (holTitle) {
        return `<div class="bg-amber-500/10 border border-amber-500/30 rounded-xl px-3 py-2 flex justify-between items-center text-amber-300"><span>${formatDisplayDateDDMMYYYY(d)}</span><span class="font-semibold">Holiday (${holTitle})</span></div>`;
      }
      if (isSun) {
        return `<div class="bg-slate-800/60 border border-slate-700/70 rounded-xl px-3 py-2 flex justify-between items-center text-slate-300"><span>${formatDisplayDateDDMMYYYY(d)}</span><span class="font-semibold">Sunday</span></div>`;
      }
      if (d > today) {
        return '';
      }
      return `<div class="bg-red-500/10 border border-red-500/30 rounded-xl px-3 py-2 flex justify-between items-center text-red-300"><span>${formatDisplayDateDDMMYYYY(d)} (${getWeekdayName(d)})</span><span class="font-semibold">Leave</span></div>`;
    })
    .filter(Boolean)
    .join('');
}

async function buildEmployeeRangeRows(startDate, endDate) {
  const today = getISTDateString();
  const siteId = currentUser.assigned_location_id || null;

  const [{ data: logs }, { data: holidays }] = await Promise.all([
    db
      .from('attendance_logs')
      .select('*, locations(name, shift_end, ot_grace_minutes, half_day_minutes)')
      .eq('employee_id', currentUser.id)
      .gte('work_date', startDate)
      .lte('work_date', endDate)
      .order('work_date', { ascending: true }),
    db.from('holidays').select('*').gte('holiday_date', startDate).lte('holiday_date', endDate)
  ]);

  const dates = enumerateDateRange(startDate, endDate);
  const holMap = buildHolidayMapForSite(holidays || [], siteId);
  const logMap = new Map((logs || []).map(l => [l.work_date, l]));

  let fullDays = 0;
  let halfDays = 0;
  let leaveDays = 0;
  let sundayCount = 0;
  let holidayCount = 0;
  let totalOtMins = 0;
  let totalWorkedMins = 0;

  const entries = [];

  dates.forEach(d => {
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
          dayStatus = 'Present';
        }
      } else {
        dayStatus = log.status || 'Overtime';
      }

      entries.push({
        dateStr: formatDisplayDateDDMMYYYY(d),
        dayLabel,
        status: dayStatus,
        kind: dayStatus === 'Half Day' ? 'half' : 'present',
        firstIn: formatTime12Lower(log.clock_in),
        lastOut: log.clock_out ? formatTime12Lower(log.clock_out) : 'Active',
        workedStr: formatDurationHHMM(worked),
        otStr: formatDurationHHMM(ot)
      });
    } else if (isHol) {
      entries.push({
        dateStr: formatDisplayDateDDMMYYYY(d),
        dayLabel,
        status: 'Holiday',
        kind: 'holiday',
        firstIn: '-',
        lastOut: '-',
        workedStr: '00h:00m',
        otStr: '00h:00m'
      });
    } else if (isSun) {
      entries.push({
        dateStr: formatDisplayDateDDMMYYYY(d),
        dayLabel,
        status: 'Sunday',
        kind: 'sunday',
        firstIn: '-',
        lastOut: '-',
        workedStr: '00h:00m',
        otStr: '00h:00m'
      });
    } else if (!isFuture) {
      leaveDays += 1;
      entries.push({
        dateStr: formatDisplayDateDDMMYYYY(d),
        dayLabel,
        status: 'Leave',
        kind: 'leave',
        firstIn: '-',
        lastOut: '-',
        workedStr: '00h:00m',
        otStr: '00h:00m'
      });
    }
  });

  return {
    entries,
    fullDays,
    halfDays,
    presentScore: fullDays + halfDays * 0.5,
    leaveDays,
    sundayCount,
    holidayCount,
    totalOtStr: formatDurationHHMM(totalOtMins),
    totalWorkedStr: formatDurationHHMM(totalWorkedMins)
  };
}

async function exportMyAttendancePDF() {
  if (!currentUser) return;

  const today = getISTDateString();
  const startDate = document.getElementById('empExportStart')?.value || `${today.slice(0, 7)}-01`;
  const endDate = document.getElementById('empExportEnd')?.value || today;

  if (startDate > endDate) {
    showPunchToast('❌ From Date cannot be after To Date.');
    return;
  }

  const report = await buildEmployeeRangeRows(startDate, endDate);
  const siteName = currentLocation?.name || 'Unassigned';
  const roleName = getRoleLabel(currentUser.role);

  const statusBadgeStyle = kind => {
    if (kind === 'present') return 'background:#dcfce7;color:#166534;border:1px solid #86efac;';
    if (kind === 'half') return 'background:#fef9c3;color:#854d0e;border:1px solid #fde047;';
    if (kind === 'leave') return 'background:#fee2e2;color:#991b1b;border:1px solid #fca5a5;';
    if (kind === 'holiday') return 'background:#ffedd5;color:#9a3412;border:1px solid #fdba74;';
    return 'background:#e0e7ff;color:#3730a3;border:1px solid #a5b4fc;';
  };

  const rowBgStyle = (kind, idx) => {
    if (kind === 'leave') return 'background:#fff5f5;';
    if (kind === 'holiday') return 'background:#fffaf0;';
    if (kind === 'sunday') return 'background:#f5f7ff;';
    return idx % 2 === 1 ? 'background:#f8fafc;' : 'background:#ffffff;';
  };

  const tableRowsHtml = report.entries
    .map(
      (r, i) => `
      <tr style="${rowBgStyle(r.kind, i)}">
        <td class="col-date">${r.dateStr}</td>
        <td class="col-day">${r.dayLabel}</td>
        <td class="col-status"><span class="badge" style="${statusBadgeStyle(r.kind)}">${r.status}</span></td>
        <td class="col-time">${r.firstIn}</td>
        <td class="col-time">${r.lastOut}</td>
        <td class="col-dur">${r.workedStr}</td>
        <td class="col-ot">${r.otStr}</td>
      </tr>
    `
    )
    .join('');

  const htmlDoc = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<title>Attendance Sheet - ${currentUser.full_name} (${currentUser.emp_code})</title>
<style>
  @page { size: A4 landscape; margin: 12mm; }
  * { box-sizing: border-box; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    margin: 0;
    padding: 16px;
    color: #0f172a;
    background: #ffffff;
    font-size: 11px;
  }
  .banner {
    display: flex;
    justify-content: space-between;
    align-items: center;
    background: linear-gradient(135deg, #0f172a 0%, #1e3a8a 100%);
    color: #ffffff;
    padding: 14px 18px;
    border-radius: 10px;
    border: 1px solid #1e3a8a;
    margin-bottom: 12px;
  }
  .banner h1 { margin: 0; font-size: 17px; letter-spacing: 0.4px; }
  .banner p { margin: 3px 0 0; font-size: 11px; color: #cbd5e1; }
  .meta-box {
    text-align: right;
    background: rgba(255,255,255,0.12);
    padding: 8px 12px;
    border-radius: 8px;
    border: 1px solid rgba(255,255,255,0.2);
    font-size: 11px;
  }
  .kpi-grid {
    display: grid;
    grid-template-columns: repeat(5, 1fr);
    gap: 8px;
    margin-bottom: 12px;
  }
  .kpi {
    border: 1px solid #cbd5e1;
    border-radius: 8px;
    padding: 8px 10px;
    background: #f8fafc;
  }
  .kpi .lbl { font-size: 10px; text-transform: uppercase; color: #475569; font-weight: 700; }
  .kpi .val { font-size: 14px; font-weight: 800; margin-top: 2px; color: #0f172a; }
  .kpi.green .val { color: #15803d; }
  .kpi.red .val { color: #b91c1c; }
  .kpi.amber .val { color: #b45309; }
  .kpi.blue .val { color: #1d4ed8; }
  table {
    width: 100%;
    border-collapse: collapse;
    border: 1.5px solid #334155;
  }
  th {
    background: #1e293b;
    color: #ffffff;
    font-weight: 700;
    font-size: 10.5px;
    text-transform: uppercase;
    letter-spacing: 0.3px;
    padding: 8px 8px;
    border: 1px solid #475569;
  }
  td {
    padding: 6.5px 8px;
    border: 1px solid #cbd5e1;
    font-size: 10.5px;
    vertical-align: middle;
  }
  .col-date { width: 12%; text-align: center; font-weight: 700; }
  .col-day { width: 22%; text-align: left; font-weight: 600; }
  .col-status { width: 15%; text-align: center; }
  .col-time { width: 12.5%; text-align: center; }
  .col-dur { width: 13%; text-align: center; font-weight: 600; }
  .col-ot { width: 13%; text-align: center; font-weight: 700; color: #1d4ed8; background: #eff6ff; }
  .badge {
    display: inline-block;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 9.5px;
    font-weight: 700;
  }
  .total-row td {
    background: #e2e8f0 !important;
    font-weight: 800;
    border-top: 2px solid #0f172a;
    border-bottom: 2px solid #0f172a;
    color: #0f172a;
  }
  .footer-note {
    margin-top: 8px;
    font-size: 10px;
    color: #64748b;
    display: flex;
    justify-content: space-between;
  }
  @media print {
    body { padding: 0; }
  }
</style>
</head>
<body>
  <div class="banner">
    <div>
      <h1>EMPLOYEE ATTENDANCE SHEET</h1>
      <p>KS Electro Solutions • Role: <b>${roleName}</b> • Site: <b>${siteName}</b></p>
    </div>
    <div class="meta-box">
      <div><b>${currentUser.full_name}</b> (${currentUser.emp_code})</div>
      <div>Period: ${formatDisplayDateDDMMYYYY(startDate)} – ${formatDisplayDateDDMMYYYY(endDate)}</div>
    </div>
  </div>

  <div class="kpi-grid">
    <div class="kpi green"><div class="lbl">Present Days</div><div class="val">${report.presentScore} <span style="font-size:10px;font-weight:600;color:#475569;">(${report.fullDays}F / ${report.halfDays}H)</span></div></div>
    <div class="kpi red"><div class="lbl">Leave Days</div><div class="val">${report.leaveDays}</div></div>
    <div class="kpi amber"><div class="lbl">Sundays / Holidays</div><div class="val">${report.sundayCount} Sun / ${report.holidayCount} Hol</div></div>
    <div class="kpi"><div class="lbl">Total Worked</div><div class="val">${report.totalWorkedStr}</div></div>
    <div class="kpi blue"><div class="lbl">Total Overtime</div><div class="val">${report.totalOtStr}</div></div>
  </div>

  <table>
    <thead>
      <tr>
        <th class="col-date">Date</th>
        <th class="col-day">Day / Holiday</th>
        <th class="col-status">Status</th>
        <th class="col-time">First In</th>
        <th class="col-time">Last Out</th>
        <th class="col-dur">Worked</th>
        <th class="col-ot">OT</th>
      </tr>
    </thead>
    <tbody>
      ${tableRowsHtml}
      <tr class="total-row">
        <td colspan="3" style="text-align:left;">TOTAL SUMMARY (${report.presentScore} Present • ${report.leaveDays} Leave)</td>
        <td style="text-align:center;">—</td>
        <td style="text-align:center;">—</td>
        <td style="text-align:center;">${report.totalWorkedStr}</td>
        <td style="text-align:center;color:#1d4ed8;">${report.totalOtStr}</td>
      </tr>
    </tbody>
  </table>

  <div class="footer-note">
    <span>Generated on ${formatDisplayDateDDMMYYYY(today)} • IST</span>
    <span>Use "Save as PDF" in the print dialog to download your PDF</span>
  </div>

  <script>
    window.onload = function() {
      setTimeout(function() { window.print(); }, 200);
    };
  <\/script>
</body>
</html>`;

  const printWin = window.open('', '_blank');
  if (!printWin) {
    showPunchToast('❌ Pop-up blocked. Allow pop-ups to download/save your PDF sheet.');
    return;
  }
  printWin.document.open();
  printWin.document.write(htmlDoc);
  printWin.document.close();
}

async function exportMyAttendanceReport() {
  if (!currentUser) return;

  const today = getISTDateString();
  const startDate = document.getElementById('empExportStart')?.value || `${today.slice(0, 7)}-01`;
  const endDate = document.getElementById('empExportEnd')?.value || today;

  if (startDate > endDate) {
    showPunchToast('❌ From Date cannot be after To Date.');
    return;
  }

  const report = await buildEmployeeRangeRows(startDate, endDate);

  const rows = [
    [`MY ATTENDANCE SHEET — ${currentUser.full_name} (${currentUser.emp_code}) • ${getRoleLabel(currentUser.role)}`],
    [`Site: ${currentLocation?.name || 'Unassigned'}  |  Period: ${startDate} to ${endDate}`],
    ['Date', 'Day / Type', 'Status', 'First In', 'Last Out', 'Worked', 'OT']
  ];

  report.entries.forEach(r => {
    rows.push([r.dateStr, r.dayLabel, r.status, r.firstIn, r.lastOut, r.workedStr, r.otStr]);
  });

  rows.push([]);
  rows.push(['SUMMARY']);
  rows.push(['Total Present Days', report.presentScore]);
  rows.push(['Full Days / Half Days', `${report.fullDays} Full / ${report.halfDays} Half`]);
  rows.push(['Leave Days', report.leaveDays]);
  rows.push(['Sundays / Holidays', `${report.sundayCount} Sun / ${report.holidayCount} Hol`]);
  rows.push(['Total Worked Hours', report.totalWorkedStr]);
  rows.push(['Total OT', report.totalOtStr]);

  if (typeof XLSX === 'undefined') {
    const csv = '\uFEFF' + rows.map(r => r.map(csvCell).join(',')).join('\r\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `My_Attendance_${currentUser.emp_code}_${startDate}_to_${endDate}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    return;
  }

  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(rows);
  ws['!merges'] = [
    { s: { r: 0, c: 0 }, e: { r: 0, c: 6 } },
    { s: { r: 1, c: 0 }, e: { r: 1, c: 6 } }
  ];
  ws['!cols'] = [
    { wch: 14 },
    { wch: 22 },
    { wch: 16 },
    { wch: 13 },
    { wch: 13 },
    { wch: 13 },
    { wch: 13 }
  ];
  XLSX.utils.book_append_sheet(wb, ws, 'My Attendance');
  XLSX.writeFile(wb, `My_Attendance_${currentUser.emp_code}_${startDate}_to_${endDate}.xlsx`);
  showPunchToast(`✅ Downloaded Excel attendance sheet (${startDate} to ${endDate}).`);
}

function applySelfieDrawerLayout() {
  const drawer = document.getElementById('drawerSelfie');
  if (!drawer) return;

  const isSup = isSupervisorRole(currentUser?.role);
  if (isSup) {
    drawer.className = 'fixed inset-0 z-50 bg-black/80 flex flex-col justify-end';
    drawer.onclick = e => {
      if (e.target === drawer) cancelSelfieDrawer();
    };
  } else {
    drawer.className =
      'hidden absolute inset-x-0 bottom-14 z-20 bg-slate-900 border-t border-slate-700 rounded-t-3xl p-4 shadow-2xl';
    drawer.onclick = null;
  }
}

function openSelfieDrawer(punchType) {
  pendingPunchType = punchType;
  const titleEl = document.getElementById('selfieDrawerTitle');
  const confirmBtn = document.getElementById('confirmSelfiePunchBtn');
  const drawer = document.getElementById('drawerSelfie');

  if (punchType === 'IN') {
    titleEl.innerText = 'Clock In — Live Selfie Required';
    confirmBtn.innerText = 'Confirm & Clock In';
    confirmBtn.className = 'w-full bg-emerald-600 hover:bg-emerald-500 text-white font-bold py-2.5 rounded-xl text-xs';
  } else if (punchType === 'OUT') {
    titleEl.innerText = 'Clock Out — Live Selfie Required';
    confirmBtn.innerText = 'Confirm & Clock Out';
    confirmBtn.className = 'w-full bg-amber-600 hover:bg-amber-500 text-white font-bold py-2.5 rounded-xl text-xs';
  } else {
    titleEl.innerText = 'Live Selfie Verification';
    confirmBtn.classList.add('hidden');
  }

  if (punchType && capturedBlob) {
    confirmBtn.classList.remove('hidden');
  } else {
    confirmBtn.classList.add('hidden');
  }

  closeEmpDrawers();
  applySelfieDrawerLayout();

  if (isSupervisorRole(currentUser?.role) && drawer) {
    const existingInner = drawer.querySelector('[data-sup-sheet="true"]');
    if (!existingInner) {
      const sheet = document.createElement('div');
      sheet.setAttribute('data-sup-sheet', 'true');
      sheet.className =
        'w-full max-w-md mx-auto bg-slate-900 border-t border-slate-700 rounded-t-3xl p-4 shadow-2xl';
      while (drawer.firstChild) {
        sheet.appendChild(drawer.firstChild);
      }
      drawer.appendChild(sheet);
    }
    drawer.classList.remove('hidden');
  } else if (drawer) {
    const existingInner = drawer.querySelector('[data-sup-sheet="true"]');
    if (existingInner) {
      while (existingInner.firstChild) {
        drawer.appendChild(existingInner.firstChild);
      }
      existingInner.remove();
    }
    drawer.classList.remove('hidden');
  }
}

function showPunchToast(text) {
  if (isSupervisorRole(currentUser?.role)) {
    const supMsgEl = document.getElementById('supSelfMsg');
    if (supMsgEl) {
      const isErr = text.startsWith('❌') || text.startsWith('⚠️');
      supMsgEl.className = `text-xs min-h-[1rem] font-medium ${
        isErr ? 'text-amber-300' : 'text-emerald-400'
      }`;
      supMsgEl.innerText = text;
    }
    return;
  }

  const wrap = document.getElementById('punchToastWrap');
  const msg = document.getElementById('punchMsg');
  if (msg) msg.innerText = text;
  if (wrap) wrap.classList.remove('hidden');
}

async function startCamera() {
  try {
    mediaStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'user', width: { ideal: 480 }, height: { ideal: 480 } },
      audio: false
    });
    const video = document.getElementById('cameraPreview');
    video.srcObject = mediaStream;
    video.classList.remove('hidden');
    document.getElementById('cameraPlaceholder').classList.add('hidden');
    document.getElementById('selfiePreview').classList.add('hidden');
    document.getElementById('snapBtn').classList.remove('hidden');
  } catch (_) {
    alert('Camera access is required for live selfie attendance.');
  }
}

function captureSelfie() {
  const video = document.getElementById('cameraPreview');
  const canvas = document.getElementById('compressCanvas');
  canvas.width = 360;
  canvas.height = 360;
  const ctx = canvas.getContext('2d');

  ctx.translate(360, 0);
  ctx.scale(-1, 1);
  ctx.drawImage(video, 0, 0, 360, 360);
  ctx.setTransform(1, 0, 0, 1, 0, 0);

  const istNowStr = new Date()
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

  ctx.fillStyle = 'rgba(0,0,0,0.68)';
  ctx.fillRect(0, 310, 360, 50);
  ctx.fillStyle = '#ffffff';
  ctx.font = '11px sans-serif';
  ctx.fillText(`${currentUser.full_name} (${currentUser.emp_code}) • ${pendingPunchType || 'VERIFY'}`, 10, 328);
  ctx.fillText(
    `${istNowStr} IST | GPS: ${
      liveCoords ? liveCoords.latitude.toFixed(4) + ',' + liveCoords.longitude.toFixed(4) : 'Checking'
    }`,
    10,
    346
  );

  canvas.toBlob(
    blob => {
      capturedBlob = blob;
      const img = document.getElementById('selfiePreview');
      img.src = URL.createObjectURL(blob);
      img.classList.remove('hidden');
      video.classList.add('hidden');
      if (mediaStream) mediaStream.getTracks().forEach(t => t.stop());

      if (pendingPunchType) {
        document.getElementById('confirmSelfiePunchBtn').classList.remove('hidden');
      }
    },
    'image/jpeg',
    0.65
  );
}

// === EMPLOYEE DASHBOARD & GEOFENCE-LOCKED PUNCH ===
async function loadEmployeeDashboard() {
  const today = getISTDateString();
  const siteId = currentUser.assigned_location_id || null;
  document.getElementById('empName').innerText = `${currentUser.full_name} (${currentUser.emp_code})`;
  document.getElementById('empNameShort').innerText = `${currentUser.full_name} (${currentUser.emp_code})`;

  const roleEl = document.getElementById('empRoleInfo');
  if (roleEl) {
    roleEl.innerText = `Role: ${getRoleLabel(currentUser.role)}`;
  }

  if (currentLocation) {
    const autoOutStr = getAutoClockOutTime(currentLocation).slice(0, 5);
    const nextDayTag = currentLocation.auto_clock_out_next_day ? ' (+1d)' : '';
    document.getElementById('empSiteInfo').innerText =
      `Site: ${currentLocation.name} | Shift: ${formatShiftTime12(currentLocation.shift_start)}–${formatShiftTime12(currentLocation.shift_end)} | Auto-Out: ${formatShiftTime12(autoOutStr)}${nextDayTag}`;
  }

  initEmployeeMap();
  refreshGPS();

  const [{ data: holTodayRows }, { data: log }, { data: lastOutLog }] = await Promise.all([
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

  const holTodayTitle = buildHolidayMapForSite(holTodayRows || [], siteId).get(today) || null;
  const isRestDay = isSundayDateStr(today);
  const dayPill = document.getElementById('dayTypePill');
  if (holTodayTitle) {
    dayPill.innerText = `Holiday (${holTodayTitle})`;
    dayPill.classList.remove('hidden');
  } else if (isRestDay) {
    dayPill.innerText = 'Sunday';
    dayPill.classList.remove('hidden');
  } else {
    dayPill.classList.add('hidden');
  }

  if (lastOutLog?.clock_out) {
    document.getElementById('lastPunchText').innerText =
      `Last out: ${formatISTTime12(lastOutLog.clock_out)} (${lastOutLog.work_date})`;
  } else {
    document.getElementById('lastPunchText').innerText = 'Last out: No previous punch';
  }

  const inBtn = document.getElementById('clockInBtn');
  const outBtn = document.getElementById('clockOutBtn');
  delete outBtn.dataset.completedDay;

  const insideNow =
    liveCoords && currentLocation
      ? haversineMeters(
          liveCoords.latitude,
          liveCoords.longitude,
          currentLocation.latitude,
          currentLocation.longitude
        ) <= Number(currentLocation.radius_meters || 150)
      : false;

  if (log) {
    if (log.clock_out) {
      document.getElementById('todayStatusBadge').innerText =
        `Completed (${formatDurationHHMM(log.total_minutes)}) • ${log.status}`;
      inBtn.classList.add('hidden');
      outBtn.classList.remove('hidden');
      outBtn.dataset.completedDay = '1';
      outBtn.disabled = true;
    } else if (log.clock_in) {
      document.getElementById('todayStatusBadge').innerText =
        `In: ${formatISTTime12(log.clock_in)} (${log.status})`;
      inBtn.classList.add('hidden');
      outBtn.classList.remove('hidden');
      outBtn.disabled = !insideNow;
    }
  } else {
    document.getElementById('todayStatusBadge').innerText = 'Not Punched';
    inBtn.classList.remove('hidden');
    inBtn.disabled = !insideNow;
    outBtn.classList.add('hidden');
  }

  const monthStart = today.slice(0, 7) + '-01';
  const [{ data: monthLogs }, { data: monthHolidays }] = await Promise.all([
    db.from('attendance_logs').select('*').eq('employee_id', currentUser.id).gte('work_date', monthStart),
    db.from('holidays').select('*').gte('holiday_date', monthStart)
  ]);

  const holidayMap = buildHolidayMapForSite(monthHolidays || [], siteId);

  if (monthLogs) {
    let totalMins = 0;
    let totalOtMins = 0;
    let presentScore = 0;

    monthLogs.forEach(l => {
      totalMins += l.total_minutes || 0;
      const isSunOrHol = isSundayDateStr(l.work_date) || holidayMap.has(l.work_date);
      totalOtMins += computeDayOvertimeMinutes(l, isSunOrHol);
      if (!isSunOrHol && l.clock_out && isHalfDayWorked(l, false)) {
        presentScore += 0.5;
      } else {
        presentScore += 1;
      }
    });

    document.getElementById('myPresentCount').innerText = presentScore;
    document.getElementById('myOvertimeCount').innerText = formatDurationHHMM(totalOtMins);
    document.getElementById('myHoursCount').innerText = formatDurationHHMM(totalMins);
  }
}

function initiatePunch(type) {
  const geo = validatePunchGeofence(type);
  if (!geo.ok) {
    showPunchToast(geo.message);
    refreshGPS();
    return;
  }

  if (type === 'IN') {
    const today = getISTDateString();
    if (!isSundayDateStr(today)) {
      const check = validateEarlyLateClockIn(today, Date.now(), currentLocation);
      if (!check.ok) {
        showPunchToast(check.reason);
        return;
      }
    }
  }

  capturedBlob = null;
  document.getElementById('selfiePreview').classList.add('hidden');
  document.getElementById('cameraPlaceholder').classList.remove('hidden');
  openSelfieDrawer(type);
  startCamera();
}

async function confirmPendingPunch() {
  if (!pendingPunchType) return;
  const type = pendingPunchType;
  pendingPunchType = null;
  closeEmpDrawers();
  await handlePunch(type);
}

async function handlePunch(type) {
  const geo = validatePunchGeofence(type);
  if (!geo.ok) {
    showPunchToast(geo.message);
    refreshGPS();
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
    const offlineCanvas = document.getElementById('compressCanvas');
    const offlineBlob = offlineCanvas?.toDataURL
      ? dataUrlToBlob(offlineCanvas.toDataURL('image/jpeg', 0.52))
      : capturedBlob;
    const selfieDataUrl = await blobToDataUrl(offlineBlob);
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

    if (saved) {
      showPunchToast(`📦 Offline: ${type === 'IN' ? 'Clock In' : 'Clock Out'} queued to sync.`);
    }
    return;
  }

  if (type === 'IN') {
    const [{ data: holTodayRows }, { data: existing }] = await Promise.all([
      db.from('holidays').select('*').eq('holiday_date', today),
      db.from('attendance_logs').select('id').eq('employee_id', currentUser.id).eq('work_date', today).maybeSingle()
    ]);

    if (existing) {
      showPunchToast('⚠️ You have already clocked in today.');
      if (isSupervisorRole(currentUser?.role)) loadSupervisorDashboard();
      else loadEmployeeDashboard();
      return;
    }

    const holTodayTitle = buildHolidayMapForSite(holTodayRows || [], siteId).get(today) || null;
    let status = 'Present';
    if (holTodayTitle) {
      status = `Overtime (Holiday: ${holTodayTitle})`;
    } else if (isSundayDateStr(today)) {
      status = 'Overtime (Sunday)';
    } else {
      const check = validateEarlyLateClockIn(today, nowMs, currentLocation);
      if (!check.ok) {
        showPunchToast(check.reason);
        return;
      }
      status = check.label;
    }

    showPunchToast('Uploading Clock In selfie...');
    const fileName = `${today}_${currentUser.emp_code}_IN_${Date.now()}.jpg`;
    const { error: upErr } = await db.storage.from('selfies').upload(fileName, capturedBlob);
    if (upErr) {
      showPunchToast('❌ Selfie upload error: ' + upErr.message);
      return;
    }
    const { data: pubUrl } = db.storage.from('selfies').getPublicUrl(fileName);
    capturedBlob = null;

    const { error } = await db.from('attendance_logs').insert({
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

    if (error) {
      showPunchToast('❌ ' + error.message);
    } else {
      showPunchToast(`✅ Clocked In at ${formatISTTime12(nowIso)} (${status})`);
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
      showPunchToast('❌ You have not clocked in today.');
      return;
    }

    showPunchToast('Uploading Clock Out selfie...');
    const fileName = `${today}_${currentUser.emp_code}_OUT_${Date.now()}.jpg`;
    const { error: upErr } = await db.storage.from('selfies').upload(fileName, capturedBlob);
    if (upErr) {
      showPunchToast('❌ Selfie upload error: ' + upErr.message);
      return;
    }
    const { data: pubUrl } = db.storage.from('selfies').getPublicUrl(fileName);
    capturedBlob = null;

    const minsWorked = Math.max(0, Math.round((nowMs - new Date(existing.clock_in).getTime()) / 60000));
    let finalStatus = existing.status || 'Present';
    const isSunOrHol = isSundayDateStr(today) || String(finalStatus).startsWith('Overtime');
    const halfDayLimit = getHalfDayMinutes(currentLocation);

    if (!isSunOrHol && minsWorked > 0 && minsWorked < halfDayLimit) {
      if (!String(finalStatus).includes('Half Day')) {
        finalStatus = `${finalStatus} (Half Day under ${halfDayLimit}m)`;
      }
    } else if (currentLocation?.shift_end && !isSunOrHol) {
      const graceMs = getOtGraceMinutes(currentLocation) * 60000;
      const otStartMs = new Date(buildISTTimestamp(today, currentLocation.shift_end)).getTime() + graceMs;
      const shiftEndMs = new Date(buildISTTimestamp(today, currentLocation.shift_end)).getTime();
      if (nowMs > otStartMs && !finalStatus.includes('OT')) {
        finalStatus = `${finalStatus} + OT`;
      } else if (nowMs < shiftEndMs - 15 * 60000 && !finalStatus.includes('Early Out')) {
        finalStatus = `${finalStatus} (Early Out)`;
      }
    }

    const { error } = await db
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

    if (error) {
      showPunchToast('❌ ' + error.message);
    } else {
      showPunchToast(`✅ Clocked Out at ${formatISTTime12(nowIso)} • Worked ${formatDurationHHMM(minsWorked)}`);
      if (isSupervisorRole(currentUser?.role)) loadSupervisorDashboard();
      else loadEmployeeDashboard();
    }
  }
}

// === SUPERVISOR DASHBOARD, LIVE MAP, SELF-PUNCH, HISTORY, PIN & EXPORT ===
async function loadSupervisorDashboard() {
  const ownSiteId = currentUser.assigned_location_id || null;
  document.getElementById('supName').innerText = `${currentUser.full_name} (${currentUser.emp_code})`;
  document.getElementById('supSiteInfo').innerText =
    `Site: ${currentLocation?.name || (ownSiteId ? 'Assigned Site' : 'No Site Assigned')}`;

  initSupervisorMap();
  refreshSupervisorGPS();

  const empSelect = document.getElementById('supEmpSelect');
  const logsContainer = document.getElementById('supLogsList');
  const today = getISTDateString();

  if (!ownSiteId) {
    if (empSelect) {
      empSelect.innerHTML = '<option value="">No site assigned to supervisor</option>';
    }
    const { data: selfOnlyLog } = await db
      .from('attendance_logs')
      .select('*')
      .eq('employee_id', currentUser.id)
      .eq('work_date', today)
      .maybeSingle();

    if (logsContainer) {
      logsContainer.innerHTML = selfOnlyLog
        ? `
          <div class="bg-slate-800 p-3 rounded-xl border border-purple-500/50 text-xs flex justify-between items-center gap-2">
            <div>
              <p class="font-bold text-white">${currentUser.full_name} (${currentUser.emp_code}) <span class="ml-1 text-[10px] px-1.5 py-0.5 rounded bg-purple-500/25 text-purple-200">You</span></p>
              <p class="text-slate-400">In: ${formatISTTime12(selfOnlyLog.clock_in)} ${selfOnlyLog.clock_out ? `• Out: ${formatISTTime12(selfOnlyLog.clock_out)} (${formatDurationHHMM(selfOnlyLog.total_minutes)})` : ''}</p>
            </div>
            <span class="px-2 py-0.5 rounded bg-purple-500/20 text-purple-300 font-medium shrink-0">${selfOnlyLog.status}</span>
          </div>
        `
        : '<p class="text-xs text-amber-400">No site assigned to your profile. Contact admin to assign a site.</p>';
    }
    loadSupervisorSelfHistory(false);
    return;
  }

  const [{ data: allSiteStaff }, { data: logs }, { data: selfLog }] = await Promise.all([
    db
      .from('employees')
      .select('id, emp_code, full_name, role, assigned_location_id, locations(name)')
      .eq('is_active', true)
      .eq('assigned_location_id', ownSiteId),
    db
      .from('attendance_logs')
      .select('*, employees!inner(full_name, emp_code, assigned_location_id), locations(name)')
      .eq('work_date', today)
      .eq('location_id', ownSiteId),
    db
      .from('attendance_logs')
      .select('*')
      .eq('employee_id', currentUser.id)
      .eq('work_date', today)
      .maybeSingle()
  ]);

  const supInBtn = document.getElementById('supClockInBtn');
  const supOutBtn = document.getElementById('supClockOutBtn');
  const supBadge = document.getElementById('supSelfStatusBadge');

  if (supInBtn && supOutBtn && supBadge) {
    if (selfLog?.clock_out) {
      supBadge.innerText = `Done (${formatDurationHHMM(selfLog.total_minutes)}) • ${selfLog.status}`;
      supInBtn.classList.add('hidden');
      supOutBtn.classList.add('hidden');
    } else if (selfLog?.clock_in) {
      supBadge.innerText = `In: ${formatISTTime12(selfLog.clock_in)} (${selfLog.status})`;
      supInBtn.classList.add('hidden');
      supOutBtn.classList.remove('hidden');
    } else {
      supBadge.innerText = 'Not Punched Today';
      supInBtn.classList.remove('hidden');
      supOutBtn.classList.add('hidden');
    }
  }

  const staff = (allSiteStaff || []).filter(
    e => !isSupervisorRole(e.role) && !isAdminRole(e.role)
  );

  const ownSiteLogs = (logs || []).filter(
    l =>
      String(l.employee_id) === String(currentUser.id) ||
      (String(l.location_id) === String(ownSiteId) &&
        (!l.employees?.assigned_location_id ||
          String(l.employees.assigned_location_id) === String(ownSiteId)))
  );

  // Ensure supervisor's own punch is always shown even if location_id was null
  if (selfLog && !ownSiteLogs.some(l => String(l.id) === String(selfLog.id))) {
    ownSiteLogs.unshift({
      ...selfLog,
      employees: {
        full_name: currentUser.full_name,
        emp_code: currentUser.emp_code,
        assigned_location_id: ownSiteId
      }
    });
  }

  empSelect.innerHTML =
    staff
      .map(
        e =>
          `<option value="${e.id}" data-loc="${e.assigned_location_id}">${e.full_name} (${e.emp_code})</option>`
      )
      .join('') || '<option value="">No employees assigned to this site</option>';

  logsContainer.innerHTML =
    ownSiteLogs
      .map(l => {
        const isSelf = String(l.employee_id) === String(currentUser.id);
        return `
      <div class="bg-slate-800 p-3 rounded-xl border ${isSelf ? 'border-purple-500/50' : 'border-slate-700'} text-xs flex justify-between items-center gap-2">
        <div>
          <p class="font-bold text-white">
            ${l.employees?.full_name} (${l.employees?.emp_code})
            ${isSelf ? '<span class="ml-1 text-[10px] px-1.5 py-0.5 rounded bg-purple-500/25 text-purple-200">You</span>' : ''}
          </p>
          <p class="text-slate-400">
            In: ${formatISTTime12(l.clock_in)}
            ${l.clock_out ? ` • Out: ${formatISTTime12(l.clock_out)} (${formatDurationHHMM(l.total_minutes)})` : ''}
          </p>
        </div>
        <span class="px-2 py-0.5 rounded bg-purple-500/20 text-purple-300 font-medium shrink-0">${l.status}</span>
      </div>
    `;
      })
      .join('') || '<p class="text-xs text-slate-400">No punches recorded today for your site.</p>';

  loadSupervisorSelfHistory(false);
}

async function submitManualAttendance() {
  const msgEl = document.getElementById('supMsg');
  const empSelect = document.getElementById('supEmpSelect');
  const employeeId = empSelect.value;
  const selectedOpt = empSelect.options[empSelect.selectedIndex];
  const empLocId = selectedOpt?.dataset?.loc || currentLocation?.id || null;
  const punchType = document.getElementById('supPunchType').value;
  const manualStatus = document.getElementById('supStatusSelect').value;
  const remark = document.getElementById('supRemark').value.trim();

  if (!employeeId) {
    msgEl.className = 'text-xs mt-1 text-red-400';
    msgEl.innerText = '❌ Please select an employee.';
    return;
  }

  msgEl.className = 'text-xs mt-1 text-slate-400';
  msgEl.innerText = 'Saving manual attendance...';

  const today = getISTDateString();
  const nowIso = new Date().toISOString();
  const baseStatus = isSundayDateStr(today) && manualStatus === 'Present' ? 'Overtime (Sunday)' : manualStatus;
  const taggedStatus = `${baseStatus} (Manual by ${currentUser.emp_code}${remark ? ': ' + remark : ''})`;

  if (punchType === 'IN') {
    const { data: existing } = await db
      .from('attendance_logs')
      .select('id')
      .eq('employee_id', employeeId)
      .eq('work_date', today)
      .maybeSingle();

    if (existing) {
      msgEl.className = 'text-xs mt-1 text-amber-400';
      msgEl.innerText = '⚠️ Employee already has a Clock In record today.';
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
      in_accuracy: null,
      selfie_url: null
    });

    if (error) {
      msgEl.className = 'text-xs mt-1 text-red-400';
      msgEl.innerText = '❌ Error: ' + error.message;
      return;
    }

    document.getElementById('supRemark').value = '';
    msgEl.className = 'text-xs mt-1 text-emerald-400 font-medium';
    msgEl.innerText = `✅ Manual Clock In recorded at ${formatISTTime12(nowIso)}!`;
    loadSupervisorDashboard();
  } else {
    const { data: existing } = await db
      .from('attendance_logs')
      .select('*')
      .eq('employee_id', employeeId)
      .eq('work_date', today)
      .maybeSingle();

    if (!existing) {
      msgEl.className = 'text-xs mt-1 text-red-400';
      msgEl.innerText = '❌ No Clock In found for this employee today.';
      return;
    }

    const minsWorked = Math.max(0, Math.round((Date.now() - new Date(existing.clock_in).getTime()) / 60000));
    const { error } = await db
      .from('attendance_logs')
      .update({
        clock_out: nowIso,
        total_minutes: minsWorked
      })
      .eq('id', existing.id);

    if (error) {
      msgEl.className = 'text-xs mt-1 text-red-400';
      msgEl.innerText = '❌ Error: ' + error.message;
      return;
    }

    document.getElementById('supRemark').value = '';
    msgEl.className = 'text-xs mt-1 text-emerald-400 font-medium';
    msgEl.innerText = `✅ Manual Clock Out recorded (${formatDurationHHMM(minsWorked)})!`;
    loadSupervisorDashboard();
  }
}

async function loadSupervisorSelfHistory(resetDefaultDates = false) {
  const listEl = document.getElementById('supSelfHistoryList');
  const labelEl = document.getElementById('supHistoryRangeLabel');
  const startEl = document.getElementById('supHistStart');
  const endEl = document.getElementById('supHistEnd');
  if (!listEl || !currentUser) return;

  const today = getISTDateString();
  const monthStart = `${today.slice(0, 7)}-01`;

  if (resetDefaultDates || !startEl?.value) {
    if (startEl) startEl.value = monthStart;
  }
  if (resetDefaultDates || !endEl?.value) {
    if (endEl) endEl.value = today;
  }

  const rangeStart = startEl?.value || monthStart;
  const rangeEnd = endEl?.value || today;

  if (rangeStart > rangeEnd) {
    listEl.innerHTML = '<p class="text-red-400">From Date cannot be after To Date.</p>';
    return;
  }

  if (labelEl) {
    labelEl.innerText = `${formatDisplayDateDDMMYYYY(rangeStart)} – ${formatDisplayDateDDMMYYYY(rangeEnd)}`;
  }

  const siteId = currentUser.assigned_location_id || null;
  const [{ data: logs }, { data: holidays }] = await Promise.all([
    db
      .from('attendance_logs')
      .select('*, locations(shift_end, ot_grace_minutes, half_day_minutes)')
      .eq('employee_id', currentUser.id)
      .gte('work_date', rangeStart)
      .lte('work_date', rangeEnd)
      .order('work_date', { ascending: false }),
    db.from('holidays').select('*').gte('holiday_date', rangeStart).lte('holiday_date', rangeEnd)
  ]);

  const holMap = buildHolidayMapForSite(holidays || [], siteId);
  const logMap = new Map((logs || []).map(l => [l.work_date, l]));

  let fullDays = 0;
  let halfDays = 0;
  let totalWorkedMins = 0;
  let totalOtMins = 0;

  const allDates = enumerateDateRange(rangeStart, rangeEnd);
  allDates.forEach(d => {
    const log = logMap.get(d);
    if (!log) return;
    const isSunOrHol = isSundayDateStr(d) || holMap.has(d);
    const worked = log.clock_out ? Math.max(0, log.total_minutes || 0) : 0;
    const ot = log.clock_out ? computeDayOvertimeMinutes(log, isSunOrHol) : 0;
    totalWorkedMins += worked;
    totalOtMins += ot;

    if (!isSunOrHol) {
      if (log.clock_out && isHalfDayWorked(log, false)) halfDays += 1;
      else fullDays += 1;
    }
  });

  const presentScore = fullDays + halfDays * 0.5;
  const presentEl = document.getElementById('supSelfPresent');
  const workedEl = document.getElementById('supSelfWorked');
  const otEl = document.getElementById('supSelfOT');

  if (presentEl) presentEl.innerText = presentScore;
  if (workedEl) workedEl.innerText = formatDurationHHMM(totalWorkedMins);
  if (otEl) otEl.innerText = formatDurationHHMM(totalOtMins);

  const reversedDates = [...allDates].reverse();
  listEl.innerHTML =
    reversedDates
      .map(d => {
        const isSun = isSundayDateStr(d);
        const holTitle = holMap.get(d);
        const log = logMap.get(d);

        if (log) {
          const otMins = log.clock_out ? computeDayOvertimeMinutes(log, isSun || Boolean(holTitle)) : 0;
          return `
            <div class="bg-slate-800/90 border border-slate-700 rounded-xl px-3 py-2 flex justify-between items-center gap-2">
              <div>
                <p class="font-bold text-white">${formatDisplayDateDDMMYYYY(d)} • <span class="text-slate-300 font-normal">${holTitle ? `Holiday (${holTitle})` : isSun ? 'Sunday' : getWeekdayName(d)}</span></p>
                <p class="text-[11px] text-slate-400">In: ${formatTime12Lower(log.clock_in)} • Out: ${log.clock_out ? formatTime12Lower(log.clock_out) : 'Active'} • Worked: ${log.clock_out ? formatDurationHHMM(log.total_minutes) : 'In Progress'}</p>
              </div>
              <span class="px-2 py-0.5 rounded bg-amber-500/20 text-amber-300 font-bold text-[11px] shrink-0">OT: ${formatDurationHHMM(otMins)}</span>
            </div>
          `;
        }

        if (holTitle) {
          return `<div class="bg-amber-500/10 border border-amber-500/30 rounded-xl px-3 py-2 flex justify-between items-center text-amber-300"><span>${formatDisplayDateDDMMYYYY(d)}</span><span class="font-semibold">Holiday (${holTitle})</span></div>`;
        }
        if (isSun) {
          return `<div class="bg-slate-800/60 border border-slate-700/70 rounded-xl px-3 py-2 flex justify-between items-center text-slate-300"><span>${formatDisplayDateDDMMYYYY(d)}</span><span class="font-semibold">Sunday</span></div>`;
        }
        if (d > today) {
          return '';
        }
        return `<div class="bg-red-500/10 border border-red-500/30 rounded-xl px-3 py-2 flex justify-between items-center text-red-300"><span>${formatDisplayDateDDMMYYYY(d)} (${getWeekdayName(d)})</span><span class="font-semibold">Leave</span></div>`;
      })
      .filter(Boolean)
      .join('') || '<p class="text-slate-400">No attendance records in this date range.</p>';
}

async function changeSupervisorPin() {
  const msgEl = document.getElementById('supPinUpdateMsg');
  const currentPinEl = document.getElementById('supCurrentPinInput');
  const newPinEl = document.getElementById('supNewPinInput');

  const currPin = currentPinEl?.value.trim() || '';
  const nextPin = newPinEl?.value.trim() || '';

  if (msgEl) {
    msgEl.className = 'text-xs min-h-[1rem] text-slate-400';
    msgEl.innerText = '';
  }

  if (!currentUser) {
    if (msgEl) {
      msgEl.className = 'text-xs min-h-[1rem] text-red-400';
      msgEl.innerText = 'Session expired. Please sign in again.';
    }
    return;
  }

  if (currPin !== String(currentUser.pin_code)) {
    if (msgEl) {
      msgEl.className = 'text-xs min-h-[1rem] text-red-400';
      msgEl.innerText = '❌ Current PIN is incorrect.';
    }
    return;
  }

  if (!/^\d{4,6}$/.test(nextPin)) {
    if (msgEl) {
      msgEl.className = 'text-xs min-h-[1rem] text-red-400';
      msgEl.innerText = '❌ New PIN must be 4 to 6 digits.';
    }
    return;
  }

  if (nextPin === currPin) {
    if (msgEl) {
      msgEl.className = 'text-xs min-h-[1rem] text-amber-400';
      msgEl.innerText = '⚠️ New PIN must be different from current PIN.';
    }
    return;
  }

  if (msgEl) msgEl.innerText = 'Updating PIN...';

  const { error } = await db
    .from('employees')
    .update({ pin_code: nextPin })
    .eq('id', currentUser.id);

  if (error) {
    if (msgEl) {
      msgEl.className = 'text-xs min-h-[1rem] text-red-400';
      msgEl.innerText = '❌ Update failed: ' + error.message;
    }
    return;
  }

  currentUser.pin_code = nextPin;
  localStorage.setItem('ks_user', JSON.stringify(currentUser));
  if (currentPinEl) currentPinEl.value = '';
  if (newPinEl) newPinEl.value = '';

  if (msgEl) {
    msgEl.className = 'text-xs min-h-[1rem] text-emerald-400 font-medium';
    msgEl.innerText = '✅ PIN updated! Use your new PIN next time you sign in.';
  }
}

async function exportSupervisorAttendancePDF() {
  if (!currentUser) return;

  const today = getISTDateString();
  const startDate = document.getElementById('supHistStart')?.value || `${today.slice(0, 7)}-01`;
  const endDate = document.getElementById('supHistEnd')?.value || today;

  if (startDate > endDate) {
    showPunchToast('❌ From Date cannot be after To Date.');
    return;
  }

  const report = await buildEmployeeRangeRows(startDate, endDate);
  const siteName = currentLocation?.name || 'Unassigned';
  const roleName = getRoleLabel(currentUser.role);

  const statusBadgeStyle = kind => {
    if (kind === 'present') return 'background:#dcfce7;color:#166534;border:1px solid #86efac;';
    if (kind === 'half') return 'background:#fef9c3;color:#854d0e;border:1px solid #fde047;';
    if (kind === 'leave') return 'background:#fee2e2;color:#991b1b;border:1px solid #fca5a5;';
    if (kind === 'holiday') return 'background:#ffedd5;color:#9a3412;border:1px solid #fdba74;';
    return 'background:#e0e7ff;color:#3730a3;border:1px solid #a5b4fc;';
  };

  const rowBgStyle = (kind, idx) => {
    if (kind === 'leave') return 'background:#fff5f5;';
    if (kind === 'holiday') return 'background:#fffaf0;';
    if (kind === 'sunday') return 'background:#f5f7ff;';
    return idx % 2 === 1 ? 'background:#f8fafc;' : 'background:#ffffff;';
  };

  const tableRowsHtml = report.entries
    .map(
      (r, i) => `
      <tr style="${rowBgStyle(r.kind, i)}">
        <td class="col-date">${r.dateStr}</td>
        <td class="col-day">${r.dayLabel}</td>
        <td class="col-status"><span class="badge" style="${statusBadgeStyle(r.kind)}">${r.status}</span></td>
        <td class="col-time">${r.firstIn}</td>
        <td class="col-time">${r.lastOut}</td>
        <td class="col-dur">${r.workedStr}</td>
        <td class="col-ot">${r.otStr}</td>
      </tr>
    `
    )
    .join('');

  const htmlDoc = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<title>Supervisor Attendance Sheet - ${currentUser.full_name} (${currentUser.emp_code})</title>
<style>
  @page { size: A4 landscape; margin: 12mm; }
  * { box-sizing: border-box; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    margin: 0;
    padding: 16px;
    color: #0f172a;
    background: #ffffff;
    font-size: 11px;
  }
  .banner {
    display: flex;
    justify-content: space-between;
    align-items: center;
    background: linear-gradient(135deg, #0f172a 0%, #3b0764 100%);
    color: #ffffff;
    padding: 14px 18px;
    border-radius: 10px;
    border: 1px solid #4c1d95;
    margin-bottom: 12px;
  }
  .banner h1 { margin: 0; font-size: 17px; letter-spacing: 0.4px; }
  .banner p { margin: 3px 0 0; font-size: 11px; color: #e9d5ff; }
  .meta-box {
    text-align: right;
    background: rgba(255,255,255,0.12);
    padding: 8px 12px;
    border-radius: 8px;
    border: 1px solid rgba(255,255,255,0.2);
    font-size: 11px;
  }
  .kpi-grid {
    display: grid;
    grid-template-columns: repeat(5, 1fr);
    gap: 8px;
    margin-bottom: 12px;
  }
  .kpi {
    border: 1px solid #cbd5e1;
    border-radius: 8px;
    padding: 8px 10px;
    background: #f8fafc;
  }
  .kpi .lbl { font-size: 10px; text-transform: uppercase; color: #475569; font-weight: 700; }
  .kpi .val { font-size: 14px; font-weight: 800; margin-top: 2px; color: #0f172a; }
  .kpi.green .val { color: #15803d; }
  .kpi.red .val { color: #b91c1c; }
  .kpi.amber .val { color: #b45309; }
  .kpi.blue .val { color: #1d4ed8; }
  table {
    width: 100%;
    border-collapse: collapse;
    border: 1.5px solid #334155;
  }
  th {
    background: #1e293b;
    color: #ffffff;
    font-weight: 700;
    font-size: 10.5px;
    text-transform: uppercase;
    letter-spacing: 0.3px;
    padding: 8px;
    border: 1px solid #475569;
  }
  td {
    padding: 6.5px 8px;
    border: 1px solid #cbd5e1;
    font-size: 10.5px;
    vertical-align: middle;
  }
  .col-date { width: 12%; text-align: center; font-weight: 700; }
  .col-day { width: 22%; text-align: left; font-weight: 600; }
  .col-status { width: 15%; text-align: center; }
  .col-time { width: 12.5%; text-align: center; }
  .col-dur { width: 13%; text-align: center; font-weight: 600; }
  .col-ot { width: 13%; text-align: center; font-weight: 700; color: #1d4ed8; background: #eff6ff; }
  .badge {
    display: inline-block;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 9.5px;
    font-weight: 700;
  }
  .total-row td {
    background: #e2e8f0 !important;
    font-weight: 800;
    border-top: 2px solid #0f172a;
    border-bottom: 2px solid #0f172a;
    color: #0f172a;
  }
  .footer-note {
    margin-top: 8px;
    font-size: 10px;
    color: #64748b;
    display: flex;
    justify-content: space-between;
  }
  @media print {
    body { padding: 0; }
  }
</style>
</head>
<body>
  <div class="banner">
    <div>
      <h1>SUPERVISOR ATTENDANCE SHEET</h1>
      <p>KS Electro Solutions • Role: <b>${roleName}</b> • Site: <b>${siteName}</b></p>
    </div>
    <div class="meta-box">
      <div><b>${currentUser.full_name}</b> (${currentUser.emp_code})</div>
      <div>Period: ${formatDisplayDateDDMMYYYY(startDate)} – ${formatDisplayDateDDMMYYYY(endDate)}</div>
    </div>
  </div>

  <div class="kpi-grid">
    <div class="kpi green"><div class="lbl">Present Days</div><div class="val">${report.presentScore} <span style="font-size:10px;font-weight:600;color:#475569;">(${report.fullDays}F / ${report.halfDays}H)</span></div></div>
    <div class="kpi red"><div class="lbl">Leave Days</div><div class="val">${report.leaveDays}</div></div>
    <div class="kpi amber"><div class="lbl">Sundays / Holidays</div><div class="val">${report.sundayCount} Sun / ${report.holidayCount} Hol</div></div>
    <div class="kpi"><div class="lbl">Total Worked</div><div class="val">${report.totalWorkedStr}</div></div>
    <div class="kpi blue"><div class="lbl">Total Overtime</div><div class="val">${report.totalOtStr}</div></div>
  </div>

  <table>
    <thead>
      <tr>
        <th class="col-date">Date</th>
        <th class="col-day">Day / Holiday</th>
        <th class="col-status">Status</th>
        <th class="col-time">First In</th>
        <th class="col-time">Last Out</th>
        <th class="col-dur">Worked</th>
        <th class="col-ot">OT</th>
      </tr>
    </thead>
    <tbody>
      ${tableRowsHtml}
      <tr class="total-row">
        <td colspan="3" style="text-align:left;">TOTAL SUMMARY (${report.presentScore} Present • ${report.leaveDays} Leave)</td>
        <td style="text-align:center;">—</td>
        <td style="text-align:center;">—</td>
        <td style="text-align:center;">${report.totalWorkedStr}</td>
        <td style="text-align:center;color:#1d4ed8;">${report.totalOtStr}</td>
      </tr>
    </tbody>
  </table>

  <div class="footer-note">
    <span>Generated on ${formatDisplayDateDDMMYYYY(today)} • IST</span>
    <span>Use "Save as PDF" in the print dialog to download your PDF</span>
  </div>

  <script>
    window.onload = function() {
      setTimeout(function() { window.print(); }, 200);
    };
  <\/script>
</body>
</html>`;

  const printWin = window.open('', '_blank');
  if (!printWin) {
    showPunchToast('❌ Pop-up blocked. Allow pop-ups to download/save your PDF sheet.');
    return;
  }
  printWin.document.open();
  printWin.document.write(htmlDoc);
  printWin.document.close();
}

async function exportSupervisorAttendanceXLSX() {
  if (!currentUser) return;

  const today = getISTDateString();
  const startDate = document.getElementById('supHistStart')?.value || `${today.slice(0, 7)}-01`;
  const endDate = document.getElementById('supHistEnd')?.value || today;

  if (startDate > endDate) {
    showPunchToast('❌ From Date cannot be after To Date.');
    return;
  }

  const report = await buildEmployeeRangeRows(startDate, endDate);

  const rows = [
    [`SUPERVISOR ATTENDANCE SHEET — ${currentUser.full_name} (${currentUser.emp_code}) • ${getRoleLabel(currentUser.role)}`],
    [`Site: ${currentLocation?.name || 'Unassigned'}  |  Period: ${startDate} to ${endDate}`],
    ['Date', 'Day / Type', 'Status', 'First In', 'Last Out', 'Worked', 'OT']
  ];

  report.entries.forEach(r => {
    rows.push([r.dateStr, r.dayLabel, r.status, r.firstIn, r.lastOut, r.workedStr, r.otStr]);
  });

  rows.push([]);
  rows.push(['SUMMARY']);
  rows.push(['Total Present Days', report.presentScore]);
  rows.push(['Full Days / Half Days', `${report.fullDays} Full / ${report.halfDays} Half`]);
  rows.push(['Leave Days', report.leaveDays]);
  rows.push(['Sundays / Holidays', `${report.sundayCount} Sun / ${report.holidayCount} Hol`]);
  rows.push(['Total Worked Hours', report.totalWorkedStr]);
  rows.push(['Total OT', report.totalOtStr]);

  if (typeof XLSX === 'undefined') {
    const csv = '\uFEFF' + rows.map(r => r.map(csvCell).join(',')).join('\r\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `Supervisor_Attendance_${currentUser.emp_code}_${startDate}_to_${endDate}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    return;
  }

  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(rows);
  ws['!merges'] = [
    { s: { r: 0, c: 0 }, e: { r: 0, c: 6 } },
    { s: { r: 1, c: 0 }, e: { r: 1, c: 6 } }
  ];
  ws['!cols'] = [
    { wch: 14 },
    { wch: 22 },
    { wch: 16 },
    { wch: 13 },
    { wch: 13 },
    { wch: 13 },
    { wch: 13 }
  ];
  XLSX.utils.book_append_sheet(wb, ws, 'My Attendance');
  XLSX.writeFile(wb, `Supervisor_Attendance_${currentUser.emp_code}_${startDate}_to_${endDate}.xlsx`);
  showPunchToast(`✅ Downloaded Excel attendance sheet (${startDate} to ${endDate}).`);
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
      if (f.created_at) return new Date(f.created_at).getTime() < cutoffMs;
      const datePrefix = f.name.slice(0, 10);
      const parsed = Date.parse(datePrefix);
      return !Number.isNaN(parsed) && parsed < cutoffMs;
    })
    .map(f => f.name);

  if (expiredFiles.length > 0) {
    await db.storage.from('selfies').remove(expiredFiles);
  }
}

// === SELFIE PREVIEW MODAL ===
function openSelfieModal(url, title, meta) {
  if (!url) return;
  document.getElementById('selfieModalImg').src = url;
  document.getElementById('selfieModalTitle').innerText = title || 'Selfie Preview';
  document.getElementById('selfieModalMeta').innerText = meta || '';
  document.getElementById('selfieModal').classList.remove('hidden');
}

function closeSelfieModal() {
  document.getElementById('selfieModal').classList.add('hidden');
  document.getElementById('selfieModalImg').src = '';
}

// === ADMIN DASHBOARD, STAFF ROLES, SITE COORDINATES, HOLIDAYS & EXPORTS ===
function switchTab(tabId) {
  document.querySelectorAll('.admin-tab').forEach(el => el.classList.add('hidden'));
  document.getElementById(tabId).classList.remove('hidden');
}

function renderStaffList() {
  const container = document.getElementById('staffList');
  if (!container) return;

  const roleFilter = document.getElementById('staffRoleFilter')?.value || 'ALL';
  const filtered = adminStaffCache.filter(e => {
    const roleKey = normalizeRoleKey(e.role);
    if (roleFilter === 'ALL') return true;
    return roleKey === roleFilter;
  });

  container.innerHTML =
    filtered
      .map(e => {
        const roleKey = normalizeRoleKey(e.role);
        const roleText = getRoleLabel(roleKey);
        const roleBadge =
          roleKey === 'supervisor'
            ? `<span class="px-2 py-0.5 rounded bg-purple-500/20 text-purple-300 border border-purple-500/30 text-[10px] font-bold">${roleText}</span>`
            : roleKey === 'service_engineer'
            ? `<span class="px-2 py-0.5 rounded bg-sky-500/20 text-sky-300 border border-sky-500/30 text-[10px] font-semibold">${roleText}</span>`
            : roleKey === 'technician'
            ? `<span class="px-2 py-0.5 rounded bg-teal-500/20 text-teal-300 border border-teal-500/30 text-[10px] font-semibold">${roleText}</span>`
            : roleKey === 'trainee'
            ? `<span class="px-2 py-0.5 rounded bg-amber-500/20 text-amber-300 border border-amber-500/30 text-[10px] font-semibold">${roleText}</span>`
            : `<span class="px-2 py-0.5 rounded bg-slate-700 text-slate-300 text-[10px] font-semibold">${roleText}</span>`;

        return `
      <div class="bg-slate-800 p-3 rounded-xl border border-slate-700 text-xs flex justify-between items-center gap-2">
        <div>
          <div class="flex items-center gap-2 flex-wrap">
            <b>${e.full_name}</b>
            <span class="text-slate-400">(${e.emp_code})</span>
            ${roleBadge}
          </div>
          <p class="text-slate-400 mt-0.5">PIN: <span class="text-slate-200">${e.pin_code}</span> • <span class="text-blue-400">${e.locations?.name || 'All / Unassigned Site'}</span></p>
        </div>
        <div class="flex gap-1.5 shrink-0">
          <button onclick="editEmployee('${e.id}')" class="bg-blue-600/20 text-blue-400 border border-blue-500/40 px-2.5 py-1 rounded-lg font-medium">
            Edit
          </button>
          <button onclick="deleteEmployee('${e.id}')" class="bg-red-600/20 text-red-400 border border-red-500/40 px-2.5 py-1 rounded-lg font-medium">
            Delete
          </button>
        </div>
      </div>
    `;
      })
      .join('') || '<p class="text-xs text-slate-400">No staff members match this filter.</p>';
}

function renderAdminLogs(logs) {
  const container = document.getElementById('logsList');
  if (!container) return;

  container.innerHTML =
    (logs || [])
      .map(
        l => `
    <div class="bg-slate-800 p-3 rounded-xl border border-slate-700 flex items-center gap-3">
      <div class="flex flex-col gap-1 shrink-0">
        ${
          l.selfie_url
            ? `<img src="${l.selfie_url}" onclick="openSelfieModal('${l.selfie_url}', '${(l.employees?.full_name || '').replace(/'/g, '')} — Clock In', '${l.work_date} • ${formatISTTime12(l.clock_in)}')" title="Tap to preview Clock In Selfie" class="w-11 h-11 rounded-lg object-cover bg-slate-900 cursor-pointer active:scale-95" />`
            : `<div class="w-11 h-11 rounded-lg bg-purple-500/20 border border-purple-500/30 flex items-center justify-center text-[9px] font-bold text-purple-300">MANUAL</div>`
        }
        ${
          l.out_selfie_url
            ? `<img src="${l.out_selfie_url}" onclick="openSelfieModal('${l.out_selfie_url}', '${(l.employees?.full_name || '').replace(/'/g, '')} — Clock Out', '${l.work_date} • ${formatISTTime12(l.clock_out)}')" title="Tap to preview Clock Out Selfie" class="w-11 h-11 rounded-lg object-cover bg-slate-900 border border-amber-500/40 cursor-pointer active:scale-95" />`
            : ''
        }
      </div>
      <div class="flex-1 text-xs min-w-0">
        <div class="flex justify-between items-start gap-1.5">
          <p class="font-bold text-white truncate">
            ${l.employees?.full_name} (${l.employees?.emp_code})
            ${isSupervisorRole(l.employees?.role) ? '<span class="ml-1 px-1.5 py-0.5 rounded bg-purple-500/20 text-purple-300 text-[10px]">Supervisor</span>' : ''}
          </p>
          <div class="flex gap-1 shrink-0">
            ${
              !l.clock_out
                ? `<button onclick="forceClockOutEntry('${l.id}')" class="bg-amber-600/25 text-amber-300 border border-amber-500/40 px-2 py-0.5 rounded-lg text-[10px] font-semibold">Force Out</button>`
                : ''
            }
            <button onclick="editClockEntry('${l.id}')" class="bg-blue-600/20 text-blue-400 border border-blue-500/40 px-2 py-0.5 rounded-lg text-[10px] font-semibold">
              Edit
            </button>
            <button onclick="deleteClockEntry('${l.id}')" class="bg-red-600/20 text-red-400 border border-red-500/40 px-2 py-0.5 rounded-lg text-[10px] font-semibold">
              Remove
            </button>
          </div>
        </div>
        <p class="text-slate-400 mt-0.5">${l.locations?.name || 'Site'}</p>
        <p class="text-slate-300 mt-0.5">
          In: <b>${formatISTTime12(l.clock_in)}</b> • Out: <b>${l.clock_out ? formatISTTime12(l.clock_out) : 'Active'}</b>
        </p>
        <p class="text-blue-300 text-[11px] mt-0.5">
          Duration: <b>${l.clock_out ? formatDurationHHMM(l.total_minutes) : 'In Progress'}</b>
        </p>
        <span class="inline-block mt-1 px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-400 text-[10px]">${l.status}</span>
      </div>
    </div>
  `
      )
      .join('') || '<p class="text-xs text-slate-400">No attendance punches match the selected filter.</p>';
}

function applyAdminLogFilters() {
  const siteId = document.getElementById('logSiteFilter')?.value || '';
  const statusFilter = document.getElementById('logStatusFilter')?.value || 'ALL';

  const filtered = adminTodayLogsCache.filter(l => {
    if (siteId && l.location_id !== siteId) return false;
    const stUpper = String(l.status || '').toUpperCase();
    if (statusFilter === 'ACTIVE') return !l.clock_out;
    if (statusFilter !== 'ALL') return stUpper.includes(statusFilter);
    return true;
  });

  renderAdminLogs(filtered);
}

async function addAttendanceEntry() {
  const msgEl = document.getElementById('addLogMsg');
  const employeeId = document.getElementById('addLogEmpSelect')?.value;
  const workDate = document.getElementById('addLogDate')?.value;
  const clockInHHMM = document.getElementById('addLogClockIn')?.value?.trim();
  const clockOutHHMM = document.getElementById('addLogClockOut')?.value?.trim() || '';
  const rawStatus = document.getElementById('addLogStatus')?.value || 'Present';

  if (msgEl) {
    msgEl.className = 'text-xs text-slate-400';
    msgEl.innerText = '';
  }

  if (!employeeId || !workDate) {
    if (msgEl) {
      msgEl.className = 'text-xs text-red-400';
      msgEl.innerText = '❌ Please select an employee and work date.';
    }
    return;
  }

  if (!isValid24HourHHMM(clockInHHMM)) {
    if (msgEl) {
      msgEl.className = 'text-xs text-red-400';
      msgEl.innerText = '❌ Enter a valid 24h Clock In time (HH:MM).';
    }
    return;
  }

  if (clockOutHHMM && !isValid24HourHHMM(clockOutHHMM)) {
    if (msgEl) {
      msgEl.className = 'text-xs text-red-400';
      msgEl.innerText = '❌ Enter a valid 24h Clock Out time (HH:MM) or leave blank.';
    }
    return;
  }

  const { data: existing } = await db
    .from('attendance_logs')
    .select('id')
    .eq('employee_id', employeeId)
    .eq('work_date', workDate)
    .maybeSingle();

  if (existing) {
    if (msgEl) {
      msgEl.className = 'text-xs text-amber-400';
      msgEl.innerText = `⚠️ An entry already exists for this employee on ${workDate}. Use Edit or Remove first.`;
    }
    return;
  }

  const { data: empRow } = await db
    .from('employees')
    .select('assigned_location_id, locations(shift_end, ot_grace_minutes, half_day_minutes)')
    .eq('id', employeeId)
    .maybeSingle();

  const clockInIso = buildISTTimestamp(workDate, clockInHHMM);
  let clockOutIso = null;
  let totalMinutes = null;
  let finalStatus =
    isSundayDateStr(workDate) && rawStatus === 'Present'
      ? 'Overtime (Sunday)'
      : `${rawStatus} (Added by ${currentUser.emp_code})`;

  if (clockOutHHMM) {
    clockOutIso = buildISTTimestamp(workDate, clockOutHHMM);
    const diffMs = new Date(clockOutIso).getTime() - new Date(clockInIso).getTime();
    if (diffMs < 0) {
      if (msgEl) {
        msgEl.className = 'text-xs text-red-400';
        msgEl.innerText = '❌ Clock Out cannot be earlier than Clock In.';
      }
      return;
    }
    totalMinutes = Math.round(diffMs / 60000);
    const isSunOrHol = isSundayDateStr(workDate) || String(finalStatus).startsWith('Overtime');
    const halfDayLimit = getHalfDayMinutes(empRow?.locations);
    if (!isSunOrHol && totalMinutes > 0 && totalMinutes < halfDayLimit && !String(finalStatus).includes('Half Day')) {
      finalStatus = `${finalStatus} (Half Day under ${halfDayLimit}m)`;
    }
  }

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
    if (msgEl) {
      msgEl.className = 'text-xs text-red-400';
      msgEl.innerText = '❌ ' + error.message;
    }
    return;
  }

  document.getElementById('addLogClockOut').value = '';
  if (msgEl) {
    msgEl.className = 'text-xs text-emerald-400 font-medium';
    msgEl.innerText = '✅ Attendance entry added.';
  }
  loadAdminDashboard();
}

async function deleteClockEntry(logId) {
  const { data: log, error: fetchErr } = await db
    .from('attendance_logs')
    .select('*, employees(full_name, emp_code)')
    .eq('id', logId)
    .single();

  if (fetchErr || !log) return alert('Could not load attendance entry.');

  const confirmed = confirm(
    `Remove attendance entry for ${log.employees?.full_name || 'Employee'} (${log.employees?.emp_code || ''}) on ${log.work_date}?`
  );
  if (!confirmed) return;

  const { error } = await db.from('attendance_logs').delete().eq('id', logId);
  if (error) return alert('Error removing entry: ' + error.message);

  loadAdminDashboard();
}

async function forceClockOutEntry(logId) {
  const { data: log, error: fetchErr } = await db
    .from('attendance_logs')
    .select('*, employees(full_name, emp_code)')
    .eq('id', logId)
    .single();

  if (fetchErr || !log) return alert('Could not load punch entry.');
  if (!confirm(`Force Clock Out ${log.employees?.full_name} right now?`)) return;

  const nowIso = new Date().toISOString();
  const minsWorked = Math.max(0, Math.round((Date.now() - new Date(log.clock_in).getTime()) / 60000));
  const updatedStatus = String(log.status || '').includes('Force-Out')
    ? log.status
    : `${log.status} (Force-Out)`;

  const { error } = await db
    .from('attendance_logs')
    .update({
      clock_out: nowIso,
      total_minutes: minsWorked,
      status: updatedStatus
    })
    .eq('id', logId);

  if (error) return alert('Error forcing clock out: ' + error.message);
  loadAdminDashboard();
}

async function loadAdminDashboard() {
  autoCleanOldSelfies(180);
  const today = getISTDateString();

  const startInput = document.getElementById('exportStartDate');
  const endInput = document.getElementById('exportEndDate');
  if (startInput && !startInput.value) startInput.value = `${today.slice(0, 7)}-01`;
  if (endInput && !endInput.value) endInput.value = today;

  const [{ data: staff }, { data: logs }, { data: sites }, { data: holidays }] = await Promise.all([
    db.from('employees').select('*, locations(name)').order('emp_code', { ascending: true }),
    db
      .from('attendance_logs')
      .select('*, employees(full_name, emp_code, role), locations(name, shift_end, auto_clock_out, auto_clock_out_next_day, ot_grace_minutes, half_day_minutes)')
      .eq('work_date', today),
    db.from('locations').select('*'),
    db.from('holidays').select('*').order('holiday_date', { ascending: true })
  ]);

  adminSitesCache = sites || [];
  adminStaffCache = staff || [];
  const siteNameById = new Map(adminSitesCache.map(s => [s.id, s.name]));

  // Include Supervisors + Field Staff in Admin stats and manual entry dropdown
  const reportableStaffList = adminStaffCache.filter(e => !isAdminRole(e.role));
  const isHolidayToday = (holidays || []).some(h => h.holiday_date === today && !h.location_id);
  const isSundayToday = isSundayDateStr(today);
  const totalStaff = reportableStaffList.length;
  const presentCount = logs?.length || 0;
  const absentCount = isHolidayToday || isSundayToday ? 0 : Math.max(0, totalStaff - presentCount);

  document.getElementById('statTotal').innerText = totalStaff;
  document.getElementById('statPresent').innerText = presentCount;
  document.getElementById('statAbsent').innerText = absentCount;
  document.getElementById('statHoliday').innerText = holidays?.length || 0;

  const dayBadge = document.getElementById('adminDayBadge');
  if (dayBadge) {
    dayBadge.innerText = isHolidayToday
      ? 'Global Holiday Today'
      : isSundayToday
      ? 'Sunday (Everyday OT)'
      : 'Regular Working Day';
  }

  const addEmpEl = document.getElementById('addLogEmpSelect');
  if (addEmpEl) {
    const prevEmp = addEmpEl.value;
    addEmpEl.innerHTML = reportableStaffList
      .map(e => `<option value="${e.id}">${e.full_name} (${e.emp_code}) • ${getRoleLabel(e.role)}</option>`)
      .join('');
    if (prevEmp) addEmpEl.value = prevEmp;
  }

  const addDateEl = document.getElementById('addLogDate');
  if (addDateEl && !addDateEl.value) addDateEl.value = today;

  const siteFilterEl = document.getElementById('logSiteFilter');
  if (siteFilterEl) {
    const prevSite = siteFilterEl.value;
    siteFilterEl.innerHTML =
      '<option value="">All Sites</option>' +
      (sites || []).map(s => `<option value="${s.id}">${s.name}</option>`).join('');
    siteFilterEl.value = prevSite;
  }

  const holSiteSelect = document.getElementById('holSiteSelect');
  if (holSiteSelect) {
    const prevHolSite = holSiteSelect.value;
    holSiteSelect.innerHTML =
      '<option value="">All Sites (Global Holiday)</option>' +
      (sites || []).map(s => `<option value="${s.id}">${s.name}</option>`).join('');
    holSiteSelect.value = prevHolSite;
  }

  adminTodayLogsCache = logs || [];
  applyAdminLogFilters();

  document.getElementById('sitesList').innerHTML = (sites || [])
    .map(s => {
      const autoOut24 = getAutoClockOutTime(s).slice(0, 5);
      const nextDayLabel = s.auto_clock_out_next_day ? ' (+1d)' : '';
      const coordsText =
        s.latitude != null && s.longitude != null
          ? `${Number(s.latitude).toFixed(5)}, ${Number(s.longitude).toFixed(5)} • ${s.radius_meters || 150}m`
          : 'No GPS set';
      return `
    <div class="bg-slate-800 p-3 rounded-xl border border-slate-700 text-xs flex justify-between items-center gap-2">
      <div>
        <p class="font-bold">${s.name}</p>
        <p class="text-sky-300 text-[11px] mt-0.5">GPS: ${coordsText}</p>
        <p class="text-slate-400 mt-0.5">
          Shift: ${formatShiftTime12(s.shift_start)}–${formatShiftTime12(s.shift_end)} (Grace ${getOtGraceMinutes(s)}m • Half ${getHalfDayMinutes(s)}m) • Auto-Out: ${formatShiftTime12(autoOut24)}${nextDayLabel} (${autoOut24} 24h) • ±${getFlexWindowMinutes(s)}m In
        </p>
      </div>
      <div class="flex gap-1.5 shrink-0">
        <button onclick="editLocation('${s.id}')" class="bg-blue-600/20 text-blue-400 border border-blue-500/40 px-2.5 py-1 rounded-lg font-medium">
          Edit
        </button>
        <button onclick="deleteLocation('${s.id}')" class="bg-red-600/20 text-red-400 border border-red-500/40 px-2.5 py-1 rounded-lg font-medium">
          Delete
        </button>
      </div>
    </div>
  `;
    })
    .join('');

  document.getElementById('newEmpSite').innerHTML = (sites || [])
    .map(
      s =>
        `<option value="${s.id}">${s.name} (${formatShiftTime12(s.shift_start)}–${formatShiftTime12(s.shift_end)})</option>`
    )
    .join('');

  renderStaffList();

  document.getElementById('holidayList').innerHTML = (holidays || [])
    .map(h => {
      const scopeLabel = h.location_id
        ? `Site: ${siteNameById.get(h.location_id) || 'Specific Site'}`
        : 'All Sites (Global)';
      return `
    <div class="bg-slate-800 p-3 rounded-xl border border-slate-700 text-xs flex justify-between items-center gap-2">
      <div>
        <p class="font-medium text-white">${h.title}</p>
        <p class="text-amber-400">${h.holiday_date} • <span class="text-blue-300 font-semibold">${scopeLabel}</span></p>
      </div>
      <div class="flex gap-1.5 shrink-0">
        <button onclick="editHoliday('${h.id}')" class="bg-blue-600/20 text-blue-400 border border-blue-500/40 px-2.5 py-1 rounded-lg font-medium">
          Edit
        </button>
        <button onclick="deleteHoliday('${h.id}')" class="bg-red-600/20 text-red-400 border border-red-500/40 px-2.5 py-1 rounded-lg font-medium">
          Delete
        </button>
      </div>
    </div>
  `;
    })
    .join('');
}

async function editClockEntry(logId) {
  const { data: log, error: fetchErr } = await db
    .from('attendance_logs')
    .select('*, employees(full_name, emp_code), locations(shift_end, ot_grace_minutes, half_day_minutes)')
    .eq('id', logId)
    .single();

  if (fetchErr || !log) return alert('Could not load attendance record.');

  const currIn = extractIST_HHMM(log.clock_in) || '09:00';
  const currOut = extractIST_HHMM(log.clock_out) || '';

  const newIn = prompt(
    `Edit Clock In Time for ${log.employees?.full_name} (${log.work_date})\nEnter 24h IST time (HH:MM):`,
    currIn
  );
  if (newIn === null) return;
  if (!isValid24HourHHMM(newIn)) {
    return alert('Invalid time format. Use 24h HH:MM (00:00 to 23:59).');
  }

  const newOut = prompt(
    `Edit Clock Out Time (leave blank if still clocked in)\nEnter 24h IST time (HH:MM):`,
    currOut
  );
  if (newOut === null) return;
  if (newOut.trim() !== '' && !isValid24HourHHMM(newOut)) {
    return alert('Invalid time format. Use 24h HH:MM (00:00 to 23:59).');
  }

  const updatedInIso = buildISTTimestamp(log.work_date, newIn.trim());
  let updatedOutIso = null;
  let totalMinutes = null;
  let nextStatus = String(log.status || '').includes('Edited')
    ? log.status
    : `${log.status} (Edited)`;

  if (newOut.trim() !== '') {
    updatedOutIso = buildISTTimestamp(log.work_date, newOut.trim());
    const diffMs = new Date(updatedOutIso).getTime() - new Date(updatedInIso).getTime();
    if (diffMs < 0) {
      return alert('Clock Out time cannot be earlier than Clock In time.');
    }
    totalMinutes = Math.round(diffMs / 60000);
    const isSunOrHol = isSundayDateStr(log.work_date) || String(nextStatus).startsWith('Overtime');
    const halfDayLimit = getHalfDayMinutes(log.locations);
    if (!isSunOrHol && totalMinutes > 0 && totalMinutes < halfDayLimit && !nextStatus.includes('Half Day')) {
      nextStatus = `${nextStatus} (Half Day under ${halfDayLimit}m)`;
    }
  }

  const { error } = await db
    .from('attendance_logs')
    .update({
      clock_in: updatedInIso,
      clock_out: updatedOutIso,
      total_minutes: totalMinutes,
      status: nextStatus
    })
    .eq('id', logId);

  if (error) return alert('Error updating clock times: ' + error.message);
  loadAdminDashboard();
}

function fillCurrentCoords() {
  navigator.geolocation.getCurrentPosition(pos => {
    document.getElementById('siteLat').value = pos.coords.latitude.toFixed(6);
    document.getElementById('siteLng').value = pos.coords.longitude.toFixed(6);
  });
}

async function addLocation() {
  const shiftStart = document.getElementById('siteStart').value;
  const shiftEnd = document.getElementById('siteEnd').value;
  const autoClockOut = document.getElementById('siteAutoOut')?.value || shiftEnd;
  const autoOutNextDay = Boolean(document.getElementById('siteAutoOutNextDay')?.checked);
  const otGrace = Math.max(0, Math.min(120, parseInt(document.getElementById('siteOtGrace')?.value || '30', 10) || 30));
  const halfDayMins = Math.max(
    30,
    Math.min(720, parseInt(document.getElementById('siteHalfDayMins')?.value || '240', 10) || 240)
  );

  if (!isValid24HourHHMM(shiftStart) || !isValid24HourHHMM(shiftEnd) || !isValid24HourHHMM(autoClockOut)) {
    return alert('Please enter valid 24-hour times (HH:MM, from 00:00 to 23:59).');
  }

  const flexVal = Math.max(
    1,
    Math.min(
      MAX_EARLY_LATE_MINS,
      parseInt(document.getElementById('siteFlexMinutes')?.value || '60', 10) || MAX_EARLY_LATE_MINS
    )
  );

  await db.from('locations').insert({
    name: document.getElementById('siteName').value.trim(),
    latitude: parseFloat(document.getElementById('siteLat').value),
    longitude: parseFloat(document.getElementById('siteLng').value),
    radius_meters: parseInt(document.getElementById('siteRadius').value, 10),
    shift_start: shiftStart,
    shift_end: shiftEnd,
    auto_clock_out: autoClockOut,
    auto_clock_out_next_day: autoOutNextDay,
    ot_grace_minutes: otGrace,
    half_day_minutes: halfDayMins,
    flex_minutes: flexVal
  });
  loadAdminDashboard();
}

async function addEmployee() {
  const empCode = document.getElementById('newEmpCode').value.trim().toUpperCase();
  const pinCode = document.getElementById('newEmpPin').value.trim();
  const fullName = document.getElementById('newEmpName').value.trim();
  const role = normalizeRoleKey(document.getElementById('newEmpRole')?.value || 'employee');
  const assignedLocationId = document.getElementById('newEmpSite').value || null;

  if (!fullName || !empCode || !pinCode) {
    return alert('Please enter Full Name, ID, and PIN Code.');
  }

  const { error } = await db.from('employees').insert({
    emp_code: empCode,
    pin_code: pinCode,
    full_name: fullName,
    role,
    assigned_location_id: assignedLocationId,
    is_active: true
  });

  if (error) return alert('Error saving staff member: ' + error.message);

  document.getElementById('newEmpName').value = '';
  document.getElementById('newEmpCode').value = '';
  document.getElementById('newEmpPin').value = '';
  loadAdminDashboard();
}

async function addHoliday() {
  const holidayDate = document.getElementById('holDate').value;
  const title = document.getElementById('holTitle').value.trim();
  const locationId = document.getElementById('holSiteSelect')?.value || null;

  if (!holidayDate || !title) {
    return alert('Please enter both holiday name and date.');
  }

  const { error } = await db.from('holidays').insert({
    holiday_date: holidayDate,
    title,
    location_id: locationId
  });
  if (error) return alert('Error saving holiday: ' + error.message);

  document.getElementById('holTitle').value = '';
  loadAdminDashboard();
}

// === EDIT & DELETE HANDLERS ===
async function editLocation(id) {
  const { data: site, error: fetchErr } = await db.from('locations').select('*').eq('id', id).single();
  if (fetchErr || !site) return alert('Could not load location.');

  document.getElementById('editSiteId').value = site.id;
  document.getElementById('editSiteName').value = site.name || '';
  document.getElementById('editSiteLat').value = site.latitude ?? '';
  document.getElementById('editSiteLng').value = site.longitude ?? '';
  document.getElementById('editSiteRadius').value = site.radius_meters ?? 150;
  document.getElementById('editSiteFlex').value = getFlexWindowMinutes(site);
  document.getElementById('editSiteStart').value = (site.shift_start || '09:00').slice(0, 5);
  document.getElementById('editSiteEnd').value = (site.shift_end || '17:00').slice(0, 5);
  document.getElementById('editSiteAutoOut').value = getAutoClockOutTime(site).slice(0, 5);
  document.getElementById('editSiteNextDay').checked = Boolean(site.auto_clock_out_next_day);
  document.getElementById('editSiteGrace').value = getOtGraceMinutes(site);
  document.getElementById('editSiteHalfDay').value = getHalfDayMinutes(site);

  const gpsStatus = document.getElementById('editSiteGpsStatus');
  if (gpsStatus) {
    gpsStatus.className = 'text-[10px] text-slate-400';
    gpsStatus.innerText =
      site.latitude != null && site.longitude != null
        ? `Current: ${Number(site.latitude).toFixed(6)}, ${Number(site.longitude).toFixed(6)}`
        : 'No coordinates set yet';
  }

  document.getElementById('editSiteModal').classList.remove('hidden');
}

function closeEditSiteModal() {
  document.getElementById('editSiteModal')?.classList.add('hidden');
}

function fillEditSiteCoordsFromGPS() {
  const gpsStatus = document.getElementById('editSiteGpsStatus');
  if (!navigator.geolocation) {
    if (gpsStatus) {
      gpsStatus.className = 'text-[10px] text-red-400';
      gpsStatus.innerText = 'Geolocation is not supported on this device.';
    }
    return;
  }

  if (gpsStatus) {
    gpsStatus.className = 'text-[10px] text-blue-300';
    gpsStatus.innerText = 'Fetching current GPS coordinates...';
  }

  navigator.geolocation.getCurrentPosition(
    pos => {
      const lat = pos.coords.latitude.toFixed(6);
      const lng = pos.coords.longitude.toFixed(6);
      document.getElementById('editSiteLat').value = lat;
      document.getElementById('editSiteLng').value = lng;
      if (gpsStatus) {
        gpsStatus.className = 'text-[10px] text-emerald-400';
        gpsStatus.innerText = `✓ Captured ${lat}, ${lng} (±${Math.round(pos.coords.accuracy)}m)`;
      }
    },
    err => {
      if (gpsStatus) {
        gpsStatus.className = 'text-[10px] text-red-400';
        gpsStatus.innerText = `GPS error: ${err.message || 'Unable to fetch coordinates'}`;
      }
    },
    { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 }
  );
}

async function saveEditedLocation() {
  const id = document.getElementById('editSiteId').value;
  const name = document.getElementById('editSiteName').value.trim();
  const latVal = parseFloat(document.getElementById('editSiteLat').value);
  const lngVal = parseFloat(document.getElementById('editSiteLng').value);
  const radiusVal = parseInt(document.getElementById('editSiteRadius').value, 10);
  const shiftStart = document.getElementById('editSiteStart').value;
  const shiftEnd = document.getElementById('editSiteEnd').value;
  const autoClockOut = document.getElementById('editSiteAutoOut').value;
  const nextDayBool = Boolean(document.getElementById('editSiteNextDay').checked);
  const clampedGrace = Math.max(
    0,
    Math.min(120, parseInt(document.getElementById('editSiteGrace').value || '30', 10) || 30)
  );
  const clampedHalfDay = Math.max(
    30,
    Math.min(720, parseInt(document.getElementById('editSiteHalfDay').value || '240', 10) || 240)
  );
  const clampedFlex = Math.max(
    1,
    Math.min(
      MAX_EARLY_LATE_MINS,
      parseInt(document.getElementById('editSiteFlex').value || '60', 10) || MAX_EARLY_LATE_MINS
    )
  );

  if (!name) return alert('Site Name is required.');
  if (Number.isNaN(latVal) || latVal < -90 || latVal > 90) {
    return alert('Enter a valid Latitude between -90 and 90.');
  }
  if (Number.isNaN(lngVal) || lngVal < -180 || lngVal > 180) {
    return alert('Enter a valid Longitude between -180 and 180.');
  }
  if (Number.isNaN(radiusVal) || radiusVal < 10) {
    return alert('Geofence radius must be at least 10 meters.');
  }
  if (!isValid24HourHHMM(shiftStart) || !isValid24HourHHMM(shiftEnd) || !isValid24HourHHMM(autoClockOut)) {
    return alert('Shift Start, Shift End, and Auto Clock-Out must be valid 24h times (HH:MM).');
  }

  const { error } = await db
    .from('locations')
    .update({
      name,
      latitude: latVal,
      longitude: lngVal,
      radius_meters: radiusVal,
      shift_start: shiftStart,
      shift_end: shiftEnd,
      auto_clock_out: autoClockOut,
      auto_clock_out_next_day: nextDayBool,
      ot_grace_minutes: clampedGrace,
      half_day_minutes: clampedHalfDay,
      flex_minutes: clampedFlex
    })
    .eq('id', id);

  if (error) return alert('Error updating location: ' + error.message);

  closeEditSiteModal();
  loadAdminDashboard();
}

async function deleteLocation(id) {
  if (!confirm('Delete this location? Employees assigned to it will become unassigned.')) return;
  const { error } = await db.from('locations').delete().eq('id', id);
  if (error) return alert('Error deleting location: ' + error.message);
  loadAdminDashboard();
}

async function editEmployee(id) {
  const { data: emp, error: fetchErr } = await db.from('employees').select('*').eq('id', id).single();
  if (fetchErr || !emp) return alert('Could not load staff member.');

  const fullName = prompt('Full Name:', emp.full_name);
  if (fullName === null) return;

  const pinCode = prompt('PIN Code:', emp.pin_code);
  if (pinCode === null) return;

  const roleInput = prompt(
    'Role (supervisor, service_engineer, technician, helper, trainee, employee):',
    normalizeRoleKey(emp.role)
  );
  if (roleInput === null) return;
  const nextRole = normalizeRoleKey(roleInput);

  const currentSiteName = emp.assigned_location_id
    ? adminSitesCache.find(s => s.id === emp.assigned_location_id)?.name || emp.assigned_location_id
    : 'NONE';
  const siteOptionsText = adminSitesCache.length
    ? adminSitesCache.map(s => s.name).join(', ')
    : 'No sites configured';

  const siteInput = prompt(
    `Assigned Site — type NONE to unassign, or exact Site Name:\n${siteOptionsText}`,
    currentSiteName
  );
  if (siteInput === null) return;

  let nextLocationId = null;
  const trimmedSite = siteInput.trim();
  if (trimmedSite && trimmedSite.toUpperCase() !== 'NONE') {
    const matchedSite = adminSitesCache.find(
      s => s.name.toLowerCase() === trimmedSite.toLowerCase() || String(s.id) === trimmedSite
    );
    if (!matchedSite) {
      return alert(`Site "${trimmedSite}" not found. Type NONE or an exact site name.`);
    }
    nextLocationId = matchedSite.id;
  }

  const { error } = await db
    .from('employees')
    .update({
      full_name: fullName.trim() || emp.full_name,
      pin_code: pinCode.trim() || emp.pin_code,
      role: nextRole,
      assigned_location_id: nextLocationId
    })
    .eq('id', id);

  if (error) return alert('Error updating staff member: ' + error.message);
  loadAdminDashboard();
}

async function deleteEmployee(id) {
  if (!confirm('Delete this employee and their attendance records?')) return;
  const { error } = await db.from('employees').delete().eq('id', id);
  if (error) return alert('Error deleting employee: ' + error.message);
  loadAdminDashboard();
}

async function editHoliday(id) {
  const { data: hol, error: fetchErr } = await db.from('holidays').select('*').eq('id', id).single();
  if (fetchErr || !hol) return alert('Could not load holiday.');

  const title = prompt('Holiday Name:', hol.title);
  if (title === null) return;
  const holidayDate = prompt('Holiday Date (YYYY-MM-DD):', hol.holiday_date);
  if (holidayDate === null) return;

  const currentSiteLabel = hol.location_id
    ? adminSitesCache.find(s => s.id === hol.location_id)?.name || hol.location_id
    : 'ALL';
  const siteChoice = prompt(
    `Site Scope — type ALL for all sites, or exact Site Name:\n${adminSitesCache.map(s => s.name).join(', ')}`,
    currentSiteLabel
  );
  if (siteChoice === null) return;

  let nextLocationId = null;
  const trimmedChoice = siteChoice.trim();
  if (trimmedChoice && trimmedChoice.toUpperCase() !== 'ALL') {
    const matchedSite = adminSitesCache.find(
      s => s.name.toLowerCase() === trimmedChoice.toLowerCase() || s.id === trimmedChoice
    );
    if (!matchedSite) {
      return alert(`Site "${trimmedChoice}" not found. Type ALL or an exact site name.`);
    }
    nextLocationId = matchedSite.id;
  }

  const { error } = await db
    .from('holidays')
    .update({
      title: title.trim() || hol.title,
      holiday_date: holidayDate.trim() || hol.holiday_date,
      location_id: nextLocationId
    })
    .eq('id', id);

  if (error) return alert('Error updating holiday: ' + error.message);
  loadAdminDashboard();
}

async function deleteHoliday(id) {
  if (!confirm('Delete this holiday?')) return;
  const { error } = await db.from('holidays').delete().eq('id', id);
  if (error) return alert('Error deleting holiday: ' + error.message);
  loadAdminDashboard();
}

// === DATE-RANGE MULTI-SHEET WORKBOOK & CSV EXPORT (INCLUDES SUPERVISORS) ===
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

function formatDisplayDateDDMMYYYY(dateStr) {
  const [y, m, d] = dateStr.split('-');
  return `${d}/${m}/${y}`;
}

function formatLongDateBanner(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  return dt.toLocaleDateString('en-GB', {
    timeZone: 'UTC',
    day: '2-digit',
    month: 'long',
    year: 'numeric'
  });
}

function getWeekdayName(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  return dt.toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long' });
}

function formatTime12Lower(isoStr) {
  if (!isoStr) return '--';
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return '--';
  return d
    .toLocaleTimeString('en-IN', {
      timeZone: IST_TZ,
      hour: 'numeric',
      minute: '2-digit',
      hour12: true
    })
    .toLowerCase();
}

function minutesToExcelDayFraction(mins) {
  return Math.max(0, Number(mins || 0)) / 1440;
}

async function gatherReportData() {
  const todayStr = getISTDateString();
  const startDate = document.getElementById('exportStartDate')?.value || `${todayStr.slice(0, 7)}-01`;
  const endDate = document.getElementById('exportEndDate')?.value || todayStr;

  if (startDate > endDate) {
    alert('From Date cannot be after To Date.');
    return null;
  }

  const [{ data: staff }, { data: logs }, { data: holidays }, { data: sites }] = await Promise.all([
    db
      .from('employees')
      .select('id, emp_code, full_name, role, assigned_location_id, locations(name, shift_end, auto_clock_out, auto_clock_out_next_day, ot_grace_minutes, half_day_minutes)')
      .eq('is_active', true)
      .order('emp_code', { ascending: true }),
    db
      .from('attendance_logs')
      .select(
        'employee_id, location_id, work_date, status, clock_in, clock_out, total_minutes, selfie_url, out_selfie_url, employees(emp_code, full_name, role), locations(name, shift_end, auto_clock_out, auto_clock_out_next_day, ot_grace_minutes, half_day_minutes)'
      )
      .gte('work_date', startDate)
      .lte('work_date', endDate)
      .order('work_date', { ascending: true }),
    db
      .from('holidays')
      .select('*')
      .gte('holiday_date', startDate)
      .lte('holiday_date', endDate)
      .order('holiday_date', { ascending: true }),
    db
      .from('locations')
      .select('id, name, shift_start, shift_end, auto_clock_out, auto_clock_out_next_day, ot_grace_minutes, half_day_minutes')
      .order('name', { ascending: true })
  ]);

  const allDates = enumerateDateRange(startDate, endDate);
  const holidayMap = buildHolidayMapForSite(holidays || [], null);
  const sundayDates = allDates.filter(d => isSundayDateStr(d));
  const reportableStaff = (staff || []).filter(e => !isAdminRole(e.role));

  return {
    startDate,
    endDate,
    todayStr,
    allDates,
    sundayCount: sundayDates.length,
    holidayCount: (holidays || []).length,
    holidayMap,
    staff: reportableStaff,
    logs: logs || [],
    holidays: holidays || [],
    sites: sites || []
  };
}

function buildStyledMatrixSheet(data, siteFilterId = null, siteLabel = 'All Sites', options = {}) {
  const forCsv = Boolean(options.forCsv);
  const otNumFmt = '[h]"h":mm"m"';

  const scopedStaff = siteFilterId
    ? data.staff.filter(e => e.assigned_location_id === siteFilterId)
    : data.staff;

  const scopedLogs = siteFilterId
    ? data.logs.filter(l => l.location_id === siteFilterId)
    : data.logs;

  const siteHolidayMap = buildHolidayMapForSite(data.holidays || [], siteFilterId);
  const siteHolidayCount = siteHolidayMap.size;

  const logLookup = new Map();
  scopedLogs.forEach(l => {
    logLookup.set(`${l.employee_id}_${l.work_date}`, l);
  });

  const displayStaff =
    scopedStaff.length > 0
      ? scopedStaff
      : [{ id: 'none', emp_code: '-', full_name: 'No Staff Assigned' }];

  const colsPerEmp = 3;
  const hasSiteTotalCol = displayStaff.length > 1 || displayStaff[0]?.id !== 'none';
  const totalCols = 2 + displayStaff.length * colsPerEmp + (hasSiteTotalCol ? 1 : 0);
  const lastColIdx = totalCols - 1;
  const siteTotalColIdx = hasSiteTotalCol ? lastColIdx : null;
  const splitColIdx = Math.max(2, Math.floor(totalCols / 2));

  const thinBorder = {
    top: { style: 'thin', color: { rgb: '94A3B8' } },
    bottom: { style: 'thin', color: { rgb: '94A3B8' } },
    left: { style: 'thin', color: { rgb: '94A3B8' } },
    right: { style: 'thin', color: { rgb: '94A3B8' } }
  };
  const medNavyBorder = {
    top: { style: 'medium', color: { rgb: '1E3A8A' } },
    bottom: { style: 'medium', color: { rgb: '1E3A8A' } },
    left: { style: 'thin', color: { rgb: '94A3B8' } },
    right: { style: 'thin', color: { rgb: '94A3B8' } }
  };

  const styles = {
    titleLeft: {
      font: { name: 'Calibri', sz: 18, bold: true, color: { rgb: 'EA580C' } },
      fill: { fgColor: { rgb: 'FFF7ED' } },
      alignment: { horizontal: 'center', vertical: 'center' },
      border: thinBorder
    },
    titleRight: {
      font: { name: 'Calibri', sz: 18, bold: true, color: { rgb: '1E3A8A' } },
      fill: { fgColor: { rgb: 'EFF6FF' } },
      alignment: { horizontal: 'center', vertical: 'center' },
      border: thinBorder
    },
    metaLabel: {
      font: { name: 'Calibri', sz: 11, bold: true, color: { rgb: '1E293B' } },
      fill: { fgColor: { rgb: 'F1F5F9' } },
      alignment: { horizontal: 'center', vertical: 'center' },
      border: thinBorder
    },
    metaValue: {
      font: { name: 'Calibri', sz: 11, bold: true, color: { rgb: '0F172A' } },
      fill: { fgColor: { rgb: 'F8FAFC' } },
      alignment: { horizontal: 'center', vertical: 'center' },
      border: thinBorder
    },
    memberTag: {
      font: { name: 'Calibri', sz: 10, bold: true, color: { rgb: '475569' } },
      fill: { fgColor: { rgb: 'E2E8F0' } },
      alignment: { horizontal: 'center', vertical: 'center' },
      border: thinBorder
    },
    empHeader: {
      font: { name: 'Calibri', sz: 11, bold: true, color: { rgb: 'FFFFFF' } },
      fill: { fgColor: { rgb: '1E3A8A' } },
      alignment: { horizontal: 'center', vertical: 'center', wrapText: true },
      border: thinBorder
    },
    subHeader: {
      font: { name: 'Calibri', sz: 10, bold: true, color: { rgb: '1E293B' } },
      fill: { fgColor: { rgb: 'DBEAFE' } },
      alignment: { horizontal: 'center', vertical: 'center' },
      border: medNavyBorder
    },
    subHeaderOT: {
      font: { name: 'Calibri', sz: 10, bold: true, color: { rgb: '1D4ED8' } },
      fill: { fgColor: { rgb: 'BFDBFE' } },
      alignment: { horizontal: 'center', vertical: 'center' },
      border: medNavyBorder
    },
    dateCell: {
      font: { name: 'Calibri', sz: 10, bold: true, color: { rgb: '1E293B' } },
      fill: { fgColor: { rgb: 'F8FAFC' } },
      alignment: { horizontal: 'center', vertical: 'center' },
      border: thinBorder
    },
    dayCell: {
      font: { name: 'Calibri', sz: 10, color: { rgb: '334155' } },
      fill: { fgColor: { rgb: 'F8FAFC' } },
      alignment: { horizontal: 'center', vertical: 'center' },
      border: thinBorder
    },
    markCell: {
      font: { name: 'Calibri', sz: 10, bold: true, color: { rgb: '475569' } },
      fill: { fgColor: { rgb: 'F8FAFC' } },
      alignment: { horizontal: 'center', vertical: 'center' },
      border: thinBorder
    },
    timeCell: {
      font: { name: 'Calibri', sz: 10, color: { rgb: '0F172A' } },
      fill: { fgColor: { rgb: 'FFFFFF' } },
      alignment: { horizontal: 'center', vertical: 'center' },
      border: thinBorder
    },
    otCell: {
      font: { name: 'Calibri', sz: 10, bold: true, color: { rgb: '1D4ED8' } },
      fill: { fgColor: { rgb: 'EFF6FF' } },
      alignment: { horizontal: 'center', vertical: 'center' },
      border: thinBorder,
      numFmt: otNumFmt
    },
    absentCell: {
      font: { name: 'Calibri', sz: 10, bold: true, color: { rgb: 'DC2626' } },
      fill: { fgColor: { rgb: 'FEF2F2' } },
      alignment: { horizontal: 'center', vertical: 'center' },
      border: thinBorder
    },
    summarySectionTitle: {
      font: { name: 'Calibri', sz: 11, bold: true, color: { rgb: 'FFFFFF' } },
      fill: { fgColor: { rgb: '0F172A' } },
      alignment: { horizontal: 'left', vertical: 'center' },
      border: thinBorder
    },
    summaryLabel: {
      font: { name: 'Calibri', sz: 10, bold: true, color: { rgb: '1E293B' } },
      fill: { fgColor: { rgb: 'F1F5F9' } },
      alignment: { horizontal: 'left', vertical: 'center' },
      border: thinBorder
    },
    summaryValPresent: {
      font: { name: 'Calibri', sz: 10, bold: true, color: { rgb: '047857' } },
      fill: { fgColor: { rgb: 'ECFDF5' } },
      alignment: { horizontal: 'center', vertical: 'center' },
      border: thinBorder
    },
    summaryValAbsent: {
      font: { name: 'Calibri', sz: 10, bold: true, color: { rgb: 'DC2626' } },
      fill: { fgColor: { rgb: 'FEF2F2' } },
      alignment: { horizontal: 'center', vertical: 'center' },
      border: thinBorder
    },
    summaryValHoliday: {
      font: { name: 'Calibri', sz: 10, bold: true, color: { rgb: 'B45309' } },
      fill: { fgColor: { rgb: 'FFFBEB' } },
      alignment: { horizontal: 'center', vertical: 'center' },
      border: thinBorder
    },
    summaryValTotalOT: {
      font: { name: 'Calibri', sz: 11, bold: true, color: { rgb: 'FFFFFF' } },
      fill: { fgColor: { rgb: '1E3A8A' } },
      alignment: { horizontal: 'center', vertical: 'center' },
      border: thinBorder,
      numFmt: otNumFmt
    }
  };

  const aoa = [];
  const merges = [];
  const rowHeights = [];
  const formulaCells = new Map();

  const r0 = new Array(totalCols).fill('');
  r0[0] = 'Monthly Timesheets';
  r0[splitColIdx] = `Ks Electro Solutions — ${siteLabel}`;
  aoa.push(r0);
  merges.push({ s: { r: 0, c: 0 }, e: { r: 0, c: splitColIdx - 1 } });
  merges.push({ s: { r: 0, c: splitColIdx }, e: { r: 0, c: lastColIdx } });
  rowHeights.push({ hpt: 32 });

  const r1 = new Array(totalCols).fill('');
  r1[0] = 'Period';
  r1[1] = `${formatLongDateBanner(data.startDate)} - ${formatLongDateBanner(data.endDate)}`;
  aoa.push(r1);
  merges.push({ s: { r: 1, c: 1 }, e: { r: 1, c: lastColIdx } });
  rowHeights.push({ hpt: 22 });

  const r2 = new Array(totalCols).fill('');
  displayStaff.forEach((emp, idx) => {
    const cStart = 2 + idx * colsPerEmp;
    r2[cStart] = isSupervisorRole(emp.role) ? 'Supervisor' : 'Member';
    r2[cStart + 1] = emp.emp_code !== '-' ? `${emp.full_name} (${emp.emp_code})` : emp.full_name;
    merges.push({ s: { r: 2, c: cStart + 1 }, e: { r: 2, c: cStart + 2 } });
  });
  if (hasSiteTotalCol) r2[siteTotalColIdx] = 'TOTAL';
  aoa.push(r2);
  merges.push({ s: { r: 2, c: 0 }, e: { r: 2, c: 1 } });
  rowHeights.push({ hpt: 26 });

  const r3 = ['DATE', 'DAY'];
  displayStaff.forEach(() => {
    r3.push('FIRST IN', 'LAST OUT', 'OT');
  });
  if (hasSiteTotalCol) r3.push('SUMMARY');
  aoa.push(r3);
  rowHeights.push({ hpt: 22 });

  const dataStartRow = 4;
  const stats = {};
  displayStaff.forEach(emp => {
    stats[emp.id] = {
      fullDays: 0,
      halfDays: 0,
      absentDays: 0,
      totalOtMins: 0,
      totalWorkedMins: 0
    };
  });

  const rowMeta = ['title', 'meta', 'empHeader', 'subHeader'];

  data.allDates.forEach(dateStr => {
    const isSunday = isSundayDateStr(dateStr);
    const holidayTitle = siteHolidayMap.get(dateStr) || null;
    const isHoliday = Boolean(holidayTitle);
    const isFutureDate = dateStr > data.todayStr;

    const dayLabel = isHoliday
      ? `Holiday (${holidayTitle})`
      : isSunday
      ? 'Sunday'
      : getWeekdayName(dateStr);

    const row = [formatDisplayDateDDMMYYYY(dateStr), dayLabel];
    const cellFlags = ['date', 'day'];
    const rIdx = aoa.length;

    displayStaff.forEach((emp, empIdx) => {
      const empHolMap = !siteFilterId && emp.assigned_location_id
        ? buildHolidayMapForSite(data.holidays || [], emp.assigned_location_id)
        : siteHolidayMap;
      const empHolTitle = empHolMap.get(dateStr) || null;
      const empIsHol = Boolean(empHolTitle);

      const log = logLookup.get(`${emp.id}_${dateStr}`);
      const st = stats[emp.id];
      const otColIdx = 2 + empIdx * colsPerEmp + 2;

      if (log) {
        const isSunOrHol = isSunday || empIsHol;
        const dayOtMins = log.clock_out ? computeDayOvertimeMinutes(log, isSunOrHol) : 0;
        const workedMins = log.clock_out ? Math.max(0, log.total_minutes || 0) : 0;

        st.totalOtMins += dayOtMins;
        st.totalWorkedMins += workedMins;
        if (!isSunOrHol) {
          if (log.clock_out && isHalfDayWorked(log, false)) st.halfDays += 1;
          else st.fullDays += 1;
        }

        const inText = formatTime12Lower(log.clock_in);
        const outText = log.clock_out ? formatTime12Lower(log.clock_out) : 'Active';
        const frac = minutesToExcelDayFraction(dayOtMins);
        const otCellValue = forCsv ? formatDurationHHMM(dayOtMins) : frac;

        row.push(inText, outText, otCellValue);
        if (!forCsv) {
          formulaCells.set(`${rIdx}_${otColIdx}`, { v: frac, numFmt: otNumFmt });
        }
        cellFlags.push('time', 'time', 'ot');
      } else if (empIsHol) {
        row.push('Holiday', 'Holiday', '-');
        cellFlags.push('mark', 'mark', 'mark');
      } else if (isSunday) {
        row.push('Sunday', 'Sunday', '-');
        cellFlags.push('mark', 'mark', 'mark');
      } else if (isFutureDate || emp.id === 'none') {
        row.push('-', '-', '-');
        cellFlags.push('future', 'future', 'future');
      } else {
        st.absentDays += 1;
        row.push('Leave', 'Leave', '-');
        cellFlags.push('absent', 'absent', 'mark');
      }
    });

    if (hasSiteTotalCol) {
      row.push('');
      cellFlags.push('day');
    }

    aoa.push(row);
    rowHeights.push({ hpt: 20 });
    rowMeta.push({ type: 'dataRow', cellFlags });
  });

  const dataEndRow = aoa.length - 1;

  aoa.push(new Array(totalCols).fill(''));
  rowHeights.push({ hpt: 12 });
  rowMeta.push('spacer');

  const sumHdrRow = new Array(totalCols).fill('');
  sumHdrRow[0] = `ATTENDANCE & TOTAL OT SUMMARY (${siteLabel.toUpperCase()})`;
  const sumHdrIdx = aoa.length;
  aoa.push(sumHdrRow);
  merges.push({ s: { r: sumHdrIdx, c: 0 }, e: { r: sumHdrIdx, c: lastColIdx } });
  rowHeights.push({ hpt: 24 });
  rowMeta.push('summaryHeader');

  function addSummaryMetricRow(label, styleKey, valueFn, formulaFn = null, siteTotalFn = null) {
    const r = new Array(totalCols).fill('');
    r[0] = label;
    const rIdx = aoa.length;
    merges.push({ s: { r: rIdx, c: 0 }, e: { r: rIdx, c: 1 } });

    displayStaff.forEach((emp, idx) => {
      const cStart = 2 + idx * colsPerEmp;
      const val = valueFn(stats[emp.id], emp, idx);
      r[cStart] = val;
      merges.push({ s: { r: rIdx, c: cStart }, e: { r: rIdx, c: cStart + colsPerEmp - 1 } });

      if (formulaFn) {
        const fInfo = formulaFn(stats[emp.id], emp, idx);
        if (fInfo) {
          formulaCells.set(`${rIdx}_${cStart}`, {
            f: fInfo.f,
            v: fInfo.v,
            numFmt: fInfo.numFmt || otNumFmt
          });
        }
      }
    });

    if (hasSiteTotalCol && siteTotalFn) {
      const totalVal = siteTotalFn(stats, displayStaff);
      r[siteTotalColIdx] = totalVal;
      if (!forCsv && styleKey === 'summaryValTotalOT') {
        formulaCells.set(`${rIdx}_${siteTotalColIdx}`, { v: totalVal, numFmt: otNumFmt });
      }
    }

    aoa.push(r);
    rowHeights.push({ hpt: 22 });
    rowMeta.push({ type: 'summaryRow', styleKey });
  }

  addSummaryMetricRow(
    'Total Present Days',
    'summaryValPresent',
    st => st.fullDays + st.halfDays * 0.5,
    null,
    stMap => Object.values(stMap).reduce((acc, s) => acc + s.fullDays + s.halfDays * 0.5, 0)
  );
  addSummaryMetricRow(
    'Leave Days',
    'summaryValAbsent',
    st => st.absentDays,
    null,
    stMap => Object.values(stMap).reduce((acc, s) => acc + s.absentDays, 0)
  );
  addSummaryMetricRow('Sundays', 'summaryValHoliday', () => data.sundayCount, null, () => data.sundayCount);
  addSummaryMetricRow(
    'Holidays',
    'summaryValHoliday',
    (_st, emp) => {
      if (!siteFilterId && emp.assigned_location_id) {
        return buildHolidayMapForSite(data.holidays || [], emp.assigned_location_id).size;
      }
      return siteHolidayCount;
    },
    null,
    (_stMap, staffList) => {
      if (!siteFilterId) {
        return staffList.reduce(
          (acc, emp) => acc + (emp.id === 'none' ? 0 : buildHolidayMapForSite(data.holidays || [], emp.assigned_location_id).size),
          0
        );
      }
      return siteHolidayCount;
    }
  );
  addSummaryMetricRow(
    'Total OT',
    'summaryValTotalOT',
    st => (forCsv ? formatDurationHHMM(st.totalOtMins) : minutesToExcelDayFraction(st.totalOtMins)),
    forCsv
      ? null
      : (st, _emp, idx) => {
          const otColIdx = 2 + idx * colsPerEmp + 2;
          const colLetter = XLSX.utils.encode_col(otColIdx);
          const r1Excel = dataStartRow + 1;
          const r2Excel = dataEndRow + 1;
          return {
            f: `SUM(${colLetter}${r1Excel}:${colLetter}${r2Excel})`,
            v: minutesToExcelDayFraction(st.totalOtMins),
            numFmt: otNumFmt
          };
        },
    stMap => {
      const sumOt = Object.values(stMap).reduce((acc, s) => acc + (s.totalOtMins || 0), 0);
      return forCsv ? formatDurationHHMM(sumOt) : minutesToExcelDayFraction(sumOt);
    }
  );
  addSummaryMetricRow(
    'Total Worked Hours',
    'summaryValPresent',
    st => formatDurationHHMM(st.totalWorkedMins),
    null,
    stMap => formatDurationHHMM(Object.values(stMap).reduce((acc, s) => acc + (s.totalWorkedMins || 0), 0))
  );

  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws['!merges'] = merges;
  ws['!rows'] = rowHeights;

  ws['!views'] = [{ state: 'frozen', xSplit: 2, ySplit: 4, topLeftCell: 'C5', activeCell: 'C5' }];
  ws['!pageSetup'] = { orientation: 'landscape', paperSize: 9, fitToWidth: 1, fitToHeight: 0 };
  ws['!sheetViews'] = [{ showGridLines: true }];

  const cols = [{ wch: 14 }, { wch: 22 }];
  displayStaff.forEach(() => {
    cols.push({ wch: 13 }, { wch: 15 }, { wch: 11 });
  });
  if (hasSiteTotalCol) cols.push({ wch: 15 });
  ws['!cols'] = cols;

  for (let r = 0; r < aoa.length; r++) {
    const meta = rowMeta[r];
    if (meta === 'spacer') continue;

    for (let c = 0; c < totalCols; c++) {
      const addr = XLSX.utils.encode_cell({ r, c });
      if (!ws[addr]) ws[addr] = { t: 's', v: '' };

      const fCell = formulaCells.get(`${r}_${c}`);
      if (fCell) {
        ws[addr].t = 'n';
        ws[addr].v = fCell.v;
        if (fCell.f) ws[addr].f = fCell.f;
        if (fCell.numFmt) ws[addr].z = fCell.numFmt;
      }

      if (meta === 'title') {
        ws[addr].s = c < splitColIdx ? styles.titleLeft : styles.titleRight;
      } else if (meta === 'meta') {
        ws[addr].s = c === 0 ? styles.metaLabel : styles.metaValue;
      } else if (meta === 'empHeader') {
        if (c < 2) ws[addr].s = styles.metaLabel;
        else if (hasSiteTotalCol && c === siteTotalColIdx) ws[addr].s = styles.empHeader;
        else {
          const offset = (c - 2) % colsPerEmp;
          ws[addr].s = offset === 0 ? styles.memberTag : styles.empHeader;
        }
      } else if (meta === 'subHeader') {
        if (c < 2) ws[addr].s = styles.subHeader;
        else if (hasSiteTotalCol && c === siteTotalColIdx) ws[addr].s = styles.subHeaderOT;
        else {
          const offset = (c - 2) % colsPerEmp;
          ws[addr].s = offset === 2 ? styles.subHeaderOT : styles.subHeader;
        }
      } else if (meta === 'summaryHeader') {
        ws[addr].s = styles.summarySectionTitle;
      } else if (meta && meta.type === 'summaryRow') {
        ws[addr].s = c < 2 ? styles.summaryLabel : styles[meta.styleKey];
      } else if (meta && meta.type === 'dataRow') {
        const flag = meta.cellFlags[c];
        if (flag === 'date') ws[addr].s = styles.dateCell;
        else if (flag === 'day') ws[addr].s = styles.dayCell;
        else if (flag === 'mark') ws[addr].s = styles.markCell;
        else if (flag === 'absent') ws[addr].s = styles.absentCell;
        else if (flag === 'ot') ws[addr].s = styles.otCell;
        else ws[addr].s = styles.timeCell;
      }
    }
  }

  return { ws, aoa };
}

function buildEmployeePayrollSummarySheet(data) {
  const otNumFmt = '[h]"h":mm"m"';
  const headers = [
    'Emp Code',
    'Employee Name',
    'Role',
    'Assigned Site',
    'Full Days',
    'Half Days',
    'Total Present Days',
    'Leave Days',
    'Sundays',
    'Holidays',
    'Total OT',
    'Total Worked Hours'
  ];

  const thinBorder = {
    top: { style: 'thin', color: { rgb: 'CBD5E1' } },
    bottom: { style: 'thin', color: { rgb: 'CBD5E1' } },
    left: { style: 'thin', color: { rgb: 'CBD5E1' } },
    right: { style: 'thin', color: { rgb: 'CBD5E1' } }
  };
  const totalBorder = {
    top: { style: 'medium', color: { rgb: '0F172A' } },
    bottom: { style: 'double', color: { rgb: '0F172A' } },
    left: { style: 'thin', color: { rgb: '94A3B8' } },
    right: { style: 'thin', color: { rgb: '94A3B8' } }
  };

  const styles = {
    bannerTitle: {
      font: { name: 'Calibri', sz: 15, bold: true, color: { rgb: 'FFFFFF' } },
      fill: { fgColor: { rgb: '0F172A' } },
      alignment: { horizontal: 'left', vertical: 'center' },
      border: thinBorder
    },
    subBanner: {
      font: { name: 'Calibri', sz: 10, italic: true, color: { rgb: '1E293B' } },
      fill: { fgColor: { rgb: 'E2E8F0' } },
      alignment: { horizontal: 'left', vertical: 'center' },
      border: thinBorder
    },
    tableHeader: {
      font: { name: 'Calibri', sz: 11, bold: true, color: { rgb: 'FFFFFF' } },
      fill: { fgColor: { rgb: '1E3A8A' } },
      alignment: { horizontal: 'center', vertical: 'center', wrapText: true },
      border: thinBorder
    },
    textLeft: even => ({
      font: { name: 'Calibri', sz: 10, bold: false, color: { rgb: '0F172A' } },
      fill: { fgColor: { rgb: even ? 'F8FAFC' : 'FFFFFF' } },
      alignment: { horizontal: 'left', vertical: 'center' },
      border: thinBorder
    }),
    textBoldLeft: even => ({
      font: { name: 'Calibri', sz: 10, bold: true, color: { rgb: '0F172A' } },
      fill: { fgColor: { rgb: even ? 'F8FAFC' : 'FFFFFF' } },
      alignment: { horizontal: 'left', vertical: 'center' },
      border: thinBorder
    }),
    numCenter: even => ({
      font: { name: 'Calibri', sz: 10, bold: false, color: { rgb: '1E293B' } },
      fill: { fgColor: { rgb: even ? 'F8FAFC' : 'FFFFFF' } },
      alignment: { horizontal: 'center', vertical: 'center' },
      border: thinBorder
    }),
    presentBold: even => ({
      font: { name: 'Calibri', sz: 10, bold: true, color: { rgb: '047857' } },
      fill: { fgColor: { rgb: even ? 'D1FAE5' : 'ECFDF5' } },
      alignment: { horizontal: 'center', vertical: 'center' },
      border: thinBorder
    }),
    leaveBold: even => ({
      font: { name: 'Calibri', sz: 10, bold: true, color: { rgb: 'B91C1C' } },
      fill: { fgColor: { rgb: even ? 'FEE2E2' : 'FEF2F2' } },
      alignment: { horizontal: 'center', vertical: 'center' },
      border: thinBorder
    }),
    otHighlight: even => ({
      font: { name: 'Calibri', sz: 10, bold: true, color: { rgb: '1D4ED8' } },
      fill: { fgColor: { rgb: even ? 'DBEAFE' : 'EFF6FF' } },
      alignment: { horizontal: 'center', vertical: 'center' },
      border: thinBorder,
      numFmt: otNumFmt
    }),
    totalRowLabel: {
      font: { name: 'Calibri', sz: 11, bold: true, color: { rgb: '0F172A' } },
      fill: { fgColor: { rgb: 'E2E8F0' } },
      alignment: { horizontal: 'left', vertical: 'center' },
      border: totalBorder
    },
    totalRowNum: {
      font: { name: 'Calibri', sz: 11, bold: true, color: { rgb: '0F172A' } },
      fill: { fgColor: { rgb: 'E2E8F0' } },
      alignment: { horizontal: 'center', vertical: 'center' },
      border: totalBorder
    },
    totalRowPresent: {
      font: { name: 'Calibri', sz: 11, bold: true, color: { rgb: '047857' } },
      fill: { fgColor: { rgb: 'D1FAE5' } },
      alignment: { horizontal: 'center', vertical: 'center' },
      border: totalBorder
    },
    totalRowLeave: {
      font: { name: 'Calibri', sz: 11, bold: true, color: { rgb: 'B91C1C' } },
      fill: { fgColor: { rgb: 'FEE2E2' } },
      alignment: { horizontal: 'center', vertical: 'center' },
      border: totalBorder
    },
    totalRowOT: {
      font: { name: 'Calibri', sz: 11, bold: true, color: { rgb: 'FFFFFF' } },
      fill: { fgColor: { rgb: '1E3A8A' } },
      alignment: { horizontal: 'center', vertical: 'center' },
      border: totalBorder,
      numFmt: otNumFmt
    }
  };

  const logLookup = new Map();
  data.logs.forEach(l => {
    logLookup.set(`${l.employee_id}_${l.work_date}`, l);
  });

  const lastCol = headers.length - 1;
  const rows = [
    new Array(headers.length).fill(''),
    new Array(headers.length).fill(''),
    headers
  ];
  rows[0][0] = 'PAYROLL SUMMARY — KS ELECTRO SOLUTIONS';
  rows[1][0] = `Period: ${formatLongDateBanner(data.startDate)} to ${formatLongDateBanner(data.endDate)}  |  Timezone: IST`;

  const dataStartRowIdx = 3;
  let sumFull = 0;
  let sumHalf = 0;
  let sumPresent = 0;
  let sumLeave = 0;
  let sumSundays = 0;
  let sumHolidays = 0;
  let sumOtMins = 0;
  let sumWorkedMins = 0;

  data.staff.forEach(emp => {
    const empHolMap = buildHolidayMapForSite(data.holidays || [], emp.assigned_location_id || null);
    const empHolidayCount = empHolMap.size;

    let fullDays = 0;
    let halfDays = 0;
    let leaveDays = 0;
    let totalOtMins = 0;
    let totalWorkedMins = 0;

    data.allDates.forEach(dateStr => {
      const isSunday = isSundayDateStr(dateStr);
      const isHoliday = empHolMap.has(dateStr);
      const log = logLookup.get(`${emp.id}_${dateStr}`);

      if (log) {
        const isSunOrHol = isSunday || isHoliday;
        totalOtMins += log.clock_out ? computeDayOvertimeMinutes(log, isSunOrHol) : 0;
        totalWorkedMins += log.clock_out ? Math.max(0, log.total_minutes || 0) : 0;
        if (!isSunOrHol) {
          if (log.clock_out && isHalfDayWorked(log, false)) halfDays += 1;
          else fullDays += 1;
        }
      } else if (!isSunday && !isHoliday && dateStr <= data.todayStr) {
        leaveDays += 1;
      }
    });

    const presentScore = fullDays + halfDays * 0.5;
    sumFull += fullDays;
    sumHalf += halfDays;
    sumPresent += presentScore;
    sumLeave += leaveDays;
    sumSundays += data.sundayCount;
    sumHolidays += empHolidayCount;
    sumOtMins += totalOtMins;
    sumWorkedMins += totalWorkedMins;

    rows.push([
      emp.emp_code,
      emp.full_name,
      getRoleLabel(emp.role),
      emp.locations?.name || 'Unassigned',
      fullDays,
      halfDays,
      presentScore,
      leaveDays,
      data.sundayCount,
      empHolidayCount,
      minutesToExcelDayFraction(totalOtMins),
      formatDurationHHMM(totalWorkedMins)
    ]);
  });

  const dataEndRowIdx = rows.length - 1;
  const totalRowIdx = rows.length;
  rows.push([
    'TOTAL',
    `${data.staff.length} Staff Member(s)`,
    '',
    '',
    sumFull,
    sumHalf,
    sumPresent,
    sumLeave,
    sumSundays,
    sumHolidays,
    minutesToExcelDayFraction(sumOtMins),
    formatDurationHHMM(sumWorkedMins)
  ]);

  const ws = XLSX.utils.aoa_to_sheet(rows);
  ws['!merges'] = [
    { s: { r: 0, c: 0 }, e: { r: 0, c: lastCol } },
    { s: { r: 1, c: 0 }, e: { r: 1, c: lastCol } },
    { s: { r: totalRowIdx, c: 1 }, e: { r: totalRowIdx, c: 3 } }
  ];
  ws['!rows'] = [
    { hpt: 28 },
    { hpt: 20 },
    { hpt: 26 },
    ...data.staff.map(() => ({ hpt: 20 })),
    { hpt: 24 }
  ];
  ws['!views'] = [{ state: 'frozen', xSplit: 2, ySplit: 3, topLeftCell: 'C4', activeCell: 'C4' }];
  ws['!pageSetup'] = { orientation: 'landscape', paperSize: 9, fitToWidth: 1, fitToHeight: 0 };
  ws['!sheetViews'] = [{ showGridLines: true }];
  ws['!cols'] = [
    { wch: 13 },
    { wch: 24 },
    { wch: 18 },
    { wch: 20 },
    { wch: 12 },
    { wch: 12 },
    { wch: 18 },
    { wch: 13 },
    { wch: 11 },
    { wch: 11 },
    { wch: 14 },
    { wch: 18 }
  ];

  const r1Excel = dataStartRowIdx + 1;
  const r2Excel = dataEndRowIdx + 1;

  for (let r = 0; r < rows.length; r++) {
    for (let c = 0; c < headers.length; c++) {
      const addr = XLSX.utils.encode_cell({ r, c });
      if (!ws[addr]) ws[addr] = { t: 's', v: '' };

      if (r === 0) {
        ws[addr].s = styles.bannerTitle;
      } else if (r === 1) {
        ws[addr].s = styles.subBanner;
      } else if (r === 2) {
        ws[addr].s = styles.tableHeader;
      } else if (r === totalRowIdx) {
        if (c >= 4 && c <= 10 && dataEndRowIdx >= dataStartRowIdx) {
          const colLetter = XLSX.utils.encode_col(c);
          ws[addr].t = 'n';
          ws[addr].f = `SUM(${colLetter}${r1Excel}:${colLetter}${r2Excel})`;
        }
        if (c === 6) ws[addr].s = styles.totalRowPresent;
        else if (c === 7) ws[addr].s = styles.totalRowLeave;
        else if (c === 10) {
          ws[addr].z = otNumFmt;
          ws[addr].s = styles.totalRowOT;
        } else if (c <= 3) ws[addr].s = styles.totalRowLabel;
        else ws[addr].s = styles.totalRowNum;
      } else {
        const even = (r - 3) % 2 === 1;
        if (c === 10) {
          ws[addr].t = 'n';
          ws[addr].z = otNumFmt;
          ws[addr].s = styles.otHighlight(even);
        } else if (c === 6) {
          ws[addr].s = styles.presentBold(even);
        } else if (c === 7) {
          ws[addr].s = styles.leaveBold(even);
        } else if (c === 0 || c === 1) {
          ws[addr].s = styles.textBoldLeft(even);
        } else if (c === 2 || c === 3) {
          ws[addr].s = styles.textLeft(even);
        } else {
          ws[addr].s = styles.numCenter(even);
        }
      }
    }
  }

  return ws;
}

function makeUniqueSheetName(rawName, usedNames) {
  const cleaned = String(rawName || 'Site')
    .replace(/[\\/?*[\]:]/g, ' ')
    .trim()
    .slice(0, 28) || 'Site';
  let candidate = cleaned;
  let counter = 2;
  while (usedNames.has(candidate.toLowerCase())) {
    const suffix = ` ${counter}`;
    candidate = `${cleaned.slice(0, 31 - suffix.length)}${suffix}`;
    counter += 1;
  }
  usedNames.add(candidate.toLowerCase());
  return candidate;
}

async function exportSiteWorkbook() {
  if (typeof XLSX === 'undefined') {
    return alert('Excel library still loading. Please check internet connection and try again.');
  }

  const data = await gatherReportData();
  if (!data) return;

  const wb = XLSX.utils.book_new();
  const usedNames = new Set();

  const summarySheet = buildEmployeePayrollSummarySheet(data);
  XLSX.utils.book_append_sheet(wb, summarySheet, makeUniqueSheetName('Payroll Summary', usedNames));

  const { ws: allSitesSheet } = buildStyledMatrixSheet(data, null, 'All Sites', { forCsv: false });
  XLSX.utils.book_append_sheet(wb, allSitesSheet, makeUniqueSheetName('All Sites', usedNames));

  (data.sites || []).forEach(site => {
    const { ws } = buildStyledMatrixSheet(data, site.id, site.name, { forCsv: false });
    XLSX.utils.book_append_sheet(wb, ws, makeUniqueSheetName(site.name, usedNames));
  });

  const unassignedStaff = data.staff.filter(e => !e.assigned_location_id);
  if (unassignedStaff.length > 0) {
    const unassignedData = { ...data, staff: unassignedStaff };
    const { ws } = buildStyledMatrixSheet(unassignedData, null, 'Unassigned Site', { forCsv: false });
    XLSX.utils.book_append_sheet(wb, ws, makeUniqueSheetName('Unassigned', usedNames));
  }

  const fileName = `KS_Attendance_Timesheet_${data.startDate}_to_${data.endDate}.xlsx`;
  XLSX.writeFile(wb, fileName);
}

function csvCell(val) {
  const str = String(val ?? '');
  if (str.includes(',') || str.includes('"') || str.includes('\n')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

async function exportCSV() {
  const data = await gatherReportData();
  if (!data) return;

  const { aoa } = buildStyledMatrixSheet(data, null, 'All Sites', { forCsv: true });
  const csvContent = '\uFEFF' + aoa.map(row => row.map(csvCell).join(',')).join('\r\n');

  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `KS_Attendance_Timesheet_${data.startDate}_to_${data.endDate}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
