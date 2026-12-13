import { calculateLevel } from '../../utils/gamification.js';
import { buildAchievementStats } from '../../utils/analytics.js';
import { ACHIEVEMENTS } from '../../config/gamification.js';
import { markStorageDirty } from '../../utils/storageSafe.js';
import { sanitizePlainText } from '../../utils/sanitizeText.js';
import { normalizeContestNameInput } from '../../utils/contestNameHelper.js';

function applyGamificationInDraft(state, xpGained, targetContestId = null) {
    const resolvedContestId = targetContestId || state.appState.activeId;
    const activeData = state.appState.contests?.[resolvedContestId];
    if (!activeData || !activeData.user) return null;

    const currentXP = Number.isFinite(Number(activeData.user.xp)) ? Number(activeData.user.xp) : 0;
    const currentMaxLevel = Number.isFinite(Number(activeData.user.level)) && Number(activeData.user.level) >= 1 ? Number(activeData.user.level) : 1;
    const safeXpGained = Number.isFinite(Number(xpGained)) ? Number(xpGained) : 0;

    // ✅ FIX: Permitir que XP desça abaixo do mínimo do nível atual,
    // mas nunca abaixo de 0. O nível é recalculado dinamicamente.
    let newXP = Math.max(0, currentXP + safeXpGained);

    const currentAchievements = activeData.user.achievements || [];
    let stats = {};
    try {
        stats = buildAchievementStats(activeData) || {};
    } catch (err) {
        console.warn('[Gamification] buildAchievementStats falhou:', err);
        stats = {};
    }

    const newlyUnlocked = [];
    ACHIEVEMENTS.forEach(ach => {
        try {
            const isUnlocked = currentAchievements.some(u => (typeof u === 'string' ? u : u.id) === ach.id);
            if (!isUnlocked && ach.condition(stats)) newlyUnlocked.push(ach.id);
        } catch { /* ignore condition error */ }
    });

    if (newlyUnlocked.length > 0) {
        const achievementXp = newlyUnlocked.reduce((sum, id) => sum + (ACHIEVEMENTS.find(a => a.id === id)?.xpReward || 0), 0);
        newXP += achievementXp;
        activeData.user.achievements = [...currentAchievements, ...newlyUnlocked];
    }

    const calculatedLevel = calculateLevel(newXP);
    const finalLevel = Math.max(currentMaxLevel, calculatedLevel);

    activeData.user.level = finalLevel;
    activeData.user.xp = newXP;

    const newlyLeveledUp = calculatedLevel > currentMaxLevel;
    if (newlyLeveledUp) {
        const title = calculatedLevel - currentMaxLevel > 1
            ? `Níveis ${currentMaxLevel + 1} a ${calculatedLevel} Desbloqueados!`
            : `Nível ${calculatedLevel} Desbloqueado!`;
        return { level: calculatedLevel, title, xpGained: newXP - currentXP };
    }
    return null;
}

export const createGamificationSlice = (set, get) => ({
    processGamification: (xpGained) => {
        let levelUpDetail = null;
        set((state) => {
            levelUpDetail = applyGamificationInDraft(state, xpGained);
        });
        return levelUpDetail;
    },

    dispatchLevelUp: (detail) => {
        if (!detail || typeof window === 'undefined') return;
        queueMicrotask(() => {
            window.dispatchEvent(new CustomEvent('level-up', { detail }));
        });
    },

    awardExperience: (xpAmount, options = {}) => {
        let detail = null;
        let shouldDispatch = true;
        set((state) => {
            const targetContestId = options?.contestId || state.appState.activeId;
            shouldDispatch = targetContestId === state.appState.activeId;
            detail = applyGamificationInDraft(state, xpAmount, targetContestId);
            const nowIso = new Date().toISOString();
            const targetData = state.appState.contests?.[targetContestId];
            if (targetData) targetData.lastUpdated = nowIso;
            if (!options?.skipVersionBump) {
                state.appState.version = (state.appState.version || 0) + 1;
                state.appState.lastUpdated = nowIso;
            }
            markStorageDirty();
        });
        if (detail && shouldDispatch) get().dispatchLevelUp(detail);
    },

    updateUserName: (name) => set((state) => {
        const activeData = state.appState.contests[state.appState.activeId];
        if (!activeData) return;
        const cleanName = sanitizePlainText(normalizeContestNameInput(name));
        if (!cleanName) return;
        if (activeData.contestName === cleanName && activeData.name === cleanName && activeData.user?.name === cleanName) return;
        const nowIso = new Date().toISOString();
        if (!activeData.user) activeData.user = {};
        activeData.user.name = cleanName;
        activeData.contestName = cleanName;
        activeData.name = cleanName;
        activeData.lastUpdated = nowIso;
        state.appState.version = (state.appState.version || 0) + 1;
        state.appState.lastUpdated = nowIso;
        markStorageDirty();
    }),
});

