import {
  PieChart, Pie, Cell, ResponsiveContainer,
  Tooltip, BarChart, Bar, XAxis, YAxis, CartesianGrid,
} from 'recharts';

// Loaded lazily from App.jsx so Recharts (~half the JS bundle) is only fetched
// when a chart is actually rendered, instead of blocking first paint.
export default function Chart({ kind, data, colors, formatValue }) {
  if (kind === 'savings') {
    return (
      <ResponsiveContainer width="100%" height="100%">
        <PieChart>
          <Pie data={data} dataKey="value" innerRadius={50} outerRadius={75} paddingAngle={3} strokeWidth={1} stroke="#e5e7eb">
            <Cell fill="#4F6B6A" />
            <Cell fill="#e5e7eb" />
          </Pie>
          <Tooltip />
        </PieChart>
      </ResponsiveContainer>
    );
  }

  if (kind === 'goals') {
    return (
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data}>
          <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" vertical={false} />
          <XAxis dataKey="name" tick={{ fontSize: 11 }} axisLine={false} tickLine={false} />
          <YAxis tick={{ fontSize: 11 }} width={44} axisLine={false} tickLine={false} />
          <Tooltip />
          <Bar dataKey="limit" fill="#4F6B6A" radius={[6, 6, 2, 2]} />
        </BarChart>
      </ResponsiveContainer>
    );
  }

  if (kind === 'categories') {
    return (
      <ResponsiveContainer width="100%" height="100%">
        <PieChart>
          <Pie data={data} dataKey="value" nameKey="name" innerRadius={55} outerRadius={80} paddingAngle={3} strokeWidth={1} stroke="#e5e7eb">
            {data.map((_, i) => (
              <Cell key={i} fill={colors[i % colors.length]} />
            ))}
          </Pie>
          <Tooltip formatter={(v) => (formatValue ? formatValue(v) : v)} />
        </PieChart>
      </ResponsiveContainer>
    );
  }

  if (kind === 'report') {
    return (
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data}>
          <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" vertical={false} />
          <XAxis dataKey="name" tick={{ fontSize: 11 }} axisLine={false} tickLine={false} />
          <YAxis tick={{ fontSize: 11 }} width={44} axisLine={false} tickLine={false} />
          <Tooltip formatter={(v) => (formatValue ? formatValue(v) : v)} />
          <Bar dataKey="Spent" fill="#eb5b47" radius={[6, 6, 2, 2]} />
          <Bar dataKey="Saved" fill="#00b386" radius={[6, 6, 2, 2]} />
        </BarChart>
      </ResponsiveContainer>
    );
  }

  return null;
}
