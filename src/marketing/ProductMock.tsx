import { useEffect, useRef, useState, type KeyboardEvent } from "react";

type MockTab = "reports" | "assistant" | "creatives";

/** Illustrative report rows that sum cleanly to the headline KPI tiles. */
const ROWS = [
  { name: "Propeller · Casino DE", clicks: 82_410, conv: 124, revenue: 14_832, cost: 9_140 },
  { name: "Adcash · Sports BR", clicks: 41_902, conv: 75, revenue: 9_054, cost: 6_912 },
  { name: "RichAds · Casino CA", clicks: 12_775, conv: 60, revenue: 7_152, cost: 6_061 },
  { name: "TrafficStars · AU", clicks: 111_304, conv: 44, revenue: 5_453, cost: 6_196 },
];

const CREATIVES = [
  { label: "Banner A · Bonus Spin", clicks: 38_420, regs: 412, ftds: 68, ftdCr: "0.18%", status: "Winner · 95% z-test" },
  { label: "Banner B · Instant Cash", clicks: 37_910, regs: 318, ftds: 41, ftdCr: "0.11%", status: "Control" },
  { label: "Banner C · VIP Match", clicks: 14_205, regs: 96, ftds: 11, ftdCr: "0.08%", status: "Underperforming" },
];

const PROFIT_BY_DAY = [640, 910, 820, 1_240, 1_090, 1_530, 1_952];

const number = (value: number) => value.toLocaleString("en-US");
const money = (value: number) => `$${value.toLocaleString("en-US")}`;
const roi = (revenue: number, cost: number) => ((revenue - cost) / cost) * 100;

const total = ROWS.reduce(
  (sum, row) => ({
    clicks: sum.clicks + row.clicks,
    conv: sum.conv + row.conv,
    revenue: sum.revenue + row.revenue,
    cost: sum.cost + row.cost,
  }),
  { clicks: 0, conv: 0, revenue: 0, cost: 0 },
);

const MOMENTS = [
  "I found four PropellerAds zones that spent $614 without a first deposit.",
  "With approval, I excluded those zones so spend could go to placements that convert.",
  "Daily profit rose from $1,090 to $1,952 after the change. I’ll keep watching ROI.",
];

