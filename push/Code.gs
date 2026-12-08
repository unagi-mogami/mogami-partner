/**
 * MOGAMI PARTNER ― 通知の受付係（Google Apps Script）
 * だれかが営業記録を付けると、ほかの社員のスマホに通知を送ります（アプリを閉じていても、ロック画面に届きます）。
 *
 * ・iPhone：Declarative Web Push（web_push: 8030）。iPhoneが通知をそのまま表示します（mutable なし）。
 * ・Android など：同じ内容を Service Worker（sw.js）が受け取って表示します。
 * ・送り方：VAPID認証＋aes128gcm暗号化（RFC 8291 / 8292）。
 *
 * 置き方（最初の1回だけ）：
 *   1. https://script.google.com で「新しいプロジェクト」→ このファイルを丸ごと貼り付けて保存
 *   2. 「デプロイ」→「新しいデプロイ」→ 種類「ウェブアプリ」
 *      次のユーザーとして実行：自分 ／ アクセスできるユーザー：全員 →「デプロイ」→ 許可する
 *   3. 表示された「ウェブアプリのURL」（…/exec）を Claude に送る
 * 設定（鍵）は最初の呼び出しで自動で作られます。ここは書き換えなくて大丈夫です。
 * 直したあとは「デプロイを管理」→ 鉛筆 → バージョン「新バージョン」→「デプロイ」（URLは変わりません）。
 */
var APP_URL = "https://unagi-mogami.github.io/mogami-partner/";
var LIB_URL = APP_URL + "genba/webpush-lib.js";
var LIB_SHA = "95ce10bc14b5cffd1429aea43768595d4a24097acc88216bc540bcbc6479700e";
/* 社員コードの答え合わせは、営業記録の受付係（写真・みんなの記録）に聞く。社員コードを新しくしても、ここは直さなくてよい */
var REC_URL = "https://script.google.com/macros/s/AKfycbx5yp9W6Au5IizYfsOc1h8J7a0VlEoyk0uRA4uBCTB5_9dWEjrWqeNa-NhbiySHKcGh8Q/exec";
var KINDS = { call: "電話", visit: "訪問", diag: "診断", quote: "見積", sample: "サンプル提供", deal: "成約" };
var SUB_PREFIX = "sub_";

/* ---------- 入口 ---------- */
function doGet() {
  return ContentService.createTextOutput("MOGAMI PARTNER 通知の受付係は動いています。");
}

function doPost(e) {
  var out;
  try {
    var req = JSON.parse((e && e.postData && e.postData.contents) || "{}");
    out = handle(req);
  } catch (err) {
    out = { ok: false, err: String(err && err.message || err) };
  }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

function handle(req) {
  var a = String(req.action || "");
  if (a === "key") return { ok: true, key: keys().pub };           // 公開鍵（だれに見えてもよい）
  if (!codeOk(req.code)) return { ok: false, err: "code" };
  var name = clean(req.name, 30);

  if (a === "sub") {
    var s = subFrom(req.sub);
    if (!s) return { ok: false, err: "sub" };
    var old = getSub(s.e);
    s.name = name; s.ua = clean(req.ua, 20); s.at = Date.now(); s.n = old ? old.n || 0 : 0;
    putSub(s);
    return { ok: true, count: allSubs().length };
  }
  if (a === "unsub") { delSub(String(req.endpoint || "")); return { ok: true }; }
  if (a === "seen") {                                                // アプリを開いた：アイコンの件数を0に戻す
    var s2 = getSub(String(req.endpoint || ""));
    if (s2 && s2.n) { s2.n = 0; putSub(s2); }
    return { ok: true };
  }
  if (a === "rec") return sendRecord(req, name);
  if (a === "test") return sendTest(req, name);
  return { ok: false, err: "type" };
}

/* ---------- 営業記録が付いた：本人以外の全員へ ---------- */
function sendRecord(req, name) {
  var kind = String(req.kind || "");
  if (!KINDS[kind] || !name) return { ok: false, err: "input" };
  var id = clean(req.id, 60), cache = CacheService.getScriptCache();
  if (id) { if (cache.get("rec_" + id)) return { ok: true, dup: true }; cache.put("rec_" + id, "1", 21600); }   // 同じ記録は1回だけ
  var shop = clean(req.shop, 60), product = clean(req.product, 40);
  var title = "📒 " + name + "さんが「" + KINDS[kind] + "」を記録しました";
  var body = (shop || "（店名なし）") + (product ? "　" + product : "") + "\nタップして営業記録を開く";
  var me = String(req.endpoint || ""), res = { ok: true, sent: 0, failed: 0 };
  var lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    allSubs().forEach(function (s) {
      if (s.e === me || sameName(s.name, name)) return;               // 付けた本人には送らない
      s.n = (s.n || 0) + 1;
      var c = send(s, payload(title, body, APP_URL + "#record", s.n));
      if (c >= 200 && c < 300) { res.sent++; putSub(s); }
      else { res.failed++; if (c === 404 || c === 410) delSub(s.e); }
    });
  } finally { lock.releaseLock(); }
  return res;
}

