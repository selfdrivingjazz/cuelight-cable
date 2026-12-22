import { z } from "zod";
import type { ControlScreen } from "./control-import.ts";
import type { screenStatus } from "./contract.ts";
import { cableState, tunePayload, tuneType } from "./shared/tuning.ts";

const response = z.object({
  node: z.string(), nodeId: z.uuid(), mediaId: z.uuid().optional(), generation: z.int().nonnegative(),
  delivery: z.enum(["not_assigned", "unknown", "pending", "accepted", "ignored", "unsupported", "failed", "expired", "superseded"]),
  signalId: z.uuid().optional(), causedBy: z.uuid().optional(), seq: z.int().positive().optional(), state: z.unknown().optional(),
  ack: z.object({ id: z.uuid(), result: z.string(), status: z.object({ channelId: z.string().optional(), guide: z.boolean().optional(), legacy: z.boolean().optional() }).optional() }).optional(),
});

type Call = (name: "node_signal" | "get_program_state", args: Record<string, unknown>) => Promise<unknown>;
type Status = z.infer<typeof screenStatus>;

// State is the last fresh *observation*, not necessarily the result of this
// request. Acknowledgement alone, or even the right picture without its
// original cause, must never confirm a tune.
export async function controlGuide(call: Call, { node, mediaId, key, channelId }: Parameters<ControlScreen>[1], requestId: string): Promise<Status> {
  const deadline = performance.now() + 6000;
  const first = response.parse(key ? await call("node_signal", {
    node, ensureMediaId: mediaId, type: tuneType, requestId,
    payload: tunePayload.parse(channelId ? { key, channelId } : { key }),
  }) : await call("get_program_state", { node, expectedMediaId: mediaId }));
  const screen = { node: first.node, nodeId: first.nodeId };
  const unconfirmed = (state: Status["state"]) => ({ ...screen, state, confirmed: false });
  if (first.delivery === "not_assigned" || first.mediaId !== mediaId) return unconfirmed("not_assigned");
  let current = first;
  let resolved = channelId;
  let afterSeq = 0;
  for (;;) {
    const { ack, delivery, seq } = current;
    if (delivery === "unsupported") return unconfirmed("unsupported");
    if (key) {
      if (current.signalId !== requestId || current.nodeId !== first.nodeId || current.generation !== first.generation ||
          current.mediaId !== mediaId) return unconfirmed("error");
      if (delivery === "pending") return unconfirmed("pending");
      if (delivery !== "accepted" || ack?.id !== requestId || ack.result !== "accepted") return unconfirmed("error");
      if (!ack.status?.legacy && current.causedBy !== requestId) return unconfirmed("error");
      if (key === "Guide") {
        if (!ack.status?.guide || ack.status.channelId) return unconfirmed("error");
      } else {
        resolved ??= ack.status?.channelId;
        if (!resolved || ack.status?.channelId !== resolved || ack.status.guide) return unconfirmed("error");
      }
    }
    const view = cableState.safeParse(current.state).data;
    if (!seq || !view || (view.state === "guide" && (view.channel || view.program !== undefined || view.programId || view.mediaId)) ||
        ((view.state === "playing" || view.state === "opening") && !view.channel)) {
      return unconfirmed(key ? "error" : "unknown");
    }
    if (key && (key === "Guide" ? view.state !== "guide" : view.channel?.id !== resolved)) return unconfirmed("error");
    if (key && ack?.status?.legacy) {
      return { ...screen, ...view, confirmed: false, message: "This guide can’t confirm the change. Check now_playing or reload the guide." };
    }
    const waitMs = Math.floor(deadline - performance.now());
    if (seq < afterSeq || (seq === afterSeq && view.state !== "opening")) return unconfirmed("error");
    if (!key || view.state !== "opening" || waitMs <= 0 || seq === afterSeq) {
      return { ...screen, ...view, confirmed: view.state === "playing" || view.state === "guide" };
    }
    afterSeq = seq;
    current = response.parse(await call("get_program_state", { node: first.nodeId, expectedMediaId: mediaId, signalId: requestId, afterSeq, waitMs }));
  }
}
