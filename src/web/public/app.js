import { mountField } from "/bg.js";

const view = document.getElementById("view");
let status = null;

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const usd = (units) => {
  const s = (Number(units) / 1e6).toFixed(6).replace(/0+$/, "");
  const [whole, frac = ""] = s.split(".");
  return `$${whole}.${frac.padEnd(2, "0")}`;
};
const plural = (n, word) => `${n} ${word}${Number(n) === 1 ? "" : "s"}`;
const short = (h) => (h ? `${h.slice(0, 8)}…${h.slice(-6)}` : "");
const tx = (h) => (h ? `<a class="mono" href="${status.chain.explorer}/tx/${h}" target="_blank" rel="noopener">${short(h)}</a>` : '<span class="small">none</span>');
const addr = (a) => `<a class="mono" href="${status.chain.explorer}/address/${a}" target="_blank" rel="noopener">${short(a)}</a>`;
const when = (iso) => new Date(iso).toLocaleString();

async function api(path, opts, retried = false) {
  const headers = { "content-type": "application/json" };
  const token = sessionStorage.getItem("operatorToken");
  if (opts && token) headers["x-operator-token"] = token;
  const res = await fetch(path, opts && { method: "POST", headers, body: JSON.stringify(opts.body ?? {}) });
  const body = await res.json().catch(() => ({}));
  if (res.status === 401 && opts && !retried) {
    const given = window.prompt("Operator token (moving money needs the operator):");
    if (given) {
      sessionStorage.setItem("operatorToken", given.trim());
      return api(path, opts, true);
    }
  }
  if (!res.ok) throw Object.assign(new Error(body.error || `request failed (${res.status})`), { status: res.status, body });
  return body;
}

const tokenAmount = (raw, t) => {
  const s = (Number(raw) / 10 ** t.decimals).toFixed(t.decimals).replace(/0+$/, "").replace(/\.$/, "");
  return `${s} ${t.symbol}`;
};
const STATE_TEXT = {
  review: "waiting for approval",
  expired: "quote ran out, nothing signed",
  signing: "signing",
  signed: "signed, waiting for submit",
  submitting: "submitting",
  submitted: "submitted to the gateway",
  stale: "signed but not executed; watched until the signature can no longer be used",
  included: "transfer is in a block",
  reported: "reported on the ledger, waiting for the publisher",
  confirmed: "confirmed by publisher",
  disputed: "disputed",
  dismissed: "dismissed",
  failed: "no payment happened",
};
const stateTag = (st) => `<span class="tag ${st === "confirmed" ? "ok" : st === "disputed" || st === "failed" ? "no" : "wait"}">${STATE_TEXT[st] ?? st}</span>`;

// The three checks a citation must pass: a short label for the margin, the full wording as a tooltip.
const CHECKS = [
  ["proofOk", "On-chain", "in the content registered on-chain"],
  ["quoteOk", "Verbatim", "quoted word for word"],
  ["supportOk", "Supports", "supports the sentence"],
];
const checkLine = (c) =>
  `<span class="checkline">${CHECKS.map(([k, label, full]) => `<span class="${c[k] ? "ok" : "no"}" title="${full}">${c[k] ? "✓" : "✗"} ${label}</span>`).join("")}</span>`;
const modeText = (a) => (a.mode === "llm" ? `written by ${esc(a.model)}` : a.note ? esc(a.note) : "no model key configured: the answer quotes passages directly");
const answerTotal = (a) => a.total ?? String(a.charges.reduce((s, c) => s + BigInt(c.amount), 0n));

/** The answer with its footnotes in the margin, each next to the sentence it supports. */
function answerHtml(a, { full = false } = {}) {
  const recorded = new Set(a.charges.filter((c) => c.recordTx).map((c) => c.sourceId)); // sources whose citations are on the ledger
  const price = new Map(a.charges.map((c) => [c.sourceId, c.pricePerCitation]));
  let n = 0;
  const lines = a.sentences
    .map((s, i) => {
      const cites = a.citations.filter((c) => c.sentence === i).map((c) => ({ c, n: ++n }));
      const marks = cites.map((x) => `<sup><a href="#note-${x.n}">${x.n}</a></sup>`).join("");
      const notes = cites
        .map(({ c, n }) => {
          const paid = c.billable && recorded.has(c.sourceId);
          const fee = c.billable ? (paid ? usd(price.get(c.sourceId)) : "recording failed") : "not charged";
          return `<div class="note${paid ? "" : " unpaid"}" id="note-${n}">
            <div class="note-head"><span class="n">${n}</span><a class="src" href="${esc(c.url)}" target="_blank" rel="noopener">${esc(c.publisher)}</a><span class="fee">${fee}</span></div>
            <div class="quote">${esc(c.quote)}</div>
            <div class="note-meta">${checkLine(c)}<span>#${c.index}</span></div>
          </div>`;
        })
        .join("");
      return `<div class="line"><p class="sentence">${esc(s.text)}${marks}</p><aside class="margin">${notes}</aside></div>`;
    })
    .join("");
  // sentences the model wrote that were not published: the reason, and how the checks of their citations went.
  // A left-out sentence is shown only when it carries none of a publisher's wording.
  const leftOut = (a.leftOut ?? []).length
    ? `<div class="leftout"><div class="leftout-head">Left out of the answer (${plural(a.leftOut.length, "sentence")}): the agent does not publish a sentence it would not be paying for.</div>${a.leftOut
        .map(
          (l) => `<div class="leftout-item"><div>${l.text ? `<s>${esc(l.text)}</s>` : "(sentence not shown: it carries a publisher's wording)"}</div><div class="small">Reason: ${esc(l.reason)}.</div>${(l.citations ?? [])
            .map((c) => `<div class="note-meta"><span>${esc(c.publisher)} #${c.index}</span>${checkLine(c)}</div>`)
            .join("")}</div>`,
        )
        .join("")}</div>`
    : "";
  const charges = a.charges.length
    ? `<div class="table-scroll"><table class="charges"><thead><tr><th>Owed for this answer</th><th class="num">Citations</th><th class="num">Price</th><th class="num">Amount</th><th>Recorded on HSK Chain</th></tr></thead><tbody>
        ${a.charges.map((c) => `<tr><td>${esc(c.publisher)}</td><td class="num">${c.count}</td><td class="num">${usd(c.pricePerCitation)}</td><td class="num">${usd(c.amount)}</td><td>${c.recordTx ? tx(c.recordTx) : `<span class="tag no">failed</span> <span class="small">${esc(c.error)}</span>`}</td></tr>`).join("")}
      </tbody></table></div>`
    : `<p class="msg">No citation passed all three checks, so this answer owes nothing.</p>`;
  return `<div class="card answer">
      ${full ? "" : `<p class="q">${esc(a.question)}</p>`}
      <div class="lines">${lines}</div>
      ${leftOut}
      ${charges}
      ${full ? "" : `<p class="answer-foot">${when(a.createdAt)} · ${modeText(a)} · <a href="#/a/${a.id}">receipt</a></p>`}
    </div>`;
}