export function ProfitPreview() {
  const preview = useRef<HTMLElement>(null);
  const [playing, setPlaying] = useState(false);
  const [moment, setMoment] = useState(3);
  const [reducedMotion, setReducedMotion] = useState(false);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting));
    observer.observe(preview.current!);
    function syncMotion() {
      setReducedMotion(reduced.matches);
      if (reduced.matches) {
        setPlaying(false);
        setMoment(3);
      }
    }
    syncMotion();
    reduced.addEventListener("change", syncMotion);
    if (!reduced.matches) {
      setMoment(0);
      setPlaying(true);
    }
    return () => {
      observer.disconnect();
      reduced.removeEventListener("change", syncMotion);
    };
  }, []);

  useEffect(() => {
    if (!visible || !playing || moment >= 2) return;
    const timer = window.setTimeout(() => {
      setMoment(moment + 1);
    }, 3200);
    return () => window.clearTimeout(timer);
  }, [visible, playing, moment]);

  const days = PROFIT_BY_DAY.slice(0, moment >= 2 ? 7 : 5);
  const last = PROFIT_BY_DAY.length - 1;
  const step = 540 / last;
  const peak = Math.max(...PROFIT_BY_DAY);
  const heights = PROFIT_BY_DAY.map((value) => 240 - (value / peak) * 216);
  const curve = heights.map((y, i) => {
    const x = i * step;
    const mid = x - step / 2;
    return i === 0 ? `M0 ${y}` : `C${mid} ${heights[i - 1]} ${mid} ${y} ${x} ${y}`;
  }).join(" ");

  return (
    <figure ref={preview} className="mk-preview mx-auto w-full max-w-xl" data-moment={moment} data-running={playing && visible}>
      <figcaption className="mk-muted text-sm font-medium">Net profit · 7-day simulation</figcaption>
      <div className="mt-1 flex items-center gap-4">
        <strong className="text-5xl font-semibold tracking-tight sm:text-6xl">{money(days.reduce((sum, day) => sum + day, 0))}</strong>
        <span className="rounded-full bg-[#e6fac2] px-3 py-1 text-sm font-semibold text-[#365611]">
          {moment >= 2 ? `+${roi(total.revenue, total.cost).toFixed(1)}% ROI` : "Day 5 of 7"}
        </span>
      </div>
      <svg viewBox="0 0 540 310" className="w-full overflow-visible" role="img"
        aria-label={`Daily profit in dollars, oldest to newest: ${days.join(", ")}`}>
        <defs>
          <linearGradient id="profit-wash" x1="0" x2="0" y1="0" y2="1">
            <stop stopColor="#b4f042" stopOpacity=".78" />
            <stop offset="1" stopColor="#b4f042" stopOpacity="0" />
          </linearGradient>
        </defs>
        <g className="mk-profit-plot" onAnimationEnd={() => { setMoment(3); setPlaying(false); }}>
          <path d={`${curve} V310 H0 Z`} fill="url(#profit-wash)" className="[mask-image:linear-gradient(to_right,transparent,black_14%,black_88%,transparent)]" />
          <path d={curve} fill="none" stroke="#73b20c" strokeWidth="4" strokeLinecap="round" />
          <circle cx="540" cy={heights[last]} r="17" fill="#b4f042" opacity=".4" />
          {heights.map((y, i) => (
            <circle key={i} cx={i * step} cy={y} r={i === last ? 8 : 5} fill="#fff" stroke="#639e06" strokeWidth="3" />
          ))}
        </g>
        <g transform={`translate(${4 * step} ${heights[4]})`}>
          <circle r="19" fill="#b4f042" opacity=".55" />
          <circle r="10" stroke="white" strokeWidth="3" fill="#151515" />
          <path d="M0 -12 V-42" stroke="#151515" strokeDasharray="3 3" />
          <rect x="-58" y="-68" width="116" height="28" rx="14" fill="#151515" />
          <text y="-49" textAnchor="middle" fill="#b4f042" fontSize="15" fontWeight="600">
            {moment === 0 ? "Spend alert" : "AI adjusted"}
          </text>
        </g>
      </svg>
      <div className="relative mr-[3%] ml-auto -mt-[21%] max-w-[21rem] rounded-2xl bg-white p-5 shadow-[0_14px_38px_-12px_#26390833] ring-1 ring-black/5">
        <div className="flex items-center gap-2 font-semibold">
          <img src="/logo.svg" alt="" width="24" height="24" /> Ask Capve
          <button type="button" className="mk-muted ml-auto min-h-8 px-1 text-sm font-medium underline-offset-4 hover:underline active:opacity-70"
            onClick={() => {
              if (reducedMotion) {
                setMoment(moment === 3 ? 0 : moment === 0 ? 1 : 3);
                return;
              }
              if (!playing && moment === 3) setMoment(0);
              setPlaying(!playing);
            }}>
            {reducedMotion ? (moment >= 2 ? "View steps" : "Next") : playing ? "Pause" : moment === 3 ? "Replay" : "Resume"}
          </button>
        </div>
        <p className="mt-2 min-h-[4.875em] text-sm leading-relaxed">{MOMENTS[Math.min(moment, 2)]}</p>
      </div>
    </figure>
  );
}

const TABS: Array<{ id: MockTab; label: string; path: string }> = [
  { id: "reports", label: "Profit & FTDs", path: "capve.app/app/reports" },
  { id: "assistant", label: "Ask Capve AI", path: "capve.app/app · Ask Capve" },
  { id: "creatives", label: "Creative Z-Test", path: "capve.app/app/campaigns/creatives" },
];

