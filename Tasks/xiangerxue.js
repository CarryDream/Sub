/******************************************
 * @name 慧幸福签到
 * @author CarryDream
 * @update 2025-06-17
 * @version 1.4.0
 * @description 签到 + 浏览资讯(5~7篇) + 分享 + 自动重试 + 每日积分汇总
 ******************************************
 */

/*
[task_local]
# 每天上午9点自动签到 + 浏览资讯
# 参数说明：type=1 固定签到, type=2 随机签到（默认）
# 功能说明：
#   1. 自动签到（支持固定/随机模式，失败自动重试最多3次）
#   2. 自动浏览 5~7 篇资讯（每天随机数量，ID 不重复，失败自动重试）
#   3. 分享一篇文章获取5积分（失败自动重试）
#   4. 执行结束后推送当日积分汇总
#
# 积分规则：签到积分(API) + 阅读2分/篇(上限10) + 分享5分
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
const VERSION  = "1.4.0";

// ─── 工具函数 ─────────────────────────────────────────────────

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

function now() {
  const d = new Date(), p = n => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth()+1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function today() {
  const d = new Date(), p = n => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth()+1)}-${p(d.getDate())}`;
}

// 日志：[阶段] 内容（移除冗余的脚本名前缀，由 banner 统一标识）
function log(stage, detail)     { $.log(`[${stage}] ${detail}`); }
function logOk(stage, detail)   { $.log(`[${stage}] ✅ ${detail}`); }
function logWarn(stage, detail) { $.log(`[${stage}] ⚠️  ${detail}`); }

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// 构建通用请求头（统一维护）
function buildHeaders(token) {
  return {
    "Host": "yidian.xiangerxue.cn",
    "token": token,
    "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.66(0x18004237) NetType/WIFI Language/zh_CN",
    "content-type": "application/json"
  };
}

// 网络请求重试包装器（最多 maxRetries 次，间隔 retryDelay ms）
async function withRetry(fn, maxRetries = 3, retryDelay = 2000, label = "") {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (attempt < maxRetries) {
        logWarn("重试", `${label} 第${attempt}/${maxRetries}次失败，${retryDelay / 1000}s后重试`);
        await sleep(retryDelay);
      } else {
        logWarn("重试", `${label} 达到最大重试次数(${maxRetries})，放弃`);
        throw e;
      }
    }
  }
}

// ─── 日志输出：开始/结束 Banner ───────────────────────────────

function printBanner() {
  const modeText = ARGS.type === "1" ? "固定签到" : "随机签到";
  $.log("┌─────────────────────────────────────────┐");
  $.log(`│  慧幸福签到  v${VERSION}  [${modeText}]`);
  $.log(`│  开始时间: ${now()}`);
  $.log("└─────────────────────────────────────────┘");
}

// signResult  : { signSuccess, signScore }   signScore: number|null
// browseResult: { successCount, readScore }
// shareResult : { shareSuccess, shareScore }
function printSummary(signResult, browseResult, shareResult) {
  const { signScore }           = signResult;
  const { successCount, readScore } = browseResult;
  const { shareScore }          = shareResult;

  const signStr  = signScore !== null ? `${signScore} 分` : "未知（签到失败）";
  const readStr  = `${readScore} 分  (${successCount}篇 × 2，上限10)`;
  const shareStr = `${shareScore} 分`;
  const totalStr = signScore !== null
    ? `${signScore + readScore + shareScore} 分`
    : `${readScore + shareScore} 分  + 签到积分(未知)`;

  $.log("┌─────────────────────────────────────────┐");
  $.log("│  📊 今日积分汇总");
  $.log(`│    签到积分: ${signStr}`);
  $.log(`│    阅读积分: ${readStr}`);
  $.log(`│    分享积分: ${shareStr}`);
  $.log("│  ─────────────────────────────────────");
  $.log(`│    今日合计: ${totalStr}`);
  $.log(`│  结束时间: ${now()}`);
  $.log("└─────────────────────────────────────────┘");

  // 汇总推送（合并为一条，减少通知打扰）
  const signPart  = signScore !== null ? `${signScore}分` : "?分";
  const totalPart = signScore !== null ? `合计 ${signScore + readScore + shareScore}分` : `阅读+分享 ${readScore + shareScore}分`;
  $.msg(
    $.name,
    "📊 今日积分汇总",
    `签到:${signPart} | 阅读:${readScore}分(${successCount}篇) | 分享:${shareScore}分 | ${totalPart}`
  );
}

// ─── 参数解析 ─────────────────────────────────────────────────

const ARGS = (() => {
  let args = { type: "2" };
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
      const [k, v] = item.split("=");
      if (k && k.trim() === "type" && v) args.type = decodeURIComponent(v.trim());
    });
  } else if (str === "1" || str === "2") {
    args.type = str;
  }
  args.type = (args.type === "1" || args.type === "固定") ? "1" : "2";
  return args;
})();

// ─── 主流程 ───────────────────────────────────────────────────

!(async () => {
  if (typeof $request !== "undefined") {
    getToken();
    $.done({});
  } else {
    printBanner();
    const signResult   = await checkIn();
    const browseResult = await browseArticles();
    const shareResult  = browseResult.sharedTitle
      ? await shareArticle(browseResult.sharedTitle)
      : { shareSuccess: false, shareScore: 0 };
    printSummary(signResult, browseResult, shareResult);
    $.done();
  }
})().catch(e => {
  logWarn("主流程", `脚本执行异常: ${e}`);
  $.done();
});

// ─── 功能函数 ─────────────────────────────────────────────────

function getToken() {
  // 兼容大小写两种 header 格式
  const val = $request.headers["token"] || $request.headers["Token"];
  if (val) {
    const oldVal = $.getdata(tokenKey);
    if (val !== oldVal) {
      $.setdata(val, tokenKey);
      logOk("Token", `已更新: ${maskToken(val)}`);
      $.msg($.name, "✅ Token 已获取", "隐私信息已过滤保存");
    } else {
      log("Token", `未变化: ${maskToken(val)}`);
    }
  }
}

// 返回: { signSuccess: bool, signScore: number|null }
async function checkIn() {
  const token = $.getdata(tokenKey);
  if (!token) {
    $.msg($.name, "❌ Token 缺失", "请打开小程序触发 rewrite 规则");
    logWarn("签到", "未找到 token，已跳过");
    return { signSuccess: false, signScore: null };
  }

  const modeText = ARGS.type === "1" ? "固定签到" : "随机签到";
  const dateStr  = today();
  const signUrl  = `https://yidian.xiangerxue.cn/api/user/sign?type=${ARGS.type}&sign_type=1&date=${dateStr}`;

  log("签到", `${modeText} | 日期=${dateStr}`);

  let response;
  try {
    response = await withRetry(
      () => $.http.get({ url: signUrl, headers: buildHeaders(token) }),
      3, 2000, "签到"
    );
  } catch (e) {
    $.msg($.name, "❌ 签到失败", `网络请求失败（已重试3次）`);
    logWarn("签到", `网络请求失败: ${e}`);
    return { signSuccess: false, signScore: null };
  }

  try {
    const result = JSON.parse(response.body);
    if (result.code === 1) {
      const signScore = result.data?.score ?? null;
      $.msg($.name, `✅ ${modeText}成功`, signScore !== null ? `签到积分: ${signScore}` : "签到成功");
      logOk("签到", `成功 | 签到积分=${signScore ?? "未知"}`);
      return { signSuccess: true, signScore };
    } else if (result.code === 0 && result.msg?.includes("已签到")) {
      log("签到", `今日已签到: ${result.msg}`);
      return { signSuccess: false, signScore: 0 };
    } else {
      $.msg($.name, `⚠️ ${modeText}失败`, result.msg || `code=${result.code}`);
      logWarn("签到", `失败 | code=${result.code} | ${result.msg || "无msg"}`);
      return { signSuccess: false, signScore: null };
    }
  } catch (e) {
    $.msg($.name, "❌ 签到失败", "响应解析异常（非JSON）");
    logWarn("签到", `响应解析异常: ${e}`);
    return { signSuccess: false, signScore: null };
  }
}

// 返回: { successCount: number, readScore: number, sharedTitle: string|null }
async function browseArticles() {
  const token = $.getdata(tokenKey);
  if (!token) {
    logWarn("浏览", "未找到 token，已跳过");
    return { successCount: 0, readScore: 0, sharedTitle: null };
  }

  const BROWSE_DELAY       = 2000; // 每篇间隔 2s
  const ID_MIN             = 100;
  const ID_MAX             = 285;
  const POINTS_PER_ARTICLE = 2;
  const MAX_READ_POINTS    = 10;

  // 今日随机目标篇数: 5~7，每天不同
  const browseTarget  = Math.floor(Math.random() * 3) + 5;
  // 多备 10 篇应对失败
  const maxAttempts   = browseTarget + 10;

  // Fisher-Yates shuffle 保证 ID 不重复
  const allIds = Array.from({ length: ID_MAX - ID_MIN + 1 }, (_, i) => i + ID_MIN);
  for (let i = allIds.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [allIds[i], allIds[j]] = [allIds[j], allIds[i]];
  }
  const ids = allIds.slice(0, maxAttempts);

  let successCount = 0;
  let sharedTitle  = null;

  log("浏览", `今日目标: ${browseTarget} 篇 | ID范围: ${ID_MIN}-${ID_MAX} | 间隔 ${BROWSE_DELAY / 1000}s`);

  for (let i = 0; i < ids.length; i++) {
    if (successCount >= browseTarget) break;

    const articleId  = ids[i];
    const articleUrl = `https://yidian.xiangerxue.cn/api/information/getInfo?id=${articleId}`;
    const seq        = `${String(successCount + 1).padStart(2, "0")}/${browseTarget}`;

    try {
      const response = await withRetry(
        () => $.http.get({ url: articleUrl, headers: buildHeaders(token) }),
        3, 1500, `浏览[${seq}]`
      );
      const result = JSON.parse(response.body);

      if (result.code === 1) {
        successCount++;
        const fullTitle = result.data?.name ?? "";
        log("浏览", `${String(successCount).padStart(2, "0")}/${browseTarget} ✅  ID=${articleId} | ${clipText(fullTitle, 18) || "无标题"}`);
        if (!sharedTitle && fullTitle) sharedTitle = fullTitle;
      } else {
        logWarn("浏览", `ID=${articleId} code=${result.code}，跳过`);
      }
    } catch (e) {
      logWarn("浏览", `ID=${articleId} 异常（已重试3次），跳过`);
    }

    // 还需继续时才等待，最后一轮不等
    if (successCount < browseTarget && i < ids.length - 1) {
      await sleep(BROWSE_DELAY);
    }
  }

  const readScore = Math.min(successCount * POINTS_PER_ARTICLE, MAX_READ_POINTS);
  logOk("浏览", `完成 ${successCount}/${browseTarget} 篇 | 阅读积分=${readScore}`);

  return { successCount, readScore, sharedTitle };
}

// 返回: { shareSuccess: bool, shareScore: number }
async function shareArticle(title) {
  const token = $.getdata(tokenKey);
  if (!token) {
    logWarn("分享", "未找到 token，已跳过");
    return { shareSuccess: false, shareScore: 0 };
  }

  const shareUrl = `https://yidian.xiangerxue.cn/api/user/recordShareTime?memo=${encodeURIComponent(title)}`;
  log("分享", `分享文章: ${clipText(title, 20)}`);

  let response;
  try {
    response = await withRetry(
      () => $.http.get({ url: shareUrl, headers: buildHeaders(token) }),
      3, 2000, "分享"
    );
  } catch (e) {
    logWarn("分享", `网络失败（已重试3次）: ${e}`);
    return { shareSuccess: false, shareScore: 0 };
  }

  try {
    const result = JSON.parse(response.body);
    if (result.code === 1) {
      logOk("分享", "分享成功 | 积分+5");
      return { shareSuccess: true, shareScore: 5 };
    } else {
      logWarn("分享", `失败 | code=${result.code} | ${result.msg || "无msg"}`);
      return { shareSuccess: false, shareScore: 0 };
    }
  } catch (e) {
    logWarn("分享", `响应解析异常: ${e}`);
    return { shareSuccess: false, shareScore: 0 };
  }
}

// ─── Env ──────────────────────────────────────────────────────

function Env(name) {
  const isLoon = typeof $loon !== "undefined", isSurge = typeof $httpClient !== "undefined" && !isLoon, isQX = typeof $task !== "undefined";
  const http = { get: o => send(o, "GET"), post: o => send(o, "POST") };
  const send = (o, m) => new Promise((r, j) => {
    const opt = isQX ? o : { url: o.url, headers: o.headers, body: o.body };
    if (isQX) {
      opt.method = m;
      $task.fetch(opt).then(res => r(res)).catch(j);
    } else {
      const c = m === "POST" ? $httpClient.post : $httpClient.get;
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
  const done = v => $done(v ?? {});
  return { name, isLoon, isSurge, isQX, http, setdata, getdata, msg, log, logErr, done };
}