/** Where this answer is in the flow: cited, checked, recorded on the ledger, paid to the publishers. */
function flowHtml(a, ledger) {
  const cited = a.citations.length;
  const passed = a.citations.filter((c) => c.proofOk && c.quoteOk && c.supportOk).length;
  const failed = a.charges.filter((c) => !c.recordTx);
  const rows = ledger.filter((r) => a.charges.some((c) => c.sourceId === r.sourceId));
  const open = rows.filter((r) => BigInt(r.outstanding ?? r.tab.due) > 0n);
  const step = (state, label, value, sub = "") => `<li class="step ${state}"><span class="step-label">${label}</span><span class="step-value">${value}</span>${sub ? `<span class="step-sub">${sub}</span>` : ""}</li>`;
  return `<ol class="flow">
    ${step(cited ? "done" : "idle", "Cited", plural(cited, "citation"))}
    ${step(!cited ? "idle" : passed === cited ? "done" : passed ? "part" : "fail", "Checked", `${passed} of ${cited} passed`)}
    ${step(!a.charges.length ? "idle" : failed.length ? "fail" : "done", "Recorded on HSK Chain", !a.charges.length ? "nothing to record" : failed.length ? `${failed.length} failed` : a.charges.map((c) => `<span class="hash">${tx(c.recordTx)}</span>`).join(""))}
    ${step(!a.charges.length ? "idle" : !rows.length ? "idle" : open.length ? "part" : "done", "Paid through HSP", !a.charges.length ? "nothing owed" : !rows.length ? "unknown" : open.length ? "awaiting payment" : "publisher tab settled", open.map((r) => esc(r.name)).join(", "))}
  </ol>`;
}

// Explorers for the chains a payment can settle on other than the ledger's chain.
const EXPLORERS = { 11155111: "https://sepolia.etherscan.io", 84532: "https://sepolia.basescan.org", 133: "https://testnet-explorer.hskchain.net", 177: "https://hashkey.blockscout.com" };
function otherChainTx(chainId, hash) {
  if (!hash) return "";
  const base = EXPLORERS[chainId];
  return base ? `<a class="mono" href="${base}/tx/${esc(hash)}" target="_blank" rel="noopener" title="chain ${chainId}">${short(hash)}</a>` : `<span class="mono small" title="chain ${chainId}">${short(hash)}</span>`;
}
// What the gateway itself last reported: its status, and whether it attributes the payment to our team name.
function gatewayLine(s) {
  if (!s.gateway) return "";
  const who = s.gateway.attributionVerified === true ? ` · attributed to ${esc(s.merchantName ?? "our team")}` : s.gateway.attributionVerified === false ? " · not attributed to our team name" : "";
  return `<div class="small">gateway: ${esc(s.gateway.status)}${who}${s.id ? ` · <a href="#/p/${esc(s.id)}">result</a>` : ""}</div>`;
}

function settlementsHtml(list) {
  if (!list.length) return "";
  return `<h2>History</h2><div class="card"><table class="settlements"><thead><tr><th>Publisher</th><th class="num">Amount</th><th>HSP payment</th><th>Transfer</th><th>Report</th><th>Confirmation</th></tr></thead><tbody>
    ${list.map((s) => `<tr><td>${esc(s.publisher)}<div class="small">${when(s.createdAt)}${s.hspMode === "sim" ? " · simulator" : ""}</div></td><td class="num">${usd(s.amount)}</td><td><span class="mono orderid" title="${esc(s.paymentRequestId ?? "")}">${esc(s.paymentRequestId ?? "")}</span>${gatewayLine(s)}</td><td>${s.settleChainId && s.settleChainId !== status.chain.id ? otherChainTx(s.settleChainId, s.settleTx) : tx(s.settleTx)}</td><td>${tx(s.reportTx)}</td><td>${s.confirmTx ? tx(s.confirmTx) : ""} ${stateTag(s.status)}${s.note ? `<div class="small">${esc(s.note)}</div>` : ""}</td></tr>`).join("")}
  </tbody></table></div>`;
}

