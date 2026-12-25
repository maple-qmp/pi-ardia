import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { build as esbuild } from "esbuild";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  branchSessionInPlace,
  clearSessionInfoCache,
  createBranchedSessionFile,
  getSessionInfo,
  listSessions,
  readSessionSummary,
} from "../src/bridge/sessions.ts";
import type { LocaleId, SessionInfo } from "../src/shared/protocol.ts";
import {
  formatSkillInvocationSummary,
  isOptimisticSkillMatch,
  matchesUserPromptText,
  parseSkillBlocks,
  summarizeUserMessageText,
  type ParsedSkillBlock,
} from "../src/shared/skill-blocks.ts";
import {
  appendOptimisticUserMessage,
  applyRpcEvent,
  createEmptyChatState,
  parseHistoryMessages,
  type ChatMessage,
} from "../src/sidepanel/lib/chat-state.ts";
import {
  canBranchFromMessage,
  canEditUserMessage,
  matchForkEntryId,
  resolveActiveBranchEntryId,
} from "../src/sidepanel/lib/message-actions.ts";
import { buildScrollAnchorNodes } from "../src/sidepanel/lib/scroll-anchors.ts";
import {
  filterReferenceSessions,
  resolveSessionDisplayTitle,
} from "../src/sidepanel/lib/session-references.ts";

async function bundleAndImport<T>(tempDir: string, entry: string, name: string): Promise<T> {
  const outfile = join(tempDir, `${name}.mjs`);
  await esbuild({
    entryPoints: [resolve(entry)],
    bundle: true,
    platform: "node",
    format: "esm",
    jsx: "automatic",
    packages: "external",
    outfile,
    logLevel: "silent",
  });
  return (await import(pathToFileURL(outfile).href)) as T;
}

function makeMsg(
  overrides: Partial<ChatMessage> & { id: string; role: ChatMessage["role"] },
): ChatMessage {
  return {
    text: "",
    thinking: "",
    toolCalls: [],
    timestamp: 1_700_000_000_000,
    ...overrides,
  };
}

const ARDIA_SKILL_PATH = "/Users/maple/Applications/Chrome Apps.localized/skills/ardia/SKILL.md";
const ARDIA_SKILL_BODY = [
  "References are relative to /Users/maple/Applications/Chrome Apps.localized/skills/ardia.",
  "",
  "SECRET_SKILL_BODY: use ardia browse script carefully.",
].join("\n");

const ARDIA_EXPANDED = [
  `<skill name="ardia" location="${ARDIA_SKILL_PATH}">`,
  ARDIA_SKILL_BODY,
  "</skill>",
].join("\n");

const TDD_EXPANDED = [
  '<skill location="/repo/.agents/skills/tdd/SKILL.md" name=\'tdd\'>',
  "Write failing test first.",
  "</skill>",
].join("\n");

test("parseSkillBlocks handles plain text, single skill, supplementary instructions, multiple skills, attribute order, and CRLF", () => {
  // Plain text unchanged.
  const plain = "  Regular message without skills  ";
  assert.deepEqual(parseSkillBlocks(plain), {
    skills: [],
    userText: plain,
  });
  assert.equal(summarizeUserMessageText(plain), "Regular message without skills");

  // Single skill with no extra text.
  const solo = parseSkillBlocks(ARDIA_EXPANDED);
  assert.equal(solo.skills.length, 1);
  assert.deepEqual(solo.skills[0], {
    name: "ardia",
    location: ARDIA_SKILL_PATH,
    content: ARDIA_SKILL_BODY,
    raw: ARDIA_EXPANDED,
  });
  assert.equal(solo.userText, "");
  assert.equal(formatSkillInvocationSummary(solo), "/skill:ardia");
  assert.equal(summarizeUserMessageText(ARDIA_EXPANDED), "/skill:ardia");

  // Single skill with multi-line supplementary instructions + trailing browser context.
  const withInstructions = `${ARDIA_EXPANDED}\n\n请总结当前页面\n重点看性能指标\n\n<pi-ardia-browser-context>\nurl: https://example.com\ntitle: Demo\n</pi-ardia-browser-context>`;
  assert.equal(
    summarizeUserMessageText(withInstructions),
    "/skill:ardia 请总结当前页面\n重点看性能指标",
  );
  const parsedWithInstructions = parseSkillBlocks(
    `${ARDIA_EXPANDED}\n\n请总结当前页面\n重点看性能指标`,
  );
  assert.equal(parsedWithInstructions.skills.length, 1);
  assert.equal(parsedWithInstructions.userText, "请总结当前页面\n重点看性能指标");

  // Multiple skills, reversed/single-quoted attributes, optional location, CRLF line endings.
  const optionalLoc = "<skill name=\"quick\">\r\nDo fast check.\r\n</skill>";
  const multi = `${ARDIA_EXPANDED.replaceAll("\n", "\r\n")}\r\n\r\n${TDD_EXPANDED.replaceAll("\n", "\r\n")}\r\n\r\n${optionalLoc}\r\n\r\nApply all three.`;
  const parsedMulti = parseSkillBlocks(multi);
  assert.equal(parsedMulti.skills.length, 3);
  assert.deepEqual(
    parsedMulti.skills.map((s) => ({ name: s.name, location: s.location })),
    [
      { name: "ardia", location: ARDIA_SKILL_PATH },
      { name: "tdd", location: "/repo/.agents/skills/tdd/SKILL.md" },
      { name: "quick", location: undefined },
    ],
  );
  assert.equal(parsedMulti.userText, "Apply all three.");
  assert.equal(
    formatSkillInvocationSummary(parsedMulti),
    "/skill:ardia /skill:tdd /skill:quick Apply all three.",
  );
});

