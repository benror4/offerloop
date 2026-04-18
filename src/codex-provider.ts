/**
 * OpenAI Codex-backend client — makes ChatGPT OAuth tokens usable for tailoring.
 *
 * OpenAI's ChatGPT OAuth tokens (the ones minted by the desktop/web Codex
 * login flow) are rejected by api.openai.com/v1/chat/completions with
 * `missing_scope: model.request`. They do, however, work against
 * chatgpt.com/backend-api/codex/responses — the Responses API behind the
 * ChatGPT product — as long as the `ChatGPT-Account-ID` header is set.
 *
 * This module exposes a minimal OpenAI-SDK-shaped client that speaks that
 * backend, so the rest of offerloop can treat a ChatGPT OAuth token and an
 * `sk-...` key interchangeably. Call `createChatClient(apiKey)` and you
 * get back something with `.chat.completions.create(...)` that works.
 */

import OpenAI from "openai";

const CODEX_BASE_URL = "https://chatgpt.com/backend-api/codex";

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface ChatCreateParams {
  model: string;
  messages: ChatMessage[];
  response_format?: { type: "json_object" | "text" };
}

export interface ChatCompletion {
  choices: Array<{
    message: { role: "assistant"; content: string | null };
    finish_reason: string;
  }>;
}

export interface ChatClient {
  chat: {
    completions: {
      create(params: ChatCreateParams): Promise<ChatCompletion>;
    };
  };
}

/** True if `key` looks like a ChatGPT OAuth JWT rather than an `sk-...` API key. */
export function isOAuthToken(key: string): boolean {
  return key.startsWith("eyJ");
}

/** Pull the `chatgpt_account_id` claim out of a ChatGPT OAuth JWT. */
export function extractAccountId(jwt: string): string | null {
  try {
    const [, payload] = jwt.split(".");
    if (!payload) return null;
    const pad = "=".repeat((4 - (payload.length % 4)) % 4);
    const json = Buffer.from(payload + pad, "base64").toString("utf8");
    const claims = JSON.parse(json) as Record<string, unknown>;
    const auth = claims["https://api.openai.com/auth"] as Record<string, unknown> | undefined;
    const id = auth?.chatgpt_account_id;
    return typeof id === "string" ? id : null;
  } catch {
    return null;
  }
}

export class CodexClient implements ChatClient {
  constructor(private accessToken: string, private accountId: string) {}

  chat = {
    completions: {
      create: async (params: ChatCreateParams): Promise<ChatCompletion> => {
        const systemParts: string[] = [];
        const input: unknown[] = [];

        for (const m of params.messages) {
          if (m.role === "system") {
            systemParts.push(m.content);
            continue;
          }
          input.push({
            role: m.role,
            content: [
              {
                type: m.role === "assistant" ? "output_text" : "input_text",
                text: m.content,
              },
            ],
          });
        }

        // The Codex backend only supports SSE streaming — `stream: false` is
        // rejected with 400. We stream, accumulate deltas, and return a
        // single chat-completion-shaped payload at the end.
        const body: Record<string, unknown> = {
          model: params.model,
          input,
          stream: true,
          store: false,
        };
        if (systemParts.length > 0) body.instructions = systemParts.join("\n\n");
        if (params.response_format?.type === "json_object") {
          body.text = { format: { type: "json_object" } };
        }

        const res = await fetch(`${CODEX_BASE_URL}/responses`, {
          method: "POST",
          headers: {
            "Authorization": `Bearer ${this.accessToken}`,
            "ChatGPT-Account-ID": this.accountId,
            "Content-Type": "application/json",
            "Accept": "text/event-stream",
          },
          body: JSON.stringify(body),
        });

        if (!res.ok || !res.body) {
          const errText = await res.text().catch(() => "");
          throw new Error(`OpenAI Codex backend error ${res.status}: ${errText.slice(0, 300)}`);
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let text = "";
        let finishReason = "stop";

        const handleEvent = (event: Record<string, unknown>) => {
          const type = event.type as string | undefined;
          if (type === "response.output_text.delta") {
            const delta = event.delta as string | undefined;
            if (delta) text += delta;
          } else if (type === "response.completed") {
            const response = event.response as Record<string, unknown> | undefined;
            if (response?.status === "incomplete") {
              const details = response.incomplete_details as Record<string, unknown> | undefined;
              if (details?.reason === "max_output_tokens") finishReason = "length";
            }
          }
        };

        const flushLines = (chunk: string) => {
          const lines = chunk.split("\n");
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith("data: ")) continue;
            const payload = trimmed.slice(6);
            if (payload === "[DONE]") continue;
            try {
              handleEvent(JSON.parse(payload) as Record<string, unknown>);
            } catch {
              // skip malformed SSE lines
            }
          }
        };

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const idx = buffer.lastIndexOf("\n");
          if (idx >= 0) {
            flushLines(buffer.slice(0, idx));
            buffer = buffer.slice(idx + 1);
          }
        }
        if (buffer.trim()) flushLines(buffer);

        return {
          choices: [
            { message: { role: "assistant", content: text || null }, finish_reason: finishReason },
          ],
        };
      },
    },
  };
}

/**
 * Build a ChatClient from an API key. Auto-detects ChatGPT OAuth JWTs and
 * routes them to the Codex backend; plain `sk-...` keys go through the
 * official OpenAI SDK unchanged.
 *
 * For OAuth, the ChatGPT account id is pulled from the JWT by default. It
 * can be overridden via `OPENAI_CHATGPT_ACCOUNT_ID` if the JWT ever stops
 * carrying that claim.
 */
export function createChatClient(apiKey: string): ChatClient {
  if (!isOAuthToken(apiKey)) {
    return new OpenAI({ apiKey }) as unknown as ChatClient;
  }

  const override = process.env.OPENAI_CHATGPT_ACCOUNT_ID?.trim();
  const accountId = override || extractAccountId(apiKey);
  if (!accountId) {
    throw new Error(
      "OPENAI_API_KEY looks like a ChatGPT OAuth JWT, but no account id was found. "
      + "Set OPENAI_CHATGPT_ACCOUNT_ID to the `chatgpt_account_id` claim from the token.",
    );
  }
  return new CodexClient(apiKey, accountId);
}
