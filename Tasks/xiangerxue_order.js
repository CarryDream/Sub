/******************************************
 * @name 慧幸福定时下单
 * @author CarryDream
 * @update 2026-12-21
 * @version 3.0.0
 * @description 零参数自动取最大ID商品(缓存1小时) -> 自动缓存默认地址 -> 高速抢单 + 防重复下单锁
 ******************************************
 */

/*
[task_local]
# 开箱即用（无参数）：自动获取商品列表最大 ID（最新上架）与默认地址并缓存 1 小时，直接冲刺抢单
# 提前 2 秒启动（QX 支持 6 段秒级 Cron；Surge/Loon 可改用 5 段 0 9 * * *）
58 59 8 * * * https://raw.githubusercontent.com/CarryDream/Sub/refs/heads/main/Tasks/xiangerxue_order.js, tag=慧幸福定时下单, img-url=https://icon.uiboy.com/icons/1607434573_preview.png, enabled=true

# 可选参数（一般无需配置，追加到 URL 后，如 ?id=17&num=1）：
#   id=17         指定商品 ID，支持逗号写多个备选如 id=17,23（不填默认取最大 ID）
#   keyword=套装   按商品名/副标题关键词匹配
#   num=1         下单数量（默认 1）
#   duration=45   单次冲刺时长/秒（默认 45，适配代理工具脚本超时上限）
#   dry_run=1     仅刷新 1 小时缓存并查看商品与地址，不下单
#   repeat=0      是否允许重复购买同一商品（默认 0=不允许，1=允许复购）

# 若已启用 xiangerxue.js（慧幸福签到）的 rewrite，无需重复配置以下两条
[rewrite_local]
^https:\/\/yidian\.xiangerxue\.cn\/api\/life\/.* url script-request-header https://raw.githubusercontent.com/CarryDream/Sub/refs/heads/main/Tasks/xiangerxue_order.js

[mitm]
hostname = yidian.xiangerxue.cn
*/

const $ = new Env("慧幸福定时下单");
const VERSION = "3.0.0";

const TOKEN_KEY = "xiangerxue_token";
const UA_KEY = "xiangerxue_ua";
const CACHE_KEY = "xiangerxue_order_cache";
const LOCK_KEY = "xiangerxue_order_lock";

const CACHE_TTL_MS = 60 * 60 * 1000; // 1 小时缓存有效期
const DEFAULT_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.66(0x18004237) NetType/WIFI Language/zh_CN";

const STOCK_OUT_MSG = "商品库存不足";
const TOKEN_INVALID_KEYWORDS = ["token", "登录", "过期", "unauthorized", "身份"];
const FATAL_STOP_KEYWORDS = ["积分不足", "余额不足"];
const ITEM_SKIP_KEYWORDS = ["限购", "上限", "已下架", "商品不存在"];

// ─── 工具函数 ─────────────────────────────────────────────────

const pad = n => String(n).padStart(2, "0");

