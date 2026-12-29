"use client";

import { Fragment, useLayoutEffect, useRef, useState } from "react";
import { PrintSheetView } from "@/components/ui/print-sheet-view";
import { bnDay, type Block, type Doc } from "@/lib/investors/document";
import { bn } from "@/lib/investors/contract-kinds";

/**
 * A paper laid out on real A4 pages.
 *
 * Every block is measured first, off screen at full size, and then dealt out to
 * pages. A table breaks only between rows and repeats its heading; a signature
 * is never cut in two, and a heading never sits alone at the foot of a page.
 */

const MM = 96 / 25.4;
const PAGE = { w: 210, h: 297, x: 18, top: 26, bottom: 24 };
const ROOM = (PAGE.h - PAGE.top - PAGE.bottom) * MM;
const FONT = "var(--font-bn), 'Hind Siliguri', 'Noto Sans Bengali', sans-serif";
const INK = "#1a1a2e";
const LINE = "#b9bccb";

/** A block, or some of a table's rows. */
type Piece = { i: number; from?: number; to?: number };
type Sizes = { block: number; head: number; rows: number[] }[];

/** Pure, so what goes on which page can be tested without a browser. */
export function paginate(blocks: readonly Block[], sizes: Sizes, room: number): Piece[][] {
  const pages: Piece[][] = [[]];
  let used = 0;
  const turn = () => {
    if (pages[pages.length - 1].length) pages.push([]);
    used = 0;
  };
  const rowsOf = (i: number) => sizes[i].rows;
  // The least that must follow a heading for it to stay where it is.
  const least = (i: number): number => {
    const b = blocks[i];
    if (!b) return 0;
    if (b.t === "table") return sizes[i].head + rowsOf(i).slice(0, 2).reduce((s, h) => s + h, 0);
    if (b.t === "h" || (b.t === "p" && b.bold)) return sizes[i].block + least(i + 1);
    return sizes[i].block;
  };
  blocks.forEach((b, i) => {
    if (b.t === "break") return turn();
    if (b.t === "table") {
      const rows = rowsOf(i);
      let from = 0;
      let height = sizes[i].head;
      const extra = Math.max(0, sizes[i].block - sizes[i].head - rows.reduce((s, h) => s + h, 0));
      rows.forEach((h, r) => {
        // The last two rows travel together, so a total isn't left on its own.
        const next = r === rows.length - 2 && b.total ? rows[r + 1] : 0;
        if (used + height + h + next > room && (r > from || used > 0)) {
          if (r > from) pages[pages.length - 1].push({ i, from, to: r });
          turn();
          from = r;
          height = sizes[i].head;
        }
        height += h;
      });
      pages[pages.length - 1].push({ i, from, to: rows.length });
      used += height + extra;
      return;
    }
    const need = b.t === "h" || (b.t === "p" && b.bold) ? least(i) : sizes[i].block;
    if (used > 0 && used + Math.min(need, room) > room) turn();
    pages[pages.length - 1].push({ i });
    used += sizes[i].block;
  });
  return pages.filter((p) => p.length);
}

