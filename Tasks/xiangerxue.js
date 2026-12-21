/******************************************
 * @name 慧幸福签到
 * @author CarryDream
 * @update 2026-12-21
 * @version 2.0.0
 * @description 每日随机时间自动签到 + 浏览资讯(5~7篇) + 分享 + 断网补跑 + 每日单条汇总
 ******************************************
 */

/*
[task_local]
# 开箱即用：每天 08:00~11:30 内自动随机挑一个时间点执行（断网自动补跑，每天最多 1 条汇总通知）
# 手动触发：窗口外运行立即执行；窗口内 90 秒内连续点两次运行即可强制立即执行
0,10,20,30,40,50 8-11 * * * https://raw.githubusercontent.com/CarryDream/Sub/refs/heads/main/Tasks/xiangerxue.js, tag=慧幸福, img-url=https://icon.uiboy.com/icons/1607434573_preview.png, enabled=true

# 可选参数（一般无需配置，追加到脚本 URL 后，如 ?type=1&notify=error）：
#   type=1        固定签到（默认 2=随机签到）
#   window=8-12   随机时间窗，需与 Cron 小时段匹配（填 0 关闭随机调度，每次触发立即执行）
#   notify=error  仅失败或 Token 失效时发通知（默认 all=完成发 1 条汇总）
#   force=1       忽略当日调度与已完成状态，强制立即执行

[rewrite_local]
^https:\/\/yidian\.xiangerxue\.cn\/api url script-request-header https://raw.githubusercontent.com/CarryDream/Sub/refs/heads/main/Tasks/xiangerxue.js

[mitm]
hostname = yidian.xiangerxue.cn
*/

const $ = new Env("慧幸福");
const VERSION = "2.0.0";

const TOKEN_KEY = "xiangerxue_token";
const UA_KEY = "xiangerxue_ua";
const STATE_KEY = "xiangerxue_schedule";

const DEFAULT_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.66(0x18004237) NetType/WIFI Language/zh_CN";
const TOKEN_INVALID_KEYWORDS = ["token", "登录", "过期", "unauthorized", "身份"];

const FORCE_RETRIGGER_MS = 90 * 1000;
const REQ_TIMEOUT_MS = 8000;
const ID_MIN = 100;
const ID_MAX = 285;
const POINTS_PER_ARTICLE = 2;
const MAX_READ_POINTS = 10;
const FULL_READ_COUNT = 5;

// ─── 工具函数 ─────────────────────────────────────────────────

const pad = n => String(n).padStart(2, "0");