function formatDateTime(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function nowTimeStr() {
  const d = new Date();
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function clipText(text, len) {
  const s = String(text || "");
  return s.length > len ? `${s.slice(0, len)}...` : s;
}

function maskToken(token) {
  const s = String(token || "");
  if (!s) return "空";
  if (s.length <= 8) return `${s.slice(0, 2)}***${s.slice(-2)}`;
  return `${s.slice(0, 4)}***${s.slice(-4)}`;
}

function getHeaderCI(headers, name) {
  if (!headers || typeof headers !== "object") return "";
  const target = name.toLowerCase();
  const key = Object.keys(headers).find(k => k.toLowerCase() === target);
  return key ? String(headers[key] || "").trim() : "";
}

function randomInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function getStock(product) {
  return Math.max(0, parseInt(product?.stock, 10) || 0);
}

function matchKeywords(msg, keywords) {
  if (!msg) return false;
  const lower = String(msg).toLowerCase();
  return keywords.some(kw => lower.includes(kw));
}

function isTokenError(statusCode, data) {
  if (statusCode === 401 || statusCode === 403) return true;
  if (!data || data.code === 1) return false;
  if (data.code === 401) return true;
  return matchKeywords(data.msg, TOKEN_INVALID_KEYWORDS);
}

function log(stage, detail) { $.log(`[${stage}] ${detail}`); }
function logOk(stage, detail) { $.log(`[${stage}] ✅ ${detail}`); }
function logWarn(stage, detail) { $.log(`[${stage}] ⚠️ ${detail}`); }

function readJsonStore(key) {
  try {
    const raw = $.getdata(key);
    return raw ? JSON.parse(raw) : null;
  } catch (_) {
    return null;
  }
}

function writeJsonStore(key, obj) {
  try {
    $.setdata(JSON.stringify(obj), key);
  } catch (e) {
    logWarn("存储", `写入 ${key} 失败: ${e}`);
  }
}

// ─── 参数解析 ─────────────────────────────────────────────────

const ARGS = (() => {
  const args = {
    id: "",
    keyword: "",
    num: 1,
    duration: 45,
    dry_run: false,
    repeat: 0,
    // 隐藏可选参数（兼容旧配置，无需日常填写）
    address_id: "",
    pay_type: "score",
    remark: "",
    retry_min_ms: 200,
    retry_max_ms: 450,
    req_timeout: 5000,
    run_minutes: 0
  };

  let input = null;
  if (typeof $argument !== "undefined") {
    input = $argument;
  } else if (typeof $environment !== "undefined" && $environment.sourcePath) {
    input = $environment.sourcePath.split(/[?#]/)[1];
  }

  let hasDuration = false;
  if (input) {
    const assign = (k, v) => {
      if (k === "dry_run") args.dry_run = v === "1" || v === true || String(v).toLowerCase() === "true";
      else if (k === "repeat") args.repeat = (v === "1" || v === 1 || v === true || String(v).toLowerCase() === "true") ? 1 : 0;
      else if (k in args) {
        if (k === "duration") hasDuration = true;
        args[k] = v;
      }
    };

    if (typeof input === "object") {
      Object.keys(input).forEach(k => {
        if (input[k] !== undefined && input[k] !== null) assign(k, input[k]);
      });
    } else {
      const str = String(input).trim().replace(/^\?/, "");
      str.split("&").forEach(item => {
        const idx = item.indexOf("=");
        if (idx <= 0) return;
        const k = decodeURIComponent(item.slice(0, idx).trim());
        const v = decodeURIComponent(item.slice(idx + 1).trim());
        assign(k, v);
      });
    }
  }

  args.ids = String(args.id || "")
    .split(/[,，]/)
    .map(s => s.trim())
    .filter(Boolean);
  args.keyword = String(args.keyword || "").trim();
  args.num = Math.max(1, parseInt(args.num, 10) || 1);
  args.req_timeout = Math.max(1000, parseInt(args.req_timeout, 10) || 5000);
  args.retry_min_ms = Math.max(100, parseInt(args.retry_min_ms, 10) || 200);
  args.retry_max_ms = Math.max(args.retry_min_ms, parseInt(args.retry_max_ms, 10) || 450);

  if (!hasDuration && parseInt(args.run_minutes, 10) > 0) {
    args.duration = Math.max(5, parseInt(args.run_minutes, 10) * 60);
  } else {
    args.duration = Math.max(5, parseInt(args.duration, 10) || 45);
  }

  return args;
})();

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
    logOk("Token", `已更新: ${maskToken(val)}`);
    $.msg($.name, "✅ Token 已更新", "已保存，定时下单将自动生效");
  } else {
    log("Token", `未变化: ${maskToken(val)}`);
  }
}

// ─── HTTP 封装 ────────────────────────────────────────────────

function buildHeaders(token) {
  return {
    "Host": "yidian.xiangerxue.cn",
    "token": token,
    "User-Agent": $.getdata(UA_KEY) || DEFAULT_UA,
    "Content-Type": "application/json"
  };
}

function requestJson(method, url, token, bodyObj = null) {
  return new Promise(resolve => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve({ ok: false, tokenInvalid: false, netError: true, data: null, msg: `超时(${ARGS.req_timeout}ms)` });
      }
    }, ARGS.req_timeout);

    const opt = { url, headers: buildHeaders(token) };
    if (bodyObj !== null) opt.body = JSON.stringify(bodyObj);

    const req = method === "POST" ? $.http.post(opt) : $.http.get(opt);
    req.then(
      res => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const status = Number(res.statusCode ?? res.status ?? 200);
        if (status >= 500) {
          resolve({ ok: false, tokenInvalid: false, netError: true, data: null, msg: `HTTP ${status}` });
          return;
        }
        let data = null;
        try {
          data = JSON.parse(res.body || "");
        } catch (_) {
          if (status === 401 || status === 403) {
            resolve({ ok: false, tokenInvalid: true, netError: false, data: null, msg: `HTTP ${status}` });
            return;
          }
          resolve({ ok: false, tokenInvalid: false, netError: true, data: null, msg: "响应非JSON" });
          return;
        }
        if (isTokenError(status, data)) {
          resolve({ ok: false, tokenInvalid: true, netError: false, data, msg: data?.msg || `HTTP ${status}` });
          return;
        }
        resolve({ ok: data.code === 1, tokenInvalid: false, netError: false, data, msg: data.msg || "" });
      },
      err => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ok: false, tokenInvalid: false, netError: true, data: null, msg: String(err) });
      }
    );
  });
}

