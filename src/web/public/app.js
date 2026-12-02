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

/** The review card: what a person must see before anything is signed, and again before it is submitted. */
function intentCard(i) {
  const left = Math.max(0, Math.round((Date.parse(i.quoteExpiresAt) - Date.now()) / 1000));
  const action =
    i.state === "review"
      ? `<button data-act="approve" data-id="${i.id}">Approve and sign</button> <span class="small">quote valid for ${left}s</span>`
      : i.state === "signed"
        ? `<button data-act="submit" data-id="${i.id}">Submit payment</button> <span class="small">signed; quote valid for ${left}s</span>`
        : i.state === "disputed"
          ? `<button class="plain" data-act="dismiss" data-id="${i.id}">Dismiss</button>`
          : i.state === "reported" && i.blocking
            ? `<button class="plain" data-act="resume" data-id="${i.id}">Check again</button> <button class="plain" data-act="release" data-id="${i.id}" title="Let new payments to this publisher go ahead; this one stays watched until the publisher decides">Release</button>`
            : i.blocking
              ? `<button class="plain" data-act="resume" data-id="${i.id}">Check again</button>`
              : "";
  return `<div class="card" data-intent="${i.id}">
    <div class="row" style="margin:0 0 8px"><div class="src">Payment to ${esc(i.publisher)}</div>${stateTag(i.state)}</div>
    <dl class="kv">
      <dt>Recipient</dt><dd>${addr(i.payTo)} <span class="small">registered on the ledger</span></dd>
      <dt>Payer</dt><dd>${addr(i.payer)} <span class="small">this agent's wallet</span></dd>
      <dt>Owed</dt><dd>${usd(i.amount)}</dd>
      <dt>Amount to sign</dt><dd><b>${tokenAmount(i.tokenTotalRaw, i.token)}</b> on ${esc(i.token.network)} <span class="small mono">(${i.tokenTotalRaw} base units)</span></dd>
      <dt>HSP payment</dt><dd>${i.paymentRequestId ? `<span class="mono">${esc(i.paymentRequestId)}</span>` : '<span class="small">order id shown once the payment is reported</span>'}${i.hspMode === "sim" ? ' <span class="small">simulator</span>' : ""}</dd>
      ${i.txHash ? `<dt>Transfer</dt><dd class="mono">${esc(i.txHash)}</dd>` : ""}
    </dl>
    <div class="checks" style="margin:10px 0">${i.checks.map((c) => `<span class="chk ${c.ok === true ? "ok" : c.ok === false ? "no" : ""}" title="${esc(c.detail ?? "")}">${c.ok === true ? "✓" : c.ok === false ? "✗" : "–"} ${esc(c.label)}</span>`).join("")}</div>
    ${i.note ? `<p class="small" style="margin:0 0 8px">${esc(i.note)}</p>` : ""}
    <div>${action}</div><p class="msg" data-msg="${i.id}"></p>
  </div>`;
}

