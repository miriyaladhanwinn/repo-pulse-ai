/**
 * Bee (bee.computer) developer API client — plain `fetch`, no dependencies.
 *
 * VERDICT: YES, Bee has a publicly documented developer API.
 * Verified against the official Bee docs (read 2026-11-28):
 * - API reference: https://docs.bee.computer/docs/api
 * - Getting Started: https://docs.bee.computer/docs
 * - Developer Mode: https://docs.bee.computer/docs/developer-mode
 * - CLI: https://github.com/bee-computer/bee-cli (README)
 *
 * THE REAL API SURFACE (all from the official API reference above):
 * - Public endpoint (production, recommended): `https://api.developer.bee.amazon.dev`
 * - Auth: `Authorization: Bearer <token>` (the docs call the token `$BEE_TOKEN`).
 * - Every path is under `/v1/*`:
 *     GET  /v1/me                            user profile
 *     GET  /v1/changes[?cursor=…]            changed entity ids + next_cursor
 *     GET  /v1/facts, /v1/facts/:id (+ POST/PUT/DELETE)
 *     GET  /v1/todos, /v1/todos/:id (+ POST/PUT/DELETE)
 *     GET  /v1/journals, /v1/journals/:id
 *     GET  /v1/conversations, /v1/conversations/:id
 *     GET  /v1/daily, /v1/daily/:id          daily summaries
 *     POST /v1/search/conversations          BM25 keyword search {query, limit, cursor}
 *     POST /v1/search/conversations/neural   neural search {query, limit}
 *     GET  /v1/stream                        SSE stream (?types=…)
 * - `/v1/threads` (chat with the Bee agent) is PREVIEW and test-users-only:
 *   every call answers 403 `{"error": "test_user_required"}` for other
 *   accounts, so it is deliberately NOT implemented here.
 * - There is NO upload/transcribe endpoint in the public API. Bee captures
 *   and transcribes on the wearable itself; the API serves the resulting
 *   transcripts back through `/v1/conversations` and `/v1/search/conversations`.
 *   `fetchRecentTranscriptText()` below is the transcribe-style read.
 * - Alternative access, same API: run `bee proxy` (Bee CLI) and point this
 *   client at `http://127.0.0.1:8787` — the proxy handles auth itself and
 *   serves the API unauthenticated on loopback only. When the base URL is
 *   localhost, this client sends NO Authorization header.
 * - The OLD pre-acquisition API (`api.bee.computer` with an `x-api-key`
 *   header) was retired after the Amazon acquisition — do not use it. The
 *   current public endpoint is `api.developer.bee.amazon.dev`.
 *
 * TOKEN CAVEAT (honest gap): the official docs show `Bearer $BEE_TOKEN`
 * but do NOT document a dashboard or page where a long-lived token value
 * can be copied. The documented auth route is the Bee CLI: enable
 * Developer Mode in the Bee iOS app (Settings → tap Version 5 times), then
 * `bee login` (browser flow) — the CLI stores the credential itself. How to
 * export that token value into a server env var (e.g. AWS Lambda) is NOT
 * documented in the public docs I read. Until that is confirmed, treat a
 * Lambda deployment as blocked on token export and use `bee proxy` locally
 * (see BEE-ALEXA-SETUP.md). This client accepts the token via
 * `BEE_API_KEY` so the wiring is ready the moment a token value exists.
 *
 * RESPONSE SHAPES: the public API reference lists endpoints but does NOT
 * publish response JSON schemas for conversations/dailies. This client
 * therefore parses defensively: list endpoints accept either a bare array
 * or an `{conversations: […]}` / `{results: […]}` envelope, and
 * `extractTranscriptText()` looks for the utterance shapes the docs DO
 * show (`utterance.text` in the realtime stream docs) plus common
 * `transcript` / `summary` / `text` fields. If Bee changes a field name,
 * transcript extraction degrades to an empty string rather than throwing.
 */