// ─── 接口封装 ─────────────────────────────────────────────────

function sortProductsByMaxId(list) {
  return [...list].sort((a, b) => {
    const na = Number(a.id);
    const nb = Number(b.id);
    if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return nb - na;
    return String(b.id).localeCompare(String(a.id));
  });
}

function normalizeProduct(p) {
  return {
    id: String(p.id),
    name: String(p.name || `商品#${p.id}`),
    subtitle: String(p.subtitle || ""),
    score: String(p.score ?? "0"),
    stock: getStock(p),
    pay_num: p.pay_num ?? "-"
  };
}

async function fetchProductList(token) {
  for (const size of [50, 10]) {
    const url = `https://yidian.xiangerxue.cn/api/life/getProductList?page=1&size=${size}&order=`;
    const res = await requestJson("GET", url, token);
    if (res.tokenInvalid) return { tokenInvalid: true, products: null, msg: res.msg };
    if (!res.ok) continue;
    const rawList = Array.isArray(res.data?.data?.data)
      ? res.data.data.data
      : (Array.isArray(res.data?.data) ? res.data.data : []);
    if (rawList.length) {
      return { tokenInvalid: false, products: sortProductsByMaxId(rawList.map(normalizeProduct)), msg: "" };
    }
  }
  return { tokenInvalid: false, products: null, msg: "商品列表为空或获取失败" };
}

async function fetchProductStock(token, productId) {
  const url = `https://yidian.xiangerxue.cn/api/life/getProductInfo?id=${productId}`;
  const res = await requestJson("GET", url, token);
  if (!res.ok || res.data?.data?.stock === undefined) return null;
  const stock = parseInt(res.data.data.stock, 10);
  return Number.isNaN(stock) ? null : Math.max(0, stock);
}

async function fetchOrderData(token, productId) {
  const url = `https://yidian.xiangerxue.cn/api/life/getOrderData?id=${productId}&address_id=`;
  const res = await requestJson("GET", url, token);
  if (res.tokenInvalid) return { tokenInvalid: true, data: null, msg: res.msg };
  if (!res.ok || !res.data?.data) return { tokenInvalid: false, data: null, msg: res.msg || "获取下单信息失败" };
  return { tokenInvalid: false, data: res.data.data, msg: "" };
}

