import { config } from "./config";
import { prod } from "./prod-config";
import { googleFetch } from "./google";
import { enfileirar } from "./db";
import { normalizar } from "./catalogo";
import { buscarAgendamentoAtivo, salvarAgendamento } from "./store";

/**
 * AGENDA REAL (Google Calendar).
 *
 * Uma agenda COMPARTILHADA para varios consultores. O agente nunca inventa horario:
 * ele monta a grade (dias, janela e duracao do .env), olha os eventos que ja existem
 * na agenda e so oferece o que ainda tem vaga.
 *
 *   - "Vaga" = menos eventos sobrepostos do que AGENDA_SIMULTANEOS (quantos
 *     consultores atendem ao mesmo tempo).
 *   - Um evento cujo titulo comeca com BLOQUEIO ou FERIADO tranca o horario por
 *     inteiro, qualquer que seja a capacidade. E assim que a equipe fecha uma tarde
 *     ou um feriado. (Evento de dia inteiro com outro titulo, como aniversario, e ignorado.)
 *   - Evento marcado como "livre" (transparente) nao ocupa vaga.
 *
 * O modelo escolhe entre ids que ESTE codigo devolveu; na hora de marcar, a grade e
 * recalculada do zero e o id e conferido de novo. O modelo nunca dita o horario.
 */

const TZ = config.timezone;
const BASE = () =>
  `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(prod.agenda.calendarId)}`;

export type Periodo = "manha" | "tarde" | "noite";

export interface Slot {
  inicio: Date;
  fim: Date;
  periodo: Periodo;
  /** ISO em UTC. E o que o modelo devolve em agendarHorario. */
  id: string;
  /** "quinta-feira 17/12 às 10h" -- escrito por aqui, nunca pelo modelo. */
  rotulo: string;
}

// ---------------------------------------------------------------------------
// Fuso horario. Container de nuvem roda em UTC; sem isto "10h" sai 7h da manha.
// ---------------------------------------------------------------------------

interface Partes {
  ano: number;
  mes: number;
  dia: number;
  hora: number;
  minuto: number;
}

function partesNoFuso(d: Date, tz: string): Partes {
  const f = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
  const o: Record<string, number> = {};
  for (const p of f.formatToParts(d)) if (p.type !== "literal") o[p.type] = Number(p.value);
  return {
    ano: o.year ?? 0,
    mes: o.month ?? 0,
    dia: o.day ?? 0,
    hora: o.hour ?? 0,
    minuto: o.minute ?? 0,
  };
}

/** 17/12/2026 10:00 no fuso do negocio -> o instante UTC correspondente. */
function paraUtc(ano: number, mes: number, dia: number, hora: number, minuto: number): Date {
  const alvo = Date.UTC(ano, mes - 1, dia, hora, minuto);
  let utc = alvo;
  for (let i = 0; i < 2; i++) {
    const p = partesNoFuso(new Date(utc), TZ);
    utc += alvo - Date.UTC(p.ano, p.mes - 1, p.dia, p.hora, p.minuto);
  }
  return new Date(utc);
}

const pad = (n: number) => String(n).padStart(2, "0");

function periodoDe(hora: number): Periodo {
  return hora < 12 ? "manha" : hora < 18 ? "tarde" : "noite";
}

function rotuloDe(inicio: Date): string {
  const dia = new Intl.DateTimeFormat("pt-BR", {
    timeZone: TZ,
    weekday: "long",
    day: "2-digit",
    month: "2-digit",
  })
    .format(inicio)
    .replace(",", "");
  const p = partesNoFuso(inicio, TZ);
  const hora = p.minuto === 0 ? `${p.hora}h` : `${p.hora}h${pad(p.minuto)}`;
  return `${dia} às ${hora}`;
}

// ---------------------------------------------------------------------------
// Grade de horarios possiveis
// ---------------------------------------------------------------------------

