// バックグラウンド処理
//
// 1. ログイン報酬の受け取り
//   1. 保存したログイン状態を差し込んで公式TOPへ
//   2. Daily Rewards バナー → 受取ボタン（bt-off.png）
//   3. ログインキャンペーン（/event/redslogin）のボタン
//
// 2. ログイン期限の自動更新（30分ごと）
//   期限が近いアカウントは、まずサイトを開いて期限が延びるか試し、
//   延びなければ保存した ID / パスワードで再ログインする。
//   ログイン画面の入力は chrome.debugger で実際の入力として送る
//   （JS の click() では受け付けられない場合があるため）。
//
// どちらの処理も、作業中のタブに chrome.debugger をつないで「表示中」として扱わせ、
// 裏のタブでも描画が止まらないようにしている（keepTabActive）。
//
// 進捗は chrome.storage.local の runState、当日の結果は rewardLog に保存する。

const ORIGIN = "https://www.redstoneonline.jp";
const TOP_URL = ORIGIN + "/";
const SIGNIN_URL = ORIGIN + "/signin/1?returnurl=" + encodeURIComponent(TOP_URL);
const CAMPAIGN_URL = ORIGIN + "/event/redslogin";
const ROULETTE_URL = ORIGIN + "/event/roulette";
const ROULETTE_COIN_WIDTH = 169;
const ROULETTE_START_WIDTH = 155;
const ROULETTE_WAIT = 5000;
const KEY_TYPE = "ace_type";
const KEY_TOKEN = "ace_token";
const SESSION_KEYS = ["ace_mypage"];

// Daily Rewards バナー画像のファイル名の一部
const DAILY_IMAGE_ID = "b65031333d89e6a1317b-ad75-4caa-92a2-b65031333d89";
const DAILY_BUTTON_IMAGE = "bt-off.png";
const CAMPAIGN_BUTTON_WIDTH = 155;
const HOME_BUTTON_WIDTH = 50;

const ACCOUNT_CHANGE_WAIT = 5000;

// ログイン期限の自動更新
const REFRESH_ALARM = "refreshTokens";
const REFRESH_PERIOD_MIN = 30;
const REFRESH_BEFORE = 6 * 3600 * 1000; // 残りがこれを切ったら更新する
const VISIT_RETRY = 2 * 3600 * 1000; // サイトを開いて延長を試す間隔
const LOGIN_FAIL_RETRY = 2 * 3600 * 1000; // 自動ログインに失敗した後、次に試すまでの間隔
const RELOGIN_BEFORE_CLAIM = 10 * 60 * 1000; // 受け取り時、残りがこれ未満なら先に再ログイン

// 自動ログイン
const LOGIN_PAGE_WAIT = 3000;
const LOGIN_TIMEOUT = 45000;
const LOGIN_RETRY_WAITS = [15000, 30000];

let busy = false;
let stopRequested = false;

// ------------------------------------------------------------
// 共通
// ------------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 長めの待機。Service Worker が止まらないよう、途中で拡張機能APIを呼ぶ
async function longSleep(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    await sleep(Math.min(10000, end - Date.now()));
    await chrome.runtime.getPlatformInfo();
  }
}

