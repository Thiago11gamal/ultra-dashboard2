export const needsDireitoRecovery = (id, contest) =>
  id === 'contest-7e146398-1fbf-48b6-904f-98d2f70d9f66' &&
  (!Array.isArray(contest?.categories) || contest.categories.length === 0);

// Keep the synchronous recovery contract used by store hydration and contest selection.
// Build a fresh snapshot only when the legacy contest actually needs repair.
export const createRecoveredDireito = () => ({
  contestName: "Direito",
  user: {
    name: "Direito",
    avatar: "⚖️",
    startDate: "2026-07-01",
    goalDate: null,
    xp: 250,
    level: 2,
    achievements: ["first_step", "deep_work"],
    targetProbability: 75,
    targetScore: 80
  },
  categories: [
    {
      id: "cat-99ccb06a-f49d-4f4b-a9e3-77b0937c4eb6",
      name: "Direito Administrativo",
      color: "#3b82f6",
      icon: "⚖️",
      weight: 10,
      maxScore: 100,
      level: 1,
      totalMinutes: 120,
      lastStudiedAt: "2026-07-03T18:00:00.000Z",
      tasks: [
        {
          id: "task-4d93cbeb-185e-4213-a2cd-d2d6fae9bda",
          text: "Lei da Improbidade Administrativa",
          title: "Lei da Improbidade Administrativa",
          completed: false,
          priority: "high",
          status: "active"
        },
        {
          id: "task-ai-row-d35577fb-ebf9-49fc-9142-c7a2a485a108",
          text: "Questões e Exercícios de Direito Administrativo",
          title: "Questões e Exercícios de Direito Administrativo",
          completed: false,
          priority: "medium",
          status: "active"
        }
      ],
      simuladoStats: {
        average: 38.18,
        lastAttempt: 38.18,
        trend: "stable",
        level: "BAIXO",
        history: [
          {
            id: "sim-hist-admin-1",
            date: "2026-07-03",
            score: 38.18,
            total: 100,
            correct: 38,
            topic: "Lei da Improbidade",
            name: "Lei da Improbidade"
          }
        ]
      }
    },
    {
      id: "cat-b2b0660e-fa18-47ec-b52c-8d7eaf8b0fef",
      name: "Direito Constitucional",
      color: "#8b5cf6",
      icon: "📜",
      weight: 10,
      maxScore: 100,
      level: 1,
      totalMinutes: 150,
      lastStudiedAt: "2026-07-03T19:30:00.000Z",
      tasks: [
        {
          id: "task-71738a55-e5ba-48f2-8fc6-1cc9a3f8d25",
          text: "Processo Legislativo",
          title: "Processo Legislativo",
          completed: false,
          priority: "high",
          status: "active"
        },
        {
          id: "task-protocolo-v1",
          text: "[PROTOCOLO PRIORITÁRIO] [V1] (Volume 2)",
          title: "[PROTOCOLO PRIORITÁRIO] [V1] (Volume 2)",
          completed: false,
          priority: "medium",
          status: "active"
        }
      ],
      simuladoStats: {
        average: 51.46,
        lastAttempt: 51.46,
        trend: "stable",
        level: "MÉDIO",
        history: [
          {
            id: "sim-hist-const-1",
            date: "2026-07-03",
            score: 51.46,
            total: 100,
            correct: 51,
            topic: "Processo Legislativo",
            name: "Processo Legislativo"
          }
        ]
      }
    },
    {
      id: "cat-d8adfe14-8d5e-4902-bcba-c95555098c2c",
      name: "Revisão Geral Complementar",
      color: "#10b981",
      icon: "📚",
      weight: 8,
      maxScore: 100,
      level: 1,
      totalMinutes: 90,
      lastStudiedAt: "2026-07-02T16:00:00.000Z",
      tasks: [
        {
          id: "task-protocolo-mestre",
          text: "[PROTOCOLO PRIORITÁRIO] ALERTA MESTRE",
          title: "[PROTOCOLO PRIORITÁRIO] ALERTA MESTRE",
          completed: false,
          priority: "high",
          status: "active"
        },
        {
          id: "task-otimizacao",
          text: "[OTIMIZAÇÃO DE BASE]",
          title: "[OTIMIZAÇÃO DE BASE]",
          completed: false,
          priority: "medium",
          status: "active"
        }
      ],
      simuladoStats: {
        average: 45.0,
        lastAttempt: 45.0,
        trend: "stable",
        level: "MÉDIO",
        history: [
          {
            id: "sim-hist-rev-1",
            date: "2026-07-02",
            score: 45.0,
            total: 100,
            correct: 45,
            topic: "Revisão Geral",
            name: "Revisão Geral"
          }
        ]
      }
    }
  ],
  simuladoRows: [],
  simulados: [],
  studyLogs: [],
  studySessions: [],
  notes: "Anotações do Concurso de Direito",
  flashcardDecks: [],
  agenda: [],
  calibrationEvents: [],
  historicalCutoffs: [],
  settings: {
    darkMode: "auto",
    soundEnabled: true,
    pomodoroWork: 25,
    pomodoroBreak: 5
  }
});
