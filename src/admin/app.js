let preferredTheme = 'dark';
try {
  preferredTheme = localStorage.getItem('nwash-theme') || 'dark';
} catch {
  // Storage can be unavailable in private browsing.
}
function setTheme(theme) {
  const selected = theme === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = selected;
  const toggle = document.querySelector('#theme-toggle');
  toggle.setAttribute('aria-label', `Switch to ${selected === 'dark' ? 'light' : 'dark'} theme`);
  toggle.setAttribute('title', `Switch to ${selected === 'dark' ? 'light' : 'dark'} theme`);
  document.querySelector('meta[name="theme-color"]').content = selected === 'dark' ? '#151719' : '#f5f6f4';
  try {
    localStorage.setItem('nwash-theme', selected);
  } catch {
    // The current page can still use the selected theme.
  }
}
setTheme(preferredTheme);
document.querySelector('#theme-toggle').addEventListener('click', () => {
  setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
});
const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];
const escape = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (character) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        character
      ],
  );
const icon = (name) =>
  `<svg class="icon" aria-hidden="true"><use href="#i-${name}"/></svg>`;
const number = (value) => new Intl.NumberFormat().format(value);
const date = (value, options = {}) =>
  new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    ...options,
  }).format(new Date(value));
const time = (value) =>
  new Intl.DateTimeFormat(undefined, {
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(value));
const initials = (name) =>
  String(name || 'Unknown')
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => Array.from(part)[0] || '')
    .join('')
    .toUpperCase();
const size = (bytes) =>
  bytes < 1048576
    ? `${Math.max(1, Math.round(bytes / 1024))} KB`
    : `${(bytes / 1048576).toFixed(1)} MB`;
