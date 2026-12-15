import { GoogleAuth } from "google-auth-library";
import { prod } from "./prod-config";

/**
 * Acesso as APIs do Google (Sheets e Calendar) por service account.
 *
 * Sem OAuth, sem tela de login: a service account e um "usuario robo" com e-mail
 * proprio. Voce compartilha a planilha e a agenda com esse e-mail, como faria com
 * uma pessoa. A chamada e REST pura (fetch) -- uma dependencia a menos que o
 * pacote googleapis inteiro.
 */

const ESCOPOS = [
  "https://www.googleapis.com/auth/spreadsheets",
  "https://www.googleapis.com/auth/calendar",
];

let auth: GoogleAuth | null = null;
let emailRobo = "";

/** Aceita o JSON puro ou em base64 (base64 evita dor de cabeca com quebra de linha em variavel de ambiente). */
function lerCredenciais(): { client_email: string; private_key: string } {
  const bruto = prod.googleCredenciais.trim();
  const texto = bruto.startsWith("{") ? bruto : Buffer.from(bruto, "base64").toString("utf8");
  let json: { client_email?: string; private_key?: string };
  try {
    json = JSON.parse(texto);
  } catch {
    throw new Error(
      "GOOGLE_SERVICE_ACCOUNT_JSON nao e um JSON valido (nem base64 de um JSON). " +
        "Cole o conteudo inteiro do arquivo .json da service account."
    );
  }
  if (!json.client_email || !json.private_key) {
    throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON sem client_email ou private_key.");
  }
  return { client_email: json.client_email, private_key: json.private_key };
}

function cliente(): GoogleAuth {
  if (!auth) {
    const cred = lerCredenciais();
    emailRobo = cred.client_email;
    auth = new GoogleAuth({ credentials: cred, scopes: ESCOPOS });
  }
  return auth;
}

/** O e-mail com quem a planilha e a agenda precisam ser compartilhadas. */
export function emailDaServiceAccount(): string {
  cliente();
  return emailRobo;
}

export async function googleFetch<T>(
  url: string,
  opcoes: { method?: string; body?: unknown } = {}
): Promise<T> {
  const token = await cliente().getAccessToken();
  if (!token) throw new Error("google: nao consegui obter token de acesso");

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15_000);
  try {
    const res = await fetch(url, {
      method: opcoes.method ?? "GET",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: opcoes.body === undefined ? undefined : JSON.stringify(opcoes.body),
      signal: ctrl.signal,
    });
    const texto = await res.text();
    if (!res.ok) throw new Error(`google ${res.status}: ${texto.slice(0, 300)}`);
    return (texto ? JSON.parse(texto) : {}) as T;
  } finally {
    clearTimeout(timer);
  }
}