function todayStr() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function fmtTime(exp) {
  if (!exp) return "不明";
  const d = new Date(exp * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function decodeJwt(token) {
  try {
    let p = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    p += "=".repeat((4 - (p.length % 4)) % 4);
    const bytes = Uint8Array.from(atob(p), (c) => c.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch (e) {
    return null;
  }
}

// 同じアカウントかどうかの判定用キー（popup.js と同じ）
function identityOf(payload) {
  if (!payload) return "";
  const u = payload.user || {};
  const v = u.usn ?? u.id ?? u.uid ?? payload.usn ?? payload.sub ?? "";
  return String(v);
}

function isExpired(acc) {
  return !!acc.exp && acc.exp * 1000 <= Date.now();
}

function timeLeft(acc) {
  return acc.exp ? acc.exp * 1000 - Date.now() : null;
}

async function loadAccounts() {
  const { accounts } = await chrome.storage.local.get("accounts");
  return Array.isArray(accounts) ? accounts : [];
}

// ------------------------------------------------------------
// 自動ログイン用の ID / パスワード
//
// credentials[key] = { id, enc }
//   enc: パスワードを Windows DPAPI で暗号化したもの（native_host/rs_dpapi_host.py）
// 以前の形式 { id, password }（平文）は、補助プログラムが使えるようになった時点で暗号化する。
// 復号したパスワードはログイン操作の間だけ使い、保存しない。
// ------------------------------------------------------------

const NATIVE_HOST = "com.rs_account_switcher.dpapi";

async function nativeCall(msg) {
  try {
    const res = await chrome.runtime.sendNativeMessage(NATIVE_HOST, msg);
    return res || { ok: false, error: "応答がありません" };
  } catch (e) {
    return { ok: false, unavailable: true, error: String(e.message || e) };
  }
}

async function encryptText(text) {
  const res = await nativeCall({ cmd: "encrypt", text });
  if (!res.ok || !res.data) throw new Error(res.unavailable ? "補助プログラムが登録されていません" : "暗号化に失敗しました");
  return res.data;
}

async function loadCredentials() {
  const { credentials } = await chrome.storage.local.get("credentials");
  return credentials && typeof credentials === "object" ? credentials : {};
}

function hasPassword(cred) {
  return !!(cred && cred.id && (cred.enc || cred.password));
}

// ログイン操作に使う平文のパスワードを取り出す
async function getPassword(cred) {
  if (cred.enc) {
    const res = await nativeCall({ cmd: "decrypt", data: cred.enc });
    if (!res.ok) {
      throw new Error(
        res.unavailable
          ? "パスワードを復号できません（補助プログラムが登録されていません）"
          : "パスワードを復号できません（別の Windows ユーザーで保存した可能性があります。ID/PW を設定し直してください）"
      );
    }
    return res.text;
  }
  return cred.password;
}

// 平文で保存されているパスワードを暗号化する
async function migrateCredentials() {
  const credentials = await loadCredentials();
  const legacy = Object.keys(credentials).filter((k) => credentials[k] && credentials[k].password);
  if (legacy.length === 0) return 0;
  for (const k of legacy) {
    let enc;
    try {
      enc = await encryptText(credentials[k].password);
    } catch (e) {
      return -legacy.length; // 補助プログラムが使えない
    }
    credentials[k] = { id: credentials[k].id, enc };
  }
  await chrome.storage.local.set({ credentials });
  return legacy.length;
}

// password が空なら、保存済みのパスワードのまま ID だけ変える
async function saveCredential(key, id, password) {
  const credentials = await loadCredentials();
  const old = credentials[key];
  let enc;
  if (password) enc = await encryptText(password);
  else if (old && old.enc) enc = old.enc;
  else if (old && old.password) enc = await encryptText(old.password);
  else throw new Error("パスワードを入力してください");
  credentials[key] = { id, enc };
  await chrome.storage.local.set({ credentials });
}

async function credentialStatus() {
  const ping = await nativeCall({ cmd: "ping" });
  if (ping.ok) await migrateCredentials();
  const credentials = await loadCredentials();
  const plain = Object.values(credentials).filter((c) => c && c.password).length;
  return { ok: true, host: !!ping.ok, plain };
}

async function loadRefreshState() {
  const { refreshState } = await chrome.storage.local.get("refreshState");
  return refreshState && typeof refreshState === "object" ? refreshState : {};
}

async function patchRefreshState(key, patch) {
  const state = await loadRefreshState();
  state[key] = { ...(state[key] || {}), ...patch };
  await chrome.storage.local.set({ refreshState: state });
}

async function loadRewardLog() {
  const { rewardLog } = await chrome.storage.local.get("rewardLog");
  if (rewardLog && rewardLog.date === todayStr()) return rewardLog;
  return { date: todayStr(), results: {} };
}

async function saveResult(key, result) {
  const log = await loadRewardLog();
  const old = log.results[key] || {};
  // 本日すでにOKだった項目は、今回NGでもOKのまま残す
  const merged = { ...result, at: Date.now() };
  for (const k of ["login", "daily", "campaign", "mapComplete", "roulette"]) merged[k] = !!(result[k] || old[k]);
  log.results[key] = merged;
  await chrome.storage.local.set({ rewardLog: log });
}

async function loadSettings() {
  const { settings } = await chrome.storage.local.get("settings");
  return { rouletteEnabled: false, autoRefresh: true, autoUpdate: false, ...(settings || {}) };
}

function isDoneToday(log, key, settings) {
  const r = log.results[key];
  return !!(r && r.daily && r.campaign && r.mapComplete && (r.roulette || !settings.rouletteEnabled));
}

async function setRunState(patch) {
  const { runState } = await chrome.storage.local.get("runState");
  const next = { ...(runState || {}), ...patch };
  await chrome.storage.local.set({ runState: next });
}

async function log(message) {
  console.log("[RS]", message);
  const { runState } = await chrome.storage.local.get("runState");
  const logs = ((runState && runState.logs) || []).concat(message).slice(-30);
  await setRunState({ logs });
}

// 保存しているアカウントのトークンを差し替える
async function storeToken(key, session) {
  const accounts = await loadAccounts();
  const entry = accounts.find((a) => a.key === key);
  if (!entry) return null;
  const payload = decodeJwt(session.token);
  entry.type = session.type;
  entry.token = session.token;
  entry.exp = payload && payload.exp ? payload.exp : entry.exp;
  entry.savedAt = Date.now();
  await chrome.storage.local.set({ accounts });
  return entry;
}

// ------------------------------------------------------------
// タブ操作
// ------------------------------------------------------------

async function exec(tabId, func, args = []) {
  const [res] = await chrome.scripting.executeScript({ target: { tabId }, func, args });
  return res ? res.result : undefined;
}

async function waitTabComplete(tabId, timeout = 20000) {
  const end = Date.now() + timeout;
  await sleep(400);
  while (Date.now() < end) {
    const tab = await chrome.tabs.get(tabId);
    if (tab.status === "complete") return tab;
    await sleep(300);
  }
  return chrome.tabs.get(tabId);
}

// ------------------------------------------------------------
// 裏のタブでも処理できるようにする
//
// Chrome は裏のタブ（別タブを表示中・ウィンドウが隠れている等）の描画を止める。
// サイトの画像やボタンは画面に映ったときに読み込まれる作りのため、
// そのままだとボタンが出てこず受け取りに失敗する。
// chrome.debugger をつないでフォーカスのエミュレーションを有効にすると、
// タブは表示中として扱われ、裏でも描画が続く。
// ------------------------------------------------------------

const activeTabs = new Set();

chrome.debugger.onDetach.addListener((source) => {
  if (source.tabId !== undefined) activeTabs.delete(source.tabId);
});

// 戻り値: 有効にできたら true（開発者ツールを開いているタブなどでは false）
async function keepTabActive(tabId) {
  if (!activeTabs.has(tabId)) {
    try {
      await chrome.debugger.attach({ tabId }, "1.3");
    } catch (e) {
      if (!/already attached/i.test(String(e.message || e))) return false;
    }
    activeTabs.add(tabId);
  }
  try {
    await cdp(tabId, "Emulation.setFocusEmulationEnabled", { enabled: true });
    await cdp(tabId, "Page.setWebLifecycleState", { state: "active" }).catch(() => {});
    return true;
  } catch (e) {
    return false;
  }
}

async function releaseAllTabs() {
  for (const tabId of [...activeTabs]) {
    activeTabs.delete(tabId);
    try { await chrome.debugger.detach({ tabId }); } catch (e) {}
  }
}

// ------------------------------------------------------------
// メンテナンス
// メンテナンス中は、どのページを開いても /workout に移動させられる。
// 検知したら MaintenanceError を投げ、受け取り・期限の更新を中止する。
// ------------------------------------------------------------

const MAINTENANCE_PATH = "/workout";

class MaintenanceError extends Error {
  constructor() {
    super("メンテナンス中です");
    this.maintenance = true;
  }
}

function isMaintenanceUrl(url) {
  try {
    const u = new URL(url);
    return u.origin === ORIGIN && u.pathname.startsWith(MAINTENANCE_PATH);
  } catch (e) {
    return false;
  }
}

async function throwIfMaintenance(tabId) {
  const tab = await chrome.tabs.get(tabId);
  if (isMaintenanceUrl(tab.url) || isMaintenanceUrl(tab.pendingUrl)) throw new MaintenanceError();
}

async function navigate(tabId, url) {
  await chrome.tabs.update(tabId, { url });
  const tab = await waitTabComplete(tabId);
  if (isMaintenanceUrl(tab.url)) throw new MaintenanceError();
  // ページが切り替わっても表示中の扱いが続くよう、かけ直す
  if (activeTabs.has(tabId)) await keepTabActive(tabId);
  return tab;
}

async function writeSession(tabId, session) {
  await exec(
    tabId,
    (kType, kToken, sessionKeys, s) => {
      if (s) {
        localStorage.setItem(kType, s.type);
        localStorage.setItem(kToken, s.token);
      } else {
        localStorage.removeItem(kType);
        localStorage.removeItem(kToken);
      }
      for (const k of sessionKeys) sessionStorage.removeItem(k);
    },
    [KEY_TYPE, KEY_TOKEN, SESSION_KEYS, session]
  );
}

async function readSession(tabId) {
  return exec(
    tabId,
    (kType, kToken) => ({ type: localStorage.getItem(kType), token: localStorage.getItem(kToken) }),
    [KEY_TYPE, KEY_TOKEN]
  );
}

// サイト側でトークンが更新されていたら保存内容に反映する
async function syncToken(tabId, key) {
  const cur = await readSession(tabId);
  if (!cur || !cur.token) return;
  const id = identityOf(decodeJwt(cur.token));
  if (id && id !== key) return;
  const accounts = await loadAccounts();
  const entry = accounts.find((a) => a.key === key);
  if (entry && entry.token !== cur.token) await storeToken(key, cur);
}

// ------------------------------------------------------------
// ページ内で実行するクリック処理
// （executeScript に渡すため、各関数は自己完結させる）
// ------------------------------------------------------------

// v-responsive__content（指定幅）を探し、クリック可能な親要素をクリック
function pageClickResponsive(width, timeout) {
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
  };
  const clickable = (start) => {
    for (let el = start; el; el = el.parentElement) {
      const cls = typeof el.className === "string" ? el.className : "";
      if (
        el.tagName === "BUTTON" || el.tagName === "A" ||
        el.getAttribute("role") === "button" || el.getAttribute("onclick") ||
        el.getAttribute("href") || getComputedStyle(el).cursor === "pointer" ||
        cls.includes("touch-on") || cls.includes("v-btn")
      ) return el;
    }
    return start;
  };
  return new Promise((resolve) => {
    const end = Date.now() + timeout;
    const tick = () => {
      const target = [...document.querySelectorAll("div.v-responsive__content")].find(
        (el) => (el.getAttribute("style") || "").includes(`width: ${width}px`) && visible(el)
      );
      if (target) {
        const el = clickable(target);
        el.scrollIntoView({ block: "center" });
        el.click();
        return resolve(true);
      }
      if (Date.now() > end) return resolve(false);
      setTimeout(tick, 250);
    };
    tick();
  });
}

function pageClickDailyImage(imageId, timeout) {
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  return new Promise((resolve) => {
    const end = Date.now() + timeout;
    const tick = () => {
      const img = [...document.images].find((i) => (i.src || "").includes(imageId) && visible(i));
      if (img) {
        img.scrollIntoView({ block: "center" });
        img.click();
        return resolve(true);
      }
      if (Date.now() > end) return resolve(false);
      setTimeout(tick, 250);
    };
    tick();
  });
}

function pageClickDailyButton(imageName, timeout) {
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  return new Promise((resolve) => {
    const end = Date.now() + timeout;
    const tick = () => {
      let target = null;
      for (const el of document.querySelectorAll("*")) {
        const inline = (el.getAttribute("style") || "").toLowerCase();
        if ((inline.includes(imageName) || (getComputedStyle(el).backgroundImage || "").includes(imageName)) && visible(el)) {
          target = el;
          break;
        }
      }
      if (target) {
        target.click();
        return resolve(true);
      }
      if (Date.now() > end) return resolve(false);
      setTimeout(tick, 300);
    };
    tick();
  });
}

// ログインキャンペーンの各マップのコンプリート報酬
//
// ページの仕様（vue-vue-event-redslogin-index-vue.js より）
//   - タブ「第N のマップ」を開くと、下の .complete-wrap .icon（2つ）が
//     そのマップのコンプリート報酬の受取ボタンになる
//   - マップ内の7日分（.days-wrap .item）を受け取ると、画像が premium_item_* に変わる
//   - コンプリート報酬を受け取ると、アイコンの画像が premium_item_* に変わる
// 戻り値: [{ chapter, state: "received" | "claimed" | "clicked" | "notyet" | "notfound", days }]
async function pageClaimMapComplete() {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const bgOf = (el) => {
    const img = el && el.querySelector(".v-image__image");
    return img ? getComputedStyle(img).backgroundImage || "" : "";
  };
  const isPremium = (el) => bgOf(el).includes("premium_item");

  const closeDialogs = () => {
    const matches = [...document.querySelectorAll(".v-dialog--active *")].filter(
      (e) => (e.textContent || "").trim() === "閉じる" && visible(e)
    );
    const leaf = matches.find((e) => !matches.some((m) => m !== e && e.contains(m)));
    if (leaf) {
      (leaf.closest("button, .v-btn, [role=button]") || leaf).click();
      return true;
    }
    return false;
  };

  // 画像の読み込み待ち
  const waitImages = async (selector, timeout = 4000) => {
    const end = Date.now() + timeout;
    let els = [];
    while (Date.now() < end) {
      els = [...document.querySelectorAll(selector)].filter(visible);
      if (els.length && els.every((e) => bgOf(e))) break;
      await sleep(200);
    }
    return els;
  };

  const out = [];
  closeDialogs();
  await sleep(500);

  const tabs = [...document.querySelectorAll(".tab-wrap .v-tab")];
  if (tabs.length === 0) return [{ chapter: 0, state: "notfound", days: 0 }];

  for (let i = 0; i < tabs.length; i++) {
    const chapter = i + 1;
    tabs[i].click();
    await sleep(800);

    const icons = await waitImages(".complete-wrap .icon");
    if (icons.length === 0) {
      out.push({ chapter, state: "notfound", days: 0 });
      continue;
    }
    if (icons.some(isPremium)) {
      out.push({ chapter, state: "received", days: 7 });
      continue;
    }

    const days = await waitImages(".days-wrap .item");
    const got = days.filter(isPremium).length;
    if (days.length !== 7 || got < 7) {
      out.push({ chapter, state: "notyet", days: got });
      continue;
    }

    icons[0].click();
    await sleep(2500);
    const after = await waitImages(".complete-wrap .icon", 2000);
    out.push({ chapter, state: after.some(isPremium) ? "claimed" : "clicked", days: got });
    closeDialogs();
    await sleep(800);
  }

  closeDialogs();
  return out;
}

// 「閉じる」ボタン（ルーレットのコイン獲得後のポップアップ）
function pageClickClose(timeout) {
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  return new Promise((resolve) => {
    const end = Date.now() + timeout;
    const tick = () => {
      const el = [...document.querySelectorAll("span, button")].find(
        (e) => (e.textContent || "").trim() === "閉じる" && visible(e)
      );
      if (el) {
        (el.closest("button") || el).click();
        return resolve(true);
      }
      if (Date.now() > end) return resolve(false);
      setTimeout(tick, 250);
    };
    tick();
  });
}

// ログイン画面の入力欄・ボタンを探して操作する
// part: "id" | "password" | "button"
// action:
//   "focus"  入力欄にフォーカスし、中身を空にする（自動入力の値も消す）→ true
//   "length" 入力欄の文字数
//   "set"    入力欄に arg を直接設定する（実際の入力が反映されなかったときの予備）→ 文字数
//   "arm"    ボタンが実際に押されたかの記録を始める → { x, y, enabled }（画面上の中心座標）
//   "hit"    "arm" 以降にボタンが実際の操作で押されたか → true / false
//   "press"  ボタンにフォーカスする（キーボードで押すため）→ true
// 要素が見つからなければ null
function pageLogin(part, action, arg, timeout) {
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
  };
  // 読み込み中の overlay が出ている間は待つ（timeout の半分を過ぎたら無視）
  const overlayActive = () =>
    [...document.querySelectorAll(".v-overlay--active .v-overlay__scrim")].some(visible);

  const find = () => {
    const pw = [...document.querySelectorAll('input[type="password"]')].find(visible);
    if (!pw) return null;
    if (part === "password") return pw;
    if (part === "id") {
      const known = document.querySelector("#input-106");
      if (known && known !== pw && visible(known)) return known;
      const inputs = [...document.querySelectorAll("input")].filter(
        (i) => visible(i) && ["", "text", "email", "tel"].includes((i.getAttribute("type") || "").toLowerCase())
      );
      const before = inputs.filter((i) => i.compareDocumentPosition(pw) & Node.DOCUMENT_POSITION_FOLLOWING);
      return before[before.length - 1] || inputs[0] || null;
    }
    // パスワード欄を含むまとまりの中にある「ログイン」ボタン（ヘッダーのボタンと区別するため）
    for (let box = pw.parentElement; box; box = box.parentElement) {
      const btn = [...box.querySelectorAll("button")].find(
        (b) => visible(b) && (b.textContent || "").trim() === "ログイン"
      );
      if (btn) return btn;
    }
    return null;
  };

  const setValue = (el, v) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, v);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  };

  const run = (el) => {
    switch (action) {
      case "focus":
        el.scrollIntoView({ block: "center", inline: "center" });
        el.focus();
        if (el.select) el.select();
        if (el.value) setValue(el, "");
        return true;
      case "length":
        return (el.value || "").length;
      case "set":
        el.focus();
        setValue(el, String(arg));
        return el.value.length;
      case "arm": {
        window.__rsLoginHit = false;
        if (!el.__rsLoginArmed) {
          el.__rsLoginArmed = true;
          for (const type of ["pointerdown", "mousedown", "click"]) {
            el.addEventListener(type, (e) => { if (e.isTrusted) window.__rsLoginHit = true; }, true);
          }
        }
        el.scrollIntoView({ block: "center", inline: "center" });
        const r = el.getBoundingClientRect();
        const enabled = !el.disabled && !el.classList.contains("v-btn--disabled");
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, enabled };
      }
      case "hit":
        return !!window.__rsLoginHit;
      case "press":
        el.focus();
        return document.activeElement === el;
    }
    return null;
  };

  return new Promise((resolve) => {
    const start = Date.now();
    const tick = () => {
      const waitOverlay = Date.now() - start < timeout / 2 && overlayActive();
      const el = waitOverlay ? null : find();
      if (el) return resolve(run(el));
      if (Date.now() - start > timeout) return resolve(null);
      setTimeout(tick, 250);
    };
    tick();
  });
}