test("parseSkillBlocks guards code fences, inline backticks, nested fences, inline tags, unclosed tags, and invalid tags", () => {
  // Literal <skill> inside ```xml code fence.
  const fencedBacktick = [
    "Here is an example:",
    "```xml",
    '<skill name="ardia" location="/a/SKILL.md">',
    "literal body",
    "</skill>",
    "```",
    "End.",
  ].join("\n");
  assert.deepEqual(parseSkillBlocks(fencedBacktick), {
    skills: [],
    userText: fencedBacktick,
  });

  // Literal <skill> inside indented ~~~ tilde fence.
  const fencedTilde = [
    "   ~~~markdown",
    '<skill name="tdd">',
    "literal tilde body",
    "</skill>",
    "   ~~~",
  ].join("\n");
  assert.deepEqual(parseSkillBlocks(fencedTilde), {
    skills: [],
    userText: fencedTilde,
  });

  // Inline backtick line ```inline``` must NOT open a multi-line fence (CommonMark rule).
  const afterInlineBacktick = [
    "```inline```",
    "",
    ARDIA_EXPANDED,
    "",
    "Run it.",
  ].join("\n");
  const parsedAfterInline = parseSkillBlocks(afterInlineBacktick);
  assert.equal(parsedAfterInline.skills.length, 1);
  assert.equal(parsedAfterInline.skills[0]?.name, "ardia");
  assert.equal(parsedAfterInline.userText, "```inline```\n\nRun it.");

  // Nested code fence inside a real <skill> block containing a literal </skill> line.
  const nestedSkillBody = [
    "Example format:",
    "```xml",
    '<skill name="inner">',
    "demo",
    "</skill>",
    "```",
    "Keep going.",
  ].join("\n");
  const nestedSkill = `<skill name="outer" location="/o/SKILL.md">\n${nestedSkillBody}\n</skill>\n\nDo work.`;
  const parsedNested = parseSkillBlocks(nestedSkill);
  assert.equal(parsedNested.skills.length, 1);
  assert.equal(parsedNested.skills[0]?.name, "outer");
  assert.equal(parsedNested.skills[0]?.content, nestedSkillBody);
  assert.equal(parsedNested.userText, "Do work.");

  // Inline <skill> in prose, unclosed <skill>, and invalid open tags must be left untouched.
  const inlineTag = 'Mentioning <skill name="x">foo</skill> inline should stay text.';
  assert.deepEqual(parseSkillBlocks(inlineTag), { skills: [], userText: inlineTag });

  const unclosedTag = '<skill name="x">\nmissing closing tag';
  assert.deepEqual(parseSkillBlocks(unclosedTag), { skills: [], userText: unclosedTag });

  for (const invalid of [
    '<skill name="">\nbody\n</skill>',
    '<skill name="bad name">\nbody\n</skill>',
    "<skill is cool>\nbody\n</skill>",
    '<skill name="ok" broken>\nbody\n</skill>',
  ]) {
    assert.deepEqual(parseSkillBlocks(invalid), { skills: [], userText: invalid });
  }
});

