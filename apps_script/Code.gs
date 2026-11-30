/**
 * 綠島海龜個體辨識系統 v2 — Google Apps Script 後端
 *
 * 部署步驟：
 *   1) 建立與目標 Google Sheet 連結的容器型 Apps Script 專案，貼上本檔
 *   2) 「專案設定 → 指令碼屬性」設定（敏感值不寫在程式碼裡）：
 *        CLOUD_RUN_API_KEY      Cloud Run 的 X-API-Key
 *        CLOUD_RUN_ADMIN_TOKEN  Cloud Run 索引維護端點的 X-Admin-Token
 *        GOOGLE_CLIENT_ID       前端 Google 登入的 OAuth Client ID（驗 idToken audience）
 *        TURNSTILE_SECRET       Cloudflare Turnstile secret（未設定＝略過人機驗證）
 *   3) 執行 initializeSheets() 一次（建分頁與標題、Drive 子資料夾）
 *   4) 執行 installTriggers() 一次（每小時保底 compareWatchdog；平時由上傳時建立的一次性排程跑比對）
 *   5) 部署為 Web App：執行身分「我」、存取權限「任何人」
 *
 * 所有請求走 doPost + JSON（Content-Type: text/plain 避開 CORS preflight）。
 * 路由以 body.action 分三類：public_*（免登入）、user_*（需 idToken）、admin_*（需研究員 idToken）。
 */

// ====================== 設定（公開值） ======================
const CONFIG = {
  SHEET_ID: '1zImpsCTjM8ky7CP2ZdzQJC3YapLh51nVefz1Q68Q7Yw',
  DRIVE_ROOT_ID: '1wOLoiKDGSn8siFsA_y5WrHLm9dg_a37y',
  CLOUD_RUN_URL: 'https://turtle-api-841875653967.asia-east1.run.app',
  RESEARCHER_EMAILS: ['greenislandseaturtle@tourlearning089.com'],  // 備援；實際名單在指令碼屬性 RESEARCHER_EMAILS
  MAX_FILE_SIZE_MB: 10,
  IMPORT_MAX_MB: 15,                     // 同步匯入 Drive 照片的上限＝Cloud Run 下載上限（api/drive.py MAX_DOWNLOAD_BYTES）
  ALLOWED_MIME_TYPES: ['image/jpeg', 'image/png', 'image/heic', 'image/heif'],
  MAX_PHOTOS_PER_UPLOAD: 12,
  MAX_GROUPS_PER_UPLOAD: 6,
  MAX_PHOTOS_ANON: 6,
  RATE_LIMIT_PER_EMAIL_PER_HOUR: 6,      // 每個帳號每小時上傳批次數
  GLOBAL_UPLOAD_LIMIT_PER_HOUR: 40,      // 全站每小時上傳批次數
  GLOBAL_ANON_LIMIT_PER_HOUR: 30,        // 全站每小時未登入比對次數
  GLOBAL_READ_LIMIT_PER_HOUR: 600,       // 全站每小時公開查詢次數
  ADMIN_THUMB_BATCH: 20,                 // 模型資料庫清單每次補幾張不公開縮圖（前端 database.js THUMB_BATCH 要一致）
  LOCATIONS: ['石朗', '大白沙', '柴口', '公館', '溫泉'],
  SPECIES: ['綠蠵龜', '玳瑁', '無法判斷'],
  OTHER: '其他',
  SHEETS: { RECORDS: '回報紀錄', INDIVIDUALS: '個體清單', AUDIT: '異動紀錄' },
  FOLDERS: { REPORTS: '回報照片', DATABASE: '資料庫' },
  OVERVIEW_CACHE_SEC: 300
};

// 「回報紀錄」欄位（A=1）。一張照片一列；Q 之後為隱藏系統欄。
const COL = {
  UPLOADED: 1,     // A 上傳時間
  STATUS: 2,       // B 狀態
  SOURCE: 3,       // C 來源（民眾回報 / 水下調查）
  USER_NAME: 4,    // D google帳號名稱
  INDIVIDUAL: 5,   // E 編號
  SIGHT_DATE: 6,   // F 目擊日期（yyyy-MM-dd）
  LOCATION: 7,     // G 地點
  SPECIES: 8,      // H 物種
  SIDE: 9,         // I 側（左 / 右）
  PUBLIC: 10,      // J 公開（TRUE/FALSE）
  INDEX: 11,       // K 納入比對索引（TRUE/FALSE）
  PHOTO_URL: 12,   // L 照片url
  CAND1: 13,       // M 候選1
  CAND2: 14,       // N 候選2
  CAND3: 15,       // O 候選3
  GROUP: 16,       // P 群組編號
  FILE_ID: 17,     // Q FileID（隱藏，主鍵）
  EMAIL: 18,       // R Email（隱藏）
  PATH: 19         // S 目前路徑（隱藏）
};
const LAST_COL = COL.PATH;

// 「個體清單」欄位
const IND = { ID: 1, NICKNAME: 2, SPECIES: 3, NOTES: 4, CREATED: 5 };

const STATUS = {
  PENDING: '待比對',
  COMPARING: '比對中',
  AWAITING: '待選擇',
  REVIEW: '審查',
  DONE: '完成',
  FAILED: '比對失敗'
};
const SOURCE = { PUBLIC: '民眾回報', SURVEY: '水下調查' };

// ====================== 共用工具 ======================
function getProp_(key) { return PropertiesService.getScriptProperties().getProperty(key); }
function setProp_(key, val) { PropertiesService.getScriptProperties().setProperty(key, val); }
function getRequiredProp_(key) {
  const v = getProp_(key);
  if (!v) throw new Error('Missing script property: ' + key);
  return v;
}
function getSheet_(name) {
  const sh = SpreadsheetApp.openById(CONFIG.SHEET_ID).getSheetByName(name);
  if (!sh) throw new Error('Sheet not found: ' + name);
  return sh;
}
function jsonResp_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
function ok_(data) { return jsonResp_({ ok: true, data: data === undefined ? null : data }); }
function fail_(code) { return jsonResp_({ ok: false, error: code }); }
function logError_(label, err) { console.error(label + ': ' + (err && err.stack ? err.stack : err)); }
function tz_() { return Session.getScriptTimeZone() || 'Asia/Taipei'; }
function fmt_(d, pattern) { return Utilities.formatDate(d, tz_(), pattern); }
function isTrue_(v) { return v === true || String(v).toUpperCase() === 'TRUE'; }

function sanitizeInput_(str, maxLength) {
  if (str === null || str === undefined) return '';
  let s = noFormula_(String(str).replace(/[\x00-\x1f\x7f]/g, '').replace(/[<>]/g, '').trim());
  if (typeof maxLength === 'number' && s.length > maxLength) s = s.substring(0, maxLength);
  return s;
}
/** 去掉開頭的 = + - @：setValue/setValues/appendRow 會把 = 開頭的字串當公式執行（公式注入）。 */
function noFormula_(s) { return String(s || '').replace(/^[=+\-@\s]+/, ''); }
function sha256Hex_(s) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(s), Utilities.Charset.UTF_8)
    .map(function (b) { return ((b + 256) % 256).toString(16).padStart(2, '0'); }).join('');
}
function randomToken_(n) {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let s = '';
  for (let i = 0; i < n; i++) s += chars.charAt(Math.floor(Math.random() * chars.length));
  return s;
}
/** 研究員名單：指令碼屬性 RESEARCHER_EMAILS（逗號或換行分隔）；未設定時用 CONFIG 預設名單，避免全部被鎖在外。 */
function researcherEmails_() {
  const raw = getProp_('RESEARCHER_EMAILS');
  const list = raw ? raw.split(/[,\n;]/) : CONFIG.RESEARCHER_EMAILS;
  return list.map(function (e) { return String(e).trim().toLowerCase(); })
    .filter(function (e) { return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e); });
}
function isResearcher_(email) {
  const e = String(email || '').trim().toLowerCase();
  return !!e && researcherEmails_().indexOf(e) !== -1;
}
/** 側別統一：sheet 存「左/右」，API 用 left/right。 */
function sideNorm_(v) {
  const s = String(v || '').trim().toLowerCase();
  if (s === 'left' || s === '左' || s === 'l') return 'left';
  if (s === 'right' || s === '右' || s === 'r') return 'right';
  return '';
}
function sideZh_(side) { return side === 'left' ? '左' : side === 'right' ? '右' : ''; }
function sideLR_(side) { return side === 'left' ? 'L' : 'R'; }
function normalizeIndividualId_(raw) {
  const id = String(raw || '').trim().toUpperCase();
  return /^[A-Z0-9][A-Z0-9_-]{1,29}$/.test(id) ? id : '';
}
function validDate_(s) { return /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) ? String(s) : ''; }
function validSpecies_(s) {
  const v = sanitizeInput_(s, 20);
  return v ? v : '';
}
/** 地點：五個固定選項或「其他」自填；自填時直接存自填文字。 */
function resolveLocation_(location, customLocation) {
  const loc = sanitizeInput_(location, 30);
  if (CONFIG.LOCATIONS.indexOf(loc) !== -1) return loc;
  if (loc === CONFIG.OTHER) return sanitizeInput_(customLocation, 30);
  return '';
}
function resolveSpecies_(species, customSpecies) {
  const sp = sanitizeInput_(species, 20);
  if (CONFIG.SPECIES.indexOf(sp) !== -1) return sp;
  if (sp === CONFIG.OTHER) {
    const c = sanitizeInput_(customSpecies, 20);
    return c ? c : '';
  }
  return '';
}
/** 比對用物種鍵：固定三種原樣；自填物種一律歸「其他」（其他只跟其他比）。 */
function speciesKey_(species) {
  const sp = String(species || '').trim();
  if (CONFIG.SPECIES.indexOf(sp) !== -1) return sp;
  return CONFIG.OTHER;
}

// ---------- 頻率限制（CacheService 固定小時窗口） ----------
function hourKey_(prefix, id) {
  return prefix + (id ? sha256Hex_(String(id).toLowerCase()).substring(0, 32) + '_' : '') + Math.floor(Date.now() / 3600000);
}
function checkAndBump_(key, limit) {
  const cache = CacheService.getScriptCache();
  const lock = LockService.getScriptLock();
  try { lock.waitLock(5000); } catch (e) { return true; }
  try {
    const cur = parseInt(cache.get(key) || '0', 10);
    if (cur >= limit) return false;
    cache.put(key, String(cur + 1), 3700);
    return true;
  } finally { lock.releaseLock(); }
}

// ---------- Drive ----------
function getOrCreateChildFolder_(parentId, name) {
  const parent = DriveApp.getFolderById(parentId);
  const it = parent.getFoldersByName(name);
  return it.hasNext() ? it.next() : parent.createFolder(name);
}
/** 回報照片/{年}/{年-月}、資料庫 兩棵子樹的根 ID 快取在 Script Properties。 */
function folderId_(kind) {
  const key = 'FOLDER_' + kind;
  let id = getProp_(key);
  if (id) return id;
  id = getOrCreateChildFolder_(CONFIG.DRIVE_ROOT_ID, CONFIG.FOLDERS[kind]).getId();
  setProp_(key, id);
  return id;
}
function reportMonthFolder_(date) {
  const y = getOrCreateChildFolder_(folderId_('REPORTS'), fmt_(date, 'yyyy'));
  return getOrCreateChildFolder_(y.getId(), fmt_(date, 'yyyy-MM'));
}
/** 資料庫/{編號}/ 與 {編號}_L、{編號}_R；已存在就沿用（入庫時 completeGroup_ 也是找同名資料夾）。 */
function ensureIndividualFolders_(id) {
  const indFolder = getOrCreateChildFolder_(folderId_('DATABASE'), id);
  getOrCreateChildFolder_(indFolder.getId(), id + '_L');
  getOrCreateChildFolder_(indFolder.getId(), id + '_R');
}
function getFileParentId_(fileId) {
  try {
    const parents = DriveApp.getFileById(fileId).getParents();
    return parents.hasNext() ? parents.next().getId() : null;
  } catch (e) { return null; }
}
function moveFile_(fileId, targetFolderId) {
  const file = DriveApp.getFileById(fileId);
  file.moveTo(DriveApp.getFolderById(targetFolderId));
  return file;
}
/** 往上把空資料夾丟垃圾桶；keepNames 裡的資料夾名（個體清單內個體的資料夾）即使空了也保留。 */
function cleanupEmptyAncestors_(folderId, stopAtRootId, keepNames) {
  let curId = folderId, safety = 6;
  while (curId && curId !== stopAtRootId && safety-- > 0) {
    let folder;
    try { folder = DriveApp.getFolderById(curId); } catch (e) { break; }
    if (keepNames && keepNames[folder.getName()]) break;
    if (folder.getFiles().hasNext() || folder.getFolders().hasNext()) break;
    const parents = folder.getParents();
    if (!parents.hasNext()) break;
    const parentId = parents.next().getId();
    try { folder.setTrashed(true); } catch (e) { break; }
    curId = parentId;
  }
}
function setFilePublic_(fileId, isPublic) {
  try {
    const f = DriveApp.getFileById(fileId);
    if (isPublic) f.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
    else f.setSharing(DriveApp.Access.PRIVATE, DriveApp.Permission.VIEW);
  } catch (err) { logError_('setFilePublic_ ' + fileId, err); }
}
function publicThumbUrl_(fileId, w) {
  return fileId ? 'https://drive.google.com/thumbnail?id=' + fileId + '&sz=w' + (w || 400) : '';
}
function fileViewUrl_(fileId) { return 'https://drive.google.com/file/d/' + fileId + '/view'; }
/** 未公開照片給本人／研究員看：回傳 data URI 縮圖（不必開分享）。 */
function inlineThumb_(fileId) {
  try {
    const blob = DriveApp.getFileById(fileId).getThumbnail();
    if (!blob) return '';
    return 'data:' + blob.getContentType() + ';base64,' + Utilities.base64Encode(blob.getBytes());
  } catch (err) { return ''; }
}
function extFromMime_(mime) {
  return mime === 'image/png' ? 'png' : (mime === 'image/heic' || mime === 'image/heif') ? 'heic' : 'jpg';
}

