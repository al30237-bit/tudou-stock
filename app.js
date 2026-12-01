'use strict';
/* 土豆存股 v1 — 所有資料只存在這支手機，並以你的密碼加密 */

// ───────── 工具 ─────────
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const money = n => (n < 0 ? '-' : '') + 'NT$' + Math.abs(Math.round(n)).toLocaleString('zh-TW');
const num = n => Number(n).toLocaleString('zh-TW', {maximumFractionDigits: 2});
const pct = n => (n >= 0 ? '+' : '') + (n * 100).toFixed(2) + '%';
const today = () => new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10); // 台灣日期
const uid = () => crypto.getRandomValues(new Uint32Array(2)).join('-');
const daysBetween = (a, b) => Math.round((new Date(b) - new Date(a)) / 86400e3);
const isETF = code => /^00/.test(code);
const fmtDate = d => d ? d.slice(5).replace('-', '/') : '待公告';

// ───────── 加密保險箱（PBKDF2 + AES-GCM）─────────
const VAULT = 'tudou.vault.v1';
const enc = new TextEncoder(), dec = new TextDecoder();
const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
let KEY = null, SALT = null;

async function deriveKey(pin, salt) {
  const base = await crypto.subtle.importKey('raw', enc.encode(pin), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({name: 'PBKDF2', salt, iterations: 310000, hash: 'SHA-256'},
    base, {name: 'AES-GCM', length: 256}, false, ['encrypt', 'decrypt']);
}
async function seal(obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({name: 'AES-GCM', iv}, KEY, enc.encode(JSON.stringify(obj)));
  return JSON.stringify({v: 1, salt: b64(SALT), iv: b64(iv), ct: b64(ct)});
}
async function unseal(blob, pin) {
  const o = JSON.parse(blob);
  const salt = unb64(o.salt), key = await deriveKey(pin, salt);
  const pt = await crypto.subtle.decrypt({name: 'AES-GCM', iv: unb64(o.iv)}, key, unb64(o.ct));
  return {data: JSON.parse(dec.decode(pt)), key, salt};
}

// ───────── 資料 ─────────
const DEFAULT = {
  txns: [], divs: [], manualPrices: {},
  settings: {
    discount: 1, minFee: 20, nhiMode: 'single', redUp: true, sound: true, buddy: true,
    maxWeight: 0.3, stopLoss: -0.15, takeProfit: 0.3,
    theme: {bg: '#fff4ee', card: '#ffffff', text: '#3b2a24', accent: '#c9785b'}
  },
  lastBackup: null, created: null
};
let S = null;               // 解密後的資料
let MARKET = {prices: {}, date: ''}, DIVDATA = {items: []};

async function save() { localStorage.setItem(VAULT, await seal(S)); }

async function loadPublic() {
  for (const [f, set] of [['data/prices.json', d => MARKET = d], ['data/dividends.json', d => DIVDATA = d]]) {
    try { const r = await fetch(f, {cache: 'no-cache'}); if (r.ok) set(await r.json()); } catch (e) {}
  }
}
function stockName(code) {
  const p = MARKET.prices?.[code]; if (p) return p[0];
  const t = S.txns.find(t => t.code === code); return t ? t.name : '';
}
function price(code) {
  const m = S.manualPrices[code];
  const p = MARKET.prices?.[code];
  if (m && (!p || m.date >= (MARKET.date || ''))) return m.price;
  return p ? p[1] : null;
}

// ───────── 計算：手續費、稅、持股 ─────────
function calcFee(amount) { return Math.max(S.settings.minFee, Math.floor(amount * 0.001425 * S.settings.discount)); }
function calcTax(amount, code) { return Math.floor(amount * (isETF(code) ? 0.001 : 0.003)); }

// 以移動平均成本計算；配股於除權日以 0 元成本加入（攤低均價）
function holdings(asOf = '9999-12-31', inclusive = true) {
  const events = [];
  S.txns.forEach(t => events.push({date: t.date, kind: t.side, t}));
  S.divs.filter(d => d.stock > 0 && d.exDate).forEach(d => events.push({date: d.exDate, kind: 'stockdiv', d}));
  events.sort((a, b) => a.date.localeCompare(b.date) || (a.kind === 'stockdiv' ? -1 : 1));
  const H = {}; let realized = 0;
  for (const e of events) {
    if (inclusive ? e.date > asOf : e.date >= asOf) break;
    if (e.kind === 'stockdiv') {
      const h = H[e.d.code]; if (!h || !h.shares) continue;
      h.shares += Math.floor(h.shares * e.d.stock / 10);
      continue;
    }
    const t = e.t, h = H[t.code] ??= {code: t.code, name: t.name, shares: 0, cost: 0, realized: 0};
    const amt = t.shares * t.price;
    if (t.side === 'buy') { h.shares += t.shares; h.cost += amt + t.fee; }
    else {
      const avg = h.shares ? h.cost / h.shares : 0, n = Math.min(t.shares, h.shares);
      const pnl = amt - t.fee - t.tax - avg * n;
      h.cost -= avg * n; h.shares -= n; h.realized += pnl; realized += pnl;
    }
  }
  return {list: Object.values(H).filter(h => h.shares > 0), realized};
}
function portfolio() {
  const {list, realized} = holdings();
  let mv = 0, cost = 0, priced = true;
  list.forEach(h => {
    h.price = price(h.code); h.avg = h.cost / h.shares;
    h.value = h.price != null ? h.price * h.shares : h.cost;
    if (h.price == null) priced = false;
    h.pnl = h.value - h.cost; h.pnlPct = h.cost ? h.pnl / h.cost : 0;
    mv += h.value; cost += h.cost;
  });
  list.forEach(h => h.weight = mv ? h.value / mv : 0);
  list.sort((a, b) => b.value - a.value);
  return {list, mv, cost, pnl: mv - cost, pnlPct: cost ? (mv - cost) / cost : 0, realized, priced};
}

// 股利：除息日前一交易日收盤時的持股才參與（= 除息日之前完成的交易）
function divCalc(d) {
  const h = holdings(d.exDate, false).list.find(x => x.code === d.code);
  const shares = h ? h.shares : 0;
  const gross = Math.floor(shares * (d.cash || 0));
  let nhi = 0;
  if (gross > 0) {
    if (S.settings.nhiMode === 'single') nhi = gross >= 20000 ? Math.round(gross * 0.0211) : 0;
    else {
      const yr = (d.payDate || d.exDate).slice(0, 4);
      const ytd = S.divs.filter(x => x !== d && (x.payDate || x.exDate).slice(0, 4) === yr &&
        (x.payDate || x.exDate) <= (d.payDate || d.exDate)).reduce((s, x) => s + Math.floor(sharesAt(x) * (x.cash || 0)), 0);
      nhi = ytd + gross >= 20000 ? Math.round(gross * 0.0211) : 0;
    }
  }
  const fee = gross > 0 ? 10 : 0;
  const stockShares = h && d.stock ? Math.floor(shares * d.stock / 10) : 0;
  return {shares, gross, fee, nhi, net: Math.max(0, gross - fee - nhi), stockShares};
}
function sharesAt(d) { const h = holdings(d.exDate, false).list.find(x => x.code === d.code); return h ? h.shares : 0; }

// 把公開除權息資料中「我持有或曾持有」的股票自動帶入
function mergePublicDivs() {
  const codes = new Set(S.txns.map(t => t.code)); let added = 0;
  for (const it of DIVDATA.items || []) {
    if (!codes.has(it.code)) continue;
    const ex = S.divs.find(d => d.code === it.code && d.exDate === it.exDate);
    if (ex) {
      if (!ex.payDate && it.payDate) { ex.payDate = it.payDate; added++; }
      if (ex.auto && !ex.received && ((+it.cash || 0) !== ex.cash || (+it.stock || 0) !== ex.stock)) { ex.cash = +it.cash || 0; ex.stock = +it.stock || 0; added++; }
      continue;
    }
    if (it.exDate < S.created) continue;
    S.divs.push({id: uid(), code: it.code, name: it.name || stockName(it.code), exDate: it.exDate,
      payDate: it.payDate || '', cash: +it.cash || 0, stock: +it.stock || 0, received: null, auto: true});
    added++;
  }
  return added;
}

// ───────── 音效（以 Web Audio 合成，不需音檔）─────────
let AC = null;
function sfx(kind) {
  if (!S?.settings.sound) return;
  try {
    AC ??= new (window.AudioContext || window.webkitAudioContext)();
    const notes = {ding: [[1318, 0, .25]], clang: [[523, 0, .15], [392, .08, .3]], coin: [[988, 0, .08], [1319, .08, .35]],
      open: [[523, 0, .12], [659, .1, .12], [784, .2, .3]], soft: [[660, 0, .2]], err: [[220, 0, .25]]}[kind] || [];
    notes.forEach(([f, t, d]) => {
      const o = AC.createOscillator(), g = AC.createGain(), s = AC.currentTime + t;
      o.type = 'sine'; o.frequency.value = f; g.gain.setValueAtTime(.0001, s);
      g.gain.exponentialRampToValueAtTime(.25, s + .02); g.gain.exponentialRampToValueAtTime(.0001, s + d);
      o.connect(g).connect(AC.destination); o.start(s); o.stop(s + d + .05);
    });
  } catch (e) {}
}

// ───────── 土豆小姐 ─────────
const FACE = {wa: '哇！', naifan: '不耐煩！', en: '嗯？', bengkui: '崩潰…', xiangxiang: '我想想…', he: '呵~', danxin: '好擔心！',
  wuliao: '好無聊…', shenme: '這是什麼？', kaixin: '開心！', shengqi: '生氣！', weiqu: '委屈…', sajiao: '撒嬌~', haha: '哈哈哈！', jingya: '太驚訝了！', shuizhe: '睡著了…'};
function buddy(face, text) {
  if (!S.settings.buddy) return '';
  return `<div class="card buddy"><img class="pop" src="img/${face}.png" alt="土豆小姐${FACE[face]}"><div class="bubble">${text}</div></div>`;
}
function homeMood(P, next) {
  const pending = S.divs.find(d => d.payDate && d.payDate <= today() && !d.received && divCalc(d).net > 0);
  if (pending && daysBetween(pending.payDate, today()) >= 3) return ['naifan', `${esc(pending.name)} 的股利 ${fmtDate(pending.payDate)} 就該入帳了，快去核對一下嘛！`];
  if (pending) return ['kaixin', `${esc(pending.name)} 的股利今天入帳囉！記得到「股利」頁按「已入帳」。`];
  if (!P.list.length) return ['shenme', '這是什麼？還沒有任何持股耶，按下方「記一筆」輸入第一筆交易吧！'];
  if (P.pnlPct <= -0.2) return ['bengkui', `帳面虧損 ${pct(P.pnlPct)}…先深呼吸，看看「設定 › 提醒」裡的建議。`];
  const low = P.list.find(h => h.price != null && h.pnlPct <= S.settings.stopLoss);
  if (low) return ['danxin', `${esc(low.name)} 已經 ${pct(low.pnlPct)}，碰到你設定的停損線了，好擔心！`];
  if (next && daysBetween(today(), next.exDate) <= 3) return ['jingya', `${esc(next.name)} ${fmtDate(next.exDate)} 就要除息了！`];
  if (P.pnlPct >= 0.1) return ['haha', `整體賺 ${pct(P.pnlPct)}，哈哈哈！`];
  if (P.pnl >= 0) return ['he', `目前小賺 ${pct(P.pnlPct)}，穩穩存下去~`];
  if (!next) return ['wuliao', '最近沒有要除息的持股，好無聊…'];
  return ['xiangxiang', `目前 ${pct(P.pnlPct)}。下一筆股利是 ${esc(next.name)}，我想想…預計 ${money(divCalc(next).net)}。`];
}

// ───────── 畫面 ─────────
let TAB = 'home', TRADE_SIDE = 'buy', EDIT_DIV = null;
const COLORS = ['#c9785b', '#e8a87c', '#85b8a6', '#6c8ebf', '#c38fbf', '#e3c567', '#9aa5b1', '#d47a8a'];
const cls = v => (v > 0 ? 'up' : v < 0 ? 'down' : '');

function render() {
  document.querySelectorAll('nav button').forEach(b => b.classList.toggle('on', b.dataset.tab === TAB));
  $('#pageTitle').textContent = {home: '首頁', hold: '持股', trade: '記一筆', div: '股利行事曆', more: '設定'}[TAB];
  $('#dataDate').textContent = MARKET.date ? `股價資料：${MARKET.date}` : '尚未載入股價資料';
  $('#view').innerHTML = ({home: vHome, hold: vHold, trade: vTrade, div: vDiv, more: vMore})[TAB]();
  window.scrollTo(0, 0);
}

function upcoming() {
  return S.divs.filter(d => !d.received && (d.exDate >= today() || divCalc(d).shares > 0))
    .sort((a, b) => (a.payDate || a.exDate).localeCompare(b.payDate || b.exDate));
}

function vHome() {
  const P = portfolio(), up = upcoming(), next = up[0];
  const yr = today().slice(0, 4);
  const got = S.divs.filter(d => d.received && d.received.date.startsWith(yr)).reduce((s, d) => s + d.received.amount, 0);
  const [face, msg] = homeMood(P, next);
  let acc = 0;
  const grad = P.list.map((h, i) => { const a = acc; acc += h.weight * 360; return `${COLORS[i % 8]} ${a}deg ${acc}deg`; }).join(',');
  const backupWarn = !S.lastBackup || daysBetween(S.lastBackup, today()) > 30;
  return `${buddy(face, msg)}
  <div class="card">
    <div class="muted">總市值</div><div class="big">${money(P.mv)}</div>
    <div class="${cls(P.pnl)}">${money(P.pnl)}（${pct(P.pnlPct)}）未實現</div>
    ${P.priced ? '' : '<div class="note">部分持股沒有股價，暫以成本計算。</div>'}
    ${P.list.length ? `<div class="donut-wrap"><div class="donut" id="donut" style="background:conic-gradient(${grad})"></div></div>
    <div class="legend">${P.list.map((h, i) => `<span><i style="background:${COLORS[i % 8]}"></i>${esc(h.name)} ${(h.weight * 100).toFixed(1)}%</span>`).join('')}</div>` : ''}
  </div>
  <div class="grid2">
    <div class="stat"><span class="muted">今年已領股利</span><b>${money(got)}</b></div>
    <div class="stat"><span class="muted">已實現損益</span><b class="${cls(P.realized)}">${money(P.realized)}</b></div>
  </div>
  ${next ? `<div class="card"><div class="muted">下一筆股利</div>
    <div class="row"><b>${esc(next.name)} ${esc(next.code)}</b><span class="tag pay">${next.payDate ? fmtDate(next.payDate) + ' 入帳' : '發放日待公告'}</span></div>
    <div class="row"><span class="muted">除息 ${fmtDate(next.exDate)}${next.payDate ? `・還有 ${Math.max(0, daysBetween(today(), next.payDate))} 天` : ''}</span><b>預計 ${money(divCalc(next).net)}</b></div></div>` : ''}
  ${suggestions(P).length ? `<div class="card"><b>提醒</b>${suggestions(P).map(s => `<div class="note">・${s}</div>`).join('')}
    <div class="note" style="margin-top:6px">以上依你在設定中自訂的條件產生，僅供個人參考，非投資建議。</div></div>` : ''}
  ${backupWarn ? `<div class="card"><b>⚠️ 該備份囉</b><div class="note">資料只存在這支手機。請到「設定 › 匯出加密備份」存一份到 iCloud 雲碟。</div></div>` : ''}`;
}

function suggestions(P) {
  const st = S.settings, out = [];
  P.list.forEach(h => {
    if (h.weight > st.maxWeight) out.push(`${esc(h.name)} 占總資產 ${(h.weight * 100).toFixed(1)}%，超過你設定的上限 ${(st.maxWeight * 100).toFixed(0)}%。`);
    if (h.price != null && h.pnlPct <= st.stopLoss) out.push(`${esc(h.name)} 報酬 ${pct(h.pnlPct)}，已達停損線 ${pct(st.stopLoss)}。`);
    if (h.price != null && h.pnlPct >= st.takeProfit) out.push(`${esc(h.name)} 報酬 ${pct(h.pnlPct)}，已達停利線 ${pct(st.takeProfit)}。`);
  });
  S.divs.filter(d => d.exDate >= today() && daysBetween(today(), d.exDate) <= 7).forEach(d => {
    const h = P.list.find(x => x.code === d.code);
    if (h && h.price) out.push(`${esc(d.name)} ${fmtDate(d.exDate)} 除息，每股 ${num(d.cash)} 元，以現價估算殖利率 ${(d.cash / h.price * 100).toFixed(2)}%。要參與除息，請在除息日前一個交易日（含）以前持有。`);
  });
  return out;
}

function vHold() {
  const P = portfolio();
  if (!P.list.length) return buddy('shenme', '還沒有持股，先去「記一筆」吧！');
  return `<div class="card list">${P.list.map(h => `
    <div class="item">
      <div class="row"><b>${esc(h.name)} <span class="muted">${esc(h.code)}</span></b><b class="${cls(h.pnl)}">${pct(h.pnlPct)}</b></div>
      <div class="row muted"><span>${num(h.shares)} 股・均價 ${num(h.avg)}</span><span>現價 ${h.price != null ? num(h.price) : '—'}</span></div>
      <div class="row muted"><span>市值 ${money(h.value)}</span><span class="${cls(h.pnl)}">${money(h.pnl)}</span></div>
      <div class="row" style="margin-top:6px"><button class="btn small ghost" data-act="setPrice" data-code="${esc(h.code)}">手動輸入現價</button>
      <button class="btn small ghost" data-act="history" data-code="${esc(h.code)}">交易紀錄</button></div>
      <div id="hist-${esc(h.code)}"></div>
    </div>`).join('')}</div>`;
}
function vHistory(code) {
  return S.txns.filter(t => t.code === code).sort((a, b) => b.date.localeCompare(a.date)).map(t => `
    <div class="row note"><span>${t.date} ${t.side === 'buy' ? '買' : '賣'} ${num(t.shares)} 股 @ ${num(t.price)}<br>手續費 ${t.fee}${t.side === 'sell' ? `・證交稅 ${t.tax}` : ''}</span>
    <button class="btn small ghost" data-act="delTxn" data-id="${t.id}">刪除</button></div>`).join('');
}

function vTrade() {
  const st = S.settings;
  return `${buddy('xiangxiang', '輸入今天的成交資料，手續費和證交稅我會幫你算好！')}
  <div class="card">
    <div class="seg"><button data-act="side" data-v="buy" class="${TRADE_SIDE === 'buy' ? 'on' : ''}">買進</button><button data-act="side" data-v="sell" class="${TRADE_SIDE === 'sell' ? 'on' : ''}">賣出</button></div>
    <label>成交日期</label><input id="tDate" type="date" value="${today()}">
    <label>股票代號</label><input id="tCode" inputmode="text" autocapitalize="characters" placeholder="例如 2330、0056">
    <label>股票名稱</label><input id="tName" placeholder="輸入代號後自動帶入">
    <div class="grid2"><div><label>股數</label><input id="tShares" type="number" inputmode="numeric" placeholder="1000 股＝1 張"></div>
    <div><label>成交均價</label><input id="tPrice" type="number" inputmode="decimal" step="0.01"></div></div>
    <div class="grid2"><div><label>手續費（自動）</label><input id="tFee" type="number" inputmode="numeric"></div>
    <div><label>證交稅（自動）</label><input id="tTax" type="number" inputmode="numeric" ${TRADE_SIDE === 'buy' ? 'disabled' : ''}></div></div>
    <div class="note" id="tSum">券商折扣 ${st.discount}・最低手續費 ${st.minFee} 元（可在設定修改）</div>
    <button class="btn" data-act="saveTxn">儲存這筆${TRADE_SIDE === 'buy' ? '買進' : '賣出'}</button>
  </div>`;
}
function tradeRecalc(e) {
  const code = $('#tCode').value.trim().toUpperCase(), sh = +$('#tShares').value, pr = +$('#tPrice').value;
  if (e?.target.id === 'tCode') $('#tName').value = stockName(code) || $('#tName').value;
  if (e && ['tFee', 'tTax'].includes(e.target.id)) return;
  const amt = sh * pr;
  if (amt > 0) {
    $('#tFee').value = calcFee(amt);
    $('#tTax').value = TRADE_SIDE === 'sell' ? calcTax(amt, code) : '';
    const total = TRADE_SIDE === 'buy' ? amt + calcFee(amt) : amt - calcFee(amt) - calcTax(amt, code);
    $('#tSum').textContent = `成交金額 ${money(amt)}・${TRADE_SIDE === 'buy' ? '應付' : '實收'} ${money(total)}${isETF(code) && TRADE_SIDE === 'sell' ? '（ETF 證交稅 0.1%）' : ''}`;
  }
}

function vDiv() {
  const list = [...S.divs].sort((a, b) => (b.payDate || b.exDate).localeCompare(a.payDate || a.exDate));
  const yr = today().slice(0, 4);
  const got = S.divs.filter(d => d.received && d.received.date.startsWith(yr)).reduce((s, d) => s + d.received.amount, 0);
  const wait = upcoming().reduce((s, d) => s + divCalc(d).net, 0);
  return `${buddy(list.length ? 'kaixin' : 'wuliao', list.length ? `今年已入帳 ${money(got)}，還有 ${money(wait)} 等著入帳！` : '還沒有股利資料。持有的股票公告除息後會自動出現，也可以手動新增。')}
  <div class="card">
    <div class="row"><b>加入 iPhone 行事曆</b><button class="btn small" data-act="ics">匯出提醒</button></div>
    <div class="note">把即將到來的除息日、發放日一次加入行事曆：除息前 3 天、當天、發放日都會提醒。資料有更新時再匯出一次即可。</div>
  </div>
  <div class="card list">${list.map(d => {
    const c = divCalc(d), done = d.received;
    return `<div class="item">
      <div class="row"><b>${esc(d.name)} <span class="muted">${esc(d.code)}</span></b>
        <span>${done ? '<span class="tag done">已入帳</span>' : ''}<span class="tag ex">除息 ${fmtDate(d.exDate)}</span><span class="tag pay">${d.payDate ? '發放 ' + fmtDate(d.payDate) : '發放日待公告'}</span></span></div>
      <div class="note">參與股數 ${num(c.shares)}・每股現金 ${num(d.cash)} 元${d.stock ? `・配股 ${num(d.stock)} 元（約 ${num(c.stockShares)} 股）` : ''}<br>
      股利 ${money(c.gross)} − 匯費 ${c.fee}${c.nhi ? ` − 補充保費 ${c.nhi}` : ''} = <b>預計 ${money(c.net)}</b>
      ${done ? `<br>實際入帳 ${money(done.amount)}（${done.date}）${done.amount !== c.net ? `・與預估差 ${money(done.amount - c.net)}` : '・與預估相符'}` : ''}</div>
      <div class="row" style="margin-top:6px">
        ${done ? '' : `<button class="btn small" data-act="received" data-id="${d.id}">已入帳</button>`}
        <button class="btn small ghost" data-act="editDiv" data-id="${d.id}">編輯</button></div>
    </div>`; }).join('') || '<div class="note">目前沒有資料</div>'}</div>
  ${divForm()}`;
}
function divForm() {
  const d = EDIT_DIV ? S.divs.find(x => x.id === EDIT_DIV) : {code: '', name: '', exDate: '', payDate: '', cash: '', stock: ''};
  return `<div class="card" id="divForm"><b>${EDIT_DIV ? '編輯股利' : '手動新增股利'}</b>
    <div class="grid2"><div><label>股票代號</label><input id="dCode" value="${esc(d.code)}"></div><div><label>名稱</label><input id="dName" value="${esc(d.name)}"></div></div>
    <div class="grid2"><div><label>除息（除權）日</label><input id="dEx" type="date" value="${esc(d.exDate)}"></div><div><label>現金股利發放日</label><input id="dPay" type="date" value="${esc(d.payDate)}"></div></div>
    <div class="grid2"><div><label>每股現金股利（元）</label><input id="dCash" type="number" step="0.0001" value="${esc(d.cash)}"></div><div><label>每股股票股利（元）</label><input id="dStock" type="number" step="0.0001" value="${esc(d.stock)}"></div></div>
    <button class="btn" data-act="saveDiv">儲存</button>
    ${EDIT_DIV ? `<button class="btn ghost" data-act="delDiv" data-id="${d.id}">刪除這筆</button><button class="btn ghost" data-act="cancelDiv">取消</button>` : ''}
  </div>`;
}

function vMore() {
  const st = S.settings, t = st.theme;
  const presets = {'奶茶粉': ['#fff4ee', '#ffffff', '#3b2a24', '#c9785b'], '薄荷綠': ['#eef8f4', '#ffffff', '#21413a', '#3f9b80'],
    '夜空藍': ['#16202e', '#1f2c3f', '#e8eef6', '#7aa7e0'], '薰衣草': ['#f4f0fb', '#ffffff', '#3a2f4f', '#8b6cc7'], '焦糖可可': ['#f6ede3', '#fffaf4', '#43302b', '#9c6b3f']};
  return `<div class="card"><b>交易設定</b>
    <div class="grid2"><div><label>券商手續費折扣</label><input id="sDiscount" type="number" step="0.01" value="${st.discount}"></div>
    <div><label>最低手續費（元）</label><input id="sMinFee" type="number" value="${st.minFee}"></div></div>
    <div class="note">例：6 折請填 0.6。</div></div>
  <div class="card"><b>二代健保補充保費</b>
    <label>計算方式</label><select id="sNhi"><option value="single" ${st.nhiMode === 'single' ? 'selected' : ''}>單次給付達 2 萬元扣 2.11%（現行規定）</option>
    <option value="annual" ${st.nhiMode === 'annual' ? 'selected' : ''}>全年累計達 2 萬元扣 2.11%（修法方向，尚未施行）</option></select>
    <div class="note">預設依現行規定。若日後法規改為年度結算，再切換即可。</div></div>
  <div class="card"><b>提醒條件</b>
    <div class="grid2"><div><label>單一持股上限（%）</label><input id="sMax" type="number" value="${Math.round(st.maxWeight * 100)}"></div>
    <div><label>停損線（%）</label><input id="sSL" type="number" value="${Math.round(st.stopLoss * 100)}"></div></div>
    <label>停利線（%）</label><input id="sTP" type="number" value="${Math.round(st.takeProfit * 100)}">
    <div class="note">提醒依你設定的條件產生，僅供個人參考，非投資建議。</div></div>
  <div class="card"><b>外觀與聲音</b>
    <label>配色主題</label><div class="row" style="flex-wrap:wrap;justify-content:flex-start">${Object.entries(presets).map(([n, c]) =>
      `<button class="btn small ghost" data-act="preset" data-c="${c.join(',')}" style="margin:3px;background:${c[0]};color:${c[3]}">${n}</button>`).join('')}</div>
    <div class="grid2"><div><label>背景色</label><input type="color" id="cBg" value="${t.bg}"></div><div><label>卡片色</label><input type="color" id="cCard" value="${t.card}"></div>
    <div><label>文字色</label><input type="color" id="cText" value="${t.text}"></div><div><label>強調色</label><input type="color" id="cAccent" value="${t.accent}"></div></div>
    <label><input type="checkbox" id="sRed" ${st.redUp ? 'checked' : ''}>紅漲綠跌（台股習慣）</label>
    <label><input type="checkbox" id="sSound" ${st.sound ? 'checked' : ''}>音效</label>
    <label><input type="checkbox" id="sBuddy" ${st.buddy ? 'checked' : ''}>顯示土豆小姐</label>
    <button class="btn" data-act="saveSettings">儲存設定</button></div>
  <div class="card"><b>資料與安全</b>
    <div class="note">資料以你的密碼加密後存在這支手機，不會上傳。最後備份：${S.lastBackup || '從未備份'}</div>
    <button class="btn" data-act="backup">匯出加密備份</button>
    <label class="btn ghost" style="text-align:center">匯入備份<input type="file" id="importFile" accept=".tudou,application/json" class="hidden"></label>
    <button class="btn ghost" data-act="changePin">變更密碼</button>
    <button class="btn ghost" data-act="lock">立即上鎖</button></div>
  <div class="note" style="padding:0 6px 20px">土豆存股 v1・股價與除權息資料來自證交所、櫃買中心公開資料，可能延遲或有誤，請以券商與公司公告為準。</div>`;
}

function applyTheme() {
  const t = S.settings.theme, r = document.documentElement.style;
  r.setProperty('--bg', t.bg); r.setProperty('--card', t.card); r.setProperty('--text', t.text); r.setProperty('--accent', t.accent);
  r.setProperty('--line', t.bg === t.card ? '#00000014' : mix(t.bg, t.text, .1));
  r.setProperty('--sub', mix(t.text, t.bg, .4));
  r.setProperty('--up', S.settings.redUp ? '#d9363e' : '#1f9d55'); r.setProperty('--down', S.settings.redUp ? '#1f9d55' : '#d9363e');
  document.querySelector('meta[name=theme-color]').content = t.bg;
}
function mix(a, b, w) {
  const p = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
  const [x, y] = [p(a), p(b)]; return '#' + x.map((v, i) => Math.round(v * (1 - w) + y[i] * w).toString(16).padStart(2, '0')).join('');
}
function toast(msg) { const d = document.createElement('div'); d.className = 'toast'; d.textContent = msg; document.body.append(d); setTimeout(() => d.remove(), 2600); }
function download(name, text, type) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], {type})); a.download = name;
  document.body.append(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

// ───────── 行事曆（.ics）─────────
function buildICS() {
  const L = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//tudou//zh-TW', 'CALSCALE:GREGORIAN', 'X-WR-CALNAME:土豆存股'];
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z';
  const ev = (id, date, title, desc, alarms) => {
    const d = date.replace(/-/g, ''), n = new Date(date); n.setDate(n.getDate() + 1);
    L.push('BEGIN:VEVENT', `UID:${id}@tudou`, `DTSTAMP:${stamp}`, `DTSTART;VALUE=DATE:${d}`, `DTEND;VALUE=DATE:${n.toISOString().slice(0, 10).replace(/-/g, '')}`,
      `SUMMARY:${title}`, `DESCRIPTION:${desc}`);
    alarms.forEach(a => L.push('BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${title}`, `TRIGGER:${a}`, 'END:VALARM'));
    L.push('END:VEVENT');
  };
  let n = 0;
  S.divs.filter(d => !d.received).forEach(d => {
    const c = divCalc(d);
    if (d.exDate >= today()) { ev(d.id + '-ex', d.exDate, `${d.name} 除息`, `每股 ${d.cash} 元，預計入帳 ${Math.round(c.net)} 元`, ['-P3DT-9H', 'PT9H']); n++; }
    if (d.payDate && d.payDate >= today()) { ev(d.id + '-pay', d.payDate, `${d.name} 股利入帳`, `預計 ${Math.round(c.net)} 元（已扣匯費${c.nhi ? '與補充保費' : ''}）`, ['PT9H']); n++; }
  });
  L.push('END:VCALENDAR');
  return {text: L.join('\r\n'), n};
}

// ───────── 事件 ─────────
document.addEventListener('click', async e => {
  const nb = e.target.closest('nav button');
  if (nb) { TAB = nb.dataset.tab; EDIT_DIV = null; sfx('soft'); render(); return; }
  const b = e.target.closest('[data-act]'); if (!b) return;
  const act = b.dataset.act;
  if (act === 'side') { TRADE_SIDE = b.dataset.v; render(); }
  if (act === 'saveTxn') {
    const t = {id: uid(), side: TRADE_SIDE, date: $('#tDate').value, code: $('#tCode').value.trim().toUpperCase(), name: $('#tName').value.trim(),
      shares: Math.round(+$('#tShares').value), price: +$('#tPrice').value};
    if (!t.date || !/^[0-9A-Z]{4,6}$/.test(t.code) || !(t.shares > 0) || !(t.price > 0)) { sfx('err'); toast('嗯？日期、代號、股數或均價好像不對喔'); return; }
    t.name ||= t.code; const amt = t.shares * t.price;
    t.fee = $('#tFee').value === '' ? calcFee(amt) : Math.round(+$('#tFee').value);
    t.tax = t.side === 'sell' ? ($('#tTax').value === '' ? calcTax(amt, t.code) : Math.round(+$('#tTax').value)) : 0;
    if (t.side === 'sell') { const h = holdings(t.date).list.find(h => h.code === t.code); if (!h || h.shares < t.shares) { sfx('err'); toast(`嗯？${t.date} 當時持有的股數不足`); return; } }
    S.txns.push(t); mergePublicDivs(); await save();
    sfx(t.side === 'buy' ? 'ding' : 'clang'); toast(t.side === 'buy' ? '開心！已記下這筆買進' : '呵~ 已記下這筆賣出'); TAB = 'home'; render(); spin();
  }
  if (act === 'history') { const el = $('#hist-' + CSS.escape(b.dataset.code)); el.innerHTML = el.innerHTML ? '' : vHistory(b.dataset.code); }
  if (act === 'delTxn') { if (confirm('確定刪除這筆交易？')) { S.txns = S.txns.filter(t => t.id !== b.dataset.id); await save(); render(); } }
  if (act === 'setPrice') {
    const v = prompt(`輸入 ${b.dataset.code} 的現價`, price(b.dataset.code) ?? '');
    if (v !== null && +v > 0) { S.manualPrices[b.dataset.code] = {price: +v, date: today()}; await save(); render(); }
  }
  if (act === 'received') {
    const d = S.divs.find(x => x.id === b.dataset.id), c = divCalc(d);
    const v = prompt(`${d.name} 實際入帳金額（預計 ${Math.round(c.net)} 元）`, Math.round(c.net));
    if (v !== null && +v >= 0) { d.received = {amount: Math.round(+v), date: today()}; await save(); sfx('coin'); toast('開心！股利入帳了'); render(); }
  }
  if (act === 'editDiv') { EDIT_DIV = b.dataset.id; render(); $('#divForm').scrollIntoView({behavior: 'smooth'}); }
  if (act === 'cancelDiv') { EDIT_DIV = null; render(); }
  if (act === 'delDiv') { if (confirm('確定刪除這筆股利？')) { S.divs = S.divs.filter(d => d.id !== b.dataset.id); EDIT_DIV = null; await save(); render(); } }
  if (act === 'saveDiv') {
    const v = {code: $('#dCode').value.trim().toUpperCase(), name: $('#dName').value.trim(), exDate: $('#dEx').value, payDate: $('#dPay').value,
      cash: +$('#dCash').value || 0, stock: +$('#dStock').value || 0};
    if (!v.code || !v.exDate || !(v.cash > 0 || v.stock > 0)) { sfx('err'); toast('嗯？至少要有代號、除息日與股利金額'); return; }
    v.name ||= stockName(v.code) || v.code;
    if (EDIT_DIV) Object.assign(S.divs.find(d => d.id === EDIT_DIV), v); else S.divs.push({id: uid(), received: null, ...v});
    EDIT_DIV = null; await save(); sfx('ding'); render();
  }
  if (act === 'ics') { const {text, n} = buildICS(); if (!n) { toast('目前沒有即將到來的除息或發放日'); return; } download('土豆存股提醒.ics', text, 'text/calendar'); toast(`已產生 ${n} 個提醒，請選擇加入行事曆`); }
  if (act === 'preset') { const [bg, card, text, accent] = b.dataset.c.split(','); S.settings.theme = {bg, card, text, accent}; applyTheme(); await save(); render(); }
  if (act === 'saveSettings') {
    const st = S.settings;
    st.discount = Math.min(1, Math.max(0.1, +$('#sDiscount').value || 1)); st.minFee = Math.max(0, Math.round(+$('#sMinFee').value));
    st.nhiMode = $('#sNhi').value; st.maxWeight = (+$('#sMax').value || 30) / 100; st.stopLoss = -Math.abs(+$('#sSL').value || 15) / 100;
    st.takeProfit = Math.abs(+$('#sTP').value || 30) / 100; st.redUp = $('#sRed').checked; st.sound = $('#sSound').checked; st.buddy = $('#sBuddy').checked;
    st.theme = {bg: $('#cBg').value, card: $('#cCard').value, text: $('#cText').value, accent: $('#cAccent').value};
    applyTheme(); await save(); sfx('ding'); toast('設定已儲存');
  }
  if (act === 'backup') {
    S.lastBackup = today(); await save();
    download(`土豆存股備份-${today()}.tudou`, localStorage.getItem(VAULT), 'application/json'); toast('已匯出（內容已加密，需要密碼才能還原）');
  }
  if (act === 'changePin') {
    const p = prompt('輸入新密碼（至少 6 碼）'); if (!p) return;
    if (p.length < 6) { toast('密碼至少 6 碼'); return; }
    if (prompt('再輸入一次新密碼') !== p) { toast('兩次輸入不同'); return; }
    SALT = crypto.getRandomValues(new Uint8Array(16)); KEY = await deriveKey(p, SALT); await save(); toast('密碼已變更，請重新備份一次');
  }
  if (act === 'lock') lock();
});
document.addEventListener('input', e => { if (['tCode', 'tShares', 'tPrice', 'tFee', 'tTax'].includes(e.target.id)) tradeRecalc(e); });
document.addEventListener('change', async e => {
  if (e.target.id !== 'importFile' || !e.target.files[0]) return;
  const text = await e.target.files[0].text();
  const p = prompt('輸入這份備份的密碼'); if (!p) return;
  try { const o = await unseal(text, p); if (!confirm('匯入會覆蓋目前手機上的資料，確定嗎？')) return;
    S = {...DEFAULT, ...o.data, settings: {...DEFAULT.settings, ...o.data.settings}}; KEY = o.key; SALT = o.salt; await save(); applyTheme(); toast('匯入完成'); render();
  } catch (err) { sfx('err'); toast('密碼錯誤或檔案損壞'); }
});
function spin() { const d = $('#donut'); if (d) { d.classList.add('spin'); setTimeout(() => d.classList.remove('spin'), 700); } }

// ───────── 上鎖 / 解鎖 ─────────
let fails = 0, hiddenAt = 0;
function lock() { KEY = null; S = null; $('#view').innerHTML = ''; showLock(); }
function showLock() {
  const first = !localStorage.getItem(VAULT);
  $('#lock').classList.remove('hidden'); $('#nav').classList.add('hidden');
  $('#lockImg').src = first ? 'img/shenme.png' : 'img/shuizhe.png';
  $('#lockTitle').textContent = first ? '初次見面，我是土豆小姐！' : '土豆小姐睡著了…';
  $('#lockHint').textContent = first ? '先設定一組至少 6 碼的密碼，用來加密你的資料' : '輸入密碼叫醒她';
  $('#pin2').classList.toggle('hidden', !first); $('#unlockBtn').textContent = first ? '開始使用' : '解鎖';
  $('#lockNote').textContent = first ? '請記住這組密碼：忘記就無法還原資料，連開發者也救不回來。' : '';
  $('#pin').value = ''; $('#pin2').value = '';
}
async function unlock() {
  const pin = $('#pin').value, blob = localStorage.getItem(VAULT);
  if (!blob) {
    if (pin.length < 6) { toast('密碼至少 6 碼'); return; }
    if (pin !== $('#pin2').value) { toast('兩次輸入的密碼不同'); return; }
    SALT = crypto.getRandomValues(new Uint8Array(16)); KEY = await deriveKey(pin, SALT);
    S = structuredClone(DEFAULT); S.created = today(); await save();
  } else {
    try { const o = await unseal(blob, pin); S = {...structuredClone(DEFAULT), ...o.data}; S.settings = {...DEFAULT.settings, ...o.data.settings}; KEY = o.key; SALT = o.salt; fails = 0; }
    catch (e) {
      fails++; sfx('err'); $('#lockImg').src = fails >= 3 ? 'img/shengqi.png' : 'img/en.png';
      $('#lockTitle').textContent = fails >= 3 ? '生氣！密碼一直錯' : '嗯？密碼不對喔';
      $('#pin').value = ''; $('#unlockBtn').disabled = true;
      setTimeout(() => $('#unlockBtn').disabled = false, fails >= 3 ? 30000 : 800);
      if (fails >= 3) $('#lockNote').textContent = '請等 30 秒再試。';
      return;
    }
  }
  $('#lockImg').src = 'img/wa.png'; $('#lockTitle').textContent = '哇！';
  sfx('open'); applyTheme(); await loadPublic(); if (mergePublicDivs()) await save();
  setTimeout(() => { $('#lock').classList.add('hidden'); $('#nav').classList.remove('hidden'); TAB = 'home'; render(); spin(); }, 450);
}
$('#unlockBtn').addEventListener('click', unlock);
$('#pin').addEventListener('keydown', e => { if (e.key === 'Enter') unlock(); });
$('#pin2').addEventListener('keydown', e => { if (e.key === 'Enter') unlock(); });

// 切到背景：立刻模糊畫面；離開超過 1 分鐘自動上鎖
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { $('#shield').classList.remove('hidden'); hiddenAt = Date.now(); }
  else { $('#shield').classList.add('hidden'); if (S && Date.now() - hiddenAt > 60000) lock(); }
});

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
showLock();