export interface BeeClientOptions {
  /** Bearer token. Defaults to `process.env.BEE_API_KEY`. */
  apiKey?: string;
  /**
   * API base URL. Defaults to `process.env.BEE_API_BASE_URL`, else the
   * documented public endpoint `https://api.developer.bee.amazon.dev`.
   * Use `http://127.0.0.1:8787` for a local `bee proxy`.
   */
  baseUrl?: string;
  /** Injectable fetch (tests). Defaults to the global fetch (Node 20). */
  fetchImpl?: typeof fetch;
}

export const DEFAULT_BEE_API_BASE_URL =
  "https://api.developer.bee.amazon.dev";

export class BeeApiError extends Error {
  readonly status: number;
  readonly errorCode?: string;

  constructor(status: number, message: string, errorCode?: string) {
    super(message);
    this.name = "BeeApiError";
    this.status = status;
    this.errorCode = errorCode;
  }
}

/** Loose shapes: the public docs do not publish response schemas. */
export interface BeeProfile {
  id?: string | null;
  email?: string | null;
  name?: string | null;
  [key: string]: unknown;
}

export interface BeeUtterance {
  text?: string | null;
  speaker?: string | null;
  [key: string]: unknown;
}

export interface BeeConversation {
  id: string;
  title?: string | null;
  summary?: string | null;
  transcript?: string | null;
  text?: string | null;
  utterances?: BeeUtterance[] | null;
  created_at?: number | string | null;
  updated_at?: number | string | null;
  [key: string]: unknown;
}

export interface BeeDailySummary {
  id: string;
  date?: string | null;
  summary?: string | null;
  text?: string | null;
  [key: string]: unknown;
}

export interface BeeTodo {
  id: string;
  text?: string | null;
  completed?: boolean | null;
  [key: string]: unknown;
}

export interface BeeChanges {
  facts?: string[];
  todos?: string[];
  dailies?: string[];
  conversations?: string[];
  journals?: string[];
  insights?: string[];
  next_cursor?: string | null;
  [key: string]: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Accept a bare array, or an envelope object holding the array. */
function extractList<T>(data: unknown, ...keys: string[]): T[] {
  if (Array.isArray(data)) return data as T[];
  if (isRecord(data)) {
    for (const key of keys) {
      const value = data[key];
      if (Array.isArray(value)) return value as T[];
    }
  }
  return [];
}

function isLocalhostBase(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname;
    return host === "127.0.0.1" || host === "localhost" || host === "::1";
  } catch {
    return false;
  }
}

export class BeeClient {
  private readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private readonly fetchImpl: typeof fetch;

  constructor(options: BeeClientOptions = {}) {
    this.baseUrl = (
      options.baseUrl ??
      process.env.BEE_API_BASE_URL ??
      DEFAULT_BEE_API_BASE_URL
    ).replace(/\/+$/, "");
    this.apiKey = options.apiKey ?? process.env.BEE_API_KEY;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  /** True when this client will actually send an Authorization header. */
  get usesBearerAuth(): boolean {
    return !isLocalhostBase(this.baseUrl) && Boolean(this.apiKey);
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers: Record<string, string> = {
      Accept: "application/json",
      ...(init.headers as Record<string, string> | undefined),
    };
    // The local `bee proxy` handles auth itself and serves the API
    // unauthenticated on loopback; only send a token to the cloud API.
    if (!isLocalhostBase(this.baseUrl)) {
      if (!this.apiKey) {
        throw new BeeApiError(
          0,
          "Bee API key is missing. Set BEE_API_KEY (or pass apiKey). " +
            "For local use, point the client at a running `bee proxy` instead.",
        );
      }
      headers["Authorization"] = `Bearer ${this.apiKey}`;
    }
    if (init.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        ...init,
        headers,
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new BeeApiError(0, `Bee request failed: ${detail}`);
    }

    const text = await response.text();
    let data: unknown = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }

    if (!response.ok) {
      const errorCode = isRecord(data)
        ? typeof data["error"] === "string"
          ? data["error"]
          : undefined
        : undefined;
      const hint =
        response.status === 401
          ? " Check BEE_API_KEY / re-run `bee login`."
          : response.status === 403 && errorCode === "test_user_required"
            ? " This endpoint is preview-only for Bee test users."
            : "";
      throw new BeeApiError(
        response.status,
        `Bee API ${response.status} on ${path}${errorCode ? ` (${errorCode})` : ""}.${hint}`,
        errorCode,
      );
    }
    return data as T;
  }

