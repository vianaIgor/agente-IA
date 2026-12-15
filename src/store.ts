import { pool } from "./db";
import { guardarLead, leadAnterior } from "./catalogo";

/**
 * Todas as consultas ao banco ficam aqui. Com `pool` nulo (sem DATABASE_URL) cada
 * funcao cai num equivalente em memoria ou vira no-op, e o agente funciona como na demo.
 */

type Dados = Record<string, unknown>;

// ---------------------------------------------------------------------------
// Pausa
// ---------------------------------------------------------------------------

/** Nunca encurta uma pausa existente: GREATEST ignora NULL e fica com a maior. */
export async function salvarPausa(chatid: string, ateMs: number, motivo: string): Promise<void> {
  if (!pool) return;
  await pool.query(
    `INSERT INTO conversas (chatid, pausado_ate, motivo, atualizado_em)
     VALUES ($1, to_timestamp($2::double precision / 1000.0), $3, now())
     ON CONFLICT (chatid) DO UPDATE SET
       pausado_ate   = GREATEST(conversas.pausado_ate, EXCLUDED.pausado_ate),
       motivo        = EXCLUDED.motivo,
       atualizado_em = now()`,
    [chatid, ateMs, motivo]
  );
}

export async function carregarPausasAtivas(): Promise<Array<{ chatid: string; ate: number }>> {
  if (!pool) return [];
  const r = await pool.query(
    `SELECT chatid, extract(epoch FROM pausado_ate) * 1000 AS ate
       FROM conversas WHERE pausado_ate > now()`
  );
  return (r.rows as Array<{ chatid: string; ate: string | number }>).map((x) => ({
    chatid: x.chatid,
    ate: Number(x.ate),
  }));
}

export async function limparPausasVencidasDb(): Promise<void> {
  if (!pool) return;
  await pool.query(
    `DELETE FROM conversas WHERE pausado_ate IS NULL OR pausado_ate < now() - interval '7 days'`
  );
}

// ---------------------------------------------------------------------------
// Sessoes (historico da conversa com o modelo)
//
// Um snapshot por conversa, regravado a cada turno. O historico ja e podado em
// agent.ts (maxHistorico), entao o snapshot e pequeno. O JSON inclui os
// `thoughtSignature` do Gemini 3.x -- precisam voltar EXATAMENTE como vieram.
// ---------------------------------------------------------------------------

export async function salvarSessaoDb(chatid: string, historicoJson: string): Promise<void> {
  if (!pool) return;
  await pool.query(
    `INSERT INTO sessoes (chatid, historico, atualizado_em) VALUES ($1, $2::jsonb, now())
     ON CONFLICT (chatid) DO UPDATE SET historico = EXCLUDED.historico, atualizado_em = now()`,
    [chatid, historicoJson]
  );
}

export async function apagarSessaoDb(chatid: string): Promise<void> {
  if (!pool) return;
  await pool.query(`DELETE FROM sessoes WHERE chatid = $1`, [chatid]);
}

export async function carregarSessoesDb(
  ttlMs: number
): Promise<Array<{ chatid: string; historico: unknown[]; ultimoAcesso: number }>> {
  if (!pool) return [];
  const r = await pool.query(
    `SELECT chatid, historico, extract(epoch FROM atualizado_em) * 1000 AS ts
       FROM sessoes
      WHERE atualizado_em > now() - ($1::double precision * interval '1 millisecond')`,
    [ttlMs]
  );
  return (r.rows as Array<{ chatid: string; historico: unknown; ts: string | number }>)
    .filter((x) => Array.isArray(x.historico))
    .map((x) => ({
      chatid: x.chatid,
      historico: x.historico as unknown[],
      ultimoAcesso: Number(x.ts),
    }));
}

export async function limparSessoesVelhasDb(ttlMs: number): Promise<void> {
  if (!pool) return;
  await pool.query(
    `DELETE FROM sessoes WHERE atualizado_em < now() - ($1::double precision * interval '1 millisecond')`,
    [ttlMs]
  );
}

