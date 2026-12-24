import { Pano, makeSpot, sceneUrls } from './pano.js?v=2';

const $ = id => document.getElementById(id);
const say = text => { $('message').textContent = text; $('message').hidden = !text; };
const id = new URLSearchParams(location.search).get('t') || '';

async function main() {
  if (!/^[a-z0-9-]+$/.test(id)) return say('Откройте ссылку на конкретный тур.');
  const base = `tours/${id}/`;
  const res = await fetch(base + 'tour.json', { cache: 'no-cache' });
  if (!res.ok) return say('Тур не найден. Если он только что опубликован, обновите страницу через минуту.');
  const tour = await res.json();
  if (!tour.scenes.length) return say('В этом туре пока нет панорам.');

  const pano = new Pano($('pano'));
  const thumbs = new Map();
  document.title = $('title').textContent = tour.title;
  $('caption').hidden = $('tools').hidden = false;

  async function open(sid) {
    const scene = tour.scenes.find(s => s.id === sid) || tour.scenes[0];
    $('pano').classList.add('switching');
    pano.setSpots([]);
    history.replaceState(null, '', '#' + scene.id);
    $('scene').textContent = scene.name;
    for (const [k, el] of thumbs) el.setAttribute('aria-current', k === scene.id);
    thumbs.get(scene.id)?.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
    $('progress').style.width = '8%';
    try {
      const ok = await pano.load(sceneUrls(base, scene, pano.maxTex), { ...scene.view, limit: scene.limit },
        p => { $('progress').style.width = p < 1 ? p * 100 + '%' : '0'; });
      if (!ok) return;
      say('');
      pano.setSpots(scene.spots.filter(h => tour.scenes.some(s => s.id === h.to)).map(h => ({
        ...h, el: makeSpot(h.label || tour.scenes.find(s => s.id === h.to).name, () => open(h.to)),
      })));
    } catch (e) {
      $('progress').style.width = '0';
      say('Панорама не загрузилась. Проверьте интернет и обновите страницу.');
    }
    $('pano').classList.remove('switching');
  }

  if (tour.scenes.length > 1) {
    $('strip').hidden = false;
    for (const s of tour.scenes) {
      const b = document.createElement('button'), img = new Image(), t = document.createElement('span');
      b.type = 'button'; img.src = base + s.id + '_s.jpg'; img.alt = ''; img.loading = 'lazy';
      t.textContent = s.name;
      b.append(img, t); b.onclick = () => open(s.id);
      thumbs.set(s.id, b); $('strip').append(b);
    }
  }

  const spin = on => { pano.autorotate = on; $('rotate').setAttribute('aria-pressed', on); };
  $('rotate').onclick = () => { spin(!pano.autorotate); pano.idleFrom = 0; };
  spin(!matchMedia('(prefers-reduced-motion: reduce)').matches);
  if (matchMedia('(pointer: coarse)').matches && window.DeviceOrientationEvent) {
    $('gyro').hidden = false;
    $('gyro').onclick = async () => {
      try { $('gyro').setAttribute('aria-pressed', await pano.toggleGyro()); }
      catch (e) { $('gyro').textContent = e.message; }
    };
  }
  if (document.documentElement.requestFullscreen) {
    $('full').onclick = () => document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen();
  } else $('full').hidden = true;
  addEventListener('keydown', e => {
    const d = { ArrowLeft: [-5, 0], ArrowRight: [5, 0], ArrowUp: [0, 5], ArrowDown: [0, -5] }[e.key];
    if (d) { pano.nudge(...d); e.preventDefault(); }
    if (e.key === '+' || e.key === '=') pano.zoom(0.9);
    if (e.key === '-') pano.zoom(1.1);
  });

  await open(location.hash.slice(1) || tour.start);
}
main().catch(e => say(e.message));
