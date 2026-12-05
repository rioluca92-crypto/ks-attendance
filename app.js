// === REPLACE WITH YOUR SUPABASE CREDENTIALS ===
const SUPABASE_URL = 'https://uqrzeslpnuylhtntbkrq.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_B9di6WIsE9MWG8x2k7ndrg_L8kPztze';
const db = supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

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

// Live Header Clock
setInterval(() => {
  const now = new Date();
  const clockEl = document.getElementById('liveClock');
  if (clockEl) {
    clockEl.innerText = now.toLocaleString('en-IN', {
      weekday: 'short',
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    });
  }
}, 1000);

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

function initApp() {
  document.getElementById('loginView').classList.add('hidden');
  document.getElementById('logoutBtn').classList.remove('hidden');

  if (currentUser.role === 'admin') {
    document.getElementById('adminView').classList.remove('hidden');
    loadAdminDashboard();
  } else {
    document.getElementById('empView').classList.remove('hidden');
    loadEmployeeDashboard();
  }
}

// === ANTI-MOCK GPS & GEOFENCING ENGINE ===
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

function refreshGPS() {
  const statusEl = document.getElementById('gpsStatus');
  const distEl = document.getElementById('distanceStatus');
  statusEl.innerText = 'Verifying live satellite coordinates...';

  if (!navigator.geolocation) {
    statusEl.innerText = 'GPS not supported on this browser.';
    return;
  }

  navigator.geolocation.getCurrentPosition(
    pos => {
      const { latitude, longitude, accuracy } = pos.coords;
      const ageMs = Date.now() - pos.timestamp;

      // Anti-Mock Heuristics
      if (ageMs > 15000 || accuracy > 120 || accuracy === 0) {
        statusEl.className = 'text-xs text-red-400 font-semibold';
        statusEl.innerText = `⚠️ Suspicious or weak GPS signal (Accuracy: ${Math.round(accuracy)}m). Disable Mock Location & step outdoors.`;
        liveCoords = null;
        return;
      }

      if (gpsReadings.length > 0) {
        const prev = gpsReadings[gpsReadings.length - 1];
        const jump = haversineMeters(prev.lat, prev.lng, latitude, longitude);
        const dt = (Date.now() - prev.time) / 1000;
        if (dt > 0 && jump / dt > 80) {
          statusEl.className = 'text-xs text-red-400 font-semibold';
          statusEl.innerText = '⚠️ Mock GPS jump detected. Punch blocked.';
          liveCoords = null;
          return;
        }
      }

      gpsReadings.push({ lat: latitude, lng: longitude, time: Date.now() });
      liveCoords = { latitude, longitude, accuracy };

      statusEl.className = 'text-xs text-emerald-400';
      statusEl.innerText = `✓ Verified Live GPS (±${Math.round(accuracy)}m)`;

      if (currentLocation) {
        const dist = Math.round(
          haversineMeters(latitude, longitude, currentLocation.latitude, currentLocation.longitude)
        );
        const allowed = currentLocation.radius_meters;
        if (dist <= allowed) {
          distEl.className = 'text-xs text-emerald-400 font-medium';
          distEl.innerText = `Inside Geofence: ${dist}m away from ${currentLocation.name} (Max ${allowed}m)`;
        } else {
          distEl.className = 'text-xs text-red-400 font-medium';
          distEl.innerText = `Outside Geofence: ${dist}m away (Must be within ${allowed}m)`;
        }
      }
    },
    () => {
      statusEl.className = 'text-xs text-red-400';
      statusEl.innerText = 'Location permission denied. Enable High Accuracy GPS.';
    },
    { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 }
  );
}

// === LIVE CAMERA CAPTURE (NO GALLERY ALLOWED) ===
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
    alert('Camera access required for live selfie attendance.');
  }
}