async function submitOrder(token, productId, addressId) {
  const url = "https://yidian.xiangerxue.cn/api/life/createOrder";
  const payload = {
    address_id: addressId,
    id: productId,
    num: ARGS.num,
    pay_type: ARGS.pay_type || "score",
    remark: ARGS.remark || ""
  };
  const res = await requestJson("POST", url, token, payload);
  const d = res.data?.data;
  return {
    ok: res.ok,
    tokenInvalid: res.tokenInvalid,
    netError: res.netError,
    code: res.data?.code ?? -1,
    msg: res.msg || "",
    orderId: d ? String(d.order_id || d.id || d.order_sn || "") : ""
  };
}

// ─── 1 小时缓存 & 防重复锁 ────────────────────────────────────

function loadValidCache(nowMs = Date.now()) {
  const cache = readJsonStore(CACHE_KEY);
  if (!cache || !cache.cachedAt) return null;
  const ageMs = nowMs - cache.cachedAt;
  if (ageMs < 0 || ageMs >= CACHE_TTL_MS) return null;
  return { ...cache, remainMin: Math.ceil((CACHE_TTL_MS - ageMs) / 60000) };
}

async function refreshCache(token, { refreshAllStocks = false, probeId = "" } = {}) {
  const listRes = await fetchProductList(token);
  if (listRes.tokenInvalid) return { tokenInvalid: true, cache: null, msg: listRes.msg };
  if (!listRes.products?.length) return { tokenInvalid: false, cache: null, msg: listRes.msg };

  const products = listRes.products;
  const maxProduct = products[0];

  if (refreshAllStocks) {
    // 仅 dry_run 查看清单时并发小批次刷新库存
    const batchSize = 5;
    for (let i = 0; i < products.length; i += batchSize) {
      const slice = products.slice(i, i + batchSize);
      const stocks = await Promise.all(slice.map(p => fetchProductStock(token, p.id)));
      slice.forEach((p, idx) => {
        if (stocks[idx] !== null) p.stock = stocks[idx];
      });
    }
  }

  const targetProbeId = probeId || maxProduct.id;
  const orderRes = await fetchOrderData(token, targetProbeId);
  if (orderRes.tokenInvalid) return { tokenInvalid: true, cache: null, msg: orderRes.msg };

  const addr = orderRes.data?.address;
  const addressId = addr?.id ? String(addr.id) : "";
  const addressInfo = addr
    ? {
        contacts: addr.contacts || "",
        mobile: addr.mobile || "",
        fullAddress: `${addr.province || ""}${addr.city || ""}${addr.district || ""}${addr.address || ""}`
      }
    : null;

  if (orderRes.data?.product && String(orderRes.data.product.id) === maxProduct.id) {
    maxProduct.stock = getStock(orderRes.data.product);
    if (orderRes.data.product.score !== undefined) maxProduct.score = String(orderRes.data.product.score);
  }

  const cache = {
    cachedAt: Date.now(),
    addressId,
    addressInfo,
    userScore: orderRes.data?.user_score,
    maxProduct,
    products
  };
  writeJsonStore(CACHE_KEY, cache);
  logOk("缓存", `已刷新(有效期60分钟) | 最大ID=${maxProduct.id}(${clipText(maxProduct.name, 14)}) | 共${products.length}件 | 地址=${addressId || "未获取"}`);
  return { tokenInvalid: false, cache, msg: "" };
}

function buildLockSignature(candidates) {
  if (ARGS.ids.length) return `id:${ARGS.ids.join(",")}`;
  if (ARGS.keyword) return `kw:${ARGS.keyword.toLowerCase()}`;
  return `auto_max:${candidates[0].id}`;
}

