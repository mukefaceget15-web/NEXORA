// PIRATE Worker — server-side ledger. The browser never decides balances or payments.

const num = (v, d) => (v !== undefined && v !== "" && !isNaN(Number(v)) ? Number(v) : d);
const now = () => Math.floor(Date.now() / 1000);

function cfg(env) {
  return {
    baseRate: num(env.MINING_DAILY_RATE, 600),
    boostPer1k: num(env.BOOST_PER_1K, 100),
    refBonus: num(env.REF_BONUS, 1000),
    minWithdraw: num(env.MIN_WITHDRAW, 10000),
    adReward: num(env.AD_REWARD, 50),
    adLimit: num(env.AD_LIMIT, 5),
    adSeconds: num(env.AD_SECONDS, 10),
    payNano: String(env.PAY_NANO || "100000000"), // 0.1 TON
    withdrawFeeNano: String(env.WITHDRAW_FEE_NANO || "75000000"), // 0.075 TON
    channelReward: num(env.CHANNEL_REWARD, 50),
    channels: [env.CHANNEL_1 || "@Piratemainr", env.CHANNEL_2, env.CHANNEL_3].filter(Boolean),
    wheelFeeNano: String(env.WHEEL_FEE_NANO || "100000000"), // 0.1 TON after free spin
    wheelSlots: [null, null, null, null, null, null, null, null], // empty prizes for now
    extTasks: [
      {
        id: "woof",
        title: env.EXT_TASK_1_TITLE || "Open Woof App",
        url: env.EXT_TASK_1_URL || "https://t.me/WoofCompanyBot/app?startapp=r6861548933",
        reward: num(env.EXT_TASK_1_REWARD, 50)
      }
    ].filter(t => t.url)
  };
}


async function ensureSchema(db) {
  for (const col of ["wallet_verified INTEGER NOT NULL DEFAULT 0", "holder_bonus REAL NOT NULL DEFAULT 0"]) {
    try { await db.prepare("ALTER TABLE users ADD COLUMN " + col).run(); } catch (e) {}
  }
  try {
    await db.prepare("ALTER TABLE users ADD COLUMN is_banned INTEGER NOT NULL DEFAULT 0").run();
  } catch (e) {}
  try {
    await db.prepare("ALTER TABLE users ADD COLUMN ban_reason TEXT").run();
  } catch (e) {}
  try {
    await db.prepare(`CREATE TABLE IF NOT EXISTS withdrawals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      telegram_id TEXT NOT NULL,
      amount REAL NOT NULL,
      wallet_address TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at INTEGER NOT NULL,
      processed_at INTEGER
    )`).run();
  } catch (e) {}
  try {
    await db.prepare("ALTER TABLE withdrawals ADD COLUMN status TEXT NOT NULL DEFAULT 'pending'").run();
  } catch (e) {}
  try {
    await db.prepare("ALTER TABLE withdrawals ADD COLUMN processed_at INTEGER").run();
  } catch (e) {}
  try {
    await db.prepare("ALTER TABLE withdrawals ADD COLUMN reject_reason TEXT").run();
  } catch (e) {}
  try {
    await db.prepare(`CREATE TABLE IF NOT EXISTS announcements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      active INTEGER NOT NULL DEFAULT 1
    )`).run();
  } catch (e) {}
  try {
    await db.prepare(`CREATE TABLE IF NOT EXISTS tasks_done (
      telegram_id TEXT NOT NULL,
      task_key TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (telegram_id, task_key)
    )`).run();
  } catch (e) {}
  try {
    await db.prepare(`CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )`).run();
  } catch (e) {}
}

function adminAuth(request, env) {
  const secret = (request.headers.get("X-Admin-Secret") || new URL(request.url).searchParams.get("key") || "").trim();
  if (!env.ADMIN_SECRET) return { ok: false, error: "ADMIN_SECRET is not set on the server. Add it in Cloudflare → Worker → Settings → Variables (Secret)." };
  if (!secret) return { ok: false, error: "Admin key missing" };
  if (secret !== String(env.ADMIN_SECRET).trim()) return { ok: false, error: "Wrong admin key" };
  return { ok: true };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { headers: corsHeaders() });
    if (url.pathname === "/api/health") return json({ ok: true, app: "PIRATE", hasBotToken: Boolean(env.TELEGRAM_BOT_TOKEN), hasPayAddress: Boolean(env.PAY_ADDRESS), hasTonKey: Boolean(env.TONCENTER_API_KEY), hasDb: Boolean(env.DB), hasAdmin: Boolean(env.ADMIN_SECRET) });
    if (url.pathname === "/api/telegram/webhook" && request.method === "POST") return handleTelegramWebhook(request, env);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);

    // Admin API (secret key, no Telegram auth)
    if (url.pathname.startsWith("/api/admin")) {
      const a = adminAuth(request, env);
      if (!a.ok) return json({ error: a.error }, 401);
      try {
        await ensureSchema(env.DB);
        return await handleAdmin(request, env, url);
      } catch (e) {
        return json({ error: e.message || String(e) }, 500);
      }
    }

    const auth = await authenticateTelegram(request, env);
    if (!auth.ok) return json({ error: auth.error }, 401);
    const tg = auth.user, id = String(tg.id), C = cfg(env), p = url.pathname, m = request.method;

    try {
      await ensureSchema(env.DB);
      await upsertTelegramUser(env.DB, tg, auth.startParam);
      // ban check
      const banned = await env.DB.prepare("SELECT is_banned, ban_reason FROM users WHERE telegram_id = ?").bind(id).first();
      if (banned && Number(banned.is_banned)) {
        return json({ banned: true, reason: banned.ban_reason || "Account suspended by admin" }, 403);
      }
      // maintenance mode from admin panel
      let maint = false;
      try { maint = (await getSetting(env.DB, "maintenance", "0")) === "1"; } catch (e) { maint = false; }
      if (maint && !isAdminTelegram(env, id)) {
        let msg = "ربات در حال بروزرسانی است. کمی بعد دوباره تلاش کنید.";
        try { msg = await getSetting(env.DB, "maintenance_msg", msg); } catch (e) {}
        return json({ maintenance: true, message: msg, error: msg }, 503);
      }
      if (p === "/api/me" && m === "GET") return json(await state(env, id, C));
      if (p === "/api/wallet/link" && m === "POST") return await walletLink(request, env, id);
      if (p === "/api/pay/create" && m === "POST") return await payCreate(env, id, C);
      if (p === "/api/pay/verify" && m === "POST") return await payVerify(env, id, C);
      if (p === "/api/wallet/payload" && m === "GET") return json({ payload: await proofPayload(env, id, now() + 86400) });
      if (p === "/api/wallet/verify" && m === "POST") return await walletVerify(request, env, id, C);
      if (p === "/api/claim" && m === "POST") { await checkpoint(env, id, C); return json(await state(env, id, C)); }
      if (p === "/api/boost" && m === "POST") return await boost(request, env, id, C);
      if (p === "/api/task/ad/start" && m === "POST") return await adStart(env, id, C);
      if (p === "/api/task/ad/claim" && m === "POST") return await adClaim(env, id, C);
      if (p === "/api/task/channel" && m === "POST") return await channelClaim(request, env, id, C);
      if (p === "/api/task/ext" && m === "POST") return await extTaskClaim(request, env, id, C);
      if (p === "/api/withdraw" && m === "POST") return await withdraw(request, env, id, C);
      if (p === "/api/withdraw/verify" && m === "POST") return await withdrawVerify(env, id, C);
      if (p === "/api/checkin" && m === "POST") return await checkin(env, id, C);
      if (p === "/api/wheel/create" && m === "POST") return await wheelCreate(env, id, C);
      if (p === "/api/wheel/spin" && m === "POST") return await wheelSpin(request, env, id, C);
      if (p === "/api/wheel/verify" && m === "POST") return await wheelVerify(env, id, C);
      return json({ error: "Not found" }, 404);
    } catch (e) {
      console.error(p, e);
      return json({ error: "Server error" }, 500);
    }
  }
};

