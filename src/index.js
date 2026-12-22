// PIRATE Worker — server-side ledger. The browser never decides balances or payments.

const num = (v, d) => (v !== undefined && v !== "" && !isNaN(Number(v)) ? Number(v) : d);
const now = () => Math.floor(Date.now() / 1000);

function cfg(env) {
  return {
    baseRate: num(env.MINING_DAILY_RATE, 600),
    boostPer1k: num(env.BOOST_PER_1K, 100),
    refBonus: num(env.REF_BONUS, 500),
    minWithdraw: num(env.MIN_WITHDRAW, 1),
    adReward: num(env.AD_REWARD, 50),
    adLimit: num(env.AD_LIMIT, 5),
    adSeconds: num(env.AD_SECONDS, 10),
    payNano: String(env.PAY_NANO || "100000000"), // 0.1 TON
    channelReward: num(env.CHANNEL_REWARD, 50),
    channels: [env.CHANNEL_1 || "@Piratemainr", env.CHANNEL_2, env.CHANNEL_3].filter(Boolean)
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { headers: corsHeaders() });
    if (url.pathname === "/api/health") return json({ ok: true, app: "PIRATE", hasBotToken: Boolean(env.TELEGRAM_BOT_TOKEN), hasPayAddress: Boolean(env.PAY_ADDRESS), hasTonKey: Boolean(env.TONCENTER_API_KEY), hasDb: Boolean(env.DB) });
    if (url.pathname === "/api/telegram/webhook" && request.method === "POST") return handleTelegramWebhook(request, env);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);

    const auth = await authenticateTelegram(request, env);
    if (!auth.ok) return json({ error: auth.error }, 401);
    const tg = auth.user, id = String(tg.id), C = cfg(env), p = url.pathname, m = request.method;

    try {
      await upsertTelegramUser(env.DB, tg, auth.startParam);
      if (p === "/api/me" && m === "GET") return json(await state(env, id, C));
      if (p === "/api/wallet/link" && m === "POST") return await walletLink(request, env, id);
      if (p === "/api/pay/create" && m === "POST") return await payCreate(env, id, C);
      if (p === "/api/pay/verify" && m === "POST") return await payVerify(env, id, C);
      if (p === "/api/claim" && m === "POST") { await checkpoint(env, id, C); return json(await state(env, id, C)); }
      if (p === "/api/boost" && m === "POST") return await boost(request, env, id, C);
      if (p === "/api/task/ad/start" && m === "POST") return await adStart(env, id, C);
      if (p === "/api/task/ad/claim" && m === "POST") return await adClaim(env, id, C);
      if (p === "/api/task/channel" && m === "POST") return await channelClaim(request, env, id, C);
      if (p === "/api/withdraw" && m === "POST") return await withdraw(request, env, id, C);
      if (p === "/api/checkin" && m === "POST") return await checkin(env, id, C);
      return json({ error: "Not found" }, 404);
    } catch (e) {
      console.error(p, e);
      return json({ error: "Server error" }, 500);
    }
  }
};

