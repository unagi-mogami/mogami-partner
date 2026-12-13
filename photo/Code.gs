/**
 * MOGAMI PARTNER 営業記録の受付係（Google Apps Script）第4版
 * ・社員アプリから届いた写真を、Googleドライブ「MOGAMI_営業写真」のお店ごとのフォルダに保存
 * ・社員アプリの「みんなの記録」に、営業記録の一覧と写真を渡す（暗証番号などは外す）
 * ・社長がアプリで削除した記録を、スプレッドシートと写真から消す（1時間ごと・みんなの記録を開いた時）
 * どれも社員コードが合うときだけ動きます。
 *
 * 第4版から：社員コードの設定（STAFF_CODE）は不要です。
 *   このプログラムは社長画面「共有」の「受付係のプログラムをコピー」で作られ、これから先の社員コードの
 *   答え合わせ用の値（コードそのものではない）が入っています。社長が社員コードを新しくすると、
 *   新しいコードが届いた時点で古いコードは自動で使えなくなります（貼り替え作業はいりません）。
 */

const START_V = /*@@START_V@@*/1;
const CODE_HASHES = [/*@@HASHES@@*/];
const ROOT_NAME = 'MOGAMI_営業写真';
const TYPES = ['メニュー', '名刺', '店頭', 'その他'];
const MAX_BYTES = 3 * 1024 * 1024;
const REC_SHEET_ID = '1A3n07qLpLLU7UnfarlTAvbk1zRg7p1EAc-qrPDXE1HI'; // 営業記録のスプレッドシート
const LIST_MAX = 300;                                                // みんなの記録で返す件数（新しい順）
const HIDE_KEYS = ['pin', 'uid'];                                    // 社員どうしで見せない項目

function doPost(e) {
  try {
    const d = JSON.parse(e.postData.contents);
    const props = PropertiesService.getScriptProperties();
    const v = codeVersion_(props, d.code);
    if (!v) return out_({ ok: false, err: 'code' });
    if (d.action === 'ping') return out_({ ok: true, v: v });
    if (d.action === 'list') return out_(listRecords_());
    if (d.action === 'photo') return out_(readPhoto_(props, d.id));
    return out_(savePhoto_(props, d));
  } catch (err) {
    return out_({ ok: false, err: 'server', detail: String(err).slice(0, 200) });
  }
}

/* 動作確認用：ブラウザでURLを開くと ok と表示されます */
function doGet() {
  return out_({ ok: true, app: 'mogami-photo', v: 4 });
}

/* 最初に1回（更新したときも1回）手で実行：ドライブとスプレッドシートを使う許可を出します */
function setup() {
  const f = root_(PropertiesService.getScriptProperties());
  Logger.log('保存先フォルダ: ' + f.getUrl());
  Logger.log('営業記録: ' + listRecords_().recs.length + ' 件読めました');
  const has = ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === 'cleanup'; });
  if (!has) ScriptApp.newTrigger('cleanup').timeBased().everyHours(1).create();
  Logger.log('削除の自動処理: 1時間ごとに動きます');
}

/* 社長が削除した記録を消す（1時間ごとに自動で動く） */
function cleanup() {
  processDeletes_();
}

/* ---------- 写真を保存 ---------- */
function savePhoto_(props, d) {
  if (TYPES.indexOf(d.type) < 0) return { ok: false, err: 'type' };
  const bytes = Utilities.base64Decode(String(d.data || ''));
  if (!bytes.length || bytes.length > MAX_BYTES) return { ok: false, err: 'size' };
  const shop = safe_(d.shop) || '00_店名なし';
  const staff = safe_(d.name) || '担当不明';
  const date = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyyMMdd');
  const fileName = [date, shop, d.type, staff].join('_') + '_' + Utilities.getUuid().slice(0, 4) + '.jpg';
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  let folder;
  try {
    folder = child_(root_(props), shop);
  } finally {
    lock.releaseLock();
  }
  const file = folder.createFile(Utilities.newBlob(bytes, 'image/jpeg', fileName));
  return { ok: true, id: file.getId() };
}

/* ---------- 写真を渡す（MOGAMI_営業写真 の中の写真だけ） ---------- */
function readPhoto_(props, id) {
  if (!id || !/^[A-Za-z0-9_-]{10,}$/.test(String(id))) return { ok: false, err: 'id' };
  let file;
  try { file = DriveApp.getFileById(id); } catch (e) { return { ok: false, err: 'notfound' }; }
  const rootId = root_(props).getId();
  if (!insideRoot_(file, rootId)) return { ok: false, err: 'forbidden' };
  const blob = file.getBlob();
  if (blob.getBytes().length > MAX_BYTES) return { ok: false, err: 'size' };
  return { ok: true, type: blob.getContentType() || 'image/jpeg', data: Utilities.base64Encode(blob.getBytes()) };
}