function logAudit_(actor, groupId, field, oldVal, newVal) {
  try {
    getSheet_(CONFIG.SHEETS.AUDIT).appendRow([new Date(), actor || '', groupId || '', field, String(oldVal || ''), String(newVal || '')]);
  } catch (err) { logError_('logAudit_', err); }
}
function invalidatePublicCache_() {
  const cache = CacheService.getScriptCache();
  cache.remove('public_overview');
  cache.remove('public_individuals_ts');
  setProp_('PUBLIC_CACHE_VER', String(Date.now()));
}

// ====================== Cloud Run 客戶端（呼叫者身分） ======================
/**
 * Cloud Run 以 --no-allow-unauthenticated 部署，只接受 Google 簽發的 OIDC ID token。
 * 組織政策禁止建立服務帳戶金鑰，故不走 v1 的「SA 金鑰簽 JWT」；改用 IAM Credentials API：
 * 指令碼擁有者的 OAuth token（appsscript.json 宣告 cloud-platform scope）呼叫 generateIdToken，
 * 以服務帳戶身分取得 ID token（擁有者需有該 SA 的 roles/iam.serviceAccountTokenCreator，
 * SA 需有 Cloud Run 的 roles/run.invoker）。結果快取 50 分鐘（有效 1 小時）。
 */
const SERVICE_ACCOUNT_EMAIL = 'turtle-api-sa@greenisland-idproject.iam.gserviceaccount.com';
function getIdToken_(audience) {
  const cache = CacheService.getScriptCache();
  const cacheKey = 'idtoken_' + sha256Hex_(audience).substring(0, 40);
  const cached = cache.get(cacheKey);
  if (cached) return cached;
  const resp = UrlFetchApp.fetch(
    'https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/' + SERVICE_ACCOUNT_EMAIL + ':generateIdToken', {
      method: 'post', contentType: 'application/json',
      headers: { 'Authorization': 'Bearer ' + ScriptApp.getOAuthToken() },
      payload: JSON.stringify({ audience: audience, includeEmail: true }),
      muteHttpExceptions: true
    });
  if (resp.getResponseCode() !== 200) throw new Error('generateIdToken failed: ' + resp.getResponseCode() + ' ' + resp.getContentText().substring(0, 200));
  const token = JSON.parse(resp.getContentText()).token;
  cache.put(cacheKey, token, 50 * 60);
  return token;
}
function cloudRunBase_() {
  if (!CONFIG.CLOUD_RUN_URL) throw new Error('CLOUD_RUN_URL not configured');
  return CONFIG.CLOUD_RUN_URL.replace(/\/+$/, '');
}
function cloudRunRequest_(path, options) {
  const base = cloudRunBase_();
  const headers = Object.assign({
    'Authorization': 'Bearer ' + getIdToken_(base),
    'X-API-Key': getRequiredProp_('CLOUD_RUN_API_KEY')
  }, (options && options.headers) || {});
  const params = Object.assign({ method: 'get' }, options || {}, { headers: headers, muteHttpExceptions: true });
  const resp = UrlFetchApp.fetch(base + path, params);
  return { code: resp.getResponseCode(), body: resp.getContentText() };
}
function cloudRunJson_(path, options) {
  const r = cloudRunRequest_(path, options);
  if (r.code !== 200) throw new Error(path + ' ' + r.code + ': ' + String(r.body).substring(0, 200));
  return JSON.parse(r.body);
}
function adminHeaders_() { return { 'X-Admin-Token': getRequiredProp_('CLOUD_RUN_ADMIN_TOKEN') }; }

/** 比對一張：回傳 [{individual_id, similarity}]（同側、同物種鍵；無法判斷＝不限物種）。 */
function crCompare_(blob, side, species) {
  return cloudRunJson_('/compare', {
    method: 'post', payload: { file: blob, side: side, species: speciesKey_(species) }
  }).results || [];
}
/** 健康檢查；warm=1 讓 Cloud Run 在背景先載入模型（前端開上傳頁時呼叫）。 */
function crHealth_(warm) {
  try {
    const base = cloudRunBase_();
    const resp = UrlFetchApp.fetch(base + '/health' + (warm ? '?warm=1' : ''), {
      method: 'get', headers: { 'Authorization': 'Bearer ' + getIdToken_(base) }, muteHttpExceptions: true
    });
    return { code: resp.getResponseCode(), body: resp.getContentText() };
  } catch (err) { return { code: 0, body: String(err) }; }
}
function crManifest_() { return cloudRunJson_('/index/manifest', { method: 'get', headers: adminHeaders_() }); }
function crIndexApply_(payload) {
  return cloudRunJson_('/index/apply', {
    method: 'post', contentType: 'application/json', headers: adminHeaders_(), payload: JSON.stringify(payload)
  });
}

// ====================== 診斷（在編輯器手動執行，看執行紀錄） ======================
function diagCloudRun() {
  const out = {
    cloudRunUrl: CONFIG.CLOUD_RUN_URL || '(空白！請用最新版 Code.gs)',
    hasApiKey: !!getProp_('CLOUD_RUN_API_KEY'),
    hasAdminToken: !!getProp_('CLOUD_RUN_ADMIN_TOKEN'),
    hasClientId: !!getProp_('GOOGLE_CLIENT_ID'),
    owner: currentOwnerEmail_()
  };
  try {
    const base = cloudRunBase_();
    const resp = UrlFetchApp.fetch(
      'https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/' + SERVICE_ACCOUNT_EMAIL + ':generateIdToken', {
        method: 'post', contentType: 'application/json',
        headers: { 'Authorization': 'Bearer ' + ScriptApp.getOAuthToken() },
        payload: JSON.stringify({ audience: base, includeEmail: true }), muteHttpExceptions: true
      });
    out.generateIdToken = resp.getResponseCode() + ' ' + (resp.getResponseCode() === 200 ? 'OK' : resp.getContentText().substring(0, 300));
    if (resp.getResponseCode() === 200) {
      const h = crHealth_();
      out.health = h.code + ' ' + String(h.body).substring(0, 200);
      const m = cloudRunRequest_('/index/manifest', { method: 'get', headers: adminHeaders_() });
      out.manifest = m.code + ' ' + String(m.body).substring(0, 100);
    }
  } catch (err) { out.error = String(err && err.message || err); }
  console.log(JSON.stringify(out, null, 2));
  return JSON.stringify(out, null, 2);
}
function currentOwnerEmail_() {
  try { return Session.getEffectiveUser().getEmail() || ''; } catch (e) { return ''; }
}

// ====================== 初始化 ======================
function initializeSheets() {
  const ss = SpreadsheetApp.openById(CONFIG.SHEET_ID);
  let sh = ss.getSheetByName(CONFIG.SHEETS.RECORDS);
  if (!sh) sh = ss.insertSheet(CONFIG.SHEETS.RECORDS);
  if (sh.getLastRow() === 0) {
    sh.appendRow(['上傳時間', '狀態', '來源', 'google帳號名稱', '編號', '目擊日期', '地點', '物種', '側',
      '公開', '納入比對索引', '照片url', '候選1', '候選2', '候選3', '群組編號', 'FileID', 'Email', '目前路徑']);
    sh.setFrozenRows(1);
    sh.hideColumns(COL.FILE_ID, 3);
    sh.getRange(2, COL.PUBLIC, sh.getMaxRows() - 1, 2).insertCheckboxes();
  }
  sh = ss.getSheetByName(CONFIG.SHEETS.INDIVIDUALS);
  if (!sh) sh = ss.insertSheet(CONFIG.SHEETS.INDIVIDUALS);
  if (sh.getLastRow() === 0) {
    sh.appendRow(['編號', '暱稱', '物種', '備註', '建立時間']);
    sh.setFrozenRows(1);
  }
  sh = ss.getSheetByName(CONFIG.SHEETS.AUDIT);
  if (!sh) sh = ss.insertSheet(CONFIG.SHEETS.AUDIT);
  if (sh.getLastRow() === 0) {
    sh.appendRow(['時間', '操作者', '群組編號', '欄位', '舊值', '新值']);
    sh.setFrozenRows(1);
  }
  sh.hideSheet();
  const first = ss.getSheets()[0];
  if (first.getName() !== CONFIG.SHEETS.RECORDS && first.getLastRow() === 0 && ss.getSheets().length > 3) {
    ss.deleteSheet(first);
  }
  folderId_('REPORTS');
  folderId_('DATABASE');
  return 'initializeSheets OK';
}

function installTriggers() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    const h = t.getHandlerFunction();
    if (h === 'processPendingCompares' || h === 'compareWatchdog') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('compareWatchdog').timeBased().everyHours(1).create();
  return 'installTriggers OK: compareWatchdog 每 1 小時保底（已移除舊的每分鐘 processPendingCompares）';
}

// ====================== 身分驗證 ======================
function verifyGoogleIdToken_(idToken) {
  if (!idToken) throw new Error('missing_id_token');
  const cache = CacheService.getScriptCache();
  const cacheKey = 'idtok_' + sha256Hex_(idToken).substring(0, 40);
  const cached = cache.get(cacheKey);
  if (cached) return JSON.parse(cached);
  const resp = UrlFetchApp.fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(idToken), { muteHttpExceptions: true });
  if (resp.getResponseCode() !== 200) throw new Error('invalid_id_token');
  const info = JSON.parse(resp.getContentText());
  if (info.aud !== getRequiredProp_('GOOGLE_CLIENT_ID')) throw new Error('wrong_audience');
  if (String(info.email_verified) !== 'true') throw new Error('email_not_verified');
  const user = { email: String(info.email || '').toLowerCase(), name: sanitizeInput_(info.name || info.email, 40) };
  const ttl = Math.min(300, Math.floor(Number(info.exp || 0) - Date.now() / 1000));
  if (ttl > 0) cache.put(cacheKey, JSON.stringify(user), ttl);
  return user;
}

/** Cloudflare Turnstile；未設定 secret 時略過（開發期）。 */
function verifyTurnstile_(token) {
  const secret = getProp_('TURNSTILE_SECRET');
  if (!secret) return true;
  if (!token) return false;
  try {
    const resp = UrlFetchApp.fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'post', payload: { secret: secret, response: String(token) }, muteHttpExceptions: true
    });
    return resp.getResponseCode() === 200 && JSON.parse(resp.getContentText()).success === true;
  } catch (err) { logError_('turnstile', err); return false; }
}

// ====================== 路由 ======================
function doGet() { return fail_('use_post'); }

function doPost(e) {
  try {
    if (!e || !e.postData || !e.postData.contents) return fail_('bad_request');
    const body = JSON.parse(e.postData.contents);
    const action = String(body.action || '');

    if (action.indexOf('public_') === 0) {
      if (!checkAndBump_(hourKey_('rl_read_'), CONFIG.GLOBAL_READ_LIMIT_PER_HOUR)) return fail_('rate_limited');
      return handlePublic_(action, body);
    }
    if (action.indexOf('user_') === 0) {
      let user;
      try { user = verifyGoogleIdToken_(body.idToken); } catch (err) { return fail_('unauthorized'); }
      return handleUser_(action, body, user);
    }
    if (action.indexOf('admin_') === 0) {
      let user;
      try { user = verifyGoogleIdToken_(body.idToken); } catch (err) { return fail_('unauthorized'); }
      if (!isResearcher_(user.email)) return fail_('forbidden');
      return handleAdmin_(action, body, user);
    }
    return fail_('unknown_action');
  } catch (err) {
    logError_('doPost', err);
    return fail_('internal_error');
  }
}

function handlePublic_(action, body) {
  try {
    switch (action) {
      case 'public_config': return ok_(publicConfig_());
      case 'public_overview': return ok_(getOverview_());
      case 'public_individual': return ok_(getIndividualPublic_(body.individualId));
      case 'public_warmup': {
        const h = crHealth_(true);
        let info = {};
        try { info = JSON.parse(h.body); } catch (e) { }
        return ok_({ up: h.code === 200, modelLoaded: !!info.model_loaded });
      }
      case 'public_compare': return anonCompare_(body);
      default: return fail_('unknown_action');
    }
  } catch (err) { logError_(action, err); return fail_('internal_error'); }
}

function handleUser_(action, body, user) {
  try {
    switch (action) {
      case 'user_whoami': return ok_({ email: user.email, name: user.name, researcher: isResearcher_(user.email) });
      case 'user_upload': return uploadReport_(body, user);
      case 'user_group_status': return ok_(getGroupStatus_(body.groupIds, user));
      case 'user_my_records': return ok_(getMyRecords_(user));
      case 'user_choose': return locked_(function () { return chooseCandidate_(body, user); });
      case 'user_set_public': return locked_(function () { return setGroupPublic_(body, user); });
      case 'user_delete_group': return locked_(function () { return deleteGroup_(body, user); });
      default: return fail_('unknown_action');
    }
  } catch (err) { logError_(action, err); return fail_('internal_error'); }
}

