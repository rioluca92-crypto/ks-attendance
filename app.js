// === SUPABASE CREDENTIALS ===
const SUPABASE_URL = 'https://uqrzeslpnuylhtntbkrq.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_B9di6WIsE9MWG8x2k7ndrg_L8kPztze';
const db = supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

const db = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

let currentUser = null;
let currentLocation = null;
let liveCoords = null;
let watchId = null;
let mediaStream = null;
let capturedBlob = null;
let pendingPunchType = null;

// ================= ROLE & DATE/TIME HELPERS =================

function isSupervisorRole(role) {
  const r = String(role || '').toUpperCase().trim();
  return r === 'SUPERVISOR' || r === 'SUP';
}

function isAdminRole(role) {
  const r = String(role || '').toUpperCase().trim();
  return r === 'ADMIN' || r === 'OWNER' || r === 'HR';
}

function getRoleLabel(role) {
  if (isAdminRole(role)) return 'Admin';
  if (isSupervisorRole(role)) return 'Supervisor';
  return 'Employee';
}

function getISTDateString(dateObj = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(dateObj);
  const y = parts.find(p => p.type === 'year')?.value || '1970';
  const m = parts.find(p => p.type === 'month')?.value || '01';
  const d = parts.find(p => p.type === 'day')?.value || '01';
  return `${y}-${m}-${d}`;
}

function formatDisplayDateDDMMYYYY(dateStr) {
  if (!dateStr) return '—';
  const [y, m, d] = String(dateStr).split('-');
  if (!y || !m || !d) return dateStr;
  return `${d}/${m}/${y}`;
}

function getWeekdayName(dateStr) {
  const [y, m, d] = String(dateStr).split('-').map(Number);
  const dt = new Date(Date.UTC(y, (m || 1) - 1, d || 1));
  return dt.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' });
}

function isSundayDateStr(dateStr) {
  const [y, m, d] = String(dateStr).split('-').map(Number);
  const dt = new Date(Date.UTC(y, (m || 1) - 1, d || 1));
  return dt.getUTCDay() === 0;
}

function enumerateDateRange(startStr, endStr) {
  const out = [];
  const [sy, sm, sd] = String(startStr).split('-').map(Number);
  const [ey, em, ed] = String(endStr).split('-').map(Number);
  const cur = new Date(Date.UTC(sy, sm - 1, sd));
  const end = new Date(Date.UTC(ey, em - 1, ed));
  while (cur <= end) {
    const y = cur.getUTCFullYear();
    const m = String(cur.getUTCMonth() + 1).padStart(2, '0');
    const d = String(cur.getUTCDate()).padStart(2, '0');
    out.push(`${y}-${m}-${d}`);
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return out;
}

function formatTime12Lower(isoOrDate) {
  if (!isoOrDate) return '—';
  const dt = new Date(isoOrDate);
  if (Number.isNaN(dt.getTime())) return '—';
  return dt
    .toLocaleTimeString('en-IN', {
      timeZone: 'Asia/Kolkata',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true
    })
    .toLowerCase();
}

function formatISTTime12(isoOrDate) {
  if (!isoOrDate) return '—';
  const dt = new Date(isoOrDate);
  if (Number.isNaN(dt.getTime())) return '—';
  return dt.toLocaleTimeString('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true
  });
}

function formatDurationHHMM(totalMinutes) {
  const mins = Math.max(0, Math.round(Number(totalMinutes) || 0));
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return `${String(h).padStart(2, '0')}h:${String(m).padStart(2, '0')}m`;
}

