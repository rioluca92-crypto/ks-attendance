const SUPABASE_URL = 'https://uqrzeslpnuylhtntbkrq.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_B9di6WIsE9MWG8x2k7ndrg_L8kPztze';

const db = window.supabase
  ? window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY)
  : null;

const OFFLINE_QUEUE_KEY = 'ks_electro_offline_queue_v1';
const SESSION_KEY = 'ks_electro_session_v1';

let currentUser = null;
let allSites = [];
let allStaff = [];
let allHolidays = [];
let todayLogsCache = [];
let empHistoryCache = [];

let empMap = null;
let empUserMarker = null;
let empSiteCircle = null;
let empCurrentCoords = null;

let supMap = null;
let supUserMarker = null;
let supSiteCircle = null;
let supCurrentCoords = null;

let pendingPunchType = null;
let cameraStream = null;
let capturedSelfieDataUrl = null;

// --- Date / Time (IST) ---
function startISTClock() {
  const tick = () => {
    const el = document.getElementById('uiHeaderClock');
    if (!el) return;
    el.innerText =
      new Date().toLocaleString('en-IN', {
        timeZone: 'Asia/Kolkata',
        weekday: 'short',
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: true
      }) + ' IST';
  };
  tick();
  setInterval(tick, 1000);
}

function getISTDateString(offsetDays = 0) {
  const base = new Date(Date.now() + offsetDays * 86400000);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(base);
  const y = parts.find(p => p.type === 'year')?.value || '2026';
  const m = parts.find(p => p.type === 'month')?.value || '01';
  const d = parts.find(p => p.type === 'day')?.value || '01';
  return `${y}-${m}-${d}`;
}

function getISTNowHHMM() {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).format(new Date());
}

function parseHHMMToMinutes(hhmm) {
  if (!hhmm || !hhmm.includes(':')) return null;
  const [h, m] = hhmm.split(':').map(Number);
  if (Number.isNaN(h) || Number.isNaN(m)) return null;
  return h * 60 + m;
}

function formatMinutesToHHMM(totalMin) {
  const safe = Math.max(0, Math.round(Number(totalMin) || 0));
  const h = String(Math.floor(safe / 60)).padStart(2, '0');
  const m = String(safe % 60).padStart(2, '0');
  return `${h}h:${m}m`;
}

// --- Roles & Diagnostics ---
function isAdminRole(role) {
  return String(role || '').trim().toLowerCase() === 'admin';
}

function isSupervisorRole(role) {
  const r = String(role || '').trim().toLowerCase();
  return r === 'supervisor' || r === 'site_supervisor';
}

function showFatalError(where, err) {
  console.error(where, err);
  document.getElementById('uiFatalErrorBox')?.remove();
  document.body.insertAdjacentHTML(
    'beforeend',
    `<div id="uiFatalErrorBox" style="position:fixed;inset:14px;z-index:9999;background:#1e1b4b;color:#fecaca;border:1px solid #f43f5e;border-radius:18px;padding:16px;font-size:12px;overflow:auto;box-shadow:0 24px 60px rgba(0,0,0,.85);">
      <p style="font-weight:800;font-size:13px;margin-bottom:6px;">${where}</p>
      <pre style="white-space:pre-wrap;font-family:monospace;">${String((err && (err.stack || err.message)) || err)}</pre>
      <div style="display:flex;gap:8px;margin-top:12px;">
        <button onclick="logout()" style="background:#f43f5e;color:#fff;padding:8px 14px;border-radius:10px;font-weight:800;">Log Out</button>
        <button onclick="location.reload()" style="background:#334155;color:#fff;padding:8px 14px;border-radius:10px;font-weight:800;">Reload</button>
      </div>
    </div>`
  );
}

function showEmpToast(msg) {
  const box = document.getElementById('uiEmpToast');
  const txt = document.getElementById('uiEmpToastText');
  if (!box || !txt) return;
  txt.innerText = msg;
  box.classList.remove('hidden');
  clearTimeout(window._empToastTimer);
  window._empToastTimer = setTimeout(() => box.classList.add('hidden'), 4500);
}

function togglePinVisibility() {
  const input = document.getElementById('uiLoginPin');
  const btn = document.getElementById('uiTogglePinBtn');
  if (!input || !btn) return;
  if (input.type === 'password') {
    input.type = 'text';
    btn.innerText = 'Hide';
  } else {
    input.type = 'password';
    btn.innerText = 'Show';
  }
}

// --- Offline Queue ---
function getOfflineQueue() {
  try {
    return JSON.parse(localStorage.getItem(OFFLINE_QUEUE_KEY) || '[]');
  } catch {
    return [];
  }
}

function saveOfflineQueue(q) {
  localStorage.setItem(OFFLINE_QUEUE_KEY, JSON.stringify(q));
  updateOfflineQueueBadge();
}

function updateOfflineQueueBadge() {
  const btn = document.getElementById('uiSyncBtn');
  if (!btn) return;
  const q = getOfflineQueue();
  if (q.length > 0) {
    btn.innerText = `Sync (${q.length})`;
    btn.classList.remove('hidden');
  } else {
    btn.classList.add('hidden');
  }
}

async function syncOfflineQueue() {
  if (!db || !navigator.onLine) return;
  const q = getOfflineQueue();
  if (!q.length) return;
  const pending = [];
  for (const item of q) {
    const { error } = await db.from('attendance_logs').insert([item.payload]);
    if (error) pending.push(item);
  }
  saveOfflineQueue(pending);
  if (currentUser) {
    if (isSupervisorRole(currentUser.role)) await loadSupervisorDashboard();
    else if (!isAdminRole(currentUser.role)) await loadEmployeeDashboard();
  }
}

