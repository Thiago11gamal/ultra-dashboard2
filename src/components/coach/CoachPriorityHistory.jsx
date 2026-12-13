import React from 'react';

const REASONS = {
    scoreComponent: 'Distância da meta',
    recencyComponent: 'Tempo sem estudar',
    instabilityComponent: 'Oscilação das notas',
    priorityBoost: 'Tarefas prioritárias',
    srsBoost: 'Revisões pendentes',
    mcUrgencyBoost: 'Risco na projeção',
    balanceBridgeBoost: 'Distribuição do tempo',
    groupCutoffBoost: 'Corte do grupo',
    metacognitionBoost: 'Confiança nas respostas',
    psychometricBoost: 'Dificuldade das questões',
    rotationPenalty: 'Estudo recente',
};
const FACTORS = [
    ['scoreWeight', 'Distância da meta', '#67e8f9'],
    ['recencyWeight', 'Tempo sem estudar', '#c4b5fd'],
    ['instabilityWeight', 'Oscilação', '#fcd34d'],
];
const multiplier = value => Number(value).toLocaleString('pt-BR', {
    minimumFractionDigits: 3, maximumFractionDigits: 3
}) + '×';
const label = point => point.day ? point.day.split('-').reverse().join('/') : `Prova ${point.attempt}`;

export default function CoachPriorityHistory({ focus }) {
    const details = focus?.urgency?.details;
    if (!details?.components) return null;
    const points = details.backtest?.timeline || [];
    const reasons = Object.entries(REASONS).map(([key, name]) => ({
        name, value: Number(details.components[key]) * (key === 'rotationPenalty' ? -1 : 1)
    })).filter(r => Number.isFinite(r.value) && r.value !== 0)
        .sort((a, b) => Math.abs(b.value) - Math.abs(a.value));
    const extent = Math.max(0.02, ...points.flatMap(p => FACTORS.map(([key]) => Math.abs(p[key] - 1))));
    return (
        <details className="mt-3 rounded-2xl border border-white/10 bg-slate-900/50 px-4 py-3 text-xs text-slate-300">
            <summary className="cursor-pointer font-semibold text-cyan-200">
                Por que estudar {focus.name || 'esta matéria'} agora?
                {reasons[0] && <span className="ml-2 font-normal text-slate-400">{reasons[0].name}</span>}
            </summary>
            <div className="mt-4 flex flex-wrap gap-2">
                {details.rawWeight != null && <span className="rounded-lg bg-white/5 px-2.5 py-1.5">Peso da matéria {details.rawWeight.toLocaleString('pt-BR', { maximumFractionDigits: 6 })}</span>}
                {reasons.map(({ name, value }) => (
                    <span key={name} className="rounded-lg bg-white/5 px-2.5 py-1.5">{name}{' '}
                        <strong className={value > 0 ? 'text-cyan-200' : 'text-amber-300'}>
                            {value.toLocaleString('pt-BR', { signDisplay: 'always', maximumFractionDigits: 2 })}
                        </strong>
                    </span>
                ))}
            </div>
            <p className="mt-2 text-[11px] text-slate-400">Contribuições para a prioridade antes da conversão para a escala de 0 a 100.</p>
            <h3 className="mt-5 text-sm font-bold text-white">Evolução dos pesos adaptativos</h3>
            {points.length < 2 ? (
                <p className="mt-2">Faça pelo menos dois simulados nesta matéria para comparar os ajustes.</p>
            ) : (
                <>
                    <p className="mt-1 leading-relaxed text-slate-400">
                        Fatores recalculados com os resultados disponíveis a cada prova. A linha tracejada representa 1×, sem ajuste.
                    </p>
                    <div className="mt-3 grid gap-3 sm:grid-cols-3">
                        {FACTORS.map(([key, name, color]) => (
                            <div key={key} className="rounded-xl bg-slate-950/50 p-3">
                                <div className="flex flex-wrap justify-between gap-2">{name}
                                    <strong className="tabular-nums" style={{ color }}>{multiplier(points.at(-1)[key])}</strong>
                                </div>
                                <svg className="my-2 h-14 w-full" role="img" aria-label={name}
                                    viewBox="0 0 200 60" preserveAspectRatio="none">
                                    <path d="M0 30H200" stroke="#64748b" strokeDasharray="4 4" />
                                    <polyline fill="none" stroke={color} strokeWidth="2" vectorEffect="non-scaling-stroke"
                                        points={points.map((p, i) => `${i * 200 / (points.length - 1)},${30 - (p[key] - 1) * 26 / extent}`).join(' ')} />
                                </svg>
                                <div className="flex justify-between text-[10px] text-slate-400">
                                    <span>{label(points[0])}</span><span>{label(points.at(-1))}</span>
                                </div>
                            </div>
                        ))}
                    </div>
                    <details className="mt-3">
                        <summary className="cursor-pointer text-slate-400">Ver valores por simulado</summary>
                        <div className="mt-2 overflow-x-auto">
                            <table className="w-full text-right tabular-nums text-xs">
                                <thead><tr><th scope="col" className="text-left">Prova</th>{FACTORS.map(([key, name]) => <th key={key} scope="col" className="px-2">{name}</th>)}</tr></thead>
                                <tbody>{points.map(p => (
                                    <tr key={p.attempt} className="border-t border-white/5">
                                        <th scope="row" className="py-1 text-left font-normal">{label(p)}</th>
                                        {FACTORS.map(([key]) => <td key={key} className="px-2">{multiplier(p[key])}</td>)}
                                    </tr>
                                ))}</tbody>
                            </table>
                        </div>
                    </details>
                </>
            )}
        </details>
    );
}
