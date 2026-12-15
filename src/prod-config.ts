import "dotenv/config";

/**
 * Configuracao da camada de producao.
 *
 * Tres integracoes, todas OPCIONAIS e independentes. Cada uma liga so quando as
 * suas variaveis existem -- da para ativar uma de cada vez, em producao:
 *
 *   1. DATABASE_URL
 *        pausa, sessoes, leads e agendamentos sobrevivem a deploy.
 *   2. GOOGLE_SERVICE_ACCOUNT_JSON + PLANILHA_ID
 *        o lead qualificado vira uma linha no Google Sheets (o CRM).
 *   3. GOOGLE_SERVICE_ACCOUNT_JSON + AGENDA_CALENDAR_ID
 *        agenda real: o agente consulta horarios livres e marca no Google Calendar.
 *
 * Sem nenhuma delas o agente roda exatamente como na demo.
 */

function opt(nome: string, padrao: string): string {
  const v = process.env[nome];
  return v && v.trim() ? v.trim() : padrao;
}

function num(nome: string, padrao: number): number {
  const v = process.env[nome];
  if (!v || !v.trim()) return padrao;
  const n = Number(v);
  return Number.isFinite(n) ? n : padrao;
}

/** "1,2,3,4,5" -> [1,2,3,4,5]  (0 = domingo ... 6 = sabado) */
function dias(nome: string, padrao: string): number[] {
  return opt(nome, padrao)
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n >= 0 && n <= 6);
}

/** "09:30" -> minutos desde a meia-noite (570). Invalido -> o padrao. */
function hhmm(nome: string, padrao: string): number {
  const bruto = opt(nome, padrao);
  const m = /^(\d{1,2}):(\d{2})$/.exec(bruto);
  const h = m ? Number(m[1]) : NaN;
  const min = m ? Number(m[2]) : NaN;
  if (!m || h > 23 || min > 59) {
    console.warn(`[config] ${nome}="${bruto}" invalido (use HH:MM). Usando ${padrao}.`);
    return hhmm(nome + "__padrao", padrao);
  }
  return h * 60 + min;
}

export const prod = {
  // --- 1. banco ---
  databaseUrl: opt("DATABASE_URL", ""),

  // --- 2. Google (service account) + planilha ---
  /** JSON da chave da service account, puro ou em base64 (base64 e mais facil no Railway). */
  googleCredenciais: opt("GOOGLE_SERVICE_ACCOUNT_JSON", ""),
  planilhaId: opt("PLANILHA_ID", ""),
  planilhaAba: opt("PLANILHA_ABA", "Leads"),

  // --- 3. agenda ---
  agenda: {
    calendarId: opt("AGENDA_CALENDAR_ID", ""),
    /** Dias de atendimento: 0=dom ... 6=sab. */
    dias: dias("AGENDA_DIAS", "1,2,3,4,5"),
    inicioMin: hhmm("AGENDA_INICIO", "09:00"),
    fimMin: hhmm("AGENDA_FIM", "18:00"),
    duracaoMin: Math.max(10, num("AGENDA_DURACAO_MIN", 30)),
    /**
     * Quantos atendimentos podem acontecer AO MESMO TEMPO na agenda compartilhada.
     * Em geral, o numero de consultores trabalhando em paralelo.
     * Default 1: nunca marca dois ao mesmo tempo ate voce dizer que pode.
     */
    simultaneos: Math.max(1, num("AGENDA_SIMULTANEOS", 1)),
    /** Antecedencia minima, em minutos: nao oferece horario daqui a 5 minutos. */
    antecedenciaMin: Math.max(0, num("AGENDA_ANTECEDENCIA_MIN", 120)),
    /** Ate quantos dias a frente oferece horario. */
    janelaDias: Math.min(30, Math.max(1, num("AGENDA_JANELA_DIAS", 7))),
  },

  // --- robustez ---
  /** Mensagens por minuto, por numero. Acima disso o webhook ignora. */
  rateLimitPorMin: num("RATE_LIMIT_MSGS_MIN", 20),
  geminiTentativas: Math.max(1, num("GEMINI_TENTATIVAS", 3)),
  geminiTimeoutMs: Math.max(5_000, num("GEMINI_TIMEOUT_MS", 20_000)),
  /** O que o cliente recebe quando o Gemini falha de vez. Silencio e pior que pedir para repetir. */
  fraseErro: opt(
    "FRASE_ERRO",
    "Tive um probleminha aqui agora. Pode me mandar de novo daqui a pouquinho?"
  ),
};

export function dbConfigurado(): boolean {
  return prod.databaseUrl !== "";
}
export function googleAtivo(): boolean {
  return prod.googleCredenciais !== "";
}
export function planilhaAtiva(): boolean {
  return googleAtivo() && prod.planilhaId !== "";
}
export function agendaAtiva(): boolean {
  return googleAtivo() && prod.agenda.calendarId !== "";
}
