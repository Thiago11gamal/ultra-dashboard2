export const CONTEST_NAME_MAX_LENGTH = 100;

export const CONTEST_QUICK_SUGGESTIONS = [
  'Defensoria Pública',
  'Polícia Federal',
  'Magistratura',
  'Ministério Público',
  'Tribunais (TJ / TRF)',
  'Receita Federal',
  'OAB',
  'ENEM',
];

const PLACEHOLDER_NAMES = new Set([
  'novo concurso',
  'estudante',
  'visitante',
  'meu painel',
  'sem nome',
]);

const LOWERCASE_CONNECTORS = new Set([
  'de', 'da', 'do', 'das', 'dos',
  'e', 'em', 'para', 'por', 'com',
  'no', 'na', 'nos', 'nas', 'ao', 'aos', 'à', 'às',
]);

const UPPERCASE_ACRONYMS = new Set([
  'PF', 'PRF', 'PC', 'PM', 'PP', 'GM',
  'OAB', 'ENEM', 'CNU', 'ITA', 'IME', 'CACD',
  'INSS', 'IBGE', 'IBAMA', 'ICMBIO', 'INCRA', 'FUNAI',
  'ANVISA', 'ANATEL', 'ANEEL', 'ANAC', 'ANTAQ', 'ANTT', 'ANP', 'ANS',
  'BACEN', 'BCB', 'BNDES', 'CVM', 'SUSEP', 'IPEA',
  'CEF', 'BB', 'BRB',
  'CGU', 'TCU', 'TCE', 'TCM', 'ABIN',
  'AGU', 'PGE', 'PGM', 'PGFN', 'PGDF',
  'DPE', 'DPU', 'DPDF',
  'MP', 'MPF', 'MPT', 'MPE', 'MPM', 'MPDFT', 'CNMP', 'CNJ',
  'TJ', 'TRF', 'TRT', 'TRE', 'TST', 'TSE', 'STJ', 'STF', 'STM',
  'RFB', 'SEFAZ', 'ISS', 'ICMS', 'AFT', 'AFRFB',
  'TI', 'SUS', 'EBSERH', 'FIOCRUZ',
  'I', 'II', 'III', 'IV', 'V', 'VI',
]);

const COMPOUND_ACRONYM_RE = /^(?:TJ|TRF|TRT|TRE|TCE|TCM|DPE|PGE|PGM|MPE|PC|PM|PP|CBM|DETRAN|SEFAZ)(?:[A-Z]{2}|\d{1,2})$/i;

const ACCENT_REPLACEMENTS = {
  publica: 'Pública',
  publico: 'Público',
  publicas: 'Públicas',
  publicos: 'Públicos',
  ministerio: 'Ministério',
  policia: 'Polícia',
  policias: 'Polícias',
  judiciario: 'Judiciário',
  judiciaria: 'Judiciária',
  tecnico: 'Técnico',
  tecnica: 'Técnica',
  medio: 'Médio',
  media: 'Média',
  medico: 'Médico',
  medica: 'Médica',
  contabil: 'Contábil',
  contabeis: 'Contábeis',
  uniao: 'União',
  justica: 'Justiça',
  educacao: 'Educação',
  saude: 'Saúde',
  legislacao: 'Legislação',
  administracao: 'Administração',
  cartorio: 'Cartório',
  cartorios: 'Cartórios',
  auditoria: 'Auditoria',
  previdencia: 'Previdência',
  previdenciario: 'Previdenciário',
  tributario: 'Tributário',
  tributaria: 'Tributária',
  juridico: 'Jurídico',
  juridica: 'Jurídica',
  bancario: 'Bancário',
  bancaria: 'Bancária',
  penitenciario: 'Penitenciário',
  penitenciaria: 'Penitenciária',
  rodoviaria: 'Rodoviária',
  rodoviario: 'Rodoviário',
  diplomata: 'Diplomata',
  diplomacia: 'Diplomacia',
};

export function normalizeContestNameInput(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/\s+/g, ' ').trim().slice(0, CONTEST_NAME_MAX_LENGTH);
}

export function isPlaceholderContestName(name) {
  const clean = normalizeContestNameInput(name).toLowerCase();
  return !clean || PLACEHOLDER_NAMES.has(clean);
}

function formatSingleWord(word, isFirstWord) {
  if (!word) return word;
  const lower = word.toLowerCase();
  const upper = word.toUpperCase();

  if (UPPERCASE_ACRONYMS.has(upper) || COMPOUND_ACRONYM_RE.test(word)) {
    return upper;
  }
  if (!isFirstWord && LOWERCASE_CONNECTORS.has(lower)) {
    return lower;
  }
  if (Object.prototype.hasOwnProperty.call(ACCENT_REPLACEMENTS, lower)) {
    return ACCENT_REPLACEMENTS[lower];
  }
  // Preserve intentional mixed/uppercase custom tokens (e.g. "Petrobras", "Cespe", "FGV", "eSocial")
  if (word !== lower && word !== upper) {
    return word;
  }
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

export function formatSmartContestTitle(raw) {
  const normalized = normalizeContestNameInput(raw);
  if (!normalized) return '';

  const words = normalized.split(' ');
  let forceCapNext = true;

  return words
    .map((token) => {
      if (token === '-' || token === '–' || token === '—' || token === '/' || token === ':') {
        forceCapNext = true;
        return token;
      }

      // Wrap punctuation like "(tjsp)" or "(tj/trf)"
      const match = /^([([{"']*)(.*?)([)\]}"',.;:!?]*)$/.exec(token);
      const lead = match ? match[1] : '';
      const core = match ? match[2] : token;
      const trail = match ? match[3] : '';
      if (!core) return token;

      // Handle hyphenated acronyms like "trf-1", "tj-sp", "pc-df" or slash tokens like "tj/trf"
      const formattedCore = core.includes('/')
        ? core.split('/').map((part, idx) => formatSingleWord(part, forceCapNext || idx >= 0)).join('/')
        : core.includes('-')
          ? (() => {
              const [left, ...rest] = core.split('-');
              const right = rest.join('-');
              if (UPPERCASE_ACRONYMS.has(left.toUpperCase()) && (/^[a-z]{2}$/i.test(right) || /^\d{1,2}$/.test(right))) {
                return `${left.toUpperCase()}-${right.toUpperCase()}`;
              }
              return [left, ...rest].map((part, idx) => formatSingleWord(part, forceCapNext || idx > 0)).join('-');
            })()
          : formatSingleWord(core, forceCapNext);

      forceCapNext = Boolean(lead) || /[:/—–-]$/.test(trail);
      return `${lead}${formattedCore}${trail}`;
    })
    .join(' ');
}

export function getSmartContestTitleSuggestion(raw) {
  const clean = normalizeContestNameInput(raw);
  if (!clean || isPlaceholderContestName(clean)) return null;
  const formatted = formatSmartContestTitle(clean);
  return formatted && formatted !== clean ? formatted : null;
}
