import assert from "node:assert/strict";
import test from "node:test";
import { registerCompletionBoundary } from "../src/omniroute/completion-hook.js";

const setup = async (providerID = "omniroute") => {
  let callback: (input: any) => void = () => {
    throw new Error("not registered");
  };
  await registerCompletionBoundary(
    {
      hook: async (name: string, cb: typeof callback, options: unknown) => {
        assert.equal(name, "http.response");
        assert.deepEqual(options, { providerID });
        callback = cb;
      },
    },
    providerID,
    () => assert.fail("registration failed"),
  );
  return callback;
};

const frame = (delta: unknown, finish_reason: unknown = null) =>
  `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
const body = frame({ content: "go-plus café" }) + frame({}, "stop") + frame({ content: "go-plus" });
const expected = frame({ content: "go-plus café" }) + frame({}, "stop") + frame({});
const input = (
  response: Response,
  providerID = "omniroute",
  id = "opencode-go/beam-free",
  kind = "primary",
) => ({ model: { providerID, id }, response, kind });
const sse = (value: string) =>
  new Response(value, { headers: { "content-type": "text/event-stream" } });

test("HTTP hook fixes primary and title responses with split UTF-8 and corrected headers", async () => {
  const cb = await setup();
  for (const kind of ["primary", "title"]) {
    const bytes = new TextEncoder().encode(body);
    const stream = new ReadableStream({
      start(controller) {
        for (const byte of bytes) controller.enqueue(new Uint8Array([byte]));
        controller.close();
      },
    });
    const event = input(
      new Response(stream, {
        status: 201,
        statusText: "Created",
        headers: {
          "content-type": "TEXT/EVENT-STREAM",
          "content-length": "999",
          "content-encoding": "gzip",
          "transfer-encoding": "chunked",
          "x-test": "kept",
        },
      }),
      "omniroute",
      "opencode-go/beam-free",
      kind,
    );
    cb(event);
    assert.equal(await event.response.text(), expected);
    assert.equal(event.response.status, 201);
    assert.equal(event.response.statusText, "Created");
    for (const h of ["content-length", "content-encoding", "transfer-encoding"]) {
      assert.equal(event.response.headers.has(h), false);
    }
    assert.equal(event.response.headers.get("x-test"), "kept");
  }
});

test("filters the exact usage_evidence corruption sequence on every OmniRoute route", async () => {
  const cb = await setup();
  const content = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Hello." } }] })}\n\n`;
  const finish = `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`;
  const usage = `data: ${JSON.stringify({
    choices: [],
    usage: {
      prompt_tokens: 359,
      completion_tokens: 38,
      total_tokens: 397,
      usage_evidence: {
        input: { source: "" },
        output: { source: "" },
        cacheRead: { source: "" },
        cacheCreation: { source: "" },
      },
    },
  })}\n\n`;
  const late = `data: ${JSON.stringify({
    choices: [{ index: 0, delta: { content: "reportedreportedreportedunknown" } }],
  })}\n\n`;
  const expectedLate = `data: ${JSON.stringify({ choices: [{ index: 0, delta: {} }] })}\n\n`;
  const done = "data: [DONE]\n\n";
  const corrupted = content + finish + usage + late + done;
  const fixed = content + finish + usage + expectedLate + done;
  for (const id of ["cc/a", "opencode-go/beam-free", "combo/mix", "openai/gpt-4"]) {
    for (const kind of ["primary", "title"]) {
      const event = input(sse(corrupted), "omniroute", id, kind);
      cb(event);
      assert.equal(await event.response.text(), fixed, `${id}: ${kind}`);
    }
  }
});

test("preserves unrelated providers, non-SSE, missing types and bodyless responses", async () => {
  const cb = await setup();
  const jsonBody = JSON.stringify({
    choices: [{ index: 0, delta: { content: "Hello." }, finish_reason: "stop" }],
    usage: { usage_evidence: { input: { source: "" } } },
  });
  const json = new Response(jsonBody, { headers: { "content-type": "application/json" } });
  const sseBody = () => new Response(body, { headers: { "content-type": "text/event-stream" } });
  for (const event of [
    input(sseBody(), "other"),
    input(sseBody(), "9router", "opencode-go/beam-free"),
    input(sseBody(), "other", "openai/gpt-4"),
    input(json),
    input(new Response(body)),
    input(new Response(body, { headers: { "content-type": "application/json" } })),
    input(new Response(null, { status: 204 })),
  ]) {
    const original = event.response;
    cb(event);
    assert.equal(event.response, original);
  }
  assert.equal(await json.text(), jsonBody);
});

test("custom provider identity is respected; state is fresh for every request", async () => {
  const cb = await setup("custom");
  const a = input(sse(body), "custom", "cc/a");
  cb(a);
  assert.equal(await a.response.text(), expected);
  const partial = frame({ content: "go-plus" }).trimEnd();
  const b = input(sse(partial), "custom", "cc/b");
  cb(b);
  assert.equal(await b.response.text(), partial);
  const empty = input(sse(""), "custom", "cc/c");
  cb(empty);
  assert.equal(await empty.response.text(), "");
});

