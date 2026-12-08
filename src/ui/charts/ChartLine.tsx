'use client';

import { LineChart, Line, XAxis, YAxis, Tooltip, ResponsiveContainer, CartesianGrid } from 'recharts';

export type ChartPoint = { t: string; val: number | null };

// Pure presentational chart, extracted from ChartCard so it can render from
// in-memory points (the landing) as well as fetched data (the real card).
// `seriesName` names the value line in the hover tooltip; without it Recharts
// would label the series by its raw `val` dataKey. Callers pass a display name
// (the chart's title) — no Polish default lives here, per the i18n rule.
export function ChartLine({ points, seriesName }: { points: ChartPoint[]; seriesName: string }) {
  return (
    <ResponsiveContainer width="100%" height="100%">
      <LineChart data={points}>
        <CartesianGrid strokeDasharray="3 3" stroke="rgb(38 38 38)" />
        <XAxis dataKey="t" stroke="rgb(115 115 115)" fontSize={11} />
        <YAxis stroke="rgb(115 115 115)" fontSize={11} />
        <Tooltip
          contentStyle={{ background: 'rgb(23 23 23)', border: '1px solid rgb(64 64 64)', fontSize: 12 }}
          formatter={(value: number | string | ReadonlyArray<number | string> | undefined) => {
            const n = Number(value);
            return Number.isFinite(n) ? n.toLocaleString('pl-PL', { maximumFractionDigits: 1 }) : String(value);
          }}
        />
        <Line
          type="monotone"
          dataKey="val"
          name={seriesName}
          stroke="rgb(56 189 248)"
          strokeWidth={2}
          dot={{ r: 2 }}
        />
      </LineChart>
    </ResponsiveContainer>
  );
}
