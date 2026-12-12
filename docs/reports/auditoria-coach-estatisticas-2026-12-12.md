# Auditoria do Coach IA e de Estatísticas

Verificação local de 12 de dezembro de 2026. O trabalho acompanhou o caminho dos dados desde o registro de uma sessão ou prova até as notas, recomendações, projeções e alertas exibidos nos menus.

| Área | O que foi conferido |
| --- | --- |
| Notas e escalas | Acertos, erros, brancos, penalidade por questão, notas em pontos e percentuais, escalas com piso negativo ou positivo e ponderação pelo volume de questões. |
| Histórico | Identificação de provas por lote, coexistência de resumos e linhas detalhadas, importações antigas em formato de lista ou objeto, resultado zero e exclusão de tentativas futuras ou invalidadas. |
| Foco e planejamento | Carga dos últimos sete dias, sessões vinculadas ao mesmo registro, Planner, Pendências e escolha da disciplina pela sua identificação quando os nomes coincidem. |
| Estatísticas e projeções | Médias por prova e por questão, variância ponderada, tendência por dia, intervalos de confiança e limites da escala nas simulações de Monte Carlo. |
| Calibração e decisões | Brier, perda logarítmica, erro de calibração médio e máximo, quantidade de observações por faixa, avaliação histórica, ordenação de tópicos e comparação de estratégias. |
| Integração no Chromium | Importação de dois concursos, Estatísticas, Planner, Pendências, Raio-X Técnico, oito seções da Central de Controle e revisão de um flashcard iniciada pelo Coach. |

## Casos de referência

- Em uma prova de 20 questões com 10 acertos, dois brancos e oito erros, apenas dois erros descontam um ponto cada. O resultado esperado é **8 pontos líquidos e 40%**. Inverter as linhas conserva o resultado.
- Uma nota de **850 na escala 400–1.000** equivale a **75 na escala 0–100**. Quando representa dez questões e é combinada com outras 30 de nota 50, a média ponderada é **56,25**. A ausência de uma contagem de acertos no primeiro registro permite calcular a nota e mantém o número de acertos desconhecido.
- Uma previsão de **80%** produz Brier **0,04** para sucesso e **0,64** para insucesso. Um resultado pendente fica fora da avaliação.
- No teste de navegação, os dois concursos têm uma prova e uma disciplina com os mesmos identificadores. Ao trocar de concurso, a última nota em Estatísticas passa de **70 para 20** e o Coach passa a mostrar as revisões do concurso selecionado.

## Como reproduzir

Passaram 1.317 testes em 128 arquivos Vitest e os dois testes da varredura matemática em um arquivo adicional. Após os últimos ajustes no Coach, os 41 testes das quatro suítes afetadas também passaram. Os três cenários de navegação em Chromium, o ESLint e a compilação de produção terminaram com sucesso.

Com as dependências do projeto instaladas, `npm run test:run` executa a suíte Vitest. A varredura com semente fixa compara 900 provas em três escalas e verifica 270 cenários de calibração. [Varredura matemática](../../src/utils/__tests__/coachStatsInvariants.test.js) · [Regressões entre menus](../../src/utils/__tests__/coachStatsParity.test.jsx)

Com o Chromium do Playwright instalado, `npx playwright test --project=chromium --workers=1` percorre os fluxos do navegador. A configuração do projeto inicia o servidor em modo local. [Teste de navegação e troca de concurso](../../e2e/coach-estatisticas.spec.js)

Os testes usam dados sintéticos e históricos controlados. Estimar o erro das probabilidades de aprovação em concursos reais exige comparar previsões registradas antes da prova com os resultados observados depois.
