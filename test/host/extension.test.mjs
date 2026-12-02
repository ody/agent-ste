import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import steExtension from "../../extension.mjs";

/** A minimal stand-in for ExtensionAPI, enough to drive the hooks. */
function mockPi(
  options = () => ({
    sections: { other: "Keep this instruction." },
    selectedTools: ["read"],
  }),
) {
  const handlers = new Map();
  const sent = [];
  const tools = [];
  const commands = [];
  const active = ["read"];
  const toolUpdates = [];
  const notifications = [];
  const entries = [];
  let refuseSay = false;
  let refuseRemoval = false;
  let throwToolUpdates = false;
  const pi = {
    on: (event, handler) => handlers.set(event, handler),
    sendMessage: (message, options) => sent.push({ message, options }),
    registerTool: (definition) => tools.push(definition),
    registerCommand: (name, options) => commands.push({ name, options }),
    appendEntry: (customType, data) => {
      entries.push({ type: "custom", customType, data });
    },
    getActiveTools: () => active,
    setActiveTools: (names) => {
      toolUpdates.push([...names]);
      if (throwToolUpdates) {
        throw new Error("tool update failed");
      }
      if (refuseRemoval && active.includes("say") && !names.includes("say")) {
        return;
      }
      if (!(refuseSay && names.includes("say") && !active.includes("say"))) {
        active.splice(0, active.length, ...new Set(names));
      }
    },
  };
  const status = {};
  const ctx = {
    sessionManager: { getBranch: () => entries },
    ui: {
      setStatus: (key, value) => {
        status[key] = value;
      },
      notify: (message, level) => notifications.push({ message, level }),
    },
  };
  const event = { systemPrompt: "BASE" };
  const emit = (event, payload) => handlers.get(event)?.(payload, ctx);
  // Pi builds the options again for each run, so no section carries over.
  const prompt = () => {
    event.systemPromptOptions = options();
    return emit("before_agent_start", event);
  };
  return {
    pi, ctx, emit, sent, tools, commands, status, handlers, event, prompt,
    active, toolUpdates, notifications, entries,
    refuseSayActivation: () => { refuseSay = true; },
    refuseSayRemoval: () => { refuseRemoval = true; },
    throwOnToolUpdate: () => { throwToolUpdates = true; },
  };
}

