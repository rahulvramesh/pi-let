import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";

export interface FakePiHarness {
  pi: ExtensionAPI;
  events: Map<string, Array<(event: any, ctx: ExtensionContext) => unknown>>;
  commands: Map<string, { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }>;
  tools: Map<string, any>;
  sent: Array<{ message: any; options: any }>;
  entries: SessionEntry[];
  makeContext(options?: { mode?: ExtensionContext["mode"]; hasUI?: boolean }): ExtensionCommandContext;
  emit(name: string, event: any, ctx: ExtensionContext): Promise<unknown[]>;
  idle: boolean;
  pending: boolean;
}

export function createFakePiHarness(): FakePiHarness {
  const events = new Map<string, Array<(event: any, ctx: ExtensionContext) => unknown>>();
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }>();
  const tools = new Map<string, any>();
  const sent: Array<{ message: any; options: any }> = [];
  const entries: SessionEntry[] = [];
  let id = 0;

  const harness = {
    events,
    commands,
    tools,
    sent,
    entries,
    idle: true,
    pending: false,
  } as FakePiHarness;

  const pi = {
    on(name: string, handler: (event: any, ctx: ExtensionContext) => unknown) {
      const handlers = events.get(name) ?? [];
      handlers.push(handler);
      events.set(name, handlers);
    },
    registerCommand(name: string, options: any) {
      commands.set(name, options);
    },
    registerTool(tool: any) {
      tools.set(tool.name, tool);
    },
    registerMessageRenderer() {},
    registerEntryRenderer() {},
    appendEntry(customType: string, data: unknown) {
      const parentId = entries.at(-1)?.id ?? null;
      entries.push({
        type: "custom",
        id: `e${++id}`,
        parentId,
        timestamp: new Date().toISOString(),
        customType,
        data,
      } as SessionEntry);
    },
    sendMessage(message: unknown, options: unknown) {
      sent.push({ message, options });
    },
    getCommands() {
      return [...commands.keys()].map((name) => ({
        name,
        source: "extension" as const,
        description: "",
        sourceInfo: { path: "test", source: "test", scope: "temporary" as const, origin: "top-level" as const },
      }));
    },
    exec: async () => ({ stdout: "", stderr: "", code: 0, killed: false }),
  } as unknown as ExtensionAPI;
  harness.pi = pi;

  harness.makeContext = (options = {}) => {
    const mode = options.mode ?? "tui";
    const hasUI = options.hasUI ?? mode === "tui";
    const ui = {
      notify() {},
      setStatus() {},
      setWidget() {},
      editor: async () => undefined,
    };
    return {
      ui,
      mode,
      hasUI,
      cwd: process.cwd(),
      sessionManager: {
        getBranch: () => entries,
      },
      modelRegistry: {
        getApiKeyAndHeaders: async () => ({ ok: true as const, apiKey: "test-key" }),
        hasConfiguredAuth: () => true,
      },
      model: { provider: "fake", id: "worker", api: "openai-completions" },
      isIdle: () => harness.idle,
      isProjectTrusted: () => true,
      signal: undefined,
      abort() {
        harness.idle = true;
      },
      hasPendingMessages: () => harness.pending,
      shutdown() {},
      getContextUsage: () => undefined,
      compact() {},
      getSystemPrompt: () => "base",
      getSystemPromptOptions: () => ({}),
      waitForIdle: async () => {},
      newSession: async () => ({ cancelled: false }),
      fork: async () => ({ cancelled: false }),
      navigateTree: async () => ({ cancelled: false }),
      switchSession: async () => ({ cancelled: false }),
      reload: async () => {},
    } as unknown as ExtensionCommandContext;
  };

  harness.emit = async (name, event, ctx) => {
    const results: unknown[] = [];
    for (const handler of events.get(name) ?? []) results.push(await handler(event, ctx));
    return results;
  };
  return harness;
}