  // --- User ---------------------------------------------------------------

  /** GET /v1/me — the authenticated user's profile. */
  async getMe(): Promise<BeeProfile> {
    return this.request<BeeProfile>("/v1/me");
  }

  // --- Conversations (transcripts live here) ------------------------------

  /** GET /v1/conversations — list captured conversations. */
  async listConversations(): Promise<BeeConversation[]> {
    const data = await this.request<unknown>("/v1/conversations");
    return extractList<BeeConversation>(data, "conversations", "results", "items");
  }

  /** GET /v1/conversations/:id — one conversation with its transcript. */
  async getConversation(id: string): Promise<BeeConversation> {
    return this.request<BeeConversation>(
      `/v1/conversations/${encodeURIComponent(id)}`,
    );
  }

  /**
   * POST /v1/search/conversations — BM25 keyword search.
   * Body per the docs: `{query, limit, cursor}`.
   */
  async searchConversations(
    query: string,
    limit = 10,
  ): Promise<BeeConversation[]> {
    const data = await this.request<unknown>("/v1/search/conversations", {
      method: "POST",
      body: JSON.stringify({ query, limit, cursor: null }),
    });
    return extractList<BeeConversation>(data, "results", "conversations", "items");
  }

  /**
   * POST /v1/search/conversations/neural — neural (semantic) search.
   * Body per the docs: `{query, limit}`.
   */
  async searchConversationsNeural(
    query: string,
    limit = 10,
  ): Promise<BeeConversation[]> {
    const data = await this.request<unknown>(
      "/v1/search/conversations/neural",
      {
        method: "POST",
        body: JSON.stringify({ query, limit }),
      },
    );
    return extractList<BeeConversation>(data, "results", "conversations", "items");
  }

  /**
   * Transcribe-style read: fetch the text of recent conversations — the
   * spoken words Bee captured — optionally filtered by a search query.
   * Bee has no upload/transcribe endpoint; transcripts are read back from
   * conversations the wearable already captured and transcribed on-device.
   */
  async fetchRecentTranscriptText(options: {
    query?: string;
    limit?: number;
  } = {}): Promise<string> {
    const limit = options.limit ?? 5;
    const conversations = options.query
      ? await this.searchConversations(options.query, limit)
      : await this.listConversations();
    const picked = conversations.slice(0, limit);
    const parts: string[] = [];
    for (const conversation of picked) {
      // Re-fetch each conversation: list/search responses may be summaries
      // only, while the single-conversation response carries utterances.
      let full = conversation;
      try {
        full = await this.getConversation(conversation.id);
      } catch {
        full = conversation; // fall back to whatever the list gave us
      }
      const text = extractTranscriptText(full);
      if (text) parts.push(text);
    }
    return parts.join("\n");
  }

  // --- Daily summaries, todos, facts, changes ------------------------------

  /** GET /v1/daily — list daily summaries. */
  async listDailySummaries(): Promise<BeeDailySummary[]> {
    const data = await this.request<unknown>("/v1/daily");
    return extractList<BeeDailySummary>(data, "daily", "dailies", "results", "items");
  }

  /** GET /v1/daily/:id — one daily summary. */
  async getDailySummary(id: string): Promise<BeeDailySummary> {
    return this.request<BeeDailySummary>(
      `/v1/daily/${encodeURIComponent(id)}`,
    );
  }

  /** GET /v1/todos — list todos captured by Bee. */
  async listTodos(): Promise<BeeTodo[]> {
    const data = await this.request<unknown>("/v1/todos");
    return extractList<BeeTodo>(data, "todos", "results", "items");
  }