function loadOrderLock() {
  const raw = readJsonStore(LOCK_KEY);
  if (!raw || typeof raw !== "object") {
    return { boughtIds: {}, lastSignature: "", lastOrder: null };
  }
  const boughtIds = raw.boughtIds && typeof raw.boughtIds === "object" ? raw.boughtIds : {};
  if (raw.productId && !boughtIds[String(raw.productId)]) {
    boughtIds[String(raw.productId)] = {
      productId: String(raw.productId),
      productName: raw.productName || "",
      orderId: raw.orderId || "",
      orderedAt: raw.orderedAt || "",
      reminded: Boolean(raw.reminded)
    };
  }
  return {
    boughtIds,
    lastSignature: raw.lastSignature || raw.signature || "",
    lastOrder: raw.lastOrder || (raw.productId ? boughtIds[String(raw.productId)] : null)
  };
}

function filterByDuplicateLock(candidates) {
  if (ARGS.repeat === 1) {
    return { blocked: false, candidates, skippedIds: [], record: null, lock: null };
  }
  const lock = loadOrderLock();
  const sig = buildLockSignature(candidates);

  if (lock.lastSignature && lock.lastSignature === sig && lock.lastOrder) {
    return { blocked: true, candidates: [], skippedIds: [], record: lock.lastOrder, lock };
  }

  const eligible = [];
  const skippedIds = [];
  for (const item of candidates) {
    if (lock.boughtIds[String(item.id)]) skippedIds.push(String(item.id));
    else eligible.push(item);
  }

  if (!eligible.length) {
    const firstRecord = lock.boughtIds[String(candidates[0].id)];
    return { blocked: true, candidates: [], skippedIds, record: firstRecord, lock };
  }

  return { blocked: false, candidates: eligible, skippedIds, record: null, lock };
}

function saveOrderLock(candidates, product, orderId) {
  const lock = loadOrderLock();
  const id = String(product.id);
  const record = {
    productId: id,
    productName: product.name,
    orderId: orderId || "",
    orderedAt: formatDateTime(),
    reminded: false
  };
  lock.boughtIds[id] = record;

  // 保留最近 100 条历史购买记录，防止存储无限增长
  const keys = Object.keys(lock.boughtIds);
  if (keys.length > 100) {
    keys
      .sort((a, b) => String(lock.boughtIds[a].orderedAt || "").localeCompare(String(lock.boughtIds[b].orderedAt || "")))
      .slice(0, keys.length - 100)
      .forEach(k => delete lock.boughtIds[k]);
  }

  lock.lastSignature = buildLockSignature(candidates);
  lock.lastOrder = record;
  writeJsonStore(LOCK_KEY, lock);
}

// ─── 目标解析（含 1 小时缓存） ────────────────────────────────