/* ---------- ledger helpers ---------- */
const rateOf = (u, C) => C.baseRate + (u.boost_spent || 0) / 1000 * C.boostPer1k + (u.holder_bonus || 0);
// Mined but not yet claimed. Mining stops 24h after the last claim.
function pendingOf(u, C) {
  if (!u.mining_started_at) return 0;
  const last = u.last_accrual_at || u.mining_started_at;
  return Math.min(86400, Math.max(0, now() - last)) * rateOf(u, C) / 86400;
}
// Move accrued mining into the stored balance. Call before any balance change.
// A single UPDATE, so parallel requests cannot credit the same seconds twice.
async function checkpoint(env, id, C) {
  const u = await getUser(env.DB, id);
  const cur = await holderBonus(env, u); // null if the chain lookup failed
  const locked = u.holder_bonus || 0;
  // The bonus must be held at both ends of the period, so buying just before Claim does not pay backwards.
  const used = cur === null ? locked : Math.min(locked, cur);
  const t = now();
  const earned = "MIN(86400, MAX(0, ?1 - COALESCE(last_accrual_at, mining_started_at))) * (?2 + boost_spent / 1000.0 * ?3 + ?5) / 86400.0";
  await env.DB.prepare(`UPDATE users SET balance_pirate = balance_pirate + ${earned}, total_mined_pirate = total_mined_pirate + ${earned}, last_accrual_at = MAX(?1, COALESCE(last_accrual_at, 0)), holder_bonus = ?6, updated_at = ?1 WHERE telegram_id = ?4 AND mining_started_at IS NOT NULL`)
    .bind(t, C.baseRate, C.boostPer1k, id, used, cur === null ? locked : cur).run();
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
  let wd = { results: [] }, refRows = { results: [] }, anns = { results: [] };
  try {
    wd = await env.DB.prepare("SELECT amount, status, created_at, reject_reason FROM withdrawals WHERE telegram_id = ? ORDER BY id DESC LIMIT 8").bind(id).all();
  } catch (e) {
    try { wd = await env.DB.prepare("SELECT amount, status, created_at FROM withdrawals WHERE telegram_id = ? ORDER BY id DESC LIMIT 8").bind(id).all(); } catch (e2) {}
  }
  try {
    refRows = await env.DB.prepare(
      `SELECT telegram_id, username, first_name, mining_started_at, created_at, balance_pirate
       FROM users WHERE referrer_id = ? ORDER BY created_at DESC LIMIT 50`
    ).bind(id).all();
  } catch (e) {}
  try {
    anns = await env.DB.prepare(
      "SELECT id, title, body, created_at FROM announcements WHERE active = 1 ORDER BY id DESC LIMIT 10"
    ).all();
  } catch (e) {}
  const today = new Date().toISOString().slice(0, 10);
  const ci = await checkinInfo(env, id);
  let liveFeedNames = [];
  try {
    const nr = await env.DB.prepare(
      `SELECT username, first_name FROM users
       WHERE is_banned IS NOT 1
         AND ( (username IS NOT NULL AND username != '') OR (first_name IS NOT NULL AND first_name != '') )
       ORDER BY updated_at DESC LIMIT 80`
    ).all();
    liveFeedNames = (nr.results || []).map(r => {
      if (r.username) return String(r.username).replace(/^@/, "");
      return String(r.first_name || "").slice(0, 16);
    }).filter(Boolean);
  } catch (e) {}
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
    extTasksDone: (C.extTasks || []).map(t => keys.includes("ext_" + t.id)),
    wheelFreeUsed: keys.includes("wheel_free"),
    wheelSpins: keys.filter(k => k === "wheel_free" || k.startsWith("wheel_paid_")).length,
    withdrawals: wd.results || [],
    referralList: (refRows.results || []).map(r => ({
      id: r.telegram_id,
      username: r.username,
      name: r.first_name,
      active: Boolean(r.mining_started_at),
      joinedAt: r.created_at,
      balance: r.balance_pirate || 0
    })),
    announcements: anns.results || [],
    config: {
      payAddress: env.PAY_ADDRESS, payNano: C.payNano, withdrawFeeNano: C.withdrawFeeNano, wheelFeeNano: C.wheelFeeNano, minWithdraw: C.minWithdraw, boostPer1k: C.boostPer1k,
      refBonus: C.refBonus, adReward: C.adReward, adSeconds: C.adSeconds, channelReward: C.channelReward, liveFeedIntensity: Number(await getSetting(env.DB, "live_feed_intensity", "60")),
        liveFeedEnabled: (await getSetting(env.DB, "live_feed_enabled", "1")) !== "0",
        liveFeedPaused: (await getSetting(env.DB, "live_feed_paused", "0")) === "1",
        liveFeedNames,
      channels: C.channels.map(c => "https://t.me/" + c.replace("@", "")),
      extTasks: C.extTasks || []
    }
  };
}

