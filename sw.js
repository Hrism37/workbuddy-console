/* WorkBuddy 中控 — Service Worker
 * 仅用于：离线外壳缓存 + PWA 安装。无后台同步、无周期同步、无推送订阅。
 * 只处理同源 GET 请求；对 GitHub API 等跨域请求完全不拦截。
 *
 * 更新策略（防止 GitHub Pages 的 HTML/静态资源缓存导致旧版界面）：
 * - 导航请求：network-first（fetch 用 cache:'no-store' 绕过 HTTP 缓存），失败回退缓存的 index.html；
 * - 同源静态资源：network-first（成功则更新缓存，失败回退缓存）；
 * - 每次部署要同时 bump 版本号（本文件的 CACHE 常量 + index.html 的 ?v= 与 data-build）。
 */
'use strict';

var CACHE = 'wbc-shell-v11';
var SHELL = [
  './',
  './index.html',
  './styles.css?v=11',
  './js/qrcode.js?v=11',
  './js/api.js?v=11',
  './js/app.js?v=11',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE).then(function (cache) {
      return cache.addAll(SHELL);
    }).then(function () {
      return self.skipWaiting();
    })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (key) {
        if (key !== CACHE) return caches.delete(key);
        return undefined;
      }));
    }).then(function () {
      return self.clients.claim();
    })
  );
});

self.addEventListener('fetch', function (event) {
  var req = event.request;
  if (req.method !== 'GET') return;
  var url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // 跨域（包括 api.github.com）直接放行

  if (req.mode === 'navigate') {
    // 页面导航：网络优先（绕过 HTTP 缓存），失败回退到缓存的外壳（离线可打开）
    event.respondWith(
      fetch(req, { cache: 'no-store' }).then(function (res) {
        if (res && res.ok) {
          var copy = res.clone();
          caches.open(CACHE).then(function (cache) { cache.put('./index.html', copy); });
        }
        return res;
      }).catch(function () {
        return caches.match(req).then(function (hit) {
          return hit || caches.match('./index.html');
        });
      })
    );
    return;
  }

  // 其它同源静态资源：网络优先，成功更新缓存；失败（离线）回退缓存
  event.respondWith(
    fetch(req, { cache: 'no-store' }).then(function (res) {
      if (res && res.ok) {
        var copy = res.clone();
        caches.open(CACHE).then(function (cache) { cache.put(req, copy); });
      }
      return res;
    }).catch(function () {
      return caches.match(req).then(function (hit) {
        return hit || caches.match('./index.html');
      });
    })
  );
});
