/**
 * `npm run check:prod`
 *
 * Testa as tres integracoes de producao, uma de cada vez, com mensagem de erro que diz
 * o que fazer. Integracao sem variavel preenchida e PULADA, nao e falha.
 */
import { config } from "./config";
import { agendaAtiva, dbConfigurado, googleAtivo, planilhaAtiva, prod } from "./prod-config";
import { migrar, pool } from "./db";
import { emailDaServiceAccount } from "./google";
import { garantirCabecalho } from "./planilha";
import { proximosHorarios, verificarAgenda } from "./agenda";

let falhas = 0;

async function passo(nome: string, fn: () => Promise<string>): Promise<void> {
  process.stdout.write(`${nome.padEnd(34)}`);
  try {
    console.log(`OK    ${await fn()}`);
  } catch (e) {
    falhas++;
    console.log(`FALHOU\n      ${e instanceof Error ? e.message : String(e)}`);
  }
}

function pulado(nome: string, motivo: string): void {
  console.log(`${nome.padEnd(34)}pulado (${motivo})`);
}

async function main(): Promise<void> {
  console.log(`\n${config.empresaNome} | fuso ${config.timezone}\n`);

  // --- 1. banco ---
  if (dbConfigurado()) {
    await passo("1. banco: conexao e tabelas", async () => {
      await migrar();
      const r = await pool?.query(
        "SELECT (SELECT count(*) FROM leads) AS leads, (SELECT count(*) FROM conversas) AS conversas"
      );
      const x = r?.rows[0] as { leads: string; conversas: string } | undefined;
      return `${x?.leads ?? 0} lead(s), ${x?.conversas ?? 0} conversa(s) com pausa registrada`;
    });
  } else {
    pulado("1. banco", "DATABASE_URL vazia");
  }

  // --- 2. Google ---
  if (googleAtivo()) {
    await passo("2. credencial do Google", async () => {
      const email = emailDaServiceAccount();
      return `compartilhe a planilha e a agenda com: ${email}`;
    });
  } else {
    pulado("2. credencial do Google", "GOOGLE_SERVICE_ACCOUNT_JSON vazia");
  }

  // --- 3. planilha ---
  if (planilhaAtiva()) {
    await passo("3. planilha (aba " + prod.planilhaAba + ")", async () => {
      await garantirCabecalho();
      return "acesso de leitura e escrita ok";
    });
  } else {
    pulado("3. planilha", "PLANILHA_ID vazio");
  }

  // --- 4. agenda ---
  if (agendaAtiva()) {
    await passo("4. agenda: acesso", async () => {
      const n = await verificarAgenda();
      return `${n} evento(s) nas proximas 24h`;
    });
    await passo("4. agenda: horarios que o agente oferece", async () => {
      const h = await proximosHorarios();
      return h.length ? h.slice(0, 4).join(" | ") : "NENHUM horario livre (confira AGENDA_DIAS, AGENDA_INICIO e AGENDA_FIM)";
    });
  } else {
    pulado("4. agenda", "AGENDA_CALENDAR_ID vazio");
  }

  console.log(falhas === 0 ? "\nTudo que esta ligado funcionou.\n" : `\n${falhas} teste(s) falharam.\n`);
  await pool?.end();
  process.exit(falhas === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error("falhou:", e instanceof Error ? e.message : e);
  process.exit(1);
});
