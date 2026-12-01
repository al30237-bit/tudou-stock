// 每天由 GitHub Actions 執行：抓「全市場」公開收盤價與除權息預告，存成 data/*.json
// 只抓公開資料、不含任何個人持股；抓取失敗時保留舊檔，不會把資料清空。
import {readFile, writeFile} from 'node:fs/promises';

const SRC = {
  twsePrice: 'https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL',
  tpexPrice: 'https://www.tpex.org.tw/openapi/v1/tpex_mainboard_daily_close_quotes',
  twseExDiv: 'https://openapi.twse.com.tw/v1/exchangeReport/TWT48U',
  finmind: 'https://api.finmindtrade.com/api/v4/data',
};

const pick = (o, ...res) => { for (const re of res) { const k = Object.keys(o).find(k => re.test(k)); if (k && o[k] !== '' && o[k] != null) return o[k]; } };
const toNum = v => { const n = parseFloat(String(v ?? '').replace(/,/g, '')); return Number.isFinite(n) ? n : null; };
// 民國日期（114/12/01、1141201、114年12月01日）或西元日期 → YYYY-MM-DD
function toISO(v) {
  const s = String(v ?? '').trim(); if (!s) return '';
  let m = s.match(/^(\d{4})[-/]?(\d{2})[-/]?(\d{2})$/); if (m && +m[1] > 1911) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{2,3})\D?(\d{1,2})\D?(\d{1,2})\D?$/); if (m) return `${+m[1] + 1911}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  return '';
}
async function getJSON(url) {
  const r = await fetch(url, {headers: {'user-agent': 'tudou-personal-app'}});
  if (!r.ok) throw new Error(`${url} → HTTP ${r.status}`);
  return r.json();
}
const log = (...a) => console.log('•', ...a);

async function prices() {
  const out = {}; let date = '';
  for (const [name, url] of [['上市', SRC.twsePrice], ['上櫃', SRC.tpexPrice]]) {
    try {
      const rows = await getJSON(url);
      if (rows[0]) log(`${name}欄位：`, Object.keys(rows[0]).join(', '));
      let n = 0;
      for (const r of rows) {
        const code = String(pick(r, /^Code$/i, /SecuritiesCompanyCode/i, /證券代號|代號/) ?? '').trim();
        const nm = String(pick(r, /^Name$/i, /CompanyName/i, /證券名稱|名稱/) ?? '').trim();
        const close = toNum(pick(r, /^ClosingPrice$/i, /^Close$/i, /收盤/));
        if (code && close) { out[code] = [nm, close]; n++; }
        const d = toISO(pick(r, /^Date$/i, /日期/)); if (d > date) date = d;
      }
      log(`${name}股價 ${n} 筆`);
    } catch (e) { console.warn(`⚠ ${name}股價抓取失敗：`, e.message); }
  }
  return {date, prices: out};
}

async function dividends(old) {
  const items = new Map((old.items || []).map(i => [`${i.code}|${i.exDate}`, i]));
  try {
    const rows = await getJSON(SRC.twseExDiv);
    if (rows[0]) log('除權息預告欄位：', Object.keys(rows[0]).join(', '));
    for (const r of rows) {
      const code = String(pick(r, /^Code$/i, /代號/) ?? '').trim();
      const exDate = toISO(pick(r, /^Date$/i, /除權.*日期|日期/));
      const cash = toNum(pick(r, /Cash.*Div/i, /現金股利/));
      const stock = toNum(pick(r, /StockDividend|Ratio/i, /無償配股|股票股利/));
      if (!code || !exDate) continue;
      const k = `${code}|${exDate}`, prev = items.get(k) || {};
      items.set(k, {...prev, code, name: String(pick(r, /^Name$/i, /名稱/) ?? prev.name ?? '').trim(), exDate,
        cash: cash ?? prev.cash ?? 0, stock: stock ? stock * 10 / 1000 : prev.stock ?? 0, payDate: prev.payDate || ''});
    }
  } catch (e) { console.warn('⚠ 除權息預告抓取失敗：', e.message); }

  // 用 FinMind 補「現金股利發放日」：只查即將除息、還沒有發放日的股票（公開代號，非你的持股）
  const today = new Date().toISOString().slice(0, 10);
  const need = [...items.values()].filter(i => !i.payDate && i.exDate >= addDays(today, -60)).slice(0, 200);
  const token = process.env.FINMIND_TOKEN ? `&token=${process.env.FINMIND_TOKEN}` : '';
  let filled = 0;
  for (const i of need) {
    try {
      const j = await getJSON(`${SRC.finmind}?dataset=TaiwanStockDividend&data_id=${i.code}&start_date=${addDays(i.exDate, -400)}${token}`);
      for (const d of j.data || []) {
        if (toISO(d.CashExDividendTradingDate) === i.exDate && d.CashDividendPaymentDate) { i.payDate = toISO(d.CashDividendPaymentDate); filled++; }
        if (!i.cash) { const c = (toNum(d.CashEarningsDistribution) || 0) + (toNum(d.CashStatutorySurplus) || 0); if (toISO(d.CashExDividendTradingDate) === i.exDate && c) i.cash = c; }
      }
      await new Promise(r => setTimeout(r, 400));
    } catch (e) { console.warn(`⚠ FinMind ${i.code}：`, e.message); if (/402|429/.test(e.message)) break; }
  }
  log(`補上發放日 ${filled} 筆`);
  const cut = addDays(today, -400); // 只保留約一年內的資料
  return {updated: today, items: [...items.values()].filter(i => i.exDate >= cut).sort((a, b) => a.exDate.localeCompare(b.exDate))};
}
function addDays(d, n) { const x = new Date(d); x.setDate(x.getDate() + n); return x.toISOString().slice(0, 10); }

const readOld = async f => { try { return JSON.parse(await readFile(f, 'utf8')); } catch { return {}; } };
const P = await prices();
if (Object.keys(P.prices).length > 100) await writeFile('data/prices.json', JSON.stringify(P));
else console.warn('⚠ 股價筆數過少，保留舊檔');
const D = await dividends(await readOld('data/dividends.json'));
if (D.items.length) await writeFile('data/dividends.json', JSON.stringify(D));
log('完成');
