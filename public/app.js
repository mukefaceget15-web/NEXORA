const BOT = 'PirateMiniingBot', BASE = 600;
const $ = s => document.querySelector(s), $$ = s => [...document.querySelectorAll(s)];
const tg = window.Telegram && Telegram.WebApp;
if (tg) {
  try { tg.ready(); tg.expand(); tg.setHeaderColor('#0a0a0a'); tg.setBackgroundColor('#0a0a0a'); } catch (e) {}
}
if (!tg || !tg.initData) { const g = $('#gate'); if (g) g.style.display = 'grid'; }

const fmt = (n, d = 0) => Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const COIN = '<svg class="coin"><use href="#coin"/></svg>';
let D = null, t0 = 0, pick = 0, tt;

async function api(p, b) {
  const r = await fetch(p, {
    method: b === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': (tg && tg.initData) || '' },
    body: b === undefined ? undefined : JSON.stringify(b)
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || 'Something went wrong');
  return d;
}
const hap = t => { try { tg.HapticFeedback.notificationOccurred(t); } catch (e) {} };
function toast(m) {
  const t = $('#toast'); if (!t) return;
  t.textContent = m; t.classList.add('show');
  clearTimeout(tt); tt = setTimeout(() => t.classList.remove('show'), 2800);
}
function confetti() {
  const cols = ['#e8b447', '#f3cc6a', '#3dd68c', '#ffd166'];
  for (let i = 0; i < 20; i++) {
    const e = document.createElement('i');
    const a = Math.random() * 6.28, d = 100 + Math.random() * 160;
    e.style.cssText = `position:fixed;left:50%;top:40%;width:7px;height:10px;border-radius:2px;background:${cols[i%4]};z-index:85;pointer-events:none`;
    document.body.appendChild(e);
    e.animate([{ transform:'translate(0,0)', opacity:1 },{ transform:`translate(${Math.cos(a)*d}px,${Math.sin(a)*d+150}px)`, opacity:0 }],
      { duration:1000+Math.random()*600, easing:'cubic-bezier(.2,.7,.3,1)' }).onfinish = () => e.remove();
  }
}
async function run(f, ok) {
  try {
    const r = await f();
    if (r && r.user) { D = r; t0 = Date.now(); draw(); }
    if (ok) { toast(ok); confetti(); hap('success'); }
    return r;
  } catch (e) { toast(e.message); hap('error'); }
}
const load = () => run(() => api('/api/me'));
const live = () => D ? D.balance : 0;
const pending = () => D ? D.pending + Math.min((Date.now()-t0)/1000, D.claimLeft)/86400*D.rate : 0;

setInterval(() => {
  if (!D) return;
  const m = $('#mined'); if (m) m.textContent = pending().toFixed(4);
  const left = Math.max(0, D.claimLeft - (Date.now()-t0)/1000), on = D.user.miningActive;
  const cl = $('#clBtn'); if (cl) { cl.style.display = on ? 'block' : 'none'; cl.disabled = pending() <= 0; }
  const pend = $('#pend'); if (pend) pend.textContent = !on ? '' : (left > 0 ? `Stops in ${Math.floor(left/3600)}h ${Math.floor(left%3600/60)}m` : 'Stopped — claim to restart');
  const core = $('#core'); if (core) { core.classList.toggle('off', !on || left <= 0); core.classList.toggle('on', on && left > 0); }
}, 1000);

function go(id) {
  $$('.view').forEach(v => v.classList.toggle('on', v.id === 'v-' + id));
  $$('nav button').forEach(b => b.classList.toggle('on', b.dataset.go === id));
  scrollTo(0, 0);
  try { tg.HapticFeedback.selectionChanged(); } catch (e) {}
}
document.addEventListener('click', e => { const b = e.target.closest('[data-go]'); if (b) go(b.dataset.go); });

const u = (tg && tg.initDataUnsafe && tg.initDataUnsafe.user) || { id: 0, first_name: 'Miner' };
const link = `https://t.me/${BOT}?startapp=ref_${u.id}`;

function setAv(el, user) {
  if (!el) return;
  if (user.photo_url || user.photoUrl) el.innerHTML = `<img src="${user.photo_url || user.photoUrl}" alt="">`;
  else el.textContent = (user.first_name || user.firstName || 'P')[0].toUpperCase();
}

function draw() {
  if (!D) return;
  const c = D.config || {}, user = D.user || {};
  const bal = live();
  const set = (id, v) => { const el = $(id); if (el) el.textContent = v; };
  set('#tbal', fmt(bal, 2)); set('#bal', fmt(bal, 4)); set('#wbal', fmt(bal, 4));
  set('#rate', fmt(D.rate, 1)); set('#hr', fmt(D.rate / 24, 2));
  set('#sSpd', fmt(D.rate, 0)); set('#sLv', D.level || 1); set('#sRef', (D.refs && D.refs.total) || 0);
  set('#bSpd', fmt(D.rate, 1)); set('#per1k', fmt(c.boostPer1k || 100, 0));
  set('#wSpd', fmt(D.rate, 0)); set('#wFr', (D.refs && D.refs.active) || 0);
  set('#wMin', fmt(c.minWithdraw || 1, 0)); set('#refB', fmt(c.refBonus || 500, 0));
  set('#adRw', fmt(c.adReward || 50, 0));
  const ads = D.ads || {};
  set('#adInfo', `${ads.count || 0}/${ads.limit || 5} today`);
  const adBtn = $('#adBtn'); if (adBtn) adBtn.disabled = (ads.count || 0) >= (ads.limit || 5);

  const on = user.miningActive;
  const act = $('#actBtn'), cl = $('#clBtn');
  if (act) act.style.display = on ? 'none' : 'block';
  if (cl) cl.style.display = on ? 'block' : 'none';
  set('#mHint', on ? 'Mining active' : 'Activate mining to start earning');
  const core = $('#core'); if (core) { core.classList.toggle('off', !on); core.classList.toggle('on', !!on); }

  const hasW = !!(user.walletAddress);
  const k1 = $('#k1'), k2 = $('#k2');
  if (k1) { k1.classList.toggle('on', hasW); k1.textContent = hasW ? '✓' : '1'; }
  if (k2) { k2.classList.toggle('on', !!on); k2.textContent = on ? '✓' : '2'; }
  set('#wAddr', hasW ? user.walletAddress.slice(0, 6) + '…' + user.walletAddress.slice(-4) : 'No wallet connected.');
  const pay = $('#payBtn'), ver = $('#verBtn');
  if (pay) pay.style.display = on ? 'none' : 'block';
  if (ver) ver.style.display = on ? 'none' : 'block';

  setAv($('#topAv'), user); setAv($('#pAv'), user);
  set('#pName', [user.firstName, user.lastName].filter(Boolean).join(' ') || 'Pirate');
  set('#pUser', user.username ? '@' + user.username : '');
  set('#pLvl', 'LEVEL ' + (D.level || 1));
  set('#pTot', (D.refs && D.refs.total) || 0);
  set('#pAct', (D.refs && D.refs.active) || 0);
  set('#pSpd', fmt(D.rate, 0));
  const rl = $('#refLink'); if (rl) rl.value = link;

  const xp = $('#xp'); if (xp) xp.querySelector('i').style.width = Math.max(4, Math.min(100, ((D.rate - BASE) % 5000) / 50)) + '%';
  set('#xpTxt', `Level ${D.level || 1} · boost to grow faster`);

  const ci = D.checkin || {};
  set('#streak', '🔥 ' + (ci.streak || 0));
  const days = $('#days');
  if (days) {
    days.innerHTML = '';
    const rewards = ci.rewards || [50, 60, 70, 80, 90, 100, 200];
    for (let i = 0; i < 7; i++) {
      const d = document.createElement('div');
      d.className = 'day' + ((ci.streak || 0) > i ? ' ok' : '');
      d.innerHTML = `<span>Day ${i + 1}</span><b>+${rewards[i]}</b>`;
      days.appendChild(d);
    }
  }
  const ciBtn = $('#ciBtn');
  if (ciBtn) { ciBtn.disabled = !!ci.doneToday; ciBtn.textContent = ci.doneToday ? 'DONE TODAY' : 'CLAIM TODAY'; }

  const ch = c.channels || [];
  const doneKeys = D.tasksDone || D.done || [];
  const list = $('#chList');
  if (list) {
    list.innerHTML = '';
    let open = 0;
    ch.forEach((chId, i) => {
      const done = Array.isArray(doneKeys) && doneKeys.includes('channel_' + i);
      if (!done) open++;
      const el = document.createElement('div');
      el.className = 'tk';
      el.innerHTML = `<div class="ico"><svg viewBox="0 0 24 24" fill="none" stroke="#e8b447" stroke-width="2"><path d="M21 5L2 12.5l7 1.5L12 21l9-16z"/></svg></div>
        <div style="flex:1"><b>Join channel ${i + 1}</b><br><span class="rw">+${c.channelReward || 100} ${COIN}</span></div>
        <button class="sm" data-ch="${i}" ${done ? 'disabled' : ''}>${done ? 'Done' : 'Join'}</button>`;
      list.appendChild(el);
    });
    if ((ads.count || 0) < (ads.limit || 5)) open++;
    if (!ci.doneToday) open++;
    set('#tOpen', open + ' open');
  }

  const tiers = [1000, 2500, 5000, 10000], names = ['Dinghy', 'Sloop', 'Frigate', 'Galleon'];
  const tiersEl = $('#tiers');
  if (tiersEl) tiersEl.innerHTML = tiers.map((n, i) =>
    `<div class="tier ${pick === n ? 'sel' : ''}" data-a="${n}"><b>${names[i]}</b><em>${fmt(n)} PIRATE</em><small>+${fmt(n / 1000 * (c.boostPer1k || 100))} / day</small></div>`
  ).join('');

  const hist = $('#wHist');
  if (hist) {
    const wds = D.withdrawals || [];
    hist.innerHTML = wds.length
      ? wds.map(w => `<div><span>${fmt(w.amount)} PIRATE · ${new Date(w.created_at * 1000).toLocaleDateString()}</span><span class="tag">${w.status}</span></div>`).join('')
      : '<p class="mu tiny">No withdrawals yet.</p>';
  }
  const a = Number(($('#bAmt') || {}).value) || pick || 0;
  set('#bPv', a ? `+${fmt(a / 1000 * (c.boostPer1k || 100), 1)} PIRATE/day → ${fmt(D.rate + a / 1000 * (c.boostPer1k || 100))} PIRATE/day` : '');
}

$('#clBtn') && $('#clBtn').addEventListener('click', () => run(() => api('/api/claim'), 'Claimed!'));
$('#actBtn') && $('#actBtn').addEventListener('click', () => go('wallet'));
$('#bBuy') && $('#bBuy').addEventListener('click', () => {
  const a = Number($('#bAmt').value) || pick;
  if (!a || a <= 0) return toast('Enter an amount');
  run(() => api('/api/boost', { amount: a }), 'Boosted!');
});
$('#bAmt') && $('#bAmt').addEventListener('input', () => { pick = 0; if (D) draw(); });
document.addEventListener('click', e => {
  const t = e.target.closest('.tier');
  if (t) { pick = Number(t.dataset.a); const b = $('#bAmt'); if (b) b.value = pick; if (D) draw(); }
  const ch = e.target.closest('[data-ch]');
  if (ch && !ch.disabled) {
    const i = Number(ch.dataset.ch);
    if (D && D.config && D.config.channels && D.config.channels[i]) {
      const url = D.config.channels[i];
      const full = url.startsWith('http') ? url : 'https://t.me/' + String(url).replace('@', '');
      tg ? tg.openTelegramLink(full) : open(full);
    }
    run(() => api('/api/task/channel', { index: i }), 'Channel joined!');
  }
});
$('#ciBtn') && $('#ciBtn').addEventListener('click', () => run(() => api('/api/checkin'), 'Checked in!'));
$('#adBtn') && $('#adBtn').addEventListener('click', async () => {
  try {
    await api('/api/task/ad/start');
    const modal = $('#adModal'); modal.classList.add('on');
    const sec = (D && D.config && D.config.adSeconds) || 10;
    const bar = $('#adBar');
    for (let i = 0; i <= sec; i++) { if (bar) bar.style.width = (i / sec * 100) + '%'; const adSec = document.querySelector('#adSec'); if (adSec) adSec.textContent = (sec - i) + 's'; await sleep(1000); }
    modal.classList.remove('on');
    await run(() => api('/api/task/ad/claim'), 'Ad reward claimed!');
  } catch (e) { const m = $('#adModal'); if (m) m.classList.remove('on'); toast(e.message); }
});
$('#payBtn') && $('#payBtn').addEventListener('click', async () => {
  try { const r = await api('/api/pay/create'); toast('Send 0.1 TON with comment: ' + r.code); } catch (e) { toast(e.message); }
});
$('#verBtn') && $('#verBtn').addEventListener('click', () => run(() => api('/api/pay/verify'), 'Miner activated!'));
$('#wBtn') && $('#wBtn').addEventListener('click', () => {
  const a = Number($('#wAmt').value); if (!a) return toast('Enter amount');
  run(() => api('/api/withdraw', { amount: a }), 'Withdrawal requested');
});
$('#cpBtn') && $('#cpBtn').addEventListener('click', () => {
  navigator.clipboard.writeText(link).then(() => toast('Link copied')).catch(() => toast(link));
});
$('#shBtn') && $('#shBtn').addEventListener('click', () => {
  const x = 'https://t.me/share/url?url=' + encodeURIComponent(link) + '&text=' + encodeURIComponent('Mine PIRATE with me on Pirate');
  tg ? tg.openTelegramLink(x) : open(x);
});

try {
  if (window.TON_CONNECT_UI) {
    const ui = new TON_CONNECT_UI.TonConnectUI({
      manifestUrl: location.origin + '/tonconnect-manifest.json',
      buttonRootId: 'tcRoot'
    });
    ui.onStatusChange(w => {
      if (w && w.account && w.account.address) {
        api('/api/wallet/link', { address: w.account.address }).then(load).catch(() => {});
      }
    });
  }
} catch (e) {}

if (tg && tg.initData) load();
