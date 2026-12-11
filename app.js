"use strict";
/* SizeRight — Solana position sizing & risk planner.
   Market data: CoinGecko public API (optional user demo key, localStorage only).
   Network: Solana public RPC, read-only. No orders, no signing, no advice. */

/* ---------- pure logic (unit-tested in Node) ---------- */
function logReturns(prices) {
  const out = [];
  for (let i = 1; i < prices.length; i++) {
    if (prices[i] > 0 && prices[i - 1] > 0) out.push(Math.log(prices[i] / prices[i - 1]));
  }
  return out;
}
function stdev(xs) {
  if (xs.length < 2) return 0;
  const m = xs.reduce((a, b) => a + b, 0) / xs.length;
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) * (b - m), 0) / (xs.length - 1));
}
/* Sparkline is hourly over 7d (~168 pts). Daily vol = hourly stdev * sqrt(24). */
function volatility(prices) {
  const r = logReturns(prices || []);
  const hourly = stdev(r);
  const daily = hourly * Math.sqrt(24);
  const worstHour = r.length ? Math.min.apply(null, r) : 0;
  const bestHour = r.length ? Math.max.apply(null, r) : 0;
  let peak = -Infinity, maxDD = 0;
  (prices || []).forEach(p => { peak = Math.max(peak, p); if (peak > 0) maxDD = Math.min(maxDD, p / peak - 1); });
  return { points: (prices || []).length, hourly, daily,
           annualised: daily * Math.sqrt(365),
           worstHour, bestHour, maxDrawdown7d: maxDD,
           range7d: prices && prices.length ? Math.max.apply(null, prices) / Math.min.apply(null, prices) - 1 : 0 };
}
/* Leverage cap: a 3-sigma daily move should not reach liquidation.
   cap = 1 / (3 * dailyVol), clamped to [1, 20]. Spot-only if vol is huge. */
