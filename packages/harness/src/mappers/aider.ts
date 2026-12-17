/**
 * Aider (`aider --no-pretty --stream`) plain-text stdout → normalized events.
 * Formats: aider v0.86 source, aider/coders/base_coder.py (banner ~209, usage report ~2023,
 * "Applied edit to" ~2334) and aider/exceptions.py. Aider prints no JSON and no terminal record.
 */

import {
  type HarnessError,
  type HarnessEventBody,
  harnessError,
  type Usage,
  ZERO_USAGE,
} from "../events.ts";
import type { MappedRecord, ProtocolMapper, Terminal } from "../turn.ts";
import { sessionStream } from "./session-stream.ts";
import { opt } from "./util.ts";

export interface AiderMapperOptions {
  readonly sessionId?: string;
}

const TOKENS =
  /^Tokens: (\S+) sent(?:, (\S+) cache write)?(?:, (\S+) cache hit)?, (\S+) received\.(?: (.*))?$/;
const COST = /^Cost: \$(\d+(?:\.\d+)?) message, \$(\d+(?:\.\d+)?) session/;
// The error text can follow a partial answer on one line, and spans lines.
const ERROR_AT =
  /litellm\.(?:\w+Error|Timeout):|^The API provider |^Permission was denied|^Traceback \(most recent|^Model \S+ has hit a token limit!/;
const AUTH =
  /AuthenticationError|PermissionDeniedError|not able to authenticate|Permission was denied/;
const RATE = /RateLimitError|rate limited you/;
// Trying the same turn again would fail the same way.
const PERMANENT = /^Traceback|BadRequestError|NotFoundError|ContextWindow|token limit/;

/** `950`, `2.3k` and `12k`, as aider's format_tokens prints them. */
function count(text: string | undefined): number {
  const m = /^(\d+(?:\.\d+)?)(k?)$/.exec(text ?? "");
  return m ? Math.round(Number(m[1]) * (m[2] ? 1000 : 1)) : 0;
}

export function createAiderMapper(options: AiderMapperOptions = {}): ProtocolMapper {
  const stream = sessionStream();
  let started = false;
  let banner = false;
  let blanks = 0;
  let edits = 0;
  let usage: Usage | undefined;
  let sessionCost: number | undefined;
  // How the last model call ended. Aider also prints text after a usage report (the paths it edits).
  let last: "tokens" | "error" | undefined;
  let error: HarnessError | undefined;
  let result: string | undefined;
  let gaveUp = false;
  let inError = false;

  // Text: blank lines inside a message stay; leading and trailing ones are dropped.
  function append(line: string): HarnessEventBody[] {
    const lead = stream.pending() ? "\n".repeat(blanks + 1) : "";
    blanks = 0;
    return stream.append("text", lead + line);
  }

  function terminal(): Terminal {
    const cost =
      sessionCost === undefined ? {} : { cost: { usd: sessionCost, source: "reported" as const } };
    if (last === "tokens" && !gaveUp) {
      return { status: "completed", ...opt("usage", usage), ...cost, ...opt("result", result) };
    }
    return {
      status: "failed",
      ...opt("usage", usage),
      ...cost,
      error: gaveUp
        ? harnessError("harness_error", "aider stopped after three reflections")
        : (error ?? harnessError("harness_error", "aider exited without finishing a model call")),
    };
  }

  function tokens(m: RegExpExecArray): HarnessEventBody[] {
    const sent = count(m[1]);
    const cacheWriteTokens = Math.min(count(m[2]), sent);
    const cacheReadTokens = Math.min(count(m[3]), sent - cacheWriteTokens);
    const prev = usage ?? ZERO_USAGE;
    usage = {
      ...prev,
      inputTokens: prev.inputTokens + sent,
      outputTokens: prev.outputTokens + count(m[4]),
      cacheReadTokens: prev.cacheReadTokens + cacheReadTokens,
      cacheWriteTokens: prev.cacheWriteTokens + cacheWriteTokens,
    };
    last = "tokens";
    gaveUp = false;
    error = undefined;
    inError = false;
    blanks = 0;
    const events = stream.flush();
    // ponytail: after a malformed edit the next result can start with aider's own error text;
    // the output has no marker to split them on.
    result = stream.result();
    return events;
  }

  return {
    map: () => ({ known: false, events: [] }),
    mapLine(line): MappedRecord {
      const done = (events: HarnessEventBody[] = []): MappedRecord => ({ known: true, events });
      const aider = /^Aider v(\S+)/.exec(line);
      if (aider && !started) {
        started = banner = true;
        return done([
          {
            type: "session.started",
            sessionId: options.sessionId ?? "aider",
            ...(aider[1] ? { harnessVersion: aider[1] } : {}),
          },
        ]);
      }
      const at = ERROR_AT.exec(line);
      if (at) {
        const head = line.slice(0, at.index);
        const text = head.trim() ? append(head) : [];
        const rest = line.slice(at.index);
        const code = AUTH.test(rest) ? "auth_failed" : RATE.test(rest) ? "rate_limited" : undefined;
        if (!error || (code && code !== error.code))
          error = harnessError(
            code ?? (rest.startsWith("Traceback") ? "harness_error" : "api_error"),
            rest.slice(0, 500),
            { retryable: code !== "auth_failed" && !PERMANENT.test(rest) },
          );
        last = "error";
        gaveUp = false;
        inError = true;
        return done(text);
      }
      // Before its banner aider prints advice, such as how to set the git user name.
      if (!started) return done();
      if (banner) {
        if (line.trim() === "") banner = false;
        return done();
      }
      if (/^Retrying in [\d.]+ seconds/.test(line)) {
        inError = false;
        // The retry answers from the start, so a partial answer is its own message.
        return done(stream.flush());
      }
      const cost = COST.exec(line);
      if (cost) {
        const n = Number(cost[2]);
        if (Number.isFinite(n)) sessionCost = n;
        return done();
      }
      const usageLine = TOKENS.exec(line);
      if (usageLine) {
        const reported = COST.exec(usageLine[5] ?? "");
        const n = Number(reported?.[2]);
        if (Number.isFinite(n)) sessionCost = n;
        return done(tokens(usageLine));
      }
      if (line.startsWith("Applied edit to ")) {
        const callId = `edit_${++edits}`;
        const path = line.slice("Applied edit to ".length).trim();
        return done([
          ...stream.start(callId, "edit", "file_change", { file_path: path }),
          ...stream.finish(callId, false, ""),
        ]);
      }
      if (line.startsWith("Only 3 reflections allowed, stopping.")) {
        // The model's answer can contain this line too, so it never ends the turn itself. A later
        // usage report clears it; one that stays last is the real stop, and the exit reports it.
        gaveUp = true;
        return done(inError ? [] : append(line));
      }
      if (line.trim() === "") {
        blanks += 1;
        inError = false;
        return done();
      }
      if (inError) return done();
      // After a usage report aider prints a blank line and the path of each file it adds.
      if (last === "tokens" && blanks > 0 && !stream.pending() && /^\S+$/.test(line)) {
        blanks = 0;
        return done();
      }
      return done(append(line));
    },
    end: () => ({ known: true, events: stream.flush(), terminal: terminal() }),
  };
}
