import { describe, it, expect } from "vitest";
import {
  safeDomain,
  normalizeScoreValue,
  sanitizeSimuladoRow,
  mergeQuestionResult,
  toProb01,
  toProbPct,
  resolveTargetPoints,
  deduplicateSimulados,
  latestByDate,
  pointsToPct,
  pctToPoints,
  migrateContestData
} from "../measurement.js";

describe("measurement", () => {
  it("cria domínio seguro", () => {
    const d = safeDomain(1000, 200);

    expect(d.min).toBe(200);
    expect(d.max).toBe(1000);
    expect(d.range).toBe(800);
  });

  it("converte pct para points com minScore", () => {
    expect(pctToPoints(50, 1000, 200)).toBe(600);
  });

  it("converte points para pct com minScore", () => {
    expect(pointsToPct(600, 1000, 200)).toBe(50);
  });

  it("normaliza percentual explícito", () => {
    const norm = normalizeScoreValue(
      { score: 80, isPercentage: true },
      1000,
      0
    );

    expect(norm.points).toBe(800);
    expect(norm.pct).toBe(80);
  });

  it("total/correct manda mais que score", () => {
    const norm = normalizeScoreValue(
      { total: 10, correct: 8, score: 10 },
      1000,
      0
    );

    expect(norm.points).toBe(800);
    expect(norm.pct).toBe(80);
  });

  it("sanitize zera correct quando total é zero", () => {
    const row = sanitizeSimuladoRow(
      { total: 0, correct: 5 },
      100
    );

    expect(row.total).toBe(0);
    expect(row.correct).toBe(0);
  });

  it("sanitize clamp correct > total", () => {
    const row = sanitizeSimuladoRow(
      { total: 10, correct: 20 },
      100
    );

    expect(row.correct).toBe(10);
    expect(row.total).toBe(10);
  });

  it("mergeQuestionResult nunca deixa correct maior que total", () => {
    const row = mergeQuestionResult(
      { total: 10, correct: 8 },
      { total: 5, correct: 10 },
      100
    );

    expect(row.total).toBe(10);
    expect(row.correct).toBeLessThanOrEqual(10);
  });

  it("probabilidade aceita 0-1 e 0-100", () => {
    expect(toProb01(0.7)).toBe(0.7);
    expect(toProb01(70)).toBe(0.7);
    expect(toProb01(70, "pct")).toBe(0.7);
    expect(toProbPct(0.7)).toBe(70);
  });

  it("resolve meta percentual para pontos", () => {
    const domain = safeDomain(1000, 0);
    expect(resolveTargetPoints(70, domain, "pct")).toBe(700);
  });

  it("deduplicação preserva matérias diferentes na mesma data", () => {
    const rows = [
      {
        subject: "Português",
        date: "2026-01-01",
        score: 80,
        isPercentage: true
      },
      {
        subject: "Matemática",
        date: "2026-01-01",
        score: 80,
        isPercentage: true
      }
    ];

    const unique = deduplicateSimulados(rows, {
      maxScore: 1000,
      minScore: 0,
      getDateKey: (d) => String(d).slice(0, 10)
    });

    expect(unique).toHaveLength(2);
  });

  it("deduplicateSimulados com defaultGetDateKey não desloca datas YYYY-MM-DD em fuso UTC-4", () => {
    const rows = [
      { subject: "Direito Civil", date: "2026-01-01", total: 10, correct: 8 },
      { subject: "Direito Civil", date: "2026-01-01T15:00:00-04:00", total: 10, correct: 8 }
    ];
    const unique = deduplicateSimulados(rows, { maxScore: 100, minScore: 0 });
    expect(unique).toHaveLength(1);
  });

  it("migrateContestData sanitiza simuladoStats.history e simuladoRows", () => {
    const migrated = migrateContestData({
      maxScore: 100,
      minScore: 0,
      simuladoRows: [{ date: "2026-05-01", total: 10, correct: 15 }],
      categories: [{ id: "c1", name: "Direito Penal", simuladoStats: { history: [{ date: "2026-05-01", total: 5, correct: 9 }] } }]
    });
    expect(migrated.simuladoRows[0].correct).toBe(10);
    expect(migrated.categories[0].simuladoStats.history[0].correct).toBe(5);
  });

  it("migrateContestData preserva minScore negativo (ex.: Cebraspe -120..120)", () => {
    const migrated = migrateContestData({
      maxScore: 120,
      minScore: -120,
      categories: [{ id: "c1", name: "Penal", maxScore: 120, minScore: -120, simuladoStats: { history: [{ date: "2026-05-01", score: -30 }] } }]
    });
    expect(migrated.minScore).toBe(-120);
    expect(migrated.categories[0].minScore).toBe(-120);
    expect(migrated.categories[0].simuladoStats.history[0].score).toBe(-30);
  });

  it("normalizeScoreValue deriva correct de score quando total > 0 e correct está ausente", () => {
    const norm = normalizeScoreValue({ total: 50, score: 80, isPercentage: true }, 100, 0);
    expect(norm.points).toBe(80);
    expect(norm.pct).toBe(80);
    expect(norm.correct).toBe(40);
    expect(norm.total).toBe(50);
  });

  it("normaliza score em pontos usando o domínio declarado pela própria linha", () => {
    const norm = normalizeScoreValue(
      { score: 40, isPercentage: false, minScore: 0, maxScore: 50 },
      100,
      0
    );

    expect(norm.points).toBe(80);
    expect(norm.pct).toBe(80);
  });

  it("sanitiza uma linha de score uma única vez ao converter seu domínio", () => {
    const first = sanitizeSimuladoRow(
      { scorePoints: 160, minScore: 0, maxScore: 200, date: '2026-01-01' },
      100,
      0
    );
    const second = normalizeScoreValue(first, 100, 0);

    expect(first).toMatchObject({ minScore: 0, maxScore: 100, scorePoints: 80 });
    expect(second.points).toBe(80);
  });

  it("deduplica timestamp ISO noturno com a data local de Manaus", () => {
    const rows = [
      { subject: 'Português', date: '2026-12-07T02:15:00.000Z', score: 80, isPercentage: true },
      { subject: 'Português', date: '2026-12-06', score: 80, isPercentage: true },
    ];

    expect(deduplicateSimulados(rows, { maxScore: 100, minScore: 0 })).toHaveLength(1);
  });

  it("latestByDate retorna o mais recente por data real", () => {
    const rows = [
      { date: "2026-01-01", id: "a" },
      { date: "2026-02-01", id: "b" },
      { date: "2026-01-15", id: "c" }
    ];

    const latest = latestByDate(rows);
    expect(latest.id).toBe("b");
  });
});
