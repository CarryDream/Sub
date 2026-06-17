/******************************************
 * @name 慧幸福签到
 * @author CarryDream
 * @update 2025-06-17
 * @version 1.3.0
 * @description 支持签到类型配置 + 自动浏览资讯 + 网络请求自动重试
 ******************************************
 */

/*
[task_local]
# 每天上午9点自动签到 + 浏览资讯
# 参数说明：type=1 固定签到, type=2 随机签到（默认）
# 功能说明：
#   1. 自动签到（支持固定/随机模式，网络失败自动重试最多3次）
#   2. 自动浏览10篇资讯（ID不重复，间隔2秒，每篇失败自动重试）
#   3. 分享一篇文章获取积分（失败自动重试）
#
# 示例1: 默认随机签到
0 9 * * * https://raw.githubusercontent.com/CarryDream/Sub/refs/heads/main/Tasks/xiangerxue.js, tag=慧幸福, img-url=https://icon.uiboy.com/icons/1607434573_preview.png, enabled=true
# 示例2: 使用固定签到（URL参数方式）
# 0 9 * * * https://raw.githubusercontent.com/CarryDream/Sub/refs/heads/main/Tasks/xiangerxue.js?type=1, tag=慧幸福(固定), img-url=https://icon.uiboy.com/icons/1607434573_preview.png, enabled=true

[rewrite_local]
^https:\/\/yidian\.xiangerxue\.cn\/api url script-request-header https://raw.githubusercontent.com/CarryDream/Sub/refs/heads/main/Tasks/xiangerxue.js

[mitm]
hostname = yidian.xiangerxue.cn

*/

const $ = new Env("慧幸福");
const tokenKey = "xiangerxue_token";

// ─── 工具函数 ────────────────────────────────────────────────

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

function logStep(stage, detail) { $.log(`[${$.name}] [${stage}] ${detail}`); }
function logOk(stage, detail)   { $.log(`[${$.name}] [${stage}] ✅ ${detail}`); }
function logWarn(stage, detail) { $.log(`[${$.name}] [${stage}] ⚠️ ${detail}`); }

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// 构建通用请求头（统一维护，避免三处重复）
function buildHeaders(token) {
  return {
    "Host": "yidian.xiangerxue.cn",
    "token": token,
    "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.66(0x18004237) NetType/WIFI Language/zh_CN",
    "content-type": "application/json"
  };
}

/**
 * 网络请求重试包装器
 * @param {Function} fn         - 返回 Promise 的请求函数
 * @param {number}   maxRetries - 最大重试次数（默认3次）
 * @param {number}   retryDelay - 每次重试前的等待时间 ms（默认2000）
 * @param {string}   label      - 日志标识
 */
async function withRetry(fn, maxRetries = 3, retryDelay = 2000, label = "") {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (attempt < maxRetries) {
        logWarn("重试", `${label} 第 ${attempt}/${maxRetries} 次失败，${retryDelay / 1000}s 后重试: ${e}`);
        await sleep(retryDelay);
      } else {
        logWarn("重试", `${label} 已达最大重试次数 (${maxRetries})，放弃`);
        throw e;
      }
    }
  }
}

// ─── 参数解析 ────────────────────────────────────────────────

