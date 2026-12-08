/* MOGAMI PARTNER：通知を受け取って表示する（Androidなど、従来の方式）
   iPhone（iOS 18.4以降）は Declarative Web Push（web_push: 8030）を自分で表示するので、ここは通らない。
   古いiPhoneやAndroidでは、同じ中身（notification.title／body／navigate、app_badge）をここで表示する。
   ページの読み込み（fetch）には手を出さない＝アプリの更新の仕組みには影響しない。 */
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));

const sameOrigin = u => { try { const x = new URL(u, self.registration.scope); return x.origin === self.location.origin ? x.href : null; } catch (e) { return null; } };

self.addEventListener("push", e => {
  let m = {};
  try { m = e.data ? e.data.json() : {}; } catch (x) { m = { notification: { title: "MOGAMI PARTNER", body: e.data ? e.data.text() : "" } }; }
  const n = (m && m.web_push === 8030 && m.notification) ? m.notification : (m.notification || m);
  const title = n.title || "MOGAMI PARTNER";
  const url = sameOrigin(n.navigate || n.url) || self.registration.scope;
  const opt = { body: n.body || "", lang: n.lang || "ja-JP", dir: n.dir || "ltr", icon: "icon-192.png", badge: "icon-192.png", tag: "mogami-" + Date.now(), data: { url } };
  if (n.silent) opt.silent = true;
  const jobs = [
    self.registration.showNotification(title, opt),
    /* アプリを開いている時は、画面にもポップアップを出す */
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(list => list.forEach(c => c.postMessage({ type: "mogami-push", title, body: opt.body, url })))
  ];
  if (typeof m.app_badge === "number" && self.navigator.setAppBadge) jobs.push(self.navigator.setAppBadge(m.app_badge).catch(() => {}));
  e.waitUntil(Promise.all(jobs));
});

self.addEventListener("notificationclick", e => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || self.registration.scope;
  e.waitUntil((async () => {
    const list = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const c of list) {
      if (c.url.startsWith(self.registration.scope)) { c.postMessage({ type: "mogami-nav", url }); return c.focus(); }
    }
    return self.clients.openWindow(url);
  })());
});