function insideRoot_(file, rootId) {
  const parents = file.getParents();
  while (parents.hasNext()) {
    const p = parents.next();
    if (p.getId() === rootId) return true;
    const up = p.getParents();
    while (up.hasNext()) if (up.next().getId() === rootId) return true;
  }
  return false;
}

/* ---------- 営業記録の一覧 ---------- */
function listRecords_() {
  try { processDeletes_(); } catch (e) {}
  const ss = SpreadsheetApp.openById(REC_SHEET_ID);
  const recs = [];
  const seen = {};
  ss.getSheets().forEach(function (sh) {
    const vals = sh.getDataRange().getValues();
    vals.forEach(function (row) {
      row.forEach(function (cell) {
        const t = String(cell || '');
        if (t.indexOf('{"v":1') !== 0) return;
        let o;
        try { o = JSON.parse(t); } catch (e) { return; }
        if (!o || o.v !== 1 || !o.id || seen[o.id]) return;
        seen[o.id] = true;
        HIDE_KEYS.forEach(function (k) { delete o[k]; });
        recs.push(o);
      });
    });
  });
  recs.sort(function (a, b) { return String(b.at || '').localeCompare(String(a.at || '')); });
  return { ok: true, recs: recs.slice(0, LIST_MAX) };
}

/* ---------- 削除：社長のドライブにある「MOGAMI削除_記録ID」の目印を見て、行と写真を消す ---------- */
function processDeletes_() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return;
  try {
    const it = DriveApp.searchFiles("title contains 'MOGAMI削除_' and 'me' in owners and trashed = false");
    const ids = {};
    const markers = [];
    while (it.hasNext()) {
      const f = it.next();
      const id = f.getName().replace(/^MOGAMI削除_/, '').trim();
      if (/^[A-Za-z0-9]{6,40}$/.test(id)) { ids[id] = true; markers.push(f); }
    }
    if (!markers.length) return;
    const rootId = root_(PropertiesService.getScriptProperties()).getId();
    const ss = SpreadsheetApp.openById(REC_SHEET_ID);
    ss.getSheets().forEach(function (sh) {
      const vals = sh.getDataRange().getValues();
      for (let r = vals.length - 1; r >= 0; r--) {
        for (let c = 0; c < vals[r].length; c++) {
          const t = String(vals[r][c] || '');
          if (t.indexOf('{"v":1') !== 0) continue;
          let o;
          try { o = JSON.parse(t); } catch (e) { continue; }
          if (!o || !(ids[o.id] || (o.kind === 'cancel' && ids[o.ref]))) continue;
          (o.photos || []).forEach(function (p) {
            if (!p || !p.id) return;
            try { const pf = DriveApp.getFileById(p.id); if (insideRoot_(pf, rootId)) pf.setTrashed(true); } catch (e) {}
          });
          sh.deleteRow(r + 1);
          break;
        }
      }
    });
    markers.forEach(function (f) { f.setTrashed(true); });
  } finally {
    lock.releaseLock();
  }
}

/* ---------- 共通 ---------- */
function root_(props) {
  const id = props.getProperty('ROOT_ID');
  if (id) {
    try { return DriveApp.getFolderById(id); } catch (e) {}
  }
  const it = DriveApp.getRootFolder().getFoldersByName(ROOT_NAME);
  const f = it.hasNext() ? it.next() : DriveApp.getRootFolder().createFolder(ROOT_NAME);
  props.setProperty('ROOT_ID', f.getId());
  return f;
}

function child_(parent, name) {
  const it = parent.getFoldersByName(name);
  return it.hasNext() ? it.next() : parent.createFolder(name);
}

/* 社員コードの版を調べる。いま使える版（これまでに届いた一番新しい版）より古いコードは断る。
   新しい版のコードが初めて届いたら、そこから先は古い版を断る */
function codeVersion_(props, code) {
  const c = norm_(code);
  if (!c) return 0;
  let b = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, 'mogami-photo:' + c, Utilities.Charset.UTF_8);
  for (let i = 1; i < 100; i++) b = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, b);
  const h = b.slice(0, 16).map(function (x) { return ('0' + (x & 255).toString(16)).slice(-2); }).join('');
  const i = CODE_HASHES.indexOf(h);
  if (i < 0) return 0;
  const v = START_V + i;
  const cur = Number(props.getProperty('STAFF_V') || START_V);
  if (v < cur) return 0;
  if (v > cur) {
    const lock = LockService.getScriptLock();
    lock.waitLock(20000);
    try { if (v > Number(props.getProperty('STAFF_V') || START_V)) props.setProperty('STAFF_V', String(v)); }
    finally { lock.releaseLock(); }
  }
  return v;
}

function norm_(s) {
  return String(s || '').normalize('NFKC').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function safe_(s) {
  return String(s || '').normalize('NFKC').replace(/[\\/:*?"<>|#%\r\n\t]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);
}

function out_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}