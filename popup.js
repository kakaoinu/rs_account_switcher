// RED STONE 公式サイトのログイン状態は localStorage の
//   ace_type  : チェックサム
//   ace_token : JWT（exp に有効期限）
// の2つだけで管理されている。これをアカウントごとに保存・差し替えて切り替える。
//
// サイト側はページ読み込み時に ace_token の exp を確認し、
// 期限切れなら破棄してログアウト状態にする。

const ORIGIN = "https://www.redstoneonline.jp";
const KEY_TYPE = "ace_type";
const KEY_TOKEN = "ace_token";
const SESSION_KEYS = ["ace_mypage"];

const $ = (s) => document.querySelector(s);

// 画面の状態（refresh で更新）
// editingKey: ID/PW の入力欄を開いているアカウント
const view = {
  currentKey: null, onSite: false, running: false, editingKey: null, hostReady: false,
  settings: { rouletteEnabled: false, autoRefresh: true, autoUpdate: false },
};

const REPO_URL = "https://github.com/kakaoinu/rs_account_switcher";

// ------------------------------------------------------------
// JWT
// ------------------------------------------------------------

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

// 同じアカウントかどうかの判定用キー
function identityOf(payload) {
  if (!payload) return "";
  const u = payload.user || {};
  const v = u.usn ?? u.id ?? u.uid ?? payload.usn ?? payload.sub ?? "";
  return String(v);
}

// 表示名の初期値
function defaultLabel(payload) {
  if (!payload) return "";
  const u = payload.user || {};
  return String(u.id ?? u.uid ?? u.nick ?? u.name ?? u.usn ?? payload.sub ?? "");
}

// ------------------------------------------------------------
// 保存データ
// ------------------------------------------------------------

async function loadAccounts() {
  const { accounts } = await chrome.storage.local.get("accounts");
  return Array.isArray(accounts) ? accounts : [];
}

async function saveAccounts(accounts) {
  await chrome.storage.local.set({ accounts });
}

// ------------------------------------------------------------
// タブ操作
// ------------------------------------------------------------

async function getSiteTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab && tab.url && tab.url.startsWith(ORIGIN + "/")) return tab;
  return null;
}

async function readSession(tabId) {
  const [res] = await chrome.scripting.executeScript({
    target: { tabId },
    func: (kType, kToken) => ({
      type: localStorage.getItem(kType),
      token: localStorage.getItem(kToken),
    }),
    args: [KEY_TYPE, KEY_TOKEN],
  });
  return res.result;
}

// session = null ならログアウト状態にする
async function writeSessionAndReload(tabId, session) {
  await chrome.scripting.executeScript({
    target: { tabId },
    func: (kType, kToken, sessionKeys, s, origin) => {
      if (s) {
        localStorage.setItem(kType, s.type);
        localStorage.setItem(kToken, s.token);
      } else {
        localStorage.removeItem(kType);
        localStorage.removeItem(kToken);
      }
      for (const k of sessionKeys) sessionStorage.removeItem(k);
      location.replace(origin + "/");
    },
    args: [KEY_TYPE, KEY_TOKEN, SESSION_KEYS, session, ORIGIN],
  });
}

// サイト側でトークンが更新されている場合に備え、
// 現在ログイン中のアカウントの保存内容を最新にする
async function syncCurrent(tabId, accounts) {
  const cur = await readSession(tabId);
  if (!cur || !cur.token) return { accounts, cur: null };
  const payload = decodeJwt(cur.token);
  const id = identityOf(payload);
  const entry = accounts.find((a) => id && a.key === id);
  if (entry && entry.token !== cur.token) {
    entry.type = cur.type;
    entry.token = cur.token;
    entry.exp = payload && payload.exp ? payload.exp : null;
    entry.savedAt = Date.now();
    await saveAccounts(accounts);
  }
  return { accounts, cur: { ...cur, key: id, payload } };
}

// ------------------------------------------------------------
// 表示
// ------------------------------------------------------------

function setStatus(text, cls = "") {
  const el = $("#status");
  el.textContent = text;
  el.className = cls;
}

