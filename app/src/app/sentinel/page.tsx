"use client";

import { useCallback, useEffect, useState } from "react";

import type { AgentIdentity, AgentState, CycleRecord, MarketView } from "@halflife/agent";

type AuditMessage = {
  sequenceNumber: string;
  consensusTimestamp: string;
  message: Record<string, unknown>;
};

type StateResponse = {
  ok: boolean;
  network: string;
  accountId: string;
  contract: string | null;
  guardrails: {
    maxStakeHbar: number;
    dailyBudgetHbar: number;
    maxDataUsdPerSnapshot: number;
    maxDataUsdPerCycle: number;
    minConfidence: number;
    minEdgeBps: number;
    maxDataAgeSeconds: number;
    approvalThresholdHbar: number;
    autoApprove: boolean;
  };
  llm: { enabled: boolean; model: string };
  identity: AgentIdentity | null;
  state: AgentState | null;
  decisions: CycleRecord[];
  audit: AuditMessage[];
  markets: Array<MarketView | null>;
  balanceHbar: number | null;
  links: { identityTopic: string; auditTopic: string } | null;
};

function short(value: string, head = 16, tail = 8): string {
  if (value.length <= head + tail + 1) return value;
  return `${value.slice(0, head)}…${value.slice(-tail)}`;
}

function Panel({ title, right, children }: { title: string; right?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="border border-[#1e2a25] bg-[#0b100e]">
      <header className="flex items-center justify-between gap-2 border-b border-[#1e2a25] px-3 py-2">
        <h2 className="font-mono text-[11px] font-bold tracking-[0.16em] text-[#8fa69c] uppercase">{title}</h2>
        {right}
      </header>
      <div className="p-3">{children}</div>
    </section>
  );
}

function Status({ status }: { status: CycleRecord["status"] }) {
  const tone =
    status === "executed"
      ? "border-[#34d399] bg-[#0b241b] text-[#34d399]"
      : status === "hold"
        ? "border-[#fbbf24] bg-[#241d0b] text-[#fbbf24]"
        : "border-[#f87171] bg-[#241012] text-[#f87171]";
  return <span className={`border px-2 py-0.5 font-mono text-[10px] font-bold tracking-[0.16em] uppercase ${tone}`}>{status}</span>;
}

function OddsBar({ market }: { market: MarketView }) {
  const yes = Math.max(0, Math.min(100, market.impliedYesBps / 100));
  return (
    <div>
      <div className="flex justify-between font-mono text-[10px] text-[#728a81]">
        <span>
          YES <span className="text-[#34d399]">{yes.toFixed(1)}%</span>
        </span>
        <span>
          NO <span className="text-[#f87171]">{(100 - yes).toFixed(1)}%</span>
        </span>
      </div>
      <div className="mt-1 flex h-2 overflow-hidden border border-[#1e2a25]">
        <div className="bg-[#34d399]" style={{ width: `${yes}%` }} />
        <div className="bg-[#f87171]" style={{ width: `${100 - yes}%` }} />
      </div>
      <div className="tnum mt-1 flex justify-between font-mono text-[10px] text-[#728a81]">
        <span>{market.yesPoolHbar.toFixed(3)} HBAR</span>
        <span>{market.noPoolHbar.toFixed(3)} HBAR</span>
      </div>
    </div>
  );
}

