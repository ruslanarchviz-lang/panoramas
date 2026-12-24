import { Pano, makeSpot, sceneUrls } from './pano.js?v=2';

const $ = id => document.getElementById(id);
const API = 'https://api.github.com';
const uid = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), b => (b % 36).toString(36)).join('');
const status = (text, error) => { $('status').textContent = text; $('status').className = error ? 'error' : ''; };
const show = id => { for (const s of ['login', 'list', 'editor']) $(s).hidden = s !== id; };

let auth = null;      // {owner, repo, token}
let branch = 'main';
let tour = null;      // редактируемый тур
let current = null;   // выбранная сцена
let blobs = new Map();// имя файла -> Blob, ещё не опубликованные
let local = new Map();// id сцены -> локальные адреса для показа
let dirty = false, busy = false, pano = null;

/* ---------- GitHub ---------- */
async function gh(path, opts = {}) {
  const r = await fetch(`${API}/repos/${encodeURIComponent(auth.owner)}/${encodeURIComponent(auth.repo)}${path}`, {
    method: opts.method || 'GET',
    cache: 'no-store',
    headers: {
      Authorization: 'Bearer ' + auth.token,
      Accept: opts.raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (!r.ok) {
    const e = new Error({
      401: 'Ключ неверный или его срок истёк.',
      403: 'GitHub отказал: у ключа нет права записи или превышен лимит запросов.',
      404: 'Репозиторий не найден или ключ не даёт к нему доступа.',
      409: 'Репозиторий пустой или изменился. Попробуйте ещё раз.',
      422: 'Данные на GitHub изменились. Попробуйте опубликовать ещё раз.',
    }[r.status] || 'Ошибка GitHub: ' + r.status);
    e.code = r.status;
    throw e;
  }
  return opts.raw ? r.text() : r.json();
}
const rawBase = id => `https://raw.githubusercontent.com/${auth.owner}/${auth.repo}/${branch}/tours/${id}/`;
const publicUrl = id => new URL(`./?t=${id}`, location.href).href;

const toBase64 = blob => new Promise((ok, no) => {
  const f = new FileReader();
  f.onload = () => ok(f.result.slice(f.result.indexOf(',') + 1));
  f.onerror = () => no(f.error);
  f.readAsDataURL(blob);
});

// Один коммит на публикацию: files — Map(имя -> Blob|string), keep — функция «оставить файл»
async function commit(id, files, keep, message) {
  const prefix = `tours/${id}/`;
  const head = (await gh(`/git/ref/heads/${branch}`)).object.sha;
  const baseTree = (await gh(`/git/commits/${head}`)).tree.sha;
  const all = await gh(`/git/trees/${baseTree}?recursive=1`);
  const tree = all.tree
    .filter(f => f.type === 'blob' && f.path.startsWith(prefix) && !keep(f.path.slice(prefix.length)))
    .map(f => ({ path: f.path, mode: '100644', type: 'blob', sha: null }));
  let n = 0;
  for (const [name, data] of files) {
    status(`Загрузка на GitHub: ${++n} из ${files.size}`);
    const item = { path: prefix + name, mode: '100644', type: 'blob' };
    if (typeof data === 'string') item.content = data;
    else item.sha = (await gh('/git/blobs', { method: 'POST', body: { content: await toBase64(data), encoding: 'base64' } })).sha;
    tree.push(item);
  }
  if (!tree.length) return;
  const t = await gh('/git/trees', { method: 'POST', body: { base_tree: baseTree, tree } });
  const c = await gh('/git/commits', { method: 'POST', body: { message, tree: t.sha, parents: [head] } });
  await gh(`/git/refs/heads/${branch}`, { method: 'PATCH', body: { sha: c.sha } });
}

/* ---------- Вход ---------- */
async function connect(a) {
  auth = a;
  const info = await gh('');
  branch = info.default_branch;
  auth.owner = info.owner.login; auth.repo = info.name;
}
$('login').onsubmit = async e => {
  e.preventDefault();
  status('Проверяю ключ…');
  try {
    await connect({ owner: $('owner').value.trim(), repo: $('repo').value.trim(), token: $('token').value.trim() });
    ($('remember').checked ? localStorage : sessionStorage).setItem('pano-auth', JSON.stringify(auth));
    $('token').value = '';
    await openList();
  } catch (err) { status(err.message, true); }
};
$('logout').onclick = () => {
  localStorage.removeItem('pano-auth'); sessionStorage.removeItem('pano-auth');
  auth = null; status(''); show('login');
};

/* ---------- Список ---------- */
async function openList() {
  show('list'); status('Загружаю список…');
  let dirs = [];
  try { dirs = (await gh(`/contents/tours?ref=${branch}`)).filter(d => d.type === 'dir'); }
  catch (e) { if (e.code !== 404) throw e; }
  const tours = (await Promise.all(dirs.map(async d => {
    try { return JSON.parse(await gh(`/contents/tours/${d.name}/tour.json?ref=${branch}`, { raw: true })); }
    catch { return null; }
  }))).filter(Boolean).sort((a, b) => b.updated - a.updated);
  $('tours').replaceChildren(...tours.map(t => {
    const b = document.createElement('button'), img = new Image(), box = document.createElement('div');
    const name = document.createElement('b'), info = document.createElement('span');
    b.type = 'button'; b.className = 'card'; img.alt = '';
    const s = t.scenes.find(x => x.id === t.start) || t.scenes[0];
    if (s) img.src = rawBase(t.id) + s.id + '_s.jpg';
    name.textContent = t.title;
    info.className = 'dim';
    info.textContent = `Панорам: ${t.scenes.length}, изменён ${new Date(t.updated).toLocaleDateString('ru')}`;
    box.append(name, info); b.append(img, box);
    b.onclick = () => openTour(t);
    return b;
  }));
  status(tours.length ? '' : 'Туров пока нет. Нажмите «Создать тур».');
}
$('new').onclick = () => openTour({ id: uid() + uid(), title: 'Новый тур', updated: 0, start: null, scenes: [] });

/* ---------- Редактор ---------- */
function openTour(t) {
  tour = structuredClone(t); current = null; dirty = false;
  blobs.clear(); clearLocal();
  show('editor'); status('');
  $('tourtitle').value = tour.title;
  pano ??= new Pano($('stage'));
  pano.onclick = placeSpot;
  setAdding(false);
  select(tour.scenes.find(s => s.id === tour.start) || tour.scenes[0] || null);
}
function clearLocal() {
  for (const urls of local.values()) urls.forEach(u => URL.revokeObjectURL(u));
  local.clear();
}
const touch = () => { dirty = true; };
const thumbOf = s => local.get(s.id)?.[0] || rawBase(tour.id) + s.id + '_s.jpg';

function select(s) {
  current = s;
  setAdding(false);
  $('stage').style.visibility = s ? 'visible' : 'hidden';
  $('editor').classList.toggle('empty', !s);
  $('props').hidden = $('stagebar').hidden = !s;
  render();
  if (!s) return;
  pano.load(local.get(s.id) || sceneUrls(rawBase(tour.id), s, pano.maxTex), { ...s.view, limit: s.limit })
    .catch(e => status(e.message, true));
}

function render() {
  $('copy').disabled = $('embed').disabled = $('deltour').disabled = !tour.updated;
  $('scenes').replaceChildren(...tour.scenes.map(s => {
    const row = document.createElement('div'), b = document.createElement('button'), img = new Image(), t = document.createElement('span');
    row.className = 'scene' + (s === current ? ' on' : '');
    b.type = 'button'; b.className = 'pick'; img.src = thumbOf(s); img.alt = '';
    t.textContent = s.name + (s.id === tour.start ? ' (первая)' : '');
    b.append(img, t); b.onclick = () => select(s);
    row.append(b);
    return row;
  }));
  if (!current) return;
  if (document.activeElement !== $('scenename')) $('scenename').value = current.name;
  const others = tour.scenes.filter(s => s !== current);
  $('add').disabled = !others.length;
  $('links').replaceChildren(...current.spots.map(h => {
    const row = document.createElement('div'), sel = document.createElement('select'), del = document.createElement('button');
    row.className = 'link';
    sel.setAttribute('aria-label', 'Куда ведёт переход');
    sel.append(...others.map(s => new Option(s.name, s.id, false, s.id === h.to)));
    sel.onchange = () => { h.to = sel.value; touch(); render(); };
    del.type = 'button'; del.className = 'btn small bad'; del.textContent = 'Удалить';
    del.onclick = () => { current.spots = current.spots.filter(x => x !== h); touch(); render(); };
    row.append(sel, del);
    return row;
  }));
  if (!current.spots.length) {
    const p = document.createElement('p'); p.className = 'dim';
    p.textContent = others.length ? 'Нажмите «Добавить переход», затем место на панораме.' : 'Чтобы делать переходы, загрузите ещё одну панораму.';
    $('links').append(p);
  }
  pano.setSpots(current.spots.map(h => {
    const target = tour.scenes.find(s => s.id === h.to);
    return { ...h, el: makeSpot(target.name, () => select(target)) };
  }));
}

function setAdding(on) {
  $('add').setAttribute('aria-pressed', on);
  $('add').textContent = on ? 'Нажмите место на панораме' : 'Добавить переход';
  $('stage').classList.toggle('adding', on);
}
$('add').onclick = () => setAdding($('add').getAttribute('aria-pressed') !== 'true');
function placeSpot(pos) {
  if (!current || $('add').getAttribute('aria-pressed') !== 'true') return;
  const others = tour.scenes.filter(s => s !== current);
  const target = others.find(s => !current.spots.some(h => h.to === s.id)) || others[0];
  if (!target) return;
  current.spots.push({ yaw: +pos.yaw.toFixed(2), pitch: +pos.pitch.toFixed(2), to: target.id });
  touch(); setAdding(false); render();
  status('Переход добавлен. Куда он ведёт, выберите в списке «Переходы».');
}
$('setview').onclick = () => { current.view = pano.getView(); touch(); status('Стартовый ракурс запомнен.'); };
$('tourtitle').oninput = () => { tour.title = $('tourtitle').value; touch(); };
$('scenename').oninput = () => { current.name = $('scenename').value; touch(); render(); };
$('first').onclick = () => { tour.start = current.id; touch(); render(); };
const move = d => {
  const a = tour.scenes, i = a.indexOf(current), j = i + d;
  if (j < 0 || j >= a.length) return;
  [a[i], a[j]] = [a[j], a[i]]; touch(); render();
};
$('up').onclick = () => move(-1);
$('down').onclick = () => move(1);
$('delscene').onclick = () => {
  if (busy || !confirm(`Удалить панораму «${current.name}» из тура?`)) return;
  const id = current.id;
  tour.scenes = tour.scenes.filter(s => s.id !== id);
  for (const s of tour.scenes) s.spots = s.spots.filter(h => h.to !== id);
  for (const k of ['_s.jpg', '_m.jpg', '_l.jpg', '_x.jpg']) blobs.delete(id + k);
  local.get(id)?.forEach(u => URL.revokeObjectURL(u)); local.delete(id);
  if (tour.start === id) tour.start = tour.scenes[0]?.id ?? null;
  touch(); select(tour.scenes[0] || null);
};

/* ---------- Загрузка файлов ---------- */
// Определяет, как разместить картинку на сфере: h — высота исходника, limit — видимая половина высоты
function layout(w, h) {
  const r = w / h, near = v => Math.abs(r / v - 1) < 0.015;
  if (near(2)) return { h };
  if (near(1)) return { h: h / 2, note: 'стереопанорама, взят верхний кадр' };
  if (near(6) || near(12)) throw new Error('это кубическая развёртка, сохраните панораму как Spherical 2:1');
  if (r > 2) return { h, limit: 180 / r, note: 'широкая панорама, обзор вверх и вниз ограничен' };
  throw new Error(`${w}×${h} похоже на обычный рендер, а не на панораму 360°. Нужны пропорции 2:1 или шире`);
}
// Всегда выдаёт кадр 2:1; широкая панорама ложится по центру, сверху и снизу чёрные поля
async function resize(bmp, place, w, q) {
  const c = document.createElement('canvas');
  c.width = w; c.height = w / 2;
  const x = c.getContext('2d', { alpha: false });
  if (!x) throw new Error('не хватило памяти для обработки');
  x.imageSmoothingQuality = 'high';
  const h = place.limit ? Math.round(c.height * place.limit / 90) : c.height;
  x.drawImage(bmp, 0, 0, bmp.width, place.h, 0, (c.height - h) / 2, w, h);
  let b = await new Promise(r => c.toBlob(r, 'image/jpeg', q));
  // Слишком большие файлы GitHub не примет
  while (b && b.size > 35e6 && q > 0.5) { q -= 0.12; b = await new Promise(r => c.toBlob(r, 'image/jpeg', q)); }
  c.width = c.height = 0;
  if (!b) throw new Error('не хватило памяти для обработки');
  return b;
}
async function addFiles(files) {
  if (busy) return;
  setBusy(true);
  const errors = [], notes = [], target = tour, cap = +$('quality').value;
  let first = null, n = 0;
  for (const f of files) {
    status(`Обрабатываю ${++n} из ${files.length}: ${f.name}`);
    try {
      const bmp = await createImageBitmap(f).catch(() => { throw new Error('файл не читается как картинка'); });
      try {
        const place = layout(bmp.width, bmp.height), top = Math.min(cap, bmp.width & ~1);
        const id = uid(), large = top > 4096, xl = top > 8192;
        const out = [['_s.jpg', await resize(bmp, place, 1024, 0.8)], ['_m.jpg', await resize(bmp, place, Math.min(4096, top), 0.86)]];
        if (large) out.push(['_l.jpg', await resize(bmp, place, Math.min(8192, top), 0.88)]);
        if (xl) out.push(['_x.jpg', await resize(bmp, place, top, 0.84)]);
        if (place.note) notes.push(`${f.name}: ${place.note}`);
        for (const [k, b] of out) blobs.set(id + k, b);
        local.set(id, out.map(o => URL.createObjectURL(o[1])));
        const s = { id, name: f.name.replace(/\.[^.]+$/, '').slice(0, 80), large, xl, limit: place.limit, view: { yaw: 0, pitch: 0, fov: 90 }, spots: [] };
        target.scenes.push(s); target.start ??= id; first ??= s; touch();
      } finally { bmp.close(); }
    } catch (e) { errors.push(`${f.name}: ${e.message}`); }
  }
  setBusy(false);
  if (first) select(first);
  const extra = notes.length ? ' ' + notes.join('; ') + '.' : '';
  status((errors.length ? 'Не добавлены. ' + errors.join('; ') + '.' : 'Панорамы добавлены. Чтобы их увидели клиенты, нажмите «Опубликовать».') + extra, errors.length > 0);
}
$('files').onchange = () => { const f = [...$('files').files]; $('files').value = ''; if (f.length) addFiles(f); };
addEventListener('dragover', e => { e.preventDefault(); $('drop').classList.add('over'); });
addEventListener('dragleave', e => { if (!e.relatedTarget) $('drop').classList.remove('over'); });
addEventListener('drop', e => {
  e.preventDefault(); $('drop').classList.remove('over');
  if (!$('editor').hidden && e.dataTransfer.files.length) addFiles([...e.dataTransfer.files]);
});

/* ---------- Публикация ---------- */
function setBusy(on) {
  busy = on;
  $('editor').inert = on;
}
$('publish').onclick = async () => {
  if (!tour.scenes.length) return status('Сначала добавьте хотя бы одну панораму.', true);
  setBusy(true);
  const next = { ...tour, title: tour.title.trim() || 'Без названия', updated: Date.now() };
  try {
    const files = new Map(blobs);
    files.set('tour.json', JSON.stringify(next, null, 1));
    const ids = new Set(tour.scenes.map(s => s.id));
    await commit(tour.id, files, name => name === 'tour.json' || ids.has(name.split('_')[0]), 'Публикация тура ' + tour.id);
    tour.title = $('tourtitle').value = next.title;
    tour.updated = next.updated; blobs.clear(); dirty = false;
    render();
    waitLive(tour.id, next.updated);
  } catch (e) { status('Не опубликовано. ' + e.message, true); }
  setBusy(false);
};
async function waitLive(id, updated) {
  const mine = () => tour?.id === id && tour.updated === updated && !$('editor').hidden && !busy;
  status('Сохранено. GitHub обновляет сайт, обычно это занимает 1–2 минуты…');
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`tours/${id}/tour.json?${Date.now()}`, { cache: 'no-store' });
      if (r.ok && (await r.json()).updated >= updated) { if (mine()) status('Тур доступен по ссылке: ' + publicUrl(id)); return; }
    } catch {}
    await new Promise(r => setTimeout(r, 5000));
    if (!mine()) return;
  }
  status('Тур сохранён, но сайт ещё не обновился. Проверьте, что в настройках репозитория включён Pages.', true);
}
async function copy(text, done) {
  try { await navigator.clipboard.writeText(text); status(done); }
  catch { prompt('Скопируйте:', text); }
}
$('copy').onclick = () => copy(publicUrl(tour.id), 'Ссылка скопирована: ' + publicUrl(tour.id));
$('embed').onclick = () => copy(`<iframe src="${publicUrl(tour.id)}" width="100%" height="600" style="border:0" allow="fullscreen; gyroscope; accelerometer" allowfullscreen></iframe>`, 'Код для вставки на сайт скопирован.');
$('deltour').onclick = async () => {
  if (!confirm(`Удалить тур «${tour.title}»? Ссылка перестанет работать.`)) return;
  setBusy(true); status('Удаляю…');
  try { await commit(tour.id, new Map(), () => false, 'Удаление тура ' + tour.id); dirty = false; await openList(); }
  catch (e) { status(e.message, true); }
  setBusy(false);
};
$('back').onclick = () => {
  if (dirty && !confirm('Есть неопубликованные изменения. Выйти без сохранения?')) return;
  dirty = false; blobs.clear(); clearLocal();
  openList().catch(e => status(e.message, true));
};
addEventListener('beforeunload', e => { if (dirty || busy) e.preventDefault(); });

/* ---------- Старт ---------- */
(async () => {
  if (location.hostname.endsWith('.github.io')) {
    $('owner').value = location.hostname.split('.')[0];
    $('repo').value = location.pathname.split('/').length > 2 ? location.pathname.split('/')[1] : location.hostname;
  }
  const saved = sessionStorage.getItem('pano-auth') || localStorage.getItem('pano-auth');
  if (!saved) return show('login');
  try { await connect(JSON.parse(saved)); await openList(); }
  catch (e) { show('login'); status(e.message, true); }
})();