export function ProductMock() {
  const [tab, setTab] = useState<MockTab>("reports");
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  function onTabKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % TABS.length;
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + TABS.length) % TABS.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = TABS.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    setTab(TABS[nextIndex].id);
    tabRefs.current[nextIndex]?.focus();
  }

  const max = Math.max(...PROFIT_BY_DAY);
  const points = PROFIT_BY_DAY.map((value, index) => {
    const x = (index / (PROFIT_BY_DAY.length - 1)) * 300;
    const y = 70 - (value / max) * 60;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });

  const activePath = TABS.find((item) => item.id === tab)?.path ?? TABS[0].path;

  return (
    <figure aria-label="Interactive Capve product preview with illustrative data" className="mk-mock">
      <div className="mk-mock-bar flex-wrap gap-y-2">
        <span className="hidden min-w-0 items-center gap-1.5 @min-[540px]:inline-flex">
          <i />
          <i />
          <i />
          <span className="ml-1.5 truncate text-[11px]">{activePath}</span>
        </span>
        <div className="mx-auto flex max-w-full shrink-0 flex-wrap justify-center gap-1 @min-[540px]:mr-0" role="tablist" aria-label="Product preview views">
          {TABS.map((item, index) => {
            const selected = tab === item.id;
            return (
              <button
                key={item.id}
                ref={(el) => {
                  tabRefs.current[index] = el;
                }}
                id={`mk-mock-tab-${item.id}`}
                type="button"
                role="tab"
                aria-selected={selected}
                aria-controls={`mk-mock-panel-${item.id}`}
                tabIndex={selected ? 0 : -1}
                onClick={() => setTab(item.id)}
                onKeyDown={(event) => onTabKeyDown(event, index)}
                className={`cursor-pointer rounded-md px-2 py-1.5 text-[11px] @max-[340px]:px-0.5 @max-[340px]:text-[10px] font-medium transition-[color,background-color,opacity,scale] duration-150 ease-[var(--ease-out)] active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100 ${
                  selected
                    ? "bg-[#b4f042] text-[#111111] active:opacity-90"
                    : "border border-[#26262a] text-[#b4b4b0] hover:text-white active:bg-white/10 active:text-white"
                }`}
              >
                {item.label}
              </button>
            );
          })}
        </div>
      </div>

      {tab === "reports" && (
        <div id="mk-mock-panel-reports" role="tabpanel" aria-labelledby="mk-mock-tab-reports" tabIndex={0}>
          <div className="grid grid-cols-2 gap-2 p-3 @min-[440px]:grid-cols-4">
            <div className="mk-mock-stat">
              <span>Clicks</span>
              <b>{number(total.clicks)}</b>
            </div>
            <div className="mk-mock-stat">
              <span>FTDs</span>
              <b>{number(total.conv)}</b>
            </div>
            <div className="mk-mock-stat">
              <span>Net profit</span>
              <b className="mk-pos">{money(total.revenue - total.cost)}</b>
            </div>
            <div className="mk-mock-stat">
              <span>ROI</span>
              <b className="mk-pos">+{roi(total.revenue, total.cost).toFixed(1)}%</b>
            </div>
          </div>
          <div className="px-5 pb-3 @max-[340px]:px-2">
            <p className="mb-1 text-xs text-[#b4b4b0]">Daily profit · Last 7 days</p>
            <svg aria-hidden="true" className="h-24 w-full overflow-visible" preserveAspectRatio="none" viewBox="0 0 300 75">
              <defs>
                <linearGradient id="mk-mock-fill" x1="0" x2="0" y1="0" y2="1">
                  <stop offset="0%" stopColor="#b4f042" stopOpacity="0.35" />
                  <stop offset="100%" stopColor="#b4f042" stopOpacity="0" />
                </linearGradient>
              </defs>
              {[10, 30, 50, 70].map((y) => (
                <line key={y} x2="300" y1={y} y2={y} stroke="#ffffff22" strokeDasharray="2 3" />
              ))}
              <polygon fill="url(#mk-mock-fill)" points={`0,75 ${points.join(" ")} 300,75`} />
              <polyline
                fill="none"
                points={points.join(" ")}
                stroke="#b4f042"
                strokeLinejoin="round"
                strokeWidth="2"
                vectorEffect="non-scaling-stroke"
              />
            </svg>
            <div className="flex justify-between text-[11px] tabular-nums text-[#b4b4b0]">
              {PROFIT_BY_DAY.map((value, index) => <span key={index}>{money(value)}</span>)}
            </div>
          </div>
          <div className="overflow-x-auto">
            <table>
              <thead>
                <tr>
                  <th>Campaign</th>
                  <th>Clicks</th>
                  <th>FTDs</th>
                  <th className="@max-[500px]:hidden">Revenue</th>
                  <th className="@max-[500px]:hidden">Cost</th>
                  <th>ROI</th>
                </tr>
              </thead>
              <tbody>
                {ROWS.map((row) => {
                  const value = roi(row.revenue, row.cost);
                  return (
                    <tr key={row.name}>
                      <td>{row.name}</td>
                      <td>{number(row.clicks)}</td>
                      <td>{number(row.conv)}</td>
                      <td className="@max-[500px]:hidden">{money(row.revenue)}</td>
                      <td className="@max-[500px]:hidden">{money(row.cost)}</td>
                      <td className={value >= 0 ? "mk-pos" : "mk-neg"}>
                        {value >= 0 ? "+" : "−"}
                        {Math.abs(value).toFixed(1)}%
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === "assistant" && (
        <div
          id="mk-mock-panel-assistant"
          role="tabpanel"
          aria-labelledby="mk-mock-tab-assistant"
          tabIndex={0}
          className="space-y-3 p-4 text-left text-xs leading-relaxed text-[#d6d6d3]"
        >
          <div className="rounded-xl border border-[#242429] bg-[#16161a] p-3">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-[#8d8d8a]">You</p>
            <p className="mt-1 text-white">
              Find PropellerAds zones on Casino DE that spent over $120 with 0 FTDs in the last 7 days and draft exclusions.
            </p>
          </div>
          <div className="rounded-xl border border-[#242429] bg-[#16161a] p-3">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-[#b4f042]">Ask Capve · BYO ChatGPT plan</p>
            <p className="mt-1">
              Checked <code className="mk-inline-code">report_grouped</code> by <code className="mk-inline-code">sub1</code>. Found 4 zones
              spending <strong>$614</strong> with 0 FTDs (avg lag: 18h). Ready to exclude directly on PropellerAds:
            </p>
            <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#323d1b] bg-[#1b2210] px-3 py-2">
              <span className="font-mono text-[11px] text-[#d9f799]">
                exclude_zones · PropellerAds #88412 · [44109, 51023, 60841, 77312]
              </span>
              <span className="rounded-md bg-[#b4f042] px-2 py-0.5 text-[11px] font-semibold text-[#111111]">
                Confirm action
              </span>
            </div>
          </div>
          <p className="text-[11px] text-[#8d8d8a]">
            Uses your existing ChatGPT subscription · Zero server-side chat storage · Every write requires explicit approval.
          </p>
        </div>
      )}

      {tab === "creatives" && (
        <div
          id="mk-mock-panel-creatives"
          role="tabpanel"
          aria-labelledby="mk-mock-tab-creatives"
          tabIndex={0}
          className="space-y-3 p-3 text-left text-xs"
        >
          <div className="grid grid-cols-3 gap-2">
            <div className="mk-mock-stat">
              <span>Test Confidence</span>
              <b className="mk-pos">95% (z-test)</b>
            </div>
            <div className="mk-mock-stat">
              <span>Winning Lift</span>
              <b className="mk-pos">+63.6% FTD CR</b>
            </div>
            <div className="mk-mock-stat">
              <span>Ad Network Sync</span>
              <b>Hourly FX</b>
            </div>
          </div>
          <div className="overflow-x-auto">
            <table>
              <thead>
                <tr>
                  <th>Creative</th>
                  <th>Clicks</th>
                  <th className="@max-[500px]:hidden">Regs</th>
                  <th>FTDs</th>
                  <th>FTD CR</th>
                  <th>Verdict</th>
                </tr>
              </thead>
              <tbody>
                {CREATIVES.map((row) => (
                  <tr key={row.label}>
                    <td>{row.label}</td>
                    <td>{number(row.clicks)}</td>
                    <td className="@max-[500px]:hidden">{number(row.regs)}</td>
                    <td>{number(row.ftds)}</td>
                    <td>{row.ftdCr}</td>
                    <td className={row.status.startsWith("Winner") ? "mk-pos font-semibold" : "text-[#8d8d8a]"}>
                      {row.status}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <figcaption className="border-t border-[#1f1f23] px-3 py-2 text-[11px] text-[#8d8d8a]">
        Illustrative campaign data · not customer results
      </figcaption>
    </figure>
  );
}
