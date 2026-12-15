import type { FunctionDeclaration } from "@google/genai";
import { config } from "./config";
import { agendaAtiva, planilhaAtiva } from "./prod-config";
import { notificarLead } from "./notificar";
import { pausar } from "./pausa";
import {
  booleano,
  moeda,
  normalizar,
  preferir,
  ranquear,
  type Campo,
} from "./catalogo";
import type { Handler } from "./tool-runner";
import { buscarLead, buscarAgendamentoAtivo, marcarPlanilhaOk, salvarLead } from "./store";
import { enviarParaPlanilha } from "./planilha";
import { buscarHorarios, marcarHorario, type Periodo } from "./agenda";
import catalogoRaw from "./data/catalogo.json";

/**
 * A CAMADA DO NEGOCIO.
 *
 * Este arquivo, o prompt.ts e o data/catalogo.json sao os unicos tres que mudam
 * de um nicho para outro. Todo o resto do src/ atravessa sem tocar.
 *
 * Nicho: venda de cursos de ingles digitais.
 */

export type Nivel = "iniciante" | "intermediario" | "avancado";

export interface Curso {
  curso: string;
  /** Area do curso: geral, viagem, carreira, conversacao, provas... */
  categoria: string;
  nivel: Nivel;
  cargaHoraria: number;
  /** Numero cru, sem "R$". Quem formata e moeda(). */
  preco: number;
  /** Como o preco e cobrado: "por mes" ou "pagamento unico". */
  cobranca: string;
  disponivel: boolean;
  destaque: boolean;
}

const TODOS = catalogoRaw as Curso[];

/** So o que esta a venda chega ao modelo. */
const DISPONIVEIS = TODOS.filter((c) => c.disponivel);

/**
 * Que areas de curso existem agora.
 *
 * O prompt usa isso para nao oferecer o que a escola nao vende (ex: preparatorio
 * de prova quando nao existe). Deriva do catalogo, entao a troca de cliente
 * continua sendo so .env + catalogo.json.
 */
export function categoriasDisponiveis(): string[] {
  return [...new Set(DISPONIVEIS.map((c) => c.categoria))];
}

/**
 * A pergunta que o `npm run check` usa para testar function calling.
 *
 * Sai do proprio catalogo: pergunta fixa vira mentira assim que o catalogo muda.
 */
export function exemploDeBusca(): string {
  const c = DISPONIVEIS[0];
  return c ? `Quanto custa o curso ${c.curso}?` : "Quanto custa?";
}

// ---------------------------------------------------------------------------
// Busca
// ---------------------------------------------------------------------------

/**
 * Palavras que aparecem em quase todo curso (ou em quase toda frase) e que nao
 * dizem qual curso o cliente quer. "ingles" esta no nome de quase todos: sem
 * este filtro, "curso de ingles" empata com o catalogo inteiro.
 */
const PALAVRAS_VAZIAS = new Set([
  "ingles", "curso", "cursos", "aula", "aulas", "de", "do", "da", "dos", "das",
  "para", "pra", "pro", "um", "uma", "os", "as", "em", "no", "na", "tem", "voces",
  "quanto", "custa", "preco", "valor", "quero", "queria", "sobre", "que", "ta",
  "ao", "aos", "ate", "com", "por", "ou", "me", "eu", "meu", "mais",
]);

function termoUtil(termo: string): string {
  return normalizar(termo)
    .split(" ")
    .filter((t) => t.length >= 2 && !PALAVRAS_VAZIAS.has(t))
    .join(" ");
}

/**
 * Os campos que participam da busca, em ordem de especificidade.
 *
 * Token que casa com o nome do curso pesa mais que token que casa com a area:
 * quem diz "ielts" quer o IELTS, e "provas" sozinho devolve os dois preparatorios
 * (e o empate vira pergunta). Nivel pesa menos que o LIMIAR de proposito: "iniciante"
 * sozinho nao e busca de curso, e filtro -- quem trata isso e listarCursos.
 */
function camposDe(c: Curso): Campo[] {
  return [
    { valor: c.curso, peso: 6, pesoExato: 10, colado: true },
    { valor: c.categoria, peso: 5 },
    // pesoExato = peso de proposito: sem isso, "intermediario" casa EXATO com o
    // campo nivel (3 + 4 = 7) e ganha dos cursos cujo NOME tem a palavra (6).
    { valor: c.nivel, peso: 3, pesoExato: 3 },
  ];
}

