/**
 * A pull request's head on the request (#380): the work item reaches the repository resolver,
 * and a head the resolver returns reaches only a read-only stage.
 */

import type { WorkItem } from "@agentrail/contracts";
import { expect, it } from "vitest";
import type { FactoryDocument } from "../src/index.ts";
import { setup } from "./fixture.ts";

const HEAD = { ref: "refs/pull/7/head", sha: "b".repeat(40) };

const flow = (permissions: "read_only" | "workspace_write"): FactoryDocument => ({
  file: ".factory/workflows/inspect.yaml",
  data: {
    apiVersion: "factory/v1beta1",
    kind: "WorkflowTemplate",
    metadata: { name: "acme.inspect", version: 1 },
    spec: {
      artifacts:
        permissions === "read_only"
          ? { notes: { type: "text/notes" } }
          : { change: { type: "git/change" } },
      stages: [
        {
          id: "inspect",
          kind: "agent",
          agent: "implementer",
          permissions,
          outputs: [permissions === "read_only" ? "notes" : "change"],
        },
      ],
    },
  },
});

async function run(permissions: "read_only" | "workspace_write") {
  const seen: (WorkItem | undefined)[] = [];
  const t = await setup({
    docs: [flow(permissions)],
    scheduler: {
      resolveRepo: async (slug, _signal, workItem) => {
        seen.push(workItem);
        return {
          ok: true,
          value: {
            cloneUrl: `https://github.example/${slug}.git`,
            baseRef: "main",
            baseSha: "a".repeat(40),
            head: HEAD,
          },
        };
      },
    },
  });
  const runId = await t.submit({ workflow: "acme.inspect" });
  await t.drain();
  return { t, runId, seen };
}

it("passes the work item to the resolver and puts the head on a read-only stage's request", async () => {
  const { t, seen } = await run("read_only");
  expect(seen[0]?.repo).toBe("acme/app");
  expect(t.executor.requests[0]?.repo.head).toEqual(HEAD);
});

it("refuses a head for a workspace_write stage with pull_request_head_read_only", async () => {
  const { t, runId } = await run("workspace_write");
  expect(t.executor.requests).toHaveLength(0);
  const events = await t.events(runId);
  const completed = events.filter((e) => e.type === "stage.completed");
  expect(completed.map((e) => e.payload)).toMatchObject([
    { error: { code: "pull_request_head_read_only" } },
  ]);
  // Not retryable: one attempt, no retry scheduled.
  expect(events.filter((e) => e.type === "stage.retry_scheduled")).toEqual([]);
  expect(events.filter((e) => e.type === "lease.granted")).toHaveLength(1);
});

it("does not retry a request the resolver says can't be built (retryable: false)", async () => {
  const t = await setup({
    docs: [flow("read_only")],
    scheduler: {
      resolveRepo: async () => ({
        ok: false,
        error: { code: "pull_request_invalid", message: "bad params", retryable: false },
      }),
    },
  });
  const runId = await t.submit({ workflow: "acme.inspect" });
  await t.drain();
  const events = await t.events(runId);
  expect(events.filter((e) => e.type === "stage.completed").map((e) => e.payload)).toMatchObject([
    { error: { code: "pull_request_invalid" } },
  ]);
  expect(events.filter((e) => e.type === "stage.retry_scheduled")).toEqual([]);
  expect(events.filter((e) => e.type === "lease.granted")).toHaveLength(1);
});
