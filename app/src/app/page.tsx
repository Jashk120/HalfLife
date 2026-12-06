"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { formatAmount, parseAmount, price } from "@halflife/core/price";

import SellerPanel from "@/components/seller-panel";

/* ---------- Types mirroring GET /api/market ---------- */
type FrozenCurve = { p0: string; floor: string; aMax: number; halfLife: number; halving: boolean };
type FrozenDemand = { baseline: string; k: string; maxMult: string };
type ApiSnapshot = {
  id: string;
  datasetId: string;
  seller: string;
  age: number;
  price: string;
  priceAtomic: string;
  fresh: boolean;
  limit: number;
  observedAt: number;
  payloadHash: string;
  metaBlock: string;
  status: string;
  curve: FrozenCurve;
  demandParams: FrozenDemand;
};
type ApiDataset = {
  id: string;
  slug: string;
  name: string;
  symbol: string;
  schema: string;
  source: string;
  feedUrl: string;
  payee: string;
  publisher: string;
  maxAge: number;
  active: boolean;
  createdAt: string;
  curve: FrozenCurve;
  demandParams: FrozenDemand;
  snapshots: ApiSnapshot[];
  bestPrice: string | null;
  freshCount: number;
  effectiveDemand: string;
};
type MarketState = {
  network: string;
  chainName: string;
  facilitatorUrl: string;
  feePayer: string | null;
  explorerBase: string;
  mirrorNode: string;
  asset: { id: string; symbol: string; decimals: number };
  quoteTtlSeconds: number;
  demandEnabled: boolean;
  datasets: ApiDataset[];
  buyer: { accountId: string | null; balance: string; hbar: string } | null;
  seller: { accountId: string | null; balance: string; hbar: string } | null;
  serverTime: number;
};
type Challenge = {
  scheme: string;
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra: Record<string, unknown>;
};
type BuyStep = { step: string; ok: boolean; detail?: string };
type BuyReceipt = {
  ok: true;
  snapshotId: string;
  datasetId: string;
  feed: string;
  age: string;
  quoted: string;
  paid: string;
  asset: string;
  network: string;
  payTo: string;
  payer: string | null;
  transactionId: string;
  hashscanUrl: string | null;
  mirrorNodeUrl: string | null;
  payloadHash: string;
  payload: unknown;
  quoteAt: number;
  challenge: Challenge[] | null;
  steps: BuyStep[];
};
type AgentPlan = { action: string; snapshotId?: string; maxPrice?: string; reason: string };
type AgentOk = {
  ok: boolean;
  executed: boolean;
  plan: AgentPlan;
  receipt?: BuyReceipt;
  error?: string;
  note?: string;
  raw?: string;
};
type BookRow = {
  id: string;
  snapshotId: string;
  datasetId: string;
  buyer: string;
  age: number;
  price: string;
  priceAtomic: string;
  asset: string;
  network: string;
  transactionId: string;
  hashscanUrl: string | null;
  mirrorNodeUrl: string | null;
  quoteAt: number;
  paidAt: string;
  payloadHash: string;
};

/* ---------- Pure price math (client-side, integer-exact) ---------- */
function bigSafe(v: string): bigint {
  try {
    return BigInt(v);
  } catch {
    return 0n;
  }
}
function amountSafe(v: string, decimals: number): bigint {
  try {
    return parseAmount(v, decimals);
  } catch {
    return 0n;
  }
}
/** Live price from the snapshot's FROZEN curve + the dataset's live demand. */
function livePriceAtomic(snap: ApiSnapshot, ageSec: number, demandCount: bigint, decimals: number): bigint {
  const curve = {
    p0: amountSafe(snap.curve.p0, decimals),
    floor: amountSafe(snap.curve.floor, decimals),
    aMax: BigInt(Math.max(1, Math.trunc(snap.curve.aMax))),
    halfLife: BigInt(Math.max(1, Math.trunc(snap.curve.halfLife))),
    halving: snap.curve.halving,
  };
  const params = {
    baseline: bigSafe(snap.demandParams.baseline),
    k: bigSafe(snap.demandParams.k),
    maxMult: bigSafe(snap.demandParams.maxMult),
  };
  return price(curve, params, BigInt(Math.max(0, Math.floor(ageSec))), demandCount);
}
function feePayerOf(extra: Record<string, unknown>): string {
  const v = extra["feePayer"];
  return typeof v === "string" && v.length > 0 ? v : "—";
}