// ログインに失敗したときの手がかりを集める（ID・パスワードの値そのものは含めない）
function pageLoginDiagnose(idLen, pwLen) {
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
  };
  const out = [];
  const pw = [...document.querySelectorAll('input[type="password"]')].find(visible);
  const texts = [...document.querySelectorAll("input")].filter(
    (i) => visible(i) && ["", "text", "email", "tel"].includes((i.getAttribute("type") || "").toLowerCase())
  );
  out.push(`入力欄: テキスト${texts.length}個 / パスワード${pw ? "あり" : "なし"}`);
  if (texts.length) out.push(`ID欄: ${texts.some((i) => i.value.length === idLen) ? "入力済み" : "未入力または不一致"}`);
  if (pw) out.push(`パスワード欄: ${pw.value.length === pwLen ? "入力済み" : "未入力または不一致"}`);
  const boxes = [...document.querySelectorAll('input[type="checkbox"]')].filter((c) => !c.checked);
  if (boxes.length) out.push(`未チェックのチェックボックス${boxes.length}個`);
  if (document.querySelector('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="turnstile"], .g-recaptcha, [class*="captcha"]')) {
    out.push("CAPTCHA あり");
  }
  const msgs = [...document.querySelectorAll(".v-messages__message, .error--text, .v-alert, [role=alert]")]
    .filter(visible)
    .map((e) => (e.textContent || "").trim())
    .filter((t) => t && t.length < 80);
  if (msgs.length) out.push(`画面のメッセージ: ${[...new Set(msgs)].slice(0, 3).join(" / ")}`);
  out.push(`表示倍率: ${Math.round(window.devicePixelRatio * 100)}%`);
  return out.join("、");
}

