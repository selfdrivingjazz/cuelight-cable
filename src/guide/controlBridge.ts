import { useCallback, useLayoutEffect, useRef } from "react";
import type { CuelightApp, RemoteEvent } from "./cuelightApp";

type Occurrence = { id: string; media: { kind: string; url?: string } };
type ControlEvent = { type: "control"; revision: string; controlId: string; value: string | boolean | number };
type Registration = { revision: string; controls: unknown };

// Serialize updates across unmounts as well as within an occurrence. A slow
// clear from a previous frame must never wipe the next programme's controls.
interface Writer { busy: boolean; pending?: Registration; active?: string }
const writes = new WeakMap<CuelightApp, Writer>();
async function publish(app: CuelightApp, registration: Registration) {
  // One in-flight write plus one latest snapshot, even for a noisy iframe.
  let writer = writes.get(app);
  if (!writer) {
    writer = { busy: false };
    writes.set(app, writer);
  }
  writer.pending = registration;
  if (writer.busy) return;
  writer.busy = true;
  while (writer.pending) {
    const next: Registration = writer.pending;
    writer.pending = undefined;
    // An intermediate registration might have been coalesced or rejected.
    // Clear the last revision the controller actually acknowledged.
    const body = JSON.stringify(next.controls === null && writer.active ? { ...next, revision: writer.active } : next);
    const abort = new AbortController();
    const timeout = window.setTimeout(() => abort.abort(), 8000);
    try {
      const response = await fetch(`${app.api}/app/remote/controls`, {
        method: "POST", headers: { ...app.headers(), "Content-Type": "application/json" },
        body, credentials: "omit", signal: abort.signal, redirect: "error",
      });
      if (response.ok) writer.active = next.controls === null ? undefined : next.revision;
      else console.warn(`Phone controls returned HTTP ${response.status}`);
    } catch {
      console.warn("Could not reach the phone remote");
    } finally {
      window.clearTimeout(timeout);
    }
  }
  writer.busy = false;
}

const reserved = new Set(["Escape", "Backspace", "Guide", "VolumeUp", "VolumeDown", "Mute", "ChannelUp", "ChannelDown"]);
const revision = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, "0")).join("");

// Transfer the port only to the tuned frame at its declared origin. Navigating
// the frame creates a new channel; previews and siblings never receive one.
export function useControlBridge(app: CuelightApp | undefined, occurrence: Occurrence) {
  const frame = useRef<HTMLIFrameElement>(null);
  const channel = useRef<MessagePort | null>(null);
  const current = useRef<(Registration & { child: string }) | null>(null);
  const url = occurrence.media.kind === "web" ? occurrence.media.url : undefined;
  const disconnect = useCallback(() => {
    channel.current?.close();
    channel.current = null;
    if (app && current.current) void publish(app, { revision: current.current.revision, controls: null });
    current.current = null;
  }, [app]);
  useLayoutEffect(() => {
    if (!app || !url) return;
    const timer = window.setInterval(() => {
      const active = current.current;
      if (active) void publish(app, { revision: active.revision, controls: active.controls });
    }, 25000);
    return () => { window.clearInterval(timer); disconnect(); };
  }, [app, url, occurrence.id, disconnect]);

  const connect = useCallback(() => {
    disconnect();
    const target = frame.current?.contentWindow;
    if (!target || !app || !url) return;
    const { port1, port2 } = new MessageChannel();
    channel.current = port1;
    port1.onmessage = ({ data }) => {
      if (channel.current !== port1 || data?.type !== "controls" || typeof data.revision !== "string" || !/^[\w-]{16,64}$/.test(data.revision)) return;
      // Reject non-JSON structured clones and oversized messages before queuing.
      let controls: unknown;
      try {
        const body = JSON.stringify(data.controls);
        if (!body || body.length > 16384) return;
        controls = JSON.parse(body);
      } catch { return; }
      if (controls === null && data.revision !== current.current?.child) return;
      const next = { revision: controls === null ? current.current!.revision : revision(), controls };
      current.current = controls ? { ...next, child: data.revision } : null;
      void publish(app, next);
    };
    target.postMessage({ type: "cuelight:connect", version: 1 }, new URL(url).origin, [port2]);
  }, [app, url, disconnect]);

  const forward = useCallback((event: RemoteEvent | ControlEvent) => {
    const active = current.current;
    if (!channel.current || !active) return false;
    if (event.type === "key" && (reserved.has(event.key ?? "") || event.key?.startsWith("ChannelNumber:"))) return false;
    if (event.type === "control" && event.revision !== active.revision) return true;
    channel.current.postMessage({ type: "input", event: event.type === "control" ? { ...event, revision: active.child } : event });
    return true;
  }, []);
  return { frame, connect, forward };
}