// ---------------------------------------------------------------------------------------------
// Payment panel: what a person must see before anything is signed, and again before it is submitted.
// It opens from the right over the settlements page and follows the payment until it leaves the agent's hands.
const ACT_TEXT = {
  prepare: "Asking the publisher for its order, reading it back from the gateway, locking a quote…",
  approve: "Signing and handing the signature to the gateway…",
  submit: "Submitting…",
  resume: "Checking…",
};
const MOVING = ["signing", "submitting", "submitted", "included", "reported"]; // states the server advances by itself
const SIGNED = ["signed", "submitting", "submitted", "stale", "included", "reported", "confirmed", "disputed", "dismissed"];
const SUBMITTED = ["submitted", "stale", "included", "reported", "confirmed", "disputed", "dismissed"];
const panel = { intent: null, msg: "", err: false, poll: 0, tick: 0, onClose: null };
const quoteLeft = (i) => Math.max(0, Math.round((Date.parse(i.quoteExpiresAt) - Date.now()) / 1000));

function panelActions(i) {
  const left = `<span class="small" id="quote-left">quote valid for ${quoteLeft(i)}s</span>`;
  if (i.state === "review") return `<button data-act="approve">Approve and sign</button>${left}`;
  if (i.state === "signed") return `<button data-act="submit">Submit payment</button>${left}`;
  if (i.state === "disputed") return `<button class="plain" data-act="dismiss">Dismiss</button>`;
  if (i.state === "reported" && i.blocking)
    return `<button class="plain" data-act="resume">Check again</button><button class="plain" data-act="release" title="Let new payments to this publisher go ahead; this one stays watched until the publisher decides">Release</button>`;
  if (i.blocking) return `<button class="plain" data-act="resume">Check again</button>`;
  return `<button class="plain" data-close>Close</button>`;
}

function panelHtml(i) {
  const st = (done, current, failed) => (failed ? "fail" : done ? "done" : current ? "current" : "");
  const steps = [
    ["Prepared and checked", "done"],
    ["Approved and signed", st(SIGNED.includes(i.state), ["review", "signing"].includes(i.state), i.state === "expired" || (i.state === "failed" && !i.txHash))],
    ["Submitted to HSP", st(SUBMITTED.includes(i.state), ["signed", "submitting"].includes(i.state), i.state === "failed" && !!i.txHash)],
  ];
  const after = SUBMITTED.includes(i.state) || ["expired", "failed"].includes(i.state);
  return `<header class="panel-head">
      <div><div class="small">Payment to</div><h2 id="panel-title">${esc(i.publisher)}</h2></div>
      <button class="icon" data-close aria-label="Close">×</button>
    </header>
    <div class="panel-body">
      <div class="amount"><span class="amount-big">${tokenAmount(i.tokenTotalRaw, i.token)}</span><span class="small">on ${esc(i.token.network)} for a debt of ${usd(i.amount)}${i.hspMode === "sim" ? " · simulator" : ""}</span></div>
      <ol class="psteps">${steps.map(([label, s], k) => `<li class="${s}"><span class="dot">${s === "done" ? "✓" : s === "fail" ? "✗" : k + 1}</span>${label}</li>`).join("")}</ol>
      ${after ? `<p class="pstate">${stateTag(i.state)} <a href="#/p/${esc(i.id)}">payment result</a></p>` : ""}
      <dl class="kv">
        <dt>Recipient</dt><dd>${addr(i.payTo)} <span class="small">registered on the ledger</span></dd>
        <dt>Payer</dt><dd>${addr(i.payer)} <span class="small">this agent's wallet</span></dd>
        <dt>Amount to sign</dt><dd><span class="mono">${esc(i.tokenTotalRaw)}</span> <span class="small">base units</span></dd>
        <dt>HSP payment</dt><dd>${i.paymentRequestId ? `<span class="mono">${esc(i.paymentRequestId)}</span>` : '<span class="small">order id shown once the payment is reported</span>'}</dd>
        ${i.txHash ? `<dt>Transfer</dt><dd>${otherChainTx(i.token.chainId, i.txHash)}</dd>` : ""}
      </dl>
      <h3>Checks before signing</h3>
      <ul class="checklist">${i.checks
        .map((c) => `<li class="${c.ok === true ? "ok" : c.ok === false ? "no" : ""}"><span class="mark">${c.ok === true ? "✓" : c.ok === false ? "✗" : "–"}</span><div>${esc(c.label)}${c.detail ? `<div class="small">${esc(c.detail)}</div>` : ""}</div></li>`)
        .join("")}</ul>
      ${i.note ? `<p class="small">${esc(i.note)}</p>` : ""}
    </div>
    <footer class="panel-foot"><div class="panel-actions">${panelActions(i)}</div><p class="msg${panel.err ? " err" : ""}" id="panel-msg">${esc(panel.msg)}</p></footer>`;
}