// ------------------------------------------------------------
// 公式TOPへ移動（イベントページへ強制遷移された場合も対応）
// 戻り値: 作業に使うタブID（ホームボタンで新規タブが開いた場合は変わる）
// ------------------------------------------------------------

async function goToTop(tabId) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const tab = await navigate(tabId, TOP_URL);
    await sleep(1500);
    const url = (await chrome.tabs.get(tabId)).url || tab.url;
    if (isMaintenanceUrl(url)) throw new MaintenanceError();
    if (url === TOP_URL) return tabId;

    if (url.startsWith(ORIGIN + "/event/")) {
      await log("イベントページへ移動されたため、ホームボタンを押します");
      const before = new Set((await chrome.tabs.query({})).map((t) => t.id));
      await exec(tabId, pageClickResponsive, [HOME_BUTTON_WIDTH, 8000]);
      await sleep(3000);

      const created = (await chrome.tabs.query({})).find((t) => !before.has(t.id));
      if (created) {
        await waitTabComplete(created.id);
        const newUrl = (await chrome.tabs.get(created.id)).url;
        if (newUrl === TOP_URL) {
          if (activeTabs.has(tabId)) await keepTabActive(created.id);
          const wasActive = (await chrome.tabs.get(tabId)).active;
          try { await chrome.tabs.remove(tabId); } catch (e) {}
          if (wasActive) await chrome.tabs.update(created.id, { active: true });
          return created.id;
        }
        try { await chrome.tabs.remove(created.id); } catch (e) {}
      } else if ((await chrome.tabs.get(tabId)).url === TOP_URL) {
        return tabId;
      }
    }
    await sleep(1000);
  }
  throw new Error("公式TOPへ移動できませんでした");
}

// ------------------------------------------------------------
// 自動ログイン（ID / パスワード）
// ------------------------------------------------------------

function cdp(tabId, method, params = {}) {
  return chrome.debugger.sendCommand({ tabId }, method, params);
}