// Igual ao peso de "area contem": qualquer mencao de area sozinha passa
// raspando, e e de proposito. Mexeu nos pesos acima, confira este numero.
const LIMIAR = 5;

/** O preco, escrito pelo codigo: "R$ 89 por mes" / "R$ 197 pagamento unico". */
function precoTexto(c: Curso): string {
  return `${moeda(c.preco)} ${c.cobranca}`;
}

/** Ficha completa -- so depois que o cliente escolheu um. */
function ficha(c: Curso) {
  return {
    curso: c.curso,
    area: c.categoria,
    nivel: c.nivel,
    cargaHoraria: `${c.cargaHoraria}h`,
    preco: precoTexto(c),
  };
}

/** Nome + preco, sem carga horaria. */
function resumo(c: Curso) {
  return { curso: c.curso, preco: precoTexto(c) };
}

function sugestoes(): string[] {
  return DISPONIVEIS.slice()
    .sort((a, b) => Number(b.destaque) - Number(a.destaque))
    .slice(0, 4)
    .map((c) => c.curso);
}

const INSTRUCAO_PRECO =
  "Cite o preco exatamente como veio em preco, incluindo 'por mes' ou 'pagamento unico'. " +
  "Nao invente desconto, parcelamento nem condicao.";

function buscarCurso(args: Record<string, unknown>) {
  const termoBruto = typeof args.termo === "string" ? args.termo : "";
  const termo = termoUtil(termoBruto);

  if (!termo) {
    return {
      encontrado: false,
      motivo: "termo vazio ou generico",
      instrucao:
        "O termo e generico demais para achar um curso. Use listarCursos ou pergunte o objetivo do cliente.",
      sugestoes: sugestoes(),
    };
  }

  const { melhor, empatados } = ranquear(DISPONIVEIS, termo, camposDe, LIMIAR);

  if (!melhor) {
    return {
      encontrado: false,
      // Instrucao explicita: sem isso o modelo tende a preencher a lacuna sozinho.
      instrucao:
        "Nao ha esse curso. Se o cliente falou de objetivo ou de nivel (e nao de um curso), use listarCursos. " +
        "Se for um curso que nao existe, diga que nao tem no momento e ofereca as sugestoes. Nao invente preco.",
      sugestoes: sugestoes(),
    };
  }

  // Empate tecnico ("geral", "provas") -> devolve as opcoes em vez de escolher
  // por conta. Corta em 3 e devolve o total: o catalogo de cursos tem muito
  // nome parecido, e recitar todos e o erro que o prompt proibe.
  if (empatados.length > 1) {
    return {
      encontrado: true,
      ambiguo: true,
      total: empatados.length,
      opcoes: empatados.slice(0, 3).map(resumo),
      instrucao:
        empatados.length > 2
          ? `Ha ${empatados.length} cursos que batem. Cite no maximo 2 e pergunte qual combina mais (objetivo ou nivel). Nao liste todos. ${INSTRUCAO_PRECO}`
          : `Dois cursos batem. Cite os dois e pergunte qual o cliente quer. ${INSTRUCAO_PRECO}`,
    };
  }

  return { encontrado: true, ...ficha(melhor), instrucao: INSTRUCAO_PRECO };
}

function listarCursos(args: Record<string, unknown>) {
  const categoria =
    typeof args.categoria === "string" && args.categoria.trim()
      ? normalizar(args.categoria)
      : undefined;
  const nivel =
    typeof args.nivel === "string" && args.nivel.trim() ? normalizar(args.nivel) : undefined;
  const precoMax =
    typeof args.precoMax === "number" && args.precoMax > 0 ? args.precoMax : undefined;

  const filtrados = DISPONIVEIS.filter(
    (c) =>
      (!categoria || normalizar(c.categoria) === categoria) &&
      (!nivel || c.nivel === nivel) &&
      (!precoMax || c.preco <= precoMax)
  ).sort((a, b) => Number(b.destaque) - Number(a.destaque) || a.preco - b.preco);

  if (filtrados.length === 0) {
    return {
      total: 0,
      cursos: [],
      sugestoes: sugestoes(),
      instrucao: precoMax
        ? "Nada nessa faixa de preco. Diga isso e pergunte se ele consegue esticar um pouco."
        : "Nada disponivel com esse filtro agora. Diga isso, ofereca as sugestoes e pergunte o objetivo dele.",
    };
  }

  // Devolve poucos de proposito: o agente cita no maximo 2, e `total` deixa ele
  // dizer "tenho 8" sem precisar recitar os 8.
  const amostra = filtrados.slice(0, 3);

  return {
    total: filtrados.length,
    mostrando: amostra.length,
    cursos: amostra.map(resumo),
    instrucao:
      filtrados.length > 2
        ? `Ha ${filtrados.length} cursos. Cite no maximo 2 e faca uma pergunta que estreite (objetivo ou nivel). Nao liste todos. ${INSTRUCAO_PRECO}`
        : filtrados.length === 1
          ? `Ha so 1 curso assim. Cite ele e pergunte se faz sentido. ${INSTRUCAO_PRECO}`
          : `Pode citar os dois. ${INSTRUCAO_PRECO}`,
  };
}

