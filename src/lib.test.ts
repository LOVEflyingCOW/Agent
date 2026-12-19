import { describe, expect, it, vi } from "vitest";
import { ApiClientError } from "./api-client-error";
import { streamSse } from "./lib";

describe("streamSse", () => {
  it("extracts structured API failures before reading a stream", async () => {
    const response = new Response(
      JSON.stringify({
        error: {
          code: "vision_model_required",
          message: "Choose a vision-capable model.",
          details: { imageCount: 1 },
        },
        requestId: "request-api-error",
      }),
      {
        status: 415,
        headers: {
          "Content-Type": "application/json",
          "X-Request-Id": "request-header",
        },
      },
    );

    const failure = streamSse(response, vi.fn());

    await expect(failure).rejects.toBeInstanceOf(ApiClientError);
    await expect(failure).rejects.toMatchObject({
      message: "Choose a vision-capable model.",
      status: 415,
      code: "vision_model_required",
      details: { imageCount: 1 },
      requestId: "request-api-error",
    });
  });

  it("preserves plain-text API failures and the response request id", async () => {
    const response = new Response("upstream unavailable", {
      status: 503,
      headers: { "X-Request-Id": "request-plain-text" },
    });

    await expect(streamSse(response, vi.fn())).rejects.toMatchObject({
      message: "upstream unavailable",
      status: 503,
      code: "request_failed",
      requestId: "request-plain-text",
    });
  });

  it("reassembles fragmented SSE and multibyte UTF-8 characters", async () => {
    const encoded = new TextEncoder().encode(
      'event: token\ndata: {"text":"café 你好"}\n\nevent: done\ndata: {"status":"completed"}\n\n',
    );
    const multibyteOffset = encoded.findIndex(
      (value, index) =>
        value === 0xe4 && encoded[index + 1] === 0xbd,
    );
    const first = encoded.slice(0, multibyteOffset + 1);
    const second = encoded.slice(multibyteOffset + 1, multibyteOffset + 2);
    const third = encoded.slice(multibyteOffset + 2);
    const response = streamResponse([first, second, third]);
    const events: Array<[string, Record<string, unknown>]> = [];

    await streamSse(response, (event, data) => events.push([event, data]));

    expect(events).toEqual([
      ["token", { text: "café 你好" }],
      ["done", { status: "completed" }],
    ]);
  });

  it("flushes an unterminated final event and ignores the DONE sentinel", async () => {
    const response = streamResponse([
      new TextEncoder().encode(
        'event: token\ndata: {"text":"last"}\n\nevent: ignored\ndata: [DONE]\n\nevent: done\ndata: {"status":"completed"}',
      ),
    ]);
    const onEvent = vi.fn();

    await streamSse(response, onEvent);

    expect(onEvent.mock.calls).toEqual([
      ["token", { text: "last" }],
      ["done", { status: "completed" }],
    ]);
  });

  it("cancels the reader when an event callback throws", async () => {
    let cancelled = false;
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              'event: token\ndata: {"text":"first"}\n\n',
            ),
          );
        },
        cancel() {
          cancelled = true;
        },
      }),
    );

    await expect(
      streamSse(response, () => {
        throw new Error("consumer failed");
      }),
    ).rejects.toThrow("consumer failed");
    expect(cancelled).toBe(true);
  });
});

function streamResponse(chunks: Uint8Array[]): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    }),
    {
      status: 200,
      headers: { "Content-Type": "text/event-stream; charset=utf-8" },
    },
  );
}