async function cdpClick(tabId, x, y) {
  await cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await sleep(150);
  await cdp(tabId, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
  await sleep(80);
  await cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
}

async function cdpTab(tabId) {
  const key = { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 };
  await cdp(tabId, "Input.dispatchKeyEvent", { type: "keyDown", ...key });
  await cdp(tabId, "Input.dispatchKeyEvent", { type: "keyUp", ...key });
}

async function cdpEnter(tabId) {
  const key = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
  await cdp(tabId, "Input.dispatchKeyEvent", { type: "keyDown", text: "\r", unmodifiedText: "\r", ...key });
  await cdp(tabId, "Input.dispatchKeyEvent", { type: "keyUp", ...key });
}

async function loginDiagnose(tabId, cred) {
  try {
    const d = await exec(tabId, pageLoginDiagnose, [cred.id.length, cred.password.length]);
    return d ? `（${d}）` : "";
  } catch (e) {
    return "";
  }
}

// 1回分のログイン操作
// 戻り値: { ok, session?, note?, fatal? }
async function loginOnce(tabId, cred) {
  // ログインで発行されたトークンかどうかを、発行時刻（iat）で見分けるための基準
  // （PC の時計のずれを見込んで5分の余裕をとる）
  const freshAfter = Math.floor(Date.now() / 1000) - 300;
  let staleSeen = false;

  // ログイン中だとログイン画面が開けないため、先にログアウト状態にする
  await writeSession(tabId, null);
  await navigate(tabId, SIGNIN_URL);
  await sleep(LOGIN_PAGE_WAIT);
  await throwIfMaintenance(tabId);

  // 入力の送信に chrome.debugger を使う（処理の最後に releaseAllTabs で切り離す）
  if (!(await keepTabActive(tabId))) {
    return { ok: false, fatal: true, note: "入力の準備に失敗しました（このタブの開発者ツールを閉じてください）" };
  }
  try {
    // 入力欄へは画面の座標をクリックせず、JS でフォーカスしてから実際の入力として送る。
    // （ブラウザの拡大率が 100% 以外だと座標がずれ、入力欄に入らないことがあるため）
    const fields = [
      ["id", cred.id, "ID", 15000],
      ["password", cred.password, "パスワード", 5000],
    ];
    for (const [part, text, name, timeout] of fields) {
      const focused = await exec(tabId, pageLogin, [part, "focus", null, timeout]);
      if (!focused) return { ok: false, note: `${name}入力欄が見つかりません${await loginDiagnose(tabId, cred)}` };
      await sleep(200);
      await cdp(tabId, "Input.insertText", { text });
      await sleep(400);
      // 入力が反映されなかった・ブラウザの自動入力と混ざった場合は、直接設定する
      const len = await exec(tabId, pageLogin, [part, "length", null, 3000]);
      if (len !== text.length) {
        await log(`  ${name}の入力が反映されなかったため、直接設定します`);
        await exec(tabId, pageLogin, [part, "set", text, 3000]);
        await sleep(300);
      }
    }
    await cdpTab(tabId);
    await sleep(800);

    let btn = null;
    const end = Date.now() + 10000;
    while (Date.now() < end) {
      btn = await exec(tabId, pageLogin, ["button", "arm", null, 3000]);
      if (btn && btn.enabled) break;
      await sleep(500);
    }
    if (!btn) return { ok: false, note: `ログインボタンが見つかりません${await loginDiagnose(tabId, cred)}` };
    if (!btn.enabled) {
      return { ok: false, note: `ログインボタンが押せる状態になりません${await loginDiagnose(tabId, cred)}` };
    }

    await cdpClick(tabId, btn.x, btn.y);
    await sleep(500);
    // クリック位置がずれてボタンに当たらなかった場合は、キーボード（Enter）で押す
    // （画面が切り替わった後は null が返るので、押せたものとして扱う）
    const hit = await exec(tabId, pageLogin, ["button", "hit", null, 1000]).catch(() => null);
    if (hit === false) {
      await log("  クリック位置がずれたため、キーボードでログインボタンを押します");
      if (await exec(tabId, pageLogin, ["button", "press", null, 2000])) await cdpEnter(tabId);
    }
  } catch (e) {
    if (e.maintenance) throw e;
    return { ok: false, note: String(e.message || e) };
  }

  // ログイン画面から移動し、トークンが入るまで待つ
  const end = Date.now() + LOGIN_TIMEOUT;
  while (Date.now() < end) {
    await sleep(1000);
    let tab;
    try {
      tab = await chrome.tabs.get(tabId);
    } catch (e) {
      return { ok: false, fatal: true, note: "タブが閉じられました" };
    }
    if (isMaintenanceUrl(tab.url)) throw new MaintenanceError();
    if (tab.url && !tab.url.includes("/signin")) {
      await waitTabComplete(tabId).catch(() => {});
      const s = await readSession(tabId).catch(() => null);
      if (s && s.token && s.type) {
        // ログイン状態は同じサイトのタブ同士で共有されるため、
        // 別のタブ（別アカウントでログイン中の公式サイト）が書き戻したトークンを読むことがある。
        // 今回のログインより前に発行されたトークンは、それとみなして読み飛ばす。
        const payload = decodeJwt(s.token);
        if (payload && payload.iat && payload.iat < freshAfter) {
          staleSeen = true;
          continue;
        }
        return { ok: true, session: s };
      }
    }
  }
  if (staleSeen) {
    return {
      ok: false,
      fatal: true,
      note: "公式サイトを開いている別のタブが、ログイン状態を書き戻しています。公式サイトの他のタブを閉じてから試してください",
    };
  }
  return {
    ok: false,
    note: `ログイン後の画面に移りませんでした（ID/パスワード違い、またはサーバー混雑）${await loginDiagnose(tabId, cred)}`,
  };
}

// 表示名の初期値（popup.js と同じ）
function defaultLabel(payload) {
  if (!payload) return "";
  const u = payload.user || {};
  return String(u.id ?? u.uid ?? u.nick ?? u.name ?? u.usn ?? payload.sub ?? "");
}

// 保存した ID / パスワードでログインし、トークンを保存し直す
// 成功するとタブはそのアカウントでログインした状態になる
async function loginWithCredentials(tabId, acc, saved) {
  let cred;
  try {
    cred = { id: saved.id, password: await getPassword(saved) };
  } catch (e) {
    return { ok: false, note: String(e.message || e) };
  }
  // 公式サイトを開いている別のタブがあると、ログイン状態を書き戻されることがある
  const others = (await chrome.tabs.query({ url: `${ORIGIN}/*` })).filter((t) => t.id !== tabId);
  if (others.length) {
    await log(`  注意: 公式サイトを開いている別のタブが${others.length}個あります。うまくいかない場合は閉じてから試してください`);
  }

  let last = "";
  for (let attempt = 0; attempt <= LOGIN_RETRY_WAITS.length; attempt++) {
    if (stopRequested) return { ok: false, note: "中止しました" };
    if (attempt > 0) {
      const wait = LOGIN_RETRY_WAITS[attempt - 1];
      await log(`  ${wait / 1000}秒待って再試行します`);
      await longSleep(wait);
    }
    const r = await loginOnce(tabId, cred);
    if (r.ok) {
      const payload = decodeJwt(r.session.token);
      const id = identityOf(payload);
      if (id && id !== acc.key) {
        // どのアカウントになったかを示す。保存済みのアカウントなら、そのトークンは有効なので保存しておく
        const other = (await loadAccounts()).find((a) => a.key === id);
        if (other) await storeToken(other.key, r.session);
        const who = other ? `保存済みの「${other.label}」` : `保存していないアカウント（${defaultLabel(payload) || id}）`;
        return {
          ok: false,
          note:
            `「${acc.label}」に設定した ID/パスワードでログインしたところ、${who}になりました。` +
            `「${acc.label}」の ID/PW の設定が、そのアカウントのものになっていないか確認してください`,
        };
      }
      const entry = await storeToken(acc.key, r.session);
      return { ok: true, exp: entry && entry.exp };
    }
    last = r.note;
    await log(`  自動ログイン失敗: ${r.note}`);
    if (r.fatal) break;
  }
  return { ok: false, note: "自動ログインに失敗しました: " + last };
}

// ------------------------------------------------------------
// 1アカウント分の受け取り
// ------------------------------------------------------------

// prev: 本日の前回結果（一括受取時のみ）。OK済みの項目はスキップする
async function claimForAccount(tabId, acc, settings, prev = null) {
  const result = { login: false, daily: false, campaign: false, mapComplete: false, roulette: false, note: "" };
  const notes = [];
  const saved = (await loadCredentials())[acc.key];
  const cred = hasPassword(saved) ? saved : null;

  let relogged = false;
  const relogin = async (reason) => {
    await log(`  ${reason}ため、ID/パスワードで再ログインします`);
    relogged = true;
    const r = await loginWithCredentials(tabId, acc, cred);
    if (r.ok) await log(`  再ログインしました（期限: ${fmtTime(r.exp)}）`);
    else result.note = r.note;
    return r.ok;
  };

  const left = timeLeft(acc);
  if (cred && left !== null && left < RELOGIN_BEFORE_CLAIM) {
    // 再ログインに成功すると、そのアカウントのログイン状態になっている
    if (!(await relogin(isExpired(acc) ? "ログイン期限が切れている" : "ログイン期限が近い"))) {
      return { tabId, result };
    }
  } else if (isExpired(acc)) {
    result.note = "ログイン期限切れ（ID/パスワードを設定すると自動で再ログインします）";
    return { tabId, result };
  } else {
    await writeSession(tabId, { type: acc.type, token: acc.token });
  }
  tabId = await goToTop(tabId);

  // サイト側でトークンが破棄されていればログアウト状態になっている
  let cur = await readSession(tabId);
  if ((!cur || !cur.token) && cred && !relogged) {
    if (!(await relogin("ログイン状態が無効だった"))) return { tabId, result };
    tabId = await goToTop(tabId);
    cur = await readSession(tabId);
  }
  if (!cur || !cur.token) {
    result.note = result.note || "ログイン状態が無効でした（再ログインして保存し直してください）";
    return { tabId, result };
  }
  result.login = true;
  await sleep(1500);

  // ---- Daily Rewards ----
  if (prev && prev.daily) {
    result.daily = true;
    await log("  Daily Rewards: 受取済みのためスキップ");
  } else {
    let found = await exec(tabId, pageClickDailyImage, [DAILY_IMAGE_ID, 8000]);
    if (!found && !stopRequested) {
      await log("Daily Rewards バナーが見つからないため、TOPを開き直します");
      tabId = await goToTop(tabId);
      await sleep(1500);
      found = await exec(tabId, pageClickDailyImage, [DAILY_IMAGE_ID, 8000]);
    }
    if (found) {
      await sleep(800);
      result.daily = !!(await exec(tabId, pageClickDailyButton, [DAILY_BUTTON_IMAGE, 6000]));
      if (!result.daily) notes.push("Daily Rewards の受取ボタンが見つかりません");
      await sleep(1000);
    } else {
      notes.push("Daily Rewards バナーが見つかりません");
    }
    await log(`  Daily Rewards: ${result.daily ? "OK" : "NG"}`);
  }

  // ---- ログインキャンペーン（毎日の Click ＋ 各マップのコンプリート報酬） ----
  const campaignDone = !!(prev && prev.campaign);
  const mapDone = !!(prev && prev.mapComplete);
  if (campaignDone && mapDone) {
    result.campaign = true;
    result.mapComplete = true;
    await log("  ログインキャンペーン: 受取済みのためスキップ");
  } else if (!stopRequested) {
    await navigate(tabId, CAMPAIGN_URL);
    await sleep(2000);

    if (campaignDone) {
      result.campaign = true;
      await log("  ログインキャンペーン: 受取済みのためスキップ");
    } else {
      result.campaign = !!(await exec(tabId, pageClickResponsive, [CAMPAIGN_BUTTON_WIDTH, 8000]));
      if (!result.campaign) notes.push("キャンペーンのボタンが見つかりません");
      await sleep(2000);
      await log(`  ログインキャンペーン: ${result.campaign ? "OK" : "NG"}`);
    }

    // 毎日の受取で7日目に達した直後にも受け取れるよう、Click の後で確認する
    const maps = (await exec(tabId, pageClaimMapComplete, [])) || [];
    const label = {
      received: "受取済み",
      claimed: "受け取りました",
      clicked: "受取ボタンを押しました（受け取れたか未確認）",
      notyet: "未達成",
      notfound: "見つかりません",
    };
    for (const m of maps) {
      const days = m.state === "notyet" ? `（${m.days}/7日）` : "";
      await log(`  第${m.chapter}のマップ コンプリート報酬: ${label[m.state] || m.state}${days}`);
    }
    result.mapComplete = maps.length > 0 && maps.every((m) => ["received", "claimed", "notyet"].includes(m.state));
    if (!result.mapComplete) notes.push("マップのコンプリート報酬を確認できませんでした");
  }

  // ---- ルーレット ----
  if (!settings.rouletteEnabled) {
    result.roulette = !!(prev && prev.roulette);
  } else if (prev && prev.roulette) {
    result.roulette = true;
    await log("  ルーレット: 受取済みのためスキップ");
  } else if (!stopRequested) {
    await navigate(tabId, ROULETTE_URL);
    await sleep(2000);

    // 本日のコイン獲得（獲得済みならボタンが無いこともあるので失敗扱いにしない）
    const coin = await exec(tabId, pageClickResponsive, [ROULETTE_COIN_WIDTH, 5000]);
    await log(`  本日のコイン獲得: ${coin ? "OK" : "ボタンなし"}`);
    await sleep(1000);
    await exec(tabId, pageClickClose, [5000]);
    await sleep(1000);

    result.roulette = !!(await exec(tabId, pageClickResponsive, [ROULETTE_START_WIDTH, 8000]));
    if (result.roulette) await sleep(ROULETTE_WAIT);
    else notes.push("ルーレットスタートが見つかりません");
    await log(`  ルーレット: ${result.roulette ? "OK" : "NG"}`);
  }

  result.note = notes.join(" / ");
  await syncToken(tabId, acc.key);
  return { tabId, result };
}

// ------------------------------------------------------------
// ログイン報酬の受け取り
// ------------------------------------------------------------

async function run(tabId, keys, { skipDone }) {
  busy = true;
  stopRequested = false;
  await chrome.storage.local.set({
    runState: { running: true, mode: "claim", current: "", progress: "", logs: [], startedAt: Date.now() },
  });

  const original = await readSession(tabId).catch(() => null);

  try {
    if (!(await keepTabActive(tabId))) {
      await log("注意: 裏で処理するための準備に失敗しました。このタブを表示したままにしてください（開発者ツールを開いている場合は閉じてください）");
    }
    const all = await loadAccounts();
    const settings = await loadSettings();
    let targets = all.filter((a) => keys.includes(a.key));
    await log(`ルーレット: ${settings.rouletteEnabled ? "On" : "Off"}`);

    if (skipDone) {
      const rlog = await loadRewardLog();
      const skipped = targets.filter((a) => isDoneToday(rlog, a.key, settings));
      targets = targets.filter((a) => !isDoneToday(rlog, a.key, settings));
      if (skipped.length) await log(`本日受取済みのためスキップ: ${skipped.map((a) => a.label).join(", ")}`);
    }

    if (targets.length === 0) {
      await log("受け取り対象のアカウントはありません");
    }

    for (let i = 0; i < targets.length; i++) {
      if (stopRequested) {
        await log("中止しました");
        break;
      }
      const acc = targets[i];
      await setRunState({ current: acc.label, progress: `${i + 1}/${targets.length}` });
      await log(`[${i + 1}/${targets.length}] ${acc.label}`);

      let result;
      try {
        const prev = skipDone ? (await loadRewardLog()).results[acc.key] || null : null;
        const r = await claimForAccount(tabId, acc, settings, prev);
        tabId = r.tabId;
        result = r.result;
      } catch (e) {
        if (e.maintenance) {
          await log("メンテナンス中のため、受け取りを中止しました");
          break;
        }
        result = { login: false, daily: false, campaign: false, note: String(e.message || e) };
      }
      if (result.note) await log(`  ${result.note}`);
      await saveResult(acc.key, result);

      if (i < targets.length - 1 && !stopRequested) await sleep(ACCOUNT_CHANGE_WAIT);
    }
  } catch (e) {
    await log("エラー: " + (e.message || e));
  } finally {
    // 開始前にログインしていたアカウントに戻す
    try {
      await writeSession(tabId, original && original.token ? original : null);
      await navigate(tabId, TOP_URL);
    } catch (e) {}
    await releaseAllTabs();
    busy = false;
    await setRunState({ running: false, current: "", progress: "", finishedAt: Date.now() });
    await log("完了しました");
  }
}

// ------------------------------------------------------------
// ログイン期限の自動更新
// ------------------------------------------------------------

// manual: ポップアップの「期限を今すぐ更新」から実行した場合 true
async function refreshTokens({ manual }) {
  if (busy) return { ok: false, error: "実行中です" };
  const settings = await loadSettings();
  if (!manual && !settings.autoRefresh) return { ok: true };

  await migrateCredentials();
  const accounts = await loadAccounts();
  const creds = await loadCredentials();
  const state = await loadRefreshState();
  const now = Date.now();

  const plan = [];
  for (const acc of accounts) {
    const left = timeLeft(acc);
    if (left === null || left >= REFRESH_BEFORE) continue;
    const st = state[acc.key] || {};
    const cred = creds[acc.key];
    const visit = left > 0 && (manual || now - (st.visitAt || 0) >= VISIT_RETRY);
    const login = hasPassword(cred) && (manual || now - (st.loginFailAt || 0) >= LOGIN_FAIL_RETRY);
    if (visit || login || manual) plan.push({ acc, cred: login ? cred : null, visit, hasCred: hasPassword(cred) });
  }

  if (plan.length === 0) {
    if (manual) {
      await chrome.storage.local.set({
        runState: { running: false, mode: "refresh", logs: ["期限の更新が必要なアカウントはありません"] },
      });
    }
    return { ok: true };
  }

  busy = true;
  stopRequested = false;

  // 作業用のタブで公式TOPを開き、メンテナンス中なら何もせずに終わる
  let tabId = null;
  try {
    const tab = await chrome.tabs.create({ url: TOP_URL, active: false });
    tabId = tab.id;
    await waitTabComplete(tabId);
    await sleep(1500);
    await throwIfMaintenance(tabId);
  } catch (e) {
    if (tabId !== null) {
      try { await chrome.tabs.remove(tabId); } catch (e2) {}
    }
    busy = false;
    if (!e.maintenance) throw e;
    console.log("[RS] メンテナンス中のため、期限の更新を見送りました");
    if (manual) {
      await chrome.storage.local.set({
        runState: { running: false, mode: "refresh", logs: ["メンテナンス中のため、期限の更新は行いませんでした"] },
      });
    }
    return { ok: true, maintenance: true };
  }

  await chrome.storage.local.set({
    runState: { running: true, mode: "refresh", current: "", progress: "", logs: [], startedAt: Date.now() },
  });

  let original = null;
  let maintenance = false;
  try {
    if (!(await keepTabActive(tabId))) {
      await log("注意: 裏で処理するための準備に失敗しました");
    }
    original = await readSession(tabId).catch(() => null);

    for (let i = 0; i < plan.length; i++) {
      if (stopRequested) {
        await log("中止しました");
        break;
      }
      const { acc, cred, visit, hasCred } = plan[i];
      await setRunState({ current: acc.label, progress: `${i + 1}/${plan.length}` });
      await log(`[${i + 1}/${plan.length}] ${acc.label}（期限: ${fmtTime(acc.exp)}）`);

      try {
        // 1. サイトを開いて期限が延びるか試す
        if (visit) {
          await writeSession(tabId, { type: acc.type, token: acc.token });
          tabId = await goToTop(tabId);
          await sleep(3000);
          const cur = await readSession(tabId);
          const payload = cur && cur.token ? decodeJwt(cur.token) : null;
          const id = identityOf(payload);
          await patchRefreshState(acc.key, { visitAt: Date.now() });
          if (payload && payload.exp && payload.exp > (acc.exp || 0) + 60 && (!id || id === acc.key)) {
            await storeToken(acc.key, cur);
            await log(`  サイトを開いたら期限が延びました（新しい期限: ${fmtTime(payload.exp)}）`);
            continue;
          }
          await log("  サイトを開いても期限は延びませんでした");
        }

        // 2. ID / パスワードで再ログイン
        if (cred) {
          await log("  ID/パスワードで再ログインします");
          const r = await loginWithCredentials(tabId, acc, cred);
          if (r.ok) {
            await patchRefreshState(acc.key, { loginFailAt: 0 });
            await log(`  再ログインしました（新しい期限: ${fmtTime(r.exp)}）`);
          } else {
            await patchRefreshState(acc.key, { loginFailAt: Date.now() });
            await log(`  ${r.note}`);
          }
        } else if (!hasCred) {
          await log("  ID/パスワードが未設定のため、再ログインできません");
        }
      } catch (e) {
        // メンテナンスは失敗として記録しない（次回の自動ログインを遅らせないため）
        if (e.maintenance) {
          maintenance = true;
          await log("  メンテナンスが始まったため、期限の更新を中止します");
          break;
        }
        await log("  エラー: " + (e.message || e));
      }
      if (i < plan.length - 1 && !stopRequested) await sleep(ACCOUNT_CHANGE_WAIT);
    }
  } catch (e) {
    await log("エラー: " + (e.message || e));
  } finally {
    // 開始前のログイン状態に戻して、作業用のタブを閉じる
    // （メンテナンス画面でも同じサイトの localStorage なので書き戻せる）
    if (tabId !== null) {
      try { await writeSession(tabId, original && original.token ? original : null); } catch (e) {}
      try { await chrome.tabs.remove(tabId); } catch (e) {}
    }
    await releaseAllTabs();
    busy = false;
    await setRunState({ running: false, current: "", progress: "", finishedAt: Date.now() });
    await log("完了しました");
  }
  return { ok: true, maintenance };
}

// ------------------------------------------------------------
// 拡張機能の更新（GitHub の最新版を取り込む）
//
// 新しいバージョンがあるかは GitHub の manifest.json の version で判断する。
// 拡張機能は自分のフォルダを書き換えられないため、ダウンロードと上書きは
// 補助プログラム（native_host/rs_dpapi_host.py）が行い、その後 chrome.runtime.reload() で読み込み直す。
// ------------------------------------------------------------

const REPO = "kakaoinu/rs_account_switcher";
const REPO_BRANCH = "main";
const REPO_URL = `https://github.com/${REPO}`;
const UPDATE_ALARM = "checkUpdate";
const UPDATE_PERIOD_MIN = 6 * 60;

function compareVersion(a, b) {
  const pa = String(a).split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  return 0;
}

async function checkForUpdate() {
  const current = chrome.runtime.getManifest().version;
  const url = `https://raw.githubusercontent.com/${REPO}/${REPO_BRANCH}/manifest.json?t=${Date.now()}`;
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) throw new Error(`GitHub から最新版の情報を取得できませんでした（${res.status}）`);
  const latest = (await res.json()).version;
  if (!latest) throw new Error("GitHub の manifest.json にバージョンがありません");
  const info = { current, latest, available: compareVersion(latest, current) > 0, checkedAt: Date.now(), error: "" };
  await chrome.storage.local.set({ updateInfo: info });
  return info;
}

