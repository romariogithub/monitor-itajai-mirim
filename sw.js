// Service worker do Monitor Hidrológico: deixa o portal abrir sem internet com os últimos dados salvos.
//  - páginas, scripts e dados do próprio site: tenta a rede primeiro e guarda a cópia; sem rede, usa a cópia;
//  - bibliotecas (Leaflet e Chart.js, na pasta lib/ do próprio site): guardadas na primeira visita, sem consultar a rede de novo;
//  - mapas de fundo: guardados conforme você navega (até 400 imagens);
//  - radar, previsão e arquivos grandes (CSV): sempre da rede.
const VERSAO = 'v2';   // mudar a versão apaga as cópias antigas; é assim que as bibliotecas são baixadas de novo
const APP = 'app-' + VERSAO, LIBS = 'libs-' + VERSAO, MAPAS = 'mapas-' + VERSAO;
const BASE = ['./', 'index.html', 'modelo.js', 'river.js', 'emergencia.html', 'manifest.webmanifest',
  'icons/icon.svg', 'icons/icon-192.png', 'dados/atual.json', 'dados/resumo.json'];
const BIBLIOTECAS = ['lib/leaflet.css', 'lib/leaflet.js', 'lib/chart.umd.min.js'];

self.addEventListener('install', ev => ev.waitUntil((async () => {
  const a = await caches.open(APP), l = await caches.open(LIBS);
  await Promise.all([...BASE.map(u => a.add(u).catch(() => {})), ...BIBLIOTECAS.map(u => l.add(u).catch(() => {}))]);
  self.skipWaiting();
})()));

self.addEventListener('activate', ev => ev.waitUntil((async () => {
  for (const k of await caches.keys()) if (![APP, LIBS, MAPAS].includes(k)) await caches.delete(k);
  await self.clients.claim();
})()));

async function redePrimeiro(req) {
  const c = await caches.open(APP);
  try {
    const r = await fetch(req);
    if (r.ok) c.put(req.url.split('?')[0], r.clone());
    return r;
  } catch (e) {
    const g = await c.match(req.url.split('?')[0]) || (req.mode === 'navigate' && await c.match('index.html'));
    if (g) return g;
    throw e;
  }
}
async function cachePrimeiro(req, nome, limite) {
  const c = await caches.open(nome), g = await c.match(req);
  if (g) return g;
  const r = await fetch(req);
  if (r.ok) {   // respostas opacas (sem CORS) não são guardadas: ocupariam muito espaço
    await c.put(req, r.clone());
    if (limite) { const ks = await c.keys(); for (let i = 0; i < ks.length - limite; i++) await c.delete(ks[i]); }
  }
  return r;
}

self.addEventListener('fetch', ev => {
  const req = ev.request; if (req.method !== 'GET') return;
  const u = new URL(req.url);
  if (u.origin === location.origin) {
    if (/\/dados\/abertos\//.test(u.pathname)) return;            // arquivos grandes: só rede
    if (/\/lib\//.test(u.pathname)) return ev.respondWith(cachePrimeiro(req, LIBS));
    return ev.respondWith(redePrimeiro(req));
  }
  if (/unpkg\.com|cdn\.jsdelivr\.net/.test(u.host)) return ev.respondWith(cachePrimeiro(req, LIBS));
  if (/arcgisonline\.com|tile\.openstreetmap\.org|tile\.opentopomap\.org/.test(u.host)) return ev.respondWith(cachePrimeiro(req, MAPAS, 400));
  // demais (radar, Open-Meteo, SGB): direto da rede
});