function renderPanel() {
  const root = document.querySelector("#panel-root .panel"); // the shell stays; only its contents are redrawn
  const i = panel.intent;
  const focused = document.activeElement?.dataset?.act;
  const scroll = root.querySelector(".panel-body")?.scrollTop ?? 0;
  root.innerHTML = panelHtml(i);
  root.querySelector(".panel-body").scrollTop = scroll;
  root.querySelectorAll("[data-close]").forEach((el) => el.addEventListener("click", closePanel));
  root.querySelectorAll("[data-act]").forEach((btn) => btn.addEventListener("click", () => panelAct(btn)));
  (root.querySelector(focused ? `[data-act="${focused}"]` : ".panel-actions button") ?? root.querySelector(".icon"))?.focus({ preventScroll: true });
  clearTimeout(panel.poll);
  if (MOVING.includes(i.state) || i.state === "review" || i.state === "signed") panel.poll = setTimeout(reloadPanel, 3000);
}

async function reloadPanel() {
  if (!panel.intent) return;
  const before = panel.intent.state;
  const fresh = (await api("/api/settle/intents").catch(() => [])).find((x) => x.id === panel.intent.id);
  if (!panel.intent) return; // closed while loading
  if (fresh) panel.intent = fresh;
  renderPanel();
  if (fresh && fresh.state !== before) panel.onClose?.(); // the page behind follows the payment (owed, paid, history)
}

async function panelAct(btn) {
  const act = btn.dataset.act;
  btn.disabled = true;
  panel.err = false;
  panel.msg = ACT_TEXT[act] ?? "";
  document.getElementById("panel-msg").textContent = panel.msg;
  try {
    await api(`/api/settle/${act}`, { body: { id: panel.intent.id } });
    panel.msg = "";
  } catch (e) {
    panel.err = true;
    panel.msg = e.message;
  }
  await reloadPanel();
}

function openPanel(intent, onClose) {
  Object.assign(panel, { intent, msg: "", err: false, onClose });
  document.body.classList.add("panel-open");
  const root = document.getElementById("panel-root");
  root.innerHTML = '<div class="scrim"></div><aside class="panel" role="dialog" aria-modal="true" aria-labelledby="panel-title"></aside>';
  root.querySelector(".scrim").addEventListener("click", closePanel);
  renderPanel();
  clearInterval(panel.tick);
  panel.tick = setInterval(() => {
    const el = document.getElementById("quote-left");
    if (el && panel.intent) el.textContent = `quote valid for ${quoteLeft(panel.intent)}s`;
  }, 1000);
}

function closePanel() {
  if (!panel.intent) return;
  clearTimeout(panel.poll);
  clearInterval(panel.tick);
  panel.intent = null;
  document.getElementById("panel-root").innerHTML = "";
  document.body.classList.remove("panel-open");
  panel.onClose?.();
}
document.addEventListener("keydown", (e) => e.key === "Escape" && closePanel());
window.addEventListener("hashchange", () => panel.intent && closePanel());

// ---------------------------------------------------------------------------------------------
// Settlements page: how much is owed and paid, what is waiting for a person, and every payment so far.
const sum = (xs) => xs.reduce((s, x) => s + BigInt(x), 0n);
// Payments made through the real HSP gateway and confirmed by the publisher. Early test payments
// through the local simulator are on the ledger too, but are not counted here.
const hspPaid = (sets) => sets.filter((s) => s.hspMode === "real" && s.status === "confirmed");
const pct = (part, whole) => (whole > 0n ? Number((part * 10000n) / whole) / 100 : 0);

function tabBar(r) {
  const paid = BigInt(r.tab.paid), reported = BigInt(r.tab.reported), due = BigInt(r.tab.due);
  const total = paid + due;
  return `<div class="tabbar" title="${usd(paid)} paid${reported > 0n ? `, ${usd(reported)} reported` : ""}, ${usd(due - reported)} owed">
    <span class="seg paid" style="width:${pct(paid, total)}%"></span><span class="seg reported" style="width:${pct(reported, total)}%"></span>
  </div><div class="small">${usd(paid)} of ${usd(total)} paid</div>`;
}