function formatDate(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function formatTime(d = new Date()) {
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatMinutes(totalMin) {
  return `${pad(Math.floor(totalMin / 60))}:${pad(totalMin % 60)}`;
}

function randomInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function clipText(text, len) {
  const str = String(text || "");
  return str.length > len ? `${str.slice(0, len)}...` : str;
}

function maskToken(token) {
  const str = String(token || "");
  if (!str) return "空";
  if (str.length <= 8) return `${str.slice(0, 2)}***${str.slice(-2)}`;
  return `${str.slice(0, 4)}***${str.slice(-4)}`;
}

function getHeaderCI(headers, name) {
  if (!headers || typeof headers !== "object") return "";
  const target = name.toLowerCase();
  const key = Object.keys(headers).find(k => k.toLowerCase() === target);
  return key ? String(headers[key] || "").trim() : "";
}

function log(stage, detail) { $.log(`[${stage}] ${detail}`); }
function logOk(stage, detail) { $.log(`[${stage}] ✅ ${detail}`); }
function logWarn(stage, detail) { $.log(`[${stage}] ⚠️ ${detail}`); }

// ─── 参数与时间窗解析 ─────────────────────────────────────────

function parseClockToMin(str) {
  const m = /^(\d{1,2})(?::(\d{1,2}))?$/.exec(String(str || "").trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = m[2] !== undefined ? Number(m[2]) : 0;
  if (h < 0 || h > 24 || min < 0 || min > 59 || (h === 24 && min > 0)) return null;
  return h * 60 + min;
}

function parseWindow(raw) {
  const str = String(raw ?? "8-12").trim().toLowerCase();
  if (str === "0" || str === "off" || str === "false") {
    return { enabled: false };
  }
  const parts = str.split("-");
  if (parts.length === 2) {
    const startMin = parseClockToMin(parts[0]);
    const endMin = parseClockToMin(parts[1]);
    if (startMin !== null && endMin !== null && startMin < endMin) {
      const span = endMin - startMin;
      const buffer = span >= 60 ? 30 : Math.floor(span / 3);
      return { enabled: true, startMin, endMin, cutoffMin: endMin - buffer };
    }
  }
  logWarn("参数", `window="${raw}" 无效，已回退默认 8-12`);
  return { enabled: true, startMin: 480, endMin: 720, cutoffMin: 690 };
}

const ARGS = (() => {
  const args = { type: "2", windowRaw: "8-12", notify: "all", force: false };
  let input = null;
  if (typeof $argument !== "undefined") {
    input = $argument;
  } else if (typeof $environment !== "undefined" && $environment.sourcePath) {
    input = $environment.sourcePath.split(/[?#]/)[1];
  }

  if (input) {
    if (typeof input === "object") {
      if (input.type !== undefined) args.type = String(input.type);
      if (input.window !== undefined) args.windowRaw = String(input.window);
      if (input.notify !== undefined) args.notify = String(input.notify);
      if (input.force !== undefined) args.force = String(input.force) === "1" || input.force === true;
    } else {
      const str = String(input).trim().replace(/^\[|\]$/g, "").replace(/^"|"$/g, "");
      if (str.includes("=")) {
        str.split(/[&,]/).forEach(item => {
          const idx = item.indexOf("=");
          if (idx <= 0) return;
          const k = decodeURIComponent(item.slice(0, idx).trim());
          const v = decodeURIComponent(item.slice(idx + 1).trim());
          if (k === "type" && v) args.type = v;
          else if (k === "window" && v) args.windowRaw = v;
          else if (k === "notify" && v) args.notify = v.toLowerCase();
          else if (k === "force") args.force = v === "1" || v.toLowerCase() === "true";
        });
      } else if (str === "1" || str === "2" || str === "固定") {
        args.type = str;
      }
    }
  }

  args.type = (args.type === "1" || args.type === "固定") ? "1" : "2";
  args.notify = args.notify === "error" ? "error" : "all";
  args.window = parseWindow(args.windowRaw);
  return args;
})();

// ─── 每日调度状态 ─────────────────────────────────────────────

function createFreshState(dateStr) {
  return {
    date: dateStr,
    targetMin: null,
    signDone: false,
    signStatus: "pending", // pending | ok | already | fail
    signScore: null,
    browseDone: false,
    browseCount: 0,
    readScore: 0,
    sharedTitle: "",
    shareDone: false,
    shareScore: 0,
    done: false,
    doneAt: "",
    authWarned: false,
    lastTick: 0
  };
}

function loadState(todayStr) {
  try {
    const raw = $.getdata(STATE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.date === todayStr) {
        return Object.assign(createFreshState(todayStr), parsed);
      }
    }
  } catch (_) {}
  return createFreshState(todayStr);
}

function saveState(state) {
  try {
    $.setdata(JSON.stringify(state), STATE_KEY);
  } catch (e) {
    logWarn("状态", `保存失败: ${e}`);
  }
}

function evaluateSchedule(nowDate = new Date()) {
  const todayStr = formatDate(nowDate);
  const nowMin = nowDate.getHours() * 60 + nowDate.getMinutes();
  const nowMs = nowDate.getTime();
  const state = loadState(todayStr);
  const isQuickRetrigger = state.lastTick > 0 && (nowMs - state.lastTick) <= FORCE_RETRIGGER_MS;

  if (ARGS.force) {
    return { run: true, mode: "强制执行", isManual: true, inWindow: false, isLastChance: true, useJitter: false, freshRun: true, state };
  }

  const inWindow = ARGS.window.enabled && nowMin >= ARGS.window.startMin && nowMin < ARGS.window.endMin;

  if (!inWindow) {
    if (state.done && !isQuickRetrigger) {
      state.lastTick = nowMs;
      saveState(state);
      return { run: false, reason: `今日已于 ${state.doneAt || "早些时候"} 完成，静默跳过（90秒内再运行可重跑）` };
    }
    const mode = isQuickRetrigger ? "手动重跑" : (ARGS.window.enabled ? "窗口外立即执行" : "立即执行");
    return { run: true, mode, isManual: true, inWindow: false, isLastChance: true, useJitter: false, freshRun: state.done, state };
  }

  const { startMin, endMin, cutoffMin } = ARGS.window;
  if (state.targetMin === null) {
    const minStart = Math.max(startMin, nowMin);
    state.targetMin = randomInt(minStart, Math.max(minStart, cutoffMin));
  }

  if (isQuickRetrigger) {
    return { run: true, mode: "手动立即执行", isManual: true, inWindow: true, isLastChance: true, useJitter: false, freshRun: state.done, state };
  }
  if (state.done) {
    state.lastTick = nowMs;
    saveState(state);
    return { run: false, reason: `今日已于 ${state.doneAt || "早些时候"} 完成，静默跳过` };
  }
  if (state.authWarned) {
    state.lastTick = nowMs;
    saveState(state);
    return { run: false, reason: "今日已提醒 Token 异常，等待打开小程序更新后自动恢复" };
  }
  if (nowMin < state.targetMin) {
    state.lastTick = nowMs;
    saveState(state);
    return { run: false, reason: `今日随机计划 ${formatMinutes(state.targetMin)}（当前 ${formatMinutes(nowMin)} 未到点，90秒内再运行可立即执行）` };
  }

  return {
    run: true,
    mode: `随机计划 ${formatMinutes(state.targetMin)}`,
    isManual: false,
    inWindow: true,
    isLastChance: nowMin >= endMin - 10,
    useJitter: true,
    freshRun: false,
    state
  };
}

// ─── HTTP & 重试封装 ──────────────────────────────────────────

function buildHeaders(token) {
  return {
    "Host": "yidian.xiangerxue.cn",
    "token": token,
    "User-Agent": $.getdata(UA_KEY) || DEFAULT_UA,
    "content-type": "application/json"
  };
}

function isTokenError(statusCode, data) {
  if (statusCode === 401 || statusCode === 403) return true;
  if (!data || data.code === 1) return false;
  if (data.code === 401) return true;
  const msg = String(data.msg || "").toLowerCase();
  return TOKEN_INVALID_KEYWORDS.some(kw => msg.includes(kw));
}

function httpGetWithTimeout(url, headers, timeoutMs = REQ_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error(`请求超时(${timeoutMs}ms)`));
      }
    }, timeoutMs);

    $.http.get({ url, headers }).then(
      res => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(res);
        }
      },
      err => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      }
    );
  });
}