function fmtAge(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}h ${m}m ${r}s`;
  if (m > 0) return `${m}m ${r}s`;
  return `${r}s`;
}
function shortId(a: string): string {
  return a.length > 13 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a;
}
function shortHash(h: string): string {
  return h.length > 20 ? `${h.slice(0, 12)}…${h.slice(-6)}` : h;
}

/* ---------- Decay chart (SVG, no deps) ---------- */
function DecayChart({
  ds,
  nowSec,
  activeId,
  decimals,
  symbol,
}: {
  ds: ApiDataset;
  nowSec: number;
  activeId: string | null;
  decimals: number;
  symbol: string;
}) {
  const W = 680;
  const H = 260;
  const PAD = { l: 56, r: 14, t: 14, b: 30 };
  const iw = W - PAD.l - PAD.r;
  const ih = H - PAD.t - PAD.b;

  // Committed basis: the active snapshot's FROZEN curve (falls back to the
  // first snapshot, then the dataset curve when there is nothing to buy).
  const activeSnap = ds.snapshots.find((s) => s.id === activeId) ?? ds.snapshots[0] ?? null;
  const basis = activeSnap?.curve ?? ds.curve;
  const basisDemand = activeSnap?.demandParams ?? ds.demandParams;
  const demandCount = bigSafe(ds.effectiveDemand);

  const p0 = amountSafe(basis.p0, decimals);
  const floor = amountSafe(basis.floor, decimals);
  const span = p0 > floor ? p0 - floor : 1n;
  const aMax = Math.max(1, basis.aMax);
  const xMax = Math.min(aMax, Math.max(ds.maxAge * 6, 3600));
  const showFullTail = aMax > xMax;

  const priceAt = useCallback(
    (age: number): bigint => {
      const curve = {
        p0: amountSafe(basis.p0, decimals),
        floor: amountSafe(basis.floor, decimals),
        aMax: BigInt(Math.max(1, Math.trunc(basis.aMax))),
        halfLife: BigInt(Math.max(1, Math.trunc(basis.halfLife))),
        halving: basis.halving,
      };
      const params = {
        baseline: bigSafe(basisDemand.baseline),
        k: bigSafe(basisDemand.k),
        maxMult: bigSafe(basisDemand.maxMult),
      };
      return price(curve, params, BigInt(Math.max(0, Math.floor(age))), demandCount);
    },
    [basis, basisDemand, decimals, demandCount],
  );

  const x = useCallback(
    (age: number) => PAD.l + (Math.min(age, xMax) / xMax) * iw,
    [xMax, iw, PAD.l],
  );
  const y = useCallback(
    (v: bigint) => {
      const frac = Number(((v - floor) * 10000n) / span) / 10000;
      const c = Math.min(1, Math.max(0, frac));
      return PAD.t + (1 - c) * ih;
    },
    [floor, span, ih, PAD.t],
  );

  const curvePath = useMemo(() => {
    const N = 140;
    let d = "";
    for (let i = 0; i <= N; i++) {
      const age = (i / N) * xMax;
      const px = x(age);
      const py = y(priceAt(age));
      d += (i === 0 ? "M" : "L") + px.toFixed(1) + " " + py.toFixed(1) + " ";
    }
    return d;
  }, [priceAt, x, y, xMax]);

  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => Math.round(f * xMax));
  const yTicks = [0, 0.5, 1].map((f) => floor + (span * BigInt(Math.round(f * 100))) / 100n);

  const markers = useMemo(() => {
    const pts = ds.snapshots
      .map((s) => {
        const age = Math.max(0, nowSec - s.observedAt);
        return { id: s.id, age, v: livePriceAtomic(s, age, demandCount, decimals), stale: age > s.limit };
      })
      .sort((a, b) => a.age - b.age);

    type Group = { ids: string[]; ages: number[]; vs: bigint[]; stale: boolean; active: boolean };
    const groups: Group[] = [];
    for (const p of pts) {
      const last = groups[groups.length - 1];
      const gap = last ? x(p.age) - x(last.ages[last.ages.length - 1]) : Infinity;
      if (last && gap < 14) {
        last.ids.push(p.id);
        last.ages.push(p.age);
        last.vs.push(p.v);
        last.stale = last.stale && p.stale;
        last.active = last.active || p.id === activeId;
      } else {
        groups.push({ ids: [p.id], ages: [p.age], vs: [p.v], stale: p.stale, active: p.id === activeId });
      }
    }

    return groups.map((g) => ({
      ids: g.ids,
      age: g.ages[g.ages.length - 1],
      v: g.vs[g.vs.length - 1],
      stale: g.stale,
      active: g.active,
    }));
  }, [ds.snapshots, nowSec, x, activeId, demandCount, decimals]);

  return (
    <div className="overflow-x-auto" tabIndex={0} role="region" aria-label={`Price decay chart scroll area for ${ds.slug}`}>
      <div className="min-w-[560px]">
        <svg viewBox={`0 0 ${W} ${H}`} className="block w-full" role="img" aria-label={`Price decay curve for ${ds.slug}`}>
          {/* grid */}
          {ticks.map((t) => (
            <g key={t}>
              <line x1={x(t)} y1={PAD.t} x2={x(t)} y2={PAD.t + ih} stroke="#1c2622" strokeWidth={1} />
              <text x={x(t)} y={H - 10} fill="#728a81" fontSize={10} textAnchor="middle" fontFamily="var(--font-geist-mono)">
                {t >= 3600 ? `${(t / 3600).toFixed(t % 3600 ? 1 : 0)}h` : t >= 60 ? `${Math.round(t / 60)}m` : `${t}s`}
              </text>
            </g>
          ))}
          {yTicks.map((v, i) => (
            <g key={i}>
              <line x1={PAD.l} y1={y(v)} x2={PAD.l + iw} y2={y(v)} stroke="#1c2622" strokeWidth={1} strokeDasharray="3 4" />
              <text x={PAD.l - 6} y={y(v) + 3} fill="#728a81" fontSize={10} textAnchor="end" fontFamily="var(--font-geist-mono)">
                {formatAmount(v, decimals)}
              </text>
            </g>
          ))}
          {/* floor line */}
          <line x1={PAD.l} y1={y(floor)} x2={PAD.l + iw} y2={y(floor)} stroke="#3a2f2f" strokeWidth={1} strokeDasharray="6 3" />
          <text x={PAD.l + iw - 2} y={y(floor) - 5} fill="#8a6f6f" fontSize={10} textAnchor="end" fontFamily="var(--font-geist-mono)">
            floor {formatAmount(floor, decimals)}
          </text>
          {/* freshness limit */}
          <line x1={x(ds.maxAge)} y1={PAD.t} x2={x(ds.maxAge)} y2={PAD.t + ih} stroke="#7a4a2b" strokeWidth={1.5} strokeDasharray="5 3" />
          <text x={x(ds.maxAge) - 4} y={PAD.t + 12} fill="#c98a4b" fontSize={10} textAnchor="end" fontFamily="var(--font-geist-mono)">
            maxAge {fmtAge(ds.maxAge)}
          </text>
          {/* long-tail annotation: full aMax extends past this window */}
          {showFullTail && (
            <g>
              <line x1={PAD.l + iw} y1={PAD.t} x2={PAD.l + iw} y2={PAD.t + ih} stroke="#33503f" strokeWidth={1} strokeDasharray="2 3" />
              <text x={PAD.l + iw - 4} y={PAD.t + ih - 8} fill="#728a81" fontSize={10} textAnchor="end" fontFamily="var(--font-geist-mono)">
                → floor by {fmtAge(aMax)} (full decay)
              </text>
            </g>
          )}
          {/* curve */}
          <path d={curvePath} fill="none" stroke="#34d399" strokeWidth={2} strokeLinejoin="round" />
          {/* snapshots — markers closer than 14px are one cluster, since their ages are
              indistinguishable at this scale and drawing each one produces a smear */}
          {markers.map((m) => {
            const label = m.ids.length === 1 ? `#${m.ids[0]}` : `#${m.ids[0]} +${m.ids.length - 1}`;
            return (
              <g key={label}>
                {m.active && <circle cx={x(m.age)} cy={y(m.v)} r={11} fill="none" stroke="#e8f5ee" strokeWidth={1} opacity={0.7} />}
                <circle
                  cx={x(m.age)}
                  cy={y(m.v)}
                  r={m.stale ? 4 : 5.5}
                  fill={m.stale ? "#0a0e0c" : "#34d399"}
                  stroke={m.stale ? "#f87171" : "#06281d"}
                  strokeWidth={2}
                  className={m.stale ? undefined : "snap-pulse"}
                />
                <text x={x(m.age)} y={Math.max(y(m.v) - 10, 10)} fill={m.stale ? "#f87171" : "#9fe8c9"} fontSize={10} textAnchor="middle" fontFamily="var(--font-geist-mono)">
                  {label}
                </text>
              </g>
            );
          })}
          <text x={PAD.l + iw} y={PAD.t + ih - 22} fill="#728a81" fontSize={10} fontFamily="var(--font-geist-mono)" textAnchor="end">
            age →
          </text>
          <text
            x={12}
            y={PAD.t + ih / 2}
            fill="#728a81"
            fontSize={10}
            fontFamily="var(--font-geist-mono)"
            textAnchor="middle"
            transform={`rotate(-90 12 ${PAD.t + ih / 2})`}
          >
            price {symbol} →
          </text>
        </svg>
      </div>
    </div>
  );
}