// 新しいバージョンがあれば取り込み、拡張機能を読み込み直す
async function applyUpdate() {
  if (busy) {
    return { ok: false, error: "受け取り・期限の更新の実行中は更新できません。終わってからもう一度試してください" };
  }
  const info = await checkForUpdate();
  if (!info.available) return { ok: true, updated: false, message: `最新版です（v${info.current}）` };

  busy = true;
  try {
    const res = await nativeCall({ cmd: "update", repo: REPO, branch: REPO_BRANCH });
    if (!res.ok) {
      let error = res.error || "更新に失敗しました";
      if (res.unavailable) error = "補助プログラムが登録されていないため、自動では更新できません";
      else if (error === "unknown command") error = "補助プログラムが古いため、自動では更新できません";
      await chrome.storage.local.set({ updateInfo: { ...info, error } });
      return { ok: false, error: `${error}。GitHub から最新版を取得してください（${REPO_URL}）` };
    }
    console.log("[RS] 更新しました", info.current, "->", res.version);
    // 応答を返してから読み込み直す
    setTimeout(() => chrome.runtime.reload(), 800);
    return { ok: true, updated: true, message: `v${res.version} に更新しました。拡張機能を読み込み直します` };
  } finally {
    busy = false;
  }
}

// 定期確認。自動更新がオンなら取り込む（受け取りなどの実行中は次回に回す）
async function autoUpdate() {
  let info;
  try {
    info = await checkForUpdate();
  } catch (e) {
    console.log("[RS] 更新の確認に失敗しました", e);
    return;
  }
  const settings = await loadSettings();
  if (!settings.autoUpdate || !info.available || busy) return;
  const r = await applyUpdate().catch((e) => ({ ok: false, error: String(e.message || e) }));
  if (!r.ok) console.log("[RS] 自動更新に失敗しました", r.error);
}

