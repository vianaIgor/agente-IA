/**
 * Silencia o agente numa conversa.
 *
 * O agente e pre-atendimento: existe para entregar o lead mastigado e SAIR DA
 * FRENTE. Duas situacoes exigem que ele pare de responder:
 *
 * 1. Lead registrado -- o humano assumiu. Bot que continua falando atropela
 *    quem esta atendendo, e essa e a objecao numero 1 de qualquer dono de
 *    negocio ("esse bot vai responder por cima da minha equipe").
 * 2. Um humano digitou manualmente no WhatsApp do negocio -- sinal claro de que
 *    alguem entrou na conversa. Vale mesmo antes do lead ficar pronto.
 *
 * Com DATABASE_URL, cada pausa tambem e gravada no banco e o Map e reidratado no
 * boot -- um deploy no meio do dia NAO solta o agente em conversa que um humano ja
 * estava atendendo. Sem banco, o estado e so de memoria (como na demo).
 *
 * As leituras continuam sincronas e em memoria: estaPausado() roda a cada mensagem.
 */

import { dbAtivo, gravarEmSegundoPlano } from "./db";
import { carregarPausasAtivas, limparPausasVencidasDb, salvarPausa } from "./store";

const pausados = new Map<string, number>();

/** Chamado no boot: devolve ao Map as pausas que ainda estavam valendo. */
export async function carregarPausas(): Promise<number> {
  const ativas = await carregarPausasAtivas();
  for (const p of ativas) pausados.set(p.chatid, p.ate);
  return ativas.length;
}

export function pausar(chatid: string, ms: number, motivo: string): void {
  const ate = Date.now() + ms;
  const anterior = pausados.get(chatid) ?? 0;
  // Nunca encurta uma pausa existente: se o humano assumiu, um evento posterior
  // nao pode reduzir esse silencio.
  if (ate > anterior) {
    pausados.set(chatid, ate);
    if (dbAtivo()) gravarEmSegundoPlano(`pausa:${chatid}`, "pausa", () => salvarPausa(chatid, ate, motivo));
  }
  console.log(`[pausa] ${chatid} silenciado por ${Math.round(ms / 60000)}min (${motivo})`);
}

export function estaPausado(chatid: string): boolean {
  const ate = pausados.get(chatid);
  if (!ate) return false;
  if (Date.now() >= ate) {
    pausados.delete(chatid);
    return false;
  }
  return true;
}

/** Varre pausas vencidas para o Map nao crescer sem limite. */
export function limparPausasVencidas(): void {
  const agora = Date.now();
  for (const [chatid, ate] of pausados) if (agora >= ate) pausados.delete(chatid);
  if (dbAtivo()) gravarEmSegundoPlano("pausa:limpeza", "limpeza de pausas", limparPausasVencidasDb);
}