/** Todos os horarios que o negocio atende, SEM olhar a agenda. `data` = AAAA-MM-DD. */
function gerarGrade(data?: string): Slot[] {
  const a = prod.agenda;
  const minimo = Date.now() + a.antecedenciaMin * 60_000;
  const hoje = partesNoFuso(new Date(), TZ);
  const slots: Slot[] = [];

  for (let i = 0; i < a.janelaDias; i++) {
    const civil = new Date(Date.UTC(hoje.ano, hoje.mes - 1, hoje.dia + i));
    const y = civil.getUTCFullYear();
    const m = civil.getUTCMonth() + 1;
    const d = civil.getUTCDate();
    if (data && data !== `${y}-${pad(m)}-${pad(d)}`) continue;
    if (!a.dias.includes(civil.getUTCDay())) continue;

    for (let t = a.inicioMin; t + a.duracaoMin <= a.fimMin; t += a.duracaoMin) {
      const inicio = paraUtc(y, m, d, Math.floor(t / 60), t % 60);
      if (inicio.getTime() < minimo) continue;
      slots.push({
        inicio,
        fim: new Date(inicio.getTime() + a.duracaoMin * 60_000),
        periodo: periodoDe(Math.floor(t / 60)),
        id: inicio.toISOString(),
        rotulo: rotuloDe(inicio),
      });
    }
  }
  return slots;
}

// ---------------------------------------------------------------------------
// Eventos que ja existem na agenda
// ---------------------------------------------------------------------------

interface Evento {
  ini: number;
  fim: number;
  /** BLOQUEIO / FERIADO: tranca o horario inteiro. */
  tranca: boolean;
}

interface EventoGoogle {
  status?: string;
  summary?: string;
  transparency?: string;
  start?: { dateTime?: string; date?: string };
  end?: { dateTime?: string; date?: string };
}

async function eventosNoIntervalo(de: Date, ate: Date): Promise<Evento[]> {
  const eventos: Evento[] = [];
  let pagina: string | undefined;

  for (let n = 0; n < 5; n++) {
    const qs = new URLSearchParams({
      timeMin: de.toISOString(),
      timeMax: ate.toISOString(),
      singleEvents: "true",
      orderBy: "startTime",
      maxResults: "250",
    });
    if (pagina) qs.set("pageToken", pagina);

    const r = await googleFetch<{ items?: EventoGoogle[]; nextPageToken?: string }>(
      `${BASE()}/events?${qs.toString()}`
    );

    for (const e of r.items ?? []) {
      if (e.status === "cancelled" || e.transparency === "transparent") continue;
      const titulo = normalizar(e.summary ?? "");
      const tranca = titulo.startsWith("bloqueio") || titulo.startsWith("feriado");

      if (e.start?.dateTime && e.end?.dateTime) {
        eventos.push({ ini: Date.parse(e.start.dateTime), fim: Date.parse(e.end.dateTime), tranca });
      } else if (tranca && e.start?.date && e.end?.date) {
        // Dia inteiro: "date" e civil (AAAA-MM-DD) e o fim e exclusivo.
        const [ys = 0, ms = 0, ds = 0] = e.start.date.split("-").map(Number);
        const [ye = 0, me = 0, de2 = 0] = e.end.date.split("-").map(Number);
        eventos.push({
          ini: paraUtc(ys, ms, ds, 0, 0).getTime(),
          fim: paraUtc(ye, me, de2, 0, 0).getTime(),
          tranca: true,
        });
      }
    }

    pagina = r.nextPageToken;
    if (!pagina) break;
  }
  return eventos;
}

