import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { sendEmailVerification } from 'firebase/auth';
import AdminEmailVerification from '../AdminEmailVerification';

vi.mock('firebase/auth', () => ({ sendEmailVerification: vi.fn() }));

describe('verificação do e-mail administrativo', () => {
  let user;
  let onVerified;

  beforeEach(() => {
    vi.resetAllMocks();
    user = {
      uid: 'owner-uid',
      email: 'antunest040@gmail.com',
      emailVerified: false,
      reload: vi.fn().mockResolvedValue(undefined),
      getIdToken: vi.fn().mockResolvedValue('fresh-token'),
    };
    onVerified = vi.fn();
    render(<AdminEmailVerification user={user} onVerified={onVerified} onLogout={vi.fn()} />);
  });
  afterEach(cleanup);

  async function clickButton(name) {
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name }));
    });
  }

  it('mostra o endereço conectado e envia a mensagem somente a pedido', async () => {
    expect(document.body.textContent).toContain(user.email);
    expect(sendEmailVerification).not.toHaveBeenCalled();
    await clickButton(/enviar e-mail de verificação/i);
    expect(sendEmailVerification).toHaveBeenCalledWith(user);
    expect(onVerified).not.toHaveBeenCalled();
  });

  it('mantém a verificação pendente quando o Firebase ainda não confirmou a conta', async () => {
    await clickButton(/já confirmei meu e-mail/i);
    expect(user.reload).toHaveBeenCalledOnce();
    expect(user.getIdToken).not.toHaveBeenCalled();
    expect(onVerified).not.toHaveBeenCalled();
  });

  it('atualiza o token antes de abrir o painel após a confirmação', async () => {
    user.reload.mockImplementation(async () => { user.emailVerified = true; });
    await clickButton(/já confirmei meu e-mail/i);
    expect(user.getIdToken).toHaveBeenCalledWith(true);
    expect(onVerified).toHaveBeenCalledOnce();
    expect(user.getIdToken.mock.invocationCallOrder[0]).toBeLessThan(onVerified.mock.invocationCallOrder[0]);
  });

  it('permite tentar de novo depois de uma falha de comunicação', async () => {
    user.reload.mockRejectedValueOnce(new Error('offline'));
    await clickButton(/já confirmei meu e-mail/i);
    expect(onVerified).not.toHaveBeenCalled();
    user.reload.mockImplementation(async () => { user.emailVerified = true; });
    await clickButton(/já confirmei meu e-mail/i);
    expect(onVerified).toHaveBeenCalledOnce();
  });

  it('mantém o acesso bloqueado se a renovação do token falhar', async () => {
    user.reload.mockImplementation(async () => { user.emailVerified = true; });
    user.getIdToken.mockRejectedValueOnce(new Error('token expired'));
    await clickButton(/já confirmei meu e-mail/i);
    expect(user.getIdToken).toHaveBeenCalledWith(true);
    expect(onVerified).not.toHaveBeenCalled();
  });
});