async function requestJson(url, token, { maxRetries = 3, retryDelay = 1500, label = "" } = {}) {
  const headers = buildHeaders(token);
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const res = await httpGetWithTimeout(url, headers);
      const status = Number(res.statusCode ?? res.status ?? 200);
      if (status >= 500) {
        throw new Error(`HTTP ${status}`);
      }
      let data = null;
      try {
        data = JSON.parse(res.body || "");
      } catch (_) {
        if (status === 401 || status === 403) {
          return { ok: false, tokenInvalid: true, data: null, error: `HTTP ${status}` };
        }
        throw new Error("响应非JSON");
      }
      if (isTokenError(status, data)) {
        return { ok: false, tokenInvalid: true, data, error: data?.msg || `HTTP ${status}` };
      }
      return { ok: true, tokenInvalid: false, data, error: null };
    } catch (e) {
      if (attempt < maxRetries) {
        logWarn("重试", `${label} 第${attempt}/${maxRetries}次失败(${e.message || e})，${retryDelay / 1000}s后重试`);
        await sleep(retryDelay);
      } else {
        return { ok: false, tokenInvalid: false, data: null, error: e.message || String(e) };
      }
    }
  }
}

// ─── Token 抓取 ───────────────────────────────────────────────

function captureToken() {
  const headers = $request.headers || {};
  const ua = getHeaderCI(headers, "user-agent");
  if (ua && ua !== $.getdata(UA_KEY)) {
    $.setdata(ua, UA_KEY);
  }

  const val = getHeaderCI(headers, "token");
  if (!val) return;

  const oldVal = $.getdata(TOKEN_KEY);
  if (val !== oldVal) {
    $.setdata(val, TOKEN_KEY);
    // 更新 Token 后自动解除今日失效提醒锁，允许下个定时窗口自动补跑
    const state = loadState(formatDate());
    if (state.authWarned) {
      state.authWarned = false;
      saveState(state);
    }
    logOk("Token", `已更新: ${maskToken(val)}`);
    $.msg($.name, "✅ Token 已更新", "下次定时任务将自动生效");
  } else {
    log("Token", `未变化: ${maskToken(val)}`);
  }
}

