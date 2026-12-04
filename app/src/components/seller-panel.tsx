"use client";

import { useCallback, useEffect, useState } from "react";

type SellerLatest = {
  id: string;
  age: number;
  price: string;
  priceAtomic: string;
  fresh: boolean;
  observedAt: number;
  payloadHash: string;
};

type SellerRow = {
  datasetId: string;
  slug: string;
  name: string;
  symbol: string;
  source: string;
  feedUrl: string;
  payee: string;
  publisher: string;
  active: boolean;
  maxAge: number;
  curve: { p0: string; floor: string; aMax: number; halfLife: number; halving: boolean };
  freshCount: number;
  latest: SellerLatest | null;
};

type RegisterOk = { ok: true; dataset: { id: string; slug: string; name: string; symbol: string } };
type PostOk = {
  ok: true;
  datasetId: string;
  feed: string;
  posted: boolean;
  reason?: string;
  snapshotId?: string;
  payloadHash: string;
  observedAt: number;
  ageSeconds: number;
  display: string;
  sourceLabel: string;
};

function fmtAge(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "—";
  const d = Math.floor(seconds / 86_400);
  const h = Math.floor((seconds % 86_400) / 3_600);
  const m = Math.floor((seconds % 3_600) / 60);
  const s = Math.floor(seconds % 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

const inputCls =
  "border border-[#1e2a25] bg-[#070b0a] px-2 py-1 font-mono text-[11px] text-white focus:border-[#34d399]";

export default function SellerPanel() {
  const [sellers, setSellers] = useState<SellerRow[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000));

  const [name, setName] = useState("Halflife Equities");
  const [symbol, setSymbol] = useState("AAPL");
  const [feedUrl, setFeedUrl] = useState("");
  const [p0, setP0] = useState("1.00");
  const [floor, setFloor] = useState("0.05");
  const [aMax, setAMax] = useState("86400");
  const [halfLife, setHalfLife] = useState("3600");
  const [halving, setHalving] = useState(false);
  const [maxAge, setMaxAge] = useState("3600");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<RegisterOk | null>(null);
  const [formErr, setFormErr] = useState<string | null>(null);

  const [postBusy, setPostBusy] = useState<string | null>(null);
  const [postOut, setPostOut] = useState<{ id: string; text: string; ok: boolean } | null>(null);

  const load = useCallback(async () => {
    try {
      const response = await fetch("/api/seller", { cache: "no-store" });
      const body = (await response.json()) as { sellers?: SellerRow[]; error?: string };
      if (!response.ok) throw new Error(body.error ?? "seller feed unavailable");
      setSellers(body.sellers ?? []);
      setErr(null);
    } catch (error) {
      setErr(error instanceof Error ? error.message : "seller feed unavailable");
    }
  }, []);

  useEffect(() => {
    const initial = setTimeout(() => void load(), 0);
    const poll = setInterval(() => void load(), 4_000);
    const tick = setInterval(() => setNowSec(Math.floor(Date.now() / 1000)), 1_000);
    return () => {
      clearTimeout(initial);
      clearInterval(poll);
      clearInterval(tick);
    };
  }, [load]);

  async function register() {
    setBusy(true);
    setFormErr(null);
    setResult(null);
    try {
      const response = await fetch("/api/seller/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: name.trim(),
          symbol: symbol.trim(),
          feedUrl: feedUrl.trim(),
          p0: p0.trim(),
          floor: floor.trim(),
          aMax: Number(aMax),
          halfLife: Number(halfLife),
          halving,
          maxAge: Number(maxAge),
        }),
      });
      const body = (await response.json()) as RegisterOk & { error?: string; code?: string };
      if (!response.ok) throw new Error(`${response.status} ${body.code ?? ""} ${body.error ?? "registration failed"}`.trim());
      setResult(body);
      await load();
    } catch (error) {
      setFormErr(error instanceof Error ? error.message : "registration failed");
    } finally {
      setBusy(false);
    }
  }

  async function post(datasetId: string) {
    setPostBusy(datasetId);
    setPostOut(null);
    try {
      const response = await fetch("/api/seller/post", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ datasetId }),
      });
      const body = (await response.json()) as PostOk & { error?: string; code?: string };
      if (!response.ok) throw new Error(`${response.status} ${body.code ?? ""} ${body.error ?? "post failed"}`.trim());
      setPostOut({
        id: datasetId,
        ok: true,
        text: body.posted
          ? `posted #${body.snapshotId ?? "?"} · ${body.display} · ${body.sourceLabel}`
          : `no post — ${body.reason ?? "source unchanged"}`,
      });
      await load();
    } catch (error) {
      setPostOut({ id: datasetId, ok: false, text: error instanceof Error ? error.message : "post failed" });
    } finally {
      setPostBusy(null);
    }
  }

  return (
    <section className="border border-[#1e2a25] bg-[#0e1412]" aria-label="Seller panel">
      <header className="flex items-center justify-between gap-2 border-b border-[#1e2a25] px-3 py-2">
        <h2 className="font-mono text-[11px] font-semibold tracking-[0.18em] text-[#8fa69c] uppercase">
          Seller feed
        </h2>
        <span className="font-mono text-[10px] text-[#728a81]">POST /api/seller/post</span>
      </header>
      <div className="p-3">
        {err && (
          <p role="alert" className="mb-2 border border-[#5c2626] bg-[#241012] px-2 py-1.5 font-mono text-[11px] text-[#f87171]">
            {err}
          </p>
        )}

        {sellers.length === 0 && !err ? (
          <p className="font-mono text-[11px] text-[#728a81]">no registered sellers</p>
        ) : (
          <ul className="flex flex-col gap-2" role="region" aria-label="Seller datasets">
            {sellers.map((seller) => {
              const liveAge = seller.latest ? Math.max(0, nowSec - seller.latest.observedAt) : null;
              const stalled = liveAge !== null && liveAge > seller.maxAge;
              const posting = postBusy === seller.datasetId;
              return (
                <li key={seller.datasetId} className="border border-[#1e2a25] bg-[#070b0a] p-2 font-mono text-[11px]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-white">
                      {seller.name} <span className="text-[#728a81]">#{seller.datasetId}</span>
                    </span>
                    <span
                      className={`shrink-0 border px-1.5 py-px text-[10px] tracking-wider ${
                        seller.latest?.fresh && !stalled
                          ? "border-[#134e3a] text-[#34d399]"
                          : "border-[#5c2626] text-[#f87171]"
                      }`}
                    >
                      {seller.latest?.fresh && !stalled ? "LIVE" : "STALE"}
                    </span>
                  </div>
                  <div className="tnum mt-1 flex flex-wrap gap-x-3 text-[10px] text-[#728a81]">
                    <span>{seller.symbol}</span>
                    <span>
                      age <span className="text-[#8fa69c]">{liveAge === null ? "—" : fmtAge(liveAge)}</span>
                    </span>
                    <span>
                      price <span className="text-[#34d399]">{seller.latest?.price ?? "—"}</span>
                    </span>
                    <span>
                      maxAge <span className="text-[#8fa69c]">{fmtAge(seller.maxAge)}</span>
                    </span>
                  </div>
                  <p className="mt-1 truncate text-[10px] text-[#728a81]" title={seller.feedUrl}>{seller.feedUrl || "no feed url"}</p>
                  <button
                    onClick={() => void post(seller.datasetId)}
                    disabled={posting}
                    aria-label={`Post snapshot for dataset ${seller.datasetId}`}
                    className="mt-1.5 w-full border border-[#7a4a2b] bg-[#221510] px-2 py-1 font-mono text-[11px] font-bold tracking-widest text-[#e8a04c] transition-colors hover:bg-[#7a4a2b] hover:text-black disabled:opacity-40"
                  >
                    {posting ? "POSTING…" : "POST ▸"}
                  </button>
                  {postOut?.id === seller.datasetId && (
                    <p
                      role={postOut.ok ? "status" : "alert"}
                      className={`mt-1.5 break-all px-2 py-1 font-mono text-[10px] ${
                        postOut.ok
                          ? "border border-[#134e3a] bg-[#0b241b] text-[#34d399]"
                          : "border border-[#5c2626] bg-[#241012] text-[#f87171]"
                      }`}
                    >
                      {postOut.text}
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
        )}

        <div className="mt-3 border-t border-[#1e2a25] pt-2">
          <p className="font-mono text-[10px] tracking-widest text-[#728a81] uppercase">register as seller</p>
          <div className="mt-1 grid grid-cols-2 gap-1.5">
            <input aria-label="seller name" value={name} onChange={(event) => setName(event.target.value)} placeholder="name" className={inputCls} />
            <input aria-label="symbol" value={symbol} onChange={(event) => setSymbol(event.target.value)} placeholder="symbol" className={inputCls} />
            <input aria-label="feed url" value={feedUrl} onChange={(event) => setFeedUrl(event.target.value)} placeholder="feed url (required)" className={`${inputCls} col-span-2`} />
            <input aria-label="fresh price p0" value={p0} onChange={(event) => setP0(event.target.value)} placeholder="p0" title="fresh price" className={inputCls} />
            <input aria-label="floor price" value={floor} onChange={(event) => setFloor(event.target.value)} placeholder="floor" title="floor price" className={inputCls} />
            <input aria-label="linear horizon aMax seconds" value={aMax} onChange={(event) => setAMax(event.target.value)} placeholder="aMax (s)" title="aMax seconds" className={inputCls} />
            <input aria-label="halving period seconds" value={halfLife} onChange={(event) => setHalfLife(event.target.value)} placeholder="halfLife (s)" title="halfLife seconds" className={inputCls} />
            <input aria-label="max age seconds" value={maxAge} onChange={(event) => setMaxAge(event.target.value)} placeholder="maxAge (s)" title="maxAge seconds" className={inputCls} />
            <label className="col-span-2 flex cursor-pointer items-center gap-2 font-mono text-[11px] text-[#8fa69c]">
              <input type="checkbox" checked={halving} onChange={(event) => setHalving(event.target.checked)} aria-label="halving curve" className="accent-[#34d399]" />
              halving curve (unchecked = linear)
            </label>
          </div>
          <button
            onClick={() => void register()}
            disabled={busy || name.trim().length === 0 || symbol.trim().length === 0 || feedUrl.trim().length === 0}
            className="mt-2 w-full border border-[#34d399] bg-[#0b241b] px-3 py-1.5 font-mono text-[11px] font-bold tracking-widest text-[#34d399] transition-colors hover:bg-[#34d399] hover:text-black disabled:opacity-40"
          >
            {busy ? "REGISTERING…" : "REGISTER DATASET ▸"}
          </button>
          {formErr && (
            <p role="alert" className="mt-2 break-all border border-[#5c2626] bg-[#241012] px-2 py-1.5 font-mono text-[11px] text-[#f87171]">
              {formErr}
            </p>
          )}
          {result && (
            <dl className="tnum mt-2 grid grid-cols-2 gap-1 border border-[#134e3a] bg-[#0b241b] p-2 font-mono text-[10px]">
              <div>
                <dt className="text-[#728a81]">dataset</dt>
                <dd className="text-[#34d399]">#{result.dataset.id}</dd>
              </div>
              <div>
                <dt className="text-[#728a81]">slug</dt>
                <dd className="truncate text-white">{result.dataset.slug}</dd>
              </div>
            </dl>
          )}
        </div>
      </div>
    </section>
  );
}