function leverageCap(dailyVol) {
  if (!dailyVol || dailyVol <= 0) return 20;
  return Math.max(1, Math.min(20, 1 / (3 * dailyVol)));
}
function suggestedStopPct(dailyVol, k) {
  k = k || 1.5;
  return Math.max(1, Math.min(60, k * dailyVol * 100));
}
/* Core sizing: risk$ = account * risk%; position$ = risk$ / stopFraction. */
function sizePosition(o) {
  const account = +o.account, riskPct = +o.riskPct, entry = +o.entry, stopPct = +o.stopPct;
  const dir = o.direction === "short" ? -1 : 1;
  if (!(account > 0) || !(riskPct > 0) || !(entry > 0) || !(stopPct > 0) || stopPct >= 100)
    return { error: "Account, risk %, entry and stop % must be positive (stop < 100%)." };
  const riskUsd = account * riskPct / 100;
  const stopPrice = entry * (1 - dir * stopPct / 100);
  const positionUsd = riskUsd / (stopPct / 100);
  const units = positionUsd / entry;
  const margin = +o.margin || 0;
  const leverageNeeded = margin > 0 ? positionUsd / margin : null;
  const cap = leverageCap(o.dailyVol || 0);
  const warnings = [];
  if (positionUsd > account) warnings.push("Position is larger than the account — this needs leverage or a wider account, not spot cash.");
  if (leverageNeeded !== null && leverageNeeded > cap)
    warnings.push("Leverage needed (" + leverageNeeded.toFixed(1) + "x) exceeds the volatility cap (" +
      cap.toFixed(1) + "x): a normal 3-sigma day could liquidate before the stop. Post more margin or cut size.");
  if (riskPct > 2) warnings.push("Risking over 2% per trade: ten straight losses would cost ~" +
    (100 * (1 - Math.pow(1 - riskPct / 100, 10))).toFixed(0) + "% of the account.");
  if (o.dailyVol && stopPct / 100 < o.dailyVol)
    warnings.push("Stop is tighter than one typical day of movement (" + (o.dailyVol * 100).toFixed(1) +
      "% daily vol) — expect to be stopped by noise.");
  return { direction: dir > 0 ? "long" : "short", account, riskPct, entry, stopPct,
           riskUsd, stopPrice, positionUsd, units, margin,
           leverageNeeded, leverageCap: cap, warnings };
}
/* TP ladder at 1R/2R/3R, closing 40/30/30. */
function buildLadder(plan) {
  if (!plan || plan.error) return [];
  const dir = plan.direction === "short" ? -1 : 1;
  const legs = [{ name: "TP1 (1R)", r: 1, frac: 0.4 }, { name: "TP2 (2R)", r: 2, frac: 0.3 },
                { name: "TP3 (3R)", r: 3, frac: 0.3 }];
  const rows = legs.map(l => {
    const movePct = dir * l.r * plan.stopPct;
    const price = plan.entry * (1 + movePct / 100);
    const sizeUsd = plan.positionUsd * l.frac;
    const pnl = plan.riskUsd * l.r * l.frac;
    return { leg: l.name, price, movePct, frac: l.frac, sizeUsd,
             units: sizeUsd / plan.entry, pnl };
  });
  rows.push({ leg: "STOP (-1R)", price: plan.stopPrice,
              movePct: -dir * plan.stopPct, frac: 1,
              sizeUsd: plan.positionUsd, units: plan.units, pnl: -plan.riskUsd });
  return rows;
}
/* MA-crossover long/flat backtest on hourly prices, costs per switch. */
function backtestMA(prices, fast, slow, feeBps, slipBps) {
  prices = (prices || []).filter(p => p > 0);
  fast = Math.max(2, fast | 0); slow = Math.max(fast + 1, slow | 0);
  if (prices.length <= slow + 2) return { error: "Not enough price points for those windows." };
  const cost = ((+feeBps || 0) + (+slipBps || 0)) / 10000;
  const sma = (end, n) => { let s = 0; for (let i = end - n + 1; i <= end; i++) s += prices[i]; return s / n; };
  let equity = 1, peak = 1, maxDD = 0, inPos = false, entryPx = 0, trades = 0, wins = 0;
  for (let i = slow; i < prices.length; i++) {
    const signal = sma(i, fast) > sma(i, slow);
    if (signal && !inPos) { inPos = true; entryPx = prices[i]; equity *= (1 - cost); trades++; }
    else if (!signal && inPos) {
      const ret = prices[i] / entryPx - 1;
      equity *= (1 + ret) * (1 - cost); if (ret - cost > 0) wins++; inPos = false;
    } else if (inPos) { /* mark-to-market handled at exit / end */ }
    const marked = inPos ? equity * (prices[i] / entryPx) : equity;
    peak = Math.max(peak, marked); maxDD = Math.min(maxDD, marked / peak - 1);
  }
  if (inPos) { const ret = prices[prices.length - 1] / entryPx - 1;
    equity *= (1 + ret) * (1 - cost); if (ret - cost > 0) wins++; }
  return { trades, wins, winRate: trades ? wins / trades : 0,
           strategyReturn: equity - 1,
           buyHoldReturn: prices[prices.length - 1] / prices[slow] - 1,
           maxDrawdown: maxDD, points: prices.length, fast, slow, costBps: cost * 10000 };
}
function isSolanaAddress(s) {
  return typeof s === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s.trim());
}
function executionHint(tps) {
  if (tps === null || tps === undefined || isNaN(tps))
    return { level: "unknown", text: "Network stats unavailable — assume normal slippage and re-check before executing." };
  if (tps >= 2500) return { level: "busy", text: "Network is busy (" + Math.round(tps) +
    " TPS): widen slippage tolerance a little, split large orders, and expect priority fees to matter." };
  if (tps >= 1200) return { level: "normal", text: "Network looks normal (" + Math.round(tps) +
    " TPS): standard slippage settings should be fine for liquid pairs." };
  return { level: "quiet", text: "Network is quiet (" + Math.round(tps) +
    " TPS): execution conditions are calm; thin token liquidity, not congestion, is your main slippage risk." };
}
function fmtUsd(x, digits) {
  if (x === null || x === undefined || isNaN(x)) return "—";
  const d = digits !== undefined ? digits : (Math.abs(x) >= 1000 ? 0 : Math.abs(x) >= 1 ? 2 : 6);
  return "$" + Number(x).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
}
function fmtPct(x, digits) {
  if (x === null || x === undefined || isNaN(x)) return "—";
  return (x >= 0 ? "+" : "") + (x * 100).toFixed(digits !== undefined ? digits : 1) + "%";
}
function planMarkdown(token, plan, ladder, vol, mode) {
  const L = ["# SizeRight trade plan — " + (token ? token.symbol.toUpperCase() : "?") +
             " (" + plan.direction + ")",
    "_Data mode: " + mode + ". Market data: CoinGecko. Planning only, not financial advice._", "",
    "- Entry: " + fmtUsd(plan.entry) + " | Stop: " + fmtUsd(plan.stopPrice) +
      " (" + plan.stopPct.toFixed(1) + "% away)",
    "- Account " + fmtUsd(plan.account) + ", risk " + plan.riskPct + "% = " + fmtUsd(plan.riskUsd),
    "- Position: " + fmtUsd(plan.positionUsd) + " (" + plan.units.toLocaleString("en-US", {maximumFractionDigits: 4}) + " units)",
    "- Daily volatility (7d): " + (vol.daily * 100).toFixed(1) + "% | Leverage cap: " +
      plan.leverageCap.toFixed(1) + "x" +
      (plan.leverageNeeded ? " | Leverage needed: " + plan.leverageNeeded.toFixed(1) + "x" : ""),
    "", "| Leg | Price | Move | Size | P&L |", "|---|---|---|---|---|"];
  ladder.forEach(r => L.push("| " + r.leg + " | " + fmtUsd(r.price) + " | " +
    (r.movePct >= 0 ? "+" : "") + r.movePct.toFixed(1) + "% | " + fmtUsd(r.sizeUsd) +
    " | " + fmtUsd(r.pnl) + " |"));
  if (plan.warnings.length) { L.push("", "Warnings:"); plan.warnings.forEach(w => L.push("- " + w)); }
  return L.join("\n");
}