async function resolveTargetAndAddress(token) {
  const validCache = loadValidCache();

  // 模式 1：显式指定商品 ID（优先复用 1 小时地址缓存，零额外列表请求）
  if (ARGS.ids.length) {
    const prodMap = new Map((validCache?.products || []).map(p => [String(p.id), p]));
    const candidates = ARGS.ids.map(id => prodMap.get(id) || { id, name: `商品#${id}`, score: "0", stock: 999 });

    let addressId = ARGS.address_id || validCache?.addressId || "";
    if (!addressId) {
      log("地址", "未命中地址缓存，实时获取默认地址");
      const orderRes = await fetchOrderData(token, candidates[0].id);
      if (orderRes.tokenInvalid) return { tokenInvalid: true, msg: orderRes.msg };
      if (orderRes.data?.address?.id) {
        addressId = String(orderRes.data.address.id);
        const nextCache = validCache
          ? { ...validCache, addressId, cachedAt: validCache.cachedAt }
          : { cachedAt: Date.now(), addressId, addressInfo: null, maxProduct: null, products: [] };
        writeJsonStore(CACHE_KEY, nextCache);
      }
    } else if (!ARGS.address_id && validCache) {
      logOk("缓存", `复用地址缓存 id=${addressId}（剩余 ${validCache.remainMin} 分钟）`);
    }

    return { tokenInvalid: false, candidates, addressId, modeText: `指定ID(${ARGS.ids.join(",")})` };
  }

  // 模式 2 / 3：关键词 或 无参数默认取最大 ID（均使用 1 小时缓存）
  let cache = validCache;
  if (cache && cache.products?.length && (ARGS.address_id || cache.addressId)) {
    logOk("缓存", `命中 1 小时缓存（剩余 ${cache.remainMin} 分钟）| 最大ID=${cache.maxProduct?.id}`);
  } else {
    log("缓存", cache ? "缓存不完整，重新查询" : "无有效缓存或已超过 1 小时，重新查询商品列表");
    const ref = await refreshCache(token);
    if (ref.tokenInvalid) return { tokenInvalid: true, msg: ref.msg };
    if (!ref.cache) return { tokenInvalid: false, candidates: [], addressId: "", msg: ref.msg };
    cache = ref.cache;
  }

  const addressId = ARGS.address_id || cache.addressId || "";

  if (ARGS.keyword) {
    const kw = ARGS.keyword.toLowerCase();
    const matched = (cache.products || []).filter(p => `${p.name}${p.subtitle}`.toLowerCase().includes(kw));
    // 有库存的排前面，同条件下按 ID 从大到小（已预排）
    matched.sort((a, b) => (getStock(b) > 0 ? 1 : 0) - (getStock(a) > 0 ? 1 : 0));
    return {
      tokenInvalid: false,
      candidates: matched,
      addressId,
      modeText: `关键词"${ARGS.keyword}"`,
      msg: matched.length ? "" : `关键词"${ARGS.keyword}"未匹配到商品`
    };
  }

  // 无参数：取商品列表 ID 最大值（最新上架）
  const maxProd = cache.maxProduct || cache.products[0];
  return {
    tokenInvalid: false,
    candidates: maxProd ? [maxProd] : [],
    addressId,
    modeText: `自动最大ID(${maxProd?.id || "无"})`
  };
}

// ─── Dry Run（强制刷新缓存并展示清单，不下单） ─────────────────

async function runDryRun(token) {
  log("查询", `慧幸福定时下单 v${VERSION} | Dry Run（刷新 1 小时缓存，不下单）`);
  const ref = await refreshCache(token, { refreshAllStocks: true, probeId: ARGS.ids[0] || "" });
  if (ref.tokenInvalid) {
    $.msg($.name, "❌ Token 已失效", "请重新打开小程序获取 Token");
    return;
  }
  if (!ref.cache) {
    $.msg($.name, "❌ 查询失败", ref.msg || "无法获取商品列表");
    return;
  }

  const { products, maxProduct, addressId, addressInfo, userScore } = ref.cache;
  $.log("\n─── 📦 商品列表（按 ID 从大到小）───");
  products.forEach((p, idx) => {
    const tag = p.stock > 0 ? "✅" : "⏳无货";
    $.log(`  ${idx + 1}. [ID:${p.id}] ${clipText(p.name, 20)} | 积分:${p.score} | 库存:${p.stock} ${tag}`);
  });

  if (addressId) {
    const addrText = addressInfo ? `${addressInfo.contacts} ${addressInfo.fullAddress}` : "";
    $.log(`\n📍 默认地址已缓存: address_id=${addressId} ${addrText}`);
  } else {
    logWarn("地址", "未获取到默认地址，请先在小程序内设置默认收货地址");
  }
  if (userScore !== undefined) {
    $.log(`💰 当前积分余额: ${userScore}`);
  }

  $.log(`\n🎯 无参数默认将抢购最大 ID: [ID:${maxProduct.id}] ${maxProduct.name}（缓存有效期 1 小时）`);
  $.msg(
    $.name,
    "🧪 缓存已刷新（1小时有效）",
    `最大ID: ${maxProduct.id} ${clipText(maxProduct.name, 14)}\n积分:${maxProduct.score} | 库存:${maxProduct.stock} | 地址ID:${addressId || "无"}`
  );
}

// ─── 正式下单主流程 ───────────────────────────────────────────

