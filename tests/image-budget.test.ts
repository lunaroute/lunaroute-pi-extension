import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, test } from "vitest";
import {
  LUNAROUTE_FALLBACK_IMAGE_MAX_PER_REQUEST,
  capImagesPerRequest,
  registerImageBudget,
} from "../src/image-budget.js";
import { LUNAROUTE_PROVIDER } from "../src/lunaroute.js";

type Block = { type: string; text?: string; data?: string; mimeType?: string };
type TestMessage = { role: string; content: Block[] | string };

const image = (): Block => ({ type: "image", data: "aGk=", mimeType: "image/png" });
const text = (value: string): Block => ({ type: "text", text: value });

function userWithBlocks(content: Block[]): TestMessage {
  return { role: "user", content };
}

function imageBlocks(message: TestMessage): Block[] {
  return Array.isArray(message.content) ? message.content.filter((b) => b.type === "image") : [];
}

function fakePi() {
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const pi = {
    on(name: string, handler: (event: unknown, ctx: unknown) => unknown) {
      handlers.set(name, handler);
    },
  } as unknown as ExtensionAPI;
  return { pi, handlers };
}

describe("capImagesPerRequest", () => {
  test("drops the oldest images and keeps the newest N across messages", () => {
    const messages = [userWithBlocks([image()]), userWithBlocks([image()]), userWithBlocks([image()])];
    const result = capImagesPerRequest(messages, 2);
    expect(result).toBeDefined();
    const content = result![0].content as Block[];
    expect(content).toHaveLength(1);
    expect(content[0].type).toBe("text");
    expect(content[0].text).toMatch(/Image omitted/);
    expect(imageBlocks(result![1])).toHaveLength(1);
    expect(imageBlocks(result![2])).toHaveLength(1);
  });

  test("walks within a message so the newest images in it win", () => {
    const messages = [userWithBlocks([image(), text("middle"), image()])];
    const result = capImagesPerRequest(messages, 1)!;
    const content = result[0].content as Block[];
    expect(content[0].type).toBe("text");
    expect(content[1]).toEqual(text("middle"));
    expect(content[2].type).toBe("image");
  });

  test("returns undefined when the request is under the limit", () => {
    const messages = [userWithBlocks([image()]), userWithBlocks([image()])];
    expect(capImagesPerRequest(messages, 2)).toBeUndefined();
    expect(capImagesPerRequest(messages, LUNAROUTE_FALLBACK_IMAGE_MAX_PER_REQUEST)).toBeUndefined();
  });

  test("leaves messages with string content untouched", () => {
    const plain: TestMessage = { role: "user", content: "just text" };
    const messages = [plain, userWithBlocks([image()]), userWithBlocks([image()])];
    const result = capImagesPerRequest(messages, 1)!;
    expect(result[0]).toBe(plain);
    expect(result[1].content).toEqual([expect.objectContaining({ type: "text" })]);
  });

  test("dedupes consecutive identical placeholder blocks within one message", () => {
    const messages = [userWithBlocks([image(), image(), image()])];
    const result = capImagesPerRequest(messages, 1)!;
    const content = result[0].content as Block[];
    expect(content.map((b) => b.type)).toEqual(["text", "image"]);
    expect(content[0].text).toMatch(/Image omitted/);
  });

  test("placeholder text states the applied limit", () => {
    const messages = [userWithBlocks([image()]), userWithBlocks([image()])];
    const result = capImagesPerRequest(messages, 1)!;
    const placeholder = (result[0].content as Block[])[0].text!;
    expect(placeholder).toContain("1 image per request");
  });

  test("does not mutate the message history objects", () => {
    const messages = [userWithBlocks([image()]), userWithBlocks([image()])];
    const snapshot = JSON.parse(JSON.stringify(messages));
    const result = capImagesPerRequest(messages, 1)!;
    expect(messages).toEqual(snapshot);
    // Changed messages are new objects; untouched ones keep their identity.
    expect(result[0]).not.toBe(messages[0]);
    expect(result[1]).toBe(messages[1]);
  });
});

describe("registerImageBudget", () => {
  test("returns updated messages for a lunaroute model", () => {
    const { pi, handlers } = fakePi();
    registerImageBudget(pi);
    const messages = [userWithBlocks([image()]), userWithBlocks(Array.from({ length: 16 }, image))];
    const result = handlers.get("context")?.({ type: "context", messages }, { model: { provider: LUNAROUTE_PROVIDER } }) as
      | { messages?: TestMessage[] }
      | undefined;
    expect(result?.messages?.[0].content).toEqual([expect.objectContaining({ type: "text" })]);
    expect(result?.messages?.[1]).toBe(messages[1]);
  });

  test("ignores a model from another provider", () => {
    const { pi, handlers } = fakePi();
    registerImageBudget(pi);
    const messages = [userWithBlocks([image()]), userWithBlocks([image()])];
    const result = handlers.get("context")?.(
      { type: "context", messages },
      { model: { provider: "anthropic", inputLimits: { images: { maxPerRequest: 1 } } } },
    );
    expect(result).toBeUndefined();
  });

  test("returns undefined when nothing is dropped", () => {
    const { pi, handlers } = fakePi();
    registerImageBudget(pi);
    const messages = [userWithBlocks([image()])];
    const result = handlers.get("context")?.(
      { type: "context", messages },
      { model: { provider: LUNAROUTE_PROVIDER, inputLimits: { images: { maxPerRequest: 4 } } } },
    );
    expect(result).toBeUndefined();
  });

  test("uses the gateway limit of 16 when the model carries no inputLimits", () => {
    const { pi, handlers } = fakePi();
    registerImageBudget(pi);
    const messages = Array.from({ length: 17 }, () => userWithBlocks([image()]));
    const result = handlers.get("context")?.(
      { type: "context", messages },
      { model: { provider: LUNAROUTE_PROVIDER } },
    ) as { messages?: TestMessage[] } | undefined;
    expect(result?.messages).toBeDefined();
    expect(result!.messages!.flatMap(imageBlocks)).toHaveLength(16);
    expect((result!.messages![0].content as Block[])[0].type).toBe("text");
  });

  test("uses the model's inputLimits.images.maxPerRequest when the catalog states one", () => {
    const { pi, handlers } = fakePi();
    registerImageBudget(pi);
    const messages = [userWithBlocks([image()]), userWithBlocks([image()]), userWithBlocks([image()])];
    const result = handlers.get("context")?.(
      { type: "context", messages },
      { model: { provider: LUNAROUTE_PROVIDER, inputLimits: { images: { maxPerRequest: 2 } } } },
    ) as { messages?: TestMessage[] } | undefined;
    expect(result?.messages).toBeDefined();
    expect(result!.messages!.flatMap(imageBlocks)).toHaveLength(2);
    expect((result!.messages![0].content as Block[])[0].type).toBe("text");
  });
});