async function runAutoClockOutCheck() {
  if (!db || !navigator.onLine || !allSites.length) return;
  const today = getISTDateString(0);
  const nowMin = parseHHMMToMinutes(getISTNowHHMM());
  if (nowMin === null) return;

  const { data: openLogs } = await db
    .from('attendance_logs')
    .select('*')
    .eq('work_date', today)
    .is('clock_out_time', null);

  for (const log of openLogs || []) {
    const site = allSites.find(s => String(s.id) === String(log.location_id));
    const autoOutMin = parseHHMMToMinutes(site?.auto_clock_out || '20:00');
    if (autoOutMin !== null && nowMin >= autoOutMin) {
      await db
        .from('attendance_logs')
        .update({
          clock_out_time: site?.auto_clock_out || '20:00',
          status: log.status || 'Auto-Out'
        })
        .eq('id', log.id);
    }
  }
}

// --- Auth & App Boot ---
async function login() {
  const code = (document.getElementById('uiLoginId')?.value || '').trim().toUpperCase();
  const pin = (document.getElementById('uiLoginPin')?.value || '').trim();
  const errEl = document.getElementById('uiLoginError');
  if (errEl) errEl.innerText = '';

  if (!code || !pin) {
    if (errEl) errEl.innerText = 'Please enter Staff ID and PIN.';
    return;
  }
  if (!db) {
    if (errEl) errEl.innerText = 'Supabase is not configured.';
    return;
  }

  try {
    const { data, error } = await db
      .from('employees')
      .select('*')
      .ilike('emp_code', code)
      .eq('pin', pin)
      .maybeSingle();

    if (error || !data) {
      if (errEl) errEl.innerText = 'Invalid Staff ID or PIN.';
      return;
    }

    currentUser = data;
    localStorage.setItem(SESSION_KEY, JSON.stringify(data));
    await initApp();
  } catch (err) {
    showFatalError('login()', err);
  }
}

function logout() {
  localStorage.removeItem(SESSION_KEY);
  currentUser = null;
  stopCamera();
  document.getElementById('uiFatalErrorBox')?.remove();
  document.getElementById('uiEmpScreen')?.classList.add('hidden');
  document.getElementById('uiSupScreen')?.classList.add('hidden');
  document.getElementById('uiAdminScreen')?.classList.add('hidden');
  document.getElementById('uiLoginScreen')?.classList.remove('hidden');
}

async function initApp() {
  try {
    document.getElementById('uiLoginScreen')?.classList.add('hidden');
    updateOfflineQueueBadge();

    const [{ data: sitesData }, { data: staffData }, { data: holData }] = await Promise.all([
      db.from('locations').select('*').order('name'),
      db.from('employees').select('*').order('full_name'),
      db.from('holidays').select('*').order('holiday_date', { ascending: false })
    ]);

    allSites = sitesData || [];
    allStaff = staffData || [];
    allHolidays = holData || [];

    if (navigator.onLine) {
      await runAutoClockOutCheck();
      await syncOfflineQueue();
    }

    if (isAdminRole(currentUser.role)) {
      document.getElementById('uiAdminScreen')?.classList.remove('hidden');
      const accName = document.getElementById('uiAdminAccountName');
      if (accName) accName.innerText = `${currentUser.full_name} (${currentUser.emp_code})`;
      switchTab('uiAdminLogsPanel');
      await loadAdminDashboard();
    } else if (isSupervisorRole(currentUser.role)) {
      document.getElementById('uiSupScreen')?.classList.remove('hidden');
      setSupervisorSection('uiSupLandingSec');
      await loadSupervisorDashboard();
    } else {
      document.getElementById('uiEmpScreen')?.classList.remove('hidden');
      closeEmpPanels();
      await loadEmployeeDashboard();
    }
  } catch (err) {
    showFatalError('initApp()', err);
  }
}

// --- Geo & Map Helpers ---
function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = d => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function attachMapTileLayer(mapInstance) {
  const darkLayer = L.tileLayer('https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png', {
    maxZoom: 19,
    subdomains: 'abcd',
    attribution: '&copy; CARTO &copy; OpenStreetMap'
  });
  const osmLayer = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; OpenStreetMap'
  });
  let errs = 0;
  let switched = false;
  darkLayer.on('tileerror', () => {
    errs += 1;
    if (!switched && errs >= 3) {
      switched = true;
      mapInstance.removeLayer(darkLayer);
      osmLayer.addTo(mapInstance);
      mapInstance.invalidateSize();
    }
  });
  darkLayer.on('load', () => mapInstance.invalidateSize());
  osmLayer.on('load', () => mapInstance.invalidateSize());
  darkLayer.addTo(mapInstance);
}

function getAssignedSite() {
  if (!currentUser || !allSites.length) return null;
  return (
    allSites.find(s => String(s.id) === String(currentUser.location_id)) ||
    allSites[0] ||
    null
  );
}

// --- Employee Dashboard & History ---
function closeEmpPanels() {
  document.getElementById('uiEmpMenuPanel')?.classList.add('hidden');
  document.getElementById('uiEmpProfilePanel')?.classList.add('hidden');
  setEmpNavActive('clock');
}

function setEmpNavActive(tab) {
  const active = 'py-3.5 text-sky-400 border-b-2 border-sky-400 transition';
  const idle = 'py-3.5 text-slate-400 hover:text-white transition';
  const c = document.getElementById('uiEmpNavClock');
  const m = document.getElementById('uiEmpNavMenu');
  const p = document.getElementById('uiEmpNavProfile');
  if (c) c.className = tab === 'clock' ? active : idle;
  if (m) m.className = tab === 'menu' ? active : idle;
  if (p) p.className = tab === 'profile' ? active : idle;
}