function handleAdmin_(action, body, user) {
  try {
    switch (action) {
      case 'admin_dashboard': return ok_(getDashboard_());
      case 'admin_pending_list': return ok_(getPendingList_());
      case 'admin_group_detail': return ok_(getGroupDetail_(body.groupId));
      case 'admin_review': return locked_(function () { return reviewGroup_(body, user); });
      case 'admin_recompare': return recompareGroup_(body, user);
      case 'admin_individuals': return ok_(listIndividualsAdmin_());
      case 'admin_individual_thumbs': return individualThumbsAdmin_(body);
      case 'admin_individual_photos': return ok_(getIndividualPhotosAdmin_(body.individualId));
      case 'admin_set_index': return locked_(function () { return setIndexFlag_(body, user); });
      case 'admin_delete_photo': return deletePhotoAdmin_(body, user);
      case 'admin_sheet_sync_preview': return typeof Drive === 'undefined' ? fail_('drive_service_disabled') : ok_(sheetSyncPreview_());
      case 'admin_sheet_sync_apply': return typeof Drive === 'undefined' ? fail_('drive_service_disabled') : sheetSyncApply_(body, user);
      case 'admin_create_individual': return createIndividual_(body, user);
      case 'admin_update_individual': return locked_(function () { return updateIndividual_(body, user); });
      case 'admin_add_photos': return addPhotosToIndividual_(body, user);
      case 'admin_index_sync': return ok_(startIndexSync_(user));
      case 'admin_index_status': return ok_(indexSyncStatus_());
      default: return fail_('unknown_action');
    }
  } catch (err) { logError_(action, err); return fail_('internal_error'); }
}

function publicConfig_() {
  return {
    locations: CONFIG.LOCATIONS, species: CONFIG.SPECIES, other: CONFIG.OTHER,
    maxPhotos: CONFIG.MAX_PHOTOS_PER_UPLOAD, maxPhotosAnon: CONFIG.MAX_PHOTOS_ANON,
    maxGroups: CONFIG.MAX_GROUPS_PER_UPLOAD, maxFileMb: CONFIG.MAX_FILE_SIZE_MB,
    turnstile: !!getProp_('TURNSTILE_SECRET')
  };
}

// ====================== 讀表工具 ======================
function readRecords_() {
  const sh = getSheet_(CONFIG.SHEETS.RECORDS);
  const last = sh.getLastRow();
  if (last < 2) return { sh: sh, rows: [] };
  const data = sh.getRange(2, 1, last - 1, LAST_COL).getValues();
  const rows = data.map(function (r, i) { return recordFromRow_(r, i + 2); });
  return { sh: sh, rows: rows };
}
/** 以 FileID 欄判斷最後一筆資料：J/K 欄預先插入的勾選框會讓 getLastRow() 指到空白列之後。 */
function lastRecordRow_(sh) {
  const last = sh.getLastRow();
  if (last < 2) return 1;
  const ids = sh.getRange(2, COL.FILE_ID, last - 1, 1).getValues();
  for (let i = ids.length - 1; i >= 0; i--) if (ids[i][0] !== '') return i + 2;
  return 1;
}
/**
 * 新增列要先找最後一列，兩筆同時寫會算到同一列互相覆蓋，所以要持 script lock（已持鎖者直接用 appendRecordRows_）。
 * 等不到鎖（例如依 Sheet 同步正在跑）就把剛建的 Drive 檔丟垃圾桶，回 false 讓使用者稍後再試。
 */
function appendRecordRowsLocked_(sh, rowsData, createdFiles) {
  if (withScriptLock_(60000, function () { appendRecordRows_(sh, rowsData); }).ok) return true;
  trashFiles_(createdFiles);
  return false;
}
function trashFiles_(files) {
  (files || []).forEach(function (f) {
    try { f.setTrashed(true); } catch (err) { logError_('trash ' + f.getId(), err); }
  });
}
function appendRecordRows_(sh, rowsData) {
  const start = lastRecordRow_(sh) + 1;
  const need = start + rowsData.length - 1 - sh.getMaxRows();
  if (need > 0) sh.insertRowsAfter(sh.getMaxRows(), need);
  sh.getRange(start, 1, rowsData.length, LAST_COL).setValues(rowsData);
  sh.getRange(start, COL.SIGHT_DATE, rowsData.length, 1).setNumberFormat('@');
  sh.getRange(start, COL.PUBLIC, rowsData.length, 2).insertCheckboxes();
}
/** 一次性維護：刪除「回報紀錄」中 FileID 為空的列（修正舊版把資料寫到第 1001 列之後的問題）。手動在編輯器執行。 */
function removeBlankRecordRows() {
  const r = withScriptLock_(60000, removeBlankRecordRowsLocked_);
  return r.ok ? r.value : 'busy：有其他作業持鎖中，請稍後再執行';
}
function removeBlankRecordRowsLocked_() {
  const sh = getSheet_(CONFIG.SHEETS.RECORDS);
  const last = sh.getLastRow();
  if (last < 2) return 'nothing';
  const ids = sh.getRange(2, COL.FILE_ID, last - 1, 1).getValues();
  let removed = 0;
  let i = ids.length - 1;
  while (i >= 0) {
    if (ids[i][0] !== '') { i--; continue; }
    let j = i;
    while (j > 0 && ids[j - 1][0] === '') j--;
    const count = i - j + 1;
    // 保留至少一列資料列，避免刪光非凍結列
    if (j === 0 && count === sh.getMaxRows() - 1) sh.deleteRows(3, count - 1);
    else sh.deleteRows(j + 2, count);
    removed += count;
    i = j - 1;
  }
  return 'removed ' + removed;
}
function recordFromRow_(r, rowNum) {
  return {
    row: rowNum,
    uploaded: r[COL.UPLOADED - 1] instanceof Date ? r[COL.UPLOADED - 1] : null,
    status: String(r[COL.STATUS - 1] || '').trim(),
    source: String(r[COL.SOURCE - 1] || '').trim(),
    userName: String(r[COL.USER_NAME - 1] || ''),
    individual: String(r[COL.INDIVIDUAL - 1] || '').trim().toUpperCase(),
    date: dateStr_(r[COL.SIGHT_DATE - 1]),
    location: String(r[COL.LOCATION - 1] || '').trim(),
    species: String(r[COL.SPECIES - 1] || '').trim(),
    side: sideNorm_(r[COL.SIDE - 1]),
    isPublic: isTrue_(r[COL.PUBLIC - 1]),
    inIndex: isTrue_(r[COL.INDEX - 1]),
    photoUrl: String(r[COL.PHOTO_URL - 1] || ''),
    candidates: [r[COL.CAND1 - 1], r[COL.CAND2 - 1], r[COL.CAND3 - 1]].map(parseCandidate_).filter(Boolean),
    groupId: String(r[COL.GROUP - 1] || '').trim(),
    fileId: String(r[COL.FILE_ID - 1] || '').trim(),
    email: String(r[COL.EMAIL - 1] || '').trim().toLowerCase(),
    path: String(r[COL.PATH - 1] || '')
  };
}
function dateStr_(v) {
  if (v instanceof Date && !isNaN(v.getTime())) return fmt_(v, 'yyyy-MM-dd');
  return String(v || '').trim();
}
function candidateCell_(c) { return c ? c.id + ' (' + c.score.toFixed(4) + ', ' + sideLR_(c.side) + ')' : ''; }
function parseCandidate_(cell) {
  const m = String(cell || '').match(/^([A-Z0-9_-]+)\s*\(([0-9.]+),\s*([LR])\)/i);
  if (!m) return null;
  return { id: m[1].toUpperCase(), score: parseFloat(m[2]), side: m[3].toUpperCase() === 'L' ? 'left' : 'right' };
}
function groupRows_(rows) {
  const map = {};
  rows.forEach(function (r) {
    if (!r.groupId) return;
    if (!map[r.groupId]) map[r.groupId] = [];
    map[r.groupId].push(r);
  });
  return map;
}
function readIndividuals_() {
  const sh = getSheet_(CONFIG.SHEETS.INDIVIDUALS);
  const last = sh.getLastRow();
  const map = {};
  if (last < 2) return { sh: sh, map: map };
  const data = sh.getRange(2, 1, last - 1, 5).getValues();
  data.forEach(function (r, i) {
    const id = String(r[IND.ID - 1] || '').trim().toUpperCase();
    if (id) map[id] = { row: i + 2, id: id, nickname: String(r[IND.NICKNAME - 1] || ''), species: String(r[IND.SPECIES - 1] || ''), notes: String(r[IND.NOTES - 1] || '') };
  });
  return { sh: sh, map: map };
}
function ensureIndividual_(id, species, nickname) {
  const ind = readIndividuals_();
  if (ind.map[id]) {
    if (species && !ind.map[id].species) ind.sh.getRange(ind.map[id].row, IND.SPECIES).setValue(species);
    if (nickname && !ind.map[id].nickname) ind.sh.getRange(ind.map[id].row, IND.NICKNAME).setValue(nickname);
    return ind.map[id];
  }
  ind.sh.appendRow([id, nickname || '', species || '', '', new Date()]);
  return { id: id, nickname: nickname || '', species: species || '' };
}

/** 給候選／總覽用的個體樣本照（只用完成＋公開；同側優先）。 */
function buildSampleMap_(rows) {
  const map = {};
  rows.forEach(function (r) {
    if (r.status !== STATUS.DONE || !r.isPublic || !r.individual || !r.fileId) return;
    if (!map[r.individual]) map[r.individual] = { left: '', right: '' };
    if (r.side && !map[r.individual][r.side]) map[r.individual][r.side] = r.fileId;
  });
  return map;
}
function sampleThumb_(sampleMap, id, preferSide) {
  const s = sampleMap[id];
  if (!s) return '';
  const fid = (preferSide && s[preferSide]) || s.left || s.right;
  return publicThumbUrl_(fid, 400);
}
function decorateCandidates_(cands, indMap, sampleMap, preferSide) {
  return cands.map(function (c) {
    const info = indMap[c.id] || {};
    return {
      id: c.id, nickname: info.nickname || '', species: info.species || '',
      score: c.score, side: c.side, thumb: sampleThumb_(sampleMap, c.id, preferSide || c.side)
    };
  });
}

// ====================== 照片驗證與比對合併 ======================
function validatePhotos_(photos, maxCount) {
  if (!Array.isArray(photos) || photos.length === 0 || photos.length > maxCount) return 'invalid_photo_count';
  for (let i = 0; i < photos.length; i++) {
    const p = photos[i];
    if (!p || !p.dataBase64 || !p.mime) return 'invalid_photo';
    if (CONFIG.ALLOWED_MIME_TYPES.indexOf(p.mime) === -1) return 'unsupported_format';
    if (!sideNorm_(p.side)) return 'invalid_side';
    if (Math.floor(p.dataBase64.length * 0.75) > CONFIG.MAX_FILE_SIZE_MB * 1024 * 1024) return 'file_too_large';
  }
  return '';
}
/**
 * 同一個體多張照片的比對結果合併：同一候選個體出現在多張／兩側時取最高分，回傳前 3。
 * perPhoto: [{side, results:[{individual_id, similarity}]}]
 */
function mergeCandidates_(perPhoto) {
  const best = {};
  perPhoto.forEach(function (p) {
    (p.results || []).forEach(function (r) {
      const id = String(r.individual_id || '').toUpperCase();
      const score = Number(r.similarity || 0);
      if (!id) return;
      if (!best[id] || score > best[id].score) best[id] = { id: id, score: score, side: p.side };
    });
  });
  return Object.keys(best).map(function (k) { return best[k]; })
    .sort(function (a, b) { return b.score - a.score; }).slice(0, 3);
}
/** groups: [{photos:[{side, blob}]}] → [[cand...], ...] */
function compareGroups_(groups, species) {
  return groups.map(function (g) {
    const perPhoto = g.photos.map(function (p) {
      return { side: p.side, results: crCompare_(p.blob, p.side, species) };
    });
    return mergeCandidates_(perPhoto);
  });
}
/** body.groups: [{photos:[{side, mime, dataBase64, filename}]}]；未分組照片前端已各自成組。 */
function parseGroups_(body, maxPhotos, maxGroups) {
  const groups = Array.isArray(body.groups) ? body.groups : [];
  if (groups.length === 0 || groups.length > maxGroups) return { error: 'invalid_group_count' };
  let all = [];
  for (let i = 0; i < groups.length; i++) {
    const photos = groups[i] && groups[i].photos;
    if (!Array.isArray(photos) || photos.length === 0) return { error: 'invalid_group' };
    all = all.concat(photos);
  }
  const err = validatePhotos_(all, maxPhotos);
  if (err) return { error: err };
  return {
    groups: groups.map(function (g) {
      return { photos: g.photos.map(function (p) { return { side: sideNorm_(p.side), mime: p.mime, dataBase64: p.dataBase64 }; }) };
    })
  };
}

// ====================== 未登入比對（不儲存） ======================
function anonCompare_(body) {
  if (!verifyTurnstile_(body.turnstileToken)) return fail_('captcha_failed');
  const sightingDate = validDate_(body.sightingDate);
  const location = resolveLocation_(body.location, body.customLocation);
  const species = resolveSpecies_(body.species, body.customSpecies);
  if (!sightingDate || !location || !species) return fail_('invalid_input');
  const parsed = parseGroups_(body, CONFIG.MAX_PHOTOS_ANON, CONFIG.MAX_GROUPS_PER_UPLOAD);
  if (parsed.error) return fail_(parsed.error);
  if (!checkAndBump_(hourKey_('rl_anon_'), CONFIG.GLOBAL_ANON_LIMIT_PER_HOUR)) return fail_('rate_limited');

  const groups = parsed.groups.map(function (g) {
    return { photos: g.photos.map(function (p) { return { side: p.side, blob: Utilities.newBlob(Utilities.base64Decode(p.dataBase64), p.mime, 'q.' + extFromMime_(p.mime)) }; }) };
  });
  let results;
  try { results = compareGroups_(groups, species); }
  catch (err) { logError_('anonCompare_', err); return fail_('compare_failed'); }

  const rec = readRecords_();
  const ind = readIndividuals_();
  const sampleMap = buildSampleMap_(rec.rows);
  return ok_({
    sightingDate: sightingDate, location: location, species: species,
    groups: results.map(function (cands, i) {
      return {
        index: i + 1,
        photoCount: groups[i].photos.length,
        sides: groups[i].photos.map(function (p) { return p.side; }),
        candidates: decorateCandidates_(cands, ind.map, sampleMap)
      };
    })
  });
}