/* ---------- ledger helpers ---------- */
const rateOf = (u, C) => C.baseRate + (u.boost_spent || 0) / 1000 * C.boostPer1k;
// Mined but not yet claimed. Mining stops 24h after the last claim.
function pendingOf(u, C) {
  if (!u.mining_started_at) return 0;
  const last = u.last_accrual_at || u.mining_started_at;
  return Math.min(86400, Math.max(0, now() - last)) * rateOf(u, C) / 86400;
}
// Move accrued mining into the stored balance. Call before any balance change.
// A single UPDATE, so parallel requests cannot credit the same seconds twice.
async function checkpoint(env, id, C) {
  const t = now();
  const earned = "MIN(86400, MAX(0, ?1 - COALESCE(last_accrual_at, mining_started_at))) * (?2 + boost_spent / 1000.0 * ?3) / 86400.0";
  await env.DB.prepare(`UPDATE users SET balance_pirate = balance_pirate + ${earned}, total_mined_pirate = total_mined_pirate + ${earned}, last_accrual_at = MAX(?1, COALESCE(last_accrual_at, 0)), updated_at = ?1 WHERE telegram_id = ?4 AND mining_started_at IS NOT NULL`)
    .bind(t, C.baseRate, C.boostPer1k, id).run();
}
async function state(env, id, C) {
  const u = await getUser(env.DB, id);
  const refs = await env.DB.prepare("SELECT COUNT(*) AS total, SUM(CASE WHEN mining_started_at IS NOT NULL THEN 1 ELSE 0 END) AS active FROM users WHERE referrer_id = ?").bind(id).first();
  const done = await env.DB.prepare("SELECT task_key, created_at FROM tasks_done WHERE telegram_id = ?").bind(id).all();
  const keys = (done.results || []).map(r => r.task_key);
  const doneMap = Object.fromEntries((done.results || []).map(r => [r.task_key, Number(r.created_at || 0)]));
  const tnow = now();
  const channelsData = C.channels.map((_, i) => {
    const ts = doneMap["channel_" + i] || 0;
    const left = ts ? Math.max(0, 86400 - (tnow - ts)) : 0;
    return { done: left > 0, left };
  });
  const wd = await env.DB.prepare("SELECT amount, status, created_at FROM withdrawals WHERE telegram_id = ? ORDER BY id DESC LIMIT 5").bind(id).all();
  const today = new Date().toISOString().slice(0, 10);
  const ci = await checkinInfo(env, id);
  return {
    user: publicUser(u),
    checkin: ci,
    balance: u.balance_pirate || 0,
    pending: pendingOf(u, C),
    claimLeft: u.mining_started_at ? Math.max(0, 86400 - (now() - (u.last_accrual_at || u.mining_started_at))) : 0,
    rate: rateOf(u, C),
    level: 1 + Math.floor((u.boost_spent || 0) / 5000),
    refs: { total: refs?.total || 0, active: refs?.active || 0 },
    ads: { count: u.ad_day === today ? u.ad_count : 0, limit: C.adLimit },
    channelsDone: channelsData.map(x => x.done),
    channelsData,
    withdrawals: wd.results || [],
    config: {
      payAddress: env.PAY_ADDRESS, payNano: C.payNano, minWithdraw: C.minWithdraw, boostPer1k: C.boostPer1k,
      refBonus: C.refBonus, adReward: C.adReward, adSeconds: C.adSeconds, channelReward: C.channelReward,
      channels: C.channels.map(c => "https://t.me/" + c.replace("@", ""))
    }
  };
}

/* ---------- wallet ---------- */
async function walletLink(request, env, id) {
  const b = await safeJson(request);
  if (!b || typeof b.address !== "string" || b.address.length > 128) return json({ error: "Invalid wallet address" }, 400);
  await env.DB.prepare("UPDATE users SET wallet_address = ?, updated_at = ? WHERE telegram_id = ?").bind(b.address, now(), id).run();
  return json({ ok: true });
}

