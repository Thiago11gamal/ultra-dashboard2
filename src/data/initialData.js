// Initial data structure for the dashboard
// Theme: Study/Exam Preparation (Ultra-Premium Version)

// Helper for Local YYYY-MM-DD
const getLocalYMD = () => {
    const d = new Date();
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
};

export const INITIAL_DATA = {
    user: {
        name: "Estudante",
        avatar: "👤",
        startDate: getLocalYMD(), // Local Date
        goalDate: null,  // Null default (no exam date set)
        xp: 0,
        level: 1, // Fix: start at level 1 (calculateLevel(0) = 1)
        achievements: [], // Unlocked achievement IDs
        targetProbability: 70
    },

    categories: [],

    simuladoRows: [], // Stores the raw input rows for Simulado Analysis per contest

    simulados: [],

    studyLogs: [], // Log of detailed study sessions for AI Coach

    studySessions: [], // History of sessions for StudyHistory

    notes: "",
    studyNotes: [],

    // NEW TOOLS DATA
    flashcardDecks: [],
    agenda: [],

    // Math calibration events for continuous improvement
    calibrationEvents: [],

    // Sorteio Inteligente do Monte Carlo (Cortes Históricos)
    historicalCutoffs: [],

    settings: {
        darkMode: 'auto',
        soundEnabled: true,
        pomodoroWork: 25,
        pomodoroBreak: 5,
    }
};

let exportRevokeTimeoutId = null;
let exportRevokeUrl = null;

// Export data as JSON file
export const exportData = (state) => {
    let serialized = '{}';
    try {
        const ancestors = [];
        serialized = JSON.stringify(state ?? {}, function omitCycles(_key, value) {
            if (value === null || typeof value !== 'object') return value;
            // Apenas uma referência a um ancestral forma um ciclo no ramo atual.
            while (ancestors.length && ancestors.at(-1) !== this) ancestors.pop();
            if (ancestors.includes(value)) return undefined;
            ancestors.push(value);
            return value;
        }, 2);
    } catch (err) {
        console.error('[Backup] Falha ao serializar dados para exportação:', err);
        return false;
    }
    const blob = new Blob([serialized], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.rel = 'noopener';

    // Use Local Date for filename
    const d = new Date();
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    const dateStr = `${year}-${month}-${day}`;

    a.download = `ultra-dashboard-backup-${dateStr}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);

    // Fix: Delay URL revocation so the browser has time to start the download
    // BUGFIX (memory/data): evitar acúmulo de timeouts/Blob URLs em exports sequenciais.
    if (exportRevokeTimeoutId) clearTimeout(exportRevokeTimeoutId);
    if (exportRevokeUrl) {
        try { URL.revokeObjectURL(exportRevokeUrl); } catch { /* ignore */ }
    }
    exportRevokeUrl = url;
    exportRevokeTimeoutId = setTimeout(() => {
        try { URL.revokeObjectURL(url); } catch { /* ignore */ }
        if (exportRevokeUrl === url) exportRevokeUrl = null;
        exportRevokeTimeoutId = null;
    }, 10_000);
    return true;
};