function formatExp(exp) {
  if (!exp) return { text: "有効期限不明", cls: "" };
  const ms = exp * 1000;
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  const when = `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const left = ms - Date.now();
  if (left <= 0) return { text: `期限切れ（${when}）— 再ログインして保存し直してください`, cls: "expired" };
  const h = Math.floor(left / 3600000);
  const m = Math.floor((left % 3600000) / 60000);
  const leftText = h >= 24 ? `あと${Math.floor(h / 24)}日${h % 24}時間` : `あと${h}時間${m}分`;
  return { text: `${when} まで（${leftText}）`, cls: left < 3 * 3600000 ? "soon" : "" };
}

function todayStr() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

async function loadRewardLog() {
  const { rewardLog } = await chrome.storage.local.get("rewardLog");
  return rewardLog && rewardLog.date === todayStr() ? rewardLog : { date: todayStr(), results: {} };
}

async function loadRunState() {
  const { runState } = await chrome.storage.local.get("runState");
  const state = runState || { running: false };
  // バックグラウンドが停止していて「実行中」だけが残っている場合は解除する
  if (state.running) {
    try {
      const res = await chrome.runtime.sendMessage({ cmd: "status" });
      if (res && !res.running) {
        state.running = false;
        await chrome.storage.local.set({ runState: { ...state, running: false } });
      }
    } catch (e) {}
  }
  return state;
}

function todayLine(result) {
  const div = document.createElement("div");
  div.className = "today";
  if (!result) {
    div.textContent = "本日: 未受取";
    return div;
  }
  const mark = (ok, name) => {
    const s = document.createElement("span");
    s.className = ok ? "y" : "n";
    s.textContent = `${name}${ok ? "○" : "×"}`;
    return s;
  };
  div.append(
    "本日: ", mark(result.daily, "デイリー"), " ", mark(result.campaign, "キャンペーン"),
    " ", mark(result.mapComplete, "コンプ確認")
  );
  if (view.settings.rouletteEnabled || result.roulette) div.append(" ", mark(result.roulette, "ルーレット"));
  if (result.note) div.title = result.note;
  return div;
}

async function loadSettings() {
  const { settings } = await chrome.storage.local.get("settings");
  view.settings = { rouletteEnabled: false, autoRefresh: true, autoUpdate: false, ...(settings || {}) };
  $("#roulette").checked = view.settings.rouletteEnabled;
  $("#autoRefresh").checked = view.settings.autoRefresh;
  $("#autoUpdate").checked = view.settings.autoUpdate;
  return view.settings;
}

async function setSetting(name, value) {
  view.settings = { ...view.settings, [name]: value };
  await chrome.storage.local.set({ settings: view.settings });
}

// 自動ログイン用の ID / パスワード（アカウントの key ごと）
async function loadCredentials() {
  const { credentials } = await chrome.storage.local.get("credentials");
  return credentials && typeof credentials === "object" ? credentials : {};
}

async function deleteCredential(key) {
  const credentials = await loadCredentials();
  delete credentials[key];
  await chrome.storage.local.set({ credentials });
}

// パスワードの保護状態（補助プログラムの有無）を表示する
// 補助プログラムが使えれば、平文で残っているパスワードもここで暗号化される
async function renderCredProtect() {
  const el = $("#credProtect");
  const res = await sendCmd({ cmd: "credStatus" });
  view.hostReady = !!(res && res.ok && res.host);
  if (view.hostReady) {
    el.textContent = "パスワードは Windows DPAPI で暗号化して保存しています。";
    el.className = "hint good";
  } else if (res && res.ok) {
    el.textContent =
      "パスワード暗号化の補助プログラムが未登録です。native_host\\install.bat を実行してください" +
      (res.plain ? `（平文で保存されたパスワードが ${res.plain} 件あります。登録すると自動で暗号化します）。` : "。");
    el.className = "hint err";
  } else {
    el.textContent = (res && res.error) || "";
    el.className = "hint err";
  }
}

// 現在のバージョンと、GitHub の最新版の情報
function renderVersion(info) {
  const el = $("#versionInfo");
  const current = chrome.runtime.getManifest().version;
  el.textContent = `現在: v${current}`;
  el.className = "hint";
  if (!info) return;
  if (info.latest) el.append(` / 最新: v${info.latest}`);
  if (info.latest && info.available && info.current === current) {
    el.append(" — 新しいバージョンがあります（");
    const a = document.createElement("a");
    a.href = REPO_URL;
    a.target = "_blank";
    a.textContent = "GitHub";
    el.append(a, "）");
    el.className = "hint new";
  }
  if (info.error) {
    el.append(` — ${info.error}`);
    el.className = "hint err";
  }
}

async function loadVersion() {
  const { updateInfo } = await chrome.storage.local.get("updateInfo");
  renderVersion(updateInfo);
  // ポップアップを開くたびに最新版を確認する（失敗しても表示は前回のまま）
  const res = await sendCmd({ cmd: "checkUpdate" });
  if (res && res.ok) renderVersion(res.info);
}

async function updateNow() {
  $("#updateNow").disabled = true;
  setStatus("最新版を確認しています...");
  const res = await sendCmd({ cmd: "update" });
  $("#updateNow").disabled = view.running;
  if (!res || !res.ok) {
    setStatus((res && res.error) || "更新できませんでした", "err");
    return;
  }
  setStatus(res.message, "good");
}

async function renderList() {
  const accounts = await loadAccounts();
  const rewardLog = await loadRewardLog();
  const credentials = await loadCredentials();
  // 再描画で入力途中の内容が消えないようにする
  const form = document.querySelector(".credForm");
  const draft = form ? { id: form.querySelector(".cid").value, pw: form.querySelector(".cpw").value } : null;
  render(accounts, view.currentKey, view.onSite, rewardLog, view.running, credentials);
  const next = document.querySelector(".credForm");
  if (draft && next) {
    next.querySelector(".cid").value = draft.id;
    next.querySelector(".cpw").value = draft.pw;
  }
}

function credForm(acc, cred) {
  const form = document.createElement("div");
  form.className = "credForm";

  const id = document.createElement("input");
  id.type = "text";
  id.className = "cid";
  id.placeholder = "ログインID";
  id.autocomplete = "off";
  id.value = (cred && cred.id) || "";

  const pw = document.createElement("input");
  pw.type = "password";
  pw.className = "cpw";
  pw.autocomplete = "new-password";
  pw.placeholder = cred ? "パスワード（変更する場合のみ入力）" : "パスワード";

  const save = document.createElement("button");
  save.className = "ok";
  save.textContent = "保存";
  save.addEventListener("click", async () => {
    const newId = id.value.trim();
    if (!newId || (!pw.value && !cred)) {
      setStatus("ID とパスワードを入力してください。", "err");
      return;
    }
    // 暗号化はバックグラウンド（補助プログラム）で行う。平文では保存しない
    const res = await sendCmd({ cmd: "saveCredential", key: acc.key, id: newId, password: pw.value });
    pw.value = "";
    if (!res || !res.ok) {
      setStatus(`保存できませんでした: ${(res && res.error) || "不明なエラー"}`, "err");
      return;
    }
    view.editingKey = null;
    await renderList();
    setStatus(`自動ログインを設定しました: ${acc.label}`, "good");
  });

  const clear = document.createElement("button");
  clear.textContent = "設定を消去";
  clear.disabled = !cred;
  clear.addEventListener("click", async () => {
    await deleteCredential(acc.key);
    view.editingKey = null;
    await renderList();
    setStatus(`自動ログインの設定を消去しました: ${acc.label}`);
  });

  const close = document.createElement("button");
  close.textContent = "閉じる";
  close.addEventListener("click", () => {
    view.editingKey = null;
    renderList().catch(() => {});
  });

  const row = document.createElement("div");
  row.className = "row";
  row.append(clear, close, save);
  form.append(id, pw, row);
  return form;
}

function renderRun(runState) {
  view.running = !!runState.running;
  const box = $("#run");
  const hasLogs = runState.logs && runState.logs.length;
  box.classList.toggle("active", view.running || !!hasLogs);
  const what = runState.mode === "refresh" ? "ログイン期限を更新中" : "受け取り中";
  $("#progress").textContent = view.running
    ? `${what} ${runState.progress || ""} ${runState.current || ""}`
    : "処理は停止中";
  const logs = $("#logs");
  logs.textContent = (runState.logs || []).join("\n");
  logs.scrollTop = logs.scrollHeight;

  $("#stop").disabled = !view.running;
  $("#roulette").disabled = view.running;
  $("#claimAll").disabled = view.running || !view.onSite;
  $("#save").disabled = view.running || !view.onSite;
  $("#logout").disabled = view.running || !view.onSite;
  $("#refreshNow").disabled = view.running;
  $("#updateNow").disabled = view.running;
}

function render(accounts, currentKey, onSite, rewardLog = { results: {} }, running = false, credentials = {}) {
  const ul = $("#list");
  ul.textContent = "";

  if (accounts.length === 0) {
    const li = document.createElement("div");
    li.className = "empty";
    li.textContent = "保存されたアカウントはありません";
    ul.appendChild(li);
    return;
  }

  accounts.forEach((acc, i) => {
    const li = document.createElement("li");
    if (acc.key && acc.key === currentKey) li.classList.add("current");

    const info = document.createElement("div");
    info.className = "info";
    const label = document.createElement("div");
    label.className = "label";
    label.textContent = acc.label + (acc.key === currentKey ? "（ログイン中）" : "");
    const exp = document.createElement("div");
    const e = formatExp(acc.exp);
    exp.className = "exp " + e.cls;
    exp.textContent = e.text;
    const cred = credentials[acc.key];
    const credLine = document.createElement("div");
    credLine.className = "cred" + (cred ? " set" : "");
    credLine.textContent = cred
      ? `自動ログイン: 設定済み（${cred.id}）${cred.password ? " ※パスワード未暗号化" : ""}`
      : "自動ログイン: 未設定";
    info.append(label, exp, credLine, todayLine(rewardLog.results[acc.key]));

    const sw = document.createElement("button");
    sw.className = "ok";
    sw.textContent = "切替";
    sw.disabled = running || !onSite || acc.key === currentKey;
    sw.addEventListener("click", () => switchTo(i));

    const claim = document.createElement("button");
    claim.className = "claim";
    claim.textContent = "受取";
    claim.disabled = running || !onSite;
    claim.addEventListener("click", () => startClaim([acc.key], false));

    const del = document.createElement("button");
    del.textContent = "削除";
    del.disabled = running;
    del.addEventListener("click", () => removeAccount(i));

    const edit = document.createElement("button");
    edit.textContent = "ID/PW";
    edit.title = "期限切れのときに自動で再ログインするための ID とパスワード";
    edit.addEventListener("click", () => {
      view.editingKey = view.editingKey === acc.key ? null : acc.key;
      renderList().catch(() => {});
    });

    const btns = document.createElement("div");
    btns.className = "btns";
    const pair = document.createElement("div");
    pair.className = "pair";
    pair.append(sw, claim);
    const pair2 = document.createElement("div");
    pair2.className = "pair";
    pair2.append(edit, del);
    btns.append(pair, pair2);

    li.append(info, btns);
    if (view.editingKey === acc.key) li.append(credForm(acc, cred));
    ul.appendChild(li);
  });
}

async function refresh() {
  await loadSettings();
  let accounts = await loadAccounts();
  const tab = await getSiteTab();
  const runState = await loadRunState();
  view.onSite = !!tab;
  renderRun(runState);

  if (!tab) {
    setStatus("公式サイト（www.redstoneonline.jp）のタブで開いてください。", "err");
    view.currentKey = null;
    await renderList();
    return;
  }

  if (view.running) {
    setStatus("ログイン報酬を受け取り中です。完了までタブを閉じないでください。");
    view.currentKey = null;
    await renderList();
    return;
  }

  const synced = await syncCurrent(tab.id, accounts);
  accounts = synced.accounts;
  const cur = synced.cur;

  if (cur) {
    const saved = accounts.find((a) => a.key && a.key === cur.key);
    setStatus(
      saved ? `ログイン中: ${saved.label}` : `ログイン中: ${defaultLabel(cur.payload) || "（未保存のアカウント）"}（未保存）`,
      "good"
    );
  } else {
    setStatus("ログアウト状態です。");
  }

  view.currentKey = cur ? cur.key : null;
  await renderList();
}

// ------------------------------------------------------------
// ログイン報酬の受け取り（処理は background.js で実行）
// ------------------------------------------------------------

// バックグラウンドへの命令。応答が無い・接続できない場合も理由を返す
async function sendCmd(msg) {
  const hint = "chrome://extensions でこの拡張機能の再読み込み（↻）をしてください。";
  try {
    const res = await chrome.runtime.sendMessage(msg);
    if (res === undefined) return { ok: false, error: `バックグラウンド処理が応答しません。${hint}` };
    return res;
  } catch (e) {
    return { ok: false, error: `バックグラウンド処理に接続できません（${e.message || e}）。${hint}` };
  }
}

async function startClaim(keys, skipDone) {
  const tab = await getSiteTab();
  if (!tab) return;
  if (keys.length === 0) {
    setStatus("保存されたアカウントがありません。", "err");
    return;
  }
  const res = await sendCmd({ cmd: "claim", tabId: tab.id, keys, skipDone });
  if (!res || !res.ok) {
    setStatus((res && res.error) || "開始できませんでした", "err");
    return;
  }
  setStatus("ログイン報酬を受け取り中です。完了までタブを閉じないでください。");
}

async function claimAll() {
  const accounts = await loadAccounts();
  await startClaim(accounts.map((a) => a.key), true);
}

// 進捗・結果の変化を反映
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.runState) {
    const prev = view.running;
    renderRun(changes.runState.newValue || { running: false });
    if (prev && !view.running) {
      refresh().catch(() => {});
      return;
    }
  }
  if (changes.rewardLog || changes.accounts || changes.runState || changes.credentials) {
    renderList().catch(() => {});
  }
});

// ------------------------------------------------------------
// 操作
// ------------------------------------------------------------

async function saveCurrent() {
  const tab = await getSiteTab();
  if (!tab) return;

  const cur = await readSession(tab.id);
  if (!cur || !cur.token || !cur.type) {
    setStatus("ログインしていません。サイトでログインしてから保存してください。", "err");
    return;
  }

  const payload = decodeJwt(cur.token);
  if (!payload) {
    setStatus("ログイン情報を読み取れませんでした。", "err");
    return;
  }

  const key = identityOf(payload) || cur.token.slice(-16);
  const inputLabel = $("#label").value.trim();
  const accounts = await loadAccounts();
  const existing = accounts.find((a) => a.key === key);

  const entry = {
    key,
    label: inputLabel || (existing && existing.label) || defaultLabel(payload) || `アカウント${accounts.length + 1}`,
    type: cur.type,
    token: cur.token,
    exp: payload.exp || null,
    savedAt: Date.now(),
  };

  if (existing) Object.assign(existing, entry);
  else accounts.push(entry);

  await saveAccounts(accounts);
  $("#label").value = "";
  await refresh();
  setStatus(`保存しました: ${entry.label}`, "good");
}

async function switchTo(index) {
  const tab = await getSiteTab();
  if (!tab) return;

  let accounts = await loadAccounts();
  accounts = (await syncCurrent(tab.id, accounts)).accounts;

  const target = accounts[index];
  if (!target) return;

  if (target.exp && target.exp * 1000 <= Date.now()) {
    if (!confirm(`「${target.label}」は有効期限が切れています。\n切り替えてもログアウト状態になります。続けますか？`)) return;
  }

  await writeSessionAndReload(tab.id, { type: target.type, token: target.token });
  window.close();
}

async function removeAccount(index) {
  const accounts = await loadAccounts();
  const target = accounts[index];
  if (!target) return;
  if (!confirm(`「${target.label}」の保存を削除しますか？`)) return;
  accounts.splice(index, 1);
  await saveAccounts(accounts);
  await deleteCredential(target.key);
  await refresh();
}

async function logoutLocal() {
  const tab = await getSiteTab();
  if (!tab) return;
  await syncCurrent(tab.id, await loadAccounts());
  await writeSessionAndReload(tab.id, null);
  window.close();
}

$("#save").addEventListener("click", () => saveCurrent().catch((e) => setStatus(String(e), "err")));
$("#logout").addEventListener("click", () => logoutLocal().catch((e) => setStatus(String(e), "err")));
$("#open").addEventListener("click", () => chrome.tabs.create({ url: ORIGIN + "/" }));
$("#claimAll").addEventListener("click", () => claimAll().catch((e) => setStatus(String(e), "err")));
$("#stop").addEventListener("click", () => chrome.runtime.sendMessage({ cmd: "stop" }));
$("#roulette").addEventListener("change", (e) =>
  setSetting("rouletteEnabled", e.target.checked).then(renderList).catch((err) => setStatus(String(err), "err"))
);
$("#autoRefresh").addEventListener("change", (e) =>
  setSetting("autoRefresh", e.target.checked).catch((err) => setStatus(String(err), "err"))
);
$("#autoUpdate").addEventListener("change", (e) =>
  setSetting("autoUpdate", e.target.checked).catch((err) => setStatus(String(err), "err"))
);
$("#updateNow").addEventListener("click", () => updateNow().catch((e) => setStatus(String(e), "err")));
$("#refreshNow").addEventListener("click", async () => {
  const res = await sendCmd({ cmd: "refresh" });
  if (!res || !res.ok) setStatus((res && res.error) || "開始できませんでした", "err");
  else setStatus("ログイン期限を更新しています（別のタブで処理します）。");
});

refresh().catch((e) => setStatus(String(e), "err"));
renderCredProtect().catch(() => {});
loadVersion().catch(() => {});
