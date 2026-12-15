# Passo a passo: produção (banco, planilha e agenda)

Cada integração liga **sozinha** quando as variáveis dela existem. Ative uma de cada vez,
na ordem abaixo, e confira o log de boot do Railway depois de cada uma.

Antes de tudo: faça commit do que você tem hoje. Depois extraia o zip por cima do projeto
(ele não traz `.env` nem `src/data/catalogo.json`, então os seus não são sobrescritos), rode
`npm install` e faça o push.

Confirme também que `WEBHOOK_SECRET` está preenchido no Railway e na URL do webhook da UAZAPI.
Em produção, sem ele qualquer pessoa que descubra a URL consegue forjar mensagens.

---

## 1. Banco (Postgres no Railway)

1. No projeto do Railway: **New > Database > Add PostgreSQL**.
2. No serviço do agente, em **Variables**, crie `DATABASE_URL` com o valor
   `${{Postgres.DATABASE_URL}}` (referência ao banco, sem copiar a senha).
3. Crie também `SESSAO_TTL_MS=86400000`. Com banco, o cliente que volta no dia seguinte
   continua a conversa de onde parou.
4. Faça o deploy. No log deve aparecer:
   `[boot] banco ok | N pausa(s) ativa(s) | N conversa(s) restaurada(s)`.

**Como confirmar que funciona:** converse com o agente, faça um novo deploy e mande outra
mensagem. Ele deve lembrar da conversa. Um consultor que respondeu no WhatsApp continua
mantendo o agente calado mesmo depois do deploy.

As tabelas (`conversas`, `sessoes`, `leads`, `agendamentos`) são criadas sozinhas no boot.

---

## 2. Google: uma conta de serviço para planilha e agenda

Faz uma vez só e serve para as duas integrações.

1. Em console.cloud.google.com, crie um projeto (ou use um existente).
2. **APIs e serviços > Biblioteca**: ative **Google Sheets API** e **Google Calendar API**.
3. **IAM e administrador > Contas de serviço > Criar conta de serviço** (ex.: `agente-whatsapp`).
   Não precisa dar nenhum papel.
4. Abra a conta criada > **Chaves > Adicionar chave > Criar nova chave > JSON**. Um arquivo
   `.json` é baixado. **Guarde fora da pasta do projeto e nunca faça commit dele.**
5. Converta para base64 (no Git Bash, copiando direto para a área de transferência):
   ```bash
   base64 -w 0 caminho/da/chave.json | clip
   ```
6. No Railway, crie `GOOGLE_SERVICE_ACCOUNT_JSON` e cole o valor.
7. Anote o e-mail da conta de serviço (campo `client_email` do JSON, termina em
   `.iam.gserviceaccount.com`). É com ele que você vai compartilhar a planilha e a agenda.

---

## 3. Planilha (o CRM)

1. Crie uma planilha no Google Sheets e renomeie a aba para **Leads**.
2. **Compartilhar** com o e-mail da conta de serviço, como **Editor**.
3. Copie o ID da URL (`docs.google.com/spreadsheets/d/<ID>/edit`) e crie `PLANILHA_ID` no Railway.
4. No boot o agente escreve o cabeçalho sozinho. Log esperado: `[boot] planilha ok`.

Regras da planilha:
- Cada lead é **uma linha**, identificada pelo ID da coluna A. Não edite nem apague essa coluna.
- A coluna **K (Status)** é da equipe: o agente escreve "Novo" na criação e nunca mais mexe.
  Use para "Em atendimento", "Matriculou", "Perdeu".
- Se o lead for atualizado (ele muda a forma de pagamento, por exemplo), o agente reescreve
  só as colunas C a J da mesma linha.
- Pode adicionar colunas depois da K. Não insira colunas antes dela.
- Se a API do Google estiver fora do ar, o lead fica salvo no banco e é reenviado
  automaticamente a cada 5 minutos.

---

## 4. Agenda real (Google Calendar)