/** Fica so com os horarios que ainda tem vaga. */
async function soLivres(slots: Slot[]): Promise<Slot[]> {
  const primeiro = slots[0];
  const ultimo = slots[slots.length - 1];
  if (!primeiro || !ultimo) return [];

  const eventos = await eventosNoIntervalo(primeiro.inicio, ultimo.fim);
  return slots.filter((s) => {
    const ini = s.inicio.getTime();
    const fim = s.fim.getTime();
    let ocupados = 0;
    for (const e of eventos) {
      if (e.ini < fim && e.fim > ini) {
        if (e.tranca) return false;
        ocupados++;
      }
    }
    return ocupados < prod.agenda.simultaneos;
  });
}

/**
 * Poucos horarios, espalhados. Recitar 12 horarios de uma terca nao ajuda ninguem:
 * por dia leva um de manha e um de tarde/noite, e para quando junta `max`.
 */
function amostra(slots: Slot[], max = 3): Slot[] {
  const porDia = new Map<string, Slot[]>();
  for (const s of slots) {
    const dia = s.rotulo.split(" às ")[0] ?? s.rotulo;
    const lista = porDia.get(dia) ?? [];
    lista.push(s);
    porDia.set(dia, lista);
  }

  const escolhidos: Slot[] = [];
  for (const doDia of porDia.values()) {
    const manha = doDia.find((s) => s.periodo === "manha");
    const resto = doDia.find((s) => s.periodo !== "manha");
    const picks =
      manha && resto
        ? [manha, resto]
        : [doDia[0], doDia.length > 3 ? doDia[Math.floor(doDia.length / 2)] : doDia[1]];
    for (const s of picks) {
      if (s && escolhidos.length < max && !escolhidos.includes(s)) escolhidos.push(s);
    }
    if (escolhidos.length >= max) break;
  }
  return escolhidos;
}

const paraModelo = (s: Slot) => ({ id: s.id, rotulo: s.rotulo });

// ---------------------------------------------------------------------------
// Ferramenta: consultarHorarios
// ---------------------------------------------------------------------------

export async function buscarHorarios(args: { data?: string; periodo?: Periodo }) {
  const data = args.data && /^\d{4}-\d{2}-\d{2}$/.test(args.data) ? args.data : undefined;
  const filtrado = gerarGrade(data).filter((s) => !args.periodo || s.periodo === args.periodo);
  const livres = await soLivres(filtrado);

  if (livres.length > 0) {
    return {
      ok: true,
      horarios: amostra(livres).map(paraModelo),
      instrucao:
        "Proponha no maximo 2 destes horarios, escrevendo o rotulo exatamente como veio. " +
        "Nao invente nenhum outro horario. Quando o cliente escolher, chame agendarHorario " +
        "com o id do horario escolhido.",
    };
  }

  // Nada com o filtro pedido: mostra o que existir de mais proximo.
  const alternativas = amostra(await soLivres(gerarGrade()));
  return {
    ok: true,
    horarios: [],
    alternativas: alternativas.map(paraModelo),
    instrucao:
      alternativas.length > 0
        ? "Nao ha horario livre nesse dia ou periodo. Diga isso em uma frase e proponha ate 2 das " +
          "alternativas, com o rotulo exato. Nao invente horario."
        : "Nao ha horario livre nos proximos dias. Diga que o consultor confirma um horario com " +
          "ele, siga coletando o que falta e registre o lead sem agendamento.",
  };
}

// ---------------------------------------------------------------------------
// Ferramenta: agendarHorario
// ---------------------------------------------------------------------------

const limitar = (v: unknown, max = 200): string => String(v ?? "").trim().slice(0, max);