function csvCell(val) {
  const str = String(val ?? '');
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

// ================= AUTH & SESSION =================

async function handleLogin(e) {
  e.preventDefault();
  const empCode = document.getElementById('empCodeInput').value.trim().toUpperCase();
  const pin = document.getElementById('pinInput').value.trim();
  const errEl = document.getElementById('loginError');
  const btn = document.getElementById('loginBtn');

  errEl.innerText = '';
  btn.disabled = true;
  btn.innerText = 'Signing in...';

  try {
    const { data, error } = await db
      .from('employees')
      .select('*, locations(*)')
      .eq('emp_code', empCode)
      .eq('is_active', true)
      .maybeSingle();

    if (error || !data || String(data.pin_code) !== pin) {
      errEl.innerText = 'Invalid Employee Code or PIN.';
      return;
    }

    currentUser = data;
    currentLocation = data.locations || null;
    localStorage.setItem('ks_user', JSON.stringify(currentUser));
    await routeUser();
  } catch (err) {
    errEl.innerText = 'Unable to sign in right now.';
  } finally {
    btn.disabled = false;
    btn.innerText = 'Sign In';
  }
}

function logout() {
  if (watchId !== null) {
    navigator.geolocation.clearWatch(watchId);
    watchId = null;
  }
  if (mediaStream) {
    mediaStream.getTracks().forEach(t => t.stop());
    mediaStream = null;
  }
  currentUser = null;
  currentLocation = null;
  localStorage.removeItem('ks_user');

  ['empView', 'supView', 'adminView', 'appHeader'].forEach(id => {
    document.getElementById(id)?.classList.add('hidden');
  });
  document.getElementById('loginView')?.classList.remove('hidden');
}

async function routeUser() {
  if (!currentUser) return;

  if (!currentLocation && currentUser.assigned_location_id) {
    const { data: loc } = await db
      .from('locations')
      .select('*')
      .eq('id', currentUser.assigned_location_id)
      .maybeSingle();
    currentLocation = loc || null;
  }

  document.getElementById('loginView')?.classList.add('hidden');
  document.getElementById('appHeader')?.classList.remove('hidden');

  const roleBadge = document.getElementById('roleBadge');
  if (roleBadge) roleBadge.innerText = getRoleLabel(currentUser.role).toUpperCase();

  document.getElementById('empView')?.classList.add('hidden');
  document.getElementById('supView')?.classList.add('hidden');
  document.getElementById('adminView')?.classList.add('hidden');

  if (isAdminRole(currentUser.role)) {
    document.getElementById('adminView')?.classList.remove('hidden');
    await loadAdminDashboard();
  } else if (isSupervisorRole(currentUser.role)) {
    document.getElementById('supView')?.classList.remove('hidden');
    startGPSTracking();
    await loadSupervisorDashboard();
  } else {
    document.getElementById('empView')?.classList.remove('hidden');
    startGPSTracking();
    await loadEmployeeDashboard();
  }
}

// ================= GPS & GEOFENCE =================

function startGPSTracking() {
  if (!navigator.geolocation) return;
  if (watchId !== null) navigator.geolocation.clearWatch(watchId);

  watchId = navigator.geolocation.watchPosition(
    pos => {
      liveCoords = {
        lat: pos.coords.latitude,
        lng: pos.coords.longitude,
        accuracy: pos.coords.accuracy
      };
      updateGPSStatusUI();
    },
    () => {
      updateGPSStatusUI();
    },
    { enableHighAccuracy: true, maximumAge: 10000, timeout: 15000 }
  );
}

function refreshGPS() {
  const el = document.getElementById('gpsStatusText');
  if (el) {
    el.innerHTML = '<span class="w-2 h-2 rounded-full bg-amber-400 animate-ping"></span> Refreshing GPS...';
  }
  if (!navigator.geolocation) return;
  navigator.geolocation.getCurrentPosition(
    pos => {
      liveCoords = {
        lat: pos.coords.latitude,
        lng: pos.coords.longitude,
        accuracy: pos.coords.accuracy
      };
      updateGPSStatusUI();
    },
    () => updateGPSStatusUI(),
    { enableHighAccuracy: true, timeout: 12000 }
  );
}

function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = x => (x * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return Math.round(2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

function validatePunchGeofence() {
  if (!currentLocation || currentLocation.latitude == null || currentLocation.longitude == null) {
    return { ok: true, distanceMeters: 0, allowedRadius: 150 };
  }
  if (!liveCoords) {
    return { ok: false, message: '❌ Live GPS location not available yet.' };
  }
  const dist = haversineMeters(
    liveCoords.lat,
    liveCoords.lng,
    Number(currentLocation.latitude),
    Number(currentLocation.longitude)
  );
  const radius = Number(currentLocation.radius_meters) || 150;
  if (dist > radius) {
    return {
      ok: false,
      message: `❌ Outside ${currentLocation.name} geofence (${dist}m away, max ${radius}m).`
    };
  }
  return { ok: true, distanceMeters: dist, allowedRadius: radius };
}

function updateGPSStatusUI() {
  const el = document.getElementById('gpsStatusText');
  if (!el) return;
  if (!liveCoords) {
    el.innerHTML = '<span class="w-2 h-2 rounded-full bg-amber-400"></span> Waiting for GPS lock...';
    return;
  }
  const geo = validatePunchGeofence();
  if (geo.ok) {
    el.innerHTML = `<span class="w-2 h-2 rounded-full bg-emerald-400"></span> Inside ${currentLocation?.name || 'Site'} (${geo.distanceMeters}m)`;
  } else {
    el.innerHTML = `<span class="w-2 h-2 rounded-full bg-rose-400"></span> ${geo.message.replace(/^❌\s*/, '')}`;
  }
}

function refreshSupervisorGPS() {
  refreshGPS();
  setTimeout(() => {
    const statusEl = document.getElementById('supGeoStatus');
    if (!statusEl) return;
    if (!liveCoords) {
      statusEl.className = 'text-[11px] text-amber-400 mt-0.5';
      statusEl.innerText = 'Waiting for live GPS lock...';
      return;
    }
    const geo = validatePunchGeofence('IN');
    if (geo.ok) {
      statusEl.className = 'text-[11px] text-emerald-400 mt-0.5';
      statusEl.innerText = `✓ Inside ${currentLocation?.name || 'Assigned Site'} (${geo.distanceMeters}m / ${geo.allowedRadius}m max)`;
    } else {
      statusEl.className = 'text-[11px] text-rose-400 mt-0.5';
      statusEl.innerText = geo.message.replace(/^❌\s*/, '');
    }
  }, 600);
}

// ================= SELFIE DRAWER / MODAL & TOAST =================

function applySelfieDrawerLayout() {
  const drawer = document.getElementById('drawerSelfie');
  if (!drawer) return;

  const isSup = isSupervisorRole(currentUser?.role);
  if (isSup) {
    drawer.className =
      'fixed inset-0 z-50 bg-black/80 backdrop-blur-xs flex flex-col justify-end';
  } else {
    drawer.className =
      'hidden absolute inset-x-0 bottom-14 z-20 bg-slate-900 border-t border-slate-700 rounded-t-3xl p-4 shadow-2xl';
  }

  drawer.onclick = e => {
    if (e.target === drawer) {
      cancelSelfieDrawer();
    }
  };
}

function openSelfieDrawer(punchType) {
  pendingPunchType = punchType;
  capturedBlob = null;

  const titleEl = document.getElementById('selfieDrawerTitle');
  const confirmBtn = document.getElementById('confirmSelfiePunchBtn');
  const videoEl = document.getElementById('cameraVideo');
  const photoEl = document.getElementById('capturedPhoto');
  const snapBtn = document.getElementById('snapPhotoBtn');
  const retakeBtn = document.getElementById('retakePhotoBtn');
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
  }

  confirmBtn.classList.add('hidden');
  photoEl.classList.add('hidden');
  videoEl.classList.remove('hidden');
  snapBtn.classList.remove('hidden');
  retakeBtn.classList.add('hidden');

  closeEmpDrawers();
  applySelfieDrawerLayout();

  if (isSupervisorRole(currentUser?.role) && drawer) {
    const existingInner = drawer.querySelector('[data-sup-sheet="true"]');
    if (!existingInner) {
      const sheet = document.createElement('div');
      sheet.setAttribute('data-sup-sheet', 'true');
      sheet.className =
        'w-full max-w-md mx-auto bg-slate-900 border-t border-slate-700 rounded-t-3xl p-4 shadow-2xl space-y-3';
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

  startCameraStream();
}

async function startCameraStream() {
  try {
    if (mediaStream) {
      mediaStream.getTracks().forEach(t => t.stop());
    }
    mediaStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'user' },
      audio: false
    });
    const videoEl = document.getElementById('cameraVideo');
    if (videoEl) videoEl.srcObject = mediaStream;
  } catch (err) {
    showPunchToast('❌ Camera access denied or unavailable.');
  }
}

function captureSelfiePhoto() {
  const videoEl = document.getElementById('cameraVideo');
  const canvasEl = document.getElementById('cameraCanvas');
  const photoEl = document.getElementById('capturedPhoto');
  const snapBtn = document.getElementById('snapPhotoBtn');
  const retakeBtn = document.getElementById('retakePhotoBtn');
  const confirmBtn = document.getElementById('confirmSelfiePunchBtn');

  if (!videoEl || !canvasEl || !photoEl) return;
  canvasEl.width = videoEl.videoWidth || 640;
  canvasEl.height = videoEl.videoHeight || 480;
  const ctx = canvasEl.getContext('2d');
  ctx.drawImage(videoEl, 0, 0, canvasEl.width, canvasEl.height);

  canvasEl.toBlob(blob => {
    capturedBlob = blob;
    if (!blob) return;
    photoEl.src = URL.createObjectURL(blob);
    photoEl.classList.remove('hidden');
    videoEl.classList.add('hidden');
    snapBtn.classList.add('hidden');
    retakeBtn.classList.remove('hidden');
    confirmBtn.classList.remove('hidden');
  }, 'image/jpeg', 0.85);
}

function retakeSelfiePhoto() {
  capturedBlob = null;
  document.getElementById('capturedPhoto')?.classList.add('hidden');
  document.getElementById('cameraVideo')?.classList.remove('hidden');
  document.getElementById('snapPhotoBtn')?.classList.remove('hidden');
  document.getElementById('retakePhotoBtn')?.classList.add('hidden');
  document.getElementById('confirmSelfiePunchBtn')?.classList.add('hidden');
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

function closeEmpDrawers() {
  ['drawerSelfie', 'drawerDetails', 'drawerHistory'].forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    el.classList.add('hidden');
    if (id === 'drawerSelfie') {
      el.classList.remove('flex', 'flex-col', 'justify-end');
    }
  });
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

// ================= PUNCH EXECUTION =================

function initiatePunch(type) {
  const geo = validatePunchGeofence(type);
  if (!geo.ok) {
    showPunchToast(geo.message);
    return;
  }
  openSelfieDrawer(type);
}

async function confirmPendingPunch() {
  if (!pendingPunchType) return;
  if (!capturedBlob) {
    showPunchToast('❌ Please capture a live selfie first.');
    return;
  }

  const btn = document.getElementById('confirmSelfiePunchBtn');
  if (btn) btn.disabled = true;

  try {
    await handlePunch(pendingPunchType);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function handlePunch(type) {
  const now = new Date();
  const today = getISTDateString(now);
  const siteId = currentUser.assigned_location_id || currentLocation?.id || null;

  let selfieUrl = null;
  if (capturedBlob) {
    const filePath = `${currentUser.id}/${today}_${type.toLowerCase()}_${Date.now()}.jpg`;
    const { error: upErr } = await db.storage
      .from('attendance-selfies')
      .upload(filePath, capturedBlob, { contentType: 'image/jpeg', upsert: true });

    if (!upErr) {
      const { data: pub } = db.storage.from('attendance-selfies').getPublicUrl(filePath);
      selfieUrl = pub?.publicUrl || filePath;
    }
  }

  const { data: existing, error: fetchErr } = await db
    .from('attendance_logs')
    .select('*')
    .eq('employee_id', currentUser.id)
    .eq('work_date', today)
    .maybeSingle();

  if (fetchErr) {
    showPunchToast('❌ Failed to check existing attendance: ' + fetchErr.message);
    return;
  }

  if (type === 'IN') {
    if (existing?.clock_in) {
      showPunchToast('⚠️ Already clocked in today at ' + formatISTTime12(existing.clock_in));
      return;
    }

    const payload = {
      employee_id: currentUser.id,
      location_id: siteId,
      work_date: today,
      clock_in: now.toISOString(),
      clock_in_lat: liveCoords?.lat ?? null,
      clock_in_lng: liveCoords?.lng ?? null,
      clock_in_selfie: selfieUrl,
      status: 'PRESENT'
    };

    const { error } = existing
      ? await db.from('attendance_logs').update(payload).eq('id', existing.id)
      : await db.from('attendance_logs').insert(payload);

    if (error) {
      showPunchToast('❌ Clock In failed: ' + error.message);
      return;
    }

    cancelSelfieDrawer();
    showPunchToast(`✅ Clocked In at ${formatISTTime12(now)}.`);
  } else if (type === 'OUT') {
    if (!existing?.clock_in) {
      showPunchToast('❌ Please Clock In first before Clocking Out.');
      return;
    }

    const inTime = new Date(existing.clock_in);
    const totalMinutes = Math.max(0, Math.round((now - inTime) / 60000));

    const { error } = await db
      .from('attendance_logs')
      .update({
        clock_out: now.toISOString(),
        clock_out_lat: liveCoords?.lat ?? null,
        clock_out_lng: liveCoords?.lng ?? null,
        clock_out_selfie: selfieUrl,
        total_minutes: totalMinutes
      })
      .eq('id', existing.id);

    if (error) {
      showPunchToast('❌ Clock Out failed: ' + error.message);
      return;
    }

    cancelSelfieDrawer();
    showPunchToast(`✅ Clocked Out at ${formatISTTime12(now)} (${formatDurationHHMM(totalMinutes)}).`);
  }

  if (isSupervisorRole(currentUser?.role)) {
    await loadSupervisorDashboard();
  } else {
    await loadEmployeeDashboard();
  }
}

// ================= EMPLOYEE DASHBOARD, HISTORY & PIN =================

async function loadEmployeeDashboard() {
  if (!currentUser) return;
  const today = getISTDateString();

  document.getElementById('empName').innerText = currentUser.full_name;
  document.getElementById('empMeta').innerText = `${currentUser.emp_code} • ${currentLocation?.name || 'Unassigned Site'}`;
  document.getElementById('todayDateLabel').innerText = formatDisplayDateDDMMYYYY(today);

  const { data: log } = await db
    .from('attendance_logs')
    .select('*')
    .eq('employee_id', currentUser.id)
    .eq('work_date', today)
    .maybeSingle();

  const badge = document.getElementById('empTodayBadge');
  const inBtn = document.getElementById('clockInBtn');
  const outBtn = document.getElementById('clockOutBtn');

  if (log?.clock_out) {
    badge.innerText = 'Completed';
    badge.className = 'text-[11px] font-bold px-2.5 py-1 rounded-full bg-emerald-500/20 text-emerald-300';
    inBtn.classList.add('hidden');
    outBtn.classList.add('hidden');
  } else if (log?.clock_in) {
    badge.innerText = 'On Shift';
    badge.className = 'text-[11px] font-bold px-2.5 py-1 rounded-full bg-blue-500/20 text-blue-300';
    inBtn.classList.add('hidden');
    outBtn.classList.remove('hidden');
  } else {
    badge.innerText = 'Not Punched';
    badge.className = 'text-[11px] font-bold px-2.5 py-1 rounded-full bg-slate-700/80 text-slate-300';
    inBtn.classList.remove('hidden');
    outBtn.classList.add('hidden');
  }

  document.getElementById('todayInVal').innerText = log?.clock_in ? formatISTTime12(log.clock_in) : '—';
  document.getElementById('todayOutVal').innerText = log?.clock_out ? formatISTTime12(log.clock_out) : '—';
  document.getElementById('todayWorkedVal').innerText = log?.clock_out ? formatDurationHHMM(log.total_minutes) : '00h:00m';
}

function buildHolidayMapForSite(holidays, siteId) {
  const map = new Map();
  (holidays || []).forEach(h => {
    if (!h.location_id || String(h.location_id) === String(siteId)) {
      map.set(h.holiday_date, h.title || h.name || 'Holiday');
    }
  });
  return map;
}

function isHalfDayWorked(log, isSunOrHol) {
  if (isSunOrHol || !log?.clock_out) return false;
  const threshold = Number(log.locations?.half_day_minutes) || 240;
  return Number(log.total_minutes || 0) < threshold;
}

function computeDayOvertimeMinutes(log, isSunOrHol) {
  if (!log?.clock_out) return 0;
  const worked = Math.max(0, Number(log.total_minutes) || 0);
  if (isSunOrHol) return worked;

  const grace = Number(log.locations?.ot_grace_minutes) || 0;
  const standardShiftMins = 480; // 8 hours default
  const extra = worked - standardShiftMins;
  return extra > grace ? extra : 0;
}

async function buildEmployeeRangeRows(startDate, endDate) {
  const siteId = currentUser.assigned_location_id || null;
  const today = getISTDateString();

  const [{ data: logs }, { data: holidays }] = await Promise.all([
    db
      .from('attendance_logs')
      .select('*, locations(shift_end, ot_grace_minutes, half_day_minutes)')
      .eq('employee_id', currentUser.id)
      .gte('work_date', startDate)
      .lte('work_date', endDate)
      .order('work_date', { ascending: true }),
    db.from('holidays').select('*').gte('holiday_date', startDate).lte('holiday_date', endDate)
  ]);

  const holMap = buildHolidayMapForSite(holidays || [], siteId);
  const logMap = new Map((logs || []).map(l => [l.work_date, l]));

  let fullDays = 0;
  let halfDays = 0;
  let leaveDays = 0;
  let sundayCount = 0;
  let holidayCount = 0;
  let totalWorkedMins = 0;
  let totalOtMins = 0;

  const entries = [];
  const dates = enumerateDateRange(startDate, endDate);

  dates.forEach(d => {
    const isSun = isSundayDateStr(d);
    const holTitle = holMap.get(d);
    const isSunOrHol = isSun || Boolean(holTitle);
    const log = logMap.get(d);

    if (isSun) sundayCount += 1;
    if (holTitle) holidayCount += 1;

    if (log) {
      const worked = log.clock_out ? Math.max(0, Number(log.total_minutes) || 0) : 0;
      const ot = log.clock_out ? computeDayOvertimeMinutes(log, isSunOrHol) : 0;
      totalWorkedMins += worked;
      totalOtMins += ot;

      const isHalf = !isSunOrHol && isHalfDayWorked(log, false);
      if (!isSunOrHol) {
        if (isHalf) halfDays += 1;
        else fullDays += 1;
      }

      entries.push({
        dateStr: formatDisplayDateDDMMYYYY(d),
        dayLabel: holTitle ? `Holiday (${holTitle})` : isSun ? 'Sunday' : getWeekdayName(d),
        status: isHalf ? 'Half Day' : 'Present',
        kind: isHalf ? 'half' : 'present',
        firstIn: log.clock_in ? formatTime12Lower(log.clock_in) : '—',
        lastOut: log.clock_out ? formatTime12Lower(log.clock_out) : 'Active',
        workedStr: log.clock_out ? formatDurationHHMM(worked) : 'In Progress',
        otStr: formatDurationHHMM(ot)
      });
    } else if (holTitle) {
      entries.push({
        dateStr: formatDisplayDateDDMMYYYY(d),
        dayLabel: `Holiday (${holTitle})`,
        status: 'Holiday',
        kind: 'holiday',
        firstIn: '—',
        lastOut: '—',
        workedStr: '00h:00m',
        otStr: '00h:00m'
      });
    } else if (isSun) {
      entries.push({
        dateStr: formatDisplayDateDDMMYYYY(d),
        dayLabel: 'Sunday',
        status: 'Weekly Off',
        kind: 'sunday',
        firstIn: '—',
        lastOut: '—',
        workedStr: '00h:00m',
        otStr: '00h:00m'
      });
    } else if (d <= today) {
      leaveDays += 1;
      entries.push({
        dateStr: formatDisplayDateDDMMYYYY(d),
        dayLabel: getWeekdayName(d),
        status: 'Leave',
        kind: 'leave',
        firstIn: '—',
        lastOut: '—',
        workedStr: '00h:00m',
        otStr: '00h:00m'
      });
    }
  });

  const presentScore = fullDays + halfDays * 0.5;
  return {
    entries,
    fullDays,
    halfDays,
    presentScore,
    leaveDays,
    sundayCount,
    holidayCount,
    totalWorkedStr: formatDurationHHMM(totalWorkedMins),
    totalOtStr: formatDurationHHMM(totalOtMins)
  };
}

function openEmpHistoryDrawer() {
  closeEmpDrawers();
  const today = getISTDateString();
  const startEl = document.getElementById('empHistStart');
  const endEl = document.getElementById('empHistEnd');
  if (startEl && !startEl.value) startEl.value = `${today.slice(0, 7)}-01`;
  if (endEl && !endEl.value) endEl.value = today;
  document.getElementById('drawerHistory')?.classList.remove('hidden');
  loadEmployeeHistory();
}

async function loadEmployeeHistory() {
  const startDate = document.getElementById('empHistStart')?.value;
  const endDate = document.getElementById('empHistEnd')?.value;
  const sumEl = document.getElementById('empHistorySummary');
  const listEl = document.getElementById('empHistoryList');
  if (!startDate || !endDate || !sumEl || !listEl) return;

  const report = await buildEmployeeRangeRows(startDate, endDate);
  sumEl.innerHTML = `
    <div class="bg-slate-800 rounded-xl p-2"><span class="text-emerald-400 font-bold">${report.presentScore}</span><br><span class="text-[10px] text-slate-400">Present</span></div>
    <div class="bg-slate-800 rounded-xl p-2"><span class="text-blue-400 font-bold">${report.totalWorkedStr}</span><br><span class="text-[10px] text-slate-400">Worked</span></div>
    <div class="bg-slate-800 rounded-xl p-2"><span class="text-amber-400 font-bold">${report.totalOtStr}</span><br><span class="text-[10px] text-slate-400">Total OT</span></div>
  `;

  listEl.innerHTML = [...report.entries]
    .reverse()
    .map(
      r => `
      <div class="bg-slate-800/80 border border-slate-700/70 rounded-xl px-3 py-2 flex items-center justify-between gap-2">
        <div>
          <p class="font-bold text-white">${r.dateStr} • <span class="font-normal text-slate-300">${r.dayLabel}</span></p>
          <p class="text-[11px] text-slate-400">${r.status} • In: ${r.firstIn} • Out: ${r.lastOut}</p>
        </div>
        <span class="px-2 py-0.5 rounded bg-amber-500/20 text-amber-300 font-bold text-[11px]">OT: ${r.otStr}</span>
      </div>
    `
    )
    .join('');
}

function openEmpDetailsDrawer() {
  closeEmpDrawers();
  const infoEl = document.getElementById('empProfileInfo');
  if (infoEl && currentUser) {
    infoEl.innerHTML = `
      <div><b>Name:</b> ${currentUser.full_name}</div>
      <div><b>Code:</b> ${currentUser.emp_code}</div>
      <div><b>Role:</b> ${getRoleLabel(currentUser.role)}</div>
      <div><b>Site:</b> ${currentLocation?.name || 'Unassigned'}</div>
    `;
  }
  document.getElementById('drawerDetails')?.classList.remove('hidden');
}

async function changeEmployeePin() {
  const msgEl = document.getElementById('empPinMsg');
  const currPin = document.getElementById('empCurrPin')?.value.trim() || '';
  const nextPin = document.getElementById('empNewPin')?.value.trim() || '';

  if (currPin !== String(currentUser.pin_code)) {
    msgEl.className = 'text-xs text-rose-400';
    msgEl.innerText = '❌ Current PIN is incorrect.';
    return;
  }
  if (!/^\d{4,6}$/.test(nextPin)) {
    msgEl.className = 'text-xs text-rose-400';
    msgEl.innerText = '❌ New PIN must be 4 to 6 digits.';
    return;
  }

  const { error } = await db.from('employees').update({ pin_code: nextPin }).eq('id', currentUser.id);
  if (error) {
    msgEl.className = 'text-xs text-rose-400';
    msgEl.innerText = '❌ ' + error.message;
    return;
  }

  currentUser.pin_code = nextPin;
  localStorage.setItem('ks_user', JSON.stringify(currentUser));
  document.getElementById('empCurrPin').value = '';
  document.getElementById('empNewPin').value = '';
  msgEl.className = 'text-xs text-emerald-400 font-medium';
  msgEl.innerText = '✅ PIN updated successfully.';
}

// ================= SUPERVISOR DASHBOARD, HISTORY, PIN & EXPORT =================

async function loadSupervisorDashboard() {
  if (!currentUser) return;
  const today = getISTDateString();
  const ownSiteId = currentUser.assigned_location_id || currentLocation?.id || null;

  document.getElementById('supNameTitle').innerText = `${currentUser.full_name} (${currentUser.emp_code})`;
  document.getElementById('supSiteSubtitle').innerText = `Assigned Site: ${currentLocation?.name || 'Unassigned'} • ${formatDisplayDateDDMMYYYY(today)}`;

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
      supBadge.innerText = `Done (${formatDurationHHMM(selfLog.total_minutes)}) • ${selfLog.status || 'PRESENT'}`;
      supInBtn.classList.add('hidden');
      supOutBtn.classList.add('hidden');
    } else if (selfLog?.clock_in) {
      supBadge.innerText = `Clocked In: ${formatISTTime12(selfLog.clock_in)}`;
      supInBtn.classList.add('hidden');
      supOutBtn.classList.remove('hidden');
    } else {
      supBadge.innerText = 'Not Punched Today';
      supInBtn.classList.remove('hidden');
      supOutBtn.classList.add('hidden');
    }
  }

  refreshSupervisorGPS();

  const staffListEl = document.getElementById('supStaffList');
  const countBadge = document.getElementById('supSiteCountBadge');
  const siteStaff = (allSiteStaff || []).filter(s => s.id !== currentUser.id);
  if (countBadge) countBadge.innerText = `${siteStaff.length} Staff`;

  const logByEmp = new Map((logs || []).map(l => [l.employee_id, l]));
  if (staffListEl) {
    if (!siteStaff.length) {
      staffListEl.innerHTML = '<p class="text-slate-400">No assigned site staff found.</p>';
    } else {
      staffListEl.innerHTML = siteStaff
        .map(emp => {
          const row = logByEmp.get(emp.id);
          const statusText = row?.clock_out
            ? `Done (${formatDurationHHMM(row.total_minutes)})`
            : row?.clock_in
            ? `In: ${formatISTTime12(row.clock_in)}`
            : 'Not Punched';
          return `
            <div class="bg-slate-800/80 border border-slate-700/70 rounded-xl p-3 flex items-center justify-between gap-2">
              <div>
                <p class="font-bold text-white">${emp.full_name} <span class="text-slate-400 font-normal">(${emp.emp_code})</span></p>
                <p class="text-[11px] text-slate-400">${statusText}</p>
              </div>
              <div class="flex gap-1.5">
                <button type="button" onclick="supervisorManualPunch('${emp.id}', 'IN')" class="bg-emerald-600/90 hover:bg-emerald-500 text-white font-bold px-2.5 py-1.5 rounded-lg text-[11px]">
                  In
                </button>
                <button type="button" onclick="supervisorManualPunch('${emp.id}', 'OUT')" class="bg-amber-600/90 hover:bg-amber-500 text-white font-bold px-2.5 py-1.5 rounded-lg text-[11px]">
                  Out
                </button>
              </div>
            </div>
          `;
        })
        .join('');
    }
  }

  loadSupervisorSelfHistory(false);
}

async function supervisorManualPunch(employeeId, type) {
  const now = new Date();
  const today = getISTDateString(now);
  const siteId = currentUser.assigned_location_id || currentLocation?.id || null;

  const { data: existing } = await db
    .from('attendance_logs')
    .select('*')
    .eq('employee_id', employeeId)
    .eq('work_date', today)
    .maybeSingle();

  if (type === 'IN') {
    const payload = {
      employee_id: employeeId,
      location_id: siteId,
      work_date: today,
      clock_in: existing?.clock_in || now.toISOString(),
      status: 'PRESENT',
      marked_by: currentUser.id
    };
    const { error } = existing
      ? await db.from('attendance_logs').update(payload).eq('id', existing.id)
      : await db.from('attendance_logs').insert(payload);

    if (error) {
      showPunchToast('❌ Manual In failed: ' + error.message);
      return;
    }
  } else {
    if (!existing?.clock_in) {
      showPunchToast('❌ Staff must have a Clock In before Clock Out.');
      return;
    }
    const totalMinutes = Math.max(0, Math.round((now - new Date(existing.clock_in)) / 60000));
    const { error } = await db
      .from('attendance_logs')
      .update({
        clock_out: now.toISOString(),
        total_minutes: totalMinutes,
        marked_by: currentUser.id
      })
      .eq('id', existing.id);

    if (error) {
      showPunchToast('❌ Manual Out failed: ' + error.message);
      return;
    }
  }

  showPunchToast(`✅ Recorded manual ${type} for site staff.`);
  await loadSupervisorDashboard();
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

// ================= ADMIN DASHBOARD =================

async function loadAdminDashboard() {
  const today = getISTDateString();
  const { data: logs } = await db
    .from('attendance_logs')
    .select('id')
    .eq('work_date', today);

  const el = document.getElementById('adminSummaryText');
  if (el) {
    el.innerText = `${logs?.length || 0} attendance log(s) recorded today (${formatDisplayDateDDMMYYYY(today)}).`;
  }
}

// ================= BOOTSTRAP =================

window.addEventListener('DOMContentLoaded', async () => {
  const saved = localStorage.getItem('ks_user');
  if (saved) {
    try {
      currentUser = JSON.parse(saved);
      await routeUser();
    } catch {
      localStorage.removeItem('ks_user');
    }
  }
});