/* ---------- テスト：約10秒後に、その端末だけへ ---------- */
function sendTest(req, name) {
  var s = getSub(String(req.endpoint || "")) || subFrom(req.sub);
  if (!s) return { ok: false, err: "sub" };
  if (!getSub(s.e)) { s.name = name; s.at = Date.now(); s.n = 0; putSub(s); }
  Utilities.sleep(10000);                                            // ロックしてから試せるように待つ
  var t = Utilities.formatDate(new Date(), "Asia/Tokyo", "H:mm:ss");
  var c = send(s, payload("🔔 MOGAMI PARTNER テスト通知", "ロック画面に出ていれば設定完了です（" + t + " 送信）", APP_URL + "#record", 0));
  if (c === 404 || c === 410) delSub(s.e);
  /* 201＝配信サービス（Apple／Google）が受け付けた、という意味。ロック画面に出たかは実機で確かめる */
  return { ok: true, status: c };
}

/* Declarative Web Push の形。iPhoneはこのまま表示し、Androidなどは sw.js が同じ中身で表示する */
function payload(title, body, url, badge) {
  var p = { web_push: 8030, notification: { title: title, body: body, navigate: url, lang: "ja-JP", dir: "ltr", silent: false } };
  if (badge > 0) p.app_badge = badge;
  return p;
}

function send(s, msg) {
  lib();
  var k = keys(), exp = Math.floor(Date.now() / 1000) + 12 * 3600;
  try {
    var body = WP.toSigned(WP.encrypt(JSON.stringify(msg), s.k, s.a));
    var r = UrlFetchApp.fetch(s.e, {
      method: "post", payload: body, contentType: "application/octet-stream", muteHttpExceptions: true,
      headers: { "Content-Encoding": "aes128gcm", "TTL": "86400", "Urgency": "high", "Authorization": WP.vapidHeader(s.e, APP_URL, k.pub, k.priv, exp) }
    });
    return r.getResponseCode();
  } catch (x) { return 0; }
}

/* ---------- 社員コード（営業記録の受付係で確かめ、6時間覚えておく） ---------- */
function normCode(s) { return String(s || "").normalize("NFKC").toLowerCase().replace(/[^a-z0-9]/g, ""); }
function codeOk(code) {
  var c = normCode(code);
  if (c.length < 6) return false;
  var cache = CacheService.getScriptCache(), key = "ok_" + sha(c).slice(0, 32);
  if (cache.get(key)) return true;
  if (cache.get("ng_" + key)) return false;
  try {
    var r = UrlFetchApp.fetch(REC_URL, { method: "post", contentType: "text/plain;charset=utf-8", payload: JSON.stringify({ action: "list", code: c }), muteHttpExceptions: true, followRedirects: true });
    var j = JSON.parse(r.getContentText("UTF-8"));
    if (j && j.ok) { cache.put(key, "1", 21600); return true; }
    if (j && j.err === "code") cache.put("ng_" + key, "1", 120);
  } catch (x) {}
  return false;
}

