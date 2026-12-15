import { config } from "./config";
import { agendaAtiva, dbConfigurado, googleAtivo, planilhaAtiva } from "./prod-config";
import { dbAtivo, migrar } from "./db";
import { carregarPausas } from "./pausa";
import { carregarSessoes } from "./agent";
import { emailDaServiceAccount } from "./google";
import { garantirCabecalho, reenviarPendentes } from "./planilha";
import { verificarAgenda } from "./agenda";

/**
 * Boot da camada de producao. Chamado uma vez por index.ts, antes de abrir a porta.
 *
 * Regra: o que o dono configurou e esta quebrado precisa ser BARULHENTO no boot, nao
 * descoberto no primeiro cliente. Banco inacessivel derruba o boot de proposito
 * (o Railway reinicia e o erro aparece no log); planilha e agenda so avisam, porque o
 * atendimento em si continua de pe sem elas.
 */
export async function iniciarProducao(): Promise<void> {
  const on = (v: boolean) => (v ? "ligado" : "desligado");
  console.log(
    `[boot] banco: ${on(dbConfigurado())} | planilha: ${on(planilhaAtiva())} | agenda real: ${on(agendaAtiva())}`
  );

  if (googleAtivo() && !planilhaAtiva() && !agendaAtiva()) {
    console.warn("[boot] ATENCAO: ha credencial do Google, mas faltam PLANILHA_ID e AGENDA_CALENDAR_ID.");
  }
  if ((planilhaAtiva() || agendaAtiva()) && !dbConfigurado()) {
    console.warn(
      "[boot] ATENCAO: sem DATABASE_URL, leads e agendamentos ficam so em memoria e somem no proximo deploy."
    );
  }

  if (dbAtivo()) {
    await migrar();
    const pausas = await carregarPausas();
    const sessoes = await carregarSessoes();
    console.log(`[boot] banco ok | ${pausas} pausa(s) ativa(s) | ${sessoes} conversa(s) restaurada(s)`);
  }

  if (googleAtivo()) {
    try {
      console.log(`[boot] service account: ${emailDaServiceAccount()}`);
    } catch (e) {
      console.error("[boot] credenciais do Google invalidas:", e instanceof Error ? e.message : e);
    }
  }

  if (planilhaAtiva()) {
    try {
      await garantirCabecalho();
      console.log("[boot] planilha ok");
    } catch (e) {
      console.error(
        "[boot] NAO consegui acessar a planilha (confira PLANILHA_ID e se ela esta compartilhada com a service account):",
        e instanceof Error ? e.message : e
      );
    }
  }

  if (agendaAtiva()) {
    try {
      const n = await verificarAgenda();
      console.log(`[boot] agenda ok (${n} evento(s) nas proximas 24h)`);
    } catch (e) {
      console.error(
        "[boot] NAO consegui acessar a agenda (confira AGENDA_CALENDAR_ID e se ela esta compartilhada com a service account, com permissao para fazer alteracoes):",
        e instanceof Error ? e.message : e
      );
    }
  }

  // Lead que o banco guardou mas a planilha nao recebeu: tenta de novo, no boot e a cada 5 min.
  if (dbAtivo() && planilhaAtiva()) {
    const ciclo = () =>
      void reenviarPendentes(config.timezone).catch((e) =>
        console.warn("[planilha] reenvio falhou:", e instanceof Error ? e.message : e)
      );
    ciclo();
    setInterval(ciclo, 5 * 60 * 1000).unref();
  }
}
