// ログイン報酬の受け取り処理（バックグラウンドで実行）
//
// 1アカウントの流れ（redstone_daily.py と同じ手順）
//   1. 保存したログイン状態を差し込んで公式TOPへ
//   2. Daily Rewards バナー → 受取ボタン（bt-off.png）
//   3. ログインキャンペーン（/event/redslogin）のボタン
//
// 進捗は chrome.storage.local の runState、当日の結果は rewardLog に保存する。

const ORIGIN = "https://www.redstoneonline.jp";
const TOP_URL = ORIGIN + "/";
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

let running = false;
let stopRequested = false;

// ------------------------------------------------------------
// 共通
// ------------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function todayStr() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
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

function isExpired(acc) {
  return !!acc.exp && acc.exp * 1000 <= Date.now();
}

async function loadAccounts() {
  const { accounts } = await chrome.storage.local.get("accounts");
  return Array.isArray(accounts) ? accounts : [];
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
  return { rouletteEnabled: false, ...(settings || {}) };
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

async function navigate(tabId, url) {
  await chrome.tabs.update(tabId, { url });
  return waitTabComplete(tabId);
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
  const accounts = await loadAccounts();
  const entry = accounts.find((a) => a.key === key);
  if (entry && entry.token !== cur.token) {
    const payload = decodeJwt(cur.token);
    entry.type = cur.type;
    entry.token = cur.token;
    entry.exp = payload && payload.exp ? payload.exp : entry.exp;
    entry.savedAt = Date.now();
    await chrome.storage.local.set({ accounts });
  }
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

// ------------------------------------------------------------
// 公式TOPへ移動（イベントページへ強制遷移された場合も対応）
// 戻り値: 作業に使うタブID（ホームボタンで新規タブが開いた場合は変わる）
// ------------------------------------------------------------

async function goToTop(tabId) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const tab = await navigate(tabId, TOP_URL);
    await sleep(1500);
    const url = (await chrome.tabs.get(tabId)).url || tab.url;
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
          try { await chrome.tabs.remove(tabId); } catch (e) {}
          await chrome.tabs.update(created.id, { active: true });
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
// 1アカウント分の受け取り
// ------------------------------------------------------------

// prev: 本日の前回結果（一括受取時のみ）。OK済みの項目はスキップする
async function claimForAccount(tabId, acc, settings, prev = null) {
  const result = { login: false, daily: false, campaign: false, mapComplete: false, roulette: false, note: "" };
  const notes = [];

  if (isExpired(acc)) {
    result.note = "ログイン期限切れ";
    return { tabId, result };
  }

  // ログイン状態を差し込んでからTOPへ
  await writeSession(tabId, { type: acc.type, token: acc.token });
  tabId = await goToTop(tabId);

  // サイト側でトークンが破棄されていればログアウト状態になっている
  const cur = await readSession(tabId);
  if (!cur || !cur.token) {
    result.note = "ログイン状態が無効でした（再ログインして保存し直してください）";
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
// 実行
// ------------------------------------------------------------

async function run(tabId, keys, { skipDone }) {
  running = true;
  stopRequested = false;
  await chrome.storage.local.set({
    runState: { running: true, current: "", progress: "", logs: [], startedAt: Date.now() },
  });

  const original = await readSession(tabId).catch(() => null);

  try {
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
    running = false;
    await setRunState({ running: false, current: "", progress: "", finishedAt: Date.now() });
    await log("完了しました");
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.cmd === "claim") {
    if (running) {
      sendResponse({ ok: false, error: "実行中です" });
      return;
    }
    run(msg.tabId, msg.keys, { skipDone: !!msg.skipDone });
    sendResponse({ ok: true });
    return;
  }
  if (msg && msg.cmd === "status") {
    sendResponse({ running });
    return;
  }
  if (msg && msg.cmd === "stop") {
    stopRequested = true;
    sendResponse({ ok: true });
    return;
  }
});

// 拡張機能の再起動などで running が残った場合に解除
chrome.runtime.onStartup.addListener(() => setRunState({ running: false }));
chrome.runtime.onInstalled.addListener(() => setRunState({ running: false }));