function answerHtml(a, { full = false } = {}) {
  const notes = [];
  const recorded = new Set(a.charges.filter((c) => c.recordTx).map((c) => c.sourceId)); // sources whose citations are on the ledger
  const body = a.sentences
    .map((s, i) => {
      const marks = a.citations
        .filter((c) => c.sentence === i)
        .map((c) => {
          notes.push(c);
          return `<sup><a href="#note-${notes.length}">[${notes.length}]</a></sup>`;
        })
        .join("");
      return `<p>${esc(s.text)}${marks}</p>`;
    })
    .join("");
  const chk = (ok, label) => `<span class="chk ${ok ? "ok" : "no"}">${ok ? "✓" : "✗"} ${label}</span>`;
  const noteList = notes
    .map(
      (c, i) => `<li id="note-${i + 1}">
        <span class="n">[${i + 1}]</span>
        <div>
          <div><span class="src">${esc(c.publisher)}</span> <a class="small" href="${esc(c.url)}" target="_blank" rel="noopener">source</a> <span class="small">passage #${c.index}</span></div>
          <div class="quote">${esc(c.quote)}</div>
          <div class="checks">
            ${chk(c.proofOk, "in the content registered on-chain")}
            ${chk(c.quoteOk, "quoted word for word")}
            ${chk(c.supportOk, "supports the sentence")}
            <span class="chk ${c.billable && recorded.has(c.sourceId) ? "ok" : "no"}">${c.billable ? (recorded.has(c.sourceId) ? "paid citation" : "recording on the ledger failed") : "not charged"}</span>
          </div>
          ${full ? `<div class="small" style="margin-top:6px">support check: ${esc(c.supportBy || "not run")}${c.reason ? `, ${esc(c.reason)}` : ""}</div>` : ""}
        </div>
      </li>`,
    )
    .join("");
  // sentences the model wrote that were not published: the reason, and how the checks of their citations went.
  // A left-out sentence is shown only when it carries none of a publisher's wording.
  const leftOut = (a.leftOut ?? []).length
    ? `<div style="margin:14px 0 0;padding-top:12px;border-top:1px solid var(--line)"><div class="small" style="margin-bottom:6px">Left out of the answer (${plural(a.leftOut.length, "sentence")}): the agent does not publish a sentence it would not be paying for.</div>${a.leftOut
        .map(
          (l) => `<div style="margin:0 0 10px"><div class="small" style="color:var(--sub)">${l.text ? `<s>${esc(l.text)}</s>` : "(sentence not shown: it carries a publisher's wording)"}</div><div class="small">Reason: ${esc(l.reason)}.</div>${(l.citations ?? [])
            .map((c) => `<div class="checks" style="margin-top:4px"><span class="small">${esc(c.publisher)} #${c.index}</span> ${chk(c.proofOk, "in the content registered on-chain")} ${chk(c.quoteOk, "quoted word for word")} ${chk(c.supportOk, "supports the sentence")}</div>`)
            .join("")}</div>`,
        )
        .join("")}</div>`
    : "";
  const charges = a.charges.length
    ? `<table style="margin-top:14px"><thead><tr><th>Owed for this answer</th><th class="num">Citations</th><th class="num">Price</th><th class="num">Amount</th><th>Recorded on HSK Chain</th></tr></thead><tbody>
        ${a.charges.map((c) => `<tr><td>${esc(c.publisher)}</td><td class="num">${c.count}</td><td class="num">${usd(c.pricePerCitation)}</td><td class="num">${usd(c.amount)}</td><td>${c.recordTx ? tx(c.recordTx) : `<span class="tag no">failed</span> <span class="small">${esc(c.error)}</span>`}</td></tr>`).join("")}
      </tbody></table>`
    : `<p class="msg">No citation passed all three checks, so this answer owes nothing.</p>`;
  const mode = a.mode === "llm" ? `written by ${esc(a.model)}` : a.note ? esc(a.note) : "no model key configured: the answer quotes passages directly";
  return `<div class="card answer">
      <p class="q">${esc(a.question)}</p>
      ${body}
      <ol class="notes">${noteList}</ol>
      ${leftOut}
      ${charges}
      ${full && (a.access ?? []).length ? `<p class="small" style="margin:12px 0 0">Before reading, the agent signed a receipt for the passages it asked for: ${a.access.map((x) => `${plural(x.indexes.length, "passage")} from ${esc(x.publisher)}${x.status === "failed" ? " (signed, not delivered)" : x.reused ? " (signed for an earlier answer)" : ""}`).join(", ")}.</p>` : ""}
      <p class="small" style="margin:12px 0 0">${when(a.createdAt)} · ${mode} · ${full ? `answer id <span class="mono">${short(a.id)}</span>` : `<a href="#/a/${a.id}">receipt</a>`}</p>
    </div>`;
}