/* ---------- Small building blocks ---------- */
function Panel({ title, right, children }: { title: string; right?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="border border-[#1e2a25] bg-[#0e1412]">
      <header className="flex items-center justify-between gap-2 border-b border-[#1e2a25] px-3 py-2">
        <h2 className="font-mono text-[11px] font-semibold tracking-[0.18em] text-[#8fa69c] uppercase">{title}</h2>
        {right}
      </header>
      <div className="p-3">{children}</div>
    </section>
  );
}
function Badge({ fresh }: { fresh: boolean }) {
  return fresh ? (
    <span className="inline-block border border-[#134e3a] bg-[#0b241b] px-1.5 py-px font-mono text-[10px] tracking-wider text-[#34d399]">
      FRESH
    </span>
  ) : (
    <span className="inline-block border border-[#5c2626] bg-[#241012] px-1.5 py-px font-mono text-[10px] tracking-wider text-[#f87171]">
      STALE
    </span>
  );
}
function Tx({ hash, url }: { hash: string; url: string | null }) {
  const label = shortHash(hash);
  if (url) {
    return (
      <a href={url} target="_blank" rel="noreferrer" className="font-mono text-[#7dd3fc] underline decoration-dotted underline-offset-2 hover:text-white" title={hash}>
        {label}↗
      </a>
    );
  }
  return (
    <span className="font-mono text-[#7d8f86]" title={hash}>
      {label}
    </span>
  );
}