// ---------------------------------------------------------------------------
// Lead
// ---------------------------------------------------------------------------

/**
 * `type` e nao `interface` de proposito: um type alias de objeto e atribuivel a
 * Record<string, unknown>, o que deixa este Lead entrar direto no store generico
 * e no webhook, sem cast nenhum. Interface nao e.
 */
export type Lead = {
  nome: string;
  jaEAluno: boolean;
  /** Para que ele quer aprender ingles, com as palavras do cliente. */
  objetivo: string;
  /** Nivel de ingles que o cliente declarou -- nao e teste. */
  nivelIngles: string;
  /** Curso de interesse. */
  curso: string;
  formaPagamento: string;
  /** Formato + dia + periodo combinados, com data concreta. */
  agendamento: string;
};

/** O texto que chega no WhatsApp de quem vai atender. */
function formatarParaHumano(lead: Lead, telefoneCliente: string): string {
  const linhas = [
    "*Lead qualificado*",
    "",
    `Cliente: ${lead.nome}`,
    `WhatsApp: ${telefoneCliente}`,
    `Já é aluno: ${lead.jaEAluno ? "sim" : "não"}`,
    `Objetivo: ${lead.objetivo}`,
    `Nível de inglês: ${lead.nivelIngles}`,
    `Curso de interesse: ${lead.curso}`,
    `Pagamento: ${lead.formaPagamento}`,
    `Agendamento: ${lead.agendamento}`,
    "",
    "Pode assumir a conversa.",
  ];
  return linhas.join("\n");
}

async function registrarLead(args: Record<string, unknown>, chatid: string) {
  const existente = await buscarLead(chatid);
  const anterior = existente?.dados as Lead | undefined;

  // Com agenda real, o horario vem do que o CODIGO marcou -- nunca do que o modelo diz.
  const marcado = agendaAtiva() ? await buscarAgendamentoAtivo(chatid) : undefined;

  const lead: Lead = {
    nome: preferir(String(args.nome ?? ""), anterior?.nome, "nao informado"),
    jaEAluno: booleano(args.jaEAluno, anterior?.jaEAluno),
    objetivo: preferir(String(args.objetivo ?? ""), anterior?.objetivo, "nao informado"),
    nivelIngles: preferir(String(args.nivelIngles ?? ""), anterior?.nivelIngles, "nao informado"),
    curso: preferir(String(args.curso ?? ""), anterior?.curso, "nao definido"),
    formaPagamento: preferir(
      String(args.formaPagamento ?? ""),
      anterior?.formaPagamento,
      "nao informado"
    ),
    // Sem aceite do cliente, quem vai atender precisa enxergar que ficou
    // faltando em vez de ver um horario que ninguem confirmou.
    agendamento: marcado
      ? `${marcado.tipo}, ${marcado.rotulo}`
      : preferir(String(args.agendamento ?? ""), anterior?.agendamento, "nao agendado"),
  };

  // 1) Persiste ANTES de notificar: lead que so existe no log some no proximo deploy.
  const id = await salvarLead(chatid, lead);

  // Este console.log continua util como trilha de auditoria nos logs do servidor.
  const titulo = anterior ? "LEAD ATUALIZADO" : "LEAD QUALIFICADO";
  console.log(
    `\n===== ${titulo} =====\n` +
      JSON.stringify({ id, ...lead, registradoEm: new Date().toISOString() }, null, 2) +
      "\n============================\n"
  );

  const telefone = chatid.split("@")[0] ?? chatid;

  // 2) CRM (Google Sheets). Nao bloqueia a conversa: se falhar, o banco guardou o lead
  //    sem a marca de sincronia e o reenvio automatico tenta de novo.
  if (planilhaAtiva()) {
    void enviarParaPlanilha(id, telefone, lead, new Date(), config.timezone)
      .then(() => marcarPlanilhaOk(id))
      .catch((e) =>
        console.warn("[planilha] falhou, fica na fila de reenvio:", e instanceof Error ? e.message : e)
      );
  }

  // 3) Aviso a quem vai atender (WhatsApp e webhook).
  notificarLead(lead, formatarParaHumano(lead, telefone), chatid);

  // Humano assumiu -- o agente sai da frente. Bot que continua falando por cima
  // do consultor e a objecao numero 1 do dono do negocio.
  if (config.pausarAposLead) {
    pausar(chatid, config.pausaAposLeadMin * 60_000, "lead registrado, humano assumiu");
  }

  if (anterior) {
    return {
      ok: true,
      jaRegistrado: true,
      instrucao:
        "Esse lead JA estava registrado e foi atualizado. NAO registre de novo. " +
        "So responda o cliente normalmente.",
    };
  }

  return {
    ok: true,
    instrucao:
      "Lead registrado. Avise que o consultor assume a conversa em instantes. Nao pergunte mais nada.",
  };
}