function ledgerHtml(rows, intents) {
  const open = intents.filter((i) => i.state === "review" || i.blocking);
  const busy = new Set(open.map((i) => i.sourceId));
  return `<h2>What the agent owes each publisher</h2>
    <div class="card"><table><thead><tr><th>Publisher</th><th class="num">Price per citation</th><th class="num">Citations</th><th class="num">Owed</th><th class="num">Paid</th><th></th></tr></thead><tbody>
      ${rows.map((r) => `<tr><td>${esc(r.name)}<div class="small">pays to ${addr(r.payTo)}</div></td><td class="num">${usd(r.pricePerCitation)}</td><td class="num">${r.tab.citations}</td><td class="num">${usd(r.tab.due)}</td><td class="num">${usd(r.tab.paid)}</td><td class="num">${BigInt(r.outstanding) > 0n && !busy.has(r.sourceId) ? `<button class="plain" data-act="prepare" data-source="${r.sourceId}">Pay</button>` : ""}</td></tr>`).join("")}
    </tbody></table><p id="settle-msg" class="msg">Paying takes three steps: the agent prepares and checks the payment, you approve and it signs, you submit and the HSP gateway executes.</p></div>
    ${open.map(intentCard).join("")}`;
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
  return `<h2>Settlements</h2><div class="card"><table class="settlements"><thead><tr><th>Publisher</th><th class="num">Amount</th><th>HSP payment</th><th>Transfer</th><th>Report</th><th>Confirmation</th></tr></thead><tbody>
    ${list.map((s) => `<tr><td>${esc(s.publisher)}<div class="small">${when(s.createdAt)}${s.hspMode === "sim" ? " · simulator" : ""}</div></td><td class="num">${usd(s.amount)}</td><td><span class="mono orderid">${esc(s.paymentRequestId ?? "")}</span>${gatewayLine(s)}</td><td>${s.settleChainId && s.settleChainId !== status.chain.id ? otherChainTx(s.settleChainId, s.settleTx) : tx(s.settleTx)}</td><td>${tx(s.reportTx)}</td><td>${s.confirmTx ? tx(s.confirmTx) : ""} ${stateTag(s.status)}${s.note ? `<div class="small">${esc(s.note)}</div>` : ""}</td></tr>`).join("")}
  </tbody></table></div>`;
}

const SAMPLES = ["신호등 주기 문제에서 왜 최소공배수까지만 확인하면 되나요?", "최소공배수를 구할 때 오버플로는 어떻게 피하나요?", "유클리드 호제법은 왜 빠른가요?"];