function captureSelfie() {
  const video = document.getElementById('cameraPreview');
  const canvas = document.getElementById('compressCanvas');
  canvas.width = 360;
  canvas.height = 360;
  const ctx = canvas.getContext('2d');

  // Mirror front camera
  ctx.translate(360, 0);
  ctx.scale(-1, 1);
  ctx.drawImage(video, 0, 0, 360, 360);
  ctx.setTransform(1, 0, 0, 1, 0, 0);

  // Watermark Timestamp & GPS onto Selfie
  ctx.fillStyle = 'rgba(0,0,0,0.65)';
  ctx.fillRect(0, 310, 360, 50);
  ctx.fillStyle = '#ffffff';
  ctx.font = '11px sans-serif';
  ctx.fillText(`${currentUser.full_name} (${currentUser.emp_code})`, 10, 328);
  ctx.fillText(
    `${new Date().toLocaleString()} | GPS: ${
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
    },
    'image/jpeg',
    0.65
  );
}

// === EMPLOYEE DASHBOARD & PUNCH ===
async function loadEmployeeDashboard() {
  document.getElementById('empName').innerText = `${currentUser.full_name} (${currentUser.emp_code})`;
  if (currentLocation) {
    document.getElementById('empSiteInfo').innerText =
      `Site: ${currentLocation.name} | Shift: ${currentLocation.shift_start.slice(0, 5)} - ${currentLocation.shift_end.slice(0, 5)}`;
  }
  refreshGPS();

  const today = new Date().toISOString().split('T')[0];
  const { data: log } = await db
    .from('attendance_logs')
    .select('*')
    .eq('employee_id', currentUser.id)
    .eq('work_date', today)
    .single();

  if (log) {
    document.getElementById('todayStatusBadge').innerText = log.clock_out
      ? 'Shift Completed'
      : `In: ${new Date(log.clock_in).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} (${log.status})`;
    if (log.clock_in) document.getElementById('clockInBtn').disabled = true;
    if (log.clock_out) document.getElementById('clockOutBtn').disabled = true;
  }

  // Monthly stats
  const monthStart = today.slice(0, 7) + '-01';
  const { data: monthLogs } = await db
    .from('attendance_logs')
    .select('*')
    .eq('employee_id', currentUser.id)
    .gte('work_date', monthStart);

  if (monthLogs) {
    document.getElementById('myPresentCount').innerText = monthLogs.length;
    document.getElementById('myLateCount').innerText = monthLogs.filter(l => l.status === 'Late').length;
    const mins = monthLogs.reduce((acc, l) => acc + (l.total_minutes || 0), 0);
    document.getElementById('myHoursCount').innerText = Math.round(mins / 60) + 'h';
  }
}

async function handlePunch(type) {
  const msgEl = document.getElementById('punchMsg');
  if (!liveCoords) {
    msgEl.innerText = '❌ Valid live GPS lock required.';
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
      msgEl.innerText = `❌ You are ${Math.round(dist)}m away. Move inside the ${currentLocation.radius_meters}m site zone.`;
      return;
    }
  }
  if (!capturedBlob) {
    msgEl.innerText = '❌ Capture a live selfie first.';
    return;
  }

  msgEl.innerText = 'Uploading selfie & recording punch...';
  const today = new Date().toISOString().split('T')[0];

  if (type === 'IN') {
    const fileName = `${today}_${currentUser.emp_code}_${Date.now()}.jpg`;
    const { error: upErr } = await db.storage.from('selfies').upload(fileName, capturedBlob);
    if (upErr) {
      msgEl.innerText = 'Upload error: ' + upErr.message;
      return;
    }
    const { data: pubUrl } = db.storage.from('selfies').getPublicUrl(fileName);

    let status = 'Present';
    if (currentLocation) {
      const [sh, sm] = currentLocation.shift_start.split(':').map(Number);
      const shiftDeadline = new Date();
      shiftDeadline.setHours(sh, sm + (currentLocation.grace_minutes || 15), 0, 0);
      if (new Date() > shiftDeadline) status = 'Late';
    }

    const { error } = await db.from('attendance_logs').insert({
      employee_id: currentUser.id,
      location_id: currentLocation?.id || null,
      work_date: today,
      clock_in: new Date().toISOString(),
      status,
      in_lat: liveCoords.latitude,
      in_lng: liveCoords.longitude,
      in_accuracy: liveCoords.accuracy,
      selfie_url: pubUrl.publicUrl
    });

    if (error) msgEl.innerText = error.message;
    else {
      msgEl.innerText = `✅ Clocked In (${status})!`;
      loadEmployeeDashboard();
    }
  } else {
    const { data: existing } = await db
      .from('attendance_logs')
      .select('*')
      .eq('employee_id', currentUser.id)
      .eq('work_date', today)
      .single();

    if (!existing) {
      msgEl.innerText = '❌ You have not clocked in today.';
      return;
    }

    const minsWorked = Math.round((Date.now() - new Date(existing.clock_in).getTime()) / 60000);
    const { error } = await db
      .from('attendance_logs')
      .update({ clock_out: new Date().toISOString(), total_minutes: minsWorked })
      .eq('id', existing.id);

    if (error) msgEl.innerText = error.message;
    else {
      msgEl.innerText = `✅ Clocked Out! Worked ${Math.floor(minsWorked / 60)}h ${minsWorked % 60}m.`;
      loadEmployeeDashboard();
    }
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
      if (f.created_at) {
        return new Date(f.created_at).getTime() < cutoffMs;
      }
      const datePrefix = f.name.slice(0, 10);
      const parsed = Date.parse(datePrefix);
      return !Number.isNaN(parsed) && parsed < cutoffMs;
    })
    .map(f => f.name);

  if (expiredFiles.length > 0) {
    await db.storage.from('selfies').remove(expiredFiles);
  }
}

// === ADMIN DASHBOARD FUNCTIONS ===
function switchTab(tabId) {
  document.querySelectorAll('.admin-tab').forEach(el => el.classList.add('hidden'));
  document.getElementById(tabId).classList.remove('hidden');
}

async function loadAdminDashboard() {
  autoCleanOldSelfies(180);
  const today = new Date().toISOString().split('T')[0];

  const [{ data: staff }, { data: logs }, { data: sites }, { data: holidays }] = await Promise.all([
    db.from('employees').select('*, locations(name)').eq('role', 'employee'),
    db.from('attendance_logs').select('*, employees(full_name, emp_code), locations(name)').eq('work_date', today),
    db.from('locations').select('*'),
    db.from('holidays').select('*').order('holiday_date', { ascending: true })
  ]);

  const isHolidayToday = holidays?.some(h => h.holiday_date === today);
  const totalStaff = staff?.length || 0;
  const presentCount = logs?.length || 0;
  const absentCount = isHolidayToday ? 0 : Math.max(0, totalStaff - presentCount);

  document.getElementById('statTotal').innerText = totalStaff;
  document.getElementById('statPresent').innerText = presentCount;
  document.getElementById('statAbsent').innerText = absentCount;
  document.getElementById('statHoliday').innerText = holidays?.length || 0;

  // Render Live Logs
  document.getElementById('logsList').innerHTML =
    (logs || [])
      .map(
        l => `
    <div class="bg-slate-800 p-3 rounded-xl border border-slate-700 flex items-center gap-3">
      <img src="${l.selfie_url}" class="w-12 h-12 rounded-lg object-cover bg-slate-900" />
      <div class="flex-1 text-xs">
        <p class="font-bold text-white">${l.employees?.full_name} (${l.employees?.emp_code})</p>
        <p class="text-slate-400">${l.locations?.name || 'Site'} • In: ${new Date(l.clock_in).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</p>
        <span class="inline-block mt-1 px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-400">${l.status}</span>
      </div>
    </div>
  `
      )
      .join('') || '<p class="text-xs text-slate-400">No attendance punches recorded today.</p>';

  // Render Locations & Dropdown
  document.getElementById('sitesList').innerHTML = (sites || [])
    .map(
      s => `
    <div class="bg-slate-800 p-3 rounded-xl border border-slate-700 text-xs flex justify-between items-center gap-2">
      <div>
        <p class="font-bold">${s.name}</p>
        <p class="text-slate-400">Shift: ${s.shift_start.slice(0, 5)} - ${s.shift_end.slice(0, 5)} | Radius: ${s.radius_meters}m</p>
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
  `
    )
    .join('');

  document.getElementById('newEmpSite').innerHTML = (sites || [])
    .map(
      s =>
        `<option value="${s.id}">${s.name} (${s.shift_start.slice(0, 5)}-${s.shift_end.slice(0, 5)})</option>`
    )
    .join('');

  // Render Staff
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

  // Render Holidays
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

function fillCurrentCoords() {
  navigator.geolocation.getCurrentPosition(pos => {
    document.getElementById('siteLat').value = pos.coords.latitude.toFixed(6);
    document.getElementById('siteLng').value = pos.coords.longitude.toFixed(6);
  });
}

async function addLocation() {
  await db.from('locations').insert({
    name: document.getElementById('siteName').value,
    latitude: parseFloat(document.getElementById('siteLat').value),
    longitude: parseFloat(document.getElementById('siteLng').value),
    radius_meters: parseInt(document.getElementById('siteRadius').value, 10),
    shift_start: document.getElementById('siteStart').value,
    shift_end: document.getElementById('siteEnd').value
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
  const shiftStart = prompt('Duty Start (HH:MM):', site.shift_start.slice(0, 5));
  if (shiftStart === null) return;
  const shiftEnd = prompt('Duty End (HH:MM):', site.shift_end.slice(0, 5));
  if (shiftEnd === null) return;

  const { error } = await db
    .from('locations')
    .update({
      name: name.trim() || site.name,
      radius_meters: parseInt(radius, 10) || site.radius_meters,
      shift_start: shiftStart.trim(),
      shift_end: shiftEnd.trim()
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

// === DETAILED MONTHLY SUMMARY & DAILY LOGS CSV EXPORT ===
async function exportCSV() {
  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth();
  const monthStr = `${year}-${String(month + 1).padStart(2, '0')}`;
  const monthStart = `${monthStr}-01`;
  const todayStr = now.toISOString().split('T')[0];
  const elapsedDays = now.getDate();

  const [{ data: staff }, { data: logs }, { data: holidays }] = await Promise.all([
    db
      .from('employees')
      .select('id, emp_code, full_name, locations(name)')
      .eq('role', 'employee')
      .eq('is_active', true),
    db
      .from('attendance_logs')
      .select(
        'employee_id, work_date, status, clock_in, clock_out, total_minutes, employees(emp_code, full_name), locations(name)'
      )
      .gte('work_date', monthStart)
      .order('work_date', { ascending: true }),
    db.from('holidays').select('holiday_date, title').gte('holiday_date', monthStart)
  ]);

  const monthHolidays = (holidays || []).filter(h => h.holiday_date.startsWith(monthStr));
  const holidayDatesUpToToday = new Set(
    monthHolidays.filter(h => h.holiday_date <= todayStr).map(h => h.holiday_date)
  );
  const holidayCountElapsed = holidayDatesUpToToday.size;
  const totalHolidaysInMonth = monthHolidays.length;

  let csv = `KS ATTENDANCE MONTHLY SUMMARY REPORT (${monthStr})\n`;
  csv += `Generated On,${now.toLocaleString()}\n\n`;
  csv += `EmpCode,Employee Name,Assigned Site,Days Elapsed (Till Today),Holidays (Till Today),Working Days (Till Today),Total Present,On-Time Days,Late Days,Absent Days,Total Worked Hours,Total Holidays in Month\n`;

  (staff || []).forEach(emp => {
    const empLogs = (logs || []).filter(
      l => l.employee_id === emp.id && l.work_date.startsWith(monthStr)
    );
    const presentLogs = empLogs.filter(l => !holidayDatesUpToToday.has(l.work_date));
    const totalPresent = presentLogs.length;
    const lateDays = presentLogs.filter(l => l.status === 'Late').length;
    const onTimeDays = totalPresent - lateDays;
    const workingDaysElapsed = Math.max(0, elapsedDays - holidayCountElapsed);
    const absentDays = Math.max(0, workingDaysElapsed - totalPresent);
    const totalMins = empLogs.reduce((sum, l) => sum + (l.total_minutes || 0), 0);
    const workedHours = (totalMins / 60).toFixed(2);

    csv += `${emp.emp_code},"${emp.full_name}","${emp.locations?.name || 'Unassigned'}",${elapsedDays},${holidayCountElapsed},${workingDaysElapsed},${totalPresent},${onTimeDays},${lateDays},${absentDays},${workedHours},${totalHolidaysInMonth}\n`;
  });

  csv += `\n\nDAILY PUNCH LOGS (${monthStr})\n`;
  csv += `Date,EmpCode,Employee Name,Site,Status,Clock In,Clock Out,Worked Minutes,Worked Hours\n`;
  (logs || []).forEach(r => {
    const cIn = r.clock_in
      ? new Date(r.clock_in).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      : '';
    const cOut = r.clock_out
      ? new Date(r.clock_out).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      : '';
    const hrs = ((r.total_minutes || 0) / 60).toFixed(2);
    csv += `${r.work_date},${r.employees?.emp_code},"${r.employees?.full_name}","${r.locations?.name || ''}",${r.status},${cIn},${cOut},${r.total_minutes || 0},${hrs}\n`;
  });

  csv += `\n\nHOLIDAYS THIS MONTH (${monthStr})\n`;
  csv += `Date,Holiday Title\n`;
  monthHolidays.forEach(h => {
    csv += `${h.holiday_date},"${h.title}"\n`;
  });

  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `KS_Attendance_Summary_${monthStr}.csv`;
  a.click();
}
