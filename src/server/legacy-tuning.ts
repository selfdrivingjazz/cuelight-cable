import { z } from "zod";
import { accepted, boundedTitle, legacyReport, tunePayload, tuneType, type SignalExchange, type SignalPage } from "./shared/tuning.ts";

// The old page knows only {command} and echoes its opaque ID. Mark only
// commands we translated; never attach an in-flight 0.5.2 receipt to a signal.
export async function bridgeLegacyGuide(request: Request, seq: number, post: (body: SignalExchange) => Promise<Response>) {
  if (!request.body) return new Response(null, { status: 400 });
  let length = 0;
  const chunks: Uint8Array[] = [];
  for await (const chunk of request.body) {
    if ((length += chunk.length) > 16384) return new Response(null, { status: 413 });
    chunks.push(chunk);
  }
  const { ack, ackChannelId, rejected, ...state } = legacyReport.parse(JSON.parse(Buffer.concat(chunks).toString()));
  if (state.channel) state.channel.name = boundedTitle(state.channel.name, 512);
  if (state.program) state.program = boundedTitle(state.program, 2048);
  const body: SignalExchange = { state, seq, waitSeconds: 10 };
  if (ack?.startsWith("sig:")) {
    const id = z.uuid().parse(ack.slice(4));
    if (rejected || ackChannelId !== state.channel?.id || (!ackChannelId && state.state !== "guide")) {
      body.ack = { id, result: "failed" };
    } else {
      // A 0.5.2 page echoes the same receipt even after a phone or local
      // tune to the same opening channel. It can attest acceptance, not cause.
      const receipt = accepted(id, ackChannelId);
      body.ack = { ...receipt, status: { ...receipt.status, legacy: true } };
    }
  }
  const response = await post(body);
  if (!response.ok) return response;
  const { signal, generation } = await response.json() as SignalPage;
  if (signal && signal.generation === generation) {
    const { id, type, expiresAt } = signal;
    const payload = tunePayload.safeParse(signal.payload).data;
    if (type === tuneType && payload && Date.parse(expiresAt) > Date.now()) {
      return Response.json({ command: { id: `sig:${id}`, expiresAt, ...payload } });
    }
    // No representation in the old protocol. Don't hand it an arbitrary key.
    const reply = await post({ ack: { id, result: type !== tuneType ? "unsupported" : payload ? "ignored" : "failed" }, waitSeconds: 0 });
    if (!reply.ok) return reply;
    await reply.body?.cancel();
  }
  return Response.json({ command: null });
}