/* ---------- activation payment (0.1 TON, verified on-chain) ---------- */
async function payCreate(env, id, C) {
  const u = await getUser(env.DB, id);
  if (u.mining_started_at) return json({ error: "Already active" }, 409);
  const old = await env.DB.prepare("SELECT id AS code FROM payments WHERE telegram_id = ? AND status = 'pending' AND purpose = 'activation' ORDER BY created_at DESC LIMIT 1").bind(id).first();
  if (old) return json({ code: old.code });
  const code = "pr" + [...crypto.getRandomValues(new Uint8Array(6))].map(b => b.toString(16).padStart(2, "0")).join("");
  await env.DB.prepare("INSERT INTO payments (id, telegram_id, asset, amount, recipient, purpose, created_at) VALUES (?, ?, 'TON', ?, ?, 'activation', ?)").bind(code, id, C.payNano, env.PAY_ADDRESS, now()).run();
  return json({ code });
}
function commentOf(msg) {
  if (!msg) return "";
  if (typeof msg.message === "string" && msg.message) return msg.message.trim();
  const md = msg.msg_data || {};
  if (typeof md.text === "string" && md.text) {
    try {
      const bin = Uint8Array.from(atob(md.text), c => c.charCodeAt(0));
      // skip possible opcode zeros at start
      let i = 0;
      while (i < bin.length && bin[i] === 0) i++;
      return new TextDecoder().decode(bin.slice(i)).replace(/\0/g, "").trim();
    } catch {
      try { return md.text.trim(); } catch { return ""; }
    }
  }
  if (typeof md.body === "string" && md.body) {
    try {
      const bin = Uint8Array.from(atob(md.body), c => c.charCodeAt(0));
      return new TextDecoder().decode(bin).replace(/[^\x20-\x7E]/g, "").trim();
    } catch { return ""; }
  }
  return "";
}
function normAddr(a) {
  return String(a || "").trim();
}
async function fetchIncoming(env) {
  if (!env.PAY_ADDRESS) return [];
  const headers = env.TONCENTER_API_KEY ? { "X-API-Key": env.TONCENTER_API_KEY } : {};
  const url = "https://toncenter.com/api/v2/getTransactions?limit=100&address=" + encodeURIComponent(env.PAY_ADDRESS);
  try {
    const r = await fetch(url, { headers });
    const d = await r.json();
    if (d && d.ok && Array.isArray(d.result)) return d.result;
  } catch {}
  return [];
}
async function findPayment(env, code, since, C, walletAddr) {
  const txs = await fetchIncoming(env);
  const minVal = BigInt(C.payNano);
  const sinceN = Number(since || 0) - 600; // 10 min slack for clock drift
  const used = new Set();
  // Prefer exact / contains comment match
  for (const tx of txs) {
    const m = tx.in_msg;
    if (!m || !m.source) continue;
    const val = BigInt(m.value || "0");
    if (val < minVal) continue;
    if ((tx.utime || 0) < sinceN) continue;
    const cmt = commentOf(m);
    const hash = tx.transaction_id && (tx.transaction_id.hash || tx.transaction_id.lt);
    if (!hash) continue;
    if (cmt === code || (cmt && cmt.includes(code))) {
      return String(hash);
    }
  }
  // Fallback: amount + time + same connected wallet (if any)
  if (walletAddr) {
    const w = normAddr(walletAddr);
    for (const tx of txs) {
      const m = tx.in_msg;
      if (!m || !m.source) continue;
      if (BigInt(m.value || "0") < minVal) continue;
      if ((tx.utime || 0) < sinceN) continue;
      if (normAddr(m.source) !== w) continue;
      const hash = tx.transaction_id && (tx.transaction_id.hash || tx.transaction_id.lt);
      if (hash) return String(hash);
    }
  }
  // Last fallback: any unpaid matching amount in window (only if single pending overall is safer)
  // Skip to avoid stealing other users' payments
  return null;
}
async function payVerify(env, id, C) {
  const u = await getUser(env.DB, id);
  if (u.mining_started_at) return json({ ok: true, already: true });
  const pend = await env.DB.prepare("SELECT id AS code, created_at FROM payments WHERE telegram_id = ? AND status = 'pending' AND purpose = 'activation' ORDER BY created_at DESC").bind(id).all();
  const rows = pend.results || [];
  if (!rows.length) return json({ ok: false, error: "No pending payment. Tap Pay first." }, 404);
  for (const row of rows) {
    const hash = await findPayment(env, row.code, row.created_at, C, u.wallet_address);
    if (!hash) continue;
    // prevent double-claim of same hash
    const taken = await env.DB.prepare("SELECT id FROM payments WHERE transaction_hash = ?").bind(hash).first();
    if (taken) continue;
    const claim = await env.DB.prepare("UPDATE payments SET status = 'done', transaction_hash = ?, confirmed_at = ? WHERE id = ? AND status = 'pending'").bind(hash, now(), row.code).run();
    if (!claim.meta.changes) continue;
    const act = await env.DB.prepare("UPDATE users SET mining_started_at = ?, last_accrual_at = ?, updated_at = ? WHERE telegram_id = ? AND mining_started_at IS NULL").bind(now(), now(), now(), id).run();
    if (act.meta.changes && u.referrer_id) {
      await env.DB.prepare("UPDATE users SET balance_pirate = balance_pirate + ? WHERE telegram_id = ?").bind(C.refBonus, u.referrer_id).run();
    }
    return json({ ok: true, activated: true });
  }
  return json({ ok: false, error: "Payment not found yet. Wait 30–60s and press Verify again." }, 404);
}

/* ---------- boost ---------- */
async function boost(request, env, id, C) {
  const b = await safeJson(request), a = Number(b && b.amount);
  if (!(a > 0) || a > 1e9) return json({ error: "Invalid amount" }, 400);
  await checkpoint(env, id, C);
  const r = await env.DB.prepare("UPDATE users SET balance_pirate = balance_pirate - ?, boost_spent = boost_spent + ?, updated_at = ? WHERE telegram_id = ? AND balance_pirate >= ?").bind(a, a, now(), id, a).run();
  if (!r.meta.changes) return json({ error: "Not enough PIRATE" }, 400);
  return json(await state(env, id, C));
}