const state = {
  page: 1,
  media: 'all',
  location: 'all',
  period: 'all',
  q: '',
  total: 0,
  records: [],
  controller: null,
  detailController: null,
  version: 0,
};
let usersController;
let usersVersion = 0;
let usersCursor = null;
let usersNext = null;
let usersHistory = [];
let usersStatus = 'pending';
let reviewUser;
let toastTimer;
let searchTimer;
let lastFocus;
function toast(message) {
  $('#toast').textContent = message;
  $('#toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    $('#toast').hidden = true;
  }, 4500);
}
function showLogin() {
  state.controller?.abort();
  state.detailController?.abort();
  state.version++;
  state.records = [];
  usersController?.abort();
  usersVersion++;
  $('#users-list').replaceChildren();
  $('#records-body').replaceChildren();
  $('#detail-content').replaceChildren();
  $$('dialog[open]').forEach((dialog) => dialog.close());
  $('#password').value = '';
  $('#login').hidden = false;
  $('#workspace').hidden = true;
  $('#boot').hidden = true;
  document.title = 'Sign in · WASH';
}
async function api(path, options = {}) {
  const response = await fetch(`/admin/api${path}`, {
    credentials: 'same-origin',
    ...options,
  });
  const body = await response.json().catch(() => ({}));
  if (response.status === 401 && path !== '/login') {
    showLogin();
    throw new Error('Your session expired. Sign in again to continue.');
  }
  if (response.status === 403) {
    showLogin();
    throw new Error(
      'Superadmin access is required. Contact your system owner.',
    );
  }
  if (!response.ok)
    throw new Error(
      body.error?.message || 'The workspace could not load. Please try again.',
    );
  return body;
}
function isFiltered() {
  return (
    state.q ||
    state.media !== 'all' ||
    state.location !== 'all' ||
    state.period !== 'all'
  );
}
function syncControls() {
  $('#search').value = state.q;
  $('#period').value = state.period;
  $('#location').value = state.location;
  const tabs = $$('.tabs [data-tab]');
  $('.tabs').style.setProperty(
    '--tab-offset',
    `${Math.max(0, tabs.findIndex((button) => button.dataset.tab === state.media)) * 100}%`,
  );
  tabs.forEach((button) => {
    const active = button.dataset.tab === state.media;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  });
  const recordsNav = $('[data-nav="all"]');
  const recordsVisible = !$('#records-view').hidden;
  recordsNav.classList.toggle('active', recordsVisible);
  if (recordsVisible) recordsNav.setAttribute('aria-current', 'page');
  else recordsNav.removeAttribute('aria-current');
  $('#clear-filters').hidden = !isFiltered();
  const params = new URLSearchParams();
  for (const key of ['q', 'media', 'location', 'period'])
    if (state[key] && state[key] !== 'all') params.set(key, state[key]);
  if (state.page > 1) params.set('page', state.page);
  history.replaceState(
    null,
    '',
    `${location.pathname}${params.size ? `?${params}` : ''}${location.hash}`,
  );
}
function resetFilters() {
  Object.assign(state, {
    page: 1,
    media: 'all',
    location: 'all',
    period: 'all',
    q: '',
  });
  clearTimeout(searchTimer);
  syncControls();
  loadRecords();
}
function selectView(view) {
  $('#records-view').hidden = false;
  $('#users-view').hidden = true;
  $('#users-nav').classList.remove('active');
  $('#users-nav').removeAttribute('aria-current');
  document.title = 'Records · WASH';
  $('#view-name').textContent = 'Records';
  Object.assign(state, {
    page: 1,
    media: view === 'located' ? 'all' : view,
    location: view === 'located' ? 'captured' : 'all',
  });
  syncControls();
  loadRecords();
  closeMenu();
}
function closeMenu() {
  $('#sidebar').classList.remove('open');
  $('#menu-toggle').setAttribute('aria-expanded', 'false');
}
function bindMediaErrors(root) {
  root.querySelectorAll('img[data-media]').forEach((img) =>
    img.addEventListener(
      'error',
      () => {
        const fallback = document.createElement('span');
        fallback.className = 'media-fallback';
        fallback.textContent =
          'Preview unavailable. Download the original to view this format.';
        img.replaceWith(fallback);
      },
      { once: true },
    ),
  );
  root.querySelectorAll('audio').forEach((audio) =>
    audio.addEventListener(
      'error',
      () => {
        const message = document.createElement('p');
        message.className = 'media-fallback';
        message.textContent =
          'Audio cannot play in this browser. Try downloading the original.';
        audio.replaceWith(message);
      },
      { once: true },
    ),
  );
}
function renderRows() {
  $('#records-body').innerHTML = state.records
    .map((record) => {
      const photos = record.attachments.filter((item) => item.kind === 'photo');
      const audio = record.attachments.filter((item) => item.kind === 'audio');
      const preview = photos.find((item) =>
        ['image/jpeg', 'image/png'].includes(item.mimeType),
      );
      return `<tr><td><div class="record-cell"><span class="record-thumbnail">${preview ? `<img src="${escape(preview.contentPath)}" loading="lazy" alt="" data-thumbnail>` : icon(audio.length ? 'audio' : photos.length ? 'photo' : 'record')}</span><div class="record-summary"><button class="record-open" data-open="${escape(record.id)}">${escape(record.description.trim() || (photos.length ? 'Photo observation' : 'Audio observation'))}</button><span class="record-reference">${escape(record.clientIssueId)}</span></div></div></td>
      <td><div class="submitter"><span class="avatar" aria-hidden="true">${escape(initials(record.owner.fullName))}</span><div><strong>${escape(record.owner.fullName)}</strong><small>${escape(record.owner.phoneNumber || record.owner.email || 'No contact provided')}</small></div></div></td>
      <td><div class="evidence-tags">${photos.length ? `<span class="evidence-tag">${icon('photo')}${photos.length} photo${photos.length === 1 ? '' : 's'}</span>` : ''}${audio.length ? `<span class="evidence-tag audio">${icon('audio')}${audio.length} audio</span>` : ''}${!record.attachments.length ? '<span class="text-evidence">Text only</span>' : ''}</div></td>
      <td><span class="location-value ${record.location ? '' : 'missing'}">${icon('pin')}${record.location ? 'Captured' : record.locationStatus === 'unavailable' ? 'Unavailable' : 'Not provided'}</span></td>
      <td><span class="date-value">${escape(date(record.receivedAt, { year: undefined }))}<small>${escape(time(record.receivedAt))}</small></span></td>
      <td><button class="icon-button row-arrow" data-open="${escape(record.id)}" aria-label="View record ${escape(record.clientIssueId)}">${icon('arrow')}</button></td></tr>`;
    })
    .join('');
  $$('#records-body [data-open]').forEach((button) =>
    button.addEventListener('click', () => openRecord(button.dataset.open)),
  );
  $$('#records-body img').forEach((img) =>
    img.addEventListener(
      'error',
      () => {
        const parent = img.parentNode;
        img.remove();
        parent.innerHTML = icon('photo');
      },
      { once: true },
    ),
  );
}
async function loadRecords() {
  state.controller?.abort();
  const controller = new AbortController();
  state.controller = controller;
  const version = ++state.version;
  $('#records-loading').hidden = false;
  $('#records-error').hidden = true;
  $('#empty-state').hidden = true;
  $('#table-wrap').hidden = true;
  $('#previous').disabled = true;
  $('#next').disabled = true;
  $('#page-summary').textContent = 'Fetching records…';
  $('#result-count').textContent = '…';
  try {
    const params = new URLSearchParams({
      page: state.page,
      q: state.q,
      media: state.media,
      location: state.location,
      period: state.period,
    });
    const data = await api(`/records?${params}`, { signal: controller.signal });
    if (version !== state.version) return;
    state.records = data.records;
    state.total = data.total;
    if (!data.records.length && data.total && state.page > 1) {
      state.page = Math.max(1, Math.ceil(data.total / 20));
      syncControls();
      return loadRecords();
    }
    renderRows();
    $('#table-wrap').hidden = !data.records.length;
    $('#empty-state').hidden = Boolean(data.records.length);
    $('#empty-title').textContent = isFiltered()
      ? 'No matching records.'
      : 'Your field story starts here.';
    $('#empty-copy').textContent = isFiltered()
      ? 'Try another search or clear your filters to see all uploaded records.'
      : 'Records uploaded from the mobile app will appear here with their photos, audio, and location.';
    $('#empty-reset').hidden = !isFiltered();
    $('#result-count').textContent = number(data.total);
    $('#page-summary').textContent = data.total
      ? `Showing ${number((state.page - 1) * 20 + 1)}–${number(Math.min(state.page * 20, data.total))} of ${number(data.total)} records`
      : '0 records';
    $('#page-number').textContent = state.page;
    $('#previous').disabled = state.page <= 1;
    $('#next').disabled = state.page * 20 >= data.total;
    $('#last-updated').textContent = `Updated ${time(new Date())}`;
  } catch (error) {
    if (error.name === 'AbortError' || version !== state.version) return;
    $('#records-error').hidden = false;
    $('#records-error span').textContent = error.message;
    $('#page-summary').textContent = 'Records could not be loaded';
    $('#result-count').textContent = '—';
  } finally {
    if (version === state.version) $('#records-loading').hidden = true;
  }
}
async function loadOverview() {
  try {
    const data = await api('/overview');
    if ($('#workspace').hidden) return;
    for (const key of ['records', 'photos', 'audio', 'located'])
      $(`#stat-${key}`).textContent = number(data[key]);
    $('#stat-today').textContent =
      `${number(data.todayRecords)} uploaded today (UTC)`;
    $('#stat-contributors').textContent =
      `From ${number(data.contributors)} contributor${data.contributors === 1 ? '' : 's'}`;
  } catch (error) {
    if (!$('#workspace').hidden) {
      for (const key of ['records', 'photos', 'audio', 'located'])
        $(`#stat-${key}`).textContent = '—';
      toast(`Overview unavailable. ${error.message}`);
    }
  }
}
function analysisDetail(record) {
  const analysis = record.analysis;
  if (!analysis) return '';
  const result = analysis.result;
  const list = (items) => items?.length ? `<ul>${items.map(item => `<li>${escape(item)}</li>`).join('')}</ul>` : '';
  const labels = [
    ['tapNumber', 'Tap No'], ['ownerName', 'Owner/Representative Name'],
    ['contactNumber', 'Contact Number'], ['wardNumber', 'Ward No'], ['coordinates', 'Lat/Lon'],
    ['tapType', 'Tap Type'], ['meteredConnection', 'Metered Connection'],
    ['householdsServed', 'No of HH Served'], ['householdsWithToilet', 'No of Households having Toilet'],
    ['malePopulation', 'Male Population'], ['femalePopulation', 'Female Population'],
    ['tapCondition', 'Tap Condition'], ['sanitaryCondition', 'Sanitary Condition'],
    ['flowCondition', 'Flow Condition'], ['supplyHours', 'Supply Hours'],
    ['waterTankAvailable', 'Water tank available for 24 hours'], ['tapWaterQuality', 'Tap Water Quality'],
    ['earthquakeEffect', 'Earthquake Effect'], ['complaintsThisYear', 'Complaints Logged this Year'],
    ['leakagesThisYear', 'Leakages Observed this Year'], ['remarks', 'Remarks'],
  ];
  const photoCondition = name => {
    const values = (result?.photos || []).map((photo, index) => ({ index, status: photo[name]?.status }))
      .filter(item => item.status && item.status !== 'unknown');
    if (!values.length) return null;
    return values.length === 1 || values.every(item => item.status === values[0].status)
      ? values[0].status : values.map(item => `Photo ${item.index + 1}: ${item.status}`).join('; ');
  };
  const value = key => {
    if (key === 'coordinates') return record.location ? `${record.location.latitude}, ${record.location.longitude}` : null;
    if (key === 'tapCondition' || key === 'sanitaryCondition') return photoCondition(key) || result?.fields?.[key];
    return result?.fields?.[key];
  };
  const table = `<table class="ai-table"><tbody>${labels.map(([key, label]) => {
    const found = value(key);
    return `<tr><th scope="row">${escape(label)}</th><td class="${found == null || found === '' ? 'ai-missing' : ''}">${escape(found == null || found === '' ? 'Not found' : found)}</td></tr>`;
  }).join('')}</tbody></table>`;
  return `<section class="detail-section ai-section"><div class="section-heading"><div><span class="section-kicker">Automated review</span><h3>AI assessment</h3></div><span class="analysis-status status-${escape(analysis.status)}">${escape(analysis.status)}</span></div>
    ${analysis.error ? `<p class="analysis-error">${escape(analysis.error)}</p>` : ''}
    <button class="secondary" id="refresh-analysis">Refresh results</button>
    ${['failed', 'partial'].includes(analysis.status) ? '<button class="secondary" id="retry-analysis">Retry analysis</button>' : ''}
    ${result ? table : '<p class="muted">Results will appear after background processing. Refresh to check progress.</p>'}
    ${result?.errors?.length ? `<h4>Evidence processing errors</h4>${list(result.errors.map(error => `${error.attachmentId}: ${error.code}`))}` : ''}</section>`;
}
function renderDetail(record) {
  const photos = record.attachments.filter((item) => item.kind === 'photo');
  const audio = record.attachments.filter((item) => item.kind === 'audio');
  const field = (label, value) =>
    `<div><dt>${escape(label)}</dt><dd>${escape(value ?? 'Not provided')}</dd></div>`;
  $('#detail-content').innerHTML =
    `<div class="detail-hero"><div class="detail-meta">Field record <span>${escape(record.id)}</span></div><h2 id="detail-title">${escape(record.description.trim() ? 'Field observation' : photos.length ? 'Photo observation' : 'Audio observation')}</h2><p class="detail-lede">${escape(record.description.trim() || 'This record contains uploaded field evidence.')}</p></div>
    <section class="detail-section description-section"><div class="section-heading"><div><span class="section-kicker">Original submission</span><h3>Description</h3></div></div><p class="description">${escape(record.description.trim() || 'No written description was included with this record.')}</p></section>
    ${analysisDetail(record)}
    ${photos.length ? `<section class="detail-section"><div class="section-heading"><div><span class="section-kicker">Visual evidence</span><h3>${icon('photo')}Photos <span class="count-pill">${photos.length}</span></h3></div></div><div class="photo-grid">${photos.map((item, index) => `<div><button class="photo-preview" data-photo="${escape(item.id)}" aria-label="Open photo ${index + 1}">${['image/jpeg', 'image/png'].includes(item.mimeType) ? `<img data-media src="${escape(item.contentPath)}" alt="Uploaded field photo ${index + 1}" loading="lazy">` : '<span class="media-fallback">HEIC / HEIF photo<br>Download the original to view.</span>'}<span>Photo ${index + 1} · ${size(item.sizeBytes)}</span></button><a class="download-link" href="${escape(item.contentPath)}" download="${escape(item.id)}.${item.mimeType.split('/')[1]}">Download original</a></div>`).join('')}</div></section>` : ''}
    ${audio.length ? `<section class="detail-section"><div class="section-heading"><div><span class="section-kicker">Voice evidence</span><h3>${icon('audio')}Audio notes <span class="count-pill">${audio.length}</span></h3></div></div>${audio.map((item, index) => `<div class="audio-card"><div class="audio-label"><span>Field audio ${index + 1}</span><small>${size(item.sizeBytes)}</small></div><audio controls preload="none" src="${escape(item.contentPath)}" aria-label="Field audio ${index + 1}"></audio><a class="download-link" href="${escape(item.contentPath)}" download="${escape(item.id)}.m4a">Download original</a></div>`).join('')}</section>` : ''}
    <section class="detail-section"><div class="section-heading"><div><span class="section-kicker">Geography</span><h3>${icon('pin')}Location</h3></div></div>${record.location ? `<div class="location-card"><strong>${record.location.latitude.toFixed(5)}, ${record.location.longitude.toFixed(5)}</strong><p>${record.location.accuracy === null ? 'Accuracy not provided' : `Reported accuracy: ±${number(record.location.accuracy)} m`}${record.locationSource ? ` · ${escape(record.locationSource)}` : ''}<br>Coordinates and accuracy were supplied by the device.</p><a class="secondary" href="https://www.openstreetmap.org/?mlat=${record.location.latitude}&mlon=${record.location.longitude}#map=17/${record.location.latitude}/${record.location.longitude}" target="_blank" rel="noopener noreferrer">Open in map ${icon('link')}</a></div>` : '<p class="muted">No coordinates were included with this upload.</p>'}</section>
    <section class="detail-section"><div class="section-heading"><div><span class="section-kicker">Accountability</span><h3>${icon('users')}Submitted by</h3></div></div><dl class="detail-grid">${field('Full name', record.owner.fullName)}${field('Phone number', record.owner.phoneNumber)}${field('Email', record.owner.email)}${field('Address', record.owner.address)}</dl></section>
    <section class="detail-section record-info-section"><div class="section-heading"><div><span class="section-kicker">System record</span><h3>Record information</h3></div></div><dl class="detail-grid">${field('Uploaded', `${date(record.receivedAt)} at ${time(record.receivedAt)}`)}${field('Created on device', `${date(record.clientCreatedAt)} at ${time(record.clientCreatedAt)}`)}${field('Updated on device', `${date(record.clientUpdatedAt)} at ${time(record.clientUpdatedAt)}`)}${field('Client reference', record.clientIssueId)}</dl><p class="muted">Device timestamps are reported by the submitter. Uploaded time is recorded by the server.</p></section>`;
  bindMediaErrors($('#detail-content'));
  $('#refresh-analysis')?.addEventListener('click', () => openRecord(record.id));
  $('#retry-analysis')?.addEventListener('click', async (event) => {
    event.currentTarget.disabled = true;
    try {
      await api(`/records/${encodeURIComponent(record.id)}/analysis/retry`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      await openRecord(record.id);
    } catch (error) { toast(error.message); event.target.disabled = false; }
  });
  $$('#detail-content [data-photo]').forEach((button) =>
    button.addEventListener('click', () => {
      const item = photos.find((photo) => photo.id === button.dataset.photo);
      if (!['image/jpeg', 'image/png'].includes(item.mimeType)) {
        toast('Use Download original to view this photo format.');
        return;
      }
      $('#full-image').src = item.contentPath;
      $('#download-image').href = item.contentPath;
      $('#download-image').download =
        `${item.id}.${item.mimeType.split('/')[1]}`;
      $('#image-dialog').showModal();
    }),
  );
}
async function openRecord(id) {
  lastFocus = document.activeElement;
  state.detailController?.abort();
  state.detailController = new AbortController();
  const controller = state.detailController;
  $('#detail-content').innerHTML =
    '<h2 id="detail-title" class="sr-only">Record details</h2><div class="records-loading" role="status">Loading record…</div>';
  if (!$('#record-dialog').open) $('#record-dialog').showModal();
  $('#record-dialog').scrollTop = 0;
  history.replaceState(
    null,
    '',
    `${location.pathname}${location.search}#record=${id}`,
  );
  try {
    const { record } = await api(`/records/${encodeURIComponent(id)}`, {
      signal: controller.signal,
    });
    if (!controller.signal.aborted && $('#record-dialog').open)
      renderDetail(record);
  } catch (error) {
    if (error.name !== 'AbortError' && $('#record-dialog').open)
      $('#detail-content').innerHTML =
        `<h2 id="detail-title">Record unavailable</h2><p class="muted">${escape(error.message)}</p>`;
  }
}
async function enterWorkspace(user) {
  $('#records-view').hidden = false;
  $('#users-view').hidden = true;
  $('#users-nav').classList.remove('active');
  $('#users-nav').removeAttribute('aria-current');
  $('#view-name').textContent = 'Records';
  $('#login').hidden = true;
  $('#boot').hidden = true;
  $('#workspace').hidden = false;
  $('#account-name').textContent = user.fullName;
  $('#account-avatar').textContent = initials(user.fullName);
  document.title = 'Records · WASH';
  const params = new URLSearchParams(location.search);
  state.q = (params.get('q') || '').slice(0, 200);
  state.media = ['photo', 'audio', 'text'].includes(params.get('media'))
    ? params.get('media')
    : 'all';
  state.location = ['captured', 'missing'].includes(params.get('location'))
    ? params.get('location')
    : 'all';
  state.period = ['7', '30', '90'].includes(params.get('period'))
    ? params.get('period')
    : 'all';
  const page = Number(params.get('page'));
  state.page =
    Number.isSafeInteger(page) && page > 0 && page <= 100000 ? page : 1;
  syncControls();
  await Promise.allSettled([loadOverview(), loadRecords()]);
  const match = /^#record=([0-9a-f-]{36})$/i.exec(location.hash);
  if (match && !$('#workspace').hidden) openRecord(match[1]);
}
$('#login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  $('#login-error').hidden = true;
  $('#sign-in').disabled = true;
  $('#sign-in').textContent = 'Signing in…';
  try {
    const data = await api('/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: $('#email').value,
        password: $('#password').value,
      }),
    });
    $('#password').value = '';
    await enterWorkspace(data.user);
  } catch (error) {
    $('#login-error').textContent = error.message;
    $('#login-error').hidden = false;
  } finally {
    $('#sign-in').disabled = false;
    $('#sign-in').innerHTML = `Sign in to workspace ${icon('arrow')}`;
  }
});
$('#show-password').addEventListener('click', () => {
  const show = $('#password').type === 'password';
  $('#password').type = show ? 'text' : 'password';
  $('#show-password').textContent = show ? 'Hide' : 'Show';
  $('#show-password').setAttribute('aria-pressed', String(show));
});
$('#logout').addEventListener('click', async () => {
  $('#logout').disabled = true;
  try {
    await api('/logout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    history.replaceState(null, '', '/admin/');
    showLogin();
  } catch (error) {
    toast(error.message);
  } finally {
    $('#logout').disabled = false;
  }
});
$$('[data-nav]').forEach((button) =>
  button.addEventListener('click', () => selectView(button.dataset.nav)),
);
$$('[data-metric]').forEach((button) =>
  button.addEventListener('click', () => selectView(button.dataset.metric)),
);
$$('[data-tab]').forEach((button) =>
  button.addEventListener('click', () => {
    state.media = button.dataset.tab;
    state.page = 1;
    syncControls();
    loadRecords();
  }),
);
$('#search').addEventListener('input', () => {
  clearTimeout(searchTimer);
  state.q = $('#search').value;
  state.page = 1;
  searchTimer = setTimeout(() => {
    syncControls();
    loadRecords();
  }, 300);
});
for (const key of ['location', 'period'])
  $(`#${key}`).addEventListener('change', () => {
    state[key] = $(`#${key}`).value;
    state.page = 1;
    syncControls();
    loadRecords();
  });
for (const id of ['clear-filters', 'empty-reset'])
  $(`#${id}`).addEventListener('click', resetFilters);
$('#previous').addEventListener('click', () => {
  if (state.page > 1) {
    state.page--;
    syncControls();
    loadRecords();
  }
});
$('#next').addEventListener('click', () => {
  if (state.page * 20 < state.total) {
    state.page++;
    syncControls();
    loadRecords();
  }
});
$('#retry').addEventListener('click', loadRecords);
$('#refresh').addEventListener('click', async () => {
  $('#refresh').disabled = true;
  await Promise.allSettled([loadOverview(), loadRecords()]);
  $('#refresh').disabled = false;
});
$('#close-detail').addEventListener('click', () => $('#record-dialog').close());
$('#record-dialog').addEventListener('close', () => {
  state.detailController?.abort();
  $$('#detail-content audio').forEach((audio) => audio.pause());
  history.replaceState(null, '', `${location.pathname}${location.search}`);
  if (lastFocus?.isConnected) lastFocus.focus();
});
$('#close-image').addEventListener('click', () => $('#image-dialog').close());
$('#image-dialog').addEventListener('close', () =>
  $('#full-image').removeAttribute('src'),
);
$('#full-image').addEventListener('error', () =>
  toast('Photo unavailable. Try downloading the original.'),
);
$$('dialog').forEach((dialog) =>
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) {
      const rect = dialog.getBoundingClientRect();
      if (
        event.clientX < rect.left ||
        event.clientX > rect.right ||
        event.clientY < rect.top ||
        event.clientY > rect.bottom
      )
        dialog.close();
    }
  }),
);
$('#menu-toggle').addEventListener('click', () => {
  const open = $('#sidebar').classList.toggle('open');
  $('#menu-toggle').setAttribute('aria-expanded', String(open));
});
document.addEventListener('click', (event) => {
  if (!event.target.closest('#sidebar, #menu-toggle')) closeMenu();
});
document.addEventListener('keydown', (event) => {
  if (
    event.key === '/' &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    !event.target.matches('input, textarea, select') &&
    !$('#workspace').hidden &&
    !document.querySelector('dialog[open]')
  ) {
    event.preventDefault();
    if (!$('#users-view').hidden) $('.user-metric.active').focus();
    else $('#search').focus();
  }
  if (event.key === 'Escape') closeMenu();
});
(async () => {
  try {
    const { user } = await api('/session');
    await enterWorkspace(user);
  } catch (error) {
    showLogin();
    if (error.message !== 'Your session expired. Sign in again to continue.') {
      $('#login-error').textContent = error.message;
      $('#login-error').hidden = false;
    }
  }
})();