function toggleEmpPanel(panelId) {
  const el = document.getElementById(panelId);
  if (!el) return;
  const open = !el.classList.contains('hidden');
  closeEmpPanels();
  if (!open) {
    el.classList.remove('hidden');
    setEmpNavActive(panelId === 'uiEmpMenuPanel' ? 'menu' : 'profile');
  }
}

function openEmpMenu() {
  const startEl = document.getElementById('uiEmpRangeStart');
  const endEl = document.getElementById('uiEmpRangeEnd');
  if (startEl && !startEl.value) startEl.value = getISTDateString(-14);
  if (endEl && !endEl.value) endEl.value = getISTDateString(0);
  toggleEmpPanel('uiEmpMenuPanel');
  renderEmployeeHistory();
}

function renderEmployeeHistory() {
  const start = document.getElementById('uiEmpRangeStart')?.value || getISTDateString(-14);
  const end = document.getElementById('uiEmpRangeEnd')?.value || getISTDateString(0);
  const rangeEl = document.getElementById('uiEmpHistoryRange');
  const listEl = document.getElementById('uiEmpHistoryList');
  if (rangeEl) rangeEl.innerText = `${start} to ${end}`;
  if (!listEl) return;

  const filtered = empHistoryCache.filter(r => r.work_date >= start && r.work_date <= end);
  if (!filtered.length) {
    listEl.innerHTML = '<p class="text-slate-400 text-center py-4">No records in selected range.</p>';
    return;
  }

  listEl.innerHTML = filtered
    .map(
      r => `<div class="bg-slate-950/80 border border-slate-800 rounded-xl p-3 flex items-center justify-between gap-2">
        <div>
          <p class="font-bold text-white tabular-nums">${r.work_date}</p>
          <p class="text-[11px] text-slate-400 tabular-nums">In: ${r.clock_in_time || '--'} • Out: ${r.clock_out_time || '--'}</p>
        </div>
        <span class="text-[10px] font-extrabold px-2.5 py-1 rounded-lg bg-sky-500/15 text-sky-300 border border-sky-400/25">
          ${r.status || 'Present'}
        </span>
      </div>`
    )
    .join('');
}

async function loadEmployeeDashboard() {
  const site = getAssignedSite();
  const shortName = document.getElementById('uiEmpShortName');
  const fullName = document.getElementById('uiEmpFullName');
  const roleText = document.getElementById('uiEmpRoleText');
  const siteTitle = document.getElementById('uiEmpSiteTitle');
  const siteMeta = document.getElementById('uiEmpSiteMeta');

  if (shortName) shortName.innerText = currentUser.full_name || currentUser.emp_code;
  if (fullName) fullName.innerText = `${currentUser.full_name} (${currentUser.emp_code})`;
  if (roleText) roleText.innerText = `Role: ${currentUser.role || 'Employee'}`;
  if (siteTitle) siteTitle.innerText = site ? site.name : 'No Site Assigned';
  if (siteMeta) {
    siteMeta.innerText = site
      ? `Site: ${site.name} • Radius: ${site.radius_m || 150}m`
      : 'Site: Unassigned';
  }

  const { data: logs } = await db
    .from('attendance_logs')
    .select('*')
    .eq('employee_id', currentUser.id)
    .order('work_date', { ascending: false })
    .limit(60);

  empHistoryCache = logs || [];

  let totalWorkedMin = 0;
  let totalOtMin = 0;
  let presentDays = 0;
  const shiftMin = site?.shift_minutes || 480;

  for (const l of empHistoryCache) {
    if (l.clock_in_time) presentDays += 1;
    const inM = parseHHMMToMinutes(l.clock_in_time);
    const outM = parseHHMMToMinutes(l.clock_out_time);
    if (inM !== null && outM !== null && outM >= inM) {
      const dur = outM - inM;
      totalWorkedMin += dur;
      if (dur > shiftMin + (site?.ot_grace_minutes || 30)) {
        totalOtMin += dur - shiftMin;
      }
    }
  }

  const pEl = document.getElementById('uiEmpStatPresent');
  const otEl = document.getElementById('uiEmpStatOT');
  const wEl = document.getElementById('uiEmpStatWorked');
  if (pEl) pEl.innerText = String(presentDays);
  if (otEl) otEl.innerText = formatMinutesToHHMM(totalOtMin);
  if (wEl) wEl.innerText = formatMinutesToHHMM(totalWorkedMin);

  const today = getISTDateString(0);
  const todayLog = empHistoryCache.find(l => l.work_date === today);
  const lastOutLog = empHistoryCache.find(l => l.clock_out_time);

  const lastPunchEl = document.getElementById('uiEmpLastPunch');
  if (lastPunchEl) {
    lastPunchEl.innerText = lastOutLog
      ? `Last out: ${lastOutLog.work_date} ${lastOutLog.clock_out_time}`
      : 'Last out: --';
  }

  const inBtn = document.getElementById('uiEmpClockInBtn');
  const outBtn = document.getElementById('uiEmpClockOutBtn');
  const statusEl = document.getElementById('uiEmpTodayStatus');

  if (!todayLog) {
    inBtn?.classList.remove('hidden');
    outBtn?.classList.add('hidden');
    if (statusEl) statusEl.innerText = 'Not Punched Today';
  } else if (!todayLog.clock_out_time) {
    inBtn?.classList.add('hidden');
    outBtn?.classList.remove('hidden');
    if (statusEl) statusEl.innerText = `Clocked In (${todayLog.clock_in_time})`;
  } else {
    inBtn?.classList.remove('hidden');
    outBtn?.classList.add('hidden');
    if (statusEl) statusEl.innerText = `Done (${todayLog.clock_in_time}–${todayLog.clock_out_time})`;
  }

  initEmployeeMap(site);
  refreshGPS();
  setTimeout(() => empMap && empMap.invalidateSize(), 200);
}

