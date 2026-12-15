/**
 * Entende os dois formatos de webhook que a Orkesio (antiga UAZAPI) entrega e devolve
 * SEMPRE o formato v1 que o resto do servidor ja usa.
 *
 *   v1 (uazapi):  { EventType: "messages", message: { chatid, fromMe, text, ... } }
 *   Orkesio:      { id, type: "message.received", data: { message, chat, lead }, inbox }
 *
 * Sem este adaptador, um webhook cadastrado no formato novo caia em `if (!msg) return`
 * e o agente simplesmente nao respondia, sem nenhuma pista no log.
 *
 * O mapeamento do formato Orkesio vem da tabela "uazapi -> Orkesio" da documentacao
 * (chat_id, author, direction, sent_by, type, text). Os nomes de campo foram conferidos na
 * documentacao, nao em payload real: por isso o index.ts registra cada entrega no log.
 */

export interface MensagemV1 {
  fromMe?: boolean;
  isGroup?: boolean;
  wasSentByApi?: boolean;
  type?: string;
  text?: string;
  chatid?: string;
  senderName?: string;
  messageid?: string;
}

export interface WebhookV1 {
  EventType?: string;
  instanceName?: string;
  message?: MensagemV1;
}

export type Formato = "v1" | "orkesio" | "desconhecido";

export interface Normalizado {
  formato: Formato;
  /** Nome do evento como chegou ("messages", "message.received"...). */
  evento: string;
  /** Presente quando o evento e de mensagem e foi traduzido para o formato v1. */
  corpo?: WebhookV1;
}

type Obj = Record<string, unknown>;

const obj = (v: unknown): Obj | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : undefined;

const txt = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;

/** Origem "de sistema": o eco do que o proprio agente (ou uma automacao) mandou. */
const ORIGENS_DE_SISTEMA = new Set(["api", "automation", "campaign"]);

/**
 * O id da conversa que o resto do codigo usa como alvo da resposta: JID do WhatsApp.
 * Telefone puro vira JID; "@lid" (id interno, nao e telefone) cai para o telefone do autor.
 */
function chatidDe(chatId: string | undefined, telefone: string | undefined): string | undefined {
  if (!chatId) return telefone ? `${telefone}@s.whatsapp.net` : undefined;
  if (chatId.endsWith("@lid") && telefone) return `${telefone}@s.whatsapp.net`;
  if (chatId.includes("@")) return chatId;
  if (/^\d{8,}$/.test(chatId)) return `${chatId}@s.whatsapp.net`;
  return telefone ? `${telefone}@s.whatsapp.net` : chatId;
}

export function normalizarWebhook(bruto: unknown): Normalizado {
  const b = obj(bruto);
  if (!b) return { formato: "desconhecido", evento: "?" };

  // --- formato v1 (uazapi) ---
  if (typeof b.EventType === "string" || obj(b.message)) {
    return { formato: "v1", evento: txt(b.EventType) ?? "?", corpo: b as WebhookV1 };
  }

  // --- formato Orkesio ---
  const tipo = txt(b.type);
  const data = obj(b.data);
  if (!tipo || !data) return { formato: "desconhecido", evento: "?" };

  const msg = obj(data.message);
  if ((tipo === "message.received" || tipo === "message.sent") && msg) {
    const chat = obj(data.chat);
    const autor = obj(msg.author);
    const chatId = txt(msg.chat_id) ?? txt(chat?.id);
    const saindo = txt(msg.direction) === "out" || tipo === "message.sent";
    // Em mensagem recebida o autor e o cliente; em enviada o autor e a propria inbox.
    const telefone = saindo ? txt(chat?.phone) : (txt(autor?.phone) ?? txt(chat?.phone));
    const chatid = chatidDe(chatId, telefone);

    return {
      formato: "orkesio",
      evento: tipo,
      corpo: {
        EventType: "messages",
        message: {
          fromMe: saindo,
          wasSentByApi: ORIGENS_DE_SISTEMA.has(txt(msg.sent_by) ?? ""),
          isGroup: chatId?.endsWith("@g.us") === true || txt(chat?.type) === "group",
          type: txt(msg.type),
          text: txt(msg.text),
          chatid,
          senderName: txt(autor?.name),
          messageid: txt(msg.id),
        },
      },
    };
  }

  // Outros eventos da Orkesio (status, presenca, lead...) nao interessam ao atendimento.
  return { formato: "orkesio", evento: tipo };
}
