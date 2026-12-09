export interface LoreSearchItem {
  subject: string;
  author: string;
  email: string;
  updated: string;
  link: string;
  id: string;
  message_id: string;
  snippet: string;
}

export interface LoreSearchResult {
  list: string;
  query: string;
  offset: number;
  limit: number;
  total: number | null;
  count: number;
  items: LoreSearchItem[];
}

export interface ParsedLoreMessage {
  message_id: string | null;
  subject: string | null;
  from: unknown;
  to: unknown[];
  cc: unknown[];
  date: string | null;
  in_reply_to: string | null;
  references: string | null;
  headers: Array<{ name: string; value: string }>;
  body: string;
  body_truncated: boolean;
  attachments: Array<{
    filename: string | null;
    mime_type: string;
    disposition: string | null;
    content_id: string | null;
    size: number;
  }>;
  raw?: string;
  raw_truncated?: boolean;
}

export class LoreError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "LoreError";
  }
}