// ---------------------------------------------------------------------------
// Agenda
// ---------------------------------------------------------------------------

function consultarHorarios(args: Record<string, unknown>) {
  const data = typeof args.data === "string" ? args.data.trim() : undefined;
  const periodo =
    args.periodo === "manha" || args.periodo === "tarde" || args.periodo === "noite"
      ? (args.periodo as Periodo)
      : undefined;
  return buscarHorarios({ data, periodo });
}

// ---------------------------------------------------------------------------
// Declaracoes para o Gemini
// ---------------------------------------------------------------------------

const AREAS = categoriasDisponiveis();

const declBuscarCurso: FunctionDeclaration = {
  name: "buscarCurso",
  description:
    "Busca um curso pelo nome ou tema (ex: viagem, negocios, IELTS, conversacao). Use sempre que o cliente citar um curso especifico. Unica fonte de preco valida.",
  parametersJsonSchema: {
    type: "object",
    properties: {
      termo: {
        type: "string",
        description:
          "O nome ou tema do curso, curto. Ex: 'viagem', 'negocios', 'ielts', 'conversacao'.",
      },
    },
    required: ["termo"],
  },
};

const declListarCursos: FunctionDeclaration = {
  name: "listarCursos",
  description:
    "Mostra opcoes de curso com o total disponivel. Use quando o cliente nao souber o que quer, falar so do objetivo (trabalho, viagem, prova), do nivel ou de uma faixa de preco. Retorna poucos itens de proposito: cite no maximo 2 na sua mensagem.",
  parametersJsonSchema: {
    type: "object",
    properties: {
      categoria: {
        type: "string",
        ...(AREAS.length > 0 ? { enum: AREAS } : {}),
        description:
          "Area do curso. Traduza o objetivo do cliente para a area mais proxima (ex: trabalho -> carreira). Omita para trazer todas.",
      },
      nivel: {
        type: "string",
        enum: ["iniciante", "intermediario", "avancado"],
        description: "Nivel que o cliente disse ter. Omita se ele nao disse.",
      },
      precoMax: {
        type: "number",
        description:
          "Teto de preco em reais, sem pontuacao. Ex: cliente falou 'ate 100 reais' -> 100. Use assim que ele der uma faixa.",
      },
    },
  },
};

const declConsultarHorarios: FunctionDeclaration = {
  name: "consultarHorarios",
  description:
    "Consulta os horarios REAIS livres na agenda da equipe, para aula experimental ou conversa com o consultor. Unica fonte valida de horario: nunca proponha um horario que nao veio daqui. Chame depois de coletar os dados do cliente.",
  parametersJsonSchema: {
    type: "object",
    properties: {
      data: {
        type: "string",
        description:
          "Dia que o cliente pediu, no formato AAAA-MM-DD. Converta 'quinta' ou 'amanha' usando a lista de proximos dias do seu contexto. Omita para ver os proximos dias livres.",
      },
      periodo: {
        type: "string",
        enum: ["manha", "tarde", "noite"],
        description: "So se o cliente disse o periodo. Omita se ele nao disse.",
      },
    },
  },
};

