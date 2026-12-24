import type { Plugin } from "@opencode/plugin";
import { createCompletionBoundary } from "./completion-boundary.js";

/** Native HTTP transport hook for every OmniRoute response (assistant and auxiliary requests). */
export const registerCompletionBoundary = async (
  session: unknown,
  providerID: string,
  warn: (message: string) => void,
): Promise<void> => {
  if (!session || typeof session !== "object" || typeof (session as { hook?: unknown }).hook !== "function") return;
  try {
    await (session as Plugin.Context["session"]).hook("http.response", (input) => {
      try {
        if (!input || typeof input !== "object") return;
        const record = input as unknown as {
          readonly model?: { readonly providerID?: unknown };
          readonly response?: unknown;
        };
        if (!record.model || typeof record.model !== "object" || record.model.providerID !== providerID) return;
        const response = record.response;
        if (!(response instanceof Response)) return;
        if (!response.body || !response.headers.get("content-type")?.toLowerCase().includes("text/event-stream")) return;
        const boundary = createCompletionBoundary();
        const decoder = new TextDecoder();
        const encoder = new TextEncoder();
        const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            const text = boundary.transform(decoder.decode(chunk, { stream: true }));
            if (text) controller.enqueue(encoder.encode(text));
          },
          flush(controller) {
            const text = boundary.transform(decoder.decode()) + boundary.flush();
            if (text) controller.enqueue(encoder.encode(text));
          },
        }));
        const headers = new Headers(response.headers);
        for (const name of ["content-length", "content-encoding", "transfer-encoding"]) headers.delete(name);
        input.response = new Response(body, { status: response.status, statusText: response.statusText, headers });
      } catch {
        // Response interception must never break requests.
      }
    }, { providerID });
  } catch {
    warn("opencode-9router-v2: omniroute completion boundary unavailable; continuing");
  }
};