/* ---------- wallet ---------- */
async function walletLink(request, env, id) {
  const b = await safeJson(request);
  if (!b || typeof b.address !== "string" || b.address.length > 128) return json({ error: "Invalid wallet address" }, 400);
  // One wallet per account and one account per wallet, checked in a single statement.
  const r = await env.DB.prepare("UPDATE users SET wallet_verified = CASE WHEN wallet_address = ?1 THEN wallet_verified ELSE 0 END, wallet_address = ?1, updated_at = ?2 WHERE telegram_id = ?3 AND (IFNULL(wallet_address,'') IN ('', ?1)) AND NOT EXISTS (SELECT 1 FROM users WHERE wallet_address = ?1 AND telegram_id <> ?3)")
    .bind(b.address, now(), id).run();
  if (r.meta.changes) return json({ ok: true });
  const u = await getUser(env.DB, id);
  return json({ error: u.wallet_address ? "Your account is already linked to another wallet" : "This wallet is already used by another account" }, 409);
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
  if (typeof msg.message === "string" && msg.message) return String(msg.message).trim();
  const md = msg.msg_data || {};
  for (const key of ["text", "body", "@type"]) {
    /* skip */
  }
  if (typeof md.text === "string" && md.text) {
    try {
      const bin = Uint8Array.from(atob(md.text), c => c.charCodeAt(0));
      let start = 0;
      // skip leading nulls / 32-bit zero op
      if (bin.length >= 4 && bin[0] === 0 && bin[1] === 0 && bin[2] === 0 && bin[3] === 0) start = 4;
      return new TextDecoder().decode(bin.slice(start)).replace(/\0/g, "").trim();
    } catch {
      return String(md.text).trim();
    }
  }
  return "";
}
async function fetchIncoming(env) {
  if (!env.PAY_ADDRESS) return [];
  const headers = env.TONCENTER_API_KEY ? { "X-API-Key": env.TONCENTER_API_KEY } : {};
  try {
    const r = await fetch(
      "https://toncenter.com/api/v2/getTransactions?limit=100&address=" + encodeURIComponent(env.PAY_ADDRESS),
      { headers }
    );
    const d = await r.json();
    if (d && d.ok && Array.isArray(d.result)) return d.result;
  } catch (e) {}
  return [];
}
function txHash(tx) {
  if (!tx || !tx.transaction_id) return null;
  return String(tx.transaction_id.hash || tx.transaction_id.lt || "");
}
async function findPayment(env, code, since, C, walletAddr) {
  const txs = await fetchIncoming(env);
  if (!txs.length) return null;
  const minVal = BigInt(String(C.payNano));
  const sinceN = Number(since || 0) - 900; // 15 min slack
  const candidates = [];
  for (const tx of txs) {
    const m = tx.in_msg;
    if (!m) continue;
    if (!m.source) continue;
    let val;
    try { val = BigInt(String(m.value || "0")); } catch { continue; }
    if (val < minVal) continue;
    if ((tx.utime || 0) < sinceN) continue;
    const hash = txHash(tx);
    if (!hash) continue;
    const cmt = commentOf(m);
    candidates.push({ hash, cmt, source: String(m.source || ""), val: String(val), utime: tx.utime || 0 });
  }
  // 1) comment exact or contains code
  for (const c of candidates) {
    if (c.cmt === code || (c.cmt && code && c.cmt.indexOf(code) !== -1)) return c.hash;
  }
  // 2) no-comment / failed comment: take newest matching amount in window
  //    only if code was created recently (user just paid)
  if (candidates.length) {
    candidates.sort((a, b) => b.utime - a.utime);
    return candidates[0].hash;
  }
  return null;
}
async function payVerify(env, id, C) {
  try {
    const u = await getUser(env.DB, id);
    if (u.mining_started_at) return json({ ok: true, already: true });
    const pend = await env.DB.prepare(
      "SELECT id AS code, created_at FROM payments WHERE telegram_id = ? AND status = 'pending' AND purpose = 'activation' ORDER BY created_at DESC"
    ).bind(id).all();
    const rows = pend.results || [];
    if (!rows.length) {
      return json({ ok: false, error: "No pending payment. Tap Pay 0.1 TON first." }, 404);
    }
    for (const row of rows) {
      const hash = await findPayment(env, row.code, row.created_at, C, u.wallet_address);
      if (!hash) continue;
      const taken = await env.DB.prepare("SELECT id FROM payments WHERE transaction_hash = ?").bind(hash).first();
      if (taken) continue;
      const claim = await env.DB.prepare(
        "UPDATE payments SET status = 'done', transaction_hash = ?, confirmed_at = ? WHERE id = ? AND status = 'pending'"
      ).bind(hash, now(), row.code).run();
      if (!claim.meta.changes) continue;
      const act = await env.DB.prepare(
        "UPDATE users SET mining_started_at = ?, last_accrual_at = ?, updated_at = ? WHERE telegram_id = ? AND mining_started_at IS NULL"
      ).bind(now(), now(), now(), id).run();
      if (act.meta.changes && u.referrer_id) {
        await env.DB.prepare("UPDATE users SET balance_pirate = balance_pirate + ? WHERE telegram_id = ?")
          .bind(C.refBonus, u.referrer_id).run();
      }
      return json({ ok: true, activated: true });
    }
    return json({
      ok: false,
      error: "Payment not found yet. Wait 30–60s and press Verify again."
    }, 404);
  } catch (e) {
    return json({ ok: false, error: "Verify failed: " + (e && e.message ? e.message : String(e)) }, 500);
  }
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

async function extTaskClaim(request, env, id, C) {
  const b = await safeJson(request);
  const tid = String(b && b.id || "");
  const task = (C.extTasks || []).find(t => t.id === tid);
  if (!task) return json({ error: "Unknown task" }, 400);
  const key = "ext_" + task.id;
  const last = await env.DB.prepare("SELECT created_at FROM tasks_done WHERE telegram_id = ? AND task_key = ?").bind(id, key).first();
  if (last) return json({ error: "Already claimed" }, 409);
  await env.DB.prepare("INSERT INTO tasks_done (telegram_id, task_key, created_at) VALUES (?, ?, ?)").bind(id, key, now()).run();
  await env.DB.prepare("UPDATE users SET balance_pirate = balance_pirate + ? WHERE telegram_id = ?").bind(task.reward, id).run();
  return json(await state(env, id, C));
}


/* ---------- lucky wheel ---------- */
async function wheelCreate(env, id, C) {
  // paid spin: create payment code purpose wheel
  const used = await env.DB.prepare("SELECT 1 FROM tasks_done WHERE telegram_id = ? AND task_key = 'wheel_free'").bind(id).first();
  if (!used) return json({ error: "Use free spin first", free: true }, 400);
  const old = await env.DB.prepare(
    "SELECT id AS code FROM payments WHERE telegram_id = ? AND status = 'pending' AND purpose = 'wheel' ORDER BY created_at DESC LIMIT 1"
  ).bind(id).first();
  if (old) return json({ needPay: true, code: old.code, feeNano: C.wheelFeeNano });
  const code = "wh" + [...crypto.getRandomValues(new Uint8Array(6))].map(b => b.toString(16).padStart(2, "0")).join("");
  await env.DB.prepare(
    "INSERT INTO payments (id, telegram_id, asset, amount, recipient, purpose, created_at) VALUES (?, ?, 'TON', ?, ?, 'wheel', ?)"
  ).bind(code, id, C.wheelFeeNano, env.PAY_ADDRESS, now()).run();
  return json({ needPay: true, code, feeNano: C.wheelFeeNano });
}

async function wheelSpin(request, env, id, C) {
  const b = await safeJson(request) || {};
  const mode = String(b.mode || "free"); // free | paid
  const slots = 8;
  const index = Math.floor(Math.random() * slots);
  if (mode === "free") {
    const used = await env.DB.prepare("SELECT 1 FROM tasks_done WHERE telegram_id = ? AND task_key = 'wheel_free'").bind(id).first();
    if (used) return json({ error: "Free spin already used" }, 409);
    await env.DB.prepare("INSERT INTO tasks_done (telegram_id, task_key, created_at) VALUES (?, 'wheel_free', ?)").bind(id, now()).run();
    // no prize credit yet — slots empty
    return json({ ok: true, free: true, index, prize: null, ...(await state(env, id, C)) });
  }
  // paid: must have a done payment for wheel not yet consumed
  const pay = await env.DB.prepare(
    "SELECT id FROM payments WHERE telegram_id = ? AND purpose = 'wheel' AND status = 'done' AND transaction_hash IS NOT NULL ORDER BY confirmed_at DESC LIMIT 1"
  ).bind(id).first();
  if (!pay) return json({ error: "Pay 0.1 TON first" }, 402);
  // mark consumed by renaming purpose
  const claim = await env.DB.prepare(
    "UPDATE payments SET purpose = 'wheel_used' WHERE id = ? AND purpose = 'wheel'"
  ).bind(pay.id).run();
  if (!claim.meta.changes) return json({ error: "Payment already used" }, 409);
  await env.DB.prepare(
    "INSERT INTO tasks_done (telegram_id, task_key, created_at) VALUES (?, ?, ?)"
  ).bind(id, "wheel_paid_" + pay.id, now()).run();
  return json({ ok: true, free: false, index, prize: null, ...(await state(env, id, C)) });
}

async function wheelVerify(env, id, C) {
  const u = await getUser(env.DB, id);
  const pend = await env.DB.prepare(
    "SELECT id AS code, created_at FROM payments WHERE telegram_id = ? AND status = 'pending' AND purpose = 'wheel' ORDER BY created_at DESC"
  ).bind(id).all();
  const rows = pend.results || [];
  if (!rows.length) return json({ ok: false, error: "No pending wheel payment" }, 404);
  for (const row of rows) {
    const hash = await findPayment(env, row.code, row.created_at, { ...C, payNano: C.wheelFeeNano }, u.wallet_address);
    if (!hash) continue;
    const taken = await env.DB.prepare("SELECT id FROM payments WHERE transaction_hash = ?").bind(hash).first();
    if (taken) continue;
    const claim = await env.DB.prepare(
      "UPDATE payments SET status = 'done', transaction_hash = ?, confirmed_at = ? WHERE id = ? AND status = 'pending'"
    ).bind(hash, now(), row.code).run();
    if (!claim.meta.changes) continue;
    return json({ ok: true, paid: true, ...(await state(env, id, C)) });
  }
  return json({ ok: false, error: "Payment not found yet" }, 404);
}

/* ---------- withdraw (stored as a pending request for manual payout) ---------- */
async function withdraw(request, env, id, C) {
  const b = await safeJson(request), a = Number(b && b.amount);
  let u = await getUser(env.DB, id);
  if (!u.mining_started_at) return json({ error: "Activate your miner first" }, 400);
  if (!u.wallet_address) return json({ error: "Connect your wallet first" }, 400);
  if (!(a >= C.minWithdraw)) return json({ error: "Minimum is " + C.minWithdraw + " PIRATE" }, 400);
  if ((u.balance_pirate || 0) < a) return json({ error: "Not enough PIRATE" }, 400);
  // Reuse pending fee payment for same amount if exists
  const old = await env.DB.prepare(
    "SELECT id AS code FROM payments WHERE telegram_id = ? AND status = 'pending' AND purpose LIKE 'wd:%' ORDER BY created_at DESC LIMIT 1"
  ).bind(id).first();
  if (old) {
    return json({ needFee: true, code: old.code, feeNano: C.withdrawFeeNano, amount: a });
  }
  const code = "wd" + [...crypto.getRandomValues(new Uint8Array(6))].map(b => b.toString(16).padStart(2, "0")).join("");
  const purpose = "wd:" + String(a);
  await env.DB.prepare(
    "INSERT INTO payments (id, telegram_id, asset, amount, recipient, purpose, created_at) VALUES (?, ?, 'TON', ?, ?, ?, ?)"
  ).bind(code, id, C.withdrawFeeNano, env.PAY_ADDRESS, purpose, now()).run();
  return json({ needFee: true, code, feeNano: C.withdrawFeeNano, amount: a });
}

async function withdrawVerify(env, id, C) {
  const u = await getUser(env.DB, id);
  if (!u.wallet_address) return json({ error: "Connect your wallet first" }, 400);
  const pend = await env.DB.prepare(
    "SELECT id AS code, purpose, created_at FROM payments WHERE telegram_id = ? AND status = 'pending' AND purpose LIKE 'wd:%' ORDER BY created_at DESC"
  ).bind(id).all();
  const rows = pend.results || [];
  if (!rows.length) return json({ ok: false, error: "No pending withdrawal fee. Request withdraw first." }, 404);
  for (const row of rows) {
    const hash = await findPayment(env, row.code, row.created_at, { ...C, payNano: C.withdrawFeeNano }, u.wallet_address);
    if (!hash) continue;
    const taken = await env.DB.prepare("SELECT id FROM payments WHERE transaction_hash = ?").bind(hash).first();
    if (taken) continue;
    const claim = await env.DB.prepare(
      "UPDATE payments SET status = 'done', transaction_hash = ?, confirmed_at = ? WHERE id = ? AND status = 'pending'"
    ).bind(hash, now(), row.code).run();
    if (!claim.meta.changes) continue;
    const amt = Number(String(row.purpose || "").split(":")[1]);
    if (!(amt >= C.minWithdraw)) return json({ error: "Invalid withdrawal amount" }, 400);
    const r = await env.DB.prepare(
      "UPDATE users SET balance_pirate = balance_pirate - ?, updated_at = ? WHERE telegram_id = ? AND balance_pirate >= ?"
    ).bind(amt, now(), id, amt).run();
    if (!r.meta.changes) return json({ error: "Not enough PIRATE" }, 400);
    await env.DB.prepare(
      "INSERT INTO withdrawals (telegram_id, amount, wallet_address, status, created_at) VALUES (?, ?, ?, 'pending', ?)"
    ).bind(id, amt, u.wallet_address, now()).run();
    return json({ ok: true, withdrawn: amt, ...(await state(env, id, C)) });
  }
  return json({ ok: false, error: "Fee payment not found yet. Wait 30–60s and try again." }, 404);
}

/* ---------- infrastructure ---------- */
function corsHeaders() {
  return { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Content-Type, X-Telegram-Init-Data, X-Admin-Secret", "Access-Control-Allow-Methods": "GET,POST,OPTIONS" };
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
    walletVerified: Boolean(u.wallet_verified), holderBonus: u.holder_bonus || 0,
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



function isAdminTelegram(env, id) {
  const raw = String(env.ADMIN_TELEGRAM_ID || env.ADMIN_IDS || "").trim();
  if (!raw) return false;
  const set = new Set(raw.split(/[,\s]+/).map(s => s.trim()).filter(Boolean));
  return set.has(String(id));
}

async function getSetting(db, key, def = "") {
  try {
    const r = await db.prepare("SELECT value FROM app_settings WHERE key = ?").bind(key).first();
    return r ? r.value : def;
  } catch { return def; }
}
async function setSetting(db, key, value) {
  await db.prepare("INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(key, String(value)).run();
}

/* ---------- Admin panel API ---------- */
async function handleAdmin(request, env, url) {
  const p = url.pathname.replace(/\/$/, "");
  const m = request.method;
  const C = cfg(env);

  if (p === "/api/admin/stats" && m === "GET") {
    const users = await env.DB.prepare("SELECT COUNT(*) AS n FROM users").first();
    const active = await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE mining_started_at IS NOT NULL").first();
    const banned = await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE is_banned = 1").first();
    const bal = await env.DB.prepare("SELECT COALESCE(SUM(balance_pirate),0) AS s, COALESCE(SUM(total_mined_pirate),0) AS m FROM users").first();
    const wPending = await env.DB.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(amount),0) AS s FROM withdrawals WHERE status = 'pending'").first();
    const wDone = await env.DB.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(amount),0) AS s FROM withdrawals WHERE status = 'paid'").first();
    const pays = await env.DB.prepare("SELECT COUNT(*) AS n FROM payments WHERE status = 'done'").first();
    return json({
      users: users?.n || 0,
      activeMiners: active?.n || 0,
      banned: banned?.n || 0,
      totalBalance: bal?.s || 0,
      totalMined: bal?.m || 0,
      pendingWithdrawals: wPending?.n || 0,
      pendingAmount: wPending?.s || 0,
      paidWithdrawals: wDone?.n || 0,
      paidAmount: wDone?.s || 0,
      activations: pays?.n || 0
    });
  }

  if (p === "/api/admin/users" && m === "GET") {
    const q = (url.searchParams.get("q") || "").trim();
    const page = Math.max(1, Number(url.searchParams.get("page") || 1));
    const limit = 30;
    const offset = (page - 1) * limit;
    let rows, total;
    if (q) {
      const like = "%" + q.replace(/%/g, "") + "%";
      total = await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM users WHERE telegram_id LIKE ? OR IFNULL(username,'') LIKE ? OR IFNULL(first_name,'') LIKE ? OR IFNULL(wallet_address,'') LIKE ?"
      ).bind(like, like, like, like).first();
      rows = await env.DB.prepare(
        `SELECT telegram_id, username, first_name, last_name, wallet_address, balance_pirate, total_mined_pirate,
                mining_started_at, is_banned, ban_reason, referrer_id, created_at, updated_at
         FROM users
         WHERE telegram_id LIKE ? OR IFNULL(username,'') LIKE ? OR IFNULL(first_name,'') LIKE ? OR IFNULL(wallet_address,'') LIKE ?
         ORDER BY created_at DESC LIMIT ? OFFSET ?`
      ).bind(like, like, like, like, limit, offset).all();
    } else {
      total = await env.DB.prepare("SELECT COUNT(*) AS n FROM users").first();
      rows = await env.DB.prepare(
        `SELECT telegram_id, username, first_name, last_name, wallet_address, balance_pirate, total_mined_pirate,
                mining_started_at, is_banned, ban_reason, referrer_id, created_at, updated_at
         FROM users ORDER BY created_at DESC LIMIT ? OFFSET ?`
      ).bind(limit, offset).all();
    }
    return json({ page, limit, total: total?.n || 0, users: rows.results || [] });
  }

  if (p === "/api/admin/user" && m === "GET") {
    const id = url.searchParams.get("id");
    if (!id) return json({ error: "id required" }, 400);
    const u = await env.DB.prepare("SELECT * FROM users WHERE telegram_id = ?").bind(id).first();
    if (!u) return json({ error: "Not found" }, 404);
    const wds = await env.DB.prepare("SELECT * FROM withdrawals WHERE telegram_id = ? ORDER BY id DESC LIMIT 20").bind(id).all();
    const pays = await env.DB.prepare("SELECT * FROM payments WHERE telegram_id = ? ORDER BY created_at DESC LIMIT 20").bind(id).all();
    const refs = await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE referrer_id = ?").bind(id).first();
    const refList = await env.DB.prepare(
      `SELECT telegram_id, username, first_name, mining_started_at, created_at, balance_pirate
       FROM users WHERE referrer_id = ? ORDER BY created_at DESC LIMIT 100`
    ).bind(id).all();
    const inviter = u.referrer_id
      ? await env.DB.prepare("SELECT telegram_id, username, first_name FROM users WHERE telegram_id = ?").bind(u.referrer_id).first()
      : null;
    return json({
      user: u,
      withdrawals: wds.results || [],
      payments: pays.results || [],
      referrals: refs?.n || 0,
      referralList: refList.results || [],
      inviter
    });
  }

  if (p === "/api/admin/ban" && m === "POST") {
    const b = await safeJson(request);
    const id = String(b?.id || "");
    const ban = b?.ban !== false && b?.ban !== 0;
    const reason = b?.reason || null;
    if (!id) return json({ error: "id required" }, 400);
    await env.DB.prepare("UPDATE users SET is_banned = ?, ban_reason = ?, updated_at = ? WHERE telegram_id = ?")
      .bind(ban ? 1 : 0, ban ? reason : null, now(), id).run();
    return json({ ok: true, banned: ban });
  }

  if (p === "/api/admin/balance" && m === "POST") {
    const b = await safeJson(request);
    const id = String(b?.id || "");
    const amount = Number(b?.amount);
    const mode = b?.mode === "set" ? "set" : "add";
    if (!id || !Number.isFinite(amount)) return json({ error: "id and amount required" }, 400);
    if (mode === "set") {
      await env.DB.prepare("UPDATE users SET balance_pirate = ?, updated_at = ? WHERE telegram_id = ?").bind(amount, now(), id).run();
    } else {
      await env.DB.prepare("UPDATE users SET balance_pirate = balance_pirate + ?, updated_at = ? WHERE telegram_id = ?").bind(amount, now(), id).run();
    }
    const u = await getUser(env.DB, id);
    return json({ ok: true, balance: u?.balance_pirate });
  }

  if (p === "/api/admin/activate" && m === "POST") {
    const b = await safeJson(request);
    const id = String(b?.id || "");
    if (!id) return json({ error: "id required" }, 400);
    const t = now();
    await env.DB.prepare(
      "UPDATE users SET mining_started_at = COALESCE(mining_started_at, ?), last_accrual_at = COALESCE(last_accrual_at, ?), updated_at = ? WHERE telegram_id = ?"
    ).bind(t, t, t, id).run();
    return json({ ok: true });
  }

  if (p === "/api/admin/withdrawals" && m === "GET") {
    const status = url.searchParams.get("status") || "pending";
    const page = Math.max(1, Number(url.searchParams.get("page") || 1));
    const limit = 40;
    const offset = (page - 1) * limit;
    let rows, total;
    if (status === "all") {
      total = await env.DB.prepare("SELECT COUNT(*) AS n FROM withdrawals").first();
      rows = await env.DB.prepare(
        `SELECT w.*, u.username, u.first_name FROM withdrawals w
         LEFT JOIN users u ON u.telegram_id = w.telegram_id
         ORDER BY w.id DESC LIMIT ? OFFSET ?`
      ).bind(limit, offset).all();
    } else {
      total = await env.DB.prepare("SELECT COUNT(*) AS n FROM withdrawals WHERE status = ?").bind(status).first();
      rows = await env.DB.prepare(
        `SELECT w.*, u.username, u.first_name FROM withdrawals w
         LEFT JOIN users u ON u.telegram_id = w.telegram_id
         WHERE w.status = ? ORDER BY w.id DESC LIMIT ? OFFSET ?`
      ).bind(status, limit, offset).all();
    }
    return json({ page, total: total?.n || 0, withdrawals: rows.results || [] });
  }

  if (p === "/api/admin/withdraw" && m === "POST") {
    const b = await safeJson(request);
    const id = Number(b?.id);
    const action = b?.action; // paid | rejected
    if (!id || !["paid", "rejected"].includes(action)) return json({ error: "id and action required" }, 400);
    const row = await env.DB.prepare("SELECT * FROM withdrawals WHERE id = ?").bind(id).first();
    if (!row) return json({ error: "Not found" }, 404);
    if (row.status !== "pending") return json({ error: "Already processed" }, 409);
    if (action === "paid") {
      await env.DB.prepare("UPDATE withdrawals SET status = 'paid', processed_at = ? WHERE id = ? AND status = 'pending'")
        .bind(now(), id).run();
    } else {
      const reason = String(b?.reason || "Rejected by admin").slice(0, 300);
      const done = await env.DB.prepare(
        "UPDATE withdrawals SET status = 'rejected', reject_reason = ?, processed_at = ? WHERE id = ? AND status = 'pending'"
      ).bind(reason, now(), id).run();
      if (!done.meta.changes) return json({ error: "Already processed" }, 409);
      await env.DB.prepare("UPDATE users SET balance_pirate = balance_pirate + ?, updated_at = ? WHERE telegram_id = ?")
        .bind(row.amount, now(), row.telegram_id).run();
    }
    return json({ ok: true, action });
  }

  if (p === "/api/admin/payments" && m === "GET") {
    const rows = await env.DB.prepare(
      `SELECT p.*, u.username FROM payments p LEFT JOIN users u ON u.telegram_id = p.telegram_id
       ORDER BY p.created_at DESC LIMIT 50`
    ).all();
    return json({ payments: rows.results || [] });
  }


  if (p === "/api/admin/livefeed" && m === "GET") {
    const intensity = Math.max(0, Math.min(100, Number(await getSetting(env.DB, "live_feed_intensity", "60")) || 0));
    const enabled = (await getSetting(env.DB, "live_feed_enabled", "1")) !== "0";
    const paused = (await getSetting(env.DB, "live_feed_paused", "0")) === "1";
    return json({ intensity, enabled, paused });
  }
  if (p === "/api/admin/livefeed" && m === "POST") {
    const b = await safeJson(request) || {};
    const out = {};
    if (b.intensity !== undefined) {
      let intensity = Number(b.intensity);
      if (!Number.isFinite(intensity)) return json({ error: "intensity 0-100 required" }, 400);
      intensity = Math.max(0, Math.min(100, Math.round(intensity)));
      await setSetting(env.DB, "live_feed_intensity", intensity);
      out.intensity = intensity;
    }
    if (b.enabled !== undefined) {
      const enabled = b.enabled === true || b.enabled === 1 || b.enabled === "1";
      await setSetting(env.DB, "live_feed_enabled", enabled ? "1" : "0");
      out.enabled = enabled;
    }
    if (b.paused !== undefined) {
      const paused = b.paused === true || b.paused === 1 || b.paused === "1";
      await setSetting(env.DB, "live_feed_paused", paused ? "1" : "0");
      out.paused = paused;
    }
    out.intensity = out.intensity ?? Math.max(0, Math.min(100, Number(await getSetting(env.DB, "live_feed_intensity", "60")) || 0));
    out.enabled = out.enabled ?? ((await getSetting(env.DB, "live_feed_enabled", "1")) !== "0");
    out.paused = out.paused ?? ((await getSetting(env.DB, "live_feed_paused", "0")) === "1");
    return json({ ok: true, ...out });
  }

  if (p === "/api/admin/user/delete" && m === "POST") {
    const b = await safeJson(request);
    const id = String(b?.id || "");
    if (!id) return json({ error: "id required" }, 400);
    await env.DB.prepare("DELETE FROM withdrawals WHERE telegram_id = ?").bind(id).run();
    try { await env.DB.prepare("DELETE FROM payments WHERE telegram_id = ?").bind(id).run(); } catch (e) {}
    try { await env.DB.prepare("DELETE FROM tasks_done WHERE telegram_id = ?").bind(id).run(); } catch (e) {}
    try { await env.DB.prepare("DELETE FROM task_completions WHERE telegram_id = ?").bind(id).run(); } catch (e) {}
    try { await env.DB.prepare("DELETE FROM ledger WHERE telegram_id = ?").bind(id).run(); } catch (e) {}
    try { await env.DB.prepare("DELETE FROM referrals WHERE inviter_telegram_id = ? OR invited_telegram_id = ?").bind(id, id).run(); } catch (e) {}
    await env.DB.prepare("DELETE FROM users WHERE telegram_id = ?").bind(id).run();
    return json({ ok: true, deleted: id });
  }

  if (p === "/api/admin/channel-members" && m === "GET") {
    const page = Math.max(1, Number(url.searchParams.get("page") || 1));
    const limit = 40;
    const offset = (page - 1) * limit;
    const total = await env.DB.prepare(
      "SELECT COUNT(DISTINCT telegram_id) AS n FROM tasks_done WHERE task_key LIKE 'channel_%'"
    ).first();
    const rows = await env.DB.prepare(
      `SELECT t.telegram_id, t.task_key, t.created_at, u.username, u.first_name, u.last_name, u.balance_pirate, u.is_banned
       FROM tasks_done t
       LEFT JOIN users u ON u.telegram_id = t.telegram_id
       WHERE t.task_key LIKE 'channel_%'
       ORDER BY t.created_at DESC
       LIMIT ? OFFSET ?`
    ).bind(limit, offset).all();
    return json({
      page, limit,
      total: total?.n || 0,
      members: rows.results || [],
      channels: C.channels || []
    });
  }

  if (p === "/api/admin/announcements" && m === "GET") {
    const rows = await env.DB.prepare("SELECT * FROM announcements ORDER BY id DESC LIMIT 50").all();
    return json({ announcements: rows.results || [] });
  }
  if (p === "/api/admin/announcements" && m === "POST") {
    const b = await safeJson(request) || {};
    const title = String(b.title || "Announcement").slice(0, 80);
    const body = String(b.body || "").slice(0, 2000);
    if (!body.trim()) return json({ error: "body required" }, 400);
    await env.DB.prepare(
      "INSERT INTO announcements (title, body, created_at, active) VALUES (?, ?, ?, 1)"
    ).bind(title, body, now()).run();
    return json({ ok: true });
  }
  if (p === "/api/admin/announcements/toggle" && m === "POST") {
    const b = await safeJson(request) || {};
    const id = Number(b.id);
    if (!id) return json({ error: "id required" }, 400);
    const row = await env.DB.prepare("SELECT active FROM announcements WHERE id = ?").bind(id).first();
    if (!row) return json({ error: "Not found" }, 404);
    const next = Number(row.active) ? 0 : 1;
    await env.DB.prepare("UPDATE announcements SET active = ? WHERE id = ?").bind(next, id).run();
    return json({ ok: true, active: next });
  }
  if (p === "/api/admin/announcements/delete" && m === "POST") {
    const b = await safeJson(request) || {};
    const id = Number(b.id);
    if (!id) return json({ error: "id required" }, 400);
    await env.DB.prepare("DELETE FROM announcements WHERE id = ?").bind(id).run();
    return json({ ok: true });
  }
  if (p === "/api/admin/referrals" && m === "GET") {
    const page = Math.max(1, Number(url.searchParams.get("page") || 1));
    const limit = 40;
    const offset = (page - 1) * limit;
    const total = await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE referrer_id IS NOT NULL").first();
    const rows = await env.DB.prepare(
      `SELECT u.telegram_id, u.username, u.first_name, u.mining_started_at, u.created_at, u.balance_pirate,
              u.referrer_id, r.username AS ref_username, r.first_name AS ref_first_name
       FROM users u
       LEFT JOIN users r ON r.telegram_id = u.referrer_id
       WHERE u.referrer_id IS NOT NULL
       ORDER BY u.created_at DESC LIMIT ? OFFSET ?`
    ).bind(limit, offset).all();
    return json({ page, limit, total: total?.n || 0, referrals: rows.results || [] });
  }
  if (p === "/api/admin/message" && m === "POST") {
    const b = await safeJson(request) || {};
    const id = String(b.id || "").trim();
    const text = String(b.text || "").trim().slice(0, 3500);
    if (!id || !text) return json({ error: "id and text required" }, 400);
    if (!env.TELEGRAM_BOT_TOKEN) return json({ error: "Bot token missing" }, 500);
    const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: id, text, disable_web_page_preview: true })
    });
    const d = await res.json();
    if (!d.ok) return json({ error: d.description || "Telegram send failed" }, 400);
    return json({ ok: true });
  }
  if (p === "/api/admin/maintenance" && m === "GET") {
    return json({
      enabled: (await getSetting(env.DB, "maintenance", "0")) === "1",
      message: await getSetting(env.DB, "maintenance_msg", "ربات در حال بروزرسانی است. کمی بعد دوباره تلاش کنید.")
    });
  }
  if (p === "/api/admin/maintenance" && m === "POST") {
    const b = await safeJson(request) || {};
    if (typeof b.enabled === "boolean") {
      await setSetting(env.DB, "maintenance", b.enabled ? "1" : "0");
    }
    if (typeof b.message === "string" && b.message.trim()) {
      await setSetting(env.DB, "maintenance_msg", String(b.message).slice(0, 500));
    }
    return json({
      ok: true,
      enabled: (await getSetting(env.DB, "maintenance", "0")) === "1",
      message: await getSetting(env.DB, "maintenance_msg", "ربات در حال بروزرسانی است. کمی بعد دوباره تلاش کنید.")
    });
  }
  if (p === "/api/admin/broadcast" && m === "POST") {
    const b = await safeJson(request) || {};
    const text = String(b.text || "").trim().slice(0, 3500);
    if (!text) return json({ error: "text required" }, 400);
    if (!env.TELEGRAM_BOT_TOKEN) return json({ error: "Bot token missing" }, 500);
    const users = await env.DB.prepare("SELECT telegram_id FROM users ORDER BY created_at DESC LIMIT 5000").all();
    const list = users.results || [];
    let ok = 0, fail = 0;
    for (const u of list) {
      try {
        const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            chat_id: u.telegram_id,
            text,
            disable_web_page_preview: true
          })
        });
        const d = await res.json();
        if (d.ok) ok++; else fail++;
      } catch {
        fail++;
      }
      // soft rate limit
      await new Promise(r => setTimeout(r, 35));
    }
    return json({ ok: true, sent: ok, failed: fail, total: list.length });
  }
  return json({ error: "Unknown admin route" }, 404);
}