// ---------------------------------------------------------------------------
// Leads
//
// `id` e sempre string: no banco vem do BIGSERIAL (o pg devolve int8 como texto);
// sem banco e o telefone. Quem usa so precisa de uma chave estavel por conversa.
// ---------------------------------------------------------------------------

export interface LeadSalvo {
  id: string;
  dados: Dados;
}

export async function buscarLead(chatid: string): Promise<LeadSalvo | undefined> {
  if (!pool) {
    const dados = leadAnterior<Dados>(chatid);
    return dados ? { id: telefoneDe(chatid), dados } : undefined;
  }
  const r = await pool.query(`SELECT id, dados FROM leads WHERE chatid = $1`, [chatid]);
  const row = r.rows[0] as { id: string | number; dados: Dados } | undefined;
  return row ? { id: String(row.id), dados: row.dados } : undefined;
}

/** Grava (ou atualiza) o lead. Atualizar zera a marca de sincronia: a planilha precisa rever. */
export async function salvarLead(chatid: string, dados: Dados): Promise<string> {
  if (!pool) {
    guardarLead(chatid, dados);
    return telefoneDe(chatid);
  }
  const r = await pool.query(
    `INSERT INTO leads (chatid, dados) VALUES ($1, $2::jsonb)
     ON CONFLICT (chatid) DO UPDATE SET
       dados            = EXCLUDED.dados,
       planilha_sync_em = NULL,
       atualizado_em    = now()
     RETURNING id`,
    [chatid, JSON.stringify(dados)]
  );
  return String((r.rows[0] as { id: string | number }).id);
}

export async function marcarPlanilhaOk(id: string): Promise<void> {
  if (!pool) return;
  await pool.query(`UPDATE leads SET planilha_sync_em = now() WHERE id = $1`, [id]);
}

export async function leadsPendentesDePlanilha(): Promise<
  Array<{ id: string; chatid: string; dados: Dados; criadoEm: Date }>
> {
  if (!pool) return [];
  const r = await pool.query(
    `SELECT id, chatid, dados, criado_em FROM leads
      WHERE planilha_sync_em IS NULL ORDER BY id LIMIT 20`
  );
  return (
    r.rows as Array<{ id: string | number; chatid: string; dados: Dados; criado_em: Date }>
  ).map((x) => ({ id: String(x.id), chatid: x.chatid, dados: x.dados, criadoEm: x.criado_em }));
}

function telefoneDe(chatid: string): string {
  return chatid.split("@")[0] ?? chatid;
}

// ---------------------------------------------------------------------------
// Agendamentos
// ---------------------------------------------------------------------------

export interface Agendamento {
  inicio: Date;
  fim: Date;
  tipo: string;
  rotulo: string;
  eventoId: string;
}

const agendamentosMem = new Map<string, Agendamento>();

/** O agendamento confirmado que ainda nao terminou. Passado nao conta: o cliente pode marcar de novo. */
export async function buscarAgendamentoAtivo(chatid: string): Promise<Agendamento | undefined> {
  if (!pool) {
    const a = agendamentosMem.get(chatid);
    return a && a.fim.getTime() > Date.now() ? a : undefined;
  }
  const r = await pool.query(
    `SELECT inicio, fim, tipo, rotulo, evento_id FROM agendamentos
      WHERE chatid = $1 AND status = 'confirmado' AND fim > now()
      ORDER BY inicio LIMIT 1`,
    [chatid]
  );
  const x = r.rows[0] as
    | { inicio: Date; fim: Date; tipo: string; rotulo: string; evento_id: string | null }
    | undefined;
  return x
    ? { inicio: x.inicio, fim: x.fim, tipo: x.tipo, rotulo: x.rotulo, eventoId: x.evento_id ?? "" }
    : undefined;
}

export async function salvarAgendamento(chatid: string, a: Agendamento): Promise<void> {
  if (!pool) {
    agendamentosMem.set(chatid, a);
    return;
  }
  await pool.query(
    `INSERT INTO agendamentos (chatid, inicio, fim, tipo, rotulo, evento_id)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [chatid, a.inicio, a.fim, a.tipo, a.rotulo, a.eventoId]
  );
}
