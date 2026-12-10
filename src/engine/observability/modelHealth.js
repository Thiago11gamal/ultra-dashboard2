/**
 * modelHealth.js
 *
 * Lote 9 — Model health scoring para o Coach.
 *
 * Combina:
 * - drift de calibração;
 * - drift de probabilidade;
 * - drift de nota;
 * - drift de volatilidade;
 * - qualidade de calibração atual;
 * - volume amostral;
 * - governança de flags experimentais.
 */

import {
  detectScoreDrift,
  detectVolatilityDrift,
  detectCalibrationDrift,
  detectProbabilityCalibrationDrift,
} from './driftMonitor.js';

import {
  computeCalibrationDiagnostics,
} from '../../utils/calibration.js';
import { safeSetItem, safeGetJSON, safeRemoveItem } from '../../utils/coachStorage.js';
import { EXPERIMENTAL_MATH_FLAGS } from '../optimization/flagOptimizer.js';

const HEALTH_STORAGE_KEY = 'coach_model_health_v1';
const HEALTH_STORAGE_MAX = 100;

function clampFinite(value, min, max, fallback = min) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function createAlert({
  id,
  type,
  severity,
  message,
  metric = null,
}) {
  return {
    id,
    type,
    severity,
    message,
    metric,
    createdAt: Date.now(),
  };
}

/**
 * Avalia a saúde matemática do modelo.
 */