/* ---------- token holder levels ---------- */
const TOKEN = "EQDCb2loMIB8YS53GEo2r2ggS9AW1Dz-zX_as4DtxXV1u8XY";
// Extra PIRATE per day: 1000 held = +300 (900/day), each further 500 = +200, up to 20000 held.
function holderExtra(held) {
  if (held < 1000) return 0;
  return 300 + Math.floor((Math.min(held, 20000) - 1000) / 500) * 200;
}
async function toncenter(env, url, init = {}) {
  const headers = { "content-type": "application/json", ...(env.TONCENTER_API_KEY ? { "X-API-Key": env.TONCENTER_API_KEY } : {}) };
  const r = await fetch("https://toncenter.com" + url, { ...init, headers });
  if (!r.ok) throw new Error("toncenter " + r.status);
  return r.json();
}
async function holderBonus(env, u) {
  if (!u.wallet_verified || !u.wallet_address) return 0;
  try {
    const d = await toncenter(env, "/api/v3/jetton/wallets?limit=1&owner_address=" + encodeURIComponent(u.wallet_address) + "&jetton_address=" + (env.TOKEN_ADDRESS || TOKEN));
    if (!Array.isArray(d.jetton_wallets)) return null;
    const held = BigInt(d.jetton_wallets[0]?.balance || "0") / 10n ** BigInt(env.TOKEN_DECIMALS || 9);
    return holderExtra(Number(held));
  } catch (e) { console.error("holder lookup", e); return null; }
}
async function proofPayload(env, id, exp) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(env.TELEGRAM_BOT_TOKEN), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode("proof." + id + "." + exp));
  return exp + "." + [...new Uint8Array(sig)].slice(0, 16).map(b => b.toString(16).padStart(2, "0")).join("");
}
// TON Connect ton_proof: the wallet signs our payload with its private key.
async function checkProof(address, proof, publicKeyHex, host) {
  if (proof.domain?.value !== host || Math.abs(now() - Number(proof.timestamp)) > 900) return false;
  const enc = new TextEncoder();
  const join = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
  const int = (v, len, little) => { const b = new DataView(new ArrayBuffer(len)); if (len === 8) b.setBigUint64(0, BigInt(v), little); else b.setInt32(0, v, little); return new Uint8Array(b.buffer); };
  const hex = h => Uint8Array.from(h.match(/../g), x => parseInt(x, 16));
  const sha = async b => new Uint8Array(await crypto.subtle.digest("SHA-256", b));
  const [wc, hash] = address.split(":");
  const domain = enc.encode(host);
  const msg = join(enc.encode("ton-proof-item-v2/"), int(Number(wc), 4, false), hex(hash), int(domain.length, 4, true), domain, int(proof.timestamp, 8, true), enc.encode(proof.payload));
  const full = await sha(join(new Uint8Array([255, 255]), enc.encode("ton-connect"), await sha(msg)));
  const key = await crypto.subtle.importKey("raw", hex(publicKeyHex), { name: "Ed25519" }, false, ["verify"]);
  return crypto.subtle.verify("Ed25519", key, Uint8Array.from(atob(proof.signature), c => c.charCodeAt(0)), full);
}
async function walletVerify(request, env, id, C) {
  const b = await safeJson(request), address = String(b?.address || ""), proof = b?.proof;
  if (!/^-?\d+:[0-9a-fA-F]{64}$/.test(address) || !proof?.payload) return json({ error: "Invalid proof" }, 400);
  const exp = Number(proof.payload.split(".")[0]);
  if (!(exp > now()) || proof.payload !== await proofPayload(env, id, exp)) return json({ error: "Proof expired, reconnect your wallet" }, 400);
  const me = await getUser(env.DB, id);
  if (me.wallet_address && me.wallet_address !== address) return json({ error: "Your account is already linked to another wallet" }, 409);
  const d = await toncenter(env, "/api/v2/runGetMethod", { method: "POST", body: JSON.stringify({ address, method: "get_public_key", stack: [] }) });
  if (!d.ok || d.result.exit_code !== 0) return json({ error: "Wallet is not active yet. Send one transaction from it, then retry." }, 400);
  const pub = BigInt(d.result.stack[0][1]).toString(16).padStart(64, "0");
  if (!await checkProof(address, proof, pub, new URL(request.url).host)) return json({ error: "Wallet verification failed" }, 400);
  await checkpoint(env, id, C);
  // The proven owner takes the address back from anyone who only typed it in.
  await env.DB.prepare("UPDATE users SET wallet_address = NULL, wallet_verified = 0, holder_bonus = 0 WHERE wallet_address = ? AND telegram_id <> ?").bind(address, id).run();
  await env.DB.prepare("UPDATE users SET wallet_address = ?, wallet_verified = 1 WHERE telegram_id = ?").bind(address, id).run();
  const bonus = await holderBonus(env, { wallet_verified: 1, wallet_address: address });
  await env.DB.prepare("UPDATE users SET holder_bonus = ? WHERE telegram_id = ?").bind(bonus || 0, id).run();
  return json(await state(env, id, C));
}