test("parseSkillBlocks resets fallbackCloseIdx after a closed nested fence before a later unclosed fence", () => {
  const body = [
    "Example:",
    "```xml",
    '<skill name="demo">',
    "x",
    "</skill>",
    "```",
    "More text with unclosed fence:",
    "```js",
    "const a = 1;",
  ].join("\n");
  const message = `<skill name="ardia" location="/p/SKILL.md">\n${body}\n</skill>\n\nPlease summarize.`;

  const parsed = parseSkillBlocks(message);
  assert.equal(parsed.skills.length, 1);
  assert.equal(parsed.skills[0]?.name, "ardia");
  assert.equal(parsed.skills[0]?.content, body);
  assert.equal(parsed.userText, "Please summarize.");
  assert.equal(isOptimisticSkillMatch("/skill:ardia Please summarize.", message), true);
  assert.equal(summarizeUserMessageText(message), "/skill:ardia Please summarize.");
});

test("optimistic deduplication matches expanded skill message_start and preserves parity with parseHistoryMessages", () => {
  assert.equal(isOptimisticSkillMatch("/skill:ardia", ARDIA_EXPANDED), true);
  assert.equal(
    isOptimisticSkillMatch("/skill:ardia   请总结当前页面", `${ARDIA_EXPANDED}\n\n请总结当前页面`),
    true,
  );
  assert.equal(
    isOptimisticSkillMatch("/skill:ardia /skill:tdd", `${ARDIA_EXPANDED}\n\n/skill:tdd`),
    true,
  );
  assert.equal(
    isOptimisticSkillMatch(
      "/skill:ardia /skill:tdd fix",
      `${ARDIA_EXPANDED}\n\n${TDD_EXPANDED}\n\nfix`,
    ),
    true,
  );

  // Negative cases.
  assert.equal(isOptimisticSkillMatch("/skill:ardia", TDD_EXPANDED), false);
  assert.equal(
    isOptimisticSkillMatch("/skill:ardia foo", `${ARDIA_EXPANDED}\n\nbar`),
    false,
  );
  assert.equal(isOptimisticSkillMatch("plain", "different plain"), false);

  // Full reducer flow: optimistic -> message_start with expanded skill + browser context.
  let state = createEmptyChatState();
  state = appendOptimisticUserMessage(state, "/skill:ardia 请总结当前页面");
  const optimisticId = state.messages[0]?.id;
  assert.equal(state.messages.length, 1);

  const explicitTs = 1_750_000_000_123;
  const wireContent = `${ARDIA_EXPANDED}\n\n请总结当前页面\n\n<pi-ardia-browser-context>\nurl: https://example.com\ntitle: Demo\n</pi-ardia-browser-context>`;
  state = applyRpcEvent(state, {
    type: "message_start",
    message: {
      role: "user",
      timestamp: explicitTs,
      content: [{ type: "text", text: wireContent }],
    },
  });

  assert.equal(state.messages.length, 1);
  assert.equal(state.messages[0]?.id, optimisticId);
  assert.equal(state.messages[0]?.optimistic, false);
  assert.equal(state.messages[0]?.timestamp, explicitTs);
  assert.equal(state.messages[0]?.text, `${ARDIA_EXPANDED}\n\n请总结当前页面`);

  // History replay produces identical message text.
  const history = parseHistoryMessages([
    {
      role: "user",
      timestamp: explicitTs,
      content: [{ type: "text", text: wireContent }],
    },
  ]);
  assert.equal(history.length, 1);
  assert.equal(history[0]?.text, state.messages[0]?.text);

  // Mismatched skill name appends instead of overwriting optimistic bubble.
  const mismatched = applyRpcEvent(
    appendOptimisticUserMessage(createEmptyChatState(), "/skill:ardia check"),
    {
      type: "message_start",
      message: {
        role: "user",
        content: [{ type: "text", text: `${TDD_EXPANDED}\n\ncheck` }],
      },
    },
  );
  assert.equal(mismatched.messages.length, 2);

  // Non-optimistic previous user message does NOT deduplicate.
  const nonOptimisticState = {
    ...createEmptyChatState(),
    messages: [
      makeMsg({ id: "u-done", role: "user", text: "/skill:ardia", optimistic: false }),
    ],
  };
  const afterRepeat = applyRpcEvent(nonOptimisticState, {
    type: "message_start",
    message: {
      role: "user",
      content: [{ type: "text", text: ARDIA_EXPANDED }],
    },
  });
  assert.equal(afterRepeat.messages.length, 2);
});