function initEmployeeMap(site) {
  const container = document.getElementById('uiEmpMap');
  if (!container || typeof L === 'undefined') return;
  const lat = Number(site?.latitude) || 26.48;
  const lng = Number(site?.longitude) || 90.56;
  const radius = Number(site?.radius_m) || 150;

  if (!empMap) {
    empMap = L.map('uiEmpMap', { zoomControl: false }).setView([lat, lng], 16);
    attachMapTileLayer(empMap);
  } else {
    empMap.setView([lat, lng], 16);
  }

  if (empSiteCircle) {
    empMap.removeLayer(empSiteCircle);
    empSiteCircle = null;
  }
  if (site && site.latitude && site.longitude) {
    empSiteCircle = L.circle([Number(site.latitude), Number(site.longitude)], {
      radius,
      color: '#38bdf8',
      fillColor: '#38bdf8',
      fillOpacity: 0.14,
      weight: 2
    }).addTo(empMap);
  }
}

function refreshGPS() {
  const readout = document.getElementById('uiGpsReadout');
  const badge = document.getElementById('uiEmpZoneBadge');
  const detail = document.getElementById('uiEmpZoneDetail');
  const inBtn = document.getElementById('uiEmpClockInBtn');
  const outBtn = document.getElementById('uiEmpClockOutBtn');

  if (!navigator.geolocation) {
    if (readout) readout.innerText = 'GPS not supported';
    return;
  }
  if (readout) readout.innerText = 'Locating...';

  navigator.geolocation.getCurrentPosition(
    pos => {
      const { latitude, longitude, accuracy } = pos.coords;
      empCurrentCoords = { latitude, longitude, accuracy };
      if (readout) readout.innerText = `±${Math.round(accuracy)}m • ${latitude.toFixed(5)}, ${longitude.toFixed(5)}`;

      if (empMap) {
        if (!empUserMarker) {
          empUserMarker = L.circleMarker([latitude, longitude], {
            radius: 7,
            color: '#fff',
            weight: 2,
            fillColor: '#10b981',
            fillOpacity: 1
          }).addTo(empMap);
        } else {
          empUserMarker.setLatLng([latitude, longitude]);
        }
        empMap.panTo([latitude, longitude]);
      }

      const site = getAssignedSite();
      if (site && site.latitude && site.longitude) {
        const dist = haversineMeters(latitude, longitude, Number(site.latitude), Number(site.longitude));
        const radius = Number(site.radius_m) || 150;
        const inside = dist <= radius;
        if (badge) {
          badge.innerText = inside ? 'INSIDE GEOFENCE' : 'OUTSIDE GEOFENCE';
          badge.className = inside
            ? 'text-[10px] font-extrabold uppercase tracking-widest text-emerald-400'
            : 'text-[10px] font-extrabold uppercase tracking-widest text-rose-400';
        }
        if (detail) detail.innerText = `${Math.round(dist)}m from ${site.name} (${radius}m zone)`;
        if (inBtn) inBtn.disabled = !inside;
        if (outBtn) outBtn.disabled = !inside;
      } else {
        if (inBtn) inBtn.disabled = false;
        if (outBtn) outBtn.disabled = false;
      }
    },
    err => {
      if (readout) readout.innerText = `GPS: ${err.message}`;
      if (detail) detail.innerText = 'Allow location permission to punch';
    },
    { enableHighAccuracy: true, timeout: 12000, maximumAge: 5000 }
  );
}

// --- Camera Selfie & Punch ---
function initiatePunch(type) {
  pendingPunchType = type;
  openSelfieDrawer(type === 'IN' ? 'Clock In Selfie' : 'Clock Out Selfie');
}

function openSelfieDrawer(title) {
  capturedSelfieDataUrl = null;
  document.getElementById('uiSelfieDrawer')?.classList.remove('hidden');
  const tEl = document.getElementById('uiSelfieTitle');
  if (tEl && title) tEl.innerText = title;
  document.getElementById('uiSelfieImg')?.classList.add('hidden');
  document.getElementById('uiConfirmPunchBtn')?.classList.add('hidden');
  document.getElementById('uiCameraPlaceholder')?.classList.remove('hidden');
  startCamera();
}

function cancelSelfieDrawer() {
  stopCamera();
  pendingPunchType = null;
  capturedSelfieDataUrl = null;
  document.getElementById('uiSelfieDrawer')?.classList.add('hidden');
}

async function startCamera() {
  const video = document.getElementById('uiCameraVideo');
  const placeholder = document.getElementById('uiCameraPlaceholder');
  const snapBtn = document.getElementById('uiSnapBtn');
  if (!navigator.mediaDevices || !video) return;
  try {
    stopCamera();
    cameraStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'user' },
      audio: false
    });
    video.srcObject = cameraStream;
    video.classList.remove('hidden');
    placeholder?.classList.add('hidden');
    snapBtn?.classList.remove('hidden');
  } catch (e) {
    if (placeholder) {
      placeholder.innerText = `Camera error: ${e.message}`;
      placeholder.classList.remove('hidden');
    }
  }
}

function stopCamera() {
  if (cameraStream) {
    cameraStream.getTracks().forEach(t => t.stop());
    cameraStream = null;
  }
  document.getElementById('uiCameraVideo')?.classList.add('hidden');
  document.getElementById('uiSnapBtn')?.classList.add('hidden');
}