1. No Google Agenda, crie uma agenda para os atendimentos (ex.: "Atendimentos") ou use a
   agenda compartilhada que a equipe já tem.
2. **Configurações e compartilhamento > Compartilhar com pessoas específicas**: adicione o
   e-mail da conta de serviço com a permissão **Fazer alterações em eventos**.
3. Na mesma tela, em **Integrar agenda**, copie o **ID da agenda** e crie `AGENDA_CALENDAR_ID`.
4. Ajuste o expediente (valores padrão entre parênteses):

| Variável | O que faz |
|---|---|
| `AGENDA_DIAS` (`1,2,3,4,5`) | dias de atendimento, 0 = domingo ... 6 = sábado |
| `AGENDA_INICIO` / `AGENDA_FIM` (`09:00` / `18:00`) | expediente. O último horário termina às `AGENDA_FIM` |
| `AGENDA_DURACAO_MIN` (`30`) | duração de cada aula experimental ou conversa |
| `AGENDA_SIMULTANEOS` (`1`) | **quantos atendimentos podem acontecer ao mesmo tempo** |
| `AGENDA_ANTECEDENCIA_MIN` (`120`) | não oferece horário com menos de 2h de antecedência |
| `AGENDA_JANELA_DIAS` (`7`) | até quantos dias à frente oferece horário |

**Importante:** `AGENDA_SIMULTANEOS` vale 1 por segurança. Com vários consultores na mesma
agenda, coloque o número de consultores que atendem em paralelo.

Como a equipe controla a agenda:
- Evento com título começando por **BLOQUEIO** ou **FERIADO** tranca o horário inteiro,
  em qualquer capacidade (também funciona como evento de dia inteiro).
- Evento marcado como "Disponível" (transparente) não ocupa vaga.
- Evento de dia inteiro com outro título (aniversário, por exemplo) é ignorado.
- O agente cria o evento "Aula experimental - Nome" com WhatsApp, curso, objetivo e nível na
  descrição. Contas de serviço não conseguem convidar pessoas, então ninguém recebe convite:
  a equipe vê o evento na agenda compartilhada.

Log esperado: `[boot] agenda ok (N evento(s) nas proximas 24h)`.

---

## 5. Testar

Com as variáveis também no `.env` local:

```bash
npm run check:prod
```

Ele testa banco, credencial, planilha e agenda, uma de cada vez, e mostra os horários que o
agente ofereceria hoje. Integração sem variável aparece como "pulado".

Atenção: `npm run repl` e o WhatsApp usam a agenda e a planilha **de verdade**. Para testar,
use uma agenda e uma planilha de teste e apague os eventos e linhas depois.

O endereço `/health` mostra `banco`, `planilha` e `agenda` como `true` ou `false`.

---

## Como o agente se comporta com a agenda real

Depois de coletar os dados, ele consulta os horários livres e propõe no máximo dois. Quando o
cliente aceita, ele marca no Google Calendar, registra o lead (o horário entra sozinho, escrito
pelo código) e avisa que o consultor assume. Se o horário foi ocupado no meio tempo, ele pede
desculpa e oferece outros. Se o Google falhar, ele **não** diz que está marcado: avisa que o
consultor confirma o horário.

## Limites conhecidos

- **Uma réplica só.** Pausa, conversas e a fila de agendamento vivem na memória do processo e
  são espelhadas no banco. Duas réplicas rodando ao mesmo tempo podem marcar o mesmo horário.
- **O agente não remarca nem cancela.** Se o cliente quiser trocar, ele diz que o consultor
  ajusta. Se alguém apagar o evento na agenda, a vaga é liberada, mas o banco ainda considera
  o cliente agendado até o horário passar.
- **Um lead por número.** Se a mesma pessoa voltar semanas depois, o registro existente é
  atualizado em vez de criar uma linha nova.
- **Se o Gemini cair de vez**, depois de 3 tentativas o cliente recebe a mensagem de
  `FRASE_ERRO` e a mensagem dele é descartada (ele precisa repetir).