async function settlementsView() {
  view.innerHTML = `<h1>Settlements</h1>
    <p class="lead">Paying takes three steps: the agent prepares and checks the payment, you approve and it signs, you submit and the HSP gateway executes.</p>
    <div id="settle-body"><p class="msg">Loading…</p></div>`;
  const load = async () => {
    const [rows, sets, intents] = await Promise.all([api("/api/ledger"), api("/api/settlements"), api("/api/settle/intents")]);
    const body = document.getElementById("settle-body");
    if (!body) return; // the view changed while loading
    const open = intents.filter((i) => i.state === "review" || i.state === "signed" || i.blocking);
    const busy = new Set(open.map((i) => i.sourceId));
    body.innerHTML = `<div class="stats">
        <div><span class="stat-label">Owed now</span><span class="stat-value">${usd(sum(rows.map((r) => r.outstanding)))}</span></div>
        <div><span class="stat-label">Paid through HSP</span><span class="stat-value">${usd(sum(hspPaid(sets).map((x) => x.amount)))}</span><span class="small">${plural(hspPaid(sets).length, "payment")}, confirmed by publishers</span></div>
        <div><span class="stat-label">Waiting for you</span><span class="stat-value">${open.length}</span></div>
      </div>
      ${open.length ? `<h2>Waiting for you</h2><div class="card list">${open.map((i) => `<div class="list-row"><div><div class="src">${esc(i.publisher)}</div><div class="small">${usd(i.amount)} · ${tokenAmount(i.tokenTotalRaw, i.token)}</div></div>${stateTag(i.state)}<button class="plain" data-open="${esc(i.id)}">Review</button></div>`).join("")}</div>` : ""}
      <h2>Publishers</h2>
      <div class="card"><table class="tabs"><thead><tr><th>Publisher</th><th class="num">Price</th><th class="num">Citations</th><th>Paid</th><th class="num">Owed now</th><th></th></tr></thead><tbody>
        ${rows.map((r) => `<tr><td>${esc(r.name)}<div class="small">pays to ${addr(r.payTo)}</div></td><td class="num">${usd(r.pricePerCitation)}</td><td class="num">${r.tab.citations}</td><td class="bar-cell">${tabBar(r)}</td><td class="num">${usd(r.outstanding)}</td><td class="num">${busy.has(r.sourceId) ? '<span class="small">in progress</span>' : BigInt(r.outstanding) > 0n ? `<button class="plain" data-prepare="${r.sourceId}">Pay</button>` : ""}</td></tr>`).join("")}
      </tbody></table><p id="settle-msg" class="msg"></p></div>
      ${settlementsHtml(sets)}`;
    body.querySelectorAll("[data-open]").forEach((btn) => btn.addEventListener("click", () => openPanel(open.find((i) => i.id === btn.dataset.open), load)));
    body.querySelectorAll("[data-prepare]").forEach((btn) =>
      btn.addEventListener("click", async () => {
        const msg = document.getElementById("settle-msg");
        btn.disabled = true;
        msg.className = "msg";
        msg.textContent = ACT_TEXT.prepare;
        try {
          const intent = await api("/api/settle/prepare", { body: { sourceId: btn.dataset.prepare } });
          msg.textContent = "";
          openPanel(intent, load);
        } catch (e) {
          msg.className = "msg err";
          msg.textContent = e.message;
          btn.disabled = false;
        }
      }),
    );
  };
  await load();
}

const SAMPLES = ["신호등 주기 문제에서 왜 최소공배수까지만 확인하면 되나요?", "최소공배수를 구할 때 오버플로는 어떻게 피하나요?", "유클리드 호제법은 왜 빠른가요?"];
const HOME_STEPS = [
  ["Register", "Publishers register their passages, a price per citation and a payout address on HSK Chain."],
  ["Answer and check", "Every sentence cites a passage. A citation is charged only if it is on-chain, quoted word for word, and supports the sentence."],
  ["Record", "The contract counts proven citations once per answer and adds price times count to the agent's tab."],
  ["Pay and confirm", "A person approves each HSP payment. The publisher confirms once it finds the transfer on-chain."],
];
let stopField = null; // the home page's background animation, stopped when the view changes

async function askView() {
  view.innerHTML = `<section class="hero">
      <canvas class="hero-field" aria-hidden="true"></canvas>
      <div class="hero-inner">
        <h1><span class="pre">Ask a question.</span> The sources that get cited get paid.</h1>
        <p class="lead">The agent answers from registered publishers, checks each citation, records the ones that hold up on HSK Chain, and pays what it owes through HSP.</p>
        <form class="ask" id="ask"><input id="q" maxlength="300" placeholder="Ask about the registered posts" autocomplete="off"><button id="go">Ask</button></form>
        <p class="samples"><span>Try</span>${SAMPLES.map((s) => `<a href="#" data-sample="${esc(s)}">${esc(s)}</a>`).join("")}</p>
        <p id="ask-msg" class="msg"></p>
      </div>
    </section>
    <div id="latest"></div>
    <div class="stats" id="home-stats"><div><span class="stat-label">Citations recorded</span><span class="stat-value">–</span></div><div><span class="stat-label">Paid through HSP</span><span class="stat-value">–</span></div><div><span class="stat-label">Publishers</span><span class="stat-value">–</span></div></div>
    <div class="row"><h2>Recent answers</h2></div>
    <div class="card list" id="recent"><p class="msg">Loading…</p></div>
    <div class="row"><h2>How it works</h2><a class="more" href="#/how">Read the details</a></div>
    <ol class="mini-steps">${HOME_STEPS.map(([t, d], i) => `<li><span class="n">${i + 1}</span><b>${t}</b><p>${d}</p></li>`).join("")}</ol>`;
  stopField = mountField(view.querySelector(".hero-field"));
  const refresh = async () => {
    const [answers, rows, sets] = await Promise.all([api("/api/answers?limit=6"), api("/api/ledger").catch(() => null), api("/api/settlements").catch(() => [])]);
    const recent = document.getElementById("recent");
    if (!recent) return; // the view changed while loading
    recent.innerHTML = answers.length
      ? answers
          .map((a) => `<a class="answer-row" href="#/a/${a.id}"><span class="ar-q">${esc(a.question)}</span><span class="ar-meta">${when(a.createdAt)} · ${plural(a.citations.filter((c) => c.billable).length, "paid citation")}</span><span class="ar-amt">${usd(a.total)}</span></a>`)
          .join("")
      : `<p class="msg">No answers yet. Ask the first question above.</p>`;
    if (rows) {
      const values = [String(sum(rows.map((r) => r.tab.citations))), usd(sum(hspPaid(sets).map((x) => x.amount))), String(rows.length)];
      document.querySelectorAll("#home-stats .stat-value").forEach((el, k) => (el.textContent = values[k]));
    }
  };
  const form = document.getElementById("ask");
  const input = document.getElementById("q");
  const msg = document.getElementById("ask-msg");
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const question = input.value.trim();
    if (!question) return;
    document.getElementById("go").disabled = true;
    msg.className = "msg";
    msg.textContent = "Collecting passages, writing, checking citations, recording on-chain…";
    try {
      const a = await api("/api/ask", { body: { question } });
      const latest = document.getElementById("latest");
      latest.innerHTML = `<div class="row"><h2>Your answer</h2></div>${answerHtml(a)}`;
      latest.scrollIntoView({ behavior: "smooth", block: "start" });
      msg.textContent = "";
      await refresh();
    } catch (e) {
      msg.className = "msg err";
      msg.textContent = e.message;
    }
    document.getElementById("go").disabled = false;
  });
  view.querySelectorAll("[data-sample]").forEach((el) =>
    el.addEventListener("click", (ev) => {
      ev.preventDefault();
      input.value = el.dataset.sample;
      form.requestSubmit();
    }),
  );
  await refresh();
}