function BlockView({ b, from = 0, to }: { b: Block; from?: number; to?: number }) {
  switch (b.t) {
    case "h":
      return <h2 style={{ fontSize: 15, fontWeight: 700, padding: "12px 0 5px", margin: 0, fontFamily: FONT }}>{b.text}</h2>;
    case "p":
      return <p style={{ padding: "2px 0 6px", margin: 0, fontWeight: b.bold ? 600 : 400 }}>{b.text}</p>;
    case "ul":
      return (
        <div style={{ padding: "0 0 6px" }}>
          {b.items.map((x, i) => (
            <div key={i} style={{ display: "flex", gap: 8, padding: "1.5px 0" }}>
              <span style={{ width: 22, flex: "none", textAlign: "right" }}>{bn(i + 1)}.</span>
              <span>{x}</span>
            </div>
          ))}
        </div>
      );
    case "box":
      return (
        <div style={{ padding: "4px 0 8px" }}>
          <div style={{ border: `1.5px solid ${INK}`, padding: "10px 14px", fontWeight: 600 }}>{b.text}</div>
        </div>
      );
    case "sign":
      return (
        <div style={{ display: "flex", flexWrap: "wrap", columnGap: 48, padding: "4px 0 8px" }}>
          {b.people.map((x, i) => (
            <div key={i} style={{ width: "calc(50% - 24px)", paddingTop: 44 }}>
              <div style={{ borderTop: `1px solid ${INK}`, paddingTop: 4 }}>
                <div style={{ fontWeight: 600 }}>{x.name || "নাম:"}</div>
                <div style={{ fontSize: 11.5 }}>{x.role}</div>
                <div style={{ fontSize: 11.5 }}>তারিখ:</div>
              </div>
            </div>
          ))}
        </div>
      );
    case "table": {
      const right = new Set(b.right ?? []);
      const labelled = !b.head;
      const cell = (c: number, bold: boolean): React.CSSProperties => ({
        border: `1px solid ${LINE}`, padding: "4px 8px", verticalAlign: "top", textAlign: right.has(c) ? "right" : "left",
        fontWeight: bold ? 700 : 400, whiteSpace: right.has(c) ? "nowrap" : "normal",
        width: labelled && c === 0 ? "42%" : undefined, height: 27,
      });
      return (
        <div style={{ padding: "2px 0 10px" }}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12.5 }}>
            {b.head && (
              <thead>
                <tr style={{ background: "#eef0f7" }}>{b.head.map((h, c) => <th key={c} style={cell(c, true)}>{h}</th>)}</tr>
              </thead>
            )}
            <tbody>
              {b.rows.slice(from, to).map((r, i) => (
                <tr key={i}>
                  {r.map((x, c) => <td key={c} style={cell(c, !!b.total && from + i === b.rows.length - 1)}>{x}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }
    default:
      return null;
  }
}

const sheet: React.CSSProperties = {
  display: "block", position: "relative", padding: `${PAGE.top}mm ${PAGE.x}mm 0`, color: INK, fontFamily: FONT,
  fontSize: 13, lineHeight: 1.6, overflow: "hidden", letterSpacing: 0,
};

export function DocSheets({ doc, draft, filename }: { doc: Doc; draft?: boolean; filename: string }) {
  const measure = useRef<HTMLDivElement>(null);
  const [pages, setPages] = useState<Piece[][] | null>(null);

  useLayoutEffect(() => {
    let gone = false;
    const run = () => {
      const root = measure.current;
      if (!root || gone) return;
      const height = (el: Element | null) => el?.getBoundingClientRect().height ?? 0;
      const sizes: Sizes = Array.from(root.children).map((el) => ({
        block: height(el),
        head: height(el.querySelector("thead")),
        rows: Array.from(el.querySelectorAll("tbody > tr")).map(height),
      }));
      setPages(paginate(doc.blocks, sizes, ROOM));
    };
    run();
    // Bangla in a fallback font is a different height; deal again once it is in.
    void document.fonts.ready.then(run);
    return () => {
      gone = true;
    };
  }, [doc]);

  const total = (pages?.length ?? 0) + (doc.cover ? 1 : 0);
  const stamp = draft && (
    <div aria-hidden style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center", pointerEvents: "none" }}>
      <span style={{ transform: "rotate(-35deg)", fontSize: 150, fontWeight: 700, color: "rgba(200,30,30,0.10)" }}>খসড়া</span>
    </div>
  );
  const foot = (n: number) => (
    <div style={{ position: "absolute", left: `${PAGE.x}mm`, right: `${PAGE.x}mm`, bottom: "8mm", fontSize: 10.5, borderTop: `1px solid ${LINE}`, paddingTop: 4, display: "flex", justifyContent: "space-between" }}>
      <span>{doc.number} · সংস্করণ {bn(doc.version)}</span>
      {doc.cover && <span>সংক্ষিপ্ত সই: ব্যবসা ................ বিনিয়োগকারী ................</span>}
      <span>পাতা {bn(n)} / {bn(total)}</span>
    </div>
  );

  return (
    <>
      <div
        ref={measure} aria-hidden
        style={{ ...sheet, position: "absolute", visibility: "hidden", padding: 0, width: `${PAGE.w - 2 * PAGE.x}mm`, height: 0, left: -9999, top: 0 }}
      >
        {doc.blocks.map((b, i) => <div key={i}><BlockView b={b} /></div>)}
      </div>
      <div className="paper-print">
      <PrintSheetView filename={filename} widthMm={PAGE.w} heightMm={PAGE.h}>
        {doc.cover && (
          <div data-sheet-frame>
            <div data-sheet style={sheet}>
              <div style={{ textAlign: "center", paddingTop: "28mm" }}>
                <Logo doc={doc} size={84} />
                <div style={{ fontSize: 24, fontWeight: 700, marginTop: 14 }}>{doc.business.name}</div>
                <div style={{ fontSize: 12.5 }}>{[doc.business.address, doc.business.phone].filter(Boolean).join(" · ")}</div>
                <div style={{ borderTop: `2px solid ${INK}`, borderBottom: `2px solid ${INK}`, margin: "26mm 8mm 14mm", padding: "16px 0", fontSize: 27, fontWeight: 700 }}>{doc.title}</div>
                <div style={{ fontSize: 14, lineHeight: 2 }}>
                  <div>চুক্তি নম্বর: <b>{doc.number}</b></div>
                  <div>তারিখ: {bnDay(doc.day)} · সংস্করণ {bn(doc.version)}</div>
                </div>
                <div style={{ marginTop: "22mm", fontSize: 15, lineHeight: 1.9 }}>
                  <div style={{ fontWeight: 700 }}>{doc.business.name}</div>
                  <div>ও</div>
                  <div style={{ fontWeight: 700 }}>{doc.investor}</div>
                  <div style={{ fontSize: 13 }}>এর মধ্যে সম্পাদিত</div>
                </div>
              </div>
              {foot(1)}
              {stamp}
            </div>
          </div>
        )}
        {(pages ?? []).map((pieces, n) => (
          <div data-sheet-frame key={n}>
            <div data-sheet style={sheet}>
              <div style={{ position: "absolute", left: `${PAGE.x}mm`, right: `${PAGE.x}mm`, top: "9mm", display: "flex", alignItems: "center", gap: 8, borderBottom: `1px solid ${LINE}`, paddingBottom: 6 }}>
                <Logo doc={doc} size={26} />
                <span style={{ fontWeight: 700 }}>{doc.business.name}</span>
                <span style={{ marginLeft: "auto", fontSize: doc.cover ? 11.5 : 15, fontWeight: doc.cover ? 400 : 700 }}>{doc.title}</span>
              </div>
              {pieces.map((p) => <Fragment key={`${p.i}-${p.from ?? 0}`}><BlockView b={doc.blocks[p.i]} from={p.from} to={p.to} /></Fragment>)}
              {foot(n + 1 + (doc.cover ? 1 : 0))}
              {stamp}
            </div>
          </div>
        ))}
      </PrintSheetView>
      </div>
    </>
  );
}

function Logo({ doc, size }: { doc: Doc; size: number }) {
  if (!doc.business.logoUrl) return null;
  // eslint-disable-next-line @next/next/no-img-element -- captured into a PDF, so it has to be a plain image
  return <img src={doc.business.logoUrl} alt="" crossOrigin="anonymous" style={{ height: size, width: "auto", display: "inline-block" }} />;
}
