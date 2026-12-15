import { GoogleGenAI, type Content, type Part } from "@google/genai";
import { config } from "./config";
import { buildSystemPrompt } from "./prompt";
import { declaracoes } from "./tools";
import { esquecerLead } from "./catalogo";
import { executarTool } from "./tool-runner";
import { dbAtivo, gravarEmSegundoPlano } from "./db";
import { prod } from "./prod-config";
import { apagarSessaoDb, carregarSessoesDb, limparSessoesVelhasDb, salvarSessaoDb } from "./store";

const ai = new GoogleGenAI({ apiKey: config.geminiApiKey });

// ---------------------------------------------------------------------------
// Historico em memoria
//
// Sem banco: Map<chatid, Content[]>. Reinicio do servidor zera as conversas --
// aceitavel para pre-atendimento, onde o lead ja foi logado no fechamento.
// ---------------------------------------------------------------------------

interface Sessao {
  historico: Content[];
  ultimoAcesso: number;
}

const sessoes = new Map<string, Sessao>();

/**
 * Grava o historico no banco (escrita atras), quando ha DATABASE_URL.
 * O JSON e tirado AGORA, de forma sincrona: o historico continua mudando depois.
 */
function persistir(chatid: string): void {
  if (!dbAtivo()) return;
  const s = sessoes.get(chatid);
  if (!s) return;
  const json = JSON.stringify(s.historico);
  gravarEmSegundoPlano(`sessao:${chatid}`, "sessao", () => salvarSessaoDb(chatid, json));
}

/**
 * Chamado no boot: devolve ao Map as conversas que ainda estavam dentro do prazo.
 * O historico volta EXATAMENTE como foi salvo -- inclusive os thoughtSignature do Gemini 3.x.
 */
export async function carregarSessoes(): Promise<number> {
  const salvas = await carregarSessoesDb(config.sessaoTtlMs);
  for (const x of salvas) {
    sessoes.set(x.chatid, { historico: x.historico as Content[], ultimoAcesso: x.ultimoAcesso });
  }
  return salvas.length;
}

function pegarSessao(chatid: string): Sessao {
  let s = sessoes.get(chatid);
  if (!s) {
    s = { historico: [], ultimoAcesso: Date.now() };
    sessoes.set(chatid, s);
  }
  s.ultimoAcesso = Date.now();
  return s;
}

/**
 * Corta o historico mantendo pares coerentes.
 *
 * CICATRIZ: um Content de functionResponse orfao (sem o functionCall que o
 * originou) faz o Gemini rejeitar a requisicao inteira -- por isso o corte
 * avanca ate a proxima fala do cliente em vez de fatiar no meio de uma rodada
 * de tools. Um slice(-24) ingenuo quebra toda conversa longa.
 */
function podar(historico: Content[]): Content[] {
  if (historico.length <= config.maxHistorico) return historico;

  // Os resultados de tool tambem entram como role "user", entao parar no primeiro
  // "user" nao basta: cair num turno de functionResponse deixaria a resposta sem o
  // functionCall que a originou, e a API rejeita esse par quebrado. So serve como
  // inicio um turno de fala real do cliente.
  const falaDoCliente = (c: Content | undefined): boolean =>
    c?.role === "user" && !c.parts?.some((p) => p.functionResponse);

  let inicio = historico.length - config.maxHistorico;
  while (inicio < historico.length && !falaDoCliente(historico[inicio])) inicio++;
  return inicio >= historico.length ? [] : historico.slice(inicio);
}

/** Descarta conversas ociosas para o Map nao crescer sem limite. */
export function limparSessoesOciosas(): number {
  const limite = Date.now() - config.sessaoTtlMs;
  let n = 0;
  for (const [chatid, s] of sessoes) {
    if (s.ultimoAcesso < limite) {
      sessoes.delete(chatid);
      esquecerLead(chatid); // senao o Map de leads cresce sem limite junto
      n++;
    }
  }
  if (n > 0) console.log(`[agent] ${n} sessao(oes) ociosa(s) descartada(s)`);
  if (dbAtivo()) {
    gravarEmSegundoPlano("sessao:limpeza", "limpeza de sessoes", () =>
      limparSessoesVelhasDb(config.sessaoTtlMs)
    );
  }
  return n;
}