// ─── 业务任务 ─────────────────────────────────────────────────

async function checkIn(token) {
  const modeText = ARGS.type === "1" ? "固定签到" : "随机签到";
  const dateStr = formatDate();
  const signUrl = `https://yidian.xiangerxue.cn/api/user/sign?type=${ARGS.type}&sign_type=1&date=${dateStr}`;

  log("签到", `${modeText} | ${dateStr}`);
  const res = await requestJson(signUrl, token, { maxRetries: 3, retryDelay: 1500, label: "签到" });

  if (res.tokenInvalid) {
    logWarn("签到", `Token 已失效: ${res.error}`);
    return { done: false, status: "fail", score: null, tokenInvalid: true, msg: res.error };
  }
  if (!res.ok) {
    logWarn("签到", `请求失败: ${res.error}`);
    return { done: false, status: "fail", score: null, tokenInvalid: false, msg: res.error };
  }

  const result = res.data;
  if (result.code === 1) {
    const score = result.data?.score ?? null;
    logOk("签到", `成功 | 积分=${score ?? "未知"}`);
    return { done: true, status: "ok", score, tokenInvalid: false, msg: "" };
  }
  if (result.code === 0 && String(result.msg || "").includes("已签到")) {
    log("签到", `今日已签到: ${result.msg}`);
    return { done: true, status: "already", score: null, tokenInvalid: false, msg: result.msg };
  }
  logWarn("签到", `失败 | code=${result.code} | ${result.msg || "无msg"}`);
  return { done: false, status: "fail", score: null, tokenInvalid: false, msg: result.msg || `code=${result.code}` };
}

async function browseArticles(token, existingCount = 0) {
  const needCount = existingCount > 0
    ? Math.max(0, FULL_READ_COUNT - existingCount)
    : randomInt(5, 7);

  if (needCount === 0) {
    const readScore = Math.min(existingCount * POINTS_PER_ARTICLE, MAX_READ_POINTS);
    return { done: true, count: existingCount, readScore, sharedTitle: "", tokenInvalid: false };
  }

  const maxAttempts = needCount + 10;
  const allIds = Array.from({ length: ID_MAX - ID_MIN + 1 }, (_, i) => i + ID_MIN);
  for (let i = allIds.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [allIds[i], allIds[j]] = [allIds[j], allIds[i]];
  }
  const ids = allIds.slice(0, maxAttempts);

  let gained = 0;
  let consecutiveNetErrors = 0;
  const titles = [];

  log("浏览", `目标 ${needCount} 篇${existingCount > 0 ? `（补跑，已完成 ${existingCount} 篇）` : ""}`);

  for (let i = 0; i < ids.length && gained < needCount; i++) {
    const articleId = ids[i];
    const url = `https://yidian.xiangerxue.cn/api/information/getInfo?id=${articleId}`;
    const res = await requestJson(url, token, { maxRetries: 2, retryDelay: 1000, label: `浏览#${articleId}` });

    if (res.tokenInvalid) {
      logWarn("浏览", `Token 已失效: ${res.error}`);
      const total = existingCount + gained;
      return {
        done: false,
        count: total,
        readScore: Math.min(total * POINTS_PER_ARTICLE, MAX_READ_POINTS),
        sharedTitle: titles.length ? titles[randomInt(0, titles.length - 1)] : "",
        tokenInvalid: true
      };
    }

    if (!res.ok) {
      consecutiveNetErrors++;
      logWarn("浏览", `ID=${articleId} 异常(${res.error})，跳过`);
      if (consecutiveNetErrors >= 3) {
        logWarn("浏览", "连续 3 次网络异常，提前结束本轮浏览");
        break;
      }
    } else {
      consecutiveNetErrors = 0;
      if (res.data.code === 1) {
        gained++;
        const fullTitle = String(res.data.data?.name || "").trim();
        if (fullTitle) titles.push(fullTitle);
        log("浏览", `${gained}/${needCount} ✅ ${clipText(fullTitle, 14) || "无标题"}`);
      } else {
        logWarn("浏览", `ID=${articleId} 无效(code=${res.data.code})，跳过`);
      }
    }

    if (gained < needCount && i < ids.length - 1) {
      await sleep(randomInt(1500, 3000));
    }
  }

  const totalCount = existingCount + gained;
  const readScore = Math.min(totalCount * POINTS_PER_ARTICLE, MAX_READ_POINTS);
  const done = totalCount >= FULL_READ_COUNT;
  const sharedTitle = titles.length ? titles[randomInt(0, titles.length - 1)] : "";

  logOk("浏览", `完成 ${totalCount} 篇 | 阅读积分=${readScore}`);
  return { done, count: totalCount, readScore, sharedTitle, tokenInvalid: false };
}

