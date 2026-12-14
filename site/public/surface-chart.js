import React, { useState, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { AreaChart, Area, XAxis, YAxis, Tooltip, ResponsiveContainer, Legend } from "recharts";

function SurfacePerformanceChart() {
  const [data, setData] = useState([]);
  const [summary, setSummary] = useState({ Hard: 0, Clay: 0, Grass: 0, Other: 0 });
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetch("/api/performance/surface", { cache: "no-store" })
      .then((res) => res.json())
      .then((json) => {
        setData(json.points || []);
        setSummary(json.summary || { Hard: 0, Clay: 0, Grass: 0, Other: 0 });
        setLoading(false);
      })
      .catch(() => setLoading(false));
  }, []);

  if (loading) return React.createElement("div", { className: "muted", style: { padding: 24, textAlign: "center" } }, "Loading surface performance…");
  if (!data.length) {
    return React.createElement(
      "div",
      { className: "empty", style: { padding: "20px 4px" } },
      React.createElement("strong", null, "No settled surface trades yet."),
      " The Recharts performance breakdown will display cumulative P&L by surface (Hard, Clay, Grass) as paper bets settle."
    );
  }

  return React.createElement(
    "div",
    null,
    React.createElement(
      "div",
      { style: { display: "flex", gap: 16, marginBottom: 12, fontSize: 12, flexWrap: "wrap" } },
      React.createElement("div", null, React.createElement("span", { style: { color: "#c9f45c", fontWeight: 600 } }, "Hard: "), `$${summary.Hard.toFixed(2)}`),
      React.createElement("div", null, React.createElement("span", { style: { color: "#f07167", fontWeight: 600 } }, "Clay: "), `$${summary.Clay.toFixed(2)}`),
      React.createElement("div", null, React.createElement("span", { style: { color: "#59d18b", fontWeight: 600 } }, "Grass: "), `$${summary.Grass.toFixed(2)}`),
      React.createElement("div", null, React.createElement("span", { style: { color: "#8ea08f", fontWeight: 600 } }, "Other: "), `$${summary.Other.toFixed(2)}`)
    ),
    React.createElement(
      "div",
      { style: { width: "100%", height: 240 } },
      React.createElement(
        ResponsiveContainer,
        null,
        React.createElement(
          AreaChart,
          { data, margin: { top: 10, right: 10, left: -20, bottom: 0 } },
          React.createElement(
            "defs",
            null,
            React.createElement(
              "linearGradient",
              { id: "clayGrad", x1: "0", y1: "0", x2: "0", y2: "1" },
              React.createElement("stop", { offset: "5%", stopColor: "#f07167", stopOpacity: 0.4 }),
              React.createElement("stop", { offset: "95%", stopColor: "#f07167", stopOpacity: 0 })
            ),
            React.createElement(
              "linearGradient",
              { id: "grassGrad", x1: "0", y1: "0", x2: "0", y2: "1" },
              React.createElement("stop", { offset: "5%", stopColor: "#59d18b", stopOpacity: 0.4 }),
              React.createElement("stop", { offset: "95%", stopColor: "#59d18b", stopOpacity: 0 })
            ),
            React.createElement(
              "linearGradient",
              { id: "hardGrad", x1: "0", y1: "0", x2: "0", y2: "1" },
              React.createElement("stop", { offset: "5%", stopColor: "#c9f45c", stopOpacity: 0.4 }),
              React.createElement("stop", { offset: "95%", stopColor: "#c9f45c", stopOpacity: 0 })
            )
          ),
          React.createElement(XAxis, { dataKey: "date", stroke: "#8ea08f", fontSize: 11, tickLine: false }),
          React.createElement(YAxis, { stroke: "#8ea08f", fontSize: 11, tickLine: false, tickFormatter: (v) => `$${v}` }),
          React.createElement(Tooltip, { contentStyle: { background: "#131a16", border: "1px solid #243126", borderRadius: 8, color: "#e8f0e6", fontSize: 12 } }),
          React.createElement(Legend, { wrapperStyle: { fontSize: 11, color: "#8ea08f" } }),
          React.createElement(Area, { type: "monotone", dataKey: "Hard", stackId: "1", stroke: "#c9f45c", fill: "url(#hardGrad)", strokeWidth: 2 }),
          React.createElement(Area, { type: "monotone", dataKey: "Clay", stackId: "1", stroke: "#f07167", fill: "url(#clayGrad)", strokeWidth: 2 }),
          React.createElement(Area, { type: "monotone", dataKey: "Grass", stackId: "1", stroke: "#59d18b", fill: "url(#grassGrad)", strokeWidth: 2 })
        )
      )
    )
  );
}

const rootEl = document.getElementById("surfaceRechartsRoot");
if (rootEl) {
  createRoot(rootEl).render(React.createElement(SurfacePerformanceChart));
}