export function evaluateModelHealth(input = {}, options = {}) {
  const alerts = [];
  const metrics = {};

  let healthScore = 100;

  const calibrationEvents = Array.isArray(input.calibrationEvents)
    ? input.calibrationEvents
    : [];

  const probabilityPairs = Array.isArray(input.probabilityPairs)
    ? input.probabilityPairs
    : [];

  const scores = Array.isArray(input.scores) ? input.scores : [];
  const volatilities = Array.isArray(input.volatilities)
    ? input.volatilities
    : [];

  const features = input.features && typeof input.features === 'object'
    ? input.features
    : {};

  let calibrationDeduction = 0;

  // ==================== CALIBRATION DRIFT ====================
  const calibrationDrift = detectCalibrationDrift(
    calibrationEvents,
    options.calibration || {}
  );

  metrics.calibrationDrift = calibrationDrift;

  if (calibrationDrift?.hasDrift) {
    const severity = calibrationDrift.worstSeverity;

    if (severity === 'high') {
      calibrationDeduction += 25;

      alerts.push(
        createAlert({
          id: 'calibration_drift_high',
          type: 'calibration_drift',
          severity: 'high',
          message:
            'A calibração do modelo degradou significativamente nas amostras recentes.',
          metric: calibrationDrift.worstMetric,
        })
      );
    } else if (severity === 'medium') {
      calibrationDeduction += 12;

      alerts.push(
        createAlert({
          id: 'calibration_drift_medium',
          type: 'calibration_drift',
          severity: 'medium',
          message:
            'A calibração do modelo apresentou degradação moderada recentemente.',
          metric: calibrationDrift.worstMetric,
        })
      );
    } else if (severity === 'low') {
      calibrationDeduction += 5;

      alerts.push(
        createAlert({
          id: 'calibration_drift_low',
          type: 'calibration_drift',
          severity: 'low',
          message: 'Leve degradação de calibração detectada.',
          metric: calibrationDrift.worstMetric,
        })
      );
    }
  }

  // ==================== PROBABILITY CALIBRATION DRIFT ====================
  const probabilityCalibrationDrift = detectProbabilityCalibrationDrift(
    probabilityPairs,
    options.probabilityPairs || {}
  );

  metrics.probabilityCalibrationDrift = probabilityCalibrationDrift;

  if (probabilityCalibrationDrift?.isBadDrift) {
    if (probabilityCalibrationDrift.severity === 'high') {
      calibrationDeduction += 20;

      alerts.push(
        createAlert({
          id: 'probability_calibration_drift_high',
          type: 'probability_calibration_drift',
          severity: 'high',
          message:
            'As probabilidades previstas estão perdendo confiabilidade recentemente.',
          metric: 'probability_pairs',
        })
      );
    } else if (probabilityCalibrationDrift.severity === 'medium') {
      calibrationDeduction += 10;

      alerts.push(
        createAlert({
          id: 'probability_calibration_drift_medium',
          type: 'probability_calibration_drift',
          severity: 'medium',
          message:
            'Há sinais de degradação na confiabilidade das probabilidades previstas.',
          metric: 'probability_pairs',
        })
      );
    } else {
      calibrationDeduction += 4;
    }
  }

  // ==================== CURRENT CALIBRATION QUALITY ====================
  if (probabilityPairs.length >= 10) {
    const maxSafeBins = Math.max(2, Math.floor(probabilityPairs.length / 5));
    const diagnostics = computeCalibrationDiagnostics(probabilityPairs, {
      bins: Math.max(2, Math.min(options.bins ?? 6, maxSafeBins)),
    });
    const currentEce = Number.isFinite(diagnostics.ece)
      ? Number(diagnostics.ece.toFixed(6))
      : null;

    const usesPercentScale = probabilityPairs.some((pair) => {
      const rp = Number(pair?.probability);
      return pair?.probability !== null && pair?.probability !== undefined && Number.isFinite(rp) && rp > 1 && rp <= 100;
    });
    const validPairBriers = probabilityPairs
      .map((pair) => {
        if (pair?.probability === null || pair?.probability === undefined || pair?.observed === null || pair?.observed === undefined) return NaN;
        if (typeof pair.probability === 'boolean' || String(pair.probability).trim() === '' || String(pair.observed).trim() === '') return NaN;
        const rawP = Number(pair.probability);
        const p = usesPercentScale ? rawP / 100 : rawP;
        const y = typeof pair.observed === 'boolean' ? (pair.observed ? 1 : 0) : Number(pair.observed);
        return Number.isFinite(p) && Number.isFinite(y) ? Math.pow(Math.max(0, Math.min(1, p)) - y, 2) : NaN;
      })
      .filter(Number.isFinite);
    const currentAvgBrier = validPairBriers.length > 0
      ? Number((validPairBriers.reduce((a, b) => a + b, 0) / validPairBriers.length).toFixed(6))
      : null;

    metrics.currentCalibration = {
      count: probabilityPairs.length,
      ece: currentEce,
      mce: Number.isFinite(diagnostics.mce) ? Number(diagnostics.mce.toFixed(6)) : null,
      avgBrier: currentAvgBrier,
      reliability: diagnostics.reliability || [],
      brierDecomposition: diagnostics.brierDecomposition || null,
    };

    if (currentEce !== null && currentEce > 0.15) {
      calibrationDeduction += 15;

      alerts.push(
        createAlert({
          id: 'current_calibration_poor',
          type: 'current_calibration',
          severity: 'high',
          message: 'O erro de calibração atual está alto.',
          metric: 'ece',
        })
      );
    } else if (currentEce !== null && currentEce > 0.10) {
      calibrationDeduction += 8;

      alerts.push(
        createAlert({
          id: 'current_calibration_moderate',
          type: 'current_calibration',
          severity: 'medium',
          message: 'O erro de calibração atual está moderado.',
          metric: 'ece',
        })
      );
    }
  } else {
    // Fallback: quando há menos de 10 pares diretos mas existem eventos de telemetria
    // de calibração (gerados pelo Coach/Raio-X) com ECE/Brier já computados, expõe os
    // valores recentes em vez de exibir "—" permanentemente no HealthPanel.
    const parseStrictProbMetric = (v) => {
      if (v === null || v === undefined || typeof v === 'boolean' || String(v).trim() === '') return NaN;
      const n = Number(v);
      return Number.isFinite(n) && n >= 0 && n <= 1 ? n : NaN;
    };
    const recentEces = calibrationEvents
      .map((ev) => parseStrictProbMetric(ev?.ece))
      .filter(Number.isFinite);
    const recentBriers = calibrationEvents
      .map((ev) => parseStrictProbMetric(ev?.avgBrier ?? ev?.brier))
      .filter(Number.isFinite);
    const recentMces = calibrationEvents
      .map((ev) => {
        const directMce = parseStrictProbMetric(ev?.mce);
        if (Number.isFinite(directMce)) return directMce;
        if (Array.isArray(ev?.reliability) && ev.reliability.length > 0) {
          const gaps = ev.reliability
            .map((b) => {
              if (b?.gap === null || b?.gap === undefined || typeof b?.gap === 'boolean' || String(b.gap).trim() === '') return NaN;
              const g = Math.abs(Number(b.gap));
              return Number.isFinite(g) && g >= 0 && g <= 1 ? g : NaN;
            })
            .filter(Number.isFinite);
          return gaps.length > 0 ? gaps.reduce((max, gap) => Math.max(max, gap)) : NaN;
        }
        return NaN;
      })
      .filter(Number.isFinite);

    if (recentEces.length > 0 || recentBriers.length > 0) {
      const avgEce = recentEces.length > 0
        ? Number((recentEces.slice(-10).reduce((a, b) => a + b, 0) / Math.min(10, recentEces.length)).toFixed(6))
        : null;
      const avgBrier = recentBriers.length > 0
        ? Number((recentBriers.slice(-10).reduce((a, b) => a + b, 0) / Math.min(10, recentBriers.length)).toFixed(6))
        : null;
      const maxMce = recentMces.length > 0
        ? Number(Math.max(...recentMces.slice(-10)).toFixed(6))
        : null;
      metrics.currentCalibration = {
        count: Math.max(probabilityPairs.length, recentEces.length, recentBriers.length),
        ece: avgEce,
        mce: maxMce,
        avgBrier,
        source: 'calibration_telemetry',
      };
    } else {
      metrics.currentCalibration = {
        count: probabilityPairs.length,
        ece: null,
        mce: null,
        status: 'insufficient_data',
      };
    }
  }

  // Limita penalização conjunta de métricas de calibração correlacionadas (evita tripla contagem Brier/ECE/Drift)
  healthScore -= Math.min(35, calibrationDeduction);

  // ==================== SCORE DRIFT ====================
  const scoreDrift = detectScoreDrift(scores, options.score || {});
  metrics.scoreDrift = scoreDrift;

  if (scoreDrift?.isBadDrift) {
    if (scoreDrift.severity === 'high') {
      healthScore -= 12;

      alerts.push(
        createAlert({
          id: 'score_drift_high',
          type: 'performance_drift',
          severity: 'high',
          message: 'Queda relevante de desempenho detectada recentemente.',
          metric: 'score',
        })
      );
    } else if (scoreDrift.severity === 'medium') {
      healthScore -= 6;

      alerts.push(
        createAlert({
          id: 'score_drift_medium',
          type: 'performance_drift',
          severity: 'medium',
          message: 'Queda moderada de desempenho detectada recentemente.',
          metric: 'score',
        })
      );
    }
  }

  // ==================== VOLATILITY DRIFT ====================
  const volatilityDrift = detectVolatilityDrift(
    volatilities,
    options.volatility || {}
  );

  metrics.volatilityDrift = volatilityDrift;

  if (volatilityDrift?.isBadDrift) {
    if (volatilityDrift.severity === 'high') {
      healthScore -= 10;

      alerts.push(
        createAlert({
          id: 'volatility_drift_high',
          type: 'volatility_drift',
          severity: 'high',
          message: 'A volatilidade do desempenho aumentou significativamente.',
          metric: 'volatility',
        })
      );
    } else if (volatilityDrift.severity === 'medium') {
      healthScore -= 5;

      alerts.push(
        createAlert({
          id: 'volatility_drift_medium',
          type: 'volatility_drift',
          severity: 'medium',
          message: 'A volatilidade do desempenho aumentou moderadamente.',
          metric: 'volatility',
        })
      );
    }
  }

  // ==================== SAMPLE ADEQUACY ====================
  const rawSampleSize = input.sampleSize;
  const hasExplicitSampleSize = rawSampleSize !== null && rawSampleSize !== undefined && typeof rawSampleSize !== 'boolean' && String(rawSampleSize).trim() !== '' && Number.isFinite(Number(rawSampleSize));
  const sampleSize = hasExplicitSampleSize
    ? Math.max(0, Number(rawSampleSize))
    : scores.length;

  metrics.sampleSize = sampleSize;

  if (sampleSize < 5) {
    healthScore -= 15;

    alerts.push(
      createAlert({
        id: 'low_sample_size',
        type: 'data_adequacy',
        severity: 'high',
        message:
          'Há poucos dados para confiar nas projeções atuais. O sistema deve operar com mais conservadorismo.',
        metric: 'sample_size',
      })
    );
  } else if (sampleSize < 10) {
    healthScore -= 7;

    alerts.push(
      createAlert({
        id: 'moderate_sample_size',
        type: 'data_adequacy',
        severity: 'medium',
        message:
          'A quantidade de dados ainda é moderada. Projeções devem ser interpretadas com cautela.',
        metric: 'sample_size',
      })
    );
  }

  // ==================== FLAG GOVERNANCE ====================
  const experimentalFlags = Array.isArray(EXPERIMENTAL_MATH_FLAGS) && EXPERIMENTAL_MATH_FLAGS.length > 0
    ? EXPERIMENTAL_MATH_FLAGS
    : [
      'useStateSpace',
      'useDynamicVolatility',
      'usePosteriorMonteCarlo',
      'useBayesianTopics',
      'useDecisionUtility',
      'useBanditPlanner',
      'useKnowledgeGraph',
      'useAdvancedFsrs',
    ];

  const activeExperimentalFlags = experimentalFlags.filter(
    (flag) => features[flag] === true
  );

  metrics.activeExperimentalFlags = activeExperimentalFlags;

  if (activeExperimentalFlags.length > 4) {
    healthScore -= 6;

    alerts.push(
      createAlert({
        id: 'too_many_experimental_flags',
        type: 'flag_governance',
        severity: 'medium',
        message:
          'Muitas flags experimentais estão ativas simultaneamente. Isso dificulta atribuir causa a mudanças de desempenho.',
        metric: 'experimental_flags',
      })
    );
  }

  // ==================== TELEMETRY STALENESS ====================
  const lastTelemetryTimestamp = Number(input.lastTelemetryTimestamp) || 0;

  if (lastTelemetryTimestamp > 0) {
    const daysSinceTelemetry = Math.max(
      0,
      (Date.now() - lastTelemetryTimestamp) / 86400000
    );

    metrics.daysSinceLastTelemetry = Number(daysSinceTelemetry.toFixed(2));

    if (daysSinceTelemetry > 14) {
      healthScore -= 5;

      alerts.push(
        createAlert({
          id: 'stale_telemetry',
          type: 'telemetry',
          severity: 'low',
          message:
            'A telemetria de calibração está antiga. A avaliação de saúde pode estar defasada.',
          metric: 'telemetry_age',
        })
      );
    }
  } else {
    metrics.daysSinceLastTelemetry = null;
  }

  healthScore = clampFinite(healthScore, 0, 100, 100);

  let status = 'healthy';

  if (healthScore < 60) {
    status = 'critical';
  } else if (healthScore < 80) {
    status = 'degraded';
  }

  const recommendations = [];

  if (status === 'critical') {
    recommendations.push(
      'Reduza flags experimentais e volte para uma configuração mais conservadora.'
    );
  }

  if (alerts.some((alert) => alert.type === 'calibration_drift')) {
    recommendations.push(
      'Revise os thresholds de calibração e aumente o shrinkage de probabilidade.'
    );
  }

  if (alerts.some((alert) => alert.type === 'volatility_drift')) {
    recommendations.push(
      'Aumente a suavização de volatilidade e reduza a confiança em tendências recentes.'
    );
  }

  if (alerts.some((alert) => alert.type === 'performance_drift')) {
    recommendations.push(
      'Verifique se houve mudança real de nível do aluno ou apenas ruído amostral.'
    );
  }

  if (alerts.some((alert) => alert.type === 'data_adequacy')) {
    recommendations.push(
      'Evite decisões agressivas enquanto houver poucos dados.'
    );
  }

  if (recommendations.length === 0) {
    recommendations.push(
      'O sistema está estável. Mantenha monitoramento contínuo.'
    );
  }

  return {
    healthScore: Number(healthScore.toFixed(2)),
    status,
    generatedAt: Date.now(),
    alerts,
    metrics,
    recommendations,
  };
}