async function shareArticle(token, title) {
  if (!title) {
    logWarn("分享", "缺少可分享的文章标题，跳过");
    return { done: false, score: 0, tokenInvalid: false };
  }

  const shareUrl = `https://yidian.xiangerxue.cn/api/user/recordShareTime?memo=${encodeURIComponent(title)}`;
  log("分享", `文章: ${clipText(title, 14)}`);

  const res = await requestJson(shareUrl, token, { maxRetries: 3, retryDelay: 1500, label: "分享" });
  if (res.tokenInvalid) {
    logWarn("分享", `Token 已失效: ${res.error}`);
    return { done: false, score: 0, tokenInvalid: true };
  }
  if (!res.ok) {
    logWarn("分享", `请求失败: ${res.error}`);
    return { done: false, score: 0, tokenInvalid: false };
  }

  if (res.data.code === 1) {
    const rawScore = Number(res.data.data?.score);
    const score = Number.isFinite(rawScore) && rawScore > 0 ? rawScore : 5;
    logOk("分享", `成功 | 积分+${score}`);
    return { done: true, score, tokenInvalid: false };
  }

  logWarn("分享", `失败 | code=${res.data.code} | ${res.data.msg || "无msg"}`);
  return { done: false, score: 0, tokenInvalid: false };
}

// ─── 汇总与通知 ───────────────────────────────────────────────

function formatSummaryLine(state) {
  const signPart = state.signStatus === "ok"
    ? `${state.signScore ?? "?"}分`
    : state.signStatus === "already"
      ? "已签"
      : "失败";
  const sharePart = state.shareDone ? `${state.shareScore}分` : "失败";
  const hasSignNum = state.signStatus === "ok" && typeof state.signScore === "number";
  const totalLabel = hasSignNum
    ? `合计${state.signScore + state.readScore + state.shareScore}分`
    : `本次+${state.readScore + state.shareScore}分`;

  return `签到:${signPart} | 阅读:${state.readScore}分(${state.browseCount}篇) | 分享:${sharePart} | ${totalLabel}`;
}

function notifyAuthIssue(title, detail, state, isManual) {
  if (!state.authWarned || isManual) {
    $.msg($.name, title, detail);
  }
  state.authWarned = true;
  state.lastTick = 0;
  saveState(state);
}

// ─── 主流程 ───────────────────────────────────────────────────