function Link({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" className="text-[#34d399] underline decoration-[#1e5a42] underline-offset-2 hover:text-white">
      {children}
    </a>
  );
}

function Check({ ok, name, detail }: { ok: boolean; name: string; detail: string }) {
  return (
    <li className="flex gap-2 border-t border-[#141d19] py-1.5 font-mono text-[11px] first:border-t-0">
      <span className={ok ? "text-[#34d399]" : "text-[#f87171]"} aria-label={ok ? "passed" : "failed"}>
        {ok ? "✓" : "✗"}
      </span>
      <span className="min-w-0">
        <span className={ok ? "text-[#dfe9e4]" : "text-[#f87171]"}>{name}</span>
        <span className="block truncate text-[#728a81]" title={detail}>
          {detail}
        </span>
      </span>
    </li>
  );
}

export default function SentinelPage() {
  const [data, setData] = useState<StateResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const response = await fetch("/api/agent/state", { cache: "no-store" });
      const body = (await response.json()) as StateResponse & { error?: string };
      if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
      setData(body);
      setError(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "failed to load agent state");
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 5_000);
    return () => clearInterval(timer);
  }, [load]);

  const last = data?.decisions[0] ?? data?.state?.last ?? null;
  const openMarkets = (data?.markets ?? []).filter((market): market is MarketView => Boolean(market && !market.resolved));

  return (
    <div className="min-h-screen bg-[#070b0a] text-[#dfe9e4]">
      <header className="border-b border-[#1e2a25] bg-[#0b100e]">
        <div className="mx-auto flex max-w-[1440px] flex-wrap items-center gap-x-5 gap-y-1 px-4 py-2.5 font-mono text-[11px]">
          <h1 className="text-[13px] font-bold tracking-[0.22em] text-white">
            HALFLIFE<span className="text-[#34d399]">_</span>SENTINEL
          </h1>
          <span className="text-[#728a81]">an autonomous prediction-market agent on Hedera</span>
          <span className="ml-auto flex items-center gap-3 text-[#8fa69c]">
            <a href="/" className="text-[#34d399] hover:text-white">
              ← data market
            </a>
            <span className="text-[#34d399]">● LIVE</span>
            {data ? (
              <>
                {data.network} · agent <span className="text-white">{data.accountId}</span>
                {data.balanceHbar !== null && <span className="tnum"> · {data.balanceHbar.toFixed(4)} HBAR</span>}
              </>
            ) : (
              "connecting…"
            )}
          </span>
        </div>
      </header>

      <main className="mx-auto grid max-w-[1440px] grid-cols-1 gap-3 px-4 py-3 xl:grid-cols-[290px_minmax(0,1fr)_360px]">
        {/* left */}
        <div className="flex min-w-0 flex-col gap-3">
          <Panel
            title="HCS-14 identity"
            right={
              <button
                onClick={() => {
                  setBusy(true);
                  void load().finally(() => setBusy(false));
                }}
                className="font-mono text-[10px] text-[#728a81] hover:text-[#34d399]"
                disabled={busy}
              >
                {busy ? "refreshing…" : "refresh"}
              </button>
            }
          >
            {!data?.identity ? (
              <p className="font-mono text-[11px] text-[#728a81]">
                No identity yet. Run <code className="text-[#34d399]">npm run agent:identity</code>.
              </p>
            ) : (
              <div className="flex flex-col gap-2 font-mono text-[11px]">
                <div>
                  <div className="text-[10px] tracking-[0.14em] text-[#728a81] uppercase">trader UAID</div>
                  <div className="break-all text-[#34d399]" title={data.identity.trader.uaid}>
                    {short(data.identity.trader.uaid, 34, 18)}
                  </div>
                </div>
                <div>
                  <div className="text-[10px] tracking-[0.14em] text-[#728a81] uppercase">risk officer UAID</div>
                  <div className="break-all text-[#c084fc]" title={data.identity.riskOfficer.uaid}>
                    {short(data.identity.riskOfficer.uaid, 34, 18)}
                  </div>
                </div>
                <div className="grid grid-cols-[90px_1fr] gap-x-2 gap-y-1 border-t border-[#1e2a25] pt-2">
                  <span className="text-[#728a81]">identity</span>
                  <span>
                    {data.links ? <Link href={data.links.identityTopic}>{data.identity.identityTopicId}</Link> : data.identity.identityTopicId}
                  </span>
                  <span className="text-[#728a81]">audit</span>
                  <span>{data.links ? <Link href={data.links.auditTopic}>{data.identity.auditTopicId}</Link> : data.identity.auditTopicId}</span>
                  <span className="text-[#728a81]">evm</span>
                  <span className="truncate" title={data.identity.evmAddress}>
                    {short(data.identity.evmAddress, 10, 6)}
                  </span>
                  <span className="text-[#728a81]">standard</span>
                  <span>HCS-14 AID · HCS-11 profile</span>
                </div>
              </div>
            )}
          </Panel>

          <Panel title="Guardrails">
            {!data ? (
              <p className="font-mono text-[11px] text-[#728a81]">loading…</p>
            ) : (
              <ul className="tnum flex flex-col gap-1 font-mono text-[11px]">
                <li className="flex justify-between gap-2">
                  <span className="text-[#728a81]">stake cap</span>
                  <span>{data.guardrails.maxStakeHbar} HBAR</span>
                </li>
                <li className="flex justify-between gap-2">
                  <span className="text-[#728a81]">daily budget</span>
                  <span>{data.guardrails.dailyBudgetHbar} HBAR</span>
                </li>
                <li className="flex justify-between gap-2">
                  <span className="text-[#728a81]">data / snapshot</span>
                  <span>${data.guardrails.maxDataUsdPerSnapshot}</span>
                </li>
                <li className="flex justify-between gap-2">
                  <span className="text-[#728a81]">data / cycle</span>
                  <span>${data.guardrails.maxDataUsdPerCycle}</span>
                </li>
                <li className="flex justify-between gap-2">
                  <span className="text-[#728a81]">min confidence</span>
                  <span>{data.guardrails.minConfidence}</span>
                </li>
                <li className="flex justify-between gap-2">
                  <span className="text-[#728a81]">min edge</span>
                  <span>{data.guardrails.minEdgeBps} bps</span>
                </li>
                <li className="flex justify-between gap-2">
                  <span className="text-[#728a81]">fresh data</span>
                  <span>≤ {data.guardrails.maxDataAgeSeconds}s</span>
                </li>
                <li className="flex justify-between gap-2">
                  <span className="text-[#728a81]">human approval</span>
                  <span>&gt; {data.guardrails.approvalThresholdHbar} HBAR</span>
                </li>
                <li className="flex justify-between gap-2 border-t border-[#1e2a25] pt-1">
                  <span className="text-[#728a81]">brains</span>
                  <span className={data.llm.enabled ? "text-[#34d399]" : "text-[#fbbf24]"}>
                    {data.llm.enabled ? data.llm.model : "deterministic baseline"}
                  </span>
                </li>
                <li className="flex justify-between gap-2">
                  <span className="text-[#728a81]">today</span>
                  <span>
                    {data.state?.daily.spentHbar ?? "0"} HBAR · ${data.state?.daily.dataSpendUsd ?? "0"}
                  </span>
                </li>
              </ul>
            )}
          </Panel>

          <Panel title="Paid data (last cycle)">
            {!last || last.purchases.length === 0 ? (
              <p className="font-mono text-[11px] text-[#728a81]">no purchases yet.</p>
            ) : (
              <ul className="flex flex-col gap-2 font-mono text-[11px]">
                {last.purchases.map((purchase) => (
                  <li key={purchase.snapshotId} className="border border-[#1e2a25] px-2 py-1.5">
                    <div className="flex justify-between gap-2">
                      <span className="text-white">{purchase.datasetSlug}</span>
                      <span className="text-[#34d399]">
                        {purchase.priceUsd} {purchase.asset}
                      </span>
                    </div>
                    <div className="flex justify-between text-[#728a81]">
                      <span>snapshot #{purchase.snapshotId}</span>
                      <span>age {purchase.ageSeconds}s</span>
                    </div>
                    <div className="mt-1 truncate" title={purchase.transactionId}>
                      {purchase.hashscanUrl ? <Link href={purchase.hashscanUrl}>{short(purchase.transactionId, 18, 10)}</Link> : short(purchase.transactionId, 18, 10)}
                      <span className="ml-2 text-[#728a81]">x402</span>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Panel>
        </div>

        {/* center */}
        <div className="flex min-w-0 flex-col gap-3">
          <Panel
            title="Decision loop"
            right={<span className="font-mono text-[10px] text-[#728a81]">perceive → analyst → guardrails → risk → execute → audit</span>}
          >
            <div className="grid grid-cols-2 gap-2 font-mono text-[11px] sm:grid-cols-3 xl:grid-cols-6">
              {["x402 data", "analyst", "guardrails", "risk officer", "Hedera trade", "HCS audit"].map((step, index) => (
                <div key={step} className="border border-[#1e2a25] bg-[#0e1412] px-2 py-1.5">
                  <div className="text-[10px] text-[#728a81]">0{index + 1}</div>
                  <div className="text-[#dfe9e4]">{step}</div>
                </div>
              ))}
            </div>
            {last ? (
              <p className="mt-2 font-mono text-[11px] text-[#728a81]">
                last cycle <span className="text-white">{last.cycleId}</span> · {new Date(last.finishedAt).toLocaleString()}
              </p>
            ) : (
              <p className="mt-2 font-mono text-[11px] text-[#fbbf24]">
                No cycle recorded. Run <code>npm run agent:cycle</code> (or <code>npm run agent:demo</code>).
              </p>
            )}
          </Panel>

          {error && <p className="border border-[#5c2626] bg-[#241012] px-3 py-2 font-mono text-[11px] text-[#f87171]">error: {error}</p>}

          {!last ? (
            <Panel title="Latest decision">
              <p className="font-mono text-xs text-[#728a81]">waiting for the first autonomous cycle…</p>
            </Panel>
          ) : (
            <>
              <Panel
                title="Latest decision"
                right={
                  <div className="flex items-center gap-2">
                    <Status status={last.status} />
                    <span className="font-mono text-[10px] text-[#728a81]">{last.decision.engine}</span>
                  </div>
                }
              >
                <div className="flex flex-col gap-3">
                  <div>
                    <div className="font-mono text-[10px] tracking-[0.14em] text-[#728a81] uppercase">question</div>
                    <p className="mt-1 text-[15px] leading-snug text-white">{last.question}</p>
                  </div>
                  {last.market && <OddsBar market={last.market} />}
                  <div className="grid grid-cols-2 gap-2 font-mono text-[11px] sm:grid-cols-4">
                    <div className="border border-[#1e2a25] px-2 py-1.5">
                      <div className="text-[10px] text-[#728a81]">action</div>
                      <div className={last.decision.action === "hold" ? "text-[#fbbf24]" : last.decision.action === "buy_yes" ? "text-[#34d399]" : "text-[#f87171]"}>
                        {last.decision.action.toUpperCase()}
                      </div>
                    </div>
                    <div className="border border-[#1e2a25] px-2 py-1.5">
                      <div className="text-[10px] text-[#728a81]">confidence</div>
                      <div>{last.decision.confidence.toFixed(2)}</div>
                    </div>
                    <div className="border border-[#1e2a25] px-2 py-1.5">
                      <div className="text-[10px] text-[#728a81]">P(YES)</div>
                      <div>{last.decision.estimatedProbability.toFixed(2)}</div>
                    </div>
                    <div className="border border-[#1e2a25] px-2 py-1.5">
                      <div className="text-[10px] text-[#728a81]">stake</div>
                      <div>{last.decision.stakeHbar} HBAR</div>
                    </div>
                  </div>
                  <div>
                    <div className="font-mono text-[10px] tracking-[0.14em] text-[#728a81] uppercase">thesis</div>
                    <p className="mt-1 text-[13px] leading-relaxed text-[#dfe9e4]">{last.decision.thesis}</p>
                  </div>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <div>
                      <div className="font-mono text-[10px] tracking-[0.14em] text-[#728a81] uppercase">signals</div>
                      <ul className="mt-1 flex flex-col gap-1 font-mono text-[11px] text-[#8fa69c]">
                        {last.decision.signals.length === 0 ? <li>—</li> : last.decision.signals.map((signal) => <li key={signal}>· {signal}</li>)}
                      </ul>
                    </div>
                    <div>
                      <div className="font-mono text-[10px] tracking-[0.14em] text-[#728a81] uppercase">risks</div>
                      <ul className="mt-1 flex flex-col gap-1 font-mono text-[11px] text-[#8fa69c]">
                        {last.decision.risks.length === 0 ? <li>—</li> : last.decision.risks.map((risk) => <li key={risk}>· {risk}</li>)}
                      </ul>
                    </div>
                  </div>
                </div>
              </Panel>

              <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                <Panel title="Hard guardrails" right={<span className="font-mono text-[10px] text-[#728a81]">{last.guardrails.ok ? "all passed" : "blocked"}</span>}>
                  <ul>
                    {last.guardrails.checks.map((check) => (
                      <Check key={check.name} ok={check.ok} name={check.name} detail={check.detail} />
                    ))}
                  </ul>
                </Panel>
                <Panel title="Risk officer" right={<span className="font-mono text-[10px] text-[#728a81]">{last.risk.engine}</span>}>
                  <div className={`border px-2 py-2 font-mono text-[12px] ${last.risk.approve ? "border-[#1e5a42] bg-[#0b241b] text-[#34d399]" : "border-[#5c2626] bg-[#241012] text-[#f87171]"}`}>
                    {last.risk.approve ? `APPROVED · ${last.risk.adjustedStakeHbar} HBAR` : "VETOED"}
                  </div>
                  <ul className="mt-2 flex flex-col gap-1 font-mono text-[11px] text-[#8fa69c]">
                    {last.risk.concerns.length === 0 ? <li>no concerns raised.</li> : last.risk.concerns.map((concern) => <li key={concern}>· {concern}</li>)}
                  </ul>
                </Panel>
              </div>

              <Panel title="Settlement & audit trail">
                <div className="grid grid-cols-1 gap-2 font-mono text-[11px] sm:grid-cols-2">
                  <div className="border border-[#1e2a25] px-2 py-2">
                    <div className="text-[10px] text-[#728a81]">on-chain trade</div>
                    {last.execution ? (
                      <>
                        <div className="mt-1 text-[#c084fc]">
                          {last.execution.side.toUpperCase()} {last.execution.stakeHbar} HBAR on market #{last.execution.marketId}
                        </div>
                        <div className="mt-1 truncate" title={last.execution.transactionId}>
                          <Link href={last.execution.hashscanUrl}>{short(last.execution.transactionId, 20, 10)}</Link>
                        </div>
                        <div className="text-[#728a81]">consensus {last.execution.consensusTimestamp ?? "pending"}</div>
                      </>
                    ) : (
                      <div className="mt-1 text-[#728a81]">no trade executed ({last.status})</div>
                    )}
                  </div>
                  <div className="border border-[#1e2a25] px-2 py-2">
                    <div className="text-[10px] text-[#728a81]">HCS decision audit</div>
                    {last.audit ? (
                      <>
                        <div className="mt-1 text-[#34d399]">topic {last.audit.topicId} #{last.audit.sequenceNumber}</div>
                        <div className="mt-1 truncate" title={last.audit.transactionId}>
                          <Link href={last.audit.hashscanUrl}>{short(last.audit.transactionId, 20, 10)}</Link>
                        </div>
                        <div className="text-[#728a81]">immutable consensus record</div>
                      </>
                    ) : (
                      <div className="mt-1 text-[#f87171]">audit write failed</div>
                    )}
                  </div>
                </div>
                {last.note && <p className="mt-2 font-mono text-[11px] text-[#fbbf24]">! {last.note}</p>}
              </Panel>
            </>
          )}
        </div>

        {/* right */}
        <div className="flex min-w-0 flex-col gap-3">
          <Panel title="Open markets">
            {openMarkets.length === 0 ? (
              <p className="font-mono text-[11px] text-[#728a81]">no open markets.</p>
            ) : (
              <ul className="flex flex-col gap-2 font-mono text-[11px]">
                {openMarkets.map((market) => (
                  <li key={market.id} className="border border-[#1e2a25] px-2 py-1.5">
                    <div className="flex justify-between gap-2">
                      <span className="text-white">#{market.id}</span>
                      <span className="text-[#34d399]">{(market.impliedYesBps / 100).toFixed(1)}% YES</span>
                    </div>
                    <div className="mt-1 line-clamp-3 text-[#8fa69c]">{market.question}</div>
                    <div className="mt-1 text-[#728a81]">closes {new Date(market.closeAt * 1000).toLocaleString()}</div>
                  </li>
                ))}
              </ul>
            )}
          </Panel>

          <Panel title="Decision timeline">
            {!data || data.decisions.length === 0 ? (
              <p className="font-mono text-[11px] text-[#728a81]">no decisions recorded.</p>
            ) : (
              <ul tabIndex={0} role="region" aria-label="Decision timeline" className="flex max-h-[540px] flex-col gap-2 overflow-auto font-mono text-[11px]">
                {data.decisions.map((record) => (
                  <li key={record.cycleId} className="border border-[#1e2a25] px-2 py-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[#728a81]">{new Date(record.finishedAt).toLocaleTimeString()}</span>
                      <Status status={record.status} />
                    </div>
                    <div className="mt-1 text-white">{record.decision.action}</div>
                    <div className="mt-0.5 line-clamp-2 text-[#8fa69c]">{record.decision.thesis}</div>
                    <div className="mt-1 flex justify-between text-[#728a81]">
                      <span>P(YES) {record.decision.estimatedProbability.toFixed(2)}</span>
                      <span>{record.purchases.length} paid</span>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Panel>

          <Panel title="HCS audit feed">
            {!data || data.audit.length === 0 ? (
              <p className="font-mono text-[11px] text-[#728a81]">no audit messages yet.</p>
            ) : (
              <ul tabIndex={0} role="region" aria-label="HCS audit feed" className="flex max-h-[360px] flex-col gap-2 overflow-auto font-mono text-[11px]">
                {data.audit.map((entry) => {
                  const message = entry.message as {
                    cycleId?: string;
                    status?: string;
                    decision?: { action?: string };
                  };
                  return (
                    <li key={entry.sequenceNumber} className="border border-[#1e2a25] px-2 py-1.5">
                      <div className="flex justify-between gap-2">
                        <span className="text-[#34d399]">#{entry.sequenceNumber}</span>
                        <span className="text-[#728a81]">{message.status ?? "?"}</span>
                      </div>
                      <div className="truncate text-[#8fa69c]" title={message.cycleId}>
                        {message.decision?.action ?? "—"} · {message.cycleId ?? "—"}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </Panel>
        </div>
      </main>

      <footer className="mx-auto max-w-[1440px] px-4 pb-6 font-mono text-[10px] text-[#5c7268]">
        Guardian agent · decides, pays for its own data over x402, trades on Hedera, and writes every decision to HCS.
      </footer>
    </div>
  );
}