// ====================== 登入上傳（民眾／研究員共用） ======================
function uploadReport_(body, user) {
  const sightingDate = validDate_(body.sightingDate);
  const location = resolveLocation_(body.location, body.customLocation);
  const species = resolveSpecies_(body.species, body.customSpecies);
  if (!sightingDate || !location || !species) return fail_('invalid_input');
  const parsed = parseGroups_(body, CONFIG.MAX_PHOTOS_PER_UPLOAD, CONFIG.MAX_GROUPS_PER_UPLOAD);
  if (parsed.error) return fail_(parsed.error);
  if (!checkAndBump_(hourKey_('rl_up_', user.email), CONFIG.RATE_LIMIT_PER_EMAIL_PER_HOUR)) return fail_('rate_limited');
  if (!checkAndBump_(hourKey_('rl_upall_'), CONFIG.GLOBAL_UPLOAD_LIMIT_PER_HOUR)) return fail_('rate_limited');

  const researcher = isResearcher_(user.email);
  const source = researcher ? SOURCE.SURVEY : SOURCE.PUBLIC;
  const now = new Date();
  const stamp = fmt_(now, 'yyyyMMddHHmmss') + '_' + randomToken_(4);
  const folder = reportMonthFolder_(now);
  const sh = getSheet_(CONFIG.SHEETS.RECORDS);
  const rowsData = [];
  const groupIds = [];
  const created = [];

  parsed.groups.forEach(function (g, gi) {
    const groupId = stamp + '_個體' + (gi + 1);
    groupIds.push(groupId);
    g.photos.forEach(function (p) {
      const name = fmt_(now, 'yyyyMMdd_HHmmss') + '_' + randomToken_(4) + '_' + sideLR_(p.side) + '.' + extFromMime_(p.mime);
      const file = folder.createFile(Utilities.newBlob(Utilities.base64Decode(p.dataBase64), p.mime, name));
      created.push(file);
      const row = new Array(LAST_COL).fill('');
      row[COL.UPLOADED - 1] = now;
      row[COL.STATUS - 1] = STATUS.PENDING;
      row[COL.SOURCE - 1] = source;
      row[COL.USER_NAME - 1] = user.name;
      row[COL.SIGHT_DATE - 1] = sightingDate;
      row[COL.LOCATION - 1] = location;
      row[COL.SPECIES - 1] = species;
      row[COL.SIDE - 1] = sideZh_(p.side);
      row[COL.PUBLIC - 1] = researcher ? true : (body.isPublic === true);
      row[COL.INDEX - 1] = false;
      row[COL.PHOTO_URL - 1] = fileViewUrl_(file.getId());
      row[COL.GROUP - 1] = groupId;
      row[COL.FILE_ID - 1] = file.getId();
      row[COL.EMAIL - 1] = user.email;
      row[COL.PATH - 1] = CONFIG.FOLDERS.REPORTS + '/' + fmt_(now, 'yyyy') + '/' + fmt_(now, 'yyyy-MM');
      rowsData.push(row);
    });
  });
  if (!appendRecordRowsLocked_(sh, rowsData, created)) return fail_('busy');
  // 寫入已 flush 才看 trigger：避免正在跑的那輪讀不到這批、這裡又看到舊 trigger 而不建新的
  scheduleCompareRun_();
  return ok_({ groupIds: groupIds, source: source, message: '已收到照片，比對進行中，可關閉瀏覽器' });
}

/** 前端輪詢用：回傳指定群組目前狀態與候選。 */
function getGroupStatus_(groupIds, user) {
  const ids = Array.isArray(groupIds) ? groupIds.map(String) : [];
  if (ids.length === 0) return [];
  const rec = readRecords_();
  const byGroup = groupRows_(rec.rows);
  const ind = readIndividuals_();
  const sampleMap = buildSampleMap_(rec.rows);
  return ids.map(function (gid) {
    const rows = byGroup[gid];
    if (!rows || rows[0].email !== user.email) return { groupId: gid, error: 'not_found' };
    return groupSummary_(gid, rows, ind.map, sampleMap, true);
  });
}

/** 群組摘要（本人或研究員視角：含未公開照片的內嵌縮圖）。 */
function groupSummary_(gid, rows, indMap, sampleMap, withPhotos) {
  const first = rows[0];
  const info = first.individual ? (indMap[first.individual] || { id: first.individual }) : null;
  const out = {
    groupId: gid, status: first.status, source: first.source, uploaded: first.uploaded ? first.uploaded.toISOString() : '',
    userName: first.userName, email: first.email,
    date: first.date, location: first.location, species: first.species,
    isPublic: first.isPublic,
    individual: info ? { id: first.individual, nickname: info.nickname || '' } : null,
    candidates: decorateCandidates_(first.candidates, indMap, sampleMap),
    photoCount: rows.length,
    sides: rows.map(function (r) { return r.side; })
  };
  if (withPhotos) {
    out.photos = rows.map(function (r) {
      return {
        fileId: r.fileId, side: r.side, inIndex: r.inIndex,
        thumb: (r.status === STATUS.DONE && r.isPublic) ? publicThumbUrl_(r.fileId, 400) : inlineThumb_(r.fileId)
      };
    });
  }
  return out;
}

// ====================== 後台比對 trigger ======================
// 觸發條件每日總執行時間有上限（gmail.com 帳號 90 分鐘），每分鐘輪詢光讀 Sheet 就吃掉一半以上。
// 改成有工作才建一次性 trigger（上傳時、本輪沒做完時）；compareWatchdog 每小時保底，
// 接手 trigger 建立失敗或執行被強制中斷而漏掉的群組。
function scheduleCompareRun_() {
  try {
    const exists = ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === 'processPendingCompares'; });
    if (!exists) ScriptApp.newTrigger('processPendingCompares').timeBased().after(60 * 1000).create();
  } catch (err) { logError_('scheduleCompareRun_', err); }
}

function compareWatchdog() { processPendingCompares(); }

const COMPARE_STUCK_MS = 15 * 60 * 1000;   // 單次執行最長 6 分鐘，「比對中」超過 15 分鐘必定是執行被強制中斷
const COMPARE_MAX_TRIES = 2;               // 連續中斷 2 次改標比對失敗交給研究員，避免每小時重跑同一組耗額度

/**
 * 只在讀寫 Sheet 時短暫持 script lock，呼叫 Cloud Run 時不持鎖，上傳寫入才不用等好幾分鐘。
 * 群組以「待比對 → 比對中」認領，兩個執行同時跑也不會比同一組；寫回前依 FileID 重新定位列號。
 */
function processPendingCompares() {
  // 先刪再讀表：在這之後才上傳的群組，上傳端看不到既有 trigger 會自己建新的，不會漏
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'processPendingCompares') ScriptApp.deleteTrigger(t);
  });
  const sh = getSheet_(CONFIG.SHEETS.RECORDS);
  const listed = withScriptLock_(10000, function () {
    const rec = readRecords_();
    const byGroup = groupRows_(rec.rows);
    recoverStuckCompares_(sh, byGroup);
    return Object.keys(byGroup).filter(function (gid) {
      return byGroup[gid].every(function (r) { return r.status === STATUS.PENDING; });
    }).map(function (gid) { return byGroup[gid]; });
  });
  if (!listed.ok) { scheduleCompareRun_(); return; }
  const queue = listed.value;
  const start = Date.now();
  const TIME_LIMIT_MS = 4 * 60 * 1000;
  let i = 0;
  while (i < queue.length && i < 4 && Date.now() - start <= TIME_LIMIT_MS) {
    const rows = queue[i];
    const claim = withScriptLock_(10000, function () { return claimGroup_(sh, rows); });
    if (!claim.ok) break;                 // 鎖被長時間占用（例如依 Sheet 同步），留給下一輪
    i++;
    if (!claim.value) continue;           // 讀表後已被刪除或狀態改變
    let cands = null;
    try { cands = compareRows_(rows); }
    catch (err) { logError_('compare ' + rows[0].groupId, err); }
    // 拿不到鎖寫不回去時維持「比對中」，之後由 recoverStuckCompares_ 改回待比對重跑
    withScriptLock_(30000, function () { finishGroup_(sh, rows, cands); });
    if (!cands) break;                    // 其餘留到下一輪（Cloud Run 冷啟動時隔一分鐘再試通常就好）
  }
  if (i < queue.length) scheduleCompareRun_();
}

/**
 * 依列號讀寫 Sheet 的動作整段持鎖：讀表到寫入之間，其他執行刪列造成的位移會讓寫入落到別列。
 * 刪列、新增列、異動紀錄的批次寫入都在鎖內，所以這段期間列號不會變（研究員手動在 Sheet 刪列除外）。
 */
function locked_(fn) {
  const r = withScriptLock_(30000, fn);
  return r.ok ? r.value : fail_('busy');
}

/** 持 script lock 執行 fn，等不到鎖回 {ok:false}。放鎖前先 flush，下一個拿到鎖的才讀得到剛寫的內容。 */
function withScriptLock_(waitMs, fn) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(waitMs)) return { ok: false };
  try {
    const value = fn();
    SpreadsheetApp.flush();
    return { ok: true, value: value };
  } finally { lock.releaseLock(); }
}

/** 依 FileID 找目前列號與狀態：沒持鎖的期間可能有列被刪除而位移。 */
function locateRows_(sh, fileIds) {
  const want = {};
  fileIds.forEach(function (id) { want[id] = true; });
  const out = {};
  const last = sh.getLastRow();
  if (last < 2) return out;
  const ids = sh.getRange(2, COL.FILE_ID, last - 1, 1).getValues();
  const sts = sh.getRange(2, COL.STATUS, last - 1, 1).getValues();
  ids.forEach(function (v, i) {
    const id = String(v[0] || '').trim();
    if (want[id]) out[id] = { row: i + 2, status: String(sts[i][0] || '').trim() };
  });
  return out;
}

// 每組「比對中」的開始時間與第幾次嘗試，存 Script Properties（Sheet 沒有這欄）
function compareMarkKey_(gid) { return 'CMP_' + sha256Hex_(gid).substring(0, 32); }
function compareMark_(gid) {
  try { return JSON.parse(getProp_(compareMarkKey_(gid)) || 'null'); } catch (e) { return null; }
}
function clearCompareMark_(gid) { PropertiesService.getScriptProperties().deleteProperty(compareMarkKey_(gid)); }

/** 全組仍是「待比對」才認領：記下開始時間與嘗試次數，改成「比對中」。呼叫端須持 script lock。 */
function claimGroup_(sh, rows) {
  const loc = locateRows_(sh, rows.map(function (r) { return r.fileId; }));
  const ok = rows.every(function (r) { return loc[r.fileId] && loc[r.fileId].status === STATUS.PENDING; });
  if (!ok) return false;
  const gid = rows[0].groupId;
  const prev = compareMark_(gid);
  setProp_(compareMarkKey_(gid), JSON.stringify({ at: new Date().toISOString(), n: (prev && prev.n || 0) + 1 }));
  rows.forEach(function (r) { sh.getRange(loc[r.fileId].row, COL.STATUS).setValue(STATUS.COMPARING); });
  return true;
}

/** 呼叫 Cloud Run 比對整組照片並合併候選（不碰 Sheet，不需持鎖）。 */
function compareRows_(rows) {
  const perPhoto = rows.map(function (r) {
    const blob = DriveApp.getFileById(r.fileId).getBlob();
    return { side: r.side, results: crCompare_(blob, r.side, r.species) };
  });
  return mergeCandidates_(perPhoto);
}

/**
 * 寫回候選並改「待選擇」（cands=null 改「比對失敗」）。只動仍在「比對中」的列：
 * 比對期間被刪除、或研究員已重新比對的不覆蓋。呼叫端須持 script lock。
 */
function finishGroup_(sh, rows, cands) {
  const loc = locateRows_(sh, rows.map(function (r) { return r.fileId; }));
  const cells = cands ? [candidateCell_(cands[0]), candidateCell_(cands[1]), candidateCell_(cands[2])] : null;
  rows.forEach(function (r) {
    const l = loc[r.fileId];
    if (!l || l.status !== STATUS.COMPARING) return;
    if (cells) sh.getRange(l.row, COL.CAND1, 1, 3).setValues([cells]);
    sh.getRange(l.row, COL.STATUS).setValue(cells ? STATUS.AWAITING : STATUS.FAILED);
  });
  clearCompareMark_(rows[0].groupId);
}

/**
 * 執行被強制中斷（逾時、每日額度用完）時群組會停在「比對中」，而排程只撿「待比對」。
 * 超過 COMPARE_STUCK_MS 的改回待比對重跑；已嘗試 COMPARE_MAX_TRIES 次的改比對失敗。
 * 沒有開始時間紀錄的（改版前就卡住的）視為已中斷。只處理全組都在 待比對／比對中／待選擇 的群組
 * （中斷在寫回途中會混到待選擇），混到其他狀態的不自動動。呼叫端須持 script lock。
 */
