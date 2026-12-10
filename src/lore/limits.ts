export const LORE_ORIGIN = "https://lore.kernel.org";
export const USER_AGENT = "misc-mcp/1.0 (lore-kernel tool)";

export const REQUEST_TIMEOUT_MS = 15_000;
export const MAX_QUERY_LENGTH = 2_048;
export const MAX_RAW_BYTES = 16 * 1024 * 1024; // one message is held in memory; real large messages reach ~11 MiB
export const MAX_RAW_CHARS = 100_000;
export const MAX_MESSAGE_BODY_CHARS = 100_000;
export const MAX_THREAD_BODY_CHARS = 40_000;
export const MAX_THREAD_MESSAGES = 40;
export const MAX_COMPRESSED_MBOX_BYTES = 32 * 1024 * 1024;
export const MAX_DECOMPRESSED_MBOX_BYTES = 64 * 1024 * 1024;
/** Upper bound on the raw bytes of one requested thread page (messages are parsed after streaming). */
export const MAX_PAGE_RAW_BYTES = 16 * 1024 * 1024;