  /** GET /v1/facts — list facts Bee learned about the user. */
  async listFacts(): Promise<Array<Record<string, unknown>>> {
    const data = await this.request<unknown>("/v1/facts");
    return extractList<Record<string, unknown>>(data, "facts", "results", "items");
  }

  /**
   * GET /v1/changes[?cursor=…] — changed entity ids since a cursor, plus
   * `next_cursor`. Cursors older than 7 days are rejected (`cursor_too_old`).
   */
  async getChanges(cursor?: string): Promise<BeeChanges> {
    const path = cursor
      ? `/v1/changes?cursor=${encodeURIComponent(cursor)}`
      : "/v1/changes";
    return this.request<BeeChanges>(path);
  }
}

// ---------------------------------------------------------------------------
// Transcript helpers (pure functions — no network, unit-testable).
// ---------------------------------------------------------------------------

/**
 * Pull spoken text out of a conversation object, defensively: the public
 * API docs do not publish the conversation schema, so every known shape is
 * tried in order and anything unknown yields an empty string, never a throw.
 * Shapes tried: `utterances[].text`, `transcript`, `text`, `summary`.
 */
export function extractTranscriptText(conversation: unknown): string {
  if (!isRecord(conversation)) return "";
  const utterances = conversation["utterances"];
  if (Array.isArray(utterances) && utterances.length > 0) {
    const lines = utterances
      .map((item) => {
        if (typeof item === "string") return item;
        if (isRecord(item) && typeof item["text"] === "string") {
          return item["text"] as string;
        }
        return "";
      })
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (lines.length > 0) return lines.join(" ");
  }
  for (const key of ["transcript", "text", "summary"]) {
    const value = conversation[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return "";
}

export interface ReviewMentions {
  /** Symbols from the provided list that appear in the transcript. */
  mentionedSymbols: string[];
  /** Transcript sentences containing at least one mentioned symbol. */
  relevantSentences: string[];
  /** Total sentences found in the transcript. */
  sentenceCount: number;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Match one symbol against lower-cased text. Symbols made of word
 * characters get word boundaries (so `api` does not match `rapid`); symbols
 * containing `/`, `.`, `-` etc. (file paths, `owner/repo`) match as plain
 * substrings.
 */
function symbolMatches(haystack: string, symbol: string): boolean {
  const lowered = symbol.toLowerCase();
  if (lowered.length < 2) return false;
  if (/^[\w]+$/.test(lowered)) {
    return new RegExp(`\\b${escapeRegExp(lowered)}\\b`).test(haystack);
  }
  return haystack.includes(lowered);
}

/**
 * `summariseForReview`: given a spoken transcript and a list of symbols
 * the reviewer cares about (repository names, file paths, function/class
 * names), find which symbols were actually mentioned and pull out the
 * sentences that mention them — so a voice note like "the auth middleware
 * in server.ts is timing out" can be routed to a code review of
 * `server.ts` / `authMiddleware`. Pure substring matching, no network, no
 * model call. This mirrors the old demo harness behaviour as a real,
 * testable function.
 */
export function summariseForReview(
  transcript: string,
  symbols: string[],
): ReviewMentions {
  const sentences = transcript
    .split(/(?<=[.!?])\s+|\n+/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 0);
  const loweredTranscript = transcript.toLowerCase();

  const mentionedSymbols: string[] = [];
  for (const symbol of symbols) {
    if (typeof symbol !== "string" || symbol.trim().length === 0) continue;
    if (symbolMatches(loweredTranscript, symbol)) {
      mentionedSymbols.push(symbol);
    }
  }

  const relevantSentences: string[] = [];
  if (mentionedSymbols.length > 0) {
    for (const sentence of sentences) {
      const lowered = sentence.toLowerCase();
      if (mentionedSymbols.some((symbol) => symbolMatches(lowered, symbol))) {
        relevantSentences.push(sentence);
      }
      if (relevantSentences.length >= 20) break;
    }
  }

  return {
    mentionedSymbols,
    relevantSentences,
    sentenceCount: sentences.length,
  };
}