async function runOrder(token) {
  const target = await resolveTargetAndAddress(token);
  if (target.tokenInvalid) {
    logWarn("Token", `Token 已失效: ${target.msg}`);
    $.msg($.name, "❌ Token 已失效", "请重新打开小程序获取 Token");
    return;
  }
  if (!target.candidates?.length) {
    logWarn("筛选", target.msg || "未找到目标商品");
    $.msg($.name, "❌ 无目标商品", target.msg || "请检查商品 ID 或关键词");
    return;
  }
  if (!target.addressId) {
    logWarn("地址", "未能获取默认收货地址");
    $.msg($.name, "❌ 地址获取失败", "请先在小程序设置默认收货地址");
    return;
  }

  // 防重复购买检查（repeat 默认 0：不允许重复购买同一商品；传 repeat=1 可复购）
  const guard = filterByDuplicateLock(target.candidates);
  if (guard.blocked) {
    const rec = guard.record;
    log("防重", `已于 ${rec.orderedAt} 买过 [${rec.productId}] ${clipText(rec.productName, 12)}，默认 repeat=0 禁止重复购买（如需复购请加 repeat=1）`);
    if (!rec.reminded) {
      rec.reminded = true;
      if (guard.lock.boughtIds[rec.productId]) guard.lock.boughtIds[rec.productId].reminded = true;
      if (guard.lock.lastOrder && guard.lock.lastOrder.productId === rec.productId) guard.lock.lastOrder.reminded = true;
      writeJsonStore(LOCK_KEY, guard.lock);
      $.msg($.name, "🔒 已跳过重复购买", `${clipText(rec.productName, 16)} 已购买过\n默认 repeat=0 不允许复购，如需复购请加 repeat=1`);
    }
    return;
  }
  if (guard.skippedIds.length) {
    log("防重", `已自动过滤曾购买过的商品 ID: ${guard.skippedIds.join(",")}`);
  }

  const activeCandidates = [...guard.candidates];
  let addressId = target.addressId;
  let addressRetried = false;

  log(
    "启动",
    `v${VERSION} | ${target.modeText} | 首选:[${activeCandidates[0].id}] ${clipText(activeCandidates[0].name, 14)} | 数量:${ARGS.num} | 地址:${addressId} | 时长:${ARGS.duration}s`
  );

  const deadline = Date.now() + ARGS.duration * 1000;
  let round = 0;
  let stockOutCount = 0;
  let netErrors = 0;
  let lastFailMsg = "";
  let idx = 0;

  while (Date.now() < deadline && activeCandidates.length > 0) {
    round++;
    if (idx >= activeCandidates.length) idx = 0;
    const product = activeCandidates[idx];

    if (round <= 3 || round % 25 === 0) {
      const leftSec = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      log("下单", `#${round} [${nowTimeStr()}] id=${product.id} 剩余${leftSec}s`);
    }

    const res = await submitOrder(token, product.id, addressId);

    // 1. 下单成功
    if (res.ok) {
      saveOrderLock(target.candidates, product, res.orderId);
      const cost = (parseInt(product.score, 10) || 0) * ARGS.num;
      const costPart = cost > 0 ? ` | 积分:${cost}` : "";
      logOk("下单", `成功! 轮次=#${round} | [${product.id}] ${product.name} x${ARGS.num} | 订单=${res.orderId || "未返回"}${costPart}`);
      $.msg(
        $.name,
        "✅ 下单成功（已启用防重复锁）",
        `${product.name} x${ARGS.num}\n订单: ${res.orderId || "未返回"}\n轮次: #${round}${costPart}`
      );
      return;
    }

    // 2. Token 失效 -> 立即中止
    if (res.tokenInvalid) {
      logWarn("下单", `Token 已失效，中止: ${res.msg}`);
      $.msg($.name, "❌ Token 已失效", "请重新打开小程序获取 Token");
      return;
    }

    // 3. 网络异常 / 超时
    if (res.netError) {
      netErrors++;
      lastFailMsg = res.msg;
      if (round <= 3 || netErrors % 10 === 0) {
        logWarn("下单", `#${round} 网络异常(连续${netErrors}次): ${res.msg}`);
      }
      if (netErrors >= 10 && netErrors % 10 === 0) {
        await sleep(1500);
      }
      if (Date.now() < deadline) await sleep(randomInt(ARGS.retry_min_ms, ARGS.retry_max_ms));
      continue;
    }
    netErrors = 0;

    const failMsg = res.msg || `code=${res.code}`;
    lastFailMsg = failMsg;

    // 4. 地址缓存失效兜底刷新一次
    if (!addressRetried && !ARGS.address_id && failMsg.includes("地址")) {
      addressRetried = true;
      logWarn("地址", `下单提示地址异常(${failMsg})，尝试实时刷新默认地址`);
      const orderRes = await fetchOrderData(token, product.id);
      if (orderRes.data?.address?.id) {
        addressId = String(orderRes.data.address.id);
        const curCache = readJsonStore(CACHE_KEY);
        if (curCache) {
          curCache.addressId = addressId;
          writeJsonStore(CACHE_KEY, curCache);
        }
        logOk("地址", `已刷新默认地址: ${addressId}`);
        continue;
      }
    }

    // 5. 不可恢复的账户级错误（积分不足等） -> 立即中止
    if (matchKeywords(failMsg, FATAL_STOP_KEYWORDS)) {
      logWarn("下单", `不可恢复错误，终止: ${failMsg}`);
      $.msg($.name, "❌ 下单中止", `[${product.id}] ${product.name}\n原因: ${failMsg}`);
      return;
    }

    // 6. 不可恢复的商品级错误（限购/下架等） -> 剔除当前候选，无候选则中止
    if (matchKeywords(failMsg, ITEM_SKIP_KEYWORDS)) {
      logWarn("下单", `[${product.id}] 不可下单(${failMsg})，移出候选`);
      activeCandidates.splice(idx, 1);
      if (!activeCandidates.length) {
        $.msg($.name, "❌ 下单中止", `所有候选商品均不可下单\n最后原因: ${failMsg}`);
        return;
      }
      continue;
    }

    // 7. 库存不足 -> 单商品直接继续冲；多商品轮询切换
    if (failMsg.includes(STOCK_OUT_MSG)) {
      stockOutCount++;
      if (stockOutCount <= 3 || stockOutCount % 25 === 0) {
        log("库存", `#${round} [${product.id}] 库存不足(累计${stockOutCount}次)`);
      }
      if (activeCandidates.length > 1) {
        idx = (idx + 1) % activeCandidates.length;
      }
    } else if (round <= 3 || round % 20 === 0) {
      logWarn("下单", `#${round} 失败: ${failMsg}`);
    }

    if (Date.now() < deadline) {
      await sleep(randomInt(ARGS.retry_min_ms, ARGS.retry_max_ms));
    }
  }

  logWarn("结束", `未能下单成功 | 共 ${round} 轮 / ${ARGS.duration}s | 最后状态: ${lastFailMsg || "无"}`);
  $.msg(
    $.name,
    "⚠️ 未能下单成功",
    `执行 ${round} 轮 / ${ARGS.duration}秒\n最后返回: ${clipText(lastFailMsg || "超时未抢到", 40)}`
  );
}

// ─── 主入口 ───────────────────────────────────────────────────

!(async () => {
  if (typeof $request !== "undefined") {
    captureToken();
    $.done({});
    return;
  }

  const token = $.getdata(TOKEN_KEY);
  if (!token) {
    logWarn("Token", "未找到 token，请先打开小程序触发抓包");
    $.msg($.name, "❌ Token 缺失", "请打开「慧幸福」小程序自动获取 Token");
    $.done();
    return;
  }

  if (ARGS.dry_run) {
    await runDryRun(token);
  } else {
    await runOrder(token);
  }
  $.done();
})().catch(e => {
  logWarn("主流程", `执行异常: ${e}`);
  $.msg($.name, "❌ 脚本异常", String(e));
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
