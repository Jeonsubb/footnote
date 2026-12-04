import { mountField } from "./bg.js";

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
/**
 * Links built from data the API or a publisher supplied (design 005, review change 8): only http(s) URLs are
 * linked; anything else (javascript:, data:, a URL that does not parse) is shown as plain text. `text` is HTML
 * the caller has already escaped.
 */
const safeUrl = (u) => {
  try {
    const x = new URL(String(u ?? ""), location.href);
    return x.protocol === "http:" || x.protocol === "https:" ? x.href : null;
  } catch {
    return null;
  }
};
const extLink = (u, text, cls = "", title = "") => {
  const s = safeUrl(u);
  const c = cls ? ` class="${cls}"` : "";
  const t = title ? ` title="${esc(title)}"` : "";
  return s ? `<a${c}${t} href="${esc(s)}" target="_blank" rel="noopener noreferrer">${text}</a>` : `<span${c}${t}>${text}</span>`;
};
/** A link to a route of this app; the id is encoded, so it stays inside the route whatever it contains. */
const appLink = (route, id, text, cls = "") => `<a${cls ? ` class="${cls}"` : ""} href="#/${route}/${esc(encodeURIComponent(String(id ?? "")))}">${text}</a>`;
/** An origin as an identity: scheme and host only, host in punycode (what the browser's URL parser gives), so look-alike names show as what they are. */
const originLabel = (o) => {
  try {
    const u = new URL(String(o));
    return u.protocol === "https:" || u.protocol === "http:" ? `${u.protocol}//${u.host}` : "(not a web origin)";
  } catch {
    return String(o ?? "");
  }
};
const tx = (h) => (h ? extLink(`${status.chain.explorer}/tx/${encodeURIComponent(h)}`, esc(short(h)), "mono") : '<span class="small">none</span>');
const addr = (a) => extLink(`${status.chain.explorer}/address/${encodeURIComponent(a ?? "")}`, esc(short(a)), "mono");
/** A time from the API: Unix seconds (number or decimal string) or an ISO string; 0 or missing is no time. */
const tsOf = (v) => {
  if (v === undefined || v === null || v === "" || v === 0 || v === "0") return null;
  if (typeof v === "number" || /^\d+$/.test(String(v))) {
    const n = Number(v);
    return n > 0 ? new Date(n < 1e12 ? n * 1000 : n) : null;
  }
  const d = new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d;
};
const shortWhen = (v) => {
  const d = tsOf(v);
  return d ? d.toLocaleString(undefined, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "";
};
const when = (iso) => new Date(iso).toLocaleString();

async function api(path, opts, retried = false) {
  const headers = { "content-type": "application/json" };
  const token = sessionStorage.getItem("operatorToken");
  if (opts && token) headers["x-operator-token"] = token;
  // relative, so the app also works under a path prefix (the v2 deployment runs at /v2/)
  const res = await fetch(path.replace(/^\//, ""), opts && { method: "POST", headers, body: JSON.stringify(opts.body ?? {}) });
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
const KIND_TEXT = { code: "code", transcript: "transcript", data: "data row" };
const kindBadge = (c) => (c.kind && c.kind !== "text" ? `<span class="kind">${KIND_TEXT[c.kind] ?? esc(c.kind)}${c.loc ? ` · ${esc(c.loc)}` : ""}</span>` : c.loc ? `<span class="kind">${esc(c.loc)}</span>` : "");
const modeText = (a) => (a.mode === "llm" ? `written by ${esc(a.model)}` : a.note ? esc(a.note) : "no model key configured: the answer quotes passages directly");
const answerTotal = (a) => a.total ?? String(a.charges.reduce((s, c) => s + BigInt(c.amount), 0n));

/** How a charge reached the ledger: one transaction, a batch (with its public file), a claim, or still queued. */
function recordCell(c) {
  if (c.queued) return '<span class="tag wait">queued for the next batch</span>';
  if (c.batch) return `${tx(c.batch.tx)} <span class="small">batch #${esc(c.batch.id)} · ${extLink(`api/batches/${encodeURIComponent(c.batch.root)}`, "file")}</span>`;
  if (c.recordTx) return tx(c.recordTx);
  return `<span class="tag no">failed</span> <span class="small">${esc(c.error)}</span>`;
}

/** The answer with its footnotes in the margin, each next to the sentence it supports. */
function answerHtml(a, { full = false } = {}) {
  const recorded = new Set(a.charges.filter((c) => c.recordTx || c.queued).map((c) => c.sourceId)); // sources whose citations are on the ledger or queued for the next batch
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
          const quote = c.kind === "code" ? `<pre class="quote code">${esc(c.quote)}</pre>` : `<div class="quote">${esc(c.quote)}</div>`;
          return `<div class="note${paid ? "" : " unpaid"}" id="note-${n}">
            <div class="note-head"><span class="n">${n}</span>${extLink(c.url, esc(c.open ? originLabel(c.origin) : c.publisher), "src")}<span class="fee">${fee}</span></div>
            ${c.open ? `<div class="unvetted">unvetted source · ${esc(originLabel(c.origin))}${c.publisher ? ` <span class="small">calls itself ${esc(c.publisher)}</span>` : ""}</div>` : ""}
            ${quote}
            <div class="note-meta">${checkLine(c)}<span>#${c.index}</span>${kindBadge(c)}</div>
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
        ${a.charges.map((c) => `<tr><td>${esc(c.publisher)}${c.mode === "claim" ? `<div class="small">accepted claim #${esc(c.claimId)}</div>` : c.mode === "ruling" ? `<div class="small">upheld by the arbiter, claim #${esc(c.claimId)}</div>` : ""}</td><td class="num">${c.count}</td><td class="num">${usd(c.pricePerCitation)}</td><td class="num">${usd(c.amount)}</td><td>${recordCell(c)}</td></tr>`).join("")}
        ${(a.reads ?? []).map((r) => `<tr class="reads"><td>${esc(r.publisher)}<div class="small">reading, against a signed receipt</div></td><td class="num">${plural(r.passages, "passage")}</td><td class="num">${usd(r.readPrice)}</td><td class="num">${usd(r.amount)}</td><td>${r.tx && !/^0x0*$/.test(r.tx) ? `${tx(r.tx)} <span class="small">reads record</span>` : '<span class="tag wait">queued for the reads record</span>'}</td></tr>`).join("")}
      </tbody></table></div>`
    : `<p class="msg">No citation passed all three checks, so this answer owes nothing.</p>`;
  return `<div class="card answer">
      ${full ? "" : `<p class="q">${esc(a.question)}</p>`}
      <div class="lines">${lines}</div>
      ${leftOut}
      ${charges}
      ${full ? "" : `<p class="answer-foot">${when(a.createdAt)} · ${modeText(a)} · ${appLink("a", a.id, "receipt")}</p>`}
    </div>`;
}

/** Where this answer is in the flow: cited, checked, recorded on the ledger, paid to the publishers. */
function flowHtml(a, ledger) {
  const cited = a.citations.length;
  const passed = a.citations.filter((c) => c.proofOk && c.quoteOk && c.supportOk).length;
  const failed = a.charges.filter((c) => !c.recordTx && !c.queued);
  const queuedN = a.charges.filter((c) => c.queued).length;
  const rows = ledger.filter((r) => a.charges.some((c) => c.sourceId === r.sourceId));
  const open = rows.filter((r) => BigInt(r.outstanding ?? r.tab.due) > 0n);
  const step = (state, label, value, sub = "") => `<li class="step ${state}"><span class="step-label">${label}</span><span class="step-value">${value}</span>${sub ? `<span class="step-sub">${sub}</span>` : ""}</li>`;
  return `<ol class="flow">
    ${step(cited ? "done" : "idle", "Cited", plural(cited, "citation"))}
    ${step(!cited ? "idle" : passed === cited ? "done" : passed ? "part" : "fail", "Checked", `${passed} of ${cited} passed`)}
    ${step(!a.charges.length ? "idle" : failed.length ? "fail" : queuedN ? "part" : "done", "Recorded on HSK Chain", !a.charges.length ? "nothing to record" : failed.length ? `${failed.length} failed` : queuedN ? "queued for the next batch" : a.charges.map((c) => `<span class="hash">${tx(c.recordTx)}</span>`).join(""))}
    ${step(!a.charges.length ? "idle" : !rows.length ? "idle" : open.length ? "part" : "done", "Paid through HSP", !a.charges.length ? "nothing owed" : !rows.length ? "unknown" : open.length ? "awaiting payment" : "publisher tab settled", open.map((r) => esc(r.name)).join(", "))}
  </ol>`;
}

// Explorers for the chains a payment can settle on other than the ledger's chain.
const EXPLORERS = { 11155111: "https://sepolia.etherscan.io", 84532: "https://sepolia.basescan.org", 133: "https://testnet-explorer.hskchain.net", 177: "https://hashkey.blockscout.com" };
function otherChainTx(chainId, hash) {
  if (!hash) return "";
  const base = EXPLORERS[chainId];
  return base ? extLink(`${base}/tx/${encodeURIComponent(hash)}`, esc(short(hash)), "mono", `chain ${chainId}`) : `<span class="mono small" title="chain ${esc(chainId)}">${esc(short(hash))}</span>`;
}
// What the gateway itself last reported: its status, and whether it attributes the payment to our team name.
function gatewayLine(s) {
  if (!s.gateway) return "";
  const who = s.gateway.attributionVerified === true ? ` · attributed to ${esc(s.merchantName ?? "our team")}` : s.gateway.attributionVerified === false ? " · not attributed to our team name" : "";
  return `<div class="small">gateway: ${esc(s.gateway.status)}${who}${s.id ? ` · ${appLink("p", s.id, "result")}` : ""}</div>`;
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
      ${after ? `<p class="pstate">${stateTag(i.state)} ${appLink("p", i.id, "payment result")}</p>` : ""}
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
// ---------------------------------------------------------------------------------------------
// Paying everything owed at once (design 004, E): the agent prepares one payment per publisher, the
// person sees every recipient, payer and amount in one list, and approves and submits the list.
// Each payment is still prepared, checked, signed and followed on its own.
const batch = { list: [], skipped: [], results: new Map(), busy: false, msg: "", err: false, poll: 0, onClose: null };

function batchHtml() {
  const list = batch.list;
  const total = list.reduce((s, i) => s + BigInt(i.tokenTotalRaw), 0n);
  const debt = list.reduce((s, i) => s + BigInt(i.amount), 0n);
  const inReview = list.filter((i) => i.state === "review");
  const signed = list.filter((i) => i.state === "signed");
  const tok = list[0]?.token;
  const row = (i) => {
    const r = batch.results.get(i.id);
    const bad = i.checks.filter((c) => c.ok === false).length;
    return `<li class="batch-row">
      <div class="batch-main"><b>${esc(i.publisher)}</b><span class="small">${addr(i.payTo)} · ${i.checks.length - bad} of ${i.checks.length} checks passed</span>${r && !r.ok ? `<span class="small err">${esc(r.error)}</span>` : ""}</div>
      <div class="batch-amt"><span class="mono">${tokenAmount(i.tokenTotalRaw, i.token)}</span><span class="small">debt ${usd(i.amount)}</span></div>
      <div>${stateTag(i.state)}</div></li>`;
  };
  const actions = batch.busy
    ? `<span class="small">working…</span>`
    : inReview.length
      ? `<button data-batch="approve">Approve and sign ${plural(inReview.length, "payment")}</button>`
      : signed.length
        ? `<button data-batch="submit">Submit ${plural(signed.length, "payment")}</button>`
        : `<button class="plain" data-close>Close</button>`;
  return `<header class="panel-head"><div><div class="small">Pay everything owed</div><h2 id="panel-title">${plural(list.length, "payment")}${tok ? ` · ${tokenAmount(total, tok)}` : ""}</h2></div><button class="icon" data-close aria-label="Close">×</button></header>
    <div class="panel-body">
      <p class="small">Payer ${status ? addr(status.payer?.address ?? list[0]?.payer) : ""} · debts ${usd(debt)}. Every recipient below is the payTo registered on the ledger, and every amount is what the ledger says is owed. Approving signs each one separately.</p>
      <ul class="batch">${list.map(row).join("") || '<li class="small">Nothing was prepared.</li>'}</ul>
      ${batch.skipped.length ? `<h3>Not prepared</h3><ul class="checklist">${batch.skipped.map((k) => `<li class="no"><span class="mark">–</span><div>${esc(k.publisher)}<div class="small">${esc(k.error)}</div></div></li>`).join("")}</ul>` : ""}
    </div>
    <footer class="panel-foot"><div class="panel-actions">${actions}</div><p class="msg${batch.err ? " err" : ""}" id="batch-msg">${esc(batch.msg)}</p></footer>`;
}

function renderBatch() {
  const root = document.querySelector("#panel-root .panel");
  if (!root) return;
  root.innerHTML = batchHtml();
  root.querySelectorAll("[data-close]").forEach((el) => el.addEventListener("click", closeBatch));
  root.querySelectorAll("[data-batch]").forEach((btn) => btn.addEventListener("click", () => batchAct(btn.dataset.batch)));
  clearTimeout(batch.poll);
  if (batch.list.some((i) => MOVING.includes(i.state))) batch.poll = setTimeout(reloadBatch, 3000);
}

async function reloadBatch() {
  const all = await api("/api/settle/intents").catch(() => null);
  if (!all || !document.querySelector("#panel-root .panel")) return;
  const before = batch.list.map((i) => i.state).join();
  batch.list = batch.list.map((i) => all.find((x) => x.id === i.id) ?? i);
  renderBatch();
  if (batch.list.map((i) => i.state).join() !== before) batch.onClose?.();
}

async function batchAct(kind) {
  const ids = batch.list.filter((i) => i.state === (kind === "approve" ? "review" : "signed")).map((i) => i.id);
  batch.busy = true;
  batch.err = false;
  batch.msg = kind === "approve" ? "Signing each payment and handing it to the gateway…" : "Submitting each payment…";
  renderBatch();
  try {
    const r = await api(`/api/settle/${kind}-all`, { body: { ids } });
    for (const x of r.results) batch.results.set(x.id, x);
    const failed = r.results.filter((x) => !x.ok).length;
    batch.msg = failed ? `${plural(failed, "payment")} did not go through; see the reason next to it.` : "";
    batch.err = failed > 0;
  } catch (e) {
    batch.err = true;
    batch.msg = e.message;
  }
  batch.busy = false;
  await reloadBatch();
}

function openBatch(prepared, skipped, onClose) {
  Object.assign(batch, { list: prepared, skipped, results: new Map(), busy: false, msg: "", err: false, onClose });
  document.body.classList.add("panel-open");
  const root = document.getElementById("panel-root");
  root.innerHTML = '<div class="scrim"></div><aside class="panel" role="dialog" aria-modal="true" aria-labelledby="panel-title"></aside>';
  root.querySelector(".scrim").addEventListener("click", closeBatch);
  renderBatch();
}

function closeBatch() {
  clearTimeout(batch.poll);
  batch.list = [];
  document.getElementById("panel-root").innerHTML = "";
  document.body.classList.remove("panel-open");
  batch.onClose?.();
}

window.addEventListener("hashchange", () => (panel.intent ? closePanel() : document.querySelector("#panel-root .panel") && closeBatch()));

// ---------------------------------------------------------------------------------------------
// Settlements page: how much is owed and paid, what is waiting for a person, and every payment so far.
const sum = (xs) => xs.reduce((s, x) => s + BigInt(x), 0n);
// Payments made through the real HSP gateway and confirmed by the publisher. Early test payments
// through the local simulator are on the ledger too, but are not counted here.
// On a deployment that runs against the simulator (v2), its own payments are counted and labelled as such.
const hspPaid = (sets) => sets.filter((s) => s.hspMode === (status?.hsp?.mode === "real" ? "real" : "sim") && s.status === "confirmed");
const paidLabel = () => (status?.hsp?.mode === "real" ? "Paid through HSP" : "Paid through the HSP simulator");
const pct = (part, whole) => (whole > 0n ? Number((part * 10000n) / whole) / 100 : 0);

function tabBar(r) {
  const paid = BigInt(r.tab.paid), reported = BigInt(r.tab.reported), due = BigInt(r.tab.due);
  const total = paid + due;
  return `<div class="tabbar" title="${usd(paid)} paid${reported > 0n ? `, ${usd(reported)} reported` : ""}, ${usd(due - reported)} owed">
    <span class="seg paid" style="width:${pct(paid, total)}%"></span><span class="seg reported" style="width:${pct(reported, total)}%"></span>
  </div><div class="small">${usd(paid)} of ${usd(total)} paid</div>`;
}

// Claims (design 004 A5, design 005 A1/E): a publisher files, the payer accepts or refutes, the publisher may escalate a
// refutation to the arbiter, which upholds some or all passages or dismisses the claim.
const CLAIM_TAG = { open: "wait", escalated: "wait", accepted: "ok", upheld: "ok", refuted: "no", dismissed: "no", expired: "no", withdrawn: "", mooted: "" };
const CLAIM_TEXT = { open: "open", escalated: "with the arbiter", accepted: "accepted", upheld: "upheld by the arbiter", refuted: "refuted", dismissed: "dismissed by the arbiter", expired: "expired without a ruling", withdrawn: "withdrawn", mooted: "recorded meanwhile, nothing charged" };
const claimTag = (st) => `<span class="tag ${CLAIM_TAG[st] ?? ""}">${esc(CLAIM_TEXT[st] ?? st)}</span>`;
/** Filed, refuted, escalated, ruled: the steps a claim went through, with their times, and the ruling's record. */
function claimTimeline(c) {
  const last = c.status === "upheld" || c.status === "dismissed" ? "ruled" : ["accepted", "expired", "mooted", "withdrawn"].includes(c.status) ? c.status : "";
  const steps = [
    ["filed", c.filedAt],
    ["refuted", c.refutedAt],
    ["escalated", c.escalatedAt],
    [last, c.ruledAt ?? (last && last !== "ruled" ? c.decidedAt : undefined)],
  ].filter(([label, t]) => label && tsOf(t));
  const rulingUrl = c.rulingUrl ?? c.ruling;
  const ruling = rulingUrl ? ` · ${extLink(rulingUrl, "ruling")}` : "";
  return steps.length || ruling ? `<div class="timeline small">${steps.map(([label, t]) => `${esc(label)} ${esc(shortWhen(t))}`).join(" → ")}${ruling}</div>` : "";
}

/** Claims against this agent, with accept and refute for the operator. */
async function claimsInto(el, reload) {
  const list = await api("/api/claims").catch(() => []);
  if (!el || !Array.isArray(list) || !list.length) return;
  el.innerHTML = `<h2>Claims against this agent</h2><div class="card"><p class="small">A publisher filed these on the ledger: one of the agent's answers used passages it did not record. Accepting records them at the price stored in the claim; refuting puts a reason on the ledger. A refuted claim can be escalated by the publisher to the arbiter, an agent operated by the team that rules by a fixed, re-runnable rule from the receipts and the ledger; while it is with the arbiter the agent can still accept it. A passage already recorded in a batch is never paid twice.</p>
    <div class="table-scroll"><table class="tabs"><thead><tr><th>Claim</th><th>Answer</th><th class="num">Passages</th><th class="num">Amount</th><th></th></tr></thead><tbody>${list
      .map((c) => {
        const actions = [c.status === "open" || c.status === "escalated" ? `<button class="plain" data-claim="accept" data-id="${esc(c.id)}">Accept</button>` : "", c.status === "open" ? `<button class="plain" data-claim="refute" data-id="${esc(c.id)}">Refute</button>` : ""].filter(Boolean).join(" ");
        return `<tr><td>#${esc(c.id)}<div>${claimTag(c.status)}</div>${c.trusted === false ? '<div class="small">from a source not on the trust list</div>' : ""}</td><td>${c.question ? appLink("a", c.answerId, esc(c.question)) : `<span class="mono">${esc(short(c.answerId))}</span>`}${claimTimeline(c)}${(c.recorded ?? []).length ? `<div class="small">already recorded: ${c.recorded.map((r) => `#${esc(r.index)} (${esc(r.how)})`).join(", ")}</div>` : ""}</td><td class="num">${(c.indexes ?? []).map((i) => `#${esc(i)}`).join(", ")}</td><td class="num">${usd(BigInt(c.price ?? 0) * BigInt((c.indexes ?? []).length))}</td><td class="actions">${actions}</td></tr>`;
      })
      .join("")}</tbody></table></div><p class="msg" id="claim-msg"></p></div>`;
  el.querySelectorAll("[data-claim]").forEach((btn) =>
    btn.addEventListener("click", async () => {
      const msg = document.getElementById("claim-msg");
      const refute = btn.dataset.claim === "refute";
      const reason = refute ? window.prompt("Reason for refuting (leave empty to use the batch that already recorded it):") ?? null : "";
      if (reason === null) return;
      btn.disabled = true;
      msg.className = "msg";
      msg.textContent = refute ? "Refuting on the ledger…" : "Accepting: recording the passages on the ledger…";
      try {
        await api(`/api/claims/${encodeURIComponent(btn.dataset.id)}/${btn.dataset.claim}`, { body: refute ? { reason } : {} });
        reload();
      } catch (e) {
        msg.className = "msg err";
        msg.textContent = e.message;
        btn.disabled = false;
      }
    }),
  );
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
        <div><span class="stat-label">${paidLabel()}</span><span class="stat-value">${usd(sum(hspPaid(sets).map((x) => x.amount)))}</span><span class="small">${plural(hspPaid(sets).length, "payment")}, confirmed by publishers</span></div>
        <div><span class="stat-label">Waiting for you</span><span class="stat-value">${open.length}</span></div>
      </div>
      ${open.length ? `<h2>Waiting for you</h2><div class="card list">${open.map((i) => `<div class="list-row"><div><div class="src">${esc(i.publisher)}</div><div class="small">${usd(i.amount)} · ${tokenAmount(i.tokenTotalRaw, i.token)}</div></div>${stateTag(i.state)}<button class="plain" data-open="${esc(i.id)}">Review</button></div>`).join("")}</div>` : ""}
      <div class="h2row"><h2>Publishers</h2>${rows.some((r) => BigInt(r.outstanding) >= BigInt(status.policy?.minSettlement ?? 10000) || r.queued?.citations || r.queued?.reads) ? '<button id="pay-all">Pay everything owed</button>' : ""}</div>
      <div class="card"><table class="tabs"><thead><tr><th>Publisher</th><th class="num">Price</th><th class="num">Citations</th><th>Paid</th><th class="num">Owed now</th><th></th></tr></thead><tbody>
        ${rows.map((r) => `<tr><td>${esc(r.name)}<div class="small">pays to ${addr(r.payTo)}</div></td><td class="num">${usd(r.pricePerCitation)}</td><td class="num">${r.tab.citations}</td><td class="bar-cell">${tabBar(r)}</td><td class="num">${r.queued?.citations || r.queued?.reads ? `<div class="small">${r.queued.citations} citations, ${r.queued.reads} reads queued</div>` : ""}${usd(r.outstanding)}</td><td class="num">${busy.has(r.sourceId) ? '<span class="small">in progress</span>' : BigInt(r.outstanding) > 0n ? `<button class="plain" data-prepare="${r.sourceId}">Pay</button>` : ""}</td></tr>`).join("")}
      </tbody></table><p id="settle-msg" class="msg"></p></div>
      ${settlementsHtml(sets)}
      <div id="claims"></div>`;
    claimsInto(document.getElementById("claims"), load);
    document.getElementById("pay-all")?.addEventListener("click", async (ev) => {
      const btn = ev.currentTarget;
      const msg = document.getElementById("settle-msg");
      btn.disabled = true;
      msg.className = "msg";
      msg.textContent = "Preparing one payment per publisher and checking each against the ledger and the gateway…";
      try {
        const r = await api("/api/settle/prepare-all", { body: {} });
        msg.textContent = "";
        openBatch(r.prepared, r.skipped, load);
      } catch (e) {
        msg.className = "msg err";
        msg.textContent = e.message;
      }
      btn.disabled = false;
    });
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
    <div class="stats" id="home-stats"><div><span class="stat-label">Citations recorded</span><span class="stat-value">–</span></div><div><span class="stat-label">${paidLabel()}</span><span class="stat-value">–</span></div><div><span class="stat-label">Publishers</span><span class="stat-value">–</span></div></div>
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
          .map((a) => appLink("a", a.id, `<span class="ar-q">${esc(a.question)}</span><span class="ar-meta">${when(a.createdAt)} · ${plural(a.citations.filter((c) => c.billable).length, "paid citation")}</span><span class="ar-amt">${usd(a.total)}</span>`, "answer-row"))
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
    ${(a.openSources ?? []).length ? `<p class="open-note">This question was also sent to open sources, which the operator has not vetted: ${a.openSources.map((o) => extLink(originLabel(o.origin), esc(originLabel(o.origin)), "mono")).join(", ")}. Their passages are marked as unvetted.</p>` : ""}
    ${answerHtml(a, { full: true })}
    <details class="details"><summary>Technical details</summary>
      <dl class="kv"><dt>Answer id</dt><dd class="mono">${esc(a.id)}</dd>${a.payer ? `<dt>Paying agent</dt><dd>${addr(a.payer)}</dd>` : ""}${a.signature ? `<dt>Payer's signature over the id</dt><dd class="mono">${esc(short(a.signature))}</dd>` : ""}
        <dt>Support checks</dt><dd>${[...a.citations].sort((x, y) => x.sentence - y.sentence).map((c, i) => `<div><span class="n">${i + 1}</span> ${esc(c.supportBy || "not run")}${c.reason ? `, ${esc(c.reason)}` : ""}</div>`).join("")}</dd></dl>
      ${access}
    </details>
    <div class="row"><h2>Publisher audit</h2><button class="plain" id="audit">Ask publishers to audit</button></div>
    <div class="card"><p class="small" style="margin:0">Each publisher checks the payer's signature over this answer, compares the answer with its own content, reports any passage the answer uses that the agent did not record (on its own or in a batch), and says for how many of them it holds the agent\'s signed receipt. It also looks for sentences that restate a passage the agent signed for without its wording; that finding is the publisher's own and is not charged.</p><div id="audit-out"></div></div>`;
  document.getElementById("audit").addEventListener("click", async (ev) => {
    ev.currentTarget.disabled = true;
    const out = document.getElementById("audit-out");
    out.innerHTML = '<p class="msg">Asking…</p>';
    try {
      const rows = await api(`/api/answers/${id}/audit`, { body: {} });
      const para = (r) => (r.paraphrased === undefined ? "" : r.paraphrased === null ? `<div class="small">paraphrase not checked: ${esc(r.paraphraseNote ?? "")}</div>` : r.paraphrased.length ? `<div class="small">restated without its wording (publisher-side finding): ${r.paraphrased.map((x) => `#${x.index}`).join(", ")}</div>` : `<div class="small">${esc(r.paraphraseNote ?? "")}</div>`);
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
      out.innerHTML = `<div class="table-scroll"><table class="audit"><thead><tr><th>Publisher</th><th class="num">Reproduced in the answer</th><th class="num">Of those, recorded</th><th>Result</th></tr></thead><tbody>${rows.map((r) => `<tr><td>${esc(r.publisher)}<div class="small">${esc(basis(r))}</div></td><td class="num">${(r.reproduced ?? []).length}<div class="small">${signed(r)}</div></td><td class="num">${r.recordedByPublisher ?? ""}</td><td>${verdict(r)}${para(r)}</td></tr>`).join("")}</tbody></table></div>`;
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
  const [rows, found] = await Promise.all([api("/api/ledger"), api("/api/sources/open").catch(() => null)]);
  view.innerHTML = `<h1>Publishers</h1><p class="lead">A publisher registers the Merkle root of its passages, a price per citation and a payout address on HSK Chain. Its agent serves passages with proofs and issues HSP orders.</p>
    <div class="pubs">${rows
      .map(
        (r) => `<article class="card pub">
        <div class="pub-head"><h2>${esc(r.name)}</h2>${appLink("publisher", r.slug, "Dashboard", "more")}</div>
        <div class="kinds">${(r.kinds ?? []).map((k) => `<span class="kind">${esc(KIND_TEXT[k] ?? k)}</span>`).join("")}${r.admitted ? '<span class="tag">admitted from the ledger</span>' : ""}${r.retired ? '<span class="tag no">retired</span>' : r.active === false ? '<span class="tag wait">paused</span>' : ""}</div>
        ${r.note ? `<p class="pub-note">${esc(r.note)}</p>` : ""}
        <div class="pub-price"><span class="stat-value">${usd(r.pricePerCitation)}</span><span class="stat-label">per citation</span></div>
        ${BigInt(r.pricePerRead ?? 0) > 0n || BigInt(r.pricePerTrain ?? 0) > 0n ? `<div class="small pub-extra">${[BigInt(r.pricePerRead ?? 0) > 0n ? `${usd(r.pricePerRead)} per passage read` : "", BigInt(r.pricePerTrain ?? 0) > 0n ? `${usd(r.pricePerTrain)} per passage taken for training` : ""].filter(Boolean).join(" · ")}</div>` : ""}
        <div class="pub-tab">${tabBar(r)}<div class="small">${plural(r.tab.citations, "citation")} · ${usd(r.outstanding)} owed now</div></div>
        <dl class="kv">
          <dt>Passages</dt><dd>${esc(r.passageCount)} <span class="small">content version ${esc(r.version)}</span></dd>
          <dt>Content root</dt><dd><span class="mono" title="${esc(r.contentRoot)}">${esc(short(r.contentRoot))}</span></dd>
          <dt>Payout address</dt><dd>${addr(r.payTo)}</dd>
          <dt>Agent</dt><dd>${extLink(`${r.agentUrl}/terms`, esc(String(r.agentUrl ?? "").replace(/^https?:\/\//, "")), "mono")}</dd>
          ${r.bond !== undefined ? `<dt>Bond</dt><dd>${hsk(r.bond)} <span class="small">locked while registered</span></dd>` : ""}
        </dl>
      </article>`,
      )
      .join("")}</div>
    <div id="open-sources"></div>`;
  // GET /api/sources/open answers { enabled, list, admitted, blocked }; an older form was the list itself
  const list = Array.isArray(found) ? found : Array.isArray(found?.list) ? found.list : null;
  if (list) openSourcesInto(document.getElementById("open-sources"), list.map((o) => ({ ...o, reasons: o.reasons ?? o.problems, lastChecked: o.lastChecked ?? o.checkedAt })), found?.enabled);
}

const hsk = (wei) => `${(Number(wei ?? 0) / 1e18).toFixed(3)} HSK`;
const OPEN_TAG = { found: ["wait", "found, not admitted"], admitted: ["ok", "admitted"], blocked: ["no", "blocked"], failed: ["no", "checks failed"] };

/**
 * Sources registered on the ledger that are not on the operator's trust list (design 005, D). Their identity is
 * the website that proved it owns the source, never the name they give themselves. Admitting one lets the agent
 * pay it; blocking stops the agent from reading it.
 */
function openSourcesInto(el, list, enabled) {
  if (!el) return;
  el.innerHTML = `<h2>Found on the ledger</h2>
    <div class="card"><p class="small">${enabled === false ? "Open discovery is off on this server. " : ""}Sources that registered on the ledger with a bond but are not on the operator's trust list. With open discovery on, a question may also go to up to three of them (largest bond first), and what they send is marked as unvetted. Each one is named by the website that proved it owns the source; the name it gives itself is shown only as a claim. The agent pays one only after the operator admits it.</p>
    ${list.length ? `<div class="table-scroll"><table class="tabs open-sources"><thead><tr><th>Origin</th><th class="num">Bond</th><th class="num">Price</th><th>Status</th><th></th></tr></thead><tbody>${list
      .map((o) => {
        const [cls, label] = OPEN_TAG[o.status] ?? ["", o.status];
        const id = esc(o.sourceId);
        const buttons = [o.status === "found" ? `<button class="plain" data-open-act="admit" data-id="${id}" data-origin="${esc(originLabel(o.origin))}" data-owner="${esc(o.owner)}" data-payto="${esc(o.payTo)}">Admit</button>` : "", o.status !== "blocked" ? `<button class="plain" data-open-act="block" data-id="${id}" data-origin="${esc(originLabel(o.origin))}">Block</button>` : ""].filter(Boolean).join(" ");
        return `<tr>
          <td>${o.origin ? `<b class="mono">${esc(originLabel(o.origin))}</b>` : '<span class="small">no proven origin</span>'}${o.name ? `<div class="small">calls itself ${esc(o.name)}</div>` : ""}<div class="small">owner ${addr(o.owner)} · pays to ${addr(o.payTo)}</div>${tsOf(o.registeredAt) ? `<div class="small">registered ${esc(shortWhen(o.registeredAt))}</div>` : ""}</td>
          <td class="num">${hsk(o.bond)}</td>
          <td class="num">${usd(o.pricePerCitation ?? 0)}</td>
          <td><span class="tag ${cls}">${esc(label)}</span>${(o.reasons ?? []).length ? `<ul class="reasons">${o.reasons.slice(0, 6).map((r) => `<li>${esc(r)}</li>`).join("")}</ul>` : ""}${tsOf(o.lastChecked) ? `<div class="small">checked ${esc(shortWhen(o.lastChecked))}</div>` : ""}</td>
          <td class="actions">${buttons}</td></tr>`;
      })
      .join("")}</tbody></table></div>` : '<p class="msg">No other sources found on the ledger.</p>'}
    <p class="msg" id="open-msg"></p></div>`;
  el.querySelectorAll("[data-open-act]").forEach((btn) =>
    btn.addEventListener("click", async () => {
      const admit = btn.dataset.openAct === "admit";
      const ok = admit
        ? window.confirm(`Admit ${btn.dataset.origin}?\n\nIts owner ${btn.dataset.owner} and payout address ${btn.dataset.payto} are pinned, and the agent may then pay it what it is owed.`)
        : window.confirm(`Block ${btn.dataset.origin}? The agent stops reading from it.`);
      if (!ok) return;
      const msg = document.getElementById("open-msg");
      btn.disabled = true;
      msg.className = "msg";
      msg.textContent = admit ? "Admitting: checking ownership again and pinning owner and payout address…" : "Blocking…";
      try {
        await api(`/api/sources/${encodeURIComponent(btn.dataset.id)}/${admit ? "admit" : "block"}`, { body: {} });
        route();
      } catch (e) {
        msg.className = "msg err";
        msg.textContent = e.message;
        btn.disabled = false;
      }
    }),
  );
}

/** One publisher's view: what of its content was cited and read, what it is owed and paid, its batches and claims. */
async function publisherView(slug) {
  const d = await api(`/api/publishers/${encodeURIComponent(slug)}/stats`);
  const t = d.tab ?? { citations: 0, batched: 0, reads: 0, due: 0, paid: 0, reported: 0 };
  const owed = BigInt(t.due) - BigInt(t.reported);
  const claimRow = (c) => `<tr><td>#${esc(c.id)}</td><td>${c.question ? appLink("a", c.answerId, esc(c.question)) : `<span class="mono">${esc(short(c.answerId))}</span>`}${claimTimeline(c)}</td><td class="num">${(c.indexes ?? []).map((i) => `#${esc(i)}`).join(", ")}</td><td class="num">${usd(c.price ?? 0)}</td><td>${claimTag(c.status)}</td></tr>`;
  const trainPrice = BigInt(d.onChain?.pricePerTrain ?? 0);
  const trained = d.trained ?? t.trained;
  const showTrain = trained !== undefined || trainPrice > 0n;
  view.innerHTML = `<p class="crumb"><a href="#/publishers">Publishers</a><span>/</span>${esc(d.name)}</p>
    <h1>${esc(d.name)}</h1>
    <p class="lead">What the answering agent cited and read of this publisher's content, what it owes and what it paid. Everything below comes from the agent's published answers and the ledger.</p>
    <div class="stats ${showTrain ? "stats5" : "stats4"}">
      <div><span class="stat-label">Citations recorded</span><span class="stat-value">${t.citations}</span><span class="small">${t.batched ? `${t.batched} in batches` : "each one proven on-chain"}</span></div>
      <div><span class="stat-label">Passages read</span><span class="stat-value">${t.reads ?? 0}</span><span class="small">${BigInt(d.onChain?.pricePerRead ?? 0) > 0n ? `${usd(d.onChain.pricePerRead)} each` : "reading is free"}</span></div>
      ${showTrain ? `<div><span class="stat-label">Ingested for training</span><span class="stat-value">${esc(trained ?? 0)}</span><span class="small">${trainPrice > 0n ? `${usd(trainPrice)} per passage` : "not licensed for training"}</span></div>` : ""}
      <div><span class="stat-label">Owed now</span><span class="stat-value">${usd(owed)}</span><span class="small">${d.queued.citations || d.queued.reads ? `${d.queued.citations} citations and ${d.queued.reads} reads queued` : "nothing queued"}</span></div>
      <div><span class="stat-label">Paid</span><span class="stat-value">${usd(t.paid)}</span><span class="small">confirmed by this publisher</span></div>
    </div>
    <h2>Most cited passages</h2>
    <div class="card">${d.passages.length ? `<table class="tabs"><thead><tr><th>Passage</th><th class="num">Cited</th><th>In answers to</th></tr></thead><tbody>${d.passages
      .slice(0, 20)
      .map((p) => `<tr><td>${extLink(p.url, `#${esc(p.index)}`)} ${kindBadge(p)}</td><td class="num">${esc(p.cited)}</td><td>${p.questions.map((q) => appLink("a", q.id, esc(q.question))).join("<br>")}</td></tr>`)
      .join("")}</tbody></table>` : '<p class="msg">Nothing of this publisher has been cited yet.</p>'}</div>
    ${d.batches.length ? `<h2>Batches</h2><div class="card"><p class="small">Citations recorded in one transaction per batch. The publisher's agent checks every batch file against the root on the ledger.</p><ul class="plainlist">${d.batches.map((b) => `<li>batch #${esc(b.id)} · ${tx(b.tx)} · ${extLink(`api/batches/${encodeURIComponent(b.root)}`, "file")} · ${extLink(`${d.onChain.uri}/batches/${encodeURIComponent(b.id)}`, "publisher's check")}</li>`).join("")}</ul></div>` : ""}
    <h2>Claims</h2>
    <div class="card">${d.claims.length ? `<table class="tabs"><thead><tr><th>Claim</th><th>Answer</th><th class="num">Passages</th><th class="num">Price</th><th>Status</th></tr></thead><tbody>${d.claims.map(claimRow).join("")}</tbody></table>` : '<p class="msg">No claims. A publisher files one on the ledger when an audit finds a passage the agent used without recording it.</p>'}</div>
    <h2>Terms</h2>
    <div class="card"><dl class="kv">
      <dt>Price per citation</dt><dd>${usd(d.onChain.pricePerCitation)}</dd>
      <dt>Price per passage read</dt><dd>${usd(d.onChain.pricePerRead ?? 0)}</dd>
      <dt>Training</dt><dd>${trainPrice > 0n ? `${usd(trainPrice)} per passage ingested` : "not licensed for training"}${d.terms?.licenseUrl ? ` · ${extLink(d.terms.licenseUrl, "machine-readable licence")}` : ""}</dd>
      <dt>Content</dt><dd>${d.onChain.passageCount} passages, version ${d.onChain.version} ${(d.terms?.kinds ?? []).map((k) => `<span class="kind">${esc(KIND_TEXT[k] ?? k)}</span>`).join("")}</dd>
      <dt>Payout address</dt><dd>${addr(d.onChain.payTo)}</dd>
      <dt>Billing</dt><dd>${esc(d.terms?.billing ?? "")}</dd>
    </dl></div>`;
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
    <div class="card"><div class="src">Who counts the citations</div><p style="margin:6px 0 0">The answer is public and the content root is on-chain, so the publisher can run the same matcher over the answer and see any passage that was used but not recorded. It also holds the agent's signed receipt for every passage it sent. The receipt page has an audit button that does this.</p></div>
    <div class="card"><div class="src">Sources the operator has not vetted</div><p style="margin:6px 0 0">Anyone can register a source on the ledger by locking a bond. When open discovery is on, the agent may also ask up to three such sources per question, if the bond is large enough, the registration is old enough, and the source's website publishes a file that names the source and the key that registered it. That website is how the source is identified on this site; the name it gives itself is only shown as a claim. Their passages are marked as unvetted, the question they received is disclosed on the receipt, and the agent pays one only after the operator admits it.</p></div>
    <div class="card"><div class="src">Claims, and the arbiter</div><p style="margin:6px 0 0">If a publisher's audit finds a passage an answer used without recording it, the publisher can file a claim on the ledger. The agent's operator accepts it, which records the passages at the price stored in the claim, or refutes it with a reason. A refuted claim can be escalated to the arbiter. The arbiter is an agent operated by the team, not an outside party. It rules by a fixed rule that uses no model: the passage must prove into the content the payer's signed receipt named, the published answer must repeat it, and the payer must not have recorded it already, on its own or in a batch. Each ruling is published with its inputs so anyone can run it again, and it can only charge what was claimed, at no more than the price at the time.</p></div>
    <div class="card"><div class="src">Training licences</div><p style="margin:6px 0 0">A publisher can set a price for taking its passages to train a model. A trainer signs a receipt marked for training before it is sent the passages, and pays per passage through the same ledger and HSP flow. A training record proves which passages a key ingested, under which terms, and that it paid for them. It does not prove what a model learned from them, and it does not cover what the model later writes: answers still pay per citation.</p></div>`;
}

async function route() {
  const hash = location.hash || "#/";
  stopField?.();
  stopField = null;
  document.querySelectorAll("[data-nav]").forEach((a) => a.classList.toggle("on", (hash.startsWith("#/settlements") && a.dataset.nav === "settlements") || (hash.startsWith("#/p/") && a.dataset.nav === "settlements") || ((hash.startsWith("#/publishers") || hash.startsWith("#/publisher/")) && a.dataset.nav === "publishers") || (hash.startsWith("#/how") && a.dataset.nav === "how") || ((hash === "#/" || hash.startsWith("#/a/")) && a.dataset.nav === "ask")));
  try {
    status ??= await api("/api/status");
    const el = document.getElementById("status");
    const sim = status.hsp.mode !== "real";
    el.className = `status ${sim ? "sim" : "real"}`;
    el.textContent = sim ? "HSP: local simulator" : status.hsp.reachable ? "HSP: QA gateway" : "HSP: QA gateway unreachable";
    el.title = `${status.hsp.url}: operator settings`;
    el.classList.toggle("on", hash.startsWith("#/operator"));
    document.getElementById("foot-ledger").innerHTML = `FootnoteLedger ${addr(status.chain.ledger)} on chain ${status.chain.id}`;
    if (status.production && !document.getElementById("real-money")) document.body.insertAdjacentHTML("afterbegin", '<div id="real-money" class="real-money">Real money: payments on this site move real USDC.</div>');
    if (hash.startsWith("#/a/")) await receiptView(hash.slice(4));
    else if (hash.startsWith("#/p/")) await resultView(hash.slice(4));
    else if (hash.startsWith("#/settlements")) await settlementsView();
    else if (hash.startsWith("#/publishers")) await publishersView();
    else if (hash.startsWith("#/publisher/")) await publisherView(decodeURIComponent(hash.slice(12)));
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