function recoverStuckCompares_(sh, byGroup) {
  const auto = [STATUS.PENDING, STATUS.COMPARING, STATUS.AWAITING];
  Object.keys(byGroup).forEach(function (gid) {
    const rows = byGroup[gid];
    if (!rows.some(function (r) { return r.status === STATUS.COMPARING; })) return;
    if (!rows.every(function (r) { return auto.indexOf(r.status) !== -1; })) return;
    const mark = compareMark_(gid);
    if (mark && Date.now() - new Date(mark.at).getTime() <= COMPARE_STUCK_MS) return;
    const next = mark && mark.n >= COMPARE_MAX_TRIES ? STATUS.FAILED : STATUS.PENDING;
    rows.forEach(function (r) { sh.getRange(r.row, COL.STATUS).setValue(next); r.status = next; });
    if (next === STATUS.FAILED) clearCompareMark_(gid);
    logAudit_('系統', gid, '比對中斷回收', STATUS.COMPARING, next);
  });
}

// ====================== 使用者動作 ======================
function ownedGroup_(groupId, user) {
  const gid = String(groupId || '').trim();
  if (!gid) return null;
  const rec = readRecords_();
  const rows = groupRows_(rec.rows)[gid];
  if (!rows || rows[0].email !== user.email) return null;
  return { sh: rec.sh, rows: rows, all: rec.rows };
}

/**
 * 「是它！」／「都不是」：
 *   民眾 → 預填編號（都不是＝留空）、狀態=審查、照片不搬
 *   研究員 → 直接完成入庫（可帶 includeIndex、newIndividualId、nickname）
 */
function chooseCandidate_(body, user) {
  const g = ownedGroup_(body.groupId, user);
  if (!g) return fail_('not_found');
  const status = g.rows[0].status;
  if ([STATUS.AWAITING, STATUS.REVIEW].indexOf(status) === -1) return fail_('invalid_status');
  const chosen = body.none === true ? '' : normalizeIndividualId_(body.individualId);
  if (body.none !== true && !chosen) return fail_('invalid_individual');

  if (isResearcher_(user.email)) {
    const target = chosen || normalizeIndividualId_(body.newIndividualId);
    if (!target) return fail_('invalid_individual');
    completeGroup_(g.sh, g.rows, target, body.includeIndex !== false, sanitizeInput_(body.nickname, 30), user.email);
    return ok_({ status: STATUS.DONE, individual: target });
  }
  g.rows.forEach(function (r) {
    g.sh.getRange(r.row, COL.INDIVIDUAL).setValue(chosen);
    g.sh.getRange(r.row, COL.STATUS).setValue(STATUS.REVIEW);
  });
  logAudit_(user.email, g.rows[0].groupId, '民眾選擇', g.rows[0].individual, chosen || '都不是');
  return ok_({ status: STATUS.REVIEW, individual: chosen || null });
}

function setGroupPublic_(body, user) {
  const g = ownedGroup_(body.groupId, user);
  if (!g) return fail_('not_found');
  const isPublic = body.isPublic === true;
  g.rows.forEach(function (r) {
    g.sh.getRange(r.row, COL.PUBLIC).setValue(isPublic);
    if (r.status === STATUS.DONE) setFilePublic_(r.fileId, isPublic);
  });
  logAudit_(user.email, g.rows[0].groupId, '公開', g.rows[0].isPublic, isPublic);
  invalidatePublicCache_();
  return ok_({ isPublic: isPublic });
}

/** 刪除整個群組：Drive 檔案（含已入庫）進垃圾桶、Sheet 列刪除。索引由下次「更新比對資料」清掉。 */
function deleteGroup_(body, user) {
  const g = ownedGroup_(body.groupId, user);
  if (!g) return fail_('not_found');
  g.rows.forEach(function (r) {
    try { DriveApp.getFileById(r.fileId).setTrashed(true); } catch (err) { logError_('trash ' + r.fileId, err); }
  });
  g.rows.map(function (r) { return r.row; }).sort(function (a, b) { return b - a; })
    .forEach(function (rowNum) { g.sh.deleteRow(rowNum); });
  logAudit_(user.email, g.rows[0].groupId, '刪除紀錄', g.rows.length + ' 張', '');
  invalidatePublicCache_();
  return ok_({ deleted: g.rows.length });
}

function getMyRecords_(user) {
  const rec = readRecords_();
  const byGroup = groupRows_(rec.rows);
  const ind = readIndividuals_();
  const sampleMap = buildSampleMap_(rec.rows);
  const out = [];
  Object.keys(byGroup).forEach(function (gid) {
    const rows = byGroup[gid];
    if (rows[0].email !== user.email) return;
    out.push(groupSummary_(gid, rows, ind.map, sampleMap, true));
  });
  out.sort(function (a, b) { return (b.uploaded || '').localeCompare(a.uploaded || ''); });
  const individuals = {};
  out.forEach(function (g) { if (g.individual) individuals[g.individual.id] = true; });
  return { groups: out, photoCount: out.reduce(function (n, g) { return n + g.photoCount; }, 0), individualCount: Object.keys(individuals).length };
}

// ====================== 入庫（狀態改完成的唯一觸發點） ======================
/**
 * 把群組所有照片搬到 資料庫/{編號}/{編號}_L|_R/，改名 {編號}_{L|R}_{目擊日期}_{序號}.ext，
 * 寫入編號／納入索引／狀態=完成；公開者開啟分享；確保個體清單有此編號。
 */
function completeGroup_(sh, rows, individualId, includeIndex, nickname, actor) {
  const first = rows[0];
  ensureIndividual_(individualId, first.species, nickname);
  const dbRoot = folderId_('DATABASE');
  const indFolder = getOrCreateChildFolder_(dbRoot, individualId);
  const sideFolders = {};
  const counters = {};
  rows.forEach(function (r) {
    const lr = sideLR_(r.side);
    if (!sideFolders[lr]) {
      sideFolders[lr] = getOrCreateChildFolder_(indFolder.getId(), individualId + '_' + lr);
      counters[lr] = countFiles_(sideFolders[lr]);
    }
    counters[lr] += 1;
    const ext = (DriveApp.getFileById(r.fileId).getName().match(/\.([a-z0-9]+)$/i) || [0, 'jpg'])[1].toLowerCase();
    const newName = individualId + '_' + lr + '_' + r.date.replace(/-/g, '') + '_' + String(counters[lr]).padStart(2, '0') + '.' + ext;
    const sourceParent = getFileParentId_(r.fileId);
    const file = moveFile_(r.fileId, sideFolders[lr].getId());
    file.setName(newName);
    if (sourceParent) cleanupEmptyAncestors_(sourceParent, folderId_('REPORTS'));
    const isPublic = first.source === SOURCE.SURVEY ? true : r.isPublic;
    sh.getRange(r.row, COL.INDIVIDUAL).setValue(individualId);
    sh.getRange(r.row, COL.STATUS).setValue(STATUS.DONE);
    sh.getRange(r.row, COL.PUBLIC).setValue(isPublic);
    sh.getRange(r.row, COL.INDEX).setValue(includeIndex === true);
    sh.getRange(r.row, COL.PATH).setValue(CONFIG.FOLDERS.DATABASE + '/' + individualId + '/' + individualId + '_' + lr);
    setFilePublic_(r.fileId, isPublic);
  });
  logAudit_(actor, first.groupId, '完成入庫', first.individual, individualId + (includeIndex ? '（納入索引）' : ''));
  invalidatePublicCache_();
}
function countFiles_(folder) {
  let n = 0;
  const it = folder.getFiles();
  while (it.hasNext()) { it.next(); n++; }
  return n;
}

// ====================== 研究員動作 ======================
function getDashboard_() {
  const rec = readRecords_();
  const ind = readIndividuals_();
  const byGroup = groupRows_(rec.rows);
  const users = {};
  let photosPublic = 0, photosSurvey = 0, pendingPublic = 0, pendingSurvey = 0;
  rec.rows.forEach(function (r) {
    if (r.email) users[r.email] = true;
    if (r.status === STATUS.DONE) { if (r.source === SOURCE.SURVEY) photosSurvey++; else photosPublic++; }
  });
  Object.keys(byGroup).forEach(function (gid) {
    const f = byGroup[gid][0];
    if (isPendingForReview_(f)) { if (f.source === SOURCE.SURVEY) pendingSurvey++; else pendingPublic++; }
  });
  return {
    users: Object.keys(users).length,
    individuals: Object.keys(ind.map).length,
    photos: { public: photosPublic, survey: photosSurvey },
    pending: { public: pendingPublic, survey: pendingSurvey },
    index: indexSyncStatus_(),
    sheetUrl: 'https://docs.google.com/spreadsheets/d/' + CONFIG.SHEET_ID
  };
}
/** 待審查定義：民眾＝狀態審查；調查＝比對結果已出但尚未選（待選擇）；比對失敗也列出供重比。 */
function isPendingForReview_(first) {
  if (first.status === STATUS.REVIEW || first.status === STATUS.FAILED) return true;
  return first.status === STATUS.AWAITING && first.source === SOURCE.SURVEY;
}
function getPendingList_() {
  const rec = readRecords_();
  const byGroup = groupRows_(rec.rows);
  const ind = readIndividuals_();
  const sampleMap = buildSampleMap_(rec.rows);
  const out = [];
  Object.keys(byGroup).forEach(function (gid) {
    const rows = byGroup[gid];
    if (!isPendingForReview_(rows[0])) return;
    const s = groupSummary_(gid, rows, ind.map, sampleMap, false);
    s.thumb = inlineThumb_(rows[0].fileId);
    out.push(s);
  });
  out.sort(function (a, b) { return (a.uploaded || '').localeCompare(b.uploaded || ''); });
  return out;
}
function getGroupDetail_(groupId) {
  const gid = String(groupId || '').trim();
  const rec = readRecords_();
  const rows = groupRows_(rec.rows)[gid];
  if (!rows) return null;
  const ind = readIndividuals_();
  return groupSummary_(gid, rows, ind.map, buildSampleMap_(rec.rows), true);
}
/** 研究員審查確認：指定既有或新編號 → 完成入庫。 */
function reviewGroup_(body, user) {
  const gid = String(body.groupId || '').trim();
  const rec = readRecords_();
  const rows = groupRows_(rec.rows)[gid];
  if (!rows) return fail_('not_found');
  if ([STATUS.REVIEW, STATUS.AWAITING, STATUS.FAILED].indexOf(rows[0].status) === -1) return fail_('invalid_status');
  const target = normalizeIndividualId_(body.individualId);
  if (!target) return fail_('invalid_individual');
  completeGroup_(rec.sh, rows, target, body.includeIndex !== false, sanitizeInput_(body.nickname, 30), user.email);
  return ok_({ status: STATUS.DONE, individual: target });
}
/** 重新比對：以最新索引重找前三候選，已選編號不動；比對失敗或卡在比對中的改為待選擇。 */
function recompareGroup_(body, user) {
  const gid = String(body.groupId || '').trim();
  const rec = readRecords_();
  const rows = groupRows_(rec.rows)[gid];
  if (!rows) return fail_('not_found');
  if (rows[0].status === STATUS.DONE) return fail_('invalid_status');
  let cands;
  try { cands = compareRows_(rows); }
  catch (err) { logError_('recompare ' + gid, err); return fail_('compare_failed'); }
  const cells = [candidateCell_(cands[0]), candidateCell_(cands[1]), candidateCell_(cands[2])];
  const w = withScriptLock_(30000, function () {
    const loc = locateRows_(rec.sh, rows.map(function (r) { return r.fileId; }));
    let n = 0;
    rows.forEach(function (r) {
      const l = loc[r.fileId];
      if (!l || l.status === STATUS.DONE) return;
      rec.sh.getRange(l.row, COL.CAND1, 1, 3).setValues([cells]);
      if (l.status === STATUS.FAILED || l.status === STATUS.COMPARING) rec.sh.getRange(l.row, COL.STATUS).setValue(STATUS.AWAITING);
      n++;
    });
    if (n) {
      clearCompareMark_(gid);
      logAudit_(user.email, gid, '重新比對', '', cands.map(function (c) { return c.id; }).join(','));
    }
    return n;
  });
  if (!w.ok) return fail_('busy');
  if (!w.value) return fail_('not_found');
  const ind = readIndividuals_();
  return ok_({ candidates: decorateCandidates_(cands, ind.map, buildSampleMap_(rec.rows)) });
}

function listIndividualsAdmin_() {
  const rec = readRecords_();
  const ind = readIndividuals_();
  const stats = {};
  rec.rows.forEach(function (r) {
    if (r.status !== STATUS.DONE || !r.individual) return;
    if (!stats[r.individual]) stats[r.individual] = { left: 0, right: 0, inIndex: 0, locations: {}, pubFile: '', privFile: '' };
    const s = stats[r.individual];
    if (r.side === 'left') s.left++; else if (r.side === 'right') s.right++;
    if (r.inIndex) s.inIndex++;
    if (r.location) s.locations[r.location] = true;
    if (r.fileId) {
      if (r.isPublic) { if (!s.pubFile) s.pubFile = r.fileId; }
      else if (!s.privFile) s.privFile = r.fileId;
    }
  });
  const ids = Object.keys(ind.map);
  Object.keys(stats).forEach(function (id) { if (ids.indexOf(id) === -1) ids.push(id); });
  // 縮圖不在這裡由伺服器抓（每個體一次 Drive 呼叫，個體一多會超過 6 分鐘上限）：
  // 有公開照片就給公開縮圖網址由瀏覽器直接取；全都不公開只回 FileID，前端再分批呼叫 admin_individual_thumbs
  return ids.sort().map(function (id) {
    const info = ind.map[id] || {};
    const s = stats[id] || { left: 0, right: 0, inIndex: 0, locations: {}, pubFile: '', privFile: '' };
    return {
      id: id, nickname: info.nickname || '', species: info.species || '', notes: info.notes || '',
      left: s.left, right: s.right, inIndex: s.inIndex, locations: Object.keys(s.locations),
      thumb: s.pubFile ? publicThumbUrl_(s.pubFile, 200) : '',
      thumbFileId: s.pubFile ? '' : s.privFile
    };
  });
}