test("downstream consumers summarize skill blocks for scroll anchors, branching, session titles/search, and session summaries", (t) => {
  const expandedWithArgs = `${ARDIA_EXPANDED}\n\n总结页面`;

  // 1. Scroll anchors.
  const nodes = buildScrollAnchorNodes([
    makeMsg({ id: "a0", role: "assistant", text: `<skill name="demo">\nkeep\n</skill>` }),
    makeMsg({ id: "u1", role: "user", text: expandedWithArgs }),
    makeMsg({ id: "u2", role: "user", text: ARDIA_EXPANDED }),
  ]);
  assert.equal(nodes[0]?.preview, '<skill name="demo"> keep </skill>');
  assert.equal(nodes[1]?.preview, "/skill:ardia 总结页面");
  assert.equal(nodes[2]?.preview, "/skill:ardia");

  // 2. Branching & fork matching (expanded <-> compact and expanded <-> expanded).
  assert.equal(matchesUserPromptText(expandedWithArgs, "/skill:ardia 总结页面"), true);
  assert.equal(matchesUserPromptText(ARDIA_EXPANDED, "/skill:ardia"), true);
  assert.equal(matchesUserPromptText(expandedWithArgs, "/skill:ardia 其他"), false);

  const msgs: ChatMessage[] = [
    makeMsg({ id: "u1", role: "user", text: expandedWithArgs }),
    makeMsg({ id: "u2", role: "user", text: "/skill:ardia" }),
  ];
  assert.equal(
    canEditUserMessage({ composerUnlocked: true, isStreaming: false, message: msgs[0]! }),
    true,
  );
  assert.equal(
    canBranchFromMessage({ composerUnlocked: true, isStreaming: false, message: msgs[1]! }),
    true,
  );
  assert.equal(
    matchForkEntryId(
      [
        { entryId: "e-1", text: "/skill:ardia 总结页面" },
        { entryId: "e-2", text: ARDIA_EXPANDED },
      ],
      msgs,
      "u1",
    ),
    "e-1",
  );
  assert.equal(
    matchForkEntryId(
      [
        { entryId: "e-1", text: "/skill:ardia 总结页面" },
        { entryId: "e-2", text: ARDIA_EXPANDED },
      ],
      msgs,
      "u2",
    ),
    "e-2",
  );
  assert.equal(
    resolveActiveBranchEntryId(
      [
        {
          type: "message",
          id: "e-1",
          parentId: null,
          message: { role: "user", content: `${expandedWithArgs}\n\n<pi-ardia-browser-context>\nurl: https://x.dev\n</pi-ardia-browser-context>` },
        },
        {
          type: "message",
          id: "e-2",
          parentId: "e-1",
          message: { role: "user", content: ARDIA_EXPANDED },
        },
      ],
      "e-2",
      msgs,
      "u1",
    ),
    "e-1",
  );

  // 3. Session references display title & search.
  const skillSession: SessionInfo = {
    path: "/sessions/s1.jsonl",
    id: "s1",
    firstMessage: expandedWithArgs,
    lastActivity: 1000,
  };
  assert.equal(resolveSessionDisplayTitle(skillSession, "Untitled"), "/skill:ardia 总结页面");
  assert.deepEqual(
    filterReferenceSessions([skillSession], "SECRET_SKILL_BODY").map((s) => s.id),
    [],
  );
  assert.deepEqual(
    filterReferenceSessions([skillSession], "ardia").map((s) => s.id),
    ["s1"],
  );
  assert.deepEqual(
    filterReferenceSessions([skillSession], "总结页面").map((s) => s.id),
    ["s1"],
  );

  // 4. Bridge sessions: branchSessionInPlace, createBranchedSessionFile, and readSessionSummary.
  const base = mkdtempSync(join(tmpdir(), "pi-ardia-skill-sess-"));
  const root = join(base, "sessions");
  mkdirSync(root, { recursive: true });
  t.after(() => {
    clearSessionInfoCache();
    rmSync(base, { recursive: true, force: true });
  });

  const file = join(root, "skill-chat.jsonl");
  writeFileSync(
    file,
    [
      JSON.stringify({ type: "session", version: 3, id: "skill-1", cwd: "/repo", timestamp: "2026-12-25T00:00:00.000Z" }),
      JSON.stringify({
        type: "message",
        id: "u1",
        parentId: null,
        timestamp: "2026-12-25T00:00:01.000Z",
        message: { role: "user", content: `${expandedWithArgs}\n\n<pi-ardia-browser-context>\nurl: https://example.com\n</pi-ardia-browser-context>` },
      }),
      JSON.stringify({
        type: "message",
        id: "a1",
        parentId: "u1",
        timestamp: "2026-12-25T00:00:02.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "Summary ready." }] },
      }),
    ].join("\n") + "\n",
    "utf8",
  );

  const summary = readSessionSummary(file, root);
  assert.equal(summary.summary.includes("User: /skill:ardia 总结页面"), true);
  assert.equal(summary.summary.includes("SECRET_SKILL_BODY"), false);
  assert.equal(summary.summary.includes("<skill"), false);

  const branched = branchSessionInPlace(file, "u1", "before", root);
  assert.equal(branched.text, "/skill:ardia 总结页面");

  const forked = createBranchedSessionFile(file, "u1", "before", root);
  assert.equal(forked.text, "/skill:ardia 总结页面");

  // Multi-block array content in SessionInfo.firstMessage joins with \n and summarizes skill blocks.
  const multiBlockDir = join(root, "-repo");
  mkdirSync(multiBlockDir, { recursive: true });
  const multiBlockFile = join(multiBlockDir, "multi-block-skill.jsonl");
  writeFileSync(
    multiBlockFile,
    [
      JSON.stringify({ type: "session", version: 3, id: "skill-multi", cwd: "/repo", timestamp: "2026-12-25T00:00:00.000Z" }),
      JSON.stringify({
        type: "message",
        id: "u1",
        parentId: null,
        timestamp: "2026-12-25T00:00:01.000Z",
        message: {
          role: "user",
          content: [
            { type: "text", text: ARDIA_EXPANDED },
            { type: "text", text: "总结这个页面" },
            {
              type: "text",
              text: "<pi-ardia-browser-context>\nurl: https://example.com\n</pi-ardia-browser-context>",
            },
          ],
        },
      }),
    ].join("\n") + "\n",
    "utf8",
  );

  const info = getSessionInfo(multiBlockFile, root);
  assert.equal(info.firstMessage, "/skill:ardia 总结这个页面");
  assert.equal(info.firstMessage?.includes("SECRET_SKILL_BODY"), false);
  assert.equal(info.firstMessage?.includes("<skill"), false);
  assert.equal(info.firstMessage?.includes("pi-ardia-browser-context"), false);

  const listed = listSessions(root, "/repo");
  const listedMulti = listed.find((s) => s.id === "skill-multi");
  assert.equal(listedMulti?.firstMessage, "/skill:ardia 总结这个页面");
});