/* ---------- Page ---------- */
export default function Dashboard() {
  const [market, setMarket] = useState<MarketState | null>(null);
  const [marketErr, setMarketErr] = useState<string | null>(null);
  const [nowSec, setNowSec] = useState<number>(() => Date.now() / 1000);
  const [selDs, setSelDs] = useState<string | null>(null);
  const [activeSnap, setActiveSnap] = useState<string | null>(null);

  const [buyBusy, setBuyBusy] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<BuyReceipt | null>(null);
  const [buyErr, setBuyErr] = useState<string | null>(null);

  const [agentQ, setAgentQ] = useState("Buy me the freshest data at a fair price.");
  const [agentBusy, setAgentBusy] = useState(false);
  const [agentRes, setAgentRes] = useState<AgentOk | null>(null);
  const [agentErr, setAgentErr] = useState<string | null>(null);

  const [books, setBooks] = useState<BookRow[]>([]);
  const [booksErr, setBooksErr] = useState<string | null>(null);

  const [staleBusy, setStaleBusy] = useState(false);
  const [staleOut, setStaleOut] = useState<string | null>(null);
  const [staleTarget, setStaleTarget] = useState<string | null>(null);

  const fetchMarket = useCallback(async () => {
    try {
      const r = await fetch("/api/market", { cache: "no-store" });
      if (!r.ok) throw new Error("market unreachable");
      const j = (await r.json()) as MarketState;
      setMarket(j);
      setMarketErr(null);
      setSelDs((prev) => prev ?? j.datasets[0]?.id ?? null);
    } catch (e) {
      setMarketErr(e instanceof Error ? e.message : "market fetch failed");
    }
  }, []);
  const fetchBooks = useCallback(async () => {
    try {
      const r = await fetch("/api/books?limit=25", { cache: "no-store" });
      if (!r.ok) throw new Error(`books ${r.status}`);
      const j = (await r.json()) as { purchases: BookRow[] };
      setBooks(j.purchases ?? []);
      setBooksErr(null);
    } catch (e) {
      setBooksErr(e instanceof Error ? e.message : "books fetch failed");
    }
  }, []);

  useEffect(() => {
    const initial = setTimeout(() => {
      void fetchMarket();
      void fetchBooks();
    }, 0);
    const m = setInterval(fetchMarket, 4000);
    const b = setInterval(fetchBooks, 8000);
    const t = setInterval(() => setNowSec(Date.now() / 1000), 1000);
    return () => {
      clearTimeout(initial);
      clearInterval(m);
      clearInterval(b);
      clearInterval(t);
    };
  }, [fetchMarket, fetchBooks]);

  const decimals = market?.asset.decimals ?? 6;
  const symbol = market?.asset.symbol ?? "HLFUSD";

  const ds: ApiDataset | null = useMemo(
    () => market?.datasets.find((d) => d.id === selDs) ?? market?.datasets[0] ?? null,
    [market, selDs],
  );
  const demandCount = useMemo(() => bigSafe(ds?.effectiveDemand ?? "0"), [ds]);

  async function buy(snapshotId: string) {
    setBuyBusy(snapshotId);
    setBuyErr(null);
    setReceipt(null);
    setActiveSnap(snapshotId);
    try {
      const r = await fetch("/api/buy", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ snapshotId }),
      });
      const j = (await r.json()) as BuyReceipt & { error?: string; code?: string };
      if (!r.ok || !j.ok) throw new Error(`HTTP ${r.status} ${j.code ?? ""} ${j.error ?? "buy failed — retrying"}`.trim());
      setReceipt(j);
      void fetchMarket();
      void fetchBooks();
    } catch (e) {
      setBuyErr(e instanceof Error ? e.message : "buy failed");
    } finally {
      setBuyBusy(null);
    }
  }

  async function runStaleDemo(staleId: string | null) {
    setStaleBusy(true);
    setStaleOut(null);
    const target = staleId ?? "999999";
    setStaleTarget(target);
    try {
      if (staleId !== null) {
        const r = await fetch("/api/buy", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ snapshotId: target }),
        });
        const j = (await r.json()) as { error?: string; code?: string; ok?: boolean };
        if (!r.ok) {
          setStaleOut(`POST /api/buy {snapshotId:${target}} → ${r.status} ${j.code ?? ""} ${j.error ?? "rejected"}`.trim());
        } else {
          setStaleOut(`unexpected success buying ${target} — limit may not be enforced`);
        }
      } else {
        const r = await fetch(`/api/quote/${target}`, { cache: "no-store" });
        const j = (await r.json()) as { error?: string; code?: string; ok?: boolean };
        setStaleOut(`GET /api/quote/${target} → ${r.status} ${j.code ?? ""} ${j.error ?? "rejected"}`.trim());
      }
    } catch (e) {
      setStaleOut(e instanceof Error ? e.message : "demo failed");
    } finally {
      setStaleBusy(false);
    }
  }

  async function runAgent() {
    setAgentBusy(true);
    setAgentErr(null);
    setAgentRes(null);
    try {
      const r = await fetch("/api/agent", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ question: agentQ }),
      });
      const j = (await r.json()) as AgentOk & { error?: string };
      if (!r.ok && !j.plan) throw new Error(j.error ?? `agent ${r.status}`);
      setAgentRes(j);
      if (j.executed) {
        void fetchMarket();
        void fetchBooks();
      }
    } catch (e) {
      setAgentErr(e instanceof Error ? e.message : "agent failed");
    } finally {
      setAgentBusy(false);
    }
  }

  const staleCandidate: ApiSnapshot | null = useMemo(() => {
    if (!market) return null;
    for (const d of market.datasets) {
      const s = d.snapshots.find((x) => nowSec - x.observedAt > x.limit);
      if (s) return s;
    }
    return null;
  }, [market, nowSec]);

  return (
    <div className="min-h-screen bg-[#070b0a] text-[#dfe9e4]">
      {/* top strip */}
      <header className="border-b border-[#1e2a25] bg-[#0b100e]">
        <div className="mx-auto flex max-w-[1440px] flex-wrap items-center gap-x-5 gap-y-1 px-4 py-2.5 font-mono text-[11px]">
          <h1 className="text-[13px] font-bold tracking-[0.22em] text-white">
            HALFLIFE<span className="text-[#34d399]">_</span>
          </h1>
          <span className="text-[#728a81]">data priced by staleness — fresher costs more</span>
          <a href="/sentinel" className="border border-[#1e5a42] px-2 py-0.5 text-[#34d399] transition-colors hover:bg-[#0b241b]">
            sentinel agent →
          </a>
          <span className="ml-auto text-[#8fa69c]">
            {market ? (
              <>
                <span className="text-[#34d399]">● LIVE</span> {market.chainName} · {market.network} · {market.asset.symbol}{" "}
                · fee payer <span className="text-white">{market.feePayer ?? "—"}</span> · buyer{" "}
                <span className="text-white">{market.buyer?.accountId ?? "no key"}</span>
                {market.buyer && (
                  <span className="tnum">
                    {" "}
                    · {market.buyer.balance} {market.asset.symbol} · {market.buyer.hbar} HBAR
                  </span>
                )}{" "}
                · seller <span className="text-white">{market.seller?.accountId ?? "—"}</span>
              </>
            ) : marketErr ? (
              <span className="text-[#f87171]">{marketErr}</span>
            ) : (
              "connecting to Hedera…"
            )}
          </span>
        </div>
      </header>

      <main className="mx-auto grid max-w-[1440px] grid-cols-1 gap-3 px-4 py-3 xl:grid-cols-[230px_minmax(0,1fr)_360px]">
        {/* ---- left: datasets ---- */}
        <div className="flex min-w-0 flex-col gap-3">
          <Panel title="Feeds">
            {!market ? (
              <p className="font-mono text-xs text-[#728a81]">{marketErr ? `error: ${marketErr}` : "loading feeds…"}</p>
            ) : market.datasets.length === 0 ? (
              <p className="font-mono text-xs text-[#728a81]">no datasets registered.</p>
            ) : (
              <ul className="flex flex-col gap-2">
                {market.datasets.map((d) => {
                  const sel = ds?.id === d.id;
                  return (
                    <li key={d.id}>
                      <button
                        onClick={() => {
                          setSelDs(d.id);
                          setActiveSnap(null);
                          setReceipt(null);
                          setBuyErr(null);
                        }}
                        aria-pressed={sel}
                        className={`w-full border px-2.5 py-2 text-left transition-colors focus-visible:outline-2 focus-visible:outline-[#34d399] ${
                          sel ? "border-[#34d399] bg-[#0d1f18]" : "border-[#1e2a25] bg-[#0e1412] hover:border-[#33503f]"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate font-mono text-[13px] font-bold text-white">{d.name}</span>
                          <span className="shrink-0 font-mono text-[10px] text-[#728a81]">#{d.id}</span>
                        </div>
                        <div className="tnum mt-1 font-mono text-[11px] text-[#8fa69c]">
                          maxAge {fmtAge(d.maxAge)} · {d.curve.halving ? `halving τ=${fmtAge(d.curve.halfLife)}` : "linear"} ·
                          payee {shortId(d.payee)}
                        </div>
                        <div className="tnum mt-1 flex justify-between font-mono text-[11px]">
                          <span className="text-[#728a81]">
                            fresh <span className="text-white">{d.freshCount}</span>/{d.snapshots.length}
                          </span>
                          <span className="text-[#34d399]">best {d.bestPrice ?? "—"}</span>
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </Panel>

          <Panel title="Ledger / books">
            {booksErr ? (
              <p className="font-mono text-xs text-[#f87171]">error: {booksErr}</p>
            ) : books.length === 0 ? (
              <p className="font-mono text-xs text-[#728a81]">no purchases yet.</p>
            ) : (
              <ul tabIndex={0} role="region" aria-label="Purchase ledger" className="tnum flex max-h-[420px] flex-col gap-2 overflow-auto font-mono text-[11px]">
                {books.map((b) => (
                  <li key={b.id} className="border border-[#1e2a25] px-2 py-1.5">
                    <div className="flex justify-between gap-2">
                      <span className="text-white">
                        #{b.snapshotId} <span className="text-[#728a81]">ds{b.datasetId}</span>
                      </span>
                      <span className="text-[#34d399]">{b.price} {b.asset}</span>
                    </div>
                    <div className="flex justify-between text-[#728a81]">
                      <span>age {fmtAge(b.age)}</span>
                      <span title={b.buyer}>{shortId(b.buyer)}</span>
                    </div>
                    <div className="mt-0.5">
                      <Tx hash={b.transactionId} url={b.hashscanUrl} />
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Panel>
        </div>

        {/* ---- center: curve + snapshots + buy ---- */}
        <div className="flex min-w-0 flex-col gap-3">
          <Panel
            title={ds ? `Decay curve — ${ds.slug}` : "Decay curve"}
            right={
              ds ? (
                <span className="tnum font-mono text-[11px] text-[#728a81]">
                  p0 <span className="text-white">{ds.curve.p0}</span> → floor{" "}
                  <span className="text-white">{ds.curve.floor}</span> · {ds.curve.halving ? "halving" : "linear"}
                </span>
              ) : undefined
            }
          >
            {!ds ? (
              <p className="font-mono text-xs text-[#728a81]">
                {marketErr ? "market unavailable — retrying…" : "loading curve…"}
              </p>
            ) : (
              <>
                <DecayChart ds={ds} nowSec={nowSec} activeId={activeSnap} decimals={decimals} symbol={symbol} />
                <div className="tnum mt-1 flex flex-wrap gap-x-4 font-mono text-[11px] text-[#728a81]">
                  <span>
                    <span className="mr-1 inline-block h-2 w-2 rounded-full bg-[#34d399]" />
                    fresh snapshot — price ticks down every second.
                  </span>
                  <span>
                    <span className="mr-1 inline-block h-2 w-2 rounded-full border-2 border-[#f87171]" />
                    stale — past limit, unbuyable
                  </span>
                  <span className="ml-auto">
                    frozen curve basis{activeSnap ? ` · snapshot #${activeSnap}` : ds.snapshots[0] ? ` · snapshot #${ds.snapshots[0].id}` : ""}
                  </span>
                </div>
              </>
            )}
          </Panel>

          <Panel title={ds ? `Snapshots — ${ds.slug}` : "Snapshots"}>
            {!ds ? (
              <p className="font-mono text-xs text-[#728a81]">
                {marketErr ? "market unavailable — retrying…" : "loading…"}
              </p>
            ) : ds.snapshots.length === 0 ? (
              <p className="font-mono text-xs text-[#728a81]">no snapshots for this feed.</p>
            ) : (
              <div className="overflow-x-auto" tabIndex={0} role="region" aria-label={`Snapshot table scroll area for ${ds.slug}`}>
                <table className="tnum w-full font-mono text-[12px]">
                  <thead>
                    <tr className="text-left text-[10px] tracking-[0.14em] text-[#728a81] uppercase">
                      <th scope="col" className="px-2 py-1 font-medium">id</th>
                      <th scope="col" className="px-2 py-1 font-medium">age</th>
                      <th scope="col" className="px-2 py-1 text-right font-medium">price {symbol}</th>
                      <th scope="col" className="px-2 py-1 font-medium">state</th>
                      <th scope="col" className="px-2 py-1 font-medium">seller</th>
                      <th scope="col" className="px-2 py-1 text-right font-medium">action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[...ds.snapshots]
                      .sort((a, b) => Number(a.id) - Number(b.id))
                      .map((s) => {
                        const age = Math.max(0, nowSec - s.observedAt);
                        const v = livePriceAtomic(s, age, demandCount, decimals);
                        const stale = age > s.limit;
                        const busy = buyBusy === s.id;
                        return (
                          <tr
                            key={s.id}
                            className={`border-t border-[#1a241f] ${activeSnap === s.id ? "bg-[#0d1f18]" : ""}`}
                          >
                            <td className="px-2 py-1.5 text-white">#{s.id}</td>
                            <td className={`px-2 py-1.5 ${stale ? "text-[#f87171]" : "text-[#dfe9e4]"}`}>{fmtAge(age)}</td>
                            <td className="px-2 py-1.5 text-right text-[#34d399]">{formatAmount(v, decimals)}</td>
                            <td className="px-2 py-1.5">
                              <Badge fresh={!stale} />
                            </td>
                            <td className="px-2 py-1.5 text-[#8fa69c]" title={s.seller}>
                              {shortId(s.seller)}
                            </td>
                            <td className="px-2 py-1.5 text-right">
                              {stale ? (
                                <span
                                  title="past limit"
                                  className="inline-block cursor-not-allowed border border-[#5c2626] bg-[#241012] px-3 py-1 font-mono text-[11px] font-bold text-[#f87171] opacity-60"
                                >
                                  STALE
                                </span>
                              ) : (
                                <button
                                  disabled={busy}
                                  onClick={() => void buy(s.id)}
                                  aria-label={`Buy snapshot ${s.id}`}
                                  className="border border-[#34d399] bg-[#0b241b] px-3 py-1 font-mono text-[11px] font-bold text-[#34d399] transition-colors hover:bg-[#34d399] hover:text-black disabled:opacity-40"
                                >
                                  {busy ? "…" : "BUY"}
                                </button>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                  </tbody>
                </table>
              </div>
            )}
            {buyErr && (
              <p role="alert" className="mt-2 border border-[#5c2626] bg-[#241012] px-2 py-1.5 font-mono text-[11px] text-[#f87171]">
                buy rejected: {buyErr}
              </p>
            )}
          </Panel>

          <Panel
            title="Buy receipt"
            right={<span className="font-mono text-[10px] text-[#728a81]">x402 · exact scheme · server-side buyer</span>}
          >
            {!buyBusy && !receipt ? (
              <p className="font-mono text-xs text-[#728a81]">
                no purchase yet — click BUY on a fresh snapshot. steps: quote → 402 challenge → Hedera settlement →
                delivered.
              </p>
            ) : (
              <ol className="flex flex-col gap-1.5 font-mono text-[12px]" aria-label="x402 settlement steps">
                {buyBusy && !receipt ? (
                  <li className="border border-[#34d399] px-2 py-1.5 text-white">
                    ▸ settling snapshot #{buyBusy} via x402 — quote, challenge, Hedera transfer, delivery…
                  </li>
                ) : (
                  (receipt?.steps ?? []).map((s, i) => (
                    <li
                      key={`${s.step}-${i}`}
                      className={`flex items-center justify-between gap-2 border px-2 py-1.5 ${
                        s.ok ? "border-[#134e3a] text-[#34d399]" : "border-[#5c2626] text-[#f87171]"
                      }`}
                    >
                      <span>
                        {s.ok ? "✓ " : "✕ "}{i + 1} · {s.step}
                      </span>
                      <span className="truncate text-right text-[#8fa69c]">{s.detail ?? ""}</span>
                    </li>
                  ))
                )}
              </ol>
            )}
            {receipt && (
              <>
                <dl className="tnum mt-2 grid grid-cols-2 gap-x-4 gap-y-1 font-mono text-[12px] sm:grid-cols-4">
                  <div>
                    <dt className="text-[10px] tracking-widest text-[#728a81] uppercase">snapshot</dt>
                    <dd className="text-white">#{receipt.snapshotId}</dd>
                  </div>
                  <div>
                    <dt className="text-[10px] tracking-widest text-[#728a81] uppercase">age bought</dt>
                    <dd className="text-white">{fmtAge(Number(receipt.age))}</dd>
                  </div>
                  <div>
                    <dt className="text-[10px] tracking-widest text-[#728a81] uppercase">quoted → paid</dt>
                    <dd className="text-white">
                      {receipt.quoted} → <span className="text-[#34d399]">{receipt.paid}</span> {receipt.asset}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[10px] tracking-widest text-[#728a81] uppercase">network</dt>
                    <dd className="text-white">{receipt.network}</dd>
                  </div>
                  <div>
                    <dt className="text-[10px] tracking-widest text-[#728a81] uppercase">payer</dt>
                    <dd className="break-all text-white" title={receipt.payer ?? ""}>{receipt.payer ? shortId(receipt.payer) : "—"}</dd>
                  </div>
                  <div>
                    <dt className="text-[10px] tracking-widest text-[#728a81] uppercase">payTo</dt>
                    <dd className="break-all text-white" title={receipt.payTo}>{shortId(receipt.payTo)}</dd>
                  </div>
                  <div className="col-span-2">
                    <dt className="text-[10px] tracking-widest text-[#728a81] uppercase">transaction</dt>
                    <dd>
                      <Tx hash={receipt.transactionId} url={receipt.hashscanUrl} />
                    </dd>
                  </div>
                  <div className="col-span-2">
                    <dt className="text-[10px] tracking-widest text-[#728a81] uppercase">payloadHash</dt>
                    <dd className="break-all text-[#8fa69c]" title={receipt.payloadHash}>{receipt.payloadHash}</dd>
                  </div>
                </dl>
                {receipt.challenge && receipt.challenge.length > 0 && (
                  <div className="mt-2 border border-[#1e2a25] bg-[#070b0a] p-2">
                    <p className="font-mono text-[10px] tracking-widest text-[#728a81] uppercase">x402 accepts</p>
                    <ul className="tnum mt-1 flex flex-col gap-1 font-mono text-[11px] text-[#8fa69c]">
                      {receipt.challenge.map((c, i) => (
                        <li key={i} className="break-all">
                          <span className="text-white">{c.scheme}</span> {c.network}{" "}
                          <span className="text-[#34d399]">{formatAmount(bigSafe(c.amount), decimals)} {symbol}</span>{" "}
                          ({c.amount} atomic) {c.asset} → <span className="text-white">{c.payTo}</span> · feePayer{" "}
                          {feePayerOf(c.extra)} · timeout {c.maxTimeoutSeconds}s
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                <details className="mt-2 border border-[#1e2a25] bg-[#070b0a]">
                  <summary className="cursor-pointer px-2 py-1.5 font-mono text-[11px] text-[#8fa69c] hover:text-white">
                    payload preview
                  </summary>
                  <pre className="max-h-[240px] overflow-auto border-t border-[#1e2a25] p-2 font-mono text-[11px] text-[#dfe9e4]">
                    {JSON.stringify(receipt.payload, null, 2) ?? "null"}
                  </pre>
                </details>
              </>
            )}
          </Panel>

          <Panel
            title="Honest failure demo"
            right={<span className="font-mono text-[10px] text-[#728a81]">410 = STALE, unbuyable</span>}
          >
            <p className="font-mono text-[11px] text-[#8fa69c]">
              {staleCandidate
                ? `snapshot #${staleCandidate.id} is past its freshness limit — attempting to buy it must fail.`
                : "all snapshots are currently fresh, so this demo targets a nonexistent snapshot to show the rejection path."}
            </p>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <button
                onClick={() => void runStaleDemo(staleCandidate?.id ?? null)}
                disabled={staleBusy}
                className="border border-[#7a4a2b] bg-[#221510] px-3 py-1.5 font-mono text-[11px] font-bold text-[#e8a04c] transition-colors hover:bg-[#7a4a2b] hover:text-black disabled:opacity-40"
              >
                {staleBusy
                  ? "attempting…"
                  : staleOut && staleTarget
                    ? `TRY BUY #${staleTarget} (STALE)`
                    : `TRY BUY ${staleCandidate ? `#${staleCandidate.id} (STALE)` : "#999999 (missing)"}`}
              </button>
              {staleOut && (
                <p role="alert" className="tnum min-w-0 flex-1 border border-[#5c2626] bg-[#241012] px-2 py-1.5 font-mono text-[11px] break-all text-[#f87171]">
                  {staleOut}
                </p>
              )}
            </div>
          </Panel>
        </div>

        {/* ---- right: agent + feed + seller ---- */}
        <div className="flex min-w-0 flex-col gap-3">
          <Panel title="Market agent" right={<span className="font-mono text-[10px] text-[#728a81]">LLM · POST /api/agent</span>}>
            <label htmlFor="agent-q" className="font-mono text-[11px] text-[#8fa69c]">
              instruction
            </label>
            <textarea
              id="agent-q"
              value={agentQ}
              onChange={(e) => setAgentQ(e.target.value)}
              rows={3}
              className="mt-1 w-full border border-[#1e2a25] bg-[#070b0a] px-2 py-1.5 font-mono text-[12px] text-white focus:border-[#34d399]"
            />
            <button
              onClick={() => void runAgent()}
              disabled={agentBusy || agentQ.trim().length === 0}
              className="mt-2 w-full border border-[#34d399] bg-[#0b241b] px-3 py-2 font-mono text-[12px] font-bold tracking-widest text-[#34d399] transition-colors hover:bg-[#34d399] hover:text-black disabled:opacity-40"
            >
              {agentBusy ? "AGENT REASONING…" : "ASK AGENT ▸"}
            </button>
            {agentErr && (
              <p role="alert" className="mt-2 border border-[#5c2626] bg-[#241012] px-2 py-1.5 font-mono text-[11px] text-[#f87171]">
                agent error: {agentErr}
                {(agentErr.includes("OPENCODE") || agentErr.includes("opencode-go")) && (
                  <span className="mt-1 block text-[#8fa69c]">
                    check OPENCODE_API_KEY and OPENCODE_MODEL in the server environment
                  </span>
                )}
              </p>
            )}
            {agentRes && (
              <div className="mt-2 border border-[#1e2a25] bg-[#070b0a] p-2 font-mono text-[11px]">
                <div className="flex items-center justify-between">
                  <span className="tracking-widest text-[#728a81] uppercase">plan</span>
                  <span
                    className={`border px-1.5 py-px text-[10px] tracking-wider ${
                      agentRes.plan.action === "buy"
                        ? "border-[#134e3a] text-[#34d399]"
                        : "border-[#4a4a2b] text-[#e8c84c]"
                    }`}
                  >
                    {agentRes.plan.action.toUpperCase()}
                  </span>
                </div>
                <p className="mt-1 text-white">
                  {agentRes.plan.snapshotId ? `snapshot #${agentRes.plan.snapshotId} · ` : ""}
                  {agentRes.plan.maxPrice ? `cap ${agentRes.plan.maxPrice} ${symbol} · ` : ""}
                  {agentRes.executed ? "EXECUTED ✓" : "not executed"}
                </p>
                <p className="mt-1 text-[#8fa69c]">“{agentRes.plan.reason}”</p>
                {agentRes.note && <p className="mt-1 text-[#e8c84c]">{agentRes.note}</p>}
                {agentRes.receipt && (
                  <dl className="tnum mt-2 grid grid-cols-2 gap-1 border-t border-[#1e2a25] pt-2">
                    <div>
                      <dt className="text-[10px] text-[#728a81]">paid</dt>
                      <dd className="text-[#34d399]">{agentRes.receipt.paid} {agentRes.receipt.asset}</dd>
                    </div>
                    <div>
                      <dt className="text-[10px] text-[#728a81]">age</dt>
                      <dd className="text-white">{fmtAge(Number(agentRes.receipt.age))}</dd>
                    </div>
                    <div className="col-span-2">
                      <dt className="text-[10px] text-[#728a81]">tx</dt>
                      <dd>
                        <Tx hash={agentRes.receipt.transactionId} url={agentRes.receipt.hashscanUrl} />
                      </dd>
                    </div>
                  </dl>
                )}
                {agentRes.error && <p className="mt-1 break-all text-[#f87171]">{agentRes.error}</p>}
                {agentRes.raw && <p className="mt-1 break-all text-[#728a81]">{agentRes.raw}</p>}
              </div>
            )}
          </Panel>

          <Panel title="Feed detail">
            {!ds ? (
              <p className="font-mono text-xs text-[#728a81]">
                {marketErr ? "market unavailable — retrying…" : "—"}
              </p>
            ) : (
              <dl className="tnum grid grid-cols-2 gap-x-3 gap-y-1.5 font-mono text-[11px]">
                <div>
                  <dt className="text-[10px] tracking-widest text-[#728a81] uppercase">feed</dt>
                  <dd className="text-white">{ds.slug}</dd>
                </div>
                <div>
                  <dt className="text-[10px] tracking-widest text-[#728a81] uppercase">active</dt>
                  <dd className={ds.active ? "text-[#34d399]" : "text-[#f87171]"}>{String(ds.active)}</dd>
                </div>
                <div>
                  <dt className="text-[10px] tracking-widest text-[#728a81] uppercase">curve</dt>
                  <dd className="text-white">{ds.curve.halving ? `halving τ=${fmtAge(ds.curve.halfLife)}` : `linear aMax=${fmtAge(ds.curve.aMax)}`}</dd>
                </div>
                <div>
                  <dt className="text-[10px] tracking-widest text-[#728a81] uppercase">maxAge</dt>
                  <dd className="text-white">{fmtAge(ds.maxAge)}</dd>
                </div>
                <div className="col-span-2">
                  <dt className="text-[10px] tracking-widest text-[#728a81] uppercase">payee</dt>
                  <dd className="break-all text-[#8fa69c]">{ds.payee}</dd>
                </div>
                <div className="col-span-2">
                  <dt className="text-[10px] tracking-widest text-[#728a81] uppercase">publisher</dt>
                  <dd className="break-all text-[#8fa69c]">{ds.publisher}</dd>
                </div>
                <div className="col-span-2">
                  <dt className="text-[10px] tracking-widest text-[#728a81] uppercase">source</dt>
                  <dd className="break-all text-[#8fa69c]">{ds.source}{ds.feedUrl ? ` · ${ds.feedUrl}` : ""}</dd>
                </div>
                <div className="col-span-2">
                  <dt className="text-[10px] tracking-widest text-[#728a81] uppercase">demand</dt>
                  <dd className="text-[#8fa69c]">
                    {market?.demandEnabled
                      ? `live ${ds.effectiveDemand} · baseline ${ds.demandParams.baseline} · k ${ds.demandParams.k}`
                      : "off (baseline 0)"}
                  </dd>
                </div>
                <div className="col-span-2">
                  <dt className="text-[10px] tracking-widest text-[#728a81] uppercase">x402 settlement</dt>
                  <dd className="break-all text-[#8fa69c]">
                    {market?.asset.id} {symbol} · {market?.network} · facilitator {market?.facilitatorUrl}
                  </dd>
                </div>
              </dl>
            )}
          </Panel>

          <SellerPanel />
        </div>
      </main>

      {/* footer status strip */}
      <footer className="border-t border-[#1e2a25] bg-[#0b100e]">
        <div className="tnum mx-auto flex max-w-[1440px] flex-wrap gap-x-5 gap-y-1 px-4 py-2 font-mono text-[10px] text-[#728a81]">
          {market ? (
            <>
              <span>
                facilitator <span className="break-all text-[#8fa69c]">{market.facilitatorUrl}</span>
              </span>
              <span>
                asset <span className="text-[#8fa69c]">{market.asset.id} ({market.asset.symbol}, {market.asset.decimals}dp)</span>
              </span>
              <span>
                quote TTL <span className="text-[#8fa69c]">{market.quoteTtlSeconds}s</span>
              </span>
              <span className="ml-auto">client recomputes price every 1s · reconciles with server every 4s</span>
              <span>quotes freeze price at ?at=</span>
            </>
          ) : (
            <span>awaiting market state…</span>
          )}
        </div>
      </footer>
    </div>
  );
}