/** 模型資料庫清單分批補不公開縮圖。只接受「完成」紀錄裡的 FileID，不讓這個 API 被拿來讀帳號裡任意 Drive 檔。 */
function individualThumbsAdmin_(body) {
  const ids = body && body.fileIds;
  if (!Array.isArray(ids) || !ids.length || ids.length > CONFIG.ADMIN_THUMB_BATCH) return fail_('invalid_input');
  const allowed = Object.create(null);
  readRecords_().rows.forEach(function (r) { if (r.status === STATUS.DONE && r.fileId) allowed[r.fileId] = true; });
  const out = {};
  ids.forEach(function (raw) {
    const id = String(raw);
    if (allowed[id] && !Object.prototype.hasOwnProperty.call(out, id)) out[id] = inlineThumb_(id);
  });
  return ok_(out);
}
function getIndividualPhotosAdmin_(individualId) {
  const id = normalizeIndividualId_(individualId);
  if (!id) return null;
  const rec = readRecords_();
  const ind = readIndividuals_();
  const info = ind.map[id] || { id: id, nickname: '', species: '' };
  const photos = { left: [], right: [] };
  const locations = {};
  rec.rows.forEach(function (r) {
    if (r.status !== STATUS.DONE || r.individual !== id) return;
    if (r.location) locations[r.location] = true;
    const p = {
      fileId: r.fileId, groupId: r.groupId, date: r.date, location: r.location, source: r.source,
      isPublic: r.isPublic, inIndex: r.inIndex, url: r.photoUrl,
      thumb: r.isPublic ? publicThumbUrl_(r.fileId, 400) : inlineThumb_(r.fileId)
    };
    if (r.side === 'left') photos.left.push(p); else if (r.side === 'right') photos.right.push(p);
  });
  const byDateDesc = function (a, b) { return (b.date || '').localeCompare(a.date || ''); };
  photos.left.sort(byDateDesc); photos.right.sort(byDateDesc);
  return { individual: { id: id, nickname: info.nickname, species: info.species, locations: Object.keys(locations) }, photos: photos };
}
/** 單張照片切換「納入比對索引」。實際索引變更在「更新比對資料」時生效。 */
function setIndexFlag_(body, user) {
  const fileId = String(body.fileId || '').trim();
  const include = body.include === true;
  const rec = readRecords_();
  const r = rec.rows.filter(function (x) { return x.fileId === fileId; })[0];
  if (!r) return fail_('not_found');
  if (r.status !== STATUS.DONE) return fail_('invalid_status');
  rec.sh.getRange(r.row, COL.INDEX).setValue(include);
  logAudit_(user.email, r.groupId, '納入比對索引', r.inIndex, include);
  return ok_({ fileId: fileId, inIndex: include });
}
/**
 * 研究員刪除單張照片：Drive 移到垃圾桶（30 天內可還原）、已納入索引者立即移除、
 * 整列內容備份到「異動紀錄」後刪除 Sheet 列。
 */
function deletePhotoAdmin_(body, user) {
  const fileId = String(body.fileId || '').trim();
  if (!fileId) return fail_('invalid_input');
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return fail_('busy');
  try {
    const rec = readRecords_();
    const r = rec.rows.filter(function (x) { return x.fileId === fileId; })[0];
    if (!r) return fail_('not_found');
    const backup = rec.sh.getRange(r.row, 1, 1, LAST_COL).getValues()[0].map(function (v) {
      return v instanceof Date ? v.toISOString() : v;
    });
    try { DriveApp.getFileById(fileId).setTrashed(true); } catch (err) { logError_('trash ' + fileId, err); }
    // 失敗不擋刪除：列刪掉後下次「更新比對資料」也會把它從索引移除
    let indexRemoved = false;
    if (r.inIndex) {
      try { crIndexApply_({ removes: [fileId] }); indexRemoved = true; } catch (err) { logError_('index remove ' + fileId, err); }
    }
    logAudit_(user.email, r.groupId, '刪除照片', JSON.stringify(backup), '已刪除（Drive 垃圾桶）');
    rec.sh.deleteRow(r.row);
    invalidatePublicCache_();
    return ok_({ deleted: fileId, indexRemoved: indexRemoved });
  } finally { lock.releaseLock(); }
}
/** 研究員在模型資料庫直接建立個體（尚無照片）；照片之後由「新增其他照片」加入。 */
function createIndividual_(body, user) {
  const id = normalizeIndividualId_(body.individualId);
  if (!id) return fail_('invalid_individual');
  const species = resolveSpecies_(body.species, body.customSpecies);
  if (!species) return fail_('invalid_input');
  const nickname = sanitizeInput_(body.nickname, 30);
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return fail_('busy');
  try {
    const ind = readIndividuals_();
    // 個體清單沒有、但回報紀錄已用過的編號（例如 Sheet 手動改過）也視為已存在
    const usedInRecords = readRecords_().rows.some(function (r) { return r.individual === id; });
    if (ind.map[id] || usedInRecords) return fail_('individual_exists');
    ind.sh.appendRow([id, nickname, species, '', new Date()]);
    logAudit_(user.email, '', '新增個體 ' + id, '', JSON.stringify({ nickname: nickname, species: species }));
    // 資料夾建立失敗不擋個體建立：之後按「依 Sheet 同步」會補建
    let folders = true;
    try { ensureIndividualFolders_(id); } catch (err) { folders = false; logError_('ensureIndividualFolders ' + id, err); }
    return ok_({ id: id, nickname: nickname, species: species, folders: folders });
  } finally { lock.releaseLock(); }
}
function updateIndividual_(body, user) {
  const id = normalizeIndividualId_(body.individualId);
  if (!id) return fail_('invalid_individual');
  const ind = readIndividuals_();
  const cur = ind.map[id];
  if (!cur) return fail_('not_found');
  if (body.nickname !== undefined) ind.sh.getRange(cur.row, IND.NICKNAME).setValue(sanitizeInput_(body.nickname, 30));
  if (body.species !== undefined) {
    const sp = sanitizeInput_(body.species, 20);
    ind.sh.getRange(cur.row, IND.SPECIES).setValue(sp);
    const rec = readRecords_();
    rec.rows.forEach(function (r) {
      if (r.individual === id && r.status === STATUS.DONE) rec.sh.getRange(r.row, COL.SPECIES).setValue(sp);
    });
  }
  if (body.notes !== undefined) ind.sh.getRange(cur.row, IND.NOTES).setValue(sanitizeInput_(body.notes, 200));
  logAudit_(user.email, '', '個體清單 ' + id, '', JSON.stringify({ nickname: body.nickname, species: body.species }));
  invalidatePublicCache_();
  return ok_({ id: id });
}
/** 研究員「新增其他照片」到既有個體：直接完成＋公開，來源=水下調查。 */
function addPhotosToIndividual_(body, user) {
  const id = normalizeIndividualId_(body.individualId);
  if (!id) return fail_('invalid_individual');
  const ind = readIndividuals_();
  if (!ind.map[id]) return fail_('not_found');
  const sightingDate = validDate_(body.sightingDate);
  const location = resolveLocation_(body.location, body.customLocation);
  if (!sightingDate || !location) return fail_('invalid_input');
  const photos = Array.isArray(body.photos) ? body.photos : [];
  const err = validatePhotos_(photos, CONFIG.MAX_PHOTOS_PER_UPLOAD);
  if (err) return fail_(err);
  const species = ind.map[id].species || speciesKey_(body.species);
  const now = new Date();
  const groupId = fmt_(now, 'yyyyMMddHHmmss') + '_' + randomToken_(4) + '_補充';
  const folder = reportMonthFolder_(now);
  const sh = getSheet_(CONFIG.SHEETS.RECORDS);
  const rowsData = [];
  const created = [];
  photos.forEach(function (p) {
    const side = sideNorm_(p.side);
    const name = fmt_(now, 'yyyyMMdd_HHmmss') + '_' + randomToken_(4) + '_' + sideLR_(side) + '.' + extFromMime_(p.mime);
    const file = folder.createFile(Utilities.newBlob(Utilities.base64Decode(p.dataBase64), p.mime, name));
    created.push(file);
    const row = new Array(LAST_COL).fill('');
    row[COL.UPLOADED - 1] = now; row[COL.STATUS - 1] = STATUS.AWAITING; row[COL.SOURCE - 1] = SOURCE.SURVEY;
    row[COL.USER_NAME - 1] = user.name; row[COL.SIGHT_DATE - 1] = sightingDate; row[COL.LOCATION - 1] = location;
    row[COL.SPECIES - 1] = species; row[COL.SIDE - 1] = sideZh_(side); row[COL.PUBLIC - 1] = true; row[COL.INDEX - 1] = false;
    row[COL.PHOTO_URL - 1] = fileViewUrl_(file.getId()); row[COL.GROUP - 1] = groupId; row[COL.FILE_ID - 1] = file.getId();
    row[COL.EMAIL - 1] = user.email; row[COL.PATH - 1] = CONFIG.FOLDERS.REPORTS;
    rowsData.push(row);
  });
  // 寫入、重讀列號、入庫在同一段鎖內，入庫寫回的列號才不會被其他刪列打亂
  const w = withScriptLock_(60000, function () {
    appendRecordRows_(sh, rowsData);
    SpreadsheetApp.flush();
    const rows = readRecords_().rows.filter(function (r) { return r.groupId === groupId; });
    completeGroup_(sh, rows, id, body.includeIndex !== false, '', user.email);
    return rows.length;
  });
  if (!w.ok) { trashFiles_(created); return fail_('busy'); }
  return ok_({ groupId: groupId, individual: id, added: w.value });
}

// ====================== 依 Sheet 同步 ======================
// Sheet 為準：只處理狀態＝完成的列。每次都比對「Sheet 內容」與「Drive 實際狀態」，不記錄歷史，
// 因此中斷後重跑即可補完。物種以「個體清單」為準。索引差異交給 indexSyncStep。

const FOLDER_MIME_ = 'application/vnd.google-apps.folder';

/** 進階 Drive 服務（v3）分頁列出帳號看得到、不在垃圾桶的項目。每頁最多 1000 筆：用 DriveApp 逐資料夾、逐檔查詢，時間會隨照片數線性增加，終會超過 6 分鐘上限。 */
function driveListAll_(q, fields) {
  const out = [];
  let pageToken = null;
  do {
    const res = Drive.Files.list({ q: q, fields: 'nextPageToken,incompleteSearch,files(' + fields + ')', pageSize: 1000, pageToken: pageToken });
    if (res.incompleteSearch) throw new Error('drive_list_incomplete');
    Array.prototype.push.apply(out, res.files || []);
    pageToken = res.nextPageToken;
  } while (pageToken);
  return out;
}

/** 權限 ID 官方定義為不透明值，不能用 ID 判斷，只看 type。沒帶回 permissions（帳號不能分享該檔）回 null，之後逐張查。 */
function accessFromPermissions_(perms) {
  if (!perms) return null;
  const anyone = perms.filter(function (p) { return p.type === 'anyone'; });
  if (anyone.length) return anyone.some(function (p) { return p.allowFileDiscovery; }) ? 'ANYONE' : 'ANYONE_WITH_LINK';
  return perms.some(function (p) { return p.type === 'domain'; }) ? 'DOMAIN' : 'PRIVATE';
}
function driveAppAccess_(file) {
  const a = file.getSharingAccess(), A = DriveApp.Access;
  return a === A.ANYONE_WITH_LINK ? 'ANYONE_WITH_LINK' : a === A.PRIVATE ? 'PRIVATE' : 'OTHER';
}

/**
 * 一次取得同步要的 Drive 狀態（呼叫次數只隨項目數/1000 增加）：
 * files＝資料庫／民眾回報樹內（根下最多三層資料夾）的檔案 { name, parentId, chain(相對 root 的資料夾名稱), tree, mimeType, size, access }；
 * all＝帳號看得到的所有檔案（樹外的 tree='other'）；dbFolders＝資料庫/ 底下 { 個體資料夾名: { 子資料夾名: true } }。
 */
function scanDriveForSync_(dbRoot, reportsRoot) {
  const children = {};
  driveListAll_("mimeType = '" + FOLDER_MIME_ + "' and trashed = false", 'id,name,parents').forEach(function (f) {
    (f.parents || []).forEach(function (p) { (children[p] = children[p] || []).push(f); });
  });
  const folderPos = {};
  const walk = function (id, tree, chain, depth) {
    folderPos[id] = { tree: tree, chain: chain };
    if (depth >= 3) return;
    (children[id] || []).forEach(function (sub) { walk(sub.id, tree, chain.concat([sub.name]), depth + 1); });
  };
  walk(dbRoot, 'db', [], 0);
  walk(reportsRoot, 'reports', [], 0);

  const dbFolders = {};
  (children[dbRoot] || []).forEach(function (f) {
    if (dbFolders[f.name]) return;
    const subs = {};
    (children[f.id] || []).forEach(function (s) { subs[s.name] = true; });
    dbFolders[f.name] = subs;
  });

  const files = {}, all = {};
  driveListAll_("mimeType != '" + FOLDER_MIME_ + "' and trashed = false", 'id,name,parents,mimeType,size,permissions(type,allowFileDiscovery)').forEach(function (f) {
    const parents = f.parents || [];
    const inTree = parents.filter(function (p) { return folderPos[p]; })[0];
    const info = { name: f.name, parentId: inTree || parents[0] || '', chain: null, tree: 'other', mimeType: f.mimeType, size: Number(f.size || 0), access: accessFromPermissions_(f.permissions) };
    all[f.id] = info;
    if (inTree) files[f.id] = Object.assign({}, info, { chain: folderPos[inTree].chain, tree: folderPos[inTree].tree });
  });
  return { files: files, all: all, dbFolders: dbFolders };
}