/**
 * Gera dados prontos para dashboard.
 */
export function generateHealthDashboard(health = {}) {
  if (!health || typeof health !== 'object') return null;

  const metrics = health.metrics || {};
  const alerts = health.alerts || [];

  return {
    generatedAt: health.generatedAt || Date.now(),
    healthScore: health.healthScore ?? null,
    status: health.status ?? 'unknown',
    cards: [
      {
        id: 'health_score',
        label: 'Health Score',
        value: health.healthScore ?? null,
        goodDirection: 'higher',
      },
      {
        id: 'sample_size',
        label: 'Amostras',
        value: metrics.sampleSize ?? null,
        goodDirection: 'higher',
      },
      {
        id: 'calibration_drift',
        label: 'Drift de Calibração',
        value: metrics.calibrationDrift?.worstSeverity || 'none',
        goodDirection: 'lower',
      },
      {
        id: 'score_drift',
        label: 'Drift de Nota',
        value: metrics.scoreDrift?.severity || 'none',
        goodDirection: 'lower',
      },
      {
        id: 'volatility_drift',
        label: 'Drift de Volatilidade',
        value: metrics.volatilityDrift?.severity || 'none',
        goodDirection: 'lower',
      },
      {
        id: 'experimental_flags',
        label: 'Flags Experimentais',
        value: Array.isArray(metrics.activeExperimentalFlags)
          ? metrics.activeExperimentalFlags.length
          : 0,
        goodDirection: 'lower',
      },
    ],
    alerts,
    recommendations: health.recommendations || [],
    metrics,
  };
}

