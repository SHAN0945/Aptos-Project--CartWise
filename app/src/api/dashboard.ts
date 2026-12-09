/**
 * GET /dashboard: an optional page over the public API, for trying the engine by hand.
 * One self-contained HTML document, no build step and no dependencies. It calls only the
 * endpoints in the README, so everything it shows is also a curl call away. All values from
 * the API are written with textContent, never as HTML.
 */
export const exampleRules = [
  { id: "SHIRT40", type: "percent_off", target: { skus: ["shirt"] }, percent: 40 },
  { id: "CAP-FREE", type: "buy_x_get_y", buy: { target: { skus: ["shirt"] }, qty: 2 }, get: { target: { skus: ["cap"] }, qty: 1 } },
  { id: "WELCOME", type: "spend_threshold", minSubtotal: 3000, amount: 500, oncePerCustomerDays: 30 },
];
export const exampleCart = {
  lines: [
    { sku: "shirt", category: "tops", unitPrice: 2000, qty: 2 },
    { sku: "cap", category: "hats", unitPrice: 1000, qty: 1 },
  ],
};

export const dashboardHtml = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Pricing engine</title>
<style>
  :root { --ink: #1d232b; --muted: #5d6874; --line: #dde2e7; --bg: #f6f7f9; --ok: #1f7a4d; --bad: #b3261e; --accent: #2557a7; }
  * { box-sizing: border-box; }
  body { margin: 0; font: 14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; color: var(--ink); background: var(--bg); }
  header { padding: 16px 24px; background: #fff; border-bottom: 1px solid var(--line); }
  header h1 { margin: 0; font-size: 18px; }
  header p { margin: 2px 0 0; color: var(--muted); }
  main { display: grid; grid-template-columns: repeat(auto-fit, minmax(440px, 1fr)); gap: 16px; padding: 16px 24px; }
  section { background: #fff; border: 1px solid var(--line); border-radius: 6px; padding: 14px 16px; min-width: 0; }
  h2 { margin: 0 0 10px; font-size: 15px; }
  h3 { margin: 14px 0 6px; font-size: 13px; color: var(--muted); font-weight: 600; }
  textarea, input { width: 100%; font: 12px/1.4 ui-monospace, Consolas, monospace; border: 1px solid var(--line); border-radius: 4px; padding: 8px; }
  textarea { min-height: 240px; resize: vertical; }
  button { font: inherit; padding: 6px 12px; margin: 8px 6px 0 0; border: 1px solid var(--accent); background: var(--accent); color: #fff; border-radius: 4px; cursor: pointer; }
  button.secondary { background: #fff; color: var(--accent); }
  button:disabled { opacity: .5; cursor: default; }
  table { border-collapse: collapse; width: 100%; margin-top: 4px; }
  th, td { text-align: left; padding: 4px 6px; border-bottom: 1px solid var(--line); vertical-align: top; }
  th { color: var(--muted); font-weight: 600; font-size: 12px; }
  td.n, th.n { text-align: right; font-variant-numeric: tabular-nums; }
  .stats { display: flex; gap: 24px; flex-wrap: wrap; }
  .stat b { display: block; font-size: 20px; font-variant-numeric: tabular-nums; }
  .stat span { color: var(--muted); font-size: 12px; }
  .msg { margin-top: 8px; white-space: pre-wrap; font-size: 12px; }
  .ok { color: var(--ok); } .bad { color: var(--bad); }
  .wide { grid-column: 1 / -1; }
  label { display: block; margin: 8px 0 4px; color: var(--muted); font-size: 12px; }
</style>
</head>
<body>
<header>
  <h1>Pricing engine</h1>
  <p>An optional view over the API. Amounts are minor units (2000 = 20.00). Nothing here is needed to run or test the service.</p>
</header>
<main>
  <section class="wide">
    <h2>Live status</h2>
    <div class="stats" id="status"></div>
    <table id="replicas"></table>
  </section>

  <section>
    <h2>Rule set</h2>
    <label for="rules">Rules (JSON array). Publish makes them the next version; Simulate prices recent orders under them without publishing.</label>
    <textarea id="rules"></textarea>
    <button id="publish">Publish</button>
    <button id="loadRules" class="secondary">Load live version</button>
    <button id="simulate" class="secondary">Simulate last 7 days</button>
    <div class="msg" id="rulesMsg"></div>
    <div id="simOut"></div>
  </section>

  <section>
    <h2>Quote a cart</h2>
    <label for="customer">Customer id (optional; needed for once-per-customer and nth-visit rules)</label>
    <input id="customer" value="alice">
    <label for="cart">Cart (JSON)</label>
    <textarea id="cart"></textarea>
    <button id="quote">Quote</button>
    <button id="replay" class="secondary" disabled>Replay</button>
    <button id="checkout" class="secondary" disabled>Check out</button>
    <div class="msg" id="quoteMsg"></div>
    <div id="quoteOut"></div>
  </section>
</main>
<script>
const $ = (id) => document.getElementById(id);
const money = (v) => (v / 100).toFixed(2);
let lastQuote = null;

function el(tag, text, cls) {
  const e = document.createElement(tag);
  if (text !== undefined) e.textContent = String(text);
  if (cls) e.className = cls;
  return e;
}
function table(head, rows, numeric = []) {
  const t = el("table");
  const tr = el("tr");
  head.forEach((h, i) => tr.append(el("th", h, numeric.includes(i) ? "n" : "")));
  t.append(tr);
  for (const r of rows) {
    const row = el("tr");
    r.forEach((c, i) => row.append(el("td", c, numeric.includes(i) ? "n" : "")));
    t.append(row);
  }
  return t;
}
function say(id, text, ok) {
  const m = $(id);
  m.textContent = text;
  m.className = "msg " + (ok ? "ok" : "bad");
}
async function api(method, path, body) {
  const res = await fetch(path, { method, headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const detail = json.issues ? json.issues.map((i) => (i.path ? i.path + ": " : "") + i.message).join("\\n") : json.message || "";
    throw new Error(res.status + " " + (json.error || "error") + (detail ? "\\n" + detail : ""));
  }
  return json;
}
function parse(id) {
  try { return JSON.parse($(id).value); } catch (e) { throw new Error("Not valid JSON: " + e.message); }
}

async function refreshStatus() {
  const box = $("status");
  try {
    const live = await api("GET", "/rule-sets/current").catch(() => null);
    // nginx alternates between replicas, so a few calls reach each of them.
    const seen = new Map();
    for (let i = 0; i < 6; i++) {
      const m = await api("GET", "/metrics");
      seen.set(m.replica, m.pricing);
    }
    box.replaceChildren();
    const stat = (v, label) => { const d = el("div", undefined, "stat"); d.append(el("b", v), el("span", label)); box.append(d); };
    stat(live ? "v" + live.version : "none", "live rule-set version");
    stat(live ? live.rules.length : 0, "rules in it");
    stat(seen.size, "replicas answering");
    $("replicas").replaceChildren(...table(
      ["Replica", "Pricing threads", "Quotes priced", "Mean engine ms", "Queued now", "Refused (overload)"],
      [...seen].sort().map(([r, p]) => [r, p.workers ?? "-", p.jobs ?? "-", p.jobs ? (p.engineMs / p.jobs).toFixed(1) : "-", p.queued ?? "-", p.refused ?? "-"]),
      [1, 2, 3, 4, 5],
    ).childNodes);
  } catch (e) {
    box.replaceChildren(el("span", "Service not reachable: " + e.message, "bad"));
  }
}

$("publish").onclick = async () => {
  try {
    const r = await api("POST", "/rule-sets", { rules: parse("rules") });
    say("rulesMsg", "Published version " + r.version + ". New quotes use it; older quotes still replay under their own version.", true);
    refreshStatus();
  } catch (e) { say("rulesMsg", e.message, false); }
};
$("loadRules").onclick = async () => {
  try {
    const r = await api("GET", "/rule-sets/current");
    $("rules").value = JSON.stringify(r.rules, null, 2);
    say("rulesMsg", "Loaded version " + r.version + ".", true);
  } catch (e) { say("rulesMsg", e.message, false); }
};
$("simulate").onclick = async () => {
  const out = $("simOut");
  out.replaceChildren();
  try {
    const s = await api("POST", "/simulations", { rules: parse("rules") });
    say("rulesMsg", s.orders + (s.orders === 1 ? " order" : " orders") + " from the last 7 days repriced under this draft" + (s.truncated ? " (window truncated)" : "") + ". Nothing was published.", true);
    out.append(table(["", "Total"], [["Actually paid", money(s.actualTotal)], ["Under the draft", money(s.draftTotal)], ["Difference", money(s.difference)]], [1]));
    if (s.rules.length) {
      out.append(el("h3", "Draft rules that would apply"));
      out.append(table(["Rule", "Orders", "Saving"], s.rules.map((r) => [r.rule, r.orders, money(r.saving)]), [1, 2]));
    }
  } catch (e) { say("rulesMsg", e.message, false); }
};

function showPrice(q, heading) {
  const out = $("quoteOut");
  out.replaceChildren();
  out.append(el("h3", heading));
  out.append(table(["Subtotal", "Discount", "Total", "Version"], [[money(q.subtotal), money(q.discount), money(q.total), "v" + q.version]], [0, 1, 2, 3]));
  out.append(el("h3", "Lines (discounts spread to the cent; they add up exactly)"));
  out.append(table(["Line", "Sku", "Qty", "Gross", "Item disc.", "Order disc.", "Net"],
    q.lines.map((l) => [l.line, l.sku, l.qty, money(l.gross), money(l.itemDiscount), money(l.orderDiscount), money(l.net)]), [0, 2, 3, 4, 5, 6]));
  out.append(el("h3", "Why this price: rules applied"));
  out.append(q.trace.applied.length
    ? table(["Rule", "Applies to", "Saving"], q.trace.applied.map((a) => [a.rule, a.scope === "order" ? "whole order" : a.units.join(", "), money(a.saving)]), [2])
    : el("div", "None."));
  out.append(el("h3", "Rules not applied, and why"));
  out.append(q.trace.rejected.length ? table(["Rule", "Reason"], q.trace.rejected.map((r) => [r.rule, r.reason])) : el("div", "None."));
  const s = q.trace.search;
  out.append(el("div", "Search: " + (s.complete ? "finished, so this is the proven best price" : "budget reached, best price found") +
    " (" + s.nodes + " nodes, " + s.passes + " greedy passes, " + s.parts + " part" + (s.parts === 1 ? "" : "s") + ").", "msg"));
}

$("quote").onclick = async () => {
  try {
    const customerId = $("customer").value.trim();
    const q = await api("POST", "/quotes", { cart: parse("cart"), ...(customerId ? { customerId } : {}) });
    lastQuote = q;
    $("replay").disabled = $("checkout").disabled = false;
    say("quoteMsg", "Quote " + q.quoteId + ", valid until " + new Date(q.expiresAt).toLocaleTimeString() + ". Quoting reserves nothing.", true);
    showPrice(q, "Quote");
  } catch (e) { say("quoteMsg", e.message, false); }
};
$("replay").onclick = async () => {
  try {
    const r = await api("GET", "/quotes/" + lastQuote.quoteId + "/replay");
    say("quoteMsg", r.matches ? "Replayed under version " + r.version + ": identical total and trace." : "Replay differs from the stored quote.", r.matches);
  } catch (e) { say("quoteMsg", e.message, false); }
};
$("checkout").onclick = async () => {
  try {
    const o = await api("POST", "/orders", { quoteId: lastQuote.quoteId });
    say("quoteMsg", "Order " + o.orderId + " placed at " + money(o.total) +
      (o.repriced ? ". Repriced: the customer's state changed since the quote (quoted " + money(o.quotedTotal) + "); see the trace." : ". Checking out the same quote again returns this same order."), true);
    showPrice(o, "Order");
  } catch (e) { say("quoteMsg", e.message, false); }
};

$("rules").value = ${JSON.stringify(JSON.stringify(exampleRules, null, 2))};
$("cart").value = ${JSON.stringify(JSON.stringify(exampleCart, null, 2))};
refreshStatus();
setInterval(refreshStatus, 5000);
</script>
</body>
</html>
`;