function buildSheetSyncPlan_() {
  const rec = readRecords_();
  const ind = readIndividuals_();
  const dbRoot = folderId_('DATABASE'), reportsRoot = folderId_('REPORTS');
  const scan = scanDriveForSync_(dbRoot, reportsRoot);
  const files = scan.files;

  const referenced = {};
  rec.rows.forEach(function (r) { if (r.fileId) referenced[r.fileId] = true; });

  const items = [], errors = [], removes = [], creates = {};
  rec.rows.forEach(function (r) {
    if (r.status !== STATUS.DONE) return;
    const label = { row: r.row, fileId: r.fileId, individual: r.individual, side: sideZh_(r.side), date: r.date };
    const err = function (msg) { errors.push(Object.assign(label, { error: msg })); };
    if (!r.fileId) return err('缺少 FileID');
    const id = normalizeIndividualId_(r.individual);
    if (!id) return err('編號格式錯誤或空白');
    if (!r.side) return err('側別需為「左」或「右」');
    if (!validDate_(r.date)) return err('目擊日期格式需為 yyyy-MM-dd');

    // 清單沒列到的才逐張確認：清單若漏列，不能直接當成照片不存在而刪列
    let info = files[r.fileId] || scan.all[r.fileId];
    if (!info) {
      try {
        const f = DriveApp.getFileById(r.fileId);
        if (f.isTrashed()) throw new Error('trashed');
        const ps = f.getParents();
        info = { name: f.getName(), parentId: ps.hasNext() ? ps.next().getId() : '', chain: null, tree: 'other', access: driveAppAccess_(f) };
      } catch (e) { removes.push(label); return; }
    }

    const actions = [];
    const indInfo = ind.map[id];
    let species = indInfo && indInfo.species;
    if (!indInfo) {
      if (!creates[id]) creates[id] = { id: id, species: r.species };
      species = creates[id].species;
    }
    if (species && r.species !== species) actions.push({ type: 'species', from: r.species, to: species });

    const lr = sideLR_(r.side);
    const inPlace = info.tree === 'db' && info.chain && info.chain.length === 2 && info.chain[0] === id && info.chain[1] === id + '_' + lr;
    const nameOk = new RegExp('^' + id + '_' + lr + '_' + r.date.replace(/-/g, '') + '_\\d+\\.[a-z0-9]+$', 'i').test(info.name);
    if (!inPlace) actions.push({ type: 'move', from: info.chain ? CONFIG.FOLDERS[info.tree === 'db' ? 'DATABASE' : 'REPORTS'] + '/' + info.chain.join('/') : '（其他位置）', to: CONFIG.FOLDERS.DATABASE + '/' + id + '/' + id + '_' + lr });
    else if (!nameOk) actions.push({ type: 'rename', from: info.name });

    const access = info.access || driveAppAccess_(DriveApp.getFileById(r.fileId));
    if (r.isPublic && access !== 'ANYONE_WITH_LINK') actions.push({ type: 'share', to: '公開' });
    if (!r.isPublic && access !== 'PRIVATE') actions.push({ type: 'share', to: '不公開' });

    if (actions.length) items.push(Object.assign(label, { individual: id, lr: lr, actions: actions, _info: info, _r: r }));
  });

  // 沒有紀錄的照片：在 資料庫/{編號}/{編號}_L|R/ 裡的視為「直接上傳到 Drive」，檢查通過就匯入；其他位置只列出
  const imports = [], importErrors = [], orphans = [];
  const today = fmt_(new Date(), 'yyyyMMdd');
  // files.list 不保證順序，固定排序讓預覽與套用的 fingerprint 一致
  const sortKey = function (fid) { const f = files[fid]; return [f.tree].concat(f.chain, [f.name, fid]).join('\u0000'); };
  Object.keys(files).map(function (fid) { return [sortKey(fid), fid]; }).sort(function (a, b) { return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0; }).map(function (x) { return x[1]; }).forEach(function (fid) {
    if (referenced[fid]) return;
    const f = files[fid];
    const entry = { fileId: fid, name: f.name, folder: CONFIG.FOLDERS[f.tree === 'db' ? 'DATABASE' : 'REPORTS'] + (f.chain.length ? '/' + f.chain.join('/') : ''), url: fileViewUrl_(fid) };
    if (f.tree !== 'db' || f.chain.length !== 2) { orphans.push(entry); return; }
    const res = importCheck_(f, ind.map, creates, today);
    if (typeof res === 'string') importErrors.push(Object.assign(entry, { error: res }));
    else imports.push(Object.assign(entry, res));
  });

  const createList = Object.keys(creates).map(function (k) { return creates[k]; });

  // 個體清單（含本次將新建）的每個個體都要有 資料庫/{編號}/ 與 _L、_R
  const dbFolders = scan.dbFolders;
  const folders = [], keepNames = {};
  Object.keys(ind.map).concat(Object.keys(creates)).forEach(function (raw) {
    const id = normalizeIndividualId_(raw);
    if (!id) {
      errors.push({ row: ind.map[raw] ? ind.map[raw].row : '', individual: raw, error: '「個體清單」的編號格式錯誤，未建立資料夾' });
      return;
    }
    keepNames[id] = keepNames[id + '_L'] = keepNames[id + '_R'] = true;
    const subs = dbFolders[id];
    const missing = (subs ? [] : [id]).concat(['_L', '_R'].filter(function (s) { return !subs || !subs[id + s]; }).map(function (s) { return id + s; }));
    if (missing.length) folders.push({ id: id, missing: missing });
  });

  const strip = function (it) { return { row: it.row, fileId: it.fileId, individual: it.individual, side: it.side, date: it.date, actions: it.actions }; };
  const fingerprint = sha256Hex_(JSON.stringify({
    items: items.map(strip), removes: removes.map(function (x) { return x.fileId; }), creates: createList, folders: folders,
    imports: imports.map(function (x) { return [x.fileId, x.newName]; })
  }));
  return { items: items, errors: errors, removes: removes, creates: createList, folders: folders, keepNames: keepNames, imports: imports, importErrors: importErrors, orphans: orphans, fingerprint: fingerprint, strip: strip, roots: { db: dbRoot, reports: reportsRoot } };
}
/** 資料庫/{編號}/{編號}_L|R/ 裡沒有紀錄的照片能否匯入：可以回傳匯入資訊，不行回傳原因。 */
function importCheck_(f, indMap, creates, today) {
  const id = normalizeIndividualId_(f.chain[0]);
  if (!id || f.chain[0] !== id) return '個體資料夾名稱需為大寫編號';
  if (!indMap[id] && !creates[id]) return '「個體清單」沒有這個編號';
  const sm = f.chain[1].match(/_(L|R)$/);
  if (!sm || f.chain[1] !== id + '_' + sm[1]) return '側別資料夾名稱需為「' + id + '_L」或「' + id + '_R」';
  const lr = sm[1];
  const m = f.name.match(/^(.+)_(L|R)_(\d{8})_(\d+)\.([A-Za-z0-9]+)$/i);
  if (!m) return '檔名需為「編號_側_日期_序號.副檔名」，例如 ' + id + '_' + lr + '_20261130_01.jpg';
  if (m[1].toUpperCase() !== id) return '檔名編號與資料夾（' + id + '）不符';
  if (m[2].toUpperCase() !== lr) return '檔名側別（' + m[2].toUpperCase() + '）與資料夾（' + lr + '）不符';
  const ymd = m[3], y = +ymd.slice(0, 4), mo = +ymd.slice(4, 6), d = +ymd.slice(6, 8);
  const dt = new Date(y, mo - 1, d);
  if (y < 1980 || dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return '檔名日期不合法';
  if (ymd > today) return '檔名日期在未來';
  if (CONFIG.ALLOWED_MIME_TYPES.indexOf(f.mimeType) === -1) return '不是支援的圖片格式（JPG／PNG／HEIC）';
  if (f.size > CONFIG.IMPORT_MAX_MB * 1024 * 1024) return '檔案超過 ' + CONFIG.IMPORT_MAX_MB + 'MB（比對服務下載上限），請縮小後重傳';
  const info = indMap[id] || creates[id];
  return {
    individual: id, lr: lr, side: lr === 'L' ? '左' : '右', species: info.species || '',
    date: ymd.slice(0, 4) + '-' + ymd.slice(4, 6) + '-' + ymd.slice(6),
    newName: id + '_' + lr + '_' + ymd + '_' + String(parseInt(m[4], 10)).padStart(2, '0') + '.' + m[5].toLowerCase()
  };
}

function sheetSyncPreview_() {
  const plan = buildSheetSyncPlan_();
  const count = function (t) { return plan.items.filter(function (it) { return it.actions.some(function (a) { return a.type === t; }); }).length; };
  return {
    fingerprint: plan.fingerprint,
    summary: {
      move: count('move'), rename: count('rename'), share: count('share'), species: count('species'),
      removes: plan.removes.length, creates: plan.creates.length, folders: plan.folders.length, errors: plan.errors.length, orphans: plan.orphans.length,
      imports: plan.imports.length, importErrors: plan.importErrors.length
    },
    imports: plan.imports.slice(0, 300).map(function (x) { return { folder: x.folder, name: x.name, newName: x.newName, url: x.url }; }),
    importErrors: plan.importErrors.slice(0, 300),
    items: plan.items.slice(0, 300).map(plan.strip),
    removes: plan.removes.slice(0, 300),
    creates: plan.creates,
    folders: plan.folders.slice(0, 300),
    errors: plan.errors.slice(0, 300),
    orphans: plan.orphans.slice(0, 300)
  };
}

/** 資料夾內 {prefix}_YYYYMMDD_NN 的最大序號 */
function maxSeqInFolder_(folder, prefix) {
  const re = new RegExp('^' + prefix + '_\\d{8}_(\\d+)\\.', 'i');
  let max = 0;
  const it = folder.getFiles();
  while (it.hasNext()) {
    const m = it.next().getName().match(re);
    if (m) max = Math.max(max, parseInt(m[1], 10));
  }
  return max;
}

function sheetSyncApply_(body, user) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return fail_('busy');
  const started = Date.now();
  const TIME_LIMIT_MS = 4 * 60 * 1000;
  try {
    const plan = buildSheetSyncPlan_();
    if (plan.fingerprint !== String(body.fingerprint || '')) return fail_('plan_changed');
    const sh = getSheet_(CONFIG.SHEETS.RECORDS);
    const audit = [];
    const now = new Date();
    const done = { move: 0, rename: 0, share: 0, species: 0, removes: 0, creates: 0, folders: 0, imports: 0, failed: 0 };

    plan.creates.forEach(function (c) { ensureIndividual_(c.id, c.species, ''); done.creates++; audit.push([now, user.email, '', '同步：建立個體', '', c.id]); });

    let foldersLeft = 0;
    plan.folders.forEach(function (f) {
      if (Date.now() - started > TIME_LIMIT_MS) { foldersLeft++; return; }
      try {
        ensureIndividualFolders_(f.id); done.folders++;
        audit.push([now, user.email, '', '同步：建立個體資料夾', '', f.missing.join('、')]);
      } catch (err) {
        logError_('ensureIndividualFolders ' + f.id, err); done.failed++;
        audit.push([now, user.email, '', '同步失敗：建立個體資料夾', f.id, String(err && err.message || err)]);
      }
    });

    const folderCache = {}, seqCache = {};
    const targetFolder = function (id, lr) {
      const key = id + '_' + lr;
      if (!folderCache[key]) {
        const indFolder = getOrCreateChildFolder_(plan.roots.db, id);
        folderCache[key] = getOrCreateChildFolder_(indFolder.getId(), key);
        seqCache[key] = maxSeqInFolder_(folderCache[key], key);
      }
      return folderCache[key];
    };

    let processed = 0;
    for (let i = 0; i < plan.items.length; i++) {
      if (Date.now() - started > TIME_LIMIT_MS) break;
      const it = plan.items[i], r = it._r, info = it._info;
      try {
        it.actions.forEach(function (a) {
          if (a.type === 'species') {
            sh.getRange(r.row, COL.SPECIES).setValue(a.to); done.species++;
          } else if (a.type === 'move' || a.type === 'rename') {
            const key = it.individual + '_' + it.lr;
            const folder = targetFolder(it.individual, it.lr);
            const ext = (info.name.match(/\.([a-z0-9]+)$/i) || [0, 'jpg'])[1].toLowerCase();
            seqCache[key] += 1;
            const newName = key + '_' + r.date.replace(/-/g, '') + '_' + String(seqCache[key]).padStart(2, '0') + '.' + ext;
            const file = DriveApp.getFileById(r.fileId);
            if (a.type === 'move') file.moveTo(folder);
            file.setName(newName);
            sh.getRange(r.row, COL.PATH).setValue(CONFIG.FOLDERS.DATABASE + '/' + it.individual + '/' + key);
            if (a.type === 'move' && info.parentId && info.tree !== 'other') cleanupEmptyAncestors_(info.parentId, plan.roots[info.tree], info.tree === 'db' ? plan.keepNames : null);
            done[a.type]++;
          } else if (a.type === 'share') {
            setFilePublic_(r.fileId, r.isPublic); done.share++;
          }
        });
        audit.push([now, user.email, r.groupId, '同步：' + it.actions.map(function (a) { return a.type; }).join('/'), info.name, 'row ' + r.row]);
      } catch (err) {
        logError_('sheetSync ' + r.fileId, err); done.failed++;
        audit.push([now, user.email, r.groupId, '同步失敗', r.fileId, String(err && err.message || err)]);
      }
      processed++;
    }

    // 直接上傳到 Drive 的照片 → 補寫完成紀錄（使用者決定：地點留空、公開、納入比對索引）
    let importsLeft = 0;
    const importRows = [], importGroups = {};
    plan.imports.forEach(function (im) {
      if (Date.now() - started > TIME_LIMIT_MS) { importsLeft++; return; }
      try {
        const file = DriveApp.getFileById(im.fileId);
        if (file.getName() !== im.newName) file.setName(im.newName);
        setFilePublic_(im.fileId, true);
        if (!importGroups[im.individual]) importGroups[im.individual] = fmt_(now, 'yyyyMMddHHmmss') + '_' + randomToken_(4) + '_匯入';
        const row = new Array(LAST_COL).fill('');
        row[COL.UPLOADED - 1] = now; row[COL.STATUS - 1] = STATUS.DONE; row[COL.SOURCE - 1] = SOURCE.SURVEY;
        row[COL.USER_NAME - 1] = user.name; row[COL.INDIVIDUAL - 1] = im.individual; row[COL.SIGHT_DATE - 1] = im.date;
        row[COL.LOCATION - 1] = ''; row[COL.SPECIES - 1] = im.species; row[COL.SIDE - 1] = im.side;
        row[COL.PUBLIC - 1] = true; row[COL.INDEX - 1] = true; row[COL.PHOTO_URL - 1] = fileViewUrl_(im.fileId);
        row[COL.GROUP - 1] = importGroups[im.individual]; row[COL.FILE_ID - 1] = im.fileId; row[COL.EMAIL - 1] = user.email;
        row[COL.PATH - 1] = CONFIG.FOLDERS.DATABASE + '/' + im.individual + '/' + im.individual + '_' + im.lr;
        importRows.push(row); done.imports++;
        audit.push([now, user.email, importGroups[im.individual], '同步：匯入 Drive 照片', im.name, im.newName]);
      } catch (err) {
        logError_('sheetSync import ' + im.fileId, err); done.failed++;
        audit.push([now, user.email, '', '同步失敗：匯入 Drive 照片', im.name, String(err && err.message || err)]);
      }
    });
    if (importRows.length) appendRecordRows_(sh, importRows);

    // 照片已不存在的列：備份到異動紀錄後刪除。列號以 FileID 重新定位，由下往上刪。
    if (Date.now() - started <= TIME_LIMIT_MS && plan.removes.length) {
      const rec = readRecords_();
      const targets = {};
      plan.removes.forEach(function (x) { targets[x.fileId] = true; });
      const rows = rec.rows.filter(function (r) { return targets[r.fileId] && r.status === STATUS.DONE; });
      rows.sort(function (a, b) { return b.row - a.row; }).forEach(function (r) {
        const backup = sh.getRange(r.row, 1, 1, LAST_COL).getValues()[0].map(function (v) { return v instanceof Date ? v.toISOString() : v; });
        audit.push([now, user.email, r.groupId, '同步：刪除列（照片已不存在）', JSON.stringify(backup), '']);
        sh.deleteRow(r.row);
        done.removes++;
      });
    }

    if (audit.length) {
      const ash = getSheet_(CONFIG.SHEETS.AUDIT);
      ash.getRange(ash.getLastRow() + 1, 1, audit.length, 6).setValues(audit.map(function (a) { return a.map(function (v) { return v instanceof Date ? v : String(v); }); }));
    }
    invalidatePublicCache_();
    const remaining = foldersLeft + importsLeft + plan.items.length - processed + (done.removes < plan.removes.length ? plan.removes.length - done.removes : 0);
    startIndexSync_(user);
    return ok_({ done: done, remaining: remaining });
  } finally { lock.releaseLock(); }
}