async function askView() {
  view.innerHTML = `<h1>Ask a question. The sources that get cited get paid.</h1>
    <p class="lead">The agent answers from registered publishers, checks each citation, records the ones that hold up on HSK Chain, and pays what it owes through HSP.</p>
    <form class="ask" id="ask"><input id="q" maxlength="300" placeholder="Ask about the registered posts" autocomplete="off"><button id="go">Ask</button></form>
    <p class="samples">Try: ${SAMPLES.map((s) => `<a href="#" data-sample="${esc(s)}">${esc(s)}</a>`).join("")}</p>
    <p id="ask-msg" class="msg"></p>
    <div id="latest"></div><div id="ledger"></div><div id="settlements"></div><div id="recent"></div>`;
  let timer;
  const refresh = async () => {
    const [rows, sets, answers, intents] = await Promise.all([api("/api/ledger"), api("/api/settlements"), api("/api/answers?limit=6"), api("/api/settle/intents")]);
    if (!document.getElementById("ledger")) return; // the view changed while loading
    document.getElementById("ledger").innerHTML = ledgerHtml(rows, intents);
    document.getElementById("settlements").innerHTML = settlementsHtml(sets);
    document.getElementById("recent").innerHTML = answers.length ? `<h2>Recent answers</h2><div class="card"><table><tbody>${answers.map((a) => `<tr><td><a href="#/a/${a.id}">${esc(a.question)}</a><div class="small">${when(a.createdAt)}</div></td><td class="num">${plural(a.citations.filter((c) => c.billable).length, "paid citation")}</td><td class="num">${usd(a.total)}</td></tr>`).join("")}</tbody></table></div>` : "";
    document.querySelectorAll("#ledger [data-act]").forEach((btn) =>
      btn.addEventListener("click", async () => {
        const act = btn.dataset.act;
        const msg = btn.dataset.id ? document.querySelector(`[data-msg="${btn.dataset.id}"]`) : document.getElementById("settle-msg");
        btn.disabled = true;
        msg.className = "msg";
        msg.textContent = { prepare: "Asking the publisher for its order, reading it back from the gateway, locking a quote…", approve: "Signing and handing the signature to the gateway…", submit: "Submitting…", resume: "Checking…", dismiss: "", release: "" }[act] ?? "";
        try {
          await api(`/api/settle/${act}`, { body: act === "prepare" ? { sourceId: btn.dataset.source } : { id: btn.dataset.id } });
        } catch (e) {
          msg.className = "msg err";
          msg.textContent = e.message;
          await new Promise((r) => setTimeout(r, 2500));
        }
        await refresh();
      }),
    );
    // keep following payments that are on their way
    clearTimeout(timer);
    if (intents.some((i) => ["submitting", "submitted", "included", "reported", "signing"].includes(i.state) || i.state === "review" || i.state === "signed")) timer = setTimeout(() => location.hash === "" || location.hash === "#/" ? refresh() : null, 3000);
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
      document.getElementById("latest").innerHTML = answerHtml(a);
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
  const a = await api(`/api/answers/${id}`);
  view.innerHTML = `<h1>Receipt</h1><p class="lead">Everything needed to check this answer: what it cited, which citations were charged, and where each step is recorded.</p>
    ${answerHtml(a, { full: true })}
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
      out.innerHTML = `<table style="margin-top:10px"><thead><tr><th>Publisher</th><th class="num">Reproduced in the answer</th><th class="num">Of those, recorded</th><th>Result</th></tr></thead><tbody>${rows.map((r) => `<tr><td>${esc(r.publisher)}<div class="small">${esc(basis(r))}</div></td><td class="num">${(r.reproduced ?? []).length}<div class="small">${signed(r)}</div></td><td class="num">${r.recordedByPublisher ?? ""}</td><td>${verdict(r)}</td></tr>`).join("")}</tbody></table>`;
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
    <p class="small"><a href="#/">Back</a></p>`;
}

async function publishersView() {
  const rows = await api("/api/ledger");
  view.innerHTML = `<h1>Publishers</h1><p class="lead">A publisher registers the Merkle root of its passages, a price per citation and a payout address on HSK Chain. Its agent serves passages with proofs and issues HSP orders.</p>
    ${rows.map((r) => `<div class="card"><div class="src">${esc(r.name)}</div>${r.note ? `<div class="small">${esc(r.note)}</div>` : ""}
      <dl class="kv"><dt>Price per citation</dt><dd>${usd(r.pricePerCitation)}</dd><dt>Passages</dt><dd>${r.passageCount} (content version ${r.version})</dd>
      <dt>Content root</dt><dd class="mono">${esc(r.contentRoot)}</dd><dt>Payout address</dt><dd>${addr(r.payTo)}</dd><dt>Agent</dt><dd><a href="${esc(r.agentUrl)}/terms" target="_blank" rel="noopener">${esc(r.agentUrl)}</a></dd>
      <dt>This agent's tab</dt><dd>${plural(r.tab.citations, "citation")}, ${usd(r.tab.due)} owed, ${usd(r.tab.paid)} paid</dd></dl></div>`).join("")}`;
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
  document.querySelectorAll("[data-nav]").forEach((a) => a.classList.toggle("on", (hash.startsWith("#/publishers") && a.dataset.nav === "publishers") || (hash.startsWith("#/how") && a.dataset.nav === "how") || (hash.startsWith("#/operator") && a.dataset.nav === "operator") || ((hash === "#/" || hash.startsWith("#/a/")) && a.dataset.nav === "ask")));
  try {
    status ??= await api("/api/status");
    const el = document.getElementById("status");
    const sim = status.hsp.mode !== "real";
    el.className = `status ${sim ? "sim" : "real"}`;
    el.textContent = sim ? "HSP: local simulator" : status.hsp.reachable ? "HSP: QA gateway" : "HSP: QA gateway unreachable";
    el.title = status.hsp.url;
    document.getElementById("foot-ledger").innerHTML = `FootnoteLedger ${addr(status.chain.ledger)} on chain ${status.chain.id}`;
    if (hash.startsWith("#/a/")) await receiptView(hash.slice(4));
    else if (hash.startsWith("#/p/")) await resultView(hash.slice(4));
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
