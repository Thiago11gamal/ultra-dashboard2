import React from 'react';
import { render, screen } from '@testing-library/react';
import { it, expect } from 'vitest';
import SimuladoAnalysis from '../SimuladoAnalysis';

it('recalculates the displayed topic, discipline and overall scores after only a penalty changes', async () => {
  const penalized = { id: 'p', subject: 'Direito', topic: 'Atos', correct: 6, total: 10, blanks: 2, penaltyPerWrong: 1 };
  const unpenalized = { id: 'u', subject: 'Direito', topic: 'Prazos', correct: 4, total: 10, blanks: 0, penaltyPerWrong: 0 };
  const report = rows => <SimuladoAnalysis viewMode="report" rows={rows} penaltyPerWrong={1} />;
  const { rerender } = render(report([penalized, unpenalized]));

  // Two wrong answers cost two points on Atos. Prazos has no deductions.
  expect(await screen.findByText(/Sinal de Alerta\. 40%\./)).toBeTruthy();
  expect(screen.getByText('Crítico (40%). Foque na base.')).toBeTruthy();
  expect(screen.getByText('Atos')).toBeTruthy();
  expect(screen.getByText('Prazos')).toBeTruthy();
  expect(screen.getAllByText('40%')).toHaveLength(3);

  rerender(report([{ ...penalized, penaltyPerWrong: 0 }, unpenalized]));
  expect(await screen.findByText(/Sinal de Alerta\. 50%\./)).toBeTruthy();
  expect(screen.getByText('Atenção (50%). Pode evoluir.')).toBeTruthy();
  expect(screen.getByText('60%')).toBeTruthy();
  expect(screen.getByText('40%')).toBeTruthy();
});