// ====================== 公開總覽 ======================
function getOverview_() {
  const cache = CacheService.getScriptCache();
  const cached = cache.get('public_overview');
  if (cached) return JSON.parse(cached);
  const rec = readRecords_();
  const ind = readIndividuals_();
  const agg = {};
  rec.rows.forEach(function (r) {
    if (r.status !== STATUS.DONE || !r.isPublic || !r.individual) return;
    if (!agg[r.individual]) agg[r.individual] = { locations: {}, dates: {}, left: '', right: '', lastDate: '' };
    const a = agg[r.individual];
    if (r.location) a.locations[r.location] = true;
    if (r.date) a.dates[r.date] = true;
    if (r.side && !a[r.side]) a[r.side] = r.fileId;
    if (r.date > a.lastDate) a.lastDate = r.date;
  });
  const individuals = Object.keys(agg).map(function (id) {
    const a = agg[id];
    const info = ind.map[id] || {};
    const locs = Object.keys(a.locations);
    return {
      id: id, nickname: info.nickname || '', species: info.species || '',
      locations: locs.map(function (l) { return CONFIG.LOCATIONS.indexOf(l) === -1 ? CONFIG.OTHER : l; }).filter(function (v, i, arr) { return arr.indexOf(v) === i; }),
      locationsRaw: locs,
      sightings: Object.keys(a.dates).length,
      lastDate: a.lastDate,
      thumb: publicThumbUrl_(a.left || a.right, 600)
    };
  }).sort(function (x, y) { return (y.lastDate || '').localeCompare(x.lastDate || '') || x.id.localeCompare(y.id); });
  const hasOther = individuals.some(function (i) { return i.locations.indexOf(CONFIG.OTHER) !== -1; });
  const out = { individuals: individuals, locations: CONFIG.LOCATIONS.concat(hasOther ? [CONFIG.OTHER] : []), species: CONFIG.SPECIES.slice(0, 2), generatedAt: new Date().toISOString() };
  try { cache.put('public_overview', JSON.stringify(out), CONFIG.OVERVIEW_CACHE_SEC); } catch (e) { /* 超過 100KB 就不快取 */ }
  return out;
}
function getIndividualPublic_(individualId) {
  const id = normalizeIndividualId_(individualId);
  if (!id) return null;
  const rec = readRecords_();
  const ind = readIndividuals_();
  const info = ind.map[id] || {};
  const photos = { left: [], right: [] };
  const locations = {}, dates = {};
  rec.rows.forEach(function (r) {
    if (r.status !== STATUS.DONE || !r.isPublic || r.individual !== id) return;
    if (r.location) locations[r.location] = true;
    if (r.date) dates[r.date] = true;
    const p = { date: r.date, location: r.location, source: r.source, thumb: publicThumbUrl_(r.fileId, 800), url: r.photoUrl };
    if (r.side === 'left') photos.left.push(p); else if (r.side === 'right') photos.right.push(p);
  });
  if (photos.left.length + photos.right.length === 0) return null;
  const byDateDesc = function (a, b) { return (b.date || '').localeCompare(a.date || ''); };
  photos.left.sort(byDateDesc); photos.right.sort(byDateDesc);
  return { individual: { id: id, nickname: info.nickname || '', species: info.species || '', locations: Object.keys(locations), sightings: Object.keys(dates).length }, photos: photos };
}

// ====================== 索引同步（「更新比對資料」） ======================
/**
 * 目標集合 = 回報紀錄中 狀態=完成 且 納入比對索引=TRUE 的照片。
 * 與 Cloud Run 索引 manifest 做差集：多的移除、缺的分批加入（Cloud Run 自行從 Drive 下載）、物種變更同步。
 * 單次執行約 4 分鐘上限，未完成則以一次性 trigger 續跑；進度存 Script Property INDEX_SYNC。
 */
const INDEX_SYNC_STALE_MS = 15 * 60 * 1000;
const INDEX_STEP_LEASE_MS = 7 * 60 * 1000;
/** 存進度：去掉 indexSyncStatus_ 讀取時才算的衍生欄位。 */
function saveIndexSync_(st) {
  const o = Object.assign({}, st);
  delete o.stale; delete o.lastUpdatedAt; delete o.indexedPhotos;
  setProp_('INDEX_SYNC', JSON.stringify(o));
}
function startIndexSync_(user) {
  const st = indexSyncStatus_();
  if (st.running && !st.stale) return st;
  const now = new Date().toISOString();
  setProp_('INDEX_SYNC', JSON.stringify({ running: true, startedAt: now, heartbeatAt: now, by: user ? user.email : 'trigger', added: 0, removed: 0, remaining: null, error: '' }));
  scheduleIndexSyncContinue_(1);
  return indexSyncStatus_();
}
function indexSyncStatus_() {
  const raw = getProp_('INDEX_SYNC');
  const st = raw ? JSON.parse(raw) : { running: false };
  // 被強制中斷（6 分鐘逾時、每日觸發條件額度用完）時 catch 不會執行，running 會一直是 true；
  // 超過 15 分鐘沒有心跳就視為中斷，前端恢復按鈕讓研究員重新開始（依差集續做，不會重複加入）
  st.stale = !!st.running && Date.now() - new Date(st.heartbeatAt || st.startedAt).getTime() > INDEX_SYNC_STALE_MS;
  st.lastUpdatedAt = getProp_('INDEX_LAST_UPDATED') || '';
  st.indexedPhotos = parseInt(getProp_('INDEX_PHOTO_COUNT') || '0', 10);
  return st;
}
function scheduleIndexSyncContinue_(minutes) {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'indexSyncStep') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('indexSyncStep').timeBased().after(Math.max(1, minutes) * 60 * 1000).create();
}
function indexSyncStep() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'indexSyncStep') ScriptApp.deleteTrigger(t);
  });
  // 呼叫 Cloud Run 期間不持 script lock（會擋住上傳寫入），改用租約 stepAt 防止兩個 step 同時跑；
  // 鎖只用來原子地檢查並取得租約。租約超過單次執行上限 6 分鐘就視為上一個 step 已結束或被中斷。
  const lease = withScriptLock_(10000, function () {
    const cur = indexSyncStatus_();
    if (cur.stepAt && Date.now() - new Date(cur.stepAt).getTime() < INDEX_STEP_LEASE_MS) return null;
    cur.stepAt = cur.heartbeatAt = new Date().toISOString();
    saveIndexSync_(cur);
    return cur;
  });
  if (!lease.ok || !lease.value) { scheduleIndexSyncContinue_(1); return; }
  const st = lease.value;
  const start = Date.now();
  const TIME_LIMIT_MS = 4 * 60 * 1000;
  const BATCH = 8;
  const beat = function () { st.heartbeatAt = new Date().toISOString(); saveIndexSync_(st); };
  try {
    const rec = readRecords_();
    const ind = readIndividuals_();
    const desired = {};
    rec.rows.forEach(function (r) {
      if (r.status === STATUS.DONE && r.inIndex && r.fileId && r.side && r.individual) {
        const species = (ind.map[r.individual] && ind.map[r.individual].species) || r.species;
        desired[r.fileId] = { file_id: r.fileId, individual_id: r.individual, side: r.side, species: speciesKey_(species) };
      }
    });
    const manifest = crManifest_();
    const current = manifest.items || {};   // file_id → {individual_id, side, species}
    const removes = Object.keys(current).filter(function (fid) { return !desired[fid]; });
    const adds = Object.keys(desired).filter(function (fid) {
      const c = current[fid];
      return !c || c.individual_id !== desired[fid].individual_id || c.side !== desired[fid].side;
    }).map(function (fid) { return desired[fid]; });
    const speciesUpdates = Object.keys(desired).filter(function (fid) {
      const c = current[fid];
      return c && c.individual_id === desired[fid].individual_id && c.species !== desired[fid].species;
    }).map(function (fid) { return { file_id: fid, species: desired[fid].species }; });

    if (removes.length || speciesUpdates.length) {
      crIndexApply_({ removes: removes, species_updates: speciesUpdates });
      st.removed = (st.removed || 0) + removes.length;
    }
    let i = 0;
    while (i < adds.length && Date.now() - start < TIME_LIMIT_MS) {
      const batch = adds.slice(i, i + BATCH);
      const r = crIndexApply_({ adds: batch });
      st.added = (st.added || 0) + (r.added || 0);
      if (r.failed && r.failed.length) st.error = '部分照片加入失敗：' + r.failed.slice(0, 5).join(', ');
      i += batch.length;
      st.remaining = adds.length - i;
      beat();
    }
    st.remaining = adds.length - i;
    if (st.remaining > 0) {
      delete st.stepAt;
      beat();
      scheduleIndexSyncContinue_(1);
      return;
    }
    const finalManifest = crManifest_();
    setProp_('INDEX_PHOTO_COUNT', String(Object.keys(finalManifest.items || {}).length));
    setProp_('INDEX_LAST_UPDATED', new Date().toISOString());
    st.running = false; st.finishedAt = new Date().toISOString();
    delete st.stepAt;
    saveIndexSync_(st);
  } catch (err) {
    logError_('indexSyncStep', err);
    st.running = false; st.error = String(err && err.message || err);
    delete st.stepAt;
    saveIndexSync_(st);
  }
}
