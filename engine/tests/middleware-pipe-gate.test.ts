// Gate from docs/open-questions.md, item 2: the action pipeline may only be built on a
// middleware-pipe that fails loudly. If either test fails, stop and reopen that item.
import { expect, test } from "bun:test";
import { composeGenStack, composeStack, MiddlewareChainEndError } from "@mt3o/middleware-pipe";
import type { GenMiddleware, Middleware } from "@mt3o/middleware-pipe";

test("reaching the end of the chain rejects instead of returning {}", async () => {
  const passThrough: Middleware<number, number, number, number> = async (input, next) => next(input);
  const run = composeStack<number, number>([passThrough]);
  await expect(run(1)).rejects.toBeInstanceOf(MiddlewareChainEndError);
});

test("composeGenStack does not lose an error thrown by an inner layer", async () => {
  const outer: GenMiddleware<number, number, number, number> = async (details, next, resolve) => {
    next(details, (r) => resolve(r)); // deliberately not awaited
  };
  const inner: GenMiddleware<number, never, never, number> = async () => {
    throw new Error("inner layer failed");
  };
  const run = composeGenStack<number, number>([outer, inner]);
  await expect(run(1)).rejects.toThrow("inner layer failed");
});

test("composeGenStack rejects when the last layer calls next()", async () => {
  const only: GenMiddleware<number, number, number, number> = async (details, next, resolve) => {
    next(details, (r) => resolve(r));
  };
  const run = composeGenStack<number, number>([only]);
  await expect(run(1)).rejects.toBeInstanceOf(MiddlewareChainEndError);
});