async function loadUsers() {
  usersController?.abort();
  usersController = new AbortController();
  const version = ++usersVersion;
  $('#users-message').textContent = 'Loading users…';
  $('#users-list').replaceChildren();
  $('.user-list-header').hidden = true;
  $('#users-next').disabled = true;
  $('#users-previous').disabled = true;
  const params = new URLSearchParams({ limit: '20' });
  if (usersStatus) params.set('approvalStatus', usersStatus);
  if (usersCursor) params.set('cursor', usersCursor);
  try {
    const data = await api('/users?' + params, { signal: usersController.signal });
    if (version !== usersVersion) return;
    usersNext = data.nextCursor;
    for (const key of ['total', 'pending', 'approved', 'rejected']) {
      $(`#users-${key}`).textContent = number(data.summary[key]);
      const metric = $(`[data-user-status="${key === 'total' ? '' : key}"]`);
      metric.querySelector('.user-meter > span').style.width =
        `${data.summary.total ? data.summary[key] / data.summary.total * 100 : 0}%`;
    }
    $('#users-result-count').textContent = number(data.summary[usersStatus || 'total']);
    $('#users-message').textContent = data.users.length ? '' : 'No users with this approval status.';
    $('.user-list-header').hidden = !data.users.length;
    $('#users-page-label').textContent = 'Page ' + (usersHistory.length + 1);
    $('#users-next').disabled = !usersNext;
    $('#users-previous').disabled = !usersHistory.length;
    for (const user of data.users) {
      const card = document.createElement('article');
      card.className = 'user-row';
      card.innerHTML = `
        <div class="user-identity">
          <span class="user-avatar" aria-hidden="true">${escape(initials(user.fullName))}</span>
          <div class="user-person"><strong>${escape(user.fullName)}</strong>
            <span>${escape(user.phoneNumber || user.email || 'No contact details')}</span>
            <small>${escape(user.address || 'No address provided')}</small>
          </div>
        </div>
        <div class="user-activity">
          <div><span>Joined</span><strong>${escape(date(user.createdAt))}</strong></div>
          <div><span>Last login</span><strong>${user.lastLoginAt ? escape(date(user.lastLoginAt)) : 'Not recorded'}</strong>${user.lastLoginAt ? `<small>${escape(time(user.lastLoginAt))}</small>` : ''}</div>
          <div class="user-issue-total"><span>Total issues</span><strong>${number(user.totalIssues)}</strong></div>
        </div>
        <div class="user-approval"><span class="approval-badge status-${escape(user.approvalStatus)}">${escape(user.approvalStatus)}</span>${user.disabledAt ? '<strong class="disabled-label">Account disabled</strong>' : ''}
          <small>${user.approvalUpdatedAt ? `Reviewed ${escape(date(user.approvalUpdatedAt))}` : 'Not reviewed yet'}</small>
          ${user.approvalReason ? `<p>${escape(user.approvalReason)}</p>` : ''}
        </div>`;
      const button = document.createElement('button');
      button.className = 'secondary';
      button.textContent = 'Review user';
      button.setAttribute('aria-label', 'Review ' + user.fullName);
      button.addEventListener('click', () => {
        reviewUser = user;
        lastFocus = button;
        $('#approval-profile').textContent = user.fullName + ' • ' + (user.phoneNumber || user.email || user.id) + ' • Currently ' + user.approvalStatus;
        $('#approval-status').value = user.approvalStatus === 'rejected' ? 'rejected' : 'approved';
        $('#approval-reason').value = '';
        $('#approval-error').hidden = true;
        $('#approval-dialog').showModal();
      });
      card.append(button);
      $('#users-list').append(card);
    }
  } catch (error) {
    if (version === usersVersion && error.name !== 'AbortError') $('#users-message').textContent = error.message;
  }
}
$('#users-nav').addEventListener('click', () => {
  $('#records-view').hidden = true;
  $('#users-view').hidden = false;
  $('[data-nav="all"]').classList.remove('active');
  $('[data-nav="all"]').removeAttribute('aria-current');
  $('#users-nav').classList.add('active');
  $('#users-nav').setAttribute('aria-current', 'page');
  document.title = 'Users · WASH';
  $('#view-name').textContent = 'Users';
  closeMenu();
  loadUsers();
});
$$('[data-user-status]').forEach((button) => button.addEventListener('click', () => {
  if (usersStatus === button.dataset.userStatus) return;
  usersStatus = button.dataset.userStatus;
  usersCursor = null;
  usersHistory = [];
  $$('[data-user-status]').forEach((metric) => {
    const active = metric.dataset.userStatus === usersStatus;
    metric.classList.toggle('active', active);
    metric.setAttribute('aria-pressed', String(active));
  });
  loadUsers();
}));
$('#users-refresh').addEventListener('click', loadUsers);
$('#users-next').addEventListener('click', () => { if (usersNext) { usersHistory.push(usersCursor); usersCursor = usersNext; loadUsers(); } });
$('#users-previous').addEventListener('click', () => { if (usersHistory.length) { usersCursor = usersHistory.pop(); loadUsers(); } });
$('#approval-cancel').addEventListener('click', () => $('#approval-dialog').close());
$('#approval-dialog').addEventListener('close', () => { if (lastFocus?.isConnected) lastFocus.focus(); });
$('#approval-form').addEventListener('submit', async event => {
  event.preventDefault();
  $('#approval-save').disabled = true;
  $('#approval-cancel').disabled = true;
  $('#approval-error').hidden = true;
  try {
    await api('/users/' + encodeURIComponent(reviewUser.id) + '/approval', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ approvalStatus: $('#approval-status').value, reason: $('#approval-reason').value }) });
    $('#approval-dialog').close();
    toast('Approval saved for ' + reviewUser.fullName + '.');
    await loadUsers();
    $('#users-refresh').focus();
  } catch (error) {
    $('#approval-error').textContent = error.message;
    $('#approval-error').hidden = false;
  } finally {
    $('#approval-save').disabled = false;
    $('#approval-cancel').disabled = false;
  }
});
