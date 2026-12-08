'use client';

import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';

export type DailyPoint = { day: string; count: number };

/** Delivered sub-orders per day, last 30 days — real rows from the vendor's DB history. */
export default function DeliveredChart({ data }: { data: DailyPoint[] }) {
  const compact = data.map((d) => ({ ...d, label: d.day.slice(5) }));
  return (
    <div className="h-64 w-full">
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={compact} margin={{ top: 8, right: 8, bottom: 0, left: -18 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.06)" vertical={false} />
          <XAxis dataKey="label" tick={{ fill: '#62626c', fontSize: 10 }} interval={4} tickLine={false} axisLine={{ stroke: 'rgba(255,255,255,0.09)' }} />
          <YAxis allowDecimals={false} tick={{ fill: '#62626c', fontSize: 11 }} tickLine={false} axisLine={false} />
          <Tooltip
            cursor={{ fill: 'rgba(217,180,91,0.06)' }}
            contentStyle={{ background: '#141418', border: '1px solid rgba(255,255,255,0.09)', borderRadius: 8, fontSize: 12, color: '#f4f4f2' }}
            labelFormatter={(l) => `Day ${l}`}
            formatter={(v) => [String(v), 'delivered']}
          />
          <Bar dataKey="count" fill="#ffffff" radius={[3, 3, 0, 0]} maxBarSize={14} />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}