function captureSelfie() {
  const video = document.getElementById('uiCameraVideo');
  const canvas = document.getElementById('uiSelfieCanvas');
  const img = document.getElementById('uiSelfieImg');
  if (!video || !canvas || !img) return;
  canvas.width = video.videoWidth || 480;
  canvas.height = video.videoHeight || 480;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
  capturedSelfieDataUrl = canvas.toDataURL('image/jpeg', 0.75);
  img.src = capturedSelfieDataUrl;
  img.classList.remove('hidden');
  stopCamera();
  if (pendingPunchType) {
    document.getElementById('uiConfirmPunchBtn')?.classList.remove('hidden');
  }
}

async function confirmPendingPunch() {
  if (!pendingPunchType || !currentUser) return;
  const site = getAssignedSite();
  const today = getISTDateString(0);
  const nowTime = getISTNowHHMM();
  const coords = empCurrentCoords || supCurrentCoords || {};

  const payload = {
    employee_id: currentUser.id,
    location_id: site ? site.id : currentUser.location_id || null,
    work_date: today,
    clock_in_time: pendingPunchType === 'IN' ? nowTime : null,
    clock_out_time: pendingPunchType === 'OUT' ? nowTime : null,
    lat: coords.latitude || null,
    lng: coords.longitude || null,
    selfie_url: capturedSelfieDataUrl || null,
    status: 'Present'
  };

  try {
    if (pendingPunchType === 'OUT') {
      const { data: openRow } = await db
        .from('attendance_logs')
        .select('id')
        .eq('employee_id', currentUser.id)
        .eq('work_date', today)
        .is('clock_out_time', null)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (openRow && navigator.onLine) {
        await db
          .from('attendance_logs')
          .update({ clock_out_time: nowTime, selfie_url: capturedSelfieDataUrl || undefined })
          .eq('id', openRow.id);
      } else if (!navigator.onLine) {
        const q = getOfflineQueue();
        q.push({ payload: { ...payload, clock_out_time: nowTime } });
        saveOfflineQueue(q);
      }
    } else if (navigator.onLine) {
      await db.from('attendance_logs').insert([payload]);
    } else {
      const q = getOfflineQueue();
      q.push({ payload });
      saveOfflineQueue(q);
    }

    const doneType = pendingPunchType;
    cancelSelfieDrawer();
    showEmpToast(`Clock ${doneType} recorded at ${nowTime} IST`);

    if (isSupervisorRole(currentUser.role)) await loadSupervisorDashboard();
    else await loadEmployeeDashboard();
  } catch (err) {
    showFatalError('confirmPendingPunch()', err);
  }
}

async function changeOwnPin() {
  const curr = (document.getElementById('uiEmpCurrPin')?.value || '').trim();
  const next = (document.getElementById('uiEmpNewPin')?.value || '').trim();
  const msg = document.getElementById('uiEmpPinMsg');
  if (!msg) return;
  if (curr !== String(currentUser.pin)) {
    msg.className = 'text-xs text-rose-400 font-semibold';
    msg.innerText = 'Current PIN is incorrect.';
    return;
  }
  if (!/^\d{4,6}$/.test(next)) {
    msg.className = 'text-xs text-amber-300 font-semibold';
    msg.innerText = 'New PIN must be 4–6 digits.';
    return;
  }
  const { error } = await db.from('employees').update({ pin: next }).eq('id', currentUser.id);
  if (error) {
    msg.className = 'text-xs text-rose-400';
    msg.innerText = error.message;
    return;
  }
  currentUser.pin = next;
  localStorage.setItem(SESSION_KEY, JSON.stringify(currentUser));
  msg.className = 'text-xs text-emerald-400 font-semibold';
  msg.innerText = 'PIN updated.';
}

// --- Supervisor Dashboard ---
function setSupervisorSection(secId) {
  document.querySelectorAll('.ui-sup-sec').forEach(el => el.classList.add('hidden'));
  document.getElementById(secId)?.classList.remove('hidden');

  const map = {
    uiSupLandingSec: 'uiSupNavLanding',
    uiSupMenuSec: 'uiSupNavMenu',
    uiSupProfileSec: 'uiSupNavProfile'
  };
  const active = 'py-3.5 text-sky-400 border-b-2 border-sky-400 transition';
  const idle = 'py-3.5 text-slate-400 hover:text-white transition';
  Object.entries(map).forEach(([id, btnId]) => {
    const b = document.getElementById(btnId);
    if (b) b.className = id === secId ? active : idle;
  });

  if (secId === 'uiSupLandingSec') {
    setTimeout(() => supMap && supMap.invalidateSize(), 150);
  }
}

function switchSupMenuTab(panelId) {
  document.querySelectorAll('.ui-sup-panel').forEach(p => p.classList.add('hidden'));
  document.getElementById(panelId)?.classList.remove('hidden');
}

async function loadSupervisorDashboard() {
  const site = getAssignedSite();
  const banner = document.getElementById('uiSupSiteBanner');
  const nameEl = document.getElementById('uiSupName');
  const siteInfo = document.getElementById('uiSupSiteInfo');
  const holTag = document.getElementById('uiSupHolSiteTag');
  const crewSel = document.getElementById('uiSupCrewSelect');

  if (banner) banner.innerText = `Site: ${site ? site.name : 'Unassigned'}`;
  if (nameEl) nameEl.innerText = `${currentUser.full_name} (${currentUser.emp_code})`;
  if (siteInfo) siteInfo.innerText = `Site: ${site ? site.name : 'Unassigned'}`;
  if (holTag) holTag.innerText = site ? site.name : 'Own Site';

  if (crewSel) {
    const siteCrew = site
      ? allStaff.filter(s => String(s.location_id) === String(site.id))
      : allStaff;
    crewSel.innerHTML = siteCrew
      .map(s => `<option value="${s.id}">${s.full_name} (${s.emp_code})</option>`)
      .join('');
  }

  const container = document.getElementById('uiSupMap');
  if (container && typeof L !== 'undefined') {
    const lat = Number(site?.latitude) || 26.48;
    const lng = Number(site?.longitude) || 90.56;
    if (!supMap) {
      supMap = L.map('uiSupMap', { zoomControl: false }).setView([lat, lng], 15);
      attachMapTileLayer(supMap);
    } else {
      supMap.setView([lat, lng], 15);
    }
    if (supSiteCircle) supMap.removeLayer(supSiteCircle);
    if (site && site.latitude && site.longitude) {
      supSiteCircle = L.circle([Number(site.latitude), Number(site.longitude)], {
        radius: Number(site.radius_m) || 150,
        color: '#38bdf8',
        fillColor: '#38bdf8',
        fillOpacity: 0.14
      }).addTo(supMap);
    }
  }
  refreshSupervisorGPS();
}