async function receiptView(id) {
  const [a, ledger] = await Promise.all([api(`/api/answers/${id}`), api("/api/ledger").catch(() => [])]);
  const access = (a.access ?? []).length
    ? `<p>Before reading, the agent signed a receipt for the passages it asked for: ${a.access.map((x) => `${plural(x.indexes.length, "passage")} from ${esc(x.publisher)}${x.status === "failed" ? " (signed, not delivered)" : x.reused ? " (signed for an earlier answer)" : ""}`).join(", ")}.</p>`
    : "";
  view.innerHTML = `<p class="crumb"><a href="#/">Ask</a><span>/</span>Receipt</p>
    <h1 class="question">${esc(a.question)}</h1>
    <p class="meta">${when(a.createdAt)} · ${modeText(a)} · ${usd(answerTotal(a))} owed</p>
    ${flowHtml(a, ledger)}
    ${answerHtml(a, { full: true })}
    <details class="details"><summary>Technical details</summary>
      <dl class="kv"><dt>Answer id</dt><dd class="mono">${esc(a.id)}</dd>${a.payer ? `<dt>Paying agent</dt><dd>${addr(a.payer)}</dd>` : ""}
        <dt>Support checks</dt><dd>${[...a.citations].sort((x, y) => x.sentence - y.sentence).map((c, i) => `<div><span class="n">${i + 1}</span> ${esc(c.supportBy || "not run")}${c.reason ? `, ${esc(c.reason)}` : ""}</div>`).join("")}</dd></dl>
      ${access}
    </details>
    <div class="row"><h2>Publisher audit</h2><button class="plain" id="audit">Ask publishers to audit</button></div>
    <div class="card"><p class="small" style="margin:0">Each publisher compares the published answer with its own content, reports any passage the answer reproduces that the agent did not record, and says for how many of the reproduced passages it holds the agent\'s signed receipt.</p><div id="audit-out"></div></div>`;
  document.getElementById("audit").addEventListener("click", async (ev) => {
    ev.currentTarget.disabled = true;
    const out = document.getElementById("audit-out");
    out.innerHTML = '<p class="msg">Asking…</p>';
    try {
      const rows = await api(`/api/answers/${id}/audit`, { body: {} });
      const basis = (r) => (r.basis === "ledger" ? "recomputed the answer id and read the recorded citations from the ledger" : r.basis === "caller" ? "compared with the list of recorded citations this agent sent (an answer from before the ledger form)" : "");
      const signed = (r) => {
        const n = (r.passages ?? []).filter((p) => p.issuedAt !== null).length;
        return (r.passages ?? []).length ? `${n} of ${r.passages.length} signed for` : "";
      };
      const verdict = (r) => {
        if (r.error) return '<span class="tag wait">unreachable</span>';
        if (r.answerIdMatches === false) return '<span class="tag no">another answer id</span><div class="small">the publisher did not arrive at this answer\'s id</div>';
        if (r.payerMatches === false) return `<span class="tag no">recorded by another address</span><div class="small mono">${esc(r.payer ?? "nobody")}</div>`;
        return r.ok ? '<span class="tag ok">nothing unrecorded</span>' : `<span class="tag no">${r.unrecorded.length} unrecorded</span><div class="small">${r.unrecorded.map((u) => `passage #${u.index}: ${esc(u.preview)}`).join("<br>")}</div>`;
      };
      out.innerHTML = `<div class="table-scroll"><table class="audit"><thead><tr><th>Publisher</th><th class="num">Reproduced in the answer</th><th class="num">Of those, recorded</th><th>Result</th></tr></thead><tbody>${rows.map((r) => `<tr><td>${esc(r.publisher)}<div class="small">${esc(basis(r))}</div></td><td class="num">${(r.reproduced ?? []).length}<div class="small">${signed(r)}</div></td><td class="num">${r.recordedByPublisher ?? ""}</td><td>${verdict(r)}</td></tr>`).join("")}</tbody></table></div>`;
    } catch (e) {
      out.innerHTML = `<p class="msg err">${esc(e.message)}</p>`;
    }
    ev.target.disabled = false;
  });
}