/* ---------- demo fallback data (clearly labelled in UI) ---------- */
function demoTokens() {
  const seeds = [["SOL","Solana",172.4,0.018],["JUP","Jupiter",0.62,0.031],["RAY","Raydium",1.84,0.042],
    ["BONK","Bonk",0.000021,0.065],["WIF","dogwifhat",1.12,0.058],["PYTH","Pyth Network",0.14,0.036],
    ["JTO","Jito",2.31,0.039],["ORCA","Orca",2.05,0.044]];
  return seeds.map(function (s, idx) {
    let p = s[2] * 0.94; const spark = [];
    let x = 12345 + idx * 777;
    const rnd = () => { x = (x * 1103515245 + 12345) % 2147483648; return x / 2147483648; };
    for (let i = 0; i < 168; i++) { p *= Math.exp((rnd() - 0.485) * s[3] * 2); spark.push(p); }
    return { id: "demo-" + s[0].toLowerCase(), symbol: s[0].toLowerCase(), name: s[1],
      current_price: spark[spark.length - 1], market_cap: (8 - idx) * 1.2e9,
      total_volume: (8 - idx) * 9e7, price_change_percentage_24h: (rnd() - 0.45) * 12,
      sparkline_in_7d: { price: spark }, demo: true };
  });
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { logReturns, stdev, volatility, leverageCap, suggestedStopPct,
    sizePosition, buildLadder, backtestMA, isSolanaAddress, executionHint,
    fmtUsd, fmtPct, planMarkdown, demoTokens };
}

