import React from 'react';

export function RetentionForecast({ data }) {
  if (!data?.length) return null;
  return (
    <section className="mt-6 border-t border-white/10 pt-5">
      <h3 className="font-bold text-slate-100">Retenção sem novas revisões</h3>
      <p className="mt-1 text-xs text-slate-400">Estimativa pela meia-vida de cada matéria. A queda indica onde revisar primeiro.</p>
      <div className="mt-3 max-h-80 overflow-auto">
        <table className="w-full min-w-[420px] text-right text-xs tabular-nums">
          <thead className="sticky top-0 z-10 bg-slate-900 text-slate-300">
            <tr><th className="p-2 text-left">Matéria</th>{['Hoje', '7 dias', '15 dias', '30 dias'].map(day =>
              <th key={day} className="p-2">{day}</th>)}</tr>
          </thead>
          <tbody>{data.map(row => (
            <tr key={row.id} className="border-b border-white/5">
              <th scope="row" className="p-2 text-left text-slate-200">{row.nomeTopico}</th>
              {[row.retencao, ...row.forecast].map((value, i) => (
                <td key={i} className="px-1 py-1.5">
                  <div className="relative rounded-md bg-slate-800 px-2 py-1.5">
                    <span aria-hidden="true" className="absolute inset-y-0 left-0 rounded-md bg-teal-500/25" style={{ width: value + '%' }} />
                    <span className="relative text-white">{value}%</span>
                  </div>
                </td>
              ))}
            </tr>
          ))}</tbody>
        </table>
      </div>
    </section>
  );
}
