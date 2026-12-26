import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { LUNAROUTE_PROVIDER, type InputLimits } from "./lunaroute.js";

/** Gateway cap: it 400s "too many images: max 16 images per request" and pi
 * replays every image from session history, so one over-limit session would
 * stay stuck forever. */
export const LUNAROUTE_FALLBACK_IMAGE_MAX_PER_REQUEST = 16;

type ContentBlock = { type?: unknown; text?: unknown };

/**
 * Replace image blocks beyond the newest `limit` with a text placeholder, so
 * the outgoing request fits the gateway cap while session history stays
 * intact. Returns undefined when nothing was dropped: the host then keeps the
 * request (and its prompt-cache prefix) untouched.
 */
export function capImagesPerRequest<M extends object>(
  messages: readonly M[],
  limit: number,
): M[] | undefined {
  const placeholder = `[Image omitted: LunaRoute accepts at most ${limit} image${limit === 1 ? "" : "s"} per request. Re-read the file if you need to see it again.]`;
  let kept = 0;
  let dropped = false;
  const out = [...messages];
  for (let i = messages.length - 1; i >= 0; i--) {
    const content = (messages[i] as { content?: unknown } | undefined)?.content;
    if (!Array.isArray(content)) continue;
    const blocks = content as ContentBlock[];
    const next = [...blocks];
    let changed = false;
    // Newest image first: anything past the budget is what gets swapped out.
    for (let j = blocks.length - 1; j >= 0; j--) {
      if (blocks[j]?.type !== "image") continue;
      if (kept < limit) {
        kept++;
        continue;
      }
      next[j] = { type: "text", text: placeholder };
      changed = true;
      dropped = true;
    }
    if (!changed) continue;
    // Same convention as pi's blockImages transform: one placeholder per run.
    out[i] = {
      ...messages[i],
      content: next.filter(
        (b, idx, arr) =>
          !(
            b.type === "text" &&
            b.text === placeholder &&
            idx > 0 &&
            arr[idx - 1]?.type === "text" &&
            arr[idx - 1]?.text === placeholder
          ),
      ),
    } as M;
  }
  return dropped ? out : undefined;
}

/** Register the `context` hook that caps images on outgoing LunaRoute
 * requests at the model's `inputLimits.images.maxPerRequest`, falling back to
 * the gateway limit when the catalog does not state one. */
export function registerImageBudget(pi: ExtensionAPI): void {
  pi.on("context", (event, ctx) => {
    const model = ctx.model as { provider?: string; inputLimits?: InputLimits } | undefined;
    if (model?.provider !== LUNAROUTE_PROVIDER) return;
    const limit = model.inputLimits?.images?.maxPerRequest ?? LUNAROUTE_FALLBACK_IMAGE_MAX_PER_REQUEST;
    const messages = capImagesPerRequest(event.messages, limit);
    return messages ? { messages } : undefined;
  });
}
