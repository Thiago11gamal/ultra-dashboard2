// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import handler, { extractJsonText } from '../api/ai/generate-questions.js';

const question = {
  enunciado: 'Qual é o significado de "]"?',
  alternativas: [
    { letra: 'A', texto: 'Uma abertura' },
    { letra: 'B', texto: 'Um fechamento' },
  ],
  alternativa_correta: 'B',
  justificativa: 'O colchete fecha o bloco.',
  materia: 'Português',
  assunto: 'Pontuação',
  dificuldade: 'medio',
};
const success = () => Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify([question]) }] } }] });

function request() {
  const res = {
    headers: {},
    setHeader(key, value) { this.headers[key] = value; },
    status(code) { this.code = code; return this; },
    json(data) { this.data = data; return this; },
  };
  return handler({
    method: 'POST',
    headers: { authorization: 'Bearer token-de-teste' },
    body: { materia: 'Português', assunto: 'Pontuação', quantidade: 1 },
  }, res);
}

beforeEach(() => {
  vi.stubEnv('REQUIRE_AI_AUTH', 'false');
  vi.stubEnv('GEMINI_API_KEY', 'local-test');
  vi.stubEnv('GEMINI_MODEL', undefined);
  vi.stubEnv('GEMINI_FALLBACK_MODEL', undefined);
  vi.stubEnv('FIREBASE_WEB_API_KEY', 'local-test');
  vi.stubEnv('GEMINI_TIMEOUT_MS', '105000');
  for (const name of ['VERCEL_ENV', 'KV_REST_API_URL', 'KV_REST_API_TOKEN', 'UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN']) {
    vi.stubEnv(name, undefined);
  }
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('geração de questões', () => {
  it('recupera respostas com referências, cercas, aspas, delimitadores literais e vírgulas finais', () => {
    const raw = 'Veja [1].\n```json\n{"questoes":[' + JSON.stringify(question) + ',],}\n```';
    expect(JSON.parse(extractJsonText(raw))).toEqual({ questoes: [question] });
    expect(extractJsonText('Sem questões.')).toBe('[]');
  });

  it('recupera a lista em um envelope válido ou após um prefácio com colchete aberto', async () => {
    const wrapped = JSON.stringify({ data: { questoes: [question] } });
    const unfinishedIntro = 'Resposta [referência pendente.\n' + JSON.stringify([question]);
    expect(JSON.parse(extractJsonText(unfinishedIntro))).toEqual([question]);
    const fetchMock = vi.fn().mockResolvedValueOnce(Response.json({
      candidates: [{ content: { parts: [{ text: wrapped }] } }],
    }));
    vi.stubGlobal('fetch', fetchMock);
    const res = await request();
    expect(res.code).toBe(200);
    expect(res.data.questions).toEqual([question]);
  });

  it.each(['rede', 'HTTP 500'])('usa o reserva uma vez após falha %s', async (failure) => {
    const fetchMock = vi.fn();
    if (failure === 'rede') fetchMock.mockRejectedValueOnce(new TypeError('Conexão encerrada'));
    else fetchMock.mockResolvedValueOnce(new Response(null, { status: 500 }));
    fetchMock.mockResolvedValueOnce(success());
    vi.stubGlobal('fetch', fetchMock);
    const res = await request();
    expect(res.code).toBe(200);
    expect(res.data.questions).toEqual([question]);
    expect(fetchMock.mock.calls[1][0]).toContain('gemini-3.1-flash-lite');
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).generationConfig.maxOutputTokens).toBeGreaterThan(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('recupera uma conexão interrompida durante a leitura do modelo principal', async () => {
    const body = new ReadableStream({ start(controller) { controller.error(new TypeError('Conexão encerrada')); } });
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(body)).mockResolvedValueOnce(success());
    vi.stubGlobal('fetch', fetchMock);
    expect((await request()).code).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('normaliza aliases de schema antes de devolver questões ao frontend', async () => {
    const aliasQuestion = {
      statement: question.enunciado,
      options: [
        { letter: 'A', text: 'Uma abertura' },
        { letter: 'B', text: 'Um fechamento' },
      ],
      answer: 'B',
      explanation: question.justificativa,
      subject: question.materia,
      topic: question.assunto,
      difficulty: 'medio',
    };
    const fetchMock = vi.fn().mockResolvedValueOnce(Response.json({
      candidates: [{ content: { parts: [{ text: JSON.stringify([aliasQuestion]) }] } }],
    }));
    vi.stubGlobal('fetch', fetchMock);
    const res = await request();
    expect(res.code).toBe(200);
    expect(res.data.questions).toEqual([question]);
  });

  it.each([[undefined, 'gemini-3.1-flash-lite'], ['models/reserva-configurado', 'reserva-configurado']])(
    'usa a reserva configurada ou padrão mesmo quando o principal foi trocado', async (configured, expected) => {
      vi.stubEnv('GEMINI_MODEL', 'models/principal-configurado');
      vi.stubEnv('GEMINI_FALLBACK_MODEL', configured);
      const fetchMock = vi.fn().mockResolvedValueOnce(new Response(null, { status: 503 })).mockResolvedValueOnce(success());
      vi.stubGlobal('fetch', fetchMock);
      expect((await request()).code).toBe(200);
      expect(fetchMock.mock.calls[0][0]).toContain('/principal-configurado:');
      expect(fetchMock.mock.calls[1][0]).toContain('/' + expected + ':');
    },
  );

  it('repete o mesmo modelo uma vez quando o nome do principal coincide com a reserva', async () => {
    vi.stubEnv('GEMINI_MODEL', 'gemini-3.1-flash-lite');
    const fetchMock = vi.fn(async () => new Response(null, { status: 503, headers: { 'Retry-After': '0' } }));
    vi.stubGlobal('fetch', fetchMock);
    const res = await request();
    expect(res.code).toBe(503);
    expect(res.data.error).not.toContain('dois modelos');
    expect(fetchMock.mock.calls[0][0]).toBe(fetchMock.mock.calls[1][0]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('encerra com o código de timeout quando o prazo expira durante o corpo do Gemini', async () => {
    const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => ms === 105_000 ? deadline.signal : nativeTimeout(ms));
    const fetchMock = vi.fn(async (_url, { signal }) => new Response(new ReadableStream({
      pull(controller) {
        deadline.abort();
        controller.error(signal.reason);
      },
    })));
    vi.stubGlobal('fetch', fetchMock);
    const res = await request();
    expect(res.code).toBe(504);
    expect(res.data.code).toBe('GEMINI_TIMEOUT');
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each([[400, 502], [401, 502], [429, 503]])('não repete uma resposta HTTP %s permanente ou fora do prazo', async (status, expected) => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(null, { status, headers: { 'Retry-After': '240' } }));
    vi.stubGlobal('fetch', fetchMock);
    expect((await request()).code).toBe(expected);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('limita o tamanho do envelope e do texto aceito, antes de procurar questões', async () => {
    expect(extractJsonText(JSON.stringify([question]) + ' '.repeat(200 * 1024))).toBe('[]');
    const cancel = vi.fn();
    const stream = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(512 * 1024 + 1)); }, cancel });
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(stream));
    vi.stubGlobal('fetch', fetchMock);
    expect((await request()).code).toBe(502);
    expect(cancel).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('aplica o prazo global também ao corpo da autenticação e não inicia o Gemini após expirar', async () => {
    vi.stubEnv('REQUIRE_AI_AUTH', 'true');
    vi.stubEnv('GEMINI_TIMEOUT_MS', '120000');
    const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => ms === 110_000 ? deadline.signal : nativeTimeout(ms));
    const fetchMock = vi.fn(async (_url, { signal }) => ({
      ok: true,
      async json() {
        deadline.abort();
        signal.throwIfAborted();
      },
    }));
    vi.stubGlobal('fetch', fetchMock);
    const res = await request();
    expect(res.code).toBe(504);
    expect(res.data.code).toBe('GEMINI_TIMEOUT');
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('usa o contador atômico com TTL e bloqueia a geração quando a cota já foi consumida', async () => {
    vi.stubEnv('VERCEL_ENV', 'production');
    vi.stubEnv('KV_REST_API_URL', 'https://redis.example.test');
    vi.stubEnv('KV_REST_API_TOKEN', 'local-test');
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ users: [{ localId: 'aluno-1' }] }))
      .mockResolvedValueOnce(Response.json([{ result: null }, { result: 21 }]));
    vi.stubGlobal('fetch', fetchMock);
    const res = await request();
    expect(res.code).toBe(429);
    expect(res.headers['Retry-After']).toBe('60');
    expect(fetchMock.mock.calls[1][0]).toBe('https://redis.example.test/multi-exec');
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual([
      ['SET', 'arraia:ai:questions:user:aluno-1', '0', 'NX', 'EX', 60],
      ['INCR', 'arraia:ai:questions:user:aluno-1'],
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('interrompe a geração se o contador de produção não estiver configurado', async () => {
    vi.stubEnv('VERCEL_ENV', 'production');
    const fetchMock = vi.fn().mockResolvedValueOnce(Response.json({ users: [{ localId: 'aluno-2' }] }));
    vi.stubGlobal('fetch', fetchMock);
    const res = await request();
    expect(res.code).toBe(503);
    expect(res.data.code).toBe('AI_QUOTA_UNAVAILABLE');
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('aplica a cota de administrador usando os aliases Upstash', async () => {
    vi.stubEnv('VERCEL_ENV', 'production');
    vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://redis.example.test/');
    vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 'local-test');
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ users: [{ localId: 'admin-1', email: 'antunest040@gmail.com', emailVerified: true }] }))
      .mockResolvedValueOnce(Response.json([{ result: null }, { result: 61 }]));
    vi.stubGlobal('fetch', fetchMock);
    expect((await request()).code).toBe(429);
    expect(fetchMock.mock.calls[1][0]).toBe('https://redis.example.test/multi-exec');
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)[1][1]).toBe('arraia:ai:questions:admin:admin-1');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
