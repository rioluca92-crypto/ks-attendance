// === REPLACE WITH YOUR SUPABASE CREDENTIALS ===
const SUPABASE_URL = 'https://uqrzeslpnuylhtntbkrq.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_B9di6WIsE9MWG8x2k7ndrg_L8kPztze';
const db = supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

const IST_TZ = 'Asia/Kolkata';
const MAX_EARLY_LATE_MINS = 60; // Strict maximum: 1 hour early or late clock-in

// Register PWA Service Worker
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js');
}

let currentUser = null;
let currentLocation = null;
let liveCoords = null;
let capturedBlob = null;
let mediaStream = null;
let gpsReadings = [];
let pendingPunchType = null;

let empMap = null;
let empUserMarker = null;
let empSiteCircle = null;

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

function getAutoClockOutTime(loc) {
  return loc?.auto_clock_out || loc?.shift_end || '20:00:00';
}

// Validates Clock In within ±1 hour (or configured window capped at 60m) of shift_start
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

// Splits worked minutes into Regular vs Overtime (Post-Shift, Sunday, or Holiday)
function splitRegularAndOvertimeMinutes(log, isSundayOrHoliday) {
  const totalMins = Math.max(0, Math.round(log.total_minutes || 0));
  if (!log.clock_in || !log.clock_out) {
    return { regularMins: 0, overtimeMins: 0, postShiftOtMins: 0, restHolidayOtMins: 0 };
  }

  // Sundays and official holidays count 100% as overtime
  if (isSundayOrHoliday || String(log.status || '').startsWith('Overtime')) {
    return {
      regularMins: 0,
      overtimeMins: totalMins,
      postShiftOtMins: 0,
      restHolidayOtMins: totalMins
    };
  }

  const shiftEndStr = log.locations?.shift_end || currentLocation?.shift_end;
  if (!shiftEndStr || !log.work_date) {
    return { regularMins: totalMins, overtimeMins: 0, postShiftOtMins: 0, restHolidayOtMins: 0 };
  }

  const inMs = new Date(log.clock_in).getTime();
  const outMs = new Date(log.clock_out).getTime();
  const shiftEndMs = new Date(buildISTTimestamp(log.work_date, shiftEndStr)).getTime();

  if (outMs <= shiftEndMs) {
    return { regularMins: totalMins, overtimeMins: 0, postShiftOtMins: 0, restHolidayOtMins: 0 };
  }

  const postShiftMs = Math.max(0, outMs - Math.max(inMs, shiftEndMs));
  const postShiftOtMins = Math.min(totalMins, Math.round(postShiftMs / 60000));
  const regularMins = Math.max(0, totalMins - postShiftOtMins);

  return {
    regularMins,
    overtimeMins: postShiftOtMins,
    postShiftOtMins,
    restHolidayOtMins: 0
  };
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

// === AUTOMATIC CLOCK-OUT ENGINE (USES ADMIN 24h auto_clock_out) ===
async function runAutoClockOutCheck() {
  try {
    const now = new Date();
    const todayIST = getISTDateString(now);

    const { data: openLogs, error } = await db
      .from('attendance_logs')
      .select('*, locations(shift_end, auto_clock_out)')
      .is('clock_out', null);

    if (error || !openLogs || openLogs.length === 0) return;

    for (const log of openLogs) {
      const autoOutTime = getAutoClockOutTime(log.locations);
      const autoOutIso = buildISTTimestamp(log.work_date, autoOutTime);
      const autoOutMs = new Date(autoOutIso).getTime();

      if (now.getTime() >= autoOutMs || log.work_date < todayIST) {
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
  if (currentUser) runAutoClockOutCheck();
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
  currentLocation = data.locations;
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
  const saved = localStorage.getItem('ks_user');
  if (saved) {
    currentUser = JSON.parse(saved);
    currentLocation = currentUser.locations;
    initApp();
  }
};

async function initApp() {
  document.getElementById('loginView').classList.add('hidden');
  document.getElementById('logoutBtn').classList.remove('hidden');

  await runAutoClockOutCheck();

  if (currentUser.role === 'admin') {
    document.getElementById('adminView').classList.remove('hidden');
    loadAdminDashboard();
  } else if (currentUser.role === 'supervisor') {
    document.getElementById('supView').classList.remove('hidden');
    loadSupervisorDashboard();
  } else {
    document.getElementById('empView').classList.remove('hidden');
    loadEmployeeDashboard();
  }
}

// === ANTI-MOCK GPS & MAP GEOFENCING ENGINE ===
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
    siteEl.innerText = 'No Site Assigned';
    badgeEl.className = 'text-[11px] font-extrabold tracking-wide uppercase text-amber-600';
    badgeEl.innerText = 'UNASSIGNED SITE';
    distEl.innerText = `GPS accuracy: ±${Math.round(accuracy)}m`;
    return;
  }

  siteEl.innerText = currentLocation.name;
  const dist = Math.round(
    haversineMeters(latitude, longitude, currentLocation.latitude, currentLocation.longitude)
  );
  const allowed = currentLocation.radius_meters;

  if (dist <= allowed) {
    badgeEl.className = 'text-[11px] font-extrabold tracking-wide uppercase text-emerald-600';
    badgeEl.innerText = 'AUTHORISED LOCATION';
    distEl.className = 'text-[11px] text-emerald-700 font-medium mt-0.5';
    distEl.innerText = `Inside zone: ${dist}m away (Max ${allowed}m)`;
  } else {
    badgeEl.className = 'text-[11px] font-extrabold tracking-wide uppercase text-rose-600';
    badgeEl.innerText = 'UNAUTHORISED LOCATION';
    distEl.className = 'text-[11px] text-rose-600 font-medium mt-0.5';
    distEl.innerText = `${dist}m away from ${currentLocation.name} (Must be within ${allowed}m)`;
  }
}

function refreshGPS() {
  const statusEl = document.getElementById('gpsStatus');
  if (statusEl) statusEl.innerText = 'Verifying live GPS...';

  if (!navigator.geolocation) {
    if (statusEl) statusEl.innerText = 'GPS not supported.';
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
          return;
        }
      }

      gpsReadings.push({ lat: latitude, lng: longitude, time: Date.now() });
      liveCoords = { latitude, longitude, accuracy };

      if (statusEl) {
        statusEl.className = 'text-[10px] text-emerald-400 truncate';
        statusEl.innerText = `✓ Live GPS (±${Math.round(accuracy)}m)`;
      }
      updateEmployeeGeofenceCard(latitude, longitude, accuracy);
    },
    () => {
      if (statusEl) {
        statusEl.className = 'text-[10px] text-red-400 truncate';
        statusEl.innerText = 'Enable High Accuracy GPS';
      }
    },
    { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 }
  );
}