const declAgendarHorario: FunctionDeclaration = {
  name: "agendarHorario",
  description:
    "Marca na agenda o horario que o CLIENTE aceitou. So chame depois que ele escolher um dos horarios devolvidos por consultarHorarios. Se retornar ok, chame registrarLead em seguida.",
  parametersJsonSchema: {
    type: "object",
    properties: {
      horario: {
        type: "string",
        description:
          "O campo id do horario escolhido, copiado EXATAMENTE como veio de consultarHorarios.",
      },
      tipo: {
        type: "string",
        enum: ["aula experimental", "conversa com consultor"],
        description: "O que o cliente aceitou fazer nesse horario.",
      },
      nome: { type: "string", description: "Nome do cliente." },
      curso: { type: "string", description: "Curso de interesse, se ja souber." },
      objetivo: { type: "string", description: "Objetivo dele com o ingles, se ja souber." },
      nivelIngles: { type: "string", description: "Nivel que ele disse ter, se ja souber." },
    },
    required: ["horario", "tipo", "nome"],
  },
};

/** Com agenda real o modelo NAO informa horario: o codigo preenche a partir do que marcou. */
function declRegistrarLead(): FunctionDeclaration {
  const propriedades: Record<string, unknown> = {
    nome: { type: "string", description: "Nome do cliente." },
    jaEAluno: {
      type: "boolean",
      description: "True se ele ja estuda na escola, false se esta conhecendo agora.",
    },
    objetivo: {
      type: "string",
      description:
        "Para que ele quer aprender ingles, com as palavras dele. Ex: 'trabalho, reunioes com cliente gringo'.",
    },
    nivelIngles: {
      type: "string",
      description:
        "Nivel que o cliente disse ter, com as palavras dele. Ex: 'iniciante', 'entende mas trava pra falar'.",
    },
    curso: {
      type: "string",
      description:
        "Curso de interesse. Se ele ainda nao escolheu, escreva a area ou 'ainda definindo'.",
    },
    formaPagamento: {
      type: "string",
      description: "Preferencia dele. Ex: 'cartao parcelado', 'pix', 'boleto'.",
    },
  };

  if (!agendaAtiva()) {
    propriedades.agendamento = {
      type: "string",
      description:
        "Formato (aula experimental ou conversa com o consultor) + dia da semana + DATA + periodo que o CLIENTE confirmou. " +
        "SEMPRE com a data concreta, no formato 'aula experimental, quinta-feira 17/12, a noite'. " +
        "Converta 'amanha'/'quinta' usando a lista de proximos dias do seu contexto -- " +
        "quem vai atender precisa do dia, nao da palavra. " +
        "Omita se ele recusou, nao respondeu ou respondeu outra coisa. NUNCA preencha com o " +
        "periodo que voce sugeriu sem ele ter aceitado.",
    };
  }

  return {
    name: "registrarLead",
    description: agendaAtiva()
      ? "Registra o lead qualificado e passa para o consultor humano. Chame quando tiver nome, se ja e aluno, objetivo, nivel, curso de interesse e forma de pagamento, e ja tiver proposto o horario e ouvido a resposta. Se o cliente marcou um horario, chame agendarHorario ANTES. O horario marcado entra sozinho no lead."
      : "Registra o lead qualificado e passa para o consultor humano. Chame quando tiver nome, se ja e aluno, objetivo, nivel, curso de interesse e forma de pagamento, e ja tiver proposto a aula experimental ou a conversa e ouvido a resposta.",
    parametersJsonSchema: {
      type: "object",
      properties: propriedades,
      required: ["nome", "jaEAluno", "objetivo", "nivelIngles", "curso", "formaPagamento"],
    },
  };
}

export const declaracoes: FunctionDeclaration[] = [
  declBuscarCurso,
  declListarCursos,
  ...(agendaAtiva() ? [declConsultarHorarios, declAgendarHorario] : []),
  declRegistrarLead(),
];

export const handlers: Record<string, Handler> = {
  buscarCurso,
  listarCursos,
  registrarLead,
  ...(agendaAtiva() ? { consultarHorarios, agendarHorario: marcarHorario } : {}),
};
