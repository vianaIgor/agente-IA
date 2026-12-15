import { prod, planilhaAtiva } from "./prod-config";
import { googleFetch } from "./google";
import { enfileirar } from "./db";
import { leadsPendentesDePlanilha, marcarPlanilhaOk } from "./store";

/**
 * O CRM: uma linha por lead no Google Sheets.
 *
 * Colunas A..K. A coluna K (Status) e DE QUEM ATENDE: o agente escreve "Novo" na
 * criacao e nunca mais toca nela, para nao apagar o "Em atendimento" ou "Matriculou"
 * que o consultor digitou. Atualizacoes do lead reescrevem so C..J.
 */

const CABECALHO = [
  "ID", "Data", "Nome", "WhatsApp", "Já é aluno", "Objetivo",
  "Nível de inglês", "Curso", "Pagamento", "Agendamento", "Status",
];

/** O que a planilha precisa saber do lead. Mesmos nomes do Lead de tools.ts. */
export interface LinhaLead {
  nome: string;
  jaEAluno: boolean;
  objetivo: string;
  nivelIngles: string;
  curso: string;
  formaPagamento: string;
  agendamento: string;
}

const BASE = () =>
  `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(prod.planilhaId)}`;
const aba = () => `'${prod.planilhaAba.replace(/'/g, "''")}'`;
const intervalo = (r: string) => encodeURIComponent(`${aba()}!${r}`);

let cabecalhoOk = false;

/** Escreve a linha de titulos se a aba estiver vazia. Tambem serve de teste de acesso. */
export async function garantirCabecalho(): Promise<void> {
  if (cabecalhoOk) return;
  const r = await googleFetch<{ values?: string[][] }>(`${BASE()}/values/${intervalo("A1:K1")}`);
  if (!r.values || r.values.length === 0) {
    await googleFetch(`${BASE()}/values/${intervalo("A1:K1")}?valueInputOption=RAW`, {
      method: "PUT",
      body: { values: [CABECALHO] },
    });
  }
  cabecalhoOk = true;
}

function formatarData(d: Date, tz: string): string {
  return new Intl.DateTimeFormat("pt-BR", {
    timeZone: tz,
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  })
    .format(d)
    .replace(",", "");
}

/**
 * Cria ou atualiza a linha do lead. Idempotente: acha a linha pelo ID, entao
 * rodar duas vezes nao duplica. Tudo passa por uma fila unica para que o reenvio
 * automatico e um registro novo nunca criem a mesma linha em paralelo.
 */
export function enviarParaPlanilha(
  id: string,
  telefone: string,
  lead: LinhaLead,
  criadoEm: Date,
  timezone: string
): Promise<void> {
  return enfileirar("planilha", async () => {
    await garantirCabecalho();

    const colunaA = await googleFetch<{ values?: string[][] }>(`${BASE()}/values/${intervalo("A:A")}`);
    const linhas = colunaA.values ?? [];
    const indice = linhas.findIndex((l) => l[0] === id);

    const meio = [
      lead.nome,
      telefone,
      lead.jaEAluno ? "sim" : "não",
      lead.objetivo,
      lead.nivelIngles,
      lead.curso,
      lead.formaPagamento,
      lead.agendamento,
    ]; // colunas C..J

    if (indice >= 0) {
      const linha = indice + 1; // a API conta a partir de 1
      await googleFetch(`${BASE()}/values/${intervalo(`C${linha}:J${linha}`)}?valueInputOption=RAW`, {
        method: "PUT",
        body: { values: [meio] },
      });
    } else {
      await googleFetch(
        `${BASE()}/values/${intervalo("A:K")}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
        {
          method: "POST",
          body: { values: [[id, formatarData(criadoEm, timezone), ...meio, "Novo"]] },
        }
      );
    }
  });
}

/**
 * Reenvia leads que o banco guardou mas a planilha nao recebeu (API fora do ar,
 * permissao errada que foi corrigida depois...). Roda no boot e a cada 5 minutos.
 */
export async function reenviarPendentes(timezone: string): Promise<number> {
  if (!planilhaAtiva()) return 0;
  const pendentes = await leadsPendentesDePlanilha();
  let enviados = 0;
  for (const p of pendentes) {
    try {
      await enviarParaPlanilha(
        p.id,
        p.chatid.split("@")[0] ?? p.chatid,
        p.dados as unknown as LinhaLead,
        p.criadoEm,
        timezone
      );
      await marcarPlanilhaOk(p.id);
      enviados++;
    } catch (e) {
      console.warn(`[planilha] lead ${p.id} segue pendente:`, e instanceof Error ? e.message : e);
      break; // se uma falha, as proximas tendem a falhar igual: tenta de novo no proximo ciclo
    }
  }
  if (enviados > 0) console.log(`[planilha] ${enviados} lead(s) pendente(s) reenviado(s)`);
  return enviados;
}
