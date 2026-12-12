import { PageErrorBoundary } from '../components/ErrorBoundary';
import React from 'react';
import StudyHistory from '../components/StudyHistory';
import { useAppStore } from '../store/useAppStore';

import { useShallow } from 'zustand/react/shallow';

export default function Sessions() {
    const data = useAppStore(useShallow(state => {
        const contest = state.appState?.contests?.[state.appState?.activeId] || {};
        return {
            studyLogs: contest.studyLogs,
            studySessions: contest.studySessions,
            categories: contest.categories
        };
    }));
    const deleteSession = useAppStore(state => state.deleteSession);

    return (<PageErrorBoundary pageName="Sessões">
        <StudyHistory
            studyLogs={data.studyLogs}
            studySessions={data.studySessions || []}
            categories={data.categories || []}
            onDeleteSession={deleteSession}
            mode="sessions"
        />
    </PageErrorBoundary>);
}