export function totalSessoes(): number {
  return sessoes.size;
}

/** Zera uma conversa. Usado pelo /novo do REPL. */
export function resetarSessao(chatid: string): void {
  sessoes.delete(chatid);
  esquecerLead(chatid);
  if (dbAtivo()) gravarEmSegundoPlano(`sessao:${chatid}`, "sessao", () => apagarSessaoDb(chatid));
}

/**
 * Tira a formatacao de documento que o modelo as vezes deixa passar.
 *
 * Linha em branco no meio de uma mensagem de 2 frases faz parecer e-mail, nao
 * WhatsApp -- e o prompt sozinho nao segura isso de forma confiavel. Guardrail
 * mecanico na saida, porque instrucao falha de vez em quando e isto aqui nao.
 */
function limpar(texto: string): string {
  return texto
    .replace(/\r\n/g, "\n")
    .replace(/\n{2,}/g, " ") // paragrafo vira continuacao da frase
    .replace(/^\s*[-*]\s+/gm, "") // marcador de lista que escapou
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

/** Tamanho atual do historico -- marcador para desfazer o turno se ele nascer velho. */
export function marcarHistorico(chatid: string): number {
  return sessoes.get(chatid)?.historico.length ?? 0;
}

/**
 * Descarta tudo que entrou no historico depois do marcador.
 *
 * Usado quando o cliente manda mensagem nova enquanto o agente pensava: a resposta
 * pronta ja esta velha, entao o turno inteiro (fala do cliente, tools e resposta)
 * some e o proximo turno reprocessa com o contexto completo.
 */
export function desfazerTurno(chatid: string, marcador: number): void {
  const s = sessoes.get(chatid);
  if (s && s.historico.length > marcador) {
    s.historico.length = marcador;
    persistir(chatid);
  }
}

// ---------------------------------------------------------------------------
// Resiliencia do Gemini
//
// Antes: 429/500/timeout subia ate um catch que so logava, e o cliente ficava no
// silencio. Agora o erro TRANSITORIO e tentado de novo com espera crescente; erro
// permanente (400, 401, 403: chave ou pedido invalido) nao adianta repetir.
// Se esgotar, quem chamou decide o que dizer ao cliente (ver index.ts).
// ---------------------------------------------------------------------------

const STATUS_TRANSITORIOS = new Set([408, 429, 500, 502, 503, 504]);

function transitorio(e: unknown): boolean {
  const status = (e as { status?: unknown } | null)?.status;
  if (typeof status === "number") return STATUS_TRANSITORIOS.has(status);
  return true; // sem status HTTP: rede, DNS, timeout
}

function comTimeout<T>(promessa: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limite = new Promise<never>((_, rejeitar) => {
    timer = setTimeout(() => rejeitar(new Error(`gemini: timeout de ${ms}ms`)), ms);
  });
  return Promise.race([promessa, limite]).finally(() => clearTimeout(timer));
}

async function comRetry<T>(chamada: () => Promise<T>): Promise<T> {
  let ultimo: unknown;
  for (let tentativa = 1; tentativa <= prod.geminiTentativas; tentativa++) {
    try {
      return await comTimeout(chamada(), prod.geminiTimeoutMs);
    } catch (e) {
      ultimo = e;
      if (!transitorio(e) || tentativa === prod.geminiTentativas) break;
      const espera = 1000 * 2 ** (tentativa - 1) + Math.floor(Math.random() * 300);
      console.warn(
        `[agent] gemini falhou (tentativa ${tentativa}/${prod.geminiTentativas}), ` +
          `nova tentativa em ${espera}ms: ${e instanceof Error ? e.message.slice(0, 120) : e}`
      );
      await new Promise((r) => setTimeout(r, espera));
    }
  }
  throw ultimo;
}

// ---------------------------------------------------------------------------
// Loop de conversa
// ---------------------------------------------------------------------------

/**
 * Processa um turno e devolve o texto a enviar.
 * `nomeContato` e o pushname do WhatsApp -- ajuda o agente a nao perguntar o nome a toa.
 */
export async function responder(
  chatid: string,
  texto: string,
  nomeContato?: string
): Promise<string> {
  const sessao = pegarSessao(chatid);
  // Reconstruido a cada turno: o prompt carrega a data de hoje. Montado uma vez no
  // boot, um processo que roda dias acha que ainda e o dia do deploy.
  const systemInstruction = buildSystemPrompt();

  // Contexto do nome so na primeira mensagem, para nao poluir todo turno.
  const primeira = sessao.historico.length === 0;
  const entrada =
    primeira && nomeContato?.trim()
      ? `[contato salvo no WhatsApp como "${nomeContato.trim()}"]\n${texto}`
      : texto;

  sessao.historico.push({ role: "user", parts: [{ text: entrada }] });

  for (let i = 0; i < config.maxToolIteracoes; i++) {
    const resposta = await comRetry(() => ai.models.generateContent({
      model: config.geminiModel,
      contents: sessao.historico,
      config: {
        systemInstruction,
        tools: [{ functionDeclarations: declaracoes }],
        // O loop de tools e nosso. Sem isso a AFC do SDK executa por fora e
        // o historico local sai dessincronizado do que o modelo realmente viu.
        automaticFunctionCalling: { disable: true },
        temperature: config.temperatura,
        maxOutputTokens: config.maxOutputTokens,
      },
    }));

    const chamadas = resposta.functionCalls ?? [];

    // Sem tools: e a resposta final.
    if (chamadas.length === 0) {
      const texto = limpar(resposta.text ?? "");
      if (!texto) break;
      // Mesmo motivo do bloco abaixo: preserva o content original quando existir.
      const turnoFinal = resposta.candidates?.[0]?.content;
      sessao.historico.push(
        turnoFinal?.parts?.length ? turnoFinal : { role: "model", parts: [{ text: texto }] }
      );
      sessao.historico = podar(sessao.historico);
      persistir(chatid);
      return texto;
    }

    // CICATRIZ: devolve o turno do modelo EXATAMENTE como veio, sem reconstruir.
    //
    // Os modelos Gemini 3.x anexam um `thoughtSignature` (base64 opaco) nas parts
    // de functionCall e exigem esse mesmo campo de volta na proxima requisicao.
    // Remontar as parts a partir de `resposta.functionCalls` descarta a assinatura
    // e a API responde 400: "Function call is missing a thought_signature".
    // Reaproveitar o content original preserva assinatura e parts de raciocinio.
    const turnoModelo = resposta.candidates?.[0]?.content;
    sessao.historico.push(
      turnoModelo?.parts?.length
        ? turnoModelo
        : {
            // Fallback para modelos que nao devolvem candidates (2.x e anteriores).
            role: "model",
            parts: chamadas.map((c) => ({
              functionCall: { name: c.name ?? "", args: c.args ?? {} },
            })),
          }
    );

    // Executa em SEQUENCIA e devolve os resultados na mesma ordem. Nao e Promise.all de
    // proposito: agendarHorario precisa terminar antes de registrarLead ler o agendamento.
    const resultados: Part[] = [];
    for (const c of chamadas) {
      const nome = c.name ?? "";
      const args = (c.args ?? {}) as Record<string, unknown>;
      console.log(`[agent] tool ${nome}(${JSON.stringify(args)})`);
      const saida = await executarTool(nome, args, chatid);
      resultados.push({ functionResponse: { name: nome, response: saida as Record<string, unknown> } });
    }

    sessao.historico.push({ role: "user", parts: resultados });
  }

  // Estourou o teto de iteracoes ou veio resposta vazia.
  console.warn(`[agent] turno sem resposta util para ${chatid}`);
  sessao.historico = podar(sessao.historico);
  persistir(chatid);
  return config.fraseFallback;
}