async function ensureAlarm() {
  const alarm = await chrome.alarms.get(REFRESH_ALARM);
  if (!alarm) chrome.alarms.create(REFRESH_ALARM, { delayInMinutes: 1, periodInMinutes: REFRESH_PERIOD_MIN });
  const updateAlarm = await chrome.alarms.get(UPDATE_ALARM);
  if (!updateAlarm) chrome.alarms.create(UPDATE_ALARM, { delayInMinutes: 2, periodInMinutes: UPDATE_PERIOD_MIN });
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === REFRESH_ALARM) refreshTokens({ manual: false }).catch((e) => console.error("[RS]", e));
  if (alarm.name === UPDATE_ALARM) autoUpdate().catch((e) => console.error("[RS]", e));
});

// ------------------------------------------------------------
// メッセージ
// ------------------------------------------------------------

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.cmd === "claim") {
    if (busy) {
      sendResponse({ ok: false, error: "実行中です" });
      return;
    }
    run(msg.tabId, msg.keys, { skipDone: !!msg.skipDone });
    sendResponse({ ok: true });
    return;
  }
  if (msg && msg.cmd === "refresh") {
    if (busy) {
      sendResponse({ ok: false, error: "実行中です" });
      return;
    }
    refreshTokens({ manual: true }).catch((e) => console.error("[RS]", e));
    sendResponse({ ok: true });
    return;
  }
  if (msg && msg.cmd === "saveCredential") {
    saveCredential(msg.key, msg.id, msg.password)
      .then(() => sendResponse({ ok: true }))
      .catch((e) => sendResponse({ ok: false, error: String(e.message || e) }));
    return true;
  }
  if (msg && msg.cmd === "update") {
    applyUpdate()
      .then(sendResponse)
      .catch((e) => sendResponse({ ok: false, error: String(e.message || e) }));
    return true;
  }
  if (msg && msg.cmd === "checkUpdate") {
    checkForUpdate()
      .then((info) => sendResponse({ ok: true, info }))
      .catch((e) => sendResponse({ ok: false, error: String(e.message || e) }));
    return true;
  }
  if (msg && msg.cmd === "credStatus") {
    credentialStatus()
      .then(sendResponse)
      .catch((e) => sendResponse({ ok: false, error: String(e.message || e) }));
    return true;
  }
  if (msg && msg.cmd === "status") {
    sendResponse({ running: busy });
    return;
  }
  if (msg && msg.cmd === "stop") {
    stopRequested = true;
    sendResponse({ ok: true });
    return;
  }
});

// 拡張機能の再起動などで running が残った場合に解除
chrome.runtime.onStartup.addListener(() => {
  setRunState({ running: false });
  autoUpdate().catch(() => {});
});
chrome.runtime.onInstalled.addListener(() => setRunState({ running: false }));
ensureAlarm();
migrateCredentials().catch(() => {});
