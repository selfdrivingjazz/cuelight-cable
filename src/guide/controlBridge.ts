import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { CuelightApp, RemoteEvent } from "./cuelightApp";
import type { Occurrence } from "./presentation";
import { classic, type SkinOption } from "../server/shared/manifest";
import { bannerChoices, bannerSchema, type BannerSettings } from "../server/shared/banner";
import { fitChoices, fitSchema, type Fit } from "../server/shared/fit";
import type { GuidePreferences } from "./skins/preferences";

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

const bankSize = 15;

export function guideControls(installed: SkinOption[], skin: string, autoScroll: boolean, banner: BannerSettings["banner"], fit: Fit | undefined, overridden: boolean, bank = 0) {
  // Keep the current choice in every bank. A controlset allows at most
  // sixteen options per select, sixteen widgets total and 16 KiB of JSON.
  const paged = installed.length > 16;
  const choices = paged ? installed.slice(bank * bankSize, (bank + 1) * bankSize) : installed;
  const current = installed.find(item => item.id === skin);
  if (current && !choices.includes(current)) choices.unshift(current);
  const options = choices.map(({ id, name }) => ({ id, label: name }));
  const widgets: unknown[] = [{ id: "skin", label: "Skin", type: "select", value: current?.id ?? classic.id, options }];
  if (paged) widgets.push({ id: "more", type: "button", label: "More skins" });
  widgets.push({ id: "scroll", type: "toggle", label: "Auto-scroll", value: autoScroll });
  widgets.push({ id: "banner", type: "select", label: "Info bar", value: banner, options: bannerChoices });
  widgets.push({ id: "fit", type: "select", label: "Picture background", value: fit ?? "auto", options: [{ id: "auto", label: "Use channel setting" }, ...fitChoices] });
  if (overridden) widgets.push({ id: "reset", type: "button", label: "Use guide defaults" });
  return { version: 1, title: "Cable", widgets };
}

export function guideChange(event: RemoteEvent, active: string | undefined, installed: SkinOption[]) {
  if (!active || event.type !== "control" || event.revision !== active) return;
  const { controlId, value } = event;
  if (controlId === "reset" && value === true) return null;
  if (controlId === "scroll" && typeof value === "boolean") return { autoScroll: value };
  if (controlId === "fit") {
    if (value === "auto") return { fit: undefined };
    const fit = fitSchema.safeParse(value);
    if (fit.success) return { fit: fit.data };
  }
  if (controlId === "banner") {
    const banner = bannerSchema.shape.banner.safeParse(value);
    if (banner.success) return { banner: banner.data };
  }
  if (controlId === "skin" && typeof value === "string" && installed.some(skin => skin.id === value)) return { skin: value };
}

export function useGuideControls(app: CuelightApp | undefined, skin: string, { installed, scroll: { autoScroll }, banner, fit, overridden, update }: GuidePreferences) {
  const active = useRef<Registration | undefined>(undefined);
  const [bank, setBank] = useState(0);
  useLayoutEffect(() => {
    if (!app) return;
    const next = { revision: revision(), controls: guideControls(installed, skin, autoScroll, banner, fit, overridden, bank) };
    active.current = next;
    void publish(app, next);
    const timer = window.setInterval(() => void publish(app, next), 25000);
    return () => window.clearInterval(timer);
  }, [app, installed, skin, autoScroll, banner, fit, overridden, bank]);
  useLayoutEffect(() => () => {
    if (app && active.current) void publish(app, { revision: active.current.revision, controls: null });
    active.current = undefined;
  }, [app]);

  return useCallback((event: RemoteEvent) => {
    if (event.type === "key" && event.key === "Info") {
      const next = installed[(installed.findIndex(option => option.id === skin) + 1) % installed.length];
      if (next) update({ skin: next.id });
      return;
    }
    if (active.current && event.type === "control" && event.revision === active.current.revision && event.controlId === "more" && event.value === true) {
      setBank(current => (current + 1) % Math.ceil(installed.length / bankSize));
      return;
    }
    const change = guideChange(event, active.current?.revision, installed);
    if (change !== undefined) update(change);
  }, [skin, installed, update]);
}

// Transfer the port only to the tuned frame at its declared origin. Navigating
// the frame creates a new channel; previews and siblings never receive one.
export function useControlBridge(app: CuelightApp | undefined, occurrence: Pick<Occurrence, "id" | "media">) {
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
    // A same-site game sandboxed away from the native bridge has an opaque
    // origin. Only the tuned frame receives this input-only port.
    const origin = new URL(url).origin;
    const opaque = origin === location.origin && !frame.current!.sandbox.contains("allow-same-origin");
    target.postMessage({ type: "cuelight:connect", version: 1 }, opaque ? "*" : origin, [port2]);
  }, [app, url, disconnect]);

  const forward = useCallback((event: RemoteEvent) => {
    const active = current.current;
    if (!channel.current || !active) return false;
    if (event.type === "key" && (reserved.has(event.key ?? "") || event.key?.startsWith("ChannelNumber:"))) return false;
    if (event.type === "control" && event.revision !== active.revision) return true;
    channel.current.postMessage({ type: "input", event: event.type === "control" ? { ...event, revision: active.child } : event });
    return true;
  }, []);
  return { frame, connect, forward };
}