function refreshSupervisorGPS() {
  const badge = document.getElementById('uiSupZoneBadge');
  const detail = document.getElementById('uiSupGeoDetail');
  const inBtn = document.getElementById('uiSupClockInBtn');
  const outBtn = document.getElementById('uiSupClockOutBtn');
  if (!navigator.geolocation) return;

  navigator.geolocation.getCurrentPosition(
    pos => {
      const { latitude, longitude, accuracy } = pos.coords;
      supCurrentCoords = { latitude, longitude, accuracy };
      if (detail) detail.innerText = `±${Math.round(accuracy)}m • ${latitude.toFixed(5)}, ${longitude.toFixed(5)}`;
      if (supMap) {
        if (!supUserMarker) {
          supUserMarker = L.circleMarker([latitude, longitude], {
            radius: 7,
            color: '#fff',
            weight: 2,
            fillColor: '#10b981',
            fillOpacity: 1
          }).addTo(supMap);
        } else {
          supUserMarker.setLatLng([latitude, longitude]);
        }
      }
      const site = getAssignedSite();
      if (site && site.latitude && site.longitude) {
        const dist = haversineMeters(latitude, longitude, Number(site.latitude), Number(site.longitude));
        const radius = Number(site.radius_m) || 150;
        const inside = dist <= radius;
        if (badge) {
          badge.innerText = inside ? 'INSIDE GEOFENCE' : 'OUTSIDE GEOFENCE';
          badge.className = inside
            ? 'text-[10px] font-extrabold uppercase tracking-widest text-emerald-400'
            : 'text-[10px] font-extrabold uppercase tracking-widest text-rose-400';
        }
        if (inBtn) inBtn.disabled = !inside;
        if (outBtn) outBtn.disabled = !inside;
      } else {
        if (inBtn) inBtn.disabled = false;
        if (outBtn) outBtn.disabled = false;
      }
    },
    err => {
      if (detail) detail.innerText = `GPS: ${err.message}`;
    },
    { enableHighAccuracy: true, timeout: 12000 }
  );
}

async function submitManualAttendance() {
  const empId = document.getElementById('uiSupCrewSelect')?.value;
  const type = document.getElementById('uiSupManualType')?.value || 'IN';
  const status = document.getElementById('uiSupManualStatus')?.value || 'Present';
  const remark = (document.getElementById('uiSupManualRemark')?.value || '').trim();
  const msg = document.getElementById('uiSupManualMsg');
  const site = getAssignedSite();
  const today = getISTDateString(0);
  const nowTime = getISTNowHHMM();

  if (!empId) return;
  const payload = {
    employee_id: empId,
    location_id: site?.id || null,
    work_date: today,
    clock_in_time: type === 'IN' ? nowTime : null,
    clock_out_time: type === 'OUT' ? nowTime : null,
    status: `Manual (${status})`,
    remark
  };
  const { error } = await db.from('attendance_logs').insert([payload]);
  if (msg) {
    msg.className = error ? 'text-xs text-rose-400' : 'text-xs text-emerald-400 font-semibold';
    msg.innerText = error ? error.message : 'Manual entry saved.';
  }
}

async function addSupervisorSiteHoliday() {
  const title = (document.getElementById('uiSupHolTitle')?.value || '').trim();
  const date = document.getElementById('uiSupHolDate')?.value;
  const msg = document.getElementById('uiSupHolMsg');
  const site = getAssignedSite();
  if (!title || !date) return;

  const { error } = await db.from('holidays').insert([
    { title, holiday_date: date, location_id: site?.id || null }
  ]);
  if (msg) {
    msg.className = error ? 'text-xs text-rose-400' : 'text-xs text-emerald-400 font-semibold';
    msg.innerText = error ? error.message : 'Holiday added.';
  }
}

async function changeSupervisorPin() {
  const curr = (document.getElementById('uiSupCurrPin')?.value || '').trim();
  const next = (document.getElementById('uiSupNewPin')?.value || '').trim();
  const msg = document.getElementById('uiSupPinMsg');
  if (!msg) return;
  if (curr !== String(currentUser.pin)) {
    msg.className = 'text-xs text-rose-400';
    msg.innerText = 'Current PIN incorrect.';
    return;
  }
  const { error } = await db.from('employees').update({ pin: next }).eq('id', currentUser.id);
  if (error) {
    msg.className = 'text-xs text-rose-400';
    msg.innerText = error.message;
    return;
  }
  currentUser.pin = next;
  msg.className = 'text-xs text-emerald-400 font-semibold';
  msg.innerText = 'PIN updated.';
}

