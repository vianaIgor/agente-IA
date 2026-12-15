import { Pool } from "pg";
import { prod } from "./prod-config";

/**
 * Postgres. Opcional: sem DATABASE_URL, `pool` e null e o agente guarda tudo em
 * memoria, como na demo.
 *
 * Modelo de persistencia: ESCRITA ATRAS. Os Maps em memoria continuam sendo a fonte
 * que o codigo le (leitura sincrona, sem latencia no caminho quente) e cada mudanca
 * e gravada no banco logo em seguida. No boot os Maps sao reidratados a partir do
 * banco. Isso vale para UMA replica -- o que ja era restricao da arquitetura.
 */

export const pool: Pool | null = prod.databaseUrl
  ? new Pool({ connectionString: prod.databaseUrl, max: 5 })
  : null;

// Sem este handler, um erro em conexao ociosa derruba o processo inteiro.
pool?.on("error", (e: Error) => console.error("[db] erro no pool:", e.message));

export function dbAtivo(): boolean {
  return pool !== null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS conversas (
  chatid        TEXT PRIMARY KEY,
  pausado_ate   TIMESTAMPTZ,
  motivo        TEXT,
  atualizado_em TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sessoes (
  chatid        TEXT PRIMARY KEY,
  historico     JSONB NOT NULL,
  atualizado_em TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS leads (
  id               BIGSERIAL PRIMARY KEY,
  chatid           TEXT NOT NULL UNIQUE,
  dados            JSONB NOT NULL,
  status           TEXT NOT NULL DEFAULT 'novo',
  planilha_sync_em TIMESTAMPTZ,
  criado_em        TIMESTAMPTZ NOT NULL DEFAULT now(),
  atualizado_em    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS agendamentos (
  id        BIGSERIAL PRIMARY KEY,
  chatid    TEXT NOT NULL,
  inicio    TIMESTAMPTZ NOT NULL,
  fim       TIMESTAMPTZ NOT NULL,
  tipo      TEXT NOT NULL,
  rotulo    TEXT NOT NULL,
  evento_id TEXT,
  status    TEXT NOT NULL DEFAULT 'confirmado',
  criado_em TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS agendamentos_chat_idx ON agendamentos (chatid, status, fim);
`;

/** Cria as tabelas se nao existirem. Idempotente: roda a cada boot. */
export async function migrar(): Promise<void> {
  if (!pool) return;
  await pool.query(SCHEMA);
}

// ---------------------------------------------------------------------------
// Fila por chave
//
// Escritas da mesma conversa precisam chegar ao banco NA ORDEM em que foram
// disparadas -- duas conexoes do pool podem se ultrapassar. Serve tambem de
// mutex: o agendamento usa a chave "agenda" para nunca checar e marcar o mesmo
// horario em paralelo.
// ---------------------------------------------------------------------------

const filas = new Map<string, Promise<unknown>>();

export function enfileirar<T>(chave: string, tarefa: () => Promise<T>): Promise<T> {
  const anterior = filas.get(chave) ?? Promise.resolve();
  const atual = anterior.catch(() => undefined).then(() => tarefa());
  filas.set(chave, atual);
  void atual
    .finally(() => {
      if (filas.get(chave) === atual) filas.delete(chave);
    })
    .catch(() => undefined);
  return atual;
}

/** Dispara uma escrita sem bloquear o atendimento. Falha vai para o log, nao para o cliente. */
export function gravarEmSegundoPlano(chave: string, rotulo: string, tarefa: () => Promise<void>): void {
  if (!pool) return;
  enfileirar(chave, tarefa).catch((e) =>
    console.error(`[db] falha ao gravar ${rotulo}:`, e instanceof Error ? e.message : e)
  );
}
