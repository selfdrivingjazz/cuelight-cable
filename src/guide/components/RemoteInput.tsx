import * as React from "react";
import QRCode from "qrcode";
import { AppAuthError, type CuelightApp, type RemoteDescriptor, type RemoteEvent } from "../cuelightApp";

function delay(milliseconds: number): Promise<void> {
  return new Promise(resolve => window.setTimeout(resolve, milliseconds));
}

export function RemoteQRCode({ url }: { url: string }) {
  const [source, setSource] = React.useState("");
  React.useEffect(() => {
    let active = true;
    void QRCode.toDataURL(url, { width: 220, margin: 1, color: { dark: "#07152e", light: "#f4fbff" } }).then((value) => { if (active) setSource(value); });
    return () => { active = false; };
  }, [url]);
  return source ? <aside className="qr-card"><img src={source} alt="Phone remote" /></aside> : null;
}

function phoneTune(event: RemoteEvent) {
  return event.type === "key" && (event.key === "ChannelUp" || event.key === "ChannelDown" ||
    event.key === "Guide" || event.key?.startsWith("ChannelNumber:"));
}

/**
 * Long-polls the screen's remote events through the Cuelight app API. The
 * first poll only learns the current sequence so stale presses are not
 * replayed. When a phone-remote session is active the page carries its
 * descriptor, which `onRemote` receives (for the QR code).
 */
export function useRemoteInput(app: CuelightApp | undefined, onEvent: (event: RemoteEvent) => void, onRemote?: (remote: RemoteDescriptor) => void, onAuthError?: (error: AppAuthError) => void) {
  const handlers = React.useRef({ onEvent, onRemote, onAuthError });
  React.useEffect(() => { handlers.current = { onEvent, onRemote, onAuthError }; }, [onEvent, onRemote, onAuthError]);
  React.useEffect(() => {
    if (!app) return;
    const controller = new AbortController();
    let after = 0;
    let initialized = false;
    let remoteURL: string | undefined;
    const poll = async () => {
      pages: while (!controller.signal.aborted) {
        try {
          const page = await app.remoteEvents(after, initialized ? 25 : 0, controller.signal);
          if (page.remote?.url && page.remote.url !== remoteURL) {
            remoteURL = page.remote.url;
            handlers.current.onRemote?.(page.remote);
          }
          if (!initialized) {
            after = page.next;
            initialized = true;
            continue;
          }
          // Each accepted phone tune owns one revision. Preserve *all* of
          // the consecutive steps ending at this snapshot; a gap means
          // another source superseded the earlier part of the batch.
          const { events, choiceRevision } = page;
          let first = events.length;
          if (choiceRevision !== undefined) {
            let revision = choiceRevision;
            for (let i = events.length - 1; i >= 0; i--) {
              const event = events[i]!;
              if (!phoneTune(event)) continue;
              if (event.choiceRevision !== revision) break;
              first = i;
              revision--;
            }
          }
          for (const [i, event] of events.entries()) {
            if (controller.signal.aborted) return;
            const tune = phoneTune(event);
            // A playback report may see a later choice during the 75 ms
            // gap. Re-poll from the last consumed key so the locked event
            // snapshot distinguishes a third tap from an external choice.
            if (tune && i >= first && app.choiceRevision !== choiceRevision) continue pages;
            after = event.sequence;
            if (event.type === "key" && app.choiceRevision !== undefined) {
              if (tune && i < first) continue;
              if ((event.key === "Enter" || event.key === "Escape" || event.key === "Backspace") &&
                  event.choiceRevision !== app.choiceRevision) continue;
            }
            handlers.current.onEvent(event);
            await delay(75);
          }
          after = page.next;
        } catch (error) {
          if (error instanceof AppAuthError) {
            handlers.current.onAuthError?.(error);
            return;
          }
          if (!controller.signal.aborted) await delay(1_000);
        }
      }
    };
    void poll();
    return () => controller.abort();
  }, [app]);
}

type RemoteKey = NonNullable<RemoteEvent["key"]>;
const keyboardKeys: Partial<Record<string, RemoteKey>> = {
  ArrowUp: "ArrowUp",
  ArrowDown: "ArrowDown",
  ArrowLeft: "ArrowLeft",
  ArrowRight: "ArrowRight",
  Enter: "Enter",
  Escape: "Escape",
  Backspace: "Backspace",
  PageUp: "ChannelUp",
  PageDown: "ChannelDown",
  g: "Guide",
  G: "Guide",
  i: "Info",
  I: "Info",
  Info: "Info",
  m: "Mute",
  M: "Mute",
  "+": "VolumeUp",
  "=": "VolumeUp",
  "-": "VolumeDown",
};

/**
 * Keyboard stand-in for the remote (local testing): arrows/Enter/Escape,
 * PageUp/PageDown for channel up/down, G for the guide, M and +/- for audio,
 * and typed digits for a channel number (committed after a short pause).
 */
export function useKeyboardRemote(app: CuelightApp | undefined, onEvent: (event: RemoteEvent) => void) {
  const handler = React.useRef(onEvent);
  const entry = React.useRef<{ digits: string; revision?: number; timer: number } | undefined>(undefined);
  const cancelDigits = React.useCallback(() => {
    if (!entry.current) return;
    window.clearTimeout(entry.current.timer);
    entry.current = undefined;
  }, []);
  React.useEffect(() => { handler.current = onEvent; }, [onEvent]);
  React.useEffect(() => {
    let sequence = 0;
    const emit = (key: RemoteKey, choiceRevision?: number) => handler.current({ sequence: --sequence, type: "key", key, choiceRevision });
    const tuneNumber = () => {
      const pending = entry.current;
      cancelDigits();
      if (!pending || pending.revision !== app?.choiceRevision) return;
      emit(`ChannelNumber:${Number(pending.digits)}`, pending.revision);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      if (/^[0-9]$/.test(event.key)) {
        event.preventDefault();
        // A number is one choice, starting at its first digit, not when
        // Enter or the debounce timer happens to commit it.
        const pending = entry.current ?? { digits: "", revision: app?.choiceRevision };
        cancelDigits();
        entry.current = { digits: `${pending.digits}${event.key}`.slice(-3), revision: pending.revision,
          timer: window.setTimeout(tuneNumber, 900) };
        return;
      }
      const key = keyboardKeys[event.key];
      if (!key) return;
      event.preventDefault();
      if (entry.current && key === "Enter") return tuneNumber();
      cancelDigits();
      emit(key);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      cancelDigits();
    };
  }, [app, cancelDigits]);
  return cancelDigits;
}