// === EMPLOYEE DRAWERS & LIVE SELFIE (REQUIRED FOR CLOCK IN & CLOCK OUT) ===
function toggleEmpDrawer(id) {
  const target = document.getElementById(id);
  const willOpen = target?.classList.contains('hidden');
  closeEmpDrawers();
  if (willOpen && target) target.classList.remove('hidden');
}

function closeEmpDrawers() {
  ['drawerSelfie', 'drawerDetails'].forEach(id => {
    document.getElementById(id)?.classList.add('hidden');
  });
}

function openSelfieDrawer(punchType) {
  pendingPunchType = punchType;
  const titleEl = document.getElementById('selfieDrawerTitle');
  const confirmBtn = document.getElementById('confirmSelfiePunchBtn');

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
  document.getElementById('drawerSelfie').classList.remove('hidden');
}

function showPunchToast(text) {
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
  } catch (e) {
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

// === EMPLOYEE DASHBOARD & PUNCH ===
async function loadEmployeeDashboard() {
  const today = getISTDateString();
  document.getElementById('empName').innerText = `${currentUser.full_name} (${currentUser.emp_code})`;
  document.getElementById('empNameShort').innerText = `${currentUser.full_name} (${currentUser.emp_code})`;

  if (currentLocation) {
    const autoOutStr = getAutoClockOutTime(currentLocation).slice(0, 5);
    document.getElementById('empSiteInfo').innerText =
      `Site: ${currentLocation.name} | Shift: ${formatShiftTime12(currentLocation.shift_start)}–${formatShiftTime12(currentLocation.shift_end)} | Auto-Out: ${formatShiftTime12(autoOutStr)} (${autoOutStr} 24h)`;
  }

  initEmployeeMap();
  refreshGPS();

  const [{ data: holToday }, { data: log }, { data: lastOutLog }] = await Promise.all([
    db.from('holidays').select('*').eq('holiday_date', today).maybeSingle(),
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

  const isRestDay = isSundayDateStr(today);
  const dayPill = document.getElementById('dayTypePill');
  if (holToday) {
    dayPill.innerText = `Holiday (${holToday.title})`;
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

  if (log) {
    if (log.clock_out) {
      document.getElementById('todayStatusBadge').innerText =
        `Completed (${formatDurationHHMM(log.total_minutes)}) • ${log.status}`;
      inBtn.classList.add('hidden');
      outBtn.classList.remove('hidden');
      outBtn.disabled = true;
    } else if (log.clock_in) {
      document.getElementById('todayStatusBadge').innerText =
        `In: ${formatISTTime12(log.clock_in)} (${log.status})`;
      inBtn.classList.add('hidden');
      outBtn.classList.remove('hidden');
      outBtn.disabled = false;
    }
  } else {
    document.getElementById('todayStatusBadge').innerText = 'Not Punched';
    inBtn.classList.remove('hidden');
    inBtn.disabled = false;
    outBtn.classList.add('hidden');
  }

  const monthStart = today.slice(0, 7) + '-01';
  const [{ data: monthLogs }, { data: monthHolidays }] = await Promise.all([
    db.from('attendance_logs').select('*').eq('employee_id', currentUser.id).gte('work_date', monthStart),
    db.from('holidays').select('holiday_date').gte('holiday_date', monthStart)
  ]);

  const holidaySet = new Set((monthHolidays || []).map(h => h.holiday_date));

  if (monthLogs) {
    document.getElementById('myPresentCount').innerText = monthLogs.length;
    let totalMins = 0;
    let overtimeMins = 0;

    monthLogs.forEach(l => {
      totalMins += l.total_minutes || 0;
      const isSunOrHol = isSundayDateStr(l.work_date) || holidaySet.has(l.work_date);
      const split = splitRegularAndOvertimeMinutes(l, isSunOrHol);
      overtimeMins += split.overtimeMins;
    });

    document.getElementById('myOvertimeCount').innerText = formatDurationHHMM(overtimeMins);
    document.getElementById('myHoursCount').innerText = formatDurationHHMM(totalMins);
  }
}

function initiatePunch(type) {
  if (!liveCoords) {
    showPunchToast('❌ Valid live GPS lock required.');
    refreshGPS();
    return;
  }
  if (currentLocation) {
    const dist = haversineMeters(
      liveCoords.latitude,
      liveCoords.longitude,
      currentLocation.latitude,
      currentLocation.longitude
    );
    if (dist > currentLocation.radius_meters) {
      showPunchToast(
        `❌ You are ${Math.round(dist)}m away. Move inside the ${currentLocation.radius_meters}m site zone.`
      );
      return;
    }
  }

  // Enforce ±1-hour clock-in window on regular working days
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
  if (!liveCoords) {
    showPunchToast('❌ Valid live GPS lock required.');
    refreshGPS();
    return;
  }
  if (currentLocation) {
    const dist = haversineMeters(
      liveCoords.latitude,
      liveCoords.longitude,
      currentLocation.latitude,
      currentLocation.longitude
    );
    if (dist > currentLocation.radius_meters) {
      showPunchToast(
        `❌ You are ${Math.round(dist)}m away. Move inside the ${currentLocation.radius_meters}m site zone.`
      );
      return;
    }
  }
  if (!capturedBlob) {
    initiatePunch(type);
    return;
  }

  const today = getISTDateString();
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  if (type === 'IN') {
    const [{ data: holToday }, { data: existing }] = await Promise.all([
      db.from('holidays').select('title').eq('holiday_date', today).maybeSingle(),
      db.from('attendance_logs').select('id').eq('employee_id', currentUser.id).eq('work_date', today).maybeSingle()
    ]);

    if (existing) {
      showPunchToast('⚠️ You have already clocked in today.');
      loadEmployeeDashboard();
      return;
    }

    let status = 'Present';
    if (holToday) {
      status = `Overtime (Holiday: ${holToday.title})`;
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
      loadEmployeeDashboard();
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

    if (currentLocation?.shift_end && !String(finalStatus).startsWith('Overtime')) {
      const shiftEndMs = new Date(buildISTTimestamp(today, currentLocation.shift_end)).getTime();
      if (nowMs > shiftEndMs && !finalStatus.includes('Post-Shift OT')) {
        finalStatus = `${finalStatus} + Post-Shift OT`;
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
      loadEmployeeDashboard();
    }
  }
}

// === SUPERVISOR DASHBOARD & MANUAL ATTENDANCE (SITE-SCOPED) ===
async function loadSupervisorDashboard() {
  document.getElementById('supName').innerText = `${currentUser.full_name} (${currentUser.emp_code})`;
  document.getElementById('supSiteInfo').innerText =
    `Site: ${currentLocation?.name || 'All Assigned Sites'}`;

  const today = getISTDateString();

  let staffQuery = db
    .from('employees')
    .select('id, emp_code, full_name, assigned_location_id, locations(name)')
    .eq('role', 'employee')
    .eq('is_active', true);

  if (currentUser.assigned_location_id) {
    staffQuery = staffQuery.eq('assigned_location_id', currentUser.assigned_location_id);
  }

  let logsQuery = db
    .from('attendance_logs')
    .select('*, employees(full_name, emp_code), locations(name)')
    .eq('work_date', today);

  if (currentUser.assigned_location_id) {
    logsQuery = logsQuery.eq('location_id', currentUser.assigned_location_id);
  }

  const [{ data: staff }, { data: logs }] = await Promise.all([staffQuery, logsQuery]);

  const empSelect = document.getElementById('supEmpSelect');
  empSelect.innerHTML =
    (staff || [])
      .map(e => `<option value="${e.id}" data-loc="${e.assigned_location_id || ''}">${e.full_name} (${e.emp_code})</option>`)
      .join('') || '<option value="">No employees assigned to this site</option>';

  document.getElementById('supLogsList').innerHTML =
    (logs || [])
      .map(
        l => `
      <div class="bg-slate-800 p-3 rounded-xl border border-slate-700 text-xs flex justify-between items-center gap-2">
        <div>
          <p class="font-bold text-white">${l.employees?.full_name} (${l.employees?.emp_code})</p>
          <p class="text-slate-400">
            In: ${formatISTTime12(l.clock_in)}
            ${l.clock_out ? ` • Out: ${formatISTTime12(l.clock_out)} (${formatDurationHHMM(l.total_minutes)})` : ''}
          </p>
        </div>
        <span class="px-2 py-0.5 rounded bg-purple-500/20 text-purple-300 font-medium shrink-0">${l.status}</span>
      </div>
    `
      )
      .join('') || '<p class="text-xs text-slate-400">No punches recorded today for this site.</p>';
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

// === ADMIN DASHBOARD & EDIT CLOCK TIME ENTRIES ===
function switchTab(tabId) {
  document.querySelectorAll('.admin-tab').forEach(el => el.classList.add('hidden'));
  document.getElementById(tabId).classList.remove('hidden');
}

async function loadAdminDashboard() {
  autoCleanOldSelfies(180);
  const today = getISTDateString();

  const startInput = document.getElementById('exportStartDate');
  const endInput = document.getElementById('exportEndDate');
  if (startInput && !startInput.value) startInput.value = `${today.slice(0, 7)}-01`;
  if (endInput && !endInput.value) endInput.value = today;

  const [{ data: staff }, { data: logs }, { data: sites }, { data: holidays }] = await Promise.all([
    db.from('employees').select('*, locations(name)').eq('role', 'employee'),
    db
      .from('attendance_logs')
      .select('*, employees(full_name, emp_code), locations(name, shift_end, auto_clock_out)')
      .eq('work_date', today),
    db.from('locations').select('*'),
    db.from('holidays').select('*').order('holiday_date', { ascending: true })
  ]);

  const isHolidayToday = holidays?.some(h => h.holiday_date === today);
  const isSundayToday = isSundayDateStr(today);
  const totalStaff = staff?.length || 0;
  const presentCount = logs?.length || 0;
  const absentCount = isHolidayToday || isSundayToday ? 0 : Math.max(0, totalStaff - presentCount);

  document.getElementById('statTotal').innerText = totalStaff;
  document.getElementById('statPresent').innerText = presentCount;
  document.getElementById('statAbsent').innerText = absentCount;
  document.getElementById('statHoliday').innerText = holidays?.length || 0;

  const dayBadge = document.getElementById('adminDayBadge');
  if (dayBadge) {
    dayBadge.innerText = isHolidayToday
      ? 'Holiday (Overtime)'
      : isSundayToday
      ? 'Sunday (Overtime)'
      : 'Regular Working Day';
  }

  document.getElementById('logsList').innerHTML =
    (logs || [])
      .map(
        l => `
    <div class="bg-slate-800 p-3 rounded-xl border border-slate-700 flex items-center gap-3">
      <div class="flex flex-col gap-1 shrink-0">
        ${
          l.selfie_url
            ? `<img src="${l.selfie_url}" title="Clock In Selfie" class="w-11 h-11 rounded-lg object-cover bg-slate-900" />`
            : `<div class="w-11 h-11 rounded-lg bg-purple-500/20 border border-purple-500/30 flex items-center justify-center text-[9px] font-bold text-purple-300">MANUAL</div>`
        }
        ${
          l.out_selfie_url
            ? `<img src="${l.out_selfie_url}" title="Clock Out Selfie" class="w-11 h-11 rounded-lg object-cover bg-slate-900 border border-amber-500/40" />`
            : ''
        }
      </div>
      <div class="flex-1 text-xs min-w-0">
        <div class="flex justify-between items-start gap-2">
          <p class="font-bold text-white truncate">${l.employees?.full_name} (${l.employees?.emp_code})</p>
          <button onclick="editClockEntry('${l.id}')" class="bg-blue-600/20 text-blue-400 border border-blue-500/40 px-2 py-0.5 rounded-lg text-[10px] font-semibold shrink-0">
            Edit Time
          </button>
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
      .join('') || '<p class="text-xs text-slate-400">No attendance punches recorded today.</p>';

  document.getElementById('sitesList').innerHTML = (sites || [])
    .map(s => {
      const autoOut24 = getAutoClockOutTime(s).slice(0, 5);
      return `
    <div class="bg-slate-800 p-3 rounded-xl border border-slate-700 text-xs flex justify-between items-center gap-2">
      <div>
        <p class="font-bold">${s.name}</p>
        <p class="text-slate-400">
          Shift: ${formatShiftTime12(s.shift_start)}–${formatShiftTime12(s.shift_end)} (OT after end) • Auto-Out: ${formatShiftTime12(autoOut24)} (${autoOut24} 24h) • ±${getFlexWindowMinutes(s)}m In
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

  document.getElementById('staffList').innerHTML = (staff || [])
    .map(
      e => `
    <div class="bg-slate-800 p-3 rounded-xl border border-slate-700 text-xs flex justify-between items-center gap-2">
      <div>
        <p><b>${e.full_name}</b> (${e.emp_code}) • PIN: ${e.pin_code}</p>
        <p class="text-blue-400">${e.locations?.name || 'Unassigned'}</p>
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
  `
    )
    .join('');

  document.getElementById('holidayList').innerHTML = (holidays || [])
    .map(
      h => `
    <div class="bg-slate-800 p-3 rounded-xl border border-slate-700 text-xs flex justify-between items-center gap-2">
      <div>
        <p class="font-medium">${h.title}</p>
        <p class="text-amber-400">${h.holiday_date}</p>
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
  `
    )
    .join('');
}

async function editClockEntry(logId) {
  const { data: log, error: fetchErr } = await db
    .from('attendance_logs')
    .select('*, employees(full_name, emp_code)')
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

  if (newOut.trim() !== '') {
    updatedOutIso = buildISTTimestamp(log.work_date, newOut.trim());
    const diffMs = new Date(updatedOutIso).getTime() - new Date(updatedInIso).getTime();
    if (diffMs < 0) {
      return alert('Clock Out time cannot be earlier than Clock In time.');
    }
    totalMinutes = Math.round(diffMs / 60000);
  }

  const editedStatus = String(log.status || '').includes('Edited')
    ? log.status
    : `${log.status} (Edited)`;

  const { error } = await db
    .from('attendance_logs')
    .update({
      clock_in: updatedInIso,
      clock_out: updatedOutIso,
      total_minutes: totalMinutes,
      status: editedStatus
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
    flex_minutes: flexVal
  });
  loadAdminDashboard();
}

async function addEmployee() {
  await db.from('employees').insert({
    emp_code: document.getElementById('newEmpCode').value.trim().toUpperCase(),
    pin_code: document.getElementById('newEmpPin').value.trim(),
    full_name: document.getElementById('newEmpName').value.trim(),
    assigned_location_id: document.getElementById('newEmpSite').value,
    role: 'employee'
  });
  loadAdminDashboard();
}

async function addHoliday() {
  await db.from('holidays').insert({
    holiday_date: document.getElementById('holDate').value,
    title: document.getElementById('holTitle').value
  });
  loadAdminDashboard();
}

// === EDIT & DELETE HANDLERS ===
async function editLocation(id) {
  const { data: site, error: fetchErr } = await db.from('locations').select('*').eq('id', id).single();
  if (fetchErr || !site) return alert('Could not load location.');

  const name = prompt('Site Name:', site.name);
  if (name === null) return;

  const radius = prompt('Geofence Radius (meters):', site.radius_meters);
  if (radius === null) return;

  const shiftStart = prompt('Shift Start Time (24h HH:MM, e.g. 09:00):', (site.shift_start || '09:00').slice(0, 5));
  if (shiftStart === null) return;
  if (!isValid24HourHHMM(shiftStart)) return alert('Shift Start must be valid 24h HH:MM (00:00 - 23:59).');

  const shiftEnd = prompt('Shift End Time — OT starts after this (24h HH:MM, e.g. 17:00):', (site.shift_end || '17:00').slice(0, 5));
  if (shiftEnd === null) return;
  if (!isValid24HourHHMM(shiftEnd)) return alert('Shift End must be valid 24h HH:MM (00:00 - 23:59).');

  const autoClockOut = prompt(
    'Automatic Clock-Out Time — Any 24h time (HH:MM, 00:00 to 23:59):',
    getAutoClockOutTime(site).slice(0, 5)
  );
  if (autoClockOut === null) return;
  if (!isValid24HourHHMM(autoClockOut)) return alert('Auto Clock-Out must be valid 24h HH:MM (00:00 - 23:59).');

  const flexInput = prompt(
    'Early/Late Clock-In Window in minutes (Max 60 = 1 hour):',
    String(getFlexWindowMinutes(site))
  );
  if (flexInput === null) return;
  const clampedFlex = Math.max(
    1,
    Math.min(MAX_EARLY_LATE_MINS, parseInt(flexInput, 10) || MAX_EARLY_LATE_MINS)
  );

  const { error } = await db
    .from('locations')
    .update({
      name: name.trim() || site.name,
      radius_meters: parseInt(radius, 10) || site.radius_meters,
      shift_start: shiftStart.trim(),
      shift_end: shiftEnd.trim(),
      auto_clock_out: autoClockOut.trim(),
      flex_minutes: clampedFlex
    })
    .eq('id', id);

  if (error) return alert('Error updating location: ' + error.message);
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
  if (fetchErr || !emp) return alert('Could not load employee.');

  const fullName = prompt('Employee Full Name:', emp.full_name);
  if (fullName === null) return;
  const pinCode = prompt('PIN Code:', emp.pin_code);
  if (pinCode === null) return;

  const { error } = await db
    .from('employees')
    .update({
      full_name: fullName.trim() || emp.full_name,
      pin_code: pinCode.trim() || emp.pin_code
    })
    .eq('id', id);

  if (error) return alert('Error updating employee: ' + error.message);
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

  const { error } = await db
    .from('holidays')
    .update({
      title: title.trim() || hol.title,
      holiday_date: holidayDate.trim() || hol.holiday_date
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

// === DATE-RANGE MULTI-SHEET WORKBOOK (MATRIX TIMESHEET) & CSV EXPORT ===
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
      .select('id, emp_code, full_name, assigned_location_id, locations(name, shift_end, auto_clock_out)')
      .eq('role', 'employee')
      .eq('is_active', true)
      .order('emp_code', { ascending: true }),
    db
      .from('attendance_logs')
      .select(
        'employee_id, location_id, work_date, status, clock_in, clock_out, total_minutes, selfie_url, out_selfie_url, employees(emp_code, full_name), locations(name, shift_end, auto_clock_out)'
      )
      .gte('work_date', startDate)
      .lte('work_date', endDate)
      .order('work_date', { ascending: true }),
    db
      .from('holidays')
      .select('holiday_date, title')
      .gte('holiday_date', startDate)
      .lte('holiday_date', endDate)
      .order('holiday_date', { ascending: true }),
    db.from('locations').select('id, name, shift_start, shift_end, auto_clock_out').order('name', { ascending: true })
  ]);

  const allDates = enumerateDateRange(startDate, endDate);
  const holidayMap = new Map((holidays || []).map(h => [h.holiday_date, h.title]));
  const sundayDates = allDates.filter(d => isSundayDateStr(d));
  const restOrHolidaySet = new Set([...holidayMap.keys(), ...sundayDates]);
  const workingDates = allDates.filter(d => !restOrHolidaySet.has(d));

  return {
    startDate,
    endDate,
    todayStr,
    allDates,
    workingDatesCount: workingDates.length,
    sundayCount: sundayDates.length,
    holidayCount: (holidays || []).length,
    holidayMap,
    restOrHolidaySet,
    staff: staff || [],
    logs: logs || [],
    holidays: holidays || [],
    sites: sites || []
  };
}

function buildStyledMatrixSheet(data, siteFilterId = null, siteLabel = 'All Sites') {
  const scopedStaff = siteFilterId
    ? data.staff.filter(e => e.assigned_location_id === siteFilterId)
    : data.staff;

  const scopedLogs = siteFilterId
    ? data.logs.filter(l => l.location_id === siteFilterId)
    : data.logs;

  const logLookup = new Map();
  scopedLogs.forEach(l => {
    logLookup.set(`${l.employee_id}_${l.work_date}`, l);
  });

  const displayStaff =
    scopedStaff.length > 0
      ? scopedStaff
      : [{ id: 'none', emp_code: '-', full_name: 'No Staff Assigned' }];

  const totalCols = 2 + displayStaff.length * 2;
  const lastColIdx = totalCols - 1;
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
    postShiftOtCell: {
      font: { name: 'Calibri', sz: 10, bold: true, color: { rgb: '1D4ED8' } },
      fill: { fgColor: { rgb: 'EFF6FF' } },
      alignment: { horizontal: 'center', vertical: 'center' },
      border: thinBorder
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
    summaryValNeutral: {
      font: { name: 'Calibri', sz: 10, bold: true, color: { rgb: '0F172A' } },
      fill: { fgColor: { rgb: 'F8FAFC' } },
      alignment: { horizontal: 'center', vertical: 'center' },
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
    summaryValOT: {
      font: { name: 'Calibri', sz: 10, bold: true, color: { rgb: '1D4ED8' } },
      fill: { fgColor: { rgb: 'EFF6FF' } },
      alignment: { horizontal: 'center', vertical: 'center' },
      border: thinBorder
    },
    summaryValTotalOT: {
      font: { name: 'Calibri', sz: 11, bold: true, color: { rgb: 'FFFFFF' } },
      fill: { fgColor: { rgb: '1E3A8A' } },
      alignment: { horizontal: 'center', vertical: 'center' },
      border: thinBorder
    }
  };

  const aoa = [];
  const merges = [];
  const rowHeights = [];

  // ROW 0: Title Banner
  const r0 = new Array(totalCols).fill('');
  r0[0] = 'Monthly Timesheets';
  r0[splitColIdx] = `Ks Electro Solutions — ${siteLabel}`;
  aoa.push(r0);
  merges.push({ s: { r: 0, c: 0 }, e: { r: 0, c: splitColIdx - 1 } });
  merges.push({ s: { r: 0, c: splitColIdx }, e: { r: 0, c: lastColIdx } });
  rowHeights.push({ hpt: 32 });

  // ROW 1: Date Range Bar
  const r1 = new Array(totalCols).fill('');
  r1[0] = 'Period';
  r1[1] = `${formatLongDateBanner(data.startDate)} - ${formatLongDateBanner(data.endDate)}`;
  aoa.push(r1);
  merges.push({ s: { r: 1, c: 1 }, e: { r: 1, c: lastColIdx } });
  rowHeights.push({ hpt: 22 });

  // ROW 2: Employee Name Header
  const r2 = new Array(totalCols).fill('');
  displayStaff.forEach((emp, idx) => {
    const c1 = 2 + idx * 2;
    r2[c1] = 'Member';
    r2[c1 + 1] = emp.emp_code !== '-' ? `${emp.full_name} (${emp.emp_code})` : emp.full_name;
  });
  aoa.push(r2);
  merges.push({ s: { r: 2, c: 0 }, e: { r: 2, c: 1 } });
  rowHeights.push({ hpt: 26 });

  // ROW 3: Column Subheaders
  const r3 = ['DATE', 'DAY'];
  displayStaff.forEach(() => {
    r3.push('FIRST IN', 'LAST OUT');
  });
  aoa.push(r3);
  rowHeights.push({ hpt: 22 });

  const stats = {};
  displayStaff.forEach(emp => {
    stats[emp.id] = {
      presentDays: 0,
      absentDays: 0,
      sundayWorkedDays: 0,
      holidayWorkedDays: 0,
      regularMins: 0,
      postShiftOtMins: 0,
      sundayOtMins: 0,
      holidayOtMins: 0
    };
  });

  const rowMeta = ['title', 'meta', 'empHeader', 'subHeader'];

  // Every date in range uses the regular row layout (no full-row banner)
  data.allDates.forEach(dateStr => {
    const isSunday = isSundayDateStr(dateStr);
    const holidayTitle = data.holidayMap.get(dateStr) || null;
    const isHoliday = Boolean(holidayTitle);
    const isFutureDate = dateStr > data.todayStr;

    const dayLabel = isHoliday
      ? `Holiday (${holidayTitle})`
      : isSunday
      ? 'Sunday'
      : getWeekdayName(dateStr);

    const row = [formatDisplayDateDDMMYYYY(dateStr), dayLabel];
    const cellFlags = ['date', 'day'];

    displayStaff.forEach(emp => {
      const log = logLookup.get(`${emp.id}_${dateStr}`);
      const st = stats[emp.id];

      if (log) {
        const split = splitRegularAndOvertimeMinutes(log, isSunday || isHoliday);
        st.regularMins += split.regularMins;
        st.postShiftOtMins += split.postShiftOtMins;

        if (isHoliday) {
          st.holidayWorkedDays += 1;
          st.holidayOtMins += split.overtimeMins;
        } else if (isSunday) {
          st.sundayWorkedDays += 1;
          st.sundayOtMins += split.overtimeMins;
        } else {
          st.presentDays += 1;
        }

        const inText = formatTime12Lower(log.clock_in);
        const outText = log.clock_out ? formatTime12Lower(log.clock_out) : 'Active';
        row.push(inText, outText);

        const flag = split.postShiftOtMins > 0 ? 'postShiftOt' : 'worked';
        cellFlags.push(flag, flag);
      } else if (isHoliday) {
        row.push('Holiday', 'Holiday');
        cellFlags.push('mark', 'mark');
      } else if (isSunday) {
        row.push('Sunday', 'Sunday');
        cellFlags.push('mark', 'mark');
      } else if (isFutureDate || emp.id === 'none') {
        row.push('-', '-');
        cellFlags.push('future', 'future');
      } else {
        st.absentDays += 1;
        row.push('L', 'L');
        cellFlags.push('absent', 'absent');
      }
    });

    aoa.push(row);
    rowHeights.push({ hpt: 20 });
    rowMeta.push({ type: 'dataRow', cellFlags });
  });

  // Blank separator row before summary block
  aoa.push(new Array(totalCols).fill(''));
  rowHeights.push({ hpt: 12 });
  rowMeta.push('spacer');

  const sumHdrRow = new Array(totalCols).fill('');
  sumHdrRow[0] = `ATTENDANCE & OVERTIME SUMMARY (${siteLabel.toUpperCase()})`;
  const sumHdrIdx = aoa.length;
  aoa.push(sumHdrRow);
  merges.push({ s: { r: sumHdrIdx, c: 0 }, e: { r: sumHdrIdx, c: lastColIdx } });
  rowHeights.push({ hpt: 24 });
  rowMeta.push('summaryHeader');

  function addSummaryMetricRow(label, styleKey, valueFn) {
    const r = new Array(totalCols).fill('');
    r[0] = label;
    const rIdx = aoa.length;
    merges.push({ s: { r: rIdx, c: 0 }, e: { r: rIdx, c: 1 } });

    displayStaff.forEach((emp, idx) => {
      const c1 = 2 + idx * 2;
      r[c1] = valueFn(stats[emp.id], emp);
      merges.push({ s: { r: rIdx, c: c1 }, e: { r: rIdx, c: c1 + 1 } });
    });

    aoa.push(r);
    rowHeights.push({ hpt: 22 });
    rowMeta.push({ type: 'summaryRow', styleKey });
  }

  addSummaryMetricRow('Total Working Days (Excl. Sundays & Holidays)', 'summaryValNeutral', () => data.workingDatesCount);
  addSummaryMetricRow('Total Present Days (Regular)', 'summaryValPresent', st => st.presentDays);
  addSummaryMetricRow('Absent Days (L)', 'summaryValAbsent', st => st.absentDays);
  addSummaryMetricRow('Sundays in Period', 'summaryValHoliday', () => data.sundayCount);
  addSummaryMetricRow('Holidays in Period', 'summaryValHoliday', () => data.holidayCount);
  addSummaryMetricRow('Sunday / Holiday Worked Days (OT)', 'summaryValOT', st => st.sundayWorkedDays + st.holidayWorkedDays);
  addSummaryMetricRow('Post-Shift Overtime (Separate)', 'summaryValOT', st => formatDurationHHMM(st.postShiftOtMins));
  addSummaryMetricRow('Sunday Overtime (Separate)', 'summaryValOT', st => formatDurationHHMM(st.sundayOtMins));
  addSummaryMetricRow('Holiday Overtime (Separate)', 'summaryValOT', st => formatDurationHHMM(st.holidayOtMins));
  addSummaryMetricRow('TOTAL OVERTIME (All OT Combined)', 'summaryValTotalOT', st =>
    formatDurationHHMM(st.postShiftOtMins + st.sundayOtMins + st.holidayOtMins)
  );
  addSummaryMetricRow('Total Regular Hours Worked', 'summaryValNeutral', st => formatDurationHHMM(st.regularMins));
  addSummaryMetricRow('GRAND TOTAL WORKED (Regular + All OT)', 'summaryValPresent', st =>
    formatDurationHHMM(st.regularMins + st.postShiftOtMins + st.sundayOtMins + st.holidayOtMins)
  );

  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws['!merges'] = merges;
  ws['!rows'] = rowHeights;

  const cols = [{ wch: 14 }, { wch: 22 }];
  displayStaff.forEach(() => {
    cols.push({ wch: 13 }, { wch: 15 });
  });
  ws['!cols'] = cols;

  for (let r = 0; r < aoa.length; r++) {
    const meta = rowMeta[r];
    if (meta === 'spacer') continue;

    for (let c = 0; c < totalCols; c++) {
      const addr = XLSX.utils.encode_cell({ r, c });
      if (!ws[addr]) ws[addr] = { t: 's', v: '' };

      if (meta === 'title') {
        ws[addr].s = c < splitColIdx ? styles.titleLeft : styles.titleRight;
      } else if (meta === 'meta') {
        ws[addr].s = c === 0 ? styles.metaLabel : styles.metaValue;
      } else if (meta === 'empHeader') {
        if (c < 2) ws[addr].s = styles.metaLabel;
        else ws[addr].s = c % 2 === 0 ? styles.memberTag : styles.empHeader;
      } else if (meta === 'subHeader') {
        ws[addr].s = styles.subHeader;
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
        else if (flag === 'postShiftOt') ws[addr].s = styles.postShiftOtCell;
        else ws[addr].s = styles.timeCell;
      }
    }
  }

  return { ws, aoa };
}

async function exportSiteWorkbook() {
  const data = await gatherReportData();
  if (!data) return;

  if (typeof XLSX === 'undefined') {
    alert('Excel library still loading—falling back to CSV export.');
    return exportCSV();
  }

  const wb = XLSX.utils.book_new();

  const master = buildStyledMatrixSheet(data, null, 'All Sites');
  XLSX.utils.book_append_sheet(wb, master.ws, 'All Sites');

  const usedNames = new Set(['All Sites']);
  data.sites.forEach(site => {
    let sheetName =
      String(site.name || 'Site')
        .replace(/[\\/?*[\]:]/g, '')
        .trim()
        .slice(0, 28) || 'Site';
    let counter = 2;
    while (usedNames.has(sheetName)) {
      sheetName = `${sheetName.slice(0, 25)}_${counter++}`;
    }
    usedNames.add(sheetName);

    const siteSheet = buildStyledMatrixSheet(data, site.id, site.name);
    XLSX.utils.book_append_sheet(wb, siteSheet.ws, sheetName);
  });

  XLSX.writeFile(wb, `KS_Monthly_Timesheet_${data.startDate}_to_${data.endDate}.xlsx`);
}

function csvCell(val) {
  const str = val === null || val === undefined ? '' : String(val);
  return `"${str.replace(/"/g, '""')}"`;
}

async function exportCSV() {
  const data = await gatherReportData();
  if (!data) return;

  const lines = [];
  const master = buildStyledMatrixSheet(data, null, 'All Sites');
  master.aoa.forEach(r => lines.push(r.map(csvCell).join(',')));

  data.sites.forEach(site => {
    lines.push('');
    lines.push('');
    const siteSheet = buildStyledMatrixSheet(data, site.id, site.name);
    siteSheet.aoa.forEach(r => lines.push(r.map(csvCell).join(',')));
  });

  const csvContent = '\uFEFF' + lines.join('\r\n');
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `KS_Monthly_Timesheet_${data.startDate}_to_${data.endDate}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
