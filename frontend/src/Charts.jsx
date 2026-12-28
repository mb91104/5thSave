import {
  PieChart, Pie, Cell, ResponsiveContainer,
  Tooltip, BarChart, Bar, XAxis, YAxis, CartesianGrid, Legend,
} from 'recharts';

const AXIS_TICK = { fontSize: 11, fill: '#7c7e8c' };

const compactInr = (value) => {
  const n = Number(value) || 0;
  const abs = Math.abs(n);
  if (abs >= 100000) return `₹${(n / 100000).toFixed(1).replace(/\.0$/, '')}L`;
  if (abs >= 1000) return `₹${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  return `₹${n}`;
};

const tooltipStyle = {
  background: 'var(--tooltip-bg, #fff)',
  border: '1px solid var(--tooltip-border, #e5e7eb)',
  borderRadius: 8,
  fontSize: 12,
  color: 'var(--tooltip-ink, #111827)',
};

// Loaded lazily from App.jsx so Recharts (~half the JS bundle) is only fetched
// when a chart is actually rendered, instead of blocking first paint.
export default function Chart({ kind, data, colors, formatValue }) {
  const format = (v) => (formatValue ? formatValue(v) : v);

  if (kind === 'savings') {
    return (
      <ResponsiveContainer width="100%" height="100%">
        <PieChart>
          <Pie
            data={data}
            dataKey="value"
            nameKey="name"
            innerRadius={50}
            outerRadius={75}
            paddingAngle={3}
            strokeWidth={1}
            stroke="#e5e7eb"
            isAnimationActive={false}
          >
            <Cell fill="#4F6B6A" />
            <Cell fill="#e5e7eb" />
          </Pie>
          <Tooltip
            contentStyle={tooltipStyle}
            formatter={(v, name) => [`${Number(v).toFixed(0)}%`, name]}
          />
        </PieChart>
      </ResponsiveContainer>
    );
  }

  if (kind === 'goals') {
    return (
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data} barGap={2} margin={{ top: 4, right: 4, left: 0, bottom: 0 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" vertical={false} />
          <XAxis dataKey="name" tick={AXIS_TICK} axisLine={false} tickLine={false} />
          <YAxis tick={AXIS_TICK} width={48} tickFormatter={compactInr} axisLine={false} tickLine={false} />
          <Tooltip contentStyle={tooltipStyle} formatter={format} />
          <Legend iconSize={8} wrapperStyle={{ fontSize: 11 }} />
          <Bar dataKey="Limit" fill="#4F6B6A" radius={[6, 6, 2, 2]} isAnimationActive={false} />
          <Bar dataKey="Spent" fill="#C97A1B" radius={[6, 6, 2, 2]} isAnimationActive={false} />
        </BarChart>
      </ResponsiveContainer>
    );
  }

  if (kind === 'categories') {
    return (
      <ResponsiveContainer width="100%" height="100%">
        <PieChart>
          <Pie
            data={data}
            dataKey="value"
            nameKey="name"
            innerRadius={55}
            outerRadius={80}
            paddingAngle={3}
            strokeWidth={1}
            stroke="#e5e7eb"
            isAnimationActive={false}
          >
            {data.map((_, i) => (
              <Cell key={i} fill={colors[i % colors.length]} />
            ))}
          </Pie>
          <Tooltip contentStyle={tooltipStyle} formatter={format} />
        </PieChart>
      </ResponsiveContainer>
    );
  }

  if (kind === 'report') {
    return (
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data} barGap={2} margin={{ top: 4, right: 4, left: 0, bottom: 0 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" vertical={false} />
          <XAxis dataKey="name" tick={AXIS_TICK} axisLine={false} tickLine={false} />
          <YAxis tick={AXIS_TICK} width={48} tickFormatter={compactInr} axisLine={false} tickLine={false} />
          <Tooltip contentStyle={tooltipStyle} formatter={format} />
          <Legend iconSize={8} wrapperStyle={{ fontSize: 11 }} />
          <Bar dataKey="Spent" fill="#eb5b47" radius={[6, 6, 2, 2]} isAnimationActive={false} />
          <Bar dataKey="Saved" fill="#00b386" radius={[6, 6, 2, 2]} isAnimationActive={false} />
        </BarChart>
      </ResponsiveContainer>
    );
  }

  return null;
}