async function runTasks() {
  const schedule = evaluateSchedule();
  if (!schedule.run) {
    log("调度", schedule.reason);
    return;
  }

  const state = schedule.freshRun ? createFreshState(formatDate()) : schedule.state;
  if (schedule.freshRun) {
    state.targetMin = schedule.state.targetMin;
  }
  state.lastTick = 0;

  const modeText = ARGS.type === "1" ? "固定签到" : "随机签到";
  log("启动", `慧幸福 v${VERSION} | ${modeText} | ${schedule.mode} | ${formatTime()}`);

  const abortAuth = (title, detail) => notifyAuthIssue(title, detail, state, schedule.isManual);

  const token = $.getdata(TOKEN_KEY);
  if (!token) {
    logWarn("Token", "未找到 token，已中止");
    return abortAuth("❌ Token 缺失", "请打开「慧幸福」小程序自动获取，下次定时将自动补跑");
  }

  if (schedule.useJitter) {
    const jitterMs = randomInt(1000, 8000);
    log("调度", `短随机抖动 ${(jitterMs / 1000).toFixed(1)}s`);
    await sleep(jitterMs);
  }

  // 1. 签到
  if (!state.signDone) {
    const signRes = await checkIn(token);
    if (signRes.tokenInvalid) return abortAuth("❌ Token 已失效", "请重新打开「慧幸福」小程序刷新，下次定时将自动补跑");
    state.signDone = signRes.done;
    state.signStatus = signRes.status;
    state.signScore = signRes.score;
    saveState(state);
  } else {
    log("签到", "今日已完成，跳过");
  }

  // 2. 浏览资讯
  if (!state.browseDone) {
    const browseRes = await browseArticles(token, state.browseCount);
    state.browseCount = browseRes.count;
    state.readScore = browseRes.readScore;
    if (browseRes.sharedTitle) state.sharedTitle = browseRes.sharedTitle;
    state.browseDone = browseRes.done;
    if (browseRes.tokenInvalid) return abortAuth("❌ Token 已失效", "请重新打开「慧幸福」小程序刷新，下次定时将自动补跑");
    saveState(state);
  } else {
    log("浏览", `今日已完成 (${state.browseCount}篇)，跳过`);
  }

  // 3. 分享文章
  if (!state.shareDone) {
    const shareRes = await shareArticle(token, state.sharedTitle);
    if (shareRes.tokenInvalid) return abortAuth("❌ Token 已失效", "请重新打开「慧幸福」小程序刷新，下次定时将自动补跑");
    state.shareDone = shareRes.done;
    state.shareScore = shareRes.score;
    saveState(state);
  } else {
    log("分享", "今日已完成，跳过");
  }

  // 4. 结算状态 & 通知
  const allDone = state.signDone && state.browseDone && state.shareDone;
  const summary = formatSummaryLine(state);

  if (allDone) {
    state.done = true;
    state.doneAt = formatTime();
    state.authWarned = false;
    saveState(state);
    logOk("汇总", `${summary} | 完成时间 ${state.doneAt}`);
    if (ARGS.notify !== "error") {
      $.msg($.name, "📊 今日任务完成", summary);
    }
    return;
  }

  saveState(state);
  if (schedule.inWindow && !schedule.isLastChance && !schedule.isManual) {
    logWarn("调度", `部分步骤未完成（${summary}），等待下次唤醒自动补跑`);
  } else {
    logWarn("汇总", `未全部完成 | ${summary}`);
    $.msg($.name, "⚠️ 今日任务未全部完成", summary);
  }
}

!(async () => {
  if (typeof $request !== "undefined") {
    captureToken();
    $.done({});
  } else {
    await runTasks();
    $.done();
  }
})().catch(e => {
  logWarn("主流程", `执行异常: ${e}`);
  $.msg($.name, "❌ 脚本执行异常", String(e));
  $.done();
});

// ─── Env ──────────────────────────────────────────────────────

function Env(name) {
  const isLoon = typeof $loon !== "undefined";
  const isSurge = typeof $httpClient !== "undefined" && !isLoon;
  const isQX = typeof $task !== "undefined";
  const send = (o, m) => new Promise((r, j) => {
    const opt = isQX ? Object.assign({}, o, { method: m }) : { url: o.url, headers: o.headers, body: o.body };
    if (isQX) {
      $task.fetch(opt).then(r).catch(j);
    } else {
      const c = m === "POST" ? $httpClient.post : $httpClient.get;
      c(opt, (e, res, b) => {
        if (e) j(e);
        else {
          res.body = b;
          res.statusCode = res.statusCode ?? res.status;
          r(res);
        }
      });
    }
  });
  const http = { get: o => send(o, "GET"), post: o => send(o, "POST") };
  const setdata = (v, k) => (isQX ? $prefs.setValueForKey(v, k) : $persistentStore.write(v, k));
  const getdata = k => (isQX ? $prefs.valueForKey(k) : $persistentStore.read(k));
  const msg = (t, s, m) => {
    if (isSurge || isLoon) $notification.post(t, s, m);
    if (isQX) $notify(t, s, m);
    console.log(`${t}\n${s}\n${m}`);
  };
  const log = console.log;
  const done = v => (v === undefined ? $done() : $done(v));
  return { name, isLoon, isSurge, isQX, http, setdata, getdata, msg, log, done };
}