const ARGS = (() => {
  let args = { type: "2" }; // 默认随机签到
  let input = null;

  if (typeof $argument !== "undefined") {
    input = $argument;
  } else if (typeof $environment !== "undefined" && $environment.sourcePath) {
    input = $environment.sourcePath.split(/[?#]/)[1];
  }

  if (!input) return args;

  if (typeof input === "object") {
    args.type = String(input.type || "2");
    return args;
  }

  let str = String(input).trim().replace(/^\[|\]$/g, "").replace(/^"|"$/g, "");

  if (str.includes("=")) {
    str.split(/&|,/).forEach(item => {
      let [k, v] = item.split("=");
      if (k && k.trim() === "type" && v) {
        args.type = decodeURIComponent(v.trim());
      }
    });
  } else if (str === "1" || str === "2") {
    args.type = str;
  }

  args.type = (args.type === "1" || args.type === "固定") ? "1" : "2";
  return args;
})();

$.log(`[${$.name}] 启动完成，签到模式: type=${ARGS.type} (${ARGS.type === "1" ? "固定签到" : "随机签到"})`);

// ─── 主流程 ──────────────────────────────────────────────────

!(async () => {
  if (typeof $request !== "undefined") {
    getToken();
    $.done({});
  } else {
    await checkIn();
    await browseArticles();
    $.done();
  }
})().catch((e) => {
  logWarn("主流程", `脚本执行异常: ${e}`);
  $.done();
});

// ─── 功能函数 ────────────────────────────────────────────────

function getToken() {
  // 兼容大小写两种 header 格式（原代码的 toLowerCase() 回退与原值相同，是无效兜底）
  const val = $request.headers["token"] || $request.headers["Token"];
  if (val) {
    const oldVal = $.getdata(tokenKey);
    if (val !== oldVal) {
      $.setdata(val, tokenKey);
      logOk("Token", `已更新并保存: ${maskToken(val)}`);
      $.msg($.name, "✅ Token 已获取", "隐私信息已过滤保存");
    } else {
      logStep("Token", `检测到相同 token，保持不变: ${maskToken(val)}`);
    }
  }
}

async function checkIn() {
  const token = $.getdata(tokenKey);
  if (!token) {
    $.msg($.name, "❌ Token 缺失", "请打开小程序触发");
    logWarn("签到", "未找到 token，任务已跳过");
    return;
  }

  const now = new Date();
  const dateStr = `${now.getFullYear()}-${(now.getMonth() + 1).toString().padStart(2, '0')}-${now.getDate().toString().padStart(2, '0')}`;
  const signType = ARGS.type;
  const signUrl = `https://yidian.xiangerxue.cn/api/user/sign?type=${signType}&sign_type=1&date=${dateStr}`;
  const modeText = signType === "1" ? "固定签到" : "随机签到";

  logStep("签到", `开始${modeText}，日期=${dateStr}`);

  let response;
  try {
    // 网络请求失败时自动重试，最多3次
    response = await withRetry(
      () => $.http.get({ url: signUrl, headers: buildHeaders(token) }),
      3, 2000, "签到"
    );
  } catch (e) {
    $.msg($.name, "❌ 网络请求失败", `已重试3次: ${String(e)}`);
    logWarn("签到", `网络请求失败（已重试3次）: ${e}`);
    return;
  }

  try {
    const result = JSON.parse(response.body);
    logStep("签到", `接口返回: code=${result.code}, msg=${result.msg || "无"}`);

    if (result.code === 1) {
      const score = result.data?.score ?? "未知";
      $.msg($.name, `✅ ${modeText}成功`, `当前积分: ${score}`);
      logOk("签到", `${modeText}成功，当前积分=${score}`);
    } else if (result.code === 0 && result.msg?.includes("已签到")) {
      $.msg($.name, "ℹ️ 今日已签到", result.msg);
      logStep("签到", `重复签到提示: ${result.msg}`);
    } else {
      $.msg($.name, `⚠️ ${modeText}失败`, result.msg || `未知错误 (code: ${result.code})`);
      logWarn("签到", `失败: code=${result.code}, msg=${result.msg || "未知错误"}`);
    }
  } catch (e) {
    $.msg($.name, "❌ 解析失败", "返回内容非 JSON 格式");
    logWarn("签到", `响应解析异常: ${e}`);
  }
}

// 浏览资讯文章（增加活跃度）
async function browseArticles() {
  const token = $.getdata(tokenKey);
  if (!token) {
    logWarn("浏览", "未找到 token，跳过浏览任务");
    return;
  }

  const BROWSE_COUNT = 10;
  const BROWSE_DELAY = 2000; // 间隔2秒
  const ID_MIN = 100;
  const ID_MAX = 285;

  // Fisher-Yates shuffle 保证10篇文章 ID 互不重复，避免重复访问同一篇不计积分
  const allIds = Array.from({ length: ID_MAX - ID_MIN + 1 }, (_, i) => i + ID_MIN);
  for (let i = allIds.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [allIds[i], allIds[j]] = [allIds[j], allIds[i]];
  }
  const ids = allIds.slice(0, BROWSE_COUNT);

  let successCount = 0;
  let failCount = 0;
  let sharedTitle = null;

  logStep("浏览", `开始浏览资讯: ${BROWSE_COUNT} 篇，间隔 ${BROWSE_DELAY / 1000}s`);

  for (let i = 0; i < BROWSE_COUNT; i++) {
    const articleId = ids[i];
    const articleUrl = `https://yidian.xiangerxue.cn/api/information/getInfo?id=${articleId}`;

    try {
      const response = await withRetry(
        () => $.http.get({ url: articleUrl, headers: buildHeaders(token) }),
        3, 1500, `浏览[${i + 1}]`
      );
      const result = JSON.parse(response.body);

      if (result.code === 1) {
        successCount++;
        const fullTitle = result.data?.name ?? "";
        logStep("浏览", `${i + 1}/${BROWSE_COUNT} 成功 | ID=${articleId} | 标题=${clipText(fullTitle, 15) || "无标题"}`);
        if (!sharedTitle && fullTitle) sharedTitle = fullTitle;
      } else {
        failCount++;
        logWarn("浏览", `${i + 1}/${BROWSE_COUNT} 失败 | ID=${articleId} | code=${result.code}`);
      }
    } catch (e) {
      failCount++;
      logWarn("浏览", `${i + 1}/${BROWSE_COUNT} 异常（已重试3次）| ID=${articleId} | ${e}`);
    }

    // 最后一次不需要延迟
    if (i < BROWSE_COUNT - 1) {
      await sleep(BROWSE_DELAY);
    }
  }

  logOk("浏览", `任务完成: 成功 ${successCount} 篇，失败 ${failCount} 篇`);
  $.msg($.name, "📖 浏览资讯完成", `成功: ${successCount}/${BROWSE_COUNT} 篇 | 失败: ${failCount} 篇`);

  if (sharedTitle) {
    await shareArticle(token, sharedTitle);
  }
}

// 分享文章（每日首次分享可获得5积分）
async function shareArticle(token, title) {
  const shareUrl = `https://yidian.xiangerxue.cn/api/user/recordShareTime?memo=${encodeURIComponent(title)}`;

  logStep("分享", `开始分享: ${clipText(title, 20)}`);

  let response;
  try {
    response = await withRetry(
      () => $.http.get({ url: shareUrl, headers: buildHeaders(token) }),
      3, 2000, "分享"
    );
  } catch (e) {
    logWarn("分享", `分享网络请求失败（已重试3次）: ${e}`);
    return;
  }

  try {
    const result = JSON.parse(response.body);
    if (result.code === 1) {
      logOk("分享", "分享成功");
      $.msg($.name, "🔗 分享成功", "每日首次分享可获得5积分");
    } else {
      logWarn("分享", `分享返回: code=${result.code}, msg=${result.msg || "无"}`);
    }
  } catch (e) {
    logWarn("分享", `分享响应解析异常: ${e}`);
  }
}

// ─── Env ─────────────────────────────────────────────────────

function Env(name) {
  const isLoon = typeof $loon !== "undefined", isSurge = typeof $httpClient !== "undefined" && !isLoon, isQX = typeof $task !== "undefined";
  const http = { get: o => send(o, 'GET'), post: o => send(o, 'POST') };
  const send = (o, m) => new Promise((r, j) => {
    const opt = isQX ? o : { url: o.url, headers: o.headers, body: o.body };
    if (isQX) {
      opt.method = m;
      $task.fetch(opt).then(res => r(res)).catch(j);
    } else {
      const c = m === 'POST' ? $httpClient.post : $httpClient.get;
      c(opt, (e, res, b) => { if (e) j(e); else { res.body = b; r(res); } });
    }
  });
  const setdata = (v, k) => isQX ? $prefs.setValueForKey(v, k) : $persistentStore.write(v, k);
  const getdata = k => isQX ? $prefs.valueForKey(k) : $persistentStore.read(k);
  const msg = (t, s, m) => {
    if (isSurge || isLoon) $notification.post(t, s, m);
    if (isQX) $notify(t, s, m);
    console.log(`${t}\n${s}\n${m}`);
  };
  const log = console.log;
  const logErr = (e, resp) => { log(`❌ ${name} - Error: ${e}`); if (resp) log(`Response: ${JSON.stringify(resp)}`); };
  // fix: 原代码 isQX ? $done(v) : $done(v) 两个分支完全相同
  const done = v => $done(v ?? {});
  return { name, isLoon, isSurge, isQX, http, setdata, getdata, msg, log, logErr, done };
}