export async function marcarHorario(args: Record<string, unknown>, chatid: string) {
  const id = limitar(args.horario);
  const tipo = limitar(args.tipo) === "conversa com consultor" ? "conversa com consultor" : "aula experimental";
  const nome = limitar(args.nome, 80) || "cliente";

  const existente = await buscarAgendamentoAtivo(chatid);
  if (existente) {
    return {
      ok: false,
      jaAgendado: true,
      agendamento: `${existente.tipo}, ${existente.rotulo}`,
      instrucao:
        "Esse cliente JA tem um horario marcado. Nao marque outro. Confirme o que ja esta marcado. " +
        "Se ele quiser trocar, diga que o consultor ajusta com ele.",
    };
  }

  // Fila "agenda": dois clientes querendo o mesmo horario nunca passam da checagem juntos.
  return enfileirar("agenda", async () => {
    const alvo = new Date(id);
    let candidato: Slot[] = [];
    if (!Number.isNaN(alvo.getTime())) {
      const p = partesNoFuso(alvo, TZ);
      const dia = `${p.ano}-${pad(p.mes)}-${pad(p.dia)}`;
      candidato = gerarGrade(dia).filter((s) => s.inicio.getTime() === alvo.getTime());
    }
    const slot = (await soLivres(candidato))[0];

    if (!slot) {
      const alternativas = amostra(await soLivres(gerarGrade()));
      return {
        ok: false,
        motivo: "indisponivel",
        alternativas: alternativas.map(paraModelo),
        instrucao:
          "Esse horario nao esta mais livre. Peca desculpa em poucas palavras e proponha ate 2 das " +
          "alternativas, com o rotulo exato. Nao diga que esta marcado.",
      };
    }

    const titulo = tipo === "aula experimental" ? "Aula experimental" : "Conversa com consultor";
    const telefone = chatid.split("@")[0] ?? chatid;
    const descricao = [
      `WhatsApp: ${telefone}`,
      `Curso de interesse: ${limitar(args.curso) || "nao informado"}`,
      `Objetivo: ${limitar(args.objetivo) || "nao informado"}`,
      `Nivel de ingles: ${limitar(args.nivelIngles) || "nao informado"}`,
      "",
      "Marcado pelo agente de WhatsApp.",
    ].join("\n");

    let eventoId = "";
    try {
      const ev = await googleFetch<{ id?: string }>(`${BASE()}/events`, {
        method: "POST",
        body: {
          summary: `${titulo} - ${nome}`,
          description: descricao,
          start: { dateTime: slot.inicio.toISOString(), timeZone: TZ },
          end: { dateTime: slot.fim.toISOString(), timeZone: TZ },
          extendedProperties: { private: { chatid } },
        },
      });
      eventoId = ev.id ?? "";
    } catch (e) {
      console.error("[agenda] falha ao criar evento:", e instanceof Error ? e.message : e);
      return {
        ok: false,
        motivo: "erro",
        instrucao:
          "Nao consegui marcar agora. NAO diga que esta marcado. Diga que o consultor confirma o " +
          "horario com ele, siga coletando o que falta e registre o lead sem agendamento.",
      };
    }

    try {
      await salvarAgendamento(chatid, {
        inicio: slot.inicio,
        fim: slot.fim,
        tipo,
        rotulo: slot.rotulo,
        eventoId,
      });
    } catch (e) {
      // O evento JA existe na agenda; perder o registro local nao pode desfazer a venda.
      console.error("[agenda] evento criado mas nao gravado no banco:", e instanceof Error ? e.message : e);
    }

    console.log(`[agenda] ${chatid}: ${tipo} em ${slot.rotulo}`);
    return {
      ok: true,
      agendamento: `${tipo}, ${slot.rotulo}`,
      instrucao:
        "Horario marcado. Chame registrarLead agora (o horario entra sozinho, nao informe) e " +
        "depois confirme ao cliente usando exatamente este agendamento.",
    };
  });
}

/** Teste de acesso: lista as proximas 24h. Lanca se a agenda nao estiver compartilhada. */
export async function verificarAgenda(): Promise<number> {
  const agora = new Date();
  const eventos = await eventosNoIntervalo(agora, new Date(agora.getTime() + 24 * 3600_000));
  return eventos.length;
}

/** Para o check-prod mostrar o que o agente ofereceria hoje. */
export async function proximosHorarios(): Promise<string[]> {
  return amostra(await soLivres(gerarGrade()), 6).map((s) => s.rotulo);
}
