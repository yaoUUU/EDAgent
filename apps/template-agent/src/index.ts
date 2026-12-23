import { createAgentRuntime, initialize } from "@edagent/harness";
import { checkPiDependencies, createMockModelProvider, createPiAdapter } from "@edagent/pi-adapter";

const report = initialize("EDAgent", checkPiDependencies);
console.log(JSON.stringify(report, null, 2));

if (process.argv.includes("--demo")) {
  const adapter = createPiAdapter(
    { systemPrompt: "You are EDAgent's Template Agent. Reply with a short greeting." },
    createMockModelProvider(),
  );
  const runtime = createAgentRuntime(adapter);
  console.log("Runtime: Pi Agent Core\nProvider: Mock\nStatus: Ready");
  const unsubscribe = runtime.subscribe((event) => {
    const detail = event.type === "message.delta" ? ` ${event.payload.text}` : "";
    console.log(`[${event.type}]${detail}`);
  });

  try {
    const result = await runtime.run("Say hello.");
    if (result.status === "completed") {
      console.log(result.message.text);
    } else {
      console.error(result.error.message);
      process.exitCode = 1;
    }
  } finally {
    unsubscribe();
    await runtime.dispose();
  }
}