// --- Admin Dashboard ---
function switchTab(panelId) {
  document.querySelectorAll('.ui-admin-panel').forEach(p => p.classList.add('hidden'));
  document.getElementById(panelId)?.classList.remove('hidden');

  const btnMap = {
    uiAdminLogsPanel: 'uiAdminTabLogs',
    uiAdminSitesPanel: 'uiAdminTabSites',
    uiAdminStaffPanel: 'uiAdminTabStaff',
    uiAdminHolidaysPanel: 'uiAdminTabHolidays',
    uiAdminAccountPanel: 'uiAdminTabAccount'
  };
  Object.entries(btnMap).forEach(([pId, bId]) => {
    const b = document.getElementById(bId);
    if (!b) return;
    b.className =
      pId === panelId
        ? 'bg-sky-400 text-slate-950 py-2 px-1 rounded-xl'
        : 'bg-slate-800 text-slate-300 py-2 px-1 rounded-xl';
  });
}

async function loadAdminDashboard() {
  const today = getISTDateString(0);
  const { data: logs } = await db
    .from('attendance_logs')
    .select('*')
    .eq('work_date', today)
    .order('created_at', { ascending: false });

  todayLogsCache = logs || [];

  const kpiStaff = document.getElementById('uiKpiStaff');
  const kpiPresent = document.getElementById('uiKpiPresent');
  const kpiLeave = document.getElementById('uiKpiLeave');
  const kpiHolidays = document.getElementById('uiKpiHolidays');

  const presentIds = new Set(todayLogsCache.filter(l => l.clock_in_time).map(l => l.employee_id));
  if (kpiStaff) kpiStaff.innerText = String(allStaff.length);
  if (kpiPresent) kpiPresent.innerText = String(presentIds.size);
  if (kpiLeave) kpiLeave.innerText = String(Math.max(0, allStaff.length - presentIds.size));
  if (kpiHolidays) kpiHolidays.innerText = String(allHolidays.length);

  const siteFilter = document.getElementById('uiLogSiteFilter');
  const empSiteSel = document.getElementById('uiNewEmpSite');
  const holSiteSel = document.getElementById('uiHolSite');
  const addCrewSel = document.getElementById('uiAddLogCrew');

  const siteOpts = allSites.map(s => `<option value="${s.id}">${s.name}</option>`).join('');
  if (siteFilter) siteFilter.innerHTML = '<option value="">All Sites</option>' + siteOpts;
  if (empSiteSel) empSiteSel.innerHTML = siteOpts;
  if (holSiteSel) holSiteSel.innerHTML = '<option value="">All Sites</option>' + siteOpts;
  if (addCrewSel) {
    addCrewSel.innerHTML = allStaff
      .map(e => `<option value="${e.id}">${e.full_name} (${e.emp_code})</option>`)
      .join('');
  }

  applyAdminLogFilters();
  renderSitesList();
  renderStaffList();
  renderHolidaysList();
}

function applyAdminLogFilters() {
  const siteId = document.getElementById('uiLogSiteFilter')?.value || '';
  const statusFilter = document.getElementById('uiLogStatusFilter')?.value || 'ALL';
  const listEl = document.getElementById('uiAdminLogsList');
  if (!listEl) return;

  const staffMap = new Map(allStaff.map(e => [String(e.id), e]));
  const siteMap = new Map(allSites.map(s => [String(s.id), s]));

  const rows = todayLogsCache.filter(l => {
    if (siteId && String(l.location_id) !== siteId) return false;
    if (statusFilter === 'ACTIVE' && l.clock_out_time) return false;
    if (statusFilter !== 'ALL' && statusFilter !== 'ACTIVE') {
      if (!String(l.status || '').toUpperCase().includes(statusFilter)) return false;
    }
    return true;
  });

  if (!rows.length) {
    listEl.innerHTML = '<p class="text-xs text-slate-400 text-center py-4">No matching punches today.</p>';
    return;
  }

  listEl.innerHTML = rows
    .map(l => {
      const emp = staffMap.get(String(l.employee_id));
      const site = siteMap.get(String(l.location_id));
      return `<div class="bg-slate-900/90 border border-slate-800 rounded-2xl p-3.5 flex items-center justify-between gap-2">
        <div class="min-w-0">
          <p class="text-xs font-extrabold text-white truncate">${emp ? emp.full_name : l.employee_id} <span class="text-slate-400 font-semibold">(${emp?.emp_code || ''})</span></p>
          <p class="text-[11px] text-slate-400 truncate">${site?.name || 'Site'} • In ${l.clock_in_time || '--'} • Out ${l.clock_out_time || 'Open'}</p>
        </div>
        <span class="shrink-0 text-[10px] font-extrabold px-2.5 py-1 rounded-lg bg-sky-500/15 text-sky-300 border border-sky-400/25">
          ${l.status || 'Present'}
        </span>
      </div>`;
    })
    .join('');
}

function renderSitesList() {
  const el = document.getElementById('uiSitesList');
  if (!el) return;
  el.innerHTML = allSites
    .map(
      s => `<div class="bg-slate-900/90 border border-slate-800 rounded-2xl p-3.5 flex items-center justify-between gap-2">
        <div>
          <p class="text-xs font-extrabold text-white">${s.name}</p>
          <p class="text-[11px] text-slate-400 tabular-nums">Radius: ${s.radius_m || 150}m • Shift: ${s.shift_start || '09:00'}–${s.shift_end || '17:00'}</p>
        </div>
      </div>`
    )
    .join('');
}

function renderStaffList() {
  const el = document.getElementById('uiStaffList');
  const roleFilter = document.getElementById('uiStaffRoleFilter')?.value || 'ALL';
  if (!el) return;
  const siteMap = new Map(allSites.map(s => [String(s.id), s.name]));
  const filtered = allStaff.filter(
    e => roleFilter === 'ALL' || String(e.role || '').toLowerCase() === roleFilter
  );
  el.innerHTML = filtered
    .map(
      e => `<div class="bg-slate-900/90 border border-slate-800 rounded-2xl p-3.5 flex items-center justify-between gap-2">
        <div>
          <p class="text-xs font-extrabold text-white">${e.full_name} <span class="text-sky-400">(${e.emp_code})</span></p>
          <p class="text-[11px] text-slate-400">${e.role || 'employee'} • ${siteMap.get(String(e.location_id)) || 'Unassigned'}</p>
        </div>
      </div>`
    )
    .join('');
}