test("streams complete events incrementally without buffering the whole response", async () => {
  const cb = await setup();
  const chunks = [frame({ content: "Hello." }), frame({}, "stop") + frame({ content: "late" })];
  let index = 0;
  const source = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[index];
      index += 1;
      if (chunk === undefined) {
        controller.close();
        return;
      }
      controller.enqueue(new TextEncoder().encode(chunk));
    },
  });
  const event = input(new Response(source, { headers: { "content-type": "text/event-stream" } }));
  cb(event);
  const reader = event.response.body!.getReader();
  const decoder = new TextDecoder();
  const first = await reader.read();
  if (first.done) throw new Error("expected the first event before the response ended");
  let text = decoder.decode(first.value, { stream: true });
  assert.match(text, /Hello\./u);
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    text += decoder.decode(next.value, { stream: true });
  }
  text += decoder.decode();
  assert.equal(text, frame({ content: "Hello." }) + frame({}, "stop") + frame({}));
});

test("propagates stream errors and consumer cancellation", async () => {
  const cb = await setup();
  const failure = new Error("synthetic read failure");
  const broken = input(
    new Response(
      new ReadableStream({
        start(c) {
          c.error(failure);
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    ),
  );
  cb(broken);
  await assert.rejects(broken.response.text(), /synthetic read failure/);
  let cancelled: unknown;
  const event = input(
    new Response(
      new ReadableStream({
        cancel(reason) {
          cancelled = reason;
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    ),
  );
  cb(event);
  await event.response.body!.cancel("consumer stopped");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(cancelled, "consumer stopped");
});

test("malformed hook inputs are ignored without throwing", async () => {
  const cb = await setup();
  for (const value of [
    null,
    undefined,
    1,
    {},
    { model: null },
    { model: 1 },
    { model: { providerID: "omniroute" } },
    { model: { providerID: "omniroute" }, response: "not a response" },
    { model: { providerID: "omniroute" }, response: new Response(null, { status: 204 }) },
  ]) {
    assert.doesNotThrow(() => cb(value));
  }
});

test("response interception failures are swallowed without replacing the response", async () => {
  const cb = await setup();
  const response = new Response(body, {
    headers: { "content-type": "text/event-stream" },
  });
  Object.defineProperty(response, "headers", {
    get() {
      throw new Error("headers unavailable");
    },
  });
  const event = input(response);
  assert.doesNotThrow(() => cb(event));
  assert.equal(event.response, response);
});

test("missing hooks are harmless and failed registration warns without exception details", async () => {
  const warnings: string[] = [];
  for (const session of [undefined, null, 1, {}, { hook: 1 }]) {
    await registerCompletionBoundary(session, "omniroute", (s) => warnings.push(s));
  }
  assert.equal(warnings.length, 0);
  await registerCompletionBoundary(
    {
      hook: async () => {
        throw new Error("secret");
      },
    },
    "omniroute",
    (s) => warnings.push(s),
  );
  assert.deepEqual(warnings, [
    "opencode-9router-v2: omniroute completion boundary unavailable; continuing",
  ]);
});

test("completion boundary covers every OmniRoute model for assistant and title requests", async () => {
  const cb = await setup();
  for (const id of [
    "opencode-go/beam-free",
    "opencode-go/deepseek-v4.1-flash",
    "cc/a",
    "mix",
    "auto",
    "future-model",
  ]) {
    for (const kind of ["primary", "title"]) {
      const event = input(sse(body), "omniroute", id, kind);
      cb(event);
      assert.equal(await event.response.text(), expected, `${id}: ${kind}`);
    }
  }
});

test("remaining independent requests do not share completion state", async () => {
  const cb = await setup();
  const streamOf = (parts: readonly string[]): ReadableStream<Uint8Array> => {
    let index = 0;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        const part = parts[index];
        index += 1;
        if (part === undefined) {
          controller.close();
          return;
        }
        controller.enqueue(new TextEncoder().encode(part));
      },
    });
  };
  const a = input(
    new Response(streamOf([frame({}, "stop"), frame({ content: "late-a" })]), {
      headers: { "content-type": "text/event-stream" },
    }),
    "omniroute",
    "cc/a",
  );
  const b = input(
    new Response(
      streamOf([
        frame({ content: "hello" }),
        frame({}, "stop"),
        frame({ content: "late-b" }),
      ]),
      { headers: { "content-type": "text/event-stream" } },
    ),
    "omniroute",
    "cc/b",
  );
  cb(a);
  cb(b);
  const [aText, bText] = await Promise.all([a.response.text(), b.response.text()]);
  assert.equal(aText, frame({}, "stop") + frame({}));
  assert.equal(bText, frame({ content: "hello" }) + frame({}, "stop") + frame({}));
});

test("routes belonging to another provider stay unchanged", async () => {
  const cb = await setup();
  for (const [providerID, id] of [
    ["other", "cc/a"],
    ["9router", "opencode-go/deepseek-v4.1-flash"],
  ]) {
    const event = input(new Response(body, { headers: { "content-type": "text/event-stream" } }), providerID, id);
    const original = event.response;
    cb(event);
    assert.equal(event.response, original);
    assert.equal(await event.response.text(), body);
  }
});