// One payment as the organisers' guide asks it to be reported, followed by what happened on the ledger.
async function resultView(id) {
  const intents = await api("/api/settle/intents");
  const i = intents.find((x) => x.id === id);
  // a value the gateway returned is shown as such; otherwise the agent's own record, marked
  const fromGateway = (theirs, ours) => (theirs ? `<span class="mono">${esc(theirs)}</span>${ours && theirs.toLowerCase() !== ours.toLowerCase() ? ' <span class="small">differs from the agent\'s record</span>' : ""}` : `<span class="mono">${esc(ours)}</span> <span class="small">from the agent's record; the gateway has not returned it</span>`);
  if (!i) {
    view.innerHTML = `<h1>Payment</h1><p class="msg err">No such payment among the last 50.</p>`;
    return;
  }
  const g = i.gateway;
  const na = '<span class="small">unavailable</span>';
  const settleTx = i.txHash ? (i.token.chainId !== status.chain.id ? otherChainTx(i.token.chainId, i.txHash) : tx(i.txHash)) : na;
  view.innerHTML = `<h1>Payment</h1><p class="lead">What the HSP gateway reported for this payment, and what was recorded on the ledger on HSK Chain.</p>
    <div class="card"><div class="row" style="margin:0 0 8px"><div class="src">HSP Agentic Payment${i.hspMode === "sim" ? " (local simulator)" : " (QA gateway)"}</div>${stateTag(i.state)}</div>
    <dl class="kv">
      <dt>Payment status</dt><dd>${g ? `<span class="mono">${esc(g.status)}</span> <span class="small">as of ${when(g.checkedAt)}</span>` : na}${g?.refusedCode !== undefined ? `<div class="small">Since ${when(g.refusedAt)} the gateway answers this question with error code ${esc(g.refusedCode)} instead of a status; the status above is the last one it gave.</div>` : ""}</dd>
      <dt>Hackathon team</dt><dd>${esc(i.merchantName ?? "")} <span class="small">the name the order was created under</span></dd>
      <dt>Team attribution verified</dt><dd>${g && g.attributionVerified !== undefined ? esc(String(g.attributionVerified)) : na}</dd>
      <dt>Network</dt><dd>${g?.network ? esc(g.network) : `${esc(i.token.network)} <span class="small">from the order; the gateway's status reply did not name it</span>`}</dd>
      <dt>Raw authorization amount</dt><dd><span class="mono">${esc(i.tokenTotalRaw)}</span> <span class="small">raw units (${tokenAmount(i.tokenTotalRaw, i.token)}), as quoted by the gateway and signed; the amount authorised, for a debt of ${usd(i.amount)}</span></dd>
      <dt>Recipient address</dt><dd>${fromGateway(g?.payTo, i.payTo)}</dd>
      <dt>Payer address</dt><dd>${fromGateway(g?.payer, i.payer)}</dd>
      <dt>Transaction hash</dt><dd>${settleTx} <span class="small">${!i.txHash ? "" : !g?.txHash ? "found on the settlement chain by the agent; the gateway has not named one" : g.txHash.toLowerCase() === i.txHash.toLowerCase() ? "named by the gateway and found on the settlement chain" : "found on the settlement chain; the gateway names a different transaction"}</span></dd>
      <dt>Order</dt><dd>${i.paymentRequestId ? `<span class="mono">${esc(i.paymentRequestId)}</span>` : na}</dd>
    </dl></div>
    <h2>On the ledger</h2>
    <div class="card"><dl class="kv">
      <dt>Publisher</dt><dd>${esc(i.publisher)}</dd>
      <dt>Reported by the payer</dt><dd>${i.reportTx ? tx(i.reportTx) : na}${i.settlementId !== undefined ? ` <span class="small">settlement #${esc(i.settlementId)}</span>` : ""}</dd>
      <dt>Publisher's decision</dt><dd>${i.confirmTx ? tx(i.confirmTx) : ""} ${stateTag(i.state)}</dd>
      ${i.note ? `<dt>Note</dt><dd class="small">${esc(i.note)}</dd>` : ""}
    </dl>
    <p class="small" style="margin:10px 0 0">The agent follows the transfer on the settlement chain itself and reports it once it is ${i.minConfirmations > 1 ? `${esc(i.minConfirmations)} blocks deep` : "in a block"}; the publisher's agent confirms after finding the same transfer. The gateway's status above is shown as the gateway gave it.</p></div>
    <p class="small"><a href="#/settlements">Back to settlements</a></p>`;
}

async function publishersView() {
  const rows = await api("/api/ledger");
  view.innerHTML = `<h1>Publishers</h1><p class="lead">A publisher registers the Merkle root of its passages, a price per citation and a payout address on HSK Chain. Its agent serves passages with proofs and issues HSP orders.</p>
    <div class="pubs">${rows
      .map(
        (r) => `<article class="card pub">
        <div class="pub-head"><h2>${esc(r.name)}</h2><a class="more" href="${esc(r.agentUrl)}/terms" target="_blank" rel="noopener">Agent terms</a></div>
        ${r.note ? `<p class="pub-note">${esc(r.note)}</p>` : ""}
        <div class="pub-price"><span class="stat-value">${usd(r.pricePerCitation)}</span><span class="stat-label">per citation</span></div>
        <div class="pub-tab">${tabBar(r)}<div class="small">${plural(r.tab.citations, "citation")} · ${usd(r.outstanding)} owed now</div></div>
        <dl class="kv">
          <dt>Passages</dt><dd>${r.passageCount} <span class="small">content version ${r.version}</span></dd>
          <dt>Content root</dt><dd><span class="mono" title="${esc(r.contentRoot)}">${short(r.contentRoot)}</span></dd>
          <dt>Payout address</dt><dd>${addr(r.payTo)}</dd>
          <dt>Agent</dt><dd><a class="mono" href="${esc(r.agentUrl)}" target="_blank" rel="noopener">${esc(r.agentUrl.replace(/^https?:\/\//, ""))}</a></dd>
        </dl>
      </article>`,
      )
      .join("")}</div>`;
}

async function operatorView() {
  const o = await api("/api/operator");
  view.innerHTML = `<h1>Operator</h1><p class="lead">The HSP gateway asks that a person confirms three things before orders are created and payments signed: the merchant name, the paying address and every recipient. They are fixed here, not chosen by the agents at run time.</p>
    <div class="card"><dl class="kv">
      <dt>Gateway</dt><dd>${o.hspMode === "real" ? "HSP QA gateway" : "local simulator (no confirmation needed)"}</dd>
      <dt>Merchant name</dt><dd><b>${esc(o.merchantName)}</b> <span class="small">attributes payments to the team</span></dd>
      <dt>Payer</dt><dd>${addr(o.payer)} <span class="mono small">${esc(o.payer)}</span></dd>
      ${o.payees.map((p) => `<dt>Recipient</dt><dd>${esc(p.name)}<br>${addr(p.payTo)} <span class="mono small">${esc(p.payTo)}</span></dd>`).join("")}
      <dt>Confirmation code</dt><dd class="mono">${esc(o.code)}</dd>
      <dt>Status</dt><dd>${o.confirmed ? '<span class="tag ok">confirmed</span>' : o.needed ? '<span class="tag no">not confirmed: real payments are refused</span>' : '<span class="tag">not needed in simulator mode</span>'}</dd>
    </dl>
    <p class="small" style="margin:12px 0 0">To confirm, the operator sets <span class="mono">HSP_OPERATOR_CONFIRMED=${esc(o.code)}</span> in the server's settings and restarts. The code changes if the merchant name, the payer or any recipient changes, so an old confirmation stops working.</p></div>`;
}