function renderHolidaysList() {
  const el = document.getElementById('uiHolidaysList');
  if (!el) return;
  el.innerHTML = allHolidays
    .map(
      h => `<div class="bg-slate-900/90 border border-slate-800 rounded-2xl p-3 flex items-center justify-between">
        <span class="text-xs font-bold text-white">${h.title}</span>
        <span class="text-[11px] font-extrabold text-amber-300 tabular-nums">${h.holiday_date}</span>
      </div>`
    )
    .join('');
}

async function addLocation() {
  const name = (document.getElementById('uiSiteName')?.value || '').trim();
  const latitude = parseFloat(document.getElementById('uiSiteLat')?.value);
  const longitude = parseFloat(document.getElementById('uiSiteLng')?.value);
  const radius_m = parseInt(document.getElementById('uiSiteRadius')?.value || '150', 10);
  const shift_start = document.getElementById('uiSiteStart')?.value || '09:00';
  const shift_end = document.getElementById('uiSiteEnd')?.value || '17:00';
  const auto_clock_out = document.getElementById('uiSiteAutoOut')?.value || '20:00';
  if (!name || Number.isNaN(latitude) || Number.isNaN(longitude)) return;

  await db.from('locations').insert([{ name, latitude, longitude, radius_m, shift_start, shift_end, auto_clock_out }]);
  const { data } = await db.from('locations').select('*').order('name');
  allSites = data || [];
  renderSitesList();
}

async function addEmployee() {
  const full_name = (document.getElementById('uiNewEmpName')?.value || '').trim();
  const emp_code = (document.getElementById('uiNewEmpCode')?.value || '').trim().toUpperCase();
  const pin = (document.getElementById('uiNewEmpPin')?.value || '').trim();
  const role = document.getElementById('uiNewEmpRole')?.value || 'employee';
  const location_id = document.getElementById('uiNewEmpSite')?.value || null;
  if (!full_name || !emp_code || !pin) return;

  await db.from('employees').insert([{ full_name, emp_code, pin, role, location_id }]);
  const { data } = await db.from('employees').select('*').order('full_name');
  allStaff = data || [];
  renderStaffList();
}

async function addHoliday() {
  const title = (document.getElementById('uiHolTitle')?.value || '').trim();
  const holiday_date = document.getElementById('uiHolDate')?.value;
  const location_id = document.getElementById('uiHolSite')?.value || null;
  if (!title || !holiday_date) return;

  await db.from('holidays').insert([{ title, holiday_date, location_id }]);
  const { data } = await db.from('holidays').select('*').order('holiday_date', { ascending: false });
  allHolidays = data || [];
  renderHolidaysList();
}

function fillCurrentCoords() {
  navigator.geolocation?.getCurrentPosition(pos => {
    const lat = document.getElementById('uiSiteLat');
    const lng = document.getElementById('uiSiteLng');
    if (lat) lat.value = pos.coords.latitude.toFixed(6);
    if (lng) lng.value = pos.coords.longitude.toFixed(6);
  });
}

// --- Exports ---
function exportMyAttendanceReport() {
  if (typeof XLSX === 'undefined') return;
  const ws = XLSX.utils.json_to_sheet(empHistoryCache);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Attendance');
  XLSX.writeFile(wb, `${currentUser.emp_code}_Attendance.xlsx`);
}

function exportMyAttendancePDF() {
  const win = window.open('', '_blank');
  if (!win) return;
  const rows = empHistoryCache
    .map(
      r =>
        `<tr><td>${r.work_date}</td><td>${r.clock_in_time || '-'}</td><td>${r.clock_out_time || '-'}</td><td>${r.status || 'Present'}</td></tr>`
    )
    .join('');
  win.document.write(
    `<html><head><title>Attendance</title><style>body{font-family:sans-serif;padding:20px}table{width:100%;border-collapse:collapse}th,td{border:1px solid #ccc;padding:8px;text-align:left}</style></head><body><h2>${currentUser.full_name} (${currentUser.emp_code})</h2><table><thead><tr><th>Date</th><th>In</th><th>Out</th><th>Status</th></tr></thead><tbody>${rows}</tbody></table></body></html>`
  );
  win.document.close();
  win.print();
}

function exportSiteWorkbook() {
  if (typeof XLSX === 'undefined') return;
  const ws = XLSX.utils.json_to_sheet(todayLogsCache);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'SiteLogs');
  XLSX.writeFile(wb, `KS_Electro_Attendance_${getISTDateString(0)}.xlsx`);
}

function exportCSV() {
  const headers = ['id', 'employee_id', 'work_date', 'clock_in_time', 'clock_out_time', 'status'];
  const csv = [
    headers.join(','),
    ...todayLogsCache.map(r => headers.map(h => JSON.stringify(r[h] ?? '')).join(','))
  ].join('\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `KS_Electro_Attendance_${getISTDateString(0)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

// --- Boot ---
document.addEventListener('DOMContentLoaded', async () => {
  startISTClock();
  updateOfflineQueueBadge();
  window.addEventListener('online', syncOfflineQueue);

  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (raw) {
      const saved = JSON.parse(raw);
      if (saved && saved.id) {
        currentUser = saved;
        await initApp();
        return;
      }
    }
  } catch {
    localStorage.removeItem(SESSION_KEY);
  }
  document.getElementById('uiLoginScreen')?.classList.remove('hidden');
});