/* ---------- browser app ---------- */
if (typeof document !== "undefined") {
  const $ = id => document.getElementById(id);
  const CACHE_KEY = "sizeright_markets_v1", KEY_KEY = "sizeright_cg_demo_key";
  let tokens = [], selected = null, mode = "loading", lastPlan = null, lastLadder = [];

  function setBadge(m, when) {
    mode = m;
    const b = $("dataBadge");
    b.textContent = m === "live" ? "● LIVE · COINGECKO" : m === "cached" ? "● CACHED · COINGECKO"
      : m === "demo" ? "● DEMO DATA" : "LOADING";
    b.className = "badge badge-" + (m === "live" ? "live" : m === "cached" ? "cached" : "demo");
    $("updatedAt").textContent = when ? new Date(when).toLocaleTimeString() : "";
  }
  async function fetchMarkets(force) {
    try {
      const cached = JSON.parse(localStorage.getItem(CACHE_KEY) || "null");
      if (!force && cached && Date.now() - cached.at < 5 * 60 * 1000 && cached.data.length) {
        tokens = cached.data; setBadge("cached", cached.at); return;
      }
      const headers = {};
      const key = localStorage.getItem(KEY_KEY);
      if (key) headers["x-cg-demo-api-key"] = key;
      const url = "https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd" +
        "&category=solana-ecosystem&order=market_cap_desc&per_page=50&page=1" +
        "&sparkline=true&price_change_percentage=24h";
      const res = await fetch(url, { headers });
      if (!res.ok) throw new Error("CoinGecko " + res.status);
      const data = await res.json();
      if (!Array.isArray(data) || !data.length) throw new Error("empty");
      tokens = data;
      localStorage.setItem(CACHE_KEY, JSON.stringify({ at: Date.now(), data }));
      setBadge("live", Date.now());
    } catch (e) {
      try {
        const cached = JSON.parse(localStorage.getItem(CACHE_KEY) || "null");
        if (cached && cached.data.length) { tokens = cached.data; setBadge("cached", cached.at); return; }
      } catch (_) {}
      tokens = demoTokens(); setBadge("demo", Date.now());
    }
  }
  function sparkOf(t) { return (t.sparkline_in_7d && t.sparkline_in_7d.price) || []; }
  function renderList() {
    const q = ($("tokenSearch").value || "").toLowerCase();
    const list = $("tokenList"); list.innerHTML = "";
    tokens.filter(t => !q || t.symbol.toLowerCase().includes(q) || t.name.toLowerCase().includes(q))
      .forEach(t => {
        const v = volatility(sparkOf(t));
        const btn = document.createElement("button");
        btn.type = "button"; btn.className = "token-row" + (selected && selected.id === t.id ? " active" : "");
        btn.setAttribute("role", "option");
        btn.innerHTML = "<span class='sym'>" + t.symbol.toUpperCase() + "</span>" +
          "<span class='px'>" + fmtUsd(t.current_price) + "</span>" +
          "<span class='nm'>" + t.name + "</span>" +
          "<span class='vol'>vol " + (v.daily * 100).toFixed(1) + "%/d</span>";
        btn.onclick = () => selectToken(t);
        list.appendChild(btn);
      });
    if (!list.children.length) list.innerHTML = "<p class='hint'>No tokens match.</p>";
  }
  function drawSpark(prices) {
    const c = $("sparkCanvas"), ctx = c.getContext("2d");
    const W = c.width, H = c.height; ctx.clearRect(0, 0, W, H);
    if (!prices.length) return;
    const min = Math.min.apply(null, prices), max = Math.max.apply(null, prices);
    const pad = (max - min) * 0.08 || max * 0.01;
    const X = i => 8 + i * (W - 16) / (prices.length - 1);
    const Y = p => H - 14 - (p - min + pad) * (H - 28) / (max - min + 2 * pad);
    ctx.strokeStyle = "#3d2f24"; ctx.lineWidth = 1;
    [0.25, 0.5, 0.75].forEach(f => { ctx.beginPath(); ctx.moveTo(0, H * f); ctx.lineTo(W, H * f); ctx.stroke(); });
    const up = prices[prices.length - 1] >= prices[0];
    ctx.strokeStyle = up ? "#7ee08a" : "#ff5d5d"; ctx.lineWidth = 2.2; ctx.beginPath();
    prices.forEach((p, i) => i ? ctx.lineTo(X(i), Y(p)) : ctx.moveTo(X(i), Y(p)));
    ctx.stroke();
    ctx.fillStyle = "#b8a58e"; ctx.font = "12px monospace";
    ctx.fillText("7d high " + fmtUsd(max), 10, 18);
    ctx.fillText("7d low " + fmtUsd(min), 10, H - 18);
  }
  function stat(label, value) {
    return "<div class='stat'><span>" + label + "</span><strong>" + value + "</strong></div>";
  }
  function selectToken(t) {
    selected = t; renderList();
    const v = volatility(sparkOf(t));
    $("tokenTitle").textContent = t.name + " (" + t.symbol.toUpperCase() + ")" + (t.demo ? " — demo" : "");
    const chg = t.price_change_percentage_24h;
    $("tokenChange").textContent = chg === null || chg === undefined ? "" :
      (chg >= 0 ? "▲ " : "▼ ") + chg.toFixed(2) + "% 24h";
    $("tokenChange").className = "chg " + (chg >= 0 ? "up" : "down");
    $("tokenPrice").textContent = fmtUsd(t.current_price);
    $("tokenMeta").textContent = "mcap " + fmtUsd(t.market_cap) + " · 24h vol " + fmtUsd(t.total_volume);
    drawSpark(sparkOf(t));
    $("volStats").innerHTML =
      stat("Daily volatility", (v.daily * 100).toFixed(1) + "%") +
      stat("Annualised vol", (v.annualised * 100).toFixed(0) + "%") +
      stat("Worst hour (7d)", fmtPct(v.worstHour)) +
      stat("Max drawdown (7d)", fmtPct(v.maxDrawdown7d)) +
      stat("Suggested stop", suggestedStopPct(v.daily).toFixed(1) + "%") +
      stat("Leverage cap", leverageCap(v.daily).toFixed(1) + "x");
    $("volNote").textContent = "Volatility = stdev of hourly log returns from the CoinGecko 7-day " +
      "sparkline (" + v.points + " points), scaled to a day. Suggested stop = 1.5 × daily vol. " +
      "Leverage cap keeps a 3-sigma day away from liquidation. Estimates, not guarantees.";
    if (!$("entry").value || $("entry").dataset.auto === "1") {
      $("entry").value = t.current_price; $("entry").dataset.auto = "1";
    }
    runBacktest(); calculate();
  }
  function runBacktest() {
    if (!selected) return;
    const r = backtestMA(sparkOf(selected), +$("btFast").value, +$("btSlow").value,
                         +$("btFee").value, +$("btSlip").value);
    $("btStats").innerHTML = r.error ? "<p class='note'>" + r.error + "</p>" :
      stat("Strategy", fmtPct(r.strategyReturn)) + stat("Buy & hold", fmtPct(r.buyHoldReturn)) +
      stat("Trades", r.trades) + stat("Win rate", (r.winRate * 100).toFixed(0) + "%") +
      stat("Max drawdown", fmtPct(r.maxDrawdown)) +
      stat("Cost / switch", r.costBps.toFixed(0) + " bps");
  }
  function calculate() {
    if (!selected) return;
    const v = volatility(sparkOf(selected));
    const plan = sizePosition({ direction: $("direction").value, account: $("account").value,
      riskPct: $("riskPct").value, entry: $("entry").value, stopPct: $("stopPct").value,
      margin: $("margin").value, dailyVol: v.daily });
    lastPlan = plan;
    if (plan.error) { $("sizeOut").innerHTML = "<p class='warn'>" + plan.error + "</p>"; return; }
    const row = (k, val, cls) => "<div class='row'><span>" + k + "</span><strong class='" +
      (cls || "") + "'>" + val + "</strong></div>";
    $("sizeOut").innerHTML =
      row("Risk budget", fmtUsd(plan.riskUsd)) +
      row("Stop price", fmtUsd(plan.stopPrice)) +
      row("Position size", fmtUsd(plan.positionUsd)) +
      row("Units", plan.units.toLocaleString("en-US", { maximumFractionDigits: 4 }) + " " +
          selected.symbol.toUpperCase()) +
      row("Position / account", (plan.positionUsd / plan.account).toFixed(2) + "x") +
      (plan.leverageNeeded ? row("Leverage needed", plan.leverageNeeded.toFixed(1) + "x",
          plan.leverageNeeded > plan.leverageCap ? "warn" : "ok") : "") +
      row("Volatility leverage cap", plan.leverageCap.toFixed(1) + "x") +
      plan.warnings.map(w => "<p class='warn'>⚠ " + w + "</p>").join("");
    lastLadder = buildLadder(plan);
    $("ladderTable").querySelector("tbody").innerHTML = lastLadder.map(r =>
      "<tr><td>" + r.leg + "</td><td>" + fmtUsd(r.price) + "</td><td>" +
      (r.movePct >= 0 ? "+" : "") + r.movePct.toFixed(1) + "%</td><td>" + fmtUsd(r.sizeUsd) +
      "</td><td class='" + (r.pnl >= 0 ? "up" : "down") + "'>" + fmtUsd(r.pnl) + "</td></tr>").join("");
  }
  async function rpc(method, params) {
    const res = await fetch("https://api.mainnet-beta.solana.com", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: params || [] }) });
    const j = await res.json();
    if (j.error) throw new Error(j.error.message || "RPC error");
    return j.result;
  }
  async function loadNetwork() {
    try {
      const [samples, epoch] = await Promise.all([
        rpc("getRecentPerformanceSamples", [4]), rpc("getEpochInfo")]);
      let tps = null;
      if (samples && samples.length) {
        const tx = samples.reduce((a, s) => a + s.numTransactions, 0);
        const secs = samples.reduce((a, s) => a + s.samplePeriodSecs, 0);
        tps = secs ? tx / secs : null;
      }
      $("netStats").innerHTML =
        stat("Throughput", tps ? Math.round(tps).toLocaleString() + " TPS" : "—") +
        stat("Slot", epoch.slot.toLocaleString()) +
        stat("Epoch", epoch.epoch) +
        stat("Epoch progress", (100 * epoch.slotIndex / epoch.slotsInEpoch).toFixed(1) + "%");
      $("execHint").textContent = executionHint(tps).text;
    } catch (e) {
      $("netStats").innerHTML = stat("Network", "unavailable");
      $("execHint").textContent = executionHint(null).text;
    }
  }
  async function checkWallet() {
    const addr = $("walletAddr").value.trim();
    if (!isSolanaAddress(addr)) { $("walletOut").textContent = "That does not look like a Solana address (base58, 32–44 chars)."; return; }
    $("walletOut").textContent = "Checking…";
    try {
      const r = await rpc("getBalance", [addr]);
      const sol = r.value / 1e9;
      const solToken = tokens.find(t => t.symbol === "sol");
      $("walletOut").textContent = "Balance: " + sol.toFixed(4) + " SOL" +
        (solToken ? " (≈ " + fmtUsd(sol * solToken.current_price) + " at CoinGecko price)" : "") +
        ". Read-only check — nothing was signed.";
    } catch (e) { $("walletOut").textContent = "RPC check failed: " + e.message; }
  }
  document.addEventListener("DOMContentLoaded", async () => {
    $("demoKey").value = localStorage.getItem(KEY_KEY) || "";
    $("saveKeyBtn").onclick = () => {
      const k = $("demoKey").value.trim();
      if (k) localStorage.setItem(KEY_KEY, k); else localStorage.removeItem(KEY_KEY);
      fetchMarkets(true).then(() => { renderList(); if (tokens[0]) selectToken(tokens[0]); });
    };
    $("refreshBtn").onclick = () => fetchMarkets(true).then(() => {
      renderList(); if (selected) selectToken(tokens.find(t => t.id === selected.id) || tokens[0]); });
    $("tokenSearch").oninput = renderList;
    $("sizeForm").onsubmit = e => { e.preventDefault(); calculate(); };
    ["direction","account","riskPct","entry","stopPct","margin"].forEach(id =>
      $(id).addEventListener("input", () => { if (id === "entry") $("entry").dataset.auto = "0"; calculate(); }));
    $("volStopBtn").onclick = () => {
      if (!selected) return;
      $("stopPct").value = suggestedStopPct(volatility(sparkOf(selected)).daily).toFixed(1);
      calculate();
    };
    $("btRun").onclick = runBacktest;
    $("walletBtn").onclick = checkWallet;
    $("copyPlanBtn").onclick = async () => {
      if (!lastPlan || lastPlan.error) { $("copyOut").textContent = "Calculate a plan first."; return; }
      const md = planMarkdown(selected, lastPlan, lastLadder, volatility(sparkOf(selected)), mode);
      try { await navigator.clipboard.writeText(md); $("copyOut").textContent = "Plan copied as Markdown."; }
      catch (e) { $("copyOut").textContent = md; }
    };
    await fetchMarkets(false);
    renderList();
    if (tokens.length) selectToken(tokens.find(t => t.symbol === "sol") || tokens[0]);
    loadNetwork();
  });
}