async function withDirectory(run, base = tmpdir()) {
  const directory = await mkdtemp(join(base, "agent-ste-extension-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function assistantMessage(text) {
  return { message: { role: "assistant", content: [{ type: "text", text }] } };
}

/** An assistant message that also calls a tool, so the run stays alive. */
function assistantCall(text) {
  return {
    message: {
      role: "assistant",
      content: [
        { type: "text", text },
        { type: "toolCall", id: "1", name: "bash", arguments: {} },
      ],
    },
  };
}

test("registers the toggle and the self-check tool", () => {
  const host = mockPi();
  steExtension(host.pi);
  assert.deepEqual(
    host.commands.map((c) => c.name),
    ["ste"],
  );
  assert.deepEqual(
    host.tools.map((t) => t.name),
    ["ste_lint", "say"],
  );
  const say = host.tools.find((tool) => tool.name === "say");
  assert.equal(say.exposure, "model-only");
  assert.equal(say.defaultActive, false);
  assert.deepEqual(host.active, ["read"]);
  const lint = host.tools.find((tool) => tool.name === "ste_lint");
  assert.deepEqual(lint.parameters.required, ["path"]);
  assert.equal(lint.parameters.properties.text, undefined);
});

test("say follows every strict transition without redundant updates", async () => {
  const host = mockPi();
  steExtension(host.pi);
  const command = host.commands.find((c) => c.name === "ste").options;

  for (const stop of ["strict off", "off", ""]) {
    await command.handler("strict", host.ctx);
    assert.deepEqual(host.active, ["read", "say"]);
    host.prompt();
    assert.equal(host.toolUpdates.length, 1, "a synchronized run changes nothing");

    await command.handler(stop, host.ctx);
    assert.deepEqual(host.active, ["read"]);
    assert.equal(host.entries.at(-1).data.strict, false);
    assert.equal(host.toolUpdates.length, 2);
    host.toolUpdates.length = 0;
  }
});

test("session events and a new run remove stale say activation", () => {
  const host = mockPi();
  steExtension(host.pi);

  for (const event of ["session_start", "session_tree"]) {
    host.active.push("say");
    host.emit(event, {});
    assert.deepEqual(host.active, ["read"]);
  }
  host.active.push("say");
  host.prompt();
  assert.deepEqual(host.active, ["read"]);
  assert.deepEqual(host.event.systemPromptOptions.selectedTools, ["read"]);
});

test("strict state restores on session start and tree navigation", async () => {
  const original = mockPi();
  steExtension(original.pi);
  const command = original.commands.find((c) => c.name === "ste").options;
  await command.handler("strict", original.ctx);

  const resumed = mockPi();
  resumed.entries.push(...original.entries);
  steExtension(resumed.pi);
  resumed.emit("session_start", {});
  assert.deepEqual(resumed.active, ["read", "say"]);
  resumed.prompt();
  assert.match(resumed.event.systemPromptOptions.sections.ste, /strict mode/);
  assert.deepEqual(resumed.event.systemPromptOptions.selectedTools, ["read", "say"]);

  resumed.active.pop();
  resumed.emit("session_tree", {});
  assert.deepEqual(resumed.active, ["read", "say"]);
  resumed.active.pop();
  resumed.prompt();
  assert.deepEqual(resumed.active, ["read", "say"]);
});

test("strict mode stays off when say cannot activate", async () => {
  const host = mockPi();
  steExtension(host.pi);
  host.refuseSayActivation();
  const command = host.commands.find((c) => c.name === "ste").options;

  await command.handler("strict", host.ctx);
  assert.deepEqual(host.active, ["read"]);
  host.prompt();
  assert.doesNotMatch(host.event.systemPromptOptions.sections.ste, /strict mode/);
  const note = host.notifications.find((note) => /needs the say tool/.test(note.message));
  assert.equal(note.level, "warning");
  assert.equal(host.entries.at(-1).data.strict, false);
});

test("a deactivation failure warns without a retry", async () => {
  const host = mockPi();
  steExtension(host.pi);
  const command = host.commands.find((c) => c.name === "ste").options;
  await command.handler("strict", host.ctx);
  host.refuseSayRemoval();

  await command.handler("strict off", host.ctx);
  assert.deepEqual(host.active, ["read", "say"]);
  assert.equal(host.toolUpdates.length, 2);
  const note = host.notifications.find((note) => /could not deactivate/.test(note.message));
  assert.equal(note.level, "warning");
});

test("a thrown tool update restores normal mode", async () => {
  const host = mockPi();
  steExtension(host.pi);
  host.throwOnToolUpdate();
  const command = host.commands.find((c) => c.name === "ste").options;

  await command.handler("strict", host.ctx);
  assert.deepEqual(host.active, ["read"]);
  assert.equal(host.entries.at(-1).data.strict, false);
  assert.equal(host.notifications.at(-1).level, "warning");
});

test("ste_lint checks a Markdown file from the session directory", async () => {
  await withDirectory(async (cwd) => {
    await writeFile(join(cwd, "notes.md"), "We will initiate the rollout.");
    const host = mockPi();
    steExtension(host.pi);
    const lint = host.tools.find((tool) => tool.name === "ste_lint");

    const output = await lint.execute(
      "1", { path: "@notes.md" }, undefined, undefined, { cwd },
    );
    assert.match(output.content[0].text, /1 hard, 0 soft/);
    assert.equal(output.details.path, join(cwd, "notes.md"));
    assert.equal(output.details.violations.length, 1);
    assert.equal(
      output.details.violations[0].ruleId,
      "dictionary/not-approved-word",
    );
  });
});

test("ste_lint accepts clean and empty supported files", async () => {
  await withDirectory(async (cwd) => {
    await writeFile(join(cwd, "clean.md"), "Start the release now.");
    await writeFile(join(cwd, "empty.md"), "");
    const host = mockPi();
    steExtension(host.pi);
    const lint = host.tools.find((tool) => tool.name === "ste_lint");

    for (const path of ["clean.md", "empty.md"]) {
      const output = await lint.execute(
        "1", { path }, undefined, undefined, { cwd },
      );
      assert.equal(output.content[0].text, "No violation.");
      assert.deepEqual(output.details.violations, []);
    }
  });
});

test("ste_lint reads source comments and ignores identifiers", async () => {
  await withDirectory(async (cwd) => {
    await writeFile(
      join(cwd, "code.ts"),
      "const utilize = 1;\n// We will initiate the rollout.\n// We must utilize this.",
    );
    const host = mockPi();
    steExtension(host.pi);
    const lint = host.tools.find((tool) => tool.name === "ste_lint");

    const output = await lint.execute(
      "1", { path: "code.ts" }, undefined, undefined, { cwd },
    );
    assert.equal(output.details.violations.length, 2);
    assert.equal(output.details.violations[0].line, 2);
    assert.equal(output.details.violations[0].column, 12);
    assert.equal(output.details.violations[1].line, 3);
  });
});

test("ste_lint reports an unsupported file type", async () => {
  await withDirectory(async (cwd) => {
    await writeFile(join(cwd, "data.json"), '{"text":"We will initiate it."}');
    const host = mockPi();
    steExtension(host.pi);
    const lint = host.tools.find((tool) => tool.name === "ste_lint");

    const output = await lint.execute(
      "1", { path: "data.json" }, undefined, undefined, { cwd },
    );
    assert.equal(output.content[0].text, "No lintable prose.");
    assert.deepEqual(output.details, {
      path: join(cwd, "data.json"),
      violations: [],
    });
  });
});

test("ste_lint rejects a missing file and a directory", async () => {
  await withDirectory(async (cwd) => {
    const host = mockPi();
    steExtension(host.pi);
    const lint = host.tools.find((tool) => tool.name === "ste_lint");

    await assert.rejects(
      lint.execute("1", { path: "missing.md" }, undefined, undefined, { cwd }),
      /ENOENT/,
    );
    await assert.rejects(
      lint.execute("1", { path: "." }, undefined, undefined, { cwd }),
      /not a file/,
    );
  });
});

test("ste_lint expands a home path", async () => {
  await withDirectory(async (cwd) => {
    await writeFile(join(cwd, "clean.md"), "Start the release now.");
    const host = mockPi();
    steExtension(host.pi);
    const lint = host.tools.find((tool) => tool.name === "ste_lint");
    const path = `~/${basename(cwd)}/clean.md`;

    const output = await lint.execute(
      "1", { path }, undefined, undefined, { cwd: tmpdir() },
    );
    assert.equal(output.content[0].text, "No violation.");
    assert.equal(output.details.path, join(cwd, "clean.md"));
  }, homedir());
});

test("ste_lint honors a pre-aborted signal before stat", async () => {
  await withDirectory(async (cwd) => {
    const host = mockPi();
    steExtension(host.pi);
    const lint = host.tools.find((tool) => tool.name === "ste_lint");
    const controller = new AbortController();
    controller.abort();

    await assert.rejects(
      lint.execute(
        "1", { path: "missing.md" }, controller.signal, undefined, { cwd },
      ),
      { name: "AbortError" },
    );
  });
});

test("session start reads settings from the session directory", async () => {
  await withDirectory(async (cwd) => {
    await writeFile(
      join(cwd, ".ste.json"),
      '{"rules":{"dictionary/not-approved-word":"off"}}',
    );
    await writeFile(join(cwd, "notes.md"), "We will initiate the rollout.");
    const host = mockPi();
    host.ctx.cwd = cwd;
    steExtension(host.pi);
    host.emit("session_start", {});
    const lint = host.tools.find((tool) => tool.name === "ste_lint");

    const output = await lint.execute(
      "1", { path: "notes.md" }, undefined, undefined, { cwd },
    );
    assert.equal(output.content[0].text, "No violation.");
  });
});

test("layer 1 adds a named section without replacing the system prompt", () => {
  const host = mockPi();
  steExtension(host.pi);
  assert.equal(host.prompt(), undefined);
  assert.equal(host.event.systemPrompt, "BASE");
  const { sections } = host.event.systemPromptOptions;
  assert.equal(sections.other, "Keep this instruction.");
  assert.match(sections.ste, /Simplified Technical English/);
  assert.match(sections.ste, /dictionary\/not-approved-word/);
  assert.doesNotMatch(sections.ste, /strict mode/);
  assert.doesNotMatch(sections.ste, /codemode|`say`|`ste_lint`/);
});

for (const [label, options] of [
  ["sections are absent", {}],
  ["systemPromptOptions is absent", undefined],
]) {
  test(`layer 1 appends the rules when ${label}`, () => {
    const host = mockPi(() => options);
    steExtension(host.pi);

    const prompt = host.prompt().systemPrompt;
    assert.ok(prompt.startsWith("BASE\n\n"));
    assert.match(prompt, /Simplified Technical English/);
    assert.doesNotMatch(prompt, /strict mode/);
    assert.equal(host.event.systemPrompt, "BASE");
  });

  test(`layer 1 applies mode changes when ${label}`, async () => {
    const host = mockPi(() => options);
    steExtension(host.pi);

    const normal = host.prompt().systemPrompt;
    const command = host.commands.find((c) => c.name === "ste").options;

    await command.handler("strict", host.ctx);
    assert.match(host.prompt().systemPrompt, /Write no prose outside that tool/);

    await command.handler("strict off", host.ctx);
    assert.equal(host.prompt().systemPrompt, normal);

    await command.handler("off", host.ctx);
    assert.equal(host.prompt(), undefined);
  });
}

test("layer 2 blocks a write that breaks a hard rule", () => {
  const host = mockPi();
  steExtension(host.pi);
  const result = host.handlers.get("tool_call")(
    {
      toolName: "write",
      input: { path: "notes.md", content: "We will initiate the rollout." },
    },
    host.ctx,
  );
  assert.equal(result.block, true);
  assert.match(result.reason, /Use "start", not "initiate"/);
});

test("layer 2 allows a clean write", () => {
  const host = mockPi();
  steExtension(host.pi);
  const result = host.handlers.get("tool_call")(
    {
      toolName: "write",
      input: { path: "notes.md", content: "Start the release. Test it now." },
    },
    host.ctx,
  );
  assert.equal(result, undefined);
});

test("layer 2 warns on a hyphen part, and lets the write through", () => {
  const host = mockPi();
  steExtension(host.pi);
  const result = host.handlers.get("tool_call")(
    {
      toolName: "write",
      input: { path: "notes.md", content: "The job will auto-initiate." },
    },
    host.ctx,
  );
  assert.equal(result, undefined, "a hyphen part is Soft, so it cannot block");
  assert.match(host.status.ste, /0 hard \/ 1 soft/);
});

test("layer 2 ignores an identifier in code", () => {
  const host = mockPi();
  steExtension(host.pi);
  const result = host.handlers.get("tool_call")(
    {
      toolName: "write",
      input: { path: "a.ts", content: "const utilize = (x: string) => x;" },
    },
    host.ctx,
  );
  assert.equal(result, undefined);
});

test("layer 2 checks a git commit message in bash", () => {
  const host = mockPi();
  steExtension(host.pi);
  const result = host.handlers.get("tool_call")(
    {
      toolName: "bash",
      input: { command: `git commit -m "feat: initiate the rollout"` },
    },
    host.ctx,
  );
  assert.equal(result.block, true);
  assert.match(result.reason, /commit message/);
});

test("layer 3 feeds a violation back into context", () => {
  const host = mockPi();
  steExtension(host.pi);
  host.emit("message_end", assistantMessage("We will initiate the rollout."));
  host.emit("agent_settled", {});

  assert.equal(host.sent.length, 1);
  const { message, options } = host.sent[0];
  assert.equal(message.customType, "ste-violation");
  assert.equal(options.deliverAs, "nextTurn", "must not trigger a turn");
  assert.match(message.content, /Use "start", not "initiate"/);
  assert.equal(message.details.violations.length, 1);
});

test("layer 3 sends nothing for a clean reply", () => {
  const host = mockPi();
  steExtension(host.pi);
  host.emit("message_end", assistantMessage("Start the release. Test it now."));
  host.emit("agent_settled", {});
  assert.equal(host.sent.length, 0);
});

test("layer 3 coalesces many messages into one note", () => {
  const host = mockPi();
  steExtension(host.pi);
  host.emit("message_end", assistantMessage("We will initiate this."));
  host.emit("message_end", assistantMessage("Then we utilize that."));
  host.emit("message_end", assistantMessage("Also modify the file."));
  host.emit("agent_settled", {});

  assert.equal(host.sent.length, 1, "one note per settled run");
  assert.equal(host.sent[0].message.details.violations.length, 3);
});

test("layer 3 cannot loop, because it clears its buffer", () => {
  const host = mockPi();
  steExtension(host.pi);
  host.emit("message_end", assistantMessage("We will initiate this."));
  host.emit("agent_settled", {});
  host.emit("agent_settled", {});
  host.emit("agent_settled", {});
  assert.equal(host.sent.length, 1);
});

// A severity decides whether a write blocks. A note blocks nothing, so it
// carries every fault. A rule set to `off` reports nothing, and that is the way
// to quiet one. So a fleet that sets every rule to `soft` still reads its faults.
test("layer 3 reports a soft violation too", () => {
  const host = mockPi();
  steExtension(host.pi);
  host.emit("message_end", assistantMessage("The bolt was removed."));
  host.emit("agent_settled", {});
  assert.equal(host.sent.length, 1);
  assert.match(host.sent[0].message.content, /verb\/passive/);
});

test("a rule set to off reports nothing", () => {
  const host = mockPi();
  steExtension(host.pi);
  host.emit("message_end", assistantMessage("Start it now."));
  host.emit("agent_settled", {});
  assert.equal(host.sent.length, 0, "clean prose must not nag");
});

test("layer 3 ignores a user message", () => {
  const host = mockPi();
  steExtension(host.pi);
  host.emit("message_end", {
    message: { role: "user", content: [{ type: "text", text: "initiate it" }] },
  });
  host.emit("agent_settled", {});
  assert.equal(host.sent.length, 0);
});

test("the status widget reports the count", () => {
  const host = mockPi();
  steExtension(host.pi);
  host.emit("message_end", assistantMessage("We will initiate the rollout."));
  assert.match(host.status.ste, /1 hard/);
});

test("layer 3 steers a note when the run continues", () => {
  const host = mockPi();
  steExtension(host.pi);
  host.emit("message_end", assistantCall("We will initiate the rollout."));

  assert.equal(host.sent.length, 1, "the note lands inside the same run");
  assert.equal(host.sent[0].options.deliverAs, "steer");
  assert.match(host.sent[0].message.content, /Use "start", not "initiate"/);
});

test("layer 3 holds the last prose reply for the next prompt", () => {
  const host = mockPi();
  steExtension(host.pi);
  host.emit("message_end", assistantMessage("We will initiate the rollout."));
  assert.equal(host.sent.length, 0, "nothing follows it in this run");
  host.emit("agent_settled", {});
  assert.equal(host.sent[0].options.deliverAs, "nextTurn");
});

test("layer 3 caps the notes for one run", () => {
  const host = mockPi();
  steExtension(host.pi);
  for (let index = 0; index < 6; index += 1) {
    host.emit("message_end", assistantCall("We will initiate this."));
  }
  assert.equal(host.sent.length, 3, "NOTE_CAP bounds one run");

  host.emit("agent_settled", {});
  host.emit("message_end", assistantCall("We will initiate this."));
  assert.equal(host.sent.length, 5, "the cap resets, and the tail flushes");
});

test("strict mode blocks progress and final replies that break a hard rule", () => {
  const host = mockPi();
  steExtension(host.pi);
  for (const final of [undefined, false, true]) {
    const result = host.handlers.get("tool_call")(
      { toolName: "say", input: { text: "We will initiate the rollout.", final } },
      host.ctx,
    );
    assert.equal(result.block, true);
    assert.match(result.reason, /in the reply/);
    assert.notEqual(result.terminate, true);
  }
});

test("strict mode passes a clean reply, and the text is unchanged", async () => {
  const host = mockPi();
  steExtension(host.pi);
  const clean = { toolName: "say", input: { text: "Start the release now." } };
  assert.equal(host.handlers.get("tool_call")(clean, host.ctx), undefined);

  const say = host.tools.find((t) => t.name === "say");
  const output = await say.execute("1", clean.input);
  assert.equal(output.content[0].text, "Start the release now.");
});

test("the strict note reaches the model only after /ste strict", async () => {
  const host = mockPi();
  steExtension(host.pi);
  const sections = () => host.event.systemPromptOptions.sections;
  host.prompt();
  assert.doesNotMatch(sections().ste, /strict mode/);

  const command = host.commands.find((c) => c.name === "ste").options;
  await command.handler("strict", host.ctx);
  host.prompt();
  assert.match(sections().ste, /`say` tool/);
  assert.match(sections().ste, /Call `say` directly/);
  assert.match(sections().ste, /Do not call it through codemode or another tool/);
  assert.doesNotMatch(sections().ste, /`ste_lint`/);
  assert.match(sections().ste, /Write no prose outside that tool/);

  await command.handler("strict off", host.ctx);
  host.prompt();
  assert.doesNotMatch(sections().ste, /strict mode/);
  assert.match(sections().ste, /Simplified Technical English/);

  await command.handler("off", host.ctx);
  assert.equal(host.prompt(), undefined);
  assert.deepEqual(sections(), { other: "Keep this instruction." });

  await command.handler("on", host.ctx);
  host.prompt();
  assert.match(sections().ste, /Simplified Technical English/);
  assert.doesNotMatch(sections().ste, /strict mode/);
  assert.equal(sections().other, "Keep this instruction.");
});

test("say ends the turn only for an accepted final reply", async () => {
  const host = mockPi();
  steExtension(host.pi);
  const say = host.tools.find((tool) => tool.name === "say");
  assert.equal(say.parameters.properties.final.type, "boolean");
  assert.equal(say.parameters.required.includes("final"), false);
  assert.match(say.description, /Call this tool directly, not through codemode or another tool/);
  assert.match(say.description, /call this tool alone with final: true/);
  assert.match(say.description, /Do not repeat.*assistant text/);

  const input = { text: "The check passed.", final: true };
  assert.equal(host.emit("tool_call", { toolName: "say", input }), undefined);
  const output = await say.execute("1", input);
  assert.equal(output.terminate, true);
  assert.deepEqual(output.content, [{ type: "text", text: input.text }]);
});

test("say keeps progress replies non-final by default", async () => {
  const host = mockPi();
  steExtension(host.pi);
  const say = host.tools.find((tool) => tool.name === "say");
  for (const input of [
    { text: "I will check the text." },
    { text: "I will check the text.", final: false },
  ]) {
    const output = await say.execute("1", input);
    assert.notEqual(output.terminate, true);
    assert.deepEqual(output.content, [{ type: "text", text: input.text }]);
  }
});
