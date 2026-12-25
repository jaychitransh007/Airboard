import type { Page, WebSocketRoute } from "@playwright/test";

const JSON_HEADERS = { "access-control-allow-origin": "*" };

/**
 * Stands in for the API's speech routes, so voice runs in the page exactly as
 * it does in production (microphone, worklet, socket) with a test deciding
 * what was "heard". Create it before opening a board. Without `sockets` the
 * test brings its own.
 */
export async function standInVoice(page: Page, { sockets = true }: { sockets?: boolean } = {}) {
  const voice = new StandInVoice();
  await page.context().route("**/transcription/config", (route) =>
    route.fulfill({
      status: 200,
      headers: JSON_HEADERS,
      json: { available: true, provider: "deepgram", defaultModel: "test-model", allowedModels: ["test-model"], dynamicKeyterms: false },
    }));
  await page.context().route("**/transcription/ticket", (route) =>
    route.request().method() === "OPTIONS"
      ? route.fallback()
      : route.fulfill({ status: 200, headers: JSON_HEADERS, json: { ticket: "ticket" } }));
  if (sockets) await page.context().routeWebSocket(/\/transcription\/ws/, (socket) => voice.accept(socket));
  return voice;
}

export class StandInVoice {
  /** Every stream the page opened, oldest first. */
  readonly streams: WebSocketRoute[] = [];
  /** Sound received so far, in bytes. */
  bytesHeard = 0;
  /** While true, new streams are dropped at once. */
  down = false;
  private turn = 0;

  accept(socket: WebSocketRoute) {
    if (this.down) {
      void socket.close({ code: 1011 });
      return;
    }
    this.streams.push(socket);
    socket.onMessage((message) => {
      if (typeof message !== "string") {
        this.bytesHeard += message.length;
      } else if ((JSON.parse(message) as { type: string }).type === "transcription.start") {
        this.send(socket, { type: "transcription.ready", provider: "deepgram", model: "test-model", sampleRate: 16_000 });
      }
    });
  }

  /** Someone near the microphone says this. */
  say(transcript: string) {
    const socket = this.streams.at(-1);
    if (!socket) throw new Error("No voice stream is open");
    this.turn += 1;
    this.send(socket, { type: "transcription.final", transcript, turnIndex: this.turn });
  }

  /** The same words while they are still being said. */
  hear(transcript: string) {
    const socket = this.streams.at(-1);
    if (!socket) throw new Error("No voice stream is open");
    this.send(socket, { type: "transcription.partial", transcript, turnIndex: this.turn + 1 });
  }

  /** The connection is lost. */
  drop() {
    void this.streams.at(-1)?.close({ code: 1011 });
  }

  private send(socket: WebSocketRoute, message: object) {
    socket.send(JSON.stringify(message));
  }
}