test("MessageList, UserSkillBlocks, and Header collapse skill blocks by default, expand on demand, localize, and ignore fenced literals", async (t) => {
  const cacheRoot = resolve("node_modules/.cache");
  mkdirSync(cacheRoot, { recursive: true });
  const dir = mkdtempSync(join(cacheRoot, "pi-ardia-skill-ui-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { MessageList } = await bundleAndImport<{
    MessageList: ComponentType<{
      sessionKey?: string;
      messages: ChatMessage[];
      locale: LocaleId;
    }>;
  }>(dir, "src/sidepanel/components/MessageList.tsx", "message-list-skill");

  const { UserSkillBlocks } = await bundleAndImport<{
    UserSkillBlocks: ComponentType<{
      skills: readonly ParsedSkillBlock[];
      userText: string;
      locale: LocaleId;
      defaultExpanded?: boolean;
    }>;
  }>(dir, "src/sidepanel/components/UserSkillBlocks.tsx", "user-skill-blocks");

  const { Header } = await bundleAndImport<{
    Header: ComponentType<{
      locale: LocaleId;
      theme: "system" | "light" | "dark";
      sessions: SessionInfo[];
      currentSessionPath: string | null;
      currentSessionId: string | null;
      connected: boolean;
      isCurrentEmpty: boolean;
      isStreaming: boolean;
      onSelectSession: (sessionPath: string) => void;
      onNewSession: () => void;
      onThemeChange: (theme: "system" | "light" | "dark") => void;
      onToggleLocale: () => void;
    }>;
  }>(dir, "src/sidepanel/components/Header.tsx", "header-skill");

  const { TooltipProvider } = await bundleAndImport<{
    TooltipProvider: ComponentType<{ children?: unknown }>;
  }>(dir, "src/sidepanel/components/ui/tooltip.tsx", "tooltip-provider");

  // Collapsed by default in MessageList.
  const collapsedHtml = renderToStaticMarkup(
    createElement(MessageList, {
      sessionKey: "skill-1",
      locale: "zh-CN",
      messages: [
        makeMsg({ id: "u1", role: "user", text: `${ARDIA_EXPANDED}\n\n请帮我总结` }),
      ],
    }),
  );
  assert.ok(collapsedHtml.includes('data-slot="user-skill-trigger"'));
  assert.ok(collapsedHtml.includes('aria-expanded="false"'));
  assert.ok(collapsedHtml.includes("/skill:ardia"));
  assert.ok(collapsedHtml.includes('data-slot="user-skill-instruction"'));
  assert.ok(collapsedHtml.includes("请帮我总结"));
  assert.ok(collapsedHtml.includes("查看全文"));
  assert.equal(collapsedHtml.includes("SECRET_SKILL_BODY"), false);

  // Expanded view renders full body + location in both zh-CN and en.
  const parsed = parseSkillBlocks(`${ARDIA_EXPANDED}\n\nFollow up`);
  const expandedZh = renderToStaticMarkup(
    createElement(UserSkillBlocks, {
      skills: parsed.skills,
      userText: parsed.userText,
      locale: "zh-CN",
      defaultExpanded: true,
    }),
  );
  assert.ok(expandedZh.includes('aria-expanded="true"'));
  assert.ok(expandedZh.includes('data-slot="user-skill-raw"'));
  assert.ok(expandedZh.includes('data-slot="user-skill-location"'));
  assert.ok(expandedZh.includes("SECRET_SKILL_BODY"));
  assert.ok(expandedZh.includes("收起"));

  const expandedEn = renderToStaticMarkup(
    createElement(UserSkillBlocks, {
      skills: parsed.skills,
      userText: parsed.userText,
      locale: "en",
      defaultExpanded: true,
    }),
  );
  assert.ok(expandedEn.includes("Hide"));

  const collapsedEn = renderToStaticMarkup(
    createElement(UserSkillBlocks, {
      skills: parsed.skills,
      userText: parsed.userText,
      locale: "en",
    }),
  );
  assert.ok(collapsedEn.includes("View"));

  // Code-fenced literal <skill> must NOT render a collapsible skill trigger.
  const fencedLiteral = "```xml\n<skill name=\"fake\">\nLITERAL_FENCE_BODY\n</skill>\n```";
  const fencedHtml = renderToStaticMarkup(
    createElement(MessageList, {
      sessionKey: "skill-fence",
      locale: "en",
      messages: [makeMsg({ id: "u-fence", role: "user", text: fencedLiteral })],
    }),
  );
  assert.equal(fencedHtml.includes('data-slot="user-skill-trigger"'), false);
  assert.ok(fencedHtml.includes("LITERAL_FENCE_BODY"));

  // Header sessionLabel summarizes skill-expanded firstMessage.
  const headerHtml = renderToStaticMarkup(
    createElement(
      TooltipProvider,
      null,
      createElement(Header, {
        locale: "zh-CN",
        theme: "system",
        sessions: [
          {
            path: "/sessions/skill.jsonl",
            id: "s-skill",
            firstMessage: `${ARDIA_EXPANDED}\n\n总结这个网页`,
          },
        ],
        currentSessionPath: "/sessions/skill.jsonl",
        currentSessionId: "s-skill",
        connected: true,
        isCurrentEmpty: false,
        isStreaming: false,
        onSelectSession: () => {},
        onNewSession: () => {},
        onThemeChange: () => {},
        onToggleLocale: () => {},
      }),
    ),
  );
  assert.ok(headerHtml.includes("/skill:ardia 总结这个网页"));
  assert.equal(headerHtml.includes("SECRET_SKILL_BODY"), false);
});