/* ---------- tasks ---------- */
async function adStart(env, id, C) {
  const today = new Date().toISOString().slice(0, 10);
  const u = await getUser(env.DB, id);
  const count = u.ad_day === today ? u.ad_count : 0;
  if (count >= C.adLimit) return json({ error: "Daily ad limit reached" }, 429);
  await env.DB.prepare("UPDATE users SET ad_day = ?, ad_count = ?, ad_started_at = ? WHERE telegram_id = ?").bind(today, count, now(), id).run();
  return json({ ok: true, seconds: C.adSeconds });
}
async function adClaim(env, id, C) {
  const u = await getUser(env.DB, id);
  if (!u.ad_started_at || now() - u.ad_started_at < C.adSeconds - 1) return json({ error: "Ad not finished" }, 400);
  if ((u.ad_count || 0) >= C.adLimit) return json({ error: "Daily ad limit reached" }, 429);
  const r = await env.DB.prepare("UPDATE users SET ad_started_at = NULL, ad_count = ad_count + 1, balance_pirate = balance_pirate + ? WHERE telegram_id = ? AND ad_started_at IS NOT NULL").bind(C.adReward, id).run();
  if (!r.meta.changes) return json({ error: "Ad not started" }, 400);
  return json(await state(env, id, C));
}
async function channelClaim(request, env, id, C) {
  const b = await safeJson(request), i = Number(b && b.index);
  const ch = C.channels[i];
  if (!ch) return json({ error: "Unknown channel" }, 400);
  const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/getChatMember?chat_id=${encodeURIComponent(ch)}&user_id=${id}`);
  const d = await res.json();
  const ok = d.ok && ["member", "administrator", "creator"].includes(d.result?.status);
  if (!ok) return json({ error: "Join the channel first" }, 400);
  const key = "channel_" + i;
  const last = await env.DB.prepare("SELECT created_at FROM tasks_done WHERE telegram_id = ? AND task_key = ?").bind(id, key).first();
  const t = now();
  if (last && t - Number(last.created_at || 0) < 86400) {
    const left = 86400 - (t - Number(last.created_at));
    return json({ error: "Next claim in " + Math.ceil(left / 3600) + "h" }, 429);
  }
  await env.DB.prepare("DELETE FROM tasks_done WHERE telegram_id = ? AND task_key = ?").bind(id, key).run();
  await env.DB.prepare("INSERT INTO tasks_done (telegram_id, task_key, created_at) VALUES (?, ?, ?)").bind(id, key, t).run();
  await env.DB.prepare("UPDATE users SET balance_pirate = balance_pirate + ? WHERE telegram_id = ?").bind(C.channelReward, id).run();
  return json(await state(env, id, C));
}

/* ---------- withdraw (stored as a pending request for manual payout) ---------- */
async function withdraw(request, env, id, C) {
  const b = await safeJson(request), a = Number(b && b.amount);
  let u = await getUser(env.DB, id);
  if (!u.mining_started_at) return json({ error: "Activate your miner first" }, 400);
  if (!u.wallet_address) return json({ error: "Connect your wallet first" }, 400);
  if (!(a >= C.minWithdraw)) return json({ error: "Minimum is " + C.minWithdraw + " PIRATE" }, 400);
  const r = await env.DB.prepare("UPDATE users SET balance_pirate = balance_pirate - ?, updated_at = ? WHERE telegram_id = ? AND balance_pirate >= ?").bind(a, now(), id, a).run();
  if (!r.meta.changes) return json({ error: "Not enough PIRATE" }, 400);
  await env.DB.prepare("INSERT INTO withdrawals (telegram_id, amount, wallet_address, created_at) VALUES (?, ?, ?, ?)").bind(id, a, u.wallet_address, now()).run();
  return json(await state(env, id, C));
}

/* ---------- infrastructure ---------- */
function corsHeaders() {
  return { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Content-Type, X-Telegram-Init-Data", "Access-Control-Allow-Methods": "GET,POST,OPTIONS" };
}
function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", ...corsHeaders() } });
}
async function safeJson(request) { try { return await request.json(); } catch { return null; } }

async function authenticateTelegram(request, env) {
  const initData = request.headers.get("X-Telegram-Init-Data") || "";
  if (!initData || !env.TELEGRAM_BOT_TOKEN) return { ok: false, error: "Telegram authentication is not configured." };
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return { ok: false, error: "Missing Telegram hash." };
  params.delete("hash");
  const dataCheckString = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join("\n");
  const enc = new TextEncoder();
  const secretKey = await crypto.subtle.importKey("raw", enc.encode("WebAppData"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const secret = await crypto.subtle.sign("HMAC", secretKey, enc.encode(env.TELEGRAM_BOT_TOKEN));
  const key = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(dataCheckString));
  const calc = [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, "0")).join("");
  if (!timingSafeEqual(calc, hash)) return { ok: false, error: "Invalid Telegram signature." };
  const authDate = Number(params.get("auth_date") || 0);
  if (!authDate || now() - authDate > 86400) return { ok: false, error: "Telegram session expired." };
  let user;
  try { user = JSON.parse(params.get("user") || "null"); } catch {}
  if (!user?.id) return { ok: false, error: "Telegram user missing." };
  return { ok: true, user, startParam: params.get("start_param") || "" };
}
function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let out = 0;
  for (let i = 0; i < a.length; i++) out |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return out === 0;
}
async function upsertTelegramUser(db, u, startParam) {
  const id = String(u.id), t = now();
  const exists = await db.prepare("SELECT 1 AS x FROM users WHERE telegram_id = ?").bind(id).first();
  let ref = null;
  if (!exists && /^ref_\d+$/.test(startParam || "")) {
    const rid = startParam.slice(4);
    if (rid !== id && await db.prepare("SELECT 1 AS x FROM users WHERE telegram_id = ?").bind(rid).first()) ref = rid;
  }
  await db.prepare(`INSERT INTO users (telegram_id, username, first_name, last_name, photo_url, referrer_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(telegram_id) DO UPDATE SET username=excluded.username, first_name=excluded.first_name,
    last_name=excluded.last_name, photo_url=excluded.photo_url, updated_at=excluded.updated_at`)
    .bind(id, u.username || null, u.first_name || null, u.last_name || null, u.photo_url || null, ref, t, t).run();
}
async function getUser(db, id) { return db.prepare("SELECT * FROM users WHERE telegram_id = ?").bind(id).first(); }
function publicUser(u) {
  return {
    telegramId: u.telegram_id, username: u.username, firstName: u.first_name, lastName: u.last_name,
    photoUrl: u.photo_url, walletAddress: u.wallet_address, miningActive: Boolean(u.mining_started_at)
  };
}
async function handleTelegramWebhook(request, env) {
  const secret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
  if (!env.TELEGRAM_WEBHOOK_SECRET || secret !== env.TELEGRAM_WEBHOOK_SECRET) return json({ error: "Unauthorized" }, 401);
  const update = await safeJson(request);
  const message = update?.message;
  if (message?.text?.startsWith("/start")) {
    await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: message.chat.id, text: "Ahoy! Welcome to Pirate. Open the app to start mining." })
    });
  }
  return json({ ok: true });
}

/* ---------- daily check-in (7-day cycle, resets if a day is missed) ---------- */
const CHECKIN_REWARDS = [50, 60, 70, 80, 90, 100, 200];
const dayStr = (off = 0) => new Date(Date.now() - off * 864e5).toISOString().slice(0, 10);
async function checkinInfo(env, id) {
  const r = await env.DB.prepare("SELECT task_key FROM tasks_done WHERE telegram_id = ? AND task_key LIKE 'checkin_%' ORDER BY task_key DESC LIMIT 60").bind(id).all();
  const days = new Set((r.results || []).map(x => x.task_key.slice(8)));
  const doneToday = days.has(dayStr(0));
  let streak = 0, o = doneToday ? 0 : 1;
  while (days.has(dayStr(o))) { streak++; o++; }
  return { streak, doneToday, rewards: CHECKIN_REWARDS };
}
async function checkin(env, id, C) {
  const ins = await env.DB.prepare("INSERT OR IGNORE INTO tasks_done (telegram_id, task_key, created_at) VALUES (?, ?, ?)").bind(id, "checkin_" + dayStr(0), now()).run();
  if (!ins.meta.changes) return json({ error: "Already checked in today" }, 400);
  const ci = await checkinInfo(env, id);
  const reward = CHECKIN_REWARDS[(ci.streak - 1) % 7];
  await env.DB.prepare("UPDATE users SET balance_pirate = balance_pirate + ? WHERE telegram_id = ?").bind(reward, id).run();
  return json(await state(env, id, C));
}