/* ---------- 受け取り登録（スクリプト プロパティに1台ずつ） ---------- */
function subFrom(sub) {
  if (!sub || !sub.endpoint || !sub.keys) return null;
  var e = String(sub.endpoint);
  if (!/^https:\/\/[^\/]+\//.test(e) || e.length > 800) return null;
  var k = String(sub.keys.p256dh || ""), a = String(sub.keys.auth || "");
  if (!/^[A-Za-z0-9_\-=+\/]{40,200}$/.test(k) || !/^[A-Za-z0-9_\-=+\/]{8,60}$/.test(a)) return null;
  return { e: e, k: k, a: a };
}
function subKey(e) { return SUB_PREFIX + sha(e).slice(0, 40); }
function getSub(e) { if (!e) return null; var v = PropertiesService.getScriptProperties().getProperty(subKey(e)); return v ? JSON.parse(v) : null; }
function putSub(s) { PropertiesService.getScriptProperties().setProperty(subKey(s.e), JSON.stringify(s)); }
function delSub(e) { if (e) PropertiesService.getScriptProperties().deleteProperty(subKey(e)); }
function allSubs() {
  var p = PropertiesService.getScriptProperties().getProperties(), out = [];
  Object.keys(p).forEach(function (k) { if (k.indexOf(SUB_PREFIX) === 0) { try { out.push(JSON.parse(p[k])); } catch (x) {} } });
  return out;
}
function sameName(a, b) { var f = function (n) { return String(n || "").replace(/[\s　]+/g, ""); }; return !!f(a) && f(a) === f(b); }
function clean(s, n) { return String(s == null ? "" : s).replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, n); }

/* ---------- VAPID の鍵（最初の1回だけ作って保存） ---------- */
function keys() {
  var sp = PropertiesService.getScriptProperties(), pub = sp.getProperty("VAPID_PUB"), priv = sp.getProperty("VAPID_PRIV");
  if (pub && priv) return { pub: pub, priv: priv };
  var lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    pub = sp.getProperty("VAPID_PUB"); priv = sp.getProperty("VAPID_PRIV");
    if (!pub || !priv) { lib(); var g = WP.genKeys(); pub = g.publicKey; priv = g.privateKey; sp.setProperties({ VAPID_PUB: pub, VAPID_PRIV: priv }); }
  } finally { lock.releaseLock(); }
  return { pub: pub, priv: priv };
}

/* ---------- 暗号化の部品（現場ノートと同じもの。中身が変わっていないかを確かめてから使う） ---------- */
function lib() {
  if (globalThis.WP) return;
  globalThis.crypto = globalThis.crypto || {
    getRandomValues: function (a) {
      var i = 0;
      while (i < a.length) {
        var d = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, Utilities.getUuid() + Utilities.getUuid() + Date.now());
        for (var j = 0; j < d.length && i < a.length; j++, i++) a[i] = d[j] & 255;
      }
      return a;
    }
  };
  var cache = CacheService.getScriptCache();
  var txt = cache.get("wplib");
  if (!txt || sha(txt) !== LIB_SHA) {
    txt = UrlFetchApp.fetch(LIB_URL).getContentText("UTF-8");
    if (sha(txt) !== LIB_SHA) throw new Error("通知部品の確認に失敗しました");
    try { cache.put("wplib", txt, 21600); } catch (x) {}
  }
  (0, eval)(txt);
}

function sha(s) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, s, Utilities.Charset.UTF_8)
    .map(function (b) { return ("0" + (b & 255).toString(16)).slice(-2); }).join("");
}

/** うまく届かない時の確認用：エディタでこの関数を実行すると、登録されている台数がログに出ます */
function showSubs() {
  allSubs().forEach(function (s) { Logger.log(s.name + "　" + (s.ua || "") + "　" + s.e.split("/")[2] + "　未読" + (s.n || 0)); });
}
