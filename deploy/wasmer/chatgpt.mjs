export function chatgptConfig() {
  return {
    agents: {
      entries: { main: {} },
      defaults: { model: { primary: "openai/gpt-5.4", fallbacks: [] } },
    },
    models: {
      providers: {
        openai: {
          agentRuntime: { id: "openclaw" },
          params: { transport: "sse" },
        },
      },
    },
  };
}