function howView() {
  view.innerHTML = `<h1>How it works</h1><p class="lead">Two kinds of agents: publishers, who get paid, and the answering agent, which pays.</p>
    <div class="card"><ol class="steps">
      <li><b>Register.</b> A publisher splits its posts into passages, builds a Merkle tree over them and registers the root, a price per citation and a payout address on the FootnoteLedger contract.</li>
      <li><b>Answer.</b> The answering agent asks the publishers it trusts where their relevant passages are, signs a receipt naming exactly the passages it wants, and only then is sent the text. It writes an answer in which every sentence cites the passage it relies on, with the exact words quoted.</li>
      <li><b>Check.</b> A citation is charged only if the passage is provably in the registered content, the quote is word for word, and the passage supports the sentence.</li>
      <li><b>Record.</b> The agent submits the cited passages with their Merkle proofs. The contract counts only proven passages, once per answer, and adds price times count to the agent's tab for that publisher.</li>
      <li><b>Pay through HSP.</b> The publisher's agent states its terms as an HSP order. The answering agent reads the order back from the gateway, compares payee and amount with the ledger and locks a quote. A person sees recipient, payer and the exact amount and approves; only then does the agent sign the EIP-712 authorization. After a second approval the HSP gateway executes the payment.</li>
      <li><b>Confirm.</b> The agent reports the payment on the ledger. The publisher's agent looks for the transfer on-chain itself and only then confirms, which moves the amount from owed to paid. A report that matches no payment is rejected and the amount stays owed.</li>
    </ol></div>
    <div class="card"><div class="src">Who counts the citations</div><p style="margin:6px 0 0">The answer is public and the content root is on-chain, so the publisher can run the same matcher over the answer and see any passage that was used but not recorded. It also holds the agent's signed receipt for every passage it sent. The receipt page has an audit button that does this.</p></div>`;
}

async function route() {
  const hash = location.hash || "#/";
  stopField?.();
  stopField = null;
  document.querySelectorAll("[data-nav]").forEach((a) => a.classList.toggle("on", (hash.startsWith("#/settlements") && a.dataset.nav === "settlements") || (hash.startsWith("#/p/") && a.dataset.nav === "settlements") || (hash.startsWith("#/publishers") && a.dataset.nav === "publishers") || (hash.startsWith("#/how") && a.dataset.nav === "how") || ((hash === "#/" || hash.startsWith("#/a/")) && a.dataset.nav === "ask")));
  try {
    status ??= await api("/api/status");
    const el = document.getElementById("status");
    const sim = status.hsp.mode !== "real";
    el.className = `status ${sim ? "sim" : "real"}`;
    el.textContent = sim ? "HSP: local simulator" : status.hsp.reachable ? "HSP: QA gateway" : "HSP: QA gateway unreachable";
    el.title = `${status.hsp.url}: operator settings`;
    el.classList.toggle("on", hash.startsWith("#/operator"));
    document.getElementById("foot-ledger").innerHTML = `FootnoteLedger ${addr(status.chain.ledger)} on chain ${status.chain.id}`;
    if (hash.startsWith("#/a/")) await receiptView(hash.slice(4));
    else if (hash.startsWith("#/p/")) await resultView(hash.slice(4));
    else if (hash.startsWith("#/settlements")) await settlementsView();
    else if (hash.startsWith("#/publishers")) await publishersView();
    else if (hash.startsWith("#/how")) howView();
    else if (hash.startsWith("#/operator")) await operatorView();
    else await askView();
  } catch (e) {
    view.innerHTML = `<div class="card"><p class="msg err">${esc(e.message)}</p></div>`;
  }
  window.scrollTo(0, 0);
}
window.addEventListener("hashchange", route);
route();