function resolveHealthStorageKey(contestId) {
  if (contestId && typeof contestId === 'string' && contestId !== 'default') {
    return `${HEALTH_STORAGE_KEY}:${contestId}`;
  }
  return HEALTH_STORAGE_KEY;
}

/**
 * Salva snapshot de saúde.
 */
export function saveModelHealthSnapshot(snapshot, contestId) {
  if (!snapshot || typeof snapshot !== 'object') return false;
  const current = loadModelHealthSnapshots(contestId).filter(Boolean);
  const prev = current.length > 0 ? current[current.length - 1] : null;
  const snapTs = Number(snapshot.generatedAt) || 0;
  const prevTs = Number(prev?.generatedAt) || 0;
  const sameAlerts =
    prev &&
    Array.isArray(prev.alerts) &&
    Array.isArray(snapshot.alerts) &&
    prev.alerts.map((a) => a?.id).join('|') === snapshot.alerts.map((a) => a?.id).join('|');
  const isDuplicateBurst =
    prev &&
    snapTs > 0 &&
    prevTs > 0 &&
    Math.abs(snapTs - prevTs) < 60_000 &&
    prev.healthScore === snapshot.healthScore &&
    prev.status === snapshot.status &&
    sameAlerts;

  const next = isDuplicateBurst
    ? [...current.slice(0, -1), snapshot].slice(-HEALTH_STORAGE_MAX)
    : [...current, snapshot].slice(-HEALTH_STORAGE_MAX);

  return safeSetItem(resolveHealthStorageKey(contestId), next);
}

/**
 * Carrega snapshots de saúde.
 */
export function loadModelHealthSnapshots(contestId) {
  const parsed = safeGetJSON(resolveHealthStorageKey(contestId), []);
  return Array.isArray(parsed)
    ? parsed.filter((item) => item && typeof item === 'object' && !Array.isArray(item))
    : [];
}

/**
 * Limpa snapshots de saúde.
 */
export function clearModelHealthSnapshots(contestId) {
  safeRemoveItem(resolveHealthStorageKey(contestId));
}

export default {
  evaluateModelHealth,
  generateHealthDashboard,
  saveModelHealthSnapshot,
  loadModelHealthSnapshots,
  clearModelHealthSnapshots,
};

